//! Persistence and validation for user-defined subscription plans (`usage_subscriptions`).

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use braid_protocol::{SubscriptionBillingCycle, UsageSubscription};
use rusqlite::{Connection, OptionalExtension, params};

use crate::{Database, Result, StoreError, json_column};

const KEY: &str = "usage_subscriptions";
const CROCKFORD_BASE32: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
static ULID_SEQ: AtomicU64 = AtomicU64::new(0);

/// User-defined subscription plans stored in SQLite's `settings` table under `"usage_subscriptions"`.
pub struct UsageSubscriptions<'a>(pub(crate) &'a Database);

impl UsageSubscriptions<'_> {
    /// Lists all configured subscriptions in insertion order.
    pub async fn list(&self) -> Result<Vec<UsageSubscription>> {
        self.0.run(|db| read_subscriptions(db)).await
    }

    /// Loads one subscription by ID.
    pub async fn get(&self, id: &str) -> Result<Option<UsageSubscription>> {
        Ok(self.list().await?.into_iter().find(|item| item.id == id))
    }

    /// Validates, normalizes, and inserts or updates a subscription plan.
    ///
    /// When `subscription.id` is blank, a new Crockford Base32 ULID is generated automatically.
    pub async fn save(&self, subscription: UsageSubscription) -> Result<UsageSubscription> {
        let normalized = normalize_and_validate(subscription)?;
        let saved = normalized.clone();
        self.0
            .run(move |db| {
                let tx = db.transaction()?;
                let mut list = read_subscriptions(&tx)?;
                if let Some(existing) = list.iter_mut().find(|item| item.id == normalized.id) {
                    *existing = normalized;
                } else {
                    list.push(normalized);
                }
                write_subscriptions(&tx, &list)?;
                tx.commit()?;
                Ok(())
            })
            .await?;
        Ok(saved)
    }

    /// Deletes a subscription by ID. Returns `true` when an entry was removed.
    pub async fn delete(&self, id: &str) -> Result<bool> {
        let id = id.trim().to_owned();
        if id.is_empty() {
            return Ok(false);
        }
        self.0
            .run(move |db| {
                let tx = db.transaction()?;
                let mut list = read_subscriptions(&tx)?;
                let before = list.len();
                list.retain(|item| item.id != id);
                if list.len() == before {
                    return Ok(false);
                }
                write_subscriptions(&tx, &list)?;
                tx.commit()?;
                Ok(true)
            })
            .await
    }
}

fn normalize_and_validate(mut sub: UsageSubscription) -> Result<UsageSubscription> {
    sub.name = sub.name.trim().to_owned();
    if sub.name.is_empty() {
        return Err(StoreError::InvalidInput("订阅名称不能为空。".into()));
    }

    let trimmed_id = sub.id.trim();
    sub.id = if trimmed_id.is_empty() {
        generate_ulid()
    } else {
        trimmed_id.to_owned()
    };

    sub.providers = dedup_trimmed(sub.providers);
    sub.model_patterns = dedup_trimmed(sub.model_patterns);

    let currency = sub.currency.trim().to_ascii_uppercase();
    sub.currency = if currency.is_empty() {
        "USD".into()
    } else {
        currency
    };

    match sub.billing_cycle {
        SubscriptionBillingCycle::Monthly
        | SubscriptionBillingCycle::Quarterly
        | SubscriptionBillingCycle::Yearly => {
            if !(1..=31).contains(&sub.cycle_anchor_day) {
                return Err(StoreError::InvalidInput(
                    "账单锚定日必须在 1 至 31 之间。".into(),
                ));
            }
        }
        SubscriptionBillingCycle::Weekly => {
            if !(1..=7).contains(&sub.cycle_anchor_day) {
                return Err(StoreError::InvalidInput(
                    "每周计费周期的起始星期必须在 1（周一）至 7（周日）之间。".into(),
                ));
            }
        }
        SubscriptionBillingCycle::CustomDays => {
            let days = sub.custom_cycle_days.unwrap_or(0);
            if days < 1 {
                return Err(StoreError::InvalidInput(
                    "自定义计费周期天数必须大于等于 1。".into(),
                ));
            }
            if sub.cycle_anchor_day == 0 {
                sub.cycle_anchor_day = 1;
            }
        }
        SubscriptionBillingCycle::CustomHours => {
            let hours = sub.custom_cycle_hours.unwrap_or(0);
            if !(1..=24 * 366).contains(&hours) {
                return Err(StoreError::InvalidInput(
                    "自定义计费周期小时数必须在 1 至 8784 之间。".into(),
                ));
            }
            if sub.cycle_anchor_day == 0 {
                sub.cycle_anchor_day = 1;
            }
        }
    }
    if sub.billing_cycle != SubscriptionBillingCycle::CustomHours {
        sub.custom_cycle_hours = None;
    }

    sub.account_label = trim_optional(sub.account_label.take());
    sub.cycle_short_label = trim_optional(sub.cycle_short_label.take());

    sub.cycle_anchor_date = sub
        .cycle_anchor_date
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    if let Some(date) = sub.cycle_anchor_date.as_deref()
        && !is_valid_iso_date(date)
    {
        return Err(StoreError::InvalidInput(format!(
            "无效的周期基准日期 '{date}'，请使用 YYYY-MM-DD 格式。"
        )));
    }

    if let Some(fee) = sub.fee_amount
        && (!fee.is_finite() || fee < 0.0)
    {
        return Err(StoreError::InvalidInput("订阅费用必须为非负数值。".into()));
    }

    if let Some(pct) = sub.manual_used_percent
        && (!pct.is_finite() || !(0.0..=100.0).contains(&pct))
    {
        return Err(StoreError::InvalidInput(
            "手动补充已用比例必须在 0 至 100 之间。".into(),
        ));
    }

    sub.manual_note = sub
        .manual_note
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());

    Ok(sub)
}

