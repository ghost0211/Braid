//! Strict coordinator plan JSON parser and post-edit confirmation validator.
//!
//! Two explicit entry points:
//! 1. [`parse_coordinator_plan`]: parses the final assistant text of a succeeded `plan`-mode
//!    coordinator turn. Rejects > 32 KiB payloads, duplicate JSON object keys (including Unicode
//!    escape duplicates), unknown fields, extra prose, Markdown code fences, nested plans,
//!    unsupported schema versions, empty item lists, excess worker counts, unauthorized
//!    `targetKey`s, blank/oversized fields, and embedded credentials.
//! 2. [`validate_confirmed_plan`]: validates user-edited confirmation items against the persisted
//!    draft [`BotPlan`], enforcing edit/delete-only semantics (no duplicate or fabricated IDs,
//!    at least one item, explicit whitelist and worker limit) and computing a canonical SHA-256
//!    `confirmed_digest` for idempotent replay vs conflict detection.

use std::collections::{HashMap, HashSet};
use std::fmt;

use braid_protocol::{
    BOT_MAX_PLAN_ITEM_PROMPT_BYTES, BOT_MAX_PLAN_ITEM_TITLE_BYTES, BOT_MAX_PLAN_JSON_BYTES,
    BOT_MAX_TARGET_KEY_BYTES, BOT_MAX_WORKERS_LIMIT, BOT_PLAN_SCHEMA_VERSION, BotPlan,
    BotPlanConfirmInput, BotPlanConfirmItem, BotPlanDraft, BotPlanItem, BotTarget,
};
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use ulid::Ulid;

use crate::bot_context::error::{BotContextError, BotContextResult, sanitize_identifier_for_error};
use crate::bot_context::memory::compute_sha256_hex;
use crate::bot_context::secrets::ensure_no_secrets;

const MAX_JSON_NESTING_DEPTH: usize = 16;
const DUPLICATE_KEY_SENTINEL: &str = "__braid_duplicate_json_key__";
const DEPTH_EXCEEDED_SENTINEL: &str = "__braid_json_depth_exceeded__";

/// Validated, normalized confirmation items paired with their canonical SHA-256 digest.
#[derive(Debug, Clone, PartialEq)]
pub struct ValidatedConfirmedPlan {
    /// Confirmed items with backend-verified IDs and resolved worker targets.
    pub items: Vec<BotPlanItem>,
    /// Canonical SHA-256 hex digest of confirmed items for idempotent replay vs conflict checks.
    pub confirmed_digest: String,
}

impl ValidatedConfirmedPlan {
    /// Materializes a frozen confirmed [`BotPlan`] ready to persist on the Run.
    pub fn into_bot_plan(self, confirmed_at: i64) -> BotPlan {
        BotPlan {
            version: BOT_PLAN_SCHEMA_VERSION,
            items: self.items,
            confirmed_digest: Some(self.confirmed_digest),
            confirmed_at: Some(confirmed_at),
        }
    }
}

/// Outcome of comparing a confirmation request's digest against an already-confirmed plan.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlanConfirmReplayCheck {
    /// Submitted items match the already-confirmed plan digest (idempotent replay).
    IdenticalReplay,
    /// Submitted items differ from the already-confirmed plan digest (conflict).
    ConflictingPayload,
}

/// Parses and strictly validates the final assistant output of a `plan`-mode coordinator turn.
///
/// Assigns a fresh backend ULID [`braid_protocol::BotPlanItemId`] to each validated item and
/// resolves its [`BotTarget`] snapshot from `allowed_targets`.
///
/// Pure function: never touches the filesystem or invokes external processes.
pub fn parse_coordinator_plan(
    raw_assistant_text: &str,
    allowed_targets: &[BotTarget],
    max_workers: usize,
) -> BotContextResult<BotPlan> {
    parse_coordinator_plan_with_id_gen(raw_assistant_text, allowed_targets, max_workers, || {
        Ulid::generate().to_string()
    })
}

