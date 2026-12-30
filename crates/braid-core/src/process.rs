//! Managed agent child process spawning and process-tree cleanup.
//!
//! On Windows, child processes are launched with `CREATE_NO_WINDOW` and attached
//! to a Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. On
//! Unix, child processes start in their own process group (`process_group(0)`)
//! and signal `-pgid` on termination or drop. When an [`AgentProcess`] (and all
//! clones of its [`ProcessTreeHandle`]) is dropped or terminated, or if Braid
//! exits unexpectedly on Windows, the entire process tree (including
//! `conhost.exe` and spawned MCP/worker subprocesses) is terminated.

use std::collections::VecDeque;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::Arc;
use std::time::Duration;

use parking_lot::Mutex;
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::task::JoinHandle;
use tracing::{debug, warn};

use crate::error::{BraidError, Result};

const MAX_STDERR_LINES: usize = 64;

/// Configuration for spawning an external agent process.
#[derive(Debug, Clone)]
pub struct SpawnOptions {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
}

impl SpawnOptions {
    /// Creates spawn options with the required program, arguments, working directory, and env.
    pub fn new(
        program: impl Into<PathBuf>,
        args: Vec<String>,
        cwd: impl Into<PathBuf>,
        env: Vec<(String, String)>,
    ) -> Self {
        Self {
            program: program.into(),
            args,
            cwd: cwd.into(),
            env,
            env_remove: Vec::new(),
        }
    }

    /// Removes the listed environment variables from the child's inherited environment.
    pub fn with_env_remove(mut self, env_remove: Vec<String>) -> Self {
        self.env_remove = env_remove;
        self
    }
}

/// Shared collector for recent stderr lines emitted by an agent process.
#[derive(Clone, Default)]
pub struct StderrBuffer {
    lines: Arc<Mutex<VecDeque<String>>>,
}

impl StderrBuffer {
    fn push(&self, line: String) {
        let mut guard = self.lines.lock();
        if guard.len() >= MAX_STDERR_LINES {
            guard.pop_front();
        }
        guard.push_back(line);
    }

    /// Returns a snapshot of the most recent stderr lines (up to 64).
    pub fn snapshot(&self) -> Vec<String> {
        self.lines.lock().iter().cloned().collect()
    }
}

/// Clonable handle that owns the OS process-tree containment primitive.
///
/// Calling [`Self::terminate`] kills the entire process tree immediately.
/// Dropping the last clone also terminates the tree on Windows via
/// `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and on Unix via `SIGKILL` to `-pgid`.
#[derive(Clone)]
pub struct ProcessTreeHandle {
    inner: Arc<ProcessTreeInner>,
}

struct ProcessTreeInner {
    pid: Option<u32>,
    #[cfg(windows)]
    job: Mutex<Option<win_job::JobObject>>,
    #[cfg(unix)]
    terminated: std::sync::atomic::AtomicBool,
}

