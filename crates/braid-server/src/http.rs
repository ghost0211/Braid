//! Axum HTTP REST API router implementing `docs/contracts/remote-gateway-v1.md` §3–§4.

use parking_lot::Mutex as SyncMutex;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::AtomicUsize;

use axum::extract::rejection::{JsonRejection, PathRejection, QueryRejection};
use axum::extract::{
    ConnectInfo, DefaultBodyLimit, FromRequest, FromRequestParts, Path, Query, State,
};
use axum::extract::{MatchedPath, Request};
use axum::http::request::Parts;
use axum::http::{HeaderMap, StatusCode, Uri};
use axum::middleware::{Next, from_fn_with_state};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use braid_core::BraidCore;
use braid_core::error::BraidError;
use braid_protocol::{
    AdoptComparisonInput, ContentBlock, CreateComparisonInput, CreateTaskInput,
    DiscardComparisonInput, Effort, MergeStrategy, PendingQuestion, QuestionAnswer,
    TaskEventEnvelope, TaskFilter, TaskPatch, TaskSnapshot, TaskStatus,
};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::auth::{
    AuthService, AuthenticatedDevice, PairExchangeFailure, PairExchangeRequest,
    extract_bearer_token, has_forbidden_token_query,
};
use crate::config::{CAPABILITIES, DevicePlatform, PROTOCOL_VERSION, SERVER_VERSION};
use crate::ws;

/// Maximum request payload size for prompt / task-create / comparison-create routes (16 MiB).
pub const MAX_PROMPT_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Default page size for `GET /api/v1/tasks/{taskId}/events`.
const DEFAULT_EVENTS_LIMIT: u32 = 500;
/// Maximum page size for `GET /api/v1/tasks/{taskId}/events`.
const MAX_EVENTS_LIMIT: u32 = 1_000;

/// Shared state injected into all Axum HTTP and WebSocket handlers.
#[derive(Clone)]
pub(crate) struct GatewayAppState {
    pub core: Arc<BraidCore>,
    pub auth: Arc<AuthService>,
    pub host_name_override: Option<String>,
    pub active_ws_connections: Arc<AtomicUsize>,
    pub active_ws_by_device: Arc<SyncMutex<HashMap<String, usize>>>,
    pub shutdown_rx: watch::Receiver<bool>,
}

impl GatewayAppState {
    pub fn effective_host_name(&self) -> String {
        if let Some(host) = self
            .host_name_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return host.to_owned();
        }
        self.auth
            .config()
            .map(|c| c.effective_host_name())
            .unwrap_or_else(|_| crate::config::detect_system_host_name())
    }
}

/// Builds the full HTTP + WebSocket Axum [`Router`] for `remote-gateway-v1`.
pub(crate) fn build_router(state: GatewayAppState, local_only: bool) -> Router {
    let large_body = DefaultBodyLimit::max(MAX_PROMPT_BODY_BYTES);

    Router::new()
        // Public routes
        .route("/api/v1/health", get(health))
        .route("/api/v1/pair/exchange", post(pair_exchange))
        // Auth self-check & revocation
        .route("/api/v1/me", get(me))
        .route("/api/v1/devices/self/revoke", post(revoke_self))
        // Providers & Workspaces
        .route("/api/v1/providers", get(provider_list))
        .route("/api/v1/providers/{providerId}/probe", post(provider_probe))
        .route(
            "/api/v1/providers/{providerId}/models",
            get(provider_models),
        )
        .route("/api/v1/workspaces", get(workspace_list))
        .route(
            "/api/v1/workspaces/{workspaceId}/branches",
            get(workspace_branches),
        )
        // Tasks & Sessions
        .route(
            "/api/v1/tasks",
            get(task_list).post(task_create).layer(large_body),
        )
        .route(
            "/api/v1/tasks/{taskId}",
            get(task_get).patch(task_update).delete(task_delete),
        )
        .route("/api/v1/tasks/{taskId}/events", get(task_events))
        .route(
            "/api/v1/tasks/{taskId}/prompt",
            post(task_prompt).layer(large_body),
        )
        .route("/api/v1/tasks/{taskId}/cancel", post(task_cancel))
        .route("/api/v1/tasks/{taskId}/retry", post(task_retry))
        .route("/api/v1/tasks/{taskId}/model", post(task_set_model))
        .route("/api/v1/tasks/{taskId}/mode", post(task_set_mode))
        .route("/api/v1/tasks/{taskId}/effort", post(task_set_effort))
        // Approvals & interactive questions
        .route("/api/v1/approvals/pending", get(approvals_pending))
        .route(
            "/api/v1/tasks/{taskId}/approvals/{requestId}/respond",
            post(approval_respond),
        )
        .route("/api/v1/questions/pending", get(questions_pending))
        .route(
            "/api/v1/tasks/{taskId}/questions/{requestId}/respond",
            post(question_respond),
        )
        // Diff, File preview, Comparisons & Search
        .route("/api/v1/tasks/{taskId}/diff", get(task_diff))
        .route("/api/v1/tasks/{taskId}/diff/file", get(task_diff_file))
        .route("/api/v1/tasks/{taskId}/files/read", get(task_file_read))
        .route(
            "/api/v1/comparisons",
            get(comparison_list)
                .post(comparison_create)
                .layer(large_body),
        )
        .route("/api/v1/comparisons/{comparisonId}", get(comparison_get))
        .route(
            "/api/v1/comparisons/{comparisonId}/adopt",
            post(comparison_adopt),
        )
        .route(
            "/api/v1/comparisons/{comparisonId}/discard",
            post(comparison_discard),
        )
        .route("/api/v1/search", get(search))
        // WebSocket real-time stream
        .route("/ws/v1/events", get(ws::ws_events))
        .fallback(not_found_fallback)
        .layer(from_fn_with_state(
            (state.auth.clone(), local_only),
            local_guard,
        ))
        .with_state(state)
}

