//! End-to-end HTTP REST, WebSocket, pairing, revocation, lag, and CLI smoke tests for `braid-server`.

use std::collections::HashSet;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use axum::http::StatusCode;
use braid_core::BraidCore;
use braid_core::error::{BraidError, Result as CoreResult};
use braid_core::provider::{EventSink, Provider, ProviderSession, SessionSpec};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, Effort, FileChangeKind, ModelInfo,
    ProviderCapabilities, ProviderId, ProviderInfo, ProviderStatus, ProviderUsage, TaskEvent,
    TaskStatus,
};
use braid_provider_mock::MockProvider;
use braid_server::pairing::percent_encode;
use braid_server::{
    ACCESS_TOKEN_PREFIX, AuthService, BindMode, GatewayConfig, GatewayStateStore, HeadlessRuntime,
    PairExchangeRateLimiter, RemoteGateway, WS_CLOSE_UNAUTHORIZED, parse_pairing_uri,
};
use braid_store::Store;
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Minimal proxy-free HTTP/1.1 client over loopback `TcpStream` for deterministic tests.
struct HttpResp {
    status: StatusCode,
    body: Vec<u8>,
}

impl HttpResp {
    fn status(&self) -> StatusCode {
        self.status
    }

    fn json<T: DeserializeOwned>(&self) -> T {
        serde_json::from_slice(&self.body).unwrap_or_else(|err| {
            panic!(
                "failed to parse JSON ({err}); status={}; body={}",
                self.status,
                String::from_utf8_lossy(&self.body)
            )
        })
    }
}

#[derive(Clone, Default)]
struct TestClient;

impl TestClient {
    async fn send_raw(
        &self,
        method: &str,
        url: &str,
        bearer: Option<&str>,
        body: Option<Vec<u8>>,
    ) -> HttpResp {
        let rest = url
            .strip_prefix("http://")
            .unwrap_or_else(|| panic!("expected http:// URL, got {url}"));
        let (host_port, path_and_query) = match rest.find('/') {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, "/"),
        };

        let mut stream = TcpStream::connect(host_port)
            .await
            .unwrap_or_else(|err| panic!("connect {host_port} failed: {err}"));

        let body_bytes = body.unwrap_or_default();
        let mut req = format!(
            "{method} {path_and_query} HTTP/1.1\r\nHost: {host_port}\r\nConnection: close\r\n"
        );
        if let Some(token) = bearer {
            req.push_str(&format!("Authorization: Bearer {token}\r\n"));
        }
        if !body_bytes.is_empty() {
            req.push_str("Content-Type: application/json\r\n");
            req.push_str(&format!("Content-Length: {}\r\n", body_bytes.len()));
        }
        req.push_str("\r\n");

        stream.write_all(req.as_bytes()).await.unwrap();
        if !body_bytes.is_empty() {
            stream.write_all(&body_bytes).await.unwrap();
        }
        stream.flush().await.unwrap();

        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();

        let header_end = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .unwrap_or_else(|| panic!("invalid HTTP response: {}", String::from_utf8_lossy(&raw)));
        let head = String::from_utf8_lossy(&raw[..header_end]);
        let mut lines = head.lines();
        let status_line = lines.next().expect("status line");
        let code: u16 = status_line
            .split_whitespace()
            .nth(1)
            .expect("status code")
            .parse()
            .expect("numeric status code");
        let status = StatusCode::from_u16(code).expect("valid status code");

        let is_chunked = lines.any(|line| {
            let lower = line.to_ascii_lowercase();
            lower.starts_with("transfer-encoding:") && lower.contains("chunked")
        });
        let raw_body = &raw[header_end + 4..];
        let body = if is_chunked {
            decode_chunked(raw_body)
        } else {
            raw_body.to_vec()
        };

        HttpResp { status, body }
    }

    async fn get(&self, url: &str, bearer: Option<&str>) -> HttpResp {
        self.send_raw("GET", url, bearer, None).await
    }

    async fn post_empty(&self, url: &str, bearer: Option<&str>) -> HttpResp {
        self.send_raw("POST", url, bearer, None).await
    }

    async fn post_json<B: Serialize>(&self, url: &str, bearer: Option<&str>, body: &B) -> HttpResp {
        let bytes = serde_json::to_vec(body).unwrap();
        self.send_raw("POST", url, bearer, Some(bytes)).await
    }

    async fn patch_json<B: Serialize>(
        &self,
        url: &str,
        bearer: Option<&str>,
        body: &B,
    ) -> HttpResp {
        let bytes = serde_json::to_vec(body).unwrap();
        self.send_raw("PATCH", url, bearer, Some(bytes)).await
    }

    async fn delete(&self, url: &str, bearer: Option<&str>) -> HttpResp {
        self.send_raw("DELETE", url, bearer, None).await
    }
}

fn decode_chunked(mut data: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(pos) = data.windows(2).position(|w| w == b"\r\n") {
        let size_hex = std::str::from_utf8(&data[..pos]).unwrap().trim();
        let size_hex = size_hex.split(';').next().unwrap_or(size_hex);
        let size = usize::from_str_radix(size_hex, 16).unwrap_or(0);
        data = &data[pos + 2..];
        if size == 0 {
            break;
        }
        let take = size.min(data.len());
        out.extend_from_slice(&data[..take]);
        data = &data[take..];
        if data.starts_with(b"\r\n") {
            data = &data[2..];
        }
    }
    out
}

/// Custom provider with a colon in its ID (`acp:colon-test`) and mutating probe
/// output so tests verify URL-decoded provider IDs and trigger fast in-memory `Lagged` frames.
struct ColonBurstProvider {
    id: String,
    counter: AtomicU64,
}

impl ColonBurstProvider {
    fn new(id: &str) -> Self {
        Self {
            id: id.to_owned(),
            counter: AtomicU64::new(0),
        }
    }
}

#[async_trait]
impl Provider for ColonBurstProvider {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        "Colon Burst Provider"
    }

    async fn probe(&self) -> ProviderInfo {
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        ProviderInfo {
            id: self.id.clone(),
            display_name: self.display_name().to_owned(),
            status: ProviderStatus::Ready,
            version: Some(format!("1.0.{n}")),
            executable: Some("mock://colon".to_owned()),
            capabilities: ProviderCapabilities {
                load_session: false,
                set_model: false,
                set_mode: false,
                images: false,
                slash_commands: false,
                plan: false,
                usage: false,
            },
            status_detail: Some(format!("probe-{n}")),
        }
    }

    async fn list_models(&self) -> CoreResult<Vec<ModelInfo>> {
        Ok(vec![ModelInfo {
            id: "colon-model".into(),
            display_name: "Colon Model".into(),
            efforts: vec![Effort::Medium],
            is_default: true,
        }])
    }

    async fn usage(&self) -> CoreResult<Option<ProviderUsage>> {
        Ok(None)
    }

    async fn start(
        &self,
        _spec: SessionSpec,
        _sink: EventSink,
    ) -> CoreResult<Box<dyn ProviderSession>> {
        Err(BraidError::not_implemented("ColonBurstProvider::start"))
    }

    async fn resume(
        &self,
        _spec: SessionSpec,
        _provider_session_id: &str,
        _sink: EventSink,
    ) -> CoreResult<Box<dyn ProviderSession>> {
        Err(BraidError::not_implemented("ColonBurstProvider::resume"))
    }
}

async fn setup_gateway(
    rate_limit_max_failures: usize,
) -> (
    tempfile::TempDir,
    Arc<BraidCore>,
    RemoteGateway,
    String,
    String,
) {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    let ws_dir = dir.path().join("工作区 repo");
    std::fs::create_dir_all(&ws_dir).expect("create ws_dir");

    let store = Store::open_in(&data_dir).await.expect("open store");
    let core = Arc::new(BraidCore::with_git(store, None));
    core.register_provider(Arc::new(MockProvider::new().with_speed(100.0)));
    core.register_provider(Arc::new(ColonBurstProvider::new("acp:colon-test")));

    let workspace = core
        .workspace_add(ws_dir.to_str().unwrap())
        .await
        .expect("add workspace");

    let state_store = Arc::new(GatewayStateStore::open(&data_dir).expect("open gateway store"));
    let auth = Arc::new(AuthService::with_rate_limiter(
        state_store,
        PairExchangeRateLimiter::new(Duration::from_secs(60), rate_limit_max_failures),
    ));
    let gateway = RemoteGateway::with_auth(Arc::clone(&core), auth);
    let cfg = GatewayConfig {
        enabled: true,
        bind_mode: BindMode::Tailscale,
        custom_bind_ip: None,
        port: 0,
        host_name: Some("Braid-Test-Host".into()),
        allow_lan: false,
    };
    let status = gateway
        .start_with_config(cfg, None)
        .await
        .expect("start gateway");
    assert!(status.running);
    assert!(status.fallback_to_loopback);
    let base_url = status.base_url.expect("base_url");
    assert!(base_url.starts_with("http://127.0.0.1:"));

    (dir, core, gateway, base_url, workspace.id)
}

