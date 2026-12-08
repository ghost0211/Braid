//! Builds portable handoff context and prepares an independent copy of a local worktree.

use std::collections::{BTreeSet, HashMap};
use std::fmt::Write as _;
use std::path::Path;

use braid_git::{DiffTarget, Git};
use braid_protocol::{
    ContentBlock, FileChangeKind, HandoffPreview, PlanEntry, PlanStatus, Task, TaskEvent, Workspace,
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

pub(crate) fn title(source: &Task) -> String {
    format!("{} · 转交", source.title)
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
    let mut goal = None;
    let mut plan: Vec<PlanEntry> = Vec::new();
    let mut reply = String::new();
    let mut pending = HashMap::<String, String>::new();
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
            match envelope.event {
                TaskEvent::TurnStarted { content, .. } if goal.is_none() => {
                    let mut summary = String::new();
                    for block in content {
                        if !summary.is_empty() {
                            append_excerpt(&mut summary, "\n");
                        }
                        match block {
                            ContentBlock::Text { text } => append_excerpt(&mut summary, &text),
                            ContentBlock::FileRef { path, .. } => {
                                append_excerpt(&mut summary, "附件：");
                                append_excerpt(&mut summary, &path);
                            }
                            ContentBlock::Image { .. } => {
                                append_excerpt(&mut summary, "〔图片附件〕")
                            }
                        }
                    }
                    goal = Some(summary);
                }
                TaskEvent::PlanUpdated { entries } => plan = entries,
                TaskEvent::MessageDelta { item_id, text } => {
                    append_excerpt(pending.entry(item_id).or_default(), &text);
                }
                TaskEvent::MessageDone { item_id } => {
                    if let Some(text) = pending
                        .remove(&item_id)
                        .filter(|text| !text.trim().is_empty())
                    {
                        reply = text;
                    }
                }
                TaskEvent::TurnCompleted { .. } => pending.clear(),
                _ => {}
            }
        }
    }

    let goal = goal
        .as_deref()
        .map(str::trim)
        .filter(|goal| !goal.is_empty())
        .unwrap_or(&source.title);
    let mut summary = format!("## 原任务目标\n\n{goal}\n\n## 已完成进展\n");
    if !plan.is_empty() {
        summary.push_str("\n最近一次计划\n\n");
        for entry in plan.iter().take(30) {
            let status = match entry.status {
                PlanStatus::Pending => "[ ]",
                PlanStatus::InProgress => "[ ]（进行中）",
                PlanStatus::Completed => "[x]",
            };
            let mut content = String::new();
            let line = entry.content.replace(['\r', '\n'], " ");
            if let Some((offset, _)) = line.char_indices().nth(240) {
                content.push_str(&line[..offset]);
                content.push('…');
            } else {
                content = line;
            }
            let _ = writeln!(summary, "- {status} {content}");
        }
        if plan.len() > 30 {
            let _ = writeln!(summary, "- 另有 {} 项，请查看原任务。", plan.len() - 30);
        }
    }
    if reply.is_empty() {
        summary.push_str("\n暂无已完成的 Agent 回复。\n");
    } else {
        let _ = writeln!(summary, "\n最近一次 Agent 回复\n\n{}", reply.trim());
    }

    let mut changed_files = Vec::new();
    if !is_scratch_workspace_id(&source.workspace_id) {
        summary.push_str("\n## 当前代码改动\n\n");
        if workspace.is_git || source.worktree.is_some() {
            match changes(store, git, source, workspace).await {
                Ok((list, markdown)) => {
                    changed_files = list;
                    summary.push_str(&markdown);
                }
                Err(error) => {
                    warn!(task_id = %source.id, %error, "Could not read Git changes for handoff");
                    summary.push_str("暂时无法读取 Git 改动，请在任务目录中查看。\n");
                }
            }
        } else {
            summary.push_str("当前工作区没有 Git 改动记录。\n");
        }
    }
    summary.push_str("\n## 补充说明\n\n<!-- 在此填写下一步、验收条件或注意事项。 -->\n");
    Ok(HandoffPreview {
        title: title(source),
        summary,
        changed_files,
        has_worktree: source.worktree.is_some(),
        can_create_worktree: can_create_worktree(workspace, git),
    })
}

fn append_excerpt(output: &mut String, text: &str) {
    let remaining = MAX_TEXT_CHARS.saturating_sub(output.chars().count());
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
        let max_ticks = patch.split(|ch| ch != '`').map(str::len).max().unwrap_or(0);
        let fence = "`".repeat(3.max(max_ticks + 1));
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
