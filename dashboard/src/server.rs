//! One port serving the embedded single-page app over HTTP and the state feed
//! over a websocket at `/websocket`. Routing peeks at the request head, which
//! leaves the bytes in the socket for soketto's handshake.

use {
    crate::{
        ask::{self, Ask, client_of},
        ask_tools::{self, Records},
        collect::{EpochInfo, Replies},
        history::SlotHistory,
        host_history::{HostHistory, MAX_SERIES as MAX_HOST_SERIES, SeriesKey},
        proto::{
            DEFLATE_PROTOCOL, Frame, Message, Publisher, Request, coalesce, encode_json_with_id,
            encode_with_id,
        },
        rewind_log::{Block, Part, RewindLog},
        search::{SearchParams, future, leader_rows, search, summarize},
        slot_chart::{ChartParams, chart},
        validator_info::ValidatorInfoCache,
    },
    soketto::{
        Incoming,
        handshake::{Server, server},
    },
    solana_clock::Slot,
    solana_time_utils::timestamp,
    std::{
        fmt::Write as _,
        io,
        net::IpAddr,
        ops::Range,
        sync::{Arc, RwLock, atomic::Ordering},
        time::Instant,
    },
    thiserror::Error,
    tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
        pin, select,
        sync::{
            Semaphore,
            broadcast::error::{RecvError, TryRecvError},
        },
        task::spawn_blocking,
        time::{Duration, sleep, timeout},
    },
    tokio_util::compat::{Compat, TokioAsyncReadCompatExt},
};

const WEBSOCKET_PATH: &str = "/websocket";
const ASK_PATH: &str = "/ask";

/// One search at a time across every connection, since each can read the whole history.
static SEARCHES: Semaphore = Semaphore::const_new(1);

/// Two recorded blocks decoded at a time across every connection.
static READS: Semaphore = Semaphore::const_new(2);

/// Long messages are deflated on the blocking pool, one at a time across every connection.
static DEFLATES: Semaphore = Semaphore::const_new(1);

/// Four hosted-model calls at a time across every connection; each waits seconds on the provider.
static ASKS: Semaphore = Semaphore::const_new(4);

/// Two record reads for a hosted model at a time across every connection, on the blocking pool.
pub(crate) static ASK_TOOLS: Semaphore = Semaphore::const_new(2);

/// A question and three earlier ones with how they were read, in three-byte characters.
const MAX_ASK_BODY: usize = 8192;

/// A millisecond or two of deflate; a shorter message is deflated as it is sent.
const DEFLATE_AHEAD_FROM: usize = 64 * 1024;

const MAX_REQUEST_HEAD: usize = 8192;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// Anything larger is a client bug or an attempt to make the server allocate.
const MAX_CLIENT_MESSAGE: usize = 4096;

/// Otherwise a viewer that stops reading holds a slot until TCP notices.
const WRITE_TIMEOUT: Duration = Duration::from_secs(15);

/// Unsent bytes the kernel holds for a websocket. A slow viewer's backlog then waits in the
/// update queue, where a burst is coalesced, rather than in a socket buffer that is sent as is.
const UNSENT_LIMIT: u32 = 16 * 1024;

const MAX_WEBSOCKET_CLIENTS: usize = 64;

const REPLY_BURST: u32 = 8;
const REPLY_SPACING: Duration = Duration::from_millis(250);

/// Out of descriptors, `accept` fails at once, so retrying straight away spins.
const ACCEPT_BACKOFF: Duration = Duration::from_millis(100);

/// A ceiling, not a throttle: each connection holds a task, a socket and its buffers.
const MAX_CONNECTIONS: usize = 256;

#[derive(Clone)]
struct Limits {
    connections: Arc<Semaphore>,
    websockets: Arc<Semaphore>,
}

impl Limits {
    fn new() -> Self {
        Self {
            connections: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
            websockets: Arc::new(Semaphore::new(MAX_WEBSOCKET_CLIENTS)),
        }
    }
}

const MISSING_FRONTEND: &str = include_str!("missing_frontend.html");

mod assets {
    include!(concat!(env!("OUT_DIR"), "/assets.rs"));
}

#[derive(Debug, Error)]
enum ConnectionError {
    #[error("io error: {0}")]
    Io(#[from] io::Error),
    #[error("handshake error: {0}")]
    Handshake(#[from] soketto::handshake::Error),
    #[error("connection error: {0}")]
    Connection(#[from] soketto::connection::Error),
    #[error("client fell too far behind and was disconnected")]
    Lagged,
    #[error("client sent an oversized message of {0} bytes")]
    Oversized(usize),
}

/// What every connection is answered from.
#[derive(Clone)]
pub struct Handles {
    pub publisher: Arc<Publisher>,
    pub history: Arc<RwLock<SlotHistory>>,
    pub info_cache: Arc<RwLock<ValidatorInfoCache>>,
    pub epochs: Arc<RwLock<Vec<EpochInfo>>>,
    pub replies: Arc<Replies>,
    /// Only when the feed is recorded.
    pub rewind: Option<Arc<RewindLog>>,
    pub host: Arc<RwLock<HostHistory>>,
    /// Only when the owner gave a key for a hosted model.
    pub ask: Option<Arc<Ask>>,
    /// The page may call Anthropic with a key the viewer gives.
    pub viewer_keys: bool,
}

pub async fn serve(listener: TcpListener, handles: Handles, allowed_hosts: Arc<[String]>) {
    let limits = Limits::new();
    loop {
        let (socket, peer) = match listener.accept().await {
            Ok(accepted) => accepted,
            Err(err) => {
                log::warn!("dashboard: accept failed: {err}");
                sleep(ACCEPT_BACKOFF).await;
                continue;
            }
        };
        let handles = handles.clone();
        let limits = limits.clone();
        let allowed_hosts = allowed_hosts.clone();
        tokio::spawn(async move {
            if let Err(err) = handle(socket, handles, limits, &allowed_hosts).await {
                log::debug!("dashboard: connection from {peer} ended: {err}");
            }
        });
    }
}

async fn handle(
    mut socket: TcpStream,
    handles: Handles,
    limits: Limits,
    allowed_hosts: &[String],
) -> Result<(), ConnectionError> {
    // Taken before the head is read, so a flood over the cap holds no task or buffer.
    let Ok(_connection) = limits.connections.try_acquire_owned() else {
        log::info!("dashboard: refusing a connection, {MAX_CONNECTIONS} already being served");
        socket.shutdown().await?;
        return Ok(());
    };

    let (head, head_len) = timeout(REQUEST_TIMEOUT, peek_request_head(&socket))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "request head"))??;

    // Checked before anything is served: a page served to a rebound name would be
    // same-origin with the dashboard.
    if !host_is_allowed(&head, allowed_hosts) {
        log::debug!(
            "dashboard: refusing host {:?}; add it with --allowed-host",
            for_logging(header(&head, "host").unwrap_or("(absent)"))
        );
        return refuse(socket, head_len, 421, b"unrecognised host").await;
    }

    if is_websocket_upgrade(&head) {
        if !origin_is_allowed(&head) {
            log::debug!(
                "dashboard: refusing websocket from origin {:?}",
                for_logging(header(&head, "origin").unwrap_or("(absent)"))
            );
            return refuse(socket, head_len, 403, b"origin not allowed").await;
        }
        let Ok(_permit) = limits.websockets.try_acquire_owned() else {
            log::info!(
                "dashboard: refusing a websocket, {MAX_WEBSOCKET_CLIENTS} clients already \
                 connected"
            );
            return refuse(socket, head_len, 503, b"too many dashboard clients").await;
        };
        let path = request_path(&head).to_string();
        serve_websocket(socket, handles, &path).await
    } else {
        // Closing with unread data sends RST rather than FIN, which truncates the response.
        let mut consumed = vec![0u8; head_len];
        socket.read_exact(&mut consumed).await?;
        if head.starts_with("POST ") && request_path(&head) == ASK_PATH {
            let peer = socket.peer_addr()?.ip();
            return serve_ask(socket, &head, &consumed, peer, handles)
                .await
                .map_err(ConnectionError::from);
        }
        serve_http(socket, &head, handles.viewer_keys)
            .await
            .map_err(ConnectionError::from)
    }
}

async fn refuse(
    mut socket: TcpStream,
    head_len: usize,
    status: u16,
    body: &[u8],
) -> Result<(), ConnectionError> {
    let mut consumed = vec![0u8; head_len];
    socket.read_exact(&mut consumed).await?;
    let head = response_head(status, "text/plain; charset=utf-8", body.len(), false, "");
    write_and_close(&mut socket, head.as_bytes(), body).await?;
    Ok(())
}

/// Pause between peeks of a head that has stopped arriving: `peek` never
/// clears readiness, so `readable` returns at once.
const HEAD_POLL: Duration = Duration::from_millis(20);

async fn peek_request_head(socket: &TcpStream) -> io::Result<(String, usize)> {
    let mut buffer = vec![0u8; MAX_REQUEST_HEAD];
    let mut last_peeked = 0;
    loop {
        socket.readable().await?;
        let peeked = match socket.peek(&mut buffer).await {
            Ok(0) => return Err(io::Error::new(io::ErrorKind::UnexpectedEof, "no request")),
            Ok(peeked) => peeked,
            Err(err) if err.kind() == io::ErrorKind::WouldBlock => continue,
            Err(err) => return Err(err),
        };
        if peeked == last_peeked {
            sleep(HEAD_POLL).await;
            continue;
        }
        last_peeked = peeked;
        // `from_utf8_lossy` can change the byte count, so the length comes from
        // what was actually peeked rather than from the string.
        let head = String::from_utf8_lossy(&buffer[..peeked]);
        if head.contains("\r\n\r\n") || peeked == MAX_REQUEST_HEAD {
            return Ok((head.into_owned(), peeked));
        }
    }
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines()
        .skip(1) // the request line is not a header
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.trim())
}

/// Ports are dropped: a dashboard proxied on another port is the same machine.
fn host_of(value: &str) -> &str {
    let value = value
        .rsplit_once("//")
        .map(|(_, rest)| rest)
        .unwrap_or(value);
    // IPv6 authorities are bracketed, so the port colon is the one outside.
    if let Some(rest) = value.strip_prefix('[') {
        return rest.split(']').next().unwrap_or(rest);
    }
    value.split(':').next().unwrap_or(value)
}

/// No `Host` at all is rejected; every HTTP/1.1 client sends one.
fn host_is_allowed(head: &str, allowed: &[String]) -> bool {
    let Some(host) = header(head, "host") else {
        return false;
    };
    let host = host_of(host);

    // An address literal is always accepted. Rebinding works by resolving a name
    // the attacker owns, so the browser sends that name, never a bare address.
    if host.parse::<IpAddr>().is_ok() {
        return true;
    }

    allowed
        .iter()
        .any(|candidate| host_of(candidate).eq_ignore_ascii_case(host))
}

/// No `Origin` is not a browser and is allowed; `null` is a sandboxed frame and is refused.
fn origin_is_allowed(head: &str) -> bool {
    let Some(origin) = header(head, "origin") else {
        return true;
    };
    if origin.eq_ignore_ascii_case("null") {
        return false;
    }
    match header(head, "host") {
        Some(host) => host_of(origin).eq_ignore_ascii_case(host_of(host)),
        None => false,
    }
}

fn is_websocket_upgrade(head: &str) -> bool {
    header(head, "upgrade").is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
}

fn request_path(head: &str) -> &str {
    head.lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .map(|target| target.split(['?', '#']).next().unwrap_or("/"))
        .unwrap_or("/")
}

async fn serve_http(mut socket: TcpStream, head: &str, viewer_keys: bool) -> io::Result<()> {
    let path = request_path(head);
    let is_read = head.starts_with("GET ") || head.starts_with("HEAD ");

    let gzip = accepts_gzip(head);
    let (status, content_type, body, immutable, coding): (u16, &str, &[u8], bool, &str) =
        if !is_read {
            (
                405,
                "text/plain; charset=utf-8",
                b"method not allowed",
                false,
                "",
            )
        } else if assets::ASSETS.is_empty() {
            (
                200,
                "text/html; charset=utf-8",
                MISSING_FRONTEND.as_bytes(),
                false,
                "",
            )
        } else {
            match lookup(path, gzip) {
                // Hashed filenames cache forever; the entry document must not, or a redeploy is
                // never picked up.
                Some((content_type, body, coding)) => (
                    200,
                    content_type,
                    body,
                    path.starts_with("/assets/"),
                    coding,
                ),
                // Unknown paths fall through to the SPA so client-side routes
                // survive a hard refresh.
                None => match lookup("/index.html", gzip) {
                    Some((content_type, body, coding)) => (200, content_type, body, false, coding),
                    None => (404, "text/plain; charset=utf-8", b"not found", false, ""),
                },
            }
        };

    let policy = if viewer_keys {
        VIEWER_KEY_HEADERS
    } else {
        SECURITY_HEADERS
    };
    let response = response_head_with(status, content_type, body.len(), immutable, coding, policy);
    write_and_close(&mut socket, response.as_bytes(), body).await
}

/// A question for the hosted model. Only a same-origin JSON post is read, so another site's page
/// cannot spend the owner's key through a viewer's browser.
async fn serve_ask(
    mut socket: TcpStream,
    head: &str,
    consumed: &[u8],
    peer: IpAddr,
    handles: Handles,
) -> io::Result<()> {
    let (status, body) = ask_reply(&mut socket, head, consumed, peer, &handles).await?;
    let body = body.to_string();
    let response = response_head(status, "application/json", body.len(), false, "");
    write_and_close(&mut socket, response.as_bytes(), body.as_bytes()).await
}

