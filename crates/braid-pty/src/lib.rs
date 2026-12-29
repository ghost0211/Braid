//! Hosts integrated terminal sessions backed by ConPTY (Windows) or a native PTY.
//!
//! [`PtyManager`] owns every live shell process. Output is decoded with a
//! streaming UTF-8 decoder so multi-byte characters split across ConPTY reads
//! are never corrupted, then forwarded to the caller's callback (normally a
//! Tauri [`Channel`](tauri::ipc::Channel)).
//!
//! Sessions are intentionally independent from any UI lifecycle: callers can
//! detach/reattach their terminal view while the shell keeps running.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant};

use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use thiserror::Error;
use tracing::debug;

/// How long [`PtyManager::close`] waits for a killed shell to be reaped.
const CLOSE_TIMEOUT: Duration = Duration::from_millis(1_000);
/// Exit notice forwarded to the terminal once a shell process ends.
const EXIT_NOTICE: &str = "\r\n[进程已退出]\r\n";

/// Public terminal session identifier (opaque to the frontend).
pub type TerminalId = String;

/// Errors produced by the local PTY manager.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum PtyError {
    /// The requested terminal id does not exist (or was already closed).
    #[error("terminal '{0}' not found")]
    NotFound(String),
    /// The requested working directory is missing or is not a directory.
    #[error("terminal working directory is invalid: {0}")]
    InvalidCwd(String),
    /// The operating system refused to create a PTY pair.
    #[error("could not create terminal: {0}")]
    Open(String),
    /// The shell process could not be spawned into the PTY.
    #[error("could not start terminal shell: {0}")]
    Spawn(String),
    /// Writing to the PTY failed.
    #[error("could not write to terminal: {0}")]
    Write(String),
    /// Resizing the PTY failed.
    #[error("could not resize terminal: {0}")]
    Resize(String),
    /// A background reader/waiter thread could not be started.
    #[error("could not start terminal worker: {0}")]
    Worker(String),
}

/// Parameters for launching a specific command inside a managed PTY.
#[derive(Debug, Clone)]
pub struct PtyCommandSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub env_remove: Vec<String>,
}

/// Callback invoked when a PTY command exits naturally (after output drains).
pub type PtyExitCallback = Box<dyn FnOnce(Option<i32>, bool) + Send + 'static>;

/// Creates and tracks local shell processes for integrated terminals.
///
/// The manager is cheap to clone; all clones share the same sessions.
#[derive(Clone, Default)]
pub struct PtyManager {
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    sessions: Mutex<HashMap<TerminalId, Arc<Session>>>,
    next_id: AtomicU64,
}

struct Session {
    id: TerminalId,
    task_id: String,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    pid: Option<u32>,
    exited: Mutex<bool>,
    exit_status: Mutex<Option<(Option<i32>, bool)>>,
    exit_cv: Condvar,
    close_requested: AtomicBool,
    exit_announced: AtomicBool,
}

impl Session {
    fn wait_for_exit(&self, timeout: Duration) {
        let started = Instant::now();
        let mut exited = lock(&self.exited);
        while !*exited {
            let remaining = timeout.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                break;
            }
            let (guard, result) = self
                .exit_cv
                .wait_timeout(exited, remaining)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            exited = guard;
            if result.timed_out() {
                break;
            }
        }
    }

    fn terminate(&self, timeout: Duration) {
        self.close_requested.store(true, Ordering::Release);

        #[cfg(windows)]
        if let Some(pid) = self.pid {
            kill_process_tree(pid);
        }

        if let Ok(mut killer) = self.killer.lock() {
            let _ = killer.kill();
        }

        // Dropping the writer/master closes the PTY handles so a blocked
        // reader observes EOF even if the shell ignores the kill signal.
        let writer = lock(&self.writer).take();
        let master = lock(&self.master).take();
        drop(writer);
        drop(master);

        self.wait_for_exit(timeout);

        if !*lock(&self.exited) {
            if let Ok(mut killer) = self.killer.lock() {
                let _ = killer.kill();
            }
            self.wait_for_exit(Duration::from_millis(150));
        }
    }
}

impl PtyManager {
    /// Creates an empty manager. No processes are spawned until [`open`](Self::open).
    pub fn new() -> Self {
        Self::default()
    }

