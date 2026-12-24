//! Usage analytics aggregation, billing-cycle calculation, and read-only external agent log scanning.
//!
//! Security boundary: external log scanners strictly read session/message logs only and NEVER open
//! credential files (`auth.json`, `oauth_creds.json`, `.env`, `.ssh/*`).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

use braid_protocol::{
    SubscriptionBillingCycle, SubscriptionUsageSummary, TokenUsage, UsageAnalyticsQuery,
    UsageAnalyticsReport, UsageCycleObservedQuota, UsageCycleRecord, UsageCycleTokenEstimateQuery,
    UsageDailyPoint, UsageModelBreakdown, UsageProviderBreakdown, UsageSourceSummary,
    UsageSubscription, UsageTotals, UsageWorkspaceBreakdown,
};
use braid_store::{Store, StoreError, default_user_home_dir, read_opencode_db_readonly};
use serde_json::Value;

use crate::error::{BraidError, Result};
use crate::schedules::{civil_from_days, days_from_civil, weekday_from_days};
use crate::support::{map_store_error, now_ms};

const MS_PER_MINUTE: i64 = 60_000;
const MS_PER_HOUR: i64 = 3_600_000;
const MS_PER_DAY: i64 = 86_400_000;
const MAX_ZERO_FILLED_DAILY_SPAN: i64 = 366;

/// Explicit filesystem roots for optional read-only external agent session logs.
///
/// Unit tests inject temporary directories via this struct so tests never touch the developer's
/// real home directory.
#[derive(Debug, Clone, Default)]
pub struct ExternalLogRoots {
    pub opencode_db: Option<PathBuf>,
    pub codex_sessions_dir: Option<PathBuf>,
    pub pi_sessions_dir: Option<PathBuf>,
}

impl ExternalLogRoots {
    /// Resolves default local paths for OpenCode, Codex, and Pi session logs without touching
    /// any credential files.
    pub fn discover() -> Self {
        let home = default_user_home_dir();

        let opencode_db = env_abs_path("XDG_DATA_HOME")
            .or_else(|| home.as_ref().map(|h| h.join(".local").join("share")))
            .map(|root| root.join("opencode").join("opencode.db"));

        let codex_sessions_dir = env_abs_path("CODEX_HOME")
            .or_else(|| home.as_ref().map(|h| h.join(".codex")))
            .map(|root| root.join("sessions"));

        let pi_sessions_dir = env_abs_path("PI_CODING_AGENT_DIR")
            .or_else(|| home.as_ref().map(|h| h.join(".pi").join("agent")))
            .map(|root| root.join("sessions"));

        Self {
            opencode_db,
            codex_sessions_dir,
            pi_sessions_dir,
        }
    }
}

fn env_abs_path(key: &str) -> Option<PathBuf> {
    std::env::var_os(key)
        .filter(|val| !val.is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
}

/// Computed local calendar billing cycle window for one subscription.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BillingCycleWindow {
    pub start_ms: i64,
    pub end_ms: i64,
    pub start_date: String,
    pub end_date: String,
}

#[derive(Debug, Clone)]
struct NormalizedRecord {
    source: &'static str,
    provider: String,
    model: String,
    workspace_id: String,
    workspace_name: String,
    task_key: String,
    timestamp_ms: i64,
    duration_ms: u64,
    input_tokens: u64,
    cached_tokens: u64,
    output_tokens: u64,
    reasoning_tokens: u64,
}

impl NormalizedRecord {
    fn total_tokens(&self) -> u64 {
        self.input_tokens.saturating_add(self.output_tokens)
    }
}

#[derive(Debug, Default)]
struct ExternalScanResult {
    records: Vec<NormalizedRecord>,
    sessions_included: u64,
    deduplicated_sessions: u64,
}

/// Normalizes a provider ID by stripping an `ssh:<host>:` prefix when present.
pub fn canonical_provider(provider: &str) -> String {
    let trimmed = provider.trim();
    if let Some(rest) = trimmed.strip_prefix("ssh:")
        && let Some((_, inner)) = rest.split_once(':')
        && !inner.is_empty()
    {
        return inner.to_owned();
    }
    trimmed.to_owned()
}

/// Normalizes a provider session ID for cross-source deduplication (strips `desktop:` prefix).
pub fn normalize_session_id(session_id: &str) -> String {
    let trimmed = session_id.trim();
    trimmed
        .strip_prefix("desktop:")
        .unwrap_or(trimmed)
        .trim()
        .to_owned()
}

/// Computes the billing-cycle window `[start_ms, end_ms]` containing `ref_ms` in the caller's
/// timezone (`tz_offset_minutes`, e.g. `+480` for UTC+8).
pub fn compute_billing_cycle_window(
    sub: &UsageSubscription,
    ref_ms: i64,
    tz_offset_minutes: i32,
) -> BillingCycleWindow {
    let offset_ms = clamp_tz_offset_ms(tz_offset_minutes);
    let ref_day = local_day_from_utc_ms(ref_ms, offset_ms);
    let (ref_y, ref_m, _) = civil_from_days(ref_day);

    if sub.billing_cycle == SubscriptionBillingCycle::CustomHours {
        // Fixed-length window anchored at local midnight of the anchor date (or of `ref_ms`).
        let period_ms = i64::from(sub.custom_cycle_hours.unwrap_or(5).max(1)) * MS_PER_HOUR;
        let anchor_day = sub
            .cycle_anchor_date
            .as_deref()
            .and_then(parse_iso_date)
            .map(|(y, m, d)| days_from_civil(y, m, d))
            .unwrap_or(ref_day);
        let anchor_ms = day_start_utc_ms(anchor_day, offset_ms);
        let k = (ref_ms - anchor_ms).div_euclid(period_ms);
        let start_ms = anchor_ms + k * period_ms;
        let end_ms = start_ms + period_ms - 1;
        return BillingCycleWindow {
            start_ms,
            end_ms,
            start_date: format_iso_date(civil_from_days(local_day_from_utc_ms(
                start_ms, offset_ms,
            ))),
            end_date: format_iso_date(civil_from_days(local_day_from_utc_ms(end_ms, offset_ms))),
        };
    }

    let (start_day, end_day) = match sub.billing_cycle {
        SubscriptionBillingCycle::Monthly => {
            let anchor_day = sub.cycle_anchor_day.clamp(1, 31);
            let this_start = clamped_month_day(ref_y, ref_m, anchor_day);
            if ref_day >= this_start {
                let (ny, nm) = add_months(ref_y, ref_m, 1);
                let next_start = clamped_month_day(ny, nm, anchor_day);
                (this_start, next_start - 1)
            } else {
                let (py, pm) = add_months(ref_y, ref_m, -1);
                let prev_start = clamped_month_day(py, pm, anchor_day);
                (prev_start, this_start - 1)
            }
        }
        SubscriptionBillingCycle::Quarterly => {
            let anchor_date = sub.cycle_anchor_date.as_deref().and_then(parse_iso_date);
            let base_m0 = anchor_date.map(|(_, m, _)| i64::from(m) - 1).unwrap_or(0);
            let anchor_day = sub.cycle_anchor_day.clamp(1, 31);
            let ref_months = ref_y * 12 + (i64::from(ref_m) - 1);
            let k = (ref_months - base_m0).div_euclid(3);
            let q_months = base_m0 + k * 3;
            let qy = q_months.div_euclid(12);
            let qm = (q_months.rem_euclid(12) + 1) as u32;
            let cand_start = clamped_month_day(qy, qm, anchor_day);
            if ref_day >= cand_start {
                let (ny, nm) = add_months(qy, qm, 3);
                let next_start = clamped_month_day(ny, nm, anchor_day);
                (cand_start, next_start - 1)
            } else {
                let (py, pm) = add_months(qy, qm, -3);
                let prev_start = clamped_month_day(py, pm, anchor_day);
                (prev_start, cand_start - 1)
            }
        }
        SubscriptionBillingCycle::Yearly => {
            let anchor_date = sub.cycle_anchor_date.as_deref().and_then(parse_iso_date);
            let anchor_month = anchor_date.map(|(_, m, _)| m).unwrap_or(1);
            let anchor_day = sub.cycle_anchor_day.clamp(1, 31);
            let this_start = clamped_month_day(ref_y, anchor_month, anchor_day);
            if ref_day >= this_start {
                let next_start = clamped_month_day(ref_y + 1, anchor_month, anchor_day);
                (this_start, next_start - 1)
            } else {
                let prev_start = clamped_month_day(ref_y - 1, anchor_month, anchor_day);
                (prev_start, this_start - 1)
            }
        }
        SubscriptionBillingCycle::Weekly => {
            let anchor_wd = i64::from(sub.cycle_anchor_day.clamp(1, 7));
            let ref_wd = i64::from(weekday_from_days(ref_day));
            let delta = (ref_wd - anchor_wd).rem_euclid(7);
            let start = ref_day - delta;
            (start, start + 6)
        }
        SubscriptionBillingCycle::CustomDays => {
            let period = i64::from(sub.custom_cycle_days.unwrap_or(30).max(1));
            let anchor_day_num = sub
                .cycle_anchor_date
                .as_deref()
                .and_then(parse_iso_date)
                .map(|(y, m, d)| days_from_civil(y, m, d))
                .unwrap_or_else(|| {
                    clamped_month_day(ref_y, ref_m, sub.cycle_anchor_day.clamp(1, 31))
                });
            let k = (ref_day - anchor_day_num).div_euclid(period);
            let start = anchor_day_num + k * period;
            (start, start + period - 1)
        }
        // Handled by the early return above.
        SubscriptionBillingCycle::CustomHours => (ref_day, ref_day),
    };

    BillingCycleWindow {
        start_ms: day_start_utc_ms(start_day, offset_ms),
        end_ms: day_end_utc_ms(end_day, offset_ms),
        start_date: format_iso_date(civil_from_days(start_day)),
        end_date: format_iso_date(civil_from_days(end_day)),
    }
}

/// Lists all persisted subscriptions.
pub async fn list_subscriptions(store: &Store) -> Result<Vec<UsageSubscription>> {
    store
        .usage_subscriptions()
        .list()
        .await
        .map_err(map_analytics_store_error)
}

/// Validates and persists a subscription plan.
pub async fn save_subscription(
    store: &Store,
    subscription: UsageSubscription,
) -> Result<UsageSubscription> {
    store
        .usage_subscriptions()
        .save(subscription)
        .await
        .map_err(map_analytics_store_error)
}

/// Deletes a persisted subscription plan by ID.
pub async fn delete_subscription(store: &Store, id: &str) -> Result<()> {
    let removed = store
        .usage_subscriptions()
        .delete(id)
        .await
        .map_err(map_analytics_store_error)?;
    if !removed {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("Usage subscription '{id}' not found"),
        ));
    }
    Ok(())
}

/// Lists quota-cycle records, optionally filtered by subscription ID (newest period first).
pub async fn list_usage_cycles(
    store: &Store,
    subscription_id: Option<&str>,
) -> Result<Vec<UsageCycleRecord>> {
    store
        .usage_cycles()
        .list(subscription_id)
        .await
        .map_err(map_analytics_store_error)
}

/// Validates and persists a quota-cycle record.
pub async fn save_usage_cycle(store: &Store, record: UsageCycleRecord) -> Result<UsageCycleRecord> {
    store
        .usage_cycles()
        .save(record)
        .await
        .map_err(map_analytics_store_error)
}

/// Deletes a quota-cycle record by ID.
pub async fn delete_usage_cycle(store: &Store, id: &str) -> Result<()> {
    let removed = store
        .usage_cycles()
        .delete(id)
        .await
        .map_err(map_analytics_store_error)?;
    if !removed {
        return Err(BraidError::new(
            BraidError::NOT_FOUND,
            format!("Usage cycle '{id}' not found"),
        ));
    }
    Ok(())
}

/// Estimates deduplicated local tokens for a subscription inside the exact `[from_ms, to_ms]`
/// window, using default host log locations.
pub async fn estimate_usage_cycle_tokens(
    store: &Store,
    query: UsageCycleTokenEstimateQuery,
) -> Result<UsageTotals> {
    let roots = if query.include_external_logs {
        ExternalLogRoots::discover()
    } else {
        ExternalLogRoots::default()
    };
    estimate_usage_cycle_tokens_with_roots(store, query, roots).await
}

