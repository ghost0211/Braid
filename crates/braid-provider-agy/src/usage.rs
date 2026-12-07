//! Reads quota buckets from `agy usage --json`.

use std::process::{Output, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use braid_core::error::{BraidError, Result};
use braid_protocol::{ProviderUsage, UsageItem};
use serde::Deserialize;
use tokio::process::Command;

use crate::AgyConfig;
use crate::launch::collect_host_env_remove;
use crate::probe::{INSTALL_GUIDANCE, find_agy_executable};

const USAGE_TIMEOUT: Duration = Duration::from_secs(25);

#[derive(Deserialize)]
struct UsageResponse {
    command: UsageCommand,
}

#[derive(Deserialize)]
struct UsageCommand {
    data: UsageData,
}

#[derive(Deserialize)]
struct UsageData {
    groups: Vec<QuotaGroup>,
}

#[derive(Deserialize)]
struct QuotaGroup {
    name: String,
    buckets: Vec<QuotaBucket>,
}

#[derive(Deserialize)]
struct QuotaBucket {
    name: String,
    window: String,
    remaining_fraction: Option<f64>,
    reset_time: Option<String>,
    description: Option<String>,
}

/// Queries the configured CLI and returns its latest quota snapshot.
pub(crate) async fn fetch_agy_usage(config: &AgyConfig) -> Result<ProviderUsage> {
    let output = run_usage_command(config).await?;
    let fetched_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;
    parse_usage(&output.stdout, fetched_at).map_err(|error| {
        BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            format!("无法解析 `agy usage --json` 的配额数据：{error}"),
        )
    })
}

async fn run_usage_command(config: &AgyConfig) -> Result<Output> {
    if let (Some(ssh), Some(program)) = (&config.remote, config.ssh_program()) {
        let output = ssh
            .agent_output(program, &["usage", "--json"])
            .await
            .map_err(braid_core::ssh::map_ssh_error)?;
        return if output.status.success() {
            Ok(output)
        } else {
            Err(BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                braid_core::ssh::failure_message(&output),
            ))
        };
    }
    let executable = find_agy_executable(config.executable.as_deref())
        .ok_or_else(|| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, INSTALL_GUIDANCE))?;
    let mut command = Command::new(executable);
    command
        .args(["usage", "--json"])
        .stdin(Stdio::null())
        .kill_on_drop(true);
    for key in collect_host_env_remove() {
        command.env_remove(key);
    }
    command.envs(config.env.iter().map(|(key, value)| (key, value)));
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW

    let output = tokio::time::timeout(USAGE_TIMEOUT, command.output())
        .await
        .map_err(|_| BraidError::new(BraidError::PROVIDER_UNAVAILABLE, "执行 `agy usage` 超时。"))?
        .map_err(|error| {
            BraidError::new(
                BraidError::PROVIDER_UNAVAILABLE,
                format!("启动 `agy usage` 失败：{error}"),
            )
        })?;
    if !output.status.success() {
        return Err(BraidError::new(
            BraidError::PROVIDER_UNAVAILABLE,
            format!("执行 `agy usage` 失败（{}）。", output.status),
        ));
    }
    Ok(output)
}

fn parse_usage(bytes: &[u8], fetched_at: i64) -> serde_json::Result<ProviderUsage> {
    let response: UsageResponse = serde_json::from_slice(bytes)?;
    let mut items = Vec::new();
    for group in response.command.data.groups {
        for bucket in group.buckets {
            let label = format_usage_label(&group.name, &bucket.name, &bucket.window);
            items.push(UsageItem {
                label,
                used_percent: bucket
                    .remaining_fraction
                    .map(|remaining| ((1.0 - remaining) * 100.0).clamp(0.0, 100.0) as f32),
                resets_at: bucket.reset_time.as_deref().and_then(parse_reset_time),
                detail: bucket.description,
            });
        }
    }
    Ok(ProviderUsage { items, fetched_at })
}

fn format_window_label(window: &str) -> &str {
    match window.trim() {
        "weekly" => "每周",
        "5h" => "5 小时",
        "daily" => "每日",
        other => other,
    }
}

fn strip_ascii_prefix_ignore_case<'a>(text: &'a str, prefix: &str) -> &'a str {
    let trimmed = text.trim();
    let prefix = prefix.trim();
    if prefix.is_empty() || trimmed.len() < prefix.len() {
        return trimmed;
    }
    if trimmed.is_char_boundary(prefix.len())
        && trimmed[..prefix.len()].eq_ignore_ascii_case(prefix)
    {
        trimmed[prefix.len()..]
            .trim_start_matches(|c: char| c.is_whitespace() || matches!(c, '·' | '-' | ':' | '/'))
    } else {
        trimmed
    }
}