    /// Spawns an interactive shell for `task_id` in `cwd` and starts streaming output.
    ///
    /// `on_output` is invoked from a dedicated reader thread with already
    /// UTF-8-decoded text. It may be called concurrently with manager methods.
    pub fn open(
        &self,
        task_id: impl Into<String>,
        cwd: PathBuf,
        cols: u16,
        rows: u16,
        on_output: Box<dyn Fn(String) + Send + Sync>,
    ) -> Result<TerminalId, PtyError> {
        let (program, args) = resolve_shell();
        self.open_internal(
            task_id.into(),
            PtyCommandSpec {
                program,
                args,
                cwd,
                env: Vec::new(),
                env_remove: Vec::new(),
            },
            cols,
            rows,
            on_output,
            None,
        )
    }

    /// Spawns a specific interactive command inside a managed PTY and invokes `on_exit`
    /// once output has drained (unless closed early via [`close`](Self::close)).
    pub fn open_command(
        &self,
        owner_id: impl Into<String>,
        spec: PtyCommandSpec,
        cols: u16,
        rows: u16,
        on_output: Box<dyn Fn(String) + Send + Sync>,
        on_exit: Option<PtyExitCallback>,
    ) -> Result<TerminalId, PtyError> {
        self.open_internal(owner_id.into(), spec, cols, rows, on_output, on_exit)
    }

    fn open_internal(
        &self,
        task_id: String,
        spec: PtyCommandSpec,
        cols: u16,
        rows: u16,
        on_output: Box<dyn Fn(String) + Send + Sync>,
        on_exit: Option<PtyExitCallback>,
    ) -> Result<TerminalId, PtyError> {
        if !spec.cwd.is_dir() {
            return Err(PtyError::InvalidCwd(spec.cwd.display().to_string()));
        }

        let size = pty_size(cols, rows);
        let pty_system = native_pty_system();
        let pair = pty_system
            .openpty(size)
            .map_err(|error| PtyError::Open(error.to_string()))?;

        let reader = pair
            .master
            .try_clone_reader()
            .map_err(|error| PtyError::Open(error.to_string()))?;
        let writer = pair
            .master
            .take_writer()
            .map_err(|error| PtyError::Open(error.to_string()))?;
        let master = pair.master;
        let slave = pair.slave;

        let mut command = CommandBuilder::new(&spec.program);
        for arg in &spec.args {
            command.arg(arg);
        }
        command.cwd(&spec.cwd);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        command.env("BRAID_TERMINAL", "1");
        for key in &spec.env_remove {
            command.env_remove(key);
        }
        for (key, value) in &spec.env {
            command.env(key, value);
        }

        let mut child = match slave.spawn_command(command) {
            Ok(child) => child,
            Err(error) => return Err(PtyError::Spawn(error.to_string())),
        };
        // Closing the slave side lets the reader observe EOF once the shell exits.
        drop(slave);

        let pid = child.process_id();
        let killer = child.clone_killer();
        let id = format!(
            "term-{}",
            self.inner.next_id.fetch_add(1, Ordering::Relaxed) + 1
        );
        let session = Arc::new(Session {
            id: id.clone(),
            task_id: task_id.clone(),
            writer: Mutex::new(Some(writer)),
            master: Mutex::new(Some(master)),
            killer: Mutex::new(killer),
            pid,
            exited: Mutex::new(false),
            exit_status: Mutex::new(None),
            exit_cv: Condvar::new(),
            close_requested: AtomicBool::new(false),
            exit_announced: AtomicBool::new(false),
        });

        // Register before starting the worker threads. A shell may exit before
        // `open` returns; registering afterwards would let the reader remove
        // nothing and leave a zombie session behind.
        lock(&self.inner.sessions).insert(id.clone(), Arc::clone(&session));

        // Start the reader BEFORE the exit waiter so the PTY output pipe is
        // actively drained before `ClosePseudoConsole` can flush it on Windows
        // ConPTY when a short-lived command exits immediately.
        let output: Arc<dyn Fn(String) + Send + Sync> = Arc::from(on_output);
        let reader_session = Arc::clone(&session);
        let reader_output = Arc::clone(&output);
        let inner = Arc::clone(&self.inner);
        let reader_result =
            thread::Builder::new()
                .name(format!("pty-read-{id}"))
                .spawn(move || {
                    read_output(reader, reader_output);
                    let closed_early = reader_session.close_requested.load(Ordering::Acquire);
                    if !closed_early {
                        reader_session.wait_for_exit(Duration::from_secs(2));
                    }
                    inner.remove_if_same(&reader_session);
                    if !reader_session.close_requested.load(Ordering::Acquire)
                        && !reader_session.exit_announced.swap(true, Ordering::AcqRel)
                    {
                        if on_exit.is_none() {
                            (output)(EXIT_NOTICE.to_string());
                        }
                        if let Some(callback) = on_exit {
                            let (code, ok) =
                                lock(&reader_session.exit_status).unwrap_or((None, false));
                            callback(code, ok);
                        }
                    }
                });
        if let Err(error) = reader_result {
            self.inner.remove_if_same(&session);
            session.close_requested.store(true, Ordering::Release);
            let _ = child.kill();
            drop(lock(&session.writer).take());
            drop(lock(&session.master).take());
            return Err(PtyError::Worker(error.to_string()));
        }

        let waiter_session = Arc::clone(&session);
        let waiter_result =
            thread::Builder::new()
                .name(format!("pty-wait-{id}"))
                .spawn(move || {
                    let status = child.wait();
                    let parsed_status = match &status {
                        Ok(exit) => (Some(exit.exit_code() as i32), exit.success()),
                        Err(_) => (None, false),
                    };
                    if let Ok(mut slot) = waiter_session.exit_status.lock() {
                        *slot = Some(parsed_status);
                    }
                    // ConPTY keeps its output pipe open until the pseudoconsole
                    // handles are closed, so drop them before signalling exit.
                    // The reader thread will then observe EOF, flush the tail and
                    // announce the exit in the correct output order.
                    let writer = lock(&waiter_session.writer).take();
                    let master = lock(&waiter_session.master).take();
                    drop(writer);
                    drop(master);

                    if let Ok(mut exited) = waiter_session.exited.lock() {
                        *exited = true;
                    }
                    waiter_session.exit_cv.notify_all();
                    debug!(
                        terminal_id = %waiter_session.id,
                        ?status,
                        "PTY process exited"
                    );
                });
        if let Err(error) = waiter_result {
            self.inner.remove_if_same(&session);
            session.close_requested.store(true, Ordering::Release);
            #[cfg(windows)]
            if let Some(pid) = session.pid {
                kill_process_tree(pid);
            }
            if let Ok(mut killer) = session.killer.lock() {
                let _ = killer.kill();
            }
            drop(lock(&session.writer).take());
            drop(lock(&session.master).take());
            if let Ok(mut exited) = session.exited.lock() {
                *exited = true;
            }
            session.exit_cv.notify_all();
            return Err(PtyError::Worker(error.to_string()));
        }

        debug!(
            terminal_id = %id,
            task_id = %task_id,
            program = %spec.program.display(),
            cwd = %spec.cwd.display(),
            cols,
            rows,
            "Opened PTY terminal"
        );
        Ok(id)
    }

