//! Owns the dashboard's threads. The server and a boot-progress thread start
//! early in validator startup; the collector and meters attach once bank forks
//! and the blockstore exist.

use {
    crate::{
        collect::{
            Collector, CollectorShared, EpochInfo, FAILED_UNREAD, Replies, system_time_nanos,
        },
        config::DashboardConfig,
        context::{DashboardContext, StartProgress},
        history::{PACKED_SLOTS, SlotHistory},
        host_history::HostHistory,
        meters::{METER_INTERVAL, Meters},
        metrics_tap::MetricsTap,
        proto::{Publisher, TOPIC_SUMMARY},
        refill::{self, Refilled},
        rewind_log::{Recorder, RewindLog, Settings},
        server,
        startup::{GossipReadyReceiver, StartupPublisher, gossip_stake},
        tips::TipMeter,
        validator_info::ValidatorInfoCache,
    },
    solana_core::validator::ValidatorStartProgress,
    solana_pubkey::Pubkey,
    solana_rpc::optimistically_confirmed_bank_tracker::BankNotificationReceiver,
    solana_time_utils::timestamp,
    std::{
        io,
        sync::{
            Arc, RwLock,
            atomic::{AtomicBool, AtomicU64, Ordering},
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant, SystemTime},
    },
    tokio::{net::TcpListener, runtime::Builder},
};

/// Shares the process with replay and banking; two is generous for socket writes.
const RUNTIME_THREADS: usize = 2;

/// Rows merged at a time, the lock let go between so `slot.range` is answered meanwhile.
const MERGE_CHUNK: usize = 4096;

/// Slots read back below rooted that the collector has the ledger judge, the newest first.
const MAX_UNSETTLED: usize = 16_384;

/// Merges the rows a recording read back as into the history in use, a chunk at a time.
fn merge_slots(history: &RwLock<SlotHistory>, read_back: &SlotHistory) -> usize {
    let capacity = read_back.capacity();
    let mut taken = 0usize;
    let mut from = 0usize;
    while from < capacity {
        if let Ok(mut history) = history.write() {
            taken = taken.saturating_add(history.merge_read_back(read_back, from, MERGE_CHUNK));
        }
        from = from.saturating_add(MERGE_CHUNK);
    }
    taken
}

const BOOT_POLL: Duration = Duration::from_millis(250);

/// Fast enough that a slot never passes between two samples, which the slot ring depends on.
const POLL_INTERVAL: Duration = Duration::from_millis(200);

pub struct DashboardService {
    exit: Arc<AtomicBool>,
    attached: Arc<AtomicBool>,
    publisher: Arc<Publisher>,
    startup_progress: StartProgress,
    started: SystemTime,
    /// Watched from `start` so the boot sequence is counted too.
    metrics_tap: Arc<MetricsTap>,
    startup: Arc<std::sync::Mutex<StartupPublisher>>,
    tip_payment_program_id: Option<Pubkey>,
    commission_bps: Option<u16>,
    history: Arc<RwLock<SlotHistory>>,
    host_history: Arc<RwLock<HostHistory>>,
    info_cache: Arc<RwLock<ValidatorInfoCache>>,
    epochs: Arc<RwLock<Vec<EpochInfo>>>,
    replies: Arc<Replies>,
    server: Option<JoinHandle<()>>,
    boot: Option<JoinHandle<()>>,
    collector: Option<JoinHandle<()>>,
    meters: Option<JoinHandle<()>>,
    info_loader: Option<JoinHandle<()>>,
    recorder: Option<JoinHandle<()>>,
    filler: Option<JoinHandle<()>>,
    /// Handed to the collector on attach.
    refill: Option<crossbeam_channel::Receiver<Refilled>>,
}