#[cfg(unix)]
fn kill_unix_process_group(pid: u32) {
    // `--` is mandatory on Linux util-linux `kill` so the negative `-<pgid>`
    // argument is not parsed as an option flag.
    let _ = std::process::Command::new("kill")
        .args(["-s", "KILL", "--", &format!("-{pid}")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(unix)]
impl Drop for ProcessTreeInner {
    fn drop(&mut self) {
        if !self
            .terminated
            .swap(true, std::sync::atomic::Ordering::AcqRel)
            && let Some(pid) = self.pid
        {
            kill_unix_process_group(pid);
        }
    }
}

impl ProcessTreeHandle {
    /// Returns the root child process ID, if available.
    pub fn pid(&self) -> Option<u32> {
        self.inner.pid
    }

    /// Terminates the entire process tree immediately.
    pub fn terminate(&self) -> io::Result<()> {
        #[cfg(windows)]
        {
            let mut guard = self.inner.job.lock();
            if let Some(job) = guard.take() {
                // TerminateJobObject kills all processes currently in the job;
                // dropping `job` immediately closes the handle as well.
                let res = job.terminate(1);
                drop(job);
                return res;
            }
            Ok(())
        }
        #[cfg(unix)]
        {
            if !self
                .inner
                .terminated
                .swap(true, std::sync::atomic::Ordering::AcqRel)
                && let Some(pid) = self.inner.pid
            {
                kill_unix_process_group(pid);
            }
            Ok(())
        }
        #[cfg(not(any(windows, unix)))]
        {
            Ok(())
        }
    }
}

/// Decomposed pieces of a spawned [`AgentProcess`].
///
/// `tree` is declared before `child` so that dropping the struct terminates the
/// process group before `child` can be reaped and its PID recycled.
pub struct AgentProcessParts {
    pub pid: Option<u32>,
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub tree: ProcessTreeHandle,
    pub child: Child,
    pub stderr: StderrBuffer,
    pub stderr_task: Option<JoinHandle<()>>,
}

/// A running agent child process with piped stdio, stderr tracing, and tree cleanup.
///
/// `tree` is declared before `child` so implicit drop kills the process group
/// before `child` is reaped.
pub struct AgentProcess {
    pid: Option<u32>,
    stdin: Option<ChildStdin>,
    stdout: Option<ChildStdout>,
    tree: ProcessTreeHandle,
    child: Child,
    stderr: StderrBuffer,
    stderr_task: Option<JoinHandle<()>>,
}

impl AgentProcess {
    /// Returns the OS process ID of the spawned root child process.
    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// Takes ownership of the child's stdin pipe.
    pub fn take_stdin(&mut self) -> Option<ChildStdin> {
        self.stdin.take()
    }

    /// Takes ownership of the child's stdout pipe.
    pub fn take_stdout(&mut self) -> Option<ChildStdout> {
        self.stdout.take()
    }

    /// Returns a clonable handle to the process tree for termination outside `&mut self`.
    pub fn tree_handle(&self) -> ProcessTreeHandle {
        self.tree.clone()
    }

    /// Returns a clonable reader for recent stderr lines.
    pub fn stderr_buffer(&self) -> StderrBuffer {
        self.stderr.clone()
    }

    /// Returns the most recent lines logged on stderr.
    pub fn recent_stderr(&self) -> Vec<String> {
        self.stderr.snapshot()
    }

    /// Splits the process into its constituent pipes, child handle, and tree guard.
    pub fn into_parts(self) -> AgentProcessParts {
        AgentProcessParts {
            pid: self.pid,
            stdin: self.stdin,
            stdout: self.stdout,
            child: self.child,
            tree: self.tree,
            stderr: self.stderr,
            stderr_task: self.stderr_task,
        }
    }

    /// Checks whether the root process has exited without blocking.
    pub fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        self.child.try_wait()
    }

    /// Waits for the root process to exit.
    pub async fn wait(&mut self) -> io::Result<ExitStatus> {
        self.child.wait().await
    }

    /// Attempts a graceful shutdown (closing stdin and waiting up to `grace`),
    /// then forcibly terminates the entire process tree if still running.
    pub async fn shutdown(&mut self, grace: Duration) -> io::Result<Option<ExitStatus>> {
        // Closing stdin signals well-behaved stdio agents to exit cleanly.
        let _ = self.stdin.take();

        let status = match tokio::time::timeout(grace, self.child.wait()).await {
            Ok(Ok(status)) => Some(status),
            Ok(Err(err)) => return Err(err),
            Err(_) => {
                self.kill_tree().await?;
                self.child.try_wait()?
            }
        };

        // Ensure any lingering descendants (e.g. MCP servers) are also terminated.
        if let Err(err) = self.tree.terminate() {
            warn!(pid = ?self.pid, error = %err, "Failed to terminate process tree after exit");
        }
        if let Some(task) = self.stderr_task.take() {
            let _ = tokio::time::timeout(Duration::from_millis(200), task).await;
        }
        Ok(status)
    }

    /// Immediately terminates the entire process tree and reaps the root child.
    pub async fn kill_tree(&mut self) -> io::Result<()> {
        let _ = self.stdin.take();
        let tree_res = self.tree.terminate();
        let _ = self.child.kill().await;
        let _ = tokio::time::timeout(Duration::from_secs(2), self.child.wait()).await;
        if let Some(task) = self.stderr_task.take() {
            let _ = tokio::time::timeout(Duration::from_millis(200), task).await;
        }
        tree_res
    }
}

/// Spawns an agent process with piped stdio, no console window on Windows,
/// Windows Job Object tree containment, and background stderr tracing.
pub fn spawn_agent(
    cmd: impl AsRef<Path>,
    args: &[String],
    cwd: impl AsRef<Path>,
    env: &[(String, String)],
) -> Result<AgentProcess> {
    let options = SpawnOptions::new(
        cmd.as_ref().to_path_buf(),
        args.to_vec(),
        cwd.as_ref().to_path_buf(),
        env.to_vec(),
    );
    spawn_agent_with_options(&options)
}

/// Spawns an agent process using extended [`SpawnOptions`] (such as `env_remove`).
pub fn spawn_agent_with_options(options: &SpawnOptions) -> Result<AgentProcess> {
    let mut command = Command::new(&options.program);
    command
        .args(&options.args)
        .current_dir(&options.cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    for key in &options.env_remove {
        command.env_remove(key);
    }
    for (key, value) in &options.env {
        command.env(key, value);
    }

    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    #[cfg(unix)]
    {
        // Put the child in its own process group so tree termination signals all descendants.
        command.process_group(0);
    }

    let mut child = command.spawn().map_err(|err| {
        let code = if err.kind() == io::ErrorKind::NotFound {
            BraidError::PROVIDER_UNAVAILABLE
        } else {
            BraidError::INTERNAL
        };
        BraidError::new(
            code,
            format!(
                "Failed to spawn agent process `{}` in `{}`: {err}",
                options.program.display(),
                options.cwd.display()
            ),
        )
    })?;

    let pid = child.id();

    #[cfg(windows)]
    let job = {
        let job = win_job::JobObject::create_kill_on_close().map_err(|err| {
            let _ = child.start_kill();
            BraidError::new(
                BraidError::INTERNAL,
                format!("Failed to create Windows Job Object for agent process: {err}"),
            )
        })?;
        if let Some(raw_handle) = child.raw_handle()
            && let Err(err) = job.assign_process(raw_handle)
        {
            // If the process already exited before assignment, assign_process may fail with
            // ERROR_ACCESS_DENIED; check try_wait before treating it as fatal.
            match child.try_wait() {
                Ok(Some(_)) => {
                    debug!(pid = ?pid, "Agent exited before Job Object assignment completed");
                }
                _ => {
                    let _ = child.start_kill();
                    return Err(BraidError::new(
                        BraidError::INTERNAL,
                        format!(
                            "Failed to assign agent process (pid={pid:?}) to Windows Job Object: {err}"
                        ),
                    ));
                }
            }
        }
        job
    };

    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let stderr = StderrBuffer::default();
    let program_label = options
        .program
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| options.program.display().to_string());
    let stderr_task =
        stderr_pipe.map(|pipe| spawn_stderr_reader(pipe, pid, program_label, stderr.clone()));

    let tree = ProcessTreeHandle {
        inner: Arc::new(ProcessTreeInner {
            pid,
            #[cfg(windows)]
            job: Mutex::new(Some(job)),
            #[cfg(unix)]
            terminated: std::sync::atomic::AtomicBool::new(false),
        }),
    };

    Ok(AgentProcess {
        pid,
        stdin,
        stdout,
        child,
        tree,
        stderr,
        stderr_task,
    })
}

fn spawn_stderr_reader(
    stderr: ChildStderr,
    pid: Option<u32>,
    program: String,
    buffer: StderrBuffer,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = BufReader::new(stderr);
        let mut raw = Vec::new();
        loop {
            raw.clear();
            match reader.read_until(b'\n', &mut raw).await {
                Ok(0) => break,
                Ok(_) => {
                    while matches!(raw.last(), Some(b'\n' | b'\r')) {
                        raw.pop();
                    }
                    let line = String::from_utf8_lossy(&raw).into_owned();
                    debug!(
                        target: "braid_core::agent_stderr",
                        pid = ?pid,
                        program = %program,
                        "{line}"
                    );
                    buffer.push(line);
                }
                Err(err) => {
                    warn!(
                        target: "braid_core::agent_stderr",
                        pid = ?pid,
                        program = %program,
                        error = %err,
                        "Error reading agent stderr"
                    );
                    break;
                }
            }
        }
    })
}