fn is_redundant_window_token(token: &str, window: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    lower == window.trim().to_ascii_lowercase()
        || matches!(
            lower.as_str(),
            "weekly"
                | "week"
                | "5h"
                | "5hr"
                | "5"
                | "hour"
                | "hours"
                | "daily"
                | "day"
                | "hourly"
                | "limit"
                | "limits"
                | "remaining"
                | "quota"
                | "window"
                | "usage"
                | "rolling"
                | "short"
                | "term"
                | "long"
        )
}

fn strip_trailing_limit_phrases(mut text: &str) -> &str {
    const SUFFIXES: &[&str] = &[
        "limit remaining",
        "quota remaining",
        "usage remaining",
        "remaining",
        "limit",
        "limits",
    ];
    loop {
        let trimmed = text
            .trim()
            .trim_end_matches(|c: char| c.is_whitespace() || matches!(c, '·' | '-' | ':' | '/'));
        let lower = trimmed.to_ascii_lowercase();
        let mut stripped = None;
        for suffix in SUFFIXES {
            if lower.ends_with(suffix) {
                let cut = trimmed.len() - suffix.len();
                if cut == 0 || !trimmed.as_bytes()[cut - 1].is_ascii_alphanumeric() {
                    stripped = Some(trimmed[..cut].trim());
                    break;
                }
            }
        }
        match stripped {
            Some(next) => text = next,
            None => return trimmed,
        }
    }
}

fn format_usage_label(group_name: &str, bucket_name: &str, window: &str) -> String {
    let group = group_name.trim();
    let window_label = format_window_label(window);
    let rest = strip_ascii_prefix_ignore_case(bucket_name, group);

    let tokens: Vec<&str> = rest
        .split(|c: char| !c.is_alphanumeric())
        .filter(|t| !t.is_empty())
        .collect();
    let extra = if tokens.is_empty()
        || tokens
            .iter()
            .all(|token| is_redundant_window_token(token, window))
    {
        ""
    } else {
        strip_trailing_limit_phrases(rest)
    };

    let mut parts = Vec::with_capacity(3);
    if !group.is_empty() {
        parts.push(group);
    }
    if !extra.is_empty() && !extra.eq_ignore_ascii_case(window_label) {
        parts.push(extra);
    }
    if !window_label.is_empty() {
        parts.push(window_label);
    }
    parts.join(" · ")
}

// Handles the RFC 3339 form of ISO 8601 used by agy, including explicit offsets.
fn parse_reset_time(value: &str) -> Option<i64> {
    let (date, time) = value.split_once('T')?;
    let (year, date) = date.split_once('-')?;
    let (month, day) = date.split_once('-')?;
    let year = decimal(year, 4)?;
    let month = usize::try_from(decimal(month, 2)?).ok()?;
    let day = decimal(day, 2)?;
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let months = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if year == 0 || !(1..=12).contains(&month) || !(1..=months[month - 1]).contains(&day) {
        return None;
    }
    let days = days_before_year(year) - days_before_year(1970)
        + months[..month - 1].iter().sum::<i64>()
        + day
        - 1;

    let (clock, offset) = if let Some(clock) = time.strip_suffix('Z') {
        (clock, 0)
    } else {
        let offset_start = time.find(['+', '-'])?;
        let (clock, zone) = time.split_at(offset_start);
        let (hour, minute) = zone[1..].split_once(':')?;
        let minutes = clock_minutes(hour, minute)?;
        (
            clock,
            if zone.starts_with('-') {
                -minutes
            } else {
                minutes
            },
        )
    };
    let (hour, clock) = clock.split_once(':')?;
    let (minute, seconds) = clock.split_once(':')?;
    let minutes = clock_minutes(hour, minute)?;
    let (second, millis) = if let Some((second, fraction)) = seconds.split_once('.') {
        if fraction.is_empty() || !fraction.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let width = fraction.len().min(3);
        let millis = decimal(&fraction[..width], width)? * 10_i64.pow(3 - width as u32);
        (second, millis)
    } else {
        (seconds, 0)
    };
    let second = decimal(second, 2)?;
    if second > 59 {
        return None;
    }
    Some(((days * 1440 + minutes - offset) * 60 + second) * 1000 + millis)
}

fn days_before_year(year: i64) -> i64 {
    let full_years = year - 1;
    365 * full_years + full_years / 4 - full_years / 100 + full_years / 400
}