// Authenticate before extraction (including public routes and WS upgrades).
// Never infer a peer from forwarding headers or fall back to localhost.
#[derive(Clone)]
struct LocalCaller;

async fn local_guard(
    State((auth, local_only)): State<(Arc<AuthService>, bool)>,
    mut request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let local = extract_bearer_token(request.headers())
        .filter(|token| token.starts_with(crate::auth::LOCAL_PREFIX));
    if local_only || local.is_some() {
        let peer = request.extensions().get::<ConnectInfo<SocketAddr>>();
        let route = request
            .extensions()
            .get::<MatchedPath>()
            .map(MatchedPath::as_str);
        let allowed = matches!(
            (request.method().as_str(), route),
            (
                "GET",
                Some(
                    "/api/v1/me"
                        | "/api/v1/workspaces"
                        | "/api/v1/providers"
                        | "/api/v1/tasks"
                        | "/api/v1/tasks/{taskId}"
                        | "/api/v1/tasks/{taskId}/events"
                        | "/api/v1/tasks/{taskId}/diff"
                        | "/api/v1/tasks/{taskId}/diff/file"
                        | "/api/v1/approvals/pending"
                        | "/api/v1/questions/pending"
                )
            ) | (
                "POST",
                Some(
                    "/api/v1/tasks"
                        | "/api/v1/tasks/{taskId}/prompt"
                        | "/api/v1/tasks/{taskId}/cancel"
                )
            )
        );
        if !allowed
            || !local
                .zip(peer)
                .is_some_and(|(token, peer)| auth.accepts_local(token, peer.0.ip()))
        {
            return Err(ApiError::unauthorized("Invalid or revoked access token"));
        }
        request.extensions_mut().insert(LocalCaller);
    }
    Ok(next.run(request).await)
}

// -----------------------------------------------------------------------------
// Unified JSON Error & Extractors
// -----------------------------------------------------------------------------

/// Structured JSON error response conforming to `remote-gateway-v1` §3.2.
#[derive(Debug, Clone)]
pub(crate) struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

#[derive(Serialize)]
struct ApiErrorBody<'a> {
    code: &'a str,
    message: &'a str,
}

impl ApiError {
    pub fn invalid_input(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_input",
            message: message.into(),
        }
    }

    pub fn unauthorized(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "unauthorized",
            message: message.into(),
        }
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
            message: message.into(),
        }
    }

    pub fn rate_limited(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            code: "rate_limited",
            message: message.into(),
        }
    }

    pub fn not_implemented(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_IMPLEMENTED,
            code: "not_implemented",
            message: message.into(),
        }
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal",
            message: message.into(),
        }
    }
}

