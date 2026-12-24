//! Interactive questionnaire broker, persisted recovery, and plain-text answer formatting.

use std::collections::HashMap;

use braid_protocol::{
    PendingQuestion, QuestionAnswer, QuestionItem, QuestionReplyMode, Task, TaskEvent, TaskId,
    TurnId,
};
use braid_store::Store;
use parking_lot::Mutex;

use crate::error::{BraidError, Result};
use crate::support::map_store_error;

/// Maximum trailing event window scanned when recovering unresolved `PromptReply`
/// questionnaires after an application restart.
const PERSISTED_SCAN_WINDOW: u64 = 2000;

struct PendingQuestionEntry {
    question: PendingQuestion,
    turn_id: Option<TurnId>,
}

#[derive(Default)]
struct QuestionState {
    pending: HashMap<(TaskId, String), PendingQuestionEntry>,
}

/// Outcome returned when removing and resolving a pending questionnaire request.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedPendingQuestion {
    pub turn_id: Option<TurnId>,
    pub has_remaining_blocking_for_task: bool,
}

/// Tracks live pending interactive questionnaires across all tasks.
#[derive(Default)]
pub struct QuestionBroker {
    state: Mutex<QuestionState>,
}

impl QuestionBroker {
    /// Creates an empty questionnaire broker.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a pending interactive questionnaire for `task_id`.
    ///
    /// When a `BlockingRpc` questionnaire arrives for the same `item_id` as an earlier
    /// `PromptReply` fallback (for example an ACP agent emitting both a `tool_call` update
    /// and a standard `elicitation/create` request), the superseded `PromptReply` entry
    /// is removed automatically.
    pub fn add_pending(&self, question: PendingQuestion, turn_id: Option<TurnId>) {
        let mut state = self.state.lock();
        if question.mode == QuestionReplyMode::BlockingRpc
            && let Some(item_id) = question.item_id.as_deref()
        {
            let task_id = question.task_id.as_str();
            state.pending.retain(|(tid, _), entry| {
                !(tid == task_id
                    && entry.question.mode == QuestionReplyMode::PromptReply
                    && entry.question.item_id.as_deref() == Some(item_id))
            });
        }
        let key = (question.task_id.clone(), question.request_id.clone());
        state
            .pending
            .insert(key, PendingQuestionEntry { question, turn_id });
    }

    /// Returns a cloned copy of a pending questionnaire without removing it.
    pub fn get_pending(
        &self,
        task_id: &str,
        request_id: &str,
    ) -> Option<(PendingQuestion, Option<TurnId>)> {
        let state = self.state.lock();
        state
            .pending
            .get(&(task_id.to_owned(), request_id.to_owned()))
            .map(|entry| (entry.question.clone(), entry.turn_id.clone()))
    }

    /// Removes a pending questionnaire and reports whether any `BlockingRpc`
    /// questionnaires remain for the same task.
    pub(crate) fn remove_pending(
        &self,
        task_id: &str,
        request_id: &str,
    ) -> Option<ResolvedPendingQuestion> {
        let mut state = self.state.lock();
        let entry = state
            .pending
            .remove(&(task_id.to_owned(), request_id.to_owned()))?;
        let has_remaining_blocking_for_task = state.pending.iter().any(|((tid, _), item)| {
            tid == task_id && item.question.mode == QuestionReplyMode::BlockingRpc
        });
        Some(ResolvedPendingQuestion {
            turn_id: entry.turn_id,
            has_remaining_blocking_for_task,
        })
    }

    /// Lists all pending questionnaires sorted oldest-first.
    pub fn list_pending(&self) -> Vec<PendingQuestion> {
        let state = self.state.lock();
        let mut items: Vec<PendingQuestion> = state
            .pending
            .values()
            .map(|entry| entry.question.clone())
            .collect();
        sort_pending_questions(&mut items);
        items
    }

    /// Returns `true` when `task_id` has at least one pending `BlockingRpc` questionnaire.
    pub fn has_pending_blocking(&self, task_id: &str) -> bool {
        self.state.lock().pending.iter().any(|((tid, _), entry)| {
            tid == task_id && entry.question.mode == QuestionReplyMode::BlockingRpc
        })
    }

