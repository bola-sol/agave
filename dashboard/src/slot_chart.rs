//! Figures of the slot history averaged per step of a window, so a page can chart hours of blocks
//! without fetching their rows.

use {
    crate::{
        history::{
            HAS_BLOCK, HAS_CLOCK, HAS_REPLAY, HAS_SHREDS, HAS_TIPS, MAX_RANGE_SLOTS, PackedSlot,
            SlotHistory,
        },
        slots::SlotLevel,
    },
    serde::{Deserialize, Serialize},
    solana_clock::Slot,
    solana_leader_schedule::NUM_CONSECUTIVE_LEADER_SLOTS,
    std::sync::RwLock,
};

/// The most points one reply draws per series.
pub const MAX_POINTS: usize = 240;

/// The most series one request reads.
pub const MAX_SERIES: usize = 5;

/// The most blocks one reply ranks, or skipped turns it lists.
pub const MAX_TOP: usize = 10;

const TURN_SLOTS: usize = NUM_CONSECUTIVE_LEADER_SLOTS.get();
const SLOTS_PER_TURN: u64 = TURN_SLOTS as u64;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeriesKey {
    /// Microseconds replay worked on the block.
    Replay,
    /// Milliseconds from a block's first shred to its last.
    Fill,
    /// Compute units.
    Compute,
    /// Votes left out.
    Transactions,
    /// Shreds fetched through repair.
    Repaired,
    /// Those of the transactions that failed.
    Failed,
    /// Lamports, base and priority together.
    Fees,
    /// Lamports before any cut; none where the node cannot tell a tip.
    Tips,
    /// Slots skipped, counted per step where the others are averaged per block.
    Skipped,
}

impl SeriesKey {
    fn read(self, history: &SlotHistory, slot: Slot, row: &PackedSlot) -> Option<u64> {
        let has = |flag: u16| row.flags & flag != 0;
        // A span from catching up measures the backlog, not the block.
        let timed = || history.replay_counts(slot, row);
        match self {
            Self::Replay => (has(HAS_REPLAY) && timed()).then_some(u64::from(row.replay_micros)),
            Self::Fill => (has(HAS_SHREDS) && timed()).then_some(u64::from(row.full_millis)),
            Self::Compute => has(HAS_BLOCK).then_some(u64::from(row.compute)),
            Self::Transactions => has(HAS_BLOCK).then_some(u64::from(row.non_votes)),
            Self::Repaired => has(HAS_SHREDS).then_some(u64::from(row.repaired)),
            Self::Failed => has(HAS_BLOCK).then_some(u64::from(row.failed)),
            Self::Fees => has(HAS_BLOCK).then_some(row.fees),
            Self::Tips => (has(HAS_BLOCK) && has(HAS_TIPS)).then_some(row.tips),
            // Counted by `Skips`, as it is a figure of the step and not of a block.
            Self::Skipped => None,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChartParams {
    /// A name outside the history's own fails the request as a whole.
    pub series: Vec<SeriesKey>,
    /// Read down from here, itself left out: a page sends the slot after the newest it knows.
    pub before: Slot,
    /// In unix milliseconds on the validator's clock.
    pub from: u64,
    pub to: u64,
    pub points: usize,
    /// How many blocks to rank by the first series asked for, and skipped turns to list.
    #[serde(default)]
    pub top: usize,
}

impl ChartParams {
    pub fn check(&self) -> Result<(), &'static str> {
        if self.series.is_empty() || self.series.len() > MAX_SERIES {
            return Err("chart needs one to five series");
        }
        if self.from >= self.to {
            return Err("chart needs a from before its to");
        }
        Ok(())
    }
}

/// One block's reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Peak {
    pub value: u64,
    pub slot: Slot,
    pub at: u64,
}

/// One series of a reply, a point per step, `None` where no block has the figure. For `Skipped` the
/// mean is the step's count, there is no highest, and its slot is the first skipped.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SeriesChart {
    pub key: SeriesKey,
    pub mean: Vec<Option<f32>>,
    pub max: Vec<Option<u64>>,
    pub max_slot: Vec<Option<Slot>>,
    /// Over the window's blocks, not over its steps, but for `Skipped`.
    pub average: Option<f64>,
    pub peak: Option<Peak>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct TopBlock {
    pub slot: Slot,
    pub at: u64,
    /// In the order the series were asked for.
    pub values: Vec<Option<u64>>,
}

/// A leader's turn with slots the cluster skipped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct SkippedTurn {
    /// The first of them.
    pub slot: Slot,
    /// When the next block began to arrive.
    pub at: u64,
    /// Whether each slot of the turn was skipped, in order; `None` where that is not known.
    pub turn: [Option<bool>; TURN_SLOTS],
    /// The longest time in the turn from the last shred of the block before to the first of the
    /// block after; `None` where either was not timed live.
    pub gap_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SlotChart {
    pub from: u64,
    pub to: u64,
    /// Every step but the last, which is shorter where the steps do not divide the window.
    pub step_ms: u64,
    /// The oldest block met with any of the figures, which can lie before the window.
    pub held_from: Option<u64>,
    /// The first slot begun in each step.
    pub first_slot: Vec<Option<Slot>>,
    pub series: Vec<SeriesChart>,
    /// Highest first by the first series.
    pub top: Vec<TopBlock>,
    /// Newest first; empty unless `Skipped` is asked for.
    pub skipped_turns: Vec<SkippedTurn>,
}

#[derive(Debug, Clone, Copy, Default)]
struct Step {
    sum: u64,
    count: u32,
    max: Option<(u64, Slot)>,
}

/// One step's skipped slots, once a block or a skip of it has been read.
#[derive(Debug, Clone, Copy)]
struct SkipStep {
    count: u32,
    /// The first skipped, or the newest block where none is.
    slot: Slot,
    at: u64,
}

/// When a block began to arrive, and its last shred where that was timed live.
#[derive(Debug, Clone, Copy)]
struct Arrival {
    from: u64,
    live: bool,
}

/// Counts the slots the cluster skipped. Few have a clock of their own, so each is placed by the
/// block after it, which puts a run of them in one step.
struct Skips {
    top_len: usize,
    steps: Vec<Option<SkipStep>>,
    turns: Vec<SkippedTurn>,
    /// The next block above the slot being read; `None` past a slot not held.
    after: Option<Arrival>,
    /// Where in `turns` the run being read begins.
    run: Option<usize>,
}

impl Skips {
    fn new(steps: usize, top_len: usize) -> Self {
        Self {
            top_len,
            steps: vec![None; steps],
            turns: Vec::new(),
            after: None,
            run: None,
        }
    }

