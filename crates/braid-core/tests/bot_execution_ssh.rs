//! Offline simulated-SSH integration tests for WP-158:
//! - SSH host mismatch (`WorkspaceHostMismatch` / `TargetHostMismatch` / disabled host `TargetUnavailable`)
//! - Simulated SSH transport worktree isolation with spaces & Chinese characters in POSIX paths
//! - SSH mid-turn disconnect (`SSH_DISCONNECT_NOTICE` -> `NeedsReconciliation` / `transport_unverified = true`)
//! - SSH disconnect/failure during `cancel_managed_turn` (`Unverified` / `StopUnverified`, never falsely `Stopped`)

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

use async_trait::async_trait;
use braid_core::bot_execution::{
    BotExecutionRuntime, BotExecutionRuntimeConfig, BotStepExecutionResult, ExecuteBotStepRequest,
    ManagedCancelOutcome, PersistedStepOutcome, validate_target_host_match,
    verify_managed_session_isolation,
};
use braid_core::error::{BraidError, Result};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_git::Git;
use braid_protocol::{
    ApprovalPolicy, BOT_EMPTY_MEMORY_REVISION, BotAvatar, BotLimits, BotReasonCode, BotRunMode,
    BotSaveInput, BotStepStatus, BotTarget, ContentBlock, DiffStats, ModelInfo,
    ProviderCapabilities, ProviderId, ProviderInfo, ProviderStatus, ProviderUsage, SshHostConfig,
    StopReason, Task, TaskEvent, TaskStatus, TokenUsage, TurnId, Workspace, WorktreeInfo,
};
use braid_store::{CreateBotRunInput, ManualBotClock, Store};
use parking_lot::Mutex;
use tokio::sync::Notify;
#[cfg(unix)]
use tokio::time::timeout;

#[cfg(unix)]
use braid_protocol::{BotPlan, BotPlanConfirmItem, BotPlanItem};
#[cfg(unix)]
use braid_store::{ConfirmPlanInput, RecordPlanDraftInput};

#[cfg(unix)]
static SSH_PATH_MUTEX: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn run_git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

fn init_git_repo(dir: &Path) -> String {
    fs::create_dir_all(dir).expect("create repo");
    run_git(dir, &["init"]);
    run_git(dir, &["config", "user.name", "Braid SSH Bot Test"]);
    run_git(dir, &["config", "user.email", "ssh-bot@braid.local"]);
    run_git(dir, &["config", "core.autocrlf", "false"]);
    run_git(dir, &["config", "commit.gpgsign", "false"]);
    fs::write(dir.join("README.md"), "# Remote SSH Base\n").unwrap();
    fs::write(dir.join("说明 文件.md"), "远端基线内容\n").unwrap();
    run_git(dir, &["add", "-A"]);
    run_git(dir, &["commit", "-m", "initial ssh commit"]);
    run_git(dir, &["rev-parse", "HEAD"])
}

fn ssh_host(id: &str, host: &str, enabled: bool) -> SshHostConfig {
    SshHostConfig {
        id: id.to_owned(),
        name: id.to_owned(),
        host: host.to_owned(),
        port: None,
        user: None,
        identity_file: None,
        extra_ssh_args: vec![],
        default_remote_root: None,
        agy_command: None,
        codex_command: None,
        opencode_command: None,
        pi_command: None,
        enabled,
        claude_command: None,
    }
}

fn sample_target(key: &str, provider: &str) -> BotTarget {
    BotTarget {
        key: key.to_owned(),
        label: Some(key.to_owned()),
        provider: provider.to_owned(),
        model: Some("remote-model".into()),
        effort: None,
    }
}

#[derive(Clone)]
enum RemoteTurnMode {
    Complete {
        reply: String,
        write_file: Option<(String, String)>,
    },
    DropSshMidTurn {
        error_msg: String,
    },
    FailCancelWithSshDrop {
        started: Arc<Notify>,
    },
}

struct SimulatedRemoteProvider {
    id: String,
    mode: RemoteTurnMode,
    captured_specs: Mutex<Vec<(PathBuf, Vec<PathBuf>, ApprovalPolicy)>>,
    start_count: AtomicUsize,
}

impl SimulatedRemoteProvider {
    fn new(id: &str, mode: RemoteTurnMode) -> Arc<Self> {
        Arc::new(Self {
            id: id.to_owned(),
            mode,
            captured_specs: Mutex::new(Vec::new()),
            start_count: AtomicUsize::new(0),
        })
    }
}

struct RemoteProviderHandle(Arc<SimulatedRemoteProvider>);

struct SimulatedRemoteSession {
    session_id: String,
    cwd: PathBuf,
    sink: EventSink,
    mode: RemoteTurnMode,
}

#[async_trait]
impl Provider for RemoteProviderHandle {
    fn id(&self) -> ProviderId {
        self.0.id.clone()
    }

    fn display_name(&self) -> &str {
        &self.0.id
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.0.id.clone(),
            display_name: self.0.id.clone(),
            status: ProviderStatus::Ready,
            version: Some("1.0.0-ssh-mock".into()),
            executable: Some("ssh://mock".into()),
            capabilities: ProviderCapabilities {
                load_session: true,
                set_model: false,
                set_mode: false,
                images: false,
                slash_commands: false,
                plan: false,
                usage: true,
            },
            status_detail: None,
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(vec![])
    }

