//! What is kept of a leader window of ours that the cluster skipped in part or whole: how far each
//! slot got, how the block before fared here and how the ledger's disk did.

use {
    crate::{
        history::{FULL_REACH, HAS_BLOCK, HAS_CLOCK, HAS_REPLAYED, PackedSlot, SlotHistory},
        host_history::{HostHistory, SeriesKey},
        metrics_tap::LeaderTiming,
        slots::SlotLevel,
    },
    serde::{Deserialize, Serialize},
    solana_clock::Slot,
    solana_leader_schedule::NUM_CONSECUTIVE_LEADER_SLOTS,
};

/// Slots in a leader window.
pub const WINDOW: u64 = NUM_CONSECUTIVE_LEADER_SLOTS.get() as u64;

/// The slots before a skip that its usual times are taken over.
const USUAL_SLOTS: u64 = 1_500;

/// The time before a skip that the disk's usual is taken over.
const USUAL_DISK_MILLIS: u64 = 300_000;

/// Fewer readings than this give no usual.
const MIN_SAMPLES: usize = 30;

/// A meter reading covers the second before it, so the turn's last one comes after its end.
const DISK_SETTLE_MILLIS: u64 = 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Reading {
    pub value: f64,
    /// The median before the skip, `None` with too few readings.
    pub usual: Option<f64>,
}

/// Counts of validators in the slot's reward certificates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SlotVotes {
    pub skip: u32,
    pub notar: u32,
    pub ranks: u32,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WindowSlot {
    pub skipped: bool,
    pub open_millis: Option<u64>,
    pub sent_micros: Option<u64>,
    pub fast_handover: bool,
    pub parent_switched: bool,
    pub votes: Option<SlotVotes>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SkippedWindow {
    /// The window's first slot.
    pub slot: Slot,
    /// When the window began, in unix milliseconds.
    pub at_millis: Option<u64>,
    pub slot_nanos: u64,
    /// Whether our timings were being reported, so a slot without any never started.
    pub timed: bool,
    /// The node was still catching up with the cluster.
    pub catching_up: bool,
    pub slots: Vec<WindowSlot>,
    /// Milliseconds from the first shred of the block before the window to it being replayed here.
    pub replayed: Option<Reading>,
    /// Milliseconds from that shred to the block being rooted here.
    pub finalized: Option<Reading>,
    /// Microseconds an operation on the ledger's disk waited, in the window's worst second.
    pub disk_wait: Option<Reading>,
    /// The share of that disk's worst second it was busy.
    pub disk_busy: Option<Reading>,
}

/// The first slot of the window `slot` is in.
pub fn window_of(slot: Slot) -> Slot {
    slot.saturating_sub(slot.checked_rem(WINDOW).unwrap_or_default())
}

pub fn window_slots(first: Slot) -> impl Iterator<Item = Slot> {
    (0..WINDOW).map(move |offset| first.saturating_add(offset))
}

fn median(mut values: Vec<f64>) -> Option<f64> {
    if values.len() < MIN_SAMPLES {
        return None;
    }
    values.sort_unstable_by(f64::total_cmp);
    values.get(values.len().checked_div(2)?).copied()
}

fn landed(row: &PackedSlot) -> bool {
    row.level != SlotLevel::Skipped as u8 && row.flags & HAS_BLOCK != 0
}

/// Where a window's figures are read from.
pub struct Sources<'a> {
    pub history: &'a SlotHistory,
    pub host: &'a HostHistory,
    /// Unix milliseconds the first root at or above a slot was set here.
    pub rooted_at: &'a dyn Fn(Slot) -> Option<u64>,
    pub timing: &'a dyn Fn(Slot) -> Option<LeaderTiming>,
    pub votes: &'a dyn Fn(Slot) -> Option<SlotVotes>,
    pub skipped: &'a dyn Fn(Slot) -> bool,
}