fn trim_optional(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn dedup_trimmed(items: Vec<String>) -> Vec<String> {
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let trimmed = item.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_owned());
        }
    }
    out
}

fn is_valid_iso_date(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    if bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return false;
    }
    let Ok(year) = raw[0..4].parse::<i32>() else {
        return false;
    };
    let Ok(month) = raw[5..7].parse::<u32>() else {
        return false;
    };
    let Ok(day) = raw[8..10].parse::<u32>() else {
        return false;
    };
    if !(1970..=9999).contains(&year) || !(1..=12).contains(&month) {
        return false;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => return false,
    };
    (1..=max_day).contains(&day)
}

/// Generates a 26-character Crockford Base32 ULID without adding external dependencies.
pub(crate) fn generate_ulid() -> String {
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
        & ((1u64 << 48) - 1);
    let seq = ULID_SEQ.fetch_add(1, Ordering::Relaxed);
    let pid = u64::from(std::process::id());
    let mut state = ts_ms
        .wrapping_mul(0x9E37_79B9_7F4A_7C15)
        .wrapping_add(seq.wrapping_mul(0xBF58_476D_1CE4_E5B9))
        .wrapping_add(pid.wrapping_mul(0x94D0_49BB_1331_11EB));
    let mut next_u64 = || {
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    };
    let rand_hi = next_u64() & 0xFFFF;
    let rand_lo = next_u64();
    let value: u128 = (u128::from(ts_ms) << 80) | (u128::from(rand_hi) << 64) | u128::from(rand_lo);

    let mut chars = [0u8; 26];
    for (idx, slot) in chars.iter_mut().enumerate() {
        let shift = (25 - idx) * 5;
        let nibble = ((value >> shift) & 0x1F) as usize;
        *slot = CROCKFORD_BASE32[nibble];
    }
    String::from_utf8(chars.to_vec()).expect("ASCII ULID")
}

fn read_subscriptions(db: &Connection) -> Result<Vec<UsageSubscription>> {
    Ok(db
        .query_row("SELECT value FROM settings WHERE key = ?1", [KEY], |row| {
            json_column(row, "value")
        })
        .optional()?
        .unwrap_or_default())
}

