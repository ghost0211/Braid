//! Newline-delimited JSON-RPC 2.0 transport over stdio.
//!
//! Key guarantees:
//! - Outbound request IDs are monotonic `i64` integers; inbound agent->client
//!   request IDs accept both strings and integers in a completely separate ID space.
//! - Inbound callbacks (`on_notification`, `on_request`, `on_closed`) execute in
//!   strict wire order on the reader task before subsequent frames (including
//!   `session/prompt` responses) are resolved, eliminating event/completion races.
//! - Every sent and received JSON-RPC frame is recorded through [`RawLogRouter`],
//!   preserving session log routing across request/response pairs.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::Duration;

use braid_core::process::{AgentProcess, ProcessTreeHandle, StderrBuffer};
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, trace, warn};

use crate::error::AcpError;
use crate::raw_log::{LogDirection, LogTarget, RawLogRouter};

/// Standard JSON-RPC 2.0 "Method not found" error code.
pub const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
/// Standard JSON-RPC 2.0 "Internal error" error code.
pub const JSONRPC_INTERNAL_ERROR: i64 = -32603;
/// ACP resource/session not found error code (e.g. `agy` 1.6.x cross-surface session mismatch).
pub const JSONRPC_RESOURCE_NOT_FOUND: i64 = -32002;
/// ACP quota exhausted error code (e.g. OpenCode ACP `-32003`).
pub const JSONRPC_QUOTA_EXHAUSTED: i64 = -32003;

/// Wire-accurate JSON-RPC 2.0 ID supporting both integer and string values.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(untagged)]
pub enum JsonRpcId {
    Int(i64),
    Str(String),
}

impl std::fmt::Display for JsonRpcId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Int(n) => write!(f, "{n}"),
            Self::Str(s) => f.write_str(s),
        }
    }
}

/// JSON-RPC 2.0 error object.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Inbound JSON-RPC request sent by the agent to the client.
#[derive(Debug, Clone)]
pub struct InboundRequest {
    pub id: JsonRpcId,
    pub method: String,
    pub params: Value,
}

/// Inbound JSON-RPC notification sent by the agent to the client.
#[derive(Debug, Clone)]
pub struct InboundNotification {
    pub method: String,
    pub params: Value,
}

/// Disposition returned by [`TransportHandler::on_request`].
#[derive(Debug)]
pub enum InboundRequestAction {
    /// Reply will be sent asynchronously later via `reply_result` / `reply_error`.
    Deferred,
    /// Immediately send a JSON-RPC result response.
    ReplyResult(Value),
    /// Immediately send a JSON-RPC error response.
    ReplyError { code: i64, message: String },
}

/// Synchronous, wire-ordered event handler attached to an [`AcpTransport`].
///
/// Implementations MUST NOT block or perform I/O; use non-blocking channels or
/// fast locks so the stdout reader loop stays responsive.
pub trait TransportHandler: Send + Sync + 'static {
    /// Called for every inbound notification (e.g. `session/update`).
    fn on_notification(&self, notification: InboundNotification);

    /// Called for every inbound agent->client request (e.g. `session/request_permission`).
    /// Returning `InboundRequestAction::ReplyError` with `-32601` rejects unsupported methods
    /// such as `fs/*` and `terminal/*`.
    fn on_request(&self, request: InboundRequest) -> InboundRequestAction;

    /// Called once when the underlying transport closes or the agent process exits.
    fn on_closed(&self, reason: String, intentional: bool);
}

struct PendingOutbound {
    tx: oneshot::Sender<Result<Value, AcpError>>,
    log_target: LogTarget,
}

struct TransportInner {
    pid: Option<u32>,
    next_id: AtomicI64,
    closed: AtomicBool,
    intentional_close: AtomicBool,
    writer_tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
    pending_outbound: Mutex<HashMap<i64, PendingOutbound>>,
    inbound_log_routes: Mutex<HashMap<JsonRpcId, LogTarget>>,
    raw_log: RawLogRouter,
    tree: ProcessTreeHandle,
    stderr: StderrBuffer,
}

/// Handle to an outbound JSON-RPC request that has already been queued onto stdin.
pub struct PendingRpcCall {
    id: i64,
    method: String,
    rx: oneshot::Receiver<Result<Value, AcpError>>,
    inner: Arc<TransportInner>,
}

