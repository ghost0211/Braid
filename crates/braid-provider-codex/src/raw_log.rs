//! Raw JSON-RPC JSONL wire logger with per-thread routing.
//!
//! Every sent and received JSON-RPC frame is recorded on a single line as:
//! `{"dir":"in|out","ts":<epoch_ms>,"msg":<json>}`.
//!
//! On shared `codex app-server` processes, frames associated with a `threadId`
//! are routed to that task's `SessionSpec.raw_log_path`, while process-level
//! frames (`initialize`, `initialized`, `model/list`, account notifications) go
//! to the process log file.

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use tracing::warn;

use crate::usage::now_epoch_ms;

/// Direction of a logged JSON-RPC frame relative to the Braid client.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogDirection {
    In,
    Out,
}

/// Destination for a raw wire log frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LogTarget {
    /// Process-level log (`initialize`, `model/list`, account updates).
    Process,
    /// Task log registered for a specific Codex `threadId`.
    Thread(String),
    /// Direct task log path (used before `threadId` is assigned, e.g. `thread/start`).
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
    RegisterThread {
        thread_id: String,
        path: PathBuf,
    },
    UnregisterThread {
        thread_id: String,
    },
    Flush(oneshot::Sender<()>),
    Shutdown(oneshot::Sender<()>),
}

/// Asynchronous, ordered JSONL log router for one `codex app-server` process.
#[derive(Clone)]
pub struct RawLogRouter {
    tx: mpsc::UnboundedSender<LogCommand>,
    process_log_path: PathBuf,
}

impl RawLogRouter {
    /// Spawns a background writer task writing process-level frames to `process_log_path`.
    pub fn new(process_log_path: PathBuf) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        let path_for_worker = process_log_path.clone();
        tokio::task::spawn_blocking(move || run_log_worker(path_for_worker, rx));
        Self {
            tx,
            process_log_path,
        }
    }

    /// Returns the process-level raw log file path.
    pub fn process_log_path(&self) -> &Path {
        &self.process_log_path
    }

    /// Associates a Codex `thread_id` with a task's raw log file path.
    pub fn register_thread(&self, thread_id: impl Into<String>, path: PathBuf) {
        let _ = self.tx.send(LogCommand::RegisterThread {
            thread_id: thread_id.into(),
            path,
        });
    }

    /// Removes a thread's log route and closes its file handle when no longer referenced.
    pub fn unregister_thread(&self, thread_id: impl Into<String>) {
        let _ = self.tx.send(LogCommand::UnregisterThread {
            thread_id: thread_id.into(),
        });
    }

    /// Records a JSON-RPC frame to the specified target.
    pub fn record(&self, target: LogTarget, dir: LogDirection, msg: Value) {
        let ts = now_epoch_ms();
        let _ = self.tx.send(LogCommand::Write {
            target,
            dir,
            ts,
            msg,
        });
    }

    /// Waits until all queued log writes have been flushed to disk.
    pub async fn flush(&self) {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(LogCommand::Flush(tx)).is_ok() {
            let _ = rx.await;
        }
    }

    /// Flushes and closes all open log file handles.
    pub async fn shutdown(&self) {
        let (tx, rx) = oneshot::channel();
        if self.tx.send(LogCommand::Shutdown(tx)).is_ok() {
            let _ = rx.await;
        }
    }
}

fn run_log_worker(process_log_path: PathBuf, mut rx: mpsc::UnboundedReceiver<LogCommand>) {
    let mut thread_paths: HashMap<String, PathBuf> = HashMap::new();
    let mut open_writers: HashMap<PathBuf, BufWriter<File>> = HashMap::new();

    while let Some(cmd) = rx.blocking_recv() {
        match cmd {
            LogCommand::RegisterThread { thread_id, path } => {
                thread_paths.insert(thread_id, path);
            }
            LogCommand::UnregisterThread { thread_id } => {
                if let Some(removed_path) = thread_paths.remove(&thread_id) {
                    let still_used = removed_path == process_log_path
                        || thread_paths.values().any(|p| p == &removed_path);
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
                    LogTarget::Thread(tid) => match thread_paths.get(tid) {
                        Some(path) => (path, true),
                        None => (&process_log_path, true),
                    },
                    LogTarget::Path(path) => {
                        let registered =
                            path == &process_log_path || thread_paths.values().any(|p| p == path);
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
                warn!(path = %path.display(), error = %err, "Failed to open Codex raw log file");
                return;
            }
        }
    }

    if let Some(writer) = open_writers.get_mut(path)
        && let Err(err) = write_line(writer, record)
    {
        warn!(path = %path.display(), error = %err, "Failed to write Codex raw log record");
    }
}

fn write_once(path: &Path, record: &WireLogRecord<'_>) {
    match open_append(path) {
        Ok(mut writer) => {
            if let Err(err) = write_line(&mut writer, record) {
                warn!(path = %path.display(), error = %err, "Failed to write Codex raw log record");
            }
        }
        Err(err) => {
            warn!(path = %path.display(), error = %err, "Failed to open Codex raw log file");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn routes_thread_and_process_logs_into_separate_valid_jsonl_files() {
        let dir = tempfile::tempdir().unwrap();
        let proc_path = dir.path().join("process.jsonl");
        let task_a = dir.path().join("tasks").join("task-a.jsonl");
        let task_b = dir.path().join("tasks").join("task-b.jsonl");

        let router = RawLogRouter::new(proc_path.clone());
        router.register_thread("thr-a", task_a.clone());
        router.register_thread("thr-b", task_b.clone());

        router.record(
            LogTarget::Process,
            LogDirection::Out,
            json!({"id": 1, "method": "initialize"}),
        );
        router.record(
            LogTarget::Thread("thr-a".into()),
            LogDirection::In,
            json!({"method": "item/agentMessage/delta", "params": {"threadId": "thr-a", "delta": "hi"}}),
        );
        router.record(
            LogTarget::Thread("thr-b".into()),
            LogDirection::In,
            json!({"method": "item/agentMessage/delta", "params": {"threadId": "thr-b", "delta": "yo"}}),
        );
        router.unregister_thread("thr-a");
        router.shutdown().await;

        let parse = |p: &Path| -> Vec<Value> {
            fs::read_to_string(p)
                .unwrap()
                .lines()
                .map(|l| serde_json::from_str::<Value>(l).unwrap())
                .collect()
        };

        assert_eq!(parse(&proc_path).len(), 1);
        assert_eq!(parse(&task_a)[0]["msg"]["params"]["threadId"], "thr-a");
        assert_eq!(parse(&task_b)[0]["msg"]["params"]["threadId"], "thr-b");
    }
}
