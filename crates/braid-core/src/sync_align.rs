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
}

/// Folds turn-scoped events into ordered turns for prefix or anchor comparison.
pub(crate) fn sync_turns<'a>(
    events: impl Iterator<Item = (Option<&'a str>, &'a TaskEvent)>,
) -> Vec<SyncTurn<'a>> {
    let mut turns: Vec<SyncTurn<'_>> = Vec::new();
    for (event_turn, event) in events {
        match event {
            TaskEvent::TurnStarted { turn_id, content } => {
                let mut turn = SyncTurn {
                    id: turn_id,
                    prompt: String::new(),
                    images: Vec::new(),
                    reply: String::new(),
                    completed: false,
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
            }
            TaskEvent::MessageDelta { text, .. } => {
                if let Some(turn) = turns.last_mut().filter(|turn| event_turn == Some(turn.id)) {
                    turn.reply.push_str(text);
                }
            }
            TaskEvent::TurnCompleted { turn_id, .. } => {
                if let Some(turn) = turns.last_mut().filter(|turn| turn.id == turn_id) {
                    turn.completed = true;
                }
            }
            _ => {}
        }
    }
    turns
}

/// Aligns the local prefix with the replayed source and returns new completed turn IDs.
///
/// The happy path requires every local turn to match `source[0..local.len()]`.
/// When the source dropped leading system turns, a unique sliding-window anchor is
/// accepted instead. Forked, ambiguous, or otherwise mismatched histories yield
/// [`BraidError::CONFLICT`] so unrelated sessions are never spliced together.
pub(crate) fn align_external_turns<'a>(
    local: &[SyncTurn<'a>],
    source: &[SyncTurn<'a>],
) -> Result<Vec<&'a str>> {
    // A local turn without a completion marker would be extended out of order.
    if local.iter().any(|turn| !turn.completed) {
        return Err(conflict());
    }
    if local.is_empty() {
        return Ok(completed_prefix(source));
    }
    if local.len() > source.len() {
        return Err(conflict());
    }

    if local
        .iter()
        .zip(source)
        .all(|(local, source)| turns_match(local, source))
    {
        return Ok(completed_prefix(&source[local.len()..]));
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
    let mut anchors = Vec::new();
    for start in 1..=source.len() - local.len() {
        if source[start..start + local.len()]
            .iter()
            .zip(local)
            .all(|(source, local)| turns_match(local, source))
        {
            anchors.push(start);
        }
    }
    match anchors.as_slice() {
        [start] => Ok(completed_prefix(&source[start + local.len()..])),
        _ => Err(conflict()),
    }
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
        }
    }

    fn ids<'a>(turns: &[(&'a str, &'a str)]) -> Vec<SyncTurn<'a>> {
        turns
            .iter()
            .map(|(id, prompt)| turn(id, prompt, Vec::new(), "已完成"))
            .collect()
    }

    fn appended<'a>(local: &[SyncTurn<'a>], source: &[SyncTurn<'a>]) -> Vec<&'a str> {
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
    fn rejects_a_local_turn_that_never_completed() {
        let mut local = ids(&[("t1", "一")]);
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
        assert!(!turns[1].completed);
    }
}