#[cfg(windows)]
mod win_job {
    use std::io;
    use std::mem::size_of;
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE};
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
        SetInformationJobObject, TerminateJobObject,
    };

    /// RAII wrapper around a Windows Job Object handle.
    pub(super) struct JobObject {
        handle: HANDLE,
    }

    // SAFETY: Windows Job Object kernel handles are thread-safe OS objects and can
    // be passed across threads and closed or terminated from any thread.
    unsafe impl Send for JobObject {}
    unsafe impl Sync for JobObject {}

    impl JobObject {
        pub(super) fn create_kill_on_close() -> io::Result<Self> {
            // SAFETY: Calling Win32 CreateJobObjectW with null security attributes and anonymous name.
            let handle = unsafe { CreateJobObjectW(null(), null()) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }

            let job = Self { handle };
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;

            // SAFETY: `info` is properly initialized and sized for JobObjectExtendedLimitInformation.
            let ok = unsafe {
                SetInformationJobObject(
                    job.handle,
                    JobObjectExtendedLimitInformation,
                    (&raw const info).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }

            Ok(job)
        }

        pub(super) fn assign_process(
            &self,
            process_handle: *mut std::ffi::c_void,
        ) -> io::Result<()> {
            // SAFETY: `self.handle` is a valid Job Object and `process_handle` is a valid process handle.
            let ok = unsafe { AssignProcessToJobObject(self.handle, process_handle as HANDLE) };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }

        pub(super) fn terminate(&self, exit_code: u32) -> io::Result<()> {
            if self.handle.is_null() {
                return Ok(());
            }
            // SAFETY: `self.handle` is a valid Job Object handle.
            let ok = unsafe { TerminateJobObject(self.handle, exit_code) };
            if ok == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        }
    }

    impl Drop for JobObject {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                // SAFETY: `self.handle` is owned exclusively by this wrapper.
                unsafe {
                    CloseHandle(self.handle);
                }
                self.handle = null_mut();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(any(windows, unix))]
    use tokio::io::{AsyncBufReadExt, BufReader};

    #[tokio::test]
    async fn spawn_agent_reports_provider_unavailable_for_missing_binary() {
        let dir = tempfile::tempdir().unwrap();
        let err = spawn_agent(
            "definitely-not-a-real-braid-agent-xyz",
            &[],
            dir.path(),
            &[],
        )
        .err()
        .expect("missing executable should fail");
        assert_eq!(err.code, BraidError::PROVIDER_UNAVAILABLE);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_job_object_kills_entire_process_tree_including_grandchild_and_conhost() {
        use std::process::Command as StdCommand;

        fn is_pid_alive(pid: u32) -> bool {
            let output = StdCommand::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-Command",
                    &format!(
                        "if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{ 'ALIVE' }} else {{ 'DEAD' }}"
                    ),
                ])
                .output()
                .expect("powershell query");
            String::from_utf8_lossy(&output.stdout).trim() == "ALIVE"
        }

        fn descendant_pids(root_pid: u32) -> Vec<(u32, String)> {
            // Compare CreationDate against the parent so an exited system process whose PID
            // was later reused for our test child (e.g. smss.exe -> csrss.exe/winlogon.exe)
            // is never misclassified as a descendant.
            let script = format!(
                "$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CreationDate; \
                 $byP = @{{}}; \
                 foreach ($p in $all) {{ $k = [int]$p.ParentProcessId; if (-not $byP.ContainsKey($k)) {{ $byP[$k] = @() }}; $byP[$k] += $p }}; \
                 $q = [System.Collections.Generic.Queue[int]]::new(); $q.Enqueue({root_pid}); $seen = @{{}}; $out = @(); \
                 while ($q.Count -gt 0) {{ \
                   $cur = $q.Dequeue(); if ($seen.ContainsKey($cur)) {{ continue }}; $seen[$cur] = $true; \
                   $proc = $all | Where-Object {{ $_.ProcessId -eq $cur }} | Select-Object -First 1; \
                   if ($null -eq $proc) {{ continue }}; \
                   $out += \"$($proc.ProcessId)|$($proc.Name)\"; \
                   if ($byP.ContainsKey($cur)) {{ foreach ($c in $byP[$cur]) {{ if ($null -eq $proc.CreationDate -or ($null -ne $c.CreationDate -and $c.CreationDate -ge $proc.CreationDate)) {{ $q.Enqueue([int]$c.ProcessId) }} }} }} \
                 }}; \
                 $out -join \"`n\""
            );
            let output = StdCommand::new("powershell.exe")
                .args(["-NoProfile", "-Command", &script])
                .output()
                .expect("powershell tree query");
            String::from_utf8_lossy(&output.stdout)
                .lines()
                .filter_map(|line| {
                    let (pid_str, name) = line.trim().split_once('|')?;
                    Some((pid_str.parse::<u32>().ok()?, name.to_string()))
                })
                .collect()
        }

        let dir = tempfile::tempdir().unwrap();
        // Launch a PowerShell child that spawns a long-lived grandchild sleeper (simulating an MCP server),
        // emits a line to stderr, prints the grandchild PID on stdout, and waits forever.
        let ps_script = r#"
$child = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 120' -WindowStyle Hidden -PassThru
[Console]::Error.WriteLine('stderr-probe-line')
[Console]::Out.WriteLine("GRANDCHILD=$($child.Id)")
[Console]::Out.Flush()
Start-Sleep -Seconds 120
"#;
        let args = vec![
            "-NoProfile".to_string(),
            "-Command".to_string(),
            ps_script.to_string(),
        ];

        let mut proc = spawn_agent("powershell.exe", &args, dir.path(), &[]).unwrap();
        let root_pid = proc.pid().expect("child pid");
        let stdout = proc.take_stdout().expect("stdout");
        let mut lines = BufReader::new(stdout).lines();

        let first = tokio::time::timeout(Duration::from_secs(15), lines.next_line())
            .await
            .expect("grandchild pid line within timeout")
            .expect("read stdout")
            .expect("stdout line");
        let grandchild_pid: u32 = first
            .trim()
            .strip_prefix("GRANDCHILD=")
            .expect("GRANDCHILD prefix")
            .parse()
            .expect("numeric grandchild pid");

        assert!(is_pid_alive(root_pid), "root process should be alive");
        assert!(
            is_pid_alive(grandchild_pid),
            "grandchild process should be alive"
        );

        let before_tree = descendant_pids(root_pid);
        assert!(
            before_tree.iter().any(|(pid, _)| *pid == grandchild_pid),
            "expected grandchild in tree, saw: {before_tree:?}"
        );

        // Give stderr reader a brief moment to capture the stderr line.
        tokio::time::sleep(Duration::from_millis(150)).await;
        assert!(
            proc.recent_stderr()
                .iter()
                .any(|l| l.contains("stderr-probe-line")),
            "expected stderr capture, got {:?}",
            proc.recent_stderr()
        );

        // Drop / kill the process tree and confirm root, grandchild, and any conhost are gone.
        proc.kill_tree().await.unwrap();
        drop(lines);
        drop(proc);

        // Wait briefly for OS process table cleanup (especially conhost teardown).
        let mut all_gone = false;
        for _ in 0..20 {
            let remaining: Vec<_> = before_tree
                .iter()
                .filter(|(pid, _)| is_pid_alive(*pid))
                .cloned()
                .collect();
            if remaining.is_empty() && !is_pid_alive(root_pid) && !is_pid_alive(grandchild_pid) {
                all_gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        assert!(
            all_gone,
            "some processes in tree survived cleanup: {:?}",
            before_tree
                .iter()
                .filter(|(pid, _)| is_pid_alive(*pid))
                .collect::<Vec<_>>()
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn dropping_agent_process_without_explicit_kill_reclaims_process_tree() {
        use std::process::Command as StdCommand;

        fn is_pid_alive(pid: u32) -> bool {
            let output = StdCommand::new("powershell.exe")
                .args([
                    "-NoProfile",
                    "-Command",
                    &format!(
                        "if (Get-Process -Id {pid} -ErrorAction SilentlyContinue) {{ 'ALIVE' }} else {{ 'DEAD' }}"
                    ),
                ])
                .output()
                .expect("powershell query");
            String::from_utf8_lossy(&output.stdout).trim() == "ALIVE"
        }

        let dir = tempfile::tempdir().unwrap();
        // Create a subdirectory with Chinese characters and spaces to test Windows cwd handling.
        let cjk_cwd = dir.path().join("测试 空间 alpha");
        std::fs::create_dir_all(&cjk_cwd).unwrap();

        let ps_script = r#"
$child = Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-Command','Start-Sleep -Seconds 120' -WindowStyle Hidden -PassThru
[Console]::Out.WriteLine("GRANDCHILD=$($child.Id)|ENV_KEEP=$($env:BRAID_KEEP)|ENV_REMOVED=$($env:BRAID_DROP_TEST)")
[Console]::Out.Flush()
Start-Sleep -Seconds 120
"#;
        let options = SpawnOptions::new(
            "powershell.exe",
            vec![
                "-NoProfile".to_string(),
                "-Command".to_string(),
                ps_script.to_string(),
            ],
            &cjk_cwd,
            vec![("BRAID_KEEP".to_string(), "ok".to_string())],
        )
        .with_env_remove(vec!["BRAID_DROP_TEST".to_string()]);

        let mut proc = spawn_agent_with_options(&options).unwrap();
        let root_pid = proc.pid().expect("root pid");
        let stdout = proc.take_stdout().expect("stdout");
        let mut lines = BufReader::new(stdout).lines();

        let line = tokio::time::timeout(Duration::from_secs(15), lines.next_line())
            .await
            .expect("stdout within timeout")
            .expect("read line")
            .expect("some line");
        assert!(line.contains("ENV_KEEP=ok"), "unexpected line: {line}");
        assert!(line.contains("ENV_REMOVED="), "unexpected env line: {line}");
        let grandchild_pid: u32 = line
            .split('|')
            .next()
            .and_then(|part| part.strip_prefix("GRANDCHILD="))
            .expect("GRANDCHILD prefix")
            .parse()
            .expect("grandchild pid");

        assert!(is_pid_alive(root_pid));
        assert!(is_pid_alive(grandchild_pid));

        // Drop without calling kill_tree/shutdown: Job Object KILL_ON_JOB_CLOSE must clean everything.
        drop(lines);
        drop(proc);

        let mut gone = false;
        for _ in 0..20 {
            if !is_pid_alive(root_pid) && !is_pid_alive(grandchild_pid) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
        }
        assert!(
            gone,
            "drop did not kill root ({root_pid}) and grandchild ({grandchild_pid})"
        );
    }

    #[cfg(unix)]
    fn unix_pid_alive(pid: u32) -> bool {
        let Ok(output) = std::process::Command::new("ps")
            .args(["-o", "stat=", "-p", &pid.to_string()])
            .output()
        else {
            return false;
        };
        if !output.status.success() {
            return false;
        }
        let stat = String::from_utf8_lossy(&output.stdout);
        let trimmed = stat.trim();
        !trimmed.is_empty() && !trimmed.starts_with('Z')
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_process_group_kills_entire_process_tree_including_grandchild() {
        let dir = tempfile::tempdir().unwrap();
        let script = r#"
sleep 120 &
grandchild=$!
echo "stderr-probe-line" >&2
echo "GRANDCHILD=$grandchild"
sleep 120
"#;
        let args = vec!["-c".to_string(), script.to_string()];
        let mut proc = spawn_agent("/bin/sh", &args, dir.path(), &[]).unwrap();
        let root_pid = proc.pid().expect("child pid");
        let stdout = proc.take_stdout().expect("stdout");
        let mut lines = BufReader::new(stdout).lines();

        let first = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
            .await
            .expect("grandchild pid line within timeout")
            .expect("read stdout")
            .expect("stdout line");
        let grandchild_pid: u32 = first
            .trim()
            .strip_prefix("GRANDCHILD=")
            .expect("GRANDCHILD prefix")
            .parse()
            .expect("numeric grandchild pid");

        assert!(unix_pid_alive(root_pid), "root process should be alive");
        assert!(
            unix_pid_alive(grandchild_pid),
            "grandchild process should be alive"
        );

        let mut stderr_seen = false;
        for _ in 0..20 {
            if proc
                .recent_stderr()
                .iter()
                .any(|line| line.contains("stderr-probe-line"))
            {
                stderr_seen = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(
            stderr_seen,
            "expected stderr capture, got {:?}",
            proc.recent_stderr()
        );

        proc.kill_tree().await.unwrap();
        drop(lines);
        drop(proc);

        let mut all_gone = false;
        for _ in 0..40 {
            if !unix_pid_alive(root_pid) && !unix_pid_alive(grandchild_pid) {
                all_gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            all_gone,
            "root ({root_pid}) or grandchild ({grandchild_pid}) survived Unix kill_tree"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn dropping_agent_process_without_explicit_kill_reclaims_unix_process_tree() {
        let dir = tempfile::tempdir().unwrap();
        let cjk_cwd = dir.path().join("测试 空间 alpha");
        std::fs::create_dir_all(&cjk_cwd).unwrap();

        let script = r#"
sleep 120 &
grandchild=$!
printf 'GRANDCHILD=%s|ENV_KEEP=%s|ENV_REMOVED=%s\n' "$grandchild" "$BRAID_KEEP" "${BRAID_DROP_TEST:-}"
sleep 120
"#;
        let options = SpawnOptions::new(
            "/bin/sh",
            vec!["-c".to_string(), script.to_string()],
            &cjk_cwd,
            vec![("BRAID_KEEP".to_string(), "ok".to_string())],
        )
        .with_env_remove(vec!["BRAID_DROP_TEST".to_string()]);

        let mut proc = spawn_agent_with_options(&options).unwrap();
        let root_pid = proc.pid().expect("root pid");
        let stdout = proc.take_stdout().expect("stdout");
        let mut lines = BufReader::new(stdout).lines();

        let line = tokio::time::timeout(Duration::from_secs(10), lines.next_line())
            .await
            .expect("stdout within timeout")
            .expect("read line")
            .expect("some line");
        assert!(line.contains("ENV_KEEP=ok"), "unexpected line: {line}");
        assert!(line.contains("ENV_REMOVED="), "unexpected env line: {line}");
        let grandchild_pid: u32 = line
            .split('|')
            .next()
            .and_then(|part| part.strip_prefix("GRANDCHILD="))
            .expect("GRANDCHILD prefix")
            .parse()
            .expect("grandchild pid");

        assert!(unix_pid_alive(root_pid));
        assert!(unix_pid_alive(grandchild_pid));

        // Drop without calling kill_tree/shutdown: ProcessTreeInner::drop must kill -pgid.
        drop(lines);
        drop(proc);

        let mut gone = false;
        for _ in 0..40 {
            if !unix_pid_alive(root_pid) && !unix_pid_alive(grandchild_pid) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert!(
            gone,
            "drop did not kill Unix root ({root_pid}) and grandchild ({grandchild_pid})"
        );
    }
}