impl Sources<'_> {
    /// The newest block below `first` that the chain kept.
    fn before(&self, first: Slot) -> Option<(Slot, &PackedSlot)> {
        (1..=FULL_REACH).find_map(|back| {
            let slot = first.checked_sub(back)?;
            let row = self.history.get(slot)?;
            (landed(row) && row.flags & HAS_CLOCK != 0).then_some((slot, row))
        })
    }

    fn rooted_after(&self, slot: Slot, row: &PackedSlot) -> Option<u64> {
        (self.rooted_at)(slot)?.checked_sub(row.time_millis)
    }

    /// The median of `read` over the blocks before `slot` at its place in their own turns. Ours are
    /// left out: no replay is recorded for them.
    fn usual(&self, slot: Slot, read: impl Fn(Slot, &PackedSlot) -> Option<u64>) -> Option<f64> {
        let values = (1..=USUAL_SLOTS.checked_div(WINDOW).unwrap_or_default())
            .filter_map(|turns| {
                let earlier = slot.checked_sub(turns.saturating_mul(WINDOW))?;
                let row = self.history.get(earlier)?;
                let counts = landed(row)
                    && row.flags & HAS_CLOCK != 0
                    && row.flags & HAS_REPLAYED != 0
                    && self.history.replay_counts(earlier, row);
                counts.then(|| read(earlier, row))?
            })
            .map(|value| value as f64)
            .collect();
        median(values)
    }

    fn disk(&self, key: SeriesKey, from: u64, to: u64) -> Option<Reading> {
        let worst = self
            .host
            .readings(key, from, to.saturating_add(DISK_SETTLE_MILLIS))
            .fold(None, |most: Option<f64>, value| {
                Some(most.map_or(value, |held| held.max(value)))
            })?;
        let before = self
            .host
            .readings(
                key,
                from.saturating_sub(USUAL_DISK_MILLIS),
                from.saturating_sub(DISK_SETTLE_MILLIS),
            )
            .collect();
        Some(Reading {
            value: worst,
            usual: median(before),
        })
    }

    /// The window from `first` as the sources now have it. `began` stands in where no clock places it.
    pub fn read(
        &self,
        first: Slot,
        slot_nanos: u64,
        catching_up: bool,
        began: Option<u64>,
    ) -> SkippedWindow {
        let nanos_to_millis = |nanos: u64| nanos.checked_div(1_000_000).unwrap_or_default();
        let after = |slots: u64| nanos_to_millis(slots.saturating_mul(slot_nanos));
        let before = self.before(first);
        let own_clock = self
            .history
            .get(first)
            .filter(|row| row.flags & HAS_CLOCK != 0)
            .map(|row| row.time_millis);
        let at_millis = own_clock
            .or_else(|| {
                let (slot, row) = before?;
                Some(
                    row.time_millis
                        .saturating_add(after(first.saturating_sub(slot))),
                )
            })
            .or(began);
        let replayed =
            before
                .filter(|(_, row)| row.flags & HAS_REPLAYED != 0)
                .map(|(slot, row)| Reading {
                    value: f64::from(row.replayed_millis),
                    usual: self.usual(slot, |_, row| Some(u64::from(row.replayed_millis))),
                });
        let finalized = before.and_then(|(slot, row)| {
            Some(Reading {
                value: self.rooted_after(slot, row)? as f64,
                usual: self.usual(slot, |slot, row| self.rooted_after(slot, row)),
            })
        });
        // From the block before, which our turn waits on.
        let from = before.map(|(_, row)| row.time_millis).or(at_millis);
        let span = from
            .zip(at_millis)
            .map(|(from, at)| (from, at.max(from).saturating_add(after(WINDOW))));
        let disk = |key| span.and_then(|(from, to)| self.disk(key, from, to));
        SkippedWindow {
            slot: first,
            at_millis,
            slot_nanos,
            timed: (self.rooted_at)(first.saturating_sub(1)).is_some(),
            catching_up: catching_up
                || before.is_some_and(|(slot, row)| !self.history.replay_counts(slot, row)),
            slots: window_slots(first)
                .map(|slot| {
                    let timing = (self.timing)(slot).unwrap_or_default();
                    WindowSlot {
                        skipped: (self.skipped)(slot),
                        open_millis: timing.open_millis,
                        sent_micros: timing.broadcast_micros,
                        fast_handover: timing.fast_handover,
                        parent_switched: timing.parent_switched,
                        votes: (self.votes)(slot),
                    }
                })
                .collect(),
            replayed,
            finalized,
            disk_wait: disk(SeriesKey::LedgerWait),
            disk_busy: disk(SeriesKey::LedgerBusy),
        }
    }
}