/// Deterministic variant of [`estimate_usage_cycle_tokens`] with injectable external log roots.
pub async fn estimate_usage_cycle_tokens_with_roots(
    store: &Store,
    query: UsageCycleTokenEstimateQuery,
    external_roots: ExternalLogRoots,
) -> Result<UsageTotals> {
    if query.to_ms < query.from_ms {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "周期结束时间不能早于开始时间。",
        ));
    }
    let id = query.subscription_id.trim();
    let sub = store
        .usage_subscriptions()
        .get(id)
        .await
        .map_err(map_analytics_store_error)?
        .ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("Usage subscription '{id}' not found"),
            )
        })?;
    let (records, _) =
        collect_normalized_records(store, query.include_external_logs, external_roots).await?;
    let matched = records.iter().filter(|rec| {
        rec.timestamp_ms >= query.from_ms
            && rec.timestamp_ms <= query.to_ms
            && subscription_matches_record(&sub, rec)
    });
    Ok(aggregate_totals(matched, 0))
}

/// Finds the latest locally recorded official quota percentage observed inside `[from_ms, to_ms]`
/// by reading persisted Braid `usageUpdated` events and (when enabled) external Codex session logs.
///
/// Strictly read-only: never spawns provider CLIs or issues network requests.
pub async fn find_observed_cycle_quota(
    store: &Store,
    query: UsageCycleTokenEstimateQuery,
) -> Result<Option<UsageCycleObservedQuota>> {
    let roots = if query.include_external_logs {
        ExternalLogRoots::discover()
    } else {
        ExternalLogRoots::default()
    };
    find_observed_cycle_quota_with_roots(store, query, roots).await
}

/// Deterministic variant of [`find_observed_cycle_quota`] with injectable external log roots.
pub async fn find_observed_cycle_quota_with_roots(
    store: &Store,
    query: UsageCycleTokenEstimateQuery,
    external_roots: ExternalLogRoots,
) -> Result<Option<UsageCycleObservedQuota>> {
    if query.to_ms < query.from_ms {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "周期结束时间不能早于开始时间。",
        ));
    }
    let id = query.subscription_id.trim();
    let sub = store
        .usage_subscriptions()
        .get(id)
        .await
        .map_err(map_analytics_store_error)?
        .ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("Usage subscription '{id}' not found"),
            )
        })?;

    let target_window_hours = resolve_target_window_hours(&query, &sub);
    let context_text = subscription_context_text(&sub);
    let span_ms = target_window_hours
        .map(|h| i64::from(h) * MS_PER_HOUR)
        .unwrap_or_else(|| (query.to_ms - query.from_ms).max(MS_PER_HOUR));

    let mut best: Option<UsageCycleObservedQuota> = None;

    // 1. Persisted Braid `usageUpdated` task events inside `[from_ms, to_ms]`.
    let db_events = store
        .events()
        .list_usage_updated_in_range(query.from_ms, query.to_ms)
        .await
        .map_err(map_store_error)?;
    for (provider, ts, usage) in db_events {
        if !subscription_matches_provider(&sub, &provider) {
            continue;
        }
        let item_count = usage.items.len();
        for item in usage.items {
            let Some(pct) = item.used_percent else {
                continue;
            };
            if !pct.is_finite() {
                continue;
            }
            if !matches_bucket_preference(&provider, &item.label, &context_text) {
                continue;
            }
            let item_hours = infer_quota_item_window_hours(&item.label);
            if let Some(target) = target_window_hours {
                match item_hours {
                    Some(hours) if hours != target => continue,
                    None if item_count > 1 => continue,
                    _ => {}
                }
            }
            if !resets_at_belongs_to_window(item.resets_at, query.from_ms, query.to_ms, span_ms) {
                continue;
            }
            let candidate = UsageCycleObservedQuota {
                used_percent: round_percent_tenth(pct),
                observed_at_ms: ts,
                resets_at_ms: item.resets_at,
                label: Some(item.label),
                source: "braid:events".into(),
            };
            update_best_observed_quota(&mut best, candidate);
        }
    }

    // 2. External Codex JSONL `event_msg(token_count).rate_limits` snapshots inside `[from_ms, to_ms]`.
    if query.include_external_logs
        && subscription_matches_provider(&sub, "codex")
        && let Some(codex_dir) = external_roots.codex_sessions_dir
    {
        let from_ms = query.from_ms;
        let to_ms = query.to_ms;
        let ctx_clone = context_text.clone();
        let ext_best = tokio::task::spawn_blocking(move || {
            scan_codex_observed_quota(
                &codex_dir,
                from_ms,
                to_ms,
                target_window_hours,
                span_ms,
                &ctx_clone,
            )
        })
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;
        if let Some(candidate) = ext_best {
            update_best_observed_quota(&mut best, candidate);
        }
    }

    Ok(best)
}

fn round_percent_tenth(pct: f32) -> f32 {
    (pct.clamp(0.0, 100.0) * 10.0).round() / 10.0
}

fn update_best_observed_quota(
    best: &mut Option<UsageCycleObservedQuota>,
    candidate: UsageCycleObservedQuota,
) {
    let replace = match best.as_ref() {
        None => true,
        Some(prev) => {
            candidate.observed_at_ms > prev.observed_at_ms
                || (candidate.observed_at_ms == prev.observed_at_ms
                    && candidate.used_percent > prev.used_percent)
        }
    };
    if replace {
        *best = Some(candidate);
    }
}

fn subscription_matches_provider(sub: &UsageSubscription, provider: &str) -> bool {
    if sub.providers.is_empty() {
        return true;
    }
    let rec_canon = canonical_provider(provider);
    sub.providers.iter().any(|p| {
        let p_trimmed = p.trim();
        if p_trimmed.is_empty() {
            return false;
        }
        if provider == p_trimmed {
            return true;
        }
        sub.include_remote && rec_canon == canonical_provider(p_trimmed)
    })
}

fn subscription_context_text(sub: &UsageSubscription) -> String {
    let mut parts: Vec<&str> = Vec::with_capacity(sub.model_patterns.len() + 2);
    parts.push(sub.name.as_str());
    if let Some(short) = sub.cycle_short_label.as_deref() {
        parts.push(short);
    }
    for pat in &sub.model_patterns {
        parts.push(pat.as_str());
    }
    parts.join(" ").to_ascii_lowercase()
}

fn resolve_target_window_hours(
    query: &UsageCycleTokenEstimateQuery,
    sub: &UsageSubscription,
) -> Option<u32> {
    if let Some(hours) = query.window_hours.filter(|&h| h > 0) {
        return Some(hours);
    }
    let span_hours = (query.to_ms - query.from_ms) as f64 / MS_PER_HOUR as f64;
    if (span_hours - 168.0).abs() <= 1.0 {
        return Some(168);
    }
    if (span_hours - 5.0).abs() <= 0.25 {
        return Some(5);
    }
    match sub.billing_cycle {
        SubscriptionBillingCycle::CustomHours => {
            sub.custom_cycle_hours.filter(|&h| h > 0).or(Some(5))
        }
        SubscriptionBillingCycle::Weekly => Some(168),
        _ => None,
    }
}

fn matches_bucket_preference(provider: &str, label: &str, context_lower: &str) -> bool {
    let canon = canonical_provider(provider);
    let label_lower = label.to_ascii_lowercase();
    if canon == "codex" {
        let wants_spark = context_lower.contains("spark");
        let is_spark = label_lower.contains("spark");
        return wants_spark == is_spark;
    }
    if canon == "agy" {
        let is_third_party = [
            "claude",
            "gpt",
            "openai",
            "anthropic",
            "third-party",
            "third party",
        ]
        .iter()
        .any(|kw| label_lower.contains(kw));
        let wants_third_party = ["claude", "gpt", "openai", "anthropic"]
            .iter()
            .any(|kw| context_lower.contains(kw))
            && !context_lower.contains("gemini");
        return if wants_third_party {
            is_third_party
        } else {
            !is_third_party
        };
    }
    true
}

fn infer_quota_item_window_hours(label: &str) -> Option<u32> {
    let lower = label.to_ascii_lowercase();
    // Parse explicit `<num>h` / `<num> 小时` / `<num>d` / `<num> 天` tokens.
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if let Ok(num) = lower[start..i].parse::<u32>() {
                let rest = lower[i..].trim_start();
                if rest.starts_with("小时")
                    || rest.starts_with("hours")
                    || rest.starts_with("hour")
                    || rest.starts_with("hr")
                    || (rest.starts_with('h')
                        && !rest.as_bytes().get(1).is_some_and(u8::is_ascii_alphabetic))
                {
                    return Some(num);
                }
                if rest.starts_with("天")
                    || rest.starts_with("days")
                    || rest.starts_with("day")
                    || (rest.starts_with('d')
                        && !rest.as_bytes().get(1).is_some_and(u8::is_ascii_alphabetic))
                {
                    return num.checked_mul(24);
                }
            }
        } else {
            i += 1;
        }
    }
    if lower.contains("weekly")
        || lower.contains("week")
        || lower.contains("周窗口")
        || lower.contains("每周")
        || lower.contains("周限")
    {
        return Some(168);
    }
    if lower.contains("主窗口") || lower.contains("short") || lower.contains("primary") {
        return Some(5);
    }
    None
}

fn resets_at_belongs_to_window(
    resets_at_ms: Option<i64>,
    from_ms: i64,
    to_ms: i64,
    span_ms: i64,
) -> bool {
    let Some(resets) = resets_at_ms else {
        return true;
    };
    if resets <= from_ms {
        return false;
    }
    // Exclude snapshots whose reset timestamp already belongs to a subsequent rolled-over cycle.
    // For early resets (`to_ms < original_end`), allow up to `span_ms` beyond `from_ms`
    // while still rejecting windows resetting strictly after `max(to_ms, from_ms + span_ms) + tol`.
    let tol = (span_ms / 4).max(30 * MS_PER_MINUTE);
    let expected_end = (from_ms.saturating_add(span_ms)).max(to_ms);
    resets <= expected_end.saturating_add(tol)
}

fn normalize_codex_reset_ms(raw: i64) -> Option<i64> {
    if raw <= 0 {
        return None;
    }
    if raw < 10_000_000_000 {
        raw.checked_mul(1000)
    } else {
        Some(raw)
    }
}

fn scan_codex_observed_quota(
    codex_dir: &Path,
    from_ms: i64,
    to_ms: i64,
    target_window_hours: Option<u32>,
    span_ms: i64,
    context_lower: &str,
) -> Option<UsageCycleObservedQuota> {
    if !codex_dir.is_dir() {
        return None;
    }
    let files = collect_jsonl_files(codex_dir);
    let mut best: Option<UsageCycleObservedQuota> = None;

    for path in files {
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let reader = BufReader::new(file);
        for line in reader.lines().map_while(std::result::Result::ok) {
            let trimmed = line.trim();
            if trimmed.is_empty() || !trimmed.contains("rate_limits") {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            let Some(ts) = value
                .get("timestamp")
                .and_then(parse_json_timestamp_ms)
                .filter(|&t| t >= from_ms && t <= to_ms)
            else {
                continue;
            };
            let payload = value.get("payload").unwrap_or(&value);
            let rate_limits = payload
                .get("rate_limits")
                .or_else(|| payload.pointer("/info/rate_limits"));
            let Some(rl) = rate_limits.and_then(Value::as_object) else {
                continue;
            };
            let bucket_name = rl
                .get("limit_name")
                .or_else(|| rl.get("limit_id"))
                .and_then(Value::as_str)
                .unwrap_or("codex");
            if !matches_bucket_preference("codex", bucket_name, context_lower) {
                continue;
            }

            for (slot_key, default_hours, default_label) in [
                ("primary", 5u32, "5 小时窗口"),
                ("secondary", 168u32, "7 天窗口"),
            ] {
                let Some(win) = rl.get(slot_key).and_then(Value::as_object) else {
                    continue;
                };
                let Some(pct) = win
                    .get("used_percent")
                    .or_else(|| win.get("usedPercent"))
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite())
                    .map(|v| v as f32)
                else {
                    continue;
                };
                let mins = win
                    .get("window_minutes")
                    .or_else(|| win.get("window_duration_mins"))
                    .or_else(|| win.get("windowDurationMins"))
                    .and_then(Value::as_i64)
                    .filter(|&m| m > 0);
                let win_hours = mins
                    .map(|m| ((m as f64) / 60.0).round().max(1.0) as u32)
                    .unwrap_or(default_hours);
                if let Some(target) = target_window_hours
                    && win_hours != target
                {
                    continue;
                }
                let resets_at = win
                    .get("resets_at")
                    .or_else(|| win.get("resetsAt"))
                    .and_then(Value::as_i64)
                    .and_then(normalize_codex_reset_ms);
                if !resets_at_belongs_to_window(resets_at, from_ms, to_ms, span_ms) {
                    continue;
                }
                let candidate = UsageCycleObservedQuota {
                    used_percent: round_percent_tenth(pct),
                    observed_at_ms: ts,
                    resets_at_ms: resets_at,
                    label: Some(default_label.into()),
                    source: "external:codex".into(),
                };
                update_best_observed_quota(&mut best, candidate);
            }
        }
    }

    best
}

