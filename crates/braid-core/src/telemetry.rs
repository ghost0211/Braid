//! Local read-only Agent quality telemetry computation, deterministic task categorization,
//! and restraint-first recommendations (WP-120, contract v1.43).
//!
//! Security & honesty boundaries:
//! - Strictly reads existing local SQLite tables (`tasks`, `turns`, `events`, `comparisons`,
//!   `comparison_tasks`) and cached local quota cycles (`usage_cycle_records`).
//! - NEVER spawns CLI probes, NEVER polls upstream APIs, and NEVER reads credential files.
//! - Forces `low_confidence = true` whenever `sample_tasks < 3` and suppresses low-sample
//!   recommendations so users are never misled by tiny samples.

use std::collections::{HashMap, HashSet};

use braid_protocol::{
    AgentQualityMetric, AgentQualityQuery, AgentQualityReport, AgentRecommendation,
    CategoryQualitySummary, ComparisonStatus, StopReason, TaskCategoryTag, TaskStatus,
    UsageCycleRecord, UsageCycleStatus, UsageSubscription,
};
use braid_store::{Store, StoredQualityComparison, StoredQualitySnapshot, StoredQualityTask};

use crate::error::Result;
use crate::registry::ProviderRegistry;
use crate::support::{map_store_error, now_ms};
use crate::usage_analytics::canonical_provider;

/// Default lookback window in days when `AgentQualityQuery.days` is omitted.
pub const DEFAULT_QUALITY_WINDOW_DAYS: u32 = 30;
/// Minimum task sample count required before a provider metric is high-confidence.
pub const MIN_CONFIDENCE_SAMPLES: u32 = 3;

const MS_PER_DAY: i64 = 86_400_000;
const QUOTA_UNHEALTHY_USED_PERCENT: f32 = 90.0;

const CONCRETE_CATEGORIES: [TaskCategoryTag; 5] = [
    TaskCategoryTag::Rust,
    TaskCategoryTag::Frontend,
    TaskCategoryTag::Backend,
    TaskCategoryTag::Docs,
    TaskCategoryTag::General,
];

/// Computes a read-only local Agent quality report without triggering any CLI or network polling.
pub async fn generate_agent_quality_report(
    store: &Store,
    registry: &ProviderRegistry,
    query: AgentQualityQuery,
) -> Result<AgentQualityReport> {
    let snapshot = store
        .analytics()
        .collect_quality_telemetry()
        .await
        .map_err(map_store_error)?;
    let cycles = store
        .usage_cycles()
        .list(None)
        .await
        .map_err(map_store_error)?;
    let subscriptions = store
        .usage_subscriptions()
        .list()
        .await
        .map_err(map_store_error)?;

    let workspace_ssh_host = match query
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
    {
        Some(ws_id) => store
            .workspaces()
            .get(ws_id)
            .await
            .map_err(map_store_error)?
            .and_then(|ws| ws.ssh_host_id),
        None => None,
    };

    let now = now_ms();
    Ok(compute_agent_quality_report(
        &snapshot,
        &cycles,
        &subscriptions,
        now,
        query,
        |canonical, raw_ids| {
            is_canonical_provider_enabled(
                registry,
                canonical,
                raw_ids,
                workspace_ssh_host.as_deref(),
            )
        },
    ))
}

fn is_canonical_provider_enabled(
    registry: &ProviderRegistry,
    canonical: &str,
    raw_ids: &[String],
    workspace_ssh_host: Option<&str>,
) -> bool {
    if let Some(host_id) = workspace_ssh_host {
        let remote_id = format!("ssh:{host_id}:{canonical}");
        return registry.get(&remote_id).is_ok();
    }
    if registry.get(canonical).is_ok() {
        return true;
    }
    raw_ids.iter().any(|raw| registry.get(raw).is_ok())
}

/// Pure, deterministic telemetry computation over an in-memory snapshot and cached quota records.
pub fn compute_agent_quality_report(
    snapshot: &StoredQualitySnapshot,
    cycles: &[UsageCycleRecord],
    subscriptions: &[UsageSubscription],
    generated_at: i64,
    query: AgentQualityQuery,
    is_enabled: impl Fn(&str, &[String]) -> bool,
) -> AgentQualityReport {
    let window_days = query.days.unwrap_or(DEFAULT_QUALITY_WINDOW_DAYS);
    let cutoff_ms =
        (window_days > 0).then(|| generated_at.saturating_sub(i64::from(window_days) * MS_PER_DAY));
    let workspace_id = query
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(ToOwned::to_owned);
    let requested_category = query.category.unwrap_or(TaskCategoryTag::All);

    // Filter tasks by workspace and time window.
    let scoped_tasks: Vec<(&StoredQualityTask, TaskCategoryTag)> = snapshot
        .tasks
        .iter()
        .filter(|task| {
            if let Some(ws) = workspace_id.as_deref()
                && task.workspace_id != ws
            {
                return false;
            }
            if let Some(cutoff) = cutoff_ms {
                let activity_ts = task_activity_ts(task);
                if activity_ts < cutoff {
                    return false;
                }
            }
            true
        })
        .map(|task| (task, classify_task_category(task)))
        .collect();

    let compare_stats = build_compare_stats(&snapshot.comparisons);
    let quota_health = compute_cached_quota_health(cycles, subscriptions, generated_at);

    // Build per-category summaries across the current workspace + time window.
    let mut category_breakdown = Vec::new();
    for category in CONCRETE_CATEGORIES {
        let cat_tasks: Vec<&StoredQualityTask> = scoped_tasks
            .iter()
            .filter(|(_, cat)| *cat == category)
            .map(|(task, _)| *task)
            .collect();
        if cat_tasks.is_empty() {
            continue;
        }
        let (cat_metrics, cat_raw_ids) = aggregate_provider_metrics(&cat_tasks, &compare_stats);
        let top_provider = pick_recommendation(
            &cat_metrics,
            &cat_raw_ids,
            category,
            workspace_id.is_some(),
            &quota_health,
            &is_enabled,
        )
        .map(|rec| rec.provider);
        category_breakdown.push(CategoryQualitySummary {
            category,
            total_tasks: cat_tasks.len() as u32,
            metrics: cat_metrics,
            top_provider,
        });
    }
    category_breakdown.sort_by(|a, b| {
        b.total_tasks
            .cmp(&a.total_tasks)
            .then_with(|| a.category.cmp(&b.category))
    });

    // Build active filtered metrics.
    let active_tasks: Vec<&StoredQualityTask> = scoped_tasks
        .iter()
        .filter(|(_, cat)| requested_category == TaskCategoryTag::All || *cat == requested_category)
        .map(|(task, _)| *task)
        .collect();
    let total_tasks = active_tasks.len() as u32;
    let (metrics, active_raw_ids) = aggregate_provider_metrics(&active_tasks, &compare_stats);

    let recommendation = if requested_category != TaskCategoryTag::All {
        pick_recommendation(
            &metrics,
            &active_raw_ids,
            requested_category,
            workspace_id.is_some(),
            &quota_health,
            &is_enabled,
        )
    } else {
        // When viewing "all" (including NewTaskView workspace recommendation), surface a
        // dominant non-general category (>= 60% of tasks) with its exact category metrics
        // so the headline is both concrete and 100% mathematically faithful.
        let dominant_rec = category_breakdown
            .iter()
            .find(|summary| {
                summary.category != TaskCategoryTag::General
                    && total_tasks > 0
                    && u64::from(summary.total_tasks) * 100 >= u64::from(total_tasks) * 60
            })
            .and_then(|summary| {
                let dom_tasks: Vec<&StoredQualityTask> = scoped_tasks
                    .iter()
                    .filter(|(_, cat)| *cat == summary.category)
                    .map(|(task, _)| *task)
                    .collect();
                let (dom_metrics, dom_raw_ids) =
                    aggregate_provider_metrics(&dom_tasks, &compare_stats);
                pick_recommendation(
                    &dom_metrics,
                    &dom_raw_ids,
                    summary.category,
                    workspace_id.is_some(),
                    &quota_health,
                    &is_enabled,
                )
            });

        dominant_rec.or_else(|| {
            pick_recommendation(
                &metrics,
                &active_raw_ids,
                TaskCategoryTag::All,
                workspace_id.is_some(),
                &quota_health,
                &is_enabled,
            )
        })
    };

    AgentQualityReport {
        generated_at,
        window_days,
        workspace_id,
        category: requested_category,
        total_tasks,
        metrics,
        category_breakdown,
        recommendation,
    }
}