impl PendingRpcCall {
    /// Awaits the JSON-RPC response, optionally enforcing a timeout.
    pub async fn wait(self, timeout: Option<Duration>) -> Result<Value, AcpError> {
        match timeout {
            Some(duration) => match tokio::time::timeout(duration, self.rx).await {
                Ok(Ok(res)) => res,
                Ok(Err(_)) => Err(AcpError::TransportClosed {
                    reason: format!(
                        "Response channel dropped while waiting for `{}`",
                        self.method
                    ),
                }),
                Err(_) => {
                    self.inner.pending_outbound.lock().remove(&self.id);
                    Err(AcpError::Timeout {
                        method: self.method,
                        timeout_ms: duration.as_millis() as u64,
                    })
                }
            },
            None => match self.rx.await {
                Ok(res) => res,
                Err(_) => Err(AcpError::TransportClosed {
                    reason: format!(
                        "Response channel dropped while waiting for `{}`",
                        self.method
                    ),
                }),
            },
        }
    }
}

/// Shared, thread-safe handle to a running ACP JSON-RPC 2.0 stdio transport.
#[derive(Clone)]
pub struct AcpTransport {
    inner: Arc<TransportInner>,
}

impl AcpTransport {
    /// Attaches a JSON-RPC 2.0 transport to a spawned [`AgentProcess`].
    pub fn spawn(
        process: AgentProcess,
        raw_log: RawLogRouter,
        handler: Arc<dyn TransportHandler>,
    ) -> Result<Self, AcpError> {
        let parts = process.into_parts();
        let stdin = parts
            .stdin
            .ok_or_else(|| AcpError::Protocol("Agent process stdin pipe unavailable".into()))?;
        let stdout = parts
            .stdout
            .ok_or_else(|| AcpError::Protocol("Agent process stdout pipe unavailable".into()))?;

        let (writer_tx, writer_rx) = mpsc::unbounded_channel::<String>();

        let inner = Arc::new(TransportInner {
            pid: parts.pid,
            next_id: AtomicI64::new(1),
            closed: AtomicBool::new(false),
            intentional_close: AtomicBool::new(false),
            writer_tx: Mutex::new(Some(writer_tx)),
            pending_outbound: Mutex::new(HashMap::new()),
            inbound_log_routes: Mutex::new(HashMap::new()),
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

    /// Returns the OS PID of the underlying child process.
    pub fn pid(&self) -> Option<u32> {
        self.inner.pid
    }

    /// Returns true if the transport has already closed or the process exited.
    pub fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::Acquire)
    }

    /// Returns a reference to the raw JSONL log router.
    pub fn raw_log(&self) -> &RawLogRouter {
        &self.inner.raw_log
    }

    /// Returns the most recent stderr lines captured from the child process.
    pub fn recent_stderr(&self) -> Vec<String> {
        self.inner.stderr.snapshot()
    }

    /// Queues a JSON-RPC 2.0 request synchronously on stdin and returns a handle
    /// to await its response.
    pub fn start_request(
        &self,
        method: &str,
        params: Value,
        log_target: Option<LogTarget>,
    ) -> Result<PendingRpcCall, AcpError> {
        if self.is_closed() {
            return Err(AcpError::TransportClosed {
                reason: "Transport already closed".into(),
            });
        }

        let id = self.inner.next_id.fetch_add(1, Ordering::Relaxed);
        let target = log_target.unwrap_or_else(|| target_from_params(&params));
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });

        let (tx, rx) = oneshot::channel();
        self.inner.pending_outbound.lock().insert(
            id,
            PendingOutbound {
                tx,
                log_target: target.clone(),
            },
        );

        if let Err(err) = self.send_frame(frame, target) {
            self.inner.pending_outbound.lock().remove(&id);
            return Err(err);
        }

