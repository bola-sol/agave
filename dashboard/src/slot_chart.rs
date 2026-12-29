//! Figures of the slot history averaged per step of a window, so a page can chart hours of blocks
//! without fetching their rows.

use {
    crate::{
        collect::EpochInfo,
        history::{
            HAS_BLOCK, HAS_CLOCK, HAS_REPLAY, HAS_SHREDS, HAS_TIPS, MAX_RANGE_SLOTS, PackedSlot,
            SlotHistory,
        },
        leader_activity::{Evidence, Leaders, Turn, active},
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

/// The most blocks one reply ranks.
pub const MAX_TOP: usize = 10;

/// The most of our own skipped turns one reply lists.
const MAX_OWN: usize = 10;

/// The most leaders one reply ranks by their skips.
const MAX_LEADERS: usize = 5;

/// What the share of slots skipped is counted in, which `Peak` needs whole.
const PARTS: u64 = 1_000_000;

const MICROS_PER_MILLI: u64 = 1_000;
const NANOS_PER_MILLI: u64 = 1_000_000;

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
    /// Slots skipped by leaders that were active, in parts per million of all those decided.
    Skipped,
    /// Nanoseconds from the last block to fill here to this one, shared with the slots skipped
    /// between.
    SlotTime,
    /// Microseconds from the leader closing a block to its finalization here, for a turn's first slot.
    FinalityFromLeader,
}

/// A block's figure, over the slots it stands for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Reading {
    sum: u64,
    slots: u32,
}

impl Reading {
    fn one(value: impl Into<u64>) -> Self {
        Self {
            sum: value.into(),
            slots: 1,
        }
    }

    fn value(self) -> u64 {
        self.sum
            .checked_div(u64::from(self.slots))
            .unwrap_or_default()
    }
}

impl SeriesKey {
    fn read(self, history: &SlotHistory, slot: Slot, row: &PackedSlot) -> Option<Reading> {
        let has = |flag: u16| row.flags & flag != 0;
        // A span from catching up measures the backlog, not the block.
        let timed = || history.replay_counts(slot, row);
        match self {
            Self::Replay => (has(HAS_REPLAY) && timed()).then_some(Reading::one(row.replay_micros)),
            Self::Fill => (has(HAS_SHREDS) && timed()).then_some(Reading::one(row.full_millis)),
            Self::Compute => has(HAS_BLOCK).then_some(Reading::one(row.compute)),
            Self::Transactions => has(HAS_BLOCK).then_some(Reading::one(row.non_votes)),
            Self::Repaired => has(HAS_SHREDS).then_some(Reading::one(row.repaired)),
            Self::Failed => has(HAS_BLOCK).then_some(Reading::one(row.failed)),
            Self::Fees => has(HAS_BLOCK).then_some(Reading::one(row.fees)),
            Self::Tips => (has(HAS_BLOCK) && has(HAS_TIPS)).then_some(Reading::one(row.tips)),
            // Counted by `Skips`, as it is a figure of the step and not of a block.
            Self::Skipped => None,
            Self::SlotTime => history.filled_after(slot).map(|(millis, slots)| Reading {
                sum: millis.saturating_mul(NANOS_PER_MILLI),
                // At most `FULL_REACH`, which fits.
                slots: slots as u32,
            }),
            Self::FinalityFromLeader => {
                (row.finality_millis != 0 && row.level != SlotLevel::Skipped as u8).then(|| {
                    Reading::one(u64::from(row.finality_millis).saturating_mul(MICROS_PER_MILLI))
                })
            }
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
    /// The validator whose own skips to list.
    #[serde(default)]
    pub identity: Option<String>,
    /// The most slots the window may hold for each of them to be sent.
    #[serde(default)]
    pub each: usize,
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
/// mean is the step's share, there is no highest, and its slot is the first skipped.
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

/// A turn of ours with slots the cluster skipped.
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SlotState {
    Block,
    /// A block replayed while catching up, so without its replay time or time to full.
    CatchingUp,
    Skipped,
    Arriving,
}

/// Slots in a row, one entry each: the window's, with as many again either side as there is room for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EachSlot {
    pub first: Slot,
    /// When each began to arrive; `None` for a skipped one, or one with no clock.
    pub at: Vec<Option<u64>>,
    /// `None` where the slot is not held.
    pub state: Vec<Option<SlotState>>,
    /// A row per series, in the order asked. `Skipped` is all or nothing, and only for a slot of
    /// the window.
    pub values: Vec<Vec<Option<u64>>>,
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
    /// `None` unless `Skipped` is asked for.
    pub skips: Option<SkipReport>,
    /// The lowest and highest slot begun in the window.
    pub window: Option<(Slot, Slot)>,
    /// `None` where the window holds more slots than the request's `each`.
    pub each: Option<EachSlot>,
}

/// Who skipped the window's slots.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SkipReport {
    /// The slots skipped by a known leader since catching up, active or down.
    pub slots: usize,
    pub own: OwnTurns,
    /// Most slots first, by the turns they were active in.
    pub leaders: Vec<SkippingLeader>,
    pub down: DownLeaders,
}

/// Our turns in the window, those from catching up among them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct OwnTurns {
    pub turns: usize,
    pub skipped: usize,
    /// The steps holding a skip of ours, oldest first.
    pub steps: Vec<usize>,
    /// Newest first.
    pub listed: Vec<SkippedTurn>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SkippingLeader {
    pub identity: String,
    pub skipped: usize,
    pub turns: usize,
    pub slots: usize,
}

/// The turns whose leaders were down.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DownLeaders {
    pub leaders: usize,
    pub turns: usize,
    pub slots: usize,
}

#[derive(Debug, Clone, Copy, Default)]
struct Step {
    sum: u64,
    count: u32,
    max: Option<(u64, Slot)>,
}

/// The decided slots of a step whose leader is known.
#[derive(Debug, Clone, Copy, Default)]
struct SkipStep {
    decided: u32,
    /// The newest of them.
    newest: Option<(Slot, u64)>,
}