/// Builds a complete usage analytics and subscription billing-cycle report using default host paths.
pub async fn generate_usage_analytics(
    store: &Store,
    query: UsageAnalyticsQuery,
) -> Result<UsageAnalyticsReport> {
    let roots = if query.include_external_logs {
        ExternalLogRoots::discover()
    } else {
        ExternalLogRoots::default()
    };
    generate_usage_analytics_with_roots(store, query, roots, now_ms()).await
}

/// Builds a deterministic usage analytics report with explicit external log roots and clock.
pub async fn generate_usage_analytics_with_roots(
    store: &Store,
    query: UsageAnalyticsQuery,
    external_roots: ExternalLogRoots,
    current_ms: i64,
) -> Result<UsageAnalyticsReport> {
    let subscriptions = store
        .usage_subscriptions()
        .list()
        .await
        .map_err(map_analytics_store_error)?;

    let offset_ms = clamp_tz_offset_ms(query.tz_offset_minutes);
    let (from_ms, to_ms) = resolve_query_range(&query, current_ms, offset_ms);

    let (all_records, external_dedup_by_source) =
        collect_normalized_records(store, query.include_external_logs, external_roots).await?;

    // Filter records for the requested report range and optional provider/workspace filters.
    let provider_filter = query
        .provider_filter
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let workspace_filter = query
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let filtered: Vec<&NormalizedRecord> = all_records
        .iter()
        .filter(|rec| rec.timestamp_ms >= from_ms && rec.timestamp_ms <= to_ms)
        .filter(|rec| {
            provider_filter.is_none_or(|filter| {
                let display = display_provider(&rec.provider, query.merge_remote_providers);
                rec.provider == filter || display == filter
            })
        })
        .filter(|rec| workspace_filter.is_none_or(|ws| rec.workspace_id == ws))
        .collect();

    let totals = aggregate_totals(filtered.iter().copied(), offset_ms);

    // Provider breakdown
    let mut by_provider_groups: BTreeMap<String, Vec<&NormalizedRecord>> = BTreeMap::new();
    for rec in &filtered {
        let key = display_provider(&rec.provider, query.merge_remote_providers);
        by_provider_groups.entry(key).or_default().push(*rec);
    }
    let mut by_provider: Vec<UsageProviderBreakdown> = by_provider_groups
        .into_iter()
        .map(|(provider, group)| {
            let group_totals = aggregate_totals(group.iter().copied(), offset_ms);
            let models = top_models_for_records(&group);
            UsageProviderBreakdown {
                provider,
                totals: group_totals,
                models,
            }
        })
        .collect();
    by_provider.sort_by(|a, b| {
        b.totals
            .total_tokens
            .cmp(&a.totals.total_tokens)
            .then_with(|| b.totals.turn_count.cmp(&a.totals.turn_count))
            .then_with(|| a.provider.cmp(&b.provider))
    });

    // Model breakdown
    let mut by_model_groups: BTreeMap<(String, String), Vec<&NormalizedRecord>> = BTreeMap::new();
    for rec in &filtered {
        let provider_key = display_provider(&rec.provider, query.merge_remote_providers);
        by_model_groups
            .entry((provider_key, rec.model.clone()))
            .or_default()
            .push(*rec);
    }
    let mut by_model: Vec<UsageModelBreakdown> = by_model_groups
        .into_iter()
        .map(|((provider, model), group)| UsageModelBreakdown {
            model,
            provider,
            totals: aggregate_totals(group.iter().copied(), offset_ms),
        })
        .collect();
    by_model.sort_by(|a, b| {
        b.totals
            .total_tokens
            .cmp(&a.totals.total_tokens)
            .then_with(|| b.totals.turn_count.cmp(&a.totals.turn_count))
            .then_with(|| a.model.cmp(&b.model))
    });

    // Workspace breakdown
    let mut by_workspace_groups: BTreeMap<String, (String, Vec<&NormalizedRecord>)> =
        BTreeMap::new();
    for rec in &filtered {
        let entry = by_workspace_groups
            .entry(rec.workspace_id.clone())
            .or_insert_with(|| (rec.workspace_name.clone(), Vec::new()));
        entry.1.push(*rec);
    }
    let mut by_workspace: Vec<UsageWorkspaceBreakdown> = by_workspace_groups
        .into_iter()
        .map(
            |(workspace_id, (workspace_name, group))| UsageWorkspaceBreakdown {
                workspace_id,
                workspace_name,
                totals: aggregate_totals(group.iter().copied(), offset_ms),
            },
        )
        .collect();
    by_workspace.sort_by(|a, b| {
        b.totals
            .total_tokens
            .cmp(&a.totals.total_tokens)
            .then_with(|| b.totals.turn_count.cmp(&a.totals.turn_count))
            .then_with(|| a.workspace_name.cmp(&b.workspace_name))
    });

    // Daily time series in caller's local timezone
    let daily = build_daily_series(
        &filtered,
        from_ms,
        to_ms,
        offset_ms,
        query.merge_remote_providers,
    );

    // Data source summary
    let sources = build_source_summaries(
        &filtered,
        query.include_external_logs,
        &external_dedup_by_source,
    );

    // Per-subscription independent billing-cycle summaries
    let ref_ms = query
        .to_ms
        .map(|end| end.saturating_sub(1))
        .unwrap_or(current_ms);
    let subscription_summaries: Vec<SubscriptionUsageSummary> = subscriptions
        .into_iter()
        .map(|sub| {
            let window = compute_billing_cycle_window(&sub, ref_ms, query.tz_offset_minutes);
            let matched: Vec<&NormalizedRecord> = all_records
                .iter()
                .filter(|rec| {
                    rec.timestamp_ms >= window.start_ms && rec.timestamp_ms <= window.end_ms
                })
                .filter(|rec| subscription_matches_record(&sub, rec))
                .collect();
            let auto_totals = aggregate_totals(matched.iter().copied(), offset_ms);
            let effective_total_tokens = auto_totals
                .total_tokens
                .saturating_add(sub.manual_used_tokens.unwrap_or(0));
            let quota_used_percent =
                compute_quota_used_percent(&sub, effective_total_tokens, auto_totals.turn_count);
            let matched_models = top_models_for_records(&matched);

            SubscriptionUsageSummary {
                subscription: sub,
                cycle_start_ms: window.start_ms,
                cycle_end_ms: window.end_ms,
                cycle_start_date: window.start_date,
                cycle_end_date: window.end_date,
                auto_totals,
                effective_total_tokens,
                quota_used_percent,
                matched_models,
            }
        })
        .collect();

    Ok(UsageAnalyticsReport {
        generated_at: current_ms,
        from_ms,
        to_ms,
        tz_offset_minutes: query.tz_offset_minutes,
        include_external_logs: query.include_external_logs,
        merge_remote_providers: query.merge_remote_providers,
        totals,
        by_provider,
        by_model,
        by_workspace,
        daily,
        subscriptions: subscription_summaries,
        sources,
    })
}

/// Collects Braid turns plus (optionally) read-only external agent logs, deduplicated by session.
async fn collect_normalized_records(
    store: &Store,
    include_external_logs: bool,
    external_roots: ExternalLogRoots,
) -> Result<(Vec<NormalizedRecord>, BTreeMap<&'static str, u64>)> {
    let snapshot = store
        .analytics()
        .collect_usage()
        .await
        .map_err(map_analytics_store_error)?;

    // Build known session sets for cross-source deduplication.
    let mut known_by_provider: HashSet<(String, String)> = HashSet::new();
    for (provider, raw_sid) in &snapshot.known_sessions {
        let norm_sid = normalize_session_id(raw_sid);
        if norm_sid.is_empty() {
            continue;
        }
        known_by_provider.insert((canonical_provider(provider), norm_sid));
    }

    let mut all_records: Vec<NormalizedRecord> = Vec::with_capacity(snapshot.turns.len());
    for turn in snapshot.turns {
        let timestamp_ms = turn.ended_at.unwrap_or(turn.started_at);
        let usage = turn.usage.unwrap_or(TokenUsage {
            input: 0,
            output: 0,
            cached: None,
            reasoning: None,
        });
        let cached_tokens = usage.cached.unwrap_or(0);
        let input_tokens = usage.input.max(cached_tokens);
        all_records.push(NormalizedRecord {
            source: "braid",
            provider: turn.provider,
            model: turn.model,
            workspace_id: turn.workspace_id,
            workspace_name: turn.workspace_name,
            task_key: format!("braid:{}", turn.task_id),
            timestamp_ms,
            duration_ms: turn.duration_ms,
            input_tokens,
            cached_tokens,
            output_tokens: usage.output,
            reasoning_tokens: usage.reasoning.unwrap_or(0),
        });
    }

    let mut external_dedup_by_source: BTreeMap<&'static str, u64> = BTreeMap::new();
    if include_external_logs {
        let known_clone = known_by_provider.clone();
        let scan_output = tokio::task::spawn_blocking(move || {
            let opencode =
                scan_opencode_external(external_roots.opencode_db.as_deref(), &known_clone);
            let codex =
                scan_codex_external(external_roots.codex_sessions_dir.as_deref(), &known_clone);
            let pi = scan_pi_external(external_roots.pi_sessions_dir.as_deref(), &known_clone);
            (opencode, codex, pi)
        })
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))?;

        let (opencode, codex, pi) = scan_output;
        for (source_key, res) in [
            ("external:opencode", opencode),
            ("external:codex", codex),
            ("external:pi", pi),
        ] {
            external_dedup_by_source.insert(source_key, res.deduplicated_sessions);
            all_records.extend(res.records);
        }
    }

    Ok((all_records, external_dedup_by_source))
}

fn map_analytics_store_error(err: StoreError) -> BraidError {
    match err {
        StoreError::InvalidInput(msg) => BraidError::new(BraidError::CONFLICT, msg),
        other => map_store_error(other),
    }
}

fn display_provider(provider: &str, merge_remote: bool) -> String {
    if merge_remote {
        canonical_provider(provider)
    } else {
        provider.to_owned()
    }
}

fn subscription_matches_record(sub: &UsageSubscription, rec: &NormalizedRecord) -> bool {
    let provider_ok = if sub.providers.is_empty() {
        true
    } else {
        let rec_canon = canonical_provider(&rec.provider);
        sub.providers.iter().any(|p| {
            let p_trimmed = p.trim();
            if p_trimmed.is_empty() {
                return false;
            }
            if rec.provider == p_trimmed {
                return true;
            }
            sub.include_remote && rec_canon == canonical_provider(p_trimmed)
        })
    };
    if !provider_ok {
        return false;
    }

    if sub.model_patterns.is_empty() {
        return true;
    }
    let model_lower = rec.model.to_ascii_lowercase();
    sub.model_patterns.iter().any(|pat| {
        let needle = pat.trim().to_ascii_lowercase();
        !needle.is_empty() && model_lower.contains(&needle)
    })
}

fn compute_quota_used_percent(
    sub: &UsageSubscription,
    effective_total_tokens: u64,
    turn_count: u64,
) -> Option<f32> {
    if let Some(token_quota) = sub.token_quota.filter(|&q| q > 0) {
        let pct = (effective_total_tokens as f64 / token_quota as f64) * 100.0;
        return Some((pct.min(999.9) * 10.0).round() as f32 / 10.0);
    }
    if let Some(turn_quota) = sub.turn_quota.filter(|&q| q > 0) {
        let pct = (turn_count as f64 / turn_quota as f64) * 100.0;
        return Some((pct.min(999.9) * 10.0).round() as f32 / 10.0);
    }
    sub.manual_used_percent
}

fn resolve_query_range(query: &UsageAnalyticsQuery, now_ms: i64, offset_ms: i64) -> (i64, i64) {
    let today_day = local_day_from_utc_ms(now_ms, offset_ms);
    let (y, m, _) = civil_from_days(today_day);
    let default_from = day_start_utc_ms(days_from_civil(y, m, 1), offset_ms);
    let default_to = day_end_utc_ms(today_day, offset_ms);

    let from_ms = query.from_ms.unwrap_or(default_from);
    let to_ms = query.to_ms.unwrap_or(default_to);
    if from_ms <= to_ms {
        (from_ms, to_ms)
    } else {
        (to_ms, from_ms)
    }
}

