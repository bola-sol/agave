//! The dashboard page in its own process, fed from the validator's event streams.
//!
//! When the validator it reads exits or is replaced, it starts itself again from argv[0], since
//! the mirror and the collector hold the old validator's state.

use {
    agave_dashboard::{
        admin_socket::{self, CallError},
        ask::{AskConfig, DEFAULT_DAILY_REQUESTS, DEFAULT_DAILY_TOKENS, DEFAULT_MODEL},
        config::DashboardConfig,
        event_input::{EventInput, event_filter},
        mirror::Mirror,
        service::DashboardService,
    },
    solana_core::validator::ValidatorStartProgress,
    std::{
        net::{IpAddr, Ipv4Addr, SocketAddr},
        os::unix::{fs::PermissionsExt, process::CommandExt},
        path::{Path, PathBuf},
        process::{Command, ExitCode},
        sync::{
            Arc, RwLock,
            atomic::{AtomicBool, Ordering},
        },
        thread,
        time::{Duration, Instant},
    },
    tokio::signal::unix::{SignalKind, signal},
};

const USAGE: &str = "\
Usage: agave-dashboard --ledger <DIR> [OPTIONS]

  --ledger <DIR>         The validator's ledger: its events/ and admin.rpc are read
  --port <PORT>          Port to serve the page on [default: 10999]
  --bind-address <HOST>  Address to serve on [default: 127.0.0.1]; any other address exposes
                         validator internals to anyone who can reach it
  --allowed-host <HOST>  A host name the page answers to besides IP addresses and localhost,
                         such as a proxy's; repeatable
  --history-dir <DIR>    Where the page's history is written and read back after a restart
  --poll-ms <MS>         How often the event streams are read [default: 5]
  --report-secs <SECS>   How often the streams' counts are logged [default: 10]
  --no-event-filter      Leave the validator's stream filter as it is. Without this, once the
                         validator is running the filter is replaced through admin.rpc with one
                         that turns on the streams read here
  --ask-key-file <PATH>  A file holding an Anthropic API key; the Ask page's questions then go to a
                         hosted model through this dashboard. Use a key of its own with a spend \
                     limit
  --ask-model <ID>       The model asked [default: claude-opus-5-5]
  --ask-daily-requests <N>  Questions answered a UTC day across every viewer [default: 500]
  --ask-daily-tokens <N>    Tokens spent a UTC day across every viewer [default: 2000000]
  --ask-viewer-keys      Let a viewer give the Ask page their own Anthropic key, which their \
                     browser
                         sends to Anthropic directly; the page's security policy then allows it
  --ask-client-header <NAME>  A header the proxy sets (not appends to) with each viewer's address;
                         read only from a loopback peer. Without it proxied viewers share one limit
  -h, --help             Print this";

const DEFAULT_PORT: u16 = 10999;

#[derive(Debug, PartialEq, Eq)]
struct Args {
    ledger: PathBuf,
    listen_addr: SocketAddr,
    allowed_hosts: Vec<String>,
    history_dir: Option<PathBuf>,
    poll: Duration,
    report: Duration,
    set_event_filter: bool,
    ask: Option<AskArgs>,
    ask_viewer_keys: bool,
}

#[derive(Debug, PartialEq, Eq)]
struct AskArgs {
    key_file: PathBuf,
    model: String,
    daily_requests: u32,
    daily_tokens: u64,
    client_header: Option<String>,
}

