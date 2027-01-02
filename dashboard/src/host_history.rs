//! Once-a-second readings of the host, of transactions and of the node's place in the cluster, kept
//! by the second for two days, so a page can chart them over hours or a few slots. Filled as the
//! meters read, and at startup from what the feed's recording holds.

use {
    crate::meters::{Host, Network, Tps},
    serde::{Deserialize, Serialize},
    std::collections::HashMap,
};

/// The finest step a reply draws.
pub const SECOND_MILLIS: u64 = 1_000;

/// Two days, the recording's own reach, in about ten megabytes.
pub const SECONDS: usize = 172_800;

/// The most points one reply draws per series.
pub const MAX_POINTS: usize = 240;

/// The most series one request reads.
pub const MAX_SERIES: usize = 3;

/// Two live readings of a counter further apart than this say nothing of the rate between them.
const MAX_COUNTER_GAP_MILLIS: u64 = 15_000;

/// The recording holds a counter's line only when it changed, so the time since the last line was
/// quiet. Past a segment's length and some slack it was a stop instead.
const MAX_RECORDED_QUIET_MILLIS: u64 = 660_000;

/// Readings drift a few milliseconds past the second, so a line this close is the next reading.
const HALF_SECOND_MILLIS: u64 = 500;

const SERIES: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeriesKey {
    /// Share of the cores busy, nought to one.
    Cpu,
    Load,
    /// Bytes in use, as the machine card counts them.
    Memory,
    /// The validator's resident bytes.
    ValidatorMemory,
    /// Bytes a second, the host's total.
    NetIn,
    NetOut,
    /// Share used of the fullest filesystem, nought to one.
    DiskUsed,
    /// Share of the time the busiest device was busy, nought to one.
    DiskBusy,
    /// Datagrams a second the kernel dropped on the validator's ports.
    UdpDrops,
    /// Transactions a second, votes and failures among them.
    Tps,
    /// Failures a second among those that are not votes.
    FailedTps,
    /// Nanoseconds a slot over the last minute, skipped ones included.
    SlotTime,
    /// Microseconds from a leader closing its block to finalizing it here, the last minute's median.
    FinalityFromLeader,
    /// Blocks on the cluster's chain yet to be replayed.
    BehindCluster,
    /// Microseconds an operation on the ledger's disk waited.
    LedgerWait,
    /// Share of the time the ledger's disk was busy, nought to one.
    LedgerBusy,
}

/// What one reading of the host adds; `None` where the reading lacks the figure.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct HostReading {
    pub cpu: Option<f64>,
    pub load: Option<f64>,
    pub memory: Option<f64>,
    pub validator_memory: Option<f64>,
    pub disk_used: Option<f64>,
    pub disk_busy: Option<f64>,
    /// In microseconds.
    pub ledger_wait: Option<f64>,
    pub ledger_busy: Option<f64>,
}

/// Published only as they change, so each stands until the next and is read with the host, once a
/// second.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Levels {
    pub slot_time_nanos: Option<u64>,
    pub finality_from_leader_micros: Option<u64>,
    pub behind_cluster: Option<u64>,
}

impl Levels {
    /// Nothing until the node has caught up after a start, which would dwarf every other reading,
    /// or before the cluster's tip is known to tell.
    pub fn once_caught_up(self, catching_up: bool) -> Self {
        if catching_up || self.behind_cluster.is_none() {
            return Self::default();
        }
        self
    }
}

fn highest(values: impl Iterator<Item = f64>) -> Option<f64> {
    values.fold(None, |most, value| {
        Some(most.map_or(value, |held: f64| held.max(value)))
    })
}

const LEDGER_ROLE: &str = "ledger";

/// The ledger's devices, each as its wait in microseconds and its busy share.
fn ledger_load<'a>(
    devices: impl Iterator<Item = (&'a [String], Option<f64>, f64)> + Clone,
) -> (Option<f64>, Option<f64>) {
    let ledger = devices.filter(|(roles, ..)| roles.iter().any(|role| role == LEDGER_ROLE));
    (
        highest(
            ledger
                .clone()
                .filter_map(|(_, wait, _)| wait.map(|millis| millis * 1_000.0)),
        ),
        highest(ledger.map(|(.., busy)| busy)),
    )
}

fn used_share(total: u64, available: u64) -> Option<f64> {
    (total > 0).then(|| total.saturating_sub(available) as f64 / total as f64)
}

fn in_use(total: u64, free: u64, reclaimable: u64) -> f64 {
    total.saturating_sub(free).saturating_sub(reclaimable) as f64
}

impl From<&Host> for HostReading {
    fn from(host: &Host) -> Self {
        let (ledger_wait, ledger_busy) = ledger_load(
            host.devices
                .iter()
                .map(|device| (device.roles.as_slice(), device.wait_ms, device.busy)),
        );
        Self {
            cpu: host.cpu.map(|cpu| cpu.busy),
            load: Some(host.load_one),
            memory: Some(in_use(
                host.memory_total,
                host.memory_free,
                host.memory_reclaimable,
            )),
            validator_memory: host.process_resident.map(|bytes| bytes as f64),
            disk_used: highest(
                host.filesystems
                    .iter()
                    .filter_map(|filesystem| used_share(filesystem.total, filesystem.available)),
            ),
            disk_busy: highest(host.devices.iter().map(|device| device.busy)),
            ledger_wait,
            ledger_busy,
        }
    }
}

/// `summary.host` as the recording holds it, every field optional so an older shape still reads.
#[derive(Debug, Default, Deserialize)]
#[serde(default)]
struct RecordedHost {
    load_one: Option<f64>,
    cpu: Option<RecordedCpu>,
    memory_total: Option<u64>,
    memory_free: Option<u64>,
    memory_reclaimable: Option<u64>,
    process_resident: Option<u64>,
    filesystems: Vec<RecordedFilesystem>,
    devices: Vec<RecordedDevice>,
}

#[derive(Debug, Deserialize)]
struct RecordedCpu {
    busy: f64,
}

#[derive(Debug, Deserialize)]
struct RecordedFilesystem {
    total: u64,
    available: u64,
}

#[derive(Debug, Deserialize)]
struct RecordedDevice {
    busy: f64,
    #[serde(default)]
    roles: Vec<String>,
    #[serde(default)]
    wait_ms: Option<f64>,
}

