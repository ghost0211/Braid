//! Safe alignment of replayed provider history with Braid's local turns.
//!
//! Providers replay history in their own shape: Antigravity's `session/load` only
//! returns text `user_message_chunk`s (images disappear), while Codex may replace
//! images with a `[图片附件]` text placeholder. The local database keeps the
//! original image blocks, so comparing images literally would reject an otherwise
//! byte-identical history. This module normalizes text and tolerates a source that
//! dropped local images, while keeping strict rejection for forked or ambiguous
//! histories.

use braid_protocol::{ContentBlock, TaskEvent};

use crate::error::{BraidError, Result};

/// Text Codex substitutes for an image block when replaying a native thread.
const IMAGE_PLACEHOLDER: &str = "[图片附件]";

/// One turn folded out of a task event stream for alignment purposes.
pub(crate) struct SyncTurn<'a> {
    pub id: &'a str,
    pub prompt: String,
    pub images: Vec<(&'a str, &'a str)>,
    pub reply: String,
    pub completed: bool,
    /// Counts the events attributed to this turn so intermediate tool progress can be
    /// distinguished from a finished reply.
    pub event_count: usize,
}

/// Local history operations required to adopt the replayed source history.
#[derive(Debug, Clone)]
pub(crate) struct SyncPlan<'a> {
    /// When set, truncate the local history at this turn's `TurnStarted` before writing.
    pub replace_local_tail: Option<&'a str>,
    /// Source turn IDs to write in order. A refreshed tail leads, followed by new turns.
    pub source_turn_ids: Vec<&'a str>,
}

/// Folds turn-scoped events into ordered turns for prefix or anchor comparison.
pub(crate) fn sync_turns<'a>(
    events: impl Iterator<Item = (Option<&'a str>, &'a TaskEvent)>,
) -> Vec<SyncTurn<'a>> {
    let mut turns: Vec<SyncTurn<'_>> = Vec::new();
    for (event_turn, event) in events {
        if let TaskEvent::TurnStarted { turn_id, content } = event {
            let mut turn = SyncTurn {
                id: turn_id,
                prompt: String::new(),
                images: Vec::new(),
                reply: String::new(),
                completed: false,
                event_count: 1,
            };
            for block in content {
                match block {
                    ContentBlock::Text { text } => turn.prompt.push_str(text),
                    ContentBlock::FileRef { path, range } => {
                        // ACP replays path references as text.
                        use std::fmt::Write as _;
                        let _ = write!(turn.prompt, "@{path}");
                        if let Some((start, end)) = range {
                            let _ = write!(turn.prompt, "#L{start}-L{end}");
                        }
                    }
                    ContentBlock::Image {
                        mime_type,
                        data_base64,
                    } => turn.images.push((mime_type, data_base64)),
                }
            }
            turns.push(turn);
            continue;
        }
        let Some(turn) = turns
            .last_mut()
            .filter(|turn| event_belongs_to(event_turn, turn.id, event))
        else {
            continue;
        };
        turn.event_count += 1;
        match event {
            TaskEvent::MessageDelta { text, .. } => turn.reply.push_str(text),
            TaskEvent::TurnCompleted { .. } => turn.completed = true,
            _ => {}
        }
    }
    turns
}

fn event_belongs_to(event_turn: Option<&str>, turn_id: &str, event: &TaskEvent) -> bool {
    event_turn == Some(turn_id)
        || matches!(
            event,
            TaskEvent::TurnCompleted { turn_id: id, .. } if id == turn_id
        )
}