    async fn usage(&self) -> Result<Option<ProviderUsage>> {
        Ok(None)
    }

    async fn start(&self, spec: SessionSpec, sink: EventSink) -> Result<Box<dyn ProviderSession>> {
        self.0.start_count.fetch_add(1, Ordering::SeqCst);
        self.0.captured_specs.lock().push((
            spec.cwd.clone(),
            spec.additional_dirs.clone(),
            spec.approval_policy.clone(),
        ));
        let session_id = format!("ssh-sess-{}", spec.task_id);
        sink.emit(
            None,
            TaskEvent::SessionStarted {
                provider_session_id: session_id.clone(),
                models: vec![],
                modes: vec![],
                current_model: spec.model,
                current_mode: None,
            },
        );
        Ok(Box::new(SimulatedRemoteSession {
            session_id,
            cwd: spec.cwd,
            sink,
            mode: self.0.mode.clone(),
        }))
    }

    async fn resume(
        &self,
        spec: SessionSpec,
        provider_session_id: &str,
        sink: EventSink,
    ) -> Result<Box<dyn ProviderSession>> {
        Ok(Box::new(SimulatedRemoteSession {
            session_id: provider_session_id.to_owned(),
            cwd: spec.cwd,
            sink,
            mode: self.0.mode.clone(),
        }))
    }
}

#[async_trait]
impl ProviderSession for SimulatedRemoteSession {
    fn provider_session_id(&self) -> &str {
        &self.session_id
    }

    async fn prompt(&self, turn_id: TurnId, _content: Vec<ContentBlock>) -> Result<()> {
        let sink = self.sink.clone();
        let cwd = self.cwd.clone();
        match self.mode.clone() {
            RemoteTurnMode::Complete { reply, write_file } => {
                tokio::spawn(async move {
                    if let Some((rel, body)) = write_file {
                        fs::write(cwd.join(rel), body).expect("write in simulated remote worktree");
                    }
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::MessageDelta {
                            item_id: "rm1".into(),
                            text: reply,
                        },
                    );
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::MessageDone {
                            item_id: "rm1".into(),
                        },
                    );
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::TurnCompleted {
                            turn_id,
                            stop_reason: StopReason::EndTurn,
                            usage: Some(TokenUsage {
                                input: 50,
                                output: 20,
                                cached: None,
                                reasoning: None,
                            }),
                            duration_ms: 15,
                        },
                    );
                });
            }
            RemoteTurnMode::DropSshMidTurn { error_msg } => {
                tokio::spawn(async move {
                    // Emit partial streaming chunk, then drop SSH with a transient network error.
                    // EventBus maps this to `SSH_DISCONNECT_NOTICE` and finishes turn without `TurnCompleted`.
                    sink.emit(
                        Some(turn_id.clone()),
                        TaskEvent::MessageDelta {
                            item_id: "rm-drop".into(),
                            text: "partial remote output before drop...".into(),
                        },
                    );
                    tokio::time::sleep(Duration::from_millis(25)).await;
                    sink.emit(
                        Some(turn_id),
                        TaskEvent::Error {
                            message: error_msg,
                            recoverable: true,
                            raw: None,
                        },
                    );
                });
            }
            RemoteTurnMode::FailCancelWithSshDrop { started } => {
                tokio::spawn(async move {
                    started.notify_waiters();
                });
            }
        }
        Ok(())
    }

    async fn cancel(&self) -> Result<()> {
        if matches!(self.mode, RemoteTurnMode::FailCancelWithSshDrop { .. }) {
            return Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                "ssh: Connection reset by peer",
            ));
        }
        Ok(())
    }

    async fn set_model(&self, _model: &str) -> Result<()> {
        Ok(())
    }

    async fn set_mode(&self, _mode: &str) -> Result<()> {
        Ok(())
    }

    async fn respond_permission(&self, _request_id: &str, _option_id: &str) -> Result<()> {
        Ok(())
    }

    async fn shutdown(&self) -> Result<()> {
        Ok(())
    }
}

// ===========================================================================
// 1. Cross-host mismatch & disabled SSH host rejections (runs on all platforms)
// ===========================================================================

