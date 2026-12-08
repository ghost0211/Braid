//! Provisional context occupancy from the local OpenCode message store.

use std::path::{Path, PathBuf};
use std::time::Duration;

use braid_protocol::TokenUsage;
use rusqlite::{Connection, OpenFlags, params};

pub(crate) fn database_path(env: &[(String, String)]) -> Option<PathBuf> {
    let value = |key: &str| {
        env.iter()
            .rev()
            .find(|(name, _)| name == key)
            .map(|(_, value)| PathBuf::from(value))
            .or_else(|| std::env::var_os(key).map(PathBuf::from))
            .filter(|path| path.is_absolute())
    };
    let root = value("XDG_DATA_HOME").or_else(|| {
        let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        value(home)
            .or_else(|| directories::BaseDirs::new().map(|dirs| dirs.home_dir().to_owned()))
            .map(|home| home.join(".local").join("share"))
    })?;
    Some(root.join("opencode").join("opencode.db"))
}

/// Retrieves only the latest completed assistant step's token fields. The connection
/// is opened read-only, never creates a database, and yields on lock contention.
pub(crate) fn latest_tokens(
    path: &Path,
    session_id: &str,
    since_ms: i64,
) -> Option<(u64, TokenUsage)> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    db.busy_timeout(Duration::from_millis(75)).ok()?;
    db.query_row(
        "SELECT json_extract(data, '$.tokens.input'),
                coalesce(json_extract(data, '$.tokens.output'), 0),
                coalesce(json_extract(data, '$.tokens.cache.read'), 0),
                coalesce(json_extract(data, '$.tokens.cache.write'), 0),
                json_extract(data, '$.tokens.reasoning')
         FROM message
         WHERE session_id = ?1 AND time_created >= ?2
           AND json_extract(data, '$.role') = 'assistant'
           AND json_type(data, '$.tokens.input') = 'integer'
           AND json_extract(data, '$.time.completed') IS NOT NULL
         ORDER BY time_created DESC, id DESC LIMIT 1",
        params![session_id, since_ms],
        |row| {
            let input: u64 = row.get(0)?;
            let cache_read: u64 = row.get(2)?;
            let cache_write: u64 = row.get(3)?;
            let used = input.saturating_add(cache_read).saturating_add(cache_write);
            Ok((
                used,
                TokenUsage {
                    input: used,
                    output: row.get(1)?,
                    cached: Some(cache_read),
                    reasoning: row.get(4)?,
                },
            ))
        },
    )
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_latest_completed_step_from_wal_for_only_the_current_turn() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("opencode.db");
        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch(
                "PRAGMA journal_mode = WAL;
             CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT);",
            )
            .unwrap();
        let add = |id: &str, session: &str, time: i64, data: &str| {
            writer
                .execute(
                    "INSERT INTO message VALUES (?1, ?2, ?3, ?4)",
                    params![id, session, time, data],
                )
                .unwrap();
        };
        let completed = r#"{"role":"assistant","time":{"completed":123},"tokens":{"input":50,"output":6,"reasoning":2,"cache":{"read":30,"write":10}}}"#;
        add("old", "local", 10, completed);
        add("unrelated", "other", 301, completed);
        assert_eq!(latest_tokens(&path, "local", 100), None);
        add("current", "local", 121, completed);
        add(
            "unfinished",
            "local",
            140,
            r#"{"role":"assistant","tokens":{"input":99}}"#,
        );
        let before = std::fs::read(&path).unwrap();
        let wal = path.with_file_name("opencode.db-wal");
        let before_wal = std::fs::read(&wal).unwrap();
        assert_eq!(
            latest_tokens(&path, "local", 100),
            Some((
                90,
                TokenUsage {
                    input: 90,
                    output: 6,
                    cached: Some(30),
                    reasoning: Some(2),
                }
            ))
        );
        assert_eq!(std::fs::read(path).unwrap(), before);
        assert_eq!(std::fs::read(wal).unwrap(), before_wal);
        let missing = tmp.path().join("missing.db");
        assert_eq!(latest_tokens(&missing, "local", 100), None);
        assert!(!missing.exists());
    }
}
