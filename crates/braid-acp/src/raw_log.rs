//! Raw JSON-RPC JSONL wire logger with per-session routing.
//!
//! Every sent and received JSON-RPC frame is recorded on a single line as:
//! `{"dir":"in|out","ts":<epoch_ms>,"msg":<json>}`.
//!
//! On shared processes, frames tied to a `sessionId` are routed to that task's
//! `SessionSpec.raw_log_path`, while process-level frames (such as `initialize`)
//! go to the process log file.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use tracing::warn;

/// Direction of a logged JSON-RPC frame relative to the Braid client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogDirection {
    In,
    Out,
}

/// Destination for a raw log frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LogTarget {
    /// Process-level log (for `initialize` and messages without a session).
    Process,
    /// Task log registered for a specific ACP `sessionId`.
    Session(String),
    /// Direct task log path (used before `sessionId` is assigned, e.g. `session/new`).
    Path(PathBuf),
}

#[derive(Serialize)]
struct WireLogRecord<'a> {
    dir: LogDirection,
    ts: i64,
    msg: &'a Value,
}

enum LogCommand {
    Write {
        target: LogTarget,
        dir: LogDirection,
        ts: i64,
        msg: Value,
    },
    RegisterSession {
        session_id: String,
        path: PathBuf,
    },
    UnregisterSession {
        session_id: String,
    },
    Flush(oneshot::Sender<()>),
    Shutdown(oneshot::Sender<()>),
}

/// Asynchronous, ordered JSONL log router for one ACP process connection.
#[derive(Clone)]
pub struct RawLogRouter {
    tx: Option<mpsc::UnboundedSender<LogCommand>>,
    process_log_path: PathBuf,
}

impl RawLogRouter {
    /// Spawns a background writer task writing process-level frames to `process_log_path`.
    pub fn new(process_log_path: PathBuf) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let path_for_worker = process_log_path.clone();
        tokio::task::spawn_blocking(move || run_log_worker(path_for_worker, rx));
        Self {
            tx: Some(tx),
            process_log_path,
        }
    }

    /// Creates a router that discards every frame without spawning a writer or touching disk.
    ///
    /// History replay connections default to this mode so `session/load` cannot emit
    /// tens of megabytes into the temporary directory.
    pub fn noop() -> Self {
        Self {
            tx: None,
            process_log_path: PathBuf::new(),
        }
    }

    /// Returns the process-level raw log file path.
    ///
    /// A no-op router returns an empty path.
    pub fn process_log_path(&self) -> &Path {
        &self.process_log_path
    }

    /// Associates an ACP `session_id` with a task's raw log file path.
    pub fn register_session(&self, session_id: impl Into<String>, path: PathBuf) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(LogCommand::RegisterSession {
                session_id: session_id.into(),
                path,
            });
        }
    }

    /// Removes a session's log route and closes its file handle when no other session uses it.
    pub fn unregister_session(&self, session_id: impl Into<String>) {
        if let Some(tx) = &self.tx {
            let _ = tx.send(LogCommand::UnregisterSession {
                session_id: session_id.into(),
            });
        }
    }

    /// Records a JSON-RPC frame to the specified target.
    pub fn record(&self, target: LogTarget, dir: LogDirection, msg: Value) {
        if let Some(tx) = &self.tx {
            let ts = now_epoch_ms();
            let _ = tx.send(LogCommand::Write {
                target,
                dir,
                ts,
                msg,
            });
        }
    }

    /// Waits until all queued log writes have been flushed to disk.
    pub async fn flush(&self) {
        let Some(tx) = &self.tx else { return };
        let (done, rx) = oneshot::channel();
        if tx.send(LogCommand::Flush(done)).is_ok() {
            let _ = rx.await;
        }
    }

    /// Flushes and closes all open log file handles.
    pub async fn shutdown(&self) {
        let Some(tx) = &self.tx else { return };
        let (done, rx) = oneshot::channel();
        if tx.send(LogCommand::Shutdown(done)).is_ok() {
            let _ = rx.await;
        }
    }
}

fn run_log_worker(process_log_path: PathBuf, mut rx: mpsc::UnboundedReceiver<LogCommand>) {
    let mut session_paths: HashMap<String, PathBuf> = HashMap::new();
    let mut open_writers: HashMap<PathBuf, BufWriter<File>> = HashMap::new();

    while let Some(cmd) = rx.blocking_recv() {
        match cmd {
            LogCommand::RegisterSession { session_id, path } => {
                session_paths.insert(session_id, path);
            }
            LogCommand::UnregisterSession { session_id } => {
                if let Some(removed_path) = session_paths.remove(&session_id) {
                    let still_used = removed_path == process_log_path
                        || session_paths.values().any(|p| p == &removed_path);
                    if !still_used && let Some(mut writer) = open_writers.remove(&removed_path) {
                        let _ = writer.flush();
                    }
                }
            }
            LogCommand::Write {
                target,
                dir,
                ts,
                msg,
            } => {
                let (dest_path, keep_open) = match &target {
                    LogTarget::Process => (&process_log_path, true),
                    LogTarget::Session(sid) => match session_paths.get(sid) {
                        Some(path) => (path, true),
                        None => (&process_log_path, true),
                    },
                    LogTarget::Path(path) => {
                        let registered =
                            path == &process_log_path || session_paths.values().any(|p| p == path);
                        (path, registered)
                    }
                };

                let record = WireLogRecord { dir, ts, msg: &msg };
                if keep_open {
                    write_cached(&mut open_writers, dest_path, &record);
                } else {
                    write_once(dest_path, &record);
                }
            }
            LogCommand::Flush(done) => {
                for writer in open_writers.values_mut() {
                    let _ = writer.flush();
                }
                let _ = done.send(());
            }
            LogCommand::Shutdown(done) => {
                for (_, mut writer) in open_writers.drain() {
                    let _ = writer.flush();
                }
                let _ = done.send(());
                break;
            }
        }
    }

    for (_, mut writer) in open_writers.drain() {
        let _ = writer.flush();
    }
}