/// Variant of [`parse_coordinator_plan`] allowing deterministic ID generation in callers/tests.
pub fn parse_coordinator_plan_with_id_gen<F>(
    raw_assistant_text: &str,
    allowed_targets: &[BotTarget],
    max_workers: usize,
    mut next_item_id: F,
) -> BotContextResult<BotPlan>
where
    F: FnMut() -> String,
{
    let limit = validate_max_workers(max_workers)?;
    let target_map = build_target_map(allowed_targets)?;

    // 1. Strict raw payload byte cap BEFORE JSON parsing.
    if raw_assistant_text.len() > BOT_MAX_PLAN_JSON_BYTES {
        return Err(BotContextError::ByteLimitExceeded {
            field: "plan_json",
            actual_bytes: raw_assistant_text.len(),
            max_bytes: BOT_MAX_PLAN_JSON_BYTES,
        });
    }

    // 2. Reject leading/trailing prose, Markdown fences, and non-object roots.
    let trimmed = raw_assistant_text.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return Err(BotContextError::PlanParseFailed {
            detail: "coordinator plan must be a single JSON object without surrounding text or code fences"
                .to_owned(),
        });
    }

    // 3. Reject duplicate JSON keys anywhere in the payload (serde_json overwrites by default).
    reject_duplicate_json_keys(trimmed)?;

    // 4. Strictly deserialize into `BotPlanDraft` (`#[serde(deny_unknown_fields)]`) and forbid trailing tokens.
    let mut de = serde_json::Deserializer::from_str(trimmed);
    let draft =
        BotPlanDraft::deserialize(&mut de).map_err(|err| BotContextError::PlanParseFailed {
            detail: safe_serde_error_detail(&err),
        })?;
    if de.end().is_err() {
        return Err(BotContextError::PlanParseFailed {
            detail: "unexpected trailing content after plan JSON object".to_owned(),
        });
    }

    // 5. Enforce schema version, non-empty list, and worker count cap.
    if draft.version != BOT_PLAN_SCHEMA_VERSION {
        return Err(BotContextError::PlanParseFailed {
            detail: format!(
                "unsupported plan schema version {} (expected {BOT_PLAN_SCHEMA_VERSION})",
                draft.version
            ),
        });
    }
    if draft.items.is_empty() {
        return Err(BotContextError::PlanEmpty);
    }
    if draft.items.len() > limit {
        return Err(BotContextError::PlanLimitExceeded {
            count: draft.items.len(),
            max_workers: limit,
        });
    }

    // 6. Validate each item and assign backend-controlled unique item IDs.
    let mut items = Vec::with_capacity(draft.items.len());
    let mut assigned_ids = HashSet::with_capacity(draft.items.len());

    for (idx, item) in draft.items.into_iter().enumerate() {
        let (title, target_key, prompt, resolved_target) = validate_item_fields(
            idx,
            &item.title,
            &item.target_key,
            &item.prompt,
            &target_map,
        )?;

        let id = next_item_id();
        if id.trim().is_empty() || !assigned_ids.insert(id.clone()) {
            return Err(BotContextError::ValidationFailed {
                field: "plan_item.id",
                detail: "generated plan item id must be non-empty and unique".to_owned(),
            });
        }

        items.push(BotPlanItem {
            id,
            title,
            target_key,
            prompt,
            resolved_target,
        });
    }

    Ok(BotPlan {
        version: BOT_PLAN_SCHEMA_VERSION,
        items,
        confirmed_digest: None,
        confirmed_at: None,
    })
}

/// Strictly parses a raw JSON [`BotPlanConfirmInput`] payload (checking byte cap, duplicate
/// keys, top-level fields, and `deny_unknown_fields` on every item).
pub fn parse_confirmed_plan_input_json(raw: &str) -> BotContextResult<BotPlanConfirmInput> {
    if raw.len() > BOT_MAX_PLAN_JSON_BYTES {
        return Err(BotContextError::ByteLimitExceeded {
            field: "plan_confirm_json",
            actual_bytes: raw.len(),
            max_bytes: BOT_MAX_PLAN_JSON_BYTES,
        });
    }

    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.starts_with('{') || !trimmed.ends_with('}') {
        return Err(BotContextError::PlanParseFailed {
            detail: "plan confirmation payload must be a single JSON object".to_owned(),
        });
    }

    reject_duplicate_json_keys(trimmed)?;

    // Enforce strict top-level keys (`runId`, `expectedRevision`, `items`) in addition to
    // `BotPlanConfirmItem`'s `#[serde(deny_unknown_fields)]`.
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct StrictConfirmInput {
        run_id: String,
        expected_revision: u64,
        items: Vec<BotPlanConfirmItem>,
    }

    let mut de = serde_json::Deserializer::from_str(trimmed);
    let parsed = StrictConfirmInput::deserialize(&mut de).map_err(|err| {
        BotContextError::PlanParseFailed {
            detail: safe_serde_error_detail(&err),
        }
    })?;
    if de.end().is_err() {
        return Err(BotContextError::PlanParseFailed {
            detail: "unexpected trailing content after plan confirmation JSON object".to_owned(),
        });
    }

    Ok(BotPlanConfirmInput {
        run_id: parsed.run_id,
        expected_revision: parsed.expected_revision,
        items: parsed.items,
    })
}