impl From<RecordedHost> for HostReading {
    fn from(host: RecordedHost) -> Self {
        let (ledger_wait, ledger_busy) = ledger_load(
            host.devices
                .iter()
                .map(|device| (device.roles.as_slice(), device.wait_ms, device.busy)),
        );
        Self {
            cpu: host.cpu.map(|cpu| cpu.busy),
            load: host.load_one,
            memory: host
                .memory_total
                .zip(host.memory_free)
                .map(|(total, free)| {
                    in_use(total, free, host.memory_reclaimable.unwrap_or_default())
                }),
            validator_memory: host.process_resident.map(|bytes| bytes as f64),
            disk_used: highest(
                host.filesystems
                    .iter()
                    .filter_map(|filesystem| used_share(filesystem.total, filesystem.available)),
            ),
            disk_busy: highest(host.devices.iter().map(|device| device.busy)),
            ledger_wait,
            ledger_busy,
        }
    }
}

#[derive(Debug, Deserialize)]
struct RecordedNetwork {
    received_per_second: u64,
    sent_per_second: u64,
}

#[derive(Debug, Deserialize)]
struct RecordedTps {
    total: f64,
    non_vote_failed: f64,
}

#[derive(Debug, Deserialize)]
struct RecordedIngest {
    paths: Vec<RecordedPath>,
}

#[derive(Debug, Deserialize)]
struct RecordedPath {
    port: u16,
    drops_total: u64,
}

/// One series of a reply, a point per span: its mean and its highest reading, `None` where
/// nothing was read.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SeriesRange {
    pub key: SeriesKey,
    pub mean: Vec<Option<f32>>,
    pub max: Vec<Option<f32>>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct HostRange {
    /// The window answered, in unix milliseconds: the one asked, widened to whole seconds and held
    /// to the two days before its end.
    pub from: u64,
    pub to: u64,
    /// Every step but the last, which is shorter where the steps do not divide the window.
    pub step_ms: u64,
    /// When the readings held begin, or `None` with none held.
    pub held_from: Option<u64>,
    pub series: Vec<SeriesRange>,
}

pub struct HostHistory {
    /// The unix second each place holds, nought for none, so one from a lap ago cannot answer for
    /// a current one.
    stamps: Vec<u32>,
    /// A column per series beside `stamps`, NaN where a second lacks the figure.
    values: [Vec<f32>; SERIES],
    /// The second of the latest reading, which sets how far back one still counts; nought for none.
    newest: u64,
    /// Each port's drop total and when it was read, for the next reading's difference.
    drops: HashMap<u16, u64>,
    drops_at: Option<u64>,
    /// No recorded drop line of the segment being read has come yet.
    segment_opens: bool,
    levels: Levels,
}

impl Default for HostHistory {
    fn default() -> Self {
        Self::new()
    }
}

impl HostHistory {
    pub fn new() -> Self {
        Self {
            stamps: vec![0; SECONDS],
            values: std::array::from_fn(|_| vec![f32::NAN; SECONDS]),
            newest: 0,
            drops: HashMap::new(),
            drops_at: None,
            segment_opens: true,
            levels: Levels::default(),
        }
    }

    fn second(at_ms: u64) -> u64 {
        at_ms.checked_div(SECOND_MILLIS).unwrap_or_default()
    }

    fn place(second: u64) -> usize {
        // The remainder is below `SECONDS`, which fits.
        second.checked_rem(SECONDS as u64).unwrap_or_default() as usize
    }

    /// The place for a second, emptied of an older lap's readings; `None` for a second a lap or
    /// more behind what the place already holds.
    fn claim(&mut self, second: u64) -> Option<usize> {
        let stamp = u32::try_from(second).ok()?;
        let place = Self::place(second);
        let held = self.stamps.get_mut(place)?;
        if *held > stamp {
            return None;
        }
        if *held != stamp {
            *held = stamp;
            for column in &mut self.values {
                if let Some(value) = column.get_mut(place) {
                    *value = f32::NAN;
                }
            }
        }
        self.newest = self.newest.max(second);
        Some(place)
    }

    /// Two readings in one second leave the higher.
    fn put(&mut self, second: u64, key: SeriesKey, value: f32) {
        let Some(place) = self.claim(second) else {
            return;
        };
        if let Some(held) = self
            .values
            .get_mut(key as usize)
            .and_then(|column| column.get_mut(place))
        {
            // The one that is a number, where the other is not.
            *held = held.max(value);
        }
    }

    fn add(&mut self, at_ms: u64, key: SeriesKey, value: Option<f64>) {
        if let Some(value) = value.filter(|value| value.is_finite()) {
            self.put(Self::second(at_ms), key, value as f32);
        }
    }

    /// What the next readings of the host are kept beside.
    pub fn set_levels(&mut self, levels: Levels) {
        self.levels = levels;
    }

    pub fn note_host(&mut self, at_ms: u64, reading: &HostReading) {
        let levels = self.levels;
        for (key, level) in [
            (SeriesKey::SlotTime, levels.slot_time_nanos),
            (
                SeriesKey::FinalityFromLeader,
                levels.finality_from_leader_micros,
            ),
            (SeriesKey::BehindCluster, levels.behind_cluster),
        ] {
            self.add(at_ms, key, level.map(|level| level as f64));
        }
        self.add(at_ms, SeriesKey::Cpu, reading.cpu);
        self.add(at_ms, SeriesKey::Load, reading.load);
        self.add(at_ms, SeriesKey::Memory, reading.memory);
        self.add(at_ms, SeriesKey::ValidatorMemory, reading.validator_memory);
        self.add(at_ms, SeriesKey::DiskUsed, reading.disk_used);
        self.add(at_ms, SeriesKey::DiskBusy, reading.disk_busy);
        self.add(at_ms, SeriesKey::LedgerWait, reading.ledger_wait);
        self.add(at_ms, SeriesKey::LedgerBusy, reading.ledger_busy);
    }

    pub fn note_network(&mut self, at_ms: u64, network: &Network) {
        self.add(
            at_ms,
            SeriesKey::NetIn,
            Some(network.received_per_second as f64),
        );
        self.add(
            at_ms,
            SeriesKey::NetOut,
            Some(network.sent_per_second as f64),
        );
    }

    pub fn note_tps(&mut self, at_ms: u64, tps: &Tps) {
        self.add_tps(at_ms, tps.total, tps.non_vote_failed);
    }

    fn add_tps(&mut self, at_ms: u64, total: f64, failed: f64) {
        self.add(at_ms, SeriesKey::Tps, Some(total));
        self.add(at_ms, SeriesKey::FailedTps, Some(failed));
    }

    /// Holds `totals` for the next reading and gives what was dropped since the last on the ports
    /// both name. A port whose total went back counts nothing, as when its socket is bound again.
    fn take_drops(
        &mut self,
        at_ms: u64,
        totals: impl IntoIterator<Item = (u16, u64)>,
    ) -> Option<u64> {
        let mut dropped: Option<u64> = None;
        let mut next = HashMap::new();
        for (port, total) in totals {
            if let Some(since) = self
                .drops
                .get(&port)
                .and_then(|before| total.checked_sub(*before))
            {
                dropped = Some(dropped.unwrap_or_default().saturating_add(since));
            }
            next.insert(port, total);
        }
        self.drops = next;
        self.drops_at = Some(at_ms);
        dropped
    }

