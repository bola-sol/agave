//! Which leaders are making blocks, judged by the turns the slot history holds, so that one
//! switched off does not drown out the skips of the rest.

use {
    crate::{collect::EpochInfo, search::leader_index},
    solana_clock::Slot,
    std::collections::HashMap,
};

/// A leader is down past this many skipped turns in a row, once they span `DOWN_SLOTS` too.
const DOWN_TURNS: u32 = 5;

/// The largest leaders skip five turns within minutes of an outage.
const DOWN_SLOTS: u64 = 50_000;

/// The leaders of every epoch held in one numbering, as each epoch has its own.
pub struct Leaders<'a> {
    epochs: Vec<(&'a EpochInfo, Vec<usize>)>,
    keys: Vec<&'a str>,
    ours: Option<usize>,
}

impl<'a> Leaders<'a> {
    pub fn new(epochs: &'a [EpochInfo], identity: Option<&str>) -> Self {
        let mut keys = Vec::new();
        let mut numbers = HashMap::new();
        let epochs = epochs
            .iter()
            .map(|epoch| {
                let numbered = epoch
                    .leaders
                    .iter()
                    .map(|key| {
                        *numbers.entry(key.as_str()).or_insert_with(|| {
                            keys.push(key.as_str());
                            keys.len().saturating_sub(1)
                        })
                    })
                    .collect();
                (epoch, numbered)
            })
            .collect();
        let ours = identity.and_then(|identity| numbers.get(identity).copied());
        Self { epochs, keys, ours }
    }

    /// `None` where no schedule held covers the slot.
    pub fn at(&self, slot: Slot) -> Option<usize> {
        self.epochs.iter().find_map(|(epoch, numbered)| {
            let index = leader_index(epoch, slot)?;
            numbered.get(usize::from(index)).copied()
        })
    }

    pub fn key(&self, leader: usize) -> Option<&'a str> {
        self.keys.get(leader).copied()
    }

    pub fn is_ours(&self, leader: usize) -> bool {
        self.ours == Some(leader)
    }

    pub fn count(&self) -> usize {
        self.keys.len()
    }
}

/// What a turn says of its leader.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Evidence {
    MadeBlock,
    /// Every slot of it.
    Skipped,
    /// No block, but a slot undecided, not held or from catching up.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Turn {
    pub start: Slot,
    pub leader: usize,
    pub evidence: Evidence,
}

/// Turns a leader skipped with no block between them.
#[derive(Debug, Clone, Copy, Default)]
struct Run {
    turns: u32,
    first: Slot,
    last: Slot,
}

impl Run {
    fn extend(&mut self, start: Slot) {
        if self.turns == 0 {
            self.first = start;
        }
        self.turns = self.turns.saturating_add(1);
        self.last = start;
    }

    fn is_down_by(&self, slot: Slot) -> bool {
        self.turns > DOWN_TURNS && slot.saturating_sub(self.first) >= DOWN_SLOTS
    }
}

