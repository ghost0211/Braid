//! Strict LF-framed JSONL stdio transport for Claude Code bidirectional `stream-json`.
//!
//! Protocol guarantees verified against `claude 2.1.341`:
//! - Reads stdout strictly by byte LF (`0x0A`), stripping at most one preceding CR (`0x0D`)
//!   while preserving embedded Unicode `U+2028` / `U+2029` line separators inside JSON strings.
//! - Correlates every outbound `type: "control_request"` (`request_id`) strictly against
//!   inbound `type: "control_response"` (`response.request_id`), immune to interleaved
//!   `system`, `stream_event`, `assistant`, `user`, `result`, or inbound `control_request`
//!   (`can_use_tool`) frames.
//! - Invokes [`ClaudeTransportHandler`] synchronously in strict wire order on the stdout
//!   reader task so deltas never overtake `result` completion frames.
//! - Performs graceful shutdown by closing stdin first, then terminating the entire
//!   OS process tree via [`braid_core::process::ProcessTreeHandle`].

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use braid_core::process::{AgentProcess, ProcessTreeHandle, StderrBuffer};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, trace, warn};

use crate::raw_log::{LogDirection, RawLogWriter};
use crate::types::{
    ClaudeControlResponse, ClaudeControlResponseBody, ClaudeError, ClaudeInboundControlRequest,
};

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

/// Wire-ordered handler attached to a [`ClaudeTransport`].
pub trait ClaudeTransportHandler: Send + Sync + 'static {
    /// Called for every inbound `type: "control_request"` pushed by Claude Code
    /// (such as `can_use_tool`).
    fn on_control_request(&self, request: ClaudeInboundControlRequest);

    /// Called for every non-control inbound JSONL frame (`system`, `stream_event`,
    /// `assistant`, `user`, `result`, etc.).
    fn on_frame(&self, frame_type: &str, raw: Value);

    /// Called when a `control_response` arrives with an unknown or timed-out `request_id`.
    fn on_unmatched_control_response(&self, _response: ClaudeControlResponseBody) {}

    /// Called once when stdout closes and the child process exits.
    fn on_closed(&self, reason: String, intentional: bool);
}

struct TransportInner {
    pid: Option<u32>,
    next_id: AtomicU64,
    closed: AtomicBool,
    intentional_close: AtomicBool,
    writer_tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
    pending:
        Mutex<HashMap<String, oneshot::Sender<Result<ClaudeControlResponseBody, ClaudeError>>>>,
    raw_log: RawLogWriter,
    tree: ProcessTreeHandle,
    stderr: StderrBuffer,
}

/// Handle to an outbound Claude `control_request` already queued onto stdin.
pub struct PendingControlRequest {
    request_id: String,
    subtype: String,
    rx: oneshot::Receiver<Result<ClaudeControlResponseBody, ClaudeError>>,
    inner: Arc<TransportInner>,
}

impl PendingControlRequest {
    /// Awaits the correlated `control_response` matching `request_id`.
    pub async fn wait(
        self,
        timeout: Option<Duration>,
    ) -> Result<ClaudeControlResponseBody, ClaudeError> {
        let body = match timeout {
            Some(dur) => match tokio::time::timeout(dur, self.rx).await {
                Ok(Ok(res)) => res?,
                Ok(Err(_)) => {
                    return Err(ClaudeError::TransportClosed {
                        reason: format!(
                            "Response channel dropped while waiting for `{}`",
                            self.subtype
                        ),
                    });
                }
                Err(_) => {
                    self.inner.pending.lock().remove(&self.request_id);
                    return Err(ClaudeError::Timeout {
                        operation: self.subtype,
                        timeout_ms: dur.as_millis() as u64,
                    });
                }
            },
            None => match self.rx.await {
                Ok(res) => res?,
                Err(_) => {
                    return Err(ClaudeError::TransportClosed {
                        reason: format!(
                            "Response channel dropped while waiting for `{}`",
                            self.subtype
                        ),
                    });
                }
            },
        };

        if body.is_success() {
            Ok(body)
        } else {
            Err(ClaudeError::Control {
                subtype: self.subtype,
                message: body
                    .error
                    .unwrap_or_else(|| "unknown Claude control_request error".to_string()),
            })
        }
    }
}

