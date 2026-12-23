//! Reusable Agent Client Protocol (ACP v1) client, shared process pool,
//! protocol mapper, and generic [`AcpProvider`].
//!
//! Downstream providers (such as `braid-provider-agy` or `braid-provider-claude`)
//! implement [`AcpFlavor`] and wrap it in [`AcpProvider`] to get:
//! - Managed child process spawning with Windows Job Object process-tree cleanup
//! - Newline-delimited JSON-RPC 2.0 transport supporting both string and integer
//!   inbound request IDs in an isolated ID space
//! - Shared process pooling (`ProcessMode::Shared` / `ProcessMode::PerTask`) with
//!   cached `initialize`, `sessionId` routing, idle reclaim, and crash fan-out
//! - Per-task raw JSONL wire logging (`{"dir":"in|out","ts":...,"msg":...}`)
//! - Pure [`AcpMapper`] with Windows path normalization, workspace-filtered unified
//!   diffs, and slash-command deduplication
//! - Data-driven first-party presets ([`presets`]) for Kimi Code / MiniMax Code with
//!   modern `configOptions` (model, mode, thought level) and Windows npm `.cmd`
//!   shim unwrapping

pub mod error;
pub mod generic;
pub mod mapper;
pub mod path;
pub mod pool;
pub mod presets;
pub mod provider;
pub mod raw_log;
pub mod transport;
pub mod types;

pub use error::{AcpError, QUOTA_EXHAUSTED_CODE};
pub use generic::{
    GenericAcpConfig, GenericAcpFlavor, GenericAcpProvider, custom_acp_provider_id,
    generic_acp_provider, generic_acp_provider_with_config, validate_custom_acp_config,
    validate_custom_acp_id,
};
pub use mapper::{
    AcpMapper, ElicitationFieldKind, ElicitationFieldMeta, ElicitationMeta,
    build_elicitation_response, build_session_started_event, extract_models_from_setup,
    extract_modes_from_setup, generate_unified_diff, map_ask_question_tool_call,
    map_elicitation_request, map_permission_request, map_prompt_result, map_stop_reason,
    map_turn_usage,
};
pub use path::{normalize_acp_path, percent_decode_utf8, workspace_relative_path};
pub use pool::{
    AcpConnection, AcpLaunch, AcpPoolConfig, AcpProcessPool, ConnectionLease, DEFAULT_IDLE_TIMEOUT,
    DEFAULT_REQUEST_TIMEOUT, DEFAULT_SHUTDOWN_GRACE, PoolKey, ProcessMode,
};
pub use presets::{
    BUILTIN_PRESETS, PresetAcpConfig, PresetAcpFlavor, PresetAcpProvider, PresetAcpSpec,
    ResolvedProgram, apply_effort, effort_config_option, effort_option_value, find_preset_program,
    is_optional_method_missing, kimi, looks_like_auth_failure, minimax, parse_preset_version,
    preset_acp_provider, preset_acp_provider_with_config, preset_spec, resolve_runtime_program,
    search_path, search_standard_dirs, standard_install_candidates,
};
pub use provider::{AcpFlavor, AcpProvider, AcpSession};
pub use raw_log::{LogDirection, LogTarget, RawLogRouter};
pub use transport::{
    AcpTransport, InboundNotification, InboundRequest, InboundRequestAction,
    JSONRPC_INTERNAL_ERROR, JSONRPC_METHOD_NOT_FOUND, JSONRPC_QUOTA_EXHAUSTED,
    JSONRPC_RESOURCE_NOT_FOUND, JsonRpcError, JsonRpcId, PendingRpcCall, TransportHandler,
};
pub use types::{
    ACP_PROTOCOL_VERSION, AcpAvailableCommand, AcpCommandInput, AcpContentBlock, AcpModeDescriptor,
    AcpModelDescriptor, AcpPermissionOption, AcpPlan, AcpPlanEntry, AcpPlanUpdate, AcpToolCall,
    AcpToolCallContent, AcpToolCallLocation, AcpToolCallUpdate, AcpTurnUsage, AgentCapabilities,
    AuthMethod, AvailableCommandsUpdate, ClientCapabilities, ConfigOptionUpdate, ContentChunk,
    CurrentModeUpdate, ElicitationCapabilities, ElicitationCreateParams, FsCapabilities,
    ImplementationInfo, InitializeParams, InitializeResult, PromptCapabilities, PromptParams,
    PromptResult, RequestPermissionParams, SessionCapabilities, SessionConfigChoice,
    SessionConfigOption, SessionConfigOptionGroup, SessionConfigSelectOption, SessionIdParams,
    SessionInfoUpdate, SessionListEntry, SessionListResult, SessionModeState, SessionModelState,
    SessionNewParams, SessionRestoreParams, SessionSetupResult, SessionUpdate,
    SessionUpdateNotification, SetConfigOptionParams, SetConfigOptionResult, SetModeParams,
    SetModelParams, UsageUpdate,
};