fn task_activity_ts(task: &StoredQualityTask) -> i64 {
    let turn_max = task
        .turns
        .iter()
        .map(|t| t.ended_at.unwrap_or(t.started_at))
        .max()
        .unwrap_or(task.created_at);
    task.updated_at.max(task.created_at).max(turn_max)
}

/// Deterministically classifies a local task into one of `rust | frontend | backend | docs | general`.
pub fn classify_task_category(task: &StoredQualityTask) -> TaskCategoryTag {
    let mut scores = [0u32; 4]; // [Rust, Frontend, Backend, Docs]

    for path in &task.touched_paths {
        if let Some(idx) = classify_path_index(path) {
            scores[idx] += 3;
        }
    }

    score_keywords(&task.title, 2, &mut scores);

    if scores.iter().all(|&s| s == 0)
        && let Some(prompt) = task.first_prompt_text.as_deref()
    {
        score_keywords(prompt, 1, &mut scores);
    }

    let ordered = [
        (TaskCategoryTag::Rust, scores[0]),
        (TaskCategoryTag::Frontend, scores[1]),
        (TaskCategoryTag::Backend, scores[2]),
        (TaskCategoryTag::Docs, scores[3]),
    ];

    let mut best = (TaskCategoryTag::General, 0u32);
    for (cat, score) in ordered {
        if score > best.1 {
            best = (cat, score);
        }
    }
    best.0
}

fn classify_path_index(raw_path: &str) -> Option<usize> {
    let normalized = raw_path.trim().replace('\\', "/").to_ascii_lowercase();
    if normalized.is_empty() {
        return None;
    }
    let file_name = normalized.rsplit('/').next().unwrap_or(&normalized);

    // Rust indicators
    if matches!(
        file_name,
        "cargo.toml" | "cargo.lock" | "rust-toolchain.toml" | "build.rs"
    ) || normalized.ends_with(".rs")
    {
        return Some(0);
    }

    // Frontend indicators
    if matches!(
        file_name,
        "index.html"
            | "vite.config.ts"
            | "vite.config.js"
            | "vite.config.mts"
            | "tailwind.config.ts"
            | "tailwind.config.js"
            | "next.config.js"
            | "next.config.mjs"
            | "next.config.ts"
    ) || has_any_ext(
        &normalized,
        &[
            ".tsx", ".jsx", ".css", ".scss", ".sass", ".less", ".html", ".htm", ".vue", ".svelte",
            ".astro", ".svg",
        ],
    ) {
        return Some(1);
    }

    // Backend indicators
    if matches!(
        file_name,
        "go.mod"
            | "go.sum"
            | "pyproject.toml"
            | "requirements.txt"
            | "dockerfile"
            | "docker-compose.yml"
            | "docker-compose.yaml"
            | "pom.xml"
            | "build.gradle"
            | "build.gradle.kts"
    ) || has_any_ext(
        &normalized,
        &[
            ".py", ".go", ".sql", ".java", ".kt", ".kts", ".rb", ".php", ".cs", ".ex", ".exs",
            ".proto", ".graphql",
        ],
    ) {
        return Some(2);
    }

    // Docs indicators
    if matches!(
        file_name,
        "readme" | "readme.md" | "changelog" | "changelog.md" | "agents.md" | "license"
    ) || has_any_ext(&normalized, &[".md", ".mdx", ".rst", ".adoc"])
        || normalized.starts_with("docs/")
        || normalized.contains("/docs/")
    {
        return Some(3);
    }

    // Context-sensitive JS/TS classification by directory hints
    if has_any_ext(&normalized, &[".ts", ".js", ".mjs", ".cjs"]) {
        if contains_any_segment(
            &normalized,
            &[
                "src/features/",
                "src/components/",
                "src/styles/",
                "src/app/",
                "src/pages/",
                "desktop/src/",
                "frontend/",
                "web/",
                "ui/",
            ],
        ) {
            return Some(1);
        }
        if contains_any_segment(
            &normalized,
            &[
                "server/",
                "api/",
                "backend/",
                "routes/",
                "controllers/",
                "migrations/",
                "prisma/",
            ],
        ) {
            return Some(2);
        }
    }

    None
}