/// Thread-safe handle to a running Claude Code `stream-json` stdio transport.
#[derive(Clone)]
pub struct ClaudeTransport {
    inner: Arc<TransportInner>,
}

impl ClaudeTransport {
    /// Attaches a JSONL transport to a spawned [`AgentProcess`].
    pub fn spawn(
        process: AgentProcess,
        raw_log: RawLogWriter,
        handler: Arc<dyn ClaudeTransportHandler>,
    ) -> Result<Self, ClaudeError> {
        let parts = process.into_parts();
        let stdin = parts
            .stdin
            .ok_or_else(|| ClaudeError::Protocol("Claude process stdin pipe unavailable".into()))?;
        let stdout = parts.stdout.ok_or_else(|| {
            ClaudeError::Protocol("Claude process stdout pipe unavailable".into())
        })?;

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

    /// Returns recent stderr lines captured from Claude Code.
    pub fn recent_stderr(&self) -> Vec<String> {
        self.inner.stderr.snapshot()
    }

    /// Queues an outbound `control_request` with a unique `request_id`.
    pub fn start_control_request(
        &self,
        subtype: &str,
        mut request_fields: Map<String, Value>,
    ) -> Result<PendingControlRequest, ClaudeError> {
        if self.is_closed() {
            return Err(ClaudeError::TransportClosed {
                reason: "Claude transport already closed".into(),
            });
        }

        let seq = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let request_id = format!("braid-{seq}");
        request_fields.insert("subtype".to_string(), Value::String(subtype.to_string()));
        let frame = json!({
            "type": "control_request",
            "request_id": request_id,
            "request": Value::Object(request_fields),
        });

        let (tx, rx) = oneshot::channel();
        self.inner.pending.lock().insert(request_id.clone(), tx);

        if let Err(err) = self.send_raw(frame) {
            self.inner.pending.lock().remove(&request_id);
            return Err(err);
        }

        Ok(PendingControlRequest {
            request_id,
            subtype: subtype.to_string(),
            rx,
            inner: Arc::clone(&self.inner),
        })
    }

    /// Sends a `control_request` and awaits its `request_id`-correlated `control_response`.
    pub async fn control_request(
        &self,
        subtype: &str,
        request_fields: Map<String, Value>,
        timeout: Option<Duration>,
    ) -> Result<Option<Value>, ClaudeError> {
        let pending = self.start_control_request(subtype, request_fields)?;
        let body = pending.wait(timeout).await?;
        Ok(body.response)
    }

    /// Sends a `type: "user"` prompt turn message onto stdin.
    pub fn send_user_message(&self, content: Value) -> Result<(), ClaudeError> {
        self.send_raw(json!({
            "type": "user",
            "message": {
                "role": "user",
                "content": content,
            }
        }))
    }

    /// Sends an inbound-control-request error reply (used for unsupported inbound requests).
    pub fn send_control_response_error(
        &self,
        request_id: &str,
        message: &str,
    ) -> Result<(), ClaudeError> {
        self.send_raw(json!({
            "type": "control_response",
            "response": {
                "subtype": "error",
                "request_id": request_id,
                "error": message,
            }
        }))
    }

    /// Sends a raw JSON object terminated by LF (`\n`).
    pub fn send_raw(&self, frame: Value) -> Result<(), ClaudeError> {
        let serialized = serde_json::to_string(&frame).map_err(|err| {
            ClaudeError::Protocol(format!("Failed to serialize Claude JSONL frame: {err}"))
        })?;
        let guard = self.inner.writer_tx.lock();
        let Some(tx) = guard.as_ref() else {
            return Err(ClaudeError::TransportClosed {
                reason: "Claude stdin is closed".into(),
            });
        };
        self.inner.raw_log.record(LogDirection::Out, frame);
        tx.send(serialized)
            .map_err(|_| ClaudeError::TransportClosed {
                reason: "Claude stdin writer task stopped".into(),
            })
    }

    /// Gracefully closes stdin so Claude Code can exit cleanly, then terminates the
    /// entire process tree if still alive after `grace`.
    pub async fn shutdown(&self, grace: Duration) {
        self.inner.intentional_close.store(true, Ordering::Release);
        let _ = self.inner.writer_tx.lock().take();

        let deadline = tokio::time::Instant::now() + grace;
        while !self.is_closed() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        if let Err(err) = self.inner.tree.terminate() {
            debug!(pid = ?self.inner.pid, error = %err, "Tree terminate during Claude shutdown");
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
                debug!(pid = ?pid, error = %err, "Claude stdin write failed");
                break;
            }
            if let Err(err) = stdin.flush().await {
                debug!(pid = ?pid, error = %err, "Claude stdin flush failed");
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
    handler: Arc<dyn ClaudeTransportHandler>,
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
                    warn!(pid = ?inner.pid, error = %err, "Claude stdout read error");
                    break;
                }
            }
        }

