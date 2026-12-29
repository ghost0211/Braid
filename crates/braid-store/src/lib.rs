//! Async repositories for Braid's local SQLite database.

mod analytics;
mod bots;
mod comparisons;
mod custom_acp;
mod db;
mod events;
pub mod paths;
mod schedules;
mod search;
mod settings;
mod ssh_hosts;
mod subscriptions;
mod tasks;
mod turns;
mod usage_cycles;
mod voice;
mod workspaces;

use std::path::Path;

use braid_protocol::SearchHit;

use rusqlite::{Row, types::Type};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::Value;

pub use analytics::{
    Analytics, ExternalOpenCodeRecord, StoredQualityCheckCall, StoredQualityComparison,
    StoredQualitySnapshot, StoredQualityTask, StoredQualityTurn, StoredTurnUsage,
    StoredUsageSnapshot, default_user_home_dir, read_opencode_db_readonly,
};
pub use bots::{
    AppendBotAuditInput, BotAuditQuery, BotCancelTarget, BotClock, BotStepRuntimeMeta, Bots,
    CancelRunOutcome, ConfirmPlanInput, ConfirmPlanOutcome, CreateBotRunInput, CreateBotRunOutcome,
    FinalizeRunInput, MS_PER_UTC_DAY, ManualBotClock, MarkRunInterruptedInput,
    MarkRunReconcilingInput, MarkStepRunningInput, PreallocatedStepIds, RecordPlanDraftInput,
    SetStepWaitingInput, SettleStepInput, SettleStepOutcome, StepLaunchClaim, StepWaitingState,
    StopAllPlan, StopAllRunPlan, UpdateMemoryRevisionInput, next_utc_midnight_ms, utc_day_from_ms,
};
pub use comparisons::Comparisons;
pub use custom_acp::CustomAcpProviders;
use db::Database;
pub use events::{EventInput, Events};
pub use paths::DataPaths;
pub use schedules::Schedules;
pub use settings::{ProviderConfigs, SettingsRepository};
pub use ssh_hosts::SshHosts;
pub use subscriptions::UsageSubscriptions;
pub use tasks::{TaskRuntimePatch, Tasks};
pub use turns::{Turn, Turns};
pub use usage_cycles::UsageCycles;
pub use voice::VoiceConfigRepo;
pub use workspaces::Workspaces;

