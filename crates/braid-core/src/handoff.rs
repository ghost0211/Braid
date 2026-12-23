//! Builds portable handoff context and prepares an independent copy of a local worktree.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fmt::Write as _;
use std::path::Path;

use braid_git::{DiffTarget, Git};
use braid_protocol::{
    ContentBlock, FileChangeKind, FileLocation, HandoffPreview, HandoffSections, PlanEntry,
    PlanStatus, StopReason, Task, TaskEvent, ToolKind, ToolOutput, ToolStatus, Workspace,
};
use braid_store::Store;
use tracing::warn;

use crate::error::{BraidError, Result};
use crate::ssh::provider_host;
use crate::support::{map_git_error, map_store_error, paths_equal};
use crate::workspace::is_scratch_workspace_id;
use crate::workspace_backend::WorkspaceBackend;
use crate::worktree::{PreparedWorktree, WorktreeService};

const MAX_DIFF_BYTES: usize = 12 * 1024;
const MAX_DIFF_LINES: usize = 500;
const MAX_TEXT_CHARS: usize = 1600;
const MAX_CONSTRAINT_CHARS: usize = 400;
const MAX_CONSTRAINTS: usize = 30;
const RECENT_TURNS_LIMIT: usize = 5;
const MAX_TURN_USER_CHARS: usize = 240;
const MAX_TURN_AGENT_CHARS: usize = 320;
const MAX_TEST_OUTPUT_CHARS: usize = 800;
const MAX_TOOL_HISTORY_ITEMS: usize = 40;
const MAX_TOOL_LINE_CHARS: usize = 160;
const MAX_OPEN_ISSUES: usize = 15;
const MAX_RECENT_ERRORS: usize = 5;
const MAX_FAILED_TOOLS_IN_ISSUES: usize = 3;

fn strip_handoff_suffixes(raw: &str) -> &str {
    let mut current = raw.trim();
    loop {
        if let Some(base) = current.strip_suffix(" · 转交") {
            current = base.trim_end();
        } else if let Some(base) = current.strip_suffix(" · 续") {
            current = base.trim_end();
        } else {
            break;
        }
    }
    if current.is_empty() {
        raw.trim()
    } else {
        current
    }
}

fn format_derived_title(raw: &str, suffix: &str) -> String {
    format!("{} · {suffix}", strip_handoff_suffixes(raw))
}

pub(crate) fn title(source: &Task) -> String {
    format_derived_title(&source.title, "转交")
}

pub(crate) fn can_create_worktree(workspace: &Workspace, git: Option<&Git>) -> bool {
    !is_scratch_workspace_id(&workspace.id)
        && workspace.ssh_host_id.is_none()
        && workspace.is_git
        && git.is_some()
}

pub(crate) async fn preview(
    store: &Store,
    git: Option<&Git>,
    source: &Task,
    workspace: &Workspace,
) -> Result<HandoffPreview> {
    let mut collector = HistoryCollector::default();
    let mut cursor = 0;
    while cursor < source.last_event_seq {
        let page = store
            .events()
            .after(&source.id, cursor, 500)
            .await
            .map_err(map_store_error)?;
        let Some(last) = page.last() else { break };
        cursor = last.seq;
        for envelope in page
            .into_iter()
            .take_while(|event| event.seq <= source.last_event_seq)
        {
            collector.push(envelope.event);
        }
    }

    let mut changed_files = Vec::new();
    let mut diff_section: Option<String> = None;
    let mut diff_summary_block: Option<String> = None;
    if !is_scratch_workspace_id(&source.workspace_id) {
        if workspace.is_git || source.worktree.is_some() {
            match changes(store, git, source, workspace).await {
                Ok((list, markdown)) => {
                    if !list.is_empty() {
                        diff_section = Some(markdown.trim().to_owned());
                    }
                    changed_files = list;
                    diff_summary_block = Some(markdown);
                }
                Err(error) => {
                    warn!(task_id = %source.id, %error, "Could not read Git changes for handoff");
                    diff_summary_block =
                        Some("暂时无法读取 Git 改动，请在任务目录中查看。\n".to_owned());
                }
            }
        } else {
            diff_summary_block = Some("当前工作区没有 Git 改动记录。\n".to_owned());
        }
    }

    let (summary, sections) = collector.finish(&source.title, diff_section, diff_summary_block);
    Ok(HandoffPreview {
        title: title(source),
        summary,
        changed_files,
        has_worktree: source.worktree.is_some(),
        can_create_worktree: can_create_worktree(workspace, git),
        sections: Some(sections),
    })
}

#[derive(Debug, Default)]
struct TurnRecord {
    index: usize,
    user_prompt: String,
    steered: Vec<String>,
    agent_reply: String,
}

#[derive(Debug)]
struct ToolRecord {
    kind: ToolKind,
    title: String,
    input_summary: Option<String>,
    status: ToolStatus,
    output_summary: Option<String>,
    exit_code: Option<i32>,
}

#[derive(Debug)]
struct ConstraintRecord {
    text: String,
    is_steered: bool,
}

#[derive(Debug, Default)]
struct HistoryCollector {
    goal: Option<String>,
    goal_key: Option<String>,
    turns: Vec<TurnRecord>,
    constraints: Vec<ConstraintRecord>,
    constraint_index: HashMap<String, usize>,
    plan: Vec<PlanEntry>,
    latest_reply: String,
    pending: HashMap<String, String>,
    pending_order: Vec<String>,
    tools: Vec<ToolRecord>,
    tool_index: HashMap<String, usize>,
    errors: Vec<String>,
    error_keys: HashSet<String>,
}

