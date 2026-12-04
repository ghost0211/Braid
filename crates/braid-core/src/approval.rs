//! Approval queue, policy auto-resolution, and per-task "always allow" memory.

use std::collections::{HashMap, HashSet};

use braid_protocol::{
    ApprovalPolicy, ItemId, PendingApproval, PermissionKind, PermissionOption, Task, TaskId,
    ToolKind, TurnId,
};
use parking_lot::Mutex;

use crate::error::{BraidError, Result};

struct PendingEntry {
    approval: PendingApproval,
    turn_id: Option<TurnId>,
}

#[derive(Default)]
struct ApprovalState {
    pending: HashMap<(TaskId, String), PendingEntry>,
    always_allowed: HashMap<TaskId, HashSet<String>>,
    tool_kinds: HashMap<(TaskId, ItemId), ToolKind>,
}

/// Outcome returned when removing and resolving a pending approval request.
#[derive(Debug, Clone)]
pub(crate) struct ResolvedPending {
    pub turn_id: Option<TurnId>,
    pub has_remaining_for_task: bool,
}

/// Coordinates pending approvals, policy evaluation, and per-task always-allow memory.
#[derive(Default)]
pub struct ApprovalBroker {
    state: Mutex<ApprovalState>,
}

impl ApprovalBroker {
    /// Creates an empty approval broker.
    pub fn new() -> Self {
        Self::default()
    }

    /// Remembers the [`ToolKind`] of a tool call so subsequent permission requests
    /// referencing that `item_id` can be classified accurately under [`ApprovalPolicy::AutoEdit`].
    pub fn record_tool_kind(&self, task_id: &str, item_id: &str, kind: ToolKind) {
        self.state
            .lock()
            .tool_kinds
            .insert((task_id.to_owned(), item_id.to_owned()), kind);
    }

    /// Evaluates whether a permission request should be automatically approved by policy
    /// or by this task's "always allow" memory, returning the chosen `option_id` if so.
    pub fn evaluate_auto_approve(
        &self,
        task: &Task,
        item_id: Option<&str>,
        title: &str,
        options: &[PermissionOption],
    ) -> Option<String> {
        let state = self.state.lock();
        let tool_kind = item_id
            .and_then(|id| state.tool_kinds.get(&(task.id.clone(), id.to_owned())))
            .cloned();

        let normalized = normalize_request_title(title);
        let remembered = state
            .always_allowed
            .get(&task.id)
            .is_some_and(|titles| titles.contains(&normalized));

        let should_allow = match task.approval_policy {
            ApprovalPolicy::FullAuto => true,
            ApprovalPolicy::AutoEdit => remembered || is_edit_request(tool_kind.as_ref(), title),
            ApprovalPolicy::Ask => remembered,
        };

        if should_allow {
            select_auto_allow_option(options)
        } else {
            None
        }
    }

    /// Enqueues a permission request awaiting user confirmation.
    pub fn add_pending(&self, approval: PendingApproval, turn_id: Option<TurnId>) {
        let key = (approval.task_id.clone(), approval.request_id.clone());
        self.state
            .lock()
            .pending
            .insert(key, PendingEntry { approval, turn_id });
    }

    /// Returns whether a specific pending request currently exists.
    pub fn contains_pending(&self, task_id: &str, request_id: &str) -> bool {
        self.state
            .lock()
            .pending
            .contains_key(&(task_id.to_owned(), request_id.to_owned()))
    }

    /// Resolves and removes a pending request, recording "always allow" memory when the
    /// selected option has [`PermissionKind::AllowAlways`].
    pub(crate) fn resolve_pending(
        &self,
        task_id: &str,
        request_id: &str,
        option_id: &str,
    ) -> Result<ResolvedPending> {
        let mut state = self.state.lock();
        let key = (task_id.to_owned(), request_id.to_owned());
        let entry = state.pending.remove(&key).ok_or_else(|| {
            BraidError::new(
                BraidError::NOT_FOUND,
                format!("Pending approval '{request_id}' not found for task '{task_id}'"),
            )
        })?;

        if entry
            .approval
            .options
            .iter()
            .any(|opt| opt.id == option_id && opt.kind == PermissionKind::AllowAlways)
        {
            let normalized = normalize_request_title(&entry.approval.title);
            if !normalized.is_empty() {
                state
                    .always_allowed
                    .entry(task_id.to_owned())
                    .or_default()
                    .insert(normalized);
            }
        }

        let has_remaining_for_task = state.pending.keys().any(|(tid, _)| tid == task_id);
        Ok(ResolvedPending {
            turn_id: entry.turn_id,
            has_remaining_for_task,
        })
    }

    /// Explicitly records a request title as "always allow" for the given task.
    pub fn remember_always_allow(&self, task_id: &str, title: &str) {
        let normalized = normalize_request_title(title);
        if !normalized.is_empty() {
            self.state
                .lock()
                .always_allowed
                .entry(task_id.to_owned())
                .or_default()
                .insert(normalized);
        }
    }

