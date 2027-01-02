//! Our skipped leader windows: opened once the chain has judged all four slots, read again each
//! second while their later parts arrive, then left as they stand.

use {
    super::Collector,
    crate::{
        bank_view::BankView,
        certs::Mark,
        proto::TOPIC_SUMMARY,
        skips::{SlotVotes, Sources, WINDOW, window_of, window_slots},
        slots::{SlotEntry, SlotLevel},
    },
    solana_clock::Slot,
    solana_slot_history::Check,
    solana_time_utils::timestamp,
    std::collections::{BTreeMap, BTreeSet},
};

/// The reward certificates come eight slots on, and the disk's reading within a second or two.
const OPEN_MILLIS: u64 = 60_000;

const READ_EVERY_MILLIS: u64 = 1_000;

#[derive(Debug, Default)]
struct OpenWindow {
    opened_millis: u64,
    catching_up: bool,
    /// Kept apart from the ring, which lets go of our older slots.
    skipped: BTreeSet<Slot>,
    votes: BTreeMap<Slot, SlotVotes>,
}

#[derive(Debug, Default)]
pub(super) struct SkippedWindows {
    /// Windows with a slot of ours skipped, until all four are judged.
    due: BTreeSet<Slot>,
    open: BTreeMap<Slot, OpenWindow>,
    read_millis: u64,
    /// When to next judge the turns read back; `None` once all are.
    pub(super) read_back_from: Option<u64>,
}

impl SkippedWindows {
    pub(super) fn note_settled(&mut self, entries: &[SlotEntry]) {
        self.due.extend(
            entries
                .iter()
                .filter(|entry| entry.mine && entry.level == SlotLevel::Skipped)
                .map(|entry| window_of(entry.slot)),
        );
    }

    pub(super) fn note_votes(&mut self, mark: &Mark) {
        // No certificate, so nothing counted.
        if mark.paid.is_empty() {
            return;
        }
        if let Some(window) = self.open.get_mut(&window_of(mark.slot)) {
            window.votes.insert(
                mark.slot,
                SlotVotes {
                    skip: mark.skip,
                    notar: mark.notar,
                    ranks: u32::try_from(mark.paid.len()).unwrap_or(u32::MAX),
                },
            );
        }
    }
}

impl Collector {
    pub(super) fn collect_skips(&mut self, root_bank: &dyn BankView) {
        let now = timestamp();
        let catching_up = self.trailed_cluster && !self.caught_cluster;
        let slots = &self.slots;
        let root = root_bank.slot();
        let mut opened = false;
        for first in std::mem::take(&mut self.skips.due) {
            if first.saturating_add(WINDOW) > root.saturating_add(1) {
                self.skips.due.insert(first);
                continue;
            }
            // One begun before the collector did, or under another identity, was not all watched.
            let whole = window_slots(first).all(|slot| {
                slots
                    .get(slot)
                    .is_some_and(|entry| entry.mine && entry.level >= SlotLevel::Rooted)
            });
            if whole {
                self.skips.open.entry(first).or_insert(OpenWindow {
                    opened_millis: now,
                    catching_up,
                    skipped: window_slots(first)
                        .filter(|slot| {
                            slots
                                .get(*slot)
                                .is_some_and(|entry| entry.level == SlotLevel::Skipped)
                        })
                        .collect(),
                    votes: BTreeMap::new(),
                });
                opened = true;
            }
        }
        if self.skips.open.is_empty()
            || (!opened && now.saturating_sub(self.skips.read_millis) < READ_EVERY_MILLIS)
        {
            return;
        }
        self.skips.read_millis = now;
        let mut changed = Vec::new();
        for (first, window) in &self.skips.open {
            let skipped = |slot: Slot| window.skipped.contains(&slot);
            let votes = |slot: Slot| window.votes.get(&slot).copied();
            let Some(read) = self.read_window(
                root_bank,
                *first,
                window.catching_up,
                None,
                &skipped,
                &votes,
            ) else {
                continue;
            };
            if self
                .replies
                .produced
                .write()
                .unwrap()
                .put_skip(read.clone())
            {
                changed.push(read);
            }
        }
        self.skips
            .open
            .retain(|_, window| now.saturating_sub(window.opened_millis) < OPEN_MILLIS);
        for window in &changed {
            self.publisher
                .publish_update(TOPIC_SUMMARY, "produced_skip", window.slot, window);
        }
    }

    fn read_window(
        &self,
        root_bank: &dyn BankView,
        first: Slot,
        catching_up: bool,
        began: Option<u64>,
        skipped: &dyn Fn(Slot) -> bool,
        votes: &dyn Fn(Slot) -> Option<SlotVotes>,
    ) -> Option<crate::skips::SkippedWindow> {
        let timing = |slot: Slot| {
            self.metrics_tap.leader_timing(slot).or_else(|| {
                let produced = self.replies.produced.read().ok()?;
                produced.leading(slot)
            })
        };
        let history = self.history.read().ok()?;
        let host = self.host_history.read().ok()?;
        let nanos = u64::try_from(root_bank.ns_per_slot_at_slot(first)).unwrap_or(u64::MAX);
        Some(
            Sources {
                history: &history,
                host: &host,
                rooted_at: &|slot| self.metrics_tap.rooted_at(slot),
                timing: &timing,
                votes,
                skipped,
            }
            .read(first, nanos, catching_up, began),
        )
    }