/// Aligns the local prefix with the replayed source and plans the history write.
///
/// Non-tail turns must match exactly. The local tail may be an interrupted snapshot of
/// the same source turn when the source reply extends the local one (an empty local
/// reply, intermediate progress text, or extra tool events). Rewritten, shortened, or
/// forked tails remain [`BraidError::CONFLICT`]. When the source dropped leading system
/// turns, a unique sliding-window anchor is accepted instead.
pub(crate) fn align_external_turns<'a>(
    local: &[SyncTurn<'a>],
    source: &[SyncTurn<'a>],
) -> Result<SyncPlan<'a>> {
    // Only the final local turn may be an interrupted snapshot; earlier gaps would
    // splice unrelated history.
    if local
        .iter()
        .take(local.len().saturating_sub(1))
        .any(|turn| !turn.completed)
    {
        return Err(conflict());
    }
    if local.is_empty() {
        return Ok(SyncPlan {
            replace_local_tail: None,
            source_turn_ids: completed_prefix(source),
        });
    }
    if local.len() > source.len() {
        return Err(conflict());
    }

    if let Some(plan) = align_window(local, source, 0) {
        return Ok(plan);
    }

    // Never anchor on a fully empty local history: blank turns match anything.
    let has_content = local.iter().any(|turn| {
        !normalize_text(&turn.prompt).is_empty() || !normalize_text(&turn.reply).is_empty()
    });
    if !has_content {
        return Err(conflict());
    }

    // The source may have prepended turns (for example a system bootstrap turn).
    // Only a single matching window is safe to anchor on; multiple candidates mean
    // the histories are ambiguous and must not be merged.
    let mut plans = Vec::new();
    for start in 1..=source.len() - local.len() {
        if let Some(plan) = align_window(local, source, start) {
            plans.push(plan);
        }
    }
    match plans.as_slice() {
        [plan] => Ok(plan.clone()),
        _ => Err(conflict()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TailMatch {
    /// The source tail is byte-identical apart from harmless event replay noise.
    Same,
    /// The source tail continued the local tail and must replace it.
    Replace,
}

fn align_window<'a>(
    local: &[SyncTurn<'a>],
    source: &[SyncTurn<'a>],
    start: usize,
) -> Option<SyncPlan<'a>> {
    let window = source.get(start..start + local.len())?;
    let (tail_local, prefix_local) = local.split_last()?;
    let (tail_source, prefix_source) = window.split_last()?;
    if !prefix_local
        .iter()
        .zip(prefix_source)
        .all(|(local, source)| turns_match(local, source))
    {
        return None;
    }
    let tail = tail_turn_match(tail_local, tail_source)?;
    let mut source_turn_ids = completed_prefix(&source[start + local.len()..]);
    let replace_local_tail = match tail {
        TailMatch::Same => None,
        TailMatch::Replace => {
            // Write the refreshed tail first, then every new completed turn.
            source_turn_ids.insert(0, tail_source.id);
            Some(tail_local.id)
        }
    };
    Some(SyncPlan {
        replace_local_tail,
        source_turn_ids,
    })
}

/// Matches the last local turn against the source position it may have continued into.
fn tail_turn_match(local: &SyncTurn<'_>, source: &SyncTurn<'_>) -> Option<TailMatch> {
    if !prompt_matches(local, source, &normalize_text(&local.reply)) {
        return None;
    }
    let local_reply = normalize_text(&local.reply);
    let source_reply = normalize_text(&source.reply);
    if local_reply == source_reply
        && source.event_count <= local.event_count
        && local.completed == source.completed
    {
        return Some(TailMatch::Same);
    }
    // An empty local reply is a prefix of every source reply, which covers the common
    // case of syncing a turn while the provider is still producing its final answer.
    if source_reply.starts_with(&local_reply)
        && (source_reply.len() > local_reply.len()
            || source.event_count > local.event_count
            || (!local.completed && source.completed))
    {
        return Some(TailMatch::Replace);
    }
    None
}

fn completed_prefix<'a>(turns: &[SyncTurn<'a>]) -> Vec<&'a str> {
    turns
        .iter()
        .take_while(|turn| turn.completed)
        .map(|turn| turn.id)
        .collect()
}

fn turns_match(local: &SyncTurn<'_>, source: &SyncTurn<'_>) -> bool {
    let local_reply = normalize_text(&local.reply);
    if local_reply != normalize_text(&source.reply) {
        return false;
    }
    prompt_matches(local, source, &local_reply)
}