    /// Writes raw terminal input (keystrokes, paste, escape sequences) to the shell.
    pub fn write(&self, terminal_id: &str, data: &str) -> Result<(), PtyError> {
        let session = self.session(terminal_id)?;
        let mut writer = lock(&session.writer);
        let Some(writer) = writer.as_mut() else {
            return Err(PtyError::NotFound(terminal_id.to_owned()));
        };
        writer
            .write_all(data.as_bytes())
            .and_then(|()| writer.flush())
            .map_err(|error| PtyError::Write(error.to_string()))
    }

    /// Applies a new terminal viewport size (columns × rows).
    pub fn resize(&self, terminal_id: &str, cols: u16, rows: u16) -> Result<(), PtyError> {
        let session = self.session(terminal_id)?;
        let master = lock(&session.master);
        let Some(master) = master.as_ref() else {
            return Err(PtyError::NotFound(terminal_id.to_owned()));
        };
        master
            .resize(pty_size(cols, rows))
            .map_err(|error| PtyError::Resize(error.to_string()))
    }

    /// Kills a terminal and reaps its shell process. Closing an unknown id is a no-op.
    pub fn close(&self, terminal_id: &str) -> Result<(), PtyError> {
        let Some(session) = lock(&self.inner.sessions).remove(terminal_id) else {
            return Ok(());
        };
        let task_id = session.task_id.clone();
        session.terminate(CLOSE_TIMEOUT);
        debug!(terminal_id, task_id = %task_id, "Closed PTY terminal");
        Ok(())
    }