/// A turn read, from every slot of it the history holds.
#[derive(Debug, Clone, Copy)]
struct TurnRead {
    start: Slot,
    leader: usize,
    made_block: bool,
    /// Slots skipped since catching up, in the window or not.
    skipped: usize,
    /// Whether a slot of it falls in the window, and whether one does since catching up.
    met: bool,
    counted: bool,
    /// Whether a slot of it was skipped in the window, catching up or not.
    skipped_here: bool,
}

/// A skipped slot of the window.
#[derive(Debug, Clone, Copy)]
struct Skip {
    slot: Slot,
    at: u64,
    step: usize,
    /// Its place in `turns`.
    turn: usize,
}

/// When a block began to arrive, and its last shred where that was timed live.
#[derive(Debug, Clone, Copy)]
struct Arrival {
    from: u64,
    live: bool,
}

/// Counts the slots the cluster skipped, by leader. Few have a clock of their own, so each is
/// placed by the block after it, which puts a run of them in one step.
struct Skips<'a> {
    leaders: Leaders<'a>,
    steps: Vec<SkipStep>,
    /// Newest first, without those whose leader is not known.
    turns: Vec<TurnRead>,
    /// Newest first.
    skips: Vec<Skip>,
    own: Vec<SkippedTurn>,
    /// The steps of our own skips.
    own_steps: Vec<usize>,
    /// The next block above the slot being read; `None` past a slot not held.
    after: Option<Arrival>,
    /// Where in `own` the run being read begins.
    run: Option<usize>,
}

impl<'a> Skips<'a> {
    fn new(leaders: Leaders<'a>, steps: usize) -> Self {
        Self {
            leaders,
            steps: vec![SkipStep::default(); steps],
            turns: Vec::new(),
            skips: Vec::new(),
            own: Vec::new(),
            own_steps: Vec::new(),
            after: None,
            run: None,
        }
    }

    /// The place in `turns` of the turn `slot` is in, begun if it is the first of it read.
    fn turn_of(&mut self, slot: Slot) -> Option<usize> {
        let start = turn_start(slot);
        if self.turns.last().is_none_or(|turn| turn.start != start) {
            let leader = self.leaders.at(start)?;
            self.turns.push(TurnRead {
                start,
                leader,
                made_block: false,
                skipped: 0,
                met: false,
                counted: false,
                skipped_here: false,
            });
        }
        self.turns.len().checked_sub(1)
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
        let skipped = row.level == SlotLevel::Skipped as u8;
        let clock = (!skipped && row.flags & HAS_CLOCK != 0).then_some(row.time_millis);
        if row.level != SlotLevel::Incomplete as u8 {
            let at = clock.or(self.after.map(|after| after.from));
            let placed = at.and_then(|at| Some((at, step_of(at)?)));
            self.decided(history, slot, skipped, live, placed);
        }
        if skipped {
            return;
        }
        // Still arriving, or never timed: what is below is placed by the block above it.
        let Some(from) = clock else {
            if row.flags & HAS_BLOCK != 0
                && let Some(after) = &mut self.after
            {
                // The time up to that block holds this one.
                after.live = false;
            }
            return;
        };
        self.close(row, live);
        self.after = Some(Arrival { from, live });
    }

    /// A slot that made a block or was skipped, with its moment and step where it is in the window.
    fn decided(
        &mut self,
        history: &SlotHistory,
        slot: Slot,
        skipped: bool,
        live: bool,
        placed: Option<(u64, usize)>,
    ) {
        let Some(index) = self.turn_of(slot) else {
            return;
        };
        let Some(turn) = self.turns.get_mut(index) else {
            return;
        };
        turn.made_block |= !skipped;
        turn.skipped = turn.skipped.saturating_add(usize::from(skipped && live));
        let Some((at, step)) = placed else {
            return;
        };
        turn.met = true;
        turn.counted |= live;
        turn.skipped_here |= skipped;
        let ours = self.leaders.is_ours(turn.leader);
        if live && let Some(held) = self.steps.get_mut(step) {
            held.decided = held.decided.saturating_add(1);
            held.newest.get_or_insert((slot, at));
            if skipped {
                self.skips.push(Skip {
                    slot,
                    at,
                    step,
                    turn: index,
                });
            }
        }
        if skipped && ours {
            if self.own_steps.last() != Some(&step) {
                self.own_steps.push(step);
            }
            self.list_own(history, slot, at);
        }
    }

    fn list_own(&mut self, history: &SlotHistory, slot: Slot, at: u64) {
        let same = self
            .own
            .last_mut()
            .filter(|turn| turn_start(turn.slot) == turn_start(slot));
        if let Some(turn) = same {
            turn.slot = slot;
            turn.at = at;
        } else {
            if self.own.len() >= MAX_OWN {
                return;
            }
            self.own.push(SkippedTurn {
                slot,
                at,
                turn: turn_slots(history, slot),
                gap_ms: None,
            });
        }
        self.run.get_or_insert(self.own.len().saturating_sub(1));
    }