async fn pair_device(
    client: &TestClient,
    gateway: &RemoteGateway,
    base_url: &str,
    device_name: &str,
) -> (String, String) {
    let ticket = gateway.create_pairing(Some(300), None).expect("pairing");
    let resp = client
        .post_json(
            &format!("{base_url}/api/v1/pair/exchange"),
            None,
            &json!({
                "code": ticket.code,
                "deviceName": device_name,
                "platform": "android",
                "appVersion": "0.4.0"
            }),
        )
        .await;
    assert_eq!(resp.status(), StatusCode::OK);
    let body: Value = resp.json();
    let device_id = body["deviceId"].as_str().unwrap().to_owned();
    let token = body["accessToken"].as_str().unwrap().to_owned();
    assert!(token.starts_with(ACCESS_TOKEN_PREFIX));
    (device_id, token)
}

async fn connect_ws(base_url: &str, bearer: Option<&str>, query: Option<&str>) -> WsStream {
    let ws_base = base_url.replacen("http://", "ws://", 1);
    let url = match query {
        Some(q) => format!("{ws_base}/ws/v1/events?{q}"),
        None => format!("{ws_base}/ws/v1/events"),
    };
    let mut req = url.into_client_request().expect("ws request");
    if let Some(token) = bearer {
        req.headers_mut().insert(
            "Authorization",
            format!("Bearer {token}").parse().expect("auth header"),
        );
    }
    let (stream, _resp) = tokio_tungstenite::connect_async(req)
        .await
        .expect("connect ws");
    stream
}

async fn recv_ws_json(ws: &mut WsStream) -> Value {
    let msg = tokio::time::timeout(Duration::from_secs(5), ws.next())
        .await
        .expect("ws frame timeout")
        .expect("ws stream open")
        .expect("ws message ok");
    match msg {
        WsMessage::Text(text) => serde_json::from_str(&text).expect("valid json frame"),
        other => panic!("expected Text frame, got {other:?}"),
    }
}