        Ok(PendingRpcCall {
            id,
            method: method.to_string(),
            rx,
            inner: Arc::clone(&self.inner),
        })
    }

    /// Sends a JSON-RPC 2.0 request and waits for its response, optionally timing out.
    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
        log_target: Option<LogTarget>,
    ) -> Result<Value, AcpError> {
        let pending = self.start_request(method, params, log_target)?;
        pending.wait(timeout).await
    }

    /// Sends a JSON-RPC 2.0 notification (no response expected).
    pub fn notify(
        &self,
        method: &str,
        params: Value,
        log_target: Option<LogTarget>,
    ) -> Result<(), AcpError> {
        let target = log_target.unwrap_or_else(|| target_from_params(&params));
        let frame = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.send_frame(frame, target)
    }

    /// Sends a JSON-RPC 2.0 success response to an inbound agent->client request.
    pub fn reply_result(&self, id: JsonRpcId, result: Value) -> Result<(), AcpError> {
        let target = self
            .inner
            .inbound_log_routes
            .lock()
            .remove(&id)
            .unwrap_or(LogTarget::Process);
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        });
        self.send_frame(frame, target)
    }

    /// Sends a JSON-RPC 2.0 error response to an inbound agent->client request.
    pub fn reply_error(
        &self,
        id: JsonRpcId,
        code: i64,
        message: impl Into<String>,
        data: Option<Value>,
    ) -> Result<(), AcpError> {
        let target = self
            .inner
            .inbound_log_routes
            .lock()
            .remove(&id)
            .unwrap_or(LogTarget::Process);
        let mut err_obj = json!({
            "code": code,
            "message": message.into(),
        });
        if let Some(d) = data {
            err_obj["data"] = d;
        }
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": err_obj,
        });
        self.send_frame(frame, target)
    }

    /// Gracefully closes stdin, waits briefly for process exit, and kills the
    /// entire process tree if still running. Marks closure as intentional so
    /// active sessions are not treated as having crashed.
    pub async fn shutdown(&self, grace: Duration) {
        self.inner.intentional_close.store(true, Ordering::Release);
        // Drop the writer channel to close child stdin cleanly.
        let _ = self.inner.writer_tx.lock().take();

        let deadline = tokio::time::Instant::now() + grace;
        while !self.is_closed() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        if let Err(err) = self.inner.tree.terminate() {
            debug!(pid = ?self.inner.pid, error = %err, "Tree terminate during shutdown");
        }

        // Wait briefly for the reader/monitor task to observe exit and finalize.
        let kill_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !self.is_closed() && tokio::time::Instant::now() < kill_deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        self.inner.raw_log.shutdown().await;
    }

    fn send_frame(&self, frame: Value, target: LogTarget) -> Result<(), AcpError> {
        let serialized = serde_json::to_string(&frame).map_err(|err| {
            AcpError::Protocol(format!("Failed to serialize JSON-RPC frame: {err}"))
        })?;
        let guard = self.inner.writer_tx.lock();
        let Some(tx) = guard.as_ref() else {
            return Err(AcpError::TransportClosed {
                reason: "Agent stdin is closed".into(),
            });
        };
        self.inner.raw_log.record(target, LogDirection::Out, frame);
        tx.send(serialized).map_err(|_| AcpError::TransportClosed {
            reason: "Agent stdin writer task stopped".into(),
        })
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
                debug!(pid = ?pid, error = %err, "ACP stdin write failed");
                break;
            }
            if let Err(err) = stdin.flush().await {
                debug!(pid = ?pid, error = %err, "ACP stdin flush failed");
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
    handler: Arc<dyn TransportHandler>,
) {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stdout);
        let mut buf = Vec::new();

        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf).await {
                Ok(0) => break,
                Ok(_) => {
                    while matches!(buf.last(), Some(b'\n' | b'\r')) {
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
                    warn!(pid = ?inner.pid, error = %err, "ACP stdout read error");
                    break;
                }
            }
        }

        // Drop writer channel so stdin closes if process hasn't exited yet.
        let _ = inner.writer_tx.lock().take();

        // Wait briefly for exit status so crash reason includes exit code when available.
        let exit_detail = match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
            Ok(Ok(status)) => format!("Agent process exited with {status}"),
            Ok(Err(err)) => format!("Agent process wait error: {err}"),
            Err(_) => {
                let _ = inner.tree.terminate();
                let _ = child.kill().await;
                let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
                "Agent stdout closed and process did not exit cleanly".to_string()
            }
        };

        // Ensure any remaining descendants (conhost / MCP servers) are terminated.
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

        // Fail all pending outbound requests immediately.
        let pending: Vec<_> = inner.pending_outbound.lock().drain().collect();
        for (_, entry) in pending {
            let _ = entry.tx.send(Err(AcpError::TransportClosed {
                reason: reason.clone(),
            }));
        }
        inner.inbound_log_routes.lock().clear();

        handler.on_closed(reason, intentional);
    });
}