    /// Closes every terminal opened for `task_id` (used when deleting a task).
    ///
    /// Returns the number of sessions that were terminated.
    pub fn close_for_task(&self, task_id: &str) -> usize {
        let count = terminate_all(self.take_where(|session| session.task_id == task_id));
        if count > 0 {
            debug!(task_id, count, "Closed PTY terminals for task");
        }
        count
    }

    /// Closes every live terminal (used during application shutdown).
    ///
    /// Returns the number of sessions that were terminated.
    pub fn close_all(&self) -> usize {
        let count = terminate_all(self.take_where(|_| true));
        if count > 0 {
            debug!(count, "Closed all PTY terminals");
        }
        count
    }

    /// Number of live sessions, useful for diagnostics and tests.
    pub fn session_count(&self) -> usize {
        lock(&self.inner.sessions).len()
    }

    /// Returns the OS process id for a live terminal, if known.
    pub fn process_id(&self, terminal_id: &str) -> Option<u32> {
        lock(&self.inner.sessions)
            .get(terminal_id)
            .and_then(|session| session.pid)
    }

    fn session(&self, terminal_id: &str) -> Result<Arc<Session>, PtyError> {
        lock(&self.inner.sessions)
            .get(terminal_id)
            .cloned()
            .ok_or_else(|| PtyError::NotFound(terminal_id.to_owned()))
    }

    fn take_where(&self, predicate: impl Fn(&Session) -> bool) -> Vec<Arc<Session>> {
        let mut sessions = lock(&self.inner.sessions);
        let ids: Vec<TerminalId> = sessions
            .iter()
            .filter(|(_, session)| predicate(session))
            .map(|(id, _)| id.clone())
            .collect();
        ids.into_iter()
            .filter_map(|id| sessions.remove(&id))
            .collect()
    }
}

impl Inner {
    fn remove_if_same(&self, session: &Arc<Session>) {
        let mut sessions = lock(&self.sessions);
        if sessions
            .get(&session.id)
            .is_some_and(|current| Arc::ptr_eq(current, session))
        {
            sessions.remove(&session.id);
        }
    }
}

fn pty_size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.max(1),
        cols: cols.max(1),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// Terminates sessions in parallel so the total wait is bounded by one
/// [`CLOSE_TIMEOUT`] rather than the sum of every terminal's wait.
fn terminate_all(sessions: Vec<Arc<Session>>) -> usize {
    let count = sessions.len();
    if count == 0 {
        return 0;
    }
    thread::scope(|scope| {
        for session in &sessions {
            scope.spawn(move || session.terminate(CLOSE_TIMEOUT));
        }
    });
    count
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Reads a PTY stream until EOF, forwarding decoded UTF-8 chunks.
fn read_output(mut reader: Box<dyn Read + Send>, output: Arc<dyn Fn(String) + Send + Sync>) {
    let mut decoder = Utf8StreamDecoder::new();
    let mut buffer = [0u8; 16 * 1024];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                let text = decoder.push(&buffer[..read]);
                if !text.is_empty() {
                    output(text);
                }
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => {
                debug!(%error, "PTY reader stopped");
                break;
            }
        }
    }
    let tail = decoder.finish();
    if !tail.is_empty() {
        output(tail);
    }
}

/// Incremental UTF-8 decoder that keeps incomplete multi-byte sequences for
/// the next chunk instead of emitting replacement characters mid-character.
#[derive(Debug, Default)]
struct Utf8StreamDecoder {
    pending: Vec<u8>,
}

impl Utf8StreamDecoder {
    fn new() -> Self {
        Self::default()
    }

    fn push(&mut self, bytes: &[u8]) -> String {
        let mut pending = std::mem::take(&mut self.pending);
        pending.extend_from_slice(bytes);
        let mut output = String::with_capacity(pending.len());
        let mut offset = 0;

        while offset < pending.len() {
            match std::str::from_utf8(&pending[offset..]) {
                Ok(valid) => {
                    output.push_str(valid);
                    offset = pending.len();
                }
                Err(error) => {
                    let valid_up_to = error.valid_up_to();
                    if valid_up_to > 0
                        && let Ok(valid) =
                            std::str::from_utf8(&pending[offset..offset + valid_up_to])
                    {
                        output.push_str(valid);
                    }
                    match error.error_len() {
                        Some(invalid_len) => {
                            output.push('\u{FFFD}');
                            offset += valid_up_to + invalid_len;
                        }
                        None => {
                            // Incomplete trailing sequence: keep it buffered.
                            offset += valid_up_to;
                            break;
                        }
                    }
                }
            }
        }

        self.pending = pending[offset..].to_vec();
        output
    }