/// `None` for `--help`.
fn parse_args(args: impl IntoIterator<Item = String>) -> Result<Option<Args>, String> {
    let mut ledger = None;
    let mut port = DEFAULT_PORT;
    let mut bind_address = IpAddr::V4(Ipv4Addr::LOCALHOST);
    let mut allowed_hosts = Vec::new();
    let mut history_dir = None;
    let mut poll_ms = 5u64;
    let mut report_secs = 10u64;
    let mut set_event_filter = true;
    let mut ask_key_file = None;
    let mut ask_model = None;
    let mut ask_daily_requests = None;
    let mut ask_daily_tokens = None;
    let mut ask_client_header = None;
    let mut ask_viewer_keys = false;
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        // `--flag=value` as well as `--flag value`.
        let (flag, mut inline) = match arg.split_once('=') {
            Some((flag, value)) if flag.starts_with("--") => {
                (flag.to_string(), Some(value.to_string()))
            }
            _ => (arg, None),
        };
        let mut value = |name: &str| {
            inline
                .take()
                .or_else(|| args.next().filter(|next| !next.starts_with("--")))
                .ok_or(format!("{name} needs a value"))
        };
        match flag.as_str() {
            "--help" | "-h" => return Ok(None),
            "--ledger" => ledger = Some(PathBuf::from(value("--ledger")?)),
            "--port" => {
                port = value("--port")?
                    .parse()
                    .map_err(|err| format!("--port: {err}"))?
            }
            "--bind-address" => {
                bind_address = solana_net_utils::parse_host(&value("--bind-address")?)
                    .map_err(|err| format!("--bind-address: {err}"))?
            }
            "--allowed-host" => allowed_hosts.push(value("--allowed-host")?),
            "--history-dir" => history_dir = Some(PathBuf::from(value("--history-dir")?)),
            "--poll-ms" => {
                poll_ms = value("--poll-ms")?
                    .parse()
                    .map_err(|err| format!("--poll-ms: {err}"))?
            }
            "--report-secs" => {
                report_secs = value("--report-secs")?
                    .parse()
                    .map_err(|err| format!("--report-secs: {err}"))?
            }
            "--no-event-filter" => {
                if inline.is_some() {
                    return Err("--no-event-filter takes no value".to_string());
                }
                set_event_filter = false;
            }
            "--ask-key-file" => ask_key_file = Some(PathBuf::from(value("--ask-key-file")?)),
            "--ask-viewer-keys" => {
                if inline.is_some() {
                    return Err("--ask-viewer-keys takes no value".to_string());
                }
                ask_viewer_keys = true;
            }
            "--ask-model" => {
                let model = value("--ask-model")?;
                let fits = !model.is_empty()
                    && model.len() <= 64
                    && model
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"-._:@".contains(&byte));
                if !fits {
                    return Err(format!("--ask-model: {model:?} is not a model id"));
                }
                ask_model = Some(model);
            }
            "--ask-daily-requests" => {
                ask_daily_requests = Some(
                    value("--ask-daily-requests")?
                        .parse()
                        .map_err(|err| format!("--ask-daily-requests: {err}"))?,
                )
            }
            "--ask-daily-tokens" => {
                ask_daily_tokens = Some(
                    value("--ask-daily-tokens")?
                        .parse()
                        .map_err(|err| format!("--ask-daily-tokens: {err}"))?,
                )
            }
            "--ask-client-header" => {
                let name = value("--ask-client-header")?;
                if name.is_empty()
                    || !name
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                {
                    return Err(format!(
                        "--ask-client-header: {name:?} is not a header name"
                    ));
                }
                ask_client_header = Some(name);
            }
            other => return Err(format!("unknown argument {other}\n\n{USAGE}")),
        }
    }
    let ask = match ask_key_file {
        Some(key_file) => Some(AskArgs {
            key_file,
            model: ask_model.unwrap_or_else(|| DEFAULT_MODEL.to_string()),
            daily_requests: ask_daily_requests.unwrap_or(DEFAULT_DAILY_REQUESTS),
            daily_tokens: ask_daily_tokens.unwrap_or(DEFAULT_DAILY_TOKENS),
            client_header: ask_client_header,
        }),
        None if ask_model.is_some()
            || ask_daily_requests.is_some()
            || ask_daily_tokens.is_some()
            || ask_client_header.is_some() =>
        {
            return Err("the --ask-* flags need --ask-key-file".to_string());
        }
        None => None,
    };
    Ok(Some(Args {
        ledger: ledger.ok_or(format!("--ledger is required\n\n{USAGE}"))?,
        listen_addr: SocketAddr::new(bind_address, port),
        allowed_hosts,
        history_dir,
        poll: Duration::from_millis(poll_ms.max(1)),
        report: Duration::from_secs(report_secs.max(1)),
        set_event_filter,
        ask,
        ask_viewer_keys,
    }))
}