impl HistoryCollector {
    fn push(&mut self, event: TaskEvent) {
        match event {
            TaskEvent::TurnStarted { content, .. } => {
                let text = render_content_blocks(&content, MAX_TEXT_CHARS);
                let trimmed = text.trim();
                let is_first_turn = self.turns.is_empty();
                let turn_index = self.turns.len() + 1;
                self.turns.push(TurnRecord {
                    index: turn_index,
                    user_prompt: trimmed.to_owned(),
                    steered: Vec::new(),
                    agent_reply: String::new(),
                });
                if is_first_turn && self.goal.is_none() {
                    if !trimmed.is_empty() {
                        self.goal_key = Some(normalize_dedup_key(trimmed));
                    }
                    self.goal = Some(text);
                } else {
                    self.push_constraint(trimmed, false);
                }
            }
            TaskEvent::TurnSteered { text } => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    return;
                }
                if let Some(turn) = self.turns.last_mut() {
                    turn.steered
                        .push(truncate_chars(trimmed, MAX_TURN_USER_CHARS));
                }
                self.push_constraint(trimmed, true);
            }
            TaskEvent::PlanUpdated { entries } => {
                self.plan = entries;
            }
            TaskEvent::MessageDelta { item_id, text } => {
                if !self.pending.contains_key(&item_id) {
                    self.pending_order.push(item_id.clone());
                }
                append_excerpt(
                    self.pending.entry(item_id).or_default(),
                    &text,
                    MAX_TEXT_CHARS,
                );
            }
            TaskEvent::MessageDone { item_id } => {
                self.pending_order.retain(|existing| existing != &item_id);
                if let Some(text) = self
                    .pending
                    .remove(&item_id)
                    .filter(|text| !text.trim().is_empty())
                {
                    if let Some(turn) = self.turns.last_mut() {
                        turn.agent_reply.clone_from(&text);
                    }
                    self.latest_reply = text;
                }
            }
            TaskEvent::TurnCompleted { stop_reason, .. } => {
                let interrupted = matches!(stop_reason, StopReason::Error | StopReason::Cancelled);
                self.flush_pending(interrupted);
            }
            TaskEvent::ToolCallStarted {
                item_id,
                kind,
                title,
                input,
                locations,
                ..
            } => {
                let input_summary = summarize_tool_input(input.as_ref(), &locations);
                let idx = self.tools.len();
                self.tools.push(ToolRecord {
                    kind,
                    title,
                    input_summary,
                    status: ToolStatus::InProgress,
                    output_summary: None,
                    exit_code: None,
                });
                self.tool_index.insert(item_id, idx);
            }
            TaskEvent::ToolCallUpdated {
                item_id,
                status,
                title,
                output,
                locations,
            } => {
                let idx = match self.tool_index.get(&item_id).copied() {
                    Some(idx) => idx,
                    None => {
                        let idx = self.tools.len();
                        let loc_summary = locations
                            .as_deref()
                            .and_then(|locs| locs.first())
                            .map(|loc| loc.path.clone());
                        self.tools.push(ToolRecord {
                            kind: ToolKind::Other,
                            title: title.clone().unwrap_or_else(|| item_id.clone()),
                            input_summary: loc_summary,
                            status: status.clone(),
                            output_summary: None,
                            exit_code: None,
                        });
                        self.tool_index.insert(item_id, idx);
                        idx
                    }
                };
                let record = &mut self.tools[idx];
                record.status = status;
                if let Some(next_title) = title.filter(|value| !value.trim().is_empty()) {
                    record.title = next_title;
                }
                if record.input_summary.is_none()
                    && let Some(first_loc) = locations.as_deref().and_then(|locs| locs.first())
                {
                    record.input_summary = Some(first_loc.path.clone());
                }
                if let Some(output) = output {
                    match output {
                        ToolOutput::Terminal { output, exit_code } => {
                            if exit_code.is_some() {
                                record.exit_code = exit_code;
                            }
                            let cleaned = output.trim();
                            if !cleaned.is_empty() {
                                record.output_summary =
                                    Some(tail_excerpt(cleaned, MAX_TEST_OUTPUT_CHARS));
                            }
                        }
                        ToolOutput::Text { text } => {
                            let cleaned = text.trim();
                            if !cleaned.is_empty() {
                                record.output_summary =
                                    Some(tail_excerpt(cleaned, MAX_TEST_OUTPUT_CHARS));
                            }
                        }
                        ToolOutput::Diff { path, .. } => {
                            if record.output_summary.is_none() {
                                record.output_summary = Some(format!("diff: {path}"));
                            }
                        }
                    }
                }
            }
            TaskEvent::Error { message, raw, .. } => {
                let mut cleaned = compact_single_line(&message, 240);
                if cleaned.is_empty() {
                    return;
                }
                if let Some(tag) = quota_error_tag(raw.as_deref(), &cleaned) {
                    cleaned = format!("{cleaned} {tag}");
                }
                let key = normalize_dedup_key(&cleaned);
                if self.error_keys.insert(key) {
                    self.errors.push(cleaned);
                    if self.errors.len() > MAX_RECENT_ERRORS {
                        self.errors.remove(0);
                    }
                }
            }
            _ => {}
        }
    }

    fn flush_pending(&mut self, interrupted: bool) {
        let mut latest_pending: Option<String> = None;
        for item_id in self.pending_order.drain(..) {
            if let Some(text) = self
                .pending
                .remove(&item_id)
                .filter(|value| !value.trim().is_empty())
            {
                latest_pending = Some(text);
            }
        }
        self.pending.clear();
        let Some(mut text) = latest_pending else {
            return;
        };
        if interrupted {
            let trimmed = text.trim_end();
            text = format!("{trimmed}（输出因中断截断）");
        }
        if let Some(turn) = self.turns.last_mut() {
            turn.agent_reply.clone_from(&text);
        }
        self.latest_reply = text;
    }

    fn push_constraint(&mut self, text: &str, is_steered: bool) {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return;
        }
        let excerpt = truncate_chars(trimmed, MAX_CONSTRAINT_CHARS);
        let key = normalize_dedup_key(&excerpt);
        if self.goal_key.as_deref() == Some(key.as_str()) {
            return;
        }
        if let Some(&idx) = self.constraint_index.get(&key) {
            if is_steered {
                self.constraints[idx].is_steered = true;
            }
            return;
        }
        let idx = self.constraints.len();
        self.constraint_index.insert(key, idx);
        self.constraints.push(ConstraintRecord {
            text: excerpt,
            is_steered,
        });
    }

    fn finish(
        mut self,
        fallback_title: &str,
        diff_section: Option<String>,
        diff_summary_block: Option<String>,
    ) -> (String, HandoffSections) {
        // Retain partial streaming output if the session ended abruptly without TurnCompleted.
        self.flush_pending(true);

        let goal_text = self
            .goal
            .as_deref()
            .map(str::trim)
            .filter(|goal| !goal.is_empty())
            .unwrap_or(fallback_title);

        let user_constraints = select_constraints(&self.constraints, MAX_CONSTRAINTS);

        let recent_turns = build_recent_turns(&self.turns);
        let plan_section = build_plan_section(&self.plan);
        let latest_test_result = build_latest_test_result(&self.tools);
        let open_issues = build_open_issues(&self.plan, &self.errors, &self.tools);
        let tool_history = build_tool_history(&self.tools);

        // Preserve backward-compatible `summary` layout while enriching multi-turn sessions.
        let mut summary = format!("## 原任务目标\n\n{goal_text}\n");
        if !user_constraints.is_empty() {
            summary.push_str("\n## 用户追加要求与约束\n\n");
            for item in &user_constraints {
                let _ = writeln!(summary, "- {}", item.replace('\n', "\n  "));
            }
        }
        summary.push_str("\n## 已完成进展\n");
        if !self.plan.is_empty() {
            summary.push_str("\n最近一次计划\n\n");
            format_plan_checklist(&mut summary, &self.plan);
        }
        if self.latest_reply.is_empty() {
            summary.push_str("\n暂无已完成的 Agent 回复。\n");
        } else {
            let _ = writeln!(
                summary,
                "\n最近一次 Agent 回复\n\n{}",
                self.latest_reply.trim()
            );
        }
        if self.turns.len() > 1 && !recent_turns.is_empty() {
            summary.push_str("\n## 最近 5 轮对话摘要\n\n");
            summary.push_str(&recent_turns.join("\n\n"));
            summary.push('\n');
        }
        if let Some(test_result) = &latest_test_result {
            let _ = writeln!(summary, "\n## 最近一次测试结果\n\n{test_result}");
        }
        if !open_issues.is_empty() {
            summary.push_str("\n## 尚未解决的问题\n\n");
            for issue in &open_issues {
                let _ = writeln!(summary, "- {issue}");
            }
        }
        if let Some(diff_block) = diff_summary_block {
            summary.push_str("\n## 当前代码改动\n\n");
            summary.push_str(&diff_block);
        }
        summary.push_str("\n## 补充说明\n\n<!-- 在此填写下一步、验收条件或注意事项。 -->\n");

        let sections = HandoffSections {
            goal: (!goal_text.trim().is_empty()).then(|| goal_text.to_owned()),
            user_constraints,
            recent_turns,
            plan: plan_section,
            diff: diff_section,
            latest_test_result,
            open_issues,
            tool_history,
        };
        (summary, sections)
    }
}

