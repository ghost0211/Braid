import type {
  AdoptComparisonInput,
  AdoptComparisonResult,
  AdvanceWorkflowStageInput,
  AgentQualityQuery,
  AgentQualityReport,
  AttachmentImageData,
  BotId,
  BotMemory,
  BotMemorySaveInput,
  BotPlanConfirmInput,
  BotProfile,
  BotRun,
  BotRunAcceptInput,
  BotRunCursor,
  BotRunId,
  BotRunPage,
  BotRunReconcileInput,
  BotRunStartInput,
  BotSaveInput,
  BotStopReport,
  BotSummary,
  CompareVerificationReport,
  Comparison,
  ComparisonId,
  ContentBlock,
  CreateComparisonInput,
  CreateScheduleInput,
  CreateTaskInput,
  CreateWorkflowRunInput,
  CustomWorkflowTemplate,
  DiagnosticsDirTarget,
  DiagnosticsPaths,
  DiscardComparisonInput,
  EditAndResendInput,
  Effort,
  ExternalSessionInfo,
  FileDiff,
  FileDiffSummary,
  FileOpenTarget,
  FileReadResult,
  GitBranchList,
  GitDraftInput,
  GitDraftResult,
  GitStatus,
  HandoffPreview,
  HandoffTaskInput,
  ImportExternalSessionInput,
  LocalMcpStatus,
  MergeStrategy,
  ModelInfo,
  Notification,
  PendingApproval,
  PendingQuestion,
  ProviderAuthInfo,
  ProviderAuthLoginEvent,
  ProviderAuthLoginMethod,
  ProviderAuthLoginStartResult,
  ProviderAuthLogoutResult,
  ProviderConfig,
  ProviderEndpointSecretStatus,
  ProviderEndpointTestRequest,
  ProviderEndpointTestResult,
  ProviderId,
  ProviderInfo,
  ProviderInventory,
  ProviderUpdateInfo,
  ProviderUpdateResult,
  ProviderUsage,
  QuestionAnswer,
  RemoteDirEntry,
  RemoteGatewayConfig,
  RemoteGatewayDevice,
  RemoteGatewayPairingTicket,
  RemoteGatewayStatus,
  SaveCustomSkinInput,
  SaveCustomWorkflowTemplateInput,
  ScheduledTask,
  ScheduledTaskRun,
  SearchHit,
  Settings,
  SideQuestionInput,
  SideQuestionResult,
  SkinAssetData,
  SkinDetail,
  SkinRegistryCatalog,
  SkinRegistrySource,
  SkinSettings,
  SkinSummary,
  SlashCommand,
  SshHostConfig,
  SshTestResult,
  StartIndependentReviewInput,
  Task,
  TaskCliResumeInfo,
  TaskEventEnvelope,
  TaskEventsTailPage,
  TaskFilter,
  TaskId,
  TaskPatch,
  TerminalId,
  TurnId,
  UpdateSchedulePatch,
  VoiceConfig,
  VoiceProbeResult,
  VoiceTranscribeInput,
  VoiceTranscribeResult,
  WorkflowRun,
  Workspace,
  WorkspaceId,
  WorkspaceOpenTarget,
  WorkspacePatch,
  WorktreePruneResult,
} from "@braid/protocol-ts";

/** Error payload returned by a failed desktop command. */
export interface BraidError {
  code: string;
  message: string;
}

/** Stops delivery to the subscribed callback. */
export type Unsubscribe = () => void;