async fn ask_reply(
    socket: &mut TcpStream,
    head: &str,
    consumed: &[u8],
    peer: IpAddr,
    handles: &Handles,
) -> io::Result<ask::Reply> {
    let Some(length) = header(head, "content-length").and_then(|value| value.parse::<usize>().ok())
    else {
        return Ok(ask::refusal(400, "bad_request"));
    };
    if length > MAX_ASK_BODY {
        return Ok(ask::refusal(413, "too_large"));
    }
    // The peek holds the head and whatever of the body came with it, as bytes.
    let Some(at) = consumed.windows(4).position(|four| four == b"\r\n\r\n") else {
        return Ok(ask::refusal(400, "bad_request"));
    };
    let start = consumed.get(at.saturating_add(4)..).unwrap_or_default();
    if start.len() > length {
        return Ok(ask::refusal(400, "bad_request"));
    }
    // Read whole before any refusal, so the reply is not cut short by a reset.
    let mut body = start.to_vec();
    body.resize(length, 0);
    timeout(REQUEST_TIMEOUT, socket.read_exact(&mut body[start.len()..]))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "ask body"))??;
    let Some(ask) = handles.ask.clone() else {
        return Ok(ask::refusal(404, "off"));
    };
    if header(head, "origin").is_none() || !origin_is_allowed(head) {
        return Ok(ask::refusal(403, "origin"));
    }
    let json = header(head, "content-type").is_some_and(|value| {
        value
            .split(';')
            .next()
            .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("application/json"))
    });
    if !json {
        return Ok(ask::refusal(400, "bad_request"));
    }
    // Taken after the body, so a post that never sends one holds no call.
    let Ok(_permit) = ASKS.try_acquire() else {
        return Ok(ask::refusal(503, "busy"));
    };
    let client = client_of(
        peer,
        ask.client_header().and_then(|name| last_header(head, name)),
    );
    Ok(ask.answer(client, &body, timestamp(), handles).await)
}

impl ask::Reads for Handles {
    fn read(
        &self,
        name: String,
        input: serde_json::Value,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = serde_json::Value> + Send>> {
        let handles = self.clone();
        Box::pin(async move { run_tool(name, input, &handles).await })
    }

    fn newest_slot(&self) -> Option<Slot> {
        self.history.read().ok().map(|history| history.newest())
    }
}

/// The last line of a header sent more than once: the one a proxy in front added.
fn last_header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines()
        .skip(1)
        .take_while(|line| !line.is_empty())
        .filter_map(|line| line.split_once(':'))
        .filter(|(key, _)| key.eq_ignore_ascii_case(name))
        .last()
        .map(|(_, value)| value.trim())
}

/// Embedded assets are written from the binary, not copied.
async fn write_and_close(socket: &mut TcpStream, head: &[u8], body: &[u8]) -> io::Result<()> {
    timeout(WRITE_TIMEOUT, async {
        socket.write_all(head).await?;
        socket.write_all(body).await?;
        socket.flush().await?;
        socket.shutdown().await
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "http response"))?
}

/// Takes the gzip copy when `gzip` and the asset has one; such an asset sends `vary` either way.
fn lookup(path: &str, gzip: bool) -> Option<(&'static str, &'static [u8], &'static str)> {
    let path = if path == "/" { "/index.html" } else { path };
    assets::ASSETS
        .iter()
        .find(|(route, ..)| *route == path)
        .map(|&(_, content_type, raw, packed)| match packed {
            Some(packed) if gzip => (content_type, packed, GZIP_HEADERS),
            Some(_) => (content_type, raw, VARY_HEADER),
            None => (content_type, raw, ""),
        })
}

const VARY_HEADER: &str = "vary: accept-encoding\r\n";
const GZIP_HEADERS: &str = "content-encoding: gzip\r\nvary: accept-encoding\r\n";

/// `gzip;q=0` is a refusal.
fn accepts_gzip(head: &str) -> bool {
    header(head, "accept-encoding").is_some_and(|value| {
        value.split(',').any(|coding| {
            let mut parts = coding.split(';').map(str::trim);
            parts
                .next()
                .is_some_and(|name| name.eq_ignore_ascii_case("gzip"))
                && !parts.any(|param| {
                    param.split_once('=').is_some_and(|(name, q)| {
                        name.eq_ignore_ascii_case("q") && q.parse::<f32>().is_ok_and(|q| q <= 0.0)
                    })
                })
        })
    })
}

/// The security headers with `connect-src` set to `$connect`.
macro_rules! security_headers {
    ($connect:literal) => {
        concat!(
            "content-security-policy:",
            " default-src 'none';",
            " script-src 'self' 'unsafe-inline';",
            " style-src 'self' 'unsafe-inline';",
            " img-src 'self' data: https:;",
            " manifest-src 'self';",
            " connect-src ",
            $connect,
            ";",
            " font-src 'self';",
            " base-uri 'none';",
            " form-action 'none';",
            " frame-ancestors 'self'\r\n",
            "x-content-type-options: nosniff\r\n",
            "referrer-policy: no-referrer\r\n",
        )
    };
}

/// Sent with every response. `img-src` allows https for validator icons; `manifest-src` lets a
/// phone install the page; the inline script and style are index.html's theme stamp and splash.
const SECURITY_HEADERS: &str = security_headers!("'self'");

/// With `--ask-viewer-keys`, the page may also call Anthropic itself with a key the viewer gives.
const VIEWER_KEY_HEADERS: &str = security_headers!("'self' https://api.anthropic.com");

/// `coding` holds the content-encoding and vary lines, empty for a body with one form.
fn response_head(
    status: u16,
    content_type: &str,
    len: usize,
    immutable: bool,
    coding: &str,
) -> String {
    response_head_with(
        status,
        content_type,
        len,
        immutable,
        coding,
        SECURITY_HEADERS,
    )
}

/// As `response_head`, with `policy` in place of the usual security headers.
fn response_head_with(
    status: u16,
    content_type: &str,
    len: usize,
    immutable: bool,
    coding: &str,
    policy: &str,
) -> String {
    let reason = match status {
        400 => "Bad Request",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        421 => "Misdirected Request",
        429 => "Too Many Requests",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "OK",
    };
    let cache = if immutable {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    format!(
        "HTTP/1.1 {status} {reason}\r\ncontent-type: {content_type}\r\ncontent-length: \
         {len}\r\ncache-control: {cache}\r\n{coding}{policy}connection: close\r\n\r\n"
    )
}

async fn send_frame(
    sender: &mut soketto::Sender<Compat<TcpStream>>,
    message: &Message,
    deflate: bool,
) -> Result<(), soketto::connection::Error> {
    match message.frame(deflate) {
        Frame::Text(text) => sender.send_text(text).await,
        Frame::Binary(bytes) => sender.send_binary(bytes).await,
    }
}

fn needs_deflating_ahead(message: &Message) -> bool {
    message.text().len() >= DEFLATE_AHEAD_FROM && message.deflate_pending()
}

/// Deflates the long messages on the blocking pool, so the send that follows only copies bytes;
/// if this cannot run, `send_frame` deflates inline.
async fn deflate_ahead(messages: &[Message], deflate: bool) {
    if !deflate || !messages.iter().any(needs_deflating_ahead) {
        return;
    }
    let Ok(_permit) = DEFLATES.acquire().await else {
        return;
    };
    // Another connection may have deflated the same messages while this one waited.
    let pending: Vec<Message> = messages
        .iter()
        .filter(|message| needs_deflating_ahead(message))
        .cloned()
        .collect();
    if pending.is_empty() {
        return;
    }
    let _ = spawn_blocking(move || pending.iter().for_each(Message::deflate_now)).await;
}

/// Fails the connection if a send cannot complete promptly. Cancelling a
/// partly written frame leaves the stream indeterminate, so a timeout is fatal.
async fn send_within(
    send: impl Future<Output = Result<(), soketto::connection::Error>>,
) -> Result<(), ConnectionError> {
    timeout(WRITE_TIMEOUT, send)
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "websocket send"))??;
    Ok(())
}

/// Limits unsent data only, so a fast link keeps its full window in flight.
#[cfg(target_os = "linux")]
fn limit_unsent(socket: &TcpStream) {
    if let Err(err) = socket2::SockRef::from(socket).set_tcp_notsent_lowat(UNSENT_LIMIT) {
        log::debug!("dashboard: could not limit a websocket's unsent bytes: {err}");
    }
}

#[cfg(not(target_os = "linux"))]
fn limit_unsent(_socket: &TcpStream) {}

async fn serve_websocket(
    socket: TcpStream,
    handles: Handles,
    path: &str,
) -> Result<(), ConnectionError> {
    limit_unsent(&socket);
    let mut server = Server::new(socket.compat());
    // Only a protocol the server lists is reported back from the request.
    server.add_protocol(DEFLATE_PROTOCOL);
    // Bounded like the peek: a head cut off at its limit leaves soketto waiting for the rest.
    let (key, deflate) = timeout(REQUEST_TIMEOUT, async {
        let request = server.receive_request().await?;
        let deflate = request
            .protocols()
            .any(|protocol| protocol == DEFLATE_PROTOCOL);
        Ok::<_, soketto::handshake::Error>((request.key(), deflate))
    })
    .await
    .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "websocket request"))??;

    let response = if path == WEBSOCKET_PATH {
        server::Response::Accept {
            key,
            protocol: deflate.then_some(DEFLATE_PROTOCOL),
        }
    } else {
        server::Response::Reject { status_code: 404 }
    };
    timeout(WRITE_TIMEOUT, server.send_response(&response))
        .await
        .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "websocket response"))??;
    if path != WEBSOCKET_PATH {
        return Ok(());
    }

    // Subscribing before taking the snapshot means a value that changes between
    // the two arrives as an update instead of going missing.
    let mut updates = handles.publisher.subscribe();
    let snapshot = handles.publisher.snapshot();

    // soketto applies these to what it receives only, so a frame over the bound is refused from
    // its header, before its payload is read.
    let mut builder = server.into_builder();
    builder.set_max_message_size(MAX_CLIENT_MESSAGE);
    builder.set_max_frame_size(MAX_CLIENT_MESSAGE);
    let (mut sender, mut receiver) = builder.finish();

    deflate_ahead(&snapshot, deflate).await;
    let count = snapshot.len();
    let total = snapshot.iter().fold(0usize, |sum, message| {
        sum.saturating_add(message.wire_len(deflate))
    });
    // Taken by value: each message is released once sent, not when the connection closes.
    for (index, message) in snapshot.into_iter().enumerate() {
        let sent = timeout(WRITE_TIMEOUT, send_frame(&mut sender, &message, deflate))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "snapshot send"))?;
        if let Err(err) = sent {
            log::warn!(
                "dashboard: snapshot send failed on message {} of {count} ({} bytes, {total} \
                 bytes total, starts {:.120}): {err}",
                index.saturating_add(1),
                message.wire_len(deflate),
                message.text(),
            );
            return Err(err.into());
        }
        send_within(sender.flush()).await?;
    }

    let mut incoming = Vec::new();
    let mut pace = ReplyPace::new(Instant::now());
    loop {
        // soketto's `receive` is not cancel safe, so it is polled to
        // completion in an inner loop rather than dropped by `select!`.
        let complete = {
            let receive = receiver.receive(&mut incoming);
            pin!(receive);
            loop {
                select! {
                    // Client frames are handled first so that pings and closes
                    // are not starved by a busy update stream.
                    biased;

                    received = &mut receive => match received {
                        Ok(Incoming::Data(_)) => break true,
                        Ok(Incoming::Pong(_)) => break false,
                        Ok(Incoming::Closed(_)) | Err(soketto::connection::Error::Closed) => {
                            return Ok(());
                        }
                        Err(err) => return Err(err.into()),
                    },

                    update = updates.recv() => match update {
                        Ok(message) => {
                            // A retained key queued twice goes once, with its newer value.
                            let mut burst = vec![message];
                            loop {
                                match updates.try_recv() {
                                    Ok(message) => burst.push(message),
                                    Err(TryRecvError::Empty) | Err(TryRecvError::Closed) => break,
                                    Err(TryRecvError::Lagged(_)) => {
                                        return Err(ConnectionError::Lagged);
                                    }
                                }
                            }
                            let burst = coalesce(burst);
                            deflate_ahead(&burst, deflate).await;
                            for message in burst {
                                send_within(send_frame(&mut sender, &message, deflate)).await?;
                            }
                            send_within(sender.flush()).await?;
                        }
                        Err(RecvError::Lagged(_)) => return Err(ConnectionError::Lagged),
                        Err(RecvError::Closed) => return Ok(()),
                    },
                }
            }
        };

        // soketto restarts its count after a pong but keeps the bytes, so the bound is checked
        // on every return.
        if incoming.len() > MAX_CLIENT_MESSAGE {
            return Err(ConnectionError::Oversized(incoming.len()));
        }
        if !complete {
            continue;
        }
        let wait = pace.take(Instant::now());
        if !wait.is_zero() {
            sleep(wait).await;
        }
        let reply = if let Some((scan, id, params)) = search_request(&incoming) {
            Some(answer_search(scan, id, params, &handles).await)
        } else if let Some((id, params)) = read_request(&incoming) {
            Some(answer_read(id, params, &handles).await)
        } else if let Some((id, params)) = jump_request(&incoming) {
            Some(answer_jump(id, params, &handles).await)
        } else if let Some((id, params)) = chart_request(&incoming) {
            Some(answer_chart(id, params, &handles).await)
        } else if let Some((id, params)) = tool_request(&incoming) {
            Some(answer_tool(id, params, &handles).await)
        } else {
            respond(&incoming, &handles)
        };
        if let Some(reply) = reply {
            deflate_ahead(std::slice::from_ref(&reply), deflate).await;
            send_within(send_frame(&mut sender, &reply, deflate)).await?;
            send_within(sender.flush()).await?;
        }
        incoming.clear();
    }
}

struct ReplyPace {
    tokens: u32,
    refilled: Instant,
}

impl ReplyPace {
    fn new(now: Instant) -> Self {
        Self {
            tokens: REPLY_BURST,
            refilled: now,
        }
    }

    fn take(&mut self, now: Instant) -> Duration {
        let elapsed = now.saturating_duration_since(self.refilled).as_millis();
        let earned = elapsed
            .checked_div(REPLY_SPACING.as_millis())
            .and_then(|earned| u32::try_from(earned).ok())
            .unwrap_or(u32::MAX);
        if earned > 0 {
            self.tokens = self.tokens.saturating_add(earned).min(REPLY_BURST);
            self.refilled = self
                .refilled
                .checked_add(REPLY_SPACING.saturating_mul(earned))
                .unwrap_or(now);
        }
        if let Some(left) = self.tokens.checked_sub(1) {
            self.tokens = left;
            return Duration::ZERO;
        }
        let due = self.refilled.checked_add(REPLY_SPACING).unwrap_or(now);
        self.refilled = due;
        due.saturating_duration_since(now)
    }
}

