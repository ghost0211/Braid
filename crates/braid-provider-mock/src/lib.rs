//! Fixture-backed mock [`Provider`] and [`ProviderSession`] for offline development and tests.

pub mod fixture;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, ExternalHistory, Provider, ProviderSession, SessionSpec};
use braid_protocol::{
    ContentBlock, Effort, ExternalSessionInfo, ModeInfo, ModelInfo, PermissionOption,
    ProviderCapabilities, ProviderId, ProviderInfo, ProviderStatus, ProviderUsage, QuestionAnswer,
    QuestionItem, QuestionOption, QuestionReplyMode, SlashCommand, StopReason, TaskEvent, TurnId,
    UsageItem,
};
use parking_lot::Mutex;
use tokio::sync::{oneshot, watch};
use tokio::task::JoinHandle;
use tracing::{debug, warn};
use ulid::Ulid;

use crate::fixture::{
    FixtureStep, condition_matches, default_fixtures_dir, load_scenario, resolve_scenario_name,
};

/// Stable provider identifier for the mock adapter.
pub const PROVIDER_ID: &str = "mock";
/// Environment variable controlling playback speed multiplier (default `1.0`).
pub const SPEED_ENV_VAR: &str = "BRAID_MOCK_SPEED";

/// Mock implementation of [`Provider`] that replays `fixtures/sessions/*.jsonl`.
#[derive(Debug, Clone)]
pub struct MockProvider {
    fixtures_dir: PathBuf,
    speed: f64,
}

impl Default for MockProvider {
    fn default() -> Self {
        Self::new()
    }
}

impl MockProvider {
    /// Creates a mock provider reading scenarios from the workspace `fixtures/sessions`
    /// directory and playback speed from `BRAID_MOCK_SPEED` (default `1.0`).
    pub fn new() -> Self {
        Self {
            fixtures_dir: default_fixtures_dir(),
            speed: read_speed_from_env(),
        }
    }

    /// Creates a mock provider backed by a custom fixture directory.
    pub fn with_fixtures_dir(fixtures_dir: impl Into<PathBuf>) -> Self {
        Self {
            fixtures_dir: fixtures_dir.into(),
            speed: read_speed_from_env(),
        }
    }

    /// Overrides the playback speed multiplier (`> 0.0`). Invalid values fall back to `1.0`.
    pub fn with_speed(mut self, speed: f64) -> Self {
        self.speed = sanitize_speed(speed);
        self
    }

    /// Returns the configured fixtures directory.
    pub fn fixtures_dir(&self) -> &Path {
        &self.fixtures_dir
    }

    /// Returns the active playback speed multiplier.
    pub fn speed(&self) -> f64 {
        self.speed
    }

    fn spawn_session(
        &self,
        spec: SessionSpec,
        provider_session_id: String,
        sink: EventSink,
    ) -> Box<dyn ProviderSession> {
        let models = default_models();
        let modes = default_modes();
        let current_model = spec
            .model
            .clone()
            .or_else(|| models.first().map(|m| m.id.clone()));
        let current_mode = spec
            .mode
            .clone()
            .or_else(|| modes.first().map(|m| m.id.clone()));

        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: provider_session_id.clone(),
                models,
                modes,
                current_model: current_model.clone(),
                current_mode: current_mode.clone(),
            },
        );
        sink.emit(
            None,
            TaskEvent::CommandsAvailable {
                commands: default_commands(),
            },
        );

        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let state = Arc::new(Mutex::new(SessionState {
            current_model: current_model.unwrap_or_else(|| "mock-fast".to_string()),
            current_mode: current_mode.unwrap_or_else(|| "default".to_string()),
            rotation_index: 0,
            turn_counter: 0,
            crashed: None,
            shutdown: false,
            used_item_ids: HashSet::new(),
            active_turn: None,
        }));

        Box::new(MockProviderSession {
            provider_session_id,
            fixtures_dir: self.fixtures_dir.clone(),
            speed: self.speed,
            sink,
            shutdown_tx,
            shutdown_rx,
            state,
        })
    }
}

#[async_trait]
impl Provider for MockProvider {
    fn id(&self) -> ProviderId {
        PROVIDER_ID.to_string()
    }

    fn display_name(&self) -> &str {
        "Mock Agent"
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id(),
            display_name: self.display_name().to_string(),
            status: ProviderStatus::Ready,
            version: Some("0.1.0-mock".to_string()),
            executable: Some("mock://in-process".to_string()),
            capabilities: ProviderCapabilities {
                load_session: true,
                set_model: true,
                set_mode: true,
                images: true,
                slash_commands: true,
                plan: true,
                usage: true,
            },
            status_detail: None,
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(default_models())
    }

