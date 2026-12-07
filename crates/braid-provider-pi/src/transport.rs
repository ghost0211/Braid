//! Strict LF-framed JSONL stdio transport for `pi --mode rpc`.
//!
//! Protocol guarantees verified against `pi 1.8.0`:
//! - Reads stdout strictly by byte LF (`0x0A`), stripping at most one preceding CR (`0x0D`).
//!   Never splits on Unicode `U+2028` / `U+2029` separators embedded inside JSON strings.
//! - Correlates every `type: "response"` strictly by its command `id` string rather than
//!   line order, so asynchronous `extension_ui_request` frames (such as `setStatus`,
//!   `notify`, `setWidget`, `setTitle`, `set_editor_text`) or session events arriving
//!   before a response never break command matching.
//! - Executes `PiTransportHandler` callbacks synchronously in strict wire order on the
//!   stdout reader task so streaming deltas never race `agent_settled`.
//! - Performs graceful shutdown by closing stdin first, then terminating the entire
//!   OS process tree via [`braid_core::process::ProcessTreeHandle`].

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use braid_core::process::{AgentProcess, ProcessTreeHandle, StderrBuffer};
use parking_lot::Mutex;
use serde_json::{Map, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, trace, warn};

use crate::raw_log::{LogDirection, RawLogWriter};
use crate::types::{PiError, PiExtensionUiRequest, PiRpcResponse};

/// Incrementally splits a raw byte stream into strict LF (`0x0A`) JSONL frames,
/// stripping an optional preceding CR (`0x0D`) while preserving `U+2028` / `U+2029`.
#[derive(Debug, Default)]
pub struct LfFrameDecoder {
    pending: Vec<u8>,
}

impl LfFrameDecoder {
    /// Creates an empty decoder.
    pub fn new() -> Self {
        Self {
            pending: Vec::new(),
        }
    }

    /// Feeds raw bytes and returns all complete LF-terminated non-empty frames.
    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        self.pending.extend_from_slice(chunk);
        let mut frames = Vec::new();
        let mut start = 0;

        for (idx, &byte) in self.pending.iter().enumerate() {
            if byte == b'\n' {
                let mut slice = &self.pending[start..idx];
                if slice.ends_with(b"\r") {
                    slice = &slice[..slice.len() - 1];
                }
                if !slice.iter().all(|b| b.is_ascii_whitespace()) {
                    frames.push(String::from_utf8_lossy(slice).into_owned());
                }
                start = idx + 1;
            }
        }

        if start > 0 {
            self.pending.drain(..start);
        }
        frames
    }

    /// Flushes any trailing unterminated frame at EOF.
    pub fn finish(&mut self) -> Option<String> {
        if self.pending.is_empty() {
            return None;
        }
        let mut slice = self.pending.as_slice();
        if slice.ends_with(b"\r") {
            slice = &slice[..slice.len() - 1];
        }
        let out = if slice.iter().all(|b| b.is_ascii_whitespace()) {
            None
        } else {
            Some(String::from_utf8_lossy(slice).into_owned())
        };
        self.pending.clear();
        out
    }
}

/// Wire-ordered handler attached to a [`PiTransport`].
pub trait PiTransportHandler: Send + Sync + 'static {
    /// Called for every inbound `type: "extension_ui_request"` frame.
    fn on_extension_ui_request(&self, request: PiExtensionUiRequest);

    /// Called for every inbound session event (`agent_start`, `message_update`, `agent_settled`, etc.).
    fn on_event(&self, event_type: &str, raw: Value);

    /// Called when Pi emits a response without a matching outbound command `id` (e.g. `command: "parse"`).
    fn on_unmatched_response(&self, _response: PiRpcResponse) {}

    /// Called once when stdout closes and the child process exits.
    fn on_closed(&self, reason: String, intentional: bool);
}

struct TransportInner {
    pid: Option<u32>,
    next_id: AtomicU64,
    closed: AtomicBool,
    intentional_close: AtomicBool,
    writer_tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
    pending: Mutex<HashMap<String, oneshot::Sender<Result<PiRpcResponse, PiError>>>>,
    raw_log: RawLogWriter,
    tree: ProcessTreeHandle,
    stderr: StderrBuffer,
}

/// Handle to an outbound Pi RPC command already queued onto stdin.
pub struct PendingPiCommand {
    id: String,
    command: String,
    rx: oneshot::Receiver<Result<PiRpcResponse, PiError>>,
    inner: Arc<TransportInner>,
}