/// The key from its file, trimmed. A file others can read is used with a warning.
fn read_ask_key(path: &Path) -> Result<String, String> {
    let shown = path.display();
    let key =
        std::fs::read_to_string(path).map_err(|err| format!("--ask-key-file {shown}: {err}"))?;
    let key = key.trim();
    if key.is_empty() || key.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("--ask-key-file {shown}: not a single key"));
    }
    if let Ok(meta) = std::fs::metadata(path)
        && meta.permissions().mode() & 0o077 != 0
    {
        log::warn!("dashboard: {shown} can be read by others; chmod 600 it");
    }
    Ok(key.to_string())
}

/// True when SIGHUP was ignored at start, as under `nohup`.
fn hangup_ignored() -> bool {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|status| {
            status
                .lines()
                .find_map(|line| line.strip_prefix("SigIgn:"))
                .and_then(|mask| u64::from_str_radix(mask.trim(), 16).ok())
        })
        .is_some_and(|mask| mask & 1 != 0)
}

/// Sets `stop` and `signalled` on SIGTERM, SIGINT or SIGHUP, so a closed terminal also drops the
/// subscribers. SIGHUP is left alone when it was ignored at start, so `nohup` keeps it running.
fn watch_signals(
    stop: Arc<AtomicBool>,
    signalled: Arc<AtomicBool>,
) -> std::io::Result<thread::JoinHandle<()>> {
    let watch_hangup = !hangup_ignored();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    thread::Builder::new()
        .name("evDashSig".to_string())
        .spawn(move || {
            runtime.block_on(async move {
                let (Ok(mut term), Ok(mut int)) = (
                    signal(SignalKind::terminate()),
                    signal(SignalKind::interrupt()),
                ) else {
                    log::error!("events: no signal handlers");
                    return;
                };
                let mut hup = watch_hangup
                    .then(|| signal(SignalKind::hangup()))
                    .transpose()
                    .unwrap_or_else(|err| {
                        log::error!("events: no SIGHUP handler: {err}");
                        None
                    });
                let hangup = async {
                    match hup.as_mut() {
                        Some(hup) => hup.recv().await,
                        None => std::future::pending().await,
                    }
                };
                tokio::select! {
                    _ = term.recv() => log::info!("events: SIGTERM"),
                    _ = int.recv() => log::info!("events: SIGINT"),
                    _ = hangup => log::info!("events: SIGHUP"),
                }
                signalled.store(true, Ordering::Relaxed);
                stop.store(true, Ordering::Relaxed);
            });
        })
}