    /// Windows of turns read back from before skips were recorded, judged by the chain's own record;
    /// what was not recorded then stays absent.
    pub(super) fn read_back_skips(&mut self, root_bank: &dyn BankView) {
        let now = timestamp();
        if self.skips.read_back_from.is_none_or(|from| now < from) {
            return;
        }
        self.skips.read_back_from = None;
        let watched_from = self.first_observed_slot.unwrap_or_default();
        let short = self
            .replies
            .produced
            .read()
            .unwrap()
            .short_turns_below(watched_from);
        if short.is_empty() {
            return;
        }
        let again = Some(now.saturating_add(READ_EVERY_MILLIS));
        let Some(chain) = root_bank.get_slot_history() else {
            self.skips.read_back_from = again;
            return;
        };
        let check = |slot: Slot| self.src.check_slot(slot, &chain);
        let skipped = |slot: Slot| check(slot) == Check::NotFound;
        let mut waiting = false;
        for (first, last, drained_millis) in short {
            let windows = (window_of(first)..=last)
                .step_by(WINDOW as usize)
                .filter(|window| {
                    *window >= first && window.saturating_add(WINDOW) <= last.saturating_add(1)
                });
            for window in windows {
                if self.replies.produced.read().unwrap().skip(window).is_some() {
                    continue;
                }
                if window_slots(window).any(|slot| check(slot) == Check::Future) {
                    waiting = true;
                    continue;
                }
                if !window_slots(window).any(skipped) {
                    continue;
                }
                let nanos =
                    u64::try_from(root_bank.ns_per_slot_at_slot(window)).unwrap_or(u64::MAX);
                // The turn is counted as drained once the block after it completes here.
                let began = last
                    .saturating_add(2)
                    .saturating_sub(window)
                    .saturating_mul(nanos)
                    .checked_div(1_000_000)
                    .and_then(|millis| drained_millis.checked_sub(millis));
                let Some(read) =
                    self.read_window(root_bank, window, false, began, &skipped, &|_| None)
                else {
                    continue;
                };
                if self
                    .replies
                    .produced
                    .write()
                    .unwrap()
                    .put_skip(read.clone())
                {
                    self.publisher
                        .publish_update(TOPIC_SUMMARY, "produced_skip", window, &read);
                }
            }
        }
        if waiting {
            self.skips.read_back_from = again;
        }
    }
}

#[cfg(test)]
mod tests {
    use {
        super::*,
        crate::{certs::Reward, fixture::fixture},
    };

    fn mark(slot: Slot, paid: usize) -> Mark {
        Mark {
            slot,
            reward: Reward::Paid,
            rank: 0,
            paid: vec![true; paid],
            notar: 1,
            skip: 2,
        }
    }

    #[test]
    fn test_part_of_a_turn_skipped_is_kept_and_its_votes_fill_in() {
        let harness = fixture();
        let mut collector = harness.collector();
        for slot in [3, 4, 5, 6, 8, 9] {
            harness.advance_to(slot);
            collector.tick();
        }
        harness.bank_forks.write().unwrap().set_root(9, None, None);
        collector.tick();
        let read = |collector: &Collector| {
            let store = collector.replies.produced.read().unwrap();
            store.skip(4).cloned().unwrap()
        };
        let skipped = |window: &crate::skips::SkippedWindow| -> Vec<bool> {
            window.slots.iter().map(|slot| slot.skipped).collect()
        };
        let window = read(&collector);
        assert_eq!(skipped(&window), [false, false, false, true]);
        assert_eq!(window.slots[3].votes, None);

        collector.skips.note_votes(&mark(6, 0));
        collector.skips.note_votes(&mark(7, 3));
        collector.slots = crate::slots::SlotRing::new(1);
        collector.skips.read_millis = 0;
        let root_bank = harness.bank_forks.read().unwrap().root_bank();
        collector.collect_skips(&root_bank);
        let window = read(&collector);
        assert_eq!(
            skipped(&window),
            [false, false, false, true],
            "held though the ring let go"
        );
        assert_eq!(window.slots[2].votes, None, "no certificate");
        assert_eq!(
            window.slots[3].votes,
            Some(SlotVotes {
                skip: 2,
                notar: 1,
                ranks: 3
            })
        );
    }

    #[test]
    fn test_eight_slots_in_a_row_are_two_windows_marked_as_catching_up() {
        let harness = fixture();
        let mut collector = harness.collector();
        harness.advance_to(3);
        collector.tick();
        harness.advance_to(12);
        harness.advance_to(13);
        harness.bank_forks.write().unwrap().set_root(13, None, None);
        collector.trailed_cluster = true;
        collector.caught_cluster = false;
        collector.tick();
        let store = collector.replies.produced.read().unwrap();
        for first in [4, 8] {
            assert!(store.skip(first).unwrap().catching_up, "{first}");
        }
        assert!(store.skip(12).is_none(), "not judged whole");
    }
}
