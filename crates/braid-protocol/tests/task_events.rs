use braid_protocol::{
    DiagnosticsDirTarget, DiagnosticsPaths, FileReadResult, ProviderConfig, ProviderEnvEntry,
    ProviderProcessMode, TaskEvent, TaskEventEnvelope, TaskFilter, TaskPatch,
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

#[test]
fn file_read_omits_text_for_binary_previews() {
    let preview = FileReadResult {
        text: None,
        binary: true,
        size: 42,
    };
    assert_eq!(
        serde_json::to_value(preview).unwrap(),
        json!({"binary": true, "size": 42})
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

    let custom = ProviderConfig {
        process_mode: ProviderProcessMode::PerTask,
        executable: Some(r"D:\工具 目录\agy.exe".into()),
        extra_args: vec!["--verbose".into()],
        env: vec![ProviderEnvEntry {
            key: "BRAID_LOG".into(),
            value: "debug".into(),
        }],
        enabled: true,
    };
    let wire = serde_json::to_value(&custom).unwrap();
    assert_eq!(
        wire,
        json!({
            "processMode": "perTask",
            "executable": r"D:\工具 目录\agy.exe",
            "extraArgs": ["--verbose"],
            "env": [{ "key": "BRAID_LOG", "value": "debug" }],
            "enabled": true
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
