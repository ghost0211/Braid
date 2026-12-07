use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use braid_core::{BraidCore, CoreEvent};
use braid_protocol::{
    ApprovalPolicy, CreateScheduleInput, ScheduleNotifyMode, ScheduleRepeatKind, ScheduledTaskRun,
    StopReason, TaskEvent, TaskStatus, UpdateSchedulePatch,
};
use braid_provider_mock::MockProvider;
use braid_store::Store;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

async fn wait_for_task_status(
    core: &BraidCore,
    rx: &mut tokio::sync::broadcast::Receiver<CoreEvent>,
    task_id: &str,
    target: TaskStatus,
) {
    if let Ok(task) = core.task_get(task_id).await
        && task.status == target
    {
        return;
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            match rx.recv().await {
                Ok(CoreEvent::TaskUpdated(task)) if task.id == task_id && task.status == target => {
                    return;
                }
                Ok(_) => {}
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    if let Ok(task) = core.task_get(task_id).await
                        && task.status == target
                    {
                        return;
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    panic!("event bus closed while waiting for task status");
                }
            }
        }
    })
    .await
    .expect("timed out waiting for task status");
}

async fn wait_for_run(
    core: &BraidCore,
    schedule_id: &str,
    run_id: &str,
    status: &str,
) -> ScheduledTaskRun {
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let runs = core.schedule_runs(schedule_id, None).await.unwrap();
            if let Some(run) = runs.into_iter().find(|run| run.id == run_id)
                && run.status != "running"
            {
                assert_eq!(run.status, status);
                break run;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("schedule run should reach a terminal status")
}

#[tokio::test]
async fn background_runner_fires_once_advances_atomically_reuses_chat_and_disables_once() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_in(dir.path()).await.unwrap();
    // Fast poll interval exercises the real background Tokio loop cleanly.
    let core = BraidCore::with_schedule_poll_interval(store, None, Duration::from_millis(25));
    core.register_provider(Arc::new(MockProvider::new().with_speed(1000.0)));
    let mut events = core.subscribe();

    // 1. Background due trigger + auto-disable for `once` schedule.
    let fire_at = now_ms() + 80;
    let once_sched = core
        .schedule_create(CreateScheduleInput {
            title: Some("一次性背景检查".into()),
            prompt: "总结当前仓库状态".into(),
            workspace_id: None,
            provider: Some("mock".into()),
            model: None,
            effort: None,
            approval_policy: Some(ApprovalPolicy::FullAuto),
            repeat_kind: ScheduleRepeatKind::Once,
            time_of_day: None,
            days_of_week: None,
            interval_minutes: None,
            run_at: Some(fire_at),
            timezone_offset_minutes: 480,
            enabled: Some(true),
            notify_mode: Some(ScheduleNotifyMode::All),
            new_chat_each_run: Some(true),
        })
        .await
        .unwrap();
    assert_eq!(once_sched.next_run_at, Some(fire_at));

    // Wait for the background Tokio loop to pick up and execute the due `once` task.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let runs = core.schedule_runs(&once_sched.id, None).await.unwrap();
            if let Some(first) = runs.first()
                && first.status == "succeeded"
                && first.task_id.is_some()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("background loop should fire due once schedule");

    let refreshed_once = core
        .schedule_list()
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.id == once_sched.id)
        .unwrap();
    assert!(!refreshed_once.enabled, "once schedule must auto-disable");
    assert_eq!(refreshed_once.next_run_at, None);
    assert_eq!(refreshed_once.last_run_status.as_deref(), Some("succeeded"));
    let once_runs = core.schedule_runs(&once_sched.id, None).await.unwrap();
    assert_eq!(once_runs.len(), 1);
    assert_eq!(once_runs[0].triggered_by, "schedule");
    let once_task_id = once_runs[0].task_id.clone().unwrap();
    wait_for_task_status(&core, &mut events, &once_task_id, TaskStatus::Idle).await;

    // 2. Concurrent ticks must not double-fire a repeating schedule, and `new_chat_each_run = false`
    //    must reuse the same task on the next run.
    let mut reusable = core
        .schedule_create(CreateScheduleInput {
            title: None, // auto-generated from prompt
            prompt: "持续跟踪依赖更新".into(),
            workspace_id: None,
            provider: None, // auto-selects ready MockProvider
            model: None,
            effort: None,
            approval_policy: Some(ApprovalPolicy::FullAuto),
            repeat_kind: ScheduleRepeatKind::IntervalMinutes,
            time_of_day: None,
            days_of_week: None,
            interval_minutes: Some(15),
            run_at: None,
            timezone_offset_minutes: 480,
            enabled: Some(true),
            notify_mode: Some(ScheduleNotifyMode::Important),
            new_chat_each_run: Some(false),
        })
        .await
        .unwrap();
    assert_eq!(reusable.title, "持续跟踪依赖更新");
    assert!(reusable.next_run_at.unwrap() > 0);

    // Use a future timestamp so only the two synthetic ticks can claim it.
    let due_ts = now_ms() + 60_000;
    reusable.next_run_at = Some(due_ts);
    core.store().schedules().update(&reusable).await.unwrap();

    let (a, b) = tokio::join!(
        core.schedule_tick_at(due_ts + 5),
        core.schedule_tick_at(due_ts + 5)
    );
    assert_eq!(
        a.unwrap() + b.unwrap(),
        1,
        "concurrent ticks must fire at most once"
    );

    let runs_after_first = core.schedule_runs(&reusable.id, None).await.unwrap();
    assert_eq!(runs_after_first.len(), 1);
    let first_task_id = runs_after_first[0].task_id.clone().unwrap();
    wait_for_task_status(&core, &mut events, &first_task_id, TaskStatus::Idle).await;

    let after_first = core
        .schedule_list()
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.id == reusable.id)
        .unwrap();
    assert!(
        after_first.next_run_at.unwrap() > due_ts + 5,
        "next_run_at must advance strictly past trigger time"
    );
    let advanced_next_run = after_first.next_run_at.unwrap();

    // 3. Manual `schedule_run_now` reuses `first_task_id` and preserves `next_run_at`.
    let manual_run = core.schedule_run_now(&reusable.id).await.unwrap();
    assert_eq!(manual_run.triggered_by, "manual");
    assert_eq!(manual_run.status, "running");
    assert_eq!(manual_run.finished_at, None);
    assert_eq!(
        manual_run.task_id.as_deref(),
        Some(first_task_id.as_str()),
        "new_chat_each_run = false must reuse existing unarchived task"
    );
    let finished = wait_for_run(&core, &reusable.id, &manual_run.id, "succeeded").await;

    let after_manual = core
        .schedule_list()
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.id == reusable.id)
        .unwrap();
    assert_eq!(
        after_manual.next_run_at,
        Some(advanced_next_run),
        "manual run must not disturb next_run_at cadence"
    );
    let turns = core
        .store()
        .turns()
        .list_by_task(&first_task_id)
        .await
        .unwrap();
    assert_eq!(turns.len(), 2, "reused conversation should have 2 turns");
    assert_eq!(turns[1].stop_reason, Some(StopReason::EndTurn));
    assert_eq!(finished.finished_at, turns[1].ended_at);
    assert!(finished.finished_at.unwrap() > finished.started_at);

    // 4. Patch update disables schedule and clears `next_run_at`.
    let patched = core
        .schedule_update(
            &reusable.id,
            UpdateSchedulePatch {
                enabled: Some(false),
                model: Some(None),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert!(!patched.enabled);
    assert_eq!(patched.next_run_at, None);

    // 5. Silent notify mode produces no schedule notification events.
    let silent = core
        .schedule_create(CreateScheduleInput {
            title: Some("静默任务".into()),
            prompt: "静默执行检查".into(),
            workspace_id: None,
            provider: Some("mock".into()),
            model: None,
            effort: None,
            approval_policy: Some(ApprovalPolicy::FullAuto),
            repeat_kind: ScheduleRepeatKind::Daily,
            time_of_day: Some("23:55".into()),
            days_of_week: None,
            interval_minutes: None,
            run_at: None,
            timezone_offset_minutes: 480,
            enabled: Some(true),
            notify_mode: Some(ScheduleNotifyMode::Silent),
            new_chat_each_run: Some(true),
        })
        .await
        .unwrap();
    let mut silent_rx = core.subscribe();
    let silent_run = core.schedule_run_now(&silent.id).await.unwrap();
    assert_eq!(silent_run.status, "running");
    wait_for_run(&core, &silent.id, &silent_run.id, "succeeded").await;
    let mut saw_schedule_notice = false;
    while let Ok(evt) = silent_rx.try_recv() {
        if let CoreEvent::Notification(note) = evt
            && note.message.contains("静默任务")
        {
            saw_schedule_notice = true;
        }
    }
    assert!(
        !saw_schedule_notice,
        "silent schedule must not broadcast notifications"
    );

    core.shutdown().await;
}

#[tokio::test]
async fn schedule_records_cancellation_and_recovers_running_history_after_restart() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open_in(dir.path()).await.unwrap();
    let core = BraidCore::new(store).await;
    core.register_provider(Arc::new(MockProvider::new().with_speed(0.01)));
    let schedule = core
        .schedule_create(CreateScheduleInput {
            title: Some("检查取消及重启恢复".into()),
            prompt: "/mock basic-chat 查看进度".into(),
            workspace_id: None,
            provider: Some("mock".into()),
            model: None,
            effort: None,
            approval_policy: Some(ApprovalPolicy::Ask),
            repeat_kind: ScheduleRepeatKind::Daily,
            time_of_day: None,
            days_of_week: None,
            interval_minutes: None,
            run_at: None,
            timezone_offset_minutes: 0,
            enabled: Some(false),
            notify_mode: Some(ScheduleNotifyMode::Important),
            new_chat_each_run: Some(true),
        })
        .await
        .unwrap();

    let cancelled = core.schedule_run_now(&schedule.id).await.unwrap();
    let task_id = cancelled.task_id.as_deref().unwrap();
    assert_eq!(
        core.schedule_runs(&schedule.id, None).await.unwrap()[0],
        cancelled
    );
    core.task_cancel(task_id).await.unwrap();
    let completed = wait_for_run(&core, &schedule.id, &cancelled.id, "cancelled").await;
    assert!(completed.finished_at.is_some());

    let failed = core.schedule_run_now(&schedule.id).await.unwrap();
    let failed_task = failed.task_id.clone().unwrap();
    // A provider exit reports an Error and a failed TaskUpdated without a TurnCompleted.
    core.event_bus().create_sink(failed_task).emit(
        None,
        TaskEvent::Error {
            message: "测试 Provider 意外退出".into(),
            recoverable: false,
            raw: None,
        },
    );
    let completed = wait_for_run(&core, &schedule.id, &failed.id, "failed").await;
    assert_eq!(completed.error.as_deref(), Some("测试 Provider 意外退出"));
    assert!(completed.finished_at.is_some());

    let interrupted = core.schedule_run_now(&schedule.id).await.unwrap();
    assert_eq!(interrupted.status, "running");
    core.shutdown().await;
    drop(core);

    let reopened = BraidCore::new(Store::open_in(dir.path()).await.unwrap()).await;
    reopened.recover_interrupted_tasks().await.unwrap();
    let recovered = wait_for_run(&reopened, &schedule.id, &interrupted.id, "failed").await;
    assert_eq!(recovered.task_id, interrupted.task_id);
    assert_eq!(recovered.error.as_deref(), Some("应用退出时任务尚未完成"));
    assert!(recovered.finished_at.unwrap() >= recovered.started_at);
    let schedule = reopened.schedule_list().await.unwrap().pop().unwrap();
    assert_eq!(schedule.last_run_status.as_deref(), Some("failed"));
    assert_eq!(schedule.last_task_id, interrupted.task_id);
    reopened.shutdown().await;
}