    /// Returns `true` when `task_id` has at least one pending `PromptReply` questionnaire.
    pub fn has_pending_prompt_reply(&self, task_id: &str) -> bool {
        self.state.lock().pending.iter().any(|((tid, _), entry)| {
            tid == task_id && entry.question.mode == QuestionReplyMode::PromptReply
        })
    }

    /// Removes and returns all pending `PromptReply` questionnaires for `task_id`
    /// (oldest first).
    pub(crate) fn take_pending_prompt_replies(
        &self,
        task_id: &str,
    ) -> Vec<(PendingQuestion, Option<TurnId>)> {
        let mut state = self.state.lock();
        let keys: Vec<(TaskId, String)> = state
            .pending
            .iter()
            .filter(|((tid, _), entry)| {
                tid == task_id && entry.question.mode == QuestionReplyMode::PromptReply
            })
            .map(|(key, _)| key.clone())
            .collect();
        let mut removed: Vec<(PendingQuestion, Option<TurnId>)> = keys
            .into_iter()
            .filter_map(|key| {
                state
                    .pending
                    .remove(&key)
                    .map(|entry| (entry.question, entry.turn_id))
            })
            .collect();
        removed.sort_by(|(a, _), (b, _)| {
            a.requested_at
                .cmp(&b.requested_at)
                .then_with(|| a.request_id.cmp(&b.request_id))
        });
        removed
    }

    /// Clears only `BlockingRpc` questionnaires for `task_id` (e.g. on turn completion,
    /// cancel, or crash). `PromptReply` questionnaires survive `TurnCompleted`!
    pub fn clear_task_blocking(&self, task_id: &str) {
        self.state.lock().pending.retain(|(tid, _), entry| {
            tid != task_id || entry.question.mode != QuestionReplyMode::BlockingRpc
        });
    }

    /// Clears every pending questionnaire for `task_id` (e.g. when deleting a task).
    pub fn clear_task_all(&self, task_id: &str) {
        self.state
            .lock()
            .pending
            .retain(|(tid, _), _| tid != task_id);
    }
}

fn sort_pending_questions(items: &mut [PendingQuestion]) {
    items.sort_by(|a, b| {
        a.requested_at
            .cmp(&b.requested_at)
            .then_with(|| a.task_id.cmp(&b.task_id))
            .then_with(|| a.request_id.cmp(&b.request_id))
    });
}

/// Scans persisted trailing events for `task` to recover any unresolved
/// `QuestionReplyMode::PromptReply` questionnaires that have not been followed
/// by a newer `TurnStarted` or matching `QuestionResolved`.
pub(crate) async fn find_persisted_pending_prompt_questions(
    store: &Store,
    task: &Task,
) -> Result<Vec<(PendingQuestion, Option<TurnId>)>> {
    let min_seq = task.last_event_seq.saturating_sub(PERSISTED_SCAN_WINDOW);
    let events = store
        .events()
        .trailing_question_events_after_last_turn(&task.id, min_seq)
        .await
        .map_err(map_store_error)?;
    let mut active: HashMap<String, (PendingQuestion, Option<TurnId>)> = HashMap::new();

    for env in events {
        match env.event {
            TaskEvent::QuestionRequested {
                request_id,
                item_id,
                title,
                mode: QuestionReplyMode::PromptReply,
                questions,
            } => {
                let pending = PendingQuestion {
                    task_id: task.id.clone(),
                    task_title: task.title.clone(),
                    provider: task.provider.clone(),
                    request_id: request_id.clone(),
                    item_id,
                    title,
                    mode: QuestionReplyMode::PromptReply,
                    questions,
                    requested_at: env.ts,
                };
                active.insert(request_id, (pending, env.turn_id));
            }
            TaskEvent::QuestionRequested {
                item_id: Some(blocking_item_id),
                mode: QuestionReplyMode::BlockingRpc,
                ..
            } => {
                // A BlockingRpc elicitation for the same tool call supersedes any
                // earlier PromptReply fallback emitted from the tool_call update.
                active.retain(|_, (pending, _)| {
                    pending.item_id.as_deref() != Some(blocking_item_id.as_str())
                });
            }
            TaskEvent::QuestionResolved { request_id, .. } => {
                active.remove(&request_id);
            }
            _ => {}
        }
    }

    let mut result: Vec<(PendingQuestion, Option<TurnId>)> = active.into_values().collect();
    result.sort_by(|(a, _), (b, _)| {
        a.requested_at
            .cmp(&b.requested_at)
            .then_with(|| a.request_id.cmp(&b.request_id))
    });
    Ok(result)
}

