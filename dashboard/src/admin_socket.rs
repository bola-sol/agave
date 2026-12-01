//! The admin socket a validator opens in its ledger before its RPC search. Test branch only: the
//! events dashboard reads the start phase and process id there until the validator's start
//! progress events arrive, and turns its streams on there.

use {
    solana_core::validator::ValidatorStartProgress,
    std::{
        io::{Read, Write},
        os::unix::net::UnixStream,
        path::Path,
        time::Duration,
    },
};

const TIMEOUT: Duration = Duration::from_millis(500);
/// Replies here are a few hundred bytes.
const MOST_BYTES: usize = 65_536;

pub fn start_progress(ledger: &Path) -> Option<ValidatorStartProgress> {
    serde_json::from_value(call(ledger, "startProgress", serde_json::json!([])).ok()?).ok()
}

pub fn pid(ledger: &Path) -> Option<u32> {
    serde_json::from_value(call(ledger, "pid", serde_json::json!([])).ok()?).ok()
}

/// Replaces the validator's stream filter, as `agave-validator set-event-filter` does.
pub fn set_event_filter(ledger: &Path, filter: &str) -> Result<(), CallError> {
    call(ledger, "setEventFilter", serde_json::json!([filter])).map(|_| ())
}

#[derive(Debug, PartialEq, Eq)]
pub enum CallError {
    /// No socket, no answer, or a reply that was cut short.
    Unreachable(std::io::ErrorKind),
    /// The validator answered with a JSON-RPC error.
    Refused { code: i64, message: String },
}

/// One JSON-RPC call's `result`.
fn call(
    ledger: &Path,
    method: &str,
    params: serde_json::Value,
) -> Result<serde_json::Value, CallError> {
    use std::io::ErrorKind;
    let unreachable = |err: std::io::Error| CallError::Unreachable(err.kind());
    let mut stream = UnixStream::connect(ledger.join("admin.rpc")).map_err(unreachable)?;
    stream
        .set_read_timeout(Some(TIMEOUT))
        .map_err(unreachable)?;
    stream
        .set_write_timeout(Some(TIMEOUT))
        .map_err(unreachable)?;
    let request =
        serde_json::json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params});
    stream
        .write_all(request.to_string().as_bytes())
        .map_err(unreachable)?;
    let mut reply = Vec::new();
    let mut buffer = [0u8; 4096];
    loop {
        let read = stream.read(&mut buffer).map_err(unreachable)?;
        let Some(bytes) = buffer.get(..read).filter(|bytes| !bytes.is_empty()) else {
            return Err(CallError::Unreachable(ErrorKind::UnexpectedEof));
        };
        reply.extend_from_slice(bytes);
        // A whole reply ends the read, an error included.
        if let Some(mut whole) = whole_reply(&reply) {
            if let Some(error) = whole.get("error") {
                return Err(CallError::Refused {
                    code: error
                        .get("code")
                        .and_then(serde_json::Value::as_i64)
                        .unwrap_or_default(),
                    message: error
                        .get("message")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or_default()
                        .to_string(),
                });
            }
            return whole
                .get_mut("result")
                .map(serde_json::Value::take)
                .ok_or(CallError::Unreachable(ErrorKind::InvalidData));
        }
        if reply.len() > MOST_BYTES {
            return Err(CallError::Unreachable(ErrorKind::InvalidData));
        }
    }
}

/// The reply once the bytes hold a whole JSON object.
fn whole_reply(reply: &[u8]) -> Option<serde_json::Value> {
    serde_json::Deserializer::from_slice(reply)
        .into_iter::<serde_json::Value>()
        .next()?
        .ok()
}

#[cfg(test)]
mod tests {
    use {super::*, std::os::unix::net::UnixListener};

    #[test]
    fn test_a_reply_is_read_once_whole() {
        assert_eq!(whole_reply(br#"{"jsonrpc":"2.0","res"#), None);
        assert_eq!(
            whole_reply(b"{\"jsonrpc\":\"2.0\",\"result\":42,\"id\":1}\n")
                .and_then(|reply| reply.get("result").cloned()),
            Some(serde_json::json!(42))
        );
        assert!(whole_reply(br#"{"jsonrpc":"2.0","error":{"code":-32601},"id":1}"#).is_some());
    }

    #[test]
    fn test_the_phase_is_read_from_the_socket() {
        let ledger = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(ledger.path().join("admin.rpc")).unwrap();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 256];
            let read = stream.read(&mut request).unwrap();
            assert!(String::from_utf8_lossy(&request[..read]).contains("startProgress"));
            let reply =
                r#"{"jsonrpc":"2.0","result":{"ProcessingLedger":{"slot":5,"max_slot":9}},"id":1}"#;
            stream.write_all(reply.as_bytes()).unwrap();
        });
        assert_eq!(
            start_progress(ledger.path()),
            Some(ValidatorStartProgress::ProcessingLedger {
                slot: 5,
                max_slot: 9
            })
        );
        server.join().unwrap();
        assert_eq!(start_progress(ledger.path()), None);
    }

    #[test]
    fn test_the_filter_is_sent_and_a_refusal_read() {
        let ledger = tempfile::tempdir().unwrap();
        let listener = UnixListener::bind(ledger.path().join("admin.rpc")).unwrap();
        let server = std::thread::spawn(move || {
            let replies = [
                r#"{"jsonrpc":"2.0","error":{"code":-32602,"message":"Retry once validator start up is complete"},"id":1}"#,
                r#"{"jsonrpc":"2.0","result":null,"id":1}"#,
                r#"{"jsonrpc":"2.0","id":1}"#,
                r#"{"jsonrpc":"2.0","res"#,
            ];
            for reply in replies {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = [0u8; 256];
                let read = stream.read(&mut request).unwrap();
                let request = String::from_utf8_lossy(&request[..read]).to_string();
                assert!(request.contains("setEventFilter"));
                assert!(request.contains(r#""params":["off,a.b=on"]"#));
                stream.write_all(reply.as_bytes()).unwrap();
            }
        });
        assert_eq!(
            set_event_filter(ledger.path(), "off,a.b=on"),
            Err(CallError::Refused {
                code: -32602,
                message: "Retry once validator start up is complete".to_string()
            })
        );
        assert_eq!(set_event_filter(ledger.path(), "off,a.b=on"), Ok(()));
        assert_eq!(
            set_event_filter(ledger.path(), "off,a.b=on"),
            Err(CallError::Unreachable(std::io::ErrorKind::InvalidData))
        );
        assert_eq!(
            set_event_filter(ledger.path(), "off,a.b=on"),
            Err(CallError::Unreachable(std::io::ErrorKind::UnexpectedEof))
        );
        server.join().unwrap();
        assert!(matches!(
            set_event_filter(ledger.path(), "off"),
            Err(CallError::Unreachable(_))
        ));
    }
}
