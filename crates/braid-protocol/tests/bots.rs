use std::collections::{BTreeSet, HashSet};

use braid_protocol::{
    BOT_DEFAULT_DAILY_STEPS, BOT_DEFAULT_MAX_PARALLEL, BOT_DEFAULT_MAX_WORKERS,
    BOT_DEFAULT_TIMEOUT_MINUTES, BOT_EMPTY_MEMORY_REVISION, BOT_MAX_ERROR_BYTES,
    BOT_MAX_GOAL_BYTES, BOT_MAX_MEMORY_BYTES, BOT_MAX_NAME_BYTES, BOT_MAX_PARALLEL_LIMIT,
    BOT_MAX_PLAN_ITEM_PROMPT_BYTES, BOT_MAX_PLAN_ITEM_TITLE_BYTES, BOT_MAX_PLAN_JSON_BYTES,
    BOT_MAX_PURPOSE_BYTES, BOT_MAX_REQUEST_ID_BYTES, BOT_MAX_RULES_BYTES, BOT_MAX_SUMMARY_BYTES,
    BOT_MAX_TARGET_KEY_BYTES, BOT_MAX_WORKERS_LIMIT, BOT_PLAN_SCHEMA_VERSION,
    BOT_RUN_LIST_DEFAULT_LIMIT, BOT_RUN_LIST_MAX_LIMIT, BotAuditAction, BotAuditEntry, BotAvatar,
    BotDailyQuotaUsage, BotExecutionOutcome, BotLimits, BotMemory, BotMemorySaveInput,
    BotPendingAction, BotPendingKind, BotPlanConfirmInput, BotPlanDraft, BotProfile, BotReasonCode,
    BotReconcileAction, BotResult, BotRun, BotRunAcceptInput, BotRunCursor, BotRunMode, BotRunPage,
    BotRunReconcileInput, BotRunStartInput, BotRunStatus, BotRunSummary, BotSaveInput,
    BotStepStatus, BotStopItem, BotStopOutcome, BotStopReport, BotSummary, BotTarget,
    BotUsageCompleteness, BotUsageSummary, BotVerificationStatus, DiffStats, Effort,
};
use serde::Deserialize;
use serde::de::DeserializeSeed;
use serde_json::{Value, json};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvalidPlanCatalog {
    allowed_target_keys: Vec<String>,
    max_workers: usize,
    draft_cases: Vec<InvalidDraftCase>,
    confirm_cases: Vec<InvalidConfirmCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvalidDraftCase {
    id: String,
    category: String,
    expected_reason: BotReasonCode,
    raw: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InvalidConfirmCase {
    id: String,
    category: String,
    expected_reason: BotReasonCode,
    existing_item_ids: Vec<String>,
    raw: String,
}

/// Minimal strict duplicate-key checker for contract test verification.
fn has_duplicate_json_keys(raw: &str) -> bool {
    struct NoDupVisitor;
    impl<'de> serde::de::Visitor<'de> for NoDupVisitor {
        type Value = ();

        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("any JSON value without duplicate object keys")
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
        fn visit_some<D: serde::Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
            d.deserialize_any(NoDupVisitor)
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
            while seq.next_element_seed(NoDupSeed)?.is_some() {}
            Ok(())
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<(), A::Error> {
            let mut seen = BTreeSet::new();
            while let Some(key) = map.next_key::<String>()? {
                if !seen.insert(key) {
                    return Err(serde::de::Error::custom("duplicate key"));
                }
                map.next_value_seed(NoDupSeed)?;
            }
            Ok(())
        }
    }

    struct NoDupSeed;
    impl<'de> serde::de::DeserializeSeed<'de> for NoDupSeed {
        type Value = ();
        fn deserialize<D: serde::Deserializer<'de>>(self, d: D) -> Result<(), D::Error> {
            d.deserialize_any(NoDupVisitor)
        }
    }

    let mut de = serde_json::Deserializer::from_str(raw);
    match NoDupSeed.deserialize(&mut de) {
        Ok(()) => de.end().is_err(),
        Err(err) => err.to_string().contains("duplicate key"),
    }
}

#[test]
fn frozen_bot_constants_match_v1_66_spec() {
    assert_eq!(BOT_PLAN_SCHEMA_VERSION, 1);
    assert_eq!(
        BOT_EMPTY_MEMORY_REVISION,
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    assert_eq!(BOT_DEFAULT_MAX_WORKERS, 3);
    assert_eq!(BOT_MAX_WORKERS_LIMIT, 4);
    assert_eq!(BOT_DEFAULT_MAX_PARALLEL, 2);
    assert_eq!(BOT_MAX_PARALLEL_LIMIT, 4);
    assert_eq!(BOT_DEFAULT_TIMEOUT_MINUTES, 30);
    assert_eq!(BOT_DEFAULT_DAILY_STEPS, 20);
    assert_eq!(BOT_MAX_MEMORY_BYTES, 16 * 1024);
    assert_eq!(BOT_MAX_PLAN_JSON_BYTES, 32 * 1024);
    assert_eq!(BOT_MAX_PLAN_ITEM_PROMPT_BYTES, 4 * 1024);
    assert_eq!(BOT_MAX_GOAL_BYTES, 8 * 1024);
    assert_eq!(BOT_MAX_SUMMARY_BYTES, 2 * 1024);
    assert_eq!(BOT_MAX_NAME_BYTES, 128);
    assert_eq!(BOT_MAX_PURPOSE_BYTES, 2 * 1024);
    assert_eq!(BOT_MAX_RULES_BYTES, 8 * 1024);
    assert_eq!(BOT_MAX_TARGET_KEY_BYTES, 64);
    assert_eq!(BOT_MAX_PLAN_ITEM_TITLE_BYTES, 256);
    assert_eq!(BOT_MAX_REQUEST_ID_BYTES, 128);
    assert_eq!(BOT_MAX_ERROR_BYTES, 2 * 1024);
    assert_eq!(BOT_RUN_LIST_DEFAULT_LIMIT, 20);
    assert_eq!(BOT_RUN_LIST_MAX_LIMIT, 100);
}

#[test]
fn bot_limits_and_state_machine_helpers_enforce_invariants() {
    let defaults = BotLimits::default();
    assert_eq!(defaults.max_workers, 3);
    assert_eq!(defaults.max_parallel, 2);
    assert_eq!(defaults.timeout_minutes, 30);
    assert_eq!(defaults.daily_steps, 20);
    assert_eq!(defaults.daily_tokens, None);
    assert!(defaults.validate().is_ok());

    // Parallel cannot exceed max_workers.
    let bad_parallel = BotLimits {
        max_workers: 2,
        max_parallel: 3,
        ..BotLimits::default()
    };
    assert_eq!(
        bad_parallel.validate(),
        Err(BotReasonCode::ValidationFailed)
    );

    // Max workers cannot exceed hard ceiling 4 or be 0.
    assert!(
        BotLimits {
            max_workers: 0,
            max_parallel: 1,
            ..BotLimits::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        BotLimits {
            max_workers: 5,
            max_parallel: 2,
            ..BotLimits::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        BotLimits {
            daily_tokens: Some(0),
            ..BotLimits::default()
        }
        .validate()
        .is_err()
    );
    assert!(
        BotLimits {
            max_workers: 4,
            max_parallel: 4,
            daily_tokens: Some(1),
            ..BotLimits::default()
        }
        .validate()
        .is_ok()
    );

    // Slot-occupying vs released states match design §4.
    let slot_occupying = [
        BotRunStatus::Planning,
        BotRunStatus::AwaitingPlan,
        BotRunStatus::Executing,
        BotRunStatus::Cancelling,
        BotRunStatus::Reconciling,
    ];
    for status in slot_occupying {
        assert!(status.occupies_slot(), "{status:?} must occupy slot");
        assert!(!status.has_released_slot());
        assert!(!status.is_terminal());
        assert!(!status.can_accept());
        assert_eq!(status.can_reconcile(), status == BotRunStatus::Reconciling);
    }

    let slot_released = [
        BotRunStatus::Review,
        BotRunStatus::Accepted,
        BotRunStatus::Partial,
        BotRunStatus::Failed,
        BotRunStatus::Cancelled,
        BotRunStatus::Interrupted,
    ];
    for status in slot_released {
        assert!(!status.occupies_slot(), "{status:?} must release slot");
        assert!(status.has_released_slot());
        assert_eq!(status.can_accept(), status == BotRunStatus::Review);
        assert!(!status.can_reconcile());
    }

    assert!(BotStepStatus::WaitingApproval.is_active());
    assert!(BotStepStatus::WaitingQuestion.is_active());
    assert!(BotStepStatus::Reconciling.is_active());
    assert!(BotStepStatus::Completed.is_terminal());
    assert!(BotStepStatus::Incomplete.is_terminal());
    assert!(BotStepStatus::Blocked.is_terminal());
    assert!(BotStepStatus::Interrupted.is_terminal());

    assert_eq!(BotRunPage::clamp_limit(None), 20);
    assert_eq!(BotRunPage::clamp_limit(Some(0)), 1);
    assert_eq!(BotRunPage::clamp_limit(Some(50)), 50);
    assert_eq!(BotRunPage::clamp_limit(Some(500)), 100);
}

#[test]
fn profile_and_valid_plan_fixtures_round_trip() {
    let profile_wire: Value = serde_json::from_str(include_str!(
        "../../../fixtures/bots/profiles/handoff-inspector.json"
    ))
    .expect("valid profile fixture JSON");
    let profile: BotProfile =
        serde_json::from_value(profile_wire.clone()).expect("deserializes as BotProfile");
    assert_eq!(profile.avatar, BotAvatar::ClipboardCheck);
    assert_eq!(profile.limits.validate(), Ok(()));
    assert_eq!(serde_json::to_value(&profile).unwrap(), profile_wire);

    for (name, raw) in [
        (
            "valid-two-items.json",
            include_str!("../../../fixtures/bots/plans/valid-two-items.json"),
        ),
        (
            "valid-single-item-cjk.json",
            include_str!("../../../fixtures/bots/plans/valid-single-item-cjk.json"),
        ),
    ] {
        assert!(!has_duplicate_json_keys(raw), "{name} has duplicate keys");
        assert!(raw.len() <= BOT_MAX_PLAN_JSON_BYTES);
        let wire: Value = serde_json::from_str(raw).expect("valid plan JSON");
        let draft: BotPlanDraft =
            serde_json::from_value(wire.clone()).expect("deserializes as BotPlanDraft");
        assert_eq!(draft.version, BOT_PLAN_SCHEMA_VERSION);
        assert!(!draft.items.is_empty());
        assert!(draft.items.len() <= BOT_MAX_WORKERS_LIMIT as usize);
        for item in &draft.items {
            assert!(!item.title.trim().is_empty());
            assert!(item.title.len() <= BOT_MAX_PLAN_ITEM_TITLE_BYTES);
            assert!(!item.prompt.trim().is_empty());
            assert!(item.prompt.len() <= BOT_MAX_PLAN_ITEM_PROMPT_BYTES);
        }
        assert_eq!(serde_json::to_value(&draft).unwrap(), wire);
    }
}

#[test]
fn all_bot_run_fixtures_round_trip_and_respect_verification_contract() {
    let run_fixtures: [(&str, &str, BotRunStatus); 9] = [
        (
            "direct-answer.json",
            include_str!("../../../fixtures/bots/runs/direct-answer.json"),
            BotRunStatus::Review,
        ),
        (
            "plan-awaiting.json",
            include_str!("../../../fixtures/bots/runs/plan-awaiting.json"),
            BotRunStatus::AwaitingPlan,
        ),
        (
            "plan-confirmed-executing.json",
            include_str!("../../../fixtures/bots/runs/plan-confirmed-executing.json"),
            BotRunStatus::Executing,
        ),
        (
            "awaiting-approval-and-question.json",
            include_str!("../../../fixtures/bots/runs/awaiting-approval-and-question.json"),
            BotRunStatus::Executing,
        ),
        (
            "partial-failure.json",
            include_str!("../../../fixtures/bots/runs/partial-failure.json"),
            BotRunStatus::Partial,
        ),
        (
            "budget-blocked.json",
            include_str!("../../../fixtures/bots/runs/budget-blocked.json"),
            BotRunStatus::Partial,
        ),
        (
            "cancelled.json",
            include_str!("../../../fixtures/bots/runs/cancelled.json"),
            BotRunStatus::Cancelled,
        ),
        (
            "reconciling.json",
            include_str!("../../../fixtures/bots/runs/reconciling.json"),
            BotRunStatus::Reconciling,
        ),
        (
            "interrupted.json",
            include_str!("../../../fixtures/bots/runs/interrupted.json"),
            BotRunStatus::Interrupted,
        ),
    ];

    for (name, raw, expected_status) in run_fixtures {
        let wire: Value = serde_json::from_str(raw).expect("valid run fixture JSON");
        let run: BotRun = serde_json::from_value(wire.clone())
            .unwrap_or_else(|e| panic!("fixture {name} failed to deserialize: {e}"));
        assert_eq!(run.status, expected_status, "fixture {name} status");
        assert_eq!(
            serde_json::to_value(&run).unwrap(),
            wire,
            "fixture {name} round-trip mismatch"
        );
        if name == "plan-awaiting.json" {
            // Zero workers exist prior to explicit user confirmation.
            assert_eq!(run.steps.len(), 1);
            assert!(run.plan.as_ref().unwrap().confirmed_at.is_none());
        }
        if let Some(result) = &run.result {
            assert_eq!(
                result.verification_status,
                BotVerificationStatus::Unverified,
                "fixture {name} must stay unverified without real check evidence"
            );
            assert!(!result.has_verification_evidence);
            assert!(run.accepted_at.is_none());
        }
    }
}

#[test]
fn invalid_plan_and_confirm_fixtures_are_rejected_by_contract_rules() {
    let catalog: InvalidPlanCatalog = serde_json::from_str(include_str!(
        "../../../fixtures/bots/plans/invalid-cases.json"
    ))
    .expect("valid invalid-cases catalog");
    assert_eq!(catalog.draft_cases.len(), 19);
    assert_eq!(catalog.confirm_cases.len(), 5);

    let allowed: HashSet<&str> = catalog
        .allowed_target_keys
        .iter()
        .map(String::as_str)
        .collect();

    for case in &catalog.draft_cases {
        let rejected_reason =
            validate_draft_like_contract(&case.raw, &allowed, catalog.max_workers);
        assert_eq!(
            rejected_reason,
            Err(case.expected_reason),
            "draft case '{}' ({}) expected {:?}",
            case.id,
            case.category,
            case.expected_reason
        );
    }

    for case in &catalog.confirm_cases {
        let existing: HashSet<&str> = case.existing_item_ids.iter().map(String::as_str).collect();
        let rejected_reason =
            validate_confirm_like_contract(&case.raw, &allowed, &existing, catalog.max_workers);
        assert_eq!(
            rejected_reason,
            Err(case.expected_reason),
            "confirm case '{}' ({}) expected {:?}",
            case.id,
            case.category,
            case.expected_reason
        );
    }
}

fn validate_draft_like_contract(
    raw: &str,
    allowed: &HashSet<&str>,
    max_workers: usize,
) -> Result<BotPlanDraft, BotReasonCode> {
    if raw.len() > BOT_MAX_PLAN_JSON_BYTES {
        return Err(BotReasonCode::ByteLimitExceeded);
    }
    if has_duplicate_json_keys(raw) {
        return Err(BotReasonCode::PlanParseFailed);
    }
    let draft: BotPlanDraft =
        serde_json::from_str(raw).map_err(|_| BotReasonCode::PlanParseFailed)?;
    if draft.version != BOT_PLAN_SCHEMA_VERSION {
        return Err(BotReasonCode::PlanParseFailed);
    }
    if draft.items.is_empty() {
        return Err(BotReasonCode::PlanEmpty);
    }
    if draft.items.len() > max_workers || draft.items.len() > BOT_MAX_WORKERS_LIMIT as usize {
        return Err(BotReasonCode::PlanLimitExceeded);
    }
    for item in &draft.items {
        if item.title.trim().is_empty() || item.prompt.trim().is_empty() {
            return Err(BotReasonCode::ValidationFailed);
        }
        if item.title.len() > BOT_MAX_PLAN_ITEM_TITLE_BYTES
            || item.prompt.len() > BOT_MAX_PLAN_ITEM_PROMPT_BYTES
        {
            return Err(BotReasonCode::ByteLimitExceeded);
        }
        if !allowed.contains(item.target_key.as_str()) {
            return Err(BotReasonCode::PlanUnauthorizedTarget);
        }
    }
    Ok(draft)
}

fn validate_confirm_like_contract(
    raw: &str,
    allowed: &HashSet<&str>,
    existing_ids: &HashSet<&str>,
    max_workers: usize,
) -> Result<BotPlanConfirmInput, BotReasonCode> {
    let input: BotPlanConfirmInput =
        serde_json::from_str(raw).map_err(|_| BotReasonCode::PlanParseFailed)?;
    if input.items.is_empty() {
        return Err(BotReasonCode::PlanEmpty);
    }
    if input.items.len() > max_workers {
        return Err(BotReasonCode::PlanLimitExceeded);
    }
    let mut seen = HashSet::new();
    for item in &input.items {
        if !seen.insert(item.id.as_str()) {
            return Err(BotReasonCode::PlanDuplicateItemId);
        }
        if !existing_ids.contains(item.id.as_str()) {
            return Err(BotReasonCode::PlanUnknownItemId);
        }
        if !allowed.contains(item.target_key.as_str()) {
            return Err(BotReasonCode::PlanUnauthorizedTarget);
        }
    }
    Ok(input)
}

#[test]
fn ipc_dtos_and_summary_never_embed_memory_body() {
    let summary = BotSummary {
        id: "bot-1".into(),
        revision: 3,
        name: "交接检查员".into(),
        avatar: BotAvatar::ClipboardCheck,
        purpose: "核对交接证据".into(),
        workspace_id: "ws-braid".into(),
        workspace_name: Some("Braid".into()),
        ssh_host_id: None,
        workspace_missing: false,
        coordinator_provider: "agy".into(),
        worker_count: 2,
        enabled: true,
        archived: false,
        memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
        current_run: Some(BotRunSummary {
            id: "run-1".into(),
            bot_id: "bot-1".into(),
            request_id: "req-1".into(),
            revision: 2,
            mode: BotRunMode::Plan,
            goal_preview: "核对 WP-152 交接".into(),
            status: BotRunStatus::AwaitingPlan,
            outcome: None,
            reason_code: None,
            step_count: 1,
            completed_step_count: 1,
            pending_count: 1,
            pending_kind: Some(BotPendingKind::PlanConfirm),
            task_ids: vec!["task-1".into()],
            active_task_ids: vec![],
            verification_status: BotVerificationStatus::Unverified,
            accepted_at: None,
            created_at: 1_796_364_000_000,
            updated_at: 1_796_364_010_000,
        }),
        pending_kind: Some(BotPendingKind::PlanConfirm),
        pending_count: 1,
        pending_actions: vec![BotPendingAction {
            kind: BotPendingKind::PlanConfirm,
            bot_id: "bot-1".into(),
            run_id: "run-1".into(),
            step_id: None,
            task_id: None,
            turn_id: None,
            request_id: None,
            created_at: 1_796_364_010_000,
        }],
        active_task_ids: vec![],
        daily_usage: BotDailyQuotaUsage {
            utc_day: "2026-12-29".into(),
            resets_at: 1_796_428_800_000,
            steps_used: 1,
            steps_limit: 20,
            tokens_used: 1_830,
            tokens_limit: Some(500_000),
            token_completeness: BotUsageCompleteness::Complete,
        },
        created_at: 1_796_364_000_000,
        updated_at: 1_796_364_010_000,
    };
    let summary_json = serde_json::to_value(&summary).unwrap();
    assert!(summary_json.get("markdown").is_none());
    assert!(summary_json.get("rules").is_none());
    assert_eq!(summary_json["memoryRevision"], BOT_EMPTY_MEMORY_REVISION);
    assert_eq!(summary_json["pendingKind"], "planConfirm");
    assert_eq!(summary_json["dailyUsage"]["tokenCompleteness"], "complete");
    assert_eq!(
        serde_json::from_value::<BotSummary>(summary_json).unwrap(),
        summary
    );

    let save = BotSaveInput {
        id: None,
        expected_revision: None,
        name: "交接检查员".into(),
        avatar: BotAvatar::Shield,
        purpose: "核对交接".into(),
        rules: "不改 STATUS".into(),
        workspace_id: "ws-braid".into(),
        coordinator: BotTarget {
            key: "coordinator".into(),
            label: None,
            provider: "agy".into(),
            model: Some("gemini-4-neon".into()),
            effort: Some(Effort::High),
        },
        workers: vec![],
        limits: BotLimits::default(),
        enabled: true,
        archived: false,
    };
    let save_wire = serde_json::to_value(&save).unwrap();
    assert_eq!(
        serde_json::from_value::<BotSaveInput>(save_wire).unwrap(),
        save
    );

    let memory = BotMemory {
        bot_id: "bot-1".into(),
        markdown: "交接必须逐条给证据。\n".into(),
        revision: "abc123".into(),
        byte_len: 31,
        updated_at: Some(1_796_364_005_000),
    };
    let mem_wire = serde_json::to_value(&memory).unwrap();
    assert_eq!(
        serde_json::from_value::<BotMemory>(mem_wire).unwrap(),
        memory
    );

    let mem_save = BotMemorySaveInput {
        bot_id: "bot-1".into(),
        markdown: String::new(),
        expected_revision: "abc123".into(),
    };
    assert_eq!(
        serde_json::from_value::<BotMemorySaveInput>(serde_json::to_value(&mem_save).unwrap())
            .unwrap(),
        mem_save
    );

    let start = BotRunStartInput {
        bot_id: "bot-1".into(),
        request_id: "req-1".into(),
        mode: BotRunMode::Answer,
        goal: "核对 WP-152".into(),
        expected_profile_revision: 3,
        expected_memory_revision: BOT_EMPTY_MEMORY_REVISION.into(),
    };
    assert_eq!(
        serde_json::from_value::<BotRunStartInput>(serde_json::to_value(&start).unwrap()).unwrap(),
        start
    );

    let accept = BotRunAcceptInput {
        run_id: "run-1".into(),
        expected_revision: 2,
    };
    assert_eq!(
        serde_json::from_value::<BotRunAcceptInput>(serde_json::to_value(&accept).unwrap())
            .unwrap(),
        accept
    );

    let page = BotRunPage {
        items: vec![summary.current_run.clone().unwrap()],
        next_cursor: Some(BotRunCursor {
            created_at: 1_796_364_000_000,
            id: "run-1".into(),
        }),
        has_more: true,
    };
    let page_wire = serde_json::to_value(&page).unwrap();
    assert_eq!(page_wire["nextCursor"]["createdAt"], 1_796_364_000_000i64);
    assert_eq!(
        serde_json::from_value::<BotRunPage>(page_wire).unwrap(),
        page
    );

    let stop_report = BotStopReport {
        requested_at: 1_796_364_099_000,
        items: vec![BotStopItem {
            bot_id: "bot-1".into(),
            bot_name: "交接检查员".into(),
            run_id: "run-1".into(),
            outcome: BotStopOutcome::Unverified,
            status: BotRunStatus::Reconciling,
            reason_code: Some(BotReasonCode::StopUnverified),
            message: Some("待核实远端进程".into()),
            affected_task_ids: vec!["task-1".into()],
        }],
        requested_count: 0,
        unverified_count: 1,
    };
    assert_eq!(
        serde_json::from_value::<BotStopReport>(serde_json::to_value(&stop_report).unwrap())
            .unwrap(),
        stop_report
    );

    let audit = BotAuditEntry {
        id: "aud-1".into(),
        bot_id: "bot-1".into(),
        run_id: Some("run-1".into()),
        step_id: None,
        action: BotAuditAction::PlanRejected,
        revision: Some(2),
        reason_code: Some(BotReasonCode::PlanParseFailed),
        created_at: 1_796_364_020_000,
    };
    let audit_wire = serde_json::to_value(&audit).unwrap();
    assert_eq!(audit_wire["action"], "planRejected");
    assert_eq!(audit_wire["reasonCode"], "planParseFailed");
    assert_eq!(
        serde_json::from_value::<BotAuditEntry>(audit_wire).unwrap(),
        audit
    );

    // Default verificationStatus / hasVerificationEvidence when omitted on minimal BotResult JSON.
    let minimal_result: BotResult = serde_json::from_value(json!({
        "outcome": "succeeded",
        "usage": {
            "inputTokens": 100,
            "outputTokens": 50,
            "totalTokens": 150,
            "completeness": "complete",
            "measuredSteps": 1,
            "unmeasuredSteps": 0
        },
        "generatedAt": 1796364050000i64
    }))
    .unwrap();
    assert_eq!(minimal_result.outcome, BotExecutionOutcome::Succeeded);
    assert_eq!(
        minimal_result.verification_status,
        BotVerificationStatus::Unverified
    );
    assert!(!minimal_result.has_verification_evidence);
    assert_eq!(
        minimal_result.diff_stats,
        DiffStats {
            files: 0,
            additions: 0,
            deletions: 0
        }
    );
    assert_eq!(
        minimal_result.usage,
        BotUsageSummary {
            input_tokens: 100,
            output_tokens: 50,
            total_tokens: 150,
            completeness: BotUsageCompleteness::Complete,
            measured_steps: 1,
            unmeasured_steps: 0,
        }
    );
}

#[test]
fn bot_run_reconcile_v1_67_dtos_round_trip() {
    assert_eq!(
        serde_json::to_value(BotReconcileAction::Reprobe).unwrap(),
        json!("reprobe")
    );
    assert_eq!(
        serde_json::to_value(BotReconcileAction::ConfirmStopped).unwrap(),
        json!("confirmStopped")
    );
    assert_eq!(
        serde_json::from_value::<BotReconcileAction>(json!("reprobe")).unwrap(),
        BotReconcileAction::Reprobe
    );
    assert_eq!(
        serde_json::from_value::<BotReconcileAction>(json!("confirmStopped")).unwrap(),
        BotReconcileAction::ConfirmStopped
    );
    assert!(serde_json::from_value::<BotReconcileAction>(json!("forceKill")).is_err());

    for (action, wire_action) in [
        (BotReconcileAction::Reprobe, "reprobe"),
        (BotReconcileAction::ConfirmStopped, "confirmStopped"),
    ] {
        let input = BotRunReconcileInput {
            run_id: "01JRUN00000000000000000008".into(),
            expected_revision: 4,
            action,
        };
        let wire = serde_json::to_value(&input).unwrap();
        assert_eq!(
            wire,
            json!({
                "runId": "01JRUN00000000000000000008",
                "expectedRevision": 4,
                "action": wire_action,
            })
        );
        assert_eq!(
            serde_json::from_value::<BotRunReconcileInput>(wire).unwrap(),
            input
        );
    }
}