async fn wait_for_task_status(
    client: &TestClient,
    base_url: &str,
    token: &str,
    task_id: &str,
    expected: TaskStatus,
) -> Value {
    let expected_str = serde_json::to_value(expected).unwrap();
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let resp = client
            .get(&format!("{base_url}/api/v1/tasks/{task_id}"), Some(token))
            .await;
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value = resp.json();
        if body["status"] == expected_str {
            return body;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for task {task_id} status {expected_str}, last was {}",
            body["status"]
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

#[tokio::test]
async fn public_health_auth_guard_query_token_rejection_and_rate_limiting() {
    let (dir, core, gateway, base_url, _ws_id) = setup_gateway(3).await;
    let client = TestClient;

    // 1. Unauthenticated /api/v1/health succeeds
    let health_resp = client.get(&format!("{base_url}/api/v1/health"), None).await;
    assert_eq!(health_resp.status(), StatusCode::OK);
    let health: Value = health_resp.json();
    assert_eq!(health["ok"], true);
    assert_eq!(health["protocolVersion"], "1");
    assert_eq!(health["hostName"], "Braid-Test-Host");
    assert_eq!(health["requiresAuth"], true);

    // 2. Protected routes reject unauthenticated requests with 401 JSON
    let unauth = client.get(&format!("{base_url}/api/v1/tasks"), None).await;
    assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);
    let unauth_body: Value = unauth.json();
    assert_eq!(unauth_body["code"], "unauthorized");

    // 3. Pair device & verify zero plaintext secrets on disk
    let ticket = gateway.create_pairing(Some(300), None).unwrap();
    let parsed_uri = parse_pairing_uri(&ticket.uri).expect("valid QR URI");
    assert_eq!(parsed_uri.version, "1");
    assert_eq!(parsed_uri.url, base_url);
    assert_eq!(parsed_uri.code, ticket.code);
    assert_eq!(parsed_uri.host.as_deref(), Some("Braid-Test-Host"));

    let exchange = client
        .post_json(
            &format!("{base_url}/api/v1/pair/exchange"),
            None,
            &json!({
                "code": ticket.code,
                "deviceName": "Pixel 9",
                "platform": "android",
                "appVersion": "0.4.0"
            }),
        )
        .await;
    assert_eq!(exchange.status(), StatusCode::OK);
    let exchange_body: Value = exchange.json();
    let token = exchange_body["accessToken"].as_str().unwrap().to_owned();

    let state_json =
        std::fs::read_to_string(dir.path().join("data").join("remote-gateway.json")).unwrap();
    assert!(!state_json.contains(&ticket.code));
    assert!(!state_json.contains(&token));

    // 4. Permanent token in URL query MUST be rejected (with or without Bearer header)
    let query_only = client
        .get(&format!("{base_url}/api/v1/me?token={token}"), None)
        .await;
    assert_eq!(query_only.status(), StatusCode::UNAUTHORIZED);

    let query_plus_header = client
        .get(
            &format!("{base_url}/api/v1/me?accessToken={token}"),
            Some(&token),
        )
        .await;
    assert_eq!(query_plus_header.status(), StatusCode::UNAUTHORIZED);

    // 5. Pairing rate limit returns 429 rate_limited after 3 failed attempts
    for _ in 0..3 {
        let bad = client
            .post_json(
                &format!("{base_url}/api/v1/pair/exchange"),
                None,
                &json!({
                    "code": "AAAA-BBBB-CCCC-DDDD",
                    "deviceName": "Attacker",
                    "platform": "other"
                }),
            )
            .await;
        assert_eq!(bad.status(), StatusCode::UNAUTHORIZED);
    }
    let throttled = client
        .post_json(
            &format!("{base_url}/api/v1/pair/exchange"),
            None,
            &json!({
                "code": "AAAA-BBBB-CCCC-DDDD",
                "deviceName": "Attacker",
                "platform": "other"
            }),
        )
        .await;
    assert_eq!(throttled.status(), StatusCode::TOO_MANY_REQUESTS);
    let throttled_body: Value = throttled.json();
    assert_eq!(throttled_body["code"], "rate_limited");

    gateway.stop().await.unwrap();
    core.shutdown().await;
}

#[tokio::test]
async fn full_rest_api_routes_pagination_approvals_diff_files_comparisons_and_search() {
    let (dir, core, gateway, base_url, ws_id) = setup_gateway(10).await;
    let ws_path = dir.path().join("工作区 repo");
    let docs_dir = ws_path.join("docs");
    std::fs::create_dir_all(&docs_dir).unwrap();
    std::fs::write(docs_dir.join("说明 文档.md"), "# 远控网关\n测试内容\n").unwrap();

    let client = TestClient;
    let (device_id, token) = pair_device(&client, &gateway, &base_url, "Galaxy S25").await;

    // GET /api/v1/me
    let me: Value = client
        .get(&format!("{base_url}/api/v1/me"), Some(&token))
        .await
        .json();
    assert_eq!(me["deviceId"], device_id);
    assert_eq!(me["deviceName"], "Galaxy S25");
    assert_eq!(me["platform"], "android");
    assert_eq!(
        me["capabilities"],
        json!([
            "tasks",
            "approvals",
            "diff",
            "compare",
            "search",
            "ws_events",
            "questions"
        ])
    );

    // Providers + URL-encoded providerId containing ':'
    let providers: Vec<Value> = client
        .get(&format!("{base_url}/api/v1/providers"), Some(&token))
        .await
        .json();
    assert!(providers.iter().any(|p| p["id"] == "mock"));
    assert!(providers.iter().any(|p| p["id"] == "acp:colon-test"));

    let probed_colon: Value = client
        .post_empty(
            &format!("{base_url}/api/v1/providers/acp%3Acolon-test/probe"),
            Some(&token),
        )
        .await
        .json();
    assert_eq!(probed_colon["id"], "acp:colon-test");
    assert_eq!(probed_colon["status"], "ready");

    let models: Vec<Value> = client
        .get(
            &format!("{base_url}/api/v1/providers/mock/models?fresh=true"),
            Some(&token),
        )
        .await
        .json();
    assert!(!models.is_empty());

    // Workspaces
    let workspaces: Vec<Value> = client
        .get(&format!("{base_url}/api/v1/workspaces"), Some(&token))
        .await
        .json();
    assert_eq!(workspaces.len(), 1);
    assert_eq!(workspaces[0]["id"], ws_id);

    // POST /api/v1/tasks (201) -> basic-chat
    let create_resp = client
        .post_json(
            &format!("{base_url}/api/v1/tasks"),
            Some(&token),
            &CreateTaskInput {
                workspace_id: ws_id.clone(),
                provider: "mock".into(),
                model: Some("mock-fast".into()),
                mode: Some("default".into()),
                effort: Some(Effort::Medium),
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("远控全链路测试任务".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "/mock basic-chat".into(),
                }],
            },
        )
        .await;
    assert_eq!(create_resp.status(), StatusCode::CREATED);
    let created: Value = create_resp.json();
    let task_id = created["id"].as_str().unwrap().to_owned();

    let completed =
        wait_for_task_status(&client, &base_url, &token, &task_id, TaskStatus::Idle).await;
    assert!(completed["lastEventSeq"].as_u64().unwrap() >= 5);

    // GET /api/v1/tasks with empty optional query params
    let listed: Vec<Value> = client
        .get(
            &format!(
                "{base_url}/api/v1/tasks?workspaceId={ws_id}&provider=mock&status=&archived=false&query="
            ),
            Some(&token),
        )
        .await
        .json();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["id"], task_id);
    assert!(listed[0]["lastActivity"].as_str().is_some());

    // PATCH /api/v1/tasks/{taskId} + model/mode/effort
    let patched: Value = client
        .patch_json(
            &format!("{base_url}/api/v1/tasks/{task_id}"),
            Some(&token),
            &json!({ "pinned": true, "unread": false }),
        )
        .await
        .json();
    assert_eq!(patched["pinned"], true);
    assert_eq!(patched["unread"], false);

    assert_eq!(
        client
            .post_json(
                &format!("{base_url}/api/v1/tasks/{task_id}/model"),
                Some(&token),
                &json!({ "model": "mock-pro" }),
            )
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        client
            .post_json(
                &format!("{base_url}/api/v1/tasks/{task_id}/mode"),
                Some(&token),
                &json!({ "mode": "plan" }),
            )
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        client
            .post_json(
                &format!("{base_url}/api/v1/tasks/{task_id}/effort"),
                Some(&token),
                &json!({ "effort": "high" }),
            )
            .await
            .status(),
        StatusCode::NO_CONTENT
    );

    // GET /api/v1/tasks/{taskId}/events pagination (limit=2)
    let mut after_seq = 0u64;
    let mut collected_seqs = Vec::new();
    let mut pages = 0usize;
    let final_last_seq;
    loop {
        let page: Value = client
            .get(
                &format!("{base_url}/api/v1/tasks/{task_id}/events?afterSeq={after_seq}&limit=2"),
                Some(&token),
            )
            .await
            .json();
        let events = page["events"].as_array().unwrap();
        assert!(events.len() <= 2);
        for ev in events {
            let seq = ev["seq"].as_u64().unwrap();
            assert!(seq > after_seq);
            collected_seqs.push(seq);
            after_seq = seq;
        }
        pages += 1;
        if !page["hasMore"].as_bool().unwrap() {
            final_last_seq = page["lastSeq"].as_u64().unwrap();
            break;
        }
    }
    assert!(pages >= 2, "expected multiple pages for basic-chat events");
    assert_eq!(*collected_seqs.last().unwrap(), final_last_seq);

    // POST /api/v1/tasks/{taskId}/prompt -> /mock permission -> GET /approvals/pending -> respond
    let prompt_resp = client
        .post_json(
            &format!("{base_url}/api/v1/tasks/{task_id}/prompt"),
            Some(&token),
            &json!({
                "content": [{ "text": { "text": "/mock permission" } }]
            }),
        )
        .await;
    assert_eq!(prompt_resp.status(), StatusCode::OK);
    let prompt_body: Value = prompt_resp.json();
    assert!(prompt_body["turnId"].as_str().is_some());

    wait_for_task_status(
        &client,
        &base_url,
        &token,
        &task_id,
        TaskStatus::AwaitingApproval,
    )
    .await;

    let pending: Vec<Value> = client
        .get(
            &format!("{base_url}/api/v1/approvals/pending"),
            Some(&token),
        )
        .await
        .json();
    assert_eq!(pending.len(), 1);
    let request_id = pending[0]["requestId"].as_str().unwrap().to_owned();
    assert_eq!(pending[0]["taskId"], task_id);

    let approve_resp = client
        .post_json(
            &format!("{base_url}/api/v1/tasks/{task_id}/approvals/{request_id}/respond"),
            Some(&token),
            &json!({ "optionId": "allow" }),
        )
        .await;
    assert_eq!(approve_resp.status(), StatusCode::NO_CONTENT);

    wait_for_task_status(&client, &base_url, &token, &task_id, TaskStatus::Idle).await;

    // Interactive question endpoints are live (empty pending list + 404 for unknown requestId)
    let q_pending = client
        .get(
            &format!("{base_url}/api/v1/questions/pending"),
            Some(&token),
        )
        .await;
    assert_eq!(q_pending.status(), StatusCode::OK);
    assert_eq!(q_pending.json::<Vec<Value>>().len(), 0);

    let q_respond = client
        .post_json(
            &format!("{base_url}/api/v1/tasks/{task_id}/questions/q-missing/respond"),
            Some(&token),
            &json!({ "answers": [] }),
        )
        .await;
    assert_eq!(q_respond.status(), StatusCode::NOT_FOUND);
    assert_eq!(q_respond.json::<Value>()["code"], "not_found");

    // Diff & File preview (including CJK + space path and path-escape rejection)
    let turns = core.store().turns().list_by_task(&task_id).await.unwrap();
    let first_turn_id = turns[0].id.clone();
    core.store()
        .events()
        .append(
            &task_id,
            vec![(
                Some(first_turn_id.clone()),
                TaskEvent::FileChanged {
                    item_id: "fc-test".into(),
                    path: "docs/说明 文档.md".into(),
                    change: FileChangeKind::Modified,
                    unified_diff: Some(
                        "--- a/docs/说明 文档.md\n+++ b/docs/说明 文档.md\n@@ -1 +1,2 @@\n # 远控网关\n+新增一行\n"
                            .into(),
                    ),
                },
                1_796_905_000_000,
            )],
        )
        .await
        .unwrap();

    let diff_list: Vec<Value> = client
        .get(
            &format!("{base_url}/api/v1/tasks/{task_id}/diff"),
            Some(&token),
        )
        .await
        .json();
    assert_eq!(diff_list.len(), 1);
    assert_eq!(diff_list[0]["path"], "docs/说明 文档.md");

    let diff_file: Value = client
        .get(
            &format!(
                "{base_url}/api/v1/tasks/{task_id}/diff/file?path={}&scope={}",
                percent_encode("docs/说明 文档.md"),
                percent_encode(&format!("turn:{first_turn_id}")),
            ),
            Some(&token),
        )
        .await
        .json();
    assert!(diff_file["unified"].as_str().unwrap().contains("+新增一行"));

    let file_read: Value = client
        .get(
            &format!(
                "{base_url}/api/v1/tasks/{task_id}/files/read?path={}",
                percent_encode("docs/说明 文档.md"),
            ),
            Some(&token),
        )
        .await
        .json();
    assert_eq!(file_read["binary"], false);
    assert!(file_read["text"].as_str().unwrap().contains("远控网关"));

    let escape = client
        .get(
            &format!(
                "{base_url}/api/v1/tasks/{task_id}/files/read?path={}",
                percent_encode("../outside.txt"),
            ),
            Some(&token),
        )
        .await;
    assert_eq!(escape.status(), StatusCode::BAD_REQUEST);
    assert_eq!(escape.json::<Value>()["code"], "invalid_path");

    // Non-Git workspace branches returns 503 when Git is unavailable and 404 for unknown workspace
    let branches_resp = client
        .get(
            &format!("{base_url}/api/v1/workspaces/{ws_id}/branches"),
            Some(&token),
        )
        .await;
    assert_eq!(branches_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        branches_resp.json::<Value>()["code"],
        "provider_unavailable"
    );

    let missing_branches = client
        .get(
            &format!("{base_url}/api/v1/workspaces/does-not-exist/branches"),
            Some(&token),
        )
        .await;
    assert_eq!(missing_branches.status(), StatusCode::NOT_FOUND);
    assert_eq!(missing_branches.json::<Value>()["code"], "not_found");

    // Cancel route verification (start /mock permission so turn stays active, then cancel)
    let cancel_task: Value = client
        .post_json(
            &format!("{base_url}/api/v1/tasks"),
            Some(&token),
            &CreateTaskInput {
                workspace_id: ws_id.clone(),
                provider: "mock".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("Cancel Route Test".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "/mock permission".into(),
                }],
            },
        )
        .await
        .json();
    let cancel_task_id = cancel_task["id"].as_str().unwrap().to_owned();
    wait_for_task_status(
        &client,
        &base_url,
        &token,
        &cancel_task_id,
        TaskStatus::AwaitingApproval,
    )
    .await;
    assert_eq!(
        client
            .post_empty(
                &format!("{base_url}/api/v1/tasks/{cancel_task_id}/cancel"),
                Some(&token),
            )
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    wait_for_task_status(
        &client,
        &base_url,
        &token,
        &cancel_task_id,
        TaskStatus::Cancelled,
    )
    .await;

    // Search
    let hits: Vec<Value> = client
        .get(
            &format!(
                "{base_url}/api/v1/search?q={}&workspaceId={}",
                percent_encode("远控全链路"),
                percent_encode(&ws_id),
            ),
            Some(&token),
        )
        .await
        .json();
    assert!(hits.iter().any(|h| h["taskId"] == task_id));

    // Crash -> retry route verification
    let crash_task: Value = client
        .post_json(
            &format!("{base_url}/api/v1/tasks"),
            Some(&token),
            &CreateTaskInput {
                workspace_id: ws_id.clone(),
                provider: "mock".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::FullAuto,
                use_worktree: false,
                base_branch: None,
                title: Some("Crash Retry Test".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "/mock crash".into(),
                }],
            },
        )
        .await
        .json();
    let crash_task_id = crash_task["id"].as_str().unwrap().to_owned();
    wait_for_task_status(
        &client,
        &base_url,
        &token,
        &crash_task_id,
        TaskStatus::Failed,
    )
    .await;
    assert_eq!(
        client
            .post_empty(
                &format!("{base_url}/api/v1/tasks/{crash_task_id}/retry"),
                Some(&token),
            )
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    wait_for_task_status(&client, &base_url, &token, &crash_task_id, TaskStatus::Idle).await;

    // Multi-Agent Comparisons: create -> list -> get -> discard
    let cmp_resp = client
        .post_json(
            &format!("{base_url}/api/v1/comparisons"),
            Some(&token),
            &json!({
                "workspaceId": ws_id,
                "title": "双候选对比",
                "approvalPolicy": "fullAuto",
                "useWorktree": false,
                "initialPrompt": [{ "text": { "text": "/mock basic-chat" } }],
                "candidates": [
                    { "provider": "mock", "model": "mock-fast", "label": "Fast" },
                    { "provider": "mock", "model": "mock-pro", "label": "Pro" }
                ]
            }),
        )
        .await;
    assert_eq!(cmp_resp.status(), StatusCode::CREATED);
    let cmp: Value = cmp_resp.json();
    let cmp_id = cmp["id"].as_str().unwrap().to_owned();

    let cmp_list: Vec<Value> = client
        .get(&format!("{base_url}/api/v1/comparisons"), Some(&token))
        .await
        .json();
    assert!(cmp_list.iter().any(|c| c["id"] == cmp_id));

    let cmp_one: Value = client
        .get(
            &format!("{base_url}/api/v1/comparisons/{cmp_id}"),
            Some(&token),
        )
        .await
        .json();
    assert_eq!(cmp_one["entries"].as_array().unwrap().len(), 2);

    for entry in cmp_one["entries"].as_array().unwrap() {
        let tid = entry["taskId"].as_str().unwrap();
        wait_for_task_status(&client, &base_url, &token, tid, TaskStatus::Idle).await;
    }

    let discarded: Value = client
        .post_json(
            &format!("{base_url}/api/v1/comparisons/{cmp_id}/discard"),
            Some(&token),
            &json!({ "archiveTasks": true }),
        )
        .await
        .json();
    assert_eq!(discarded["comparison"]["status"], "discarded");

    // Comparison adopt route verification (mismatched body comparisonId -> 400, valid adopt -> 200)
    let cmp2: Value = client
        .post_json(
            &format!("{base_url}/api/v1/comparisons"),
            Some(&token),
            &json!({
                "workspaceId": ws_id,
                "title": "采纳路由测试",
                "approvalPolicy": "fullAuto",
                "useWorktree": false,
                "initialPrompt": [{ "text": { "text": "/mock basic-chat" } }],
                "candidates": [
                    { "provider": "mock", "model": "mock-fast", "label": "Winner" },
                    { "provider": "mock", "model": "mock-pro", "label": "Loser" }
                ]
            }),
        )
        .await
        .json();
    let cmp2_id = cmp2["id"].as_str().unwrap().to_owned();
    let winner_task_id = cmp2["entries"][0]["taskId"].as_str().unwrap().to_owned();
    for entry in cmp2["entries"].as_array().unwrap() {
        let tid = entry["taskId"].as_str().unwrap();
        wait_for_task_status(&client, &base_url, &token, tid, TaskStatus::Idle).await;
    }

    let mismatch_adopt = client
        .post_json(
            &format!("{base_url}/api/v1/comparisons/{cmp2_id}/adopt"),
            Some(&token),
            &json!({
                "comparisonId": "wrong-id",
                "winnerTaskId": winner_task_id
            }),
        )
        .await;
    assert_eq!(mismatch_adopt.status(), StatusCode::BAD_REQUEST);

    let adopted_resp = client
        .post_json(
            &format!("{base_url}/api/v1/comparisons/{cmp2_id}/adopt"),
            Some(&token),
            &json!({
                "winnerTaskId": winner_task_id,
                "cleanupWinnerWorktree": false,
                "discardLosers": false,
                "archiveLosers": true
            }),
        )
        .await;
    assert_eq!(adopted_resp.status(), StatusCode::OK);
    let adopted: Value = adopted_resp.json();
    assert_eq!(adopted["comparison"]["status"], "adopted");
    assert_eq!(adopted["comparison"]["winnerTaskId"], winner_task_id);

    // Delete task -> 204, subsequent GET -> 404
    assert_eq!(
        client
            .delete(&format!("{base_url}/api/v1/tasks/{task_id}"), Some(&token))
            .await
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        client
            .get(&format!("{base_url}/api/v1/tasks/{task_id}"), Some(&token))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );

    gateway.stop().await.unwrap();
    core.shutdown().await;
}

