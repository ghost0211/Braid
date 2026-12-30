use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, DiagnosticsDirTarget, DiagnosticsPaths,
    FileReadResult, GitBranchList, ProviderConfig, ProviderEnvEntry, ProviderProcessMode,
    TaskEvent, TaskEventEnvelope, TaskFilter, TaskPatch,
};
use serde_json::{Value, json};

macro_rules! round_trip {
    ($name:ident, $variant:ident) => {
        #[test]
        fn $name() {
            let wire: Value = serde_json::from_str(include_str!(concat!(
                "samples/",
                stringify!($name),
                ".json"
            )))
            .expect("valid sample JSON");
            let envelope: TaskEventEnvelope =
                serde_json::from_value(wire.clone()).expect("sample matches protocol");
            assert!(matches!(&envelope.event, TaskEvent::$variant { .. }));
            assert_eq!(serde_json::to_value(envelope).unwrap(), wire);
        }
    };
}

round_trip!(session_started, SessionStarted);
round_trip!(turn_started, TurnStarted);
round_trip!(turn_steered, TurnSteered);
round_trip!(turn_completed, TurnCompleted);
round_trip!(message_delta, MessageDelta);
round_trip!(message_done, MessageDone);
round_trip!(reasoning_delta, ReasoningDelta);
round_trip!(reasoning_done, ReasoningDone);
round_trip!(tool_call_started, ToolCallStarted);
round_trip!(tool_call_updated, ToolCallUpdated);
round_trip!(file_changed, FileChanged);
round_trip!(plan_updated, PlanUpdated);
round_trip!(permission_requested, PermissionRequested);
round_trip!(permission_resolved, PermissionResolved);
round_trip!(model_changed, ModelChanged);
round_trip!(mode_changed, ModeChanged);
round_trip!(commands_available, CommandsAvailable);
round_trip!(title_suggested, TitleSuggested);
round_trip!(usage_updated, UsageUpdated);
round_trip!(context_updated, ContextUpdated);
round_trip!(error, Error);
round_trip!(notice, Notice);
round_trip!(question_requested, QuestionRequested);
round_trip!(question_resolved, QuestionResolved);

#[test]
fn file_read_omits_text_for_binary_previews() {
    let preview = FileReadResult {
        text: None,
        binary: true,
        size: 42,
        data_base64: None,
        mime_type: None,
        scope: None,
        workspace_name: None,
    };
    assert_eq!(
        serde_json::to_value(preview).unwrap(),
        json!({"binary": true, "size": 42})
    );
}

#[test]
fn file_read_image_preview_fields_round_trip() {
    let legacy: FileReadResult = serde_json::from_value(json!({
        "binary": true,
        "size": 128
    }))
    .unwrap();
    assert_eq!(legacy.data_base64, None);
    assert_eq!(legacy.mime_type, None);
    assert_eq!(legacy.scope, None);
    assert_eq!(legacy.workspace_name, None);

    let image = FileReadResult {
        text: None,
        binary: true,
        size: 4,
        data_base64: Some("iVBORw==".into()),
        mime_type: Some("image/png".into()),
        scope: Some(braid_protocol::FileReadScope::OtherWorkspace),
        workspace_name: Some("Erow-ADT".into()),
    };
    let wire = serde_json::to_value(&image).unwrap();
    assert_eq!(
        wire,
        json!({
            "binary": true,
            "size": 4,
            "dataBase64": "iVBORw==",
            "mimeType": "image/png",
            "scope": "otherWorkspace",
            "workspaceName": "Erow-ADT"
        })
    );
    assert_eq!(
        serde_json::from_value::<FileReadResult>(wire).unwrap(),
        image
    );
}

#[test]
fn absent_filter_and_patch_fields_are_omitted_on_the_wire() {
    let filter: TaskFilter = serde_json::from_value(json!({"workspaceId": "workspace"})).unwrap();
    let patch: TaskPatch = serde_json::from_value(json!({"unread": false})).unwrap();

    assert_eq!(
        serde_json::to_value(filter).unwrap(),
        json!({"workspaceId": "workspace"})
    );
    assert_eq!(
        serde_json::to_value(patch).unwrap(),
        json!({"unread": false})
    );
}