    /// Slots come newest first, each of them, with `None` for one not held. `step_of` is the step a
    /// moment falls in, where it is in the window.
    fn take(
        &mut self,
        history: &SlotHistory,
        slot: Slot,
        row: Option<&PackedSlot>,
        step_of: impl Fn(u64) -> Option<usize>,
    ) {
        let Some(row) = row else {
            self.after = None;
            self.run = None;
            return;
        };
        let live = history.replay_counts(slot, row);
        if row.level == SlotLevel::Skipped as u8 {
            if let Some(after) = self.after.filter(|_| live) {
                self.skip(history, slot, after.from, step_of(after.from));
            }
            return;
        }
        // Still arriving, or never timed: what is below is placed by the block above it.
        if row.flags & HAS_CLOCK == 0 {
            if row.flags & HAS_BLOCK != 0
                && let Some(after) = &mut self.after
            {
                // The time up to that block holds this one.
                after.live = false;
            }
            return;
        }
        let from = row.time_millis;
        self.close(row, live);
        self.after = Some(Arrival { from, live });
        if live
            && let Some(step) = step_of(from).and_then(|index| self.steps.get_mut(index))
            && step.is_none()
        {
            *step = Some(SkipStep {
                count: 0,
                slot,
                at: from,
            });
        }
    }

    fn skip(&mut self, history: &SlotHistory, slot: Slot, at: u64, step: Option<usize>) {
        let Some(step) = step.and_then(|index| self.steps.get_mut(index)) else {
            return;
        };
        let count = step.map_or(0, |step| step.count).saturating_add(1);
        *step = Some(SkipStep { count, slot, at });

        let turn_of = |slot: Slot| slot.checked_div(SLOTS_PER_TURN);
        let same = self
            .turns
            .last_mut()
            .filter(|turn| turn_of(turn.slot) == turn_of(slot));
        if let Some(turn) = same {
            turn.slot = slot;
            turn.at = at;
        } else {
            if self.turns.len() >= self.top_len {
                return;
            }
            self.turns.push(SkippedTurn {
                slot,
                at,
                turn: turn_slots(history, slot),
                gap_ms: None,
            });
        }
        self.run.get_or_insert(self.turns.len().saturating_sub(1));
    }