impl PendingPiCommand {
    /// Awaits the correlated `response` matching this command's `id`.
    pub async fn wait(self, timeout: Option<Duration>) -> Result<PiRpcResponse, PiError> {
        let raw_resp = match timeout {
            Some(dur) => match tokio::time::timeout(dur, self.rx).await {
                Ok(Ok(res)) => res?,
                Ok(Err(_)) => {
                    return Err(PiError::TransportClosed {
                        reason: format!(
                            "Response channel dropped while waiting for `{}`",
                            self.command
                        ),
                    });
                }
                Err(_) => {
                    self.inner.pending.lock().remove(&self.id);
                    return Err(PiError::Timeout {
                        command: self.command,
                        timeout_ms: dur.as_millis() as u64,
                    });
                }
            },
            None => match self.rx.await {
                Ok(res) => res?,
                Err(_) => {
                    return Err(PiError::TransportClosed {
                        reason: format!(
                            "Response channel dropped while waiting for `{}`",
                            self.command
                        ),
                    });
                }
            },
        };

        if raw_resp.success {
            Ok(raw_resp)
        } else {
            Err(PiError::Rpc {
                command: if raw_resp.command.is_empty() {
                    self.command
                } else {
                    raw_resp.command
                },
                message: raw_resp
                    .error
                    .unwrap_or_else(|| "unknown Pi RPC error".to_string()),
            })
        }
    }
}

/// Thread-safe handle to a running `pi --mode rpc` stdio JSONL transport.
#[derive(Clone)]
pub struct PiTransport {
    inner: Arc<TransportInner>,
}

impl PiTransport {
    /// Attaches a JSONL RPC transport to a spawned [`AgentProcess`].
    pub fn spawn(
        process: AgentProcess,
        raw_log: RawLogWriter,
        handler: Arc<dyn PiTransportHandler>,
    ) -> Result<Self, PiError> {
        let parts = process.into_parts();
        let stdin = parts
            .stdin
            .ok_or_else(|| PiError::Protocol("Pi process stdin pipe unavailable".into()))?;
        let stdout = parts
            .stdout
            .ok_or_else(|| PiError::Protocol("Pi process stdout pipe unavailable".into()))?;

        let (writer_tx, writer_rx) = mpsc::unbounded_channel::<String>();

        let inner = Arc::new(TransportInner {
            pid: parts.pid,
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
            intentional_close: AtomicBool::new(false),
            writer_tx: Mutex::new(Some(writer_tx)),
            pending: Mutex::new(HashMap::new()),
            raw_log,
            tree: parts.tree,
            stderr: parts.stderr,
        });

        spawn_writer_task(stdin, writer_rx, inner.pid);
        spawn_reader_and_monitor(
            stdout,
            parts.child,
            parts.stderr_task,
            Arc::clone(&inner),
            handler,
        );

        Ok(Self { inner })
    }

    /// Returns the OS PID of the spawned root child process.
    pub fn pid(&self) -> Option<u32> {
        self.inner.pid
    }