#[test]
fn provider_config_and_diagnostics_round_trip() {
    let default_cfg: ProviderConfig = serde_json::from_value(json!({})).unwrap();
    assert_eq!(default_cfg.process_mode, ProviderProcessMode::Shared);
    assert_eq!(default_cfg.executable, None);
    assert!(default_cfg.extra_args.is_empty());
    assert!(default_cfg.env.is_empty());
    assert!(default_cfg.enabled);
    assert!(default_cfg.disabled_models.is_empty());

    // Legacy payloads without `disabledModels` deserialize cleanly with an empty blacklist.
    let legacy_cfg: ProviderConfig = serde_json::from_value(json!({
        "processMode": "shared",
        "executable": null,
        "extraArgs": [],
        "env": [],
        "enabled": false
    }))
    .unwrap();
    assert!(!legacy_cfg.enabled);
    assert!(legacy_cfg.disabled_models.is_empty());

    let custom = ProviderConfig {
        process_mode: ProviderProcessMode::PerTask,
        executable: Some(r"D:\工具 目录\agy.exe".into()),
        extra_args: vec!["--verbose".into()],
        env: vec![ProviderEnvEntry {
            key: "BRAID_LOG".into(),
            value: "debug".into(),
        }],
        enabled: true,
        disabled_models: vec!["gemini-pro-orchestrator".into(), "claude-sonnet-5-5".into()],
        ..ProviderConfig::default()
    };
    let wire = serde_json::to_value(&custom).unwrap();
    assert_eq!(
        wire,
        json!({
            "processMode": "perTask",
            "executable": r"D:\工具 目录\agy.exe",
            "extraArgs": ["--verbose"],
            "env": [{ "key": "BRAID_LOG", "value": "debug" }],
            "enabled": true,
            "disabledModels": ["gemini-pro-orchestrator", "claude-sonnet-5-5"]
        })
    );
    assert_eq!(
        serde_json::from_value::<ProviderConfig>(wire).unwrap(),
        custom
    );

    let paths = DiagnosticsPaths {
        data_dir: r"C:\Users\demo\AppData\Roaming\Braid".into(),
        logs_dir: r"C:\Users\demo\AppData\Roaming\Braid\logs".into(),
        raw_logs_dir: r"C:\Users\demo\AppData\Roaming\Braid\logs\raw".into(),
    };
    let paths_wire = serde_json::to_value(&paths).unwrap();
    assert_eq!(
        paths_wire,
        json!({
            "dataDir": r"C:\Users\demo\AppData\Roaming\Braid",
            "logsDir": r"C:\Users\demo\AppData\Roaming\Braid\logs",
            "rawLogsDir": r"C:\Users\demo\AppData\Roaming\Braid\logs\raw"
        })
    );
    assert_eq!(
        serde_json::from_value::<DiagnosticsPaths>(paths_wire).unwrap(),
        paths
    );

    assert_eq!(
        serde_json::to_value(DiagnosticsDirTarget::Data).unwrap(),
        json!("data")
    );
    assert_eq!(
        serde_json::to_value(DiagnosticsDirTarget::Logs).unwrap(),
        json!("logs")
    );
}

#[test]
fn context_updated_omits_optional_fields_when_none() {
    let event = TaskEvent::ContextUpdated {
        used_tokens: 42000,
        context_window: 512000,
        instructions_tokens: None,
        last_usage: None,
    };
    let wire = serde_json::to_value(&event).unwrap();
    assert_eq!(
        wire,
        json!({
            "type": "contextUpdated",
            "usedTokens": 42000,
            "contextWindow": 512000
        })
    );
    assert_eq!(serde_json::from_value::<TaskEvent>(wire).unwrap(), event);
}