/// Whether its leader was active in each of `turns`, which come oldest first. The turns before a
/// leader is found down stay active, so no skip leaves a chart later; one that has made no block
/// is down throughout.
pub fn active(turns: &[Turn], leaders: usize) -> Vec<bool> {
    // What came before each leader's first block, judged as a whole for want of a block before it.
    let mut opening = vec![(Run::default(), false); leaders];
    for turn in turns {
        let Some((run, made)) = opening.get_mut(turn.leader) else {
            continue;
        };
        match turn.evidence {
            Evidence::MadeBlock => *made = true,
            Evidence::Skipped if !*made => run.extend(turn.start),
            Evidence::Skipped | Evidence::Unknown => {}
        }
    }
    let mut runs: Vec<Option<Run>> = vec![None; leaders];
    turns
        .iter()
        .map(|turn| {
            let (Some(run), Some((before, made))) =
                (runs.get_mut(turn.leader), opening.get(turn.leader))
            else {
                return false;
            };
            if turn.evidence == Evidence::MadeBlock {
                *run = Some(Run::default());
                return true;
            }
            let Some(run) = run else {
                return *made && !before.is_down_by(before.last);
            };
            if turn.evidence == Evidence::Skipped {
                run.extend(turn.start);
            }
            !run.is_down_by(turn.start)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Turns of one leader, `apart` slots from each other: `#` a block, `x` skipped, `?` unknown.
    fn judged(turns: &str, apart: u64) -> String {
        let turns: Vec<Turn> = turns
            .chars()
            .zip(1u64..)
            .map(|(mark, index)| Turn {
                start: index.saturating_mul(apart),
                leader: 0,
                evidence: match mark {
                    '#' => Evidence::MadeBlock,
                    'x' => Evidence::Skipped,
                    _ => Evidence::Unknown,
                },
            })
            .collect();
        active(&turns, 1)
            .into_iter()
            .map(|active| if active { 'a' } else { '-' })
            .collect()
    }

    #[test]
    fn test_a_leader_is_down_past_five_skipped_turns_that_span_enough_slots() {
        assert_eq!(judged("#xxxxxxx", 20_000), "aaaaaa--");
        // The sixth begins 50,000 slots after the first, then one slot short of it.
        assert_eq!(judged("#xxxxxxx", 10_000), "aaaaaa--");
        assert_eq!(judged("#xxxxxxx", 9_999), "aaaaaaa-");
        // Many turns within minutes.
        assert_eq!(judged("#xxxxxxxxxxxx", 100), "aaaaaaaaaaaaa");
    }

    #[test]
    fn test_a_leader_is_active_again_from_its_next_block() {
        assert_eq!(judged("#xxxxxxx#xxxxxx", 20_000), "aaaaaa--aaaaaa-");
        assert_eq!(judged("#xxxxx#xxxxx#", 20_000), "aaaaaaaaaaaaa");
    }

    #[test]
    fn test_unknown_turns_neither_lengthen_nor_break_a_run() {
        assert_eq!(judged("#xx?xxxx", 20_000), "aaaaaaa-");
        assert_eq!(judged("#????????", 20_000), "aaaaaaaaa");
        assert_eq!(judged("#xxxxxx?", 20_000), "aaaaaa--");
    }

    #[test]
    fn test_a_run_with_no_block_held_before_it_is_judged_whole() {
        assert_eq!(judged("xxxxxx#", 20_000), "------a");
        assert_eq!(judged("xxxxx#", 20_000), "aaaaaa");
        assert_eq!(judged("xxxxxx#", 100), "aaaaaaa");
    }

    #[test]
    fn test_a_leader_with_no_block_held_is_down_however_few_its_turns() {
        assert_eq!(judged("x", 100), "-");
        assert_eq!(judged("x?", 100), "--");
        assert_eq!(judged("x#", 100), "aa");
    }

    #[test]
    fn test_each_leader_is_judged_by_its_own_turns() {
        let turn = |start, leader, evidence| Turn {
            start,
            leader,
            evidence,
        };
        let turns = [
            turn(4, 0, Evidence::MadeBlock),
            turn(8, 1, Evidence::Skipped),
            turn(12, 0, Evidence::Skipped),
        ];
        assert_eq!(active(&turns, 2), [true, false, true]);
    }

    fn epoch(start_slot: Slot, leaders: &[&str]) -> EpochInfo {
        EpochInfo {
            epoch: 0,
            start_slot,
            end_slot: start_slot.saturating_add(7),
            slots_in_epoch: 8,
            my_leader_slots: Vec::new(),
            leaders: leaders.iter().map(|key| key.to_string()).collect(),
            turns: vec![0, 1],
            block_cost_limit: 0,
            account_cost_limit: 0,
        }
    }

    #[test]
    fn test_a_leader_has_one_number_across_epochs() {
        let epochs = [epoch(8, &["a", "b"]), epoch(16, &["b", "c"])];
        let leaders = Leaders::new(&epochs, Some("b"));
        let at = |slot| leaders.at(slot).and_then(|leader| leaders.key(leader));
        assert_eq!([8, 12, 16, 20].map(at), ["a", "b", "b", "c"].map(Some));
        assert_eq!(leaders.at(15), leaders.at(16));
        assert!(leaders.at(16).is_some_and(|leader| leaders.is_ours(leader)));
        assert_eq!([7, 24].map(at), [None, None]);
        assert_eq!(leaders.count(), 3);
    }
}