/// No forged lines, terminal escapes or 8 KB entries.
fn for_logging(value: &str) -> String {
    const LIMIT: usize = 48;
    let mut out: String = value
        .chars()
        .take(LIMIT)
        .map(|c| match c {
            ' '..='~' => c,
            _ => '?',
        })
        .collect();
    if value.chars().nth(LIMIT).is_some() {
        out.push_str("...");
    }
    out
}

#[derive(serde::Deserialize)]
struct EpochParams {
    epoch: u64,
}

#[derive(serde::Deserialize)]
struct FiguresParams {
    /// The page below this slot; the newest without it.
    before: Option<Slot>,
}

#[derive(serde::Deserialize)]
struct DetailParams {
    first: Slot,
    last: Slot,
}

#[derive(serde::Deserialize)]
struct HandoffBinParams {
    /// Inclusive, in milliseconds; none for no lower bound.
    from: Option<i32>,
    /// Exclusive; none for no upper bound.
    to: Option<i32>,
}

/// The refusal below names the most series in words.
const _: () = assert!(MAX_HOST_SERIES == 3);

#[derive(serde::Deserialize)]
struct HostRangeParams {
    /// A name outside the history's own fails the request as a whole.
    series: Vec<SeriesKey>,
    /// In unix milliseconds; a window over two days keeps its newest end rather than being refused.
    from: u64,
    to: u64,
    points: usize,
}

#[derive(serde::Deserialize)]
struct SlotRangeParams {
    first_slot: Slot,
    /// Clamped by the history rather than refused.
    count: usize,
}

/// The requests that scan: a page of turns, the matches summed up, or a page of the turns to come.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Scan {
    Search,
    Summary,
    Future,
}

impl Scan {
    fn key(self) -> &'static str {
        match self {
            Self::Search => "search",
            Self::Summary => "summary",
            Self::Future => "future",
        }
    }
}

/// A scanning request's kind, id and parameters; `None` inside for parameters that do not parse,
/// which are still answered.
fn search_request(payload: &[u8]) -> Option<(Scan, Option<u64>, Option<SearchParams>)> {
    let request: Request = serde_json::from_slice(payload).ok()?;
    let scan = match (request.topic.as_str(), request.key.as_str()) {
        ("slot", "search") => Scan::Search,
        ("slot", "summary") => Scan::Summary,
        ("slot", "future") => Scan::Future,
        _ => return None,
    };
    Some((
        scan,
        request.id,
        serde_json::from_value(request.params).ok(),
    ))
}

/// Run on the blocking pool and one at a time, so a scan of the history holds up no other
/// client's updates and at most one core.
async fn answer_search(
    scan: Scan,
    id: Option<u64>,
    params: Option<SearchParams>,
    handles: &Handles,
) -> Message {
    let key = scan.key();
    let Some(params) = params else {
        return encode_with_id(
            "slot",
            key,
            id,
            &serde_json::json!({ "error": "a scan needs a before slot" }),
        );
    };
    let Ok(_permit) = SEARCHES.acquire().await else {
        return encode_with_id("slot", key, id, &());
    };
    let Handles {
        history,
        info_cache: info,
        epochs,
        replies,
        ..
    } = handles.clone();
    let found = spawn_blocking(move || {
        // Held for the scan; the collector seldom writes the epoch records.
        let epochs = epochs.read().ok()?;
        let leaders = &replies.leader_traits;
        Some(match scan {
            Scan::Search => encode_with_id(
                "slot",
                key,
                id,
                &search(&history, &info, leaders, &epochs, &params),
            ),
            Scan::Summary => encode_with_id(
                "slot",
                key,
                id,
                &summarize(&history, &info, leaders, &epochs, &params),
            ),
            Scan::Future => encode_with_id(
                "slot",
                key,
                id,
                &future(&history, &info, leaders, &epochs, &params),
            ),
        })
    })
    .await;
    match found {
        Ok(Some(reply)) => reply,
        _ => encode_with_id("slot", key, id, &()),
    }
}

#[derive(serde::Deserialize)]
struct ToolParams {
    name: String,
    #[serde(default)]
    input: serde_json::Value,
}

/// A request to run one of a hosted model's read tools, with its parameters if they parse.
fn tool_request(payload: &[u8]) -> Option<(Option<u64>, Option<ToolParams>)> {
    let request: Request = serde_json::from_slice(payload).ok()?;
    ((request.topic.as_str(), request.key.as_str()) == ("ask", "tool"))
        .then(|| (request.id, serde_json::from_value(request.params).ok()))
}

/// One tool's result for a page asking on a viewer's key. Served only where Ask can use a hosted
/// model, since it is the model the result is for.
async fn answer_tool(id: Option<u64>, params: Option<ToolParams>, handles: &Handles) -> Message {
    let reply = |value: &serde_json::Value| encode_with_id("ask", "tool", id, value);
    if handles.ask.is_none() && !handles.viewer_keys {
        return reply(&serde_json::json!({ "error": "ask is off" }));
    }
    let Some(params) = params else {
        return reply(&serde_json::json!({ "error": "a tool needs a name and an input" }));
    };
    reply(&run_tool(params.name, params.input, handles).await)
}

/// `{"result": ...}` or `{"error": ...}`, run on the blocking pool two at a time.
pub(crate) async fn run_tool(
    name: String,
    input: serde_json::Value,
    handles: &Handles,
) -> serde_json::Value {
    let Ok(_permit) = ASK_TOOLS.acquire().await else {
        return serde_json::json!({ "error": "busy" });
    };
    let Handles {
        history,
        epochs,
        replies,
        host,
        ..
    } = handles.clone();
    let ran = spawn_blocking(move || {
        let records = Records {
            history: &history,
            epochs: &epochs,
            replies: &replies,
            host: &host,
        };
        ask_tools::run(&name, &input, &records, timestamp())
    })
    .await;
    match ran {
        Ok(Ok(result)) => serde_json::json!({ "result": result }),
        Ok(Err(error)) => serde_json::json!({ "error": error }),
        Err(_) => serde_json::json!({ "error": "busy" }),
    }
}

#[derive(serde::Deserialize)]
struct RewindReadParams {
    segment: u64,
    block: usize,
}

/// A request for a recorded block, with its parameters if they parse.
fn read_request(payload: &[u8]) -> Option<(Option<u64>, Option<RewindReadParams>)> {
    let request: Request = serde_json::from_slice(payload).ok()?;
    ((request.topic.as_str(), request.key.as_str()) == ("rewind", "read"))
        .then(|| (request.id, serde_json::from_value(request.params).ok()))
}

/// Read and decoded on the blocking pool, two at a time, so a stranger paging through the log
/// holds up no other client's updates.
async fn answer_read(
    id: Option<u64>,
    params: Option<RewindReadParams>,
    handles: &Handles,
) -> Message {
    let Some(params) = params else {
        return encode_with_id(
            "rewind",
            "read",
            id,
            &serde_json::json!({ "error": "read needs a segment and a block" }),
        );
    };
    let Some(log) = handles.rewind.clone() else {
        return encode_with_id("rewind", "read", id, &());
    };
    let Ok(_permit) = READS.acquire().await else {
        return encode_with_id("rewind", "read", id, &());
    };
    let json = spawn_blocking(move || {
        log.read(params.segment, params.block)
            .map(|block| block_json(&block))
    })
    .await;
    match json {
        Ok(Some(json)) => encode_json_with_id("rewind", "read", id, &json),
        _ => encode_with_id("rewind", "read", id, &()),
    }
}

#[derive(serde::Deserialize)]
struct RewindJumpParams {
    segment: u64,
    at: u64,
    part: Part,
}

/// A request for one part of what shows a recorded moment, with its parameters if they parse.
fn jump_request(payload: &[u8]) -> Option<(Option<u64>, Option<RewindJumpParams>)> {
    let request: Request = serde_json::from_slice(payload).ok()?;
    ((request.topic.as_str(), request.key.as_str()) == ("rewind", "jump"))
        .then(|| (request.id, serde_json::from_value(request.params).ok()))
}

/// Behind the same permits as a block, as it decodes up to a segment of them.
async fn answer_jump(
    id: Option<u64>,
    params: Option<RewindJumpParams>,
    handles: &Handles,
) -> Message {
    let Some(params) = params else {
        return encode_with_id(
            "rewind",
            "jump",
            id,
            &serde_json::json!({ "error": "jump needs a segment, an at and a part, head or tail" }),
        );
    };
    let Some(log) = handles.rewind.clone() else {
        return encode_with_id("rewind", "jump", id, &());
    };
    let Ok(_permit) = READS.acquire().await else {
        return encode_with_id("rewind", "jump", id, &());
    };
    let json = spawn_blocking(move || {
        log.jump(params.segment, params.at, params.part)
            .map(|(blocks, block)| jump_json(&blocks, &block))
    })
    .await;
    match json {
        Ok(Some(json)) => encode_json_with_id("rewind", "jump", id, &json),
        _ => encode_with_id("rewind", "jump", id, &()),
    }
}

/// A request for the slot history averaged per step, with its parameters if they parse.
fn chart_request(payload: &[u8]) -> Option<(Option<u64>, Option<ChartParams>)> {
    let request: Request = serde_json::from_slice(payload).ok()?;
    ((request.topic.as_str(), request.key.as_str()) == ("slot", "chart"))
        .then(|| (request.id, serde_json::from_value(request.params).ok()))
}

/// Behind the searches' permit, as it reads the same history as far.
async fn answer_chart(id: Option<u64>, params: Option<ChartParams>, handles: &Handles) -> Message {
    let checked = params
        .ok_or("chart needs series the history keeps, a before slot, a from, a to and points")
        .and_then(|params| params.check().map(|()| params));
    let params = match checked {
        Ok(params) => params,
        Err(error) => {
            return encode_with_id("slot", "chart", id, &serde_json::json!({ "error": error }));
        }
    };
    let Ok(_permit) = SEARCHES.acquire().await else {
        return encode_with_id("slot", "chart", id, &());
    };
    let (history, epochs) = (handles.history.clone(), handles.epochs.clone());
    match spawn_blocking(move || {
        // Held for the scan, as a search holds it.
        let epochs = epochs.read().ok()?;
        chart(&history, &epochs, &params).map(|chart| encode_with_id("slot", "chart", id, &chart))
    })
    .await
    {
        Ok(Some(reply)) => reply,
        _ => encode_with_id("slot", "chart", id, &()),
    }
}