#[test]
fn git_branch_list_and_create_task_base_branch_round_trip() {
    let branches = GitBranchList {
        current: Some("main".into()),
        detached_head: None,
        branches: vec!["main".into(), "feat/wp45".into()],
        is_dirty: true,
    };
    let wire = serde_json::to_value(&branches).unwrap();
    assert_eq!(
        wire,
        json!({
            "current": "main",
            "detachedHead": null,
            "branches": ["main", "feat/wp45"],
            "isDirty": true
        })
    );
    assert_eq!(
        serde_json::from_value::<GitBranchList>(wire).unwrap(),
        branches
    );

    // Backwards compatibility: omitting `baseBranch` deserializes as `None`.
    let legacy_input: CreateTaskInput = serde_json::from_value(json!({
        "workspaceId": "ws-1",
        "provider": "agy",
        "approvalPolicy": "ask",
        "useWorktree": false,
        "initialPrompt": [{"text": {"text": "hello"}}]
    }))
    .unwrap();
    assert_eq!(legacy_input.base_branch, None);
    assert!(
        serde_json::to_value(&legacy_input)
            .unwrap()
            .get("baseBranch")
            .is_none()
    );

    let with_base = CreateTaskInput {
        workspace_id: "ws-1".into(),
        provider: "codex".into(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: ApprovalPolicy::Ask,
        use_worktree: true,
        base_branch: Some("release/v1".into()),
        title: None,
        initial_prompt: vec![ContentBlock::Text {
            text: "ship".into(),
        }],
    };
    let with_base_wire = serde_json::to_value(&with_base).unwrap();
    assert_eq!(with_base_wire["baseBranch"], "release/v1");
    assert_eq!(
        serde_json::from_value::<CreateTaskInput>(with_base_wire).unwrap(),
        with_base
    );
}

#[test]
fn v15_workspace_and_ssh_host_defaults_round_trip() {
    let old = json!({
        "id": "ws", "name": "Project", "path": "/home/dev/repo",
        "isGit": true, "defaultProvider": null, "createdAt": 1
    });
    let workspace: braid_protocol::Workspace = serde_json::from_value(old).unwrap();
    assert_eq!(workspace.ssh_host_id, None);
    assert!(!workspace.pinned);
    assert!(!workspace.archived);
    assert_eq!(
        serde_json::to_value(&workspace).unwrap(),
        json!({
            "id": "ws",
            "name": "Project",
            "path": "/home/dev/repo",
            "isGit": true,
            "defaultProvider": null,
            "pinned": false,
            "archived": false,
            "createdAt": 1
        })
    );
    let remote = braid_protocol::Workspace {
        ssh_host_id: Some("dev".into()),
        pinned: true,
        ..workspace
    };
    let wire = serde_json::to_value(&remote).unwrap();
    assert_eq!(wire["sshHostId"], "dev");
    assert_eq!(wire["path"], "/home/dev/repo");
    assert_eq!(wire["pinned"], true);
    assert_eq!(wire["archived"], false);
    let config: braid_protocol::SshHostConfig = serde_json::from_value(json!({
        "id": "dev", "name": "Dev", "host": "dev"
    }))
    .unwrap();
    assert!(config.enabled);
    assert!(config.extra_ssh_args.is_empty());
    assert_eq!(config.pi_command, None);
    let config_wire = serde_json::to_value(&config).unwrap();
    assert!(config_wire.get("piCommand").is_none());

    let with_pi = braid_protocol::SshHostConfig {
        pi_command: Some("/home/dev/.bun/bin/pi".into()),
        ..config
    };
    let with_pi_wire = serde_json::to_value(&with_pi).unwrap();
    assert_eq!(with_pi_wire["piCommand"], "/home/dev/.bun/bin/pi");
    assert_eq!(
        serde_json::from_value::<braid_protocol::SshHostConfig>(with_pi_wire).unwrap(),
        with_pi
    );

    let legacy_test_result: braid_protocol::SshTestResult = serde_json::from_value(json!({
        "reachable": true,
        "os": "Linux",
        "remoteHome": "/home/dev",
        "gitVersion": "git version 2.43.0",
        "agyVersion": null,
        "codexVersion": null,
        "error": null
    }))
    .unwrap();
    assert_eq!(legacy_test_result.pi_version, None);
    assert!(
        serde_json::to_value(&legacy_test_result)
            .unwrap()
            .get("piVersion")
            .is_none()
    );

    let pi_test_result = braid_protocol::SshTestResult {
        pi_version: Some("1.8.0".into()),
        ..legacy_test_result
    };
    let pi_test_wire = serde_json::to_value(&pi_test_result).unwrap();
    assert_eq!(pi_test_wire["piVersion"], "1.8.0");
    assert_eq!(
        serde_json::from_value::<braid_protocol::SshTestResult>(pi_test_wire).unwrap(),
        pi_test_result
    );
}

#[test]
fn v123_ssh_opencode_and_remote_custom_acp_optional_fields_round_trip() {
    let legacy_host: braid_protocol::SshHostConfig = serde_json::from_value(json!({
        "id": "ubuntu-dev",
        "name": "Ubuntu Dev",
        "host": "ubuntu-dev"
    }))
    .unwrap();
    assert_eq!(legacy_host.opencode_command, None);
    let legacy_host_wire = serde_json::to_value(&legacy_host).unwrap();
    assert!(legacy_host_wire.get("opencodeCommand").is_none());

    let host_with_opencode = braid_protocol::SshHostConfig {
        opencode_command: Some("/home/dev/.local/bin/opencode".into()),
        ..legacy_host
    };
    let host_wire = serde_json::to_value(&host_with_opencode).unwrap();
    assert_eq!(
        host_wire["opencodeCommand"],
        "/home/dev/.local/bin/opencode"
    );
    assert_eq!(
        serde_json::from_value::<braid_protocol::SshHostConfig>(host_wire).unwrap(),
        host_with_opencode
    );

    let legacy_result: braid_protocol::SshTestResult = serde_json::from_value(json!({
        "reachable": true,
        "os": "Linux",
        "remoteHome": "/home/dev",
        "gitVersion": "git version 2.43.0",
        "agyVersion": null,
        "codexVersion": null,
        "error": null
    }))
    .unwrap();
    assert_eq!(legacy_result.opencode_version, None);
    assert!(
        serde_json::to_value(&legacy_result)
            .unwrap()
            .get("opencodeVersion")
            .is_none()
    );

    let result_with_opencode = braid_protocol::SshTestResult {
        opencode_version: Some("opencode v2.4.5".into()),
        ..legacy_result
    };
    let result_wire = serde_json::to_value(&result_with_opencode).unwrap();
    assert_eq!(result_wire["opencodeVersion"], "opencode v2.4.5");
    assert_eq!(
        serde_json::from_value::<braid_protocol::SshTestResult>(result_wire).unwrap(),
        result_with_opencode
    );

    let legacy_custom_acp: braid_protocol::CustomAcpProviderConfig =
        serde_json::from_value(json!({
            "id": "hermes",
            "displayName": "Hermes",
            "command": "hermes",
            "args": ["acp"]
        }))
        .unwrap();
    assert_eq!(legacy_custom_acp.ssh_host_id, None);
    assert!(
        serde_json::to_value(&legacy_custom_acp)
            .unwrap()
            .get("sshHostId")
            .is_none()
    );

    let remote_custom_acp = braid_protocol::CustomAcpProviderConfig {
        ssh_host_id: Some("ubuntu-dev".into()),
        ..legacy_custom_acp
    };
    let remote_acp_wire = serde_json::to_value(&remote_custom_acp).unwrap();
    assert_eq!(remote_acp_wire["sshHostId"], "ubuntu-dev");
    assert_eq!(
        serde_json::from_value::<braid_protocol::CustomAcpProviderConfig>(remote_acp_wire).unwrap(),
        remote_custom_acp
    );
}

#[test]
fn v16_workspace_patch_distinguishes_absent_null_and_set_default_provider() {
    let absent: braid_protocol::WorkspacePatch =
        serde_json::from_value(json!({"name": "新名称", "pinned": true})).unwrap();
    assert_eq!(absent.name.as_deref(), Some("新名称"));
    assert_eq!(absent.default_provider, None);
    assert_eq!(absent.pinned, Some(true));
    assert_eq!(absent.archived, None);
    assert_eq!(
        serde_json::to_value(&absent).unwrap(),
        json!({"name": "新名称", "pinned": true})
    );

    let cleared: braid_protocol::WorkspacePatch =
        serde_json::from_value(json!({"defaultProvider": null})).unwrap();
    assert_eq!(cleared.default_provider, Some(None));
    assert_eq!(
        serde_json::to_value(&cleared).unwrap(),
        json!({"defaultProvider": null})
    );

    let set_provider: braid_protocol::WorkspacePatch =
        serde_json::from_value(json!({"defaultProvider": "codex", "archived": true})).unwrap();
    assert_eq!(set_provider.default_provider, Some(Some("codex".into())));
    assert_eq!(set_provider.archived, Some(true));
    assert_eq!(
        serde_json::to_value(&set_provider).unwrap(),
        json!({"defaultProvider": "codex", "archived": true})
    );
}

#[test]
fn v124_interactive_questionnaire_events_and_pending_dto_round_trip() {
    use braid_protocol::{
        PendingQuestion, QuestionAnswer, QuestionItem, QuestionOption, QuestionReplyMode,
    };

    let minimal_option: QuestionOption =
        serde_json::from_value(json!({"id": "opt_1", "label": "使用 PostgreSQL"})).unwrap();
    assert_eq!(minimal_option.description, None);
    assert!(!minimal_option.recommended);
    assert!(
        serde_json::to_value(&minimal_option)
            .unwrap()
            .get("description")
            .is_none()
    );

    let minimal_item: QuestionItem = serde_json::from_value(json!({
        "id": "q1",
        "prompt": "选择数据库",
        "options": [{"id": "opt_1", "label": "PostgreSQL"}]
    }))
    .unwrap();
    assert_eq!(minimal_item.header, None);
    assert!(!minimal_item.multi_select);
    assert!(!minimal_item.allow_other);
    assert!(!minimal_item.is_secret);

    let minimal_answer: QuestionAnswer =
        serde_json::from_value(json!({"questionId": "q1"})).unwrap();
    assert!(minimal_answer.selected_option_ids.is_empty());
    assert!(minimal_answer.selected_labels.is_empty());
    assert_eq!(minimal_answer.custom_text, None);

    let pending = PendingQuestion {
        task_id: "task-1".into(),
        task_title: "架构选型".into(),
        provider: "codex".into(),
        request_id: "req-1".into(),
        item_id: Some("item-1".into()),
        title: None,
        mode: QuestionReplyMode::BlockingRpc,
        questions: vec![QuestionItem {
            id: "q1".into(),
            header: Some("认证方式".into()),
            prompt: "选择 API 密钥模式".into(),
            options: vec![
                QuestionOption {
                    id: "opt_1".into(),
                    label: "OAuth 2.0".into(),
                    description: Some("推荐用于多租户".into()),
                    recommended: true,
                },
                QuestionOption {
                    id: "opt_2".into(),
                    label: "API Key".into(),
                    description: None,
                    recommended: false,
                },
            ],
            multi_select: false,
            allow_other: true,
            is_secret: true,
        }],
        requested_at: 1_796_364_000_500,
    };

    let wire = serde_json::to_value(&pending).unwrap();
    assert_eq!(wire["mode"], "blockingRpc");
    assert_eq!(wire["taskId"], "task-1");
    assert_eq!(wire["taskTitle"], "架构选型");
    assert_eq!(wire["requestId"], "req-1");
    assert_eq!(wire["itemId"], "item-1");
    assert!(wire.get("title").is_none());
    assert_eq!(wire["questions"][0]["isSecret"], true);
    assert_eq!(wire["questions"][0]["allowOther"], true);
    assert_eq!(wire["questions"][0]["options"][0]["recommended"], true);
    assert_eq!(
        serde_json::from_value::<PendingQuestion>(wire).unwrap(),
        pending
    );

    let resolved: TaskEvent = serde_json::from_value(json!({
        "type": "questionResolved",
        "requestId": "req-1",
        "answers": [
            {
                "questionId": "q1",
                "selectedOptionIds": ["opt_1"],
                "selectedLabels": ["OAuth 2.0"],
                "customText": "额外备注"
            }
        ]
    }))
    .unwrap();
    assert!(matches!(
        resolved,
        TaskEvent::QuestionResolved {
            ref request_id,
            ref answers,
            dismissed: false
        } if request_id == "req-1" && answers.len() == 1 && answers[0].custom_text.as_deref() == Some("额外备注")
    ));
}

#[test]
fn v125_remote_gateway_dto_round_trip_and_redaction() {
    use braid_protocol::{
        GatewayBindMode, GatewayDevicePlatform, RemoteGatewayConfig, RemoteGatewayDevice,
        RemoteGatewayPairingTicket, RemoteGatewayStatus,
    };

    let default_cfg: RemoteGatewayConfig = serde_json::from_value(json!({})).unwrap();
    assert_eq!(default_cfg, RemoteGatewayConfig::default());
    assert!(!default_cfg.enabled);
    assert_eq!(default_cfg.bind_mode, GatewayBindMode::Tailscale);
    assert_eq!(default_cfg.port, 7433);
    assert!(!default_cfg.allow_lan);

    let cfg_wire = serde_json::to_value(&default_cfg).unwrap();
    assert_eq!(cfg_wire["bindMode"], "tailscale");
    assert_eq!(cfg_wire["port"], 7433);
    assert_eq!(cfg_wire["allowLan"], false);
    assert_eq!(
        serde_json::from_value::<RemoteGatewayConfig>(cfg_wire).unwrap(),
        default_cfg
    );

    let status = RemoteGatewayStatus {
        running: true,
        enabled: true,
        bind_mode: GatewayBindMode::Tailscale,
        listen_addr: Some("100.88.12.34:7433".into()),
        base_url: Some("http://100.88.12.34:7433".into()),
        tailscale_ip: Some("100.88.12.34".into()),
        fallback_to_loopback: false,
        fallback_reason: None,
        host_name: "Workstation-Win11".into(),
        paired_device_count: 2,
        active_ws_connections: 1,
    };
    let status_wire = serde_json::to_value(&status).unwrap();
    assert_eq!(status_wire["running"], true);
    assert_eq!(status_wire["enabled"], true);
    assert_eq!(status_wire["bindMode"], "tailscale");
    assert_eq!(status_wire["listenAddr"], "100.88.12.34:7433");
    assert_eq!(status_wire["baseUrl"], "http://100.88.12.34:7433");
    assert_eq!(status_wire["tailscaleIp"], "100.88.12.34");
    assert_eq!(status_wire["fallbackToLoopback"], false);
    assert_eq!(status_wire["hostName"], "Workstation-Win11");
    assert_eq!(status_wire["pairedDeviceCount"], 2);
    assert_eq!(status_wire["activeWsConnections"], 1);
    assert_eq!(
        serde_json::from_value::<RemoteGatewayStatus>(status_wire).unwrap(),
        status
    );

    let ticket = RemoteGatewayPairingTicket {
        pairing_id: "pair-01".into(),
        code: "ABCD-EFGH-JKLM-NPQR".into(),
        uri: "braid://pair?v=1&url=http%3A%2F%2F100.88.12.34%3A7433&code=ABCD-EFGH-JKLM-NPQR"
            .into(),
        qr_svg: "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".into(),
        expires_at: 1_796_905_300_000,
    };
    let debug_text = format!("{ticket:?}");
    assert!(!debug_text.contains("ABCD-EFGH-JKLM-NPQR"));
    assert!(!debug_text.contains("<svg"));
    let ticket_wire = serde_json::to_value(&ticket).unwrap();
    assert_eq!(ticket_wire["pairingId"], "pair-01");
    assert_eq!(ticket_wire["qrSvg"], ticket.qr_svg);
    assert_eq!(
        serde_json::from_value::<RemoteGatewayPairingTicket>(ticket_wire).unwrap(),
        ticket
    );

    let device = RemoteGatewayDevice {
        id: "dev-01".into(),
        name: "Pixel 9 Pro".into(),
        platform: GatewayDevicePlatform::Android,
        app_version: Some("0.4.0".into()),
        created_at: 1_796_900_000_000,
        last_seen_at: 1_796_905_000_000,
        revoked_at: None,
        online: true,
    };
    let device_wire = serde_json::to_value(&device).unwrap();
    assert_eq!(device_wire["platform"], "android");
    assert_eq!(device_wire["appVersion"], "0.4.0");
    assert_eq!(device_wire["online"], true);
    assert!(device_wire.get("tokenHash").is_none());
    assert_eq!(
        serde_json::from_value::<RemoteGatewayDevice>(device_wire).unwrap(),
        device
    );

    let legacy_device: RemoteGatewayDevice = serde_json::from_value(serde_json::json!({
        "id": "dev-legacy",
        "name": "Legacy Phone",
        "platform": "ios",
        "createdAt": 1_796_900_000_000_i64,
        "lastSeenAt": 1_796_905_000_000_i64
    }))
    .unwrap();
    assert!(!legacy_device.online);
}

#[test]
fn v132_subagent_tool_kind_and_parent_item_id_round_trip() {
    let parent_event = TaskEvent::ToolCallStarted {
        item_id: "subagent-1".into(),
        kind: braid_protocol::ToolKind::Subagent,
        title: "Explore: auth middleware".into(),
        input: Some(serde_json::json!({ "subagent_type": "Explore" })),
        locations: Vec::new(),
        parent_item_id: None,
    };
    let parent_wire = serde_json::to_value(&parent_event).unwrap();
    assert_eq!(parent_wire["kind"], "subagent");
    assert!(parent_wire.get("parentItemId").is_none());
    assert_eq!(
        serde_json::from_value::<TaskEvent>(parent_wire).unwrap(),
        parent_event
    );

    let child_event = TaskEvent::ToolCallStarted {
        item_id: "child-read-1".into(),
        kind: braid_protocol::ToolKind::Read,
        title: "Read: src/auth.rs".into(),
        input: None,
        locations: Vec::new(),
        parent_item_id: Some("subagent-1".into()),
    };
    let child_wire = serde_json::to_value(&child_event).unwrap();
    assert_eq!(child_wire["parentItemId"], "subagent-1");
    assert_eq!(
        serde_json::from_value::<TaskEvent>(child_wire).unwrap(),
        child_event
    );
}

#[test]
fn v134_turn_steered_event_round_trip() {
    let envelope = TaskEventEnvelope {
        task_id: "01JEN8W4BR5Z2TKCGAPTSVNC9H".into(),
        seq: 7,
        ts: 1_796_364_000_070,
        turn_id: Some("01JEN8WB63SR0CK5KV3E8ZX1JG".into()),
        event: TaskEvent::TurnSteered {
            text: "只改前端，不要动后端接口".into(),
        },
    };
    let wire = serde_json::to_value(&envelope).unwrap();
    assert_eq!(
        wire,
        json!({
            "taskId": "01JEN8W4BR5Z2TKCGAPTSVNC9H",
            "seq": 7,
            "ts": 1_796_364_000_070_i64,
            "turnId": "01JEN8WB63SR0CK5KV3E8ZX1JG",
            "event": {
                "type": "turnSteered",
                "text": "只改前端，不要动后端接口"
            }
        })
    );
    assert_eq!(
        serde_json::from_value::<TaskEventEnvelope>(wire).unwrap(),
        envelope
    );
}