fn main() -> ExitCode {
    agave_logger::setup_with_default("info");
    let args = match parse_args(std::env::args().skip(1)) {
        Ok(Some(args)) => args,
        Ok(None) => {
            println!("{USAGE}");
            return ExitCode::SUCCESS;
        }
        Err(err) => {
            eprintln!("{err}");
            return ExitCode::FAILURE;
        }
    };

    let exit = Arc::new(AtomicBool::new(false));
    let start_progress = Arc::new(RwLock::new(ValidatorStartProgress::default()));
    let addr = args.listen_addr;
    let mut config = DashboardConfig::new(addr);
    // Added to the defaults rather than replacing them, so a proxied page stays reachable on the
    // box it runs on.
    config
        .allowed_hosts
        .extend(args.allowed_hosts.iter().cloned());
    config.history_dir = args.history_dir.clone();
    config.ask_viewer_keys = args.ask_viewer_keys;
    if let Some(ask) = &args.ask {
        let key = match read_ask_key(&ask.key_file) {
            Ok(key) => key,
            Err(err) => {
                eprintln!("{err}");
                return ExitCode::FAILURE;
            }
        };
        config.ask = Some(AskConfig {
            key,
            model: ask.model.clone(),
            daily_requests: ask.daily_requests,
            daily_tokens: ask.daily_tokens,
            client_header: ask.client_header.clone(),
        });
    }
    let mut service =
        match DashboardService::start(config, start_progress.clone(), exit.clone(), None) {
            Ok(service) => service,
            Err(err) => {
                eprintln!("dashboard on {addr}: {err}");
                return ExitCode::FAILURE;
            }
        };
    // A signal also cancels a start again that is under way.
    let signalled = Arc::new(AtomicBool::new(false));
    if let Err(err) = watch_signals(exit.clone(), signalled.clone()) {
        eprintln!("signals: {err}");
        return ExitCode::FAILURE;
    }
    log::info!(
        "dashboard on http://{addr}, reading {}",
        args.ledger.display()
    );

    let mirror = Arc::new(Mirror::new(start_progress.clone()));
    if let Some(dir) = &args.history_dir {
        mirror.keep_caught_up_in(dir);
    }
    service.report_startup_from(mirror.reported());
    let ledger = args.ledger.clone();
    let mut input = EventInput::new(ledger.join("events"), mirror.clone(), service.metrics_tap());
    let mut filter_send = args
        .set_event_filter
        .then(|| FilterSend::new(event_filter(&input.stream_names())));
    let mut admin_read: Option<Instant> = None;
    let mut admin_pid = None;
    let mut attached = false;
    let mut last_report = Instant::now();
    let mut watch = ValidatorWatch::default();
    let mut restart = false;
    while !exit.load(Ordering::Relaxed) {
        let now = Instant::now();
        input.connect(now);
        input.drain();
        // Phases before the validator's event system exists come from its admin socket.
        if !mirror.progress_reported()
            && admin_read.is_none_or(|at| now.duration_since(at) >= ADMIN_POLL)
        {
            admin_read = Some(now);
            if let Some(progress) = admin_socket::start_progress(&ledger) {
                // First, so the first phase can be timed from the validator's start.
                if admin_pid.is_none() {
                    admin_pid = admin_socket::pid(&ledger);
                    // The validator's memory, threads and start time while it starts.
                    if let Some(pid) = admin_pid {
                        agave_dashboard::host_stats::read_process(pid);
                    }
                }
                *start_progress.write().unwrap() = progress;
                mirror.reported().write().unwrap().readings = true;
            }
        }
        // Once per process: a validator restart starts this process again.
        if let Some(send) = filter_send.as_mut().filter(|send| send.due(now)) {
            let result = admin_socket::set_event_filter(&ledger, &send.filter);
            if let Some((level, line)) = send.step(result, now) {
                log::log!(level, "{line}");
            }
        }
        if watch.gone(mirror.validator_pid().or(admin_pid), now) {
            log::info!("events: the validator exited or was replaced; starting again");
            restart = true;
            break;
        }
        // The collector starts once the mirror holds what it reads once; see `Mirror::ready`.
        if !attached && mirror.ready() {
            mirror.drop_backlog();
            match service.attach_source(mirror.clone()) {
                Ok(()) => {
                    attached = true;
                    log::info!("events: collector attached");
                }
                Err(err) => log::error!("events: attach: {err}"),
            }
        }
        if now.duration_since(last_report) >= args.report {
            last_report = now;
            log::info!("\n{}", input.report());
        }
        thread::sleep(args.poll);
    }

    log::info!("\n{}", input.report());
    input.disconnect();
    log::info!("events: subscribers dropped");
    if restart {
        exit.store(true, Ordering::Relaxed);
    }
    if service.join().is_err() {
        log::error!("events: a dashboard thread panicked");
    }
    if restart && !signalled.load(Ordering::Relaxed) {
        let mut argv = std::env::args_os();
        let program = argv.next().unwrap_or_else(|| "agave-dashboard".into());
        let err = Command::new(program).args(argv).exec();
        log::error!("events: could not start again: {err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

/// How often the validator's process is looked for.
const WATCH_EVERY: Duration = Duration::from_secs(1);
/// How often the admin socket is asked the start phase.
const ADMIN_POLL: Duration = Duration::from_millis(250);

/// How often the stream filter is offered while the validator refuses it.
const FILTER_RETRY: Duration = Duration::from_secs(1);
/// The validator's refusal before its start completes; its code also marks a filter it cannot parse.
const NOT_YET: (i64, &str) = (-32602, "Retry once validator start up is complete");

/// Sets the validator's stream filter through its admin socket, which it accepts only once running.
struct FilterSend {
    filter: String,
    tried: Option<Instant>,
    done: bool,
    said_waiting: bool,
    said_denied: bool,
}

impl FilterSend {
    fn new(filter: String) -> Self {
        Self {
            filter,
            tried: None,
            done: false,
            said_waiting: false,
            said_denied: false,
        }
    }

    fn due(&self, now: Instant) -> bool {
        !self.done
            && self
                .tried
                .is_none_or(|at| now.duration_since(at) >= FILTER_RETRY)
    }

    /// Takes one attempt's result; the line to log, if any.
    fn step(
        &mut self,
        result: Result<(), CallError>,
        now: Instant,
    ) -> Option<(log::Level, String)> {
        self.tried = Some(now);
        match result {
            Ok(()) => {
                self.done = true;
                Some((
                    log::Level::Info,
                    format!(
                        "events: stream filter set through admin.rpc: {}",
                        self.filter
                    ),
                ))
            }
            Err(CallError::Refused { code, message }) if (code, message.as_str()) == NOT_YET => {
                (!std::mem::replace(&mut self.said_waiting, true)).then(|| {
                    (
                        log::Level::Info,
                        format!("events: stream filter not taken yet: {message}"),
                    )
                })
            }
            Err(CallError::Refused { code, message }) => {
                self.done = true;
                Some((
                    log::Level::Warn,
                    format!("events: stream filter refused ({code}): {message}"),
                ))
            }
            Err(CallError::Unreachable(std::io::ErrorKind::PermissionDenied)) => {
                (!std::mem::replace(&mut self.said_denied, true)).then(|| {
                    (
                        log::Level::Warn,
                        "events: no write access to admin.rpc, so the stream filter is not set"
                            .to_string(),
                    )
                })
            }
            Err(CallError::Unreachable(_)) => None,
        }
    }
}

/// Follows the validator's process id, from its node info, start progress or admin socket.
#[derive(Default)]
struct ValidatorWatch {
    pid: Option<u32>,
    /// Whether `/proc` showed the process, so a validator in another pid namespace is not taken
    /// for gone.
    visible: bool,
    checked: Option<Instant>,
}

impl ValidatorWatch {
    /// True once the watched validator's process has exited, or another validator's process id
    /// has arrived.
    fn gone(&mut self, pid: Option<u32>, now: Instant) -> bool {
        if self
            .checked
            .is_some_and(|at| now.duration_since(at) < WATCH_EVERY)
        {
            return false;
        }
        self.checked = Some(now);
        let Some(pid) = pid else {
            return false;
        };
        let alive = Path::new("/proc").join(pid.to_string()).exists();
        match self.pid {
            None => {
                self.pid = Some(pid);
                self.visible = alive;
                false
            }
            Some(held) if held != pid => true,
            Some(_) => self.visible && !alive,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(args: &[&str]) -> Result<Option<Args>, String> {
        parse_args(args.iter().map(|arg| arg.to_string()))
    }

    #[test]
    fn test_only_the_ledger_is_required() {
        let args = parsed(&["--ledger", "/ledger"]).unwrap().unwrap();
        assert_eq!(args.ledger, PathBuf::from("/ledger"));
        assert_eq!(
            args.listen_addr,
            SocketAddr::from((Ipv4Addr::LOCALHOST, DEFAULT_PORT))
        );
        assert!(args.allowed_hosts.is_empty());
        assert_eq!(args.history_dir, None);
        assert_eq!(args.ask, None);
        assert!(!args.ask_viewer_keys);
        assert!(parsed(&[]).unwrap_err().starts_with("--ledger is required"));
    }

    #[test]
    fn test_ask_flags_are_read_with_their_defaults() {
        let args = parsed(&["--ledger", "/l", "--ask-key-file", "/k"])
            .unwrap()
            .unwrap();
        assert_eq!(
            args.ask,
            Some(AskArgs {
                key_file: PathBuf::from("/k"),
                model: DEFAULT_MODEL.to_string(),
                daily_requests: DEFAULT_DAILY_REQUESTS,
                daily_tokens: DEFAULT_DAILY_TOKENS,
                client_header: None,
            })
        );
        let args = parsed(&[
            "--ledger",
            "/l",
            "--ask-key-file=/k",
            "--ask-model",
            "claude-sonnet-5-5",
            "--ask-daily-requests",
            "50",
            "--ask-daily-tokens",
            "100000",
            "--ask-client-header",
            "X-Forwarded-For",
        ])
        .unwrap()
        .unwrap();
        let ask = args.ask.unwrap();
        assert_eq!(ask.model, "claude-sonnet-5-5");
        assert_eq!((ask.daily_requests, ask.daily_tokens), (50, 100_000));
        assert_eq!(ask.client_header.as_deref(), Some("X-Forwarded-For"));
    }

    #[test]
    fn test_ask_flags_without_a_key_file_or_with_bad_values_are_refused() {
        assert!(parsed(&["--ledger", "/l", "--ask-model", "claude-opus-5-5"]).is_err());
        assert!(
            parsed(&[
                "--ledger",
                "/l",
                "--ask-key-file",
                "/k",
                "--ask-model",
                "a b"
            ])
            .is_err()
        );
        assert!(
            parsed(&[
                "--ledger",
                "/l",
                "--ask-key-file",
                "/k",
                "--ask-client-header",
                "X:Y"
            ])
            .is_err()
        );
        assert!(
            parsed(&[
                "--ledger",
                "/l",
                "--ask-key-file",
                "/k",
                "--ask-daily-tokens",
                "-1"
            ])
            .is_err()
        );
    }

    #[test]
    fn test_viewer_keys_need_no_owner_key_and_take_no_value() {
        let args = parsed(&["--ledger", "/l", "--ask-viewer-keys"])
            .unwrap()
            .unwrap();
        assert!(args.ask_viewer_keys);
        assert_eq!(args.ask, None);
        assert!(parsed(&["--ledger", "/l", "--ask-viewer-keys=yes"]).is_err());
    }

    #[test]
    fn test_the_key_file_holds_one_key() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("key");
        std::fs::write(&file, "sk-ant-test\n").unwrap();
        assert_eq!(read_ask_key(&file).unwrap(), "sk-ant-test");
        std::fs::write(&file, "  \n").unwrap();
        assert!(read_ask_key(&file).is_err());
        std::fs::write(&file, "two keys\n").unwrap();
        assert!(read_ask_key(&file).is_err());
        assert!(read_ask_key(&dir.path().join("absent")).is_err());
    }

    #[test]
    fn test_each_flag_is_read() {
        let args = parsed(&[
            "--ledger",
            "/ledger",
            "--port",
            "3011",
            "--bind-address",
            "10.0.0.2",
            "--allowed-host",
            "a.example",
            "--allowed-host",
            "b.example",
            "--history-dir",
            "/history",
            "--poll-ms",
            "0",
            "--report-secs",
            "30",
        ])
        .unwrap()
        .unwrap();
        assert_eq!(args.listen_addr, "10.0.0.2:3011".parse().unwrap());
        assert_eq!(args.allowed_hosts, ["a.example", "b.example"]);
        assert_eq!(args.history_dir, Some(PathBuf::from("/history")));
        assert_eq!(args.poll, Duration::from_millis(1));
        assert_eq!(args.report, Duration::from_secs(30));
        assert!(args.set_event_filter);
        let args = parsed(&["--ledger", "/l", "--no-event-filter"])
            .unwrap()
            .unwrap();
        assert!(!args.set_event_filter);
    }

    #[test]
    fn test_old_and_unknown_flags_are_refused() {
        assert!(parsed(&["--ledger", "/l", "--events-dir", "/l/events"]).is_err());
        assert!(parsed(&["--ledger", "/l", "--leave-handles"]).is_err());
        assert!(parsed(&["--ledger"]).is_err());
        assert!(parsed(&["--ledger", "--port", "3011"]).is_err());
        assert!(parsed(&["--ledger", "/l", "--port", "ten"]).is_err());
        assert!(parsed(&["--ledger", "/l", "--bind-address", "::1"]).is_err());
        assert!(parsed(&["--ledger", "/l", "--no-event-filter=1"]).is_err());
        assert_eq!(parsed(&["--help"]), Ok(None));
    }

    #[test]
    fn test_a_value_can_follow_an_equals_sign() {
        let args = parsed(&["--ledger=/ledger", "--port=3011"])
            .unwrap()
            .unwrap();
        assert_eq!(args.ledger, PathBuf::from("/ledger"));
        assert_eq!(args.listen_addr.port(), 3011);
    }

    #[test]
    fn test_the_filter_is_offered_until_taken() {
        let start = Instant::now();
        let later = |secs| start + Duration::from_secs(secs);
        let not_yet = || {
            Err(CallError::Refused {
                code: NOT_YET.0,
                message: NOT_YET.1.to_string(),
            })
        };
        let mut send = FilterSend::new("off,a.b=on".to_string());
        assert!(send.due(start));
        assert!(
            send.step(
                Err(CallError::Unreachable(std::io::ErrorKind::NotFound)),
                start
            )
            .is_none()
        );
        assert!(!send.due(start + Duration::from_millis(500)));
        assert!(send.due(later(1)));
        assert_eq!(send.step(not_yet(), later(1)).unwrap().0, log::Level::Info);
        assert!(send.step(not_yet(), later(2)).is_none());
        let (level, line) = send.step(Ok(()), later(3)).unwrap();
        assert_eq!(level, log::Level::Info);
        assert!(line.ends_with("off,a.b=on"));
        assert!(!send.due(later(10)));

        let mut send = FilterSend::new("off".to_string());
        let denied = || Err(CallError::Unreachable(std::io::ErrorKind::PermissionDenied));
        assert_eq!(send.step(denied(), start).unwrap().0, log::Level::Warn);
        assert!(send.step(denied(), later(1)).is_none());
        assert!(send.due(later(2)));
        let unknown = Err(CallError::Refused {
            code: -32601,
            message: "Method not found".to_string(),
        });
        assert_eq!(send.step(unknown, later(2)).unwrap().0, log::Level::Warn);
        assert!(!send.due(later(10)));

        let mut send = FilterSend::new("off,=".to_string());
        let unparsed = Err(CallError::Refused {
            code: NOT_YET.0,
            message: "Invalid params: bad filter".to_string(),
        });
        assert_eq!(send.step(unparsed, start).unwrap().0, log::Level::Warn);
        assert!(!send.due(later(10)));
    }
}