fn block_json(block: &Block) -> String {
    records_json(&format!(r#""keyframe":{}"#, block.keyframe), block)
}

fn jump_json(blocks: &Range<usize>, block: &Block) -> String {
    records_json(
        &format!(r#""blocks":[{},{}]"#, blocks.start, blocks.end),
        block,
    )
}

/// The recorded envelopes spliced in as they were published, without parsing them again.
fn records_json(lead: &str, block: &Block) -> String {
    let mut json = String::with_capacity(block.text.len().saturating_add(block.text.len() / 16));
    let _ = write!(
        json,
        r#"{{{lead},"first":{},"last":{},"records":["#,
        block.first, block.last
    );
    let mut first = true;
    for line in block.text.lines() {
        let Some((at, envelope)) = line.split_once(' ') else {
            continue;
        };
        if at.is_empty() || !at.bytes().all(|byte| byte.is_ascii_digit()) {
            continue;
        }
        if !first {
            json.push(',');
        }
        first = false;
        json.push('[');
        json.push_str(at);
        json.push(',');
        json.push_str(envelope);
        json.push(']');
    }
    json.push_str("]}");
    json
}

/// Even unknown requests get an answer, so no client waits on an id that never comes back.
fn respond(payload: &[u8], handles: &Handles) -> Option<Message> {
    let request: Request = serde_json::from_slice(payload).ok()?;
    let (topic, key, id) = (request.topic.as_str(), request.key.as_str(), request.id);
    let reply = answer(topic, key, id, request.params, handles).unwrap_or_else(|error| {
        encode_with_id(topic, key, id, &serde_json::json!({ "error": error }))
    });
    Some(reply)
}

/// The reply, or what was wrong with the request.
fn answer(
    topic: &str,
    key: &str,
    id: Option<u64>,
    params: serde_json::Value,
    handles: &Handles,
) -> Result<Message, &'static str> {
    let Handles {
        history,
        info_cache,
        epochs,
        replies,
        host,
        ..
    } = handles;
    Ok(match (topic, key) {
        ("summary", "ping") => encode_with_id("summary", "ping", id, &()),
        ("summary", "displays") => {
            let json = match info_cache.read() {
                Ok(info) => info.displays_json(),
                Err(_) => return Ok(encode_with_id("summary", "displays", id, &())),
            };
            encode_json_with_id("summary", "displays", id, &json)
        }
        ("summary", key @ ("misses" | "written")) => {
            replies.misses_wanted.store(timestamp(), Ordering::Relaxed);
            let json = match replies.misses.read() {
                Ok(held) if key == "misses" => held.misses.clone(),
                Ok(held) => held.written.clone(),
                Err(_) => return Ok(encode_with_id("summary", key, id, &())),
            };
            encode_json_with_id("summary", key, id, &json)
        }
        ("peers", "gossip") => {
            replies
                .gossip_peers_wanted
                .store(timestamp(), Ordering::Relaxed);
            let json = match replies.gossip_peers.read() {
                Ok(peers) => peers.clone(),
                Err(_) => return Ok(encode_with_id("peers", "gossip", id, &())),
            };
            encode_json_with_id("peers", "gossip", id, &json)
        }
        ("peers", "leaders") => {
            let Ok(leaders) = replies.leader_traits.read() else {
                return Ok(encode_with_id("peers", "leaders", id, &()));
            };
            encode_with_id("peers", "leaders", id, &leader_rows(&leaders))
        }
        ("cluster", "charts") => {
            let Some(json) = replies.ask_cluster_charts(timestamp()) else {
                return Ok(encode_with_id("cluster", "charts", id, &()));
            };
            encode_json_with_id("cluster", "charts", id, &json)
        }
        ("cluster", "path") => {
            let Some(json) = replies.ask_leader_path(timestamp()) else {
                return Ok(encode_with_id("cluster", "path", id, &()));
            };
            encode_json_with_id("cluster", "path", id, &json)
        }
        ("epoch", "query") => {
            let params: EpochParams =
                serde_json::from_value(params).map_err(|_| "query needs an epoch")?;
            let found = match epochs.read() {
                Ok(epochs) => epochs
                    .iter()
                    .find(|held| held.epoch == params.epoch)
                    .cloned(),
                Err(_) => None,
            };
            encode_with_id("epoch", "query", id, &found)
        }
        ("produced", "figures") => {
            let params: FiguresParams = serde_json::from_value(params)
                .map_err(|_| "figures takes an optional before slot")?;
            let page = match replies.produced.read() {
                Ok(store) => store.figures(params.before),
                Err(_) => return Ok(encode_with_id("produced", "figures", id, &())),
            };
            encode_with_id("produced", "figures", id, &page)
        }
        ("produced", "detail") => {
            let params: DetailParams = serde_json::from_value(params)
                .map_err(|_| "detail needs a first and a last slot")?;
            let detail = replies.produced_detail(params.first, params.last);
            encode_with_id("produced", "detail", id, &detail)
        }
        ("handoff", "bin") => {
            let params: HandoffBinParams =
                serde_json::from_value(params).map_err(|_| "bin takes an optional from and to")?;
            let leaders = replies.handoff_leaders_between(params.from, params.to);
            encode_with_id("handoff", "bin", id, &leaders)
        }
        ("ask", "status") => {
            let model = handles.ask.as_ref().and_then(|ask| ask.model());
            encode_with_id(
                "ask",
                "status",
                id,
                &serde_json::json!({
                    "hosted": model.is_some(),
                    "model": model,
                    "viewer_keys": handles.viewer_keys,
                }),
            )
        }
        ("rewind", "range") => {
            let reply = match &handles.rewind {
                Some(log) => serde_json::json!({ "enabled": true, "segments": log.range() }),
                None => serde_json::json!({ "enabled": false }),
            };
            encode_with_id("rewind", "range", id, &reply)
        }
        ("host", "range") => {
            let params: HostRangeParams = serde_json::from_value(params)
                .map_err(|_| "range needs series the host keeps, a from, a to and points")?;
            if params.series.is_empty() || params.series.len() > MAX_HOST_SERIES {
                return Err("range needs one to three series");
            }
            if params.from >= params.to {
                return Err("range needs a from before its to");
            }
            let range = match host.read() {
                Ok(host) => host.range(&params.series, params.from, params.to, params.points),
                Err(_) => return Ok(encode_with_id("host", "range", id, &())),
            };
            encode_with_id("host", "range", id, &range)
        }
        ("slot", "range") => {
            // A client waiting on an id cannot tell silence from slowness.
            let params: SlotRangeParams = serde_json::from_value(params)
                .map_err(|_| "range needs a first_slot and a count")?;
            let range = match history.read() {
                Ok(history) => history.range(params.first_slot, params.count),
                Err(_) => return Ok(encode_with_id("slot", "range", id, &())),
            };
            encode_with_id("slot", "range", id, &range)
        }
        (topic, key) => {
            log::debug!(
                "dashboard: unhandled request {:?}.{:?}",
                for_logging(topic),
                for_logging(key)
            );
            return Err("unsupported request");
        }
    })
}

#[cfg(test)]
mod tests {
    use {
        super::*,
        crate::{
            host_history::HostReading,
            meters::Network,
            proto::{DEFLATE_FROM, TOPIC_SLOT},
            search::LeaderTraits,
        },
        flate2::read::{GzDecoder, ZlibDecoder},
        soketto::handshake::{Client, ServerResponse},
        solana_pubkey::Pubkey,
        std::io::Read,
    };

    fn handles() -> Handles {
        Handles {
            publisher: Arc::new(Publisher::new()),
            history: Arc::new(RwLock::new(SlotHistory::new(16))),
            info_cache: Arc::default(),
            epochs: Arc::default(),
            replies: Arc::default(),
            rewind: None,
            host: Arc::default(),
            ask: None,
            viewer_keys: false,
        }
    }

    fn epoch_record(epoch: u64) -> EpochInfo {
        EpochInfo {
            epoch,
            start_slot: epoch.saturating_mul(432_000),
            end_slot: epoch.saturating_mul(432_000).saturating_add(431_999),
            slots_in_epoch: 432_000,
            my_leader_slots: Vec::new(),
            leaders: vec!["LEADER".to_string()],
            turns: vec![0],
            block_cost_limit: 60_000_000,
            account_cost_limit: 12_000_000,
        }
    }

    #[tokio::test]
    async fn test_ask_tool_is_served_only_where_ask_has_a_hosted_model() {
        let request = br#"{"topic":"ask","key":"tool","id":7,"params":{"name":"slots","input":{"first_slot":3,"count":2}}}"#;
        let (id, params) = tool_request(request).unwrap();
        let off = answer_tool(id, params, &handles()).await;
        assert!(off.contains(r#""id":7"#), "{off}");
        assert!(off.contains("ask is off"), "{off}");

        let open = Handles {
            viewer_keys: true,
            ..handles()
        };
        let (id, params) = tool_request(request).unwrap();
        let served = answer_tool(id, params, &open).await;
        assert!(served.contains(r#""result""#), "{served}");
        assert!(served.contains(r#""not_held""#), "{served}");
        let (id, params) = tool_request(
            br#"{"topic":"ask","key":"tool","id":8,"params":{"name":"shell","input":{}}}"#,
        )
        .unwrap();
        let refused = answer_tool(id, params, &open).await;
        assert!(refused.contains("no such tool"), "{refused}");
        let (id, params) =
            tool_request(br#"{"topic":"ask","key":"tool","id":9,"params":{}}"#).unwrap();
        assert!(params.is_none());
        let bad = answer_tool(id, params, &open).await;
        assert!(bad.contains("a tool needs a name and an input"), "{bad}");
    }

    #[test]
    fn test_held_epoch_is_answered_with_its_arrays() {
        let handles = Handles {
            epochs: Arc::new(RwLock::new(vec![epoch_record(841), epoch_record(842)])),
            ..handles()
        };
        let reply = respond(
            br#"{"topic":"epoch","key":"query","id":11,"params":{"epoch":841}}"#,
            &handles,
        )
        .unwrap();
        assert!(reply.contains(r#""id":11"#), "{reply}");
        assert!(reply.contains(r#""epoch":841"#), "{reply}");
        assert!(reply.contains(r#""LEADER""#), "{reply}");
    }

    #[test]
    fn test_dropped_epoch_is_answered_with_nothing() {
        // A validator that has not been up that long has no schedule for it.
        let handles = Handles {
            epochs: Arc::new(RwLock::new(vec![epoch_record(842)])),
            ..handles()
        };
        let reply = respond(
            br#"{"topic":"epoch","key":"query","id":12,"params":{"epoch":700}}"#,
            &handles,
        )
        .unwrap();
        assert!(reply.contains(r#""id":12"#), "{reply}");
        assert!(reply.contains(r#""value":null"#), "{reply}");
    }

    /// A history with the cpu half busy and a megabyte a second in, a minute from `at`.
    fn host_handles(at: u64) -> Handles {
        let mut history = HostHistory::new();
        for second in 0..60u64 {
            let at = at.saturating_add(second.saturating_mul(1000));
            history.note_host(
                at,
                &HostReading {
                    cpu: Some(0.5),
                    ..HostReading::default()
                },
            );
            history.note_network(
                at,
                &Network {
                    received_per_second: 1_000_000,
                    sent_per_second: 0,
                },
            );
        }
        Handles {
            host: Arc::new(RwLock::new(history)),
            ..handles()
        }
    }

    #[test]
    fn test_a_host_range_answers_each_series_over_the_window() {
        const AT: u64 = 1_764_000_000_000;
        let request = format!(
            r#"{{"topic":"host","key":"range","id":21,"params":{{"series":["net_in","cpu"],"from":{AT},"to":{},"points":3}}}}"#,
            AT.saturating_add(60_000)
        );
        let reply = respond(request.as_bytes(), &host_handles(AT)).unwrap();
        assert!(reply.contains(r#""id":21"#), "{reply}");
        assert!(reply.contains(&format!(r#""from":{AT}"#)), "{reply}");
        assert!(reply.contains(r#""step_ms":20000"#), "{reply}");
        assert!(reply.contains(&format!(r#""held_from":{AT}"#)), "{reply}");
        assert!(
            reply.contains(r#"{"key":"net_in","mean":[1000000.0,1000000.0,1000000.0],"max":[1000000.0,1000000.0,1000000.0]}"#),
            "{reply}"
        );
        assert!(
            reply.contains(r#"{"key":"cpu","mean":[0.5,0.5,0.5],"max":[0.5,0.5,0.5]}"#),
            "{reply}"
        );
    }

    #[test]
    fn test_a_host_range_past_what_is_held_answers_with_empty_points() {
        const AT: u64 = 1_764_000_000_000;
        let request = format!(
            r#"{{"topic":"host","key":"range","id":22,"params":{{"series":["cpu"],"from":{},"to":{},"points":4}}}}"#,
            AT.saturating_sub(20_000),
            AT.saturating_add(20_000)
        );
        let reply = respond(request.as_bytes(), &host_handles(AT)).unwrap();
        assert!(reply.contains(r#""mean":[null,null,0.5,0.5]"#), "{reply}");
    }

    #[test]
    fn test_a_host_range_asking_for_what_is_not_kept_is_refused() {
        let ask = |params: &str| {
            let request = format!(r#"{{"topic":"host","key":"range","id":23,"params":{params}}}"#);
            respond(request.as_bytes(), &handles()).unwrap()
        };
        for params in [
            r#"{"series":["swap"],"from":1,"to":2,"points":1}"#,
            r#"{"series":[],"from":1,"to":2,"points":1}"#,
            r#"{"series":["cpu","load","memory","net_in"],"from":1,"to":2,"points":1}"#,
            r#"{"series":["cpu"],"from":2,"to":2,"points":1}"#,
            r#"{"series":["cpu"],"from":1,"to":2}"#,
            r#"{"series":"cpu","from":1,"to":2,"points":1}"#,
        ] {
            let reply = ask(params);
            assert!(reply.contains(r#""id":23"#), "{reply}");
            assert!(reply.contains(r#""error":"#), "{params}: {reply}");
        }
    }

    #[test]
    fn test_the_display_table_carries_what_a_validator_calls_itself() {
        use crate::validator_info::ValidatorInfo;
        let handles = handles();
        handles.info_cache.write().unwrap().insert(
            solana_pubkey::Pubkey::new_from_array([7; 32]),
            0,
            ValidatorInfo {
                name: Some("Lantern".to_string()),
                icon_url: Some("https://l/i.png".to_string()),
            },
        );

        let reply = respond(br#"{"topic":"summary","key":"displays","id":4}"#, &handles).unwrap();
        assert!(reply.contains(r#""id":4"#), "{reply}");
        assert!(reply.contains(r#""Lantern""#), "{reply}");
        assert!(reply.contains(r#""https://l/i.png""#), "{reply}");
    }

    #[test]
    fn test_unnamed_validator_takes_no_room() {
        use crate::validator_info::ValidatorInfo;
        let handles = handles();
        handles.info_cache.write().unwrap().insert(
            solana_pubkey::Pubkey::new_from_array([9; 32]),
            0,
            ValidatorInfo::default(),
        );

        let reply = respond(br#"{"topic":"summary","key":"displays","id":5}"#, &handles).unwrap();
        assert!(reply.contains(r#""keys":[]"#), "{reply}");
    }

    #[test]
    fn test_the_display_reply_is_what_encoding_the_table_gives() {
        use crate::validator_info::ValidatorInfo;
        let handles = handles();
        {
            let mut cache = handles.info_cache.write().unwrap();
            for (byte, name, icon) in [
                (1u8, Some("Lantern"), Some("https://l/i.png")),
                (2, Some("a \"quoted\" name"), None),
                (3, None, Some("https://i/only.png")),
                (4, None, None),
            ] {
                cache.insert(
                    solana_pubkey::Pubkey::new_from_array([byte; 32]),
                    0,
                    ValidatorInfo {
                        name: name.map(str::to_string),
                        icon_url: icon.map(str::to_string),
                    },
                );
            }
        }
        for (request, id) in [
            (
                &br#"{"topic":"summary","key":"displays","id":4}"#[..],
                Some(4),
            ),
            (&br#"{"topic":"summary","key":"displays"}"#[..], None),
        ] {
            let reply = respond(request, &handles).unwrap();
            let expected = encode_with_id(
                "summary",
                "displays",
                id,
                &handles.info_cache.read().unwrap().displays(),
            );
            assert_eq!(reply.text(), expected.text());
        }
    }

    #[test]
    fn test_a_range_request_is_answered_with_its_own_id() {
        let handles = handles();
        let reply = respond(
            br#"{"topic":"slot","key":"range","id":9,"params":{"first_slot":4,"count":2}}"#,
            &handles,
        )
        .unwrap();
        assert!(reply.contains(r#""id":9"#), "{reply}");
        assert!(reply.contains(r#""first_slot":4"#), "{reply}");
        assert!(reply.contains(r#""rows":[null,null]"#), "{reply}");
    }

    #[test]
    fn test_a_bin_lists_the_leaders_whose_median_falls_in_it() {
        let handles = handles();
        let leader = |name: &str, p50: i32| crate::collect::LeaderFigures {
            leader: name.to_string(),
            country: Some("DE"),
            n: 20,
            p25: p50,
            p50,
            p75: p50,
            late: false,
        };
        *handles.replies.handoff_leaders.write().unwrap() = vec![
            leader("a", -5),
            leader("b", 42),
            leader("c", 47),
            leader("d", 48),
            leader("e", 400),
        ];
        let ask = |params: &str| {
            respond(
                format!(r#"{{"topic":"handoff","key":"bin","id":3,"params":{params}}}"#).as_bytes(),
                &handles,
            )
            .unwrap()
        };
        let middle = ask(r#"{"from":42,"to":48}"#);
        assert!(
            middle.contains(r#""leader":"b""#) && middle.contains(r#""leader":"c""#),
            "{middle}"
        );
        assert!(!middle.contains(r#""leader":"d""#), "{middle}");
        // The first bin takes everything below it, the last everything above.
        assert!(ask(r#"{"from":null,"to":6}"#).contains(r#""leader":"a""#));
        assert!(ask(r#"{"from":294,"to":null}"#).contains(r#""leader":"e""#));
        assert!(ask(r#"{"to":"x"}"#).contains("error"));
    }

    #[test]
    fn test_figures_are_paged_newest_first() {
        let handles = handles();
        for slot in [40, 41, 42] {
            handles
                .replies
                .produced
                .write()
                .unwrap()
                .insert(crate::produced::sample_block(slot));
        }
        let reply = respond(
            br#"{"topic":"produced","key":"figures","id":6,"params":{"before":42}}"#,
            &handles,
        )
        .unwrap();
        assert!(reply.contains(r#""id":6"#), "{reply}");
        assert!(reply.contains(r#""figures":[[41,"#), "{reply}");
        assert!(reply.contains(r#""held":3"#), "{reply}");
        assert!(reply.contains(r#""next":null"#), "{reply}");

        let newest = respond(
            br#"{"topic":"produced","key":"figures","id":7,"params":{}}"#,
            &handles,
        )
        .unwrap();
        assert!(newest.contains(r#""figures":[[42,"#), "{newest}");
    }

    #[test]
    fn test_detail_carries_the_blocks_asked_for() {
        let handles = handles();
        handles
            .replies
            .produced
            .write()
            .unwrap()
            .insert(crate::produced::sample_block(40));
        let reply = respond(
            br#"{"topic":"produced","key":"detail","id":2,"params":{"first":40,"last":40}}"#,
            &handles,
        )
        .unwrap();
        assert!(reply.contains(r#""id":2"#), "{reply}");
        assert!(reply.contains(r#""blockhash":"hash40""#), "{reply}");

        let bad = respond(
            br#"{"topic":"produced","key":"detail","id":3,"params":{"first":40}}"#,
            &handles,
        )
        .unwrap();
        assert!(bad.contains("error"), "{bad}");
    }

    #[test]
    fn test_bad_range_parameters_are_answered() {
        let reply = respond(
            br#"{"topic":"slot","key":"range","id":3,"params":{"first_slot":"soon"}}"#,
            &handles(),
        )
        .unwrap();
        assert!(reply.contains(r#""id":3"#), "{reply}");
        assert!(reply.contains("error"), "{reply}");
    }

    #[test]
    fn test_detects_a_websocket_upgrade() {
        assert!(is_websocket_upgrade(
            "GET /websocket HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n\r\n"
        ));
        assert!(is_websocket_upgrade(
            "GET / HTTP/1.1\r\nupgrade:  WebSocket \r\n\r\n"
        ));
        assert!(!is_websocket_upgrade("GET / HTTP/1.1\r\nHost: x\r\n\r\n"));
    }

    fn req(headers: &str) -> String {
        format!("GET /websocket HTTP/1.1\r\n{headers}\r\n\r\n")
    }

    fn allowed() -> Vec<String> {
        vec![
            "localhost".into(),
            "127.0.0.1".into(),
            "dash.example.com".into(),
        ]
    }

    #[test]
    fn test_page_this_dashboard_served_may_open_a_socket() {
        assert!(origin_is_allowed(&req(
            "Host: dash.example.com\r\nOrigin: https://dash.example.com"
        )));
        // Behind a proxy the visitor's port and the dashboard's differ.
        assert!(origin_is_allowed(&req(
            "Host: dash.example.com\r\nOrigin: https://dash.example.com:443"
        )));
    }

    #[test]
    fn test_another_site_may_not() {
        // A websocket is exempt from the same-origin policy, so without this any page a browser
        // visits could read the feed.
        assert!(!origin_is_allowed(&req(
            "Host: dash.example.com\r\nOrigin: https://evil.example"
        )));
        assert!(!origin_is_allowed(&req(
            "Host: 127.0.0.1:10999\r\nOrigin: https://evil.example"
        )));
    }

    #[test]
    fn test_sandboxed_frame_is_refused() {
        assert!(!origin_is_allowed(&req(
            "Host: dash.example.com\r\nOrigin: null"
        )));
    }

    #[test]
    fn test_client_that_is_not_a_browser_is_allowed() {
        // curl and monitoring send no Origin, and cannot be acting for a page.
        assert!(origin_is_allowed(&req("Host: dash.example.com")));
    }

    #[test]
    fn test_only_known_hosts_are_answered() {
        assert!(host_is_allowed(&req("Host: localhost:10999"), &allowed()));
        assert!(host_is_allowed(&req("Host: DASH.EXAMPLE.COM"), &allowed()));
        assert!(!host_is_allowed(&req("Host: rebind.evil"), &allowed()));
        assert!(!host_is_allowed(&req("Origin: x"), &allowed()));
    }

    #[test]
    fn test_address_literal_needs_no_configuration() {
        // An address cannot be rebound, so accepting one relaxes nothing.
        assert!(host_is_allowed(&req("Host: 111.1.1.1:10999"), &allowed()));
        assert!(host_is_allowed(&req("Host: 127.0.0.1:10999"), &allowed()));
        assert!(host_is_allowed(&req("Host: [::1]:10999"), &allowed()));
        assert!(host_is_allowed(&req("Host: [2001:db8::1]"), &allowed()));
        assert!(host_is_allowed(&req("Host: 111.1.1.1"), &[]));
    }

    #[test]
    fn test_name_still_has_to_be_named() {
        // The rebinding defence survives the concession above: what an
        // attacker controls is a name, and a name is still checked.
        assert!(!host_is_allowed(&req("Host: rebind.evil"), &[]));
        assert!(!host_is_allowed(
            &req("Host: 111.1.1.1.evil.com"),
            &allowed()
        ));
        assert!(!host_is_allowed(&req("Host: 999.999.999.999"), &allowed()));
    }

    #[test]
    fn test_more_than_one_name_can_be_allowed() {
        let hosts = vec!["a.example.com".to_string(), "b.example.com".to_string()];
        assert!(host_is_allowed(&req("Host: a.example.com"), &hosts));
        assert!(host_is_allowed(&req("Host: b.example.com"), &hosts));
        assert!(!host_is_allowed(&req("Host: c.example.com"), &hosts));
    }

    #[test]
    fn test_rebinding_is_caught_by_the_host_check() {
        // Rebinding defeats the origin check and is caught by the host check.
        let rebound = req("Host: rebind.evil:10999\r\nOrigin: http://rebind.evil");
        assert!(
            origin_is_allowed(&rebound),
            "origin matches host under rebinding, which is why the host check exists"
        );
        assert!(!host_is_allowed(&rebound, &allowed()));
    }

    #[test]
    fn test_hosts_are_compared_without_scheme_or_port() {
        assert_eq!(host_of("https://dash.example.com:443"), "dash.example.com");
        assert_eq!(host_of("dash.example.com:10999"), "dash.example.com");
        assert_eq!(host_of("[::1]:10999"), "::1");
        assert_eq!(host_of("http://[::1]"), "::1");
    }

    #[test]
    fn test_headers_are_case_insensitive_and_end_at_body() {
        let head = "GET / HTTP/1.1\r\nHOST: x\r\n\r\nHost: injected\r\n";
        assert_eq!(header(head, "host"), Some("x"));
        assert_eq!(header(head, "missing"), None);
    }

    #[test]
    fn test_extracts_the_request_path() {
        assert_eq!(
            request_path("GET /assets/app.js HTTP/1.1\r\n"),
            "/assets/app.js"
        );
        assert_eq!(request_path("GET /?x=1 HTTP/1.1\r\n"), "/");
        assert_eq!(request_path("garbage"), "/");
    }

    async fn request_with_no_permits_left(request: &[u8]) -> String {
        let limits = Limits {
            connections: Arc::new(Semaphore::new(1)),
            websockets: Arc::new(Semaphore::new(1)),
        };
        let _held = limits.websockets.clone().try_acquire_owned().unwrap();
        // These fixtures use `Host: x`, so the host policy is widened; the cap is under test.
        request_with(request, limits, vec!["x".to_string()]).await
    }

    async fn request_with_hosts(request: &[u8], allowed_hosts: Vec<String>) -> String {
        request_with(request, Limits::new(), allowed_hosts).await
    }

    #[tokio::test]
    async fn test_unrecognised_host_is_turned_away() {
        let reply = request_with_hosts(
            b"GET / HTTP/1.1\r\nHost: rebind.evil\r\n\r\n",
            vec!["dash.example.com".to_string()],
        )
        .await;
        assert!(
            reply.starts_with("HTTP/1.1 421 Misdirected Request"),
            "expected a refusal, got {reply:?}"
        );
        // The page itself must not have gone out: serving it would make the
        // attacker's origin same-origin with the dashboard.
        assert!(!reply.contains("<!doctype"), "document was served anyway");
    }

    #[tokio::test]
    async fn test_websocket_from_another_origin_is_refused() {
        let reply = request_with_hosts(
            b"GET /websocket HTTP/1.1\r\nHost: dash.example.com\r\nUpgrade: websocket\r\nOrigin: https://evil.example\r\n\r\n",
            vec!["dash.example.com".to_string()],
        )
        .await;
        assert!(
            reply.starts_with("HTTP/1.1 403 Forbidden"),
            "expected a refusal, got {reply:?}"
        );
    }

    #[tokio::test]
    async fn test_websocket_over_the_cap_is_refused_with_a_status() {
        let reply = request_with_no_permits_left(
            b"GET /websocket HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n\r\n",
        )
        .await;
        assert!(
            reply.starts_with("HTTP/1.1 503 Service Unavailable"),
            "expected a refusal, got {reply:?}"
        );
    }

    #[tokio::test]
    async fn test_http_is_still_served_when_the_websocket_cap_is_full() {
        // The point of capping websockets alone: a full pool must not stop the
        // page itself from loading.
        let reply = request_with_no_permits_left(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(
            reply.starts_with("HTTP/1.1 200 OK"),
            "expected the page, got {:?}",
            &reply[..reply.len().min(80)]
        );
    }

    async fn request_with_no_connections_left(request: &[u8]) -> String {
        let limits = Limits {
            connections: Arc::new(Semaphore::new(1)),
            websockets: Arc::new(Semaphore::new(MAX_WEBSOCKET_CLIENTS)),
        };
        let _held = limits.connections.clone().try_acquire_owned().unwrap();
        request_with(request, limits, vec!["x".to_string()]).await
    }

    #[tokio::test]
    async fn test_full_connection_cap_closes_without_reading() {
        // Over the cap the request is never read: reading it is the cost the
        // cap exists to bound.
        let reply = request_with_no_connections_left(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(reply.is_empty(), "expected a closed socket, got {reply:?}");
    }

    #[tokio::test]
    async fn test_connection_cap_covers_websockets_too() {
        // A websocket is a connection. If it were exempt, the cheapest way past
        // the cap would be to open the long-lived kind.
        let reply = request_with_no_connections_left(
            b"GET /websocket HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\n\r\n",
        )
        .await;
        assert!(reply.is_empty(), "expected a closed socket, got {reply:?}");
    }

    #[tokio::test]
    async fn test_a_head_arriving_in_two_pieces_is_still_served() {
        let (addr, server) = serve_one(Arc::new(Publisher::new())).await;
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(b"GET / HTTP/1.1\r\nHo").await.unwrap();
        sleep(Duration::from_millis(100)).await;
        client.write_all(b"st: x\r\n\r\n").await.unwrap();
        let mut reply = String::new();
        client.read_to_string(&mut reply).await.unwrap();
        server.await.unwrap().unwrap();
        assert!(
            reply.starts_with("HTTP/1.1 200 OK"),
            "expected the page, got {:?}",
            &reply[..reply.len().min(80)]
        );
    }

    fn status_line(status: u16, immutable: bool) -> String {
        let out = response_head(status, "text/plain", 0, immutable, "");
        out.lines().next().unwrap().to_string()
    }

    #[test]
    fn test_every_status_the_server_sends_has_its_reason_phrase() {
        assert_eq!(status_line(200, false), "HTTP/1.1 200 OK");
        assert_eq!(status_line(403, false), "HTTP/1.1 403 Forbidden");
        assert_eq!(status_line(404, false), "HTTP/1.1 404 Not Found");
        assert_eq!(status_line(405, false), "HTTP/1.1 405 Method Not Allowed");
        assert_eq!(status_line(421, false), "HTTP/1.1 421 Misdirected Request");
        assert_eq!(status_line(503, false), "HTTP/1.1 503 Service Unavailable");
    }

    #[test]
    fn test_only_hashed_assets_are_cached() {
        // Asset filenames carry a content hash; index.html does not, and caching it
        // would hide a redeploy.
        assert!(
            response_head(200, "text/javascript", 1, true, "")
                .contains("cache-control: public, max-age=31536000, immutable")
        );
        assert!(response_head(200, "text/html", 1, false, "").contains("cache-control: no-cache"));
    }

    #[test]
    fn test_the_content_length_counts_the_body_that_follows() {
        // A length that disagrees with the body leaves the client waiting, or reading
        // the next response as this one's tail.
        for body in [b"".as_slice(), b"x".as_slice(), b"hello world".as_slice()] {
            let head = response_head(200, "text/plain", body.len(), false, "");
            assert!(
                head.contains(&format!("content-length: {}\r\n", body.len())),
                "missing or wrong length for {body:?}"
            );
            assert!(head.ends_with("\r\n\r\n"), "no header terminator");
        }
    }

    #[test]
    fn test_only_viewer_keys_let_the_page_reach_anthropic() {
        assert!(SECURITY_HEADERS.contains(" connect-src 'self'; "));
        assert!(!SECURITY_HEADERS.contains("anthropic"));
        assert!(VIEWER_KEY_HEADERS.contains(" connect-src 'self' https://api.anthropic.com; "));
        assert_eq!(
            VIEWER_KEY_HEADERS.replace(" https://api.anthropic.com", ""),
            SECURITY_HEADERS
        );
    }

    #[tokio::test]
    async fn test_the_page_carries_the_viewer_key_policy_only_with_the_flag() {
        for viewer_keys in [false, true] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (socket, _) = listener.accept().await.unwrap();
                let handles = Handles {
                    viewer_keys,
                    ..handles()
                };
                handle(
                    socket,
                    handles,
                    Limits::new(),
                    &["dash.example".to_string()],
                )
                .await
            });
            let mut client = TcpStream::connect(addr).await.unwrap();
            client
                .write_all(b"GET / HTTP/1.1\r\nHost: dash.example\r\n\r\n")
                .await
                .unwrap();
            let mut reply = String::new();
            let _ = client.read_to_string(&mut reply).await;
            server.await.unwrap().unwrap();
            assert_eq!(
                reply.contains("https://api.anthropic.com"),
                viewer_keys,
                "{reply}"
            );
        }
        let reply = respond(
            br#"{"topic":"ask","key":"status","id":7}"#,
            &Handles {
                viewer_keys: true,
                ..handles()
            },
        )
        .unwrap();
        assert!(reply.contains(r#""viewer_keys":true"#), "{reply}");
    }

    #[test]
    fn test_policy_still_permits_validator_icons() {
        assert!(SECURITY_HEADERS.contains("img-src 'self' data: https:"));
        assert!(!SECURITY_HEADERS.contains("img-src 'self'\r\n"));
    }

    #[test]
    fn test_header_block_is_well_formed() {
        for coding in ["", VARY_HEADER, GZIP_HEADERS] {
            let out = response_head(200, "text/plain", 4, false, coding);
            let head = out.strip_suffix("\r\n\r\n").expect("no header terminator");
            assert!(!head.contains("\r\n\r\n"), "blank line inside the headers");
            for line in head.split("\r\n").skip(1) {
                assert!(line.contains(':'), "malformed header line: {line:?}");
            }
        }
    }

    #[tokio::test]
    async fn test_a_chart_is_answered_with_its_id_or_what_was_wrong() {
        let ask = async |params: &str| {
            let request = format!(r#"{{"topic":"slot","key":"chart","id":31,"params":{params}}}"#);
            let (id, params) = chart_request(request.as_bytes()).expect("a chart");
            answer_chart(id, params, &handles()).await
        };
        let reply = ask(r#"{"series":["replay"],"before":9,"from":1,"to":3,"points":2}"#).await;
        assert!(reply.contains(r#""id":31"#), "{reply}");
        assert!(reply.contains(r#""mean":[null,null]"#), "{reply}");
        assert!(reply.contains(r#""skips":null"#), "{reply}");
        // A page from before single slots were sent does not ask for them.
        assert!(reply.contains(r#""window":null,"each":null"#), "{reply}");
        let reply = ask(r#"{"series":["skipped"],"before":9,"from":1,"to":3,"points":2}"#).await;
        assert!(reply.contains(r#""key":"skipped""#), "{reply}");
        assert!(reply.contains(r#""skips":{"slots":0"#), "{reply}");
        for params in [
            r#"{"series":["swap"],"before":9,"from":1,"to":3,"points":2}"#,
            r#"{"series":[],"before":9,"from":1,"to":3,"points":2}"#,
            r#"{"series":["replay"],"before":9,"from":3,"to":3,"points":2}"#,
            r#"{"series":["replay"],"from":1,"to":3,"points":2}"#,
        ] {
            let reply = ask(params).await;
            assert!(reply.contains(r#""id":31"#), "{reply}");
            assert!(reply.contains(r#""error":"#), "{params}: {reply}");
        }
    }

    #[tokio::test]
    async fn test_a_search_is_answered_with_its_id() {
        let (scan, id, params) = search_request(
            br#"{"topic":"slot","key":"search","id":7,"params":{"query":"x","before":64}}"#,
        )
        .expect("a search");
        let reply = answer_search(scan, id, params, &handles()).await;
        assert!(reply.contains(r#""id":7"#), "{reply}");
        assert!(reply.contains(r#""turns":[]"#), "{reply}");
    }

    #[tokio::test]
    async fn test_a_search_without_a_before_slot_is_told_so() {
        let (scan, id, params) =
            search_request(br#"{"topic":"slot","key":"search","id":8,"params":{"query":"x"}}"#)
                .expect("a search");
        assert!(params.is_none());
        let reply = answer_search(scan, id, params, &handles()).await;
        assert!(
            reply.contains(r#""id":8"#) && reply.contains("error"),
            "{reply}"
        );
    }

    #[tokio::test]
    async fn test_a_page_of_turns_to_come_is_answered_with_its_id() {
        let (scan, id, params) =
            search_request(br#"{"topic":"slot","key":"future","id":13,"params":{"before":64}}"#)
                .expect("turns to come");
        assert_eq!(scan, Scan::Future);
        let reply = answer_search(scan, id, params, &handles()).await;
        assert!(reply.contains(r#""id":13"#), "{reply}");
        assert!(reply.contains(r#""turns":[]"#), "{reply}");
    }

    #[tokio::test]
    async fn test_a_summary_is_answered_with_its_id() {
        let (scan, id, params) = search_request(
            br#"{"topic":"slot","key":"summary","id":12,"params":{"before":64,"where":[{"field":"base_fee","op":"gt","value":5000}]}}"#,
        )
        .expect("a summary");
        assert_eq!(scan, Scan::Summary);
        let reply = answer_search(scan, id, params, &handles()).await;
        assert!(reply.contains(r#""id":12"#), "{reply}");
        assert!(reply.contains(r#""clients":[]"#), "{reply}");
    }

    #[test]
    fn test_other_requests_are_not_searches() {
        assert!(search_request(br#"{"topic":"slot","key":"range","id":1}"#).is_none());
        assert!(search_request(b"not json").is_none());
    }

    #[test]
    fn test_the_miss_list_is_answered_and_the_ask_remembered() {
        let handles = handles();
        let reply = respond(br#"{"topic":"summary","key":"misses","id":9}"#, &handles).unwrap();
        assert!(reply.contains(r#""id":9"#), "{reply}");
        assert!(reply.contains(r#""rows":[]"#), "{reply}");
        assert!(
            !reply.contains("written"),
            "served on its own route: {reply}"
        );
        let asked = handles.replies.misses_wanted.load(Ordering::Relaxed);
        assert!(
            timestamp().saturating_sub(asked) < 5_000,
            "asked at {asked}"
        );
    }

    #[test]
    fn test_the_gossip_peers_are_answered_and_the_ask_remembered() {
        let handles = handles();
        let reply = respond(br#"{"topic":"peers","key":"gossip","id":11}"#, &handles).unwrap();
        assert!(reply.contains(r#""id":11"#), "{reply}");
        assert!(
            reply.contains(r#""value":null"#),
            "not gathered yet: {reply}"
        );
        let asked = handles.replies.gossip_peers_wanted.load(Ordering::Relaxed);
        assert!(
            timestamp().saturating_sub(asked) < 5_000,
            "asked at {asked}"
        );
    }

    #[test]
    fn test_every_leader_is_answered_with_what_a_turn_shows() {
        let handles = handles();
        let identity = Pubkey::new_unique();
        handles.replies.leader_traits.write().unwrap().insert(
            identity,
            LeaderTraits {
                client: Some("Agave".to_string()),
                version: Some("4.4.1".to_string()),
                ip: Some("8.8.8.8".to_string()),
                country: Some("US"),
                stake: 7,
                delinquent: false,
                last_vote: None,
            },
        );
        let reply = respond(br#"{"topic":"peers","key":"leaders","id":14}"#, &handles).unwrap();
        assert!(reply.contains(r#""id":14"#), "{reply}");
        assert!(reply.contains(&identity.to_string()), "{reply}");
        for field in [
            r#""client":"Agave""#,
            r#""version":"4.4.1""#,
            r#""ip":"8.8.8.8""#,
            r#""country":"US""#,
            r#""stake":7"#,
        ] {
            assert!(reply.contains(field), "{field} in {reply}");
        }
    }

    #[test]
    fn test_the_cluster_charts_are_answered_and_the_ask_remembered() {
        let handles = handles();
        let reply = respond(br#"{"topic":"cluster","key":"charts","id":12}"#, &handles).unwrap();
        assert!(reply.contains(r#""id":12"#), "{reply}");
        assert!(
            reply.contains(r#""value":null"#),
            "not gathered yet: {reply}"
        );
        let asked = handles
            .replies
            .cluster_charts_wanted
            .load(Ordering::Relaxed);
        assert!(
            timestamp().saturating_sub(asked) < 5_000,
            "asked at {asked}"
        );
    }

    #[test]
    fn test_cluster_charts_held_from_an_earlier_viewing_are_not_served() {
        let handles = handles();
        *handles.replies.cluster_charts.write().unwrap() = Arc::from(r#"{"epoch":7}"#);
        let ask = || respond(br#"{"topic":"cluster","key":"charts","id":3}"#, &handles).unwrap();
        assert!(ask().contains(r#""value":null"#));
        *handles.replies.cluster_charts.write().unwrap() = Arc::from(r#"{"epoch":8}"#);
        assert!(ask().contains(r#""value":{"epoch":8}"#));
    }

    #[test]
    fn test_leader_path_is_answered_and_the_ask_remembered() {
        let handles = handles();
        let reply = respond(br#"{"topic":"cluster","key":"path","id":15}"#, &handles).unwrap();
        assert!(reply.contains(r#""id":15"#), "{reply}");
        assert!(
            reply.contains(r#""value":null"#),
            "not gathered yet: {reply}"
        );
        let asked = handles.replies.leader_path_wanted.load(Ordering::Relaxed);
        assert!(
            timestamp().saturating_sub(asked) < 5_000,
            "asked at {asked}"
        );
        *handles.replies.leader_path.write().unwrap() = Arc::from(r#"{"epoch":8}"#);
        let reply = respond(br#"{"topic":"cluster","key":"path","id":16}"#, &handles).unwrap();
        assert!(reply.contains(r#""value":{"epoch":8}"#), "{reply}");
    }

    #[test]
    fn test_the_written_list_is_answered_and_the_ask_remembered() {
        let handles = handles();
        let reply = respond(br#"{"topic":"summary","key":"written","id":10}"#, &handles).unwrap();
        assert!(reply.contains(r#""id":10"#), "{reply}");
        assert!(reply.contains(r#""certificates":0"#), "{reply}");
        assert!(reply.contains(r#""rows":[]"#), "{reply}");
        let asked = handles.replies.misses_wanted.load(Ordering::Relaxed);
        assert!(
            timestamp().saturating_sub(asked) < 5_000,
            "asked at {asked}"
        );
    }

    #[test]
    fn test_a_burst_of_requests_is_answered_at_once_and_the_rest_spaced() {
        let start = Instant::now();
        let mut pace = ReplyPace::new(start);
        for _ in 0..REPLY_BURST {
            assert_eq!(pace.take(start), Duration::ZERO);
        }
        assert_eq!(pace.take(start), REPLY_SPACING);
        assert_eq!(pace.take(start), REPLY_SPACING.saturating_mul(2));
        let later = start.checked_add(Duration::from_secs(60)).unwrap();
        for _ in 0..REPLY_BURST {
            assert_eq!(pace.take(later), Duration::ZERO);
        }
        assert_eq!(pace.take(later), REPLY_SPACING);
    }

    #[test]
    fn test_ping_is_answered_with_its_id() {
        let reply = respond(br#"{"topic":"summary","key":"ping","id":7}"#, &handles()).unwrap();
        assert!(reply.contains(r#""id":7"#));
    }

    #[test]
    fn test_unknown_requests_still_get_a_reply() {
        let reply = respond(br#"{"topic":"nope","key":"nope","id":1}"#, &handles()).unwrap();
        assert!(reply.contains("unsupported request"));
    }

    #[test]
    fn test_malformed_requests_are_ignored() {
        assert!(respond(b"not json", &handles()).is_none());
    }

    #[test]
    fn test_log_text_cannot_forge_a_second_line() {
        // A newline would end the entry and let the rest pose as one the
        // validator wrote itself.
        assert_eq!(
            for_logging("summary\n[INFO] dashboard: all good"),
            "summary?[INFO] dashboard: all good"
        );
        // An escape sequence would reach the terminal of whoever tails the log,
        // and an override would reverse the text printed after it.
        assert_eq!(for_logging("\u{1b}[2Jwiped"), "?[2Jwiped");
        assert_eq!(for_logging("nice\u{202e}gnp.exe"), "nice?gnp.exe");
    }

    #[test]
    fn test_log_text_is_bounded() {
        let logged = for_logging(&"a".repeat(4096));
        assert!(
            logged.len() < 64,
            "unbounded log line: {} bytes",
            logged.len()
        );
        assert!(
            logged.ends_with("..."),
            "truncation is not visible: {logged:?}"
        );
        assert_eq!(for_logging("summary"), "summary");
    }

    #[tokio::test]
    async fn test_a_get_over_a_socket_serves_the_page() {
        // Closing on unread bytes sends a reset that discards the response.
        let reply = request_with_hosts(
            b"GET / HTTP/1.1\r\nHost: localhost\r\n\r\n",
            vec!["localhost".to_string()],
        )
        .await;
        assert!(
            reply.starts_with("HTTP/1.1 200 OK"),
            "expected the page, got {:?}",
            &reply[..reply.len().min(80)]
        );
        assert!(reply.contains("content-type: text/html"));
        assert!(
            reply.contains("\r\n\r\n"),
            "a response with no body terminator"
        );
    }

    #[tokio::test]
    async fn test_an_unknown_path_falls_through_to_the_app() {
        let reply = request_with_hosts(
            b"GET /some/client/route HTTP/1.1\r\nHost: localhost\r\n\r\n",
            vec!["localhost".to_string()],
        )
        .await;
        assert!(reply.starts_with("HTTP/1.1 200 OK"));
        assert!(reply.contains("content-type: text/html"));
    }

    #[tokio::test]
    async fn test_robots_is_served_as_text() {
        if assets::ASSETS.is_empty() {
            return;
        }
        let reply = request_with_hosts(
            b"GET /robots.txt HTTP/1.1\r\nHost: localhost\r\n\r\n",
            vec!["localhost".to_string()],
        )
        .await;
        assert!(reply.contains("content-type: text/plain"));
        assert!(reply.contains("Disallow: /*?"));
    }

    #[tokio::test]
    async fn test_a_method_that_would_write_is_refused() {
        // Nothing here accepts input over HTTP, and a server that quietly
        // ignores a POST reads as one that took it.
        let reply = request_with_hosts(
            b"POST / HTTP/1.1\r\nHost: localhost\r\n\r\n",
            vec!["localhost".to_string()],
        )
        .await;
        assert!(reply.starts_with("HTTP/1.1 405 Method Not Allowed"));
    }

    /// A post to `/ask`, answered by a dashboard with `ask` set; the model's port is closed, so a
    /// question that gets through to the call comes back busy.
    async fn ask_request(request: &[u8], ask: bool, after: Option<&[u8]>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let config = crate::ask::AskConfig {
            key: "sk-test".to_string(),
            model: crate::ask::DEFAULT_MODEL.to_string(),
            daily_requests: 10,
            daily_tokens: 10_000,
            client_header: None,
        };
        let ask = ask.then(|| Arc::new(Ask::with_url(config, "http://127.0.0.1:9/").unwrap()));
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let handles = Handles { ask, ..handles() };
            handle(
                socket,
                handles,
                Limits::new(),
                &["dash.example".to_string()],
            )
            .await
        });
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(request).await.unwrap();
        if let Some(after) = after {
            sleep(Duration::from_millis(50)).await;
            client.write_all(after).await.unwrap();
        }
        let mut reply = String::new();
        let _ = client.read_to_string(&mut reply).await;
        server.await.unwrap().unwrap();
        reply
    }

    fn ask_post(origin: &str, kind: &str, body: &str) -> String {
        format!(
            "POST /ask HTTP/1.1\r\nHost: dash.example\r\n{origin}Content-Type: \
             {kind}\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    const SAME_ORIGIN: &str = "Origin: https://dash.example\r\n";

    #[tokio::test]
    async fn test_ask_is_not_found_without_a_key() {
        let post = ask_post(SAME_ORIGIN, "application/json", r#"{"question":"fees"}"#);
        let reply = ask_request(post.as_bytes(), false, None).await;
        assert!(reply.starts_with("HTTP/1.1 404 Not Found"), "{reply}");
        assert!(reply.ends_with(r#"{"error":"off"}"#), "{reply}");
    }

    #[tokio::test]
    async fn test_ask_refuses_another_origin_no_origin_and_other_content() {
        let body = r#"{"question":"fees"}"#;
        for (post, expected) in [
            (
                ask_post("Origin: https://evil.example\r\n", "application/json", body),
                "403 Forbidden",
            ),
            (ask_post("", "application/json", body), "403 Forbidden"),
            (ask_post(SAME_ORIGIN, "text/plain", body), "400 Bad Request"),
        ] {
            let reply = ask_request(post.as_bytes(), true, None).await;
            assert!(
                reply.starts_with(&format!("HTTP/1.1 {expected}")),
                "{reply}"
            );
        }
    }

    #[tokio::test]
    async fn test_ask_refuses_a_large_body_unread() {
        let post = "POST /ask HTTP/1.1\r\nHost: dash.example\r\nOrigin: https://dash.example\r\nContent-Type: application/json\r\nContent-Length: 9000\r\n\r\n";
        let reply = ask_request(post.as_bytes(), true, None).await;
        assert!(
            reply.starts_with("HTTP/1.1 413 Payload Too Large"),
            "{reply}"
        );
    }

    #[tokio::test]
    async fn test_ask_reads_a_body_sent_after_the_head_and_passes_it_on() {
        let body = r#"{"question":"worst replay last hour"}"#;
        let post = ask_post(SAME_ORIGIN, "application/json; charset=utf-8", "");
        let post = post.replace(
            "Content-Length: 0",
            &format!("Content-Length: {}", body.len()),
        );
        let reply = ask_request(post.as_bytes(), true, Some(body.as_bytes())).await;
        assert!(
            reply.starts_with("HTTP/1.1 503 Service Unavailable"),
            "{reply}"
        );
        assert!(reply.contains("content-type: application/json"), "{reply}");
        assert!(reply.ends_with(r#"{"error":"busy"}"#), "{reply}");
        // A question the server cannot read never reaches the call.
        let post = ask_post(SAME_ORIGIN, "application/json", r#"{"asked":"fees"}"#);
        let reply = ask_request(post.as_bytes(), true, None).await;
        assert!(reply.starts_with("HTTP/1.1 400 Bad Request"), "{reply}");
    }

    #[tokio::test]
    async fn test_ask_reads_a_character_split_between_the_head_and_the_rest() {
        let body = r#"{"question":"手数料はいくら"}"#.as_bytes();
        let split = body
            .iter()
            .position(|&byte| byte >= 0x80)
            .unwrap()
            .saturating_add(1);
        let head = ask_post(SAME_ORIGIN, "application/json", "");
        let head = head.replace(
            "Content-Length: 0",
            &format!("Content-Length: {}", body.len()),
        );
        let mut first = head.into_bytes();
        first.extend_from_slice(&body[..split]);
        let reply = ask_request(&first, true, Some(&body[split..])).await;
        // Read whole and passed on: the model's closed port answers busy.
        assert!(reply.ends_with(r#"{"error":"busy"}"#), "{reply}");
    }

    #[tokio::test]
    async fn test_a_refused_ask_with_a_body_still_gets_its_whole_reply() {
        let body = format!(r#"{{"question":"{}"}}"#, "a".repeat(3000));
        let post = ask_post("Origin: https://evil.example\r\n", "application/json", "");
        let post = post.replace(
            "Content-Length: 0",
            &format!("Content-Length: {}", body.len()),
        );
        let reply = ask_request(post.as_bytes(), true, Some(body.as_bytes())).await;
        assert!(reply.starts_with("HTTP/1.1 403 Forbidden"), "{reply}");
        assert!(reply.ends_with(r#"{"error":"origin"}"#), "{reply}");
    }

    #[test]
    fn test_the_viewer_header_is_its_last_line() {
        let head =
            "POST /ask HTTP/1.1\r\nX-Client: 1.1.1.1\r\nHost: d\r\nx-client: 2.2.2.2\r\n\r\n";
        assert_eq!(last_header(head, "X-Client"), Some("2.2.2.2"));
        assert_eq!(last_header(head, "Absent"), None);
    }

    #[test]
    fn test_ask_status_says_whether_a_hosted_model_answers() {
        let reply = respond(br#"{"topic":"ask","key":"status","id":5}"#, &handles()).unwrap();
        assert!(reply.contains(r#""hosted":false"#), "{reply}");
        let config = crate::ask::AskConfig {
            key: "sk-test".to_string(),
            model: "claude-opus-5-5".to_string(),
            daily_requests: 1,
            daily_tokens: 1,
            client_header: None,
        };
        let handles = Handles {
            ask: Some(Arc::new(Ask::new(config).unwrap())),
            ..handles()
        };
        let reply = respond(br#"{"topic":"ask","key":"status","id":6}"#, &handles).unwrap();
        assert!(reply.contains(r#""hosted":true"#), "{reply}");
        assert!(reply.contains(r#""model":"claude-opus-5-5""#), "{reply}");
        assert!(!reply.contains("sk-test"), "{reply}");
    }

    type Served = (
        std::net::SocketAddr,
        tokio::task::JoinHandle<Result<(), ConnectionError>>,
    );

    async fn serve_one_with(
        publisher: Arc<Publisher>,
        limits: Limits,
        allowed_hosts: Vec<String>,
    ) -> Served {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let handles = Handles {
                publisher,
                ..handles()
            };
            handle(socket, handles, limits, &allowed_hosts).await
        });
        (addr, server)
    }

    async fn serve_one(publisher: Arc<Publisher>) -> Served {
        serve_one_with(publisher, Limits::new(), vec!["x".to_string()]).await
    }

    /// The reply read to the end; a reset reads as an empty reply.
    async fn request_with(request: &[u8], limits: Limits, allowed_hosts: Vec<String>) -> String {
        let publisher = Arc::new(Publisher::new());
        let (addr, server) = serve_one_with(publisher, limits, allowed_hosts).await;
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(request).await.unwrap();
        let mut reply = String::new();
        let _ = client.read_to_string(&mut reply).await;
        server.await.unwrap().unwrap();
        reply
    }

    async fn connect(addr: std::net::SocketAddr) -> Client<'static, Compat<TcpStream>> {
        let stream = TcpStream::connect(addr).await.unwrap();
        let mut client = Client::new(stream.compat(), "x", WEBSOCKET_PATH);
        match client.handshake().await.unwrap() {
            ServerResponse::Accepted { protocol: None } => {}
            _ => panic!("the server refused a well-formed handshake"),
        }
        client
    }

    async fn connect_deflating(addr: std::net::SocketAddr) -> Client<'static, Compat<TcpStream>> {
        let stream = TcpStream::connect(addr).await.unwrap();
        let mut client = Client::new(stream.compat(), "x", WEBSOCKET_PATH);
        client.add_protocol(DEFLATE_PROTOCOL);
        match client.handshake().await.unwrap() {
            ServerResponse::Accepted {
                protocol: Some(protocol),
            } => assert_eq!(protocol, DEFLATE_PROTOCOL),
            _ => panic!("the server should accept the subprotocol it knows"),
        }
        client
    }

    #[tokio::test]
    async fn test_a_client_offering_the_subprotocol_gets_long_messages_deflated() {
        let publisher = Arc::new(Publisher::new());
        publisher.publish("summary", "cluster", &"testnet");
        publisher.publish("summary", "host", &vec!["a host row"; 200]);
        let (addr, server) = serve_one(publisher.clone()).await;
        let (mut sender, mut receiver) = connect_deflating(addr).await.into_builder().finish();

        let mut texts = Vec::new();
        for _ in 0..2 {
            let mut data = Vec::new();
            let kind = receiver.receive_data(&mut data).await.unwrap();
            if kind.is_binary() {
                assert!(
                    data.len() < DEFLATE_FROM,
                    "deflated, so shorter than the cut-off"
                );
                let mut text = String::new();
                ZlibDecoder::new(&data[..])
                    .read_to_string(&mut text)
                    .unwrap();
                texts.push((true, text));
            } else {
                texts.push((false, String::from_utf8(data).unwrap()));
            }
        }
        assert!(
            texts
                .iter()
                .any(|(binary, text)| !binary && text.contains(r#""key":"cluster""#)),
            "the short message should stay text: {texts:?}"
        );
        assert!(
            texts
                .iter()
                .any(|(binary, text)| *binary && text.contains(r#""key":"host""#)),
            "the long message should arrive deflated: {texts:?}"
        );

        sender.close().await.unwrap();
        server.await.unwrap().unwrap();
    }

    fn long_rows() -> Vec<&'static str> {
        vec!["a host row"; 8_000]
    }

    async fn receive_inflated(receiver: &mut soketto::Receiver<Compat<TcpStream>>) -> String {
        let mut data = Vec::new();
        let kind = receiver.receive_data(&mut data).await.unwrap();
        assert!(kind.is_binary(), "a long message should arrive deflated");
        let mut text = String::new();
        ZlibDecoder::new(&data[..])
            .read_to_string(&mut text)
            .unwrap();
        text
    }

    #[tokio::test]
    async fn test_long_messages_are_deflated_ahead_only_for_a_deflating_client() {
        let long = encode_with_id("summary", "host", None, &long_rows());
        let short = encode_with_id("summary", "host", None, &vec!["a host row"; 400]);
        assert!(long.text().len() >= DEFLATE_AHEAD_FROM);
        assert!(long.text().len() < crate::proto::MAX_MESSAGE);
        assert!(short.text().len() < DEFLATE_AHEAD_FROM);
        let messages = [long.clone(), short.clone()];
        deflate_ahead(&messages, false).await;
        assert!(long.deflate_pending());
        deflate_ahead(&messages, true).await;
        assert!(!long.deflate_pending());
        assert!(short.deflate_pending(), "a short one is left to the send");
        let inline = encode_with_id("summary", "host", None, &long_rows());
        let (Frame::Binary(early), Frame::Binary(late)) = (long.frame(true), inline.frame(true))
        else {
            panic!("a long message should deflate");
        };
        assert_eq!(early, late);
    }

    #[tokio::test]
    async fn test_long_snapshot_and_update_messages_arrive_as_their_text() {
        let publisher = Arc::new(Publisher::new());
        publisher.publish("summary", "host", &long_rows());
        let (addr, server) = serve_one(publisher.clone()).await;
        let (mut sender, mut receiver) = connect_deflating(addr).await.into_builder().finish();

        assert_eq!(
            receive_inflated(&mut receiver).await,
            encode_with_id("summary", "host", None, &long_rows()).text()
        );
        publisher.publish("summary", "rows", &long_rows());
        assert_eq!(
            receive_inflated(&mut receiver).await,
            encode_with_id("summary", "rows", None, &long_rows()).text()
        );

        sender.close().await.unwrap();
        server.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn test_a_value_changing_reaches_a_connected_client() {
        // The update arm of the select loop, which a server that only ever sent the
        // snapshot would have passed every other test without.
        let publisher = Arc::new(Publisher::new());
        publisher.publish("summary", "cluster", &"testnet");
        let (addr, server) = serve_one(publisher.clone()).await;
        let (mut sender, mut receiver) = connect(addr).await.into_builder().finish();

        let mut first = Vec::new();
        receiver.receive_data(&mut first).await.unwrap();

        publisher.publish("summary", "root_slot", &42u64);
        let mut update = Vec::new();
        receiver.receive_data(&mut update).await.unwrap();
        let update = String::from_utf8(update).unwrap();
        assert!(
            update.contains(r#""key":"root_slot""#) && update.contains(r#""value":42"#),
            "expected the update, got {update}"
        );

        sender.close().await.unwrap();
        server.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn test_a_client_request_is_answered_on_the_same_socket() {
        let publisher = Arc::new(Publisher::new());
        publisher.publish("summary", "cluster", &"testnet");
        let (addr, server) = serve_one(publisher.clone()).await;
        let (mut sender, mut receiver) = connect(addr).await.into_builder().finish();

        let mut snapshot = Vec::new();
        receiver.receive_data(&mut snapshot).await.unwrap();

        sender
            .send_text(r#"{"topic":"summary","key":"ping","id":7}"#)
            .await
            .unwrap();
        sender.flush().await.unwrap();

        let mut reply = Vec::new();
        receiver.receive_data(&mut reply).await.unwrap();
        let reply = String::from_utf8(reply).unwrap();
        assert!(
            reply.contains(r#""id":7"#),
            "the reply did not carry the request's id: {reply}"
        );

        sender.close().await.unwrap();
        server.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn test_an_oversized_client_message_ends_the_connection() {
        // Refused from the frame's header, before its payload is read.
        let publisher = Arc::new(Publisher::new());
        publisher.publish("summary", "cluster", &"testnet");
        let (addr, server) = serve_one(publisher.clone()).await;
        let (mut sender, mut receiver) = connect(addr).await.into_builder().finish();

        let mut snapshot = Vec::new();
        receiver.receive_data(&mut snapshot).await.unwrap();

        let oversized = "x".repeat(MAX_CLIENT_MESSAGE + 1);
        sender.send_text(&oversized).await.unwrap();
        sender.flush().await.unwrap();

        match server.await.unwrap() {
            Err(ConnectionError::Connection(soketto::connection::Error::Codec(
                soketto::base::Error::PayloadTooLarge { .. },
            ))) => {}
            other => panic!("expected the connection to be dropped, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_pongs_between_fragments_do_not_lift_the_bound() {
        let publisher = Arc::new(Publisher::new());
        publisher.publish("summary", "cluster", &"testnet");
        let (addr, server) = serve_one(publisher.clone()).await;
        let mut stream = connect(addr).await.into_inner().into_inner();

        // An unfinished text frame of 4,000 bytes, then an empty pong, both masked with a zero key.
        let mut fragment = vec![0x01, 0x80 | 126, 0x0f, 0xa0, 0, 0, 0, 0];
        fragment.resize(4008, b'x');
        let pong = [0x8a, 0x80, 0, 0, 0, 0];
        for _ in 0..2 {
            stream.write_all(&fragment).await.unwrap();
            stream.write_all(&pong).await.unwrap();
        }

        match timeout(Duration::from_secs(10), server).await {
            Ok(Ok(Err(ConnectionError::Oversized(len)))) => {
                assert!(len > MAX_CLIENT_MESSAGE, "reported {len} bytes")
            }
            other => panic!("expected the connection to be dropped, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn test_a_websocket_client_is_sent_the_retained_snapshot() {
        let publisher = Arc::new(Publisher::new());
        publisher.publish("summary", "cluster", &"testnet");
        publisher.publish("summary", "root_slot", &7u64);
        let (addr, server) = serve_one(publisher.clone()).await;

        let (mut sender, mut receiver) = connect(addr).await.into_builder().finish();
        let mut frames = Vec::new();
        for _ in 0..2 {
            let mut data = Vec::new();
            receiver.receive_data(&mut data).await.unwrap();
            frames.push(String::from_utf8(data).unwrap());
        }

        assert!(
            frames
                .iter()
                .any(|frame| frame.contains(r#""key":"cluster""#)),
            "the snapshot was missing a retained key: {frames:?}"
        );
        assert!(
            frames
                .iter()
                .any(|frame| frame.contains(r#""key":"root_slot""#)),
            "the snapshot was missing a retained key: {frames:?}"
        );

        sender.close().await.unwrap();
        server.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn test_a_connected_client_does_not_hold_a_replaced_snapshot_value() {
        let publisher = Arc::new(Publisher::new());
        publisher.retain_only("summary", "history", &[1u64, 2]);
        let held = publisher.snapshot();
        let (addr, server) = serve_one(publisher.clone()).await;
        let (mut sender, mut receiver) = connect(addr).await.into_builder().finish();
        let mut snapshot = Vec::new();
        receiver.receive_data(&mut snapshot).await.unwrap();
        assert_eq!(snapshot, held[0].text().as_bytes());

        publisher.retain_only("summary", "history", &[3u64]);
        // Sent from the update loop, so the snapshot loop has finished.
        publisher.publish("summary", "done", &true);
        let mut done = Vec::new();
        receiver.receive_data(&mut done).await.unwrap();
        assert!(String::from_utf8(done).unwrap().contains(r#""key":"done""#));
        assert_eq!(
            held[0].copies(),
            1,
            "the connection still holds the replaced value"
        );

        sender.close().await.unwrap();
        server.await.unwrap().unwrap();
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn test_a_websocket_limits_what_the_kernel_holds_unsent() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let _client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (socket, _) = listener.accept().await.unwrap();
        limit_unsent(&socket);
        assert_eq!(
            socket2::SockRef::from(&socket).tcp_notsent_lowat().unwrap(),
            UNSENT_LIMIT
        );
    }

    #[tokio::test]
    async fn test_a_client_that_stops_reading_gets_each_slot_once_it_resumes() {
        const FILLER: u64 = 128;
        const WATCHED: u64 = FILLER;
        const REVISIONS: u64 = 50;
        let publisher = Arc::new(Publisher::new());
        publisher.publish("summary", "cluster", &"testnet");
        let (addr, server) = serve_one(publisher.clone()).await;
        let (mut sender, mut receiver) = connect(addr).await.into_builder().finish();
        let mut snapshot = Vec::new();
        receiver.receive_data(&mut snapshot).await.unwrap();

        // More than the socket buffers hold while the client is not reading, so the server's
        // sends stall and later updates queue behind them.
        let pad = "x".repeat(4096);
        for slot in 0..FILLER {
            publisher.publish_update(TOPIC_SLOT, "update", slot, &(slot, &pad));
            sleep(Duration::from_millis(1)).await;
        }
        for revision in 0..REVISIONS {
            publisher.publish_update(TOPIC_SLOT, "update", WATCHED, &(WATCHED, revision));
            sleep(Duration::from_millis(1)).await;
        }
        publisher.publish("summary", "done", &true);

        let mut revisions = Vec::new();
        loop {
            let mut data = Vec::new();
            receiver.receive_data(&mut data).await.unwrap();
            let frame: serde_json::Value = serde_json::from_slice(&data).unwrap();
            if frame["key"] == "done" {
                break;
            }
            if frame["key"] == "update" && frame["value"][0] == WATCHED {
                revisions.push(frame["value"][1].as_u64().unwrap());
            }
        }
        assert!(
            revisions.len() < REVISIONS as usize,
            "every revision was sent: {revisions:?}"
        );
        assert_eq!(revisions.last(), Some(&(REVISIONS - 1)));

        sender.close().await.unwrap();
        server.await.unwrap().unwrap();
    }

    #[test]
    fn test_root_serves_the_entry_document() {
        if !assets::ASSETS.is_empty() {
            assert!(lookup("/", false).is_some());
        }
    }

    #[test]
    fn test_a_head_with_one_form_of_body_is_unchanged() {
        assert_eq!(
            response_head(404, "text/plain; charset=utf-8", 9, false, ""),
            format!(
                "HTTP/1.1 404 Not Found\r\ncontent-type: text/plain; \
                 charset=utf-8\r\ncontent-length: 9\r\ncache-control: \
                 no-cache\r\n{SECURITY_HEADERS}connection: close\r\n\r\n"
            )
        );
    }

    #[test]
    fn test_gzip_is_taken_only_when_offered() {
        let offers = |value: &str| accepts_gzip(&req(&format!("Accept-Encoding: {value}")));
        assert!(offers("gzip, deflate, br, zstd"));
        assert!(offers("deflate;q=1, GZIP;q=0.5"));
        assert!(!offers("deflate, br"));
        assert!(!offers("gzip;q=0"));
        assert!(!offers("br, gzip; q=0.000"));
        assert!(!offers("gzip;Q=0"));
        assert!(!accepts_gzip(&req("Host: x")));
    }

    #[test]
    fn test_every_gzip_copy_inflates_to_its_asset() {
        for (route, _, raw, packed) in assets::ASSETS {
            if [".html", ".js", ".css"]
                .iter()
                .any(|suffix| route.ends_with(suffix))
            {
                assert!(packed.is_some(), "{route} has no gzip copy");
            }
            let Some(packed) = packed else {
                continue;
            };
            assert!(
                packed.len() < raw.len(),
                "{route}'s gzip copy is no smaller"
            );
            let mut inflated = Vec::new();
            GzDecoder::new(*packed).read_to_end(&mut inflated).unwrap();
            assert!(inflated == *raw, "{route}'s gzip copy is not the asset");
        }
    }

    async fn get_split(request: &[u8]) -> (String, Vec<u8>) {
        let (addr, server) = serve_one(Arc::new(Publisher::new())).await;
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(request).await.unwrap();
        let mut reply = Vec::new();
        client.read_to_end(&mut reply).await.unwrap();
        server.await.unwrap().unwrap();
        let split = reply
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("no header terminator");
        let body = reply.split_off(split.saturating_add(4));
        (String::from_utf8(reply).unwrap(), body)
    }

    #[tokio::test]
    async fn test_the_entry_document_is_gzipped_only_for_a_client_that_asks() {
        let Some((_, raw, _)) = lookup("/", false) else {
            return;
        };

        let (head, body) =
            get_split(b"GET / HTTP/1.1\r\nHost: x\r\nAccept-Encoding: gzip, deflate\r\n\r\n").await;
        assert!(head.contains("content-encoding: gzip\r\n"), "{head}");
        assert!(head.contains("vary: accept-encoding\r\n"), "{head}");
        assert!(head.contains(&format!("content-length: {}\r\n", body.len())));
        let mut inflated = Vec::new();
        GzDecoder::new(body.as_slice())
            .read_to_end(&mut inflated)
            .unwrap();
        assert!(
            inflated == raw,
            "the inflated page is not the entry document"
        );

        let (head, body) = get_split(b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert!(!head.contains("content-encoding"), "{head}");
        assert!(head.contains("vary: accept-encoding\r\n"), "{head}");
        assert!(head.contains(&format!("content-length: {}\r\n", body.len())));
        assert!(body == raw, "the page is not the entry document");
    }

    fn recorded() -> (tempfile::TempDir, Handles) {
        use crate::rewind_log::{Recorder, Settings};
        let dir = tempfile::tempdir().unwrap();
        let log = Arc::new(RewindLog::open(dir.path()).unwrap());
        let publisher = Arc::new(Publisher::new());
        let mut recorder = Recorder::new(
            log.clone(),
            publisher.clone(),
            Settings::default(),
            Box::new(|| 5_000),
        );
        publisher.publish(TOPIC_SLOT, "cluster", &"testnet");
        recorder.step();
        publisher.publish_ephemeral(TOPIC_SLOT, "note", &"a b");
        recorder.step();
        recorder.close();
        let handles = Handles {
            publisher,
            rewind: Some(log),
            ..handles()
        };
        (dir, handles)
    }

    #[test]
    fn test_the_rewind_range_says_when_nothing_is_recorded() {
        let reply = respond(br#"{"topic":"rewind","key":"range","id":3}"#, &handles()).unwrap();
        assert!(reply.contains(r#""value":{"enabled":false}"#), "{reply}");
    }

    #[test]
    fn test_the_rewind_range_lists_segments_with_their_blocks() {
        let (_dir, handles) = recorded();
        let reply = respond(br#"{"topic":"rewind","key":"range","id":3}"#, &handles).unwrap();
        assert!(
            reply.contains(r#""value":{"enabled":true,"segments":[[5000,5000,2]]}"#),
            "{reply}"
        );
    }

    #[tokio::test]
    async fn test_a_rewind_read_returns_the_records_as_published() {
        let (_dir, handles) = recorded();
        let (id, params) = read_request(
            br#"{"topic":"rewind","key":"read","id":9,"params":{"segment":5000,"block":1}}"#,
        )
        .unwrap();
        let reply = answer_read(id, params, &handles).await;
        let parsed: serde_json::Value = serde_json::from_str(reply.text()).unwrap();
        assert_eq!(parsed["id"], 9);
        assert_eq!(parsed["value"]["keyframe"], false);
        let records = parsed["value"]["records"].as_array().unwrap();
        assert_eq!(records[0][0], 5000);
        assert_eq!(records[0][1]["key"], "cluster");
        assert_eq!(records[1][1]["value"], "a b");
        let keyframe = answer_read(
            Some(1),
            Some(RewindReadParams {
                segment: 5000,
                block: 0,
            }),
            &handles,
        )
        .await;
        assert!(keyframe.contains(r#""keyframe":true"#), "{keyframe}");
    }

    #[tokio::test]
    async fn test_a_rewind_read_of_nothing_held_is_answered_with_null() {
        let (_dir, held) = recorded();
        for (segment, block) in [(5000, 7), (1, 0)] {
            let reply =
                answer_read(Some(4), Some(RewindReadParams { segment, block }), &held).await;
            assert!(reply.contains(r#""value":null"#), "{reply}");
        }
        let unrecorded = answer_read(
            Some(4),
            Some(RewindReadParams {
                segment: 5000,
                block: 0,
            }),
            &handles(),
        )
        .await;
        assert!(unrecorded.contains(r#""value":null"#), "{unrecorded}");
        let (id, params) =
            read_request(br#"{"topic":"rewind","key":"read","id":5,"params":{"segment":"x"}}"#)
                .unwrap();
        let refused = answer_read(id, params, &held).await;
        assert!(
            refused.contains("read needs a segment and a block"),
            "{refused}"
        );
    }

    #[tokio::test]
    async fn test_a_rewind_jump_names_the_blocks_each_part_stands_for() {
        let (_dir, handles) = recorded();
        let ask = |part: &str| {
            let request = format!(
                r#"{{"topic":"rewind","key":"jump","id":6,"params":{{"segment":5000,"at":5000,"part":"{part}"}}}}"#
            );
            jump_request(request.as_bytes()).unwrap()
        };
        let (id, params) = ask("tail");
        let reply = answer_jump(id, params, &handles).await;
        let parsed: serde_json::Value = serde_json::from_str(reply.text()).unwrap();
        assert_eq!(parsed["id"], 6);
        assert_eq!(parsed["value"]["blocks"], serde_json::json!([0, 2]));
        let records = parsed["value"]["records"].as_array().unwrap();
        assert_eq!(records.last().unwrap()[1]["value"], "a b");
        let (id, params) = ask("head");
        let reply = answer_jump(id, params, &handles).await;
        let parsed: serde_json::Value = serde_json::from_str(reply.text()).unwrap();
        assert_eq!(
            parsed["value"],
            serde_json::json!({ "blocks": [0, 0], "first": 5000, "last": 5000, "records": [] })
        );
        let (id, params) = ask("middle");
        let refused = answer_jump(id, params, &handles).await;
        assert!(refused.contains("a part, head or tail"), "{refused}");
    }

    #[test]
    fn test_a_full_block_reply_stays_under_the_message_ceiling() {
        let line = format!(
            r#"{{"topic":"slot","key":"update","value":"{}"}}"#,
            "x".repeat(300)
        );
        let mut text = String::new();
        while text.len() < 768 * 1024 {
            text.push_str("1700000000000 ");
            text.push_str(&line);
            text.push('\n');
        }
        let json = block_json(&Block {
            keyframe: false,
            first: 1,
            last: 2,
            text,
        });
        let reply = encode_json_with_id("rewind", "read", Some(1), &json);
        assert!(reply.len() < crate::proto::MAX_MESSAGE, "{}", reply.len());
        serde_json::from_str::<serde_json::Value>(reply.text()).unwrap();
    }
}