/** Commands and event subscriptions shared by the mock and the desktop bridge. */
export interface BraidApi {
  providerList(): Promise<ProviderInfo[]>;
  providerListExternalSessions(
    providerId?: ProviderId | null,
    workspaceId?: WorkspaceId | null,
  ): Promise<ExternalSessionInfo[]>;
  providerProbe(providerId: ProviderId): Promise<ProviderInfo>;
  providerCheckUpdate(providerId: ProviderId): Promise<ProviderUpdateInfo>;
  providerUpdate(providerId: ProviderId): Promise<ProviderUpdateResult>;
  providerAuthInfo(providerId: ProviderId): Promise<ProviderAuthInfo>;
  providerAuthLoginStart(
    providerId: ProviderId,
    options: {
      method?: ProviderAuthLoginMethod;
      target?: string | null;
      cols?: number;
      rows?: number;
    },
    onEvent: (event: ProviderAuthLoginEvent) => void,
  ): Promise<ProviderAuthLoginStartResult>;
  providerAuthLoginCancel(sessionId: string): Promise<void>;
  providerAuthLogout(
    providerId: ProviderId,
    target?: string | null,
  ): Promise<ProviderAuthLogoutResult>;
  providerAuthOpenExternalTerminal(
    providerId: ProviderId,
    target?: string | null,
  ): Promise<void>;
  providerModels(
    providerId: ProviderId,
    refresh?: boolean,
  ): Promise<ModelInfo[]>;
  providerUsage(providerId: ProviderId): Promise<ProviderUsage | null>;
  providerCommands(
    providerId: ProviderId,
    workspaceId?: WorkspaceId | null,
  ): Promise<SlashCommand[]>;
  providerInventory(
    providerId: ProviderId,
    workspaceId?: WorkspaceId | null,
  ): Promise<ProviderInventory>;
  providerConfigGet(providerId: ProviderId): Promise<ProviderConfig>;
  providerConfigSet(
    providerId: ProviderId,
    config: ProviderConfig,
  ): Promise<ProviderConfig>;
  providerEndpointSecretSet(
    providerId: ProviderId,
    endpointId: string,
    secret: string,
  ): Promise<ProviderEndpointSecretStatus>;
  providerEndpointSecretDelete(
    providerId: ProviderId,
    endpointId: string,
  ): Promise<ProviderEndpointSecretStatus>;
  providerEndpointSecretStatus(
    providerId: ProviderId,
    endpointIds?: string[] | null,
  ): Promise<ProviderEndpointSecretStatus[]>;
  providerEndpointTest(
    request: ProviderEndpointTestRequest,
  ): Promise<ProviderEndpointTestResult>;

  sshHostList(): Promise<SshHostConfig[]>;
  sshHostSave(host: SshHostConfig): Promise<SshHostConfig>;
  sshHostDelete(hostId: string): Promise<void>;
  sshHostTest(host: SshHostConfig): Promise<SshTestResult>;
  /** Clears stale SSH transport state and re-probes a saved host (v1.54). */
  sshHostReconnect(hostId: string): Promise<SshTestResult>;
  sshConfigAliases(): Promise<string[]>;
  sshListDir(
    sshHostId: string,
    remotePath?: string | null,
  ): Promise<RemoteDirEntry[]>;
  sshCreateDir(sshHostId: string, remotePath: string): Promise<string>;
  sshUploadAttachment(sshHostId: string, localPath: string): Promise<string>;

  workspaceAddRemote(
    sshHostId: string,
    remotePath: string,
    name?: string | null,
  ): Promise<Workspace>;
  workspaceList(): Promise<Workspace[]>;
  workspaceAdd(path: string): Promise<Workspace>;
  workspaceUpdate(
    workspaceId: WorkspaceId,
    patch: WorkspacePatch,
  ): Promise<Workspace>;
  workspaceRemove(workspaceId: WorkspaceId): Promise<void>;
  workspaceOpenExternal(
    workspaceId: WorkspaceId,
    target: WorkspaceOpenTarget,
  ): Promise<void>;
  workspaceSearchFiles(
    workspaceId: WorkspaceId,
    query: string,
    limit: number,
  ): Promise<string[]>;
  workspaceGitBranches(workspaceId: WorkspaceId): Promise<GitBranchList>;
  workspaceGitCheckout(
    workspaceId: WorkspaceId,
    branch: string,
    create: boolean,
  ): Promise<GitBranchList>;
  workspaceRefreshGit(workspaceId: WorkspaceId): Promise<Workspace>;