fn has_any_ext(path: &str, exts: &[&str]) -> bool {
    exts.iter().any(|ext| path.ends_with(ext))
}

fn contains_any_segment(path: &str, segments: &[&str]) -> bool {
    segments
        .iter()
        .any(|seg| path.starts_with(seg) || path.contains(&format!("/{seg}")))
}

fn score_keywords(text: &str, weight: u32, scores: &mut [u32; 4]) {
    let lower = text.to_ascii_lowercase();
    let rust_kw = [
        "rust", "cargo", "clippy", "tauri", "crate", "tokio", "rusqlite", ".rs",
    ];
    let frontend_kw = [
        "react",
        "frontend",
        "前端",
        "css",
        "tsx",
        "jsx",
        "组件",
        "页面",
        "样式",
        "按钮",
        "弹窗",
        "vite",
        "tailwind",
        "布局",
        "主题",
        "无障碍",
        "a11y",
        "html",
        "ui ",
        " ui",
    ];
    let backend_kw = [
        "backend",
        "后端",
        "sql",
        "sqlite",
        "database",
        "数据库",
        "migration",
        "迁移",
        "server",
        "gateway",
        "网关",
        "python",
        "golang",
        "grpc",
        "graphql",
        "docker",
        "api",
        "接口",
    ];
    let docs_kw = [
        "docs",
        "文档",
        "readme",
        "changelog",
        "handoff",
        "交接",
        "说明",
        "翻译",
        "markdown",
        "设计文档",
    ];

    if rust_kw.iter().any(|kw| contains_keyword(&lower, kw)) {
        scores[0] += weight;
    }
    if frontend_kw.iter().any(|kw| contains_keyword(&lower, kw)) {
        scores[1] += weight;
    }
    if backend_kw.iter().any(|kw| contains_keyword(&lower, kw)) {
        scores[2] += weight;
    }
    if docs_kw.iter().any(|kw| contains_keyword(&lower, kw)) {
        scores[3] += weight;
    }
}

fn contains_keyword(haystack: &str, kw: &str) -> bool {
    if !kw.is_ascii() || kw.starts_with('.') || kw.contains(' ') {
        return haystack.contains(kw);
    }
    let bytes = haystack.as_bytes();
    let kw_bytes = kw.as_bytes();
    if kw_bytes.len() > bytes.len() {
        return false;
    }
    let mut start = 0;
    while let Some(pos) = haystack[start..].find(kw) {
        let abs = start + pos;
        let before_ok = abs == 0 || !bytes[abs - 1].is_ascii_alphanumeric();
        let after = abs + kw_bytes.len();
        let after_ok = after == bytes.len() || !bytes[after].is_ascii_alphanumeric();
        if before_ok && after_ok {
            return true;
        }
        start = abs + 1;
    }
    false
}

/// Maps `task_id -> (participations, wins)` across finalized (`adopted` | `discarded`) comparisons.
fn build_compare_stats(comparisons: &[StoredQualityComparison]) -> HashMap<String, (u32, u32)> {
    let mut stats: HashMap<String, (u32, u32)> = HashMap::new();
    for cmp in comparisons {
        match cmp.status {
            ComparisonStatus::Active => continue,
            ComparisonStatus::Adopted => {
                let Some(winner) = cmp.winner_task_id.as_deref() else {
                    continue;
                };
                for task_id in &cmp.task_ids {
                    let entry = stats.entry(task_id.clone()).or_insert((0, 0));
                    entry.0 = entry.0.saturating_add(1);
                    if task_id == winner {
                        entry.1 = entry.1.saturating_add(1);
                    }
                }
            }
            ComparisonStatus::Discarded => {
                for task_id in &cmp.task_ids {
                    let entry = stats.entry(task_id.clone()).or_insert((0, 0));
                    entry.0 = entry.0.saturating_add(1);
                }
            }
        }
    }
    stats
}

/// Reads ONLY local cached active quota cycle records; never triggers network or CLI queries.
fn compute_cached_quota_health(
    cycles: &[UsageCycleRecord],
    subscriptions: &[UsageSubscription],
    now_ms: i64,
) -> HashMap<String, bool> {
    let subs_by_id: HashMap<&str, &UsageSubscription> = subscriptions
        .iter()
        .map(|sub| (sub.id.as_str(), sub))
        .collect();
    let mut max_used_by_provider: HashMap<String, f32> = HashMap::new();

    for cycle in cycles {
        if cycle.status != UsageCycleStatus::Active || cycle.period_end_ms <= now_ms {
            continue;
        }
        let Some(used_pct) = cycle.used_percent else {
            continue;
        };
        if !used_pct.is_finite() {
            continue;
        }

        let mut matched_providers: HashSet<String> = HashSet::new();
        if let Some(sub_id) = cycle.subscription_id.as_deref()
            && let Some(sub) = subs_by_id.get(sub_id)
            && !sub.providers.is_empty()
        {
            for p in &sub.providers {
                let canon = canonical_provider(p);
                if !canon.is_empty() {
                    matched_providers.insert(canon);
                }
            }
        }

        if matched_providers.is_empty()
            && let Some(inferred) = infer_provider_from_label(&cycle.provider_label)
        {
            matched_providers.insert(inferred);
        }

        for prov in matched_providers {
            max_used_by_provider
                .entry(prov)
                .and_modify(|curr| {
                    if used_pct > *curr {
                        *curr = used_pct;
                    }
                })
                .or_insert(used_pct);
        }
    }

    max_used_by_provider
        .into_iter()
        .map(|(prov, max_used)| (prov, max_used < QUOTA_UNHEALTHY_USED_PERCENT))
        .collect()
}

fn infer_provider_from_label(label: &str) -> Option<String> {
    let lower = label.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    if lower.contains("codex") || lower.contains("chatgpt") || lower.contains("openai") {
        return Some("codex".into());
    }
    if lower.contains("antigravity") || lower == "agy" || lower.contains("gemini") {
        return Some("agy".into());
    }
    if lower.contains("claude") || lower.contains("anthropic") {
        return Some("claude".into());
    }
    if lower.contains("opencode") {
        return Some("opencode".into());
    }
    if lower == "pi" || lower.starts_with("pi ") || lower.contains("pi agent") {
        return Some("pi".into());
    }
    if lower.contains("kimi") {
        return Some("kimi".into());
    }
    if lower.contains("minimax") {
        return Some("minimax".into());
    }
    None
}

