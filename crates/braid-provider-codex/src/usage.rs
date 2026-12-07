//! Codex rate-limit & quota normalization to Braid [`ProviderUsage`].
//!
//! Converts both `account/rateLimits/read` responses and `account/rateLimits/updated`
//! notifications into [`ProviderUsage`] items consumed by WP-33 (`UsageUpdated` and
//! `Provider::usage()`).

use std::time::{SystemTime, UNIX_EPOCH};

use braid_protocol::{ProviderUsage, UsageItem};

use crate::types::{GetAccountRateLimitsResponse, RateLimitSnapshot, RateLimitWindow};

/// Threshold below which a positive Unix timestamp is treated as seconds and scaled to ms.
const UNIX_SECONDS_THRESHOLD: i64 = 10_000_000_000;

/// Returns current wall-clock time in epoch milliseconds.
pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Normalizes a Codex timestamp (seconds or milliseconds) to Braid epoch milliseconds.
pub fn normalize_reset_timestamp_ms(raw: Option<i64>) -> Option<i64> {
    let ts = raw?;
    if ts <= 0 {
        return None;
    }
    if ts < UNIX_SECONDS_THRESHOLD {
        ts.checked_mul(1000)
    } else {
        Some(ts)
    }
}

/// Converts a single [`RateLimitSnapshot`] into [`ProviderUsage`].
///
/// Returns `None` when the snapshot contains no populated quota windows, credits,
/// or spend-control limits (e.g. custom model providers that send all-null placeholders).
pub fn snapshot_to_provider_usage(
    snapshot: &RateLimitSnapshot,
    fetched_at: i64,
) -> Option<ProviderUsage> {
    let mut items = Vec::new();
    append_snapshot_items(snapshot, None, &mut items);
    if items.is_empty() {
        return None;
    }
    Some(ProviderUsage { items, fetched_at })
}

/// Converts a `GetAccountRateLimitsResponse` (possibly containing multiple metered buckets
/// in `rateLimitsByLimitId`) into [`ProviderUsage`].
pub fn response_to_provider_usage(
    response: &GetAccountRateLimitsResponse,
    fetched_at: i64,
) -> Option<ProviderUsage> {
    let mut items = Vec::new();

    if let Some(by_id) = &response.rate_limits_by_limit_id
        && !by_id.is_empty()
    {
        let mut keys: Vec<&String> = by_id.keys().collect();
        keys.sort_by(|a, b| {
            let a_primary = a.eq_ignore_ascii_case("codex");
            let b_primary = b.eq_ignore_ascii_case("codex");
            b_primary.cmp(&a_primary).then_with(|| a.cmp(b))
        });

        let multi = keys.len() > 1;
        for key in keys {
            if let Some(snap) = by_id.get(key) {
                let prefix = if multi {
                    snap.limit_name
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .or(Some(key.as_str()))
                } else {
                    None
                };
                append_snapshot_items(snap, prefix, &mut items);
            }
        }
    } else {
        append_snapshot_items(&response.rate_limits, None, &mut items);
    }

    if items.is_empty() {
        return None;
    }
    Some(ProviderUsage { items, fetched_at })
}

fn append_snapshot_items(
    snapshot: &RateLimitSnapshot,
    explicit_prefix: Option<&str>,
    items: &mut Vec<UsageItem>,
) {
    let bucket_prefix = explicit_prefix.or_else(|| {
        snapshot
            .limit_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("codex"))
    });

    if let Some(primary) = &snapshot.primary {
        items.push(window_to_item(primary, bucket_prefix, "主窗口"));
    }
    if let Some(secondary) = &snapshot.secondary {
        items.push(window_to_item(secondary, bucket_prefix, "周窗口"));
    }
    if let Some(ind) = &snapshot.individual_limit {
        let used_percent = (100 - ind.remaining_percent).clamp(0, 100) as f32;
        let label = match bucket_prefix {
            Some(p) => format!("{p} · 个人限额"),
            None => "个人限额".to_string(),
        };
        let detail = if !ind.used.is_empty() && !ind.limit.is_empty() {
            Some(format!("{} / {}", ind.used, ind.limit))
        } else {
            None
        };
        items.push(UsageItem {
            label,
            used_percent: Some(used_percent),
            resets_at: normalize_reset_timestamp_ms(Some(ind.resets_at)),
            detail,
        });
    }
    if let Some(credits) = &snapshot.credits {
        let detail = if credits.unlimited {
            "无限制".to_owned()
        } else if let Some(balance) = credits.balance.as_deref().filter(|s| !s.trim().is_empty()) {
            let amount = balance.trim();
            let is_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
            if amount.split_once('.').map_or_else(
                || is_digits(amount),
                |(whole, fraction)| is_digits(whole) && is_digits(fraction),
            ) {
                format!("{amount} credits")
            } else {
                balance.to_owned()
            }
        } else if !credits.has_credits {
            "0 credits".to_owned()
        } else {
            return;
        };
        let label = match bucket_prefix {
            Some(p) => format!("{p} · Credits"),
            None => "Credits".to_string(),
        };
        items.push(UsageItem {
            label,
            used_percent: None,
            resets_at: None,
            detail: Some(detail),
        });
    }
}