  gatewayLocalMcpStatus(): Promise<LocalMcpStatus>;
  gatewayLocalMcpSetEnabled(enabled: boolean): Promise<LocalMcpStatus>;
  gatewayLocalMcpRotateToken(): Promise<LocalMcpStatus>;
  gatewayStatus(): Promise<RemoteGatewayStatus>;
  gatewayConfigGet(): Promise<RemoteGatewayConfig>;
  gatewayConfigSet(config: RemoteGatewayConfig): Promise<RemoteGatewayStatus>;
  gatewayCreatePairing(
    ttlSecs?: number | null,
    publicUrlOverride?: string | null,
  ): Promise<RemoteGatewayPairingTicket>;
  gatewayDeviceList(): Promise<RemoteGatewayDevice[]>;
  gatewayDeviceRevoke(deviceId?: string | null): Promise<number>;
  gatewayDeviceDelete(deviceId?: string | null): Promise<number>;

  taskList(filter?: TaskFilter): Promise<Task[]>;
  taskSearch(
    query: string,
    workspaceId?: WorkspaceId,
    limit?: number,
  ): Promise<SearchHit[]>;
  taskGet(taskId: TaskId): Promise<Task>;
  taskCreate(input: CreateTaskInput): Promise<Task>;
  taskImportExternalSession(input: ImportExternalSessionInput): Promise<Task>;
  taskSyncExternal(taskId: TaskId): Promise<Task>;
  taskOpenFile(
    taskId: TaskId,
    path: string | null | undefined,
    target: FileOpenTarget,
    allowExternal?: boolean,
  ): Promise<void>;
  attachmentReadImage(path: string): Promise<AttachmentImageData>;
  /** Forks persisted history through an optional inclusive sequence. */
  taskFork(taskId: TaskId, upToSeq?: number): Promise<Task>;
  /** Asks an isolated question without starting a main turn. */
  taskSideQuestion(taskId: TaskId, question: string): Promise<string>;
  /** Asks a universal side question via native channel or read-only isolated session (v1.49). */
  taskSideQuestionV2(input: SideQuestionInput): Promise<SideQuestionResult>;
  taskHandoffPreview(taskId: TaskId): Promise<HandoffPreview>;
  taskHandoff(input: HandoffTaskInput): Promise<Task>;
  taskEvents(
    taskId: TaskId,
    afterSeq: number,
    limit: number,
  ): Promise<TaskEventEnvelope[]>;
  /** Loads the newest tail page (or the page before `beforeSeq`) of task events (v1.54). */
  taskEventsTail(
    taskId: TaskId,
    beforeSeq?: number | null,
    limit?: number | null,
  ): Promise<TaskEventsTailPage>;
  taskPrompt(taskId: TaskId, content: ContentBlock[]): Promise<TurnId>;
  /** Returns the current steerable Braid turn, or null while blocked or unsupported. */
  taskSteeringTurn(taskId: TaskId): Promise<TurnId | null>;
  /** Injects plain text only into this turn. Never starts a follow-up. */
  taskSteer(taskId: TaskId, turnId: TurnId, text: string): Promise<void>;
  taskEditAndResend(input: EditAndResendInput): Promise<Task>;
  taskCancel(taskId: TaskId): Promise<void>;
  taskSetModel(taskId: TaskId, value: string): Promise<void>;
  taskSetMode(taskId: TaskId, value: string): Promise<void>;
  taskSetEffort(taskId: TaskId, effort: Effort | null): Promise<void>;
  taskUpdate(taskId: TaskId, patch: TaskPatch): Promise<Task>;
  taskDelete(taskId: TaskId): Promise<void>;
  taskRetry(taskId: TaskId): Promise<void>;

  approvalRespond(
    taskId: TaskId,
    requestId: string,
    optionId: string,
  ): Promise<void>;
  approvalListPending(): Promise<PendingApproval[]>;

  questionListPending(): Promise<PendingQuestion[]>;
  questionRespond(
    taskId: TaskId,
    requestId: string,
    answers: QuestionAnswer[],
    dismissed?: boolean,
  ): Promise<void>;