/// Validates user-edited confirmation items against the persisted draft [`BotPlan`],
/// the explicit worker whitelist, and `max_workers`.
///
/// Enforces:
/// - At least 1 item and at most `min(max_workers, BOT_MAX_WORKERS_LIMIT)`.
/// - Edit or delete existing items only: rejects duplicate IDs and any ID not present in
///   `original_plan.items`.
/// - Every `targetKey` must belong to `allowed_targets`.
/// - Every `title` and `prompt` must be non-blank, within frozen UTF-8 byte limits, and free
///   of detected secrets.
/// - Computes a canonical SHA-256 hex `confirmed_digest` for replay/conflict detection.
pub fn validate_confirmed_plan(
    original_plan: &BotPlan,
    submitted_items: &[BotPlanConfirmItem],
    allowed_targets: &[BotTarget],
    max_workers: usize,
) -> BotContextResult<ValidatedConfirmedPlan> {
    let limit = validate_max_workers(max_workers)?;
    let target_map = build_target_map(allowed_targets)?;

    if original_plan.version != BOT_PLAN_SCHEMA_VERSION {
        return Err(BotContextError::PlanParseFailed {
            detail: format!(
                "persisted plan has unsupported version {}",
                original_plan.version
            ),
        });
    }

    let existing_ids: HashSet<&str> = original_plan
        .items
        .iter()
        .map(|item| item.id.as_str())
        .collect();
    if existing_ids.is_empty() {
        return Err(BotContextError::PlanEmpty);
    }

    if submitted_items.is_empty() {
        return Err(BotContextError::PlanEmpty);
    }
    if submitted_items.len() > limit {
        return Err(BotContextError::PlanLimitExceeded {
            count: submitted_items.len(),
            max_workers: limit,
        });
    }

    let mut seen_ids = HashSet::with_capacity(submitted_items.len());
    let mut normalized_items = Vec::with_capacity(submitted_items.len());
    let mut digest_items = Vec::with_capacity(submitted_items.len());

    for (idx, item) in submitted_items.iter().enumerate() {
        let id = item.id.trim();
        if id.is_empty() {
            return Err(BotContextError::ValidationFailed {
                field: "confirm_item.id",
                detail: format!("confirmed item #{idx} id must not be empty"),
            });
        }
        if !seen_ids.insert(id) {
            return Err(BotContextError::PlanDuplicateItemId {
                item_index: idx,
                item_id: sanitize_identifier_for_error(id),
            });
        }
        if !existing_ids.contains(id) {
            return Err(BotContextError::PlanUnknownItemId {
                item_index: idx,
                item_id: sanitize_identifier_for_error(id),
            });
        }

        let (title, target_key, prompt, resolved_target) = validate_item_fields(
            idx,
            &item.title,
            &item.target_key,
            &item.prompt,
            &target_map,
        )?;

        digest_items.push(CanonicalConfirmDigestItem {
            id,
            title: title.clone(),
            target_key: target_key.clone(),
            prompt: prompt.clone(),
        });
        normalized_items.push(BotPlanItem {
            id: id.to_owned(),
            title,
            target_key,
            prompt,
            resolved_target,
        });
    }

    let confirmed_digest = compute_canonical_digest(&digest_items)?;
    Ok(ValidatedConfirmedPlan {
        items: normalized_items,
        confirmed_digest,
    })
}

/// Computes the canonical SHA-256 hex digest of confirmation items (trimmed `id`, `title`,
/// `targetKey`, `prompt`) for idempotent replay vs conflict checks.
pub fn compute_confirmed_plan_digest(items: &[BotPlanConfirmItem]) -> BotContextResult<String> {
    let canonical: Vec<CanonicalConfirmDigestItem<'_>> = items
        .iter()
        .map(|item| CanonicalConfirmDigestItem {
            id: item.id.trim(),
            title: item.title.trim().to_owned(),
            target_key: item.target_key.trim().to_owned(),
            prompt: item.prompt.trim().to_owned(),
        })
        .collect();
    compute_canonical_digest(&canonical)
}

