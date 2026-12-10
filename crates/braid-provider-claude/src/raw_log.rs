//! Per-task sanitized raw JSONL wire logger for Claude Code `stream-json` frames.
//!
//! Records every sent and received JSON object on a single line as:
//! `{"dir":"in|out","ts":<epoch_ms>,"msg":<json>}`
//! while stripping any secret credential values (such as `ANTHROPIC_API_KEY`,
//! `ANTHROPIC_AUTH_TOKEN`, `oauth_token`, `authorization`, `x-api-key`) before
//! writing to disk.

use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};
use tracing::warn;

/// Direction of a logged Claude Code JSONL frame relative to Braid.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogDirection {
    In,
    Out,
}

#[derive(Serialize)]
struct WireLogRecord<'a> {
    dir: LogDirection,
    ts: i64,
    msg: &'a Value,
}

enum LogCommand {
    Write {
        dir: LogDirection,
        ts: i64,
        msg: Value,
    },
    Flush(oneshot::Sender<()>),
    Shutdown(oneshot::Sender<()>),
}

/// Asynchronous, ordered, secret-redacting JSONL wire logger for one Claude session.
#[derive(Clone)]
pub struct RawLogWriter {
    tx: Option<mpsc::UnboundedSender<LogCommand>>,
}

impl RawLogWriter {
    /// Creates a no-op logger used by short-lived probe / metadata processes.
    pub fn noop() -> Self {
        Self { tx: None }
    }

    /// Spawns a background writer appending sanitized wire records to `path`.
    pub fn new(path: PathBuf) -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::task::spawn_blocking(move || run_log_worker(path, rx));
        Self { tx: Some(tx) }
    }

    /// Enqueues a JSONL frame for sanitized persistence.
    pub fn record(&self, dir: LogDirection, mut msg: Value) {
        let Some(tx) = &self.tx else {
            return;
        };
        redact_sensitive_json(&mut msg);
        let _ = tx.send(LogCommand::Write {
            dir,
            ts: now_epoch_ms(),
            msg,
        });
    }

    /// Flushes all pending log writes to disk.
    pub async fn flush(&self) {
        let Some(tx) = &self.tx else {
            return;
        };
        let (done_tx, done_rx) = oneshot::channel();
        if tx.send(LogCommand::Flush(done_tx)).is_ok() {
            let _ = done_rx.await;
        }
    }

    /// Flushes and closes the log file handle cleanly.
    pub async fn shutdown(&self) {
        let Some(tx) = &self.tx else {
            return;
        };
        let (done_tx, done_rx) = oneshot::channel();
        if tx.send(LogCommand::Shutdown(done_tx)).is_ok() {
            let _ = done_rx.await;
        }
    }
}

/// Redacts sensitive credential values recursively in a JSON value without modifying
/// non-secret provenance keys such as `apiKeySource` or `tokenSource`.
pub fn redact_sensitive_json(value: &mut Value) {
    match value {
        Value::Object(map) => {
            for (key, val) in map.iter_mut() {
                if is_sensitive_key(key) {
                    *val = Value::String("[REDACTED]".to_string());
                } else {
                    redact_sensitive_json(val);
                }
            }
        }
        Value::Array(items) => {
            for item in items.iter_mut() {
                redact_sensitive_json(item);
            }
        }
        _ => {}
    }
}

fn is_sensitive_key(key: &str) -> bool {
    let normalized: String = key
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    matches!(
        normalized.as_str(),
        "apikey"
            | "xapikey"
            | "anthropicapikey"
            | "anthropicauthtoken"
            | "authtoken"
            | "oauthtoken"
            | "claudecodeoauthtoken"
            | "accesstoken"
            | "refreshtoken"
            | "authorization"
            | "secret"
            | "clientsecret"
    )
}

pub(crate) fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn run_log_worker(path: PathBuf, mut rx: mpsc::UnboundedReceiver<LogCommand>) {
    let mut writer: Option<BufWriter<File>> = None;

    while let Some(cmd) = rx.blocking_recv() {
        match cmd {
            LogCommand::Write { dir, ts, msg } => {
                if writer.is_none() {
                    match open_append(&path) {
                        Ok(w) => writer = Some(w),
                        Err(err) => {
                            warn!(path = %path.display(), error = %err, "Failed to open Claude raw log file");
                            continue;
                        }
                    }
                }
                if let Some(w) = writer.as_mut() {
                    let record = WireLogRecord { dir, ts, msg: &msg };
                    if let Err(err) = write_line(w, &record) {
                        warn!(path = %path.display(), error = %err, "Failed to write Claude raw log record");
                    }
                }
            }
            LogCommand::Flush(done) => {
                if let Some(w) = writer.as_mut() {
                    let _ = w.flush();
                }
                let _ = done.send(());
            }
            LogCommand::Shutdown(done) => {
                if let Some(mut w) = writer.take() {
                    let _ = w.flush();
                }
                let _ = done.send(());
                break;
            }
        }
    }

    if let Some(mut w) = writer.take() {
        let _ = w.flush();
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn writes_sanitized_jsonl_records_without_leaking_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join("claude-task.jsonl");
        let logger = RawLogWriter::new(path.clone());

        logger.record(
            LogDirection::Out,
            json!({
                "type": "control_request",
                "request_id": "init-1",
                "request": { "subtype": "initialize" }
            }),
        );
        logger.record(
            LogDirection::In,
            json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": "init-1",
                    "response": {
                        "account": {
                            "apiKeySource": "ANTHROPIC_API_KEY",
                            "tokenSource": "ANTHROPIC_AUTH_TOKEN",
                            "api_key": "sk-ant-super-secret-value",
                            "ANTHROPIC_AUTH_TOKEN": "tok-super-secret-value"
                        }
                    }
                }
            }),
        );
        logger.shutdown().await;

        let content = fs::read_to_string(&path).unwrap();
        assert!(!content.contains("sk-ant-super-secret-value"));
        assert!(!content.contains("tok-super-secret-value"));
        let lines: Vec<Value> = content
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["dir"], "out");
        assert_eq!(lines[1]["dir"], "in");
        let account = &lines[1]["msg"]["response"]["response"]["account"];
        assert_eq!(account["apiKeySource"], "ANTHROPIC_API_KEY");
        assert_eq!(account["tokenSource"], "ANTHROPIC_AUTH_TOKEN");
        assert_eq!(account["api_key"], "[REDACTED]");
        assert_eq!(account["ANTHROPIC_AUTH_TOKEN"], "[REDACTED]");
    }
}