    /// The block before a run of skipped slots gives each turn in it the time without one.
    fn close(&mut self, before: &PackedSlot, live: bool) {
        let Some(run) = self.run.take() else {
            return;
        };
        let Some(after) = self
            .after
            .filter(|after| after.live && live && before.flags & HAS_SHREDS != 0)
        else {
            return;
        };
        let last_shred = before
            .time_millis
            .saturating_add(u64::from(before.full_millis));
        let gap = after.from.saturating_sub(last_shred);
        for turn in self.turns.iter_mut().skip(run) {
            turn.gap_ms = turn.gap_ms.max(Some(gap));
        }
    }

    fn series(&self) -> SeriesChart {
        let read = || self.steps.iter().flatten();
        let total = read().fold(0u64, |sum, step| sum.saturating_add(u64::from(step.count)));
        let steps = read().count();
        SeriesChart {
            key: SeriesKey::Skipped,
            mean: self
                .steps
                .iter()
                .map(|step| step.map(|step| step.count as f32))
                .collect(),
            max: vec![None; self.steps.len()],
            max_slot: self
                .steps
                .iter()
                .map(|step| step.filter(|step| step.count > 0).map(|step| step.slot))
                .collect(),
            average: (steps > 0).then(|| total as f64 / steps as f64),
            // The newest of those alike.
            peak: read().max_by_key(|step| step.count).map(|step| Peak {
                value: u64::from(step.count),
                slot: step.slot,
                at: step.at,
            }),
        }
    }
}

struct Building<'a> {
    params: &'a ChartParams,
    step_ms: u64,
    top_len: usize,
    held_from: Option<u64>,
    first_slot: Vec<Option<Slot>>,
    /// A run of steps per series.
    steps: Vec<Vec<Step>>,
    peaks: Vec<Option<Peak>>,
    top: Vec<TopBlock>,
    skips: Option<Skips>,
}

/// The turn `slot` belongs to, read from the rows themselves: some may lie outside the window.
fn turn_slots(history: &SlotHistory, slot: Slot) -> [Option<bool>; TURN_SLOTS] {
    let first = slot.saturating_sub(slot.checked_rem(SLOTS_PER_TURN).unwrap_or_default());
    std::array::from_fn(|index| {
        let level = history.get(first.saturating_add(index as u64))?.level;
        (level != SlotLevel::Incomplete as u8).then_some(level == SlotLevel::Skipped as u8)
    })
}

/// The step of `count` from `from` that `at` falls in.
fn step_index(params: &ChartParams, step_ms: u64, at: u64) -> Option<usize> {
    (params.from..params.to).contains(&at).then(|| {
        at.saturating_sub(params.from)
            .checked_div(step_ms)
            .unwrap_or_default() as usize
    })
}

impl<'a> Building<'a> {
    fn new(params: &'a ChartParams) -> Self {
        let span = params.to.saturating_sub(params.from);
        let points = params.points.clamp(1, MAX_POINTS) as u64;
        let step_ms = span.div_ceil(points).max(1);
        // At most `MAX_POINTS`, which fits.
        let steps = span.div_ceil(step_ms) as usize;
        let top_len = params.top.min(MAX_TOP);
        Self {
            params,
            step_ms,
            top_len,
            held_from: None,
            first_slot: vec![None; steps],
            steps: vec![vec![Step::default(); steps]; params.series.len()],
            peaks: vec![None; params.series.len()],
            top: Vec::new(),
            skips: params
                .series
                .contains(&SeriesKey::Skipped)
                .then(|| Skips::new(steps, top_len)),
        }
    }

    /// Slots come newest first, each of them, with `None` for one not held.
    fn count_skips(&mut self, history: &SlotHistory, slot: Slot, row: Option<&PackedSlot>) {
        if let Some(skips) = &mut self.skips {
            let (params, step_ms) = (self.params, self.step_ms);
            skips.take(history, slot, row, |at| step_index(params, step_ms, at));
        }
    }

    /// Slots come newest first.
    fn take(&mut self, history: &SlotHistory, slot: Slot, row: &PackedSlot) {
        let at = row.time_millis;
        let values: [Option<u64>; MAX_SERIES] = std::array::from_fn(|index| {
            let key = self.params.series.get(index)?;
            key.read(history, slot, row)
        });
        if self.skips.is_some() || values.iter().any(Option::is_some) {
            self.held_from = Some(self.held_from.map_or(at, |held| held.min(at)));
        }
        let Some(index) = step_index(self.params, self.step_ms, at) else {
            return;
        };
        if let Some(first) = self.first_slot.get_mut(index) {
            *first = Some(slot);
        }
        for ((value, steps), peak) in values.iter().zip(&mut self.steps).zip(&mut self.peaks) {
            let (Some(value), Some(step)) = (*value, steps.get_mut(index)) else {
                continue;
            };
            step.sum = step.sum.saturating_add(value);
            step.count = step.count.saturating_add(1);
            if step.max.is_none_or(|(max, _)| value > max) {
                step.max = Some((value, slot));
            }
            if peak.is_none_or(|peak| value > peak.value) {
                *peak = Some(Peak { value, slot, at });
            }
        }
        self.rank(slot, at, &values);
    }