    /// Each port's running drop total, as the meters read it every second. What was dropped since
    /// the last reading is a rate over the time between, but not across a long gap.
    pub fn note_drops(&mut self, at_ms: u64, totals: impl IntoIterator<Item = (u16, u64)>) {
        let gap = self
            .drops_at
            .and_then(|at| at_ms.checked_sub(at))
            .filter(|gap| (1..=MAX_COUNTER_GAP_MILLIS).contains(gap));
        let dropped = self.take_drops(at_ms, totals);
        if let (Some(gap), Some(count)) = (gap, dropped) {
            let seconds = gap as f64 / SECOND_MILLIS as f64;
            let rate = (count as f64 / seconds) as f32;
            let this = Self::second(at_ms);
            for back in 0..(seconds.round() as u64).max(1) {
                self.put(this.saturating_sub(back), SeriesKey::UdpDrops, rate);
            }
        }
    }

    /// Marks the start of a recorded segment, across which a run of the process may have ended.
    pub fn begin_segment(&mut self) {
        self.segment_opens = true;
    }

    /// A recorded line of drop totals. Within a segment each line carries on from the last and the
    /// seconds between read nought; a segment's first line does so only as an `opening` copy that
    /// repeats the last, and otherwise starts another run whose totals count from elsewhere.
    pub fn note_recorded_drops(&mut self, at_ms: u64, totals: Vec<(u16, u64)>, opening: bool) {
        let first = std::mem::take(&mut self.segment_opens);
        let before = self.drops_at.filter(|at| {
            at_ms
                .checked_sub(*at)
                .is_some_and(|gap| gap <= MAX_RECORDED_QUIET_MILLIS)
        });
        let repeats = totals.len() == self.drops.len()
            && totals
                .iter()
                .all(|(port, total)| self.drops.get(port) == Some(total));
        let dropped = self.take_drops(at_ms, totals);
        let Some(before) = before.filter(|_| !first || (opening && repeats)) else {
            return;
        };
        // The readings between the two lines, a second apart, found nothing new.
        let quiet = (before.saturating_add(SECOND_MILLIS)
            ..at_ms.saturating_sub(HALF_SECOND_MILLIS))
            .step_by(SECOND_MILLIS as usize);
        for quiet_ms in quiet {
            self.put(Self::second(quiet_ms), SeriesKey::UdpDrops, 0.0);
        }
        // The meters read once a second, so a recorded change came within about that.
        if let Some(count) = dropped {
            self.put(Self::second(at_ms), SeriesKey::UdpDrops, count as f32);
        }
    }

    /// One recorded feed line's value by its key: `None` for a key that is not kept here,
    /// otherwise whether it was read. A segment's `opening` copy of the host or network value was
    /// counted when first sent and is passed over.
    pub fn note_recorded(
        &mut self,
        at_ms: u64,
        key: &str,
        value: &str,
        opening: bool,
    ) -> Option<bool> {
        Some(match key {
            "host" | "network" if opening => true,
            "host" => serde_json::from_str::<RecordedHost>(value)
                .map(|host| self.note_host(at_ms, &host.into()))
                .is_ok(),
            "network" => serde_json::from_str::<RecordedNetwork>(value)
                .map(|network| {
                    self.note_network(
                        at_ms,
                        &Network {
                            received_per_second: network.received_per_second,
                            sent_per_second: network.sent_per_second,
                        },
                    )
                })
                .is_ok(),
            "tps_sample" => serde_json::from_str::<RecordedTps>(value)
                .map(|tps| self.add_tps(at_ms, tps.total, tps.non_vote_failed))
                .is_ok(),
            "ingest_paths" => serde_json::from_str::<RecordedIngest>(value)
                .map(|ingest| {
                    let totals = ingest
                        .paths
                        .iter()
                        .map(|path| (path.port, path.drops_total))
                        .collect();
                    self.note_recorded_drops(at_ms, totals, opening)
                })
                .is_ok(),
            _ => return None,
        })
    }

    /// The oldest second within two days of the newest reading.
    fn oldest(&self) -> u64 {
        self.newest
            .saturating_sub((SECONDS as u64).saturating_sub(1))
    }

    /// Takes every second `older` holds and this does not, so what was read back at startup fills
    /// in behind what has been read since. A second stamped after `now_ms` came off a clock that
    /// ran ahead and is left out, or it would put every true reading out of reach.
    pub fn merge(&mut self, older: &HostHistory, now_ms: u64) {
        let now = Self::second(now_ms);
        let read = |stamp: u32| stamp > 0 && u64::from(stamp) <= now;
        let theirs = older.stamps.iter().copied().filter(|stamp| read(*stamp));
        self.newest = self.newest.max(theirs.max().map_or(0, u64::from));
        let oldest = self.oldest();
        let mut taken = Vec::new();
        for (place, (ours, theirs)) in self.stamps.iter_mut().zip(&older.stamps).enumerate() {
            if read(*theirs) && u64::from(*theirs) >= oldest && *theirs > *ours {
                *ours = *theirs;
                taken.push(place);
            }
        }
        for (ours, theirs) in self.values.iter_mut().zip(&older.values) {
            for place in &taken {
                if let (Some(ours), Some(theirs)) = (ours.get_mut(*place), theirs.get(*place)) {
                    *ours = *theirs;
                }
            }
        }
    }

    /// When the oldest reading within reach of the newest was taken.
    fn held_from(&self) -> Option<u64> {
        let oldest = self.oldest();
        self.stamps
            .iter()
            .filter(|stamp| **stamp > 0)
            .map(|stamp| u64::from(*stamp))
            .filter(|second| *second >= oldest)
            .min()
            .map(|second| second.saturating_mul(SECOND_MILLIS))
    }

