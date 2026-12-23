//! Tauri command registration for the Braid IPC contract.

pub(crate) mod app;
mod approval;
mod cli_resume;
mod compare;
mod compare_verify;
mod diagnostics;
mod diff;
mod file;
mod gateway;
mod git;
mod git_draft;
mod github;
mod inventory;
mod provider;
mod question;
mod review;
mod schedules;
mod search;
mod settings;
mod side_question;
mod skin_store;
mod skins;
mod ssh;
mod task;
mod telemetry;
mod terminal;
mod usage;
mod voice;
mod workflow;
mod workspace;
mod worktree;

use tauri::{Builder, Runtime};

pub(crate) fn register<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    builder.invoke_handler(tauri::generate_handler![
        app::app_exit,
        provider::provider_list,
        provider::provider_list_external_sessions,
        provider::provider_probe,
        provider::provider_check_update,
        provider::provider_update,
        provider::provider_models,
        provider::provider_usage,
        provider::provider_commands,
        provider::provider_config_get,
        provider::provider_config_set,
        ssh::ssh_host_list,
        ssh::ssh_host_save,
        ssh::ssh_host_delete,
        ssh::ssh_host_test,
        ssh::ssh_host_reconnect,
        ssh::ssh_config_aliases,
        ssh::ssh_list_dir,
        ssh::ssh_create_dir,
        ssh::ssh_upload_attachment,
        ssh::workspace_add_remote,
        workspace::workspace_list,
        workspace::workspace_add,
        workspace::workspace_update,
        workspace::workspace_remove,
        workspace::workspace_open_external,
        workspace::attachment_read_image,
        workspace::workspace_search_files,
        workspace::workspace_refresh_git,
        git::workspace_git_branches,
        git::workspace_git_checkout,
        gateway::gateway_local_mcp_status,
        gateway::gateway_local_mcp_set_enabled,
        gateway::gateway_local_mcp_rotate_token,
        gateway::gateway_status,
        gateway::gateway_config_get,
        gateway::gateway_config_set,
        gateway::gateway_create_pairing,
        gateway::gateway_device_list,
        gateway::gateway_device_revoke,
        gateway::gateway_device_delete,
        task::task_list,
        task::task_get,
        task::task_create,
        task::task_fork,
        task::task_side_question,
        side_question::task_side_question_v2,
        task::task_handoff_preview,
        task::task_handoff,
        task::task_edit_and_resend,
        task::task_import_external_session,
        task::task_sync_external,
        task::task_open_file,
        task::task_events,
        task::task_events_tail,
        search::task_search,
        task::task_prompt,
        task::task_steering_turn,
        task::task_steer,
        task::task_cancel,
        task::task_set_model,
        task::task_set_mode,
        task::task_set_effort,
        task::task_update,
        task::task_delete,
        task::task_retry,
        approval::approval_respond,
        approval::approval_list_pending,
        question::question_list_pending,
        question::question_respond,
        git::git_status,
        git_draft::git_draft_generate,
        diff::diff_task,
        diff::diff_turn,
        diff::diff_file,
        file::file_read,
        file::file_read_external,
        file::file_revert,
        worktree::worktree_merge,
        worktree::worktree_discard,
        worktree::worktree_commit,
        worktree::worktree_prune,
        settings::settings_get,
        settings::settings_env_overrides,
        settings::settings_set,
        diagnostics::diagnostics_raw_log,
        diagnostics::diagnostics_paths,
        diagnostics::diagnostics_open_dir,
        diagnostics::diagnostics_export,
        terminal::terminal_open,
        terminal::terminal_write,
        terminal::terminal_resize,
        terminal::terminal_close,
        schedules::schedule_list,
        schedules::schedule_create,
        schedules::schedule_update,
        schedules::schedule_delete,
        schedules::schedule_run_now,
        schedules::schedule_runs,
        compare::compare_list,
        compare::compare_get,
        compare::compare_create,
        compare::compare_adopt,
        compare::compare_discard,
        compare::compare_delete,
        provider::custom_acp_provider_list,
        provider::custom_acp_provider_save,
        provider::custom_acp_provider_delete,
        usage::usage_analytics,
        usage::usage_subscription_list,
        usage::usage_subscription_save,
        usage::usage_subscription_delete,
        usage::usage_cycle_list,
        usage::usage_cycle_save,
        usage::usage_cycle_delete,
        usage::usage_cycle_estimate_tokens,
        usage::usage_cycle_observed_quota,
        worktree::workspace_project_config,
        worktree::workspace_run_script,
        github::task_github_status,
        github::task_github_check_log,
        github::task_git_push,
        github::task_github_create_pr,
        voice::voice_config_get,
        voice::voice_config_set,
        voice::voice_probe,
        voice::voice_transcribe,
        review::task_start_independent_review,
        cli_resume::task_cli_resume_info,
        cli_resume::task_detach_for_cli,
        cli_resume::task_open_in_external_terminal,
        inventory::provider_inventory,
        compare_verify::compare_verification_summary,
        compare_verify::compare_run_verification,
        workflow::workflow_list,
        workflow::workflow_create,
        workflow::workflow_advance,
        workflow::workflow_delete,
        workflow::workflow_template_list,
        workflow::workflow_template_save,
        workflow::workflow_template_delete,
        workflow::workflow_template_export,
        workflow::workflow_template_import,
        workflow::workflow_run_stage_check,
        telemetry::agent_quality_report,
        skins::skin_list,
        skins::skin_get,
        skins::skin_settings_get,
        skins::skin_settings_set,
        skins::skin_install_from_path,
        skins::skin_install_from_json,
        skins::skin_save_custom,
        skins::skin_export,
        skins::skin_delete,
        skins::skin_read_asset,
        skins::skin_open_dir,
        skin_store::skin_registry_list_sources,
        skin_store::skin_registry_save_sources,
        skin_store::skin_registry_fetch,
        skin_store::skin_registry_install,
    ])
}