    fn finish(&mut self) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        String::from_utf8_lossy(&std::mem::take(&mut self.pending)).into_owned()
    }
}

/// Resolves the interactive shell used for new terminals.
///
/// `BRAID_TERMINAL_SHELL` wins when set. Windows prefers PowerShell 7
/// (`pwsh.exe`), then Windows PowerShell, then `%ComSpec%`/`cmd.exe`. Unix
/// uses `$SHELL` and falls back to `/bin/sh`.
fn resolve_shell() -> (PathBuf, Vec<String>) {
    if let Ok(value) = std::env::var("BRAID_TERMINAL_SHELL") {
        let trimmed = value.trim();
        if !trimmed.is_empty() {
            let program = find_program(trimmed).unwrap_or_else(|| PathBuf::from(trimmed));
            return (program, Vec::new());
        }
    }

    #[cfg(windows)]
    {
        for name in ["pwsh.exe", "powershell.exe"] {
            if let Some(program) = find_program(name).or_else(|| windows_common_path(name)) {
                return (program, vec!["-NoLogo".to_owned()]);
            }
        }
        let program = std::env::var_os("ComSpec")
            .map(PathBuf::from)
            .filter(|path| path.is_file())
            .or_else(|| find_program("cmd.exe"))
            .unwrap_or_else(|| PathBuf::from("cmd.exe"));
        (program, Vec::new())
    }

    #[cfg(not(windows))]
    {
        if let Ok(value) = std::env::var("SHELL") {
            let trimmed = value.trim();
            if !trimmed.is_empty() && Path::new(trimmed).is_file() {
                return (PathBuf::from(trimmed), Vec::new());
            }
        }
        #[cfg(target_os = "macos")]
        if Path::new("/bin/zsh").is_file() {
            return (PathBuf::from("/bin/zsh"), Vec::new());
        }
        (PathBuf::from("/bin/sh"), Vec::new())
    }
}

#[cfg(windows)]
fn windows_common_path(name: &str) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(program_files) = std::env::var_os("ProgramFiles") {
        let program_files = PathBuf::from(program_files);
        candidates.push(program_files.join("PowerShell").join("7").join(name));
        candidates.push(
            program_files
                .join("PowerShell")
                .join("7-preview")
                .join(name),
        );
    }
    if let Some(local_app_data) = std::env::var_os("LOCALAPPDATA") {
        candidates.push(
            PathBuf::from(local_app_data)
                .join("Microsoft")
                .join("WindowsApps")
                .join(name),
        );
    }
    if let Some(windows_dir) = std::env::var_os("SystemRoot") {
        candidates.push(
            PathBuf::from(windows_dir)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join(name),
        );
    }
    candidates.into_iter().find(|path| path.is_file())
}