    /// `keys` over `from..to` in at most `points` steps of whole seconds. A window longer than two
    /// days keeps its newest end, and one reaching past what is held answers with empty points
    /// there, not an error.
    pub fn range(&self, keys: &[SeriesKey], from: u64, to: u64, points: usize) -> HostRange {
        let last = Self::second(to.saturating_sub(1));
        let first = Self::second(from)
            .max(last.saturating_sub((SECONDS as u64).saturating_sub(1)))
            .min(last);
        let end = last.saturating_add(1);
        let seconds = end.saturating_sub(first);
        let points = (points.clamp(1, MAX_POINTS) as u64).min(seconds);
        // Whole seconds to a step, rounded up so the steps cover the window.
        let per_step = seconds.div_ceil(points).max(1);
        let steps = seconds.div_ceil(per_step);
        let series = keys
            .iter()
            .map(|key| {
                let column = self
                    .values
                    .get(*key as usize)
                    .map_or(&[][..], Vec::as_slice);
                let (mean, max) = (0..steps)
                    .map(|step| {
                        let start = first.saturating_add(step.saturating_mul(per_step));
                        self.point(column, start, per_step.min(end.saturating_sub(start)))
                    })
                    .unzip();
                SeriesRange {
                    key: *key,
                    mean,
                    max,
                }
            })
            .collect();
        HostRange {
            from: first.saturating_mul(SECOND_MILLIS),
            to: end.saturating_mul(SECOND_MILLIS),
            step_ms: per_step.saturating_mul(SECOND_MILLIS),
            held_from: self.held_from(),
            series,
        }
    }

    /// One series' readings in the seconds from `from` to `to`, in unix milliseconds.
    pub fn readings(&self, key: SeriesKey, from: u64, to: u64) -> impl Iterator<Item = f64> + '_ {
        let oldest = self.oldest();
        (Self::second(from).max(oldest)..=Self::second(to).min(self.newest)).filter_map(
            move |second| {
                let place = Self::place(second);
                let held = u64::from(*self.stamps.get(place)?) == second;
                let value = *self.values.get(key as usize)?.get(place)?;
                (held && !value.is_nan()).then_some(f64::from(value))
            },
        )
    }

    /// One step's mean and highest reading over `count` seconds from `start`, two days at most.
    fn point(&self, column: &[f32], start: u64, count: u64) -> (Option<f32>, Option<f32>) {
        let oldest = self.oldest();
        let place = Self::place(start);
        let head = count.min(SECONDS.saturating_sub(place) as u64);
        let mut sum = 0f64;
        let mut readings = 0u32;
        let mut max = f32::NAN;
        // The second run starts the ring over, where the step crosses its end.
        for (place, start, count) in [
            (place, start, head),
            (0, start.saturating_add(head), count.saturating_sub(head)),
        ] {
            let places = place..place.saturating_add(count as usize);
            let (Some(stamps), Some(values)) =
                (self.stamps.get(places.clone()), column.get(places))
            else {
                continue;
            };
            for ((stamp, value), second) in stamps.iter().zip(values).zip(start..) {
                if u64::from(*stamp) == second && second >= oldest && !value.is_nan() {
                    sum += f64::from(*value);
                    readings = readings.saturating_add(1);
                    max = max.max(*value);
                }
            }
        }
        if readings == 0 {
            return (None, None);
        }
        (Some((sum / f64::from(readings)) as f32), Some(max))
    }
}

#[cfg(test)]
mod tests {
    use {
        super::*,
        crate::{
            host_stats::CpuUse,
            meters::{DeviceLoad, FilesystemUsage},
            metrics_tap::MemoryParts,
        },
    };

    const T: u64 = 1_764_000_000_000;

    fn level(history: &mut HostHistory, at_ms: u64, cpu: f64) {
        history.note_host(
            at_ms,
            &HostReading {
                cpu: Some(cpu),
                ..HostReading::default()
            },
        );
    }

    fn cpu(
        history: &HostHistory,
        from: u64,
        to: u64,
        points: usize,
    ) -> (Vec<Option<f32>>, Vec<Option<f32>>) {
        let range = history.range(&[SeriesKey::Cpu], from, to, points);
        let series = range.series.into_iter().next().unwrap();
        (series.mean, series.max)
    }

    fn host() -> Host {
        Host {
            cores: 64,
            load_one: 21.5,
            load_five: 20.0,
            load_fifteen: 19.0,
            threads: 900,
            running: 12,
            cpu: Some(CpuUse {
                busy: 0.38,
                user: 0.3,
                system: 0.07,
                iowait: 0.01,
                steal: 0.0,
            }),
            cpu_governor: Some("performance".to_owned()),
            memory_total: 512_000,
            memory_available: 300_000,
            memory_reclaimable: 60_000,
            memory_free: 200_000,
            swap: None,
            process_resident: Some(240_000),
            process_resident_hour_ago: None,
            process_kinds: None,
            memory_parts: MemoryParts::default(),
            snapshot_device: None,
            filesystems: vec![
                FilesystemUsage {
                    name: "ledger".to_owned(),
                    path: "/ledger".to_owned(),
                    total: 1000,
                    available: 390,
                    reserved: 0,
                    parts: Vec::new(),
                    leftovers: Vec::new(),
                },
                FilesystemUsage {
                    name: "accounts".to_owned(),
                    path: "/accounts".to_owned(),
                    total: 1000,
                    available: 560,
                    reserved: 0,
                    parts: Vec::new(),
                    leftovers: Vec::new(),
                },
            ],
            devices: vec![
                DeviceLoad {
                    device: "nvme0n1".to_owned(),
                    roles: Vec::new(),
                    busy: 0.22,
                    wait_ms: None,
                    operations_per_second: 0,
                    read_per_second: 0,
                    write_per_second: 0,
                },
                DeviceLoad {
                    device: "nvme1n1".to_owned(),
                    roles: Vec::new(),
                    busy: 0.71,
                    wait_ms: None,
                    operations_per_second: 0,
                    read_per_second: 0,
                    write_per_second: 0,
                },
            ],
        }
    }

    #[test]
    fn test_a_host_reading_takes_the_cards_figures() {
        assert_eq!(
            HostReading::from(&host()),
            HostReading {
                cpu: Some(0.38),
                load: Some(21.5),
                memory: Some(252_000.0),
                validator_memory: Some(240_000.0),
                disk_used: Some(0.61),
                disk_busy: Some(0.71),
                ..HostReading::default()
            }
        );
    }

    #[test]
    fn test_the_ledgers_disk_is_read_apart_from_the_busiest() {
        let mut host = host();
        let mut ledger = host.devices[0].clone();
        ledger.roles = vec!["ledger".to_string()];
        ledger.busy = 0.2;
        ledger.wait_ms = Some(1.5);
        host.devices.push(ledger);
        let reading = HostReading::from(&host);
        assert_eq!(reading.disk_busy, Some(0.71));
        assert_eq!(reading.ledger_busy, Some(0.2));
        assert_eq!(reading.ledger_wait, Some(1_500.0));
        let recorded: RecordedHost =
            serde_json::from_str(&serde_json::to_string(&host).unwrap()).unwrap();
        assert_eq!(HostReading::from(recorded), reading);

        let mut history = HostHistory::new();
        history.note_host(T, &reading);
        history.note_host(T + 2_000, &reading);
        let read = |from, to| history.readings(SeriesKey::LedgerWait, from, to).count();
        assert_eq!((read(T, T + 2_000), read(T + 1_000, T + 1_999)), (2, 0));
    }

