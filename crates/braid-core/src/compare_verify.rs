//! Multi-agent comparison verification summary, controlled `braid.json` `scripts.check`
//! execution, output parsing, and SQLite persistence (contract v1.41).

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use braid_git::Git;
use braid_protocol::{
    CompareCandidateCheckStatus, CompareCandidateMetrics, CompareVerificationReport, Comparison,
    ProjectScriptKind, Task, TaskEvent, TaskId, TaskStatus,
};
use braid_store::Store;
use parking_lot::Mutex as SyncMutex;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex as AsyncMutex;
use tracing::warn;

use crate::error::{BraidError, Result};
use crate::event_bus::EventBus;
use crate::project_config;
use crate::support::{map_store_error, now_ms};
use crate::workspace::is_scratch_workspace_id;

/// Persistence key storing cached verification snapshots in SQLite (zero schema migration).
pub const COMPARE_VERIFICATIONS_CACHE_KEY: &str = "compare_verifications";

/// Maximum UTF-8 byte length persisted and returned for `check_log_tail`.
pub const CHECK_LOG_TAIL_MAX_BYTES: usize = 4096;

const MAX_CACHED_COMPARISONS: usize = 200;
const TRUNCATED_PREFIX: &str = "...(truncated)\n";

/// Dependencies required to summarize or verify a multi-agent comparison.
pub(crate) struct CompareVerifyContext<'a> {
    pub store: &'a Store,
    pub git: Option<&'a Git>,
    pub event_bus: &'a Arc<EventBus>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedVerifications {
    #[serde(default)]
    comparisons: HashMap<String, HashMap<String, CachedCandidateCheck>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CachedCandidateCheck {
    status: CompareCandidateCheckStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    log_tail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tests_passed: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    tests_total: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lint_warnings: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    skip_reason: Option<String>,
    #[serde(default)]
    updated_at: i64,
}

#[derive(Debug, Clone)]
enum ResolvedCheckConfig {
    Ready {
        root: PathBuf,
        sha256: String,
        command: String,
    },
    Unsupported {
        reason: String,
    },
}

/// Parsed test & lint metrics extracted from `scripts.check` output.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ParsedCheckOutput {
    pub tests_passed: Option<u32>,
    pub tests_total: Option<u32>,
    pub lint_warnings: Option<u32>,
    pub summary: String,
}

fn cache_write_lock() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

fn comparison_run_lock(db_path: &Path, comparison_id: &str) -> Arc<AsyncMutex<()>> {
    static LOCKS: OnceLock<SyncMutex<HashMap<String, Arc<AsyncMutex<()>>>>> = OnceLock::new();
    let map = LOCKS.get_or_init(|| SyncMutex::new(HashMap::new()));
    let key = format!("{}::{comparison_id}", db_path.display());
    let mut guard = map.lock();
    Arc::clone(
        guard
            .entry(key)
            .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
    )
}

/// Pure read-only verification summary: aggregates live turn duration, diff stats, total tokens,
/// configured `braid.json` `scripts.check`, and latest cached check results without running any
/// external commands.
pub(crate) async fn compare_verification_summary(
    ctx: CompareVerifyContext<'_>,
    comparison_id: &str,
) -> Result<CompareVerificationReport> {
    ctx.event_bus.flush().await;
    let comparison = load_comparison(ctx.store, comparison_id).await?;
    let resolved = resolve_check_config(ctx.store, ctx.git, &comparison).await?;
    let cached = load_cached_checks(ctx.store, &comparison.id).await?;
    build_report(ctx.store, &comparison, &resolved, &cached).await
}

/// User-triggered controlled verification: validates `braid.json` `scripts.check` via
/// `project_config`, runs the single validated command sequentially in each eligible candidate's
/// verified `task.cwd`, parses test/lint metrics & bounded log tail, persists results, and
/// returns the refreshed full [`CompareVerificationReport`].
pub(crate) async fn compare_run_verification(
    ctx: CompareVerifyContext<'_>,
    comparison_id: &str,
    candidate_task_ids: Option<Vec<TaskId>>,
) -> Result<CompareVerificationReport> {
    let run_lock = comparison_run_lock(&ctx.store.paths().database(), comparison_id);
    let _run_guard = run_lock.lock().await;

    ctx.event_bus.flush().await;
    let comparison = load_comparison(ctx.store, comparison_id).await?;

    let target_filter: Option<HashSet<String>> = match candidate_task_ids {
        Some(ids) if !ids.is_empty() => {
            let valid_ids: HashSet<&str> = comparison
                .entries
                .iter()
                .map(|entry| entry.task_id.as_str())
                .collect();
            for id in &ids {
                if !valid_ids.contains(id.as_str()) {
                    return Err(BraidError::new(
                        BraidError::NOT_FOUND,
                        format!("候选任务 '{id}' 不属于当前对比 '{comparison_id}'。"),
                    ));
                }
            }
            Some(ids.into_iter().collect())
        }
        _ => None,
    };

    let resolved = resolve_check_config(ctx.store, ctx.git, &comparison).await?;
    let mut updates: HashMap<String, CachedCandidateCheck> = HashMap::new();

    for entry in &comparison.entries {
        if let Some(filter) = &target_filter
            && !filter.contains(&entry.task_id)
        {
            continue;
        }

        let updated = match &resolved {
            ResolvedCheckConfig::Unsupported { reason } => CachedCandidateCheck {
                status: CompareCandidateCheckStatus::Unsupported,
                exit_code: None,
                duration_ms: None,
                command: None,
                summary: None,
                log_tail: None,
                tests_passed: None,
                tests_total: None,
                lint_warnings: None,
                skip_reason: Some(reason.clone()),
                updated_at: now_ms(),
            },
            ResolvedCheckConfig::Ready {
                root,
                sha256,
                command,
            } => {
                let maybe_task = ctx
                    .store
                    .tasks()
                    .get(&entry.task_id)
                    .await
                    .map_err(map_store_error)?;
                verify_single_candidate(maybe_task.as_ref(), root, sha256, command).await
            }
        };
        updates.insert(entry.task_id.clone(), updated);
    }

    let merged = save_cached_checks(ctx.store, &comparison.id, updates).await?;
    build_report(ctx.store, &comparison, &resolved, &merged).await
}