  gitStatus(taskId: TaskId): Promise<GitStatus>;

  diffTask(taskId: TaskId): Promise<FileDiffSummary[]>;
  diffTurn(taskId: TaskId, turnId: TurnId): Promise<FileDiffSummary[]>;
  diffFile(taskId: TaskId, path: string, scope: string): Promise<FileDiff>;

  fileRead(taskId: TaskId, path: string): Promise<FileReadResult>;
  /** Desktop-only explicit one-time read-only preview for non-sensitive external files. */
  fileReadExternal(taskId: TaskId, path: string): Promise<FileReadResult>;
  fileRevert(taskId: TaskId, path: string): Promise<void>;

  worktreeMerge(taskId: TaskId, strategy?: MergeStrategy): Promise<void>;
  worktreeDiscard(taskId: TaskId, deleteBranch?: boolean): Promise<void>;
  worktreeCommit(taskId: TaskId, message: string): Promise<void>;
  worktreePrune(): Promise<WorktreePruneResult>;

  /** Reads active environment overrides separately from persisted preferences. */
  settingsEnvOverrides(): Promise<
    import("@braid/protocol-ts").SettingsEnvOverrides
  >;
  settingsGet(): Promise<Settings>;
  settingsSet(settings: Settings): Promise<Settings>;
  appExit(): Promise<void>;

  diagnosticsRawLog(taskId: TaskId): Promise<string>;
  diagnosticsPaths(): Promise<DiagnosticsPaths>;
  diagnosticsOpenDir(target: DiagnosticsDirTarget): Promise<void>;
  diagnosticsExport(): Promise<string>;

  terminalOpen(
    taskId: TaskId,
    cols: number,
    rows: number,
    onOutput: (output: string) => void,
  ): Promise<TerminalId>;
  terminalWrite(terminalId: TerminalId, data: string): Promise<void>;
  terminalResize(
    terminalId: TerminalId,
    cols: number,
    rows: number,
  ): Promise<void>;
  terminalClose(terminalId: TerminalId): Promise<void>;

  scheduleList(): Promise<ScheduledTask[]>;
  scheduleCreate(input: CreateScheduleInput): Promise<ScheduledTask>;
  scheduleUpdate(
    scheduleId: string,
    patch: UpdateSchedulePatch,
  ): Promise<ScheduledTask>;
  scheduleDelete(scheduleId: string): Promise<void>;
  scheduleRunNow(scheduleId: string): Promise<ScheduledTaskRun>;
  scheduleRuns(
    scheduleId: string,
    limit?: number | null,
  ): Promise<ScheduledTaskRun[]>;

  compareList(): Promise<Comparison[]>;
  compareGet(comparisonId: ComparisonId): Promise<Comparison>;
  compareCreate(input: CreateComparisonInput): Promise<Comparison>;
  compareAdopt(input: AdoptComparisonInput): Promise<AdoptComparisonResult>;
  compareDiscard(input: DiscardComparisonInput): Promise<AdoptComparisonResult>;
  compareDelete(
    comparisonId: ComparisonId,
    deleteTasks?: boolean | null,
  ): Promise<void>;
  compareVerificationSummary(
    comparisonId: ComparisonId,
  ): Promise<CompareVerificationReport>;
  compareRunVerification(
    comparisonId: ComparisonId,
    candidateTaskIds?: TaskId[] | null,
  ): Promise<CompareVerificationReport>;