#[cfg(test)]
mod tests {
    use {super::*, crate::host_history::HostReading};

    const NANOS: u64 = 200_000_000;
    const FIRST: Slot = 8_000;
    const T: u64 = 1_764_000_000_000;

    fn at(slot: Slot) -> u64 {
        T.saturating_add(slot.saturating_mul(200))
    }

    fn history() -> SlotHistory {
        let mut history = SlotHistory::new(4_096);
        for slot in FIRST - 2_000..FIRST {
            history.record_test_row(slot, |row| {
                row.level = SlotLevel::Finalized as u8;
                row.flags = HAS_BLOCK | HAS_CLOCK | HAS_REPLAYED;
                row.time_millis = at(slot);
                row.replayed_millis = if slot == FIRST - 1 { 257 } else { 228 };
            });
        }
        history
    }

    fn host() -> HostHistory {
        let mut host = HostHistory::new();
        for second in 0..400u64 {
            let stalled = second == 301;
            host.note_host(
                at(FIRST)
                    .saturating_sub(300_000)
                    .saturating_add(second.saturating_mul(1_000)),
                &HostReading {
                    ledger_wait: Some(if stalled { 244_000.0 } else { 600.0 }),
                    ledger_busy: Some(if stalled { 0.97 } else { 0.01 }),
                    ..HostReading::default()
                },
            );
        }
        host
    }

    fn read(
        history: &SlotHistory,
        rooted_at: &dyn Fn(Slot) -> Option<u64>,
        timing: &dyn Fn(Slot) -> Option<LeaderTiming>,
        began: Option<u64>,
    ) -> SkippedWindow {
        Sources {
            history,
            host: &host(),
            rooted_at,
            timing,
            votes: &|slot| {
                (slot == FIRST).then_some(SlotVotes {
                    skip: 634,
                    notar: 0,
                    ranks: 639,
                })
            },
            skipped: &|slot| slot > FIRST,
        }
        .read(FIRST, NANOS, false, began)
    }

    #[test]
    fn test_a_window_is_read_against_the_blocks_and_seconds_before_it() {
        let rooted = |slot| Some(at(slot) + if slot == FIRST - 1 { 813 } else { 392 });
        let timing = |slot| {
            (slot == FIRST).then_some(LeaderTiming {
                open_millis: Some(148),
                broadcast_micros: Some(149_000),
                ..LeaderTiming::default()
            })
        };
        let window = read(&history(), &rooted, &timing, None);
        let reading = |value, usual| {
            Some(Reading {
                value,
                usual: Some(usual),
            })
        };
        assert_eq!(window.at_millis, Some(at(FIRST)));
        assert_eq!(window.replayed, reading(257.0, 228.0));
        assert_eq!(window.finalized, reading(813.0, 392.0));
        assert_eq!(window.disk_wait, reading(244_000.0, 600.0));
        assert!(window.timed && !window.catching_up);
        let skipped: Vec<bool> = window.slots.iter().map(|slot| slot.skipped).collect();
        assert_eq!(skipped, [false, true, true, true]);
        assert_eq!(window.slots[0].open_millis, Some(148));
        assert_eq!(window.slots[0].votes.map(|votes| votes.skip), Some(634));
        assert_eq!(
            window.slots[1],
            WindowSlot {
                skipped: true,
                ..WindowSlot::default()
            }
        );
    }

    #[test]
    fn test_what_was_not_recorded_stays_absent() {
        let window = read(&SlotHistory::new(16), &|_| None, &|_| None, Some(at(FIRST)));
        assert_eq!(window.at_millis, Some(at(FIRST)));
        assert!(window.replayed.is_none() && window.finalized.is_none());
        assert!(!window.timed);
        assert!(window.disk_wait.is_some(), "placed by when it began");
    }

    #[test]
    fn test_a_few_readings_give_no_usual() {
        assert_eq!(median(vec![1.0; MIN_SAMPLES - 1]), None);
        assert_eq!(median(vec![1.0; MIN_SAMPLES]), Some(1.0));
    }
}