/// Fills missing `selected_labels` from `questions` so persisted `QuestionResolved`
/// events always carry human-readable labels even if a caller sent only option IDs.
pub fn normalize_answers(
    questions: &[QuestionItem],
    answers: Vec<QuestionAnswer>,
) -> Vec<QuestionAnswer> {
    answers
        .into_iter()
        .map(|mut ans| {
            let item = questions.iter().find(|q| q.id == ans.question_id);
            if let Some(q) = item {
                if ans.selected_labels.is_empty() && !ans.selected_option_ids.is_empty() {
                    ans.selected_labels = ans
                        .selected_option_ids
                        .iter()
                        .filter_map(|opt_id| {
                            q.options
                                .iter()
                                .find(|opt| &opt.id == opt_id)
                                .map(|opt| opt.label.clone())
                        })
                        .collect();
                } else if ans.selected_option_ids.is_empty() && !ans.selected_labels.is_empty() {
                    ans.selected_option_ids = ans
                        .selected_labels
                        .iter()
                        .filter_map(|label| {
                            q.options
                                .iter()
                                .find(|opt| &opt.label == label)
                                .map(|opt| opt.id.clone())
                        })
                        .collect();
                }
            }
            if let Some(text) = ans.custom_text.as_deref() {
                let trimmed = text.trim();
                ans.custom_text = (!trimmed.is_empty()).then(|| trimmed.to_owned());
            }
            ans
        })
        .collect()
}

/// Formats structured questionnaire answers into a clear, unambiguous plain-text reply
/// suitable for `QuestionReplyMode::PromptReply` follow-up turns.
///
/// - Single-question questionnaires emit the selected option index & label directly
///   (and/or custom "Other" text).
/// - Multi-question questionnaires list each question as:
///   `1. <question prompt>\n-> [index] <option label>` separated by blank lines.
pub fn format_prompt_reply_answers(
    questions: &[QuestionItem],
    answers: &[QuestionAnswer],
) -> Result<String> {
    let mut formatted_entries: Vec<(usize, String, String)> = Vec::new();

    if questions.is_empty() {
        for (idx, ans) in answers.iter().enumerate() {
            let value = format_single_answer(None, ans);
            if !value.is_empty() {
                formatted_entries.push((idx + 1, ans.question_id.clone(), value));
            }
        }
    } else {
        for (idx, question) in questions.iter().enumerate() {
            let ans = answers
                .iter()
                .find(|a| a.question_id == question.id)
                .or_else(|| {
                    if questions.len() == 1 && answers.len() == 1 {
                        answers.first()
                    } else {
                        None
                    }
                });
            if let Some(answer) = ans {
                let value = format_single_answer(Some(question), answer);
                if !value.is_empty() {
                    formatted_entries.push((idx + 1, question.prompt.trim().to_owned(), value));
                }
            }
        }
    }

    if formatted_entries.is_empty() {
        return Err(BraidError::new(
            "invalid_input",
            "请至少选择一个选项或填写自定义回答。",
        ));
    }

    if questions.len() <= 1 && formatted_entries.len() == 1 {
        return Ok(formatted_entries.remove(0).2);
    }

    let blocks: Vec<String> = formatted_entries
        .into_iter()
        .map(|(num, prompt, answer)| format!("{num}. {prompt}\n-> {answer}"))
        .collect();
    Ok(blocks.join("\n\n"))
}