fn aggregate_provider_metrics(
    tasks: &[&StoredQualityTask],
    compare_stats: &HashMap<String, (u32, u32)>,
) -> (Vec<AgentQualityMetric>, HashMap<String, Vec<String>>) {
    let mut grouped: HashMap<String, Vec<&StoredQualityTask>> = HashMap::new();
    let mut raw_ids_by_canon: HashMap<String, Vec<String>> = HashMap::new();

    for &task in tasks {
        let canon = canonical_provider(&task.provider);
        if canon.is_empty() {
            continue;
        }
        grouped.entry(canon.clone()).or_default().push(task);
        let raws = raw_ids_by_canon.entry(canon).or_default();
        if !raws.contains(&task.provider) {
            raws.push(task.provider.clone());
        }
    }

    let mut metrics = Vec::with_capacity(grouped.len());
    for (provider, prov_tasks) in grouped {
        let sample_tasks = prov_tasks.len() as u32;
        let low_confidence = sample_tasks < MIN_CONFIDENCE_SAMPLES;

        let mut sample_turns: u32 = 0;
        let mut first_responses: Vec<u64> = Vec::new();
        let mut turn_durations: Vec<u64> = Vec::new();
        let mut failed_tasks: u32 = 0;
        let mut total_corrections: u64 = 0;
        let mut compare_samples: u32 = 0;
        let mut compare_wins: u32 = 0;
        let mut check_samples: u32 = 0;
        let mut first_pass_hits: u32 = 0;
        let mut compacted_tasks: u32 = 0;

        for task in prov_tasks {
            let turn_count = task.turns.len() as u32;
            sample_turns = sample_turns.saturating_add(turn_count);
            let mut turn_error_stop = false;

            for turn in &task.turns {
                if let Some(ttft) = turn.first_response_ms {
                    first_responses.push(ttft);
                }
                if let Some(dur) = turn.duration_ms {
                    turn_durations.push(dur);
                }
                if turn.stop_reason == Some(StopReason::Error) {
                    turn_error_stop = true;
                }
            }

            if task.status == TaskStatus::Failed || task.has_error_event || turn_error_stop {
                failed_tasks = failed_tasks.saturating_add(1);
            }

            let follow_up_turns = turn_count.saturating_sub(1);
            total_corrections = total_corrections
                .saturating_add(u64::from(follow_up_turns))
                .saturating_add(u64::from(task.steering_count));

            if let Some(&(parts, wins)) = compare_stats.get(&task.task_id) {
                compare_samples = compare_samples.saturating_add(parts);
                compare_wins = compare_wins.saturating_add(wins);
            }

            if let Some(first_check_passed) = task.check_calls.iter().find_map(|call| call.passed) {
                check_samples = check_samples.saturating_add(1);
                if first_check_passed {
                    first_pass_hits = first_pass_hits.saturating_add(1);
                }
            }

            if task.has_compaction {
                compacted_tasks = compacted_tasks.saturating_add(1);
            }
        }

        let denom = f64::from(sample_tasks.max(1));
        let task_failure_rate = round4((f64::from(failed_tasks) / denom).clamp(0.0, 1.0));
        let avg_correction_turns = round2((total_corrections as f64) / denom);
        let compare_adoption_rate = (compare_samples > 0).then(|| {
            round4((f64::from(compare_wins) / f64::from(compare_samples)).clamp(0.0, 1.0))
        });
        let first_pass_check_rate = (check_samples > 0).then(|| {
            round4((f64::from(first_pass_hits) / f64::from(check_samples)).clamp(0.0, 1.0))
        });
        let compaction_rate = round4((f64::from(compacted_tasks) / denom).clamp(0.0, 1.0));

        metrics.push(AgentQualityMetric {
            provider,
            sample_tasks,
            sample_turns,
            low_confidence,
            median_first_response_ms: median_u64(&mut first_responses),
            median_turn_duration_ms: median_u64(&mut turn_durations),
            task_failure_rate,
            avg_correction_turns,
            compare_adoption_rate,
            compare_sample_count: compare_samples,
            first_pass_check_rate,
            check_sample_count: check_samples,
            compaction_rate,
        });
    }

    metrics.sort_by(|a, b| {
        a.low_confidence
            .cmp(&b.low_confidence)
            .then_with(|| b.sample_tasks.cmp(&a.sample_tasks))
            .then_with(|| a.task_failure_rate.total_cmp(&b.task_failure_rate))
            .then_with(|| a.provider.cmp(&b.provider))
    });

    (metrics, raw_ids_by_canon)
}

fn pick_recommendation(
    metrics: &[AgentQualityMetric],
    raw_ids_by_canon: &HashMap<String, Vec<String>>,
    category: TaskCategoryTag,
    workspace_scoped: bool,
    quota_health: &HashMap<String, bool>,
    is_enabled: &impl Fn(&str, &[String]) -> bool,
) -> Option<AgentRecommendation> {
    let mut best: Option<(&AgentQualityMetric, f64, Option<bool>)> = None;

    for metric in metrics {
        if metric.sample_tasks < MIN_CONFIDENCE_SAMPLES || metric.low_confidence {
            continue;
        }
        let raw_ids = raw_ids_by_canon
            .get(&metric.provider)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if !is_enabled(&metric.provider, raw_ids) {
            continue;
        }
        let quota_healthy = quota_health.get(&metric.provider).copied();
        let score = score_metric(metric, quota_healthy);

        let replace = match best {
            None => true,
            Some((curr_m, curr_score, _)) => {
                if (score - curr_score).abs() > 1e-6 {
                    score > curr_score
                } else if metric.sample_tasks != curr_m.sample_tasks {
                    metric.sample_tasks > curr_m.sample_tasks
                } else {
                    metric.provider < curr_m.provider
                }
            }
        };
        if replace {
            best = Some((metric, score, quota_healthy));
        }
    }

    let (winner, _score, quota_healthy) = best?;
    let (headline_metric, headline_value, reason) = select_headline(winner, category);

    Some(AgentRecommendation {
        provider: winner.provider.clone(),
        category,
        workspace_scoped,
        sample_tasks: winner.sample_tasks,
        low_confidence: false,
        headline_metric,
        headline_value,
        reason,
        quota_healthy,
    })
}

