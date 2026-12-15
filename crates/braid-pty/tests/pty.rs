//! Real local-shell acceptance tests for [`PtyManager`].
//!
//! These tests intentionally spawn the platform default shell through the
//! native PTY backend (ConPTY on Windows) and verify round-trip I/O, resize,
//! and zero leftover processes after every close path.

use std::sync::{Arc, Condvar, Mutex, Once};
use std::time::{Duration, Instant};

use braid_pty::PtyManager;

const WAIT: Duration = Duration::from_secs(15);
static SHELL_OVERRIDE: Once = Once::new();

/// Pin the integration tests to a predictable non-fancy platform shell.
///
/// On Windows, the task card explicitly accepts `powershell` *or* `cmd`;
/// `cmd.exe` avoids PSReadLine's terminal cursor-position queries, which a
/// headless test harness cannot answer. On Unix, `/bin/sh` avoids interactive
/// shell init scripts. Platform-shell resolution itself is covered by unit tests.
fn use_test_shell() {
    SHELL_OVERRIDE.call_once(|| {
        #[cfg(windows)]
        let shell = "cmd.exe";
        #[cfg(not(windows))]
        let shell = "/bin/sh";
        // SAFETY: all tests in this binary call this before spawning a shell,
        // and no other thread reads the variable during the write.
        unsafe {
            std::env::set_var("BRAID_TERMINAL_SHELL", shell);
        }
    });
}

struct OutputState {
    buffer: String,
    dsr_answered: usize,
    dsr_target: Option<(PtyManager, String)>,
}

#[derive(Clone)]
struct Output {
    inner: Arc<(Mutex<OutputState>, Condvar)>,
}

impl Default for Output {
    fn default() -> Self {
        Self {
            inner: Arc::new((
                Mutex::new(OutputState {
                    buffer: String::new(),
                    dsr_answered: 0,
                    dsr_target: None,
                }),
                Condvar::new(),
            )),
        }
    }
}

impl Output {
    fn callback(&self) -> Box<dyn Fn(String) + Send + Sync> {
        let output = self.clone();
        Box::new(move |text| output.push(&text))
    }

    /// Answers ConPTY Device Status Report (`ESC[6n`) queries with `ESC[1;1R`,
    /// mirroring what xterm.js does in the desktop UI. Headless Windows Server
    /// runners block ConPTY I/O until this initial cursor query is answered.
    fn attach_dsr(&self, manager: PtyManager, terminal_id: String) {
        let pending = {
            let (state_lock, _) = &*self.inner;
            let mut state = state_lock.lock().unwrap();
            state.dsr_target = Some((manager.clone(), terminal_id.clone()));
            let total = state.buffer.matches("\x1b[6n").count();
            let unanswered = total.saturating_sub(state.dsr_answered);
            state.dsr_answered = total;
            unanswered
        };
        for _ in 0..pending {
            let _ = manager.write(&terminal_id, "\x1b[1;1R");
        }
    }

    fn push(&self, text: &str) {
        let reply = {
            let (state_lock, ready) = &*self.inner;
            let mut state = state_lock.lock().unwrap();
            state.buffer.push_str(text);
            ready.notify_all();
            let total = state.buffer.matches("\x1b[6n").count();
            let unanswered = total.saturating_sub(state.dsr_answered);
            if unanswered > 0
                && let Some((manager, id)) = state.dsr_target.clone()
            {
                state.dsr_answered = total;
                Some((manager, id, unanswered))
            } else {
                None
            }
        };
        if let Some((manager, id, count)) = reply {
            for _ in 0..count {
                let _ = manager.write(&id, "\x1b[1;1R");
            }
        }
    }

    fn wait_for(&self, needle: &str) -> bool {
        self.wait_for_count(needle, 1)
    }

    fn wait_for_count(&self, needle: &str, count: usize) -> bool {
        let (state_lock, ready) = &*self.inner;
        let deadline = Instant::now() + WAIT;
        let mut state = state_lock.lock().unwrap();
        loop {
            if state.buffer.matches(needle).count() >= count {
                return true;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                eprintln!(
                    "Timed out waiting for {count}× {needle:?}; buffer so far:\n{}",
                    state.buffer
                );
                return false;
            }
            let (next, _) = ready.wait_timeout(state, remaining).unwrap();
            state = next;
        }
    }
}