impl From<BraidError> for ApiError {
    fn from(err: BraidError) -> Self {
        match err.code.as_str() {
            BraidError::NOT_FOUND => Self {
                status: StatusCode::NOT_FOUND,
                code: "not_found",
                message: err.message,
            },
            BraidError::INVALID_PATH => Self {
                status: StatusCode::BAD_REQUEST,
                code: "invalid_path",
                message: err.message,
            },
            BraidError::CONFLICT => Self {
                status: StatusCode::CONFLICT,
                code: "conflict",
                message: err.message,
            },
            BraidError::NOT_IMPLEMENTED => Self::not_implemented(err.message),
            BraidError::PROVIDER_UNAVAILABLE => Self {
                status: StatusCode::SERVICE_UNAVAILABLE,
                code: "provider_unavailable",
                message: err.message,
            },
            "invalid_input" => Self {
                status: StatusCode::BAD_REQUEST,
                code: "invalid_input",
                message: err.message,
            },
            "unauthorized" => Self {
                status: StatusCode::UNAUTHORIZED,
                code: "unauthorized",
                message: err.message,
            },
            "forbidden" => Self {
                status: StatusCode::FORBIDDEN,
                code: "forbidden",
                message: err.message,
            },
            "rate_limited" => Self {
                status: StatusCode::TOO_MANY_REQUESTS,
                code: "rate_limited",
                message: err.message,
            },
            _ => Self {
                status: StatusCode::INTERNAL_SERVER_ERROR,
                code: "internal",
                message: err.message,
            },
        }
    }
}

impl From<braid_store::StoreError> for ApiError {
    fn from(err: braid_store::StoreError) -> Self {
        match err {
            braid_store::StoreError::NotFound { .. } => Self::not_found(err.to_string()),
            braid_store::StoreError::InvalidInput(msg) => Self::invalid_input(msg),
            other => Self::internal(other.to_string()),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(ApiErrorBody {
                code: self.code,
                message: &self.message,
            }),
        )
            .into_response()
    }
}

type ApiResult<T> = Result<T, ApiError>;

/// Bearer authentication extractor enforcing header-only tokens and rejecting `?token=...`.
struct RequireAuth(AuthenticatedDevice);

impl FromRequestParts<GatewayAppState> for RequireAuth {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &GatewayAppState,
    ) -> Result<Self, Self::Rejection> {
        if has_forbidden_token_query(&parts.uri) {
            return Err(ApiError::unauthorized(
                "Permanent tokens must not be passed in URL query parameters",
            ));
        }

        let Some(token) = extract_bearer_token(&parts.headers) else {
            return Err(ApiError::unauthorized("Invalid or revoked access token"));
        };

        if parts.extensions.get::<LocalCaller>().is_some() {
            return Ok(Self(AuthenticatedDevice {
                device_id: "local-mcp".into(),
                device_name: "Braid CLI".into(),
                platform: DevicePlatform::Desktop,
            }));
        }
        let Some(device) = state.auth.authenticate_bearer(token) else {
            return Err(ApiError::unauthorized("Invalid or revoked access token"));
        };

        Ok(Self(device))
    }
}

/// Extracts JSON request body and converts parse failures to `400 invalid_input`.
struct ApiJson<T>(T);

impl<S, T> FromRequest<S> for ApiJson<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request(req: axum::extract::Request, state: &S) -> Result<Self, Self::Rejection> {
        match Json::<T>::from_request(req, state).await {
            Ok(Json(val)) => Ok(Self(val)),
            Err(JsonRejection::BytesRejection(err))
                if err.status() == StatusCode::PAYLOAD_TOO_LARGE =>
            {
                Err(ApiError {
                    status: StatusCode::PAYLOAD_TOO_LARGE,
                    code: "invalid_input",
                    message: "Request payload exceeds size limit".to_owned(),
                })
            }
            Err(err) => Err(ApiError::invalid_input(err.body_text())),
        }
    }
}

/// Extracts query parameters and converts parse failures to `400 invalid_input`.
struct ApiQuery<T>(T);

impl<S, T> FromRequestParts<S> for ApiQuery<T>
where
    S: Send + Sync,
    T: DeserializeOwned,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match Query::<T>::from_request_parts(parts, state).await {
            Ok(Query(val)) => Ok(Self(val)),
            Err(err @ QueryRejection::FailedToDeserializeQueryString(_)) => {
                Err(ApiError::invalid_input(err.body_text()))
            }
            Err(err) => Err(ApiError::invalid_input(err.body_text())),
        }
    }
}

/// Extracts path segments and converts decode failures to `400 invalid_input`.
struct ApiPath<T>(T);