fn render_content_blocks(content: &[ContentBlock], max_chars: usize) -> String {
    let mut summary = String::new();
    for block in content {
        if !summary.is_empty() {
            append_excerpt(&mut summary, "\n", max_chars);
        }
        match block {
            ContentBlock::Text { text } => append_excerpt(&mut summary, text, max_chars),
            ContentBlock::FileRef { path, .. } => {
                append_excerpt(&mut summary, "附件：", max_chars);
                append_excerpt(&mut summary, path, max_chars);
            }
            ContentBlock::Image { .. } => append_excerpt(&mut summary, "〔图片附件〕", max_chars),
        }
    }
    summary
}

fn format_plan_checklist(output: &mut String, plan: &[PlanEntry]) {
    for entry in plan.iter().take(30) {
        let status = match entry.status {
            PlanStatus::Pending => "[ ]",
            PlanStatus::InProgress => "[ ]（进行中）",
            PlanStatus::Completed => "[x]",
        };
        let content = compact_single_line(&entry.content, 240);
        let _ = writeln!(output, "- {status} {content}");
    }
    if plan.len() > 30 {
        let _ = writeln!(output, "- 另有 {} 项，请查看原任务。", plan.len() - 30);
    }
}

fn build_plan_section(plan: &[PlanEntry]) -> Option<String> {
    if plan.is_empty() {
        return None;
    }
    let completed = plan
        .iter()
        .filter(|entry| matches!(entry.status, PlanStatus::Completed))
        .count();
    let mut out = format!("进度：{completed} / {} 已完成\n\n", plan.len());
    format_plan_checklist(&mut out, plan);
    Some(out.trim_end().to_owned())
}

fn build_recent_turns(turns: &[TurnRecord]) -> Vec<String> {
    let start = turns.len().saturating_sub(RECENT_TURNS_LIMIT);
    turns[start..]
        .iter()
        .filter_map(|turn| {
            let user = compact_single_line(&turn.user_prompt, MAX_TURN_USER_CHARS);
            let reply = compact_single_line(&turn.agent_reply, MAX_TURN_AGENT_CHARS);
            if user.is_empty() && reply.is_empty() && turn.steered.is_empty() {
                return None;
            }
            let mut block = String::new();
            let _ = write!(block, "第 {} 轮 · 用户：", turn.index);
            if user.is_empty() {
                block.push_str("（无文本）");
            } else {
                block.push_str(&user);
            }
            if !turn.steered.is_empty() {
                let steered = turn
                    .steered
                    .iter()
                    .map(|item| compact_single_line(item, 120))
                    .collect::<Vec<_>>()
                    .join("；");
                let _ = write!(block, "（运行中追加：{steered}）");
            }
            if !reply.is_empty() {
                let _ = write!(block, "\n助手：{reply}");
            }
            Some(block)
        })
        .collect()
}

fn select_constraints(records: &[ConstraintRecord], max_items: usize) -> Vec<String> {
    if records.len() <= max_items {
        return records.iter().map(|record| record.text.clone()).collect();
    }
    let mut keep = vec![false; records.len()];
    let mut remaining = max_items;

    // Prioritize mid-turn steered constraints from newest to oldest so long sessions
    // never evict critical guardrails stated earlier in the conversation.
    for (idx, record) in records.iter().enumerate().rev() {
        if record.is_steered && remaining > 0 {
            keep[idx] = true;
            remaining -= 1;
        }
    }
    for (idx, record) in records.iter().enumerate().rev() {
        if !record.is_steered && remaining > 0 {
            keep[idx] = true;
            remaining -= 1;
        }
    }

    records
        .iter()
        .enumerate()
        .filter(|(idx, _)| keep[*idx])
        .map(|(_, record)| record.text.clone())
        .collect()
}

fn quota_error_tag(raw: Option<&str>, message: &str) -> Option<&'static str> {
    let raw = raw?.trim();
    if raw.is_empty() {
        return None;
    }
    let parsed = serde_json::from_str::<serde_json::Value>(raw).ok()?;
    let is_quota_code = parsed
        .get("code")
        .and_then(|value| value.as_str())
        .is_some_and(|code| code == "quota_exhausted");
    let is_rpc_32003 = parsed
        .get("rpcCode")
        .and_then(|value| value.as_i64())
        .is_some_and(|code| code == -32003);
    if !is_quota_code && !is_rpc_32003 {
        return None;
    }
    let lower = message.to_lowercase();
    let mentions_quota = lower.contains("quota_exhausted") || lower.contains("-32003");
    if mentions_quota {
        None
    } else if is_rpc_32003 {
        Some("[quota_exhausted / -32003]")
    } else {
        Some("[quota_exhausted]")
    }
}

fn is_failed_tool(record: &ToolRecord) -> bool {
    matches!(record.status, ToolStatus::Failed) || record.exit_code.is_some_and(|code| code != 0)
}