fn decimal(value: &str, width: usize) -> Option<i64> {
    if value.len() != width || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

fn clock_minutes(hour: &str, minute: &str) -> Option<i64> {
    let hour = decimal(hour, 2)?;
    let minute = decimal(minute, 2)?;
    (hour < 24 && minute < 60).then_some(hour * 60 + minute)
}

#[cfg(test)]
mod tests {
    use super::*;
    use braid_core::provider::Provider;

    #[test]
    fn maps_all_recorded_quotas_and_inverts_remaining_fraction() {
        let fixture = include_bytes!("../../../fixtures/raw/agy-usage.json");
        let usage = parse_usage(fixture, 42).unwrap();
        assert_eq!(usage.fetched_at, 42);
        assert_eq!(usage.items.len(), 4);
        for ((item, percent), resets_at) in usage
            .items
            .iter()
            .zip([41.742_355, 9.960_926, 96.274_47, 23.927_89])
            .zip([1828246877000, 1827936547000, 1828403674000, 1827923148000])
        {
            assert!((item.used_percent.unwrap() - percent).abs() < 0.0001);
            assert_eq!(item.resets_at, Some(resets_at));
        }
        assert_eq!(
            usage.items[0].label,
            "Quota group 1 · Quota bucket 1 · 每周"
        );
        assert_eq!(
            usage.items[1].label,
            "Quota group 1 · Quota bucket 2 · 5 小时"
        );
        assert_eq!(
            usage.items[2].detail.as_deref(),
            Some("Quota bucket 1 in group 2")
        );
    }

    #[test]
    fn compacts_redundant_english_limit_and_window_labels() {
        let usage = parse_usage(
            br#"{"command":{"data":{"groups":[
                {"name":"Gemini","buckets":[
                    {"name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.7},
                    {"name":"Gemini 5-Hour Limit Remaining","window":"5h","remaining_fraction":0.9}
                ]},
                {"name":"Claude / GPT","buckets":[
                    {"name":"Claude / GPT Weekly Limit Remaining","window":"weekly","remaining_fraction":0.4},
                    {"name":"5h Limit Remaining","window":"5h","remaining_fraction":0.85},
                    {"name":"Pro Limit Remaining","window":"5h","remaining_fraction":0.5}
                ]}
            ]}}}"#,
            100,
        )
        .unwrap();
        let labels: Vec<&str> = usage.items.iter().map(|i| i.label.as_str()).collect();
        assert_eq!(
            labels,
            vec![
                "Gemini · 每周",
                "Gemini · 5 小时",
                "Claude / GPT · 每周",
                "Claude / GPT · 5 小时",
                "Claude / GPT · Pro · 5 小时",
            ]
        );
    }

    #[test]
    fn clamps_out_of_range_fractions_and_keeps_nullable_fields() {
        let usage = parse_usage(
            br#"{"command":{"data":{"groups":[{"name":"Group","buckets":[
                {"name":"A","window":"weekly","remaining_fraction":1.01},
                {"name":"B","window":"5h","remaining_fraction":-0.01,"reset_time":"invalid"},
                {"name":"C","window":"other","remaining_fraction":null}
            ]}]}}}"#,
            0,
        )
        .unwrap();
        assert_eq!(usage.items[0].used_percent, Some(0.0));
        assert_eq!(usage.items[1].used_percent, Some(100.0));
        assert_eq!(usage.items[1].resets_at, None);
        assert_eq!(usage.items[2].used_percent, None);
        assert!(parse_usage(b"{}", 0).is_err());
    }

    #[test]
    fn parses_utc_offsets_and_fractional_seconds() {
        assert_eq!(parse_reset_time("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_reset_time("1970-01-01T08:00:00.12345+08:00"),
            Some(123)
        );
        assert_eq!(parse_reset_time("1969-12-31T20:30:00.5-03:30"), Some(500));
        assert_eq!(parse_reset_time("2000-02-29T00:00:00Z"), Some(951782400000));
        assert_eq!(parse_reset_time("2100-02-29T00:00:00Z"), None);
        assert_eq!(parse_reset_time("2026-12-04T00:00:00+00:60"), None);
    }

    #[tokio::test]
    async fn missing_configured_executable_reports_unavailable() {
        let directory = tempfile::tempdir().unwrap();
        let config = AgyConfig::new().with_executable(directory.path().join("未安装 agy.exe"));
        let provider = crate::agy_provider_with_config(config, Default::default());
        assert!(provider.probe().await.capabilities.usage);
        let error = provider.usage().await.unwrap_err();
        assert_eq!(error.code, BraidError::PROVIDER_UNAVAILABLE);
    }

    #[tokio::test]
    #[ignore = "needs a logged-in agy CLI with quota data"]
    async fn live_provider_usage_matches_cli() {
        let provider = crate::agy_provider();
        let usage = provider.usage().await.unwrap().unwrap();
        let output = run_usage_command(&AgyConfig::default()).await.unwrap();
        let raw: serde_json::Value = serde_json::from_slice(&output.stdout).unwrap();
        let buckets: Vec<_> = raw["command"]["data"]["groups"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|group| group["buckets"].as_array().unwrap())
            .collect();
        assert!(!buckets.is_empty());
        assert_eq!(usage.items.len(), buckets.len());
        for (item, bucket) in usage.items.iter().zip(buckets) {
            let remaining = bucket["remaining_fraction"].as_f64().unwrap();
            assert!(
                (f64::from(item.used_percent.unwrap()) / 100.0 + remaining - 1.0).abs() < 0.00001
            );
            assert_eq!(
                item.resets_at,
                bucket["reset_time"].as_str().and_then(parse_reset_time)
            );
            assert_eq!(item.detail.as_deref(), bucket["description"].as_str());
        }
    }
}