fn window_to_item(window: &RateLimitWindow, prefix: Option<&str>, fallback: &str) -> UsageItem {
    let duration_label = format_window_duration(window.window_duration_mins, fallback);
    let label = match prefix {
        Some(p) => format!("{p} · {duration_label}"),
        None => format!("{duration_label} 限额"),
    };
    let used = (window.used_percent as f32).clamp(0.0, 100.0);
    let detail = Some(format!("已用 {}%", window.used_percent.clamp(0, 100)));
    UsageItem {
        label,
        used_percent: Some(used),
        resets_at: normalize_reset_timestamp_ms(window.resets_at),
        detail,
    }
}

fn format_window_duration(mins: Option<i64>, fallback: &str) -> String {
    match mins {
        Some(m) if m <= 0 => fallback.to_string(),
        Some(m) if m % 1440 == 0 => format!("{}d", m / 1440),
        Some(m) if m % 60 == 0 => format!("{}h", m / 60),
        Some(m) => format!("{m}m"),
        None => fallback.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::types::{CreditsSnapshot, SpendControlLimitSnapshot};

    #[test]
    fn empty_custom_provider_snapshot_returns_none() {
        let empty = RateLimitSnapshot {
            limit_id: Some("codex".into()),
            ..Default::default()
        };
        assert!(snapshot_to_provider_usage(&empty, 1_700_000_000_000).is_none());
    }

    #[test]
    fn credits_show_a_balance_or_unlimited_without_a_progress_bar() {
        for (balance, unlimited, has_credits, expected) in [
            (Some("0"), false, false, Some("0 credits")),
            (Some("12.5"), false, true, Some("12.5 credits")),
            (Some("12 credits"), false, true, Some("12 credits")),
            (Some("0"), true, true, Some("无限制")),
            (None, false, false, Some("0 credits")),
            (Some("   "), false, false, Some("0 credits")),
            (None, false, true, None),
        ] {
            let snapshot = RateLimitSnapshot {
                credits: Some(CreditsSnapshot {
                    has_credits,
                    unlimited,
                    balance: balance.map(str::to_owned),
                }),
                ..Default::default()
            };
            let usage = snapshot_to_provider_usage(&snapshot, 0);
            let item = usage.as_ref().map(|usage| &usage.items[0]);
            assert_eq!(item.and_then(|item| item.detail.as_deref()), expected);
            if let Some(item) = item {
                assert_eq!(item.label, "Credits");
                assert_eq!(item.used_percent, None);
            }
        }
    }

    #[test]
    fn maps_primary_secondary_credits_and_scales_seconds_to_ms() {
        let snap = RateLimitSnapshot {
            limit_id: Some("codex".into()),
            primary: Some(RateLimitWindow {
                used_percent: 42,
                window_duration_mins: Some(300),
                resets_at: Some(1_796_400_000),
            }),
            secondary: Some(RateLimitWindow {
                used_percent: 85,
                window_duration_mins: Some(10_080),
                resets_at: Some(1_796_900_000_000),
            }),
            credits: Some(CreditsSnapshot {
                has_credits: true,
                unlimited: false,
                balance: Some("$12.50".into()),
            }),
            individual_limit: Some(SpendControlLimitSnapshot {
                used: "$4.00".into(),
                limit: "$20.00".into(),
                remaining_percent: 80,
                resets_at: 1_797_000_000,
            }),
            ..Default::default()
        };

        let usage = snapshot_to_provider_usage(&snap, 1_796_386_000_000).expect("non-empty usage");
        assert_eq!(usage.fetched_at, 1_796_386_000_000);
        assert_eq!(usage.items.len(), 4);

        assert_eq!(usage.items[0].label, "5h 限额");
        assert_eq!(usage.items[0].used_percent, Some(42.0));
        assert_eq!(usage.items[0].resets_at, Some(1_796_400_000_000));

        assert_eq!(usage.items[1].label, "7d 限额");
        assert_eq!(usage.items[1].used_percent, Some(85.0));
        assert_eq!(usage.items[1].resets_at, Some(1_796_900_000_000));

        assert_eq!(usage.items[2].label, "个人限额");
        assert_eq!(usage.items[2].used_percent, Some(20.0));
        assert_eq!(usage.items[2].detail.as_deref(), Some("$4.00 / $20.00"));

        assert_eq!(usage.items[3].label, "Credits");
        assert_eq!(usage.items[3].detail.as_deref(), Some("$12.50"));
    }

    #[test]
    fn merges_multi_bucket_response_with_codex_first() {
        let mut by_id = HashMap::new();
        by_id.insert(
            "spark".to_string(),
            RateLimitSnapshot {
                limit_id: Some("spark".into()),
                limit_name: Some("Codex Spark".into()),
                primary: Some(RateLimitWindow {
                    used_percent: 15,
                    window_duration_mins: Some(60),
                    resets_at: None,
                }),
                ..Default::default()
            },
        );
        by_id.insert(
            "codex".to_string(),
            RateLimitSnapshot {
                limit_id: Some("codex".into()),
                limit_name: Some("Codex".into()),
                primary: Some(RateLimitWindow {
                    used_percent: 30,
                    window_duration_mins: Some(300),
                    resets_at: None,
                }),
                ..Default::default()
            },
        );
        let resp = GetAccountRateLimitsResponse {
            rate_limits: RateLimitSnapshot::default(),
            rate_limits_by_limit_id: Some(by_id),
        };
        let usage = response_to_provider_usage(&resp, 1_000).unwrap();
        assert_eq!(usage.items.len(), 2);
        assert_eq!(usage.items[0].label, "Codex · 5h");
        assert_eq!(usage.items[1].label, "Codex Spark · 1h");
    }
}