    /// The block before a run of skipped slots gives each of our turns in it the time without one.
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
        for turn in self.own.iter_mut().skip(run) {
            turn.gap_ms = turn.gap_ms.max(Some(gap));
        }
    }

    /// Whether its leader was active in each of `turns`, in their order.
    fn active(&self) -> Vec<bool> {
        let turns: Vec<Turn> = self
            .turns
            .iter()
            .rev()
            .map(|turn| Turn {
                start: turn.start,
                leader: turn.leader,
                evidence: if turn.made_block {
                    Evidence::MadeBlock
                } else if turn.skipped == TURN_SLOTS {
                    Evidence::Skipped
                } else {
                    Evidence::Unknown
                },
            })
            .collect();
        let mut active = active(&turns, self.leaders.count());
        active.reverse();
        active
    }

    /// The share skipped, who skipped, and the slots active leaders did, lowest first.
    fn finish(mut self) -> (SeriesChart, SkipReport, Vec<Slot>) {
        let active = self.active();
        let is_active = |turn: usize| active.get(turn).copied().unwrap_or_default();
        let series = self.series(is_active);
        let counted = self
            .skips
            .iter()
            .rev()
            .filter(|skip| is_active(skip.turn))
            .map(|skip| skip.slot)
            .collect();
        let slots = self.skips.len();
        let mut slots_of = vec![0usize; self.turns.len()];
        for skip in &self.skips {
            if let Some(slots) = slots_of.get_mut(skip.turn) {
                *slots = slots.saturating_add(1);
            }
        }
        let mut up = vec![Tally::default(); self.leaders.count()];
        let mut down = up.clone();
        let mut own_turns = 0usize;
        let mut own_skipped = 0usize;
        for (index, (turn, slots)) in self.turns.iter().zip(slots_of).enumerate() {
            if turn.met && self.leaders.is_ours(turn.leader) {
                own_turns = own_turns.saturating_add(1);
                own_skipped = own_skipped.saturating_add(usize::from(turn.skipped_here));
            }
            let side = if is_active(index) { &mut up } else { &mut down };
            if turn.counted
                && let Some(tally) = side.get_mut(turn.leader)
            {
                tally.add(slots);
            }
        }
        let mut leaders: Vec<SkippingLeader> = up
            .iter()
            .enumerate()
            .filter(|(_, tally)| tally.slots > 0)
            .filter_map(|(leader, tally)| {
                Some(SkippingLeader {
                    identity: self.leaders.key(leader)?.to_string(),
                    skipped: tally.skipped,
                    turns: tally.turns,
                    slots: tally.slots,
                })
            })
            .collect();
        leaders.sort_unstable_by(|a, b| {
            b.slots
                .cmp(&a.slots)
                .then_with(|| a.identity.cmp(&b.identity))
        });
        leaders.truncate(MAX_LEADERS);
        // A block repaired late has a later clock than its neighbours, so these can come out of order.
        self.own_steps.sort_unstable();
        self.own_steps.dedup();
        let report = SkipReport {
            slots,
            own: OwnTurns {
                turns: own_turns,
                skipped: own_skipped,
                steps: self.own_steps,
                listed: self.own,
            },
            leaders,
            down: DownLeaders {
                leaders: down.iter().filter(|tally| tally.turns > 0).count(),
                turns: down
                    .iter()
                    .fold(0, |sum, tally| tally.turns.saturating_add(sum)),
                slots: down
                    .iter()
                    .fold(0, |sum, tally| tally.slots.saturating_add(sum)),
            },
        };
        (series, report, counted)
    }

    /// The skips of active leaders over every decided slot, in parts per million.
    fn series(&self, is_active: impl Fn(usize) -> bool) -> SeriesChart {
        let mut skipped: Vec<(u32, Option<(Slot, u64)>)> = vec![(0, None); self.steps.len()];
        for skip in self.skips.iter().filter(|skip| is_active(skip.turn)) {
            if let Some((count, first)) = skipped.get_mut(skip.step) {
                *count = count.saturating_add(1);
                *first = Some((skip.slot, skip.at));
            }
        }
        let share = |skips: u64, decided: u64| {
            skips
                .saturating_mul(PARTS)
                .checked_div(decided)
                .unwrap_or_default()
        };
        let fullest = self.steps.iter().map(|step| step.decided).max();
        // One skipped turn would fill a step of few slots, as the newest one is at first.
        let shares: Vec<Option<u64>> = self
            .steps
            .iter()
            .zip(&skipped)
            .map(|(step, (count, _))| {
                (step.decided > 0 && Some(step.decided.saturating_mul(2)) >= fullest)
                    .then(|| share(u64::from(*count), u64::from(step.decided)))
            })
            .collect();
        let (all_skipped, all_decided) = self.steps.iter().zip(&skipped).fold(
            (0u64, 0u64),
            |(skips, decided), (step, (count, _))| {
                (
                    skips.saturating_add(u64::from(*count)),
                    decided.saturating_add(u64::from(step.decided)),
                )
            },
        );
        SeriesChart {
            key: SeriesKey::Skipped,
            mean: shares
                .iter()
                .map(|share| share.map(|share| share as f32))
                .collect(),
            max: vec![None; self.steps.len()],
            max_slot: skipped
                .iter()
                .map(|(_, first)| first.map(|(slot, _)| slot))
                .collect(),
            average: (all_decided > 0).then(|| share(all_skipped, all_decided) as f64),
            // The newest of those alike.
            peak: shares
                .iter()
                .zip(self.steps.iter().zip(&skipped))
                .filter_map(|(share, (step, (_, first)))| {
                    let (slot, at) = first.or(step.newest)?;
                    share.map(|value| Peak { value, slot, at })
                })
                .max_by_key(|peak| peak.value),
        }
    }
}

/// A leader's turns in the window, and what of them was skipped.
#[derive(Debug, Clone, Copy, Default)]
struct Tally {
    turns: usize,
    skipped: usize,
    slots: usize,
}

impl Tally {
    fn add(&mut self, slots: usize) {
        self.turns = self.turns.saturating_add(1);
        self.skipped = self.skipped.saturating_add(usize::from(slots > 0));
        self.slots = self.slots.saturating_add(slots);
    }
}

struct Building<'a> {
    params: &'a ChartParams,
    step_ms: u64,
    top_len: usize,
    held_from: Option<u64>,
    first_slot: Vec<Option<Slot>>,
    window: Option<(Slot, Slot)>,
    /// A run of steps per series.
    steps: Vec<Vec<Step>>,
    peaks: Vec<Option<Peak>>,
    top: Vec<TopBlock>,
    skips: Option<Skips<'a>>,
}

fn turn_start(slot: Slot) -> Slot {
    slot.saturating_sub(slot.checked_rem(SLOTS_PER_TURN).unwrap_or_default())
}