#[tokio::test]
async fn ws_auth_modes_subscribe_filter_ping_pong_lagged_and_revocation_4401() {
    let (_dir, core, gateway, base_url, ws_id) = setup_gateway(10).await;
    let client = TestClient;
    let (dev1_id, token1) = pair_device(&client, &gateway, &base_url, "Phone 1").await;
    let (dev2_id, token2) = pair_device(&client, &gateway, &base_url, "Phone 2").await;

    // 1. WS handshake with ?token=... query MUST fail before upgrade (401)
    let ws_base = base_url.replacen("http://", "ws://", 1);
    let bad_query_url = format!("{ws_base}/ws/v1/events?token={token1}");
    let err = tokio_tungstenite::connect_async(bad_query_url)
        .await
        .expect_err("query token must be rejected");
    let err_text = err.to_string();
    assert!(
        err_text.contains("401"),
        "expected HTTP 401 on ?token= WS handshake, got: {err_text}"
    );

    // 2. WS first-frame invalid auth closes with 4401
    let mut bad_ws = connect_ws(&base_url, None, None).await;
    bad_ws
        .send(WsMessage::Text(
            json!({ "type": "auth", "token": "brd_live_invalid" })
                .to_string()
                .into(),
        ))
        .await
        .unwrap();
    let close_msg = tokio::time::timeout(Duration::from_secs(3), bad_ws.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    match close_msg {
        WsMessage::Close(Some(frame)) => assert_eq!(u16::from(frame.code), WS_CLOSE_UNAUTHORIZED),
        other => panic!("expected Close(4401), got {other:?}"),
    }

    // 3. WS #1 via Authorization header
    let mut ws1 = connect_ws(&base_url, Some(&token1), None).await;
    let hello1 = recv_ws_json(&mut ws1).await;
    assert_eq!(hello1["type"], "hello");
    assert_eq!(hello1["deviceId"], dev1_id);
    assert_eq!(hello1["protocolVersion"], "1");

    // 4. WS #2 via first-frame { type: "auth", token }
    let mut ws2 = connect_ws(&base_url, None, None).await;
    ws2.send(WsMessage::Text(
        json!({ "type": "auth", "token": token2 })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let hello2 = recv_ws_json(&mut ws2).await;
    assert_eq!(hello2["type"], "hello");
    assert_eq!(hello2["deviceId"], dev2_id);

    assert_eq!(gateway.status().active_ws_connections, 2);

    // 5. Ping -> Pong
    ws1.send(WsMessage::Text(
        json!({ "type": "ping", "ts": 1796905000000_i64 })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    let pong = recv_ws_json(&mut ws1).await;
    assert_eq!(pong["type"], "pong");
    assert_eq!(pong["ts"], 1796905000000_i64);

    // 6. Subscribe filter: create task A and task B; subscribe WS #1 only to task A
    let task_a: Value = client
        .post_json(
            &format!("{base_url}/api/v1/tasks"),
            Some(&token1),
            &CreateTaskInput {
                workspace_id: ws_id.clone(),
                provider: "mock".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::FullAuto,
                use_worktree: false,
                base_branch: None,
                title: Some("Task A".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "/mock basic-chat".into(),
                }],
            },
        )
        .await
        .json();
    let task_a_id = task_a["id"].as_str().unwrap().to_owned();
    wait_for_task_status(&client, &base_url, &token1, &task_a_id, TaskStatus::Idle).await;

    // Drain initial frames on ws1 before subscribing specifically to task_a_id
    while tokio::time::timeout(Duration::from_millis(80), ws1.next())
        .await
        .is_ok()
    {}

    ws1.send(WsMessage::Text(
        json!({ "type": "subscribe", "taskIds": [task_a_id] })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    let task_b: Value = client
        .post_json(
            &format!("{base_url}/api/v1/tasks"),
            Some(&token1),
            &CreateTaskInput {
                workspace_id: ws_id.clone(),
                provider: "mock".into(),
                model: None,
                mode: None,
                effort: None,
                approval_policy: ApprovalPolicy::FullAuto,
                use_worktree: false,
                base_branch: None,
                title: Some("Task B".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "/mock basic-chat".into(),
                }],
            },
        )
        .await
        .json();
    let task_b_id = task_b["id"].as_str().unwrap().to_owned();
    wait_for_task_status(&client, &base_url, &token1, &task_b_id, TaskStatus::Idle).await;

    // Also send another prompt on task A so we confirm task A events DO arrive
    client
        .post_json(
            &format!("{base_url}/api/v1/tasks/{task_a_id}/prompt"),
            Some(&token1),
            &json!({
                "content": [{ "text": { "text": "/mock basic-chat" } }]
            }),
        )
        .await;
    wait_for_task_status(&client, &base_url, &token1, &task_a_id, TaskStatus::Idle).await;

    let mut seen_task_event_ids = HashSet::new();
    let mut seen_task_updated_ids = HashSet::new();
    let collect_deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while tokio::time::Instant::now() < collect_deadline {
        match tokio::time::timeout(Duration::from_millis(120), ws1.next()).await {
            Ok(Some(Ok(WsMessage::Text(text)))) => {
                let frame: Value = serde_json::from_str(&text).unwrap();
                match frame["type"].as_str() {
                    Some("taskEvent") => {
                        seen_task_event_ids
                            .insert(frame["envelope"]["taskId"].as_str().unwrap().to_owned());
                    }
                    Some("taskUpdated") => {
                        seen_task_updated_ids
                            .insert(frame["task"]["id"].as_str().unwrap().to_owned());
                    }
                    _ => {}
                }
            }
            _ => break,
        }
    }
    assert!(seen_task_event_ids.contains(&task_a_id));
    assert!(
        !seen_task_event_ids.contains(&task_b_id),
        "subscribe filter must suppress taskEvent for non-subscribed task_b"
    );
    assert!(
        seen_task_updated_ids.contains(&task_b_id),
        "taskUpdated must always be delivered globally regardless of subscribe filter"
    );

    // 7. Lagged frame: open a slow consumer WS #3 and burst > 4096 in-memory provider probes
    let mut ws3 = connect_ws(&base_url, Some(&token2), None).await;
    let hello3 = recv_ws_json(&mut ws3).await;
    assert_eq!(hello3["type"], "hello");

    for _ in 0..4_300 {
        let _ = core.provider_probe("acp:colon-test").await;
    }

    let mut saw_lagged = false;
    let lag_deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while tokio::time::Instant::now() < lag_deadline {
        let msg = tokio::time::timeout(Duration::from_secs(2), ws3.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let WsMessage::Text(text) = msg {
            let frame: Value = serde_json::from_str(&text).unwrap();
            if frame["type"] == "lagged" && frame["skipped"].as_u64().unwrap_or(0) > 0 {
                saw_lagged = true;
                break;
            }
        }
    }
    assert!(saw_lagged, "expected ws3 to receive a `lagged` frame");
    drop(ws3);

    // 8. Host revocation of dev1 immediately closes WS #1 with 4401 and invalidates HTTP token
    assert!(gateway.revoke_device(&dev1_id).unwrap());
    let mut got_4401_ws1 = false;
    let close_deadline = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < close_deadline {
        if let Ok(Some(Ok(msg))) =
            tokio::time::timeout(Duration::from_millis(300), ws1.next()).await
            && let WsMessage::Close(Some(frame)) = msg
        {
            assert_eq!(u16::from(frame.code), WS_CLOSE_UNAUTHORIZED);
            got_4401_ws1 = true;
            break;
        }
    }
    assert!(
        got_4401_ws1,
        "expected WS #1 to receive Close(4401) on revocation"
    );

    assert_eq!(
        client
            .get(&format!("{base_url}/api/v1/me"), Some(&token1))
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );

    // 9. Self-revoke endpoint returns 204 and kicks WS #2 with 4401
    let self_rev = client
        .post_empty(
            &format!("{base_url}/api/v1/devices/self/revoke"),
            Some(&token2),
        )
        .await;
    assert_eq!(self_rev.status(), StatusCode::NO_CONTENT);

    let mut got_4401_ws2 = false;
    let close_deadline2 = tokio::time::Instant::now() + Duration::from_secs(3);
    while tokio::time::Instant::now() < close_deadline2 {
        if let Ok(Some(Ok(msg))) =
            tokio::time::timeout(Duration::from_millis(300), ws2.next()).await
            && let WsMessage::Close(Some(frame)) = msg
        {
            assert_eq!(u16::from(frame.code), WS_CLOSE_UNAUTHORIZED);
            got_4401_ws2 = true;
            break;
        }
    }
    assert!(
        got_4401_ws2,
        "expected WS #2 to receive Close(4401) on self-revoke"
    );

    assert_eq!(
        client
            .get(&format!("{base_url}/api/v1/me"), Some(&token2))
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );

    gateway.stop().await.unwrap();
    core.shutdown().await;
}

#[tokio::test]
async fn cli_pair_and_devices_smoke_and_external_revocation_kicks_live_ws() {
    let bin = env!("CARGO_BIN_EXE_braid-server");
    let (dir, core, gateway, base_url, _ws_id) = setup_gateway(10).await;
    let data_dir = dir.path().join("data");
    let client = TestClient;

    // 1. `braid-server pair --json` issues a pairing code persisted only as hash
    let pair_out = Command::new(bin)
        .args([
            "pair",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--url",
            &base_url,
            "--ttl",
            "120",
            "--json",
        ])
        .output()
        .expect("run braid-server pair");
    assert!(
        pair_out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&pair_out.stderr)
    );
    let ticket: Value = serde_json::from_slice(&pair_out.stdout).expect("pair json");
    let code = ticket["code"].as_str().unwrap().to_owned();
    let uri = ticket["uri"].as_str().unwrap();
    let parsed = parse_pairing_uri(uri).expect("valid cli pairing uri");
    assert_eq!(parsed.code, code);
    assert_eq!(parsed.url, base_url);

    // Verify disk contains no plaintext code
    let disk = std::fs::read_to_string(Path::new(&data_dir).join("remote-gateway.json")).unwrap();
    assert!(!disk.contains(&code));

    // 2. Running gateway exchanges the CLI-issued code seamlessly
    let exchanged: Value = client
        .post_json(
            &format!("{base_url}/api/v1/pair/exchange"),
            None,
            &json!({
                "code": code,
                "deviceName": "CLI Smoke Phone",
                "platform": "android",
                "appVersion": "0.4.0"
            }),
        )
        .await
        .json();
    let device_id = exchanged["deviceId"].as_str().unwrap().to_owned();
    let token = exchanged["accessToken"].as_str().unwrap().to_owned();

    // Connect live WS with the token
    let mut ws = connect_ws(&base_url, Some(&token), None).await;
    let hello = recv_ws_json(&mut ws).await;
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["deviceId"], device_id);

    // 3. `braid-server devices list --json` shows device without leaking token/hash
    let list_out = Command::new(bin)
        .args([
            "devices",
            "list",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--json",
        ])
        .output()
        .expect("run braid-server devices list");
    assert!(list_out.status.success());
    let list_stdout = String::from_utf8(list_out.stdout).unwrap();
    assert!(!list_stdout.contains(&token));
    assert!(!list_stdout.contains("tokenHash"));
    let devices: Vec<Value> = serde_json::from_str(&list_stdout).unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0]["id"], device_id);
    assert!(devices[0]["revokedAt"].is_null());

    // 4. `braid-server devices revoke <id> --json` revokes externally and kicks live WS with 4401
    let revoke_out = Command::new(bin)
        .args([
            "devices",
            "revoke",
            &device_id,
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--json",
        ])
        .output()
        .expect("run braid-server devices revoke");
    assert!(revoke_out.status.success());

    let mut kicked_4401 = false;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(4);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(Ok(WsMessage::Close(Some(frame))))) =
            tokio::time::timeout(Duration::from_millis(500), ws.next()).await
        {
            assert_eq!(u16::from(frame.code), WS_CLOSE_UNAUTHORIZED);
            kicked_4401 = true;
            break;
        }
    }
    assert!(
        kicked_4401,
        "external CLI revocation must kick active WebSocket with Close(4401)"
    );

    assert_eq!(
        client
            .get(&format!("{base_url}/api/v1/me"), Some(&token))
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );

    // 5. `braid-server devices revoke-all --json` succeeds cleanly
    let revoke_all_out = Command::new(bin)
        .args([
            "devices",
            "revoke-all",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--json",
        ])
        .output()
        .expect("run braid-server devices revoke-all");
    assert!(revoke_all_out.status.success());
    let revoke_all_json: Value = serde_json::from_slice(&revoke_all_out.stdout).unwrap();
    assert_eq!(revoke_all_json["revokedCount"], 0);

    // 6. `braid-server serve --bind 0.0.0.0` without `--allow-lan` refuses unsafe bind
    let unsafe_serve = Command::new(bin)
        .args([
            "serve",
            "--bind",
            "0.0.0.0",
            "--data-dir",
            data_dir.to_str().unwrap(),
            "--mock",
        ])
        .output()
        .expect("run unsafe serve");
    assert!(!unsafe_serve.status.success());
    let stderr = String::from_utf8_lossy(&unsafe_serve.stderr);
    assert!(
        stderr.contains("allow-lan") || stderr.contains("unsafe bind"),
        "expected unsafe bind refusal message, got: {stderr}"
    );

    gateway.stop().await.unwrap();
    core.shutdown().await;
}