async fn verify_single_candidate(
    maybe_task: Option<&Task>,
    root: &Path,
    sha256: &str,
    command: &str,
) -> CachedCandidateCheck {
    let ts = now_ms();
    let Some(task) = maybe_task else {
        return skipped_check(Some(command.to_owned()), "关联候选任务已不存在。", ts);
    };
    if task.archived {
        return skipped_check(
            Some(command.to_owned()),
            "该候选会话已归档，已跳过验收。",
            ts,
        );
    }
    if task_is_active(&task.status) {
        return skipped_check(
            Some(command.to_owned()),
            "该候选仍在运行中，请等待本轮结束后再验收。",
            ts,
        );
    }
    if crate::ssh::provider_host(&task.provider).is_some() {
        return unsupported_check("SSH 远程候选暂不支持本地执行 braid.json 验收脚本。", ts);
    }

    let cwd = match validate_candidate_cwd(root, task).await {
        Ok(path) => path,
        Err(reason) => return unsupported_check(&reason, ts),
    };

    match project_config::run(root, &cwd, ProjectScriptKind::Check, sha256).await {
        Ok(result) => {
            let clean_output = strip_ansi(&result.output);
            let parsed = parse_check_output(&clean_output, result.exit_code);
            let log_tail = truncate_log_tail(&clean_output, CHECK_LOG_TAIL_MAX_BYTES);
            let status = if result.exit_code == 0 {
                CompareCandidateCheckStatus::Passed
            } else {
                CompareCandidateCheckStatus::Failed
            };
            CachedCandidateCheck {
                status,
                exit_code: Some(result.exit_code),
                duration_ms: Some(u64::from(result.duration_ms)),
                command: Some(command.to_owned()),
                summary: Some(parsed.summary),
                log_tail: (!log_tail.is_empty()).then_some(log_tail),
                tests_passed: parsed.tests_passed,
                tests_total: parsed.tests_total,
                lint_warnings: parsed.lint_warnings,
                skip_reason: None,
                updated_at: now_ms(),
            }
        }
        Err(err) => {
            let log_tail = truncate_log_tail(&err.message, CHECK_LOG_TAIL_MAX_BYTES);
            CachedCandidateCheck {
                status: CompareCandidateCheckStatus::Failed,
                exit_code: None,
                duration_ms: None,
                command: Some(command.to_owned()),
                summary: Some(err.message.clone()),
                log_tail: (!log_tail.is_empty()).then_some(log_tail),
                tests_passed: None,
                tests_total: None,
                lint_warnings: None,
                skip_reason: None,
                updated_at: now_ms(),
            }
        }
    }
}

async fn validate_candidate_cwd(root: &Path, task: &Task) -> std::result::Result<PathBuf, String> {
    let allowed_base = task
        .worktree
        .as_ref()
        .map(|wt| PathBuf::from(&wt.path))
        .unwrap_or_else(|| root.to_path_buf());
    let base_canon = tokio::fs::canonicalize(&allowed_base)
        .await
        .map_err(|_| "候选工作树或项目目录不存在，无法执行验收脚本。".to_owned())?;
    let cwd_canon = tokio::fs::canonicalize(&task.cwd)
        .await
        .map_err(|_| "候选工作目录不存在，无法执行验收脚本。".to_owned())?;
    if !crate::support::path_starts_with(&cwd_canon, &base_canon) {
        return Err("候选工作目录超出项目或 Worktree 允许边界，已拒绝执行。".to_owned());
    }
    Ok(crate::support::strip_windows_verbatim(cwd_canon))
}

async fn load_comparison(store: &Store, comparison_id: &str) -> Result<Comparison> {
    store
        .comparisons()
        .get(comparison_id)
        .await
        .map_err(map_store_error)?
        .ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("Comparison '{comparison_id}' not found"),
            )
        })
}

async fn resolve_check_config(
    store: &Store,
    git: Option<&Git>,
    comparison: &Comparison,
) -> Result<ResolvedCheckConfig> {
    if is_scratch_workspace_id(&comparison.workspace_id) {
        return Ok(ResolvedCheckConfig::Unsupported {
            reason: "纯文本对比没有关联本地项目目录，无法运行 braid.json 验收脚本。".to_owned(),
        });
    }
    let Some(workspace) = store
        .workspaces()
        .get(&comparison.workspace_id)
        .await
        .map_err(map_store_error)?
    else {
        return Ok(ResolvedCheckConfig::Unsupported {
            reason: "所属工作区不存在，无法运行验收脚本。".to_owned(),
        });
    };
    if workspace.ssh_host_id.is_some() {
        return Ok(ResolvedCheckConfig::Unsupported {
            reason: "SSH 远程工作区暂不支持本地执行 braid.json 验收脚本。".to_owned(),
        });
    }

    let mut root = PathBuf::from(&workspace.path);
    if workspace.is_git
        && let Some(git) = git
        && let Ok(repo_root) = git.repo_root(&root).await
    {
        root = repo_root;
    }

    match project_config::info(&root).await {
        Ok(Some(info)) => match info.check_command {
            Some(command) => Ok(ResolvedCheckConfig::Ready {
                root,
                sha256: info.sha256,
                command,
            }),
            None => Ok(ResolvedCheckConfig::Unsupported {
                reason: "项目 braid.json 未配置 scripts.check 验收脚本。".to_owned(),
            }),
        },
        Ok(None) => Ok(ResolvedCheckConfig::Unsupported {
            reason: "项目根目录未配置 braid.json（请配置 scripts.check 以启用自动验收）。"
                .to_owned(),
        }),
        Err(err) => Ok(ResolvedCheckConfig::Unsupported {
            reason: format!("无法解析项目 braid.json：{}", err.message),
        }),
    }
}

async fn build_report(
    store: &Store,
    comparison: &Comparison,
    resolved: &ResolvedCheckConfig,
    cached: &HashMap<String, CachedCandidateCheck>,
) -> Result<CompareVerificationReport> {
    let configured_command = match resolved {
        ResolvedCheckConfig::Ready { command, .. } => Some(command.clone()),
        ResolvedCheckConfig::Unsupported { .. } => None,
    };

    let mut entries = comparison.entries.clone();
    entries.sort_by_key(|entry| entry.position);

    let mut candidates = Vec::with_capacity(entries.len());
    for entry in entries {
        let maybe_task = store
            .tasks()
            .get(&entry.task_id)
            .await
            .map_err(map_store_error)?;

        let (duration_ms, total_tokens) = match maybe_task.as_ref() {
            Some(task) => collect_task_turn_metrics(store, task).await?,
            None => (None, 0),
        };

        let cached_entry = cached.get(&entry.task_id);
        let (
            check_status,
            check_exit_code,
            check_duration_ms,
            check_command,
            check_summary,
            check_log_tail,
            tests_passed,
            tests_total,
            lint_warnings,
            skip_reason,
        ) = resolve_candidate_check_fields(maybe_task.as_ref(), resolved, cached_entry);

        candidates.push(CompareCandidateMetrics {
            task_id: entry.task_id,
            provider: maybe_task
                .as_ref()
                .map(|t| t.provider.clone())
                .unwrap_or_else(|| "unknown".to_owned()),
            model: maybe_task.as_ref().and_then(|t| t.model.clone()),
            label: entry.label,
            position: entry.position,
            task_status: maybe_task
                .as_ref()
                .map(|t| t.status.clone())
                .unwrap_or(TaskStatus::Disconnected),
            duration_ms,
            files_changed: maybe_task.as_ref().map(|t| t.diff_stats.files).unwrap_or(0),
            additions: maybe_task
                .as_ref()
                .map(|t| t.diff_stats.additions)
                .unwrap_or(0),
            deletions: maybe_task
                .as_ref()
                .map(|t| t.diff_stats.deletions)
                .unwrap_or(0),
            total_tokens,
            check_status,
            check_exit_code,
            check_duration_ms,
            check_command,
            check_summary,
            check_log_tail,
            tests_passed,
            tests_total,
            lint_warnings,
            skip_reason,
        });
    }

    Ok(CompareVerificationReport {
        comparison_id: comparison.id.clone(),
        workspace_id: comparison.workspace_id.clone(),
        check_command: configured_command,
        generated_at: now_ms(),
        candidates,
    })
}

