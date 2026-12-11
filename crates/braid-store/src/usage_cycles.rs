//! Persistence and validation for subscription quota-cycle records (`usage_cycle_records`).

use std::time::{SystemTime, UNIX_EPOCH};

use braid_protocol::{UsageCycleRecord, UsageCycleStatus};
use rusqlite::{Connection, OptionalExtension, params};

use crate::subscriptions::generate_ulid;
use crate::{Database, Result, StoreError, json_column};

const KEY: &str = "usage_cycle_records";
const DEFAULT_CYCLE_LABEL: &str = "周期";

/// Quota-cycle records stored in SQLite's `settings` table under `"usage_cycle_records"`.
pub struct UsageCycles<'a>(pub(crate) &'a Database);

impl UsageCycles<'_> {
    /// Lists records, optionally filtered by subscription, newest period first.
    pub async fn list(&self, subscription_id: Option<&str>) -> Result<Vec<UsageCycleRecord>> {
        let filter = subscription_id
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned);
        let mut list = self.0.run(|db| read_records(db)).await?;
        if let Some(filter) = filter {
            list.retain(|item| item.subscription_id.as_deref() == Some(filter.as_str()));
        }
        list.sort_by(|a, b| {
            b.period_start_ms
                .cmp(&a.period_start_ms)
                .then(b.updated_at.cmp(&a.updated_at))
        });
        Ok(list)
    }

    /// Loads one record by ID.
    pub async fn get(&self, id: &str) -> Result<Option<UsageCycleRecord>> {
        let id = id.trim().to_owned();
        Ok(self
            .0
            .run(|db| read_records(db))
            .await?
            .into_iter()
            .find(|item| item.id == id))
    }

    /// Validates, normalizes, and inserts or updates a record.
    ///
    /// A blank `id` generates a new ULID. Updates keep the original `created_at`.
    pub async fn save(&self, record: UsageCycleRecord) -> Result<UsageCycleRecord> {
        let normalized = validate(record)?;
        self.0
            .run(move |db| {
                let tx = db.transaction()?;
                let mut list = read_records(&tx)?;
                let now = now_ms();
                let mut record = normalized;
                if record.id.is_empty() {
                    record.id = generate_ulid();
                }
                let existing = list.iter().position(|item| item.id == record.id);
                record.created_at = match existing {
                    Some(idx) if list[idx].created_at > 0 => list[idx].created_at,
                    _ if record.created_at > 0 => record.created_at,
                    _ => now,
                };
                record.updated_at = now;
                if record.status != UsageCycleStatus::Active && record.ended_at_ms.is_none() {
                    record.ended_at_ms = Some(record.updated_at);
                }
                if record.status == UsageCycleStatus::Active {
                    record.ended_at_ms = None;
                }
                match existing {
                    Some(idx) => list[idx] = record.clone(),
                    None => list.push(record.clone()),
                }
                write_records(&tx, &list)?;
                tx.commit()?;
                Ok(record)
            })
            .await
    }

    /// Deletes a record by ID. Returns `true` when an entry was removed.
    pub async fn delete(&self, id: &str) -> Result<bool> {
        let id = id.trim().to_owned();
        if id.is_empty() {
            return Ok(false);
        }
        self.0
            .run(move |db| {
                let tx = db.transaction()?;
                let mut list = read_records(&tx)?;
                let before = list.len();
                list.retain(|item| item.id != id);
                if list.len() == before {
                    return Ok(false);
                }
                write_records(&tx, &list)?;
                tx.commit()?;
                Ok(true)
            })
            .await
    }
}