#[tokio::test]
async fn headless_mock_runtime_and_remote_gateway_lifecycle_smoke() {
    let dir = tempfile::tempdir().unwrap();
    let data_dir = dir.path().join("headless data");

    let headless = HeadlessRuntime::initialize(&data_dir, true).await.unwrap();
    let gateway = RemoteGateway::new(Arc::clone(headless.core()), &data_dir).unwrap();

    let updated = gateway
        .update_config(GatewayConfig {
            enabled: true,
            bind_mode: BindMode::Loopback,
            custom_bind_ip: None,
            port: 0,
            host_name: Some("Headless-Smoke".into()),
            allow_lan: false,
        })
        .await
        .unwrap();
    assert!(updated.enabled);
    assert_eq!(updated.bind_mode, BindMode::Loopback);

    let status = gateway.start().await.unwrap();
    assert!(status.running);
    assert!(!status.fallback_to_loopback);
    assert_eq!(status.host_name, "Headless-Smoke");

    let base_url = status.base_url.unwrap();
    let client = TestClient;
    let (_dev_id, token) = pair_device(&client, &gateway, &base_url, "iPad").await;
    assert_eq!(gateway.list_devices().unwrap().len(), 1);

    let providers: Vec<Value> = client
        .get(&format!("{base_url}/api/v1/providers"), Some(&token))
        .await
        .json();
    assert_eq!(providers.len(), 1);
    assert_eq!(providers[0]["id"], "mock");

    assert_eq!(gateway.revoke_all_devices().unwrap(), 1);
    assert_eq!(gateway.status().paired_device_count, 0);

    gateway.stop().await.unwrap();
    assert!(!gateway.status().running);
    headless.shutdown().await;
}