fn aggregate_totals<'a>(
    records: impl Iterator<Item = &'a NormalizedRecord>,
    offset_ms: i64,
) -> UsageTotals {
    let mut input_tokens = 0u64;
    let mut cached_tokens = 0u64;
    let mut output_tokens = 0u64;
    let mut reasoning_tokens = 0u64;
    let mut turn_count = 0u64;
    let mut total_duration_ms = 0u64;
    let mut tasks: HashSet<&str> = HashSet::new();
    let mut days: HashSet<i64> = HashSet::new();

    for rec in records {
        input_tokens = input_tokens.saturating_add(rec.input_tokens);
        cached_tokens = cached_tokens.saturating_add(rec.cached_tokens);
        output_tokens = output_tokens.saturating_add(rec.output_tokens);
        reasoning_tokens = reasoning_tokens.saturating_add(rec.reasoning_tokens);
        turn_count = turn_count.saturating_add(1);
        total_duration_ms = total_duration_ms.saturating_add(rec.duration_ms);
        tasks.insert(rec.task_key.as_str());
        days.insert(local_day_from_utc_ms(rec.timestamp_ms, offset_ms));
    }

    UsageTotals {
        input_tokens,
        cached_tokens,
        output_tokens,
        reasoning_tokens,
        total_tokens: input_tokens.saturating_add(output_tokens),
        turn_count,
        task_count: tasks.len() as u64,
        active_days: days.len() as u32,
        total_duration_ms,
    }
}

fn top_models_for_records(records: &[&NormalizedRecord]) -> Vec<String> {
    let mut by_model: HashMap<&str, u64> = HashMap::new();
    for rec in records {
        *by_model.entry(rec.model.as_str()).or_insert(0) += rec.total_tokens().max(1);
    }
    let mut ranked: Vec<(&str, u64)> = by_model.into_iter().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(b.0)));
    ranked.into_iter().map(|(m, _)| m.to_owned()).collect()
}

fn build_daily_series(
    records: &[&NormalizedRecord],
    from_ms: i64,
    to_ms: i64,
    offset_ms: i64,
    merge_remote: bool,
) -> Vec<UsageDailyPoint> {
    let mut buckets: BTreeMap<i64, UsageDailyPoint> = BTreeMap::new();
    let start_day = local_day_from_utc_ms(from_ms, offset_ms);
    let end_day = local_day_from_utc_ms(to_ms, offset_ms);

    if end_day >= start_day && (end_day - start_day) <= MAX_ZERO_FILLED_DAILY_SPAN {
        for day in start_day..=end_day {
            buckets.insert(
                day,
                UsageDailyPoint {
                    date: format_iso_date(civil_from_days(day)),
                    input_tokens: 0,
                    cached_tokens: 0,
                    output_tokens: 0,
                    reasoning_tokens: 0,
                    total_tokens: 0,
                    turn_count: 0,
                    by_provider: BTreeMap::new(),
                },
            );
        }
    }

    for rec in records {
        let day = local_day_from_utc_ms(rec.timestamp_ms, offset_ms);
        let point = buckets.entry(day).or_insert_with(|| UsageDailyPoint {
            date: format_iso_date(civil_from_days(day)),
            input_tokens: 0,
            cached_tokens: 0,
            output_tokens: 0,
            reasoning_tokens: 0,
            total_tokens: 0,
            turn_count: 0,
            by_provider: BTreeMap::new(),
        });
        point.input_tokens = point.input_tokens.saturating_add(rec.input_tokens);
        point.cached_tokens = point.cached_tokens.saturating_add(rec.cached_tokens);
        point.output_tokens = point.output_tokens.saturating_add(rec.output_tokens);
        point.reasoning_tokens = point.reasoning_tokens.saturating_add(rec.reasoning_tokens);
        point.total_tokens = point.total_tokens.saturating_add(rec.total_tokens());
        point.turn_count = point.turn_count.saturating_add(1);
        let provider_key = display_provider(&rec.provider, merge_remote);
        *point.by_provider.entry(provider_key).or_insert(0) += rec.total_tokens();
    }

    buckets.into_values().collect()
}

fn build_source_summaries(
    filtered: &[&NormalizedRecord],
    include_external_logs: bool,
    external_dedup: &BTreeMap<&'static str, u64>,
) -> Vec<UsageSourceSummary> {
    let mut grouped: BTreeMap<&'static str, (u64, HashSet<&str>, u64)> = BTreeMap::new();
    for rec in filtered {
        let entry = grouped
            .entry(rec.source)
            .or_insert_with(|| (0, HashSet::new(), 0));
        entry.0 = entry.0.saturating_add(1);
        entry.1.insert(rec.task_key.as_str());
        entry.2 = entry.2.saturating_add(rec.total_tokens());
    }

    let mut out = Vec::new();
    let braid_stats = grouped.remove("braid").unwrap_or((0, HashSet::new(), 0));
    out.push(UsageSourceSummary {
        source: "braid".into(),
        turn_count: braid_stats.0,
        session_count: braid_stats.1.len() as u64,
        total_tokens: braid_stats.2,
        deduplicated_sessions: 0,
    });

    if include_external_logs {
        for key in ["external:opencode", "external:codex", "external:pi"] {
            let stats = grouped.remove(key).unwrap_or((0, HashSet::new(), 0));
            let dedup = external_dedup.get(key).copied().unwrap_or(0);
            if stats.0 > 0 || dedup > 0 {
                out.push(UsageSourceSummary {
                    source: key.into(),
                    turn_count: stats.0,
                    session_count: stats.1.len() as u64,
                    total_tokens: stats.2,
                    deduplicated_sessions: dedup,
                });
            }
        }
    }

    out
}

// -----------------------------------------------------------------------------
// Read-only External Log Scanners (OpenCode / Codex / Pi)
// -----------------------------------------------------------------------------

fn scan_opencode_external(
    db_path: Option<&Path>,
    known_by_provider: &HashSet<(String, String)>,
) -> ExternalScanResult {
    let Some(path) = db_path else {
        return ExternalScanResult::default();
    };
    let rows = read_opencode_db_readonly(path);
    process_opencode_records(rows, known_by_provider)
}

fn process_opencode_records(
    rows: Vec<braid_store::ExternalOpenCodeRecord>,
    known_by_provider: &HashSet<(String, String)>,
) -> ExternalScanResult {
    if rows.is_empty() {
        return ExternalScanResult::default();
    }

    let mut result = ExternalScanResult::default();
    let mut included_sessions: BTreeSet<String> = BTreeSet::new();
    let mut deduped_sessions: BTreeSet<String> = BTreeSet::new();

    for row in rows {
        let norm_sid = normalize_session_id(&row.session_id);
        if !norm_sid.is_empty()
            && known_by_provider.contains(&("opencode".into(), norm_sid.clone()))
        {
            deduped_sessions.insert(norm_sid);
            continue;
        }
        included_sessions.insert(row.session_id.clone());
        let (workspace_id, workspace_name) =
            external_workspace_label("opencode", row.cwd.as_deref());
        let cached = row.usage.cached.unwrap_or(0);
        result.records.push(NormalizedRecord {
            source: "external:opencode",
            provider: "opencode".into(),
            model: row.model,
            workspace_id,
            workspace_name,
            task_key: format!("ext:opencode:{}", row.session_id),
            timestamp_ms: row.timestamp_ms,
            duration_ms: row.duration_ms,
            input_tokens: row.usage.input.max(cached),
            cached_tokens: cached,
            output_tokens: row.usage.output,
            reasoning_tokens: row.usage.reasoning.unwrap_or(0),
        });
    }

    result.sessions_included = included_sessions.len() as u64;
    result.deduplicated_sessions = deduped_sessions.len() as u64;
    result
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct CodexTokenSnapshot {
    input: u64,
    cached: u64,
    output: u64,
    reasoning: u64,
    total: u64,
}

fn parse_codex_token_snapshot(val: &Value) -> Option<CodexTokenSnapshot> {
    let obj = val.as_object()?;
    let input = json_u64(obj.get("input_tokens").or_else(|| obj.get("inputTokens")));
    let cached = json_u64(
        obj.get("cached_input_tokens")
            .or_else(|| obj.get("cachedInputTokens")),
    );
    let output = json_u64(obj.get("output_tokens").or_else(|| obj.get("outputTokens")));
    let reasoning = json_u64(
        obj.get("reasoning_output_tokens")
            .or_else(|| obj.get("reasoningOutputTokens")),
    );
    let total = json_u64(obj.get("total_tokens").or_else(|| obj.get("totalTokens")));
    if input == 0 && cached == 0 && output == 0 && reasoning == 0 && total == 0 {
        return None;
    }
    Some(CodexTokenSnapshot {
        input: input.max(cached),
        cached,
        output,
        reasoning,
        total,
    })
}

fn scan_codex_external(
    sessions_dir: Option<&Path>,
    known_by_provider: &HashSet<(String, String)>,
) -> ExternalScanResult {
    let Some(root) = sessions_dir else {
        return ExternalScanResult::default();
    };
    let files = collect_jsonl_files(root);
    let mut result = ExternalScanResult::default();
    let mut included_sessions: BTreeSet<String> = BTreeSet::new();
    let mut deduped_sessions: BTreeSet<String> = BTreeSet::new();

    for path in files {
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let fallback_sid = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();

        let mut session_id: Option<String> = None;
        let mut session_cwd: Option<String> = None;
        let mut active_model = String::from("unknown");
        let mut prev_total: Option<CodexTokenSnapshot> = None;
        let mut pending: Vec<(i64, String, CodexTokenSnapshot)> = Vec::new();
        let mut last_ts: Option<i64> = None;

        for line in BufReader::new(file)
            .lines()
            .map_while(std::result::Result::ok)
        {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };

            if let Some(ts) = value.get("timestamp").and_then(parse_json_timestamp_ms) {
                last_ts = Some(ts);
            }

            let entry_type = value.get("type").and_then(Value::as_str).unwrap_or("");
            let payload = value.get("payload").unwrap_or(&value);

            match entry_type {
                "session_meta" => {
                    if let Some(id) = payload
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        session_id = Some(id.to_owned());
                    }
                    if let Some(cwd) = payload
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        session_cwd = Some(cwd.to_owned());
                    }
                }
                "turn_context" => {
                    if let Some(model) = payload
                        .get("model")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        active_model = model.to_owned();
                    }
                    if session_cwd.is_none()
                        && let Some(cwd) = payload
                            .get("cwd")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    {
                        session_cwd = Some(cwd.to_owned());
                    }
                }
                "event_msg" => {
                    let sub_type = payload.get("type").and_then(Value::as_str).unwrap_or("");
                    if sub_type == "token_count" {
                        let info = payload.get("info").unwrap_or(payload);
                        let last_usage = info
                            .get("last_token_usage")
                            .or_else(|| info.get("last"))
                            .and_then(parse_codex_token_snapshot);
                        let total_usage = info
                            .get("total_token_usage")
                            .or_else(|| info.get("total"))
                            .and_then(parse_codex_token_snapshot);

                        let delta = compute_codex_delta(prev_total, total_usage, last_usage);
                        if let Some(tot) = total_usage {
                            prev_total = Some(tot);
                        }
                        if let Some(step) = delta {
                            let ts = value
                                .get("timestamp")
                                .and_then(parse_json_timestamp_ms)
                                .or(last_ts)
                                .unwrap_or_else(|| file_mtime_ms(&path));
                            pending.push((ts, active_model.clone(), step));
                        }
                    }
                }
                _ => {}
            }
        }

        let resolved_sid = session_id.unwrap_or(fallback_sid);
        let norm_sid = normalize_session_id(&resolved_sid);
        if !norm_sid.is_empty() && known_by_provider.contains(&("codex".into(), norm_sid.clone())) {
            deduped_sessions.insert(norm_sid);
            continue;
        }
        if pending.is_empty() {
            continue;
        }

        included_sessions.insert(resolved_sid.clone());
        let (workspace_id, workspace_name) =
            external_workspace_label("codex", session_cwd.as_deref());
        for (ts, model, step) in pending {
            result.records.push(NormalizedRecord {
                source: "external:codex",
                provider: "codex".into(),
                model,
                workspace_id: workspace_id.clone(),
                workspace_name: workspace_name.clone(),
                task_key: format!("ext:codex:{resolved_sid}"),
                timestamp_ms: ts,
                duration_ms: 0,
                input_tokens: step.input,
                cached_tokens: step.cached,
                output_tokens: step.output,
                reasoning_tokens: step.reasoning,
            });
        }
    }

    result.sessions_included = included_sessions.len() as u64;
    result.deduplicated_sessions = deduped_sessions.len() as u64;
    result
}