        let _ = inner.writer_tx.lock().take();

        let exit_detail = match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
            Ok(Ok(status)) => format!("Claude Code process exited with {status}"),
            Ok(Err(err)) => format!("Claude Code process wait error: {err}"),
            Err(_) => {
                let _ = inner.tree.terminate();
                let _ = child.kill().await;
                let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
                "Claude Code stdout closed and process did not exit cleanly".to_string()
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
            let _ = tx.send(Err(ClaudeError::TransportClosed {
                reason: reason.clone(),
            }));
        }

        handler.on_closed(reason, intentional);
    });
}

fn handle_stdout_line(
    line: &str,
    inner: &Arc<TransportInner>,
    handler: &dyn ClaudeTransportHandler,
) {
    let msg: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(err) => {
            warn!(
                pid = ?inner.pid,
                error = %err,
                line = %truncate_preview(line, 240),
                "Ignoring non-JSON line on Claude stdout"
            );
            return;
        }
    };

    let Some(obj) = msg.as_object() else {
        warn!(pid = ?inner.pid, "Ignoring non-object JSON value on Claude stdout");
        return;
    };

    inner.raw_log.record(LogDirection::In, msg.clone());

    let Some(record_type) = obj.get("type").and_then(Value::as_str) else {
        warn!(pid = ?inner.pid, "Ignoring Claude JSONL frame without `type` field");
        return;
    };

    match record_type {
        "control_response" => {
            let parsed: ClaudeControlResponse = match serde_json::from_value(msg) {
                Ok(resp) => resp,
                Err(err) => {
                    warn!(pid = ?inner.pid, error = %err, "Failed to parse Claude `control_response`");
                    return;
                }
            };
            let body = parsed.response;
            if !body.request_id.is_empty() {
                if let Some(tx) = inner.pending.lock().remove(&body.request_id) {
                    let _ = tx.send(Ok(body));
                } else {
                    trace!(
                        pid = ?inner.pid,
                        request_id = %body.request_id,
                        subtype = %body.subtype,
                        "Claude control_response for unknown or timed-out request_id"
                    );
                    handler.on_unmatched_control_response(body);
                }
            } else {
                handler.on_unmatched_control_response(body);
            }
        }
        "control_request" => match serde_json::from_value::<ClaudeInboundControlRequest>(msg) {
            Ok(req) => handler.on_control_request(req),
            Err(err) => {
                warn!(pid = ?inner.pid, error = %err, "Failed to parse Claude inbound `control_request`");
            }
        },
        other => {
            let owned = other.to_string();
            handler.on_frame(&owned, msg);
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
        let line1 = "{\"type\":\"stream_event\",\"text\":\"a\u{2028}b\u{2029}c\"}";
        let payload = format!("{line1}\r\n{{\"type\":\"result\",\"subtype\":\"success\"}}\n");

        let mut frames = Vec::new();
        for chunk in payload.as_bytes().chunks(5) {
            frames.extend(decoder.push(chunk));
        }
        if let Some(tail) = decoder.finish() {
            frames.push(tail);
        }

        assert_eq!(frames.len(), 2);
        let v0: Value = serde_json::from_str(&frames[0]).unwrap();
        assert_eq!(v0["text"], "a\u{2028}b\u{2029}c");
        let v1: Value = serde_json::from_str(&frames[1]).unwrap();
        assert_eq!(v1["subtype"], "success");
    }
}
