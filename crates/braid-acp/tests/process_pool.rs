//! Tests for ADR-001 shared [`AcpProcessPool`]:
//! - 3 concurrent sessions with identical launch signature share 1 process with zero cross-talk
//! - Raw JSONL logs split cleanly per task without cross-contamination
//! - Different launch signatures (e.g. FullAuto vs Ask) spawn separate processes
//! - `ProcessMode::PerTask` spawns one process per session
//! - Closing the last session reclaims the process after `idle_timeout`
//! - Process crash broadcasts `TaskEvent::Error { recoverable: true }` to all 3 sessions
//! - Windows process-tree cleanup reclaims root, grandchild (MCP-like), and conhost processes

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use async_trait::async_trait;
use braid_acp::{AcpConnection, AcpFlavor, AcpLaunch, AcpPoolConfig, AcpProvider, ProcessMode};
use braid_core::error::Result;
use braid_core::provider::{EventSink, Provider, SessionSpec, SinkMessage};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, ModelInfo, ProviderCapabilities, ProviderId, ProviderInfo,
    ProviderStatus, TaskEvent,
};
use serde_json::Value;
use tokio::sync::mpsc;

struct PoolTestFlavor {
    id: String,
    base_args: Vec<String>,
}

impl PoolTestFlavor {
    fn new(id: &str, base_args: Vec<String>) -> Self {
        Self {
            id: id.to_string(),
            base_args,
        }
    }
}

#[async_trait]
impl AcpFlavor for PoolTestFlavor {
    fn id(&self) -> ProviderId {
        self.id.clone()
    }

    fn display_name(&self) -> &str {
        "Pool Test ACP"
    }

    fn launch(&self, spec: &SessionSpec) -> AcpLaunch {
        let mut args = self.base_args.clone();
        if spec.approval_policy == ApprovalPolicy::FullAuto {
            args.push("--tag".into());
            args.push("full-auto".into());
        }
        args.extend(spec.extra_args.clone());
        AcpLaunch {
            program: PathBuf::from(env!("CARGO_BIN_EXE_fake_agent")),
            args,
            env: spec.env.clone(),
        }
    }

    async fn probe(&self) -> ProviderInfo {
        ProviderInfo {
            id: self.id.clone(),
            display_name: "Pool Test ACP".into(),
            status: ProviderStatus::Ready,
            version: Some("0.1.0".into()),
            executable: Some(env!("CARGO_BIN_EXE_fake_agent").into()),
            capabilities: ProviderCapabilities {
                load_session: true,
                set_model: true,
                set_mode: true,
                images: false,
                slash_commands: true,
                plan: true,
                usage: false,
            },
            status_detail: None,
        }
    }

    async fn list_models(&self) -> Result<Vec<ModelInfo>> {
        Ok(vec![])
    }

    async fn configure_session(
        &self,
        _conn: &AcpConnection,
        _session_id: &str,
        _spec: &SessionSpec,
    ) -> Result<()> {
        Ok(())
    }
}

fn spec(dir: &Path, task_id: &str, policy: ApprovalPolicy) -> SessionSpec {
    SessionSpec {
        task_id: task_id.into(),
        cwd: dir.to_path_buf(),
        additional_dirs: Vec::new(),
        model: None,
        mode: None,
        effort: None,
        approval_policy: policy,
        extra_args: vec![],
        env: vec![],
        raw_log_path: dir.join("raw").join(format!("{task_id}.jsonl")),
    }
}

async fn drain_until(
    rx: &mut mpsc::UnboundedReceiver<SinkMessage>,
    timeout: Duration,
    mut stop: impl FnMut(&TaskEvent) -> bool,
) -> Vec<SinkMessage> {
    let mut out = Vec::new();
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let rem = deadline.saturating_duration_since(tokio::time::Instant::now());
        if rem.is_zero() {
            panic!("timed out waiting for event; got {} messages", out.len());
        }
        match tokio::time::timeout(rem, rx.recv()).await {
            Ok(Some(msg)) => {
                let matched = stop(&msg.event);
                out.push(msg);
                if matched {
                    return out;
                }
            }
            Ok(None) => panic!("channel closed prematurely"),
            Err(_) => panic!("timed out waiting for event; got {} messages", out.len()),
        }
    }
}