fn compute_codex_delta(
    prev_total: Option<CodexTokenSnapshot>,
    total_usage: Option<CodexTokenSnapshot>,
    last_usage: Option<CodexTokenSnapshot>,
) -> Option<CodexTokenSnapshot> {
    match (prev_total, total_usage, last_usage) {
        // Duplicate cumulative snapshot (e.g. repeated rate-limit updates) -> skip.
        (Some(prev), Some(curr), _) if prev == curr => None,
        // Monotonic cumulative increase -> prefer exact delta from totals.
        (Some(prev), Some(curr), _) if curr.input >= prev.input && curr.output >= prev.output => {
            let input = curr.input.saturating_sub(prev.input);
            let cached = curr.cached.saturating_sub(prev.cached);
            let output = curr.output.saturating_sub(prev.output);
            let reasoning = curr.reasoning.saturating_sub(prev.reasoning);
            if input == 0 && output == 0 && cached == 0 && reasoning == 0 {
                None
            } else {
                Some(CodexTokenSnapshot {
                    input: input.max(cached),
                    cached,
                    output,
                    reasoning,
                    total: input.saturating_add(output),
                })
            }
        }
        // First snapshot or non-monotonic reset -> prefer last_usage, else total_usage.
        (_, Some(curr), Some(last)) => Some(last).or(Some(curr)),
        (_, Some(curr), None) => Some(curr),
        (_, None, Some(last)) => Some(last),
        (_, None, None) => None,
    }
}

fn scan_pi_external(
    sessions_dir: Option<&Path>,
    known_by_provider: &HashSet<(String, String)>,
) -> ExternalScanResult {
    let Some(root) = sessions_dir else {
        return ExternalScanResult::default();
    };
    let files = collect_jsonl_files(root);
    let mut result = ExternalScanResult::default();
    let mut included_sessions: BTreeSet<String> = BTreeSet::new();
    let mut deduped_sessions: BTreeSet<String> = BTreeSet::new();

    for path in files {
        let Ok(file) = File::open(&path) else {
            continue;
        };
        let fallback_sid = path
            .file_stem()
            .map(|s| s.to_string_lossy().into_owned())
            .unwrap_or_default();

        let mut session_id: Option<String> = None;
        let mut session_cwd: Option<String> = None;
        let mut active_model = String::from("unknown");
        let mut pending: Vec<(i64, String, TokenUsage)> = Vec::new();
        let mut last_ts: Option<i64> = None;

        for line in BufReader::new(file)
            .lines()
            .map_while(std::result::Result::ok)
        {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(value) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };

            if let Some(ts) = value.get("timestamp").and_then(parse_json_timestamp_ms) {
                last_ts = Some(ts);
            }

            let entry_type = value.get("type").and_then(Value::as_str).unwrap_or("");
            match entry_type {
                "session" => {
                    if let Some(id) = value
                        .get("id")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        session_id = Some(id.to_owned());
                    }
                    if let Some(cwd) = value
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        session_cwd = Some(cwd.to_owned());
                    }
                }
                "model_change" => {
                    if let Some(model) = value
                        .get("modelId")
                        .or_else(|| value.get("model"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        active_model = model.to_owned();
                    }
                }
                "message" => {
                    let msg = value.get("message").unwrap_or(&value);
                    if let Some((ts, model, usage)) =
                        extract_pi_assistant_usage(msg, &value, &active_model, last_ts, &path)
                    {
                        pending.push((ts, model, usage));
                    }
                }
                _ => {
                    if value.get("role").and_then(Value::as_str) == Some("assistant")
                        && let Some((ts, model, usage)) = extract_pi_assistant_usage(
                            &value,
                            &value,
                            &active_model,
                            last_ts,
                            &path,
                        )
                    {
                        pending.push((ts, model, usage));
                    }
                }
            }
        }

        let resolved_sid = session_id.unwrap_or(fallback_sid);
        let norm_sid = normalize_session_id(&resolved_sid);
        if !norm_sid.is_empty() && known_by_provider.contains(&("pi".into(), norm_sid.clone())) {
            deduped_sessions.insert(norm_sid);
            continue;
        }
        if pending.is_empty() {
            continue;
        }

        included_sessions.insert(resolved_sid.clone());
        let (workspace_id, workspace_name) = external_workspace_label("pi", session_cwd.as_deref());
        for (ts, model, usage) in pending {
            let cached = usage.cached.unwrap_or(0);
            result.records.push(NormalizedRecord {
                source: "external:pi",
                provider: "pi".into(),
                model,
                workspace_id: workspace_id.clone(),
                workspace_name: workspace_name.clone(),
                task_key: format!("ext:pi:{resolved_sid}"),
                timestamp_ms: ts,
                duration_ms: 0,
                input_tokens: usage.input.max(cached),
                cached_tokens: cached,
                output_tokens: usage.output,
                reasoning_tokens: usage.reasoning.unwrap_or(0),
            });
        }
    }

    result.sessions_included = included_sessions.len() as u64;
    result.deduplicated_sessions = deduped_sessions.len() as u64;
    result
}

fn extract_pi_assistant_usage(
    msg: &Value,
    envelope: &Value,
    active_model: &str,
    last_ts: Option<i64>,
    path: &Path,
) -> Option<(i64, String, TokenUsage)> {
    if msg.get("role").and_then(Value::as_str) != Some("assistant") {
        return None;
    }
    let usage_obj = msg.get("usage")?.as_object()?;
    let raw_input = json_u64(usage_obj.get("input"));
    let output = json_u64(usage_obj.get("output"));
    let cache_read = json_u64(
        usage_obj
            .get("cacheRead")
            .or_else(|| usage_obj.get("cache_read")),
    );
    let cache_write = json_u64(
        usage_obj
            .get("cacheWrite")
            .or_else(|| usage_obj.get("cache_write")),
    );
    let reasoning = json_u64(usage_obj.get("reasoning"));
    let total_input = raw_input
        .saturating_add(cache_read)
        .saturating_add(cache_write);
    if total_input == 0 && output == 0 && cache_read == 0 && reasoning == 0 {
        return None;
    }

    let model = msg
        .get("model")
        .and_then(|v| v.as_str().or_else(|| v.get("id").and_then(Value::as_str)))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| active_model.to_owned());

    let ts = msg
        .get("timestamp")
        .and_then(parse_json_timestamp_ms)
        .or_else(|| envelope.get("timestamp").and_then(parse_json_timestamp_ms))
        .or(last_ts)
        .unwrap_or_else(|| file_mtime_ms(path));

    Some((
        ts,
        model,
        TokenUsage {
            input: total_input,
            output,
            cached: (cache_read > 0).then_some(cache_read),
            reasoning: (reasoning > 0).then_some(reasoning),
        },
    ))
}

fn collect_jsonl_files(root: &Path) -> Vec<PathBuf> {
    if !root.is_dir() {
        return Vec::new();
    }
    let mut files = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_dir() {
                stack.push(path);
            } else if meta.is_file()
                && path
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("jsonl"))
            {
                files.push(path);
            }
        }
    }
    files.sort();
    files
}

fn external_workspace_label(provider: &str, cwd: Option<&str>) -> (String, String) {
    if let Some(dir) = cwd.map(str::trim).filter(|s| !s.is_empty()) {
        let name = Path::new(dir)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|n| !n.is_empty())
            .unwrap_or(dir);
        (format!("external:{provider}:{dir}"), name.to_owned())
    } else {
        (
            format!("external:{provider}"),
            format!("External · {provider}"),
        )
    }
}

fn file_mtime_ms(path: &Path) -> i64 {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn json_u64(val: Option<&Value>) -> u64 {
    val.and_then(|v| {
        v.as_u64()
            .or_else(|| v.as_i64().filter(|&n| n >= 0).map(|n| n as u64))
            .or_else(|| {
                v.as_f64()
                    .filter(|&f| f.is_finite() && f >= 0.0)
                    .map(|f| f as u64)
            })
    })
    .unwrap_or(0)
}

fn parse_json_timestamp_ms(val: &Value) -> Option<i64> {
    if let Some(num) = val.as_i64() {
        return Some(if num > 0 && num < 10_000_000_000 {
            num.saturating_mul(1_000)
        } else {
            num
        });
    }
    if let Some(num) = val.as_f64().filter(|f| f.is_finite()) {
        let n = num as i64;
        return Some(if n > 0 && n < 10_000_000_000 {
            n.saturating_mul(1_000)
        } else {
            n
        });
    }
    val.as_str().and_then(parse_rfc3339_ms)
}

/// Parses a provider RFC 3339 timestamp as Unix milliseconds.
pub fn parse_rfc3339_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() < 20 {
        return None;
    }
    let number = |start: usize, end: usize| -> Option<i64> {
        let digits = trimmed.get(start..end)?;
        digits.bytes().all(|b| b.is_ascii_digit()).then_some(())?;
        digits.parse::<i64>().ok()
    };
    if bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(b'T' | b't' | b' '))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }
    let year = number(0, 4)?;
    let month = number(5, 7)? as u32;
    let day = number(8, 10)? as u32;
    let hour = number(11, 13)?;
    let minute = number(14, 16)?;
    let second = number(17, 19)?;
    if !(1..=12).contains(&month)
        || day < 1
        || day > days_in_month(year, month)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }

    let mut zone_start = 19;
    let mut millis = 0i64;
    if bytes.get(zone_start) == Some(&b'.') {
        zone_start += 1;
        let fraction = bytes[zone_start..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if fraction == 0 {
            return None;
        }
        for place in 0..fraction.min(3) {
            millis += i64::from(bytes[zone_start + place] - b'0') * [100, 10, 1][place];
        }
        zone_start += fraction;
    }

    let offset_secs = match bytes.get(zone_start..)? {
        b"Z" | b"z" => 0,
        [sign @ (b'+' | b'-'), _, _, b':', _, _] => {
            let h = number(zone_start + 1, zone_start + 3)?;
            let m = number(zone_start + 4, zone_start + 6)?;
            if h > 23 || m > 59 {
                return None;
            }
            (h * 3600 + m * 60) * if *sign == b'+' { 1 } else { -1 }
        }
        _ => return None,
    };

    let days = days_from_civil(year, month, day);
    Some((days * 86_400 + hour * 3600 + minute * 60 + second - offset_secs) * 1_000 + millis)
}

// -----------------------------------------------------------------------------
// Calendar helpers
// -----------------------------------------------------------------------------

fn clamp_tz_offset_ms(tz_offset_minutes: i32) -> i64 {
    i64::from(tz_offset_minutes.clamp(-840, 840)) * MS_PER_MINUTE
}

fn local_day_from_utc_ms(utc_ms: i64, offset_ms: i64) -> i64 {
    utc_ms.saturating_add(offset_ms).div_euclid(MS_PER_DAY)
}

fn day_start_utc_ms(local_day: i64, offset_ms: i64) -> i64 {
    local_day * MS_PER_DAY - offset_ms
}

fn day_end_utc_ms(local_day: i64, offset_ms: i64) -> i64 {
    (local_day + 1) * MS_PER_DAY - 1 - offset_ms
}

fn is_leap_year(year: i64) -> bool {
    year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 30,
    }
}

fn clamped_month_day(year: i64, month: u32, anchor_day: u32) -> i64 {
    let day = anchor_day.clamp(1, days_in_month(year, month));
    days_from_civil(year, month, day)
}

fn add_months(year: i64, month: u32, delta: i64) -> (i64, u32) {
    let total = year * 12 + (i64::from(month) - 1) + delta;
    (total.div_euclid(12), (total.rem_euclid(12) + 1) as u32)
}

fn parse_iso_date(raw: &str) -> Option<(i64, u32, u32)> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return None;
    }
    let y: i64 = trimmed[0..4].parse().ok()?;
    let m: u32 = trimmed[5..7].parse().ok()?;
    let d: u32 = trimmed[8..10].parse().ok()?;
    if !(1..=12).contains(&m) || d < 1 || d > days_in_month(y, m) {
        return None;
    }
    Some((y, m, d))
}

