//! Provider and session interfaces used by all agent adapters.

use std::path::{Path, PathBuf};

use async_trait::async_trait;
use braid_protocol::{
    ApprovalPolicy, ContentBlock, Effort, ExternalSessionInfo, ModelInfo, ProviderId, ProviderInfo,
    ProviderInventory, ProviderUsage, QuestionAnswer, SlashCommand, TaskEvent, TaskId, TurnId,
};
use tokio::sync::mpsc::UnboundedSender;

use crate::error::{BraidError, Result};

/// Agent adapter responsible for discovery and starting or restoring sessions.
#[async_trait]
pub trait Provider: Send + Sync {
    /// Returns the adapter's stable identifier.
    fn id(&self) -> ProviderId;
    /// Returns the adapter's user-facing name.
    fn display_name(&self) -> &str;
    /// Checks installation, version, login status, and capabilities.
    async fn probe(&self) -> ProviderInfo;
    /// Lists the adapter's available models.
    async fn list_models(&self) -> Result<Vec<ModelInfo>>;
    /// Lists available models bypassing any provider-internal TTL cache.
    async fn list_models_fresh(&self) -> Result<Vec<ModelInfo>> {
        self.list_models().await
    }
    /// Lists slash commands supported by this adapter, optionally scoped to `cwd`.
    async fn list_commands(&self, _cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
        Ok(Vec::new())
    }
    /// Returns a read-only capability inventory (skills, MCP servers, slash commands)
    /// for this adapter, optionally scoped to `cwd`.
    ///
    /// Defaults to classifying [`Provider::list_commands`] into skills/commands and
    /// honestly setting `supports_mcp_inspection = false`.
    async fn inventory(&self, cwd: Option<&Path>) -> Result<ProviderInventory> {
        let commands = self.list_commands(cwd).await?;
        Ok(crate::inventory::build_fallback_inventory(
            self.id(),
            commands,
            crate::support::now_ms(),
        ))
    }
    /// Whether this adapter supports importing sessions from the local machine.
    fn supports_external_sessions(&self) -> bool {
        false
    }
    /// Lists local sessions, optionally matching a project directory.
    async fn list_external_sessions(
        &self,
        _cwd: Option<&Path>,
    ) -> Result<Vec<ExternalSessionInfo>> {
        Ok(Vec::new())
    }
    /// Reads an existing session without starting a new turn.
    async fn load_external_history(
        &self,
        _provider_session_id: &str,
        _cwd: &Path,
    ) -> Result<ExternalHistory> {
        Err(BraidError::not_implemented("external history"))
    }
    /// Fetches current usage when the provider exposes it.
    async fn usage(&self) -> Result<Option<ProviderUsage>>;

    /// Runs the CLI's self-update command and returns a summary of its output.
    async fn update_cli(&self) -> Result<Option<String>> {
        Err(BraidError::not_implemented("provider update"))
    }

    /// Releases pooled processes after the core has closed the provider's idle sessions.
    async fn drain_for_update(&self) {}

    /// Returns a non-secret label describing the active authentication source
    /// (e.g. `"ChatGPT · Plus"`, `"Claude 订阅"`, `"第三方兼容网关"`), derived solely
    /// from the latest probe metadata without ever reading credential files.
    fn auth_source(&self) -> Option<String> {
        None
    }

    /// Runs the CLI's official logout flow (optionally targeting a sub-provider such as Pi's
    /// `<provider>` slug) without touching credential files directly.
    async fn logout_cli(&self, _target: Option<&str>) -> Result<Option<String>> {
        Err(BraidError::not_implemented("provider logout"))
    }

    /// Reverts immediately before a zero-based turn when native history aligns with local turns.
    async fn revert_thread_to_turn_index(
        &self,
        _spec: &SessionSpec,
        _provider_session_id: &str,
        _turn_index: usize,
        _local_turn_count: usize,
    ) -> Result<bool> {
        Ok(false)
    }

    /// Forks the latest native session state, when the provider supports it.
    async fn fork_session(
        &self,
        _spec: &SessionSpec,
        _provider_session_id: &str,
    ) -> Result<Option<String>> {
        Ok(None)
    }
    /// Starts an isolated session that reports events through the sink.
    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>>;
    /// Restores a provider session and connects it to the sink.
    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>>;
}