impl DashboardService {
    /// Binds the listener and serves startup progress until [`DashboardService::attach`]; fails
    /// only to bind. `gossip_ready` hands over gossip and bank forks before the supermajority wait.
    pub fn start(
        config: DashboardConfig,
        startup_progress: StartProgress,
        exit: Arc<AtomicBool>,
        gossip_ready: Option<GossipReadyReceiver>,
    ) -> io::Result<Self> {
        let publisher = Arc::new(Publisher::new());
        let started = SystemTime::now();
        publisher.publish(
            TOPIC_SUMMARY,
            "startup_time_nanos",
            &system_time_nanos(started),
        );
        let metrics_tap = MetricsTap::install();
        let history = Arc::new(RwLock::new(SlotHistory::new(PACKED_SLOTS)));
        // The server answers requests out of it and starts first.
        let info_cache = Arc::new(RwLock::new(ValidatorInfoCache::default()));
        let epochs: Arc<RwLock<Vec<EpochInfo>>> = Arc::new(RwLock::new(Vec::new()));
        let replies = Arc::new(Replies {
            tap: metrics_tap.clone(),
            ..Replies::default()
        });
        let attached = Arc::new(AtomicBool::new(false));
        let startup = Arc::new(std::sync::Mutex::new(StartupPublisher::default()));
        // A directory that cannot be used costs the recording, not the validator.
        let rewind = config
            .history_dir
            .as_ref()
            .and_then(|dir| match RewindLog::open(dir) {
                Ok(log) => {
                    log::info!("dashboard: recording the feed to {}", dir.display());
                    Some(Arc::new(log))
                }
                Err(err) => {
                    log::error!("dashboard: not recording to {}: {err}", dir.display());
                    None
                }
            });

        let host_history = Arc::new(RwLock::new(HostHistory::new()));

        // Listed before the recorder opens a segment of its own.
        let (refill, filler) = match &rewind {
            Some(rewind_log) => {
                let segments = rewind_log.range();
                let rewind_log = rewind_log.clone();
                let exit = exit.clone();
                let host_history = host_history.clone();
                let history = history.clone();
                let (sender, receiver) = crossbeam_channel::bounded(1);
                let filler = thread::Builder::new()
                    .name("solDashFill".to_string())
                    .spawn(move || {
                        let started = Instant::now();
                        let mut refilled =
                            refill::read(&rewind_log, &segments, || exit.load(Ordering::Relaxed));
                        // Behind whatever the meters have read while this ran, and not kept
                        // for the collector, which has no use for it.
                        if let Some(read_back) = refilled.host.take()
                            && let Ok(mut history) = host_history.write()
                        {
                            history.merge(&read_back, timestamp());
                        }
                        let (rows, entries) = match refilled.slots.take() {
                            Some(fill) => (
                                merge_slots(&history, fill.read_back.history()),
                                fill.entries,
                            ),
                            None => (0, 0),
                        };
                        if let Ok(history) = history.read() {
                            refilled.unsettled = history.unsettled(MAX_UNSETTLED);
                        }
                        log::info!(
                            "dashboard: read back {} blocks, {} turns and {rows} slot rows from \
                             {entries} slot entries in {} segments in {:?}, {} lines unread, {} \
                             slots left to judge",
                            refilled.blocks.len(),
                            refilled.turns.len(),
                            refilled.segments,
                            started.elapsed(),
                            refilled.unread,
                            refilled.unsettled.len(),
                        );
                        let _ = sender.send(refilled);
                    })?;
                (Some(receiver), Some(filler))
            }
            None => (None, None),
        };

        let runtime = Builder::new_multi_thread()
            .worker_threads(RUNTIME_THREADS)
            .thread_name("solDashRt")
            .enable_all()
            .build()?;
        let listener = runtime.block_on(async { TcpListener::bind(config.listen_addr).await })?;
        log::info!(
            "dashboard: listening on http://{} (websocket at /websocket)",
            config.listen_addr
        );

        let allowed_hosts: Arc<[String]> = config.allowed_hosts.clone().into();
        log::info!("dashboard: answering to hosts {:?}", config.allowed_hosts);

        let server = {
            let handles = server::Handles {
                publisher: publisher.clone(),
                history: history.clone(),
                info_cache: info_cache.clone(),
                epochs: epochs.clone(),
                replies: replies.clone(),
                rewind: rewind.clone(),
                host: host_history.clone(),
            };
            let exit = exit.clone();
            thread::Builder::new()
                .name("solDashSrv".to_string())
                .spawn(move || {
                    runtime.block_on(async move {
                        tokio::select! {
                            _ = server::serve(listener, handles, allowed_hosts) => {}
                            _ = wait_for_exit(exit) => {}
                        }
                    });
                })?
        };

        let boot = {
            let publisher = publisher.clone();
            let exit = exit.clone();
            let attached = attached.clone();
            let startup_progress = startup_progress.clone();
            let startup = startup.clone();
            let metrics_tap = metrics_tap.clone();
            let info_cache = info_cache.clone();
            thread::Builder::new()
                .name("solDashBoot".to_string())
                .spawn(move || {
                    let mut handles = None;
                    while !attached.load(Ordering::Relaxed) && !exit.load(Ordering::Relaxed) {
                        let progress = *startup_progress.read().unwrap();
                        startup.lock().unwrap().publish(
                            &publisher,
                            progress,
                            metrics_tap.stake_in_gossip(),
                        );

                        // Names are read once the snapshot bank exists, which is
                        // before the wait and long before the collector's own pass.
                        if handles.is_none() {
                            handles = gossip_ready
                                .as_ref()
                                .and_then(|receiver| receiver.try_recv().ok());
                            if let Some((cluster_info, bank_forks)) = &handles {
                                let bank = bank_forks.read().unwrap().root_bank();
                                let entries = crate::validator_info::scan_all(&bank);
                                let found = entries.len();
                                let loaded =
                                    info_cache.write().unwrap().merge(bank.slot(), entries);
                                log::info!(
                                    "dashboard: read validator info before the wait, {found} \
                                     accounts, {loaded} cached"
                                );
                                let identity = cluster_info.id();
                                let (name, icon) = info_cache
                                    .read()
                                    .unwrap()
                                    .get(&identity)
                                    .map_or((None, None), |info| {
                                        (info.name.clone(), info.icon_url.clone())
                                    });
                                publisher.publish(
                                    TOPIC_SUMMARY,
                                    "identity_key",
                                    &identity.to_string(),
                                );
                                publisher.publish(TOPIC_SUMMARY, "identity_name", &name);
                                publisher.publish(TOPIC_SUMMARY, "identity_icon", &icon);
                            }
                        }
                        let waiting = matches!(
                            progress,
                            ValidatorStartProgress::WaitingForSupermajority { .. }
                        );
                        let stake = handles.as_ref().filter(|_| waiting).map(
                            |(cluster_info, bank_forks)| {
                                let bank = bank_forks.read().unwrap().root_bank();
                                gossip_stake(cluster_info, &bank, &info_cache.read().unwrap())
                            },
                        );
                        startup.lock().unwrap().publish_gossip(&publisher, stake);
                        thread::sleep(BOOT_POLL);
                    }
                    startup.lock().unwrap().publish_gossip(&publisher, None);
                })?
        };

        // Started here so the boot is recorded too.
        let recorder = match rewind {
            Some(log) => {
                let recorder = Recorder::new(
                    log,
                    publisher.clone(),
                    Settings::default(),
                    Box::new(timestamp),
                );
                let exit = exit.clone();
                Some(
                    thread::Builder::new()
                        .name("solDashRec".to_string())
                        .spawn(move || recorder.run(&exit))?,
                )
            }
            None => None,
        };

        Ok(Self {
            exit,
            attached,
            publisher,
            startup_progress,
            started,
            metrics_tap,
            startup,
            tip_payment_program_id: config.tip_payment_program_id,
            commission_bps: config.commission_bps,
            history,
            host_history,
            info_cache,
            epochs,
            replies,
            server: Some(server),
            boot: Some(boot),
            collector: None,
            meters: None,
            info_loader: None,
            recorder,
            filler,
            refill,
        })
    }