fn format_iso_date((y, m, d): (i64, u32, u32)) -> String {
    format!("{y:04}-{m:02}-{d:02}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use braid_protocol::{
        ApprovalPolicy, ContentBlock, DiffStats, StopReason, Task, TaskEvent, TaskStatus, Workspace,
    };

    fn utc_ms(y: i64, m: u32, d: u32, h: i64, min: i64, sec: i64) -> i64 {
        (days_from_civil(y, m, d) * 86_400 + h * 3600 + min * 60 + sec) * 1_000
    }

    fn base_sub(cycle: SubscriptionBillingCycle, anchor_day: u32) -> UsageSubscription {
        UsageSubscription {
            id: "sub-test".into(),
            name: "Test Sub".into(),
            providers: vec![],
            include_remote: true,
            model_patterns: vec![],
            billing_cycle: cycle,
            cycle_anchor_day: anchor_day,
            custom_cycle_days: None,
            cycle_anchor_date: None,
            fee_amount: Some(20.0),
            currency: "USD".into(),
            token_quota: None,
            turn_quota: None,
            manual_used_percent: None,
            manual_used_tokens: None,
            manual_note: None,
            manual_updated_at: None,
            enabled: true,
            account_label: None,
            cycle_short_label: None,
            custom_cycle_hours: None,
        }
    }

    #[test]
    fn billing_cycle_monthly_handles_anchor_and_february_clamping_and_timezone() {
        // UTC+8 (+480): 2026-12-09 18:00 UTC is 2026-12-10 02:00 local -> cycle 2026-11-15..2026-12-14
        let sub = base_sub(SubscriptionBillingCycle::Monthly, 15);
        let win = compute_billing_cycle_window(&sub, utc_ms(2026, 12, 9, 18, 0, 0), 480);
        assert_eq!(win.start_date, "2026-11-15");
        assert_eq!(win.end_date, "2026-12-14");
        assert_eq!(win.start_ms, utc_ms(2026, 11, 14, 16, 0, 0));
        assert_eq!(win.end_ms, utc_ms(2026, 12, 14, 16, 0, 0) - 1);

        // Anchor 31 in non-leap February 2026 clamps to Feb 28
        let sub31 = base_sub(SubscriptionBillingCycle::Monthly, 31);
        let feb_mid = compute_billing_cycle_window(&sub31, utc_ms(2026, 2, 20, 12, 0, 0), 0);
        assert_eq!(feb_mid.start_date, "2026-01-31");
        assert_eq!(feb_mid.end_date, "2026-02-27");

        let feb_end = compute_billing_cycle_window(&sub31, utc_ms(2026, 2, 28, 12, 0, 0), 0);
        assert_eq!(feb_end.start_date, "2026-02-28");
        assert_eq!(feb_end.end_date, "2026-03-30");

        // Leap year 2024 clamps anchor 31 to Feb 29
        let leap_mid = compute_billing_cycle_window(&sub31, utc_ms(2024, 2, 28, 12, 0, 0), 0);
        assert_eq!(leap_mid.start_date, "2024-01-31");
        assert_eq!(leap_mid.end_date, "2024-02-28");
        let leap_end = compute_billing_cycle_window(&sub31, utc_ms(2024, 2, 29, 12, 0, 0), 0);
        assert_eq!(leap_end.start_date, "2024-02-29");
        assert_eq!(leap_end.end_date, "2024-03-30");
    }

    #[test]
    fn billing_cycle_quarterly_yearly_weekly_and_custom_days() {
        // Quarterly anchored on day 15 (Jan/Apr/Jul/Oct)
        let q = base_sub(SubscriptionBillingCycle::Quarterly, 15);
        let q_win = compute_billing_cycle_window(&q, utc_ms(2026, 4, 10, 0, 0, 0), 0);
        assert_eq!(q_win.start_date, "2026-01-15");
        assert_eq!(q_win.end_date, "2026-04-14");

        // Yearly anchored on 2025-06-10
        let mut y = base_sub(SubscriptionBillingCycle::Yearly, 10);
        y.cycle_anchor_date = Some("2025-06-10".into());
        let y_win = compute_billing_cycle_window(&y, utc_ms(2026, 6, 9, 12, 0, 0), 0);
        assert_eq!(y_win.start_date, "2025-06-10");
        assert_eq!(y_win.end_date, "2026-06-09");
        let y_next = compute_billing_cycle_window(&y, utc_ms(2026, 6, 10, 0, 0, 0), 0);
        assert_eq!(y_next.start_date, "2026-06-10");
        assert_eq!(y_next.end_date, "2027-06-09");

        // Weekly anchored on Wednesday (3): 2026-12-07 is Monday -> previous cycle started 2026-12-02
        let w = base_sub(SubscriptionBillingCycle::Weekly, 3);
        let w_win = compute_billing_cycle_window(&w, utc_ms(2026, 12, 7, 12, 0, 0), 0);
        assert_eq!(w_win.start_date, "2026-12-02");
        assert_eq!(w_win.end_date, "2026-12-08");

        // Custom 14 days anchored on 2026-11-01
        let mut c = base_sub(SubscriptionBillingCycle::CustomDays, 1);
        c.custom_cycle_days = Some(14);
        c.cycle_anchor_date = Some("2026-11-01".into());
        let c_win = compute_billing_cycle_window(&c, utc_ms(2026, 11, 20, 12, 0, 0), 0);
        assert_eq!(c_win.start_date, "2026-11-15");
        assert_eq!(c_win.end_date, "2026-11-28");
    }

    #[tokio::test]
    async fn full_report_aggregates_braid_and_deduplicates_external_logs_and_remote_providers() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("braid-data")).await.unwrap();

        // Seed workspaces and tasks in Braid SQLite.
        let ws = Workspace {
            id: "ws-main".into(),
            name: "Braid".into(),
            path: "/repo/braid".into(),
            ssh_host_id: None,
            is_git: true,
            default_provider: Some("agy".into()),
            pinned: false,
            archived: false,
            created_at: utc_ms(2026, 11, 1, 0, 0, 0),
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        };
        store.workspaces().insert(&ws).await.unwrap();

        let make_task = |id: &str, provider: &str, model: &str, sid: Option<&str>| Task {
            id: id.into(),
            workspace_id: "ws-main".into(),
            title: id.into(),
            provider: provider.into(),
            model: Some(model.into()),
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: "/repo/braid".into(),
            worktree: None,
            provider_session_id: sid.map(str::to_owned),
            diff_stats: DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: utc_ms(2026, 11, 15, 8, 0, 0),
            updated_at: utc_ms(2026, 11, 15, 8, 0, 0),
            last_event_seq: 0,
            parent: None,
        };

        // 1) Local agy task with desktop: prefix session id
        store
            .tasks()
            .insert(&make_task(
                "task-agy-local",
                "agy",
                "gemini-3-pro",
                Some("desktop:agy-sess-1"),
            ))
            .await
            .unwrap();
        // 2) SSH remote agy task -> merges into agy when merge_remote_providers = true
        store
            .tasks()
            .insert(&make_task(
                "task-agy-ssh",
                "ssh:devbox:agy",
                "gemini-3-pro",
                Some("agy-remote-1"),
            ))
            .await
            .unwrap();
        // 3) Codex task whose session id overlaps with external Codex JSONL (must deduplicate!)
        store
            .tasks()
            .insert(&make_task(
                "task-codex-known",
                "codex",
                "gpt-5.3-codex",
                Some("desktop:codex-dup-1"),
            ))
            .await
            .unwrap();
        // 4) Pi task whose session id overlaps with external Pi JSONL (must deduplicate!)
        store
            .tasks()
            .insert(&make_task(
                "task-pi-known",
                "pi",
                "claude-sonnet-4-6",
                Some("pi-dup-1"),
            ))
            .await
            .unwrap();

        let add_turn = |task_id: &'static str,
                        turn_id: &'static str,
                        ts: i64,
                        input: u64,
                        output: u64,
                        cached: u64| {
            let store = store.clone();
            async move {
                store.turns().insert(task_id, turn_id, ts).await.unwrap();
                store
                    .turns()
                    .finish(
                        turn_id,
                        ts + 2_000,
                        StopReason::EndTurn,
                        Some(TokenUsage {
                            input,
                            output,
                            cached: Some(cached),
                            reasoning: None,
                        }),
                    )
                    .await
                    .unwrap();
                store
                    .events()
                    .append(
                        task_id,
                        vec![
                            (
                                Some(turn_id.into()),
                                TaskEvent::TurnStarted {
                                    turn_id: turn_id.into(),
                                    content: vec![ContentBlock::Text {
                                        text: "prompt".into(),
                                    }],
                                },
                                ts,
                            ),
                            (
                                Some(turn_id.into()),
                                TaskEvent::TurnCompleted {
                                    turn_id: turn_id.into(),
                                    stop_reason: StopReason::EndTurn,
                                    usage: Some(TokenUsage {
                                        input,
                                        output,
                                        cached: Some(cached),
                                        reasoning: None,
                                    }),
                                    duration_ms: 2_000,
                                },
                                ts + 2_000,
                            ),
                        ],
                    )
                    .await
                    .unwrap();
            }
        };

        // Turn on Nov 20 (inside Nov 15..Dec 14 subscription cycle AND inside Dec query? Wait: put inside Nov 20 and Dec 5!)
        add_turn(
            "task-agy-local",
            "t1",
            utc_ms(2026, 11, 20, 10, 0, 0),
            10_000,
            1_000,
            5_000,
        )
        .await;
        add_turn(
            "task-agy-ssh",
            "t2",
            utc_ms(2026, 12, 2, 10, 0, 0),
            20_000,
            2_000,
            10_000,
        )
        .await;
        add_turn(
            "task-codex-known",
            "t3",
            utc_ms(2026, 12, 3, 10, 0, 0),
            8_000,
            500,
            4_000,
        )
        .await;
        add_turn(
            "task-pi-known",
            "t4",
            utc_ms(2026, 12, 4, 10, 0, 0),
            6_000,
            600,
            2_000,
        )
        .await;

        // Build external fixtures inside tempdir (zero home directory access!)
        // A) External OpenCode SQLite: 1 fresh session (Wait: also insert a known opencode task to test OpenCode dedup!)
        store
            .tasks()
            .insert(&make_task(
                "task-oc-known",
                "opencode",
                "claude-sonnet-4-5",
                Some("oc-dup-1"),
            ))
            .await
            .unwrap();
        let oc_dir = dir.path().join("opencode");
        fs::create_dir_all(&oc_dir).unwrap();
        let oc_db = oc_dir.join("opencode.db");
        // Write OpenCode sqlite via braid-store? We can't import rusqlite in braid-core,
        // so test OpenCode SQLite scanning via a tiny malformed file (degrades safely) plus
        // Codex + Pi JSONL scanning here (OpenCode SQLite read-only parsing is unit-tested in braid-store!).
        fs::write(&oc_db, b"not-a-valid-sqlite-file").unwrap();

        // B) External Codex JSONL: 1 duplicate session (codex-dup-1, matching desktop:codex-dup-1) + 1 fresh session (codex-ext-1) with duplicate rate-limit line & incremental totals
        let codex_dir = dir.path().join("codex-sessions").join("2026").join("12");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(
            codex_dir.join("dup.jsonl"),
            concat!(
                r#"{"timestamp":"2026-12-03T10:00:00Z","type":"session_meta","payload":{"id":"codex-dup-1","cwd":"/repo/braid"}}"#,
                "\n",
                r#"{"timestamp":"2026-12-03T10:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":99999,"output_tokens":9999}}}}"#,
                "\n",
            ),
        )
        .unwrap();
        fs::write(
            codex_dir.join("fresh.jsonl"),
            concat!(
                "corrupted-json-line-must-be-ignored\n",
                r#"{"timestamp":"2026-12-05T09:00:00Z","type":"session_meta","payload":{"id":"codex-ext-1","cwd":"/repo/side"}}"#,
                "\n",
                r#"{"timestamp":"2026-12-05T09:00:05Z","type":"turn_context","payload":{"model":"gpt-5.3-codex"}}"#,
                "\n",
                r#"{"timestamp":"2026-12-05T09:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":5000,"cached_input_tokens":2000,"output_tokens":400,"reasoning_output_tokens":50},"last_token_usage":{"input_tokens":5000,"cached_input_tokens":2000,"output_tokens":400,"reasoning_output_tokens":50}}}}"#,
                "\n",
                // Exact duplicate snapshot must NOT be double counted!
                r#"{"timestamp":"2026-12-05T09:01:02Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":5000,"cached_input_tokens":2000,"output_tokens":400,"reasoning_output_tokens":50},"last_token_usage":{"input_tokens":5000,"cached_input_tokens":2000,"output_tokens":400,"reasoning_output_tokens":50}}}}"#,
                "\n",
                // Second step: delta is input=3000, cached=1000, output=200, reasoning=25
                r#"{"timestamp":"2026-12-05T09:02:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":8000,"cached_input_tokens":3000,"output_tokens":600,"reasoning_output_tokens":75}}}}"#,
                "\n",
            ),
        )
        .unwrap();

        // C) External Pi JSONL: 1 duplicate (pi-dup-1) + 1 fresh (pi-ext-1)
        let pi_dir = dir.path().join("pi-sessions");
        fs::create_dir_all(&pi_dir).unwrap();
        fs::write(
            pi_dir.join("dup.jsonl"),
            concat!(
                r#"{"type":"session","id":"pi-dup-1","timestamp":"2026-12-04T10:00:00Z","cwd":"/repo/braid"}"#,
                "\n",
                r#"{"type":"message","timestamp":"2026-12-04T10:01:00Z","message":{"role":"assistant","model":"claude-sonnet-4-6","usage":{"input":7777,"output":777}}}"#,
                "\n",
            ),
        )
        .unwrap();
        fs::write(
            pi_dir.join("fresh.jsonl"),
            concat!(
                r#"{"type":"session","id":"pi-ext-1","timestamp":"2026-12-06T08:00:00Z","cwd":"/repo/pi-proj"}"#,
                "\n",
                r#"{"type":"model_change","modelId":"claude-opus-4-6"}"#,
                "\n",
                r#"{"type":"message","timestamp":"2026-12-06T08:05:00Z","message":{"role":"assistant","usage":{"input":1000,"cacheRead":2000,"cacheWrite":500,"output":300,"reasoning":80}}}"#,
                "\n",
            ),
        )
        .unwrap();

        // Save a subscription billed on the 15th covering agy (with include_remote=true)
        let mut agy_sub = base_sub(SubscriptionBillingCycle::Monthly, 15);
        agy_sub.id = "sub-agy".into();
        agy_sub.name = "Google AI Ultra".into();
        agy_sub.providers = vec!["agy".into()];
        agy_sub.token_quota = Some(100_000);
        agy_sub.manual_used_tokens = Some(7_000);
        save_subscription(&store, agy_sub).await.unwrap();

        let roots = ExternalLogRoots {
            opencode_db: Some(oc_db),
            codex_sessions_dir: Some(dir.path().join("codex-sessions")),
            pi_sessions_dir: Some(pi_dir),
        };

        // Query December 1 .. December 10, 2026 (UTC).
        // Notice task-agy-local was on Nov 20: OUTSIDE December query window, but INSIDE sub-agy's Nov 15..Dec 14 billing cycle!
        let query = UsageAnalyticsQuery {
            from_ms: Some(utc_ms(2026, 12, 1, 0, 0, 0)),
            to_ms: Some(utc_ms(2026, 12, 10, 23, 59, 59) + 999),
            tz_offset_minutes: 0,
            include_external_logs: true,
            merge_remote_providers: true,
            provider_filter: None,
            workspace_id: None,
        };
        let report = generate_usage_analytics_with_roots(
            &store,
            query.clone(),
            roots.clone(),
            utc_ms(2026, 12, 10, 12, 0, 0),
        )
        .await
        .unwrap();

        // December query records:
        // - Braid: agy-ssh (20k+2k=22k), codex-known (8k+500=8.5k), pi-known (6k+600=6.6k) => 37,100 tokens, 3 turns
        // - External Codex (fresh only, dup skipped): (5000+400) + (3000+200) = 8,600 tokens, 2 turns, 1 deduped session
        // - External Pi (fresh only, dup skipped): (1000+2000+500)+300 = 3,800 tokens, 1 turn, 1 deduped session
        assert_eq!(report.totals.turn_count, 6);
        assert_eq!(report.totals.total_tokens, 37_100 + 8_600 + 3_800);
        assert_eq!(report.daily.len(), 10);

        // Merged providers: ssh:devbox:agy must appear as "agy"
        let agy_row = report
            .by_provider
            .iter()
            .find(|p| p.provider == "agy")
            .unwrap();
        assert_eq!(agy_row.totals.total_tokens, 22_000);

        // Sources report exact deduplication counts
        let codex_src = report
            .sources
            .iter()
            .find(|s| s.source == "external:codex")
            .unwrap();
        assert_eq!(codex_src.turn_count, 2);
        assert_eq!(codex_src.total_tokens, 8_600);
        assert_eq!(codex_src.deduplicated_sessions, 1);

        let pi_src = report
            .sources
            .iter()
            .find(|s| s.source == "external:pi")
            .unwrap();
        assert_eq!(pi_src.turn_count, 1);
        assert_eq!(pi_src.total_tokens, 3_800);
        assert_eq!(pi_src.deduplicated_sessions, 1);

        // Subscription independent cycle (Nov 15..Dec 14) MUST include BOTH Nov 20 local agy (11k) AND Dec 2 ssh agy (22k) = 33k auto + 7k manual = 40k effective (40.0%)!
        assert_eq!(report.subscriptions.len(), 1);
        let sub_sum = &report.subscriptions[0];
        assert_eq!(sub_sum.cycle_start_date, "2026-11-15");
        assert_eq!(sub_sum.cycle_end_date, "2026-12-14");
        assert_eq!(sub_sum.auto_totals.total_tokens, 33_000);
        assert_eq!(sub_sum.effective_total_tokens, 40_000);
        assert_eq!(sub_sum.quota_used_percent, Some(40.0));

        // When merge_remote_providers = false, ssh:devbox:agy stays separate in by_provider!
        let unmerged = generate_usage_analytics_with_roots(
            &store,
            UsageAnalyticsQuery {
                merge_remote_providers: false,
                ..query
            },
            roots,
            utc_ms(2026, 12, 10, 12, 0, 0),
        )
        .await
        .unwrap();
        assert!(
            unmerged
                .by_provider
                .iter()
                .any(|p| p.provider == "ssh:devbox:agy")
        );
    }

    #[test]
    fn opencode_records_deduplicate_against_known_braid_sessions_with_desktop_prefix() {
        let mut known = HashSet::new();
        known.insert((
            "opencode".into(),
            normalize_session_id("desktop:oc-known-1"),
        ));

        let rows = vec![
            braid_store::ExternalOpenCodeRecord {
                session_id: "oc-known-1".into(),
                timestamp_ms: utc_ms(2026, 12, 2, 10, 0, 0),
                model: "claude-sonnet-4-5".into(),
                usage: TokenUsage {
                    input: 9_000,
                    output: 900,
                    cached: Some(3_000),
                    reasoning: None,
                },
                duration_ms: 1_500,
                cwd: Some("/repo/dup".into()),
            },
            braid_store::ExternalOpenCodeRecord {
                session_id: "oc-ext-2".into(),
                timestamp_ms: utc_ms(2026, 12, 3, 11, 0, 0),
                model: "deepseek-r1".into(),
                usage: TokenUsage {
                    input: 4_000,
                    output: 600,
                    cached: Some(1_000),
                    reasoning: Some(250),
                },
                duration_ms: 2_000,
                cwd: Some("/repo/opencode-side".into()),
            },
        ];

        let res = process_opencode_records(rows, &known);
        assert_eq!(res.deduplicated_sessions, 1);
        assert_eq!(res.sessions_included, 1);
        assert_eq!(res.records.len(), 1);
        assert_eq!(res.records[0].model, "deepseek-r1");
        assert_eq!(res.records[0].workspace_name, "opencode-side");
        assert_eq!(res.records[0].total_tokens(), 4_600);
    }

    #[test]
    fn billing_cycle_custom_hours_windows_align_to_anchor_and_timezone() {
        let mut s = base_sub(SubscriptionBillingCycle::CustomHours, 1);
        s.custom_cycle_hours = Some(5);

        // No anchor date: windows are anchored at local midnight of the reference day.
        // UTC+8: 2026-12-10 05:30 UTC is 13:30 local -> local window 10:00..15:00.
        let win = compute_billing_cycle_window(&s, utc_ms(2026, 12, 10, 5, 30, 0), 480);
        assert_eq!(win.start_ms, utc_ms(2026, 12, 10, 2, 0, 0));
        assert_eq!(win.end_ms, utc_ms(2026, 12, 10, 7, 0, 0) - 1);
        assert_eq!(win.start_date, "2026-12-10");
        assert_eq!(win.end_date, "2026-12-10");

        // Anchored on a past date: windows tile continuously across days.
        s.cycle_anchor_date = Some("2026-12-01".into());
        let win = compute_billing_cycle_window(&s, utc_ms(2026, 12, 3, 4, 0, 0), 0);
        // 52h after the anchor midnight -> 10 full 5h windows (50h) elapsed: start = 12-03 02:00.
        assert_eq!(win.start_ms, utc_ms(2026, 12, 3, 2, 0, 0));
        assert_eq!(win.end_ms, utc_ms(2026, 12, 3, 7, 0, 0) - 1);
        assert_eq!(win.start_date, "2026-12-03");
        assert_eq!(win.end_date, "2026-12-03");
        // A reference just before the boundary falls into the previous window (crosses midnight).
        let prev = compute_billing_cycle_window(&s, utc_ms(2026, 12, 2, 23, 0, 0), 0);
        assert_eq!(prev.start_ms, utc_ms(2026, 12, 2, 21, 0, 0));
        assert_eq!(prev.start_date, "2026-12-02");
        assert_eq!(prev.end_date, "2026-12-03");
        assert_eq!(win.end_ms - win.start_ms + 1, 5 * MS_PER_HOUR);

        // Missing hours default to 5; zero is clamped to 1.
        s.custom_cycle_hours = None;
        let win = compute_billing_cycle_window(&s, utc_ms(2026, 12, 1, 1, 0, 0), 0);
        assert_eq!(win.end_ms - win.start_ms + 1, 5 * MS_PER_HOUR);
        s.custom_cycle_hours = Some(0);
        let win = compute_billing_cycle_window(&s, utc_ms(2026, 12, 1, 1, 30, 0), 0);
        assert_eq!(win.start_ms, utc_ms(2026, 12, 1, 1, 0, 0));
        assert_eq!(win.end_ms - win.start_ms + 1, MS_PER_HOUR);
    }

    async fn seed_cycle_fixture(dir: &Path) -> (Store, ExternalLogRoots) {
        let store = Store::open_in(dir.join("braid-data")).await.unwrap();
        store
            .workspaces()
            .insert(&Workspace {
                id: "ws-main".into(),
                name: "Braid".into(),
                path: "/repo/braid".into(),
                ssh_host_id: None,
                is_git: true,
                default_provider: None,
                pinned: false,
                archived: false,
                created_at: utc_ms(2026, 11, 1, 0, 0, 0),
                default_model: None,
                default_effort: None,
                default_approval_policy: None,
                default_use_worktree: None,
                additional_paths: Vec::new(),
            })
            .await
            .unwrap();
        for (id, provider, model, sid) in [
            (
                "task-codex",
                "codex",
                "gpt-5.3-codex",
                "desktop:codex-dup-1",
            ),
            ("task-agy", "agy", "gemini-3-pro", "agy-1"),
        ] {
            store
                .tasks()
                .insert(&Task {
                    id: id.into(),
                    workspace_id: "ws-main".into(),
                    title: id.into(),
                    provider: provider.into(),
                    model: Some(model.into()),
                    mode: None,
                    effort: None,
                    approval_policy: ApprovalPolicy::Ask,
                    status: TaskStatus::Idle,
                    unread: false,
                    cwd: "/repo/braid".into(),
                    worktree: None,
                    provider_session_id: Some(sid.into()),
                    diff_stats: DiffStats {
                        files: 0,
                        additions: 0,
                        deletions: 0,
                    },
                    pinned: false,
                    archived: false,
                    created_at: utc_ms(2026, 12, 1, 0, 0, 0),
                    updated_at: utc_ms(2026, 12, 1, 0, 0, 0),
                    last_event_seq: 0,
                    parent: None,
                })
                .await
                .unwrap();
        }
        // (task, turn, ts, input, output, cached)
        for (task_id, turn_id, ts, input, output, cached) in [
            ("task-codex", "t0", utc_ms(2026, 12, 2, 23, 0, 0), 777, 7, 0),
            (
                "task-codex",
                "t1",
                utc_ms(2026, 12, 3, 10, 0, 0),
                8_000,
                500,
                4_000,
            ),
            (
                "task-codex",
                "t2",
                utc_ms(2026, 12, 3, 16, 0, 0),
                1_000,
                100,
                200,
            ),
            (
                "task-agy",
                "t3",
                utc_ms(2026, 12, 3, 11, 0, 0),
                50_000,
                5_000,
                0,
            ),
        ] {
            let usage = TokenUsage {
                input,
                output,
                cached: Some(cached),
                reasoning: None,
            };
            store.turns().insert(task_id, turn_id, ts).await.unwrap();
            store
                .turns()
                .finish(
                    turn_id,
                    ts + 2_000,
                    StopReason::EndTurn,
                    Some(usage.clone()),
                )
                .await
                .unwrap();
            store
                .events()
                .append(
                    task_id,
                    vec![
                        (
                            Some(turn_id.into()),
                            TaskEvent::TurnStarted {
                                turn_id: turn_id.into(),
                                content: vec![ContentBlock::Text {
                                    text: "prompt".into(),
                                }],
                            },
                            ts,
                        ),
                        (
                            Some(turn_id.into()),
                            TaskEvent::TurnCompleted {
                                turn_id: turn_id.into(),
                                stop_reason: StopReason::EndTurn,
                                usage: Some(usage),
                                duration_ms: 2_000,
                            },
                            ts + 2_000,
                        ),
                    ],
                )
                .await
                .unwrap();
        }

        // External Codex logs: one session already known to Braid (skipped) + one fresh session.
        let codex_dir = dir.join("codex-sessions").join("2026").join("12");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(
            codex_dir.join("dup.jsonl"),
            concat!(
                r#"{"timestamp":"2026-12-03T10:00:00Z","type":"session_meta","payload":{"id":"codex-dup-1","cwd":"/repo/braid"}}"#,
                "\n",
                r#"{"timestamp":"2026-12-03T10:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"last_token_usage":{"input_tokens":99999,"output_tokens":9999}}}}"#,
                "\n",
            ),
        )
        .unwrap();
        fs::write(
            codex_dir.join("fresh.jsonl"),
            concat!(
                r#"{"timestamp":"2026-12-03T12:00:00Z","type":"session_meta","payload":{"id":"codex-ext-1","cwd":"/repo/side"}}"#,
                "\n",
                r#"{"timestamp":"2026-12-03T12:00:05Z","type":"turn_context","payload":{"model":"gpt-5.3-codex"}}"#,
                "\n",
                r#"{"timestamp":"2026-12-03T12:01:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":5000,"cached_input_tokens":2000,"output_tokens":400,"reasoning_output_tokens":50},"last_token_usage":{"input_tokens":5000,"cached_input_tokens":2000,"output_tokens":400,"reasoning_output_tokens":50}}}}"#,
                "\n",
            ),
        )
        .unwrap();

        let roots = ExternalLogRoots {
            opencode_db: None,
            codex_sessions_dir: Some(dir.join("codex-sessions")),
            pi_sessions_dir: None,
        };
        (store, roots)
    }

    #[tokio::test]
    async fn estimate_cycle_tokens_filters_window_subscription_and_deduplicates() {
        let dir = tempfile::tempdir().unwrap();
        let (store, roots) = seed_cycle_fixture(dir.path()).await;

        let mut sub = base_sub(SubscriptionBillingCycle::CustomHours, 1);
        sub.id = "sub-codex".into();
        sub.name = "ChatGPT".into();
        sub.providers = vec!["codex".into()];
        sub.model_patterns = vec!["GPT-5".into()];
        sub.custom_cycle_hours = Some(8);
        let sub = save_subscription(&store, sub).await.unwrap();

        let query = |from_ms, to_ms, include_external_logs| UsageCycleTokenEstimateQuery {
            subscription_id: sub.id.clone(),
            from_ms,
            to_ms,
            include_external_logs,
            window_hours: None,
        };
        let from = utc_ms(2026, 12, 3, 9, 0, 0);
        let to = utc_ms(2026, 12, 3, 17, 0, 0);

        // Braid t1 + t2 (agy t3 excluded by provider, t0 outside window) + fresh external Codex;
        // the known external session (99,999 + 9,999) is deduplicated away.
        let totals =
            estimate_usage_cycle_tokens_with_roots(&store, query(from, to, true), roots.clone())
                .await
                .unwrap();
        assert_eq!(totals.input_tokens, 8_000 + 1_000 + 5_000);
        assert_eq!(totals.cached_tokens, 4_000 + 200 + 2_000);
        assert_eq!(totals.output_tokens, 500 + 100 + 400);
        assert_eq!(totals.total_tokens, 15_000);
        assert_eq!(totals.turn_count, 3);

        // Local-only estimate skips external logs entirely.
        let local =
            estimate_usage_cycle_tokens_with_roots(&store, query(from, to, false), roots.clone())
                .await
                .unwrap();
        assert_eq!(local.total_tokens, 8_500 + 1_100);

        // Window bounds are inclusive on the exact record timestamp (ended_at = start + 2s).
        let t1 = utc_ms(2026, 12, 3, 10, 0, 2);
        let exact =
            estimate_usage_cycle_tokens_with_roots(&store, query(t1, t1, true), roots.clone())
                .await
                .unwrap();
        assert_eq!(exact.total_tokens, 8_500);
        let before = estimate_usage_cycle_tokens_with_roots(
            &store,
            query(t1 + 1, t1 + 10, true),
            roots.clone(),
        )
        .await
        .unwrap();
        assert_eq!(before.total_tokens, 0);

        // Error paths.
        let reversed =
            estimate_usage_cycle_tokens_with_roots(&store, query(to, from, true), roots.clone())
                .await
                .unwrap_err();
        assert_eq!(reversed.code, BraidError::CONFLICT);
        let mut unknown = query(from, to, true);
        unknown.subscription_id = "missing".into();
        let missing = estimate_usage_cycle_tokens_with_roots(&store, unknown, roots)
            .await
            .unwrap_err();
        assert_eq!(missing.code, BraidError::NOT_FOUND);
    }

    #[tokio::test]
    async fn usage_cycle_facade_round_trips_and_reports_not_found() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path().join("braid-data")).await.unwrap();
        let rec = UsageCycleRecord {
            id: String::new(),
            subscription_id: Some("sub-a".into()),
            provider_label: "Codex".into(),
            account_label: None,
            cycle_label: "5h".into(),
            period_start_ms: 1_000,
            period_end_ms: 2_000,
            used_percent: Some(50.0),
            tokens_total: 10,
            tokens_effective: None,
            tokens_input: None,
            tokens_cached: None,
            tokens_output: None,
            status: Default::default(),
            ended_at_ms: None,
            note: None,
            created_at: 0,
            updated_at: 0,
        };
        let saved = save_usage_cycle(&store, rec.clone()).await.unwrap();
        assert_eq!(saved.id.len(), 26);
        assert_eq!(
            list_usage_cycles(&store, Some("sub-a")).await.unwrap(),
            vec![saved.clone()]
        );
        assert!(
            list_usage_cycles(&store, Some("sub-b"))
                .await
                .unwrap()
                .is_empty()
        );

        let mut bad = rec;
        bad.used_percent = Some(120.0);
        assert_eq!(
            save_usage_cycle(&store, bad).await.unwrap_err().code,
            BraidError::CONFLICT
        );

        delete_usage_cycle(&store, &saved.id).await.unwrap();
        assert_eq!(
            delete_usage_cycle(&store, &saved.id)
                .await
                .unwrap_err()
                .code,
            BraidError::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn finds_latest_observed_quota_from_braid_events_and_codex_logs_excluding_next_cycle() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();

        let ws = Workspace {
            id: "ws-q".into(),
            name: "Repo".into(),
            path: dir.path().to_string_lossy().into_owned(),
            ssh_host_id: None,
            is_git: false,
            default_provider: None,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
            pinned: false,
            archived: false,
            created_at: 1,
        };
        store.workspaces().insert(&ws).await.unwrap();
        let task = Task {
            id: "task-codex-q".into(),
            workspace_id: "ws-q".into(),
            title: "Codex work".into(),
            provider: "codex".into(),
            model: Some("gpt-5.4".into()),
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            status: TaskStatus::Idle,
            unread: false,
            cwd: ws.path.clone(),
            worktree: None,
            provider_session_id: Some("codex-sess-q".into()),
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
        store.tasks().insert(&task).await.unwrap();

        let mut sub = base_sub(SubscriptionBillingCycle::Weekly, 1);
        sub.id = "sub-codex-q".into();
        sub.name = "ChatGPT / Codex".into();
        sub.providers = vec!["codex".into()];
        let sub = save_subscription(&store, sub).await.unwrap();

        let from = utc_ms(2026, 12, 16, 2, 44, 0);
        let old_reset = utc_ms(2026, 12, 23, 2, 44, 0);
        let early_reset_end = utc_ms(2026, 12, 20, 6, 11, 0);
        let next_cycle_reset = utc_ms(2026, 12, 27, 6, 11, 0);

        // Braid persisted event at Dec 18: 62% weekly, 40% 5h.
        let ev1_ts = utc_ms(2026, 12, 18, 12, 0, 0);
        // Boundary event at Dec 20 06:11 belonging to the NEXT cycle (1%, resets Dec 27): must be excluded!
        let next_ev_ts = early_reset_end;
        store
            .events()
            .append(
                "task-codex-q",
                vec![
                    (
                        None,
                        TaskEvent::UsageUpdated {
                            usage: braid_protocol::ProviderUsage {
                                fetched_at: ev1_ts,
                                items: vec![
                                    braid_protocol::UsageItem {
                                        label: "5 小时窗口".into(),
                                        used_percent: Some(40.0),
                                        resets_at: Some(ev1_ts + 3 * MS_PER_HOUR),
                                        detail: None,
                                    },
                                    braid_protocol::UsageItem {
                                        label: "7 天窗口".into(),
                                        used_percent: Some(62.0),
                                        resets_at: Some(old_reset),
                                        detail: None,
                                    },
                                ],
                            },
                        },
                        ev1_ts,
                    ),
                    (
                        None,
                        TaskEvent::UsageUpdated {
                            usage: braid_protocol::ProviderUsage {
                                fetched_at: next_ev_ts,
                                items: vec![braid_protocol::UsageItem {
                                    label: "7 天窗口".into(),
                                    used_percent: Some(1.0),
                                    resets_at: Some(next_cycle_reset),
                                    detail: None,
                                }],
                            },
                        },
                        next_ev_ts,
                    ),
                ],
            )
            .await
            .unwrap();

        // Newer external Codex log at Dec 19 21:30 reporting 79% weekly (still resetting Dec 23).
        let codex_dir = dir.path().join("codex-sessions").join("2026").join("12");
        fs::create_dir_all(&codex_dir).unwrap();
        let old_reset_sec = old_reset / 1000;
        let next_reset_sec = next_cycle_reset / 1000;
        fs::write(
            codex_dir.join("sess.jsonl"),
            format!(
                concat!(
                    "{{\"timestamp\":\"2026-12-19T21:30:00Z\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"token_count\",\"rate_limits\":{{\"primary\":{{\"used_percent\":25,\"window_minutes\":300}},\"secondary\":{{\"used_percent\":79,\"window_minutes\":10080,\"resets_at\":{old_reset_sec}}}}}}}}}\n",
                    "{{\"timestamp\":\"2026-12-20T06:11:00Z\",\"type\":\"event_msg\",\"payload\":{{\"type\":\"token_count\",\"rate_limits\":{{\"secondary\":{{\"used_percent\":1,\"window_minutes\":10080,\"resets_at\":{next_reset_sec}}}}}}}}}\n"
                ),
                old_reset_sec = old_reset_sec,
                next_reset_sec = next_reset_sec
            ),
        )
        .unwrap();

        let roots = ExternalLogRoots {
            codex_sessions_dir: Some(dir.path().join("codex-sessions")),
            ..ExternalLogRoots::default()
        };

        // With external logs: picks Dec 19 21:30 (79%) and ignores Dec 20 06:11 next-cycle 1%.
        let observed = find_observed_cycle_quota_with_roots(
            &store,
            UsageCycleTokenEstimateQuery {
                subscription_id: sub.id.clone(),
                from_ms: from,
                to_ms: early_reset_end,
                include_external_logs: true,
                window_hours: Some(168),
            },
            roots.clone(),
        )
        .await
        .unwrap()
        .expect("observed quota from external codex");
        assert_eq!(observed.used_percent, 79.0);
        assert_eq!(observed.source, "external:codex");

        // Without external logs: falls back to Braid events Dec 18 (62%) and still ignores next-cycle 1%.
        let db_only = find_observed_cycle_quota_with_roots(
            &store,
            UsageCycleTokenEstimateQuery {
                subscription_id: sub.id.clone(),
                from_ms: from,
                to_ms: early_reset_end,
                include_external_logs: false,
                window_hours: Some(168),
            },
            roots,
        )
        .await
        .unwrap()
        .expect("observed quota from braid events");
        assert_eq!(db_only.used_percent, 62.0);
        assert_eq!(db_only.source, "braid:events");
    }
}
