import { Channel, invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { BraidApi, Unsubscribe } from "./types";

function subscribe<T>(
  event: string,
  callback: (payload: T) => void,
): Unsubscribe {
  let active = true;
  let unlisten: UnlistenFn | undefined;

  function stopListening(stop: UnlistenFn) {
    void Promise.resolve()
      .then(stop)
      .catch((error) =>
        console.error(`Could not unsubscribe from ${event}`, error),
      );
  }

  void listen<T>(event, ({ payload }) => {
    if (active) callback(payload);
  }).then(
    (stop) => {
      if (active) {
        unlisten = stop;
      } else {
        stopListening(stop);
      }
    },
    (error) => {
      if (active) console.error(`Could not subscribe to ${event}`, error);
    },
  );

  return () => {
    if (!active) return;
    active = false;
    if (unlisten) stopListening(unlisten);
  };
}

/** Desktop IPC client. */
export const tauriApi: BraidApi = {
  providerList: () => invoke("provider_list"),
  providerListExternalSessions: (providerId, workspaceId) =>
    invoke("provider_list_external_sessions", {
      providerId: providerId ?? null,
      workspaceId: workspaceId ?? null,
    }),
  providerProbe: (providerId) => invoke("provider_probe", { providerId }),
  providerCheckUpdate: (providerId) =>
    invoke("provider_check_update", { providerId }),
  providerUpdate: (providerId) => invoke("provider_update", { providerId }),
  providerAuthInfo: (providerId) =>
    invoke("provider_auth_info", { providerId }),
  providerAuthLoginStart: (providerId, options, onEvent) =>
    invoke("provider_auth_login_start", {
      providerId,
      method: options.method ?? "default",
      target: options.target ?? null,
      cols: options.cols ?? 96,
      rows: options.rows ?? 24,
      onEvent: new Channel(onEvent),
    }),
  providerAuthLoginCancel: (sessionId) =>
    invoke("provider_auth_login_cancel", { sessionId }),
  providerAuthLogout: (providerId, target) =>
    invoke("provider_auth_logout", {
      providerId,
      target: target ?? null,
    }),
  providerAuthOpenExternalTerminal: (providerId, target) =>
    invoke("provider_auth_open_external_terminal", {
      providerId,
      target: target ?? null,
    }),
  providerModels: (providerId, refresh) =>
    invoke("provider_models", { providerId, refresh }),
  providerUsage: (providerId) => invoke("provider_usage", { providerId }),
  providerCommands: (providerId, workspaceId) =>
    invoke("provider_commands", {
      providerId,
      workspaceId: workspaceId ?? null,
    }),
  providerInventory: (providerId, workspaceId) =>
    invoke("provider_inventory", {
      providerId,
      workspaceId: workspaceId ?? null,
    }),
  providerConfigGet: (providerId) =>
    invoke("provider_config_get", { providerId }),
  providerConfigSet: (providerId, config) =>
    invoke("provider_config_set", { providerId, config }),
  providerEndpointSecretSet: (providerId, endpointId, secret) =>
    invoke("provider_endpoint_secret_set", { providerId, endpointId, secret }),
  providerEndpointSecretDelete: (providerId, endpointId) =>
    invoke("provider_endpoint_secret_delete", { providerId, endpointId }),
  providerEndpointSecretStatus: (providerId, endpointIds) =>
    invoke("provider_endpoint_secret_status", {
      providerId,
      endpointIds: endpointIds ?? null,
    }),
  providerEndpointTest: (request) =>
    invoke("provider_endpoint_test", { request }),

  sshHostList: () => invoke("ssh_host_list"),
  sshHostSave: (host) => invoke("ssh_host_save", { host }),
  sshHostDelete: (hostId) => invoke("ssh_host_delete", { hostId }),
  sshHostTest: (host) => invoke("ssh_host_test", { host }),
  sshHostReconnect: (hostId) => invoke("ssh_host_reconnect", { hostId }),
  sshConfigAliases: () => invoke("ssh_config_aliases"),
  sshListDir: (sshHostId, remotePath) =>
    invoke("ssh_list_dir", { sshHostId, remotePath }),
  sshCreateDir: (sshHostId, remotePath) =>
    invoke("ssh_create_dir", { sshHostId, remotePath }),
  sshUploadAttachment: (sshHostId, localPath) =>
    invoke("ssh_upload_attachment", { sshHostId, localPath }),
  workspaceAddRemote: (sshHostId, remotePath, name) =>
    invoke("workspace_add_remote", { sshHostId, remotePath, name }),

  workspaceList: () => invoke("workspace_list"),
  workspaceAdd: (path) => invoke("workspace_add", { path }),
  workspaceUpdate: (workspaceId, patch) =>
    invoke("workspace_update", { workspaceId, patch }),
  workspaceRemove: (workspaceId) => invoke("workspace_remove", { workspaceId }),
  workspaceOpenExternal: (workspaceId, target) =>
    invoke("workspace_open_external", { workspaceId, target }),
  workspaceSearchFiles: (workspaceId, query, limit) =>
    invoke("workspace_search_files", { workspaceId, query, limit }),
  workspaceGitBranches: (workspaceId) =>
    invoke("workspace_git_branches", { workspaceId }),
  workspaceGitCheckout: (workspaceId, branch, create) =>
    invoke("workspace_git_checkout", { workspaceId, branch, create }),
  workspaceRefreshGit: (workspaceId) =>
    invoke("workspace_refresh_git", { workspaceId }),

  gatewayLocalMcpStatus: () => invoke("gateway_local_mcp_status"),
  gatewayLocalMcpSetEnabled: (enabled) =>
    invoke("gateway_local_mcp_set_enabled", { enabled }),
  gatewayLocalMcpRotateToken: () => invoke("gateway_local_mcp_rotate_token"),
  gatewayStatus: () => invoke("gateway_status"),
  gatewayConfigGet: () => invoke("gateway_config_get"),
  gatewayConfigSet: (config) => invoke("gateway_config_set", { config }),
  gatewayCreatePairing: (ttlSecs, publicUrlOverride) =>
    invoke("gateway_create_pairing", {
      ttlSecs: ttlSecs ?? null,
      publicUrlOverride: publicUrlOverride ?? null,
    }),
  gatewayDeviceList: () => invoke("gateway_device_list"),
  gatewayDeviceRevoke: (deviceId) =>
    invoke("gateway_device_revoke", { deviceId: deviceId ?? null }),
  gatewayDeviceDelete: (deviceId) =>
    invoke("gateway_device_delete", { deviceId: deviceId ?? null }),

  taskList: (filter) => invoke("task_list", { filter }),
  taskSearch: (query, workspaceId, limit) =>
    invoke("task_search", { query, workspaceId, limit }),
  taskGet: (taskId) => invoke("task_get", { taskId }),
  taskCreate: (input) => invoke("task_create", { input }),
  taskImportExternalSession: (input) =>
    invoke("task_import_external_session", { input }),
  taskSyncExternal: (taskId) => invoke("task_sync_external", { taskId }),
  taskOpenFile: (taskId, path, target, allowExternal) =>
    invoke("task_open_file", {
      taskId,
      path,
      target,
      allowExternal: allowExternal ?? false,
    }),
  attachmentReadImage: (path) => invoke("attachment_read_image", { path }),
  taskFork: (taskId, upToSeq) => invoke("task_fork", { taskId, upToSeq }),
  taskSideQuestion: (taskId, question) =>
    invoke("task_side_question", { taskId, question }),
  taskSideQuestionV2: (input) => invoke("task_side_question_v2", { input }),
  taskHandoffPreview: (taskId) => invoke("task_handoff_preview", { taskId }),
  taskHandoff: (input) => invoke("task_handoff", { input }),
  taskEditAndResend: (input) => invoke("task_edit_and_resend", { input }),
  taskEvents: (taskId, afterSeq, limit) =>
    invoke("task_events", { taskId, afterSeq, limit }),
  taskEventsTail: (taskId, beforeSeq, limit) =>
    invoke("task_events_tail", {
      taskId,
      beforeSeq: beforeSeq ?? null,
      limit: limit ?? null,
    }),
  taskSteeringTurn: (taskId) => invoke("task_steering_turn", { taskId }),
  taskSteer: (taskId, turnId, text) =>
    invoke("task_steer", { taskId, turnId, text }),
  taskPrompt: (taskId, content) => invoke("task_prompt", { taskId, content }),
  taskCancel: (taskId) => invoke("task_cancel", { taskId }),
  taskSetModel: (taskId, value) => invoke("task_set_model", { taskId, value }),
  taskSetMode: (taskId, value) => invoke("task_set_mode", { taskId, value }),
  taskSetEffort: (taskId, effort) =>
    invoke("task_set_effort", { taskId, effort }),
  taskUpdate: (taskId, patch) => invoke("task_update", { taskId, patch }),
  taskDelete: (taskId) => invoke("task_delete", { taskId }),
  taskRetry: (taskId) => invoke("task_retry", { taskId }),

  approvalRespond: (taskId, requestId, optionId) =>
    invoke("approval_respond", { taskId, requestId, optionId }),
  approvalListPending: () => invoke("approval_list_pending"),

  questionListPending: () => invoke("question_list_pending"),
  questionRespond: (taskId, requestId, answers, dismissed) =>
    invoke("question_respond", {
      taskId,
      requestId,
      answers,
      dismissed: dismissed ?? false,
    }),

  gitStatus: (taskId) => invoke("git_status", { taskId }),

  diffTask: (taskId) => invoke("diff_task", { taskId }),
  diffTurn: (taskId, turnId) => invoke("diff_turn", { taskId, turnId }),
  diffFile: (taskId, path, scope) =>
    invoke("diff_file", { taskId, path, scope }),

  fileRead: (taskId, path) => invoke("file_read", { taskId, path }),
  fileReadExternal: (taskId, path) =>
    invoke("file_read_external", { taskId, path }),
  fileRevert: (taskId, path) => invoke("file_revert", { taskId, path }),

  worktreeMerge: (taskId, strategy) =>
    invoke("worktree_merge", { taskId, strategy }),
  worktreeDiscard: (taskId, deleteBranch) =>
    invoke("worktree_discard", { taskId, deleteBranch }),
  worktreeCommit: (taskId, message) =>
    invoke("worktree_commit", { taskId, message }),
  worktreePrune: () => invoke("worktree_prune"),

  settingsEnvOverrides: () => invoke("settings_env_overrides"),
  settingsGet: () => invoke("settings_get"),
  settingsSet: (settings) => invoke("settings_set", { settings }),
  appExit: () => invoke("app_exit"),

  diagnosticsRawLog: (taskId) => invoke("diagnostics_raw_log", { taskId }),
  diagnosticsPaths: () => invoke("diagnostics_paths"),
  diagnosticsOpenDir: (target) => invoke("diagnostics_open_dir", { target }),
  diagnosticsExport: () => invoke("diagnostics_export"),

  terminalOpen: (taskId, cols, rows, onOutput) =>
    invoke("terminal_open", {
      taskId,
      cols,
      rows,
      onOutput: new Channel(onOutput),
    }),
  terminalWrite: (terminalId, data) =>
    invoke("terminal_write", { terminalId, data }),
  terminalResize: (terminalId, cols, rows) =>
    invoke("terminal_resize", { terminalId, cols, rows }),
  terminalClose: (terminalId) => invoke("terminal_close", { terminalId }),

  scheduleList: () => invoke("schedule_list"),
  scheduleCreate: (input) => invoke("schedule_create", { input }),
  scheduleUpdate: (scheduleId, patch) =>
    invoke("schedule_update", { scheduleId, patch }),
  scheduleDelete: (scheduleId) => invoke("schedule_delete", { scheduleId }),
  scheduleRunNow: (scheduleId) => invoke("schedule_run_now", { scheduleId }),
  scheduleRuns: (scheduleId, limit) =>
    invoke("schedule_runs", { scheduleId, limit: limit ?? null }),

  compareList: () => invoke("compare_list"),
  compareGet: (comparisonId) => invoke("compare_get", { comparisonId }),
  compareCreate: (input) => invoke("compare_create", { input }),
  compareAdopt: (input) => invoke("compare_adopt", { input }),
  compareDiscard: (input) => invoke("compare_discard", { input }),
  compareDelete: (comparisonId, deleteTasks) =>
    invoke("compare_delete", {
      comparisonId,
      deleteTasks: deleteTasks ?? null,
    }),
  compareVerificationSummary: (comparisonId) =>
    invoke("compare_verification_summary", { comparisonId }),
  compareRunVerification: (comparisonId, candidateTaskIds) =>
    invoke("compare_run_verification", {
      comparisonId,
      candidateTaskIds: candidateTaskIds ?? null,
    }),

  onTaskEvent: (callback) => subscribe("braid://task-event", callback),
  onTaskUpdated: (callback) => subscribe("braid://task-updated", callback),
  onProviderUpdated: (callback) =>
    subscribe("braid://provider-updated", callback),
  onNotification: (callback) => subscribe("braid://notification", callback),
  onScheduleUpdated: (callback) =>
    subscribe("braid://schedule-updated", callback),
  onScheduleDeleted: (callback) =>
    subscribe("braid://schedule-deleted", callback),
  customAcpProviderList: () => invoke("custom_acp_provider_list"),
  customAcpProviderSave: (config) =>
    invoke("custom_acp_provider_save", { config }),
  customAcpProviderDelete: (id) => invoke("custom_acp_provider_delete", { id }),
  usageAnalytics: (query) => invoke("usage_analytics", { query }),
  usageSubscriptionList: () => invoke("usage_subscription_list"),
  usageSubscriptionSave: (subscription) =>
    invoke("usage_subscription_save", { subscription }),
  usageSubscriptionDelete: (id) => invoke("usage_subscription_delete", { id }),
  usageCycleList: (subscriptionId) =>
    invoke("usage_cycle_list", { subscriptionId: subscriptionId ?? null }),
  usageCycleSave: (record) => invoke("usage_cycle_save", { record }),
  usageCycleDelete: (id) => invoke("usage_cycle_delete", { id }),
  usageCycleEstimateTokens: (query) =>
    invoke("usage_cycle_estimate_tokens", { query }),
  usageCycleObservedQuota: (query) =>
    invoke("usage_cycle_observed_quota", { query }),
  workspaceProjectConfig: (taskId) =>
    invoke("workspace_project_config", { taskId }),
  workspaceRunScript: (taskId, kind, sha256) =>
    invoke("workspace_run_script", { taskId, kind, sha256 }),
  taskGithubStatus: (taskId) => invoke("task_github_status", { taskId }),
  taskGithubCheckLog: (taskId, target, runId) =>
    invoke("task_github_check_log", { taskId, target, runId }),
  taskGitPush: (taskId, target) => invoke("task_git_push", { taskId, target }),
  taskGithubCreatePr: (taskId, input) =>
    invoke("task_github_create_pr", { taskId, input }),
  gitDraftGenerate: (input) => invoke("git_draft_generate", { input }),
  voiceConfigGet: () => invoke("voice_config_get"),
  voiceConfigSet: (config) => invoke("voice_config_set", { config }),
  voiceProbe: (config) => invoke("voice_probe", { config: config ?? null }),
  voiceTranscribe: (input) => invoke("voice_transcribe", { input }),
  taskStartIndependentReview: (input) =>
    invoke("task_start_independent_review", { input }),
  taskCliResumeInfo: (taskId) => invoke("task_cli_resume_info", { taskId }),
  taskDetachForCli: (taskId) => invoke("task_detach_for_cli", { taskId }),
  taskOpenInExternalTerminal: (taskId) =>
    invoke("task_open_in_external_terminal", { taskId }),
  workflowList: () => invoke("workflow_list"),
  workflowCreate: (input) => invoke("workflow_create", { input }),
  workflowAdvance: (input) => invoke("workflow_advance", { input }),
  workflowDelete: (workflowId) => invoke("workflow_delete", { workflowId }),
  workflowTemplateList: () => invoke("workflow_template_list"),
  workflowTemplateSave: (input) => invoke("workflow_template_save", { input }),
  workflowTemplateDelete: (templateId) =>
    invoke("workflow_template_delete", { templateId }),
  workflowTemplateExport: (templateId) =>
    invoke("workflow_template_export", { templateId }),
  workflowTemplateImport: (json) =>
    invoke("workflow_template_import", { json }),
  workflowRunStageCheck: (workflowId, stageId) =>
    invoke("workflow_run_stage_check", { workflowId, stageId }),
  agentQualityReport: (query) => invoke("agent_quality_report", { query }),
  skinList: () => invoke("skin_list"),
  skinGet: (skinId) => invoke("skin_get", { skinId }),
  skinSettingsGet: () => invoke("skin_settings_get"),
  skinSettingsSet: (settings) => invoke("skin_settings_set", { settings }),
  skinInstallFromPath: (path) => invoke("skin_install_from_path", { path }),
  skinInstallFromJson: (json) => invoke("skin_install_from_json", { json }),
  skinSaveCustom: (input) => invoke("skin_save_custom", { input }),
  skinExport: (skinId, destPath) => invoke("skin_export", { skinId, destPath }),
  skinDelete: (skinId) => invoke("skin_delete", { skinId }),
  skinReadAsset: (skinId, relativePath) =>
    invoke("skin_read_asset", { skinId, relativePath }),
  skinOpenDir: () => invoke("skin_open_dir"),
  skinRegistryListSources: () => invoke("skin_registry_list_sources"),
  skinRegistrySaveSources: (sources) =>
    invoke("skin_registry_save_sources", { sources }),
  skinRegistryFetch: (sourceId) =>
    invoke("skin_registry_fetch", { sourceId: sourceId ?? null }),
  skinRegistryInstall: (registryId, skinId) =>
    invoke("skin_registry_install", { registryId, skinId }),

  botList: (includeArchived) =>
    invoke("bot_list", { includeArchived: includeArchived ?? false }),
  botGet: (botId) => invoke("bot_get", { botId }),
  botSave: (input) => invoke("bot_save", { input }),
  botMemoryGet: (botId) => invoke("bot_memory_get", { botId }),
  botMemorySave: (input) => invoke("bot_memory_save", { input }),
  botRunStart: (input) => invoke("bot_run_start", { input }),
  botRunList: (botId, cursor, limit) =>
    invoke("bot_run_list", {
      botId,
      cursor: cursor ?? null,
      limit: limit ?? null,
    }),
  botRunGet: (runId) => invoke("bot_run_get", { runId }),
  botPlanConfirm: (input) => invoke("bot_plan_confirm", { input }),
  botRunCancel: (runId) => invoke("bot_run_cancel", { runId }),
  botStopAll: () => invoke("bot_stop_all"),
  botRunAccept: (input) => invoke("bot_run_accept", { input }),
  botRunReconcile: (input) => invoke("bot_run_reconcile", { input }),
};

interface TauriDebugWindow extends Window {
  api?: BraidApi;
}

if (
  import.meta.env?.DEV &&
  typeof window !== "undefined" &&
  "__TAURI_INTERNALS__" in window &&
  window.__TAURI_INTERNALS__ !== undefined
) {
  (window as TauriDebugWindow).api = tauriApi;
}