    async fn update_cli(&self) -> Result<Option<String>> {
        Ok(Some("Mock CLI 已是最新版本。".into()))
    }

    fn auth_source(&self) -> Option<String> {
        Some("Mock 会话".into())
    }

    async fn logout_cli(&self, _target: Option<&str>) -> Result<Option<String>> {
        Ok(Some("Mock Agent 已退出登录。".into()))
    }

    async fn list_commands(&self, _cwd: Option<&Path>) -> Result<Vec<SlashCommand>> {
        Ok(default_commands())
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        Ok(Some(ProviderUsage {
            items: vec![UsageItem {
                label: "Mock Quota".to_string(),
                used_percent: Some(12.5),
                resets_at: Some(now_ms + 3_600_000),
                detail: Some("Offline fixture replay (no API quota consumed)".to_string()),
            }],
            fetched_at: now_ms,
        }))
    }

    fn supports_external_sessions(&self) -> bool {
        true
    }

    async fn list_external_sessions(&self, cwd: Option<&Path>) -> Result<Vec<ExternalSessionInfo>> {
        if cwd.is_some() {
            return Ok(Vec::new());
        }
        Ok([
            ("mock-native-1", "核对项目说明"),
            ("mock-native-2", "补充回归测试"),
        ]
        .into_iter()
        .map(|(id, title)| ExternalSessionInfo {
            provider: self.id(),
            provider_session_id: id.into(),
            title: title.into(),
            cwd: None,
            updated_at: None,
            model: None,
            already_imported_task_id: None,
            matched_workspace_id: None,
            source: Some("mock".into()),
        })
        .collect())
    }

    async fn load_external_history(&self, id: &str, _cwd: &Path) -> Result<ExternalHistory> {
        let session = self
            .list_external_sessions(None)
            .await?
            .into_iter()
            .find(|session| session.provider_session_id == id)
            .ok_or_else(|| BraidError::new(BraidError::NOT_FOUND, "Mock history not found"))?;
        let turn_id = Ulid::generate().to_string();
        let item_id = Ulid::generate().to_string();
        let events = [
            TaskEvent::TurnStarted {
                turn_id: turn_id.clone(),
                content: vec![ContentBlock::Text {
                    text: session.title.clone(),
                }],
            },
            TaskEvent::MessageDelta {
                item_id: item_id.clone(),
                text: "已完成离线示例。".into(),
            },
            TaskEvent::MessageDone { item_id },
            TaskEvent::TurnCompleted {
                turn_id: turn_id.clone(),
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 500,
            },
        ]
        .into_iter()
        .map(|event| (Some(turn_id.clone()), event))
        .collect();
        Ok(ExternalHistory {
            title: Some(session.title),
            events,
            ..Default::default()
        })
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        let session_id = format!("mock-session-{}", Ulid::generate());
        debug!(task_id = %spec.task_id, session_id = %session_id, "starting mock provider session");
        Ok(self.spawn_session(spec, session_id, sink))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        debug!(task_id = %spec.task_id, session_id = %provider_session_id, "resuming mock provider session");
        Ok(self.spawn_session(spec, provider_session_id.to_string(), sink))
    }
}

struct ActiveTurn {
    turn_id: TurnId,
    cancel_tx: watch::Sender<bool>,
    pending_permissions: HashMap<String, oneshot::Sender<String>>,
    early_permissions: HashMap<String, String>,
    pending_questions: HashMap<String, oneshot::Sender<(Vec<QuestionAnswer>, bool)>>,
    early_questions: HashMap<String, (Vec<QuestionAnswer>, bool)>,
    handle: Option<JoinHandle<()>>,
}

struct SessionState {
    current_model: String,
    current_mode: String,
    rotation_index: usize,
    turn_counter: usize,
    crashed: Option<i32>,
    shutdown: bool,
    used_item_ids: HashSet<String>,
    active_turn: Option<ActiveTurn>,
}

impl SessionState {
    fn ensure_alive(&self) -> Result<()> {
        if self.shutdown {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "Mock provider session has been shut down",
            ));
        }
        if let Some(code) = self.crashed {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("Mock provider process crashed with exit code {code}"),
            ));
        }
        Ok(())
    }
}

struct MockProviderSession {
    provider_session_id: String,
    fixtures_dir: PathBuf,
    speed: f64,
    sink: EventSink,
    shutdown_tx: watch::Sender<bool>,
    shutdown_rx: watch::Receiver<bool>,
    state: Arc<Mutex<SessionState>>,
}

#[async_trait]
impl ProviderSession for MockProviderSession {
    fn provider_session_id(&self) -> &str {
        &self.provider_session_id
    }