    /// Returns `true` if stdout closed or shutdown finished.
    pub fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::Acquire)
    }

    /// Returns recent stderr lines captured from Pi.
    pub fn recent_stderr(&self) -> Vec<String> {
        self.inner.stderr.snapshot()
    }

    /// Queues an outbound Pi RPC command with a fresh unique string `id`.
    pub fn start_command(
        &self,
        command_type: &str,
        mut fields: Map<String, Value>,
    ) -> Result<PendingPiCommand, PiError> {
        if self.is_closed() {
            return Err(PiError::TransportClosed {
                reason: "Pi transport already closed".into(),
            });
        }

        let seq = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let id = format!("braid-{seq}");
        fields.insert("id".to_string(), Value::String(id.clone()));
        fields.insert("type".to_string(), Value::String(command_type.to_string()));
        let frame = Value::Object(fields);

        let (tx, rx) = oneshot::channel();
        self.inner.pending.lock().insert(id.clone(), tx);

        if let Err(err) = self.send_raw(frame) {
            self.inner.pending.lock().remove(&id);
            return Err(err);
        }

        Ok(PendingPiCommand {
            id,
            command: command_type.to_string(),
            rx,
            inner: Arc::clone(&self.inner),
        })
    }

    /// Sends a Pi RPC command and awaits its `id`-correlated response.
    pub async fn request(
        &self,
        command_type: &str,
        fields: Map<String, Value>,
        timeout: Option<Duration>,
    ) -> Result<Option<Value>, PiError> {
        let pending = self.start_command(command_type, fields)?;
        let resp = pending.wait(timeout).await?;
        Ok(resp.data)
    }

    /// Sends a raw JSON object terminated by LF (`\n`) without expecting a command response.
    ///
    /// Used for `extension_ui_response` frames, which Pi docs explicitly note do not produce
    /// a normal `type: "response"` record.
    pub fn send_raw(&self, frame: Value) -> Result<(), PiError> {
        let serialized = serde_json::to_string(&frame).map_err(|err| {
            PiError::Protocol(format!("Failed to serialize Pi JSONL frame: {err}"))
        })?;
        let guard = self.inner.writer_tx.lock();
        let Some(tx) = guard.as_ref() else {
            return Err(PiError::TransportClosed {
                reason: "Pi stdin is closed".into(),
            });
        };
        self.inner.raw_log.record(LogDirection::Out, frame);
        tx.send(serialized).map_err(|_| PiError::TransportClosed {
            reason: "Pi stdin writer task stopped".into(),
        })
    }

    /// Gracefully closes stdin so Pi can dispose and exit cleanly, then terminates the
    /// entire process tree if still alive after `grace`.
    pub async fn shutdown(&self, grace: Duration) {
        self.inner.intentional_close.store(true, Ordering::Release);
        let _ = self.inner.writer_tx.lock().take();

        let deadline = tokio::time::Instant::now() + grace;
        while !self.is_closed() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        if let Err(err) = self.inner.tree.terminate() {
            debug!(pid = ?self.inner.pid, error = %err, "Tree terminate during Pi shutdown");
        }

        let kill_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !self.is_closed() && tokio::time::Instant::now() < kill_deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        self.inner.raw_log.shutdown().await;
    }
}

fn spawn_writer_task(
    mut stdin: tokio::process::ChildStdin,
    mut rx: mpsc::UnboundedReceiver<String>,
    pid: Option<u32>,
) {
    tokio::spawn(async move {
        while let Some(mut line) = rx.recv().await {
            line.push('\n');
            if let Err(err) = stdin.write_all(line.as_bytes()).await {
                debug!(pid = ?pid, error = %err, "Pi stdin write failed");
                break;
            }
            if let Err(err) = stdin.flush().await {
                debug!(pid = ?pid, error = %err, "Pi stdin flush failed");
                break;
            }
        }
        let _ = stdin.shutdown().await;
    });
}

fn spawn_reader_and_monitor(
    stdout: tokio::process::ChildStdout,
    mut child: tokio::process::Child,
    stderr_task: Option<tokio::task::JoinHandle<()>>,
    inner: Arc<TransportInner>,
    handler: Arc<dyn PiTransportHandler>,
) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();

        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf).await {
                Ok(0) => break,
                Ok(_) => {
                    if buf.ends_with(b"\n") {
                        buf.pop();
                    }
                    if buf.ends_with(b"\r") {
                        buf.pop();
                    }
                    if buf.iter().all(|b| b.is_ascii_whitespace()) {
                        continue;
                    }
                    let line = match std::str::from_utf8(&buf) {
                        Ok(s) => std::borrow::Cow::Borrowed(s),
                        Err(_) => String::from_utf8_lossy(&buf),
                    };
                    handle_stdout_line(&line, &inner, handler.as_ref());
                }
                Err(err) => {
                    warn!(pid = ?inner.pid, error = %err, "Pi stdout read error");
                    break;
                }
            }
        }

        let _ = inner.writer_tx.lock().take();

        let exit_detail = match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
            Ok(Ok(status)) => format!("Pi process exited with {status}"),
            Ok(Err(err)) => format!("Pi process wait error: {err}"),
            Err(_) => {
                let _ = inner.tree.terminate();
                let _ = child.kill().await;
                let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
                "Pi stdout closed and process did not exit cleanly".to_string()
            }
        };

        let _ = inner.tree.terminate();
        if let Some(task) = stderr_task {
            let _ = tokio::time::timeout(Duration::from_millis(200), task).await;
        }

        let recent_stderr = inner.stderr.snapshot();
        let reason = if recent_stderr.is_empty() {
            exit_detail
        } else {
            let tail = recent_stderr
                .iter()
                .rev()
                .take(3)
                .cloned()
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join(" | ");
            format!("{exit_detail} (stderr: {tail})")
        };

        inner.closed.store(true, Ordering::Release);
        let intentional = inner.intentional_close.load(Ordering::Acquire);

        let pending: Vec<_> = inner.pending.lock().drain().collect();
        for (_, tx) in pending {
            let _ = tx.send(Err(PiError::TransportClosed {
                reason: reason.clone(),
            }));
        }

        handler.on_closed(reason, intentional);
    });
}