fn write_subscriptions(db: &Connection, list: &[UsageSubscription]) -> Result<()> {
    db.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        params![KEY, serde_json::to_string(list)?],
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;

    fn sample_subscription() -> UsageSubscription {
        UsageSubscription {
            id: String::new(),
            name: "ChatGPT Plus".into(),
            providers: vec!["codex".into()],
            include_remote: true,
            model_patterns: vec!["gpt-5".into()],
            billing_cycle: SubscriptionBillingCycle::Monthly,
            cycle_anchor_day: 15,
            custom_cycle_days: None,
            cycle_anchor_date: None,
            fee_amount: Some(20.0),
            currency: "usd".into(),
            token_quota: Some(50_000_000),
            turn_quota: None,
            manual_used_percent: Some(35.5),
            manual_used_tokens: Some(1_200_000),
            manual_note: Some("  含网页端日常使用  ".into()),
            manual_updated_at: Some(1_730_000_000_000),
            enabled: true,
            account_label: None,
            cycle_short_label: None,
            custom_cycle_hours: None,
        }
    }

    #[tokio::test]
    async fn subscriptions_custom_hours_and_labels_are_normalized() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let repo = store.usage_subscriptions();

        let mut hours = sample_subscription();
        hours.billing_cycle = SubscriptionBillingCycle::CustomHours;
        hours.custom_cycle_hours = Some(5);
        hours.account_label = Some("  chatgpt1 ".into());
        hours.cycle_short_label = Some("   ".into());
        let saved = repo.save(hours.clone()).await?;
        assert_eq!(saved.custom_cycle_hours, Some(5));
        assert_eq!(saved.account_label.as_deref(), Some("chatgpt1"));
        assert_eq!(saved.cycle_short_label, None);

        let mut zero = hours.clone();
        zero.custom_cycle_hours = Some(0);
        assert!(matches!(
            repo.save(zero).await,
            Err(StoreError::InvalidInput(_))
        ));
        let mut missing = hours;
        missing.custom_cycle_hours = None;
        assert!(matches!(
            repo.save(missing).await,
            Err(StoreError::InvalidInput(_))
        ));

        // Stale hours on a non-CustomHours plan are dropped.
        let mut monthly = sample_subscription();
        monthly.custom_cycle_hours = Some(5);
        assert_eq!(repo.save(monthly).await?.custom_cycle_hours, None);
        Ok(())
    }

    #[tokio::test]
    async fn subscriptions_crud_generates_ulid_and_preserves_settings() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let repo = store.usage_subscriptions();

        assert!(repo.list().await?.is_empty());
        assert!(!repo.delete("missing").await?);

        let mut prefs = store.settings().get().await?;
        prefs.locale = "en".into();
        store.settings().set(&prefs).await?;

        let saved = repo.save(sample_subscription()).await?;
        assert_eq!(saved.id.len(), 26);
        assert_eq!(saved.currency, "USD");
        assert_eq!(saved.manual_note.as_deref(), Some("含网页端日常使用"));

        let mut updated = saved.clone();
        updated.fee_amount = Some(200.0);
        updated.name = "ChatGPT Pro".into();
        let updated = repo.save(updated).await?;
        assert_eq!(updated.id, saved.id);
        assert_eq!(repo.list().await?.len(), 1);
        assert_eq!(repo.get(&saved.id).await?, Some(updated.clone()));
        assert_eq!(store.settings().get().await?, prefs);

        assert!(repo.delete(&saved.id).await?);
        assert!(repo.list().await?.is_empty());
        assert_eq!(store.settings().get().await?, prefs);
        Ok(())
    }

    #[tokio::test]
    async fn subscriptions_validate_fields() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let repo = store.usage_subscriptions();

        // Empty name rejected
        let mut bad = sample_subscription();
        bad.name = "   ".into();
        assert!(matches!(
            repo.save(bad).await,
            Err(StoreError::InvalidInput(_))
        ));

        // Monthly anchor day out of bounds
        let mut bad = sample_subscription();
        bad.cycle_anchor_day = 32;
        assert!(matches!(
            repo.save(bad).await,
            Err(StoreError::InvalidInput(_))
        ));

        // Weekly anchor day out of bounds
        let mut bad = sample_subscription();
        bad.billing_cycle = SubscriptionBillingCycle::Weekly;
        bad.cycle_anchor_day = 8;
        assert!(matches!(
            repo.save(bad).await,
            Err(StoreError::InvalidInput(_))
        ));

        // CustomDays requires custom_cycle_days >= 1
        let mut bad = sample_subscription();
        bad.billing_cycle = SubscriptionBillingCycle::CustomDays;
        bad.custom_cycle_days = Some(0);
        assert!(matches!(
            repo.save(bad).await,
            Err(StoreError::InvalidInput(_))
        ));

        // Negative fee rejected
        let mut bad = sample_subscription();
        bad.fee_amount = Some(-1.0);
        assert!(matches!(
            repo.save(bad).await,
            Err(StoreError::InvalidInput(_))
        ));

        // Manual percent > 100 rejected
        let mut bad = sample_subscription();
        bad.manual_used_percent = Some(100.5);
        assert!(matches!(
            repo.save(bad).await,
            Err(StoreError::InvalidInput(_))
        ));

        // Invalid anchor date rejected
        let mut bad = sample_subscription();
        bad.cycle_anchor_date = Some("2026-02-30".into());
        assert!(matches!(
            repo.save(bad).await,
            Err(StoreError::InvalidInput(_))
        ));

        Ok(())
    }
}