    fn rank(&mut self, slot: Slot, at: u64, values: &[Option<u64>; MAX_SERIES]) {
        let Some(value) = values[0] else {
            return;
        };
        let rank = self
            .top
            .partition_point(|held| held.values.first().copied().flatten() >= Some(value));
        if rank >= self.top_len {
            return;
        }
        self.top.truncate(self.top_len.saturating_sub(1));
        self.top.insert(
            rank,
            TopBlock {
                slot,
                at,
                values: values.iter().take(self.steps.len()).copied().collect(),
            },
        );
    }

    fn finish(self) -> SlotChart {
        let series = self
            .params
            .series
            .iter()
            .zip(&self.steps)
            .zip(self.peaks)
            .map(|((key, steps), peak)| {
                if let (SeriesKey::Skipped, Some(skips)) = (key, &self.skips) {
                    return skips.series();
                }
                let mean = |sum: u64, count: u64| (count > 0).then(|| sum as f64 / count as f64);
                let (sum, count) = steps.iter().fold((0u64, 0u64), |(sum, count), step| {
                    (
                        sum.saturating_add(step.sum),
                        count.saturating_add(u64::from(step.count)),
                    )
                });
                SeriesChart {
                    key: *key,
                    mean: steps
                        .iter()
                        .map(|step| mean(step.sum, u64::from(step.count)).map(|mean| mean as f32))
                        .collect(),
                    max: steps
                        .iter()
                        .map(|step| step.max.map(|(max, _)| max))
                        .collect(),
                    max_slot: steps
                        .iter()
                        .map(|step| step.max.map(|(_, slot)| slot))
                        .collect(),
                    average: mean(sum, count),
                    peak,
                }
            })
            .collect();
        SlotChart {
            from: self.params.from,
            to: self.params.to,
            step_ms: self.step_ms,
            held_from: self.held_from,
            first_slot: self.first_slot,
            series,
            top: self.top,
            skipped_turns: self.skips.map(|skips| skips.turns).unwrap_or_default(),
        }
    }
}

