use braid_protocol::{FileReadResult, TaskEvent, TaskEventEnvelope, TaskFilter, TaskPatch};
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