/// Checks prompt and image compatibility independently from the reply text.
fn prompt_matches(local: &SyncTurn<'_>, source: &SyncTurn<'_>, local_reply: &str) -> bool {
    if !local.images.is_empty() && !source.images.is_empty() {
        if local.images != source.images {
            return false;
        }
    } else if local.images.is_empty() && !source.images.is_empty() {
        // The local turn never had an image; this cannot be the same turn.
        return false;
    }

    let local_prompt = normalize_text(&local.prompt);
    let source_prompt = normalize_text(&source.prompt);
    if local_prompt == source_prompt {
        return true;
    }

    // Only a source that dropped local images may degrade the prompt to text.
    if local.images.is_empty() || !source.images.is_empty() {
        return false;
    }
    let source_without_images = normalize_text(&strip_image_placeholders(&source.prompt));
    if local_prompt == source_without_images {
        return true;
    }
    // A pure image turn replays as an empty prompt or a lone placeholder. Require a
    // non-empty reply so blank turns cannot match each other by accident.
    local_prompt.is_empty() && !local_reply.is_empty() && source_without_images.is_empty()
}

fn normalize_text(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .trim()
        .to_owned()
}

fn strip_image_placeholders(text: &str) -> String {
    text.replace(IMAGE_PLACEHOLDER, "")
}

fn conflict() -> BraidError {
    BraidError::new(
        BraidError::CONFLICT,
        "源会话与本地历史无法安全对齐，请核对源会话中的轮次",
    )
}

#[cfg(test)]
mod tests {
    use braid_protocol::StopReason;

    use super::*;

    const PNG: (&str, &str) = ("image/png", "iVBORw0KGgoAAAANSUhEUg==");
    const PNG_2: (&str, &str) = ("image/png", "iVBORw0KGgoAAAANSUhEUg==2");