fn format_single_answer(question: Option<&QuestionItem>, answer: &QuestionAnswer) -> String {
    let mut parts: Vec<String> = Vec::new();

    if let Some(q) = question {
        if !answer.selected_option_ids.is_empty() {
            for opt_id in &answer.selected_option_ids {
                if let Some((idx, opt)) = q
                    .options
                    .iter()
                    .enumerate()
                    .find(|(_, opt)| &opt.id == opt_id)
                {
                    parts.push(format!("[{}] {}", idx + 1, opt.label));
                }
            }
        }
        if parts.is_empty() && !answer.selected_labels.is_empty() {
            for label in &answer.selected_labels {
                if let Some((idx, opt)) = q
                    .options
                    .iter()
                    .enumerate()
                    .find(|(_, opt)| &opt.label == label)
                {
                    parts.push(format!("[{}] {}", idx + 1, opt.label));
                } else {
                    let trimmed = label.trim();
                    if !trimmed.is_empty() {
                        parts.push(trimmed.to_owned());
                    }
                }
            }
        }
    } else {
        for label in &answer.selected_labels {
            let trimmed = label.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed.to_owned());
            }
        }
        if parts.is_empty() {
            for opt_id in &answer.selected_option_ids {
                let trimmed = opt_id.trim();
                if !trimmed.is_empty() {
                    parts.push(trimmed.to_owned());
                }
            }
        }
    }

    if let Some(custom) = answer
        .custom_text
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if parts.is_empty() {
            parts.push(custom.to_owned());
        } else {
            parts.push(format!("其他：{custom}"));
        }
    }

    parts.join("；")
}