fn format_test_tool_block(record: &ToolRecord) -> String {
    let command = format_tool_descriptor(record, 180);
    let failed = is_failed_tool(record);
    let status_label = match record.status {
        ToolStatus::Failed => "失败",
        ToolStatus::Completed if failed => "失败",
        ToolStatus::Completed => "通过",
        ToolStatus::InProgress => "进行中",
        ToolStatus::Pending => "待执行",
    };

    let mut out = format!("命令：{command}\n状态：{status_label}");
    if let Some(code) = record.exit_code {
        let _ = write!(out, "（exit {code}）");
    }
    if let Some(output) = record
        .output_summary
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
    {
        let fence = markdown_fence(output);
        let _ = write!(out, "\n\n{fence}text\n{output}\n{fence}");
    }
    out
}

fn build_latest_test_result(tools: &[ToolRecord]) -> Option<String> {
    let (candidate_idx, candidate) = tools
        .iter()
        .enumerate()
        .rev()
        .find(|(_, record)| {
            is_test_or_check_tool(record)
                && matches!(record.status, ToolStatus::Completed | ToolStatus::Failed)
        })
        .or_else(|| {
            tools
                .iter()
                .enumerate()
                .rev()
                .find(|(_, record)| is_test_or_check_tool(record))
        })?;

    let mut out = format_test_tool_block(candidate);

    // When the latest test/check command passed, also preserve the most recent
    // unresolved failed test output from a different command (e.g. cargo test failed,
    // then pnpm lint ran and passed).
    if !is_failed_tool(candidate) {
        let mut passed_commands = HashSet::new();
        for record in tools[..=candidate_idx].iter().rev() {
            if !is_test_or_check_tool(record)
                || !matches!(record.status, ToolStatus::Completed | ToolStatus::Failed)
            {
                continue;
            }
            let cmd_key = normalize_dedup_key(&format_tool_descriptor(record, 180)).to_lowercase();
            if is_failed_tool(record) {
                if !passed_commands.contains(&cmd_key) {
                    out.push_str("\n\n最近未修复失败测试：\n");
                    out.push_str(&format_test_tool_block(record));
                    break;
                }
            } else {
                passed_commands.insert(cmd_key);
            }
        }
    }

    Some(out)
}

fn build_open_issues(plan: &[PlanEntry], errors: &[String], tools: &[ToolRecord]) -> Vec<String> {
    let mut issues = Vec::new();
    let mut seen = HashSet::new();

    for entry in plan {
        let prefix = match entry.status {
            PlanStatus::InProgress => "[进行中计划] ",
            PlanStatus::Pending => "[待完成计划] ",
            PlanStatus::Completed => continue,
        };
        let line = compact_single_line(&entry.content, 200);
        if line.is_empty() {
            continue;
        }
        let item = format!("{prefix}{line}");
        if seen.insert(normalize_dedup_key(&item)) {
            issues.push(item);
            if issues.len() >= MAX_OPEN_ISSUES {
                return issues;
            }
        }
    }

    for err in errors {
        let item = format!("错误：{err}");
        if seen.insert(normalize_dedup_key(&item)) {
            issues.push(item);
            if issues.len() >= MAX_OPEN_ISSUES {
                return issues;
            }
        }
    }

    let failed_tools: Vec<&ToolRecord> = tools
        .iter()
        .filter(|record| {
            matches!(record.status, ToolStatus::Failed)
                || record.exit_code.is_some_and(|code| code != 0)
        })
        .collect();
    let start = failed_tools
        .len()
        .saturating_sub(MAX_FAILED_TOOLS_IN_ISSUES);
    for record in &failed_tools[start..] {
        let descriptor = format_tool_descriptor(record, 120);
        let mut item = format!("失败工具：{descriptor}");
        if let Some(code) = record.exit_code {
            let _ = write!(item, "（exit {code}）");
        }
        if let Some(detail) = record
            .output_summary
            .as_deref()
            .and_then(last_non_empty_line)
        {
            let snippet = compact_single_line(detail, 140);
            if !snippet.is_empty() {
                let _ = write!(item, " — {snippet}");
            }
        }
        if seen.insert(normalize_dedup_key(&item)) {
            issues.push(item);
            if issues.len() >= MAX_OPEN_ISSUES {
                return issues;
            }
        }
    }

    issues
}

fn build_tool_history(tools: &[ToolRecord]) -> Option<String> {
    if tools.is_empty() {
        return None;
    }
    let start = tools.len().saturating_sub(MAX_TOOL_HISTORY_ITEMS);
    let mut out = String::new();
    if start > 0 {
        let _ = writeln!(
            out,
            "（已省略早期 {start} 条，以下为最近 {} 条工具执行记录）\n",
            tools.len() - start
        );
    }
    for record in &tools[start..] {
        let failed = matches!(record.status, ToolStatus::Failed)
            || record.exit_code.is_some_and(|code| code != 0);
        let glyph = match record.status {
            ToolStatus::Failed => "✗",
            ToolStatus::Completed if failed => "✗",
            ToolStatus::Completed => "✓",
            ToolStatus::InProgress => "…",
            ToolStatus::Pending => "·",
        };
        let kind = tool_kind_label(&record.kind);
        let descriptor = format_tool_descriptor(record, MAX_TOOL_LINE_CHARS);
        let _ = write!(out, "- [{glyph}] {kind}: {descriptor}");
        if let Some(code) = record.exit_code {
            let _ = write!(out, " (exit {code})");
        }
        out.push('\n');
    }
    Some(out.trim_end().to_owned())
}

fn is_test_or_check_tool(record: &ToolRecord) -> bool {
    if !matches!(record.kind, ToolKind::Execute) {
        return false;
    }
    let mut haystack = record.title.to_lowercase();
    if let Some(input) = &record.input_summary {
        haystack.push(' ');
        haystack.push_str(&input.to_lowercase());
    }
    let tokens: Vec<&str> = haystack
        .split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '-' && ch != '_')
        .filter(|token| !token.is_empty())
        .collect();

    const DIRECT_KEYWORDS: &[&str] = &[
        "test",
        "tests",
        "check",
        "vitest",
        "jest",
        "mocha",
        "pytest",
        "unittest",
        "clippy",
        "lint",
        "eslint",
        "biome",
        "tsc",
        "typecheck",
        "mypy",
        "ruff",
        "rspec",
        "phpunit",
        "playwright",
        "cypress",
        "nextest",
        "ctest",
    ];
    if tokens.iter().any(|token| {
        DIRECT_KEYWORDS.contains(token)
            || token.starts_with("test:")
            || token.ends_with(":test")
            || token.starts_with("check:")
            || token.ends_with(":check")
            || token.starts_with("lint:")
            || token.ends_with(":lint")
    }) {
        return true;
    }
    if tokens.contains(&"cargo") {
        const NON_CHECK_CARGO: &[&str] = &["add", "install", "init", "new", "search", "publish"];
        return !tokens.iter().any(|token| NON_CHECK_CARGO.contains(token));
    }
    false
}

