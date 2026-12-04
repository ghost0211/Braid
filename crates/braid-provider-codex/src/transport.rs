//! Newline-delimited JSON-RPC stdio transport for `codex app-server`.
//!
//! Matches `codex-cli 0.173.0` wire behavior:
//! - Tolerates omitted `"jsonrpc": "2.0"` and extra metadata (e.g. `"emittedAtMs"`)
//!   on inbound frames.
//! - Isolates outbound client->server IDs (monotonic `i64` starting at `1`) from
//!   inbound server->client IDs (integers starting at `0` or strings).
//! - Executes `TransportHandler` callbacks synchronously in strict wire order on
//!   the stdout reader task so deltas and `item/completed` never race `turn/completed`.

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::Duration;

use braid_core::process::{AgentProcess, ProcessTreeHandle, StderrBuffer};
use parking_lot::Mutex;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};
use tracing::{debug, trace, warn};

use crate::error::CodexError;
use crate::raw_log::{LogDirection, LogTarget, RawLogRouter};
use crate::types::{JsonRpcError, RequestId};

/// Standard JSON-RPC 2.0 "Method not found" error code.
pub const JSONRPC_METHOD_NOT_FOUND: i64 = -32601;
/// Standard JSON-RPC 2.0 "Invalid params" error code.
pub const JSONRPC_INVALID_PARAMS: i64 = -32602;
/// Standard JSON-RPC 2.0 "Internal error" error code.
pub const JSONRPC_INTERNAL_ERROR: i64 = -32603;

/// Inbound JSON-RPC request sent by `codex app-server` to the client.
#[derive(Debug, Clone)]
pub struct InboundRequest {
    pub id: RequestId,
    pub method: String,
    pub params: Value,
}

/// Inbound JSON-RPC notification sent by `codex app-server` to the client.
#[derive(Debug, Clone)]
pub struct InboundNotification {
    pub method: String,
    pub params: Value,
}

/// Disposition returned by [`TransportHandler::on_request`].
#[derive(Debug)]
pub enum InboundRequestAction {
    /// Reply will be sent asynchronously via [`CodexTransport::reply_result`] / `reply_error`.
    Deferred,
    /// Immediately send a JSON-RPC success response.
    ReplyResult(Value),
    /// Immediately send a JSON-RPC error response.
    ReplyError { code: i64, message: String },
}

/// Synchronous, wire-ordered event handler attached to a [`CodexTransport`].
pub trait TransportHandler: Send + Sync + 'static {
    /// Called for every inbound notification.
    fn on_notification(&self, notification: InboundNotification);

    /// Called for every inbound server->client request.
    fn on_request(&self, request: InboundRequest) -> InboundRequestAction;

    /// Called once when the underlying process exits or stdout closes.
    fn on_closed(&self, reason: String, intentional: bool);
}

struct PendingOutbound {
    tx: oneshot::Sender<Result<Value, CodexError>>,
    log_target: LogTarget,
}

struct TransportInner {
    pid: Option<u32>,
    next_id: AtomicI64,
    closed: AtomicBool,
    intentional_close: AtomicBool,
    writer_tx: Mutex<Option<mpsc::UnboundedSender<String>>>,
    pending_outbound: Mutex<HashMap<i64, PendingOutbound>>,
    inbound_log_routes: Mutex<HashMap<RequestId, LogTarget>>,
    raw_log: RawLogRouter,
    tree: ProcessTreeHandle,
    stderr: StderrBuffer,
}

/// Handle to an outbound JSON-RPC request already queued onto stdin.
pub struct PendingRpcCall {
    id: i64,
    method: String,
    rx: oneshot::Receiver<Result<Value, CodexError>>,
    inner: Arc<TransportInner>,
}

impl PendingRpcCall {
    /// Awaits the JSON-RPC response, optionally enforcing a timeout.
    pub async fn wait(self, timeout: Option<Duration>) -> Result<Value, CodexError> {
        match timeout {
            Some(duration) => match tokio::time::timeout(duration, self.rx).await {
                Ok(Ok(res)) => res,
                Ok(Err(_)) => Err(CodexError::TransportClosed {
                    reason: format!(
                        "Response channel dropped while waiting for `{}`",
                        self.method
                    ),
                }),
                Err(_) => {
                    self.inner.pending_outbound.lock().remove(&self.id);
                    Err(CodexError::Timeout {
                        method: self.method,
                        timeout_ms: duration.as_millis() as u64,
                    })
                }
            },
            None => match self.rx.await {
                Ok(res) => res,
                Err(_) => Err(CodexError::TransportClosed {
                    reason: format!(
                        "Response channel dropped while waiting for `{}`",
                        self.method
                    ),
                }),
            },
        }
    }
}