impl<S, T> FromRequestParts<S> for ApiPath<T>
where
    S: Send + Sync,
    T: DeserializeOwned + Send,
{
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &S) -> Result<Self, Self::Rejection> {
        match Path::<T>::from_request_parts(parts, state).await {
            Ok(Path(val)) => Ok(Self(val)),
            Err(err @ PathRejection::FailedToDeserializePathParams(_)) => {
                Err(ApiError::invalid_input(err.body_text()))
            }
            Err(err) => Err(ApiError::invalid_input(err.body_text())),
        }
    }
}

/// Extracts client IP from `ConnectInfo<SocketAddr>`, falling back to `127.0.0.1` in unit tests.
struct PeerIp(IpAddr);

impl<S: Send + Sync> FromRequestParts<S> for PeerIp {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let ip = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ci| ci.0.ip())
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        Ok(Self(ip))
    }
}

// -----------------------------------------------------------------------------
// Route Handlers
// -----------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HealthResponse {
    ok: bool,
    protocol_version: &'static str,
    server_version: &'static str,
    host_name: String,
    requires_auth: bool,
}

async fn health(State(state): State<GatewayAppState>) -> Json<HealthResponse> {
    Json(HealthResponse {
        ok: true,
        protocol_version: PROTOCOL_VERSION,
        server_version: SERVER_VERSION,
        host_name: state.effective_host_name(),
        requires_auth: true,
    })
}