fn summarize_tool_input(
    input: Option<&serde_json::Value>,
    locations: &[FileLocation],
) -> Option<String> {
    if let Some(value) = input {
        if let Some(text) = value.as_str().map(str::trim).filter(|s| !s.is_empty()) {
            return Some(compact_single_line(text, MAX_TOOL_LINE_CHARS));
        }
        if let Some(map) = value.as_object() {
            for key in [
                "command",
                "cmd",
                "script",
                "args",
                "path",
                "file_path",
                "filePath",
                "pattern",
                "query",
            ] {
                if let Some(field) = map.get(key) {
                    if let Some(s) = field.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        return Some(compact_single_line(s, MAX_TOOL_LINE_CHARS));
                    }
                    if let Some(arr) = field.as_array() {
                        let joined = arr
                            .iter()
                            .filter_map(|item| item.as_str())
                            .collect::<Vec<_>>()
                            .join(" ");
                        let joined = joined.trim();
                        if !joined.is_empty() {
                            return Some(compact_single_line(joined, MAX_TOOL_LINE_CHARS));
                        }
                    }
                }
            }
        }
    }
    locations
        .first()
        .map(|loc| compact_single_line(&loc.path, MAX_TOOL_LINE_CHARS))
        .filter(|path| !path.is_empty())
}

fn format_tool_descriptor(record: &ToolRecord, max_chars: usize) -> String {
    let title = compact_single_line(&record.title, max_chars);
    let Some(input) = record
        .input_summary
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return title;
    };
    if title.is_empty() {
        return compact_single_line(input, max_chars);
    }
    let title_lower = title.to_lowercase();
    let input_lower = input.to_lowercase();
    if title_lower.contains(&input_lower) {
        title
    } else if input_lower.contains(&title_lower) {
        compact_single_line(input, max_chars)
    } else {
        compact_single_line(&format!("{title} — {input}"), max_chars)
    }
}

fn tool_kind_label(kind: &ToolKind) -> &'static str {
    match kind {
        ToolKind::Read => "read",
        ToolKind::Edit => "edit",
        ToolKind::Delete => "delete",
        ToolKind::Move => "move",
        ToolKind::Search => "search",
        ToolKind::Execute => "execute",
        ToolKind::Fetch => "fetch",
        ToolKind::Think => "think",
        ToolKind::Mcp => "mcp",
        ToolKind::Subagent => "subagent",
        ToolKind::Other => "other",
    }
}

fn last_non_empty_line(text: &str) -> Option<&str> {
    text.lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
}

fn normalize_dedup_key(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn compact_single_line(text: &str, max_chars: usize) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, max_chars)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    match text.char_indices().nth(max_chars) {
        Some((offset, _)) => format!("{}…", &text[..offset]),
        None => text.to_owned(),
    }
}

fn tail_excerpt(text: &str, max_chars: usize) -> String {
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_owned();
    }
    let skip = total - max_chars;
    match text.char_indices().nth(skip) {
        Some((offset, _)) => format!("…\n{}", text[offset..].trim_start_matches('\n')),
        None => text.to_owned(),
    }
}

fn markdown_fence(content: &str) -> String {
    let max_ticks = content
        .split(|ch| ch != '`')
        .map(str::len)
        .max()
        .unwrap_or(0);
    "`".repeat(3.max(max_ticks + 1))
}

fn append_excerpt(output: &mut String, text: &str, max_chars: usize) {
    let remaining = max_chars.saturating_sub(output.chars().count());
    if remaining == 0 {
        return;
    }
    match text.char_indices().nth(remaining) {
        Some((offset, _)) => {
            output.push_str(&text[..offset]);
            output.push('…');
        }
        None => output.push_str(text),
    }
}

async fn changes(
    store: &Store,
    git: Option<&Git>,
    source: &Task,
    workspace: &Workspace,
) -> Result<(Vec<String>, String)> {
    let git = WorkspaceBackend::for_workspace(store, workspace)
        .await?
        .git(git)?;
    let cwd = Path::new(&source.cwd);
    let current = git.snapshot(cwd).await.map_err(map_git_error)?;
    let baseline = store
        .turns()
        .list_by_task(&source.id)
        .await
        .map_err(map_store_error)?
        .into_iter()
        .find_map(|turn| turn.baseline_tree);
    let baseline = match baseline {
        Some(tree) => tree,
        None => checked_out_commit(&git, cwd).await?,
    };
    let target = DiffTarget::Tree(current);
    let files = git
        .diff_summary(cwd, &baseline, target.clone())
        .await
        .map_err(map_git_error)?;
    if files.is_empty() {
        return Ok((Vec::new(), "暂无改动。\n".into()));
    }
    let mut markdown = String::new();
    for file in &files {
        let path = file.path.replace(['\r', '\n'], " ");
        let _ = writeln!(
            markdown,
            "- {path}（+{} / −{}{}）",
            file.additions,
            file.deletions,
            if file.binary { "，二进制" } else { "" }
        );
    }

    let within_line_budget = files
        .iter()
        .map(|file| file.additions as u64 + file.deletions as u64)
        .sum::<u64>()
        <= MAX_DIFF_LINES as u64;
    let mut patch = String::new();
    let mut include_patch =
        within_line_budget && files.len() <= 30 && !files.iter().any(|file| file.binary);
    if include_patch {
        for entry in &files {
            let diff = git
                .diff_file(cwd, &baseline, target.clone(), &entry.path)
                .await
                .map_err(map_git_error)?;
            if patch.len() + diff.unified.len() > MAX_DIFF_BYTES {
                include_patch = false;
                break;
            }
            patch.push_str(&diff.unified);
        }
    }
    if include_patch && !patch.is_empty() {
        let fence = markdown_fence(&patch);
        let _ = writeln!(
            markdown,
            "\n{fence}diff\n{}\n{fence}",
            patch.trim_end_matches('\n')
        );
    } else {
        markdown.push_str("\n请在任务目录中按需查看完整 diff。\n");
    }
    Ok((files.into_iter().map(|file| file.path).collect(), markdown))
}