    fn turn<'a>(
        id: &'a str,
        prompt: &str,
        images: Vec<(&'a str, &'a str)>,
        reply: &str,
    ) -> SyncTurn<'a> {
        SyncTurn {
            id,
            prompt: prompt.to_owned(),
            images,
            reply: reply.to_owned(),
            completed: true,
            event_count: 3,
        }
    }

    fn ids<'a>(turns: &[(&'a str, &'a str)]) -> Vec<SyncTurn<'a>> {
        turns
            .iter()
            .map(|(id, prompt)| turn(id, prompt, Vec::new(), "已完成"))
            .collect()
    }

    fn appended<'a>(local: &[SyncTurn<'a>], source: &[SyncTurn<'a>]) -> Vec<&'a str> {
        align_external_turns(local, source)
            .expect("histories should align")
            .source_turn_ids
    }

    fn plan<'a>(local: &[SyncTurn<'a>], source: &[SyncTurn<'a>]) -> SyncPlan<'a> {
        align_external_turns(local, source).expect("histories should align")
    }

    fn conflict_code(local: &[SyncTurn<'_>], source: &[SyncTurn<'_>]) -> String {
        align_external_turns(local, source)
            .expect_err("histories must not align")
            .code
    }

    #[test]
    fn aligns_when_the_source_replay_dropped_local_images() {
        // Reproduces the 63 -> 85 turn Antigravity session: a screenshot in the
        // middle of local history is simply absent from session/load replay.
        let local = vec![
            turn("t1", "第一个问题", Vec::new(), "第一个回答"),
            turn("t2", "看一下这个报错", vec![PNG], "这是权限问题"),
            turn("t3", "怎么修", Vec::new(), "改配置"),
        ];
        let source = vec![
            turn("r1", "第一个问题", Vec::new(), "第一个回答"),
            turn("r2", "看一下这个报错", Vec::new(), "这是权限问题"),
            turn("r3", "怎么修", Vec::new(), "改配置"),
            turn("r4", "源端新增一", Vec::new(), "新增回答一"),
            turn("r5", "源端新增二", Vec::new(), "新增回答二"),
        ];
        assert_eq!(appended(&local, &source), vec!["r4", "r5"]);
    }

    #[test]
    fn aligns_when_codex_replayed_an_image_placeholder() {
        let local = vec![turn("t1", "看一下截图", vec![PNG], "看到了")];
        let source = vec![
            turn("r1", "看一下截图\n[图片附件]", Vec::new(), "看到了"),
            turn("r2", "继续", Vec::new(), "好的"),
        ];
        assert_eq!(appended(&local, &source), vec!["r2"]);
    }

    #[test]
    fn aligns_a_pure_image_turn_without_text() {
        for source_prompt in ["", "[图片附件]"] {
            let local = vec![turn("t1", "", vec![PNG], "已收到截图")];
            let source = vec![
                turn("r1", source_prompt, Vec::new(), "已收到截图"),
                turn("r2", "继续", Vec::new(), "好的"),
            ];
            assert_eq!(
                appended(&local, &source),
                vec!["r2"],
                "source prompt: {source_prompt:?}"
            );
        }
    }

    #[test]
    fn normalizes_line_endings_and_surrounding_whitespace() {
        let local = vec![turn("t1", " 第一行\r\n第二行\r", Vec::new(), "回答一\r\n")];
        let source = vec![
            turn("r1", "第一行\n第二行", Vec::new(), "  回答一  "),
            turn("r2", "新问题", Vec::new(), "新回答"),
        ];
        assert_eq!(appended(&local, &source), vec!["r2"]);
    }

    #[test]
    fn rejects_when_both_sides_have_different_images() {
        let local = vec![turn("t1", "看图", vec![PNG], "回答")];
        let source = vec![turn("r1", "看图", vec![PNG_2], "回答")];
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn rejects_when_only_the_source_has_an_image() {
        let local = vec![turn("t1", "看图", Vec::new(), "回答")];
        let source = vec![turn("r1", "看图", vec![PNG], "回答")];
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn does_not_strip_placeholders_when_the_local_turn_had_no_image() {
        let local = vec![turn("t1", "看一下截图", Vec::new(), "看到了")];
        let source = vec![turn("r1", "看一下截图 [图片附件]", Vec::new(), "看到了")];
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn anchors_a_unique_window_when_the_source_prepended_a_turn() {
        let local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "第二问", Vec::new(), "第二答"),
        ];
        let source = vec![
            turn("r0", "系统引导", Vec::new(), "请描述你的任务"),
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "第二问", Vec::new(), "第二答"),
            turn("r3", "源端新增", Vec::new(), "新增回答"),
        ];
        assert_eq!(appended(&local, &source), vec!["r3"]);
    }

    #[test]
    fn rejects_ambiguous_sliding_window_anchors() {
        let local = vec![
            turn("t1", "重复问题", Vec::new(), "重复回答"),
            turn("t2", "第二问", Vec::new(), "第二答"),
        ];
        let source = vec![
            turn("r0", "开头", Vec::new(), "开头回答"),
            turn("r1", "重复问题", Vec::new(), "重复回答"),
            turn("r2", "第二问", Vec::new(), "第二答"),
            turn("r3", "重复问题", Vec::new(), "重复回答"),
            turn("r4", "第二问", Vec::new(), "第二答"),
        ];
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn rejects_an_empty_anchor_without_content() {
        let local = vec![turn("t1", "", Vec::new(), "")];
        let source = vec![
            turn("r0", "真实问题", Vec::new(), "真实回答"),
            turn("r1", "", Vec::new(), ""),
            turn("r2", "新问题", Vec::new(), "新回答"),
        ];
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn rejects_a_forked_reply_or_prompt() {
        let local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "第二问", Vec::new(), "本地回答"),
        ];
        let source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "第二问", Vec::new(), "源端回答"),
            turn("r3", "源端新增", Vec::new(), "新增回答"),
        ];
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);

        let source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "源端改写了问题", Vec::new(), "本地回答"),
            turn("r3", "源端新增", Vec::new(), "新增回答"),
        ];
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn rejects_when_local_has_more_turns_than_the_source() {
        let local = ids(&[("t1", "一"), ("t2", "二")]);
        let source = ids(&[("r1", "一")]);
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn rejects_a_non_tail_local_turn_that_never_completed() {
        let mut local = ids(&[("t1", "一"), ("t2", "二")]);
        local[0].completed = false;
        let source = ids(&[("r1", "一"), ("r2", "二")]);
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn returns_no_new_turns_when_histories_already_match() {
        let local = ids(&[("t1", "一"), ("t2", "二")]);
        let source = ids(&[("r1", "一"), ("r2", "二")]);
        assert!(appended(&local, &source).is_empty());
    }

    #[test]
    fn imports_only_the_leading_completed_turns_into_empty_local_history() {
        let mut source = ids(&[("r1", "一"), ("r2", "二"), ("r3", "三")]);
        source[1].completed = false;
        assert_eq!(appended(&[], &source), vec!["r1"]);

        source[1].completed = true;
        source[2].completed = false;
        assert_eq!(appended(&[], &source), vec!["r1", "r2"]);
    }

    #[test]
    fn appends_only_consecutive_completed_turns_before_an_incomplete_tail() {
        let local = ids(&[("t1", "一")]);
        let mut source = ids(&[("r1", "一"), ("r2", "二"), ("r3", "三"), ("r4", "四")]);
        source[2].completed = false;
        assert_eq!(appended(&local, &source), vec!["r2"]);
    }

    #[test]
    fn refreshes_a_half_finished_tail_with_the_completed_source_reply() {
        // The 19:52 Antigravity scene: the local tail only had tool calls, so its
        // replayed reply was empty while the source later produced the answer.
        let mut local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "长任务", Vec::new(), ""),
        ];
        local[1].event_count = 2;
        let source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "长任务", Vec::new(), "最终答复"),
            turn("r3", "新增问题", Vec::new(), "新增回答"),
        ];
        let plan = plan(&local, &source);
        assert_eq!(plan.replace_local_tail, Some("t2"));
        assert_eq!(plan.source_turn_ids, vec!["r2", "r3"]);
    }

    #[test]
    fn refreshes_a_tail_whose_progress_text_gained_the_final_answer() {
        let local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "长任务", Vec::new(), "正在读取文件…"),
        ];
        let source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "长任务", Vec::new(), "正在读取文件…\n已完成修复。"),
            turn("r3", "新增问题", Vec::new(), "新增回答"),
        ];
        let plan = plan(&local, &source);
        assert_eq!(plan.replace_local_tail, Some("t2"));
        assert_eq!(plan.source_turn_ids, vec!["r2", "r3"]);
    }

    #[test]
    fn refreshes_an_empty_tail_when_only_the_tool_event_count_grew() {
        let mut local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "长任务", Vec::new(), ""),
        ];
        local[1].event_count = 3;
        let mut source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "长任务", Vec::new(), ""),
        ];
        source[1].event_count = 6;
        let plan = plan(&local, &source);
        assert_eq!(plan.replace_local_tail, Some("t2"));
        assert_eq!(plan.source_turn_ids, vec!["r2"]);
    }

    #[test]
    fn refreshes_the_tail_when_only_its_completion_state_advanced() {
        let mut local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "长任务", Vec::new(), "正在收尾"),
        ];
        local[1].completed = false;
        let source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "长任务", Vec::new(), "正在收尾"),
        ];
        let plan = plan(&local, &source);
        assert_eq!(plan.replace_local_tail, Some("t2"));
        assert_eq!(plan.source_turn_ids, vec!["r2"]);
    }

    #[test]
    fn refreshes_the_tail_when_the_same_reply_gained_events() {
        let local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "长任务", Vec::new(), "相同回复"),
        ];
        let mut source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "长任务", Vec::new(), "相同回复"),
        ];
        source[1].event_count = 9;
        let plan = plan(&local, &source);
        assert_eq!(plan.replace_local_tail, Some("t2"));
        assert_eq!(plan.source_turn_ids, vec!["r2"]);
    }

    #[test]
    fn refreshes_a_tail_without_losing_the_local_image() {
        let mut local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "看看截图", vec![PNG], ""),
        ];
        local[1].event_count = 2;
        let source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "看看截图", Vec::new(), "截图里是权限问题"),
        ];
        let plan = plan(&local, &source);
        assert_eq!(plan.replace_local_tail, Some("t2"));
        assert_eq!(plan.source_turn_ids, vec!["r2"]);
    }

    #[test]
    fn appends_only_completed_turns_after_a_refreshed_tail() {
        let mut local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "长任务", Vec::new(), ""),
        ];
        local[1].event_count = 2;
        let mut source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "长任务", Vec::new(), "最终答复"),
            turn("r3", "仍在运行", Vec::new(), ""),
            turn("r4", "稍后完成", Vec::new(), "稍后答复"),
        ];
        source[2].completed = false;
        let plan = plan(&local, &source);
        assert_eq!(plan.replace_local_tail, Some("t2"));
        assert_eq!(plan.source_turn_ids, vec!["r2"]);
    }

    #[test]
    fn keeps_an_unchanged_tail_and_only_appends_new_completed_turns() {
        let local = ids(&[("t1", "一"), ("t2", "二")]);
        let source = ids(&[("r1", "一"), ("r2", "二"), ("r3", "三"), ("r4", "四")]);
        let plan = plan(&local, &source);
        assert_eq!(plan.replace_local_tail, None);
        assert_eq!(plan.source_turn_ids, vec!["r3", "r4"]);
    }

    #[test]
    fn returns_an_empty_plan_when_the_source_did_not_change() {
        let local = ids(&[("t1", "一"), ("t2", "二")]);
        let source = ids(&[("r1", "一"), ("r2", "二")]);
        let plan = plan(&local, &source);
        assert_eq!(plan.replace_local_tail, None);
        assert!(plan.source_turn_ids.is_empty());
    }

    #[test]
    fn rejects_a_rewritten_or_shortened_tail_reply() {
        let local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "第二问", Vec::new(), "完整回答"),
        ];
        for source_reply in ["源端改写的回答", "完整"] {
            let source = vec![
                turn("r1", "第一问", Vec::new(), "第一答"),
                turn("r2", "第二问", Vec::new(), source_reply),
                turn("r3", "新增问题", Vec::new(), "新增回答"),
            ];
            assert_eq!(
                conflict_code(&local, &source),
                BraidError::CONFLICT,
                "source reply: {source_reply:?}"
            );
        }
    }

    #[test]
    fn rejects_a_tail_whose_images_changed_after_the_interruption() {
        let local = vec![
            turn("t1", "第一问", Vec::new(), "第一答"),
            turn("t2", "看看截图", vec![PNG], ""),
        ];
        let source = vec![
            turn("r1", "第一问", Vec::new(), "第一答"),
            turn("r2", "看看截图", vec![PNG_2], "新的截图"),
        ];
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn rejects_a_non_tail_mismatch_even_when_the_tail_continued() {
        let local = vec![
            turn("t1", "第一问", Vec::new(), "本地第一答"),
            turn("t2", "第二问", Vec::new(), ""),
        ];
        let source = vec![
            turn("r1", "第一问", Vec::new(), "源端第一答"),
            turn("r2", "第二问", Vec::new(), "最终答复"),
        ];
        assert_eq!(conflict_code(&local, &source), BraidError::CONFLICT);
    }

    #[test]
    fn folds_events_and_keeps_local_image_blocks() {
        let events = [
            (
                Some("t1"),
                TaskEvent::TurnStarted {
                    turn_id: "t1".into(),
                    content: vec![
                        ContentBlock::Text {
                            text: "看看".into(),
                        },
                        ContentBlock::Image {
                            mime_type: "image/png".into(),
                            data_base64: "AAA".into(),
                        },
                        ContentBlock::Image {
                            mime_type: "image/jpeg".into(),
                            data_base64: "BBB".into(),
                        },
                    ],
                },
            ),
            (
                Some("t1"),
                TaskEvent::MessageDelta {
                    item_id: "m1".into(),
                    text: "回答".into(),
                },
            ),
            (
                Some("t1"),
                TaskEvent::TurnCompleted {
                    turn_id: "t1".into(),
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms: 1,
                },
            ),
            (
                Some("t2"),
                TaskEvent::TurnStarted {
                    turn_id: "t2".into(),
                    content: vec![ContentBlock::Text {
                        text: "下一问".into(),
                    }],
                },
            ),
        ];
        let turns = sync_turns(events.iter().map(|(id, event)| (*id, event)));
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].id, "t1");
        assert_eq!(turns[0].prompt, "看看");
        assert_eq!(
            turns[0].images,
            vec![("image/png", "AAA"), ("image/jpeg", "BBB")]
        );
        assert_eq!(turns[0].reply, "回答");
        assert!(turns[0].completed);
        assert_eq!(turns[0].event_count, 3);
        assert!(!turns[1].completed);
        assert_eq!(turns[1].event_count, 1);
    }
}