#[allow(clippy::type_complexity)]
fn resolve_candidate_check_fields(
    maybe_task: Option<&Task>,
    resolved: &ResolvedCheckConfig,
    cached: Option<&CachedCandidateCheck>,
) -> (
    CompareCandidateCheckStatus,
    Option<i32>,
    Option<u64>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<u32>,
    Option<u32>,
    Option<u32>,
    Option<String>,
) {
    if let Some(entry) = cached {
        // Keep previously passed/failed results visible across reloads; refresh unsupported/skipped
        // dynamically when the workspace or task state changes cleanly.
        let preserve_cached = matches!(
            entry.status,
            CompareCandidateCheckStatus::Passed | CompareCandidateCheckStatus::Failed
        ) || matches!(resolved, ResolvedCheckConfig::Unsupported { .. });
        if preserve_cached {
            return (
                entry.status,
                entry.exit_code,
                entry.duration_ms,
                entry.command.clone().or_else(|| match resolved {
                    ResolvedCheckConfig::Ready { command, .. } => Some(command.clone()),
                    ResolvedCheckConfig::Unsupported { .. } => None,
                }),
                entry.summary.clone(),
                entry.log_tail.clone(),
                entry.tests_passed,
                entry.tests_total,
                entry.lint_warnings,
                entry.skip_reason.clone(),
            );
        }
    }

    match resolved {
        ResolvedCheckConfig::Unsupported { reason } => (
            CompareCandidateCheckStatus::Unsupported,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            None,
            Some(reason.clone()),
        ),
        ResolvedCheckConfig::Ready { command, .. } => {
            let Some(task) = maybe_task else {
                return (
                    CompareCandidateCheckStatus::Skipped,
                    None,
                    None,
                    Some(command.clone()),
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some("关联候选任务已不存在。".to_owned()),
                );
            };
            if task.archived {
                return (
                    CompareCandidateCheckStatus::Skipped,
                    None,
                    None,
                    Some(command.clone()),
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some("该候选会话已归档，已跳过验收。".to_owned()),
                );
            }
            if task_is_active(&task.status) {
                return (
                    CompareCandidateCheckStatus::Skipped,
                    None,
                    None,
                    Some(command.clone()),
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some("该候选仍在运行中，请等待本轮结束后再验收。".to_owned()),
                );
            }
            if crate::ssh::provider_host(&task.provider).is_some() {
                return (
                    CompareCandidateCheckStatus::Unsupported,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    None,
                    Some("SSH 远程候选暂不支持本地执行 braid.json 验收脚本。".to_owned()),
                );
            }
            (
                CompareCandidateCheckStatus::NotRun,
                None,
                None,
                Some(command.clone()),
                None,
                None,
                None,
                None,
                None,
                None,
            )
        }
    }
}

async fn collect_task_turn_metrics(store: &Store, task: &Task) -> Result<(Option<u64>, u64)> {
    let turns = store
        .turns()
        .list_by_task(&task.id)
        .await
        .map_err(map_store_error)?;

    if !turns.is_empty() {
        let mut total_duration = 0u64;
        let mut has_completed = false;
        let mut total_tokens = 0u64;

        for turn in &turns {
            if let Some(ended_at) = turn.ended_at {
                has_completed = true;
                if ended_at >= turn.started_at {
                    total_duration =
                        total_duration.saturating_add((ended_at - turn.started_at) as u64);
                }
            }
            if let Some(usage) = &turn.usage {
                let input = usage.input.max(usage.cached.unwrap_or(0));
                total_tokens = total_tokens
                    .saturating_add(input)
                    .saturating_add(usage.output);
            }
        }

        // Fall back to TurnCompleted events if persisted turns lack duration or usage.
        if (!has_completed || total_tokens == 0) && task.last_event_seq > 0 {
            let (ev_duration, ev_tokens) = collect_event_turn_metrics(store, task).await?;
            let final_duration = if has_completed {
                Some(total_duration)
            } else {
                ev_duration
            };
            return Ok((final_duration, total_tokens.max(ev_tokens)));
        }
        return Ok((has_completed.then_some(total_duration), total_tokens));
    }

    if task.last_event_seq > 0 {
        return collect_event_turn_metrics(store, task).await;
    }

    Ok((None, 0))
}

async fn collect_event_turn_metrics(store: &Store, task: &Task) -> Result<(Option<u64>, u64)> {
    let mut cursor = 0u64;
    let mut total_duration = 0u64;
    let mut has_completed = false;
    let mut total_tokens = 0u64;

    while cursor < task.last_event_seq {
        let page = store
            .events()
            .after(&task.id, cursor, 500)
            .await
            .map_err(map_store_error)?;
        let Some(last) = page.last() else {
            break;
        };
        cursor = last.seq;
        for env in page {
            if let TaskEvent::TurnCompleted {
                usage, duration_ms, ..
            } = env.event
            {
                has_completed = true;
                total_duration = total_duration.saturating_add(duration_ms);
                if let Some(usage) = usage {
                    let input = usage.input.max(usage.cached.unwrap_or(0));
                    total_tokens = total_tokens
                        .saturating_add(input)
                        .saturating_add(usage.output);
                }
            }
        }
    }

    Ok((has_completed.then_some(total_duration), total_tokens))
}

async fn load_cached_checks(
    store: &Store,
    comparison_id: &str,
) -> Result<HashMap<String, CachedCandidateCheck>> {
    let doc = read_persisted_verifications(store).await?;
    Ok(doc
        .comparisons
        .get(comparison_id)
        .cloned()
        .unwrap_or_default())
}