fn wait_until(mut predicate: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + WAIT;
    while Instant::now() < deadline {
        if predicate() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    predicate()
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    let output = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .output();
    let Ok(output) = output else {
        return false;
    };
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .any(|line| line.trim_start().starts_with('"'))
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    std::process::Command::new("ps")
        .args(["-p", &pid.to_string()])
        .output()
        .is_ok_and(|output| output.status.success())
}

fn chinese_cwd() -> tempfile::TempDir {
    let directory = tempfile::tempdir().expect("tempdir");
    let cwd = directory.path().join("Braid 终端 目录");
    std::fs::create_dir_all(&cwd).expect("create chinese cwd");
    directory
}

#[test]
fn conpty_round_trip_supports_chinese_resize_and_close() {
    use_test_shell();
    let directory = chinese_cwd();
    let cwd = directory.path().join("Braid 终端 目录");
    let output = Output::default();
    let manager = PtyManager::new();

    let terminal = manager
        .open("task-中文", cwd, 80, 24, output.callback())
        .expect("open local shell");
    output.attach_dsr(manager.clone(), terminal.clone());

    #[cfg(windows)]
    {
        // Shorten the prompt first (avoids 80-col line wraps on arbitrary CI
        // %TEMP% lengths), then switch cmd.exe to UTF-8 (CP65001).
        manager
            .write(&terminal, "prompt $G\r\n")
            .expect("shorten cmd prompt");
        manager
            .write(&terminal, "chcp 65001 >nul & echo BRAID_UTF8_READY\r\n")
            .expect("switch cmd codepage to utf-8");
        assert!(
            output.wait_for_count("BRAID_UTF8_READY", 2),
            "cmd.exe should become ready in UTF-8 mode"
        );
    }

    manager
        .write(&terminal, "echo BRAID_PTY_中文_OK\r\n")
        .expect("write chinese command");
    assert!(
        output.wait_for_count("BRAID_PTY_中文_OK", 2),
        "shell output should contain the Chinese marker after execution"
    );

    manager.resize(&terminal, 120, 36).expect("resize pty");
    manager
        .write(&terminal, "echo BRAID_RESIZE_OK\r\n")
        .expect("write after resize");
    assert!(
        output.wait_for_count("BRAID_RESIZE_OK", 2),
        "shell should keep working after resize"
    );

    let pid = manager.process_id(&terminal).expect("pid");
    manager.close(&terminal).expect("close pty");
    assert_eq!(manager.session_count(), 0);
    assert!(
        wait_until(|| !process_alive(pid)),
        "shell process {pid} should be gone after close"
    );
    // Closing twice is an idempotent no-op.
    manager.close(&terminal).expect("close is idempotent");

    drop(directory);
}

#[test]
#[ignore = "real-machine check of the platform default shell (pwsh/powershell)"]
fn default_shell_supports_chinese_round_trip() {
    let directory = chinese_cwd();
    let cwd = directory.path().join("Braid 终端 目录");
    let output = Output::default();
    let manager = PtyManager::new();

    let terminal = manager
        .open("task-default", cwd, 100, 30, output.callback())
        .expect("open default shell");
    output.attach_dsr(manager.clone(), terminal.clone());
    manager
        .write(&terminal, "echo BRAID_DEFAULT_中文_OK\r\n")
        .expect("write chinese command");
    assert!(
        output.wait_for_count("BRAID_DEFAULT_中文_OK", 2),
        "default shell should echo and print the Chinese marker"
    );
    let pid = manager.process_id(&terminal).expect("pid");
    manager.close(&terminal).expect("close pty");
    assert!(wait_until(|| !process_alive(pid)));

    drop(directory);
}

#[test]
fn close_for_task_and_close_all_leave_zero_processes() {
    use_test_shell();
    let directory = chinese_cwd();
    let cwd = directory.path().join("Braid 终端 目录");
    let manager = PtyManager::new();

    let first = manager
        .open("task-a", cwd.clone(), 80, 24, Output::default().callback())
        .expect("open first shell");
    let second = manager
        .open("task-a", cwd.clone(), 100, 30, Output::default().callback())
        .expect("open second shell");
    let other = manager
        .open("task-b", cwd, 90, 28, Output::default().callback())
        .expect("open other shell");

    let first_pid = manager.process_id(&first).expect("first pid");
    let second_pid = manager.process_id(&second).expect("second pid");
    let other_pid = manager.process_id(&other).expect("other pid");
    assert_eq!(manager.session_count(), 3);

    assert_eq!(manager.close_for_task("task-a"), 2);
    assert_eq!(manager.session_count(), 1);
    assert!(
        wait_until(|| !process_alive(first_pid) && !process_alive(second_pid)),
        "both task-a shells should exit"
    );
    assert!(
        process_alive(other_pid),
        "task-b shell must not be touched by close_for_task"
    );

    assert_eq!(manager.close_all(), 1);
    assert_eq!(manager.session_count(), 0);
    assert!(
        wait_until(|| !process_alive(other_pid)),
        "remaining shell should exit after close_all"
    );

    drop(directory);
}

#[test]
fn naturally_exited_shell_is_removed_and_announces_exit() {
    use_test_shell();
    let directory = chinese_cwd();
    let cwd = directory.path().join("Braid 终端 目录");
    let output = Output::default();
    let manager = PtyManager::new();

    let terminal = manager
        .open("task-exit", cwd, 80, 24, output.callback())
        .expect("open shell");
    output.attach_dsr(manager.clone(), terminal.clone());
    #[cfg(windows)]
    assert!(
        output.wait_for(">"),
        "shell should print its initial prompt before exiting"
    );
    let pid = manager.process_id(&terminal).expect("pid");
    manager.write(&terminal, "exit\r\n").expect("send exit");

    assert!(
        wait_until(|| manager.session_count() == 0),
        "naturally exited shell should be removed from the manager"
    );
    assert!(
        output.wait_for("[进程已退出]"),
        "exit notice should be forwarded to the terminal"
    );
    assert!(
        wait_until(|| !process_alive(pid)),
        "shell process {pid} should be reaped"
    );

    drop(directory);
}