    async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
        let (scenario, turn_number, cancel_rx, prior_item_ids) = {
            let mut guard = self.state.lock();
            guard.ensure_alive()?;
            if guard.active_turn.is_some() {
                return Err(BraidError::new(
                    BraidError::CONFLICT,
                    "Another turn is already running in this mock session",
                ));
            }
            let scenario = resolve_scenario_name(&content, &mut guard.rotation_index)?;
            let is_builtin_question = matches!(
                scenario.as_str(),
                "questionnaire" | "questionnaire-blocking"
            );
            let steps = if is_builtin_question {
                Vec::new()
            } else {
                load_scenario(&self.fixtures_dir, &scenario)?
            };
            guard.turn_counter += 1;
            let turn_number = guard.turn_counter;
            let (cancel_tx, cancel_rx) = watch::channel(false);
            let prior_item_ids = guard.used_item_ids.clone();
            guard.active_turn = Some(ActiveTurn {
                turn_id: turn_id.clone(),
                cancel_tx,
                pending_permissions: HashMap::new(),
                early_permissions: HashMap::new(),
                pending_questions: HashMap::new(),
                early_questions: HashMap::new(),
                handle: None,
            });
            ((scenario, steps), turn_number, cancel_rx, prior_item_ids)
        };

        let (scenario_name, steps) = scenario;
        debug!(
            session_id = %self.provider_session_id,
            turn_id = %turn_id,
            scenario = %scenario_name,
            step_count = steps.len(),
            "starting mock fixture replay"
        );

        let state = Arc::clone(&self.state);
        let sink = self.sink.clone();
        let shutdown_rx = self.shutdown_rx.clone();
        let speed = self.speed;
        let turn_id_for_task = turn_id.clone();

        let handle =
            if scenario_name == "questionnaire" || scenario_name == "questionnaire-blocking" {
                let blocking = scenario_name == "questionnaire-blocking";
                tokio::spawn(async move {
                    run_builtin_questionnaire_turn(
                        state,
                        sink,
                        turn_id_for_task,
                        turn_number,
                        content,
                        blocking,
                        cancel_rx,
                        shutdown_rx,
                    )
                    .await;
                })
            } else {
                tokio::spawn(async move {
                    run_fixture_turn(
                        state,
                        sink,
                        turn_id_for_task,
                        turn_number,
                        content,
                        steps,
                        speed,
                        cancel_rx,
                        shutdown_rx,
                        prior_item_ids,
                    )
                    .await;
                })
            };