/// The turn `slot` belongs to, read from the rows themselves: some may lie outside the window.
fn turn_slots(history: &SlotHistory, slot: Slot) -> [Option<bool>; TURN_SLOTS] {
    let first = turn_start(slot);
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
    fn new(params: &'a ChartParams, epochs: &'a [EpochInfo]) -> Self {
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
            window: None,
            steps: vec![vec![Step::default(); steps]; params.series.len()],
            peaks: vec![None; params.series.len()],
            top: Vec::new(),
            skips: params
                .series
                .contains(&SeriesKey::Skipped)
                .then(|| Skips::new(Leaders::new(epochs, params.identity.as_deref()), steps)),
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
        let readings: [Option<Reading>; MAX_SERIES] = std::array::from_fn(|index| {
            let key = self.params.series.get(index)?;
            key.read(history, slot, row)
        });
        let values = readings.map(|reading| reading.map(Reading::value));
        if self.skips.is_some() || values.iter().any(Option::is_some) {
            self.held_from = Some(self.held_from.map_or(at, |held| held.min(at)));
        }
        let Some(index) = step_index(self.params, self.step_ms, at) else {
            return;
        };
        if let Some(first) = self.first_slot.get_mut(index) {
            *first = Some(slot);
        }
        self.window = Some((slot, self.window.map_or(slot, |(_, highest)| highest)));
        for ((reading, steps), peak) in readings.iter().zip(&mut self.steps).zip(&mut self.peaks) {
            let (Some(reading), Some(step)) = (*reading, steps.get_mut(index)) else {
                continue;
            };
            let value = reading.value();
            step.sum = step.sum.saturating_add(reading.sum);
            step.count = step.count.saturating_add(reading.slots);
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

    /// The reply without `each`, and the slots active leaders skipped, lowest first.
    fn finish(self) -> (SlotChart, Vec<Slot>) {
        let (skipped, skips, counted) = match self.skips.map(Skips::finish) {
            Some((series, report, counted)) => (Some(series), Some(report), counted),
            None => (None, None, Vec::new()),
        };
        let series = self
            .params
            .series
            .iter()
            .zip(&self.steps)
            .zip(self.peaks)
            .map(|((key, steps), peak)| {
                if let (SeriesKey::Skipped, Some(skipped)) = (key, &skipped) {
                    return skipped.clone();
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
        let chart = SlotChart {
            from: self.params.from,
            to: self.params.to,
            step_ms: self.step_ms,
            held_from: self.held_from,
            first_slot: self.first_slot,
            series,
            top: self.top,
            skips,
            window: self.window,
            each: None,
        };
        (chart, counted)
    }
}

/// Every slot of the window from `lowest` to `highest`, where they are few enough. `counted` is the
/// slots active leaders skipped, lowest first.
fn each_slot(
    history: &SlotHistory,
    params: &ChartParams,
    (lowest, highest): (Slot, Slot),
    counted: &[Slot],
) -> Option<EachSlot> {
    let most = MAX_POINTS as u64;
    let run = highest.saturating_sub(lowest).saturating_add(1);
    if run > most.min(params.each as u64) {
        return None;
    }
    let margin = most.saturating_sub(run).checked_div(2).unwrap_or_default();
    let first = lowest.saturating_sub(margin);
    let end = highest
        .saturating_add(margin)
        .saturating_add(1)
        .min(params.before);
    let rows: Vec<(Slot, Option<&PackedSlot>, Option<SlotState>)> = (first..end)
        .map(|slot| {
            let row = history.get(slot);
            (slot, row, row.map(|row| state_of(history, slot, row)))
        })
        .collect();
    let value = |key: SeriesKey, slot: Slot, row: &PackedSlot, state: SlotState| match (key, state)
    {
        (SeriesKey::Skipped, SlotState::Block) => Some(0),
        (SeriesKey::Skipped, SlotState::Skipped) => {
            counted.binary_search(&slot).is_ok().then_some(PARTS)
        }
        _ => key.read(history, slot, row).map(Reading::value),
    };
    Some(EachSlot {
        first,
        at: rows
            .iter()
            .map(|(_, row, state)| {
                row.filter(|row| row.flags & HAS_CLOCK != 0 && *state != Some(SlotState::Skipped))
                    .map(|row| row.time_millis)
            })
            .collect(),
        values: params
            .series
            .iter()
            .map(|key| {
                rows.iter()
                    .map(|(slot, row, state)| value(*key, *slot, (*row)?, (*state)?))
                    .collect()
            })
            .collect(),
        state: rows.iter().map(|(_, _, state)| *state).collect(),
    })
}

fn state_of(history: &SlotHistory, slot: Slot, row: &PackedSlot) -> SlotState {
    if row.level == SlotLevel::Skipped as u8 {
        SlotState::Skipped
    } else if row.level == SlotLevel::Incomplete as u8 {
        SlotState::Arriving
    } else if history.replay_counts(slot, row) {
        SlotState::Block
    } else {
        SlotState::CatchingUp
    }
}

/// Reads down from `before` until the rows are older than the window, or for skips to the oldest
/// held, as whether a leader is down shows only over many turns. Takes the lock a page at a time so
/// the collector is not held up; `None` where it is poisoned.
pub fn chart(
    history: &RwLock<SlotHistory>,
    epochs: &[EpochInfo],
    params: &ChartParams,
) -> Option<SlotChart> {
    let mut building = Building::new(params, epochs);
    let mut in_window = true;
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
            let Some(row) = row.filter(|row| in_window && row.flags & HAS_CLOCK != 0) else {
                continue;
            };
            newest = newest.max(Some(row.time_millis));
            building.take(&held, slot, row);
        }
        // One older row is not the end: a slot repaired late has a later clock than its neighbours.
        // A page with no clock at all is a gap.
        if newest.is_some_and(|newest| newest < params.from) {
            in_window = false;
        }
        if !in_window && building.skips.is_none() {
            break;
        }
        end = start;
    }
    let (mut chart, counted) = building.finish();
    if let Some(window) = chart.window.filter(|_| params.each > 0) {
        chart.each = each_slot(&*history.read().ok()?, params, window, &counted);
    }
    Some(chart)
}

#[cfg(test)]
mod tests {
    use {
        super::*,
        crate::history::{CATCH_UP, READ_BACK},
    };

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
            identity: None,
            each: 0,
        }
    }

    fn chart_of(history: SlotHistory, params: &ChartParams) -> SlotChart {
        chart(&RwLock::new(history), &[], params).unwrap()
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

    /// Blocks full at these milliseconds past `AT`, each 200 after its first shred.
    fn filled(at: &[(Slot, u64)]) -> SlotHistory {
        let mut history = SlotHistory::new(128);
        for (slot, full) in at {
            block(
                &mut history,
                *slot,
                AT.saturating_add(*full).saturating_sub(200),
                1,
            );
        }
        history
    }

    #[test]
    fn test_a_slots_time_runs_from_the_last_block_filled_and_is_shared_with_the_slots_skipped() {
        let mut history = filled(&[(10, 200), (11, 400), (12, 700), (15, 1300), (16, 1500)]);
        for slot in [13, 14] {
            history.record_test_row(slot, |row| {
                row.level = SlotLevel::Skipped as u8;
                // Some of it arrived before it was skipped.
                row.flags = HAS_CLOCK | HAS_SHREDS;
                row.time_millis = AT.saturating_add(750);
                row.full_millis = 100;
            });
        }
        let mut asked = params(&[SeriesKey::SlotTime], 20, AT.saturating_add(2000), 1);
        asked.each = 240;
        let chart = chart_of(history, &asked);
        let each = chart.each.unwrap();
        let at = |slot: Slot| each.values[0][slot.saturating_sub(each.first) as usize];
        assert_eq!(
            [10, 11, 12, 13, 14, 15, 16].map(|slot| at(slot).map(|nanos| nanos / 1_000_000)),
            [None, Some(200), Some(300), None, None, Some(200), Some(200)]
        );
        // All the time between the first and the last, over all the slots.
        let series = &chart.series[0];
        assert_eq!(series.average, Some(1_300.0 * 1e6 / 6.0));
        assert_eq!(series.peak.map(|peak| peak.slot), Some(12));
    }

    #[test]
    fn test_finality_is_a_blocks_own_and_not_one_the_cluster_skipped() {
        let mut history = filled(&[(12, 200), (13, 400), (16, 600)]);
        for slot in [12, 16] {
            history.record_test_row(slot, |row| row.finality_millis = 150);
        }
        history.record_test_row(16, |row| row.level = SlotLevel::Skipped as u8);
        // As the Slots popup asks for it.
        let keys = [
            SeriesKey::Skipped,
            SeriesKey::Repaired,
            SeriesKey::SlotTime,
            SeriesKey::FinalityFromLeader,
        ];
        let mut asked = params(&keys, 20, AT.saturating_add(1000), 1);
        asked.each = 240;
        let chart = chart_of(history, &asked);
        let series = &chart.series[3];
        assert_eq!(series.max, [Some(150_000)]);
        assert_eq!(series.average, Some(150_000.0));
        let each = chart.each.unwrap();
        let of =
            |key: usize, slot: Slot| each.values[key][slot.saturating_sub(each.first) as usize];
        assert_eq!(
            [12, 13, 16].map(|slot| of(3, slot)),
            [Some(150_000), None, None]
        );
        assert_eq!(of(2, 13), Some(200_000_000));
    }

    #[test]
    fn test_a_slots_time_is_left_out_where_it_measures_something_else() {
        // The second fills after the third, by repair.
        let late = filled(&[(10, 200), (11, 900), (12, 600), (13, 800)]);
        assert_eq!(late.filled_after(11), Some((700, 1)));
        assert_eq!(late.filled_after(12), None);
        assert_eq!(late.filled_after(13), Some((200, 1)));
        // From catching up, neither it nor the one timed from it.
        let mut live = filled(&[(10, 200), (11, 210), (12, 400), (13, 600)]);
        live.set_live_from(12);
        assert_eq!([11, 12].map(|slot| live.filled_after(slot)), [None, None]);
        assert_eq!(live.filled_after(13), Some((200, 1)));
        // Too long after the last one held.
        let gap = filled(&[(10, 200), (75, 13_200), (80, 14_200)]);
        assert_eq!(gap.filled_after(75), None);
        assert_eq!(gap.filled_after(80), Some((1000, 5)));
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
        let top = chart(&history, &[], &asked).unwrap().top;
        // The newer of two alike comes first.
        assert_eq!(
            top.iter().map(|block| block.slot).collect::<Vec<_>>(),
            [13, 11, 12]
        );
        assert_eq!(top[2].values, [Some(40), Some(400)]);
        asked.top = usize::MAX;
        assert_eq!(chart(&history, &[], &asked).unwrap().top.len(), 5);
        asked.top = 0;
        assert!(chart(&history, &[], &asked).unwrap().top.is_empty());
    }

    fn skip(history: &mut SlotHistory, slots: std::ops::RangeInclusive<Slot>) {
        for slot in slots {
            history.record_test_row(slot, |row| row.level = SlotLevel::Skipped as u8);
        }
    }

    /// An epoch of 16 turns from slot 0, ours but for those `others` names by their place.
    fn schedule(others: &[(usize, &str)]) -> Vec<EpochInfo> {
        let mut turns = vec![0; 16];
        let mut leaders = vec!["us".to_string()];
        for (turn, name) in others {
            let index = leaders.iter().position(|held| held == name);
            turns[*turn] = index.unwrap_or(leaders.len()) as u16;
            if index.is_none() {
                leaders.push(name.to_string());
            }
        }
        vec![EpochInfo {
            epoch: 0,
            start_slot: 0,
            end_slot: 63,
            slots_in_epoch: 64,
            my_leader_slots: Vec::new(),
            leaders,
            turns,
            block_cost_limit: 0,
            account_cost_limit: 0,
        }]
    }

    /// Skips over three one-second steps.
    fn skips_of(history: SlotHistory, epochs: &[EpochInfo]) -> (SeriesChart, SkipReport) {
        let mut asked = params(
            &[SeriesKey::Skipped, SeriesKey::Repaired],
            64,
            AT.saturating_add(3000),
            3,
        );
        asked.identity = Some("us".to_string());
        let mut chart = chart(&RwLock::new(history), epochs, &asked).unwrap();
        (chart.series.remove(0), chart.skips.unwrap())
    }

    /// Our skipped turns, where every turn is ours.
    fn own_of(history: SlotHistory) -> Vec<SkippedTurn> {
        skips_of(history, &schedule(&[])).1.own.listed
    }

    #[test]
    fn test_skips_are_a_share_of_the_slots_of_the_step_of_the_block_after_them() {
        let mut history = SlotHistory::new(64);
        for slot in 8..=11 {
            block(&mut history, slot, AT.saturating_add(300), 1);
        }
        skip(&mut history, 12..=15);
        // One with a clock of its own, from shreds that never made a block.
        history.record_test_row(13, |row| {
            row.flags = HAS_CLOCK;
            row.time_millis = AT.saturating_add(600);
        });
        for slot in 16..=19 {
            block(&mut history, slot, AT.saturating_add(1200), 1);
        }
        for slot in 20..=23 {
            block(&mut history, slot, AT.saturating_add(2100), 1);
        }
        let (skipped, report) = skips_of(history, &schedule(&[]));
        assert_eq!(skipped.mean, [Some(0.0), Some(500_000.0), Some(0.0)]);
        assert_eq!(skipped.max, [None, None, None]);
        assert_eq!(skipped.max_slot, [None, Some(12), None]);
        assert_eq!(skipped.average, Some(250_000.0));
        let at = AT.saturating_add(1200);
        assert_eq!(
            skipped.peak,
            Some(Peak {
                value: 500_000,
                slot: 12,
                at
            })
        );
        assert_eq!(report.slots, 4);
        // Full 200 ms after its first shred, so 700 ms from its last to the next block's first.
        assert_eq!(
            report.own,
            OwnTurns {
                turns: 4,
                skipped: 1,
                steps: vec![1],
                listed: vec![SkippedTurn {
                    slot: 12,
                    at,
                    turn: [Some(true); 4],
                    gap_ms: Some(700)
                }]
            }
        );
    }

    #[test]
    fn test_a_leader_that_is_down_counts_among_the_slots_and_not_the_skips() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 11, AT, 1);
        skip(&mut history, 12..=17);
        block(&mut history, 18, AT.saturating_add(500), 1);
        block(&mut history, 20, AT.saturating_add(600), 1);
        let epochs = schedule(&[(3, "gone"), (4, "late")]);
        let (skipped, report) = skips_of(history, &epochs);
        // Two of the nine: 11, the six skipped, 18 and 20.
        assert_eq!(skipped.mean, [Some(222_222.0), None, None]);
        assert_eq!(skipped.max_slot, [Some(16), None, None]);
        assert_eq!(report.slots, 6);
        assert_eq!(
            report.leaders,
            [SkippingLeader {
                identity: "late".to_string(),
                skipped: 1,
                turns: 1,
                slots: 2
            }]
        );
        assert_eq!(
            report.down,
            DownLeaders {
                leaders: 1,
                turns: 1,
                slots: 4
            }
        );
        assert_eq!((report.own.turns, report.own.skipped), (2, 0));
    }

    #[test]
    fn test_leaders_are_judged_by_turns_from_before_the_window() {
        let mut history = SlotHistory::new(20_000);
        // Its only block, a page and more before the window.
        block(&mut history, 1, AT.saturating_sub(60_000), 1);
        for slot in 9_000..=9_003 {
            block(&mut history, slot, AT.saturating_sub(3000), 1);
        }
        skip(&mut history, 15_000..=15_003);
        block(&mut history, 15_004, AT, 1);
        let epoch = |turns: Vec<u16>| EpochInfo {
            end_slot: 15_007,
            leaders: vec!["us".to_string(), "them".to_string()],
            turns,
            ..schedule(&[]).remove(0)
        };
        let mut turns = vec![0; 3_752];
        turns[3_750] = 1;
        let mut asked = params(&[SeriesKey::Skipped], 15_005, AT.saturating_add(1000), 1);
        asked.identity = Some("us".to_string());
        let history = RwLock::new(history);
        let read = |turns: Vec<u16>| chart(&history, &[epoch(turns)], &asked).unwrap();
        let down = read(turns.clone());
        assert_eq!(down.series[0].mean, [Some(0.0)]);
        assert_eq!(down.skips.unwrap().down.slots, 4);
        turns[0] = 1;
        let up = read(turns);
        assert_eq!(up.series[0].mean, [Some(800_000.0)]);
        // What is said to be held is still of the first page past the window.
        assert_eq!(up.held_from, Some(AT.saturating_sub(3000)));
        assert_eq!(up.first_slot, [Some(15_004)]);
    }

    /// The skips of one step where `them` lead every 3,000th turn and we the rest.
    fn them_of(history: SlotHistory, before: Slot) -> SkipReport {
        let epoch = EpochInfo {
            end_slot: 119_999,
            leaders: vec!["us".to_string(), "them".to_string()],
            turns: (0..30_000u32)
                .map(|turn| u16::from(turn.checked_rem(3_000) == Some(0)))
                .collect(),
            ..schedule(&[]).remove(0)
        };
        let asked = params(&[SeriesKey::Skipped], before, AT.saturating_add(1000), 1);
        chart(&RwLock::new(history), &[epoch], &asked)
            .unwrap()
            .skips
            .unwrap()
    }

    #[test]
    fn test_a_leader_goes_down_past_five_turns_skipped_whole() {
        let read = |last: u64, change: &dyn Fn(&mut SlotHistory)| {
            let mut history = SlotHistory::new(120_000);
            block(&mut history, 12_000, AT, 1);
            for turn in 2..=last {
                let start = turn.saturating_mul(12_000);
                skip(&mut history, start..=start.saturating_add(3));
                block(&mut history, start.saturating_add(4), AT, 1);
            }
            change(&mut history);
            let report = them_of(history, 119_999);
            (report.slots, report.down.slots)
        };
        assert_eq!(read(6, &|_| {}), (20, 0));
        assert_eq!(read(7, &|_| {}), (24, 4));
        // One with a slot undecided does not count towards the five.
        let undecided = |history: &mut SlotHistory| {
            history.record_test_row(36_001, |row| row.level = SlotLevel::Incomplete as u8);
        };
        assert_eq!(read(7, &undecided), (23, 0));
    }

    #[test]
    fn test_a_block_from_catching_up_shows_its_leader_up() {
        let read = |made: bool| {
            let mut history = SlotHistory::new(120_000);
            if made {
                block(&mut history, 12_000, AT, 1);
            }
            skip(&mut history, 24_000..=24_003);
            block(&mut history, 24_004, AT, 1);
            history.set_live_from(20_000);
            them_of(history, 24_005).down.slots
        };
        assert_eq!((read(true), read(false)), (0, 4));
    }

    #[test]
    fn test_our_steps_come_once_each_and_in_order_past_a_block_repaired_late() {
        let mut history = SlotHistory::new(64);
        for (slot, at) in [(8, 2000), (12, 1000), (16, 2000)] {
            skip(&mut history, slot..=slot);
            for after in 1..=3 {
                block(
                    &mut history,
                    slot.saturating_add(after),
                    AT.saturating_add(at),
                    1,
                );
            }
        }
        let (_, report) = skips_of(history, &schedule(&[]));
        assert_eq!(report.own.steps, [1, 2]);
    }

    #[test]
    fn test_a_slot_with_no_known_leader_counts_for_nothing() {
        let mut history = SlotHistory::new(128);
        block(&mut history, 63, AT, 1);
        skip(&mut history, 64..=67);
        block(&mut history, 68, AT.saturating_add(1000), 1);
        let mut asked = params(&[SeriesKey::Skipped], 80, AT.saturating_add(2000), 2);
        asked.identity = Some("us".to_string());
        let read = chart(&RwLock::new(history), &schedule(&[]), &asked).unwrap();
        assert_eq!(read.series[0].mean, [Some(0.0), None]);
        assert_eq!(read.skips.unwrap().slots, 0);
    }

    #[test]
    fn test_a_step_of_few_slots_is_left_out_but_for_the_average() {
        let mut history = SlotHistory::new(64);
        for slot in 8..=17 {
            block(&mut history, slot, AT.saturating_add(100), 1);
        }
        skip(&mut history, 18..=20);
        block(&mut history, 21, AT.saturating_add(1100), 1);
        let (skipped, _) = skips_of(history, &schedule(&[]));
        assert_eq!(skipped.mean, [Some(0.0), None, None]);
        assert_eq!(skipped.average, Some(214_285.0));
        assert_eq!(skipped.peak.map(|peak| peak.value), Some(0));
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
        let (skipped, report) = skips_of(history, &schedule(&[]));
        assert_eq!(skipped.mean, [None, None, Some(0.0)]);
        assert_eq!(report.slots, 0);
        assert!(report.leaders.is_empty());
        // A turn of ours missed while catching up is still one missed.
        assert_eq!((report.own.turns, report.own.skipped), (3, 1));
        assert_eq!(report.own.steps, [1]);
        assert_eq!(report.own.listed[0].gap_ms, None);
    }

    #[test]
    fn test_a_window_without_skips_reads_nought_and_a_step_with_nothing_read_is_empty() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 10, AT, 1);
        block(&mut history, 11, AT.saturating_add(2000), 1);
        let (skipped, report) = skips_of(history, &schedule(&[]));
        assert_eq!(skipped.mean, [Some(0.0), None, Some(0.0)]);
        assert_eq!(skipped.max_slot, [None, None, None]);
        assert_eq!(skipped.average, Some(0.0));
        assert_eq!(
            skipped.peak.map(|peak| (peak.value, peak.slot)),
            Some((0, 11))
        );
        assert_eq!(report.down.leaders, 0);
        let (nothing, _) = skips_of(SlotHistory::new(64), &schedule(&[]));
        assert_eq!((nothing.average, nothing.peak), (None, None));
    }

    #[test]
    fn test_leaders_with_most_slots_skipped_come_first() {
        let names = ["f", "e", "d", "c", "b", "a"];
        let others: Vec<(usize, &str)> = (1..).zip(names).chain((7..).zip(names)).collect();
        let mut history = SlotHistory::new(64);
        for turn in 1..=6u64 {
            let start = turn.saturating_mul(SLOTS_PER_TURN);
            block(&mut history, start, AT, 1);
            // One each, and two by "d".
            let last = start.saturating_add(if turn == 3 { 2 } else { 1 });
            skip(&mut history, start.saturating_add(1)..=last);
            for slot in last.saturating_add(1)..=start.saturating_add(3) {
                block(&mut history, slot, AT, 1);
            }
        }
        for turn in 7..=12u64 {
            block(&mut history, turn.saturating_mul(SLOTS_PER_TURN), AT, 1);
        }
        let (_, report) = skips_of(history, &schedule(&others));
        let ranked: Vec<_> = report
            .leaders
            .iter()
            .map(|leader| (leader.identity.as_str(), leader.slots))
            .collect();
        // Those alike by their key, so rows keep their places.
        assert_eq!(ranked, [("d", 2), ("a", 1), ("b", 1), ("c", 1), ("e", 1)]);
        assert_eq!((report.leaders[0].skipped, report.leaders[0].turns), (1, 2));
    }

    #[test]
    fn test_a_gap_is_not_measured_across_an_untimed_block() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 11, AT, 1);
        skip(&mut history, 12..=15);
        history.record_test_row(16, |row| row.flags = HAS_BLOCK);
        block(&mut history, 17, AT.saturating_add(1200), 1);
        let turns = own_of(history);
        assert_eq!(turns.len(), 1);
        assert_eq!((turns[0].turn, turns[0].gap_ms), ([Some(true); 4], None));
    }

    #[test]
    fn test_our_turns_come_newest_first_and_two_in_a_row_share_their_gap() {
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
        let whole = [Some(true); 4];
        let ends = [Some(true), Some(false), Some(false), Some(true)];
        let (_, report) = skips_of(history, &schedule(&[]));
        let turns: Vec<_> = report
            .own
            .listed
            .iter()
            .map(|turn| (turn.slot, turn.turn, turn.gap_ms))
            .collect();
        assert_eq!(
            turns,
            [
                (20, ends, Some(600)),
                (8, whole, Some(800)),
                (4, whole, Some(800))
            ]
        );
        assert_eq!(report.own.steps, [1, 2]);
    }

    #[test]
    fn test_no_more_than_ten_of_our_turns_are_listed_and_all_are_counted() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 3, AT, 1);
        for turn in 1..=12u64 {
            let start = turn.saturating_mul(SLOTS_PER_TURN);
            skip(&mut history, start..=start);
            for slot in 1..=3 {
                block(&mut history, start.saturating_add(slot), AT, 1);
            }
        }
        let (_, report) = skips_of(history, &schedule(&[]));
        assert_eq!(report.own.listed.len(), MAX_OWN);
        assert_eq!(report.own.listed[9].slot, 12);
        assert_eq!((report.own.turns, report.own.skipped), (13, 12));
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
        let turns: Vec<_> = own_of(history).iter().map(|turn| turn.turn).collect();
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
            let turns = own_of(history);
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
        let turns = own_of(history);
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

    /// Slots 8 to 15 a second apart, 12 skipped, 14 caught up on and 15 still arriving.
    fn eight_slots() -> SlotHistory {
        let mut history = SlotHistory::new(64);
        for slot in 8..=14 {
            block(
                &mut history,
                slot,
                AT.saturating_add(slot.saturating_mul(1000)),
                slot as u32,
            );
        }
        skip(&mut history, 12..=12);
        history.record_test_row(12, |row| row.flags = 0);
        history.record_test_row(14, |row| row.flags |= READ_BACK | CATCH_UP);
        history.record_test_row(15, |row| {
            row.flags = HAS_CLOCK;
            row.time_millis = AT.saturating_add(15_000);
        });
        history
    }

    #[test]
    fn test_each_slot_comes_with_its_state_its_clock_and_its_figures() {
        use SlotState::{Arriving, Block, CatchingUp, Skipped};

        let keys = [SeriesKey::Replay, SeriesKey::Compute, SeriesKey::Skipped];
        let mut asked = params(&keys, 17, AT.saturating_add(20_000), 1);
        asked.each = 8;
        let chart = chart(&RwLock::new(eight_slots()), &schedule(&[]), &asked).unwrap();
        assert_eq!(chart.window, Some((8, 15)));
        let each = chart.each.unwrap();
        // Room either side, but slot 0 is the first and `before` is past the last.
        assert_eq!((each.first, each.state.len()), (0, 17));
        assert_eq!(each.state[..8], [None; 8]);
        assert_eq!(
            each.state[8..],
            [
                Block, Block, Block, Block, Skipped, Block, CatchingUp, Arriving
            ]
            .map(Some)
            .into_iter()
            .chain([None])
            .collect::<Vec<_>>()
        );
        assert_eq!(
            each.at[11..14],
            [Some(AT + 11_000), None, Some(AT + 13_000)]
        );
        assert_eq!(
            each.values[0][11..],
            [Some(11), None, Some(13), None, None, None]
        );
        assert_eq!(
            each.values[1][11..],
            [Some(110), None, Some(130), Some(140), None, None]
        );
        assert_eq!(
            each.values[2][11..],
            [Some(0), Some(PARTS), Some(0), None, None, None]
        );
    }

    #[test]
    fn test_each_slot_is_left_out_where_the_window_holds_more_than_asked_for() {
        let history = RwLock::new(eight_slots());
        let mut asked = params(&[SeriesKey::Replay], 17, AT.saturating_add(20_000), 1);
        for (each, sent) in [(0, false), (7, false), (8, true), (usize::MAX, true)] {
            asked.each = each;
            let chart = chart(&history, &[], &asked).unwrap();
            assert_eq!(chart.window, Some((8, 15)), "{each}");
            assert_eq!(chart.each.is_some(), sent, "{each}");
        }
        asked.from = AT.saturating_add(16_000);
        let empty = chart(&history, &[], &asked).unwrap();
        assert_eq!((empty.window, empty.each), (None, None));
    }

    #[test]
    fn test_the_slots_sent_reach_past_the_window_on_both_sides_and_stay_within_the_most() {
        let mut history = SlotHistory::new(1024);
        for slot in 100..=900 {
            block(&mut history, slot, AT.saturating_add(slot), 1);
        }
        let mut asked = params(&[SeriesKey::Replay], 901, AT.saturating_add(464), 1);
        asked.from = AT.saturating_add(400);
        asked.each = MAX_POINTS;
        let each = chart_of(history, &asked).each.unwrap();
        assert_eq!((each.first, each.state.len()), (312, MAX_POINTS));
    }

    #[test]
    fn test_a_clock_far_off_its_neighbours_leaves_the_steps_and_not_the_slots() {
        let mut history = SlotHistory::new(1024);
        for slot in 100..=900 {
            block(&mut history, slot, AT.saturating_add(slot), 1);
        }
        // Repaired late, so clocked among slots hundreds after it.
        history.record_test_row(120, |row| row.time_millis = AT.saturating_add(710));
        let mut asked = params(&[SeriesKey::Replay], 901, AT.saturating_add(764), 1);
        asked.from = AT.saturating_add(700);
        asked.each = MAX_POINTS;
        let chart = chart_of(history, &asked);
        assert_eq!((chart.window, chart.each), (Some((120, 763)), None));
        assert_eq!(chart.series[0].mean, [Some(1.0)]);
    }

    #[test]
    fn test_a_slot_skipped_while_its_leader_was_down_has_no_share() {
        let mut history = SlotHistory::new(64);
        block(&mut history, 11, AT, 1);
        skip(&mut history, 12..=17);
        block(&mut history, 18, AT.saturating_add(500), 1);
        let mut asked = params(&[SeriesKey::Skipped], 20, AT.saturating_add(1000), 1);
        asked.each = MAX_POINTS;
        let epochs = schedule(&[(3, "gone"), (4, "late")]);
        let each = chart(&RwLock::new(history), &epochs, &asked)
            .unwrap()
            .each
            .unwrap();
        assert_eq!(
            each.values[0][12..18],
            [None, None, None, None, Some(PARTS), Some(PARTS)]
        );
        assert!(
            each.state[12..18]
                .iter()
                .all(|state| *state == Some(SlotState::Skipped))
        );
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