    pub fn attach(
        &mut self,
        context: DashboardContext,
        frozen_banks: Option<BankNotificationReceiver>,
    ) -> io::Result<()> {
        let info_cache = self.info_cache.clone();
        let failed_total = Arc::new(AtomicU64::new(FAILED_UNREAD));

        self.info_loader = Some({
            let context = context.clone();
            let info_cache = info_cache.clone();
            thread::Builder::new()
                .name("solDashInfo".to_string())
                .spawn(move || {
                    let bank = context.bank_forks.read().unwrap().root_bank();
                    let started = std::time::Instant::now();
                    let entries = crate::validator_info::scan_all(&bank);
                    let found = entries.len();
                    let loaded = info_cache.write().unwrap().merge(bank.slot(), entries);
                    log::info!(
                        "dashboard: read validator info in {:?}, {found} accounts, {loaded} cached",
                        started.elapsed()
                    );
                })?
        });

        self.meters = Some({
            let exit = self.exit.clone();
            let publisher = self.publisher.clone();
            let startup_progress = self.startup_progress.clone();
            let started = self.started;
            let context = context.clone();
            let metrics_tap = self.metrics_tap.clone();
            let failed_total = failed_total.clone();
            let host_history = self.host_history.clone();
            thread::Builder::new()
                .name("solDashMeter".to_string())
                .spawn(move || {
                    let mut meters = Meters::new(
                        context,
                        publisher,
                        startup_progress,
                        started,
                        metrics_tap,
                        failed_total,
                    );
                    meters.keep_host_history(host_history);
                    while !exit.load(Ordering::Relaxed) {
                        meters.tick();
                        thread::sleep(METER_INTERVAL);
                    }
                })?
        });

        self.collector = Some({
            let exit = self.exit.clone();
            let publisher = self.publisher.clone();
            let history = self.history.clone();
            let epochs = self.epochs.clone();
            let replies = self.replies.clone();
            let startup_progress = self.startup_progress.clone();
            let startup = self.startup.clone();
            let metrics_tap = self.metrics_tap.clone();
            let tips = self.tip_payment_program_id.as_ref().map(TipMeter::new);
            let commission_bps = self.commission_bps;
            let refill = self.refill.take();
            let host_history = self.host_history.clone();
            thread::Builder::new()
                .name("solDashColl".to_string())
                .spawn(move || {
                    let shared = CollectorShared {
                        publisher,
                        info_cache,
                        history,
                        epochs,
                        replies,
                        startup_progress,
                        startup,
                        metrics_tap,
                        failed_total,
                        host_history,
                    };
                    let mut collector =
                        Collector::new(context, shared, tips, commission_bps, frozen_banks);
                    if let Some(refill) = refill {
                        collector.refill_from(refill);
                    }
                    collector.publish_static();
                    while !exit.load(Ordering::Relaxed) {
                        collector.tick();
                        thread::sleep(POLL_INTERVAL);
                    }
                })?
        });

        // Set last: the boot thread must not stop before the collector exists,
        // or startup progress would go stale in the gap.
        self.attached.store(true, Ordering::Relaxed);
        Ok(())
    }