/// Finds an executable by absolute path or through `PATH`/`PATHEXT`.
fn find_program(name: &str) -> Option<PathBuf> {
    let path = Path::new(name);
    if path.is_absolute() || name.contains('\\') || name.contains('/') {
        return path.is_file().then(|| path.to_path_buf());
    }

    let path_var = std::env::var_os("PATH")?;

    #[cfg(windows)]
    let extensions: Vec<String> = if path.extension().is_some() {
        vec![String::new()]
    } else {
        let raw = std::env::var_os("PATHEXT")
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_else(|| ".COM;.EXE;.BAT;.CMD".to_owned());
        let mut extensions = vec![String::new()];
        extensions.extend(
            raw.split(';')
                .filter(|extension| !extension.is_empty())
                .map(str::to_owned),
        );
        extensions
    };
    #[cfg(not(windows))]
    let extensions: Vec<String> = vec![String::new()];

    for directory in std::env::split_paths(&path_var) {
        for extension in &extensions {
            let candidate = directory.join(format!("{name}{extension}"));
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(windows)]
fn kill_process_tree(pid: u32) {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_split_multi_byte_utf8_characters() {
        let mut decoder = Utf8StreamDecoder::new();
        let bytes = "终端 ✓".as_bytes();
        // Split inside the first Chinese character and again inside the check mark.
        let mut output = decoder.push(&bytes[..2]);
        output.push_str(&decoder.push(&bytes[2..5]));
        output.push_str(&decoder.push(&bytes[5..]));
        output.push_str(&decoder.finish());
        assert_eq!(output, "终端 ✓");
        assert!(decoder.pending.is_empty());
    }

    #[test]
    fn replaces_invalid_utf8_and_keeps_following_text() {
        let mut decoder = Utf8StreamDecoder::new();
        let output = decoder.push(b"ok \xFF\xFE done");
        assert_eq!(output, "ok \u{FFFD}\u{FFFD} done");
    }

    #[test]
    fn finds_a_program_through_path() {
        #[cfg(windows)]
        let name = "cmd.exe";
        #[cfg(not(windows))]
        let name = "sh";
        assert!(find_program(name).is_some());
    }

    #[test]
    fn resolves_the_platform_shell() {
        let (program, _args) = resolve_shell();
        assert!(program.is_absolute() || find_program(&program.to_string_lossy()).is_some());
    }

    #[test]
    fn open_command_streams_output_and_notifies_exit() {
        use std::sync::mpsc;

        struct OutputCapture {
            buffer: String,
            dsr_answered: usize,
            dsr_target: Option<(PtyManager, String)>,
        }

        let manager = PtyManager::new();
        let capture = Arc::new(Mutex::new(OutputCapture {
            buffer: String::new(),
            dsr_answered: 0,
            dsr_target: None,
        }));
        let capture_for_output = Arc::clone(&capture);
        let (tx, rx) = mpsc::channel();

        #[cfg(windows)]
        let spec = PtyCommandSpec {
            program: PathBuf::from("cmd.exe"),
            args: vec!["/C".into(), "echo".into(), "braid-auth-pty-ok".into()],
            cwd: std::env::temp_dir(),
            env: vec![],
            env_remove: vec![],
        };
        #[cfg(not(windows))]
        let spec = PtyCommandSpec {
            program: PathBuf::from("sh"),
            args: vec!["-c".into(), "echo braid-auth-pty-ok".into()],
            cwd: std::env::temp_dir(),
            env: vec![],
            env_remove: vec![],
        };

        let id = manager
            .open_command(
                "auth-test",
                spec,
                80,
                24,
                Box::new(move |chunk| {
                    let reply = {
                        let mut guard = capture_for_output.lock().unwrap();
                        guard.buffer.push_str(&chunk);
                        let total = guard.buffer.matches("\x1b[6n").count();
                        let unanswered = total.saturating_sub(guard.dsr_answered);
                        if unanswered > 0
                            && let Some((mgr, tid)) = guard.dsr_target.clone()
                        {
                            guard.dsr_answered = total;
                            Some((mgr, tid, unanswered))
                        } else {
                            None
                        }
                    };
                    if let Some((mgr, tid, count)) = reply {
                        for _ in 0..count {
                            let _ = mgr.write(&tid, "\x1b[1;1R");
                        }
                    }
                }),
                Some(Box::new(move |code, ok| {
                    let _ = tx.send((code, ok));
                })),
            )
            .expect("open_command succeeds");

        // Answer ConPTY's initial Device Status Report (`ESC[6n`) query just like
        // xterm.js does in the desktop UI. Headless Windows Server runners block
        // ConPTY I/O until this initial cursor query is answered.
        let pending_dsr = {
            let mut guard = capture.lock().unwrap();
            guard.dsr_target = Some((manager.clone(), id.clone()));
            let total = guard.buffer.matches("\x1b[6n").count();
            let unanswered = total.saturating_sub(guard.dsr_answered);
            guard.dsr_answered = total;
            unanswered
        };
        for _ in 0..pending_dsr {
            let _ = manager.write(&id, "\x1b[1;1R");
        }

        let (code, ok) = rx
            .recv_timeout(Duration::from_secs(15))
            .expect("on_exit should fire");
        assert_eq!(code, Some(0));
        assert!(ok);
        assert_eq!(manager.session_count(), 0);
        let output = &capture.lock().unwrap().buffer;
        assert!(
            output.contains("braid-auth-pty-ok"),
            "expected output to contain marker, got: {output:?}"
        );
    }
}