/// Thread-safe handle to a running `codex app-server` stdio JSON-RPC transport.
#[derive(Clone)]
pub struct CodexTransport {
    inner: Arc<TransportInner>,
}

impl CodexTransport {
    /// Attaches a JSON-RPC stdio transport to a spawned [`AgentProcess`].
    pub fn spawn(
        process: AgentProcess,
        raw_log: RawLogRouter,
        handler: Arc<dyn TransportHandler>,
    ) -> Result<Self, CodexError> {
        let parts = process.into_parts();
        let stdin = parts
            .stdin
            .ok_or_else(|| CodexError::Protocol("Codex process stdin pipe unavailable".into()))?;
        let stdout = parts
            .stdout
            .ok_or_else(|| CodexError::Protocol("Codex process stdout pipe unavailable".into()))?;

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

    /// Returns `true` if the transport has already closed.
    pub fn is_closed(&self) -> bool {
        self.inner.closed.load(Ordering::Acquire)
    }

    /// Returns a reference to the raw JSONL log router.
    pub fn raw_log(&self) -> &RawLogRouter {
        &self.inner.raw_log
    }

    /// Returns recent stderr lines collected from the child process.
    pub fn recent_stderr(&self) -> Vec<String> {
        self.inner.stderr.snapshot()
    }

    /// Queues an outbound JSON-RPC request synchronously on stdin.
    pub fn start_request(
        &self,
        method: &str,
        params: Value,
        log_target: Option<LogTarget>,
    ) -> Result<PendingRpcCall, CodexError> {
        if self.is_closed() {
            return Err(CodexError::TransportClosed {
                reason: "Codex transport already closed".into(),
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

    /// Sends an outbound JSON-RPC request and awaits its response.
    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
        log_target: Option<LogTarget>,
    ) -> Result<Value, CodexError> {
        let pending = self.start_request(method, params, log_target)?;
        pending.wait(timeout).await
    }

    /// Sends an outbound JSON-RPC notification (no response expected).
    pub fn notify(
        &self,
        method: &str,
        params: Value,
        log_target: Option<LogTarget>,
    ) -> Result<(), CodexError> {
        let target = log_target.unwrap_or_else(|| target_from_params(&params));
        let frame = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.send_frame(frame, target)
    }

    /// Sends a JSON-RPC success response to an inbound server->client request.
    pub fn reply_result(&self, id: RequestId, result: Value) -> Result<(), CodexError> {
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

    /// Sends a JSON-RPC error response to an inbound server->client request.
    pub fn reply_error(
        &self,
        id: RequestId,
        code: i64,
        message: impl Into<String>,
        data: Option<Value>,
    ) -> Result<(), CodexError> {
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

    /// Gracefully closes stdin, waits up to `grace`, and terminates the entire process tree.
    pub async fn shutdown(&self, grace: Duration) {
        self.inner.intentional_close.store(true, Ordering::Release);
        let _ = self.inner.writer_tx.lock().take();

        let deadline = tokio::time::Instant::now() + grace;
        while !self.is_closed() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        if let Err(err) = self.inner.tree.terminate() {
            debug!(pid = ?self.inner.pid, error = %err, "Tree terminate during Codex shutdown");
        }

        let kill_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while !self.is_closed() && tokio::time::Instant::now() < kill_deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        self.inner.raw_log.shutdown().await;
    }

    fn send_frame(&self, frame: Value, target: LogTarget) -> Result<(), CodexError> {
        let serialized = serde_json::to_string(&frame).map_err(|err| {
            CodexError::Protocol(format!("Failed to serialize Codex JSON-RPC frame: {err}"))
        })?;
        let guard = self.inner.writer_tx.lock();
        let Some(tx) = guard.as_ref() else {
            return Err(CodexError::TransportClosed {
                reason: "Codex stdin is closed".into(),
            });
        };
        self.inner.raw_log.record(target, LogDirection::Out, frame);
        tx.send(serialized)
            .map_err(|_| CodexError::TransportClosed {
                reason: "Codex stdin writer task stopped".into(),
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
                debug!(pid = ?pid, error = %err, "Codex stdin write failed");
                break;
            }
            if let Err(err) = stdin.flush().await {
                debug!(pid = ?pid, error = %err, "Codex stdin flush failed");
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
                    warn!(pid = ?inner.pid, error = %err, "Codex stdout read error");
                    break;
                }
            }
        }

        let _ = inner.writer_tx.lock().take();

        let exit_detail = match tokio::time::timeout(Duration::from_secs(2), child.wait()).await {
            Ok(Ok(status)) => format!("Codex process exited with {status}"),
            Ok(Err(err)) => format!("Codex process wait error: {err}"),
            Err(_) => {
                let _ = inner.tree.terminate();
                let _ = child.kill().await;
                let _ = tokio::time::timeout(Duration::from_secs(1), child.wait()).await;
                "Codex stdout closed and process did not exit cleanly".to_string()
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

        let pending: Vec<_> = inner.pending_outbound.lock().drain().collect();
        for (_, entry) in pending {
            let _ = entry.tx.send(Err(CodexError::TransportClosed {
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
                "Ignoring non-JSON line on Codex stdout"
            );
            return;
        }
    };

    let Some(obj) = msg.as_object() else {
        warn!(pid = ?inner.pid, "Ignoring non-object JSON value on Codex stdout");
        return;
    };

    let raw_id = obj.get("id").filter(|v| !v.is_null());
    let method = obj.get("method").and_then(Value::as_str);

    // 1. Response to an outbound request (has id, no method).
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
                let _ = entry.tx.send(Err(CodexError::Rpc {
                    code: rpc_err.code,
                    message: rpc_err.message,
                    data: rpc_err.data,
                }));
            } else {
                let result = msg.get("result").cloned().unwrap_or(Value::Null);
                let _ = entry.tx.send(Ok(result));
            }
        } else {
            trace!(pid = ?inner.pid, id = %id_val, "Received Codex JSON-RPC response for unknown request");
        }
        return;
    }

    // 2. Inbound server->client request (has id and method).
    if let Some(id_val) = raw_id
        && let Some(method_str) = method
    {
        let parsed_id = match serde_json::from_value::<RequestId>(id_val.clone()) {
            Ok(id) => id,
            Err(err) => {
                warn!(pid = ?inner.pid, id = %id_val, error = %err, "Invalid inbound Codex request id");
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

        let transport = CodexTransport {
            inner: Arc::clone(inner),
        };
        match action {
            InboundRequestAction::Deferred => {}
            InboundRequestAction::ReplyResult(result) => {
                if let Err(err) = transport.reply_result(parsed_id, result) {
                    warn!(pid = ?inner.pid, error = %err, "Failed to send immediate Codex result reply");
                }
            }
            InboundRequestAction::ReplyError { code, message } => {
                if let Err(err) = transport.reply_error(parsed_id, code, message, None) {
                    warn!(pid = ?inner.pid, error = %err, "Failed to send immediate Codex error reply");
                }
            }
        }
        return;
    }

    // 3. Inbound notification (no id, has method).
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
    warn!(pid = ?inner.pid, "Ignoring malformed Codex JSON-RPC frame without id or method");
}

/// Extracts a `threadId` (or legacy `conversationId` / `thread.id`) from JSON-RPC params.
pub fn extract_thread_id(params: &Value) -> Option<&str> {
    params
        .get("threadId")
        .and_then(Value::as_str)
        .or_else(|| params.get("conversationId").and_then(Value::as_str))
        .or_else(|| params.pointer("/thread/id").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
}

fn target_from_params(params: &Value) -> LogTarget {
    extract_thread_id(params)
        .map(|tid| LogTarget::Thread(tid.to_string()))
        .unwrap_or(LogTarget::Process)
}

fn target_from_response(msg: &Value) -> LogTarget {
    msg.pointer("/result/thread/id")
        .and_then(Value::as_str)
        .or_else(|| msg.pointer("/result/threadId").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .map(|tid| LogTarget::Thread(tid.to_string()))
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
    fn extracts_thread_id_from_all_codex_param_shapes() {
        assert_eq!(
            extract_thread_id(&json!({"threadId": "thr-1"})),
            Some("thr-1")
        );
        assert_eq!(
            extract_thread_id(&json!({"conversationId": "thr-2"})),
            Some("thr-2")
        );
        assert_eq!(
            extract_thread_id(&json!({"thread": {"id": "thr-3"}})),
            Some("thr-3")
        );
        assert_eq!(extract_thread_id(&json!({"rateLimits": {}})), None);
    }
}
