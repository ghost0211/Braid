-- Deterministic v0008 SQLite seed for WP-161 upgrade & consistent-backup rollback drill.
-- Applied on top of crates/braid-store/migrations/0001..0008.sql.
-- Placeholder __LOCAL_REPO_PATH__ is substituted at test runtime with an ephemeral Git repo path.

INSERT INTO ssh_hosts (id, config_json)
VALUES ('ssh-lab-1', '{"id":"ssh-lab-1","label":"远端测试机","host":"10.20.30.40","port":22,"username":"dev","enabled":true}');

INSERT INTO workspaces (
    id, name, path, is_git, default_provider, settings_json, created_at, ssh_host_id, pinned, archived
) VALUES
    ('ws-v8-local', 'Braid 历史项目', '__LOCAL_REPO_PATH__', 1, 'agy', '{"defaultModel":"gemini-4-neon"}', 1796000001000, NULL, 1, 0),
    ('ws-v8-remote', '远端历史项目', '/srv/repos/braid-remote', 1, 'codex', NULL, 1796000002000, 'ssh-lab-1', 0, 0);

INSERT INTO tasks (
    id, workspace_id, title, provider, model, mode, effort, approval_policy,
    status, unread, cwd, worktree_json, provider_session_id, diff_json,
    pinned, archived, created_at, updated_at, last_event_seq, last_activity, parent_json
) VALUES
    (
        'task-v8-main', 'ws-v8-local', '历史主任务 v0008', 'agy', 'gemini-4-neon', 'default', 'high', 'ask',
        'idle', 0, '__LOCAL_REPO_PATH__', NULL, 'sess-v8-1', '{"files":1,"additions":6,"deletions":2}',
        1, 0, 1796000010000, 1796000020000, 1, '已完成历史检查', NULL
    ),
    (
        'task-v8-fork', 'ws-v8-local', '历史派生对比任务', 'codex', 'gpt-5.3-codex', NULL, 'medium', 'autoEdit',
        'idle', 1, '__LOCAL_REPO_PATH__', NULL, 'sess-v8-2', '{"files":0,"additions":0,"deletions":0}',
        0, 0, 1796000012000, 1796000022000, 0, NULL, '{"taskId":"task-v8-main","kind":"fork","turnId":"turn-v8-1"}'
    );

INSERT INTO turns (id, task_id, idx, started_at, ended_at, stop_reason, baseline_tree, end_tree, usage_json)
VALUES (
    'turn-v8-1', 'task-v8-main', 0, 1796000010000, 1796000019000, 'endTurn',
    'tree-v8-base', 'tree-v8-end',
    '{"input":620,"output":180,"cached":120,"reasoning":40}'
);

INSERT INTO events (task_id, seq, ts, turn_id, type, payload)
VALUES (
    'task-v8-main', 1, 1796000015000, 'turn-v8-1', 'messageDelta',
    '{"type":"messageDelta","itemId":"msg-v8-1","text":"历史检索标记 wp161_v8_fts_canary_token 已归档"}'
);

INSERT INTO search_documents (task_id, entry, seq, text)
VALUES ('task-v8-main', 'msg:1', 1, '历史检索标记 wp161_v8_fts_canary_token 已归档');

INSERT INTO settings (key, value)
VALUES
    ('fontSize', '15'),
    ('locale', '"zh-CN"'),
    ('theme', '"dark"');

INSERT INTO provider_configs (provider_id, config_json)
VALUES
    ('agy', '{"processMode":"shared"}'),
    (
        'collab_workflows',
        '[{"id":"wf-v8-1","template":"implementReviewFix","title":"v8 历史协作流","workspaceId":"ws-v8-local","goal":"核对旧版协作流迁移无损","status":"completed","stages":[{"spec":{"id":"implement","role":"implementer","title":"实现","provider":"agy","dependsOn":[],"promptTemplate":"实现功能"},"status":"completed","taskId":"task-v8-main","startedAt":1796000010000,"completedAt":1796000019000,"summaryExcerpt":"已完成实现","runCount":1}],"createdAt":1796000010000,"updatedAt":1796000019000}]'
    );

INSERT INTO scheduled_tasks (
    id, title, prompt, workspace_id, provider, model, effort, approval_policy,
    repeat_kind, time_of_day, days_of_week_json, interval_minutes, run_at,
    timezone_offset_minutes, enabled, notify_mode, new_chat_each_run,
    last_task_id, last_run_at, last_run_status, next_run_at, created_at, updated_at
) VALUES (
    'sched-v8-1', '历史每日巡检', '汇总构建与测试状态', 'ws-v8-local', 'agy', 'gemini-4-neon', 'high', 'ask',
    'daily', '09:30', '[]', NULL, NULL,
    480, 1, 'important', 1,
    'task-v8-main', 1796000019000, 'succeeded', 1796086400000, 1796000005000, 1796000019000
);

INSERT INTO scheduled_task_runs (id, schedule_id, task_id, triggered_by, status, error, started_at, finished_at)
VALUES ('srun-v8-1', 'sched-v8-1', 'task-v8-main', 'schedule', 'succeeded', NULL, 1796000010000, 1796000019000);

INSERT INTO comparisons (
    id, workspace_id, title, prompt_preview, base_branch, use_worktree, status, winner_task_id, created_at, updated_at
) VALUES (
    'cmp-v8-1', 'ws-v8-local', 'v8 多方案对比', '比较两个实现方案', 'main', 1, 'adopted', 'task-v8-main',
    1796000012000, 1796000022000
);

INSERT INTO comparison_tasks (comparison_id, task_id, position, label)
VALUES
    ('cmp-v8-1', 'task-v8-main', 0, 'agy'),
    ('cmp-v8-1', 'task-v8-fork', 1, 'codex');
