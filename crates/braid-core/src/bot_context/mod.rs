//! Safe Markdown memory storage, credential scanning, bounded prompt assembly, and strict
//! plan validation for Braid Bots (WP-156, contract v1.66).
//!
//! This module is intentionally decoupled from SQLite Bot repositories (WP-155) and Agent
//! execution (WP-158/159) so every security and parsing boundary can be unit-tested offline.
//!
//! # Public Surface for Downstream Work Packages (WP-158 / WP-159)
//! - **Memory storage**: [`BotMemoryStore`], [`FileIdentity`], [`validate_canonical_bot_id`],
//!   [`compute_sha256_hex`], [`BOT_MEMORY_DIR_NAME`], [`BOT_MEMORY_FILE_NAME`],
//!   [`BOT_MAX_CANONICAL_ID_BYTES`].
//! - **Secret scanning & redaction**: [`BOT_REDACTED_SECRET_PLACEHOLDER`], [`scan_for_secrets`],
//!   [`ensure_no_secrets`], [`sanitize_secret_text`], [`sanitize_optional_secret_text`],
//!   [`SecretKind`], [`SecretFinding`].
//! - **Prompt assembly & disclosure**: [`assemble_coordinator_prompt`], [`assemble_worker_prompt`],
//!   [`preview_send_scope`], [`preview_plan_send_scope`], [`CoordinatorPromptInput`],
//!   [`WorkerPromptInput`], [`AssembledPrompt`], [`PromptDisclosureScope`], [`PromptRecipient`],
//!   [`truncate_summary`], [`truncate_error_text`], [`truncate_utf8_bytes`].
//! - **Strict plan parsing & confirmation**: [`parse_coordinator_plan`],
//!   [`parse_coordinator_plan_with_id_gen`], [`parse_confirmed_plan_input_json`],
//!   [`validate_confirmed_plan`], [`compute_confirmed_plan_digest`], [`compare_confirmed_digest`],
//!   [`ValidatedConfirmedPlan`], [`PlanConfirmReplayCheck`].
//! - **Typed errors**: [`BotContextError`], [`BotContextResult`].

pub mod error;
pub mod memory;
pub mod plan;
pub mod prompt;
pub mod secrets;

pub use error::{BotContextError, BotContextResult};
pub use memory::{
    BOT_MAX_CANONICAL_ID_BYTES, BOT_MEMORY_DIR_NAME, BOT_MEMORY_FILE_NAME, BotMemoryStore,
    FileIdentity, compute_sha256_hex, validate_canonical_bot_id,
};
pub use plan::{
    PlanConfirmReplayCheck, ValidatedConfirmedPlan, compare_confirmed_digest,
    compute_confirmed_plan_digest, parse_confirmed_plan_input_json, parse_coordinator_plan,
    parse_coordinator_plan_with_id_gen, validate_confirmed_plan,
};
pub use prompt::{
    AssembledPrompt, CoordinatorPromptInput, PromptDisclosureScope, PromptRecipient,
    WorkerPromptInput, assemble_coordinator_prompt, assemble_worker_prompt,
    preview_plan_send_scope, preview_send_scope, truncate_error_text, truncate_summary,
    truncate_utf8_bytes,
};
pub use secrets::{
    BOT_REDACTED_SECRET_PLACEHOLDER, SecretFinding, SecretKind, ensure_no_secrets,
    sanitize_optional_secret_text, sanitize_secret_text, scan_for_secrets,
};

#[cfg(test)]
mod tests {
    use super::*;
    use braid_protocol::{BOT_EMPTY_MEMORY_REVISION, BotMemorySaveInput};
    use std::fs;

    #[test]
    fn empty_string_sha256_matches_frozen_protocol_constant() {
        assert_eq!(compute_sha256_hex(""), BOT_EMPTY_MEMORY_REVISION);
    }

    #[test]
    fn pre_replace_recheck_catches_external_modification_and_cleans_temp_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = BotMemoryStore::new(dir.path());
        let bot_id = "01JBOT00000000000000000099";

        let initial = store
            .save(&BotMemorySaveInput {
                bot_id: bot_id.to_owned(),
                markdown: "initial v1\n".to_owned(),
                expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            })
            .unwrap();

        let mem_path = store.resolved_memory_path(bot_id).unwrap();
        let external_body = "external edit v2\n";
        let external_rev = compute_sha256_hex(external_body);

        let err = store
            .save_with_pre_replace_hook(
                &BotMemorySaveInput {
                    bot_id: bot_id.to_owned(),
                    markdown: "stale draft v3\n".to_owned(),
                    expected_revision: initial.revision.clone(),
                },
                Some(&|| {
                    fs::write(&mem_path, external_body).unwrap();
                }),
            )
            .unwrap_err();

        match err {
            BotContextError::MemoryConflict {
                expected_revision,
                actual_revision,
            } => {
                assert_eq!(expected_revision, initial.revision);
                assert_eq!(actual_revision, external_rev);
            }
            other => panic!("expected MemoryConflict, got {other:?}"),
        }

        // External file must remain intact and no temp file left behind.
        let reread = store.read(bot_id).unwrap();
        assert_eq!(reread.markdown, external_body);
        assert_eq!(reread.revision, external_rev);

        let entries: Vec<_> = fs::read_dir(mem_path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["MEMORY.md"]);
    }

    #[cfg(unix)]
    #[test]
    fn pre_replace_recheck_rejects_toctou_identity_swap_even_with_identical_content() {
        let dir = tempfile::tempdir().unwrap();
        let store = BotMemoryStore::new(dir.path());
        let bot_id = "01JBOT00000000000000000098";

        let initial_body = "identical content for toctou identity swap test\n";
        let initial = store
            .save(&BotMemorySaveInput {
                bot_id: bot_id.to_owned(),
                markdown: initial_body.to_owned(),
                expected_revision: BOT_EMPTY_MEMORY_REVISION.to_owned(),
            })
            .unwrap();

        let mem_path = store.resolved_memory_path(bot_id).unwrap();
        let swap_path = mem_path.parent().unwrap().join(".swap-same-bytes");

        let err = store
            .save_with_pre_replace_hook(
                &BotMemorySaveInput {
                    bot_id: bot_id.to_owned(),
                    markdown: "new draft content\n".to_owned(),
                    expected_revision: initial.revision.clone(),
                },
                Some(&|| {
                    // Replace MEMORY.md with a brand-new file (different inode) holding identical bytes.
                    fs::write(&swap_path, initial_body).unwrap();
                    fs::rename(&swap_path, &mem_path).unwrap();
                }),
            )
            .unwrap_err();

        assert!(
            matches!(err, BotContextError::InvalidMemoryPath { .. }),
            "expected InvalidMemoryPath on TOCTOU identity swap, got {err:?}"
        );

        let entries: Vec<_> = fs::read_dir(mem_path.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(entries, vec!["MEMORY.md"]);
    }
}