async fn checked_out_commit(git: &Git, cwd: &Path) -> Result<String> {
    let root = git.repo_root(cwd).await.map_err(map_git_error)?;
    for entry in git.worktree_list(&root).await.map_err(map_git_error)? {
        if same_path(&entry.path, &root, git.is_remote()).await {
            if let Some(head) = entry.head {
                return Ok(head);
            }
            break;
        }
    }
    Err(BraidError::new(
        BraidError::CONFLICT,
        "当前 Git 工作树没有可用的 HEAD 提交。",
    ))
}

pub(crate) async fn prepare_worktree(
    worktrees: &WorktreeService,
    git: Option<&Git>,
    workspace: &Workspace,
    source: &Task,
    task_id: &str,
    title: &str,
) -> Result<PreparedWorktree> {
    let Some(git) = git.filter(|git| can_create_worktree(workspace, Some(git))) else {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "只有本地 Git 工作区可新建转交 Worktree。",
        ));
    };
    let cwd = Path::new(&source.cwd);
    let head = checked_out_commit(git, cwd).await?;
    let source_tree = git.snapshot(cwd).await.map_err(map_git_error)?;
    let prepared = worktrees
        .prepare_for_task(workspace, task_id, Some(title), Some(&head))
        .await?;
    if let Err(error) = copy_changes(git, &prepared, &source_tree).await {
        worktrees.rollback_prepared(workspace, &prepared.info).await;
        return Err(BraidError::new(
            BraidError::CONFLICT,
            format!("无法将当前改动复制到新 Worktree：{}", error.message),
        ));
    }
    Ok(prepared)
}

async fn copy_changes(git: &Git, prepared: &PreparedWorktree, source_tree: &str) -> Result<()> {
    let dir = Path::new(&prepared.info.path);
    let base = git.snapshot(dir).await.map_err(map_git_error)?;
    if base == source_tree {
        return Ok(());
    }
    let source_tree = source_tree.to_owned();
    let changes = git
        .diff_summary(dir, &base, DiffTarget::Tree(source_tree.clone()))
        .await
        .map_err(map_git_error)?;
    let mut paths = BTreeSet::new();
    for file in changes {
        if let FileChangeKind::Renamed { from } = file.change {
            paths.insert(from);
        }
        paths.insert(file.path);
    }
    git.restore_snapshot_paths(
        dir,
        &base,
        &source_tree,
        &paths.into_iter().collect::<Vec<_>>(),
    )
    .await
    .map_err(map_git_error)?;
    if git.snapshot(dir).await.map_err(map_git_error)? != source_tree {
        return Err(BraidError::new(
            BraidError::CONFLICT,
            "新 Worktree 的文件与源工作树不一致。",
        ));
    }
    Ok(())
}

/// Detects shared directory references, including short/long path aliases on Windows.
pub(crate) async fn shares_directory(left: &Task, right: &Task) -> bool {
    let host = provider_host(&left.provider);
    if left.id == right.id || host != provider_host(&right.provider) {
        return false;
    }
    let remote = host.is_some();
    if let (Some(left), Some(right)) = (&left.worktree, &right.worktree)
        && same_path(Path::new(&left.path), Path::new(&right.path), remote).await
    {
        return true;
    }
    same_path(Path::new(&left.cwd), Path::new(&right.cwd), remote).await
}

