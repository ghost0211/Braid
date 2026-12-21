use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::{ItemId, ModeInfo, ModelInfo, ProviderUsage, TaskId, TurnId};

/// One block of content in a prompt.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ContentBlock {
    Text {
        text: String,
    },
    Image {
        mime_type: String,
        data_base64: String,
    },
    FileRef {
        path: String,
        range: Option<(u32, u32)>,
    }, // @ 引用
}

/// An event with its store-assigned metadata.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TaskEventEnvelope {
    pub task_id: TaskId,
    pub seq: u64, // 每任务单调递增，由 store 分配
    pub ts: i64,  // 毫秒
    pub turn_id: Option<TurnId>,
    pub event: TaskEvent,
}

/// Normalized event produced by a task session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum TaskEvent {
    // 生命周期
    SessionStarted {
        provider_session_id: String,
        models: Vec<ModelInfo>,
        modes: Vec<ModeInfo>,
        current_model: Option<String>,
        current_mode: Option<String>,
    },
    TurnStarted {
        turn_id: TurnId,
        content: Vec<ContentBlock>,
    },
    TurnSteered {
        text: String,
    },
    TurnCompleted {
        turn_id: TurnId,
        stop_reason: StopReason,
        usage: Option<TokenUsage>,
        duration_ms: u64,
    },

    // 消息
    MessageDelta {
        item_id: ItemId,
        text: String,
    },
    MessageDone {
        item_id: ItemId,
    },
    ReasoningDelta {
        item_id: ItemId,
        text: String,
    },
    ReasoningDone {
        item_id: ItemId,
        duration_ms: Option<u64>,
    },

    // 工具
    ToolCallStarted {
        item_id: ItemId,
        kind: ToolKind,
        title: String,

        #[ts(type = "unknown")]
        input: Option<serde_json::Value>,
        locations: Vec<FileLocation>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional = nullable)]
        parent_item_id: Option<ItemId>,
    },
    ToolCallUpdated {
        item_id: ItemId,
        status: ToolStatus,
        title: Option<String>,
        output: Option<ToolOutput>,
        locations: Option<Vec<FileLocation>>,
    },

    // 改动与计划
    FileChanged {
        item_id: ItemId,
        path: String,
        change: FileChangeKind,
        unified_diff: Option<String>,
    },
    PlanUpdated {
        entries: Vec<PlanEntry>,
    },

    // 审批
    PermissionRequested {
        request_id: String,
        item_id: Option<ItemId>,
        title: String,
        detail: Option<String>,
        options: Vec<PermissionOption>,
    },
    PermissionResolved {
        request_id: String,
        option_id: String,
        by_policy: bool,
    },

    // 会话属性
    ModelChanged {
        model: String,
    },
    ModeChanged {
        mode: String,
    },
    CommandsAvailable {
        commands: Vec<SlashCommand>,
    },
    TitleSuggested {
        title: String,
    },
    UsageUpdated {
        usage: ProviderUsage,
    },
    ContextUpdated {
        used_tokens: u64,
        context_window: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional = nullable)]
        instructions_tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional = nullable)]
        last_usage: Option<TokenUsage>,
    },

    // 异常
    Error {
        message: String,
        recoverable: bool,
        raw: Option<String>,
    },
    Notice {
        level: NoticeLevel,
        message: String,
    },

    // 交互式问卷
    QuestionRequested {
        request_id: String,
        item_id: Option<ItemId>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional = nullable)]
        title: Option<String>,
        mode: QuestionReplyMode,
        questions: Vec<QuestionItem>,
    },
    QuestionResolved {
        request_id: String,
        answers: Vec<QuestionAnswer>,
        #[serde(default)]
        dismissed: bool,
    },
}

/// Category of a tool call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ToolKind {
    Read,
    Edit,
    Delete,
    Move,
    Search,
    Execute,
    Fetch,
    Think,
    Mcp,
    Subagent,
    Other,
}
/// Execution state of a tool call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ToolStatus {
    Pending,
    InProgress,
    Completed,
    Failed,
}
/// Output emitted by a tool call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum ToolOutput {
    Text {
        text: String,
    },
    Terminal {
        output: String,
        exit_code: Option<i32>,
    },
    Diff {
        path: String,
        unified_diff: String,
    },
}
/// Kind of change to a worktree file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum FileChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed { from: String },
}
/// File referenced by a tool call.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileLocation {
    pub path: String,
    pub line: Option<u32>,
}
/// One step in the current agent plan.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PlanEntry {
    pub content: String,
    pub status: PlanStatus,
    pub priority: Option<String>,
}
/// Progress of a plan step.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PlanStatus {
    Pending,
    InProgress,
    Completed,
}
/// One choice offered in an approval request.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub id: String,
    pub label: String,
    pub kind: PermissionKind,
}
/// Effect of choosing an approval option.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum PermissionKind {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    RejectAlways,
}
/// Reason a turn finished.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum StopReason {
    EndTurn,
    Cancelled,
    MaxTokens,
    Refusal,
    Error,
}
/// Token counts for one turn. `input` is total input tokens (including `cached`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub cached: Option<u64>,
    pub reasoning: Option<u64>,
}
/// Command offered by an agent session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommand {
    pub name: String,
    pub description: String,
    pub input_hint: Option<String>,
}

/// Severity of a notice in the task transcript.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum NoticeLevel {
    Info,
    Warning,
    Error,
}

/// How answers to an interactive questionnaire are delivered back to the provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum QuestionReplyMode {
    /// Provider blocks an inbound RPC waiting for structured answers (e.g. Codex, Claude).
    BlockingRpc,
    /// Current turn finishes and answers are sent as a follow-up plain-text prompt (e.g. Antigravity).
    PromptReply,
}

/// One selectable option in an interactive questionnaire item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub description: Option<String>,
    #[serde(default)]
    pub recommended: bool,
}

/// One question inside an interactive questionnaire request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QuestionItem {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub header: Option<String>,
    pub prompt: String,
    pub options: Vec<QuestionOption>,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub allow_other: bool,
    #[serde(default)]
    pub is_secret: bool,
}

/// User's selected or typed answer for one [`QuestionItem`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct QuestionAnswer {
    pub question_id: String,
    #[serde(default)]
    pub selected_option_ids: Vec<String>,
    #[serde(default)]
    pub selected_labels: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional = nullable)]
    pub custom_text: Option<String>,
}