async fn save_cached_checks(
    store: &Store,
    comparison_id: &str,
    updates: HashMap<String, CachedCandidateCheck>,
) -> Result<HashMap<String, CachedCandidateCheck>> {
    let _guard = cache_write_lock().lock().await;
    let mut doc = read_persisted_verifications(store).await?;
    let entry = doc.comparisons.entry(comparison_id.to_owned()).or_default();
    for (task_id, value) in updates {
        entry.insert(task_id, value);
    }
    let snapshot = entry.clone();

    if doc.comparisons.len() > MAX_CACHED_COMPARISONS {
        let mut ranked: Vec<(String, i64)> = doc
            .comparisons
            .iter()
            .map(|(cmp_id, tasks)| {
                let latest = tasks
                    .values()
                    .map(|item| item.updated_at)
                    .max()
                    .unwrap_or(0);
                (cmp_id.clone(), latest)
            })
            .collect();
        ranked.sort_by_key(|(_, ts)| *ts);
        let remove_count = doc.comparisons.len().saturating_sub(MAX_CACHED_COMPARISONS);
        for (stale_id, _) in ranked.into_iter().take(remove_count) {
            if stale_id != comparison_id {
                doc.comparisons.remove(&stale_id);
            }
        }
    }

    let encoded = serde_json::to_value(&doc)
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
    store
        .provider_configs()
        .set(COMPARE_VERIFICATIONS_CACHE_KEY, &encoded)
        .await
        .map_err(map_store_error)?;
    Ok(snapshot)
}

async fn read_persisted_verifications(store: &Store) -> Result<PersistedVerifications> {
    let Some(raw) = store
        .provider_configs()
        .get(COMPARE_VERIFICATIONS_CACHE_KEY)
        .await
        .map_err(map_store_error)?
    else {
        return Ok(PersistedVerifications::default());
    };
    match serde_json::from_value::<PersistedVerifications>(raw) {
        Ok(doc) => Ok(doc),
        Err(err) => {
            warn!(
                error = %err,
                "Stored compare_verifications cache had unexpected shape; resetting cache"
            );
            Ok(PersistedVerifications::default())
        }
    }
}

fn skipped_check(command: Option<String>, reason: &str, updated_at: i64) -> CachedCandidateCheck {
    CachedCandidateCheck {
        status: CompareCandidateCheckStatus::Skipped,
        exit_code: None,
        duration_ms: None,
        command,
        summary: None,
        log_tail: None,
        tests_passed: None,
        tests_total: None,
        lint_warnings: None,
        skip_reason: Some(reason.to_owned()),
        updated_at,
    }
}

fn unsupported_check(reason: &str, updated_at: i64) -> CachedCandidateCheck {
    CachedCandidateCheck {
        status: CompareCandidateCheckStatus::Unsupported,
        exit_code: None,
        duration_ms: None,
        command: None,
        summary: None,
        log_tail: None,
        tests_passed: None,
        tests_total: None,
        lint_warnings: None,
        skip_reason: Some(reason.to_owned()),
        updated_at,
    }
}

fn task_is_active(status: &TaskStatus) -> bool {
    matches!(
        status,
        TaskStatus::Starting | TaskStatus::Running | TaskStatus::AwaitingApproval
    )
}

/// Strips ANSI CSI/OSC escape sequences from command output before parsing and display.
pub fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(next) = chars.next() {
                        if next == '\x07' || (next == '\x1b' && chars.peek().copied() == Some('\\'))
                        {
                            if next == '\x1b' {
                                chars.next();
                            }
                            break;
                        }
                    }
                }
                _ => {}
            }
        } else {
            out.push(ch);
        }
    }
    out
}

/// Redacts secrets, strips ANSI codes, and bounds log output to at most `max_bytes` UTF-8 bytes
/// preserving the tail end of the log.
pub fn truncate_log_tail(raw: &str, max_bytes: usize) -> String {
    let clean = project_config::redact(&strip_ansi(raw));
    let trimmed = clean.trim();
    if trimmed.is_empty() || max_bytes == 0 {
        return String::new();
    }
    if trimmed.len() <= max_bytes {
        return trimmed.to_owned();
    }
    if max_bytes <= TRUNCATED_PREFIX.len() {
        let start = trimmed.ceil_char_boundary(trimmed.len().saturating_sub(max_bytes));
        return trimmed[start..].to_owned();
    }
    let tail_budget = max_bytes - TRUNCATED_PREFIX.len();
    let start = trimmed.ceil_char_boundary(trimmed.len().saturating_sub(tail_budget));
    format!("{TRUNCATED_PREFIX}{}", &trimmed[start..])
}

/// Parses test pass/total counts and lint/compiler warning counts from common tool outputs
/// (Cargo, Vitest, Jest, Pytest, Biome, ESLint) without external regex dependencies.
pub fn parse_check_output(raw_output: &str, exit_code: i32) -> ParsedCheckOutput {
    let clean = strip_ansi(raw_output);
    let lines: Vec<&str> = clean.lines().map(str::trim).collect();

    let (tests_passed, tests_total) = parse_test_counts(&lines);
    let lint_warnings = parse_lint_warnings(&lines);

    let summary = format_check_summary(tests_passed, tests_total, lint_warnings, exit_code);
    ParsedCheckOutput {
        tests_passed,
        tests_total,
        lint_warnings,
        summary,
    }
}

fn parse_test_counts(lines: &[&str]) -> (Option<u32>, Option<u32>) {
    // 1. Cargo test (`test result: ok. 12 passed; 0 failed; ...`) — sum across workspace crates.
    let mut cargo_passed = 0u32;
    let mut cargo_failed = 0u32;
    let mut saw_cargo = false;
    for line in lines {
        if let Some(rest) = line.strip_prefix("test result:") {
            let passed = extract_number_before(rest, "passed");
            let failed = extract_number_before(rest, "failed");
            if passed.is_some() || failed.is_some() {
                saw_cargo = true;
                cargo_passed = cargo_passed.saturating_add(passed.unwrap_or(0));
                cargo_failed = cargo_failed.saturating_add(failed.unwrap_or(0));
            }
        }
    }
    if saw_cargo {
        return (
            Some(cargo_passed),
            Some(cargo_passed.saturating_add(cargo_failed)),
        );
    }

    // 2. Vitest (`Tests  2 failed | 12 passed (14)` or `Tests  14 passed (14)`).
    let mut vitest_result: Option<(u32, u32)> = None;
    for line in lines {
        if let Some(rest) = line.strip_prefix("Tests")
            && !rest.starts_with(':')
            && rest.chars().next().is_some_and(char::is_whitespace)
        {
            let passed = extract_number_before(rest, "passed");
            let failed = extract_number_before(rest, "failed");
            if passed.is_some() || failed.is_some() {
                let p = passed.unwrap_or(0);
                let f = failed.unwrap_or(0);
                let total = extract_parenthesized_number(rest)
                    .filter(|t| *t >= p.saturating_add(f))
                    .unwrap_or_else(|| p.saturating_add(f));
                vitest_result = Some((p, total));
            }
        }
    }
    if let Some((p, t)) = vitest_result {
        return (Some(p), Some(t));
    }

    // 3. Jest (`Tests:       2 failed, 10 passed, 12 total`).
    let mut jest_result: Option<(u32, u32)> = None;
    for line in lines {
        if let Some(rest) = line.strip_prefix("Tests:") {
            let passed = extract_number_before(rest, "passed");
            let failed = extract_number_before(rest, "failed");
            let total = extract_number_before(rest, "total");
            if passed.is_some() || failed.is_some() || total.is_some() {
                let p = passed.unwrap_or(0);
                let f = failed.unwrap_or(0);
                let t = total.unwrap_or_else(|| p.saturating_add(f));
                jest_result = Some((p, t));
            }
        }
    }
    if let Some((p, t)) = jest_result {
        return (Some(p), Some(t));
    }

    // 4. Pytest (`=== 2 failed, 10 passed, 3 warnings in 1.24s ===`).
    let mut pytest_result: Option<(u32, u32)> = None;
    for line in lines {
        let stripped = line.trim_matches(|c: char| c == '=' || c.is_whitespace());
        if stripped.contains(" in ")
            && stripped.ends_with('s')
            && (stripped.contains("passed") || stripped.contains("failed"))
        {
            let passed = extract_number_before(stripped, "passed");
            let failed = extract_number_before(stripped, "failed");
            let errors = extract_number_before(stripped, "error")
                .or_else(|| extract_number_before(stripped, "errors"));
            if passed.is_some() || failed.is_some() {
                let p = passed.unwrap_or(0);
                let f = failed.unwrap_or(0).saturating_add(errors.unwrap_or(0));
                pytest_result = Some((p, p.saturating_add(f)));
            }
        }
    }
    if let Some((p, t)) = pytest_result {
        return (Some(p), Some(t));
    }

    // 5. Generic fallback (`PASS foo.spec.ts (5 passed)` / `3 passed, 1 failed`).
    let mut fallback: Option<(u32, u32)> = None;
    for line in lines {
        let lower = line.to_ascii_lowercase();
        if lower.contains("passed") || lower.contains("failed") {
            let passed = extract_number_before(&lower, "passed");
            let failed = extract_number_before(&lower, "failed");
            if passed.is_some() || failed.is_some() {
                let p = passed.unwrap_or(0);
                let f = failed.unwrap_or(0);
                fallback = Some((p, p.saturating_add(f)));
            }
        }
    }
    if let Some((p, t)) = fallback {
        return (Some(p), Some(t));
    }

    (None, None)
}