#[tokio::test]
async fn interactive_questions_endpoints_cover_prompt_reply_blocking_rpc_and_not_found() {
    let (_dir, core, gateway, base_url, ws_id) = setup_gateway(10).await;
    let client = TestClient;

    // Also verify pairing ticket produces a valid high-contrast ISO QR SVG.
    let ticket = gateway.create_pairing(Some(300), None).unwrap();
    let qr_svg = ticket.render_qr_svg().unwrap();
    assert!(qr_svg.contains("<svg "));
    assert!(qr_svg.contains("viewBox=\"0 0 "));
    assert!(qr_svg.contains("<path "));

    let (_device_id, token) = pair_device(&client, &gateway, &base_url, "Pixel-Questions").await;

    // 1. /api/v1/me advertises "questions" capability.
    let me: Value = client
        .get(&format!("{base_url}/api/v1/me"), Some(&token))
        .await
        .json();
    let caps = me["capabilities"].as_array().unwrap();
    assert!(caps.iter().any(|c| c == "questions"));

    // 2. PromptReply mode (`/mock questionnaire`): stays pending across TurnCompleted, then responds.
    let pr_created: Value = client
        .post_json(
            &format!("{base_url}/api/v1/tasks"),
            Some(&token),
            &CreateTaskInput {
                workspace_id: ws_id.clone(),
                provider: "mock".into(),
                model: Some("mock-fast".into()),
                mode: Some("default".into()),
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("PromptReply 问卷测试".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "/mock questionnaire".into(),
                }],
            },
        )
        .await
        .json();
    let pr_task_id = pr_created["id"].as_str().unwrap().to_owned();
    wait_for_task_status(&client, &base_url, &token, &pr_task_id, TaskStatus::Idle).await;

    let pr_pending_resp = client
        .get(
            &format!("{base_url}/api/v1/questions/pending"),
            Some(&token),
        )
        .await;
    assert_eq!(pr_pending_resp.status(), StatusCode::OK);
    let pr_pending: Vec<Value> = pr_pending_resp.json();
    let pr_q = pr_pending
        .iter()
        .find(|q| q["taskId"] == pr_task_id)
        .expect("PromptReply pending question must be listed");
    assert_eq!(pr_q["mode"], "promptReply");
    let pr_req_id = pr_q["requestId"].as_str().unwrap().to_owned();
    let pr_answers: Vec<Value> = pr_q["questions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            let first = &item["options"][0];
            json!({
                "questionId": item["id"],
                "selectedOptionIds": [first["id"]],
                "selectedLabels": [first["label"]],
            })
        })
        .collect();

    let pr_respond = client
        .post_json(
            &format!("{base_url}/api/v1/tasks/{pr_task_id}/questions/{pr_req_id}/respond"),
            Some(&token),
            &json!({ "answers": pr_answers }),
        )
        .await;
    assert_eq!(pr_respond.status(), StatusCode::NO_CONTENT);

    // Wait for follow-up prompt reply turn to complete and verify pending list clears.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
    loop {
        let pending_now: Vec<Value> = client
            .get(
                &format!("{base_url}/api/v1/questions/pending"),
                Some(&token),
            )
            .await
            .json();
        let task_now: Value = client
            .get(
                &format!("{base_url}/api/v1/tasks/{pr_task_id}"),
                Some(&token),
            )
            .await
            .json();
        if !pending_now.iter().any(|q| q["taskId"] == pr_task_id) && task_now["status"] == "idle" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for PromptReply questionnaire to settle"
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // 3. BlockingRpc mode (`/mock questionnaire-blocking`): pauses in AwaitingApproval until responded.
    let br_created: Value = client
        .post_json(
            &format!("{base_url}/api/v1/tasks"),
            Some(&token),
            &CreateTaskInput {
                workspace_id: ws_id.clone(),
                provider: "mock".into(),
                model: Some("mock-fast".into()),
                mode: Some("default".into()),
                effort: None,
                approval_policy: ApprovalPolicy::Ask,
                use_worktree: false,
                base_branch: None,
                title: Some("BlockingRpc 问卷测试".into()),
                initial_prompt: vec![ContentBlock::Text {
                    text: "/mock questionnaire-blocking".into(),
                }],
            },
        )
        .await
        .json();
    let br_task_id = br_created["id"].as_str().unwrap().to_owned();
    wait_for_task_status(
        &client,
        &base_url,
        &token,
        &br_task_id,
        TaskStatus::AwaitingApproval,
    )
    .await;

    let br_pending: Vec<Value> = client
        .get(
            &format!("{base_url}/api/v1/questions/pending"),
            Some(&token),
        )
        .await
        .json();
    let br_q = br_pending
        .iter()
        .find(|q| q["taskId"] == br_task_id)
        .expect("BlockingRpc pending question must be listed");
    assert_eq!(br_q["mode"], "blockingRpc");
    let br_req_id = br_q["requestId"].as_str().unwrap().to_owned();
    let br_answers: Vec<Value> = br_q["questions"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| {
            let first = &item["options"][0];
            json!({
                "questionId": item["id"],
                "selectedOptionIds": [first["id"]],
                "selectedLabels": [first["label"]],
            })
        })
        .collect();

    let br_respond = client
        .post_json(
            &format!("{base_url}/api/v1/tasks/{br_task_id}/questions/{br_req_id}/respond"),
            Some(&token),
            &json!({ "answers": br_answers, "dismissed": false }),
        )
        .await;
    assert_eq!(br_respond.status(), StatusCode::NO_CONTENT);
    wait_for_task_status(&client, &base_url, &token, &br_task_id, TaskStatus::Idle).await;

    let remaining: Vec<Value> = client
        .get(
            &format!("{base_url}/api/v1/questions/pending"),
            Some(&token),
        )
        .await
        .json();
    assert!(remaining.is_empty());

    // 4. Unknown requestId returns 404 not_found.
    let not_found_resp = client
        .post_json(
            &format!("{base_url}/api/v1/tasks/{br_task_id}/questions/does-not-exist/respond"),
            Some(&token),
            &json!({ "answers": [], "dismissed": true }),
        )
        .await;
    assert_eq!(not_found_resp.status(), StatusCode::NOT_FOUND);
    assert_eq!(not_found_resp.json::<Value>()["code"], "not_found");

    gateway.stop().await.unwrap();
    core.shutdown().await;
}