fn score_metric(metric: &AgentQualityMetric, quota_healthy: Option<bool>) -> f64 {
    let mut weighted_sum = 0.0_f64;
    let mut weight_total = 0.0_f64;

    let success_rate = (1.0 - metric.task_failure_rate).clamp(0.0, 1.0);
    weighted_sum += success_rate * 0.30;
    weight_total += 0.30;

    if let Some(check_rate) = metric.first_pass_check_rate
        && metric.check_sample_count >= 2
    {
        weighted_sum += check_rate.clamp(0.0, 1.0) * 0.28;
        weight_total += 0.28;
    }

    if let Some(compare_rate) = metric.compare_adoption_rate
        && metric.compare_sample_count >= 2
    {
        weighted_sum += compare_rate.clamp(0.0, 1.0) * 0.17;
        weight_total += 0.17;
    }

    let correction_score = 1.0 / (1.0 + metric.avg_correction_turns.max(0.0) / 2.0);
    weighted_sum += correction_score * 0.13;
    weight_total += 0.13;

    if let Some(ttft_ms) = metric.median_first_response_ms {
        let speed_score = 1.0 / (1.0 + (ttft_ms as f64) / 8_000.0);
        weighted_sum += speed_score * 0.07;
        weight_total += 0.07;
    }

    let compaction_score = (1.0 - metric.compaction_rate).clamp(0.0, 1.0);
    weighted_sum += compaction_score * 0.05;
    weight_total += 0.05;

    let base_score = if weight_total > 0.0 {
        weighted_sum / weight_total
    } else {
        0.0
    };

    if quota_healthy == Some(false) {
        base_score * 0.85
    } else {
        base_score
    }
}

fn select_headline(
    metric: &AgentQualityMetric,
    category: TaskCategoryTag,
) -> (String, String, String) {
    let cat_label = match category {
        TaskCategoryTag::All => "recent",
        TaskCategoryTag::Rust => "Rust",
        TaskCategoryTag::Frontend => "Frontend",
        TaskCategoryTag::Backend => "Backend",
        TaskCategoryTag::Docs => "Docs",
        TaskCategoryTag::General => "General",
    };

    if let Some(rate) = metric.first_pass_check_rate
        && metric.check_sample_count >= MIN_CONFIDENCE_SAMPLES
    {
        let pct = format!("{}%", (rate.clamp(0.0, 1.0) * 100.0).round() as u32);
        let reason = format!(
            "{} achieved {} first-pass check rate across {} {} tasks",
            metric.provider, pct, metric.sample_tasks, cat_label
        );
        return ("firstPassCheckRate".into(), pct, reason);
    }

    if let Some(rate) = metric.compare_adoption_rate
        && metric.compare_sample_count >= MIN_CONFIDENCE_SAMPLES
    {
        let pct = format!("{}%", (rate.clamp(0.0, 1.0) * 100.0).round() as u32);
        let reason = format!(
            "{} achieved {} comparison adoption across {} {} tasks",
            metric.provider, pct, metric.sample_tasks, cat_label
        );
        return ("compareAdoptionRate".into(), pct, reason);
    }

    let success_pct = format!(
        "{}%",
        ((1.0 - metric.task_failure_rate).clamp(0.0, 1.0) * 100.0).round() as u32
    );
    let reason = format!(
        "{} achieved {} task completion rate across {} {} tasks",
        metric.provider, success_pct, metric.sample_tasks, cat_label
    );
    ("taskSuccessRate".into(), success_pct, reason)
}

/// Computes the exact integer median of a slice (average of two middle items for even lengths).
pub fn median_u64(values: &mut [u64]) -> Option<u64> {
    if values.is_empty() {
        return None;
    }
    values.sort_unstable();
    let mid = values.len() / 2;
    if values.len() % 2 == 1 {
        Some(values[mid])
    } else {
        let a = u128::from(values[mid - 1]);
        let b = u128::from(values[mid]);
        Some(((a + b) / 2) as u64)
    }
}

fn round2(val: f64) -> f64 {
    (val * 100.0).round() / 100.0
}

