#![allow(dead_code)]

use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
    time::SystemTime,
};

use braid_git::Git;
use tempfile::TempDir;

pub struct TestRepo {
    _temporary: TempDir,
    pub path: PathBuf,
    pub git: Git,
}

#[derive(Debug, PartialEq, Eq)]
pub struct IndexState {
    pub contents: Option<Vec<u8>>,
    pub modified: Option<SystemTime>,
    pub lock_exists: bool,
}

impl TestRepo {
    pub async fn new(name: &str) -> Self {
        let temporary = tempfile::tempdir().expect("create temporary directory");
        Self::from_temporary(name, temporary).await
    }

    pub async fn new_in(name: &str, parent: &Path) -> Self {
        fs::create_dir_all(parent).expect("create temporary parent");
        let temporary = tempfile::Builder::new()
            .prefix("braid-git-test-")
            .tempdir_in(parent)
            .expect("create temporary directory");
        Self::from_temporary(name, temporary).await
    }

    async fn from_temporary(name: &str, temporary: TempDir) -> Self {
        let path = temporary.path().join(name);
        fs::create_dir_all(&path).expect("create repository directory");
        let git = Git::detect().await.expect("detect Git");
        let repository = Self {
            _temporary: temporary,
            path,
            git,
        };
        repository.git_ok(&["init", "--quiet"]);
        repository.git_ok(&["config", "user.name", "Braid Test"]);
        repository.git_ok(&["config", "user.email", "braid@example.invalid"]);
        repository.git_ok(&["config", "core.autocrlf", "false"]);
        repository.git_ok(&["config", "core.safecrlf", "false"]);
        repository.git_ok(&["config", "commit.gpgsign", "false"]);
        repository
    }

    pub fn write(&self, relative: &str, contents: impl AsRef<[u8]>) {
        let path = self.path.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create parent directory");
        }
        fs::write(path, contents).expect("write test file");
    }

    pub fn read(&self, relative: &str) -> Vec<u8> {
        fs::read(self.path.join(relative)).expect("read test file")
    }

    pub fn exists(&self, relative: &str) -> bool {
        self.path.join(relative).exists()
    }

    pub fn remove(&self, relative: &str) {
        fs::remove_file(self.path.join(relative)).expect("remove test file");
    }

    pub fn rename(&self, from: &str, to: &str) {
        let destination = self.path.join(to);
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent).expect("create rename parent");
        }
        fs::rename(self.path.join(from), destination).expect("rename test file");
    }

    pub fn commit_all(&self, message: &str) {
        self.git_ok(&["add", "-A"]);
        self.git_ok(&["commit", "--quiet", "--no-verify", "-m", message]);
    }

    pub fn output(&self, args: &[&str]) -> Output {
        run_git(&self.git, &self.path, args)
    }

    pub fn git_ok(&self, args: &[&str]) -> Vec<u8> {
        let output = self.output(args);
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        output.stdout
    }

    pub fn raw_status(&self) -> Vec<u8> {
        self.git_ok(&[
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=all",
        ])
    }

    pub fn index_state(&self) -> IndexState {
        let index_bytes = trim_newline(&self.git_ok(&["rev-parse", "--git-path", "index"]));
        let index = PathBuf::from(String::from_utf8(index_bytes).expect("index path is UTF-8"));
        let index = if index.is_absolute() {
            index
        } else {
            self.path.join(index)
        };
        let contents = fs::read(&index).ok();
        let modified = fs::metadata(&index)
            .ok()
            .and_then(|meta| meta.modified().ok());
        let lock_exists = index.with_extension("lock").exists();
        IndexState {
            contents,
            modified,
            lock_exists,
        }
    }
}

fn run_git(git: &Git, dir: &Path, args: &[&str]) -> Output {
    let mut command = Command::new(git.executable());
    command
        .arg("-C")
        .arg(dir)
        .arg("-c")
        .arg("core.quotepath=false")
        .arg("--literal-pathspecs")
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_window(&mut command);
    command.output().expect("run Git")
}

fn hide_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = command;
    }
}

fn trim_newline(bytes: &[u8]) -> Vec<u8> {
    let bytes = bytes.strip_suffix(b"\n").unwrap_or(bytes);
    bytes.strip_suffix(b"\r").unwrap_or(bytes).to_vec()
}