    #[test]
    fn test_the_recorded_host_reads_as_the_live_one() {
        let host = host();
        let recorded: RecordedHost =
            serde_json::from_str(&serde_json::to_string(&host).unwrap()).unwrap();
        assert_eq!(HostReading::from(recorded), HostReading::from(&host));
    }

    #[test]
    fn test_a_recorded_host_missing_fields_still_reads_the_rest() {
        let recorded: RecordedHost =
            serde_json::from_str(r#"{"load_one":3.5,"cpu":null}"#).unwrap();
        assert_eq!(
            HostReading::from(recorded),
            HostReading {
                load: Some(3.5),
                ..HostReading::default()
            }
        );
    }

    #[test]
    fn test_readings_in_one_step_give_its_mean_and_its_highest() {
        let mut history = HostHistory::new();
        level(&mut history, T, 0.2);
        level(&mut history, T.saturating_add(1000), 0.4);
        level(&mut history, T.saturating_add(9999), 0.9);
        level(&mut history, T.saturating_add(10_000), 0.1);
        let (mean, max) = cpu(&history, T, T.saturating_add(20_000), 2);
        assert_eq!(mean, [Some(0.5), Some(0.1)]);
        assert_eq!(max, [Some(0.9), Some(0.1)]);
    }

    #[test]
    fn test_a_step_weighs_each_reading_alike() {
        let mut history = HostHistory::new();
        level(&mut history, T, 1.0);
        level(&mut history, T.saturating_add(10_000), 0.0);
        level(&mut history, T.saturating_add(11_000), 0.0);
        level(&mut history, T.saturating_add(12_000), 0.0);
        let (mean, max) = cpu(&history, T, T.saturating_add(20_000), 1);
        assert_eq!(mean, [Some(0.25)]);
        assert_eq!(max, [Some(1.0)]);
    }

    #[test]
    fn test_a_span_with_no_reading_is_empty_not_nought() {
        let mut history = HostHistory::new();
        level(&mut history, T, 0.5);
        level(&mut history, T.saturating_add(30_000), 0.5);
        let (mean, max) = cpu(&history, T, T.saturating_add(40_000), 4);
        assert_eq!(mean, [Some(0.5), None, None, Some(0.5)]);
        assert_eq!(max, [Some(0.5), None, None, Some(0.5)]);
    }

    #[test]
    fn test_a_range_is_never_finer_than_a_second_nor_longer_than_asked() {
        let history = HostHistory::new();
        let fine = history.range(&[SeriesKey::Cpu], T, T.saturating_add(60_000), 240);
        assert_eq!((fine.step_ms, fine.series[0].mean.len()), (1_000, 60));
        let hour = history.range(&[SeriesKey::Cpu], T, T.saturating_add(3_600_000), 120);
        assert_eq!((hour.step_ms, hour.series[0].mean.len()), (30_000, 120));
        assert_eq!((hour.from, hour.to), (T, T.saturating_add(3_600_000)));
        let many = history.range(&[SeriesKey::Cpu], T, T.saturating_add(3_600_000), 100_000);
        assert_eq!(
            (many.step_ms, many.series[0].mean.len()),
            (15_000, MAX_POINTS)
        );
        let none = history.range(&[SeriesKey::Cpu], T, T.saturating_add(3_600_000), 0);
        assert_eq!(none.series[0].mean.len(), 1);
    }

    #[test]
    fn test_a_window_past_what_is_held_is_held_to_two_days() {
        let history = HostHistory::new();
        let range = history.range(&[SeriesKey::Cpu], 0, u64::MAX, 240);
        assert_eq!(range.series[0].mean.len(), 240);
        assert_eq!(range.step_ms, 720_000);
        let backwards = history.range(&[SeriesKey::Cpu], T, T.saturating_sub(5), 10);
        assert_eq!(backwards.series[0].mean.len(), 1);
    }

    #[test]
    fn test_each_series_asked_for_is_answered_in_order() {
        let mut history = HostHistory::new();
        history.note_host(T, &HostReading::from(&host()));
        history.note_network(
            T,
            &Network {
                received_per_second: 6_000_000,
                sent_per_second: 4_000_000,
            },
        );
        let range = history.range(
            &[SeriesKey::NetOut, SeriesKey::DiskUsed, SeriesKey::Load],
            T,
            T.saturating_add(10_000),
            1,
        );
        let read: Vec<_> = range
            .series
            .iter()
            .map(|series| (series.key, series.mean[0]))
            .collect();
        assert_eq!(
            read,
            [
                (SeriesKey::NetOut, Some(4_000_000.0)),
                (SeriesKey::DiskUsed, Some(0.61)),
                (SeriesKey::Load, Some(21.5)),
            ]
        );
    }

    #[test]
    fn test_drops_are_counted_since_the_last_reading_as_a_rate() {
        let mut history = HostHistory::new();
        history.note_drops(T, [(8001, 100), (8002, 50)]);
        history.note_drops(T.saturating_add(1000), [(8001, 130), (8002, 50)]);
        history.note_drops(T.saturating_add(2000), [(8001, 130), (8002, 120)]);
        let range = history.range(&[SeriesKey::UdpDrops], T, T.saturating_add(10_000), 1);
        assert_eq!(range.series[0].mean, [Some(50.0)]);
        assert_eq!(range.series[0].max, [Some(70.0)]);
    }

    #[test]
    fn test_the_first_reading_of_a_port_counts_nothing() {
        let mut history = HostHistory::new();
        history.note_drops(T, [(8001, 5_000_000)]);
        let range = history.range(&[SeriesKey::UdpDrops], T, T.saturating_add(10_000), 1);
        assert_eq!(range.series[0].mean, [None]);
        history.note_drops(T.saturating_add(1000), [(8001, 5_000_000), (8002, 900)]);
        let range = history.range(&[SeriesKey::UdpDrops], T, T.saturating_add(10_000), 1);
        assert_eq!(range.series[0].mean, [Some(0.0)]);
    }

    #[test]
    fn test_a_total_that_went_back_or_a_long_gap_counts_nothing() {
        let mut history = HostHistory::new();
        history.note_drops(T, [(8001, 100), (8002, 100)]);
        // The socket was bound again, so its total restarts below the last.
        history.note_drops(T.saturating_add(1000), [(8001, 10), (8002, 104)]);
        let range = history.range(&[SeriesKey::UdpDrops], T, T.saturating_add(10_000), 1);
        assert_eq!(range.series[0].max, [Some(4.0)]);

        let later = T.saturating_add(60_000);
        history.note_drops(later, [(8001, 9_000), (8002, 9_000)]);
        let range = history.range(
            &[SeriesKey::UdpDrops],
            later,
            later.saturating_add(10_000),
            1,
        );
        assert_eq!(range.series[0].mean, [None]);
    }

    #[test]
    fn test_a_lap_later_replaces_the_row_and_a_lap_earlier_is_turned_away() {
        let mut history = HostHistory::new();
        let lap = (SECONDS as u64).saturating_mul(SECOND_MILLIS);
        level(&mut history, T, 0.3);
        level(&mut history, T.saturating_add(lap), 0.8);
        assert_eq!(cpu(&history, T, T.saturating_add(10_000), 1).0, [None]);
        let later = T.saturating_add(lap);
        assert_eq!(
            cpu(&history, later, later.saturating_add(10_000), 1).0,
            [Some(0.8)]
        );
        // A clock stepped back two days adds nothing to the row that moment shares.
        level(&mut history, T, 0.1);
        assert_eq!(
            cpu(&history, later, later.saturating_add(10_000), 1).0,
            [Some(0.8)]
        );
    }

    #[test]
    fn test_held_from_is_the_oldest_reading_within_two_days_of_the_newest() {
        let mut history = HostHistory::new();
        assert_eq!(
            history
                .range(&[SeriesKey::Cpu], T, T.saturating_add(10_000), 1)
                .held_from,
            None
        );
        level(&mut history, T.saturating_add(50_000), 0.3);
        level(&mut history, T.saturating_add(20_000), 0.3);
        level(&mut history, T.saturating_add(90_000), 0.3);
        let range = history.range(&[SeriesKey::Cpu], T, T.saturating_add(10_000), 1);
        assert_eq!(range.held_from, Some(T.saturating_add(20_000)));
    }

    #[test]
    fn test_recorded_lines_are_read_by_key() {
        let mut history = HostHistory::new();
        let host = serde_json::to_string(&host()).unwrap();
        assert_eq!(history.note_recorded(T, "host", &host, false), Some(true));
        assert_eq!(
            history.note_recorded(
                T,
                "network",
                r#"{"received_per_second":600,"sent_per_second":400}"#,
                false
            ),
            Some(true)
        );
        let ingest = |total: u64| {
            format!(
                r#"{{"window_seconds":60.0,"paths":[{{"name":"gossip","port":8001,"drops_recent":0,"drops_total":{total},"queued_bytes":0}}]}}"#
            )
        };
        assert_eq!(
            history.note_recorded(T, "ingest_paths", &ingest(40), false),
            Some(true)
        );
        assert_eq!(
            history.note_recorded(T.saturating_add(1000), "ingest_paths", &ingest(60), false),
            Some(true)
        );
        assert_eq!(history.note_recorded(T, "host", "[1,2", false), Some(false));
        assert_eq!(
            history.note_recorded(
                T,
                "tps_sample",
                r#"{"slot":7,"timestamp_nanos":1,"total":2100.5,"vote":0.0,"non_vote_success":1600.5,"non_vote_failed":500.0}"#,
                false
            ),
            Some(true)
        );
        assert_eq!(
            history.note_recorded(T, "tps_sample", "{}", false),
            Some(false)
        );
        // Each segment opens with the last five minutes again, which were counted as they came.
        assert_eq!(history.note_recorded(T, "tps_history", "[]", true), None);

        let range = history.range(
            &[SeriesKey::Cpu, SeriesKey::NetIn, SeriesKey::UdpDrops],
            T,
            T.saturating_add(10_000),
            1,
        );
        let means: Vec<_> = range.series.iter().map(|series| series.mean[0]).collect();
        assert_eq!(means, [Some(0.38), Some(600.0), Some(20.0)]);
        let tps = history.range(
            &[SeriesKey::Tps, SeriesKey::FailedTps],
            T,
            T.saturating_add(10_000),
            1,
        );
        assert_eq!(tps.series[0].mean, [Some(2100.5)]);
        assert_eq!(tps.series[1].mean, [Some(500.0)]);
    }

    #[test]
    fn test_a_merge_fills_in_behind_what_has_been_read_since() {
        let mut live = HostHistory::new();
        level(&mut live, T.saturating_add(20_000), 0.9);
        let mut older = HostHistory::new();
        level(&mut older, T, 0.2);
        level(&mut older, T.saturating_add(20_000), 0.1);
        live.merge(&older, u64::MAX);
        let (mean, _) = cpu(&live, T, T.saturating_add(30_000), 3);
        assert_eq!(mean, [Some(0.2), None, Some(0.9)]);
    }

    #[test]
    fn test_a_window_the_steps_do_not_divide_ends_where_it_was_asked_to() {
        let mut history = HostHistory::new();
        for bin in 0..9u64 {
            level(
                &mut history,
                T.saturating_add(bin.saturating_mul(10_000)),
                0.5,
            );
        }
        let range = history.range(&[SeriesKey::Cpu], T, T.saturating_add(70_000), 3);
        assert_eq!(
            (range.from, range.to, range.step_ms),
            (T, T.saturating_add(70_000), 24_000)
        );
        assert_eq!(range.series[0].mean, [Some(0.5), Some(0.5), Some(0.5)]);
        let unaligned = history.range(
            &[SeriesKey::Cpu],
            T.saturating_add(4500),
            T.saturating_add(16_200),
            9,
        );
        assert_eq!(
            (unaligned.from, unaligned.to),
            (T.saturating_add(4000), T.saturating_add(17_000))
        );
        // Thirteen seconds, two to a step and one left over.
        assert_eq!(unaligned.series[0].mean.len(), 7);
    }

    #[test]
    fn test_steps_of_a_second_give_each_reading_and_leave_a_missed_second_empty() {
        let mut history = HostHistory::new();
        // The readings drift past the second, so one second in a few hundred gets none.
        for (at, busy) in [(997, 0.1), (2000, 0.2), (3003, 0.3)] {
            level(&mut history, T.saturating_add(at), busy);
        }
        let (mean, max) = cpu(&history, T, T.saturating_add(4000), 240);
        assert_eq!(mean, [Some(0.1), None, Some(0.2), Some(0.3)]);
        assert_eq!(max, mean);
    }

    #[test]
    fn test_two_readings_in_one_second_leave_the_higher() {
        let mut history = HostHistory::new();
        level(&mut history, T, 0.7);
        level(&mut history, T.saturating_add(999), 0.2);
        let (mean, max) = cpu(&history, T, T.saturating_add(1000), 1);
        assert_eq!((mean, max), (vec![Some(0.7)], vec![Some(0.7)]));
    }

    #[test]
    fn test_a_step_reads_across_the_end_of_the_ring() {
        let mut history = HostHistory::new();
        let ring = (SECONDS as u64).saturating_mul(SECOND_MILLIS);
        let start = T.div_ceil(ring).saturating_mul(ring);
        assert_eq!(HostHistory::place(HostHistory::second(start)), 0);
        for (before, busy) in [(2000, 0.1), (1000, 0.2)] {
            level(&mut history, start.saturating_sub(before), busy);
        }
        level(&mut history, start, 0.9);
        let from = start.saturating_sub(2000);
        let to = start.saturating_add(1000);
        assert_eq!(cpu(&history, from, to, 1).1, [Some(0.9)]);
        assert_eq!(
            cpu(&history, from, to, 3).0,
            [Some(0.1), Some(0.2), Some(0.9)]
        );
    }

    #[test]
    fn test_a_window_longer_than_two_days_keeps_its_newest_end() {
        let history = HostHistory::new();
        let two_days = (SECONDS as u64).saturating_mul(SECOND_MILLIS);
        let range = history.range(
            &[SeriesKey::Cpu],
            T.saturating_sub(two_days.saturating_mul(2)),
            T,
            240,
        );
        assert_eq!((range.from, range.to), (T.saturating_sub(two_days), T));
        let all = history.range(&[SeriesKey::Cpu], 0, T, 240);
        assert_eq!((all.from, all.to), (T.saturating_sub(two_days), T));
    }

    #[test]
    fn test_a_row_more_than_two_days_behind_the_newest_no_longer_answers() {
        let mut history = HostHistory::new();
        let two_days = (SECONDS as u64).saturating_mul(SECOND_MILLIS);
        level(&mut history, T, 0.3);
        // A place of its own, so the old row is still there.
        let later = T.saturating_add(two_days).saturating_add(50_000);
        level(&mut history, later, 0.8);
        assert_eq!(cpu(&history, T, T.saturating_add(10_000), 1).0, [None]);
        let range = history.range(&[SeriesKey::Cpu], later, later.saturating_add(10_000), 1);
        assert_eq!(range.held_from, Some(later));
        assert_eq!(range.series[0].mean, [Some(0.8)]);
    }

    #[test]
    fn test_a_merge_keeps_the_newer_lap_of_a_place_whichever_side_holds_it() {
        let two_days = (SECONDS as u64).saturating_mul(SECOND_MILLIS);
        let later = T.saturating_add(two_days);

        let mut live = HostHistory::new();
        level(&mut live, later, 0.9);
        let mut older = HostHistory::new();
        level(&mut older, T, 0.2);
        live.merge(&older, u64::MAX);
        assert_eq!(
            cpu(&live, later, later.saturating_add(10_000), 1).0,
            [Some(0.9)]
        );

        let mut stale = HostHistory::new();
        level(&mut stale, T, 0.2);
        let mut read_back = HostHistory::new();
        level(&mut read_back, later, 0.9);
        stale.merge(&read_back, u64::MAX);
        assert_eq!(
            cpu(&stale, later, later.saturating_add(10_000), 1).0,
            [Some(0.9)]
        );
        assert_eq!(cpu(&stale, T, T.saturating_add(10_000), 1).0, [None]);
    }

    #[test]
    fn test_a_live_count_is_a_rate_over_the_time_since_the_last_reading() {
        let mut history = HostHistory::new();
        history.note_drops(T, [(8001, 0)]);
        history.note_drops(T.saturating_add(4000), [(8001, 1200)]);
        let range = history.range(&[SeriesKey::UdpDrops], T, T.saturating_add(10_000), 1);
        assert_eq!(range.series[0].mean, [Some(300.0)]);
        assert_eq!(range.series[0].max, [Some(300.0)]);
        // A reading four seconds late speaks for each of them; one a few milliseconds late does not.
        history.note_drops(T.saturating_add(5003), [(8001, 1200)]);
        history.note_drops(T.saturating_add(6006), [(8001, 1300)]);
        let seconds = history.range(&[SeriesKey::UdpDrops], T, T.saturating_add(7000), 7);
        let held: Vec<_> = seconds.series[0]
            .mean
            .iter()
            .map(|rate| rate.map(f32::round))
            .collect();
        assert_eq!(
            held,
            [
                None,
                Some(300.0),
                Some(300.0),
                Some(300.0),
                Some(300.0),
                Some(0.0),
                Some(100.0)
            ]
        );
    }

    fn levels(slot_time: Option<u64>, behind: Option<u64>) -> Levels {
        Levels {
            slot_time_nanos: slot_time,
            finality_from_leader_micros: Some(130_000),
            behind_cluster: behind,
        }
    }

    #[test]
    fn test_levels_are_kept_beside_each_reading_of_the_host() {
        let mut history = HostHistory::new();
        history.set_levels(levels(Some(200), Some(1)));
        for second in 0..3 {
            level(&mut history, T.saturating_add(second * 1000), 0.5);
        }
        history.set_levels(levels(Some(400), Some(5)));
        level(&mut history, T.saturating_add(3000), 0.5);
        let keys = [
            SeriesKey::SlotTime,
            SeriesKey::FinalityFromLeader,
            SeriesKey::BehindCluster,
        ];
        let range = history.range(&keys, T, T.saturating_add(10_000), 1);
        let mean: Vec<_> = range.series.iter().map(|series| series.mean[0]).collect();
        let max: Vec<_> = range.series.iter().map(|series| series.max[0]).collect();
        assert_eq!(mean, [Some(250.0), Some(130_000.0), Some(2.0)]);
        assert_eq!(max, [Some(400.0), Some(130_000.0), Some(5.0)]);
    }

    #[test]
    fn test_a_level_without_a_reading_is_left_out() {
        let mut history = HostHistory::new();
        history.set_levels(levels(None, Some(0)));
        level(&mut history, T, 0.5);
        let keys = [SeriesKey::SlotTime, SeriesKey::BehindCluster];
        let range = history.range(&keys, T, T.saturating_add(10_000), 1);
        assert_eq!(range.series[0].mean, [None]);
        assert_eq!(range.series[1].mean, [Some(0.0)]);
    }

    #[test]
    fn test_no_level_stands_while_catching_up_or_before_the_tip_is_known() {
        let known = levels(Some(200), Some(1));
        assert_eq!(known.once_caught_up(false), known);
        assert_eq!(known.once_caught_up(true), Levels::default());
        assert_eq!(
            levels(Some(200), None).once_caught_up(false),
            Levels::default()
        );
    }

    /// The mean of each ten seconds from `from`.
    fn recorded_drops(history: &HostHistory, from: u64, bins: u64) -> Vec<Option<f32>> {
        history
            .range(
                &[SeriesKey::UdpDrops],
                from,
                from.saturating_add(bins.saturating_mul(10_000)),
                bins as usize,
            )
            .series
            .into_iter()
            .next()
            .unwrap()
            .mean
    }

    #[test]
    fn test_recorded_drops_count_across_a_quiet_stretch_which_reads_nought() {
        let mut history = HostHistory::new();
        history.note_recorded_drops(T, vec![(8001, 100)], false);
        // Nothing changed for forty seconds, so no line was written; then five hundred at once.
        history.note_recorded_drops(T.saturating_add(40_000), vec![(8001, 600)], false);
        assert_eq!(
            recorded_drops(&history, T, 5),
            [Some(0.0), Some(0.0), Some(0.0), Some(0.0), Some(500.0)]
        );
        let peak = history.range(&[SeriesKey::UdpDrops], T, T.saturating_add(50_000), 1);
        assert_eq!(peak.series[0].max, [Some(500.0)]);
    }

    #[test]
    fn test_recorded_lines_a_reading_apart_have_no_quiet_between_them() {
        let mut history = HostHistory::new();
        for (at, total) in [(0, 100), (1003, 130), (3009, 170)] {
            history.note_recorded_drops(T.saturating_add(at), vec![(8001, total)], false);
        }
        let seconds = history.range(&[SeriesKey::UdpDrops], T, T.saturating_add(4000), 4);
        // One reading between the last two found nothing new.
        assert_eq!(
            seconds.series[0].mean,
            [None, Some(30.0), Some(0.0), Some(40.0)]
        );
    }

    #[test]
    fn test_a_segments_opening_copy_carries_on_only_where_it_repeats_the_last_line() {
        let mut history = HostHistory::new();
        history.note_recorded_drops(T, vec![(8001, 100)], false);
        // The same process rolled over to a new segment: its copy repeats the last line.
        history.begin_segment();
        history.note_recorded_drops(T.saturating_add(30_000), vec![(8001, 100)], true);
        history.note_recorded_drops(T.saturating_add(31_000), vec![(8001, 130)], false);
        assert_eq!(
            recorded_drops(&history, T, 4),
            [Some(0.0), Some(0.0), Some(0.0), Some(15.0)]
        );
    }

    #[test]
    fn test_another_run_of_the_process_counts_from_its_own_totals() {
        let mut history = HostHistory::new();
        history.note_recorded_drops(T, vec![(8001, 40)], false);
        // Started again ten seconds on, before its totals have a baseline taken off them. Its
        // segment opens with no copy of the line, the meters not having started yet.
        let restarted = T.saturating_add(10_000);
        history.begin_segment();
        history.note_recorded_drops(restarted, vec![(8001, 5_000_050)], false);
        history.note_recorded_drops(
            restarted.saturating_add(1000),
            vec![(8001, 5_000_060)],
            false,
        );
        assert_eq!(recorded_drops(&history, T, 2), [None, Some(10.0)]);
    }

    #[test]
    fn test_a_restart_whose_totals_carry_on_reads_no_noughts_for_the_time_it_was_down() {
        let mut history = HostHistory::new();
        history.note_recorded_drops(T, vec![(8001, 0)], false);
        history.begin_segment();
        // Down for forty seconds, then nought again: nothing was measured in between.
        history.note_recorded_drops(T.saturating_add(40_000), vec![(8001, 0)], false);
        history.note_recorded_drops(T.saturating_add(41_000), vec![(8001, 20)], false);
        assert_eq!(
            recorded_drops(&history, T, 5),
            [None, None, None, None, Some(20.0)]
        );
    }

    #[test]
    fn test_a_merge_leaves_out_what_a_clock_running_ahead_stamped() {
        let two_days = (SECONDS as u64).saturating_mul(SECOND_MILLIS);
        let mut read_back = HostHistory::new();
        level(&mut read_back, T, 0.4);
        // Six days on, in a place of its own.
        level(
            &mut read_back,
            T.saturating_add(two_days.saturating_mul(3))
                .saturating_add(50_000),
            0.9,
        );
        let mut live = HostHistory::new();
        live.merge(&read_back, T.saturating_add(60_000));
        let range = live.range(&[SeriesKey::Cpu], T, T.saturating_add(10_000), 1);
        assert_eq!(range.series[0].mean, [Some(0.4)]);
        assert_eq!(range.held_from, Some(T));
    }

    #[test]
    fn test_recorded_drops_after_a_long_silence_count_nothing_of_it() {
        let mut history = HostHistory::new();
        history.note_recorded_drops(T, vec![(8001, 40)], false);
        let later = T
            .saturating_add(MAX_RECORDED_QUIET_MILLIS)
            .saturating_add(10_000);
        history.note_recorded_drops(later, vec![(8001, 900)], false);
        let range = history.range(&[SeriesKey::UdpDrops], T, later.saturating_add(10_000), 240);
        assert!(range.series[0].mean.iter().all(Option::is_none));
    }

    #[test]
    fn test_a_segments_opening_copy_of_the_host_and_network_is_not_read_twice() {
        let mut history = HostHistory::new();
        let host = serde_json::to_string(&host()).unwrap();
        let network = r#"{"received_per_second":600,"sent_per_second":400}"#;
        assert_eq!(history.note_recorded(T, "host", &host, true), Some(true));
        assert_eq!(
            history.note_recorded(T, "network", network, true),
            Some(true)
        );
        let range = history.range(
            &[SeriesKey::Cpu, SeriesKey::NetIn],
            T,
            T.saturating_add(10_000),
            1,
        );
        assert_eq!(range.held_from, None);
        assert_eq!(
            history.note_recorded(T, "ingest_paths", "[1,2", true),
            Some(false)
        );
    }

    #[test]
    fn test_series_keys_are_named_in_snake_case_on_the_wire() {
        let keys: Vec<SeriesKey> =
            serde_json::from_str(r#"["cpu","udp_drops","failed_tps","slot_time","finality_from_leader","behind_cluster"]"#)
                .unwrap();
        assert_eq!(
            keys,
            [
                SeriesKey::Cpu,
                SeriesKey::UdpDrops,
                SeriesKey::FailedTps,
                SeriesKey::SlotTime,
                SeriesKey::FinalityFromLeader,
                SeriesKey::BehindCluster
            ]
        );
        assert!(serde_json::from_str::<Vec<SeriesKey>>(r#"["swap"]"#).is_err());
        assert_eq!(SeriesKey::LedgerBusy as usize, SERIES.saturating_sub(1));
    }
}