#[tokio::test]
async fn device_online_presence_repair_reuse_and_delete_history_e2e() {
    let (_dir, core, gateway, base_url, _ws_id) = setup_gateway(10).await;
    let client = TestClient;

    // 1. Pair device TB323FU: initially authorized but offline (no WS yet).
    let (dev_id, token_v1) = pair_device(&client, &gateway, &base_url, "TB323FU").await;
    let devices = gateway.list_devices().unwrap();
    assert_eq!(devices.len(), 1);
    assert_eq!(devices[0].id, dev_id);
    assert!(!devices[0].online);

    // 2. Opening a live WS marks the device online.
    let mut ws_v1 = connect_ws(&base_url, Some(&token_v1), None).await;
    let hello = recv_ws_json(&mut ws_v1).await;
    assert_eq!(hello["type"], "hello");
    assert_eq!(hello["deviceId"], dev_id);

    let devices_online = gateway.list_devices().unwrap();
    assert!(devices_online[0].online);

    // 3. Re-pairing the same device (simulating mobile app reinstall/update) reuses the same
    //    device_id, invalidates token_v1, kicks ws_v1 with 4401, and does not create a duplicate.
    let (dev_id_v2, token_v2) = pair_device(&client, &gateway, &base_url, "TB323FU").await;
    assert_eq!(dev_id_v2, dev_id);
    assert_ne!(token_v2, token_v1);

    let close_code = loop {
        match tokio::time::timeout(Duration::from_secs(3), ws_v1.next())
            .await
            .expect("old ws should close on token rotation")
        {
            Some(Ok(WsMessage::Close(Some(frame)))) => break u16::from(frame.code),
            Some(Ok(_)) => continue,
            other => panic!("expected Close(4401), got {other:?}"),
        }
    };
    assert_eq!(close_code, WS_CLOSE_UNAUTHORIZED);
    drop(ws_v1);

    let old_me = client
        .get(&format!("{base_url}/api/v1/me"), Some(&token_v1))
        .await;
    assert_eq!(old_me.status(), StatusCode::UNAUTHORIZED);

    let new_me = client
        .get(&format!("{base_url}/api/v1/me"), Some(&token_v2))
        .await;
    assert_eq!(new_me.status(), StatusCode::OK);

    // Wait briefly for the dropped WS guard to decrement.
    let mut became_offline = false;
    for _ in 0..30 {
        let list = gateway.list_devices().unwrap();
        assert_eq!(list.len(), 1);
        if !list[0].online {
            became_offline = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(
        became_offline,
        "device should return to offline after WS closes"
    );

    // 4. Pair a second device, revoke it, and verify clear_revoked_devices removes only history.
    let (dev2_id, _token2) = pair_device(&client, &gateway, &base_url, "Seeker").await;
    assert_eq!(gateway.list_devices().unwrap().len(), 2);
    assert!(gateway.revoke_device(&dev2_id).unwrap());
    assert_eq!(gateway.clear_revoked_devices().unwrap(), 1);
    let remaining = gateway.list_devices().unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].id, dev_id);

    // 5. Deleting an active device removes it and rejects its token immediately.
    assert!(gateway.delete_device(&dev_id).unwrap());
    assert!(gateway.list_devices().unwrap().is_empty());
    let deleted_me = client
        .get(&format!("{base_url}/api/v1/me"), Some(&token_v2))
        .await;
    assert_eq!(deleted_me.status(), StatusCode::UNAUTHORIZED);

    gateway.stop().await.unwrap();
    core.shutdown().await;
}

fn local_secret(dir: &tempfile::TempDir) -> String {
    let path = dir.path().join("data/local-mcp.json");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let data: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    data["token"].as_str().unwrap().to_owned()
}