/// Active or restored agent session.
#[async_trait]
pub trait ProviderSession: Send + Sync {
    /// Returns the provider's identifier for restoring this session.
    fn provider_session_id(&self) -> &str;
    /// Queues a prompt and returns while turn progress is sent through the sink.
    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()>;
    /// Returns `false` if this session is certain it has no in-flight turn
    /// (so cancelling cannot be expected to emit an asynchronous `TurnCompleted` event).
    fn has_active_turn(&self) -> bool {
        true
    }
    /// Returns the active Braid turn eligible for native steering, if any.
    fn steering_turn(&self) -> Option<TurnId> {
        None
    }
    /// Adds user input to the exact turn without starting a new one.
    async fn steer(&self, _turn_id: &str, _text: &str) -> Result<()> {
        Err(BraidError::not_implemented("steer"))
    }
    /// Requests cancellation of the current turn.
    async fn cancel(&self) -> Result<()>;
    /// Selects the model for this session.
    async fn set_model(&self, model: &str) -> Result<()>;
    /// Selects the mode for this session.
    async fn set_mode(&self, mode: &str) -> Result<()>;
    /// Selects the reasoning effort for this session (`None` resets to model default).
    async fn set_effort(&self, _effort: Option<Effort>) -> Result<()> {
        Ok(())
    }
    /// Replies to a pending provider permission request.
    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()>;
    /// Replies to a pending interactive questionnaire request (`BlockingRpc` mode).
    async fn respond_question(
        &self,
        _request_id: &str,
        _answers: Vec<QuestionAnswer>,
        _dismissed: bool,
    ) -> Result<()> {
        Err(BraidError::not_implemented("respond_question"))
    }
    /// Asks an isolated question about the last settled state without starting a turn.
    async fn side_question(&self, _question: &str) -> Result<String> {
        Err(BraidError::not_implemented("side question"))
    }
    /// Stops the provider session and releases its resources.
    async fn shutdown(&self) -> Result<()>;
}

/// Replayed transcript and metadata returned by a local provider.
#[derive(Debug, Default)]
pub struct ExternalHistory {
    pub model: Option<String>,
    pub cwd: Option<String>,
    pub title: Option<String>,
    pub events: Vec<(Option<TurnId>, TaskEvent)>,
}

/// Compares native session directories, including Windows separator and casing variants.
pub fn external_cwd_matches(left: &str, right: &str) -> bool {
    fn windows_key(value: &str) -> String {
        let path = value.replace('\\', "/").to_lowercase();
        if let Some(unc) = path.strip_prefix("//?/unc/") {
            return format!("//{}", unc.trim_end_matches('/'));
        }
        path.strip_prefix("//?/")
            .unwrap_or(&path)
            .trim_end_matches('/')
            .to_owned()
    }
    let windows_path =
        |path: &str| path.as_bytes().get(1) == Some(&b':') || path.starts_with(r"\\");
    if cfg!(windows) || windows_path(left) || windows_path(right) {
        windows_key(left) == windows_key(right)
    } else {
        Path::new(left) == Path::new(right)
    }
}

/// Launch parameters for a task's provider session.
pub struct SessionSpec {
    pub task_id: TaskId,
    pub cwd: PathBuf,
    /// Additional directories attached to the task's workspace (same host as `cwd`).
    pub additional_dirs: Vec<PathBuf>,
    pub model: Option<String>,
    pub mode: Option<String>,
    pub effort: Option<Effort>,
    pub approval_policy: ApprovalPolicy,
    pub extra_args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub raw_log_path: PathBuf,
}

/// An event waiting for the core to assign its sequence and timestamp.
#[derive(Debug)]
pub struct SinkMessage {
    pub task_id: TaskId,
    pub turn_id: Option<TurnId>,
    pub event: TaskEvent,
}

/// Lets an adapter enqueue events for one task.
#[derive(Clone)]
pub struct EventSink {
    task_id: TaskId,
    sender: UnboundedSender<SinkMessage>,
}

impl EventSink {
    /// Binds a sender to the task whose adapter will use it.
    pub fn new(task_id: TaskId, sender: UnboundedSender<SinkMessage>) -> Self {
        Self { task_id, sender }
    }

    /// Enqueues an event. Events emitted after the receiver shuts down are dropped.
    pub fn emit(&self, turn_id: Option<TurnId>, event: TaskEvent) {
        let _ = self.sender.send(SinkMessage {
            task_id: self.task_id.clone(),
            turn_id,
            event,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::mpsc;

    #[test]
    fn sink_routes_session_and_turn_events_with_the_bound_task() {
        let (sender, mut receiver) = mpsc::unbounded_channel();
        let sink = EventSink::new("task".into(), sender);
        let event = TaskEvent::MessageDone {
            item_id: "item".into(),
        };

        sink.emit(None, event.clone());
        sink.clone().emit(Some("turn".into()), event.clone());

        for expected_turn in [None, Some("turn".into())] {
            let message = receiver.try_recv().unwrap();
            assert_eq!(message.task_id, "task");
            assert_eq!(message.turn_id, expected_turn);
            assert_eq!(message.event, event);
        }

        drop(receiver);
        sink.emit(None, event);
    }
}