fn handle_stdout_line(line: &str, inner: &Arc<TransportInner>, handler: &dyn PiTransportHandler) {
    let msg: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(err) => {
            warn!(
                pid = ?inner.pid,
                error = %err,
                line = %truncate_preview(line, 240),
                "Ignoring non-JSON line on Pi stdout"
            );
            return;
        }
    };

    let Some(obj) = msg.as_object() else {
        warn!(pid = ?inner.pid, "Ignoring non-object JSON value on Pi stdout");
        return;
    };

    inner.raw_log.record(LogDirection::In, msg.clone());

    let Some(record_type) = obj.get("type").and_then(Value::as_str) else {
        warn!(pid = ?inner.pid, "Ignoring Pi JSONL frame without `type` field");
        return;
    };

    match record_type {
        "response" => {
            let parsed: PiRpcResponse = match serde_json::from_value(msg) {
                Ok(resp) => resp,
                Err(err) => {
                    warn!(pid = ?inner.pid, error = %err, "Failed to parse Pi `response` frame");
                    return;
                }
            };
            if let Some(id) = parsed.id.as_deref() {
                if let Some(tx) = inner.pending.lock().remove(id) {
                    let _ = tx.send(Ok(parsed));
                } else {
                    trace!(pid = ?inner.pid, id = %id, command = %parsed.command, "Pi response for unknown or timed-out command id");
                    handler.on_unmatched_response(parsed);
                }
            } else {
                warn!(
                    pid = ?inner.pid,
                    command = %parsed.command,
                    error = ?parsed.error,
                    "Received Pi response without command id"
                );
                handler.on_unmatched_response(parsed);
            }
        }
        "extension_ui_request" => match serde_json::from_value::<PiExtensionUiRequest>(msg) {
            Ok(req) => handler.on_extension_ui_request(req),
            Err(err) => {
                warn!(pid = ?inner.pid, error = %err, "Failed to parse Pi `extension_ui_request`");
            }
        },
        other => {
            let owned = other.to_string();
            handler.on_event(&owned, msg);
        }
    }
}

fn truncate_preview(s: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (idx, ch) in s.chars().enumerate() {
        if idx >= max_chars {
            out.push_str("...");
            break;
        }
        out.push(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lf_frame_decoder_preserves_unicode_separators_and_handles_crlf() {
        let mut decoder = LfFrameDecoder::new();
        let line_with_u2028 =
            "{\"type\":\"message_update\",\"text\":\"line1\u{2028}line2\u{2029}end\"}";
        let payload =
            format!("{line_with_u2028}\r\n{{\"type\":\"agent_settled\",\"aborted\":false}}\n");

        // Feed in small irregular byte slices (including splitting multi-byte UTF-8 and CRLF).
        let bytes = payload.as_bytes();
        let mut frames = Vec::new();
        for chunk in bytes.chunks(7) {
            frames.extend(decoder.push(chunk));
        }
        if let Some(tail) = decoder.finish() {
            frames.push(tail);
        }

        assert_eq!(frames.len(), 2);
        let parsed0: Value = serde_json::from_str(&frames[0]).unwrap();
        assert_eq!(parsed0["text"], "line1\u{2028}line2\u{2029}end");
        let parsed1: Value = serde_json::from_str(&frames[1]).unwrap();
        assert_eq!(parsed1["type"], "agent_settled");
        assert_eq!(parsed1["aborted"], false);
    }

    #[test]
    fn lf_frame_decoder_ignores_blank_lines_and_flushes_eof_without_trailing_lf() {
        let mut decoder = LfFrameDecoder::new();
        let mut frames = decoder.push(b"\n\r\n  \n{\"type\":\"agent_start\"}");
        assert!(frames.is_empty());
        if let Some(tail) = decoder.finish() {
            frames.push(tail);
        }
        assert_eq!(frames, vec![r#"{"type":"agent_start"}"#]);
    }
}