    pub fn join(mut self) -> thread::Result<()> {
        for handle in [
            self.collector.take(),
            self.meters.take(),
            self.boot.take(),
            self.server.take(),
            self.info_loader.take(),
            self.recorder.take(),
            self.filler.take(),
        ]
        .into_iter()
        .flatten()
        {
            handle.join()?;
        }
        Ok(())
    }
}

async fn wait_for_exit(exit: Arc<AtomicBool>) {
    while !exit.load(Ordering::Relaxed) {
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

#[cfg(test)]
mod tests {
    use {
        super::*,
        crate::{fixture::fixture, host_history::SeriesKey},
        solana_core::validator::ValidatorStartProgress,
        std::sync::mpsc,
    };

    #[test]
    fn test_service_exit() {
        let harness = fixture();
        let exit = Arc::new(AtomicBool::new(false));
        let config = DashboardConfig {
            listen_addr: "127.0.0.1:0".parse().unwrap(),
            allowed_hosts: Vec::new(),
            tip_payment_program_id: None,
            commission_bps: None,
            history_dir: None,
        };
        let mut service = DashboardService::start(
            config,
            Arc::new(RwLock::new(ValidatorStartProgress::Running)),
            exit.clone(),
            None,
        )
        .unwrap();
        service.attach(harness.ctx.clone(), None).unwrap();

        exit.store(true, Ordering::Relaxed);
        // Joined on a helper thread so a regression fails instead of hanging.
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || sender.send(service.join()));
        receiver
            .recv_timeout(Duration::from_secs(10))
            .expect("the dashboard did not stop within ten seconds")
            .unwrap();
    }

    fn config(history_dir: Option<std::path::PathBuf>) -> DashboardConfig {
        DashboardConfig {
            history_dir,
            ..DashboardConfig::new("127.0.0.1:0".parse().unwrap())
        }
    }

    #[test]
    fn test_without_a_history_dir_nothing_records() {
        let exit = Arc::new(AtomicBool::new(false));
        let service = DashboardService::start(
            config(None),
            Arc::new(RwLock::new(ValidatorStartProgress::Running)),
            exit.clone(),
            None,
        )
        .unwrap();
        assert!(service.recorder.is_none());
        assert_eq!(service.publisher.subscriber_count(), 0);
        exit.store(true, Ordering::Relaxed);
        service.join().unwrap();
    }

    #[test]
    fn test_a_history_dir_is_recorded_into_and_the_recorder_stops() {
        let dir = tempfile::tempdir().unwrap();
        let exit = Arc::new(AtomicBool::new(false));
        let service = DashboardService::start(
            config(Some(dir.path().join("rewind"))),
            Arc::new(RwLock::new(ValidatorStartProgress::Running)),
            exit.clone(),
            None,
        )
        .unwrap();
        assert!(service.recorder.is_some());
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let recorded = || {
            std::fs::read_dir(dir.path().join("rewind"))
                .map(|entries| entries.count() > 0)
                .unwrap_or(false)
        };
        while !recorded() && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(recorded());
        exit.store(true, Ordering::Relaxed);
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || sender.send(service.join()));
        receiver
            .recv_timeout(Duration::from_secs(10))
            .expect("the dashboard did not stop within ten seconds")
            .unwrap();
    }

    #[test]
    fn test_what_was_recorded_before_a_restart_is_read_back() {
        let dir = tempfile::tempdir().unwrap();
        let rewind = dir.path().join("rewind");
        {
            let log = Arc::new(RewindLog::open(&rewind).unwrap());
            let publisher = Arc::new(Publisher::new());
            let mut recorder = Recorder::new(
                log,
                publisher.clone(),
                Settings::default(),
                Box::new(timestamp),
            );
            recorder.step();
            let block = crate::produced::sample_block(7);
            publisher.publish_update(TOPIC_SUMMARY, "produced_block", 7, &block);
            let network = crate::meters::Network {
                received_per_second: 900,
                sent_per_second: 0,
            };
            publisher.publish(TOPIC_SUMMARY, "network", &network);
            recorder.step();
            recorder.close();
        }
        let harness = fixture();
        let exit = Arc::new(AtomicBool::new(false));
        let mut service = DashboardService::start(
            config(Some(rewind)),
            Arc::new(RwLock::new(ValidatorStartProgress::Running)),
            exit.clone(),
            None,
        )
        .unwrap();
        service.attach(harness.ctx.clone(), None).unwrap();
        let replies = service.replies.clone();
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let held = || replies.produced.read().unwrap().contains(7);
        while !held() && std::time::Instant::now() < deadline {
            thread::sleep(Duration::from_millis(20));
        }
        assert!(held(), "the recorded block was not read back");
        // Merged before the blocks are handed over, and the meters add to the same store.
        let now = timestamp();
        let traffic = service.host_history.read().unwrap().range(
            &[SeriesKey::NetIn],
            now.saturating_sub(60_000),
            now.saturating_add(10_000),
            7,
        );
        assert!(
            traffic.series[0]
                .max
                .iter()
                .flatten()
                .any(|max| *max >= 900.0),
            "{traffic:?}"
        );
        exit.store(true, Ordering::Relaxed);
        let (sender, receiver) = mpsc::channel();
        thread::spawn(move || sender.send(service.join()));
        receiver
            .recv_timeout(Duration::from_secs(10))
            .expect("the dashboard did not stop within ten seconds")
            .unwrap();
    }
}