        let mut guard = self.state.lock();
        if let Some(active) = guard.active_turn.as_mut()
            && active.turn_id == turn_id
        {
            active.handle = Some(handle);
        }

        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        let guard = self.state.lock();
        guard.ensure_alive()?;
        if let Some(active) = guard.active_turn.as_ref() {
            let _ = active.cancel_tx.send(true);
        }
        Ok(())
    }

    async fn set_model(&self, model: &str) -> Result<()> {
        {
            let mut guard = self.state.lock();
            guard.ensure_alive()?;
            guard.current_model = model.to_string();
        }
        self.sink.emit(
            None,
            TaskEvent::ModelChanged {
                model: model.to_string(),
            },
        );
        Ok(())
    }

    async fn set_mode(&self, mode: &str) -> Result<()> {
        {
            let mut guard = self.state.lock();
            guard.ensure_alive()?;
            guard.current_mode = mode.to_string();
        }
        self.sink.emit(
            None,
            TaskEvent::ModeChanged {
                mode: mode.to_string(),
            },
        );
        Ok(())
    }

    async fn respond_permission(&self, request_id: &str, option_id: &str) -> Result<()> {
        let sender = {
            let mut guard = self.state.lock();
            guard.ensure_alive()?;
            let active = guard.active_turn.as_mut().ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("No active turn waiting for permission '{request_id}'"),
                )
            })?;
            if let Some(tx) = active.pending_permissions.remove(request_id) {
                Some(tx)
            } else {
                active
                    .early_permissions
                    .insert(request_id.to_string(), option_id.to_string());
                None
            }
        };

        if let Some(tx) = sender {
            let _ = tx.send(option_id.to_string());
        }
        Ok(())
    }

    async fn respond_question(
        &self,
        request_id: &str,
        answers: Vec<QuestionAnswer>,
        dismissed: bool,
    ) -> Result<()> {
        let send_payload = {
            let mut guard = self.state.lock();
            guard.ensure_alive()?;
            let active = guard.active_turn.as_mut().ok_or_else(|| {
                BraidError::new(
                    BraidError::NOT_FOUND,
                    format!("No active turn waiting for question '{request_id}'"),
                )
            })?;
            if let Some(tx) = active.pending_questions.remove(request_id) {
                Some((tx, answers, dismissed))
            } else {
                active
                    .early_questions
                    .insert(request_id.to_string(), (answers, dismissed));
                None
            }
        };

        if let Some((tx, answers, dismissed)) = send_payload {
            let _ = tx.send((answers, dismissed));
        }
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        let handle = {
            let mut guard = self.state.lock();
            guard.shutdown = true;
            let _ = self.shutdown_tx.send(true);
            guard
                .active_turn
                .take()
                .and_then(|mut active| active.handle.take())
        };
        if let Some(handle) = handle {
            handle.abort();
            let _ = handle.await;
        }
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_fixture_turn(
    state: Arc<Mutex<SessionState>>,
    sink: EventSink,
    turn_id: TurnId,
    turn_number: usize,
    caller_content: Vec<ContentBlock>,
    steps: Vec<FixtureStep>,
    speed: f64,
    mut cancel_rx: watch::Receiver<bool>,
    mut shutdown_rx: watch::Receiver<bool>,
    prior_item_ids: HashSet<String>,
) {
    let started_at = Instant::now();
    let mut decisions: HashMap<String, String> = HashMap::new();
    let mut request_options: HashMap<String, Vec<PermissionOption>> = HashMap::new();
    let mut item_id_map: HashMap<String, String> = HashMap::new();
    let mut emitted_item_ids: HashSet<String> = HashSet::new();

    for step in steps {
        if !condition_matches(step.condition(), &decisions, &request_options) {
            continue;
        }

        match step {
            FixtureStep::Event {
                delay_ms, event, ..
            } => {
                match wait_delay(delay_ms, speed, &mut cancel_rx, &mut shutdown_rx).await {
                    WaitOutcome::Proceed => {}
                    WaitOutcome::Cancelled => {
                        emit_cancelled(&sink, &turn_id, started_at);
                        finish_turn(&state, &turn_id, emitted_item_ids);
                        return;
                    }
                    WaitOutcome::Shutdown => {
                        finish_turn(&state, &turn_id, emitted_item_ids);
                        return;
                    }
                }

                if let TaskEvent::PermissionRequested {
                    request_id,
                    options,
                    ..
                } = &event
                {
                    request_options.insert(request_id.clone(), options.clone());
                }

                let rewritten = rewrite_event(
                    event,
                    &turn_id,
                    turn_number,
                    &caller_content,
                    &prior_item_ids,
                    &mut item_id_map,
                    &mut emitted_item_ids,
                );
                sink.emit(Some(turn_id.clone()), rewritten);
            }
            FixtureStep::AwaitCancelPoint { .. } => {
                tokio::task::yield_now().await;
                if *shutdown_rx.borrow() {
                    finish_turn(&state, &turn_id, emitted_item_ids);
                    return;
                }
                if *cancel_rx.borrow() {
                    emit_cancelled(&sink, &turn_id, started_at);
                    finish_turn(&state, &turn_id, emitted_item_ids);
                    return;
                }
            }
            FixtureStep::AwaitPermission { request_id, .. } => {
                let maybe_rx = {
                    let mut guard = state.lock();
                    if let Some(active) = guard.active_turn.as_mut()
                        && active.turn_id == turn_id
                    {
                        if let Some(option_id) = active.early_permissions.remove(&request_id) {
                            decisions.insert(request_id.clone(), option_id);
                            None
                        } else {
                            let (tx, rx) = oneshot::channel();
                            active.pending_permissions.insert(request_id.clone(), tx);
                            Some(rx)
                        }
                    } else {
                        return;
                    }
                };

                if let Some(rx) = maybe_rx {
                    match wait_permission(rx, &mut cancel_rx, &mut shutdown_rx).await {
                        PermissionWaitOutcome::Responded(option_id) => {
                            decisions.insert(request_id, option_id);
                        }
                        PermissionWaitOutcome::Cancelled => {
                            emit_cancelled(&sink, &turn_id, started_at);
                            finish_turn(&state, &turn_id, emitted_item_ids);
                            return;
                        }
                        PermissionWaitOutcome::Shutdown => {
                            finish_turn(&state, &turn_id, emitted_item_ids);
                            return;
                        }
                    }
                }
            }
            FixtureStep::Exit {
                delay_ms,
                exit_code,
                ..
            } => {
                match wait_delay(delay_ms, speed, &mut cancel_rx, &mut shutdown_rx).await {
                    WaitOutcome::Proceed => {}
                    WaitOutcome::Cancelled => {
                        emit_cancelled(&sink, &turn_id, started_at);
                        finish_turn(&state, &turn_id, emitted_item_ids);
                        return;
                    }
                    WaitOutcome::Shutdown => {
                        finish_turn(&state, &turn_id, emitted_item_ids);
                        return;
                    }
                }

                warn!(
                    turn_id = %turn_id,
                    exit_code,
                    "mock provider fixture triggered simulated process crash"
                );
                {
                    let mut guard = state.lock();
                    guard.crashed = Some(exit_code);
                    guard.used_item_ids.extend(emitted_item_ids);
                    if guard
                        .active_turn
                        .as_ref()
                        .is_some_and(|active| active.turn_id == turn_id)
                    {
                        guard.active_turn = None;
                    }
                }
                sink.emit(
                    Some(turn_id),
                    TaskEvent::Error {
                        message: format!(
                            "Mock provider process exited unexpectedly with code {exit_code}"
                        ),
                        recoverable: true,
                        raw: Some(format!("{{\"exit\":{exit_code}}}")),
                    },
                );
                return;
            }
        }
    }

    finish_turn(&state, &turn_id, emitted_item_ids);
}

enum WaitOutcome {
    Proceed,
    Cancelled,
    Shutdown,
}

enum PermissionWaitOutcome {
    Responded(String),
    Cancelled,
    Shutdown,
}

async fn wait_delay(
    delay_ms: u64,
    speed: f64,
    cancel_rx: &mut watch::Receiver<bool>,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> WaitOutcome {
    if *shutdown_rx.borrow() {
        return WaitOutcome::Shutdown;
    }
    if delay_ms == 0 {
        return WaitOutcome::Proceed;
    }
    if *cancel_rx.borrow() {
        return WaitOutcome::Cancelled;
    }

    let duration = scale_delay(delay_ms, speed);
    if duration.is_zero() {
        return WaitOutcome::Proceed;
    }

    tokio::select! {
        biased;
        res = shutdown_rx.changed() => {
            if res.is_err() || *shutdown_rx.borrow() {
                WaitOutcome::Shutdown
            } else {
                WaitOutcome::Proceed
            }
        }
        res = cancel_rx.changed() => {
            if res.is_ok() && *cancel_rx.borrow() {
                WaitOutcome::Cancelled
            } else {
                WaitOutcome::Proceed
            }
        }
        () = tokio::time::sleep(duration) => WaitOutcome::Proceed,
    }
}

async fn wait_permission(
    rx: oneshot::Receiver<String>,
    cancel_rx: &mut watch::Receiver<bool>,
    shutdown_rx: &mut watch::Receiver<bool>,
) -> PermissionWaitOutcome {
    if *shutdown_rx.borrow() {
        return PermissionWaitOutcome::Shutdown;
    }
    if *cancel_rx.borrow() {
        return PermissionWaitOutcome::Cancelled;
    }

    tokio::select! {
        biased;
        res = shutdown_rx.changed() => {
            if res.is_err() || *shutdown_rx.borrow() {
                PermissionWaitOutcome::Shutdown
            } else {
                PermissionWaitOutcome::Cancelled
            }
        }
        res = cancel_rx.changed() => {
            if res.is_ok() && *cancel_rx.borrow() {
                PermissionWaitOutcome::Cancelled
            } else {
                PermissionWaitOutcome::Shutdown
            }
        }
        res = rx => match res {
            Ok(option_id) => PermissionWaitOutcome::Responded(option_id),
            Err(_) => PermissionWaitOutcome::Shutdown,
        },
    }
}

fn emit_cancelled(sink: &EventSink, turn_id: &TurnId, started_at: Instant) {
    sink.emit(
        Some(turn_id.clone()),
        TaskEvent::TurnCompleted {
            turn_id: turn_id.clone(),
            stop_reason: StopReason::Cancelled,
            usage: None,
            duration_ms: started_at.elapsed().as_millis() as u64,
        },
    );
}

fn finish_turn(
    state: &Arc<Mutex<SessionState>>,
    turn_id: &TurnId,
    emitted_item_ids: HashSet<String>,
) {
    let mut guard = state.lock();
    guard.used_item_ids.extend(emitted_item_ids);
    if guard
        .active_turn
        .as_ref()
        .is_some_and(|active| active.turn_id == *turn_id)
    {
        guard.active_turn = None;
    }
}

fn rewrite_event(
    event: TaskEvent,
    turn_id: &TurnId,
    turn_number: usize,
    caller_content: &[ContentBlock],
    prior_item_ids: &HashSet<String>,
    item_id_map: &mut HashMap<String, String>,
    emitted_item_ids: &mut HashSet<String>,
) -> TaskEvent {
    let map_item_id = |raw_id: String,
                       item_id_map: &mut HashMap<String, String>,
                       emitted_item_ids: &mut HashSet<String>|
     -> String {
        if let Some(mapped) = item_id_map.get(&raw_id) {
            return mapped.clone();
        }
        let next_id = if prior_item_ids.contains(&raw_id) {
            format!("{raw_id}-t{turn_number}")
        } else {
            raw_id.clone()
        };
        item_id_map.insert(raw_id, next_id.clone());
        emitted_item_ids.insert(next_id.clone());
        next_id
    };

    match event {
        TaskEvent::TurnStarted { content, .. } => TaskEvent::TurnStarted {
            turn_id: turn_id.clone(),
            content: if caller_content.is_empty() {
                content
            } else {
                caller_content.to_vec()
            },
        },
        TaskEvent::TurnCompleted {
            stop_reason,
            usage,
            duration_ms,
            ..
        } => TaskEvent::TurnCompleted {
            turn_id: turn_id.clone(),
            stop_reason,
            usage,
            duration_ms,
        },
        TaskEvent::MessageDelta { item_id, text } => TaskEvent::MessageDelta {
            item_id: map_item_id(item_id, item_id_map, emitted_item_ids),
            text,
        },
        TaskEvent::MessageDone { item_id } => TaskEvent::MessageDone {
            item_id: map_item_id(item_id, item_id_map, emitted_item_ids),
        },
        TaskEvent::ReasoningDelta { item_id, text } => TaskEvent::ReasoningDelta {
            item_id: map_item_id(item_id, item_id_map, emitted_item_ids),
            text,
        },
        TaskEvent::ReasoningDone {
            item_id,
            duration_ms,
        } => TaskEvent::ReasoningDone {
            item_id: map_item_id(item_id, item_id_map, emitted_item_ids),
            duration_ms,
        },
        TaskEvent::ToolCallStarted {
            item_id,
            kind,
            title,
            input,
            locations,
            parent_item_id,
        } => TaskEvent::ToolCallStarted {
            item_id: map_item_id(item_id, item_id_map, emitted_item_ids),
            kind,
            title,
            input,
            locations,
            parent_item_id: parent_item_id
                .map(|pid| map_item_id(pid, item_id_map, emitted_item_ids)),
        },
        TaskEvent::ToolCallUpdated {
            item_id,
            status,
            title,
            output,
            locations,
        } => TaskEvent::ToolCallUpdated {
            item_id: map_item_id(item_id, item_id_map, emitted_item_ids),
            status,
            title,
            output,
            locations,
        },
        TaskEvent::FileChanged {
            item_id,
            path,
            change,
            unified_diff,
        } => TaskEvent::FileChanged {
            item_id: map_item_id(item_id, item_id_map, emitted_item_ids),
            path,
            change,
            unified_diff,
        },
        TaskEvent::PermissionRequested {
            request_id,
            item_id,
            title,
            detail,
            options,
        } => TaskEvent::PermissionRequested {
            request_id,
            item_id: item_id.map(|id| map_item_id(id, item_id_map, emitted_item_ids)),
            title,
            detail,
            options,
        },
        TaskEvent::QuestionRequested {
            request_id,
            item_id,
            title,
            mode,
            questions,
        } => TaskEvent::QuestionRequested {
            request_id,
            item_id: item_id.map(|id| map_item_id(id, item_id_map, emitted_item_ids)),
            title,
            mode,
            questions,
        },
        other => other,
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_builtin_questionnaire_turn(
    state: Arc<Mutex<SessionState>>,
    sink: EventSink,
    turn_id: TurnId,
    turn_number: usize,
    caller_content: Vec<ContentBlock>,
    blocking: bool,
    mut cancel_rx: watch::Receiver<bool>,
    mut shutdown_rx: watch::Receiver<bool>,
) {
    let started_at = Instant::now();
    let request_id = format!(
        "mock-q-{}-{turn_number}",
        if blocking { "rpc" } else { "prompt" }
    );
    let item_id = format!("mock-q-item-{turn_number}");
    let mut emitted_item_ids = HashSet::from([item_id.clone()]);

    sink.emit(
        Some(turn_id.clone()),
        TaskEvent::TurnStarted {
            turn_id: turn_id.clone(),
            content: caller_content,
        },
    );

    let questions = vec![
        QuestionItem {
            id: "q1".into(),
            header: Some("发布环境".into()),
            prompt: "希望优先部署到哪个环境？".into(),
            options: vec![
                QuestionOption {
                    id: "opt_1".into(),
                    label: "Staging 预发环境".into(),
                    description: Some("先完成回归测试与灰度检查".into()),
                    recommended: true,
                },
                QuestionOption {
                    id: "opt_2".into(),
                    label: "Production 生产环境".into(),
                    description: Some("直接发布到正式集群".into()),
                    recommended: false,
                },
            ],
            multi_select: false,
            allow_other: true,
            is_secret: false,
        },
        QuestionItem {
            id: "q2".into(),
            header: Some("验证项".into()),
            prompt: "上线前需要附带执行哪些检查？".into(),
            options: vec![
                QuestionOption {
                    id: "opt_1".into(),
                    label: "Rust 离线单测".into(),
                    description: None,
                    recommended: true,
                },
                QuestionOption {
                    id: "opt_2".into(),
                    label: "前端 Vitest 与无障碍门禁".into(),
                    description: None,
                    recommended: false,
                },
            ],
            multi_select: true,
            allow_other: true,
            is_secret: false,
        },
    ];

    sink.emit(
        Some(turn_id.clone()),
        TaskEvent::QuestionRequested {
            request_id: request_id.clone(),
            item_id: Some(item_id),
            title: Some(if blocking {
                "确认发布参数（阻塞模式）".into()
            } else {
                "确认发布参数".into()
            }),
            mode: if blocking {
                QuestionReplyMode::BlockingRpc
            } else {
                QuestionReplyMode::PromptReply
            },
            questions,
        },
    );

    if blocking {
        let maybe_rx = {
            let mut guard = state.lock();
            if let Some(active) = guard.active_turn.as_mut()
                && active.turn_id == turn_id
            {
                if let Some(early) = active.early_questions.remove(&request_id) {
                    Some(Ok(early))
                } else {
                    let (tx, rx) = oneshot::channel();
                    active.pending_questions.insert(request_id.clone(), tx);
                    Some(Err(rx))
                }
            } else {
                None
            }
        };

        let response = match maybe_rx {
            Some(Ok(early)) => Some(early),
            Some(Err(rx)) => tokio::select! {
                res = rx => res.ok(),
                _ = cancel_rx.changed() => {
                    emit_cancelled(&sink, &turn_id, started_at);
                    finish_turn(&state, &turn_id, emitted_item_ids);
                    return;
                }
                _ = shutdown_rx.changed() => {
                    finish_turn(&state, &turn_id, emitted_item_ids);
                    return;
                }
            },
            None => return,
        };

        let msg_id = format!("mock-q-reply-{turn_number}");
        emitted_item_ids.insert(msg_id.clone());
        let summary = match response {
            Some((_, true)) => "已跳过问卷，继续按默认配置执行。".to_string(),
            Some((answers, false)) => {
                let joined = answers
                    .iter()
                    .map(|a| {
                        let mut parts = a.selected_labels.clone();
                        if let Some(custom) = a.custom_text.as_deref().filter(|s| !s.is_empty()) {
                            parts.push(custom.to_string());
                        }
                        format!("{}={}", a.question_id, parts.join(", "))
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                format!("已收到你的选择：{joined}")
            }
            None => "问卷等待已取消。".to_string(),
        };
        sink.emit(
            Some(turn_id.clone()),
            TaskEvent::MessageDelta {
                item_id: msg_id.clone(),
                text: summary,
            },
        );
        sink.emit(
            Some(turn_id.clone()),
            TaskEvent::MessageDone { item_id: msg_id },
        );
    }

    sink.emit(
        Some(turn_id.clone()),
        TaskEvent::TurnCompleted {
            turn_id: turn_id.clone(),
            stop_reason: StopReason::EndTurn,
            usage: None,
            duration_ms: started_at.elapsed().as_millis() as u64,
        },
    );
    finish_turn(&state, &turn_id, emitted_item_ids);
}

fn read_speed_from_env() -> f64 {
    std::env::var(SPEED_ENV_VAR)
        .ok()
        .and_then(|val| val.trim().parse::<f64>().ok())
        .map(sanitize_speed)
        .unwrap_or(1.0)
}

fn sanitize_speed(speed: f64) -> f64 {
    if speed.is_finite() && speed > 0.0 {
        speed
    } else {
        1.0
    }
}

fn scale_delay(delay_ms: u64, speed: f64) -> Duration {
    let secs = (delay_ms as f64 / 1000.0) / sanitize_speed(speed);
    if !secs.is_finite() || secs <= 0.0 {
        Duration::ZERO
    } else {
        Duration::from_secs_f64(secs)
    }
}

fn default_models() -> Vec<ModelInfo> {
    vec![
        ModelInfo {
            id: "mock-fast".to_string(),
            display_name: "Mock Fast".to_string(),
            efforts: vec![Effort::Low, Effort::Medium, Effort::High, Effort::XHigh],
            is_default: true,
        },
        ModelInfo {
            id: "mock-pro".to_string(),
            display_name: "Mock Pro".to_string(),
            efforts: vec![Effort::Low, Effort::Medium, Effort::High],
            is_default: false,
        },
        ModelInfo {
            id: "mock-orchestrator".to_string(),
            display_name: "Mock Orchestrator".to_string(),
            efforts: vec![],
            is_default: false,
        },
    ]
}

fn default_modes() -> Vec<ModeInfo> {
    vec![
        ModeInfo {
            id: "default".to_string(),
            display_name: "Default".to_string(),
            description: Some(
                "Ask before edits and commands, per your permission settings.".to_string(),
            ),
        },
        ModeInfo {
            id: "accept-edits".to_string(),
            display_name: "Accept edits".to_string(),
            description: Some("Approve file edits in the workspace without asking.".to_string()),
        },
        ModeInfo {
            id: "auto".to_string(),
            display_name: "Auto".to_string(),
            description: Some(
                "Approve edits and safe commands; ask before irreversible actions.".to_string(),
            ),
        },
        ModeInfo {
            id: "plan".to_string(),
            display_name: "Plan".to_string(),
            description: Some("Plan carefully before executing a task.".to_string()),
        },
    ]
}

fn default_commands() -> Vec<SlashCommand> {
    vec![
        SlashCommand {
            name: "mock".to_string(),
            description: "Replay a named mock fixture scenario.".to_string(),
            input_hint: Some("<scenario>".to_string()),
        },
        SlashCommand {
            name: "plan".to_string(),
            description: "Plan carefully before executing a task.".to_string(),
            input_hint: None,
        },
        SlashCommand {
            name: "compact".to_string(),
            description: "Compact the conversation history.".to_string(),
            input_hint: None,
        },
    ]
}

#[cfg(test)]
mod questionnaire_tests {
    use super::*;
    use braid_protocol::ApprovalPolicy;
    use tokio::sync::mpsc;

    fn make_spec() -> SessionSpec {
        SessionSpec {
            task_id: "task-mock-q".into(),
            cwd: std::env::temp_dir(),
            additional_dirs: Vec::new(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            extra_args: Vec::new(),
            env: Vec::new(),
            raw_log_path: std::env::temp_dir().join("mock-q.jsonl"),
        }
    }

    #[tokio::test]
    async fn builtin_prompt_reply_and_blocking_questionnaire_scenarios_work() {
        let provider = MockProvider::new().with_speed(100.0);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let session = provider
            .start(make_spec(), EventSink::new("task-mock-q".into(), tx))
            .await
            .unwrap();

        // 1. PromptReply mode finishes turn after emitting QuestionRequested.
        session
            .prompt(
                "turn-1".into(),
                vec![ContentBlock::Text {
                    text: "/mock questionnaire".into(),
                }],
            )
            .await
            .unwrap();

        let mut saw_prompt_q = false;
        while let Some(msg) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
        {
            match msg.event {
                TaskEvent::QuestionRequested {
                    mode: QuestionReplyMode::PromptReply,
                    questions,
                    ..
                } => {
                    assert_eq!(questions.len(), 2);
                    assert!(questions[0].options[0].recommended);
                    assert!(questions[1].multi_select);
                    saw_prompt_q = true;
                }
                TaskEvent::TurnCompleted { .. } => break,
                _ => {}
            }
        }
        assert!(saw_prompt_q);

        // 2. BlockingRpc mode waits for respond_question then emits confirmation and finishes turn.
        session
            .prompt(
                "turn-2".into(),
                vec![ContentBlock::Text {
                    text: "/mock questionnaire-blocking".into(),
                }],
            )
            .await
            .unwrap();

        let mut blocking_rid = None;
        while let Some(msg) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
        {
            if let TaskEvent::QuestionRequested {
                request_id,
                mode: QuestionReplyMode::BlockingRpc,
                ..
            } = msg.event
            {
                blocking_rid = Some(request_id);
                break;
            }
        }
        let rid = blocking_rid.expect("expected BlockingRpc QuestionRequested");
        session
            .respond_question(
                &rid,
                vec![QuestionAnswer {
                    question_id: "q1".into(),
                    selected_option_ids: vec!["opt_1".into()],
                    selected_labels: vec!["Staging 预发环境".into()],
                    custom_text: None,
                }],
                false,
            )
            .await
            .unwrap();

        let mut reply_text = String::new();
        while let Some(msg) = tokio::time::timeout(Duration::from_secs(3), rx.recv())
            .await
            .unwrap()
        {
            match msg.event {
                TaskEvent::MessageDelta { text, .. } => reply_text.push_str(&text),
                TaskEvent::TurnCompleted { .. } => break,
                _ => {}
            }
        }
        assert!(reply_text.contains("Staging 预发环境"), "{reply_text}");
        session.shutdown().await.unwrap();
    }
}