fn parse_lint_warnings(lines: &[&str]) -> Option<u32> {
    let mut total_warnings = 0u32;
    let mut saw_signal = false;

    // Cargo summary lines: `warning: \`crate\` (lib) generated 3 warnings`
    let mut cargo_summary_warnings = 0u32;
    let mut saw_cargo_summary = false;
    let mut raw_warning_lines = 0u32;

    for line in lines {
        let lower = line.to_ascii_lowercase();

        // Cargo generated N warnings summary
        if lower.starts_with("warning:")
            && lower.contains(" generated ")
            && let Some(count) = extract_number_before(&lower, "warning")
                .or_else(|| extract_number_before(&lower, "warnings"))
        {
            saw_cargo_summary = true;
            cargo_summary_warnings = cargo_summary_warnings.saturating_add(count);
            continue;
        }

        // Biome: `Found N warnings.` / `Found 1 warning.` / `Found 2 errors and 3 warnings.`
        if lower.contains("found ")
            && lower.contains("warning")
            && let Some(count) = extract_number_before(&lower, "warnings")
                .or_else(|| extract_number_before(&lower, "warning"))
        {
            saw_signal = true;
            total_warnings = total_warnings.saturating_add(count);
            continue;
        }

        // Biome clean pass: `Checked N files in ...`
        if lower.starts_with("checked ") && lower.contains(" file") {
            saw_signal = true;
            continue;
        }

        // ESLint: `✖ 5 problems (2 errors, 3 warnings)` or `0 errors, 2 warnings`
        if (lower.contains("problems") || lower.contains("error"))
            && lower.contains("warning")
            && let Some(count) = extract_number_before(&lower, "warnings")
                .or_else(|| extract_number_before(&lower, "warning"))
        {
            saw_signal = true;
            total_warnings = total_warnings.saturating_add(count);
            continue;
        }

        // Pytest summary: `=== 1 failed, 7 passed, 2 warnings in 0.42s ===`
        let stripped = lower.trim_matches(|c: char| c == '=' || c.is_whitespace());
        if stripped.contains(" in ")
            && stripped.ends_with('s')
            && stripped.contains("warning")
            && let Some(count) = extract_number_before(stripped, "warnings")
                .or_else(|| extract_number_before(stripped, "warning"))
        {
            saw_signal = true;
            total_warnings = total_warnings.saturating_add(count);
            continue;
        }

        // Individual rustc/clippy/tsc diagnostic warnings (`warning: ...` or `warning[...]: ...`).
        if (lower.starts_with("warning:") || lower.starts_with("warning["))
            && !lower.contains("some diagnostics omitted")
            && !lower.contains("build failed")
            && !lower.contains("run with")
        {
            raw_warning_lines = raw_warning_lines.saturating_add(1);
        }
    }

    if saw_cargo_summary {
        saw_signal = true;
        total_warnings = total_warnings.saturating_add(cargo_summary_warnings);
    } else if raw_warning_lines > 0 {
        saw_signal = true;
        total_warnings = total_warnings.saturating_add(raw_warning_lines);
    }

    saw_signal.then_some(total_warnings)
}

fn extract_number_before(text: &str, keyword: &str) -> Option<u32> {
    let tokens: Vec<&str> = text
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|tok| !tok.is_empty())
        .collect();
    for pair in tokens.windows(2) {
        if pair[1].eq_ignore_ascii_case(keyword)
            && let Ok(num) = pair[0].parse::<u32>()
        {
            return Some(num);
        }
    }
    None
}

fn extract_parenthesized_number(text: &str) -> Option<u32> {
    let open = text.rfind('(')?;
    let close = text[open + 1..].find(')')?;
    text[open + 1..open + 1 + close].trim().parse::<u32>().ok()
}