fn trim_optional(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn validate(mut rec: UsageCycleRecord) -> Result<UsageCycleRecord> {
    rec.provider_label = rec.provider_label.trim().to_owned();
    if rec.provider_label.is_empty() {
        return Err(StoreError::InvalidInput("供应商名称不能为空。".into()));
    }
    rec.cycle_label = rec.cycle_label.trim().to_owned();
    if rec.cycle_label.is_empty() {
        rec.cycle_label = DEFAULT_CYCLE_LABEL.into();
    }
    if rec.period_end_ms < rec.period_start_ms {
        return Err(StoreError::InvalidInput(
            "周期结束时间不能早于开始时间。".into(),
        ));
    }
    if let Some(pct) = rec.used_percent
        && (!pct.is_finite() || !(0.0..=100.0).contains(&pct))
    {
        return Err(StoreError::InvalidInput(
            "使用率必须在 0 至 100 之间。".into(),
        ));
    }
    rec.id = rec.id.trim().to_owned();
    rec.subscription_id = trim_optional(rec.subscription_id.take());
    rec.account_label = trim_optional(rec.account_label.take());
    rec.note = trim_optional(rec.note.take());
    Ok(rec)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn read_records(db: &Connection) -> Result<Vec<UsageCycleRecord>> {
    Ok(db
        .query_row("SELECT value FROM settings WHERE key = ?1", [KEY], |row| {
            json_column(row, "value")
        })
        .optional()?
        .unwrap_or_default())
}

fn write_records(db: &Connection, list: &[UsageCycleRecord]) -> Result<()> {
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

    fn sample(sub: Option<&str>, start: i64) -> UsageCycleRecord {
        UsageCycleRecord {
            id: String::new(),
            subscription_id: sub.map(str::to_owned),
            provider_label: "  Codex  ".into(),
            account_label: Some(" chatgpt1 ".into()),
            cycle_label: "5h".into(),
            period_start_ms: start,
            period_end_ms: start + 5 * 3_600_000,
            used_percent: Some(42.5),
            tokens_total: 1_000,
            tokens_effective: Some(400),
            tokens_input: None,
            tokens_cached: None,
            tokens_output: None,
            status: UsageCycleStatus::Active,
            ended_at_ms: None,
            note: Some("  ok ".into()),
            created_at: 0,
            updated_at: 0,
        }
    }

    #[tokio::test]
    async fn cycles_crud_generates_ulid_and_preserves_other_settings() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let repo = store.usage_cycles();
        assert!(repo.list(None).await?.is_empty());
        assert!(!repo.delete("missing").await?);

        let mut prefs = store.settings().get().await?;
        prefs.locale = "en".into();
        store.settings().set(&prefs).await?;
        let sub = store
            .usage_subscriptions()
            .save(braid_protocol::UsageSubscription {
                id: String::new(),
                name: "Plus".into(),
                providers: vec![],
                include_remote: true,
                model_patterns: vec![],
                billing_cycle: Default::default(),
                cycle_anchor_day: 1,
                custom_cycle_days: None,
                cycle_anchor_date: None,
                fee_amount: None,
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
            })
            .await?;

        let saved = repo.save(sample(Some("sub-a"), 1_000)).await?;
        assert_eq!(saved.id.len(), 26);
        assert_eq!(saved.provider_label, "Codex");
        assert_eq!(saved.account_label.as_deref(), Some("chatgpt1"));
        assert_eq!(saved.note.as_deref(), Some("ok"));
        assert!(saved.created_at > 0 && saved.updated_at >= saved.created_at);
        assert_eq!(saved.ended_at_ms, None);

        let mut updated = saved.clone();
        updated.used_percent = Some(80.0);
        updated.created_at = 1; // caller-provided created_at must not override the stored one
        let updated = repo.save(updated).await?;
        assert_eq!(updated.id, saved.id);
        assert_eq!(updated.created_at, saved.created_at);
        assert_eq!(repo.list(None).await?.len(), 1);
        assert_eq!(repo.get(&saved.id).await?, Some(updated.clone()));

        assert_eq!(store.settings().get().await?, prefs);
        assert_eq!(store.usage_subscriptions().list().await?, vec![sub]);

        assert!(repo.delete(&saved.id).await?);
        assert!(repo.list(None).await?.is_empty());
        assert_eq!(store.settings().get().await?, prefs);
        assert_eq!(store.usage_subscriptions().list().await?.len(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn cycles_validate_fields_and_fill_defaults() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let repo = store.usage_cycles();

        let mut bad = sample(None, 1_000);
        bad.provider_label = "   ".into();
        assert!(matches!(
            repo.save(bad).await,
            Err(StoreError::InvalidInput(_))
        ));

        let mut bad = sample(None, 1_000);
        bad.period_end_ms = bad.period_start_ms - 1;
        assert!(matches!(
            repo.save(bad).await,
            Err(StoreError::InvalidInput(_))
        ));

        for pct in [-0.1_f32, 100.1, f32::NAN, f32::INFINITY] {
            let mut bad = sample(None, 1_000);
            bad.used_percent = Some(pct);
            assert!(matches!(
                repo.save(bad).await,
                Err(StoreError::InvalidInput(_))
            ));
        }
        assert!(repo.list(None).await?.is_empty());

        let mut blank_label = sample(None, 1_000);
        blank_label.cycle_label = "  ".into();
        blank_label.used_percent = Some(100.0);
        assert_eq!(repo.save(blank_label).await?.cycle_label, "周期");

        let mut archived = sample(None, 2_000);
        archived.status = UsageCycleStatus::EarlyReset;
        let archived = repo.save(archived).await?;
        assert_eq!(archived.ended_at_ms, Some(archived.updated_at));

        let mut explicit = sample(None, 3_000);
        explicit.status = UsageCycleStatus::NaturalRefresh;
        explicit.ended_at_ms = Some(9_999);
        assert_eq!(repo.save(explicit).await?.ended_at_ms, Some(9_999));
        Ok(())
    }

    #[tokio::test]
    async fn cycles_list_filters_by_subscription_and_sorts_newest_first() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let store = Store::open_in(dir.path()).await?;
        let repo = store.usage_cycles();

        let a_old = repo.save(sample(Some("a"), 1_000)).await?;
        let b_mid = repo.save(sample(Some("b"), 2_000)).await?;
        let a_new = repo.save(sample(Some("a"), 3_000)).await?;
        let none = repo.save(sample(None, 2_000)).await?;

        let all: Vec<_> = repo.list(None).await?.into_iter().map(|r| r.id).collect();
        assert_eq!(all[0], a_new.id);
        assert_eq!(all[3], a_old.id);
        // Same start: later updated_at first (ties on millisecond fall back to stable order).
        assert!(all[1..3].contains(&b_mid.id) && all[1..3].contains(&none.id));

        let only_a: Vec<_> = repo
            .list(Some(" a "))
            .await?
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(only_a, vec![a_new.id, a_old.id]);
        assert!(repo.list(Some("zzz")).await?.is_empty());
        Ok(())
    }
}