fn handle_stdout_line(line: &str, inner: &Arc<TransportInner>, handler: &dyn TransportHandler) {
    let msg: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(err) => {
            warn!(
                pid = ?inner.pid,
                error = %err,
                line = %truncate_preview(line, 240),
                "Ignoring non-JSON line on ACP stdout"
            );
            return;
        }
    };

    let Some(obj) = msg.as_object() else {
        warn!(pid = ?inner.pid, "Ignoring non-object JSON value on ACP stdout");
        return;
    };

    let raw_id = obj.get("id").filter(|v| !v.is_null());
    let method = obj.get("method").and_then(Value::as_str);

    // 1. Response to our outbound request (has id, no method).
    if let Some(id_val) = raw_id
        && method.is_none()
    {
        let outbound_id = id_val.as_i64();
        let pending = outbound_id.and_then(|id| inner.pending_outbound.lock().remove(&id));
        let log_target = pending
            .as_ref()
            .map(|p| p.log_target.clone())
            .unwrap_or_else(|| target_from_response(&msg));
        inner
            .raw_log
            .record(log_target, LogDirection::In, msg.clone());

        if let Some(entry) = pending {
            if let Some(err_val) = msg.get("error") {
                let rpc_err = serde_json::from_value::<JsonRpcError>(err_val.clone()).unwrap_or(
                    JsonRpcError {
                        code: JSONRPC_INTERNAL_ERROR,
                        message: err_val.to_string(),
                        data: None,
                    },
                );
                let _ = entry.tx.send(Err(AcpError::Rpc {
                    code: rpc_err.code,
                    message: rpc_err.message,
                    data: rpc_err.data,
                }));
            } else {
                let result = msg.get("result").cloned().unwrap_or(Value::Null);
                let _ = entry.tx.send(Ok(result));
            }
        } else {
            trace!(pid = ?inner.pid, id = %id_val, "Received JSON-RPC response for unknown or timed-out request");
        }
        return;
    }

    // 2. Inbound request from agent to client (has id and method).
    if let Some(id_val) = raw_id
        && let Some(method_str) = method
    {
        let parsed_id = match serde_json::from_value::<JsonRpcId>(id_val.clone()) {
            Ok(id) => id,
            Err(err) => {
                warn!(pid = ?inner.pid, id = %id_val, error = %err, "Invalid inbound JSON-RPC request id");
                inner
                    .raw_log
                    .record(LogTarget::Process, LogDirection::In, msg);
                return;
            }
        };
        let method_owned = method_str.to_string();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        let log_target = target_from_params(&params);
        inner
            .raw_log
            .record(log_target.clone(), LogDirection::In, msg);
        inner
            .inbound_log_routes
            .lock()
            .insert(parsed_id.clone(), log_target);

        let action = handler.on_request(InboundRequest {
            id: parsed_id.clone(),
            method: method_owned,
            params,
        });

        let transport = AcpTransport {
            inner: Arc::clone(inner),
        };
        match action {
            InboundRequestAction::Deferred => {}
            InboundRequestAction::ReplyResult(result) => {
                if let Err(err) = transport.reply_result(parsed_id, result) {
                    warn!(pid = ?inner.pid, error = %err, "Failed to send immediate inbound result reply");
                }
            }
            InboundRequestAction::ReplyError { code, message } => {
                if let Err(err) = transport.reply_error(parsed_id, code, message, None) {
                    warn!(pid = ?inner.pid, error = %err, "Failed to send immediate inbound error reply");
                }
            }
        }
        return;
    }

    // 3. Notification from agent (no id, has method).
    if let Some(method_str) = method {
        let method_owned = method_str.to_string();
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        let log_target = target_from_params(&params);
        inner.raw_log.record(log_target, LogDirection::In, msg);
        handler.on_notification(InboundNotification {
            method: method_owned,
            params,
        });
        return;
    }

    inner
        .raw_log
        .record(LogTarget::Process, LogDirection::In, msg);
    warn!(pid = ?inner.pid, "Ignoring malformed JSON-RPC frame without id or method");
}

fn target_from_params(params: &Value) -> LogTarget {
    params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(|s| LogTarget::Session(s.to_string()))
        .unwrap_or(LogTarget::Process)
}

fn target_from_response(msg: &Value) -> LogTarget {
    msg.pointer("/result/sessionId")
        .and_then(Value::as_str)
        .map(|s| LogTarget::Session(s.to_string()))
        .unwrap_or(LogTarget::Process)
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
    fn json_rpc_id_round_trips_string_and_integer_distinctly() {
        let int_id: JsonRpcId = serde_json::from_str("1").unwrap();
        let str_id: JsonRpcId = serde_json::from_str("\"1\"").unwrap();
        assert_eq!(int_id, JsonRpcId::Int(1));
        assert_eq!(str_id, JsonRpcId::Str("1".into()));
        assert_ne!(int_id, str_id);
        assert_eq!(serde_json::to_string(&int_id).unwrap(), "1");
        assert_eq!(serde_json::to_string(&str_id).unwrap(), "\"1\"");
    }
}