fn format_check_summary(
    tests_passed: Option<u32>,
    tests_total: Option<u32>,
    lint_warnings: Option<u32>,
    exit_code: i32,
) -> String {
    let mut parts = Vec::new();
    if let (Some(passed), Some(total)) = (tests_passed, tests_total) {
        parts.push(format!("{passed}/{total} tests passed"));
    }
    if let Some(warnings) = lint_warnings
        && warnings > 0
    {
        parts.push(format!(
            "{warnings} warning{}",
            if warnings == 1 { "" } else { "s" }
        ));
    }
    if parts.is_empty() {
        if exit_code == 0 {
            "Passed (exit 0)".to_owned()
        } else {
            format!("Failed (exit {exit_code})")
        }
    } else if exit_code != 0 && tests_passed == tests_total {
        format!("{} (exit {exit_code})", parts.join(" · "))
    } else {
        parts.join(" · ")
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::Arc;
    use std::time::Duration;

    use async_trait::async_trait;
    use braid_protocol::{
        ApprovalPolicy, CompareCandidateInput, ContentBlock, CreateComparisonInput, ModelInfo,
        ProviderCapabilities, ProviderInfo, ProviderStatus, ProviderUsage, StopReason, TaskEvent,
        TaskStatus, TokenUsage, TurnId, Workspace,
    };
    use braid_store::Store;

    use super::*;
    use crate::BraidCore;
    use crate::provider::{EventSink, Provider, ProviderSession, SessionSpec};

    struct StubProvider {
        id: String,
        hold_turn: bool,
    }

    struct StubSession {
        session_id: String,
        hold_turn: bool,
        sink: EventSink,
    }

    impl StubProvider {
        fn new(id: &str, hold_turn: bool) -> Self {
            Self {
                id: id.into(),
                hold_turn,
            }
        }
    }

    #[async_trait]
    impl Provider for StubProvider {
        fn id(&self) -> String {
            self.id.clone()
        }

        fn display_name(&self) -> &str {
            &self.id
        }

        async fn probe(&self) -> ProviderInfo {
            ProviderInfo {
                id: self.id.clone(),
                display_name: self.id.clone(),
                status: ProviderStatus::Ready,
                version: Some("1.0.0".into()),
                executable: Some("stub".into()),
                capabilities: ProviderCapabilities {
                    load_session: true,
                    set_model: true,
                    set_mode: true,
                    images: false,
                    slash_commands: false,
                    plan: false,
                    usage: false,
                },
                status_detail: None,
            }
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            Ok(Vec::new())
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            Ok(None)
        }

        async fn start(
            &self,
            spec: SessionSpec,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            Ok(Box::new(StubSession {
                session_id: format!("sess-{}", spec.task_id),
                hold_turn: self.hold_turn,
                sink,
            }))
        }

        async fn resume(
            &self,
            spec: SessionSpec,
            _provider_session_id: &str,
            sink: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            self.start(spec, sink).await
        }
    }

    #[async_trait]
    impl ProviderSession for StubSession {
        fn provider_session_id(&self) -> &str {
            &self.session_id
        }

        async fn prompt(&self, turn_id: TurnId, content: Vec<ContentBlock>) -> Result<()> {
            if self.hold_turn {
                return Ok(());
            }
            let sink = self.sink.clone();
            tokio::spawn(async move {
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::TurnStarted {
                        turn_id: turn_id.clone(),
                        content,
                    },
                );
                sink.emit(
                    Some(turn_id.clone()),
                    TaskEvent::TurnCompleted {
                        turn_id,
                        stop_reason: StopReason::EndTurn,
                        usage: Some(TokenUsage {
                            input: 1200,
                            output: 300,
                            cached: Some(400),
                            reasoning: Some(50),
                        }),
                        duration_ms: 420,
                    },
                );
            });
            Ok(())
        }

        async fn cancel(&self) -> Result<()> {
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

    async fn wait_for_status(core: &BraidCore, task_id: &str, expected: TaskStatus) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if core.task_get(task_id).await.unwrap().status == expected {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("timed out waiting for task status");
    }

    #[test]
    fn parse_check_output_extracts_cargo_vitest_jest_pytest_and_lint_counts() {
        let cargo_out = "\
warning: `crate-a` (lib) generated 2 warnings\n\
test result: ok. 7 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out\n\
warning: `crate-b` (bin) generated 1 warning\n\
test result: FAILED. 3 passed; 2 failed; 0 ignored; 0 measured; 0 filtered out\n";
        let cargo = parse_check_output(cargo_out, 101);
        assert_eq!(cargo.tests_passed, Some(10));
        assert_eq!(cargo.tests_total, Some(12));
        assert_eq!(cargo.lint_warnings, Some(3));
        assert_eq!(cargo.summary, "10/12 tests passed · 3 warnings");

        let vitest_out = "\x1b[32m✓\x1b[0m src/a.test.ts\n\
Test Files  1 failed | 2 passed (3)\n\
      Tests  2 failed | 12 passed (14)\n\
Found 4 warnings.\n";
        let vitest = parse_check_output(vitest_out, 1);
        assert_eq!(vitest.tests_passed, Some(12));
        assert_eq!(vitest.tests_total, Some(14));
        assert_eq!(vitest.lint_warnings, Some(4));

        let jest_out =
            "Tests:       1 failed, 9 passed, 10 total\n✖ 3 problems (1 error, 2 warnings)\n";
        let jest = parse_check_output(jest_out, 1);
        assert_eq!(jest.tests_passed, Some(9));
        assert_eq!(jest.tests_total, Some(10));
        assert_eq!(jest.lint_warnings, Some(2));

        let pytest_out = "============= 1 failed, 8 passed, 2 warnings in 0.84s =============";
        let pytest = parse_check_output(pytest_out, 1);
        assert_eq!(pytest.tests_passed, Some(8));
        assert_eq!(pytest.tests_total, Some(9));
        assert_eq!(pytest.lint_warnings, Some(2));

        let clean_biome = "Checked 24 files in 35ms. No fixes applied.\nTests  6 passed (6)";
        let clean = parse_check_output(clean_biome, 0);
        assert_eq!(clean.tests_passed, Some(6));
        assert_eq!(clean.tests_total, Some(6));
        assert_eq!(clean.lint_warnings, Some(0));
        assert_eq!(clean.summary, "6/6 tests passed");
    }

    #[test]
    fn truncate_log_tail_enforces_byte_limit_and_redacts_secrets() {
        let noisy = format!(
            "API_KEY=super-secret-value\n{}FINAL_TAIL_MARKER",
            "中".repeat(2500)
        );
        let tail = truncate_log_tail(&noisy, 512);
        assert!(tail.len() <= 512);
        assert!(tail.starts_with(TRUNCATED_PREFIX));
        assert!(tail.ends_with("FINAL_TAIL_MARKER"));
        assert!(!tail.contains("super-secret-value"));

        let short_secret = "Authorization: Bearer tok_12345\nTests 2 passed (2)";
        let redacted = truncate_log_tail(short_secret, CHECK_LOG_TAIL_MAX_BYTES);
        assert!(redacted.contains("[redacted]"));
        assert!(!redacted.contains("tok_12345"));
    }

    #[tokio::test]
    async fn run_verification_pass_fail_log_truncation_and_persistence_across_reopen() {
        let dir = tempfile::Builder::new()
            .prefix("对比 验收 ")
            .tempdir()
            .unwrap();
        let repo = dir.path().join("project");
        let store_dir = dir.path().join("store");
        fs::create_dir_all(&repo).unwrap();

        // Prepare a fake check script output file > CHECK_LOG_TAIL_MAX_BYTES so we test log truncation.
        let large_pass_log = format!(
            "{}\nChecked 18 files in 40ms. No fixes applied.\nTests  5 passed (5)\nTAIL_OK_END",
            "A".repeat(8000)
        );
        fs::write(repo.join("check_out.txt"), &large_pass_log).unwrap();

        #[cfg(unix)]
        let pass_cmd = "cat check_out.txt";
        #[cfg(windows)]
        let pass_cmd = "type check_out.txt";

        fs::write(
            repo.join("braid.json"),
            format!(r#"{{"scripts":{{"check":"{pass_cmd}"}}}}"#),
        )
        .unwrap();

        let store = Store::open_in(&store_dir).await.unwrap();
        let core = BraidCore::with_git(store, None);
        core.register_provider(Arc::new(StubProvider::new("agy", false)));
        core.register_provider(Arc::new(StubProvider::new("codex", false)));

        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let cmp = core
            .compare_create(CreateComparisonInput {
                workspace_id: ws.id.clone(),
                title: Some("验收测试对比".into()),
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                initial_prompt: vec![ContentBlock::Text {
                    text: "请实现功能".into(),
                }],
                candidates: vec![
                    CompareCandidateInput {
                        provider: "agy".into(),
                        model: Some("gemini-4-neon".into()),
                        mode: None,
                        effort: None,
                        label: Some("方案甲".into()),
                    },
                    CompareCandidateInput {
                        provider: "codex".into(),
                        model: Some("gpt-5.3-codex".into()),
                        mode: None,
                        effort: None,
                        label: Some("方案乙".into()),
                    },
                ],
            })
            .await
            .unwrap();

        for entry in &cmp.entries {
            wait_for_status(&core, &entry.task_id, TaskStatus::Idle).await;
        }

        // 1. Read-only summary reports NotRun + token count without executing scripts.
        let initial = core.compare_verification_summary(&cmp.id).await.unwrap();
        assert_eq!(initial.check_command.as_deref(), Some(pass_cmd));
        assert_eq!(initial.candidates.len(), 2);
        assert_eq!(
            initial.candidates[0].check_status,
            CompareCandidateCheckStatus::NotRun
        );
        assert_eq!(initial.candidates[0].total_tokens, 1500);

        // 2. Run verification for all candidates -> both pass, log tail is bounded <= 4096 bytes.
        let passed_report = core.compare_run_verification(&cmp.id, None).await.unwrap();
        for c in &passed_report.candidates {
            assert_eq!(c.check_status, CompareCandidateCheckStatus::Passed);
            assert_eq!(c.check_exit_code, Some(0));
            assert_eq!(c.tests_passed, Some(5));
            assert_eq!(c.tests_total, Some(5));
            assert_eq!(c.lint_warnings, Some(0));
            let tail = c.check_log_tail.as_deref().unwrap();
            assert!(tail.len() <= CHECK_LOG_TAIL_MAX_BYTES);
            assert!(tail.starts_with(TRUNCATED_PREFIX));
            assert!(tail.ends_with("TAIL_OK_END"));
        }

        // 3. Switch check script to a failing command and re-run ONLY candidate 0.
        // Candidate 1 must retain its persisted Passed result!
        #[cfg(unix)]
        let fail_cmd = "false";
        #[cfg(windows)]
        let fail_cmd = "exit /b 1";
        fs::write(
            repo.join("braid.json"),
            format!(r#"{{"scripts":{{"check":"{fail_cmd}"}}}}"#),
        )
        .unwrap();

        let first_id = cmp.entries[0].task_id.clone();
        let partial_report = core
            .compare_run_verification(&cmp.id, Some(vec![first_id.clone()]))
            .await
            .unwrap();
        assert_eq!(
            partial_report.candidates[0].check_status,
            CompareCandidateCheckStatus::Failed
        );
        assert_ne!(partial_report.candidates[0].check_exit_code, Some(0));
        assert_eq!(
            partial_report.candidates[1].check_status,
            CompareCandidateCheckStatus::Passed
        );
        assert_eq!(partial_report.candidates[1].tests_passed, Some(5));

        core.shutdown().await;
        drop(core);

        // 4. Reopen Store from disk -> persisted verification results survive restart!
        let reopened_store = Store::open_in(&store_dir).await.unwrap();
        let reopened_core = BraidCore::with_git(reopened_store, None);
        let reloaded = reopened_core
            .compare_verification_summary(&cmp.id)
            .await
            .unwrap();
        assert_eq!(
            reloaded.candidates[0].check_status,
            CompareCandidateCheckStatus::Failed
        );
        assert_eq!(
            reloaded.candidates[1].check_status,
            CompareCandidateCheckStatus::Passed
        );
        assert_eq!(reloaded.candidates[1].tests_passed, Some(5));
        reopened_core.shutdown().await;
    }

    #[tokio::test]
    async fn degrades_honestly_for_missing_config_unsafe_shell_running_scratch_and_ssh() {
        let dir = tempfile::tempdir().unwrap();
        let plain_repo = dir.path().join("no-config");
        fs::create_dir_all(&plain_repo).unwrap();

        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);
        core.register_provider(Arc::new(StubProvider::new("agy", false)));
        core.register_provider(Arc::new(StubProvider::new("codex", true)));

        // A. Workspace without braid.json -> Unsupported (no crash)
        let ws = core
            .workspace_add(plain_repo.to_str().unwrap())
            .await
            .unwrap();
        let cmp = core
            .compare_create(CreateComparisonInput {
                workspace_id: ws.id.clone(),
                title: Some("无配置降级".into()),
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                initial_prompt: vec![ContentBlock::Text { text: "hi".into() }],
                candidates: vec![
                    CompareCandidateInput {
                        provider: "agy".into(),
                        model: None,
                        mode: None,
                        effort: None,
                        label: Some("A".into()),
                    },
                    CompareCandidateInput {
                        provider: "codex".into(),
                        model: None,
                        mode: None,
                        effort: None,
                        label: Some("B".into()),
                    },
                ],
            })
            .await
            .unwrap();
        wait_for_status(&core, &cmp.entries[0].task_id, TaskStatus::Idle).await;
        wait_for_status(&core, &cmp.entries[1].task_id, TaskStatus::Running).await;

        let no_cfg = core.compare_run_verification(&cmp.id, None).await.unwrap();
        assert_eq!(no_cfg.check_command, None);
        for c in &no_cfg.candidates {
            assert_eq!(c.check_status, CompareCandidateCheckStatus::Unsupported);
            assert!(c.skip_reason.as_deref().is_some_and(|s| !s.is_empty()));
        }

        // B. Unsafe shell operator in braid.json -> rejected cleanly as Unsupported, never executed!
        let marker = plain_repo.join("should_not_exist.txt");
        fs::write(
            plain_repo.join("braid.json"),
            r#"{"scripts":{"check":"echo ok && touch should_not_exist.txt"}}"#,
        )
        .unwrap();
        let unsafe_report = core.compare_run_verification(&cmp.id, None).await.unwrap();
        assert_eq!(unsafe_report.check_command, None);
        assert!(!marker.exists());
        assert_eq!(
            unsafe_report.candidates[0].check_status,
            CompareCandidateCheckStatus::Unsupported
        );

        // C. Valid braid.json with one Idle candidate and one Running candidate ->
        // Idle runs & passes, Running is honestly Skipped!
        #[cfg(unix)]
        let ok_cmd = "true";
        #[cfg(windows)]
        let ok_cmd = "cmd /c exit 0";
        fs::write(
            plain_repo.join("braid.json"),
            format!(r#"{{"scripts":{{"check":"{ok_cmd}"}}}}"#),
        )
        .unwrap();
        let mixed = core.compare_run_verification(&cmp.id, None).await.unwrap();
        assert_eq!(
            mixed.candidates[0].check_status,
            CompareCandidateCheckStatus::Passed
        );
        assert_eq!(
            mixed.candidates[1].check_status,
            CompareCandidateCheckStatus::Skipped
        );
        assert!(mixed.candidates[1].skip_reason.is_some());

        // D. Scratch comparison -> Unsupported
        let scratch_cmp = core
            .compare_create(CreateComparisonInput {
                workspace_id: "__scratch__".into(),
                title: Some("纯文本".into()),
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                initial_prompt: vec![ContentBlock::Text {
                    text: "compare text".into(),
                }],
                candidates: vec![
                    CompareCandidateInput {
                        provider: "agy".into(),
                        model: None,
                        mode: None,
                        effort: None,
                        label: Some("A".into()),
                    },
                    CompareCandidateInput {
                        provider: "agy".into(),
                        model: None,
                        mode: None,
                        effort: None,
                        label: Some("B".into()),
                    },
                ],
            })
            .await
            .unwrap();
        let scratch_report = core
            .compare_verification_summary(&scratch_cmp.id)
            .await
            .unwrap();
        assert_eq!(scratch_report.check_command, None);
        assert!(
            scratch_report
                .candidates
                .iter()
                .all(|c| c.check_status == CompareCandidateCheckStatus::Unsupported)
        );

        // E. SSH remote comparison -> Unsupported
        let ssh_ws = Workspace {
            id: "ws-ssh-verify".into(),
            name: "remote-repo".into(),
            path: "/srv/app".into(),
            ssh_host_id: Some("prod".into()),
            is_git: true,
            default_provider: Some("ssh:prod:codex".into()),
            pinned: false,
            archived: false,
            created_at: 1,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        };
        store.workspaces().insert(&ssh_ws).await.unwrap();
        let remote_task = Task {
            id: "task-ssh-1".into(),
            workspace_id: ssh_ws.id.clone(),
            title: "远端候选".into(),
            provider: "ssh:prod:codex".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: "/srv/app".into(),
            worktree: None,
            provider_session_id: None,
            diff_stats: braid_protocol::DiffStats {
                files: 1,
                additions: 4,
                deletions: 1,
            },
            pinned: false,
            archived: false,
            created_at: 1,
            updated_at: 1,
            last_event_seq: 0,
            parent: None,
        };
        store.tasks().insert(&remote_task).await.unwrap();
        let ssh_cmp = braid_protocol::Comparison {
            id: "cmp-ssh-1".into(),
            workspace_id: ssh_ws.id.clone(),
            title: "SSH 对比".into(),
            prompt_preview: "test".into(),
            base_branch: None,
            use_worktree: false,
            status: braid_protocol::ComparisonStatus::Active,
            winner_task_id: None,
            entries: vec![braid_protocol::ComparisonEntry {
                task_id: remote_task.id.clone(),
                position: 0,
                label: "Remote Codex".into(),
            }],
            created_at: 1,
            updated_at: 1,
        };
        store.comparisons().insert(&ssh_cmp).await.unwrap();
        let ssh_report = core
            .compare_run_verification(&ssh_cmp.id, None)
            .await
            .unwrap();
        assert_eq!(ssh_report.check_command, None);
        assert_eq!(
            ssh_report.candidates[0].check_status,
            CompareCandidateCheckStatus::Unsupported
        );
        assert!(ssh_report.candidates[0].skip_reason.is_some());

        core.shutdown().await;
    }

    #[tokio::test]
    async fn rejects_unknown_candidate_skips_archived_and_blocks_symlink_config() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let outside = dir.path().join("outside.json");
        fs::create_dir_all(&repo).unwrap();
        fs::write(&outside, r#"{"scripts":{"check":"true"}}"#).unwrap();

        let store = Store::open_in(dir.path().join("store")).await.unwrap();
        let core = BraidCore::with_git(store, None);
        core.register_provider(Arc::new(StubProvider::new("agy", false)));
        core.register_provider(Arc::new(StubProvider::new("codex", false)));

        let ws = core.workspace_add(repo.to_str().unwrap()).await.unwrap();
        let cmp = core
            .compare_create(CreateComparisonInput {
                workspace_id: ws.id.clone(),
                title: Some("边界安全测试".into()),
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                initial_prompt: vec![ContentBlock::Text { text: "go".into() }],
                candidates: vec![
                    CompareCandidateInput {
                        provider: "agy".into(),
                        model: None,
                        mode: None,
                        effort: None,
                        label: Some("A".into()),
                    },
                    CompareCandidateInput {
                        provider: "codex".into(),
                        model: None,
                        mode: None,
                        effort: None,
                        label: Some("B".into()),
                    },
                ],
            })
            .await
            .unwrap();
        for entry in &cmp.entries {
            wait_for_status(&core, &entry.task_id, TaskStatus::Idle).await;
        }

        // Unknown candidate task ID is rejected cleanly with NOT_FOUND.
        let err = core
            .compare_run_verification(&cmp.id, Some(vec!["task-foreign".into()]))
            .await
            .unwrap_err();
        assert_eq!(err.code, BraidError::NOT_FOUND);

        // Symlinked braid.json is rejected as Unsupported (never followed).
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, repo.join("braid.json")).unwrap();
            let sym_report = core.compare_run_verification(&cmp.id, None).await.unwrap();
            assert_eq!(sym_report.check_command, None);
            assert_eq!(
                sym_report.candidates[0].check_status,
                CompareCandidateCheckStatus::Unsupported
            );
            fs::remove_file(repo.join("braid.json")).unwrap();
        }

        // Archived candidate is honestly Skipped while active idle candidate runs and passes.
        #[cfg(unix)]
        let ok_cmd = "true";
        #[cfg(windows)]
        let ok_cmd = "cmd /c exit 0";
        fs::write(
            repo.join("braid.json"),
            format!(r#"{{"scripts":{{"check":"{ok_cmd}"}}}}"#),
        )
        .unwrap();

        core.task_update(
            &cmp.entries[1].task_id,
            braid_protocol::TaskPatch {
                title: None,
                pinned: None,
                archived: Some(true),
                unread: None,
                approval_policy: None,
            },
        )
        .await
        .unwrap();

        let report = core.compare_run_verification(&cmp.id, None).await.unwrap();
        assert_eq!(
            report.candidates[0].check_status,
            CompareCandidateCheckStatus::Passed
        );
        assert_eq!(
            report.candidates[1].check_status,
            CompareCandidateCheckStatus::Skipped
        );
        assert!(report.candidates[1].skip_reason.is_some());

        core.shutdown().await;
    }
}