fn open_append(path: &Path) -> std::io::Result<BufWriter<File>> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }
    let file = OpenOptions::new().create(true).append(true).open(path)?;
    Ok(BufWriter::new(file))
}

fn write_line(writer: &mut BufWriter<File>, record: &WireLogRecord<'_>) -> std::io::Result<()> {
    serde_json::to_writer(&mut *writer, record).map_err(std::io::Error::other)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn write_cached(
    open_writers: &mut HashMap<PathBuf, BufWriter<File>>,
    path: &Path,
    record: &WireLogRecord<'_>,
) {
    if !open_writers.contains_key(path) {
        match open_append(path) {
            Ok(writer) => {
                open_writers.insert(path.to_path_buf(), writer);
            }
            Err(err) => {
                warn!(path = %path.display(), error = %err, "Failed to open ACP raw log file");
                return;
            }
        }
    }

    if let Some(writer) = open_writers.get_mut(path)
        && let Err(err) = write_line(writer, record)
    {
        warn!(path = %path.display(), error = %err, "Failed to write ACP raw log record");
    }
}

fn write_once(path: &Path, record: &WireLogRecord<'_>) {
    match open_append(path) {
        Ok(mut writer) => {
            if let Err(err) = write_line(&mut writer, record) {
                warn!(path = %path.display(), error = %err, "Failed to write ACP raw log record");
            }
        }
        Err(err) => {
            warn!(path = %path.display(), error = %err, "Failed to open ACP raw log file");
        }
    }
}

/// Current wall-clock timestamp in epoch milliseconds.
pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn noop_router_never_creates_files() {
        let dir = tempfile::tempdir().unwrap();
        let router = RawLogRouter::noop();
        assert!(router.process_log_path().as_os_str().is_empty());

        router.register_session("sess-a", dir.path().join("sess-a.jsonl"));
        router.record(
            LogTarget::Process,
            LogDirection::Out,
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}),
        );
        router.record(
            LogTarget::Session("sess-a".into()),
            LogDirection::In,
            json!({"jsonrpc": "2.0", "method": "session/update"}),
        );
        router.flush().await;
        router.unregister_session("sess-a");
        router.shutdown().await;

        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }

    #[tokio::test]
    async fn routes_session_and_process_logs_into_separate_valid_jsonl_files() {
        let dir = tempfile::tempdir().unwrap();
        let process_path = dir.path().join("process.jsonl");
        let task_a = dir.path().join("tasks").join("task-a.jsonl");
        let task_b = dir.path().join("tasks").join("task-b.jsonl");

        let router = RawLogRouter::new(process_path.clone());
        router.register_session("sess-a", task_a.clone());
        router.register_session("sess-b", task_b.clone());

        router.record(
            LogTarget::Process,
            LogDirection::Out,
            json!({"jsonrpc": "2.0", "id": 1, "method": "initialize"}),
        );
        router.record(
            LogTarget::Session("sess-a".into()),
            LogDirection::In,
            json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "sess-a"}}),
        );
        router.record(
            LogTarget::Session("sess-b".into()),
            LogDirection::In,
            json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "sess-b"}}),
        );
        router.unregister_session("sess-a");
        router.shutdown().await;

        let parse_lines = |p: &Path| -> Vec<Value> {
            fs::read_to_string(p)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str::<Value>(line).unwrap())
                .collect()
        };

        let proc_lines = parse_lines(&process_path);
        assert_eq!(proc_lines.len(), 1);
        assert_eq!(proc_lines[0]["dir"], "out");
        assert!(proc_lines[0]["ts"].is_i64());
        assert_eq!(proc_lines[0]["msg"]["method"], "initialize");

        let a_lines = parse_lines(&task_a);
        assert_eq!(a_lines.len(), 1);
        assert_eq!(a_lines[0]["dir"], "in");
        assert_eq!(a_lines[0]["msg"]["params"]["sessionId"], "sess-a");

        let b_lines = parse_lines(&task_b);
        assert_eq!(b_lines.len(), 1);
        assert_eq!(b_lines[0]["msg"]["params"]["sessionId"], "sess-b");
    }
}