#[tokio::test]
async fn local_token_rotation_revocation_and_listener_isolation() {
    let (dir, core, gateway, url, _) = setup_gateway(10).await;
    let client = TestClient;
    let status = gateway.set_local_mcp_enabled(true).await.unwrap();
    assert_eq!(status.base_url.as_deref(), Some(url.as_str()));
    let token = local_secret(&dir);
    assert!(!serde_json::to_string(&status).unwrap().contains(&token));
    assert!(
        !std::fs::read_to_string(gateway.auth().store().path())
            .unwrap()
            .contains(&token)
    );
    let route = format!("{url}/api/v1/workspaces");
    assert_eq!(
        client.get(&route, Some(&token)).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post_empty(
                &format!("{url}/api/v1/tasks/a/approvals/b/respond"),
                Some(&token)
            )
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    gateway.rotate_local_mcp_token().await.unwrap();
    assert_eq!(
        client.get(&route, Some(&token)).await.status(),
        StatusCode::UNAUTHORIZED
    );
    let rotated = local_secret(&dir);
    assert_eq!(
        client.get(&route, Some(&rotated)).await.status(),
        StatusCode::OK
    );
    gateway.set_local_mcp_enabled(false).await.unwrap();
    assert_eq!(
        client.get(&route, Some(&rotated)).await.status(),
        StatusCode::UNAUTHORIZED
    );
    assert!(!dir.path().join("data/local-mcp.json").exists());
    gateway.stop().await.unwrap();
    let standalone = gateway.set_local_mcp_enabled(true).await.unwrap();
    assert!(!gateway.status().running);
    let url = standalone.base_url.unwrap();
    assert!(url.starts_with("http://127.0.0.1:"));
    let route = format!("{url}/api/v1/workspaces");
    assert_eq!(
        client.get(&route, Some(&local_secret(&dir))).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        client
            .post_empty(&format!("{url}/api/v1/pair/exchange"), None)
            .await
            .status(),
        StatusCode::UNAUTHORIZED
    );
    gateway.stop_local_mcp().await.unwrap();
    assert!(!dir.path().join("data/local-mcp.json").exists());
    core.shutdown().await;
}

fn braid_command(dir: &tempfile::TempDir) -> tokio::process::Command {
    let mut command = tokio::process::Command::new(env!("CARGO_BIN_EXE_braid"));
    command
        .kill_on_drop(true)
        .env_remove("BRAID_LOCAL_URL")
        .env_remove("BRAID_LOCAL_TOKEN")
        .env("BRAID_DATA_DIR", dir.path().join("data"));
    command
}

async fn cli_json(dir: &tempfile::TempDir, args: &[&str]) -> Value {
    let output = braid_command(dir)
        .args(args)
        .arg("--json")
        .output()
        .await
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[tokio::test]
async fn braid_cli_orchestrates_mock_and_rejects_invalid_arguments() {
    let (dir, core, gateway, url, ws) = setup_gateway(10).await;
    gateway.set_local_mcp_enabled(true).await.unwrap();
    assert_eq!(cli_json(&dir, &["workspaces"]).await[0]["id"], ws);
    assert!(cli_json(&dir, &["providers"]).await.is_array());
    let task = cli_json(
        &dir,
        &[
            "create",
            "--workspace",
            &ws,
            "--provider",
            "mock",
            "--model",
            "mock-fast",
            "--effort",
            "medium",
            "--prompt",
            "/mock basic-chat",
        ],
    )
    .await;
    let id = task["id"].as_str().unwrap();
    let done = cli_json(&dir, &["wait", id, "--timeout", "10"]).await;
    assert_eq!(done["status"], "idle");
    assert!(!done["lastReply"].as_str().unwrap().is_empty());
    assert_eq!(
        cli_json(&dir, &["tasks", "--workspace", &ws, "--status", "idle"]).await[0]["id"],
        id
    );
    assert_eq!(cli_json(&dir, &["status", id]).await["pendingQuestions"], 0);
    // Freeze the status to test zero-timeout deterministically, without racing a fast mock.
    for status in [TaskStatus::Running, TaskStatus::Idle] {
        core.store()
            .tasks()
            .update_runtime(
                id,
                braid_store::TaskRuntimePatch {
                    status: Some(status.clone()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let snapshot = cli_json(&dir, &["wait", id, "--timeout", "0"]).await;
        assert_eq!(snapshot["timedOut"], status == TaskStatus::Running);
        assert_eq!(snapshot["id"], id);
    }
    assert!(cli_json(&dir, &["diff", id]).await.is_array());
    assert!(cli_json(&dir, &["prompt", id, "/mock permission"]).await["turnId"].is_string());
    assert_eq!(cli_json(&dir, &["wait", id]).await["pendingApprovals"], 1);
    assert_eq!(cli_json(&dir, &["cancel", id]).await["ok"], true);
    let invalid = braid_command(&dir)
        .args(["wait", id, "--timeout", "-1"])
        .output()
        .await
        .unwrap();
    assert!(!invalid.status.success());
    let env = braid_command(&dir)
        .env("BRAID_LOCAL_URL", url)
        .env("BRAID_LOCAL_TOKEN", local_secret(&dir))
        .env("BRAID_DATA_DIR", dir.path().join("missing"))
        .args(["--json", "workspaces"])
        .output()
        .await
        .unwrap();
    assert!(env.status.success());
    gateway.stop_local_mcp().await.unwrap();
    gateway.stop().await.unwrap();
    core.shutdown().await;
}

#[tokio::test]
async fn braid_stdio_all_nine_tools_and_clean_json_rpc() {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, BufReader};
    let (dir, core, gateway, _, ws) = setup_gateway(10).await;
    gateway.set_local_mcp_enabled(true).await.unwrap();
    let mut process = braid_command(&dir)
        .arg("mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = process.stdin.take().unwrap();
    let mut lines = BufReader::new(process.stdout.take().unwrap()).lines();
    let mut seq = 0;
    macro_rules! rpc {
        ($method:expr,$params:expr) => {{
            seq+=1;
            let request = json!({"jsonrpc":"2.0","id":seq,"method":$method,"params":$params});
            input.write_all(format!("{request}\n").as_bytes()).await.unwrap();
            let line = tokio::time::timeout(Duration::from_secs(15),lines.next_line()).await.unwrap().unwrap().unwrap();
            assert!(!line.contains("brd_local_"));
            let response:Value=serde_json::from_str(&line).unwrap();
            assert_eq!(response["jsonrpc"],"2.0");
            assert_eq!(response["id"],seq);
            response
        }};
    }
    macro_rules! call {
        ($name:expr,$args:expr) => {{
            let response=rpc!("tools/call",json!({"name":$name,"arguments":$args}));
            assert_eq!(response["result"]["isError"],false,"{response}");
            serde_json::from_str::<Value>(response["result"]["content"][0]["text"].as_str().unwrap()).unwrap()
        }};
    }
    input.write_all(b"{bad json}\n").await.unwrap();
    let parse_error: Value =
        serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
    assert_eq!(parse_error["error"]["code"], -32700);
    assert!(parse_error["id"].is_null());
    let init = rpc!("initialize", json!({"protocolVersion":"2025-06-18"}));
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    input
        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n")
        .await
        .unwrap();
    assert_eq!(rpc!("ping", json!({}))["result"], json!({}));
    let listed = rpc!("tools/list", json!({}));
    let tools = listed["result"]["tools"].as_array().unwrap();
    assert_eq!(tools.len(), 9);
    for tool in tools {
        assert_eq!(tool["inputSchema"]["type"], "object");
        assert!(tool["inputSchema"]["properties"].is_object());
        assert!(tool["inputSchema"]["required"].is_array());
        assert_eq!(tool["inputSchema"]["additionalProperties"], false);
    }
    assert_eq!(rpc!("unknown", json!({}))["error"]["code"], -32601);
    assert_eq!(
        rpc!(
            "tools/call",
            json!({"name":"braid_create_task","arguments":{}})
        )["error"]["code"],
        -32602
    );
    assert_eq!(call!("braid_list_workspaces", json!({}))[0]["id"], ws);
    gateway.rotate_local_mcp_token().await.unwrap();
    assert!(call!("braid_list_providers", json!({})).is_array());
    let task = call!(
        "braid_create_task",
        json!({"workspaceId":ws,"provider":"mock","prompt":"/mock basic-chat"})
    );
    let id = task["id"].as_str().unwrap();
    assert_eq!(task["approvalPolicy"], "ask");
    let args = json!({"taskId":id});
    let done = call!("braid_wait_task", json!({"taskId":id,"timeout":10}));
    assert_eq!(done["timedOut"], false);
    assert_eq!(done["status"], "idle");
    assert_eq!(
        call!("braid_list_tasks", json!({"workspaceId":ws}))[0]["id"],
        id
    );
    let summary = call!("braid_get_task", args);
    assert!(summary.get("events").is_none());
    assert!(summary["lastReply"].is_string());
    assert!(summary["diffStats"].is_object());
    let path = "docs/说明 + &.md";
    core.store()
        .events()
        .append(
            id,
            vec![(
                None,
                TaskEvent::FileChanged {
                    item_id: "file".into(),
                    path: path.into(),
                    change: FileChangeKind::Modified,
                    unified_diff: Some("@@ -1 +1 @@\n-old\n+new\n".into()),
                },
                1_796_905_000_000,
            )],
        )
        .await
        .unwrap();
    assert_eq!(call!("braid_get_diff", args)[0]["path"], path);
    assert!(
        call!("braid_get_diff", json!({"taskId":id,"path":path}))["unified"]
            .as_str()
            .unwrap()
            .contains("+new")
    );
    assert!(
        call!(
            "braid_send_prompt",
            json!({"taskId":id,"prompt":"/mock questionnaire-blocking"})
        )["turnId"]
            .is_string()
    );
    assert_eq!(call!("braid_wait_task", args)["pendingQuestions"], 1);
    assert_eq!(call!("braid_cancel_task", args)["ok"], true);
    drop(input);
    assert!(process.wait().await.unwrap().success());
    assert!(lines.next_line().await.unwrap().is_none());
    gateway.stop_local_mcp().await.unwrap();
    gateway.stop().await.unwrap();
    core.shutdown().await;
}
