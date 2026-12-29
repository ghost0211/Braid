use std::{fs, thread, time::Duration};

use rusqlite::{Connection, TransactionBehavior};
use tokio::sync::{mpsc, oneshot};

use crate::{DataPaths, Result, StoreError};

const BUSY_TIMEOUT: Duration = Duration::from_secs(30);
const MIGRATIONS: &[(u32, &str)] = &[
    (1, include_str!("../migrations/0001_init.sql")),
    (2, include_str!("../migrations/0002_task_indexes.sql")),
    (3, include_str!("../migrations/0003_search_fts.sql")),
    (4, include_str!("../migrations/0004_ssh_workspaces.sql")),
    (
        5,
        include_str!("../migrations/0005_workspace_pinned_archived.sql"),
    ),
    (6, include_str!("../migrations/0006_scheduled_tasks.sql")),
    (7, include_str!("../migrations/0007_task_parent.sql")),
    (8, include_str!("../migrations/0008_comparisons.sql")),
    (9, include_str!("../migrations/0009_bots.sql")),
];

type Job = Box<dyn FnOnce(&mut Connection) + Send>;

#[derive(Clone)]
pub(crate) struct Database {
    jobs: mpsc::Sender<Job>,
}

impl Database {
    pub(crate) async fn open(paths: DataPaths) -> Result<Self> {
        let (jobs, mut receiver) = mpsc::channel::<Job>(128);
        let (ready, opened) = oneshot::channel();
        thread::Builder::new()
            .name("braid-store".into())
            .spawn(move || {
                let mut connection = match open_connection(&paths) {
                    Ok(connection) => connection,
                    Err(error) => {
                        let _ = ready.send(Err(error));
                        return;
                    }
                };
                if ready.send(Ok(())).is_ok() {
                    while let Some(job) = receiver.blocking_recv() {
                        job(&mut connection);
                    }
                }
            })?;
        opened.await.map_err(|_| StoreError::WorkerClosed)??;
        Ok(Self { jobs })
    }

    pub(crate) async fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut Connection) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let (reply, result) = oneshot::channel();
        self.jobs
            .send(Box::new(move |connection| {
                let _ = reply.send(operation(connection));
            }))
            .await
            .map_err(|_| StoreError::WorkerClosed)?;
        result.await.map_err(|_| StoreError::WorkerClosed)?
    }
}

fn open_connection(paths: &DataPaths) -> Result<Connection> {
    fs::create_dir_all(paths.data_dir())?;
    let mut connection = Connection::open(paths.database())?;
    connection.busy_timeout(BUSY_TIMEOUT)?;
    // Rebuilding the referenced workspaces table requires enforcement to be
    // suspended until the migration has checked all foreign keys.
    connection.pragma_update(None, "foreign_keys", false)?;
    migrate(&mut connection)?;
    connection.pragma_update(None, "foreign_keys", true)?;
    let mode: String = connection.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(StoreError::WalUnavailable(mode));
    }
    connection.pragma_update(None, "synchronous", "FULL")?;
    Ok(connection)
}

fn migrate(connection: &mut Connection) -> Result<()> {
    // Lock before reading the version so simultaneous opens cannot apply a migration twice.
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let current: u32 = transaction.pragma_query_value(None, "user_version", |row| row.get(0))?;
    let supported = MIGRATIONS.last().map_or(0, |&(version, _)| version);
    if current > supported {
        return Err(StoreError::FutureSchema { current, supported });
    }
    for &(version, sql) in MIGRATIONS {
        if version > current {
            transaction.execute_batch(sql)?;
            if version == 3 {
                crate::search::backfill(&transaction)?;
            }
            transaction.pragma_update(None, "user_version", version)?;
        }
    }
    if current < supported {
        let invalid: bool = transaction.query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_foreign_key_check)",
            [],
            |row| row.get(0),
        )?;
        if invalid {
            return Err(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY),
                Some("Foreign key check failed after migration".into()),
            )
            .into());
        }
    }
    transaction.commit()?;
    Ok(())
}

#[cfg(test)]
pub(crate) fn open_version_one(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(path)?;
    connection.execute_batch(MIGRATIONS[0].1)?;
    connection.pragma_update(None, "user_version", 1)?;
    Ok(connection)
}

#[cfg(test)]
pub(crate) fn open_version_four(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(path)?;
    for &(version, sql) in &MIGRATIONS[..4] {
        connection.execute_batch(sql)?;
        connection.pragma_update(None, "user_version", version)?;
    }
    Ok(connection)
}

#[cfg(test)]
pub(crate) fn open_version_five(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open(path)?;
    for &(version, sql) in &MIGRATIONS[..5] {
        connection.execute_batch(sql)?;
        connection.pragma_update(None, "user_version", version)?;
    }
    Ok(connection)
}

#[cfg(test)]
pub(crate) fn open_version_six(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let connection = open_version_five(path)?;
    connection.execute_batch(MIGRATIONS[5].1)?;
    connection.pragma_update(None, "user_version", 6)?;
    Ok(connection)
}

#[cfg(test)]
pub(crate) fn open_version_seven(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let connection = open_version_six(path)?;
    connection.execute_batch(MIGRATIONS[6].1)?;
    connection.pragma_update(None, "user_version", 7)?;
    Ok(connection)
}

#[cfg(test)]
pub(crate) fn open_version_eight(path: &std::path::Path) -> rusqlite::Result<Connection> {
    let connection = open_version_seven(path)?;
    connection.execute_batch(MIGRATIONS[7].1)?;
    connection.pragma_update(None, "user_version", 8)?;
    Ok(connection)
}