  onTaskEvent(callback: (payload: TaskEventEnvelope) => void): Unsubscribe;
  onTaskUpdated(callback: (payload: Task) => void): Unsubscribe;
  onProviderUpdated(callback: (payload: ProviderInfo) => void): Unsubscribe;
  onNotification(callback: (payload: Notification) => void): Unsubscribe;
  onScheduleUpdated(callback: (payload: ScheduledTask) => void): Unsubscribe;
  onScheduleDeleted(callback: (payload: string) => void): Unsubscribe;
  customAcpProviderList(): Promise<
    import("@braid/protocol-ts").CustomAcpProviderConfig[]
  >;
  customAcpProviderSave(
    config: import("@braid/protocol-ts").CustomAcpProviderConfig,
  ): Promise<import("@braid/protocol-ts").CustomAcpProviderConfig>;
  customAcpProviderDelete(id: string): Promise<void>;
  usageAnalytics(
    query: import("@braid/protocol-ts").UsageAnalyticsQuery,
  ): Promise<import("@braid/protocol-ts").UsageAnalyticsReport>;
  usageSubscriptionList(): Promise<
    import("@braid/protocol-ts").UsageSubscription[]
  >;
  usageSubscriptionSave(
    subscription: import("@braid/protocol-ts").UsageSubscription,
  ): Promise<import("@braid/protocol-ts").UsageSubscription>;
  usageSubscriptionDelete(id: string): Promise<void>;
  usageCycleList(
    subscriptionId?: string | null,
  ): Promise<import("@braid/protocol-ts").UsageCycleRecord[]>;
  usageCycleSave(
    record: import("@braid/protocol-ts").UsageCycleRecord,
  ): Promise<import("@braid/protocol-ts").UsageCycleRecord>;
  usageCycleDelete(id: string): Promise<void>;
  usageCycleEstimateTokens(
    query: import("@braid/protocol-ts").UsageCycleTokenEstimateQuery,
  ): Promise<import("@braid/protocol-ts").UsageTotals>;
  usageCycleObservedQuota(
    query: import("@braid/protocol-ts").UsageCycleTokenEstimateQuery,
  ): Promise<import("@braid/protocol-ts").UsageCycleObservedQuota | null>;
  workspaceProjectConfig(
    taskId: TaskId,
  ): Promise<import("@braid/protocol-ts").ProjectConfigInfo | null>;
  workspaceRunScript(
    taskId: TaskId,
    kind: import("@braid/protocol-ts").ProjectScriptKind,
    sha256: string,
  ): Promise<import("@braid/protocol-ts").ProjectScriptRunResult>;
  taskGithubStatus(
    taskId: TaskId,
  ): Promise<import("@braid/protocol-ts").GitHubPrStatus>;
  taskGithubCheckLog(
    taskId: TaskId,
    target: import("@braid/protocol-ts").GitBranchTarget,
    runId: string,
  ): Promise<import("@braid/protocol-ts").GitHubCheckLogResult>;
  taskGitPush(
    taskId: TaskId,
    target: import("@braid/protocol-ts").GitBranchTarget,
  ): Promise<import("@braid/protocol-ts").GitPushResult>;
  taskGithubCreatePr(
    taskId: TaskId,
    input: import("@braid/protocol-ts").CreatePrInput,
  ): Promise<import("@braid/protocol-ts").CreatePrResult>;
  /** Generates a read-only commit or PR draft from the task's Git context (v1.53). */
  gitDraftGenerate(input: GitDraftInput): Promise<GitDraftResult>;
  voiceConfigGet(): Promise<VoiceConfig>;
  voiceConfigSet(config: VoiceConfig): Promise<VoiceConfig>;
  voiceProbe(config?: VoiceConfig | null): Promise<VoiceProbeResult>;
  voiceTranscribe(input: VoiceTranscribeInput): Promise<VoiceTranscribeResult>;
  taskStartIndependentReview(input: StartIndependentReviewInput): Promise<Task>;
  taskCliResumeInfo(taskId: TaskId): Promise<TaskCliResumeInfo>;
  taskDetachForCli(taskId: TaskId): Promise<TaskCliResumeInfo>;
  taskOpenInExternalTerminal(taskId: TaskId): Promise<void>;
  workflowList(): Promise<WorkflowRun[]>;
  workflowCreate(input: CreateWorkflowRunInput): Promise<WorkflowRun>;
  workflowAdvance(input: AdvanceWorkflowStageInput): Promise<WorkflowRun>;
  workflowDelete(workflowId: string): Promise<void>;
  workflowTemplateList(): Promise<CustomWorkflowTemplate[]>;
  workflowTemplateSave(
    input: SaveCustomWorkflowTemplateInput,
  ): Promise<CustomWorkflowTemplate>;
  workflowTemplateDelete(templateId: string): Promise<void>;
  workflowTemplateExport(templateId: string): Promise<string>;
  workflowTemplateImport(json: string): Promise<CustomWorkflowTemplate>;
  workflowRunStageCheck(
    workflowId: string,
    stageId: string,
  ): Promise<WorkflowRun>;
  agentQualityReport(query: AgentQualityQuery): Promise<AgentQualityReport>;
  skinList(): Promise<SkinSummary[]>;
  skinGet(skinId: string): Promise<SkinDetail>;
  skinSettingsGet(): Promise<SkinSettings>;
  skinSettingsSet(settings: SkinSettings): Promise<SkinSettings>;
  skinInstallFromPath(path: string): Promise<SkinSummary>;
  skinInstallFromJson(json: string): Promise<SkinSummary>;
  skinSaveCustom(input: SaveCustomSkinInput): Promise<SkinSummary>;
  skinExport(skinId: string, destPath: string): Promise<string>;
  skinDelete(skinId: string): Promise<void>;
  skinReadAsset(skinId: string, relativePath: string): Promise<SkinAssetData>;
  skinOpenDir(): Promise<void>;
  skinRegistryListSources(): Promise<SkinRegistrySource[]>;
  skinRegistrySaveSources(
    sources: SkinRegistrySource[],
  ): Promise<SkinRegistrySource[]>;
  skinRegistryFetch(sourceId?: string | null): Promise<SkinRegistryCatalog>;
  skinRegistryInstall(registryId: string, skinId: string): Promise<SkinSummary>;