/// Checks whether a provider error message corresponds to a recoverable JSON-RPC `-32602`
/// rejection caused by sending media attachments while a question is pending.
pub(crate) fn is_recoverable_pending_question_rejection(message: &str) -> bool {
    let lower = message.to_ascii_lowercase();
    (lower.contains("-32602") || lower.contains("invalid params"))
        && (lower.contains("pending question") || lower.contains("media attachments"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use braid_protocol::QuestionOption;

    fn sample_questions() -> Vec<QuestionItem> {
        vec![
            QuestionItem {
                id: "q1".into(),
                header: Some("部署环境".into()),
                prompt: "目标发布环境？".into(),
                options: vec![
                    QuestionOption {
                        id: "opt_1".into(),
                        label: "Staging".into(),
                        description: None,
                        recommended: true,
                    },
                    QuestionOption {
                        id: "opt_2".into(),
                        label: "Production".into(),
                        description: None,
                        recommended: false,
                    },
                ],
                multi_select: false,
                allow_other: true,
                is_secret: false,
            },
            QuestionItem {
                id: "q2".into(),
                header: Some("验证项".into()),
                prompt: "需要执行哪些检查？".into(),
                options: vec![
                    QuestionOption {
                        id: "opt_1".into(),
                        label: "单元测试".into(),
                        description: None,
                        recommended: false,
                    },
                    QuestionOption {
                        id: "opt_2".into(),
                        label: "E2E 回归".into(),
                        description: None,
                        recommended: false,
                    },
                ],
                multi_select: true,
                allow_other: true,
                is_secret: false,
            },
        ]
    }

    #[test]
    fn formats_single_and_multi_question_prompt_replies() {
        let questions = sample_questions();

        let single = format_prompt_reply_answers(
            &questions[..1],
            &[QuestionAnswer {
                question_id: "q1".into(),
                selected_option_ids: vec!["opt_1".into()],
                selected_labels: vec!["Staging".into()],
                custom_text: None,
            }],
        )
        .unwrap();
        assert_eq!(single, "[1] Staging");

        let single_custom = format_prompt_reply_answers(
            &questions[..1],
            &[QuestionAnswer {
                question_id: "q1".into(),
                selected_option_ids: vec![],
                selected_labels: vec![],
                custom_text: Some("先发 canary 再观察 10 分钟".into()),
            }],
        )
        .unwrap();
        assert_eq!(single_custom, "先发 canary 再观察 10 分钟");

        let multi = format_prompt_reply_answers(
            &questions,
            &[
                QuestionAnswer {
                    question_id: "q1".into(),
                    selected_option_ids: vec!["opt_2".into()],
                    selected_labels: vec![],
                    custom_text: None,
                },
                QuestionAnswer {
                    question_id: "q2".into(),
                    selected_option_ids: vec!["opt_1".into(), "opt_2".into()],
                    selected_labels: vec![],
                    custom_text: Some("补充性能压测".into()),
                },
            ],
        )
        .unwrap();
        assert_eq!(
            multi,
            "1. 目标发布环境？\n-> [2] Production\n\n2. 需要执行哪些检查？\n-> [1] 单元测试；[2] E2E 回归；其他：补充性能压测"
        );
    }

    #[test]
    fn broker_preserves_prompt_reply_when_clearing_blocking_questions() {
        let broker = QuestionBroker::new();
        broker.add_pending(
            PendingQuestion {
                task_id: "t1".into(),
                task_title: "T1".into(),
                provider: "codex".into(),
                request_id: "req-blocking".into(),
                item_id: None,
                title: None,
                mode: QuestionReplyMode::BlockingRpc,
                questions: vec![],
                requested_at: 100,
            },
            Some("turn-1".into()),
        );
        broker.add_pending(
            PendingQuestion {
                task_id: "t1".into(),
                task_title: "T1".into(),
                provider: "agy".into(),
                request_id: "req-prompt".into(),
                item_id: None,
                title: None,
                mode: QuestionReplyMode::PromptReply,
                questions: vec![],
                requested_at: 200,
            },
            Some("turn-1".into()),
        );

        assert!(broker.has_pending_blocking("t1"));
        assert!(broker.has_pending_prompt_reply("t1"));

        broker.clear_task_blocking("t1");
        assert!(!broker.has_pending_blocking("t1"));
        assert!(broker.has_pending_prompt_reply("t1"));
        assert_eq!(broker.list_pending().len(), 1);
        assert_eq!(broker.list_pending()[0].request_id, "req-prompt");
    }

    #[test]
    fn detects_recoverable_pending_question_media_rejection() {
        assert!(is_recoverable_pending_question_rejection(
            "JSON-RPC error (-32602): Media attachments can't answer the agent's pending question; reply in text"
        ));
        assert!(!is_recoverable_pending_question_rejection(
            "JSON-RPC error (-32602): Invalid sessionId"
        ));
        assert!(!is_recoverable_pending_question_rejection(
            "ACP transport closed: EOF"
        ));
    }

    #[tokio::test]
    async fn blocking_rpc_supersedes_prompt_reply_with_same_item_id_in_broker_and_persisted_scan() {
        let broker = QuestionBroker::new();
        broker.add_pending(
            PendingQuestion {
                task_id: "t1".into(),
                task_title: "T1".into(),
                provider: "agy".into(),
                request_id: "call_ask_1".into(),
                item_id: Some("call_ask_1".into()),
                title: None,
                mode: QuestionReplyMode::PromptReply,
                questions: vec![],
                requested_at: 100,
            },
            Some("turn-1".into()),
        );
        broker.add_pending(
            PendingQuestion {
                task_id: "t1".into(),
                task_title: "T1".into(),
                provider: "agy".into(),
                request_id: "call_other".into(),
                item_id: Some("call_other".into()),
                title: None,
                mode: QuestionReplyMode::PromptReply,
                questions: vec![],
                requested_at: 101,
            },
            Some("turn-1".into()),
        );
        // BlockingRpc arrives for the same item_id -> supersedes `call_ask_1` only.
        broker.add_pending(
            PendingQuestion {
                task_id: "t1".into(),
                task_title: "T1".into(),
                provider: "agy".into(),
                request_id: "elicit-1".into(),
                item_id: Some("call_ask_1".into()),
                title: Some("The agent has 2 questions.".into()),
                mode: QuestionReplyMode::BlockingRpc,
                questions: vec![],
                requested_at: 105,
            },
            Some("turn-1".into()),
        );
        let ids: Vec<String> = broker
            .list_pending()
            .into_iter()
            .map(|q| q.request_id)
            .collect();
        assert_eq!(ids, vec!["call_other".to_string(), "elicit-1".to_string()]);

        // Also verify persisted recovery ignores PromptReply superseded by BlockingRpc.
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let ws = braid_protocol::Workspace {
            id: "ws-1".into(),
            name: "demo".into(),
            path: dir.path().to_string_lossy().into_owned(),
            ssh_host_id: None,
            is_git: false,
            default_provider: None,
            pinned: false,
            archived: false,
            created_at: 1,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        };
        store.workspaces().insert(&ws).await.unwrap();
        let mut task = Task {
            id: "task-1".into(),
            workspace_id: ws.id,
            title: "agy".into(),
            provider: "agy".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: braid_protocol::ApprovalPolicy::Ask,
            status: braid_protocol::TaskStatus::Idle,
            unread: false,
            cwd: ws.path,
            worktree: None,
            provider_session_id: None,
            diff_stats: braid_protocol::DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 1,
            updated_at: 1,
            last_event_seq: 0,
            parent: None,
        };
        store.tasks().insert(&task).await.unwrap();
        let saved = store
            .events()
            .append(
                &task.id,
                vec![
                    (
                        Some("turn-1".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "call_ask_1".into(),
                            item_id: Some("call_ask_1".into()),
                            title: None,
                            mode: QuestionReplyMode::PromptReply,
                            questions: vec![],
                        },
                        1000,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "elicit-1".into(),
                            item_id: Some("call_ask_1".into()),
                            title: Some("The agent has 2 questions.".into()),
                            mode: QuestionReplyMode::BlockingRpc,
                            questions: vec![],
                        },
                        1003,
                    ),
                    (
                        Some("turn-1".into()),
                        TaskEvent::QuestionResolved {
                            request_id: "elicit-1".into(),
                            answers: vec![],
                            dismissed: false,
                        },
                        2000,
                    ),
                ],
            )
            .await
            .unwrap();
        task.last_event_seq = saved.last().unwrap().seq;

        let recovered = find_persisted_pending_prompt_questions(&store, &task)
            .await
            .unwrap();
        assert!(
            recovered.is_empty(),
            "PromptReply superseded by BlockingRpc with same item_id must not remain pending: {recovered:?}"
        );
    }

    #[tokio::test]
    async fn persisted_pending_prompt_questions_covers_turn_override_resolved_window_and_heavy_payloads()
     {
        use braid_protocol::{ContentBlock, StopReason, ToolOutput, ToolStatus};
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();
        let ws = braid_protocol::Workspace {
            id: "ws-q".into(),
            name: "demo".into(),
            path: dir.path().to_string_lossy().into_owned(),
            ssh_host_id: None,
            is_git: false,
            default_provider: None,
            pinned: false,
            archived: false,
            created_at: 1,
            default_model: None,
            default_effort: None,
            default_approval_policy: None,
            default_use_worktree: None,
            additional_paths: Vec::new(),
        };
        store.workspaces().insert(&ws).await.unwrap();
        let mut task = Task {
            id: "task-q".into(),
            workspace_id: ws.id,
            title: "agy".into(),
            provider: "agy".into(),
            model: None,
            mode: None,
            effort: None,
            approval_policy: braid_protocol::ApprovalPolicy::Ask,
            status: braid_protocol::TaskStatus::Idle,
            unread: false,
            cwd: ws.path,
            worktree: None,
            provider_session_id: None,
            diff_stats: braid_protocol::DiffStats {
                files: 0,
                additions: 0,
                deletions: 0,
            },
            pinned: false,
            archived: false,
            created_at: 1,
            updated_at: 1,
            last_event_seq: 0,
            parent: None,
        };
        store.tasks().insert(&task).await.unwrap();

        // 1. Old unresolved PromptReply before a later TurnStarted is superseded.
        let saved = store
            .events()
            .append(
                &task.id,
                vec![
                    (
                        Some("t1".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "t1".into(),
                            content: vec![ContentBlock::Text { text: "hi".into() }],
                        },
                        100,
                    ),
                    (
                        Some("t1".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "q-old".into(),
                            item_id: Some("item-old".into()),
                            title: Some("Old".into()),
                            mode: QuestionReplyMode::PromptReply,
                            questions: sample_questions(),
                        },
                        101,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::TurnStarted {
                            turn_id: "t2".into(),
                            content: vec![ContentBlock::Text {
                                text: "answer".into(),
                            }],
                        },
                        200,
                    ),
                ],
            )
            .await
            .unwrap();
        task.last_event_seq = saved.last().unwrap().seq;
        assert!(
            find_persisted_pending_prompt_questions(&store, &task)
                .await
                .unwrap()
                .is_empty()
        );

        // 2. Multiple PromptReply after last turnStarted: one resolved, one superseded by BlockingRpc,
        //    two remain pending and are returned sorted oldest-first.
        let saved = store
            .events()
            .append(
                &task.id,
                vec![
                    (
                        Some("t2".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "q-resolved".into(),
                            item_id: Some("item-res".into()),
                            title: None,
                            mode: QuestionReplyMode::PromptReply,
                            questions: vec![],
                        },
                        201,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::QuestionResolved {
                            request_id: "q-resolved".into(),
                            answers: vec![],
                            dismissed: false,
                        },
                        202,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "q-superseded".into(),
                            item_id: Some("item-shared".into()),
                            title: None,
                            mode: QuestionReplyMode::PromptReply,
                            questions: vec![],
                        },
                        203,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "q-blocking".into(),
                            item_id: Some("item-shared".into()),
                            title: None,
                            mode: QuestionReplyMode::BlockingRpc,
                            questions: vec![],
                        },
                        204,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "q-keep-b".into(),
                            item_id: Some("item-b".into()),
                            title: None,
                            mode: QuestionReplyMode::PromptReply,
                            questions: vec![],
                        },
                        210,
                    ),
                    (
                        Some("t2".into()),
                        TaskEvent::QuestionRequested {
                            request_id: "q-keep-a".into(),
                            item_id: Some("item-a".into()),
                            title: None,
                            mode: QuestionReplyMode::PromptReply,
                            questions: vec![],
                        },
                        205,
                    ),
                ],
            )
            .await
            .unwrap();
        task.last_event_seq = saved.last().unwrap().seq;
        let pending = find_persisted_pending_prompt_questions(&store, &task)
            .await
            .unwrap();
        assert_eq!(
            pending
                .iter()
                .map(|(q, _)| q.request_id.as_str())
                .collect::<Vec<_>>(),
            vec!["q-keep-a", "q-keep-b"]
        );

        // 3. Exceeding the 2000-event window without another TurnStarted pushes older questions
        //    out of the trailing window, matching original PERSISTED_SCAN_WINDOW semantics.
        let mut filler = Vec::with_capacity(2005);
        for i in 0..2005_u64 {
            filler.push((
                Some("t2".into()),
                TaskEvent::MessageDelta {
                    item_id: "m".into(),
                    text: format!("d{i}"),
                },
                300 + i as i64,
            ));
        }
        let saved = store.events().append(&task.id, filler).await.unwrap();
        task.last_event_seq = saved.last().unwrap().seq;
        assert!(
            find_persisted_pending_prompt_questions(&store, &task)
                .await
                .unwrap()
                .is_empty(),
            "questions older than PERSISTED_SCAN_WINDOW must not be recovered"
        );

        // 4. Heavy Base64 screenshot + large ToolCallUpdated payloads after a new turnStarted:
        //    returns empty in sub-millisecond / low-millisecond time.
        let big_image = "B".repeat(1024 * 1024);
        let big_tool = "y".repeat(8192);
        let mut heavy = Vec::with_capacity(260);
        heavy.push((
            Some("t-heavy".into()),
            TaskEvent::TurnStarted {
                turn_id: "t-heavy".into(),
                content: vec![ContentBlock::Image {
                    mime_type: "image/png".into(),
                    data_base64: big_image,
                }],
            },
            5000,
        ));
        for i in 0..250_usize {
            heavy.push((
                Some("t-heavy".into()),
                TaskEvent::ToolCallUpdated {
                    item_id: format!("tool-{i}"),
                    status: ToolStatus::Completed,
                    title: None,
                    output: Some(ToolOutput::Text {
                        text: big_tool.clone(),
                    }),
                    locations: None,
                },
                5001 + i as i64,
            ));
        }
        heavy.push((
            Some("t-heavy".into()),
            TaskEvent::TurnCompleted {
                turn_id: "t-heavy".into(),
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 10,
            },
            6000,
        ));
        let saved = store.events().append(&task.id, heavy).await.unwrap();
        task.last_event_seq = saved.last().unwrap().seq;

        let started = Instant::now();
        let recovered = find_persisted_pending_prompt_questions(&store, &task)
            .await
            .unwrap();
        let elapsed = started.elapsed();
        eprintln!("find_persisted_pending_prompt_questions heavy scan took {elapsed:?}");
        assert!(recovered.is_empty());
        assert!(
            elapsed < Duration::from_millis(100),
            "heavy scan took {elapsed:?}; expected fast index-only scan"
        );
    }
}