/// Reads down from `before` until the rows are older than the window, taking the lock a page at a
/// time so the collector is not held up. `None` where the lock is poisoned.
pub fn chart(history: &RwLock<SlotHistory>, params: &ChartParams) -> Option<SlotChart> {
    let mut building = Building::new(params);
    let capacity = history.read().ok()?.capacity() as u64;
    let floor = params.before.saturating_sub(capacity);
    let mut end = params.before;
    while end > floor {
        let start = end.saturating_sub(MAX_RANGE_SLOTS as u64).max(floor);
        let held = history.read().ok()?;
        let mut newest = None;
        for slot in (start..end).rev() {
            let row = held.get(slot);
            building.count_skips(&held, slot, row);
            let Some(row) = row.filter(|row| row.flags & HAS_CLOCK != 0) else {
                continue;
            };
            newest = newest.max(Some(row.time_millis));
            building.take(&held, slot, row);
        }
        // One older row is not the end: a slot repaired late has a later clock than its neighbours.
        // A page with no clock at all is a gap.
        if newest.is_some_and(|newest| newest < params.from) {
            break;
        }
        end = start;
    }
    Some(building.finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AT: u64 = 1_764_000_000_000;

    /// A full block at `at` that took `replay` microseconds.
    fn block(history: &mut SlotHistory, slot: Slot, at: u64, replay: u32) {
        history.record_test_row(slot, |row| {
            row.level = SlotLevel::Completed as u8;
            row.flags = HAS_BLOCK | HAS_CLOCK | HAS_REPLAY | HAS_SHREDS;
            row.time_millis = at;
            row.replay_micros = replay;
            row.full_millis = 200;
            row.compute = replay.saturating_mul(10);
            row.non_votes = 7;
            row.repaired = 1;
        });
    }

    fn params(series: &[SeriesKey], before: Slot, to: u64, points: usize) -> ChartParams {
        ChartParams {
            series: series.to_vec(),
            before,
            from: AT,
            to,
            points,
            top: 0,
        }
    }

    fn chart_of(history: SlotHistory, params: &ChartParams) -> SlotChart {
        chart(&RwLock::new(history), params).unwrap()
    }

    #[test]
    fn test_each_step_has_its_mean_its_highest_and_their_slots() {
        let mut history = SlotHistory::new(64);
        for (slot, at, replay) in [(10, 0, 100), (11, 400, 300), (13, 1000, 50), (14, 1400, 70)] {
            block(&mut history, slot, AT.saturating_add(at), replay);
        }
        let to = AT.saturating_add(3000);
        let chart = chart_of(history, &params(&[SeriesKey::Replay], 20, to, 3));
        assert_eq!((chart.from, chart.to, chart.step_ms), (AT, to, 1000));
        assert_eq!(chart.first_slot, [Some(10), Some(13), None]);
        let replay = &chart.series[0];
        assert_eq!(replay.mean, [Some(200.0), Some(60.0), None]);
        assert_eq!(replay.max, [Some(300), Some(70), None]);
        assert_eq!(replay.max_slot, [Some(11), Some(14), None]);
    }

    #[test]
    fn test_the_average_and_the_peak_are_of_blocks_not_steps() {
        let mut history = SlotHistory::new(64);
        for (slot, at, replay) in [(10, 0, 10), (11, 1, 10), (12, 2, 10), (13, 1000, 50)] {
            block(&mut history, slot, AT.saturating_add(at), replay);
        }
        let chart = chart_of(
            history,
            &params(&[SeriesKey::Replay], 20, AT.saturating_add(2000), 2),
        );
        assert_eq!(chart.series[0].average, Some(20.0));
        assert_eq!(
            chart.series[0].peak,
            Some(Peak {
                value: 50,
                slot: 13,
                at: AT.saturating_add(1000)
            })
        );
    }

    #[test]
    fn test_catching_up_counts_for_neither_replay_nor_fill() {
        let keys = [
            SeriesKey::Replay,
            SeriesKey::Fill,
            SeriesKey::Compute,
            SeriesKey::Transactions,
            SeriesKey::Repaired,
        ];
        // Caught up at slot 12, then still catching up.
        for (live_from, replay) in [(12, [None, Some(30)]), (Slot::MAX, [None, None])] {
            let mut history = SlotHistory::new(64);
            block(&mut history, 10, AT, 9000);
            block(&mut history, 12, AT.saturating_add(1000), 30);
            history.set_live_from(live_from);
            let chart = chart_of(history, &params(&keys, 20, AT.saturating_add(2000), 2));
            let max = |index: usize| chart.series[index].max.clone();
            assert_eq!(max(0), replay);
            assert_eq!(max(1), replay.map(|held| held.map(|_| 200)));
            assert_eq!(max(2), [Some(90_000), Some(300)]);
            assert_eq!(max(3), [Some(7), Some(7)]);
            assert_eq!(max(4), [Some(1), Some(1)]);
        }
    }

    #[test]
    fn test_sums_past_four_sol_come_through_whole() {
        const PAID: u64 = 7_824_117_096;
        const TIPPED: u64 = 5_000_000_001;
        let mut history = SlotHistory::new(64);
        block(&mut history, 10, AT, 1);
        history.record_test_row(10, |row| {
            row.flags |= HAS_TIPS;
            row.fees = PAID;
            row.tips = TIPPED;
        });
        let mut asked = params(
            &[SeriesKey::Fees, SeriesKey::Tips],
            20,
            AT.saturating_add(1000),
            1,
        );
        asked.top = 1;
        let chart = chart_of(history, &asked);
        for (series, paid) in chart.series.iter().zip([PAID, TIPPED]) {
            assert_eq!(series.max, [Some(paid)]);
            assert_eq!(series.average, Some(paid as f64));
            assert_eq!(series.peak.map(|peak| peak.value), Some(paid));
        }
        assert_eq!(chart.top[0].values, [Some(PAID), Some(TIPPED)]);
    }

    #[test]
    fn test_what_a_block_paid_counts_while_catching_up_and_tips_only_where_told() {
        let mut history = SlotHistory::new(64);
        for slot in [10, 11] {
            block(&mut history, slot, AT.saturating_add(slot), 1);
            history.record_test_row(slot, |row| {
                row.failed = 3;
                row.fees = 5000;
            });
        }
        // A tip of nought is a reading, and one without the flag is not.
        history.record_test_row(11, |row| row.flags |= HAS_TIPS);
        // Skipped: a clock, but no block to have paid anything.
        history.record_test_row(12, |row| {
            row.flags = HAS_CLOCK;
            row.time_millis = AT;
        });
        history.set_live_from(Slot::MAX);
        let keys = [SeriesKey::Failed, SeriesKey::Fees, SeriesKey::Tips];
        let mut asked = params(&keys, 20, AT.saturating_add(1000), 1);
        asked.top = MAX_TOP;
        let chart = chart_of(history, &asked);
        let averages: Vec<_> = chart.series.iter().map(|series| series.average).collect();
        assert_eq!(averages, [Some(3.0), Some(5000.0), Some(0.0)]);
        assert_eq!(
            chart
                .top
                .iter()
                .map(|block| (block.slot, block.values[2]))
                .collect::<Vec<_>>(),
            [(11, Some(0)), (10, None)]
        );
    }

    #[test]
    fn test_a_slot_clocked_late_does_not_end_the_read() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 10, AT.saturating_add(500), 40);
        // Below the window by its clock, though a newer slot.
        block(&mut history, 11, AT.saturating_sub(5000), 90);
        let chart = chart_of(
            history,
            &params(&[SeriesKey::Replay], 20, AT.saturating_add(1000), 1),
        );
        assert_eq!(chart.series[0].max, [Some(40)]);
        assert_eq!(chart.held_from, Some(AT.saturating_sub(5000)));
    }

    #[test]
    fn test_a_gap_longer_than_a_page_is_read_past() {
        let mut history = SlotHistory::new(20_000);
        block(&mut history, 10, AT, 40);
        block(&mut history, 15_000, AT.saturating_add(900), 60);
        let chart = chart_of(
            history,
            &params(&[SeriesKey::Replay], 15_001, AT.saturating_add(1000), 1),
        );
        assert_eq!(chart.series[0].mean, [Some(50.0)]);
    }

    #[test]
    fn test_the_read_stops_at_the_first_page_older_than_the_window() {
        let mut history = SlotHistory::new(20_000);
        block(&mut history, 10, AT.saturating_sub(9000), 40);
        block(&mut history, 9_000, AT.saturating_sub(3000), 40);
        block(&mut history, 15_000, AT, 60);
        let chart = chart_of(
            history,
            &params(&[SeriesKey::Replay], 15_001, AT.saturating_add(1000), 1),
        );
        assert_eq!(chart.held_from, Some(AT.saturating_sub(3000)));
    }

    #[test]
    fn test_a_window_before_what_is_held_is_empty_and_says_where_blocks_begin() {
        let mut history = SlotHistory::new(64);
        let held = AT.saturating_add(60_000);
        block(&mut history, 10, held, 40);
        let chart = chart_of(
            history,
            &params(&[SeriesKey::Replay], 20, AT.saturating_add(1000), 2),
        );
        assert_eq!(chart.series[0].mean, [None, None]);
        assert_eq!(
            (chart.series[0].average, chart.series[0].peak),
            (None, None)
        );
        assert_eq!(chart.held_from, Some(held));
        let empty = chart_of(
            SlotHistory::new(64),
            &params(&[SeriesKey::Replay], 20, AT.saturating_add(1000), 2),
        );
        assert_eq!(empty.held_from, None);
    }

    #[test]
    fn test_blocks_are_ranked_by_the_first_series_and_carry_the_rest() {
        let mut history = SlotHistory::new(64);
        for (slot, replay) in [(10, 5), (11, 90), (12, 40), (13, 90), (14, 1)] {
            block(&mut history, slot, AT.saturating_add(slot), replay);
        }
        // Compute but no replay time, so there is nothing to rank it by.
        history.record_test_row(15, |row| {
            row.flags = HAS_BLOCK | HAS_CLOCK;
            row.time_millis = AT;
            row.compute = u32::MAX;
        });
        let mut asked = params(
            &[SeriesKey::Replay, SeriesKey::Compute],
            20,
            AT.saturating_add(1000),
            1,
        );
        asked.top = 3;
        let history = RwLock::new(history);
        let top = chart(&history, &asked).unwrap().top;
        // The newer of two alike comes first.
        assert_eq!(
            top.iter().map(|block| block.slot).collect::<Vec<_>>(),
            [13, 11, 12]
        );
        assert_eq!(top[2].values, [Some(40), Some(400)]);
        asked.top = usize::MAX;
        assert_eq!(chart(&history, &asked).unwrap().top.len(), 5);
        asked.top = 0;
        assert!(chart(&history, &asked).unwrap().top.is_empty());
    }

    fn skip(history: &mut SlotHistory, slots: std::ops::RangeInclusive<Slot>) {
        for slot in slots {
            history.record_test_row(slot, |row| row.level = SlotLevel::Skipped as u8);
        }
    }

    /// Skips over three one-second steps, and up to `top` turns.
    fn skips_of(history: SlotHistory, top: usize) -> SlotChart {
        let mut asked = params(
            &[SeriesKey::Skipped, SeriesKey::Repaired],
            64,
            AT.saturating_add(3000),
            3,
        );
        asked.top = top;
        chart_of(history, &asked)
    }

    #[test]
    fn test_a_skipped_turn_lands_in_the_step_of_the_block_after_it() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 11, AT.saturating_add(300), 1);
        skip(&mut history, 12..=15);
        // One with a clock of its own, from shreds that never made a block.
        history.record_test_row(13, |row| {
            row.flags = HAS_CLOCK;
            row.time_millis = AT.saturating_add(600);
        });
        block(&mut history, 16, AT.saturating_add(1200), 1);
        block(&mut history, 17, AT.saturating_add(2100), 1);
        let chart = skips_of(history, 5);
        let skipped = &chart.series[0];
        assert_eq!(skipped.mean, [Some(0.0), Some(4.0), Some(0.0)]);
        assert_eq!(skipped.max, [None, None, None]);
        assert_eq!(skipped.max_slot, [None, Some(12), None]);
        assert_eq!(skipped.average, Some(4.0 / 3.0));
        let at = AT.saturating_add(1200);
        assert_eq!(
            skipped.peak,
            Some(Peak {
                value: 4,
                slot: 12,
                at
            })
        );
        // Full 200 ms after its first shred, so 700 ms from its last to the next block's first.
        assert_eq!(
            chart.skipped_turns,
            [SkippedTurn {
                slot: 12,
                at,
                turn: [Some(true); 4],
                gap_ms: Some(700)
            }]
        );
        assert!(chart.top.is_empty());
    }

    #[test]
    fn test_a_gap_is_not_measured_across_an_untimed_block() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 11, AT, 1);
        skip(&mut history, 12..=15);
        history.record_test_row(16, |row| row.flags = HAS_BLOCK);
        block(&mut history, 17, AT.saturating_add(1200), 1);
        let turns = skips_of(history, 5).skipped_turns;
        assert_eq!(turns.len(), 1);
        assert_eq!((turns[0].turn, turns[0].gap_ms), ([Some(true); 4], None));
    }

    #[test]
    fn test_undecided_and_catching_up_slots_are_not_skips() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 7, AT, 1);
        skip(&mut history, 8..=11);
        block(&mut history, 12, AT.saturating_add(1000), 1);
        block(&mut history, 13, AT.saturating_add(2000), 1);
        // Nothing of it has arrived, and the root has yet to pass it.
        history.record_test_row(14, |_| {});
        history.set_live_from(13);
        let chart = skips_of(history, 5);
        assert_eq!(chart.series[0].mean, [None, None, Some(0.0)]);
        assert!(chart.skipped_turns.is_empty());
    }

    #[test]
    fn test_a_window_without_skips_reads_nought_and_a_step_with_nothing_read_is_empty() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 10, AT, 1);
        block(&mut history, 11, AT.saturating_add(2000), 1);
        let chart = skips_of(history, 5);
        let skipped = &chart.series[0];
        assert_eq!(skipped.mean, [Some(0.0), None, Some(0.0)]);
        assert_eq!(skipped.max_slot, [None, None, None]);
        assert_eq!(skipped.average, Some(0.0));
        assert_eq!(
            skipped.peak.map(|peak| (peak.value, peak.slot)),
            Some((0, 11))
        );
        let nothing = skips_of(SlotHistory::new(64), 5);
        assert_eq!(nothing.series[0].average, None);
        assert_eq!(nothing.series[0].peak, None);
    }

    #[test]
    fn test_turns_come_newest_first_and_two_in_a_row_share_their_gap() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 3, AT, 1);
        skip(&mut history, 4..=11);
        block(&mut history, 12, AT.saturating_add(1000), 1);
        // Its first and last slots skipped, with the longer wait before the first.
        block(&mut history, 19, AT.saturating_add(1100), 1);
        skip(&mut history, 20..=20);
        block(&mut history, 21, AT.saturating_add(1900), 1);
        block(&mut history, 22, AT.saturating_add(2000), 1);
        skip(&mut history, 23..=23);
        block(&mut history, 24, AT.saturating_add(2300), 1);
        for slot in 13..=18 {
            block(&mut history, slot, AT.saturating_add(1050), 1);
        }
        let turns = |top: usize| {
            let mut copy = SlotHistory::new(64);
            for slot in 1..=24 {
                if let Some(row) = history.get(slot) {
                    copy.record_test_row(slot, |held| *held = *row);
                }
            }
            skips_of(copy, top)
                .skipped_turns
                .iter()
                .map(|turn| (turn.slot, turn.turn, turn.gap_ms))
                .collect::<Vec<_>>()
        };
        let whole = [Some(true); 4];
        let ends = [Some(true), Some(false), Some(false), Some(true)];
        assert_eq!(
            turns(5),
            [
                (20, ends, Some(600)),
                (8, whole, Some(800)),
                (4, whole, Some(800))
            ]
        );
        // The turn left out is not added to the last one listed, whose gap is still measured.
        assert_eq!(turns(2), [(20, ends, Some(600)), (8, whole, Some(800))]);
        assert!(turns(0).is_empty());
    }

    #[test]
    fn test_a_turn_tells_which_of_its_slots_were_skipped_and_which_are_not_known() {
        let mut history = SlotHistory::new(64);
        // 8 is not held and 9 is undecided.
        history.record_test_row(9, |_| {});
        skip(&mut history, 10..=10);
        block(&mut history, 11, AT.saturating_add(2000), 1);
        skip(&mut history, 14..=14);
        block(&mut history, 13, AT.saturating_add(2100), 1);
        block(&mut history, 15, AT.saturating_add(2200), 1);
        skip(&mut history, 12..=12);
        let turns: Vec<_> = skips_of(history, 5)
            .skipped_turns
            .iter()
            .map(|turn| turn.turn)
            .collect();
        assert_eq!(
            turns,
            [
                [Some(true), Some(false), Some(true), Some(false)],
                [None, None, Some(true), Some(false)],
            ]
        );
    }

    #[test]
    fn test_a_gap_is_measured_only_between_two_blocks_timed_live() {
        let gap = |change: &dyn Fn(&mut SlotHistory)| {
            let mut history = SlotHistory::new(64);
            block(&mut history, 11, AT, 1);
            skip(&mut history, 12..=15);
            block(&mut history, 16, AT.saturating_add(1000), 1);
            change(&mut history);
            let turns = skips_of(history, 5).skipped_turns;
            assert_eq!(turns.len(), 1);
            turns[0].gap_ms
        };
        assert_eq!(gap(&|_| {}), Some(800));
        assert_eq!(gap(&|history| history.set_live_from(12)), None);
        let no_shreds = |history: &mut SlotHistory| {
            history.record_test_row(11, |row| row.flags &= !HAS_SHREDS);
        };
        assert_eq!(gap(&no_shreds), None);
        // Full only after the next block began, as when repaired late.
        let late = |history: &mut SlotHistory| {
            history.record_test_row(11, |row| row.full_millis = 5000);
        };
        assert_eq!(gap(&late), Some(0));
    }

    #[test]
    fn test_a_slot_not_held_ends_the_run_without_a_gap() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 10, AT, 1);
        skip(&mut history, 12..=15);
        block(&mut history, 16, AT.saturating_add(2000), 1);
        let turns = skips_of(history, 5).skipped_turns;
        assert_eq!(turns.len(), 1);
        assert_eq!((turns[0].turn, turns[0].gap_ms), ([Some(true); 4], None));
    }

    #[test]
    fn test_points_are_clamped() {
        let to = AT.saturating_add(240_000);
        for (asked, points) in [(0, 1), (usize::MAX, MAX_POINTS)] {
            let chart = chart_of(
                SlotHistory::new(64),
                &params(&[SeriesKey::Fill], 1, to, asked),
            );
            assert_eq!(chart.series[0].mean.len(), points);
            assert_eq!(chart.first_slot.len(), points);
        }
    }

    #[test]
    fn test_steps_that_do_not_divide_the_window_cover_it() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 10, AT.saturating_add(9), 4);
        let chart = chart_of(
            history,
            &params(&[SeriesKey::Replay], 20, AT.saturating_add(10), 4),
        );
        assert_eq!(chart.step_ms, 3);
        assert_eq!(chart.series[0].max, [None, None, None, Some(4)]);
    }

    #[test]
    fn test_a_request_is_checked() {
        let good = params(&[SeriesKey::Replay], 1, AT.saturating_add(1), 1);
        assert!(good.check().is_ok());
        assert!(params(&[], 1, AT.saturating_add(1), 1).check().is_err());
        assert!(
            params(&[SeriesKey::Fill; 6], 1, AT.saturating_add(1), 1)
                .check()
                .is_err()
        );
        assert!(params(&[SeriesKey::Fill], 1, AT, 1).check().is_err());
    }
}