    /// Returns all currently pending approvals sorted by request timestamp (oldest first).
    pub fn list_pending(&self) -> Vec<PendingApproval> {
        let state = self.state.lock();
        let mut items: Vec<PendingApproval> = state
            .pending
            .values()
            .map(|entry| entry.approval.clone())
            .collect();
        items.sort_by(|a, b| {
            a.requested_at
                .cmp(&b.requested_at)
                .then_with(|| a.task_id.cmp(&b.task_id))
                .then_with(|| a.request_id.cmp(&b.request_id))
        });
        items
    }

    /// Returns whether the given task has any pending approvals.
    pub fn has_pending(&self, task_id: &str) -> bool {
        self.state
            .lock()
            .pending
            .keys()
            .any(|(tid, _)| tid == task_id)
    }

    /// Clears all pending approvals for a task (e.g. on turn completion, cancel, or crash).
    pub fn clear_task_pending(&self, task_id: &str) {
        self.state
            .lock()
            .pending
            .retain(|(tid, _), _| tid != task_id);
    }

    /// Clears all state associated with a deleted task.
    pub fn clear_task_all(&self, task_id: &str) {
        let mut state = self.state.lock();
        state.pending.retain(|(tid, _), _| tid != task_id);
        state.always_allowed.remove(task_id);
        state.tool_kinds.retain(|(tid, _), _| tid != task_id);
    }
}

/// Normalizes a permission request title for "always allow" matching:
/// trims outer whitespace, collapses internal whitespace runs, and lowercases.
pub fn normalize_request_title(title: &str) -> String {
    title
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Picks the best allow option for automatic policy resolution.
pub fn select_auto_allow_option(options: &[PermissionOption]) -> Option<String> {
    options
        .iter()
        .find(|opt| opt.kind == PermissionKind::AllowOnce)
        .or_else(|| {
            options
                .iter()
                .find(|opt| opt.kind == PermissionKind::AllowAlways)
        })
        .map(|opt| opt.id.clone())
}

/// Classifies whether a permission request is a file-editing action auto-approved under `AutoEdit`.
pub fn is_edit_request(tool_kind: Option<&ToolKind>, title: &str) -> bool {
    if let Some(kind) = tool_kind {
        return matches!(kind, ToolKind::Edit | ToolKind::Delete | ToolKind::Move);
    }

    let normalized = normalize_request_title(title);
    const EXECUTE_MARKERS: &[&str] = &[
        "命令",
        "执行",
        "运行",
        "终端",
        "command",
        "execute",
        "exec",
        "shell",
        "bash",
        "powershell",
        "terminal",
        "run ",
        "run:",
    ];
    if EXECUTE_MARKERS
        .iter()
        .any(|marker| normalized.contains(marker))
    {
        return false;
    }

    const EDIT_MARKERS: &[&str] = &[
        "编辑",
        "修改",
        "写入",
        "创建文件",
        "删除文件",
        "移动文件",
        "重命名",
        "补丁",
        "edit",
        "write",
        "modify",
        "patch",
        "create file",
        "update file",
        "delete file",
        "rename file",
        "replace",
    ];
    EDIT_MARKERS
        .iter()
        .any(|marker| normalized.contains(marker))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_titles_across_case_and_whitespace() {
        assert_eq!(
            normalize_request_title("  Run   Command:\tNPM  Test \n"),
            "run command: npm test"
        );
        assert_eq!(
            normalize_request_title("运行命令：  cargo   test "),
            "运行命令： cargo test"
        );
    }

    #[test]
    fn classifies_edit_vs_execute_with_and_without_tool_kind() {
        assert!(is_edit_request(Some(&ToolKind::Edit), "anything"));
        assert!(is_edit_request(Some(&ToolKind::Move), "anything"));
        assert!(is_edit_request(Some(&ToolKind::Delete), "anything"));
        assert!(!is_edit_request(Some(&ToolKind::Execute), "Edit file"));
        assert!(!is_edit_request(Some(&ToolKind::Mcp), "Edit file"));

        assert!(is_edit_request(None, "编辑文件 src/lib.rs"));
        assert!(is_edit_request(None, "Write file README.md"));
        assert!(!is_edit_request(None, "运行命令：npm test"));
        assert!(!is_edit_request(None, "Run command: cargo clippy"));
        assert!(!is_edit_request(None, "Unknown action"));
    }

    #[test]
    fn selects_allow_once_before_allow_always() {
        let options = vec![
            PermissionOption {
                id: "always".into(),
                label: "Always".into(),
                kind: PermissionKind::AllowAlways,
            },
            PermissionOption {
                id: "once".into(),
                label: "Once".into(),
                kind: PermissionKind::AllowOnce,
            },
        ];
        assert_eq!(select_auto_allow_option(&options).as_deref(), Some("once"));

        let reject_only = vec![PermissionOption {
            id: "deny".into(),
            label: "Deny".into(),
            kind: PermissionKind::RejectOnce,
        }];
        assert_eq!(select_auto_allow_option(&reject_only), None);
    }
}