fn extract_pid_from_messages(msgs: &[SinkMessage]) -> u32 {
    for msg in msgs {
        if let TaskEvent::MessageDelta { text, .. } = &msg.event
            && let Some(rest) = text.split("pid=").nth(1)
        {
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(pid) = digits.parse::<u32>() {
                return pid;
            }
        }
    }
    panic!(
        "could not extract pid from messages: {:?}",
        msgs.iter().map(|m| &m.event).collect::<Vec<_>>()
    );
}

#[tokio::test]
async fn shared_pool_runs_three_parallel_sessions_on_one_process_and_splits_raw_logs() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::with_pool_config(
        PoolTestFlavor::new("pool-shared", vec![]),
        AcpPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_secs(30),
            request_timeout: Duration::from_secs(10),
            shutdown_grace: Duration::from_secs(2),
            process_log_dir: Some(dir.path().join("proc")),
        },
    );

    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let (tx3, mut rx3) = mpsc::unbounded_channel();

    let s1_spec = spec(dir.path(), "task-a", ApprovalPolicy::Ask);
    let s2_spec = spec(dir.path(), "task-b", ApprovalPolicy::Ask);
    let s3_spec = spec(dir.path(), "task-c", ApprovalPolicy::Ask);
    let log_a = s1_spec.raw_log_path.clone();
    let log_b = s2_spec.raw_log_path.clone();
    let log_c = s3_spec.raw_log_path.clone();

    // Start all 3 concurrently to verify singleflight spawning (1 process, 1 initialize).
    let (r1, r2, r3) = tokio::join!(
        provider.start(s1_spec, EventSink::new("task-a".into(), tx1)),
        provider.start(s2_spec, EventSink::new("task-b".into(), tx2)),
        provider.start(s3_spec, EventSink::new("task-c".into(), tx3)),
    );
    let (sess1, sess2, sess3) = (r1.unwrap(), r2.unwrap(), r3.unwrap());

    assert_eq!(provider.pool().active_process_count().await, 1);

    // Run parallel interleaved turns on all 3 sessions.
    sess1
        .prompt(
            "t1".into(),
            vec![ContentBlock::Text {
                text: "parallel:ALPHA".into(),
            }],
        )
        .await
        .unwrap();
    sess2
        .prompt(
            "t2".into(),
            vec![ContentBlock::Text {
                text: "parallel:BETA".into(),
            }],
        )
        .await
        .unwrap();
    sess3
        .prompt(
            "t3".into(),
            vec![ContentBlock::Text {
                text: "parallel:GAMMA".into(),
            }],
        )
        .await
        .unwrap();

    let (m1, m2, m3) = tokio::join!(
        drain_until(&mut rx1, Duration::from_secs(10), |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut rx2, Duration::from_secs(10), |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
        drain_until(&mut rx3, Duration::from_secs(10), |e| matches!(
            e,
            TaskEvent::TurnCompleted { .. }
        )),
    );

    let pid1 = extract_pid_from_messages(&m1);
    let pid2 = extract_pid_from_messages(&m2);
    let pid3 = extract_pid_from_messages(&m3);
    assert_eq!(pid1, pid2);
    assert_eq!(pid2, pid3);

    // Verify strict session isolation (zero cross-talk).
    let concat = |msgs: &[SinkMessage]| -> String {
        msgs.iter()
            .filter_map(|m| match &m.event {
                TaskEvent::MessageDelta { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect()
    };
    let text1 = concat(&m1);
    let text2 = concat(&m2);
    let text3 = concat(&m3);
    assert!(text1.contains("ALPHA:1") && text1.contains("ALPHA:5"));
    assert!(!text1.contains("BETA") && !text1.contains("GAMMA"));
    assert!(text2.contains("BETA:1") && text2.contains("BETA:5"));
    assert!(!text2.contains("ALPHA") && !text2.contains("GAMMA"));
    assert!(text3.contains("GAMMA:1") && text3.contains("GAMMA:5"));
    assert!(!text3.contains("ALPHA") && !text3.contains("BETA"));

    let sid1 = sess1.provider_session_id().to_string();
    let sid2 = sess2.provider_session_id().to_string();
    let sid3 = sess3.provider_session_id().to_string();

    sess1.shutdown().await.unwrap();
    sess2.shutdown().await.unwrap();
    sess3.shutdown().await.unwrap();
    provider.shutdown_pool().await;

    // Verify process log recorded exactly 1 initialize request (cached for all 3 sessions).
    let proc_files: Vec<_> = fs::read_dir(dir.path().join("proc"))
        .unwrap()
        .map(|e| e.unwrap().path())
        .collect();
    assert_eq!(proc_files.len(), 1);
    let proc_records: Vec<Value> = fs::read_to_string(&proc_files[0])
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    let init_reqs = proc_records
        .iter()
        .filter(|v| v["dir"] == "out" && v["msg"]["method"] == "initialize")
        .count();
    assert_eq!(
        init_reqs, 1,
        "initialize must only run once per pooled process"
    );

    // Verify per-task raw JSONL logs are cleanly separated by sessionId.
    for (path, expected_sid, forbidden_sids) in [
        (&log_a, &sid1, [&sid2, &sid3]),
        (&log_b, &sid2, [&sid1, &sid3]),
        (&log_c, &sid3, [&sid1, &sid2]),
    ] {
        let content = fs::read_to_string(path).expect("task raw log exists");
        let lines: Vec<Value> = content
            .lines()
            .map(|l| serde_json::from_str(l).expect("valid jsonl line"))
            .collect();
        assert!(!lines.is_empty());
        assert!(
            content.contains(expected_sid),
            "log {} missing own sessionId {}",
            path.display(),
            expected_sid
        );
        for other in forbidden_sids {
            assert!(
                !content.contains(other.as_str()),
                "log {} contaminated with sibling sessionId {}",
                path.display(),
                other
            );
        }
    }
}

#[tokio::test]
async fn different_launch_signatures_and_per_task_mode_isolate_processes() {
    let dir = tempfile::tempdir().unwrap();

    // 1. Shared mode: Ask vs FullAuto have different launch signatures -> 2 processes.
    let provider = AcpProvider::new(PoolTestFlavor::new("pool-sig", vec![]));
    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let (tx2, mut rx2) = mpsc::unbounded_channel();

    let s_ask = provider
        .start(
            spec(dir.path(), "ask-1", ApprovalPolicy::Ask),
            EventSink::new("ask-1".into(), tx1),
        )
        .await
        .unwrap();
    let s_full = provider
        .start(
            spec(dir.path(), "full-1", ApprovalPolicy::FullAuto),
            EventSink::new("full-1".into(), tx2),
        )
        .await
        .unwrap();

    assert_eq!(provider.pool().active_process_count().await, 2);

    s_ask
        .prompt(
            "t1".into(),
            vec![ContentBlock::Text {
                text: "parallel:ASK".into(),
            }],
        )
        .await
        .unwrap();
    s_full
        .prompt(
            "t2".into(),
            vec![ContentBlock::Text {
                text: "parallel:FULL".into(),
            }],
        )
        .await
        .unwrap();
    let m1 = drain_until(&mut rx1, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    let m2 = drain_until(&mut rx2, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    assert_ne!(
        extract_pid_from_messages(&m1),
        extract_pid_from_messages(&m2),
        "different launch signatures must run in separate processes"
    );

    s_ask.shutdown().await.unwrap();
    s_full.shutdown().await.unwrap();
    provider.shutdown_pool().await;

    // 2. PerTask mode: 3 identical specs spawn 3 separate processes.
    let per_task = AcpProvider::with_pool_config(
        PoolTestFlavor::new("pool-pertask", vec![]),
        AcpPoolConfig {
            process_mode: ProcessMode::PerTask,
            idle_timeout: Duration::from_secs(30),
            ..Default::default()
        },
    );
    let mut pids = HashSet::new();
    let mut sessions = Vec::new();
    for idx in 0..3 {
        let task_id = format!("pt-{idx}");
        let (tx, mut rx) = mpsc::unbounded_channel();
        let sess = per_task
            .start(
                spec(dir.path(), &task_id, ApprovalPolicy::Ask),
                EventSink::new(task_id.clone(), tx),
            )
            .await
            .unwrap();
        sess.prompt(
            format!("turn-{idx}"),
            vec![ContentBlock::Text {
                text: format!("parallel:PT{idx}"),
            }],
        )
        .await
        .unwrap();
        let msgs = drain_until(&mut rx, Duration::from_secs(10), |e| {
            matches!(e, TaskEvent::TurnCompleted { .. })
        })
        .await;
        pids.insert(extract_pid_from_messages(&msgs));
        sessions.push(sess);
    }
    assert_eq!(per_task.pool().active_process_count().await, 3);
    assert_eq!(
        pids.len(),
        3,
        "PerTask mode must isolate each session into its own PID"
    );

    for sess in sessions {
        sess.shutdown().await.unwrap();
    }
    per_task.shutdown_pool().await;
}

#[tokio::test]
async fn idle_process_exits_after_last_session_closes_and_reclaims_process_tree() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::with_pool_config(
        PoolTestFlavor::new("pool-idle", vec!["--spawn-grandchild".into()]),
        AcpPoolConfig {
            process_mode: ProcessMode::Shared,
            idle_timeout: Duration::from_millis(300),
            request_timeout: Duration::from_secs(10),
            shutdown_grace: Duration::from_secs(2),
            process_log_dir: Some(dir.path().join("proc-idle")),
        },
    );

    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let (tx2, _rx2) = mpsc::unbounded_channel();

    let s1 = provider
        .start(
            spec(dir.path(), "idle-1", ApprovalPolicy::Ask),
            EventSink::new("idle-1".into(), tx1),
        )
        .await
        .unwrap();
    let s2 = provider
        .start(
            spec(dir.path(), "idle-2", ApprovalPolicy::Ask),
            EventSink::new("idle-2".into(), tx2),
        )
        .await
        .unwrap();

    // Run one turn to capture root PID.
    s1.prompt(
        "t1".into(),
        vec![ContentBlock::Text {
            text: "parallel:IDLE".into(),
        }],
    )
    .await
    .unwrap();
    let msgs = drain_until(&mut rx1, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;
    let root_pid = extract_pid_from_messages(&msgs);

    // Extract grandchild PID from the cached process log (`initialize` response `_meta.grandchildPid`).
    // `RawLogRouter` writes asynchronously on a blocking worker, so poll briefly until the
    // directory and flushed `initialize` response appear on disk.
    let proc_dir = dir.path().join("proc-idle");
    let grandchild_pid: u32 = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(entries) = fs::read_dir(&proc_dir) {
                for entry in entries.flatten() {
                    if let Ok(proc_text) = fs::read_to_string(entry.path())
                        && let Some(pid) = proc_text
                            .lines()
                            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                            .find_map(|v| {
                                v.pointer("/msg/result/_meta/grandchildPid")
                                    .and_then(Value::as_u64)
                            })
                    {
                        return pid as u32;
                    }
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("grandchildPid recorded in initialize response");

    // On Windows, capture the entire process tree (root, grandchild sleeper, conhost) before
    // idle reclaim so we can assert every single PID in the tree is gone afterward.
    // Filter descendants by `CreationDate >= parent.CreationDate` and record each process's
    // creation timestamp so Windows PID reuse (e.g. a grandchild inheriting an exited
    // `smss.exe` PID whose boot-time children still reference that `ParentProcessId`) never
    // pulls unrelated system processes into the snapshot or confuses liveness checks.
    #[cfg(windows)]
    let before_tree: Vec<(u32, String, i64)> = {
        let script = format!(
            "$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CreationDate; \
             $byId = @{{}}; $byP = @{{}}; \
             foreach ($p in $all) {{ \
               $pidInt = [int]$p.ProcessId; $byId[$pidInt] = $p; \
               $k = [int]$p.ParentProcessId; if (-not $byP.ContainsKey($k)) {{ $byP[$k] = @() }}; $byP[$k] += $p \
             }}; \
             $q = [System.Collections.Generic.Queue[int]]::new(); $q.Enqueue({root_pid}); $seen = @{{}}; $out = @(); \
             while ($q.Count -gt 0) {{ \
               $cur = $q.Dequeue(); if ($seen.ContainsKey($cur)) {{ continue }}; $seen[$cur] = $true; \
               $proc = $byId[$cur]; \
               if ($null -eq $proc -or $null -eq $proc.CreationDate) {{ continue }}; \
               $ticks = $proc.CreationDate.ToUniversalTime().Ticks; \
               $out += \"$($proc.ProcessId)|$($proc.Name)|$ticks\"; \
               if ($byP.ContainsKey($cur)) {{ \
                 foreach ($c in $byP[$cur]) {{ \
                   if ([int]$c.ProcessId -ne $cur -and $null -ne $c.CreationDate -and $c.CreationDate.ToUniversalTime().Ticks -ge $ticks) {{ \
                     $q.Enqueue([int]$c.ProcessId) \
                   }} \
                 }} \
               }} \
             }}; \
             $out -join \"`n\""
        );
        let out = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-Command", &script])
            .output()
            .expect("powershell tree query");
        String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| {
                let mut parts = line.trim().splitn(3, '|');
                let pid = parts.next()?.parse::<u32>().ok()?;
                let name = parts.next()?.to_string();
                let ticks = parts.next()?.parse::<i64>().ok()?;
                Some((pid, name, ticks))
            })
            .collect()
    };

    // Closing only 1 of 2 sessions must keep the process alive past idle_timeout.
    s1.shutdown().await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(provider.pool().active_process_count().await, 1);

    // Closing the last session triggers idle reclaim after 300ms.
    s2.shutdown().await.unwrap();
    let mut reclaimed = false;
    for _ in 0..30 {
        if provider.pool().active_process_count().await == 0 {
            reclaimed = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert!(
        reclaimed,
        "idle process was not reclaimed after last session closed"
    );

    // On Windows, verify root fake_agent, its MCP-like sleeper grandchild, and any conhost exited.
    #[cfg(windows)]
    {
        use std::collections::HashMap;

        let snapshot_live = || -> HashMap<u32, i64> {
            let out = std::process::Command::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-Command",
                    "Get-CimInstance Win32_Process | Where-Object { $null -ne $_.CreationDate } | ForEach-Object { \"$($_.ProcessId)|$($_.CreationDate.ToUniversalTime().Ticks)\" }",
                ])
                .output()
                .expect("powershell");
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter_map(|line| {
                    let (pid_str, ticks_str) = line.trim().split_once('|')?;
                    Some((pid_str.parse::<u32>().ok()?, ticks_str.parse::<i64>().ok()?))
                })
                .collect()
        };
        let is_same_alive = |live: &HashMap<u32, i64>, pid: u32, expected: Option<i64>| -> bool {
            match live.get(&pid) {
                Some(&actual) => expected.is_none_or(|ticks| actual == ticks),
                None => false,
            }
        };

        let root_ticks = before_tree
            .iter()
            .find(|(pid, _, _)| *pid == root_pid)
            .map(|(_, _, ticks)| *ticks);
        let grandchild_ticks = before_tree
            .iter()
            .find(|(pid, _, _)| *pid == grandchild_pid)
            .map(|(_, _, ticks)| *ticks);

        let mut tree_clean = false;
        let mut last_live = HashMap::new();
        for _ in 0..20 {
            let live = snapshot_live();
            let survivors: Vec<_> = before_tree
                .iter()
                .filter(|(pid, _, ticks)| is_same_alive(&live, *pid, Some(*ticks)))
                .cloned()
                .collect();
            if survivors.is_empty()
                && !is_same_alive(&live, root_pid, root_ticks)
                && !is_same_alive(&live, grandchild_pid, grandchild_ticks)
            {
                tree_clean = true;
                break;
            }
            last_live = live;
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        assert!(
            tree_clean,
            "lingering processes after idle reclaim: before_tree={before_tree:?}, root={root_pid} alive={}, grandchild={grandchild_pid} alive={}",
            is_same_alive(&last_live, root_pid, root_ticks),
            is_same_alive(&last_live, grandchild_pid, grandchild_ticks)
        );
    }
    let _ = (root_pid, grandchild_pid);
}

#[tokio::test]
async fn crash_broadcasts_recoverable_error_to_all_three_sessions_on_shared_process() {
    let dir = tempfile::tempdir().unwrap();
    let provider = AcpProvider::new(PoolTestFlavor::new("pool-crash", vec![]));

    let (tx1, mut rx1) = mpsc::unbounded_channel();
    let (tx2, mut rx2) = mpsc::unbounded_channel();
    let (tx3, mut rx3) = mpsc::unbounded_channel();

    let s1 = provider
        .start(
            spec(dir.path(), "c1", ApprovalPolicy::Ask),
            EventSink::new("c1".into(), tx1),
        )
        .await
        .unwrap();
    let _s2 = provider
        .start(
            spec(dir.path(), "c2", ApprovalPolicy::Ask),
            EventSink::new("c2".into(), tx2),
        )
        .await
        .unwrap();
    let _s3 = provider
        .start(
            spec(dir.path(), "c3", ApprovalPolicy::Ask),
            EventSink::new("c3".into(), tx3),
        )
        .await
        .unwrap();

    assert_eq!(provider.pool().active_process_count().await, 1);

    // Trigger crash via session 1; sessions 1, 2, and 3 MUST all receive Error { recoverable: true }.
    s1.prompt(
        "crash-turn".into(),
        vec![ContentBlock::Text {
            text: "crash_now".into(),
        }],
    )
    .await
    .unwrap();

    let (e1, e2, e3) = tokio::join!(
        drain_until(&mut rx1, Duration::from_secs(10), |e| matches!(
            e,
            TaskEvent::Error {
                recoverable: true,
                ..
            }
        )),
        drain_until(&mut rx2, Duration::from_secs(10), |e| matches!(
            e,
            TaskEvent::Error {
                recoverable: true,
                ..
            }
        )),
        drain_until(&mut rx3, Duration::from_secs(10), |e| matches!(
            e,
            TaskEvent::Error {
                recoverable: true,
                ..
            }
        )),
    );
    assert!(!e1.is_empty() && !e2.is_empty() && !e3.is_empty());

    // Pool evicted the crashed process, so starting a fresh session succeeds on a new process.
    let (tx_new, mut rx_new) = mpsc::unbounded_channel();
    let recovered = provider
        .start(
            spec(dir.path(), "c-recovered", ApprovalPolicy::Ask),
            EventSink::new("c-recovered".into(), tx_new),
        )
        .await
        .unwrap();
    recovered
        .prompt(
            "t-ok".into(),
            vec![ContentBlock::Text {
                text: "basic".into(),
            }],
        )
        .await
        .unwrap();
    let _ = drain_until(&mut rx_new, Duration::from_secs(10), |e| {
        matches!(e, TaskEvent::TurnCompleted { .. })
    })
    .await;

    recovered.shutdown().await.unwrap();
    provider.shutdown_pool().await;
}