/// A persistence failure.
#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("could not locate the application data directory")]
    DataDirectoryUnavailable,
    #[error("BRAID_DATA_DIR is empty")]
    EmptyDataDirectory,
    #[error("store I/O failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("SQLite operation failed: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("store JSON conversion failed: {0}")]
    Json(#[from] serde_json::Error),
    #[error("expected {0} in store JSON")]
    JsonShape(&'static str),
    #[error("SQLite returned journal mode {0} when enabling WAL")]
    WalUnavailable(String),
    #[error("database schema version {current} exceeds supported version {supported}")]
    FutureSchema { current: u32, supported: u32 },
    #[error("the database worker has stopped")]
    WorkerClosed,
    #[error("{entity} {id} does not exist")]
    NotFound { entity: &'static str, id: String },
    #[error("a newly inserted task must have last_event_seq = 0")]
    InvalidInitialSequence,
    #[error("event sequence for task {0} exceeds the maximum JavaScript-safe integer")]
    SequenceExhausted(String),
    #[error("{0}")]
    InvalidInput(String),
    /// Structured domain conflict from Bot transactional persistence (never carries raw prompts/memory).
    #[error("{message}")]
    BotConflict {
        reason: braid_protocol::BotReasonCode,
        message: String,
    },
}

impl StoreError {
    /// Returns the structured [`braid_protocol::BotReasonCode`] when this error is a [`StoreError::BotConflict`].
    pub fn bot_reason(&self) -> Option<braid_protocol::BotReasonCode> {
        match self {
            Self::BotConflict { reason, .. } => Some(*reason),
            _ => None,
        }
    }

    /// Returns `true` when this error is a transient SQLite lock/busy error safe to retry.
    pub fn is_retryable(&self) -> bool {
        matches!(
            self,
            Self::Sqlite(rusqlite::Error::SqliteFailure(err, _))
                if matches!(
                    err.code,
                    rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked
                )
        )
    }
}

/// Result returned by store operations.
pub type Result<T> = std::result::Result<T, StoreError>;

/// A shareable handle to the database worker and its repositories.
#[derive(Clone)]
pub struct Store {
    paths: DataPaths,
    db: Database,
}

impl Store {
    /// Opens and migrates `braid.db` in the resolved application data directory.
    pub async fn open() -> Result<Self> {
        Self::open_with_paths(DataPaths::resolve()?).await
    }

    /// Opens and migrates `braid.db` in an explicit directory.
    pub async fn open_in(data_dir: impl AsRef<Path>) -> Result<Self> {
        Self::open_with_paths(DataPaths::from_dir(data_dir.as_ref())).await
    }

    async fn open_with_paths(paths: DataPaths) -> Result<Self> {
        let db = Database::open(paths.clone()).await?;
        Ok(Self { paths, db })
    }

    /// Returns paths for this store's database and application data.
    pub fn paths(&self) -> &DataPaths {
        &self.paths
    }

    /// Accesses persisted workspaces.
    pub fn workspaces(&self) -> Workspaces<'_> {
        Workspaces(&self.db)
    }

    /// Accesses persisted SSH host settings.
    pub fn ssh_hosts(&self) -> SshHosts<'_> {
        SshHosts(&self.db)
    }

    /// Accesses persisted tasks.
    pub fn tasks(&self) -> Tasks<'_> {
        Tasks(&self.db)
    }

    /// Accesses persisted turns.
    pub fn turns(&self) -> Turns<'_> {
        Turns(&self.db)
    }

    /// Accesses the append-only task event log.
    pub fn events(&self) -> Events<'_> {
        Events(&self.db)
    }

    /// Searches task titles, user prompts and agent messages in the local database.
    pub async fn search(
        &self,
        query: &str,
        workspace_id: Option<&str>,
        limit: Option<u32>,
    ) -> Result<Vec<SearchHit>> {
        search::find(&self.db, query, workspace_id, limit).await
    }

    /// Accesses application-wide settings.
    pub fn settings(&self) -> SettingsRepository<'_> {
        SettingsRepository(&self.db)
    }

    /// Accesses provider-specific JSON settings.
    pub fn provider_configs(&self) -> ProviderConfigs<'_> {
        ProviderConfigs(&self.db)
    }

    /// Accesses persisted scheduled tasks and execution runs.
    pub fn schedules(&self) -> Schedules<'_> {
        Schedules(&self.db)
    }

    /// Accesses persisted multi-agent comparisons.
    pub fn comparisons(&self) -> Comparisons<'_> {
        Comparisons(&self.db)
    }

    /// Accesses user-configured ACP providers.
    pub fn custom_acp_providers(&self) -> CustomAcpProviders<'_> {
        CustomAcpProviders(&self.db)
    }

    /// Accesses read-only usage analytics queries.
    pub fn analytics(&self) -> Analytics<'_> {
        Analytics(&self.db)
    }

    /// Accesses user-configured subscription billing plans.
    pub fn usage_subscriptions(&self) -> UsageSubscriptions<'_> {
        UsageSubscriptions(&self.db)
    }

    /// Accesses subscription quota-cycle records.
    pub fn usage_cycles(&self) -> UsageCycles<'_> {
        UsageCycles(&self.db)
    }

    /// Accesses persisted voice input settings.
    pub fn voice_config(&self) -> VoiceConfigRepo<'_> {
        VoiceConfigRepo(&self.db)
    }

    /// Accesses transactional Bot profiles, runs, atomic step reservations, daily quotas, and audit logs.
    pub fn bots(&self) -> Bots<'_> {
        Bots::new(&self.db)
    }
}

fn require_row(changed: usize, entity: &'static str, id: String) -> Result<()> {
    if changed == 0 {
        return Err(StoreError::NotFound { entity, id });
    }
    Ok(())
}

fn json_column<T: DeserializeOwned>(row: &Row<'_>, column: &str) -> rusqlite::Result<T> {
    let text: String = row.get(column)?;
    from_json_column(row, column, serde_json::from_str(&text))
}

fn optional_json_column<T: DeserializeOwned>(
    row: &Row<'_>,
    column: &str,
) -> rusqlite::Result<Option<T>> {
    let text: Option<String> = row.get(column)?;
    text.map(|text| from_json_column(row, column, serde_json::from_str(&text)))
        .transpose()
}

fn enum_text(value: &impl Serialize) -> Result<String> {
    match serde_json::to_value(value)? {
        Value::String(text) => Ok(text),
        _ => Err(StoreError::JsonShape("an enum string")),
    }
}

fn enum_column<T: DeserializeOwned>(row: &Row<'_>, column: &str) -> rusqlite::Result<T> {
    let text = Value::String(row.get(column)?);
    from_json_column(row, column, serde_json::from_value(text))
}

fn optional_enum_column<T: DeserializeOwned>(
    row: &Row<'_>,
    column: &str,
) -> rusqlite::Result<Option<T>> {
    let text: Option<String> = row.get(column)?;
    text.map(|text| from_json_column(row, column, serde_json::from_value(Value::String(text))))
        .transpose()
}

fn from_json_column<T>(
    row: &Row<'_>,
    column: &str,
    value: serde_json::Result<T>,
) -> rusqlite::Result<T> {
    let index = row.as_ref().column_index(column)?;
    value.map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(index, Type::Text, Box::new(error))
    })
}

#[cfg(test)]
mod tests;