async fn pair_exchange(
    State(state): State<GatewayAppState>,
    PeerIp(peer_ip): PeerIp,
    uri: Uri,
    ApiJson(req): ApiJson<PairExchangeRequest>,
) -> ApiResult<impl IntoResponse> {
    if has_forbidden_token_query(&uri) {
        return Err(ApiError::unauthorized(
            "Permanent tokens must not be passed in URL query parameters",
        ));
    }

    match state.auth.exchange_pairing(peer_ip, req) {
        Ok(mut res) => {
            res.host_name = state.effective_host_name();
            Ok(Json(res))
        }
        Err(PairExchangeFailure::RateLimited) => Err(ApiError::rate_limited(
            "Too many failed pairing attempts; try again later",
        )),
        Err(PairExchangeFailure::InvalidInput(msg)) => Err(ApiError::invalid_input(msg)),
        Err(PairExchangeFailure::Unauthorized(msg)) => Err(ApiError::unauthorized(msg)),
        Err(PairExchangeFailure::Internal(msg)) => Err(ApiError::internal(msg)),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MeResponse {
    device_id: String,
    device_name: String,
    platform: DevicePlatform,
    host_name: String,
    server_version: &'static str,
    protocol_version: &'static str,
    capabilities: &'static [&'static str],
}

async fn me(
    State(state): State<GatewayAppState>,
    RequireAuth(device): RequireAuth,
) -> Json<MeResponse> {
    Json(MeResponse {
        device_id: device.device_id,
        device_name: device.device_name,
        platform: device.platform,
        host_name: state.effective_host_name(),
        server_version: SERVER_VERSION,
        protocol_version: PROTOCOL_VERSION,
        capabilities: CAPABILITIES,
    })
}

async fn revoke_self(
    State(state): State<GatewayAppState>,
    RequireAuth(device): RequireAuth,
) -> ApiResult<StatusCode> {
    state
        .auth
        .revoke_device(&device.device_id)
        .map_err(|err| ApiError::internal(err.to_string()))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn provider_list(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
) -> ApiResult<Json<Vec<braid_protocol::ProviderInfo>>> {
    Ok(Json(state.core.provider_list().await?))
}

async fn provider_probe(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(provider_id): ApiPath<String>,
) -> ApiResult<Json<braid_protocol::ProviderInfo>> {
    Ok(Json(state.core.provider_probe(&provider_id).await?))
}

#[derive(Deserialize)]
struct ProviderModelsQuery {
    #[serde(default)]
    fresh: Option<String>,
}

async fn provider_models(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(provider_id): ApiPath<String>,
    ApiQuery(query): ApiQuery<ProviderModelsQuery>,
) -> ApiResult<Json<Vec<braid_protocol::ModelInfo>>> {
    let fresh = parse_optional_bool("fresh", query.fresh.as_deref())?;
    Ok(Json(state.core.provider_models(&provider_id, fresh).await?))
}

async fn workspace_list(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
) -> ApiResult<Json<Vec<braid_protocol::Workspace>>> {
    Ok(Json(state.core.workspace_list().await?))
}

async fn workspace_branches(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(workspace_id): ApiPath<String>,
) -> ApiResult<Json<braid_protocol::GitBranchList>> {
    Ok(Json(
        state.core.workspace_git_branches(&workspace_id).await?,
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TasksListQuery {
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    provider: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    archived: Option<String>,
    #[serde(default)]
    query: Option<String>,
}

async fn task_list(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiQuery(query): ApiQuery<TasksListQuery>,
) -> ApiResult<Json<Vec<TaskSnapshot>>> {
    let status = match non_empty(query.status) {
        Some(raw) => {
            let parsed: TaskStatus = serde_json::from_value(serde_json::Value::String(raw.clone()))
                .map_err(|_| ApiError::invalid_input(format!("invalid task status '{raw}'")))?;
            Some(parsed)
        }
        None => None,
    };
    let archived = parse_optional_bool("archived", query.archived.as_deref())?;

    let filter = TaskFilter {
        workspace_id: non_empty(query.workspace_id),
        provider: non_empty(query.provider),
        status,
        archived,
        query: non_empty(query.query),
    };

    let snapshots = state
        .core
        .store()
        .tasks()
        .list_with_activity(Some(filter))
        .await?;
    Ok(Json(snapshots))
}

async fn task_create(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiJson(input): ApiJson<CreateTaskInput>,
) -> ApiResult<(StatusCode, Json<TaskSnapshot>)> {
    let task = state.core.task_create(input).await?;
    let snapshot = state
        .core
        .store()
        .tasks()
        .with_activity(task.clone())
        .await
        .unwrap_or(TaskSnapshot {
            task,
            last_activity: None,
        });
    Ok((StatusCode::CREATED, Json(snapshot)))
}

async fn task_get(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
) -> ApiResult<Json<TaskSnapshot>> {
    let snapshot = state
        .core
        .store()
        .tasks()
        .get_with_activity(&task_id)
        .await?
        .ok_or_else(|| ApiError::not_found(format!("Task '{task_id}' not found")))?;
    Ok(Json(snapshot))
}

async fn task_update(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
    ApiJson(patch): ApiJson<TaskPatch>,
) -> ApiResult<Json<TaskSnapshot>> {
    let task = state.core.task_update(&task_id, patch).await?;
    let snapshot = state
        .core
        .store()
        .tasks()
        .with_activity(task.clone())
        .await
        .unwrap_or(TaskSnapshot {
            task,
            last_activity: None,
        });
    Ok(Json(snapshot))
}

async fn task_delete(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
) -> ApiResult<StatusCode> {
    state.core.task_delete(&task_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TaskEventsQuery {
    #[serde(default)]
    after_seq: Option<String>,
    #[serde(default)]
    limit: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskEventsResponse {
    events: Vec<TaskEventEnvelope>,
    last_seq: u64,
    has_more: bool,
}

async fn task_events(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
    ApiQuery(query): ApiQuery<TaskEventsQuery>,
) -> ApiResult<Json<TaskEventsResponse>> {
    let after_seq = match non_empty(query.after_seq) {
        Some(raw) => raw
            .parse::<u64>()
            .map_err(|_| ApiError::invalid_input(format!("invalid afterSeq '{raw}'")))?,
        None => 0,
    };
    let limit = match non_empty(query.limit) {
        Some(raw) => {
            let parsed = raw
                .parse::<u32>()
                .map_err(|_| ApiError::invalid_input(format!("invalid limit '{raw}'")))?;
            if parsed == 0 {
                return Err(ApiError::invalid_input("limit must be at least 1"));
            }
            parsed.min(MAX_EVENTS_LIMIT)
        }
        None => DEFAULT_EVENTS_LIMIT,
    };

    let task = state.core.task_get(&task_id).await?;
    let mut events = state
        .core
        .store()
        .events()
        .after(&task_id, after_seq, limit.saturating_add(1))
        .await?;

    let has_more = events.len() > limit as usize;
    if has_more {
        events.truncate(limit as usize);
    }

    let returned_max = events.last().map(|env| env.seq).unwrap_or(after_seq);
    let last_seq = task.last_event_seq.max(returned_max).max(after_seq);

    Ok(Json(TaskEventsResponse {
        events,
        last_seq,
        has_more,
    }))
}

#[derive(Deserialize)]
struct PromptBody {
    content: Vec<ContentBlock>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PromptResponse {
    turn_id: String,
}

async fn task_prompt(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
    ApiJson(body): ApiJson<PromptBody>,
) -> ApiResult<Json<PromptResponse>> {
    if body.content.is_empty() {
        return Err(ApiError::invalid_input("content must not be empty"));
    }
    let turn_id = state.core.task_prompt(&task_id, body.content).await?;
    Ok(Json(PromptResponse { turn_id }))
}

async fn task_cancel(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
) -> ApiResult<StatusCode> {
    state.core.task_cancel(&task_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn task_retry(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
) -> ApiResult<StatusCode> {
    state.core.task_retry(&task_id).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct SetModelBody {
    model: String,
}

async fn task_set_model(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
    ApiJson(body): ApiJson<SetModelBody>,
) -> ApiResult<StatusCode> {
    let model = body.model.trim();
    if model.is_empty() {
        return Err(ApiError::invalid_input("model must not be empty"));
    }
    state.core.task_set_model(&task_id, model).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct SetModeBody {
    mode: String,
}

async fn task_set_mode(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
    ApiJson(body): ApiJson<SetModeBody>,
) -> ApiResult<StatusCode> {
    let mode = body.mode.trim();
    if mode.is_empty() {
        return Err(ApiError::invalid_input("mode must not be empty"));
    }
    state.core.task_set_mode(&task_id, mode).await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct SetEffortBody {
    effort: Option<Effort>,
}

async fn task_set_effort(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
    ApiJson(body): ApiJson<SetEffortBody>,
) -> ApiResult<StatusCode> {
    state.core.task_set_effort(&task_id, body.effort).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn approvals_pending(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
) -> ApiResult<Json<Vec<braid_protocol::PendingApproval>>> {
    Ok(Json(state.core.approval_list_pending().await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApprovalRespondBody {
    option_id: String,
}

async fn approval_respond(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath((task_id, request_id)): ApiPath<(String, String)>,
    ApiJson(body): ApiJson<ApprovalRespondBody>,
) -> ApiResult<StatusCode> {
    let option_id = body.option_id.trim();
    if option_id.is_empty() {
        return Err(ApiError::invalid_input("optionId must not be empty"));
    }
    state
        .core
        .approval_respond(&task_id, &request_id, option_id)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn questions_pending(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
) -> ApiResult<Json<Vec<PendingQuestion>>> {
    Ok(Json(state.core.question_list_pending().await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuestionRespondBody {
    #[serde(default)]
    answers: Vec<QuestionAnswer>,
    #[serde(default)]
    dismissed: bool,
}

async fn question_respond(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath((task_id, request_id)): ApiPath<(String, String)>,
    ApiJson(body): ApiJson<QuestionRespondBody>,
) -> ApiResult<StatusCode> {
    state
        .core
        .question_respond(&task_id, &request_id, body.answers, body.dismissed)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn task_diff(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
) -> ApiResult<Json<Vec<braid_protocol::FileDiffSummary>>> {
    Ok(Json(state.core.diff_task(&task_id).await?))
}

#[derive(Deserialize)]
struct DiffFileQuery {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    scope: Option<String>,
}

async fn task_diff_file(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
    ApiQuery(query): ApiQuery<DiffFileQuery>,
) -> ApiResult<Json<braid_protocol::FileDiff>> {
    let path = non_empty(query.path)
        .ok_or_else(|| ApiError::invalid_input("query parameter 'path' is required"))?;
    let raw_scope = non_empty(query.scope).unwrap_or_else(|| "task".to_owned());
    let resolved_scope = if let Some(turn_id) = raw_scope.strip_prefix("turn:") {
        let trimmed = turn_id.trim();
        if trimmed.is_empty() {
            return Err(ApiError::invalid_input(
                "scope 'turn:<turnId>' requires a non-empty turnId",
            ));
        }
        trimmed
    } else {
        raw_scope.as_str()
    };

    Ok(Json(
        state
            .core
            .diff_file(&task_id, &path, resolved_scope)
            .await?,
    ))
}

#[derive(Deserialize)]
struct FileReadQuery {
    #[serde(default)]
    path: Option<String>,
}

async fn task_file_read(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(task_id): ApiPath<String>,
    ApiQuery(query): ApiQuery<FileReadQuery>,
) -> ApiResult<Json<braid_protocol::FileReadResult>> {
    let path = non_empty(query.path)
        .ok_or_else(|| ApiError::invalid_input("query parameter 'path' is required"))?;
    Ok(Json(state.core.file_read(&task_id, &path).await?))
}

async fn comparison_list(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
) -> ApiResult<Json<Vec<braid_protocol::Comparison>>> {
    Ok(Json(state.core.compare_list().await?))
}

async fn comparison_get(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(comparison_id): ApiPath<String>,
) -> ApiResult<Json<braid_protocol::Comparison>> {
    Ok(Json(state.core.compare_get(&comparison_id).await?))
}

async fn comparison_create(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiJson(input): ApiJson<CreateComparisonInput>,
) -> ApiResult<(StatusCode, Json<braid_protocol::Comparison>)> {
    let created = state.core.compare_create(input).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

const fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdoptComparisonBody {
    #[serde(default)]
    comparison_id: Option<String>,
    winner_task_id: String,
    #[serde(default)]
    merge_strategy: Option<MergeStrategy>,
    #[serde(default = "default_true")]
    cleanup_winner_worktree: bool,
    #[serde(default = "default_true")]
    discard_losers: bool,
    #[serde(default = "default_true")]
    archive_losers: bool,
}

async fn comparison_adopt(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(comparison_id): ApiPath<String>,
    ApiJson(body): ApiJson<AdoptComparisonBody>,
) -> ApiResult<Json<braid_protocol::AdoptComparisonResult>> {
    if let Some(body_id) = body.comparison_id.as_deref()
        && body_id != comparison_id
    {
        return Err(ApiError::invalid_input(
            "comparisonId in request body does not match URL path",
        ));
    }
    let input = AdoptComparisonInput {
        comparison_id,
        winner_task_id: body.winner_task_id,
        merge_strategy: body.merge_strategy,
        cleanup_winner_worktree: body.cleanup_winner_worktree,
        discard_losers: body.discard_losers,
        archive_losers: body.archive_losers,
    };
    Ok(Json(state.core.compare_adopt(input).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscardComparisonBody {
    #[serde(default)]
    comparison_id: Option<String>,
    #[serde(default = "default_true")]
    archive_tasks: bool,
}

async fn comparison_discard(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiPath(comparison_id): ApiPath<String>,
    ApiJson(body): ApiJson<DiscardComparisonBody>,
) -> ApiResult<Json<braid_protocol::AdoptComparisonResult>> {
    if let Some(body_id) = body.comparison_id.as_deref()
        && body_id != comparison_id
    {
        return Err(ApiError::invalid_input(
            "comparisonId in request body does not match URL path",
        ));
    }
    let input = DiscardComparisonInput {
        comparison_id,
        archive_tasks: body.archive_tasks,
    };
    Ok(Json(state.core.compare_discard(input).await?))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    workspace_id: Option<String>,
    #[serde(default)]
    limit: Option<String>,
}

async fn search(
    State(state): State<GatewayAppState>,
    RequireAuth(_): RequireAuth,
    ApiQuery(query): ApiQuery<SearchQuery>,
) -> ApiResult<Json<Vec<braid_protocol::SearchHit>>> {
    let q = query.q.unwrap_or_default();
    let workspace_id = non_empty(query.workspace_id);
    let limit = match non_empty(query.limit) {
        Some(raw) => Some(
            raw.parse::<u32>()
                .map_err(|_| ApiError::invalid_input(format!("invalid limit '{raw}'")))?,
        ),
        None => Some(30),
    };
    let hits = state
        .core
        .store()
        .search(&q, workspace_id.as_deref(), limit)
        .await?;
    Ok(Json(hits))
}

async fn not_found_fallback(_headers: HeaderMap, uri: Uri) -> ApiError {
    ApiError::not_found(format!("Endpoint '{}' not found", uri.path()))
}

fn non_empty(value: Option<String>) -> Option<String> {
    value.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty())
}

fn parse_optional_bool(name: &str, raw: Option<&str>) -> ApiResult<Option<bool>> {
    let Some(val) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if val.eq_ignore_ascii_case("true") || val == "1" {
        Ok(Some(true))
    } else if val.eq_ignore_ascii_case("false") || val == "0" {
        Ok(Some(false))
    } else {
        Err(ApiError::invalid_input(format!(
            "invalid boolean value '{val}' for query parameter '{name}'"
        )))
    }
}