fn round4(val: f64) -> f64 {
    (val * 10_000.0).round() / 10_000.0
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use async_trait::async_trait;
    use braid_protocol::{
        ApprovalPolicy, ContentBlock, DiffStats, FileChangeKind, ModelInfo, NoticeLevel,
        ProviderId, ProviderInfo, ProviderUsage, Task, TaskEvent, ToolKind, ToolOutput, ToolStatus,
        Workspace,
    };
    use braid_store::{StoredQualityCheckCall, StoredQualityTurn};

    use super::*;
    use crate::BraidCore;
    use crate::provider::{EventSink, Provider, ProviderSession, SessionSpec};

    fn make_task(
        id: &str,
        ws: &str,
        provider: &str,
        title: &str,
        paths: &[&str],
        ts: i64,
    ) -> StoredQualityTask {
        StoredQualityTask {
            task_id: id.into(),
            workspace_id: ws.into(),
            title: title.into(),
            provider: provider.into(),
            status: TaskStatus::Idle,
            created_at: ts,
            updated_at: ts + 5_000,
            turns: vec![StoredQualityTurn {
                turn_id: format!("{id}-t1"),
                started_at: ts,
                ended_at: Some(ts + 5_000),
                first_response_ms: Some(1_000),
                duration_ms: Some(5_000),
                stop_reason: Some(StopReason::EndTurn),
            }],
            steering_count: 0,
            has_error_event: false,
            has_compaction: false,
            touched_paths: paths.iter().map(|s| (*s).to_owned()).collect(),
            first_prompt_text: None,
            check_calls: vec![],
        }
    }

    #[test]
    fn median_handles_empty_odd_and_even_slices() {
        assert_eq!(median_u64(&mut []), None);
        assert_eq!(median_u64(&mut [42]), Some(42));
        assert_eq!(median_u64(&mut [300, 100, 200]), Some(200));
        assert_eq!(median_u64(&mut [1_000, 3_000, 2_000, 4_000]), Some(2_500));
    }

    #[test]
    fn deterministic_task_category_classification() {
        let rust = make_task(
            "t1",
            "ws",
            "codex",
            "更新文档与代码",
            &[
                "crates/braid-core/src/telemetry.rs",
                "crates/braid-core/Cargo.toml",
                "docs/README.md",
            ],
            1_000,
        );
        assert_eq!(classify_task_category(&rust), TaskCategoryTag::Rust);

        let fe = make_task(
            "t2",
            "ws",
            "agy",
            "调整面板样式",
            &[
                "apps/desktop/src/features/usage/QualityTelemetrySection.tsx",
                "quality.css",
            ],
            1_000,
        );
        assert_eq!(classify_task_category(&fe), TaskCategoryTag::Frontend);

        let be = make_task(
            "t3",
            "ws",
            "claude",
            "SQL migration",
            &["server/main.py", "db/001.sql"],
            1_000,
        );
        assert_eq!(classify_task_category(&be), TaskCategoryTag::Backend);

        let docs = make_task(
            "t4",
            "ws",
            "agy",
            "更新交接文档",
            &["docs/handoff/WP-120.md"],
            1_000,
        );
        assert_eq!(classify_task_category(&docs), TaskCategoryTag::Docs);

        let general = make_task("t5", "ws", "agy", "讨论方案利弊", &[], 1_000);
        assert_eq!(classify_task_category(&general), TaskCategoryTag::General);
    }

    #[test]
    fn computes_all_seven_metrics_precisely_and_flags_low_confidence() {
        let now = 100 * MS_PER_DAY;
        // Codex: 4 Rust tasks (including one SSH remote task merged canonically).
        let mut c1 = make_task(
            "c1",
            "ws-1",
            "codex",
            "Rust 1",
            &["src/lib.rs"],
            now - MS_PER_DAY,
        );
        c1.turns[0].first_response_ms = Some(1_000);
        c1.turns[0].duration_ms = Some(10_000);
        c1.check_calls = vec![StoredQualityCheckCall {
            item_id: "k1".into(),
            title: "cargo test".into(),
            command_hint: "cargo test".into(),
            passed: Some(true),
        }];

        let mut c2 = make_task(
            "c2",
            "ws-1",
            "ssh:dev:codex",
            "Rust 2",
            &["src/main.rs"],
            now - 2 * MS_PER_DAY,
        );
        c2.turns[0].first_response_ms = Some(2_000);
        c2.turns[0].duration_ms = Some(20_000);
        c2.turns.push(StoredQualityTurn {
            turn_id: "c2-t2".into(),
            started_at: now - 2 * MS_PER_DAY + 25_000,
            ended_at: Some(now - 2 * MS_PER_DAY + 40_000),
            first_response_ms: Some(1_500),
            duration_ms: Some(15_000),
            stop_reason: Some(StopReason::EndTurn),
        });
        c2.steering_count = 1; // total corrections on c2 = (2 - 1) + 1 = 2
        c2.has_compaction = true;
        c2.check_calls = vec![StoredQualityCheckCall {
            item_id: "k2".into(),
            title: "cargo test".into(),
            command_hint: "cargo test".into(),
            passed: Some(true),
        }];

        let mut c3 = make_task(
            "c3",
            "ws-1",
            "codex",
            "Rust 3",
            &["Cargo.toml"],
            now - 3 * MS_PER_DAY,
        );
        c3.turns[0].first_response_ms = Some(3_000);
        c3.turns[0].duration_ms = Some(30_000);
        c3.check_calls = vec![
            // First check fails, second passes -> first-pass is false!
            StoredQualityCheckCall {
                item_id: "k3a".into(),
                title: "cargo test".into(),
                command_hint: "cargo test".into(),
                passed: Some(false),
            },
            StoredQualityCheckCall {
                item_id: "k3b".into(),
                title: "cargo test".into(),
                command_hint: "cargo test".into(),
                passed: Some(true),
            },
        ];

        let mut c4 = make_task(
            "c4",
            "ws-1",
            "codex",
            "Rust 4",
            &["src/a.rs"],
            now - 4 * MS_PER_DAY,
        );
        c4.turns[0].first_response_ms = Some(4_000);
        c4.turns[0].duration_ms = Some(40_000);
        c4.has_error_event = true; // counts toward failure rate even though status is Idle
        c4.check_calls = vec![StoredQualityCheckCall {
            item_id: "k4".into(),
            title: "cargo test".into(),
            command_hint: "cargo test".into(),
            passed: Some(true),
        }];

        // Claude: only 2 tasks (< 3) -> MUST be flagged low_confidence = true!
        let a1 = make_task(
            "a1",
            "ws-1",
            "claude",
            "Rust A1",
            &["src/b.rs"],
            now - MS_PER_DAY,
        );
        let a2 = make_task(
            "a2",
            "ws-1",
            "claude",
            "Rust A2",
            &["src/c.rs"],
            now - MS_PER_DAY,
        );

        // Old task outside 30-day window -> must be excluded when days = 30.
        let old = make_task(
            "old",
            "ws-1",
            "codex",
            "Old Rust",
            &["src/old.rs"],
            now - 45 * MS_PER_DAY,
        );

        let snapshot = StoredQualitySnapshot {
            tasks: vec![c1, c2, c3, c4, a1, a2, old],
            comparisons: vec![
                StoredQualityComparison {
                    comparison_id: "cmp-1".into(),
                    status: ComparisonStatus::Adopted,
                    winner_task_id: Some("c1".into()),
                    task_ids: vec!["c1".into(), "a1".into()],
                },
                StoredQualityComparison {
                    comparison_id: "cmp-2".into(),
                    status: ComparisonStatus::Adopted,
                    winner_task_id: Some("c2".into()),
                    task_ids: vec!["c2".into(), "a2".into()],
                },
                StoredQualityComparison {
                    comparison_id: "cmp-3".into(),
                    status: ComparisonStatus::Discarded,
                    winner_task_id: None,
                    task_ids: vec!["c3".into()],
                },
                // Active comparison must not count!
                StoredQualityComparison {
                    comparison_id: "cmp-active".into(),
                    status: ComparisonStatus::Active,
                    winner_task_id: None,
                    task_ids: vec!["c4".into()],
                },
            ],
        };

        let cycles = vec![UsageCycleRecord {
            id: "cyc-1".into(),
            subscription_id: None,
            provider_label: "Codex".into(),
            account_label: None,
            cycle_label: "周".into(),
            period_start_ms: now - 3 * MS_PER_DAY,
            period_end_ms: now + 4 * MS_PER_DAY,
            used_percent: Some(45.0),
            tokens_total: 1000,
            tokens_effective: None,
            tokens_input: None,
            tokens_cached: None,
            tokens_output: None,
            status: UsageCycleStatus::Active,
            ended_at_ms: None,
            note: None,
            created_at: now,
            updated_at: now,
        }];

        let report = compute_agent_quality_report(
            &snapshot,
            &cycles,
            &[],
            now,
            AgentQualityQuery {
                workspace_id: Some("ws-1".into()),
                days: Some(30),
                category: Some(TaskCategoryTag::All),
            },
            |_, _| true,
        );

        assert_eq!(report.total_tasks, 6);
        assert_eq!(report.metrics.len(), 2);

        let codex = &report.metrics[0];
        assert_eq!(codex.provider, "codex");
        assert_eq!(codex.sample_tasks, 4);
        assert_eq!(codex.sample_turns, 5);
        assert!(!codex.low_confidence);
        // First responses: [1000, 1500, 2000, 3000, 4000] -> median 2000
        assert_eq!(codex.median_first_response_ms, Some(2_000));
        // Turn durations: [10000, 15000, 20000, 30000, 40000] -> median 20000
        assert_eq!(codex.median_turn_duration_ms, Some(20_000));
        // Failure rate: 1 of 4 (c4 has Error event) = 0.25
        assert_eq!(codex.task_failure_rate, 0.25);
        // Corrections: c2 has (2-1)+1 = 2 across 4 tasks = 0.5
        assert_eq!(codex.avg_correction_turns, 0.5);
        // Comparisons: c1 win, c2 win, c3 discarded -> 2 wins / 3 samples = 0.6667 (cmp-active ignored)
        assert_eq!(codex.compare_sample_count, 3);
        assert_eq!(codex.compare_adoption_rate, Some(0.6667));
        // First-pass check rate: c1 pass, c2 pass, c3 fail (first failed), c4 pass -> 3 / 4 = 0.75
        assert_eq!(codex.check_sample_count, 4);
        assert_eq!(codex.first_pass_check_rate, Some(0.75));
        // Compaction rate: 1 of 4 = 0.25
        assert_eq!(codex.compaction_rate, 0.25);

        let claude = &report.metrics[1];
        assert_eq!(claude.provider, "claude");
        assert_eq!(claude.sample_tasks, 2);
        assert!(claude.low_confidence);

        let rec = report
            .recommendation
            .as_ref()
            .expect("high-confidence codex recommendation");
        assert_eq!(rec.provider, "codex");
        assert_eq!(rec.category, TaskCategoryTag::Rust);
        assert!(rec.workspace_scoped);
        assert_eq!(rec.sample_tasks, 4);
        assert!(!rec.low_confidence);
        assert_eq!(rec.headline_metric, "firstPassCheckRate");
        assert_eq!(rec.headline_value, "75%");
        assert_eq!(rec.quota_healthy, Some(true));

        // days = 0 includes the 45-day-old task too (total 7 tasks, 5 for codex).
        let all_time = compute_agent_quality_report(
            &snapshot,
            &cycles,
            &[],
            now,
            AgentQualityQuery {
                workspace_id: Some("ws-1".into()),
                days: Some(0),
                category: Some(TaskCategoryTag::All),
            },
            |_, _| true,
        );
        assert_eq!(all_time.total_tasks, 7);
        assert_eq!(all_time.metrics[0].sample_tasks, 5);
    }

    #[test]
    fn suppresses_recommendation_when_all_providers_have_fewer_than_three_samples() {
        let now = 100 * MS_PER_DAY;
        let snapshot = StoredQualitySnapshot {
            tasks: vec![
                make_task(
                    "t1",
                    "ws-1",
                    "codex",
                    "Rust 1",
                    &["src/a.rs"],
                    now - MS_PER_DAY,
                ),
                make_task(
                    "t2",
                    "ws-1",
                    "codex",
                    "Rust 2",
                    &["src/b.rs"],
                    now - MS_PER_DAY,
                ),
                make_task(
                    "t3",
                    "ws-1",
                    "agy",
                    "Rust 3",
                    &["src/c.rs"],
                    now - MS_PER_DAY,
                ),
            ],
            comparisons: vec![],
        };

        let report = compute_agent_quality_report(
            &snapshot,
            &[],
            &[],
            now,
            AgentQualityQuery {
                workspace_id: Some("ws-1".into()),
                days: Some(30),
                category: Some(TaskCategoryTag::All),
            },
            |_, _| true,
        );

        assert_eq!(report.metrics.len(), 2);
        assert!(report.metrics.iter().all(|m| m.low_confidence));
        assert_eq!(report.recommendation, None);
    }

    #[test]
    fn quota_health_reads_cached_cycles_and_flags_tight_quota_without_polling() {
        let now = 100 * MS_PER_DAY;
        let snapshot = StoredQualitySnapshot {
            tasks: vec![
                make_task("c1", "ws-1", "codex", "Rust 1", &["a.rs"], now - MS_PER_DAY),
                make_task("c2", "ws-1", "codex", "Rust 2", &["b.rs"], now - MS_PER_DAY),
                make_task("c3", "ws-1", "codex", "Rust 3", &["c.rs"], now - MS_PER_DAY),
            ],
            comparisons: vec![],
        };

        let tight_cycles = vec![UsageCycleRecord {
            id: "cyc-tight".into(),
            subscription_id: None,
            provider_label: "Codex".into(),
            account_label: None,
            cycle_label: "周".into(),
            period_start_ms: now - 2 * MS_PER_DAY,
            period_end_ms: now + 5 * MS_PER_DAY,
            used_percent: Some(95.0),
            tokens_total: 1000,
            tokens_effective: None,
            tokens_input: None,
            tokens_cached: None,
            tokens_output: None,
            status: UsageCycleStatus::Active,
            ended_at_ms: None,
            note: None,
            created_at: now,
            updated_at: now,
        }];

        let report = compute_agent_quality_report(
            &snapshot,
            &tight_cycles,
            &[],
            now,
            AgentQualityQuery::default(),
            |_, _| true,
        );
        let rec = report.recommendation.expect("recommendation present");
        assert_eq!(rec.quota_healthy, Some(false));
    }

    struct PanicOnPollProvider {
        id: &'static str,
        poll_count: AtomicUsize,
    }

    #[async_trait]
    impl Provider for PanicOnPollProvider {
        fn id(&self) -> ProviderId {
            self.id.into()
        }

        fn display_name(&self) -> &str {
            self.id
        }

        async fn probe(&self) -> ProviderInfo {
            self.poll_count.fetch_add(1, Ordering::SeqCst);
            panic!("agent_quality_report must NEVER trigger provider.probe()");
        }

        async fn list_models(&self) -> Result<Vec<ModelInfo>> {
            self.poll_count.fetch_add(1, Ordering::SeqCst);
            panic!("agent_quality_report must NEVER trigger provider.list_models()");
        }

        async fn usage(&self) -> Result<Option<ProviderUsage>> {
            self.poll_count.fetch_add(1, Ordering::SeqCst);
            panic!("agent_quality_report must NEVER trigger provider.usage()");
        }

        async fn start(&self, _: SessionSpec, _: EventSink) -> Result<Box<dyn ProviderSession>> {
            panic!("agent_quality_report must NEVER start a provider session");
        }

        async fn resume(
            &self,
            _: SessionSpec,
            _: &str,
            _: EventSink,
        ) -> Result<Box<dyn ProviderSession>> {
            panic!("agent_quality_report must NEVER resume a provider session");
        }
    }

    #[tokio::test]
    async fn core_agent_quality_report_never_polls_providers_and_respects_enabled_state() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let core = BraidCore::with_git(store.clone(), None);

        let codex = Arc::new(PanicOnPollProvider {
            id: "codex",
            poll_count: AtomicUsize::new(0),
        });
        let agy = Arc::new(PanicOnPollProvider {
            id: "agy",
            poll_count: AtomicUsize::new(0),
        });
        core.register_provider(codex.clone());
        core.register_provider(agy.clone());

        let now = now_ms();
        store
            .workspaces()
            .insert(&Workspace {
                id: "ws-demo".into(),
                name: "Demo".into(),
                path: "/tmp/demo".into(),
                ssh_host_id: None,
                is_git: true,
                default_provider: None,
                pinned: false,
                archived: false,
                created_at: now - 10 * MS_PER_DAY,
                default_model: None,
                default_effort: None,
                default_approval_policy: None,
                default_use_worktree: None,
                additional_paths: Vec::new(),
            })
            .await
            .unwrap();

        for i in 0..3 {
            let tid = format!("task-codex-{i}");
            let t0 = now - (i + 1) * MS_PER_DAY;
            store
                .tasks()
                .insert(&Task {
                    id: tid.clone(),
                    workspace_id: "ws-demo".into(),
                    title: format!("Rust fix {i}"),
                    provider: "codex".into(),
                    model: Some("gpt-5.3-codex".into()),
                    mode: None,
                    effort: None,
                    approval_policy: ApprovalPolicy::Ask,
                    status: TaskStatus::Idle,
                    unread: false,
                    cwd: "/tmp/demo".into(),
                    worktree: None,
                    parent: None,
                    provider_session_id: None,
                    diff_stats: DiffStats {
                        files: 1,
                        additions: 10,
                        deletions: 2,
                    },
                    pinned: false,
                    archived: false,
                    created_at: t0,
                    updated_at: t0 + 5_000,
                    last_event_seq: 0,
                })
                .await
                .unwrap();
            let turn_id = format!("turn-codex-{i}");
            store
                .events()
                .append_history(
                    &tid,
                    vec![
                        (
                            Some(turn_id.clone()),
                            TaskEvent::TurnStarted {
                                turn_id: turn_id.clone(),
                                content: vec![ContentBlock::Text {
                                    text: "Fix Rust crate".into(),
                                }],
                            },
                            t0,
                        ),
                        (
                            Some(turn_id.clone()),
                            TaskEvent::MessageDelta {
                                item_id: "m1".into(),
                                text: "working".into(),
                            },
                            t0 + 900,
                        ),
                        (
                            Some(turn_id.clone()),
                            TaskEvent::FileChanged {
                                item_id: "f1".into(),
                                path: "crates/demo/src/lib.rs".into(),
                                change: FileChangeKind::Modified,
                                unified_diff: None,
                            },
                            t0 + 1_500,
                        ),
                        (
                            Some(turn_id.clone()),
                            TaskEvent::ToolCallStarted {
                                item_id: "chk".into(),
                                kind: ToolKind::Execute,
                                title: "cargo test".into(),
                                input: None,
                                locations: vec![],
                                parent_item_id: None,
                            },
                            t0 + 2_000,
                        ),
                        (
                            Some(turn_id.clone()),
                            TaskEvent::ToolCallUpdated {
                                item_id: "chk".into(),
                                status: ToolStatus::Completed,
                                title: None,
                                output: Some(ToolOutput::Terminal {
                                    output: "ok".into(),
                                    exit_code: Some(0),
                                }),
                                locations: None,
                            },
                            t0 + 3_000,
                        ),
                        (
                            Some(turn_id.clone()),
                            TaskEvent::Notice {
                                level: NoticeLevel::Info,
                                message: if i == 0 {
                                    "上下文已压缩".into()
                                } else {
                                    "ok".into()
                                },
                            },
                            t0 + 3_500,
                        ),
                        (
                            Some(turn_id.clone()),
                            TaskEvent::TurnCompleted {
                                turn_id,
                                stop_reason: StopReason::EndTurn,
                                usage: None,
                                duration_ms: 4_000,
                            },
                            t0 + 4_000,
                        ),
                    ],
                )
                .await
                .unwrap();
        }

        // Enabled codex is recommended with zero provider polling.
        let report = core
            .agent_quality_report(AgentQualityQuery {
                workspace_id: Some("ws-demo".into()),
                days: Some(30),
                category: Some(TaskCategoryTag::All),
            })
            .await
            .unwrap();
        assert_eq!(codex.poll_count.load(Ordering::SeqCst), 0);
        assert_eq!(agy.poll_count.load(Ordering::SeqCst), 0);
        let rec = report.recommendation.as_ref().expect("codex recommended");
        assert_eq!(rec.provider, "codex");
        assert_eq!(rec.category, TaskCategoryTag::Rust);
        assert_eq!(rec.headline_value, "100%");
        assert_eq!(rec.quota_healthy, None);

        // Disabling codex in registry suppresses it from recommendation without polling.
        core.set_provider_enabled("codex", false);
        let after_disable = core
            .agent_quality_report(AgentQualityQuery {
                workspace_id: Some("ws-demo".into()),
                days: Some(30),
                category: Some(TaskCategoryTag::All),
            })
            .await
            .unwrap();
        assert_eq!(after_disable.recommendation, None);
        assert_eq!(codex.poll_count.load(Ordering::SeqCst), 0);
        assert_eq!(agy.poll_count.load(Ordering::SeqCst), 0);

        core.shutdown().await;
    }
}