async fn same_path(left: &Path, right: &Path, remote: bool) -> bool {
    if remote {
        return match (left.to_str(), right.to_str()) {
            (Some(left), Some(right)) => left.trim_end_matches('/') == right.trim_end_matches('/'),
            _ => left == right,
        };
    }
    if paths_equal(left, right) {
        return true;
    }
    match tokio::join!(
        tokio::fs::canonicalize(left),
        tokio::fs::canonicalize(right)
    ) {
        (Ok(left), Ok(right)) => paths_equal(&left, &right),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use braid_protocol::{
        ContentBlock, FileLocation, PlanEntry, PlanStatus, StopReason, TaskEvent, ToolKind,
        ToolOutput, ToolStatus,
    };
    use serde_json::json;

    use super::HistoryCollector;

    fn text_blocks(text: &str) -> Vec<ContentBlock> {
        vec![ContentBlock::Text {
            text: text.to_owned(),
        }]
    }

    #[test]
    fn extracts_constraints_recent_5_turns_tests_issues_and_tool_history() {
        let mut collector = HistoryCollector::default();
        // Push 7 turns so we verify only the latest 5 appear in recent_turns,
        // while turn 1 becomes goal and turns 2..=7 + TurnSteered become user_constraints.
        for turn in 1..=7 {
            let turn_id = format!("t-{turn}");
            let prompt = if turn == 1 {
                "实现跨 Agent 交接预览结构化提取".to_owned()
            } else {
                format!("第 {turn} 轮纠偏要求：保持向后兼容 #{turn}")
            };
            collector.push(TaskEvent::TurnStarted {
                turn_id: turn_id.clone(),
                content: text_blocks(&prompt),
            });
            if turn == 2 {
                collector.push(TaskEvent::TurnSteered {
                    text: "不要修改 SQLite schema，也不要新增依赖".into(),
                });
                // Duplicate steered text should be deduplicated.
                collector.push(TaskEvent::TurnSteered {
                    text: "不要修改 SQLite schema，也不要新增依赖".into(),
                });
            }
            let item_id = format!("msg-{turn}");
            collector.push(TaskEvent::MessageDelta {
                item_id: item_id.clone(),
                text: format!("第 {turn} 轮已完成核心改动。"),
            });
            collector.push(TaskEvent::MessageDone { item_id });
            collector.push(TaskEvent::TurnCompleted {
                turn_id,
                stop_reason: StopReason::EndTurn,
                usage: None,
                duration_ms: 10,
            });
        }

        // Read a test file should NOT count as latest_test_result.
        collector.push(TaskEvent::ToolCallStarted {
            item_id: "tool-read".into(),
            kind: ToolKind::Read,
            title: "Read src/handoff.test.tsx".into(),
            input: Some(json!({ "path": "src/handoff.test.tsx" })),
            locations: vec![FileLocation {
                path: "src/handoff.test.tsx".into(),
                line: None,
            }],
            parent_item_id: None,
        });
        collector.push(TaskEvent::ToolCallUpdated {
            item_id: "tool-read".into(),
            status: ToolStatus::Completed,
            title: None,
            output: Some(ToolOutput::Text {
                text: "file content".into(),
            }),
            locations: None,
        });

        // First test command succeeds, second check command fails -> latest_test_result should pick the second.
        collector.push(TaskEvent::ToolCallStarted {
            item_id: "tool-vitest".into(),
            kind: ToolKind::Execute,
            title: "Run command".into(),
            input: Some(json!({ "command": "pnpm vitest run handoff.test.tsx" })),
            locations: vec![],
            parent_item_id: None,
        });
        collector.push(TaskEvent::ToolCallUpdated {
            item_id: "tool-vitest".into(),
            status: ToolStatus::Completed,
            title: None,
            output: Some(ToolOutput::Terminal {
                output: "Tests  3 passed (3)".into(),
                exit_code: Some(0),
            }),
            locations: None,
        });
        collector.push(TaskEvent::ToolCallStarted {
            item_id: "tool-cargo".into(),
            kind: ToolKind::Execute,
            title: "cargo test -p braid-core".into(),
            input: None,
            locations: vec![],
            parent_item_id: None,
        });
        collector.push(TaskEvent::ToolCallUpdated {
            item_id: "tool-cargo".into(),
            status: ToolStatus::Failed,
            title: None,
            output: Some(ToolOutput::Terminal {
                output: "running 2 tests\ntest result: FAILED. 1 passed; 1 failed".into(),
                exit_code: Some(101),
            }),
            locations: None,
        });

        // Plan with completed, in-progress, and pending items + an Error event.
        collector.push(TaskEvent::PlanUpdated {
            entries: vec![
                PlanEntry {
                    content: "更新协议类型".into(),
                    status: PlanStatus::Completed,
                    priority: None,
                },
                PlanEntry {
                    content: "修复集成测试断言".into(),
                    status: PlanStatus::InProgress,
                    priority: None,
                },
                PlanEntry {
                    content: "补充前端单测".into(),
                    status: PlanStatus::Pending,
                    priority: None,
                },
            ],
        });
        collector.push(TaskEvent::Error {
            message: "连接上游工具超时".into(),
            recoverable: true,
            raw: None,
        });

        let (summary, sections) = collector.finish(
            "回退标题",
            Some("- src/handoff.rs（+20 / −5）".into()),
            Some("- src/handoff.rs（+20 / −5）\n".into()),
        );

        assert_eq!(
            sections.goal.as_deref(),
            Some("实现跨 Agent 交接预览结构化提取")
        );
        // Turn 2..=7 (6 prompts) + 1 deduplicated TurnSteered = 7 constraints, preserving order.
        assert_eq!(sections.user_constraints.len(), 7);
        assert_eq!(
            sections.user_constraints[0],
            "第 2 轮纠偏要求：保持向后兼容 #2"
        );
        assert_eq!(
            sections.user_constraints[1],
            "不要修改 SQLite schema，也不要新增依赖"
        );
        assert_eq!(
            sections.user_constraints[6],
            "第 7 轮纠偏要求：保持向后兼容 #7"
        );

        // Recent turns capped at latest 5 (turns 3..=7).
        assert_eq!(sections.recent_turns.len(), 5);
        assert!(sections.recent_turns[0].contains("第 3 轮"));
        assert!(sections.recent_turns[4].contains("第 7 轮"));
        assert!(sections.recent_turns[4].contains("第 7 轮已完成核心改动。"));

        let plan = sections.plan.as_deref().unwrap();
        assert!(plan.contains("进度：1 / 3 已完成"));
        assert!(plan.contains("- [x] 更新协议类型"));
        assert!(plan.contains("- [ ]（进行中） 修复集成测试断言"));

        assert_eq!(
            sections.diff.as_deref(),
            Some("- src/handoff.rs（+20 / −5）")
        );

        let test_result = sections.latest_test_result.as_deref().unwrap();
        assert!(test_result.contains("cargo test -p braid-core"));
        assert!(test_result.contains("失败（exit 101）"));
        assert!(test_result.contains("test result: FAILED"));

        assert_eq!(sections.open_issues.len(), 4);
        assert!(sections.open_issues[0].contains("[进行中计划] 修复集成测试断言"));
        assert!(sections.open_issues[1].contains("[待完成计划] 补充前端单测"));
        assert!(sections.open_issues[2].contains("错误：连接上游工具超时"));
        assert!(sections.open_issues[3].contains("失败工具：cargo test -p braid-core"));

        let tool_history = sections.tool_history.as_deref().unwrap();
        assert!(tool_history.contains("[✓] read: Read src/handoff.test.tsx"));
        assert!(
            tool_history
                .contains("[✓] execute: Run command — pnpm vitest run handoff.test.tsx (exit 0)")
        );
        assert!(tool_history.contains("[✗] execute: cargo test -p braid-core (exit 101)"));

        // Summary stays compatible and includes newly extracted highlights.
        assert!(summary.contains("## 原任务目标"));
        assert!(summary.contains("## 用户追加要求与约束"));
        assert!(summary.contains("## 已完成进展"));
        assert!(summary.contains("## 最近一次测试结果"));
        assert!(summary.contains("## 尚未解决的问题"));
        assert!(summary.contains("## 当前代码改动"));
        assert!(summary.contains("## 补充说明"));
    }

    #[test]
    fn falls_back_to_task_title_and_leaves_empty_sections_none() {
        let collector = HistoryCollector::default();
        let (summary, sections) = collector.finish("空白任务标题", None, None);
        assert_eq!(sections.goal.as_deref(), Some("空白任务标题"));
        assert!(sections.user_constraints.is_empty());
        assert!(sections.recent_turns.is_empty());
        assert!(sections.plan.is_none());
        assert!(sections.diff.is_none());
        assert!(sections.latest_test_result.is_none());
        assert!(sections.open_issues.is_empty());
        assert!(sections.tool_history.is_none());
        assert!(summary.contains("空白任务标题"));
        assert!(summary.contains("暂无已完成的 Agent 回复。"));
    }

    #[test]
    fn preserves_steered_constraints_partial_output_and_quota_error_in_long_sessions() {
        let mut collector = HistoryCollector::default();
        for turn in 1..=42 {
            let turn_id = format!("t-{turn}");
            collector.push(TaskEvent::TurnStarted {
                turn_id: turn_id.clone(),
                content: text_blocks(&format!("第 {turn} 轮需求说明")),
            });
            if turn == 2 {
                collector.push(TaskEvent::TurnSteered {
                    text: "必须保持零契约变更，绝不修改 SQLite".into(),
                });
            }
            if turn == 5 {
                // Re-stating an earlier prompt as TurnSteered upgrades its priority.
                collector.push(TaskEvent::TurnSteered {
                    text: "第 3 轮需求说明".into(),
                });
            }
            if turn < 42 {
                let item_id = format!("m-{turn}");
                collector.push(TaskEvent::MessageDelta {
                    item_id: item_id.clone(),
                    text: format!("第 {turn} 轮完成。"),
                });
                collector.push(TaskEvent::MessageDone { item_id });
                collector.push(TaskEvent::TurnCompleted {
                    turn_id,
                    stop_reason: StopReason::EndTurn,
                    usage: None,
                    duration_ms: 5,
                });
            } else {
                // Simulate mid-stream interruption from OpenCode -32003 quota exhaustion.
                collector.push(TaskEvent::MessageDelta {
                    item_id: "m-42".into(),
                    text: "正在修复最后一个边界用例".into(),
                });
                collector.push(TaskEvent::Error {
                    message: "配额已耗尽".into(),
                    recoverable: true,
                    raw: Some(
                        json!({
                            "code": "quota_exhausted",
                            "rpcCode": -32003,
                            "message": "Monthly quota exceeded"
                        })
                        .to_string(),
                    ),
                });
                collector.push(TaskEvent::TurnCompleted {
                    turn_id,
                    stop_reason: StopReason::Error,
                    usage: None,
                    duration_ms: 8,
                });
            }
        }

        let (summary, sections) = collector.finish("长会话测试", None, None);

        // Capped at MAX_CONSTRAINTS (30), but early steered constraints stay in chronological order.
        assert_eq!(sections.user_constraints.len(), 30);
        assert!(
            sections
                .user_constraints
                .iter()
                .any(|item| item == "必须保持零契约变更，绝不修改 SQLite")
        );
        assert!(
            sections
                .user_constraints
                .iter()
                .any(|item| item == "第 3 轮需求说明")
        );
        assert_eq!(
            sections.user_constraints[0],
            "必须保持零契约变更，绝不修改 SQLite"
        );
        assert_eq!(sections.user_constraints[1], "第 3 轮需求说明");
        assert_eq!(
            sections.user_constraints.last().unwrap(),
            "第 42 轮需求说明"
        );

        // Recent 5 turns include turn 38..=42 and keep interrupted partial reply.
        assert_eq!(sections.recent_turns.len(), 5);
        assert!(sections.recent_turns[0].contains("第 38 轮"));
        assert!(sections.recent_turns[4].contains("第 42 轮"));
        assert!(sections.recent_turns[4].contains("正在修复最后一个边界用例（输出因中断截断）"));

        // Structured quota_exhausted / -32003 error tag is preserved in open issues.
        assert!(
            sections
                .open_issues
                .iter()
                .any(|issue| issue.contains("quota_exhausted") && issue.contains("-32003"))
        );

        // Fallback summary also carries recent 5 turns and partial reply.
        assert!(summary.contains("## 最近 5 轮对话摘要"));
        assert!(summary.contains("第 38 轮"));
        assert!(summary.contains("正在修复最后一个边界用例（输出因中断截断）"));
    }

    #[test]
    fn keeps_unresolved_failed_test_output_when_other_check_passes_later() {
        let mut collector = HistoryCollector::default();
        collector.push(TaskEvent::ToolCallStarted {
            item_id: "t-old-pass".into(),
            kind: ToolKind::Execute,
            title: "Run cargo test -p braid-protocol".into(),
            input: None,
            locations: vec![],
            parent_item_id: None,
        });
        collector.push(TaskEvent::ToolCallUpdated {
            item_id: "t-old-pass".into(),
            status: ToolStatus::Failed,
            title: None,
            output: Some(ToolOutput::Terminal {
                output: "stale failure".into(),
                exit_code: Some(101),
            }),
            locations: None,
        });
        collector.push(TaskEvent::ToolCallStarted {
            item_id: "t-fixed".into(),
            kind: ToolKind::Execute,
            title: "Run cargo test -p braid-protocol".into(),
            input: None,
            locations: vec![],
            parent_item_id: None,
        });
        collector.push(TaskEvent::ToolCallUpdated {
            item_id: "t-fixed".into(),
            status: ToolStatus::Completed,
            title: None,
            output: Some(ToolOutput::Terminal {
                output: "test result: ok".into(),
                exit_code: Some(0),
            }),
            locations: None,
        });

        let (_, fixed_sections) = collector.finish("已修复", None, None);
        let fixed_result = fixed_sections.latest_test_result.as_deref().unwrap();
        assert!(fixed_result.contains("状态：通过"));
        assert!(!fixed_result.contains("stale failure"));

        // Different command fails and then another check passes -> unresolved failure stays visible.
        let mut collector = HistoryCollector::default();
        collector.push(TaskEvent::ToolCallStarted {
            item_id: "t-cargo-fail".into(),
            kind: ToolKind::Execute,
            title: "cargo test -p braid-core".into(),
            input: None,
            locations: vec![],
            parent_item_id: None,
        });
        collector.push(TaskEvent::ToolCallUpdated {
            item_id: "t-cargo-fail".into(),
            status: ToolStatus::Failed,
            title: None,
            output: Some(ToolOutput::Terminal {
                output: "assertion failed: handoff summary".into(),
                exit_code: Some(101),
            }),
            locations: None,
        });
        collector.push(TaskEvent::ToolCallStarted {
            item_id: "t-lint-pass".into(),
            kind: ToolKind::Execute,
            title: "pnpm lint".into(),
            input: None,
            locations: vec![],
            parent_item_id: None,
        });
        collector.push(TaskEvent::ToolCallUpdated {
            item_id: "t-lint-pass".into(),
            status: ToolStatus::Completed,
            title: None,
            output: Some(ToolOutput::Terminal {
                output: "Checked 120 files".into(),
                exit_code: Some(0),
            }),
            locations: None,
        });

        let (_, mixed_sections) = collector.finish("部分通过", None, None);
        let mixed_result = mixed_sections.latest_test_result.as_deref().unwrap();
        assert!(mixed_result.contains("命令：pnpm lint"));
        assert!(mixed_result.contains("状态：通过"));
        assert!(mixed_result.contains("最近未修复失败测试："));
        assert!(mixed_result.contains("cargo test -p braid-core"));
        assert!(mixed_result.contains("assertion failed: handoff summary"));
    }

    #[test]
    fn deduplicates_derived_continuation_and_handoff_title_suffixes() {
        assert_eq!(
            super::format_derived_title("登录方案", "续"),
            "登录方案 · 续"
        );
        assert_eq!(
            super::format_derived_title("登录方案 · 续", "续"),
            "登录方案 · 续"
        );
        assert_eq!(
            super::format_derived_title("登录方案 · 转交 · 续", "转交"),
            "登录方案 · 转交"
        );
        assert_eq!(super::format_derived_title(" · 续", "续"), "· 续 · 续");
    }
}