  /** Lists lightweight Bot summaries without loading memory Markdown bodies (v1.66). */
  botList(includeArchived?: boolean): Promise<BotSummary[]>;
  /** Loads full Bot profile metadata without memory Markdown body (v1.66). */
  botGet(botId: BotId): Promise<BotProfile>;
  /** Creates, edits, disables, archives, or restores a Bot profile with optimistic locking (v1.66). */
  botSave(input: BotSaveInput): Promise<BotProfile>;
  /** Reads a Bot's long-term Markdown memory (`MEMORY.md`) when explicitly opened (v1.66). */
  botMemoryGet(botId: BotId): Promise<BotMemory>;
  /** Saves or explicitly clears (`""`) a Bot's Markdown memory with content-revision check (v1.66). */
  botMemorySave(input: BotMemorySaveInput): Promise<BotMemory>;
  /** Starts an idempotent Bot delegation Run (`answer` or `plan` mode) (v1.66). */
  botRunStart(input: BotRunStartInput): Promise<BotRun>;
  /** Lists paginated lightweight Bot Run summaries ordered by `(createdAt DESC, id DESC)` (v1.66). */
  botRunList(
    botId: BotId,
    cursor?: BotRunCursor | null,
    limit?: number | null,
  ): Promise<BotRunPage>;
  /** Loads full details of a single Bot Run including plan, steps, and result (v1.66). */
  botRunGet(runId: BotRunId): Promise<BotRun>;
  /** Confirms an edited `awaitingPlan` Run and atomically reserves all worker steps (v1.66). */
  botPlanConfirm(input: BotPlanConfirmInput): Promise<BotRun>;
  /** Idempotently requests cancellation of a single Bot Run without overwriting finished results (v1.66). */
  botRunCancel(runId: BotRunId): Promise<BotRun>;
  /** Idempotently stops all active Bot-managed Runs without affecting ordinary non-bot tasks (v1.66). */
  botStopAll(): Promise<BotStopReport>;
  /** Records explicit user acceptance on a `review` Run while preserving verification evidence (v1.66). */
  botRunAccept(input: BotRunAcceptInput): Promise<BotRun>;
  /** Re-probes or manually confirms stop for a `reconciling` Run to release the execution slot (v1.67). */
  botRunReconcile(input: BotRunReconcileInput): Promise<BotRun>;
}