/// Compares a candidate confirmation digest against an already-confirmed plan digest.
pub fn compare_confirmed_digest(
    existing_digest: &str,
    candidate_digest: &str,
) -> PlanConfirmReplayCheck {
    let left = existing_digest.trim().to_ascii_lowercase();
    let right = candidate_digest.trim().to_ascii_lowercase();
    if left.len() == 64 && left == right {
        PlanConfirmReplayCheck::IdenticalReplay
    } else {
        PlanConfirmReplayCheck::ConflictingPayload
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CanonicalConfirmDigestItem<'a> {
    id: &'a str,
    title: String,
    target_key: String,
    prompt: String,
}

fn compute_canonical_digest(items: &[CanonicalConfirmDigestItem<'_>]) -> BotContextResult<String> {
    let serialized =
        serde_json::to_string(items).map_err(|_| BotContextError::ValidationFailed {
            field: "confirmed_digest",
            detail: "failed to serialize canonical confirmation items".to_owned(),
        })?;
    Ok(compute_sha256_hex(&serialized))
}

fn validate_max_workers(max_workers: usize) -> BotContextResult<usize> {
    let ceiling = BOT_MAX_WORKERS_LIMIT as usize;
    if max_workers == 0 || max_workers > ceiling {
        return Err(BotContextError::ValidationFailed {
            field: "max_workers",
            detail: format!("max_workers must be in 1..={ceiling}"),
        });
    }
    Ok(max_workers)
}

fn build_target_map(allowed_targets: &[BotTarget]) -> BotContextResult<HashMap<&str, &BotTarget>> {
    let mut map = HashMap::with_capacity(allowed_targets.len());
    for target in allowed_targets {
        let key = target.key.trim();
        if key.is_empty() || key.len() > BOT_MAX_TARGET_KEY_BYTES {
            return Err(BotContextError::ValidationFailed {
                field: "allowed_targets",
                detail: "allowed target key is empty or exceeds byte limit".to_owned(),
            });
        }
        if target.provider.trim().is_empty() {
            return Err(BotContextError::ValidationFailed {
                field: "allowed_targets",
                detail: "allowed target provider must not be empty".to_owned(),
            });
        }
        if map.insert(key, target).is_some() {
            return Err(BotContextError::ValidationFailed {
                field: "allowed_targets",
                detail: "allowed targets contain duplicate targetKey".to_owned(),
            });
        }
    }
    Ok(map)
}

fn validate_item_fields(
    idx: usize,
    raw_title: &str,
    raw_target_key: &str,
    raw_prompt: &str,
    target_map: &HashMap<&str, &BotTarget>,
) -> BotContextResult<(String, String, String, BotTarget)> {
    let title = raw_title.trim();
    let target_key = raw_target_key.trim();
    let prompt = raw_prompt.trim();

    if title.is_empty() {
        return Err(BotContextError::ValidationFailed {
            field: "plan_item.title",
            detail: format!("plan item #{idx} title must not be empty"),
        });
    }
    if prompt.is_empty() {
        return Err(BotContextError::ValidationFailed {
            field: "plan_item.prompt",
            detail: format!("plan item #{idx} prompt must not be empty"),
        });
    }

    if raw_title.len() > BOT_MAX_PLAN_ITEM_TITLE_BYTES {
        return Err(BotContextError::ByteLimitExceeded {
            field: "plan_item.title",
            actual_bytes: raw_title.len(),
            max_bytes: BOT_MAX_PLAN_ITEM_TITLE_BYTES,
        });
    }
    if raw_prompt.len() > BOT_MAX_PLAN_ITEM_PROMPT_BYTES {
        return Err(BotContextError::ByteLimitExceeded {
            field: "plan_item.prompt",
            actual_bytes: raw_prompt.len(),
            max_bytes: BOT_MAX_PLAN_ITEM_PROMPT_BYTES,
        });
    }
    if raw_target_key.len() > BOT_MAX_TARGET_KEY_BYTES {
        return Err(BotContextError::ByteLimitExceeded {
            field: "plan_item.target_key",
            actual_bytes: raw_target_key.len(),
            max_bytes: BOT_MAX_TARGET_KEY_BYTES,
        });
    }

    ensure_no_secrets(title, "plan_item.title")?;
    ensure_no_secrets(target_key, "plan_item.target_key")?;
    ensure_no_secrets(prompt, "plan_item.prompt")?;

    let Some(target) = target_map.get(target_key) else {
        return Err(BotContextError::PlanUnauthorizedTarget {
            item_index: idx,
            target_key: sanitize_identifier_for_error(target_key),
        });
    };

    Ok((
        title.to_owned(),
        target_key.to_owned(),
        prompt.to_owned(),
        (*target).clone(),
    ))
}

/// Explicitly walks the JSON token stream to reject duplicate keys in any object
/// (including Unicode-escaped duplicates) as well as excessive nesting depth and trailing tokens.
pub(crate) fn reject_duplicate_json_keys(raw: &str) -> BotContextResult<()> {
    struct NoDupVisitor {
        depth: usize,
    }

    struct NoDupSeed {
        depth: usize,
    }

    impl<'de> DeserializeSeed<'de> for NoDupSeed {
        type Value = ();

        fn deserialize<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
            if self.depth > MAX_JSON_NESTING_DEPTH {
                return Err(de::Error::custom(DEPTH_EXCEEDED_SENTINEL));
            }
            deserializer.deserialize_any(NoDupVisitor { depth: self.depth })
        }
    }

    impl<'de> Visitor<'de> for NoDupVisitor {
        type Value = ();

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a valid JSON value without duplicate object keys")
        }

        fn visit_bool<E>(self, _: bool) -> Result<(), E> {
            Ok(())
        }

        fn visit_i64<E>(self, _: i64) -> Result<(), E> {
            Ok(())
        }

        fn visit_u64<E>(self, _: u64) -> Result<(), E> {
            Ok(())
        }

        fn visit_f64<E>(self, _: f64) -> Result<(), E> {
            Ok(())
        }

        fn visit_str<E>(self, _: &str) -> Result<(), E> {
            Ok(())
        }

        fn visit_unit<E>(self) -> Result<(), E> {
            Ok(())
        }

        fn visit_none<E>(self) -> Result<(), E> {
            Ok(())
        }

        fn visit_some<D: de::Deserializer<'de>>(self, deserializer: D) -> Result<(), D::Error> {
            deserializer.deserialize_any(self)
        }

        fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            while seq
                .next_element_seed(NoDupSeed {
                    depth: self.depth + 1,
                })?
                .is_some()
            {}
            Ok(())
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            let mut seen = HashSet::new();
            while let Some(key) = map.next_key::<String>()? {
                if !seen.insert(key) {
                    return Err(de::Error::custom(DUPLICATE_KEY_SENTINEL));
                }
                map.next_value_seed(NoDupSeed {
                    depth: self.depth + 1,
                })?;
            }
            Ok(())
        }
    }

    let mut de = serde_json::Deserializer::from_str(raw);
    match (NoDupSeed { depth: 0 }).deserialize(&mut de) {
        Ok(()) => {
            if de.end().is_err() {
                return Err(BotContextError::PlanParseFailed {
                    detail: "unexpected trailing content after JSON root object".to_owned(),
                });
            }
            Ok(())
        }
        Err(err) => {
            let msg = err.to_string();
            let detail = if msg.contains(DUPLICATE_KEY_SENTINEL) {
                format!(
                    "duplicate JSON object key detected at line {} column {}",
                    err.line(),
                    err.column()
                )
            } else if msg.contains(DEPTH_EXCEEDED_SENTINEL) {
                "plan JSON exceeds maximum nesting depth".to_owned()
            } else {
                safe_serde_error_detail(&err)
            };
            Err(BotContextError::PlanParseFailed { detail })
        }
    }
}

/// Produces a redacted diagnostic for `serde_json::Error` that never echoes raw field names
/// or string values from untrusted model output.
fn safe_serde_error_detail(err: &serde_json::Error) -> String {
    let line = err.line();
    let col = err.column();
    match err.classify() {
        serde_json::error::Category::Syntax => {
            format!("invalid JSON syntax at line {line} column {col}")
        }
        serde_json::error::Category::Eof => {
            format!("unexpected end of JSON input at line {line} column {col}")
        }
        serde_json::error::Category::Data => {
            format!(
                "plan JSON violated strict schema (unknown field, missing field, or wrong type) at line {line} column {col}"
            )
        }
        serde_json::error::Category::Io => "failed to read plan JSON payload".to_owned(),
    }
}
