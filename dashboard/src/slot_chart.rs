//! Figures of the slot history averaged per step of a window, so a page can chart hours of blocks
//! without fetching their rows.

use {
    crate::history::{
        HAS_BLOCK, HAS_CLOCK, HAS_REPLAY, HAS_SHREDS, HAS_TIPS, MAX_RANGE_SLOTS, PackedSlot,
        SlotHistory,
    },
    serde::{Deserialize, Serialize},
    solana_clock::Slot,
    std::sync::RwLock,
};

/// The most points one reply draws per series.
pub const MAX_POINTS: usize = 240;

/// The most series one request reads.
pub const MAX_SERIES: usize = 5;

/// The most blocks one reply ranks.
pub const MAX_TOP: usize = 10;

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
    /// How many blocks to rank by the first series asked for.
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

/// One series of a reply, a point per step, `None` where no block has the figure.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SeriesChart {
    pub key: SeriesKey,
    pub mean: Vec<Option<f32>>,
    pub max: Vec<Option<u64>>,
    pub max_slot: Vec<Option<Slot>>,
    /// Over the window's blocks, not over its steps.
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
}

#[derive(Debug, Clone, Copy, Default)]
struct Step {
    sum: u64,
    count: u32,
    max: Option<(u64, Slot)>,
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
}

impl<'a> Building<'a> {
    fn new(params: &'a ChartParams) -> Self {
        let span = params.to.saturating_sub(params.from);
        let points = params.points.clamp(1, MAX_POINTS) as u64;
        let step_ms = span.div_ceil(points).max(1);
        // At most `MAX_POINTS`, which fits.
        let steps = span.div_ceil(step_ms) as usize;
        Self {
            params,
            step_ms,
            top_len: params.top.min(MAX_TOP),
            held_from: None,
            first_slot: vec![None; steps],
            steps: vec![vec![Step::default(); steps]; params.series.len()],
            peaks: vec![None; params.series.len()],
            top: Vec::new(),
        }
    }

    /// Slots come newest first.
    fn take(&mut self, history: &SlotHistory, slot: Slot, row: &PackedSlot) {
        let at = row.time_millis;
        let values: [Option<u64>; MAX_SERIES] = std::array::from_fn(|index| {
            let key = self.params.series.get(index)?;
            key.read(history, slot, row)
        });
        if values.iter().any(Option::is_some) {
            self.held_from = Some(self.held_from.map_or(at, |held| held.min(at)));
        }
        if !(self.params.from..self.params.to).contains(&at) {
            return;
        }
        let index = at
            .saturating_sub(self.params.from)
            .checked_div(self.step_ms)
            .unwrap_or_default() as usize;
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
            let Some(row) = held.get(slot).filter(|row| row.flags & HAS_CLOCK != 0) else {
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