#[tokio::test]
async fn rejects_workspace_host_mismatch_target_host_mismatch_and_disabled_ssh_host() {
    let temp = tempfile::tempdir().unwrap();
    let local_repo = temp.path().join("local-repo");
    let commit_a = init_git_repo(&local_repo);

    let store = Store::open_in(temp.path().join("store")).await.unwrap();
    let git = Git::detect().await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_740_000_000_000));
    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git),
        BotExecutionRuntimeConfig {
            worktree_root: Some(temp.path().join("wt")),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );

    store
        .ssh_hosts()
        .save(&ssh_host("host-a", "sim-host-a", true))
        .await
        .unwrap();
    store
        .ssh_hosts()
        .save(&ssh_host("host-b", "sim-host-b", true))
        .await
        .unwrap();
    store
        .ssh_hosts()
        .save(&ssh_host("host-disabled", "sim-disabled", false))
        .await
        .unwrap();

    // Register local workspace and remote workspaces.
    let local_ws = runtime
        .workspaces()
        .add(local_repo.to_str().unwrap())
        .await
        .unwrap();
    let remote_ws_a = Workspace {
        id: "ws-remote-a".into(),
        name: "Remote A".into(),
        path: "/srv/中文 仓库/repo-a".into(),
        ssh_host_id: Some("host-a".into()),
        is_git: true,
        default_provider: None,
        pinned: false,
        archived: false,
        created_at: 1,
        default_model: None,
        default_effort: None,
        default_approval_policy: Some(ApprovalPolicy::FullAuto),
        default_use_worktree: Some(true),
        additional_paths: vec!["/srv/extra".into()],
    };
    store.workspaces().insert(&remote_ws_a).await.unwrap();

    let remote_ws_disabled = Workspace {
        id: "ws-remote-disabled".into(),
        name: "Remote Disabled".into(),
        path: "/srv/disabled-repo".into(),
        ssh_host_id: Some("host-disabled".into()),
        is_git: true,
        default_provider: None,
        pinned: false,
        archived: false,
        created_at: 1,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: vec![],
    };
    store
        .workspaces()
        .insert(&remote_ws_disabled)
        .await
        .unwrap();

    let p_local = SimulatedRemoteProvider::new(
        "codex",
        RemoteTurnMode::Complete {
            reply: "local".into(),
            write_file: None,
        },
    );
    let p_host_a = SimulatedRemoteProvider::new(
        "ssh:host-a:codex",
        RemoteTurnMode::Complete {
            reply: "remote a".into(),
            write_file: None,
        },
    );
    let p_host_b = SimulatedRemoteProvider::new(
        "ssh:host-b:codex",
        RemoteTurnMode::Complete {
            reply: "remote b".into(),
            write_file: None,
        },
    );
    let p_disabled = SimulatedRemoteProvider::new(
        "ssh:host-disabled:codex",
        RemoteTurnMode::Complete {
            reply: "disabled".into(),
            write_file: None,
        },
    );
    for p in [&p_local, &p_host_a, &p_host_b, &p_disabled] {
        runtime.register_provider(Arc::new(RemoteProviderHandle(Arc::clone(p))));
    }

    // Direct pure target host match assertions.
    assert!(validate_target_host_match("codex", None).is_ok());
    assert!(validate_target_host_match("ssh:host-a:codex", Some("host-a")).is_ok());
    assert_eq!(
        validate_target_host_match("ssh:host-b:codex", Some("host-a"))
            .unwrap_err()
            .reason_code(),
        Some(BotReasonCode::TargetHostMismatch)
    );
    assert_eq!(
        validate_target_host_match("codex", Some("host-a"))
            .unwrap_err()
            .reason_code(),
        Some(BotReasonCode::TargetHostMismatch)
    );
    assert_eq!(
        validate_target_host_match("ssh:host-a:codex", None)
            .unwrap_err()
            .reason_code(),
        Some(BotReasonCode::TargetHostMismatch)
    );
    assert_eq!(
        validate_target_host_match("ssh:host-a:invalid_kind", Some("host-a"))
            .unwrap_err()
            .reason_code(),
        Some(BotReasonCode::TargetHostMismatch)
    );

    // 1a. WorkspaceHostMismatch: workspace is on `host-a`, request expects `host-b`.
    let bots = store.bots().with_clock(Arc::clone(&clock) as _);
    let bot_a = bots
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "SSH Bot A".into(),
            avatar: BotAvatar::Bot,
            purpose: "check remote".into(),
            rules: String::new(),
            workspace_id: remote_ws_a.id.clone(),
            coordinator: sample_target("c", "ssh:host-a:codex"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run_ws_mismatch = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot_a.id.clone(),
            request_id: "req-ws-mismatch".into(),
            mode: BotRunMode::Answer,
            goal: "check".into(),
            expected_profile_revision: bot_a.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
            base_commit: commit_a.clone(),
            base_branch: None,
            coordinator_step_title: "coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let res_ws = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_ws_mismatch.steps[0].id.clone(),
            run_ws_mismatch.id.clone(),
            remote_ws_a.id.clone(),
            Some("host-b".into()),
            commit_a.clone(),
            "Host Mismatch".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    match res_ws {
        BotStepExecutionResult::Settled(s) => {
            assert_eq!(s.step.status, BotStepStatus::Failed);
            assert_eq!(
                s.step.reason_code,
                Some(BotReasonCode::WorkspaceHostMismatch)
            );
        }
        other => panic!("expected WorkspaceHostMismatch, got {other:?}"),
    }

    // 1b. TargetHostMismatch: remote workspace on `host-a`, target is `ssh:host-b:codex`!
    let bot_cross = bots
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Cross Host Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "check".into(),
            rules: String::new(),
            workspace_id: remote_ws_a.id.clone(),
            coordinator: sample_target("c", "ssh:host-b:codex"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run_cross = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot_cross.id.clone(),
            request_id: "req-cross-host".into(),
            mode: BotRunMode::Answer,
            goal: "check".into(),
            expected_profile_revision: bot_cross.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
            base_commit: commit_a.clone(),
            base_branch: None,
            coordinator_step_title: "coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let res_cross = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_cross.steps[0].id.clone(),
            run_cross.id.clone(),
            remote_ws_a.id.clone(),
            Some("host-a".into()),
            commit_a.clone(),
            "Cross Host".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    match res_cross {
        BotStepExecutionResult::Settled(s) => {
            assert_eq!(s.step.status, BotStepStatus::Failed);
            assert_eq!(s.step.reason_code, Some(BotReasonCode::TargetHostMismatch));
        }
        other => panic!("expected TargetHostMismatch, got {other:?}"),
    }

    // 1c. Local workspace + SSH target -> TargetHostMismatch!
    let bot_local_ssh = bots
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Local With SSH Target".into(),
            avatar: BotAvatar::Bot,
            purpose: "check".into(),
            rules: String::new(),
            workspace_id: local_ws.id.clone(),
            coordinator: sample_target("c", "ssh:host-a:codex"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run_ls = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot_local_ssh.id.clone(),
            request_id: "req-local-ssh".into(),
            mode: BotRunMode::Answer,
            goal: "check".into(),
            expected_profile_revision: bot_local_ssh.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
            base_commit: commit_a.clone(),
            base_branch: None,
            coordinator_step_title: "coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let res_ls = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_ls.steps[0].id.clone(),
            run_ls.id.clone(),
            local_ws.id.clone(),
            None,
            commit_a.clone(),
            "Local SSH".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    match res_ls {
        BotStepExecutionResult::Settled(s) => {
            assert_eq!(s.step.status, BotStepStatus::Failed);
            assert_eq!(s.step.reason_code, Some(BotReasonCode::TargetHostMismatch));
        }
        other => panic!("expected TargetHostMismatch, got {other:?}"),
    }

    // 1d. Disabled SSH host -> TargetUnavailable (no fallback!).
    let bot_dis = bots
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Disabled Host Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "check".into(),
            rules: String::new(),
            workspace_id: remote_ws_disabled.id.clone(),
            coordinator: sample_target("c", "ssh:host-disabled:codex"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run_dis = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot_dis.id.clone(),
            request_id: "req-disabled-host".into(),
            mode: BotRunMode::Answer,
            goal: "check".into(),
            expected_profile_revision: bot_dis.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
            base_commit: commit_a.clone(),
            base_branch: None,
            coordinator_step_title: "coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let res_dis = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_dis.steps[0].id.clone(),
            run_dis.id.clone(),
            remote_ws_disabled.id.clone(),
            Some("host-disabled".into()),
            commit_a.clone(),
            "Disabled SSH".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    match res_dis {
        BotStepExecutionResult::Settled(s) => {
            assert_eq!(s.step.status, BotStepStatus::Failed);
            assert_eq!(s.step.reason_code, Some(BotReasonCode::TargetUnavailable));
        }
        other => panic!("expected TargetUnavailable, got {other:?}"),
    }

    // Remote POSIX path isolation verification with Chinese & spaces.
    let remote_task = Task {
        id: "t-rem".into(),
        workspace_id: remote_ws_a.id.clone(),
        title: "Remote Iso".into(),
        provider: "ssh:host-a:codex".into(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        status: TaskStatus::Starting,
        unread: false,
        cwd: "/home/dev/.local/share/braid/worktrees/repo-a-12345678/bot-s0-abc".into(),
        worktree: Some(WorktreeInfo {
            path: "/home/dev/.local/share/braid/worktrees/repo-a-12345678/bot-s0-abc".into(),
            branch: "braid/bot-s0-abc".into(),
            base_branch: "main".into(),
            base_commit: commit_a.clone(),
        }),
        provider_session_id: None,
        diff_stats: DiffStats {
            files: 0,
            additions: 0,
            deletions: 0,
        },
        pinned: false,
        archived: false,
        created_at: 1,
        updated_at: 1,
        last_event_seq: 0,
        parent: None,
    };
    let remote_spec = SessionSpec {
        task_id: "t-rem".into(),
        cwd: PathBuf::from("/home/dev/.local/share/braid/worktrees/repo-a-12345678/bot-s0-abc"),
        additional_dirs: vec![],
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        extra_args: vec![],
        env: vec![],
        raw_log_path: temp.path().join("raw.jsonl"),
    };
    assert!(
        verify_managed_session_isolation(
            &remote_task,
            &remote_spec,
            &remote_ws_a.path,
            &commit_a,
            true
        )
        .is_ok()
    );

    // Zero providers should ever have started on any of the rejected dispatches!
    assert_eq!(p_local.start_count.load(Ordering::SeqCst), 0);
    assert_eq!(p_host_a.start_count.load(Ordering::SeqCst), 0);
    assert_eq!(p_host_b.start_count.load(Ordering::SeqCst), 0);
    assert_eq!(p_disabled.start_count.load(Ordering::SeqCst), 0);

    // Cross-platform SSH disconnect & cancel-drop persistence checks (no ssh binary required).
    let disc_task = Task {
        id: "t-ssh-disc-xp".into(),
        workspace_id: remote_ws_a.id.clone(),
        title: "Remote Disconnect".into(),
        provider: "ssh:host-a:codex".into(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        status: TaskStatus::Idle,
        unread: false,
        cwd: "/home/dev/.local/share/braid/worktrees/repo-a/bot-s0-disc".into(),
        worktree: Some(WorktreeInfo {
            path: "/home/dev/.local/share/braid/worktrees/repo-a/bot-s0-disc".into(),
            branch: "braid/bot-s0-disc".into(),
            base_branch: "main".into(),
            base_commit: commit_a.clone(),
        }),
        provider_session_id: Some("ssh-sess-disc".into()),
        diff_stats: DiffStats {
            files: 0,
            additions: 0,
            deletions: 0,
        },
        pinned: false,
        archived: false,
        created_at: 1,
        updated_at: 1,
        last_event_seq: 0,
        parent: None,
    };
    store.tasks().insert(&disc_task).await.unwrap();
    store
        .events()
        .append_history(
            &disc_task.id,
            vec![
                (
                    Some("turn-disc-1".into()),
                    TaskEvent::TurnStarted {
                        turn_id: "turn-disc-1".into(),
                        content: vec![ContentBlock::Text {
                            text: "remote prompt".into(),
                        }],
                    },
                    10,
                ),
                (
                    Some("turn-disc-1".into()),
                    TaskEvent::Notice {
                        level: braid_protocol::NoticeLevel::Warning,
                        message: braid_core::ssh::SSH_DISCONNECT_NOTICE.to_owned(),
                    },
                    20,
                ),
            ],
        )
        .await
        .unwrap();
    store
        .turns()
        .finish("turn-disc-1", 20, StopReason::Error, None)
        .await
        .unwrap();

    match runtime
        .executor()
        .extract_persisted_step_outcome(&disc_task.id, "turn-disc-1", None)
        .await
        .unwrap()
    {
        PersistedStepOutcome::MissingTerminal {
            transport_unverified,
            reason_code,
            ..
        } => {
            assert!(transport_unverified);
            assert_eq!(reason_code, BotReasonCode::ReconciliationPending);
        }
        other => panic!("expected MissingTerminal(transport_unverified=true), got {other:?}"),
    }
    let disc_cancel = runtime
        .executor()
        .cancel_managed_turn(&disc_task.id, "turn-disc-1", Duration::from_millis(200))
        .await
        .unwrap();
    assert!(matches!(
        disc_cancel,
        ManagedCancelOutcome::Unverified {
            reason_code: BotReasonCode::StopUnverified,
            ..
        }
    ));

    // Confirm `RemoteTurnMode::DropSshMidTurn` and `FailCancelWithSshDrop` variants stay active across all platforms.
    let _ = RemoteTurnMode::DropSshMidTurn {
        error_msg: "ssh: Connection reset by peer".into(),
    };
    let _ = RemoteTurnMode::FailCancelWithSshDrop {
        started: Arc::new(Notify::new()),
    };

    runtime.shutdown().await;
}

// ===========================================================================
// 2. Simulated SSH transport: Chinese/space worktree isolation, mid-turn disconnect, cancel drop
// ===========================================================================

#[cfg(unix)]
struct PathEnvGuard {
    previous: Option<std::ffi::OsString>,
}

#[cfg(unix)]
impl PathEnvGuard {
    fn prepend(dir: &Path) -> Self {
        let previous = std::env::var_os("PATH");
        let combined = match &previous {
            Some(old) => std::env::join_paths(
                std::iter::once(dir.to_path_buf()).chain(std::env::split_paths(old)),
            )
            .expect("join PATH"),
            None => dir.as_os_str().to_os_string(),
        };
        // SAFETY: serialized across tests in this binary via `SSH_PATH_MUTEX`.
        unsafe {
            std::env::set_var("PATH", combined);
        }
        Self { previous }
    }
}

#[cfg(unix)]
impl Drop for PathEnvGuard {
    fn drop(&mut self) {
        // SAFETY: serialized across tests in this binary via `SSH_PATH_MUTEX`.
        unsafe {
            match &self.previous {
                Some(old) => std::env::set_var("PATH", old),
                None => std::env::remove_var("PATH"),
            }
        }
    }
}

#[cfg(unix)]
fn install_fake_ssh_shim(tool_dir: &Path, fake_home: &Path, xdg_data: &Path) {
    use std::os::unix::fs::PermissionsExt;

    fs::create_dir_all(tool_dir).unwrap();
    fs::create_dir_all(fake_home).unwrap();
    fs::create_dir_all(xdg_data).unwrap();
    let shim_path = tool_dir.join("ssh");
    // OpenSSH calls: ssh -T -o ... -- <host> <remote_cmd>
    // Execute <remote_cmd> locally under isolated HOME / XDG_DATA_HOME without touching real SSH.
    let script = format!(
        r#"#!/bin/sh
set -eu
while [ "$#" -gt 0 ]; do
    if [ "$1" = "--" ]; then
        shift
        break
    fi
    shift
done
host="$1"
cmd="$2"
if [ "$host" = "offline-broken" ]; then
    echo "ssh: connect to host offline-broken: Connection refused" >&2
    exit 255
fi
export HOME='{}'
export XDG_DATA_HOME='{}'
export GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_NOSYSTEM=1
exec /bin/sh -c "$cmd"
"#,
        fake_home.display(),
        xdg_data.display()
    );
    fs::write(&shim_path, script).unwrap();
    fs::set_permissions(&shim_path, fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn simulated_ssh_transport_isolates_cjk_space_worktrees_and_marks_disconnects_unverified() {
    let _path_lock = SSH_PATH_MUTEX.lock().await;

    let temp = tempfile::Builder::new()
        .prefix("bot ssh 模拟 ")
        .tempdir()
        .unwrap();
    let remote_repo = temp.path().join("远端 仓库/中文 项目");
    let commit_a = init_git_repo(&remote_repo);
    // Leave dirty edit in main remote repo to prove worktrees ignore uncommitted changes.
    fs::write(remote_repo.join("README.md"), "# DIRTY REMOTE MAIN\n").unwrap();

    let tool_dir = temp.path().join("shim-bin");
    let fake_home = temp.path().join("remote-home");
    let fake_xdg = temp.path().join("remote-xdg");
    install_fake_ssh_shim(&tool_dir, &fake_home, &fake_xdg);
    let _path_guard = PathEnvGuard::prepend(&tool_dir);

    let store = Store::open_in(temp.path().join("store")).await.unwrap();
    let git = Git::detect().await.unwrap();
    let clock = Arc::new(ManualBotClock::new(1_740_000_000_000));
    let runtime = BotExecutionRuntime::new(
        store.clone(),
        Some(git),
        BotExecutionRuntimeConfig {
            liveness_poll_interval: Duration::from_millis(40),
            ..Default::default()
        },
        Some(Arc::clone(&clock) as _),
    );

    store
        .ssh_hosts()
        .save(&ssh_host("sim-linux", "sim-linux-host", true))
        .await
        .unwrap();

    let remote_ws = Workspace {
        id: "ws-sim-ssh".into(),
        name: "中文 SSH 仓库".into(),
        path: remote_repo.to_string_lossy().into_owned(),
        ssh_host_id: Some("sim-linux".into()),
        is_git: true,
        default_provider: None,
        pinned: false,
        archived: false,
        created_at: 1,
        default_model: None,
        default_effort: None,
        default_approval_policy: Some(ApprovalPolicy::FullAuto),
        default_use_worktree: Some(true),
        additional_paths: vec!["/tmp/do-not-pass".into()],
    };
    store.workspaces().insert(&remote_ws).await.unwrap();

    // 2a. Resolve remote HEAD over simulated SSH with Chinese + spaces path.
    let resolved = runtime
        .executor()
        .resolve_workspace_git_head(&remote_ws.id, Some("sim-linux"))
        .await
        .unwrap();
    assert_eq!(resolved.base_commit, commit_a);

    // 2b. Run two workers over simulated SSH on the exact same pinned commit_a.
    let p_ok_a = SimulatedRemoteProvider::new(
        "ssh:sim-linux:codex",
        RemoteTurnMode::Complete {
            reply: "SSH Worker A ok".into(),
            write_file: Some(("ssh_a.txt".into(), "from A\n".into())),
        },
    );
    let p_ok_b = SimulatedRemoteProvider::new(
        "ssh:sim-linux:claude",
        RemoteTurnMode::Complete {
            reply: "SSH Worker B ok".into(),
            write_file: Some(("ssh_b.txt".into(), "from B\n".into())),
        },
    );
    let p_drop = SimulatedRemoteProvider::new(
        "ssh:sim-linux:agy",
        RemoteTurnMode::DropSshMidTurn {
            error_msg: "ssh: Connection reset by peer".into(),
        },
    );
    let cancel_drop_started = Arc::new(Notify::new());
    let p_cancel_drop = SimulatedRemoteProvider::new(
        "ssh:sim-linux:pi",
        RemoteTurnMode::FailCancelWithSshDrop {
            started: Arc::clone(&cancel_drop_started),
        },
    );

    runtime.register_provider(Arc::new(RemoteProviderHandle(Arc::clone(&p_ok_a))));
    runtime.register_provider(Arc::new(RemoteProviderHandle(Arc::clone(&p_ok_b))));
    runtime.register_provider(Arc::new(RemoteProviderHandle(Arc::clone(&p_drop))));
    runtime.register_provider(Arc::new(RemoteProviderHandle(Arc::clone(&p_cancel_drop))));

    let bots = store.bots().with_clock(Arc::clone(&clock) as _);
    let target_coord = sample_target("coord", "ssh:sim-linux:codex");
    let target_a = sample_target("ra", "ssh:sim-linux:codex");
    let target_b = sample_target("rb", "ssh:sim-linux:claude");
    let bot = bots
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "SSH 隔离检查员".into(),
            avatar: BotAvatar::Code,
            purpose: "远端隔离核对".into(),
            rules: String::new(),
            workspace_id: remote_ws.id.clone(),
            coordinator: target_coord,
            workers: vec![target_a.clone(), target_b.clone()],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot.id.clone(),
            request_id: "req-ssh-workers".into(),
            mode: BotRunMode::Plan,
            goal: "并行核对远端仓库".into(),
            expected_profile_revision: bot.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
            base_commit: commit_a.clone(),
            base_branch: resolved.base_branch.clone(),
            coordinator_step_title: "coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let awaiting = bots
        .record_plan_draft(RecordPlanDraftInput {
            run_id: run.id.clone(),
            expected_revision: run.revision,
            plan: BotPlan {
                version: 1,
                items: vec![
                    BotPlanItem {
                        id: "ssh-1".into(),
                        title: "远端 A".into(),
                        target_key: target_a.key.clone(),
                        prompt: "run A".into(),
                        resolved_target: target_a.clone(),
                    },
                    BotPlanItem {
                        id: "ssh-2".into(),
                        title: "远端 B".into(),
                        target_key: target_b.key.clone(),
                        prompt: "run B".into(),
                        resolved_target: target_b.clone(),
                    },
                ],
                confirmed_digest: None,
                confirmed_at: None,
            },
        })
        .await
        .unwrap();
    let confirmed = bots
        .confirm_plan_and_reserve_workers(ConfirmPlanInput {
            run_id: awaiting.id.clone(),
            expected_revision: awaiting.revision,
            items: vec![
                BotPlanConfirmItem {
                    id: "ssh-1".into(),
                    title: "远端 A".into(),
                    target_key: target_a.key.clone(),
                    prompt: "run A".into(),
                },
                BotPlanConfirmItem {
                    id: "ssh-2".into(),
                    title: "远端 B".into(),
                    target_key: target_b.key.clone(),
                    prompt: "run B".into(),
                },
            ],
            preallocated_ids: None,
        })
        .await
        .unwrap()
        .run;

    let (res_a, res_b) = tokio::join!(
        runtime.executor().execute_step(ExecuteBotStepRequest::new(
            confirmed.steps[1].id.clone(),
            confirmed.id.clone(),
            remote_ws.id.clone(),
            Some("sim-linux".into()),
            commit_a.clone(),
            "SSH Worker A".into(),
            "run A".into(),
        )),
        runtime.executor().execute_step(ExecuteBotStepRequest::new(
            confirmed.steps[2].id.clone(),
            confirmed.id.clone(),
            remote_ws.id.clone(),
            Some("sim-linux".into()),
            commit_a.clone(),
            "SSH Worker B".into(),
            "run B".into(),
        )),
    );
    let settled_a = match res_a.unwrap() {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected SSH Worker A Settled, got {other:?}"),
    };
    let settled_b = match res_b.unwrap() {
        BotStepExecutionResult::Settled(s) => s,
        other => panic!("expected SSH Worker B Settled, got {other:?}"),
    };
    assert_eq!(settled_a.step.status, BotStepStatus::Completed);
    assert_eq!(settled_b.step.status, BotStepStatus::Completed);
    assert_ne!(settled_a.step.worktree_path, settled_b.step.worktree_path);
    assert_ne!(
        settled_a.step.worktree_branch,
        settled_b.step.worktree_branch
    );

    for (cwd, add_dirs, policy) in p_ok_a
        .captured_specs
        .lock()
        .iter()
        .chain(p_ok_b.captured_specs.lock().iter())
    {
        assert_eq!(*policy, ApprovalPolicy::Ask);
        assert!(add_dirs.is_empty());
        assert_ne!(cwd, &remote_repo);
        assert_eq!(
            fs::read_to_string(cwd.join("README.md")).unwrap(),
            "# Remote SSH Base\n"
        );
    }
    // Main remote repo untouched!
    assert_eq!(
        fs::read_to_string(remote_repo.join("README.md")).unwrap(),
        "# DIRTY REMOTE MAIN\n"
    );
    assert!(!remote_repo.join("ssh_a.txt").exists());
    assert!(!remote_repo.join("ssh_b.txt").exists());

    // 2c. Mid-turn SSH disconnect (`Connection reset by peer` -> EventBus emits SSH_DISCONNECT_NOTICE):
    //     MUST return NeedsReconciliation (ReconciliationPending), NEVER Completed or Cancelled!
    let bot_drop = bots
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "SSH Drop Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "disconnect test".into(),
            rules: String::new(),
            workspace_id: remote_ws.id.clone(),
            coordinator: sample_target("c", "ssh:sim-linux:agy"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run_drop = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot_drop.id.clone(),
            request_id: "req-ssh-drop".into(),
            mode: BotRunMode::Answer,
            goal: "drop mid-turn".into(),
            expected_profile_revision: bot_drop.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
            base_commit: commit_a.clone(),
            base_branch: None,
            coordinator_step_title: "coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let drop_step_id = run_drop.steps[0].id.clone();
    let drop_res = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            drop_step_id.clone(),
            run_drop.id.clone(),
            remote_ws.id.clone(),
            Some("sim-linux".into()),
            commit_a.clone(),
            "SSH Drop".into(),
            "drop".into(),
        ))
        .await
        .unwrap();
    match drop_res {
        BotStepExecutionResult::NeedsReconciliation(rec) => {
            assert_eq!(rec.reason_code, BotReasonCode::ReconciliationPending);
        }
        other => panic!("expected NeedsReconciliation on SSH disconnect, got {other:?}"),
    }
    match runtime
        .executor()
        .reconcile_step_from_store(&drop_step_id)
        .await
        .unwrap()
    {
        PersistedStepOutcome::MissingTerminal {
            transport_unverified,
            reason_code,
            ..
        } => {
            assert!(transport_unverified);
            assert_eq!(reason_code, BotReasonCode::ReconciliationPending);
        }
        other => panic!("expected MissingTerminal(transport_unverified=true), got {other:?}"),
    }

    // 2d. Cancel fails due to SSH disconnect -> ManagedCancelOutcome::Unverified (StopUnverified), NEVER Stopped!
    let bot_cdrop = bots
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "SSH Cancel Drop Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "cancel drop test".into(),
            rules: String::new(),
            workspace_id: remote_ws.id.clone(),
            coordinator: sample_target("c", "ssh:sim-linux:pi"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run_cdrop = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot_cdrop.id.clone(),
            request_id: "req-ssh-cancel-drop".into(),
            mode: BotRunMode::Answer,
            goal: "cancel drop".into(),
            expected_profile_revision: bot_cdrop.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
            base_commit: commit_a.clone(),
            base_branch: None,
            coordinator_step_title: "coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let cdrop_step = run_cdrop.steps[0].clone();
    let exec_cd = runtime.executor().clone();
    let req_cd = ExecuteBotStepRequest::new(
        cdrop_step.id.clone(),
        run_cdrop.id.clone(),
        remote_ws.id.clone(),
        Some("sim-linux".into()),
        commit_a.clone(),
        "SSH Cancel Drop".into(),
        "hold".into(),
    );
    let cd_handle = tokio::spawn(async move { exec_cd.execute_step(req_cd).await });
    timeout(Duration::from_secs(5), cancel_drop_started.notified())
        .await
        .unwrap();

    let cancel_out = runtime
        .executor()
        .cancel_step(&cdrop_step.id, Duration::from_secs(2))
        .await
        .unwrap();
    assert!(matches!(
        cancel_out,
        ManagedCancelOutcome::Unverified {
            reason_code: BotReasonCode::StopUnverified,
            ..
        }
    ));

    // 2e. Unreachable SSH host during worktree preparation -> TargetUnavailable, NO fallback!
    store
        .ssh_hosts()
        .save(&ssh_host("sim-offline", "offline-broken", true))
        .await
        .unwrap();
    let offline_ws = Workspace {
        id: "ws-sim-offline".into(),
        name: "Offline SSH".into(),
        path: remote_repo.to_string_lossy().into_owned(),
        ssh_host_id: Some("sim-offline".into()),
        is_git: true,
        default_provider: None,
        pinned: false,
        archived: false,
        created_at: 1,
        default_model: None,
        default_effort: None,
        default_approval_policy: None,
        default_use_worktree: None,
        additional_paths: vec![],
    };
    store.workspaces().insert(&offline_ws).await.unwrap();
    let p_offline = SimulatedRemoteProvider::new(
        "ssh:sim-offline:codex",
        RemoteTurnMode::Complete {
            reply: "unreachable".into(),
            write_file: None,
        },
    );
    runtime.register_provider(Arc::new(RemoteProviderHandle(Arc::clone(&p_offline))));
    let bot_off = bots
        .save_bot(BotSaveInput {
            id: None,
            expected_revision: None,
            name: "Offline SSH Bot".into(),
            avatar: BotAvatar::Bot,
            purpose: "offline test".into(),
            rules: String::new(),
            workspace_id: offline_ws.id.clone(),
            coordinator: sample_target("c", "ssh:sim-offline:codex"),
            workers: vec![],
            limits: BotLimits::default(),
            enabled: true,
            archived: false,
        })
        .await
        .unwrap();
    let run_off = bots
        .create_or_reuse_run(CreateBotRunInput {
            bot_id: bot_off.id.clone(),
            request_id: "req-ssh-offline".into(),
            mode: BotRunMode::Answer,
            goal: "offline".into(),
            expected_profile_revision: bot_off.revision,
            expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
            base_commit: commit_a.clone(),
            base_branch: None,
            coordinator_step_title: "coord".into(),
            run_id: None,
            coordinator_step_id: None,
            coordinator_task_id: None,
            coordinator_turn_id: None,
        })
        .await
        .unwrap()
        .run;
    let off_res = runtime
        .executor()
        .execute_step(ExecuteBotStepRequest::new(
            run_off.steps[0].id.clone(),
            run_off.id.clone(),
            offline_ws.id.clone(),
            Some("sim-offline".into()),
            commit_a.clone(),
            "Offline SSH".into(),
            "prompt".into(),
        ))
        .await
        .unwrap();
    match off_res {
        BotStepExecutionResult::Settled(s) => {
            assert_eq!(s.step.status, BotStepStatus::Failed);
            assert_eq!(s.step.reason_code, Some(BotReasonCode::TargetUnavailable));
            assert!(
                store
                    .tasks()
                    .get(s.step.task_id.as_deref().unwrap())
                    .await
                    .unwrap()
                    .is_none()
            );
        }
        other => panic!("expected Settled(TargetUnavailable), got {other:?}"),
    }
    assert_eq!(p_offline.start_count.load(Ordering::SeqCst), 0);

    // Abort watcher cleanly via runtime shutdown.
    cd_handle.abort();
    runtime.shutdown().await;
}
