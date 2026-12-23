//! Offline transport fixture. The current binary is copied as ssh and both agent CLIs
//! so subprocesses exercise the real line protocols without a network or credentials.

#[path = "../../braid-provider-codex/tests/fake_codex/bin.rs"]
mod fake_codex;

use std::{
    env, fs,
    io::{self, BufRead, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
    time::Duration,
};

use braid_core::{BraidCore, ssh::Ssh};
use braid_protocol::{
    ApprovalPolicy, ContentBlock, CreateTaskInput, Effort, MergeStrategy, ProviderStatus,
    SshHostConfig, TaskEvent, TaskStatus,
};
use braid_provider_agy::{AgyConfig, agy_provider_with_config};
use braid_provider_codex::{CodexConfig, codex_provider_with_config};
use braid_store::Store;
use serde_json::{Value, json};

const TEST_ROOT: &str = "BRAID_WP46_TEST_ROOT";
const TEST_SH: &str = "BRAID_WP46_TEST_SH";

fn main() {
    let executable = env::current_exe().unwrap();
    match executable.file_stem().unwrap().to_str().unwrap() {
        "ssh" => std::process::exit(fake_ssh()),
        "fake agy" => fake_agy(),
        "fake codex" => fake_codex::main(),
        _ => {
            if let Some(root) = env::var_os(TEST_ROOT) {
                tokio::runtime::Builder::new_multi_thread()
                    .enable_all()
                    .worker_threads(4)
                    .build()
                    .unwrap()
                    .block_on(scenario(Path::new(&root)));
            } else {
                launch_with_fake_tools(&executable);
            }
        }
    }
}

fn canonical_test_path(path: &Path) -> PathBuf {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canonical
        .to_str()
        .and_then(|value| value.strip_prefix(r"\\?\"))
        .map(PathBuf::from)
        .unwrap_or(canonical)
}

fn launch_with_fake_tools(executable: &Path) {
    let temp = tempfile::Builder::new()
        .prefix("braid 测试 'ssh-")
        .tempdir()
        .unwrap();
    let root = canonical_test_path(temp.path());
    let tool_dir = root.join("tools");
    fs::create_dir(&tool_dir).unwrap();
    for name in ["ssh", "fake agy", "fake codex"] {
        fs::copy(
            executable,
            tool_dir.join(format!("{name}{}", env::consts::EXE_SUFFIX)),
        )
        .unwrap();
    }
    let shell = if cfg!(windows) {
        git_bash()
    } else {
        PathBuf::from("/bin/sh")
    };
    let path = env::var_os("PATH").unwrap();
    let path = env::join_paths([tool_dir].into_iter().chain(env::split_paths(&path))).unwrap();
    let status = Command::new(executable)
        .env(TEST_ROOT, &root)
        .env(TEST_SH, &shell)
        .env("PATH", path)
        .status()
        .unwrap();
    assert!(
        status.success(),
        "remote integration subprocess exited {status}"
    );
}

fn git_bash() -> PathBuf {
    let path = env::var_os("PATH").unwrap();
    env::split_paths(&path)
        .filter(|dir| dir.join("git.exe").is_file())
        .filter_map(|dir| {
            dir.parent()
                .map(|parent| parent.join("bin").join("bash.exe"))
        })
        .chain(env::var_os("ProgramFiles").map(|dir| PathBuf::from(dir).join("Git/bin/bash.exe")))
        .find(|candidate| candidate.is_file())
        .expect(
            "Windows SSH integration test requires the POSIX shell bundled with Git for Windows",
        )
}

fn fake_ssh() -> i32 {
    let args = env::args().skip(1).collect::<Vec<_>>();
    let split = args
        .iter()
        .position(|arg| arg == "--")
        .expect("SSH option terminator");
    assert!(
        args[..split]
            .windows(2)
            .any(|args| args == ["-o", "BatchMode=yes"])
    );
    assert_eq!(&args[..2], ["-T", "-o"]);
    assert_eq!(args.len(), split + 3);
    match args[split + 1].as_str() {
        "host-key" => {
            eprintln!("Host key verification failed.");
            return 255;
        }
        "auth" => {
            eprintln!("Permission denied (publickey).");
            return 255;
        }
        "offline-wp46" | "offline-wp46-other" => {}
        host => panic!("fake shim never contacts {host}"),
    }

    let mut shell = Command::new(env::var_os(TEST_SH).unwrap());
    let root = PathBuf::from(env::var_os(TEST_ROOT).unwrap());
    let fake_home = root.join("home");
    let _ = fs::create_dir_all(&fake_home);
    shell.env("HOME", posix(&fake_home));
    shell.env("XDG_DATA_HOME", posix(&root.join("data")));
    shell.env(
        "GIT_CONFIG_GLOBAL",
        if cfg!(windows) { "NUL" } else { "/dev/null" },
    );
    shell.env("GIT_CONFIG_NOSYSTEM", "1");

    // Git for Windows reports drive paths even when launched by a POSIX shell.
    // Translate only Git's absolute-path reply for the emulated remote Linux host.
    if cfg!(windows) {
        shell
            .arg("-c")
            .arg(
                r#"
git() {
    local LC_ALL=C.UTF-8
    export LC_ALL
    if [ -n "$GIT_INDEX_FILE" ]; then
        local GIT_INDEX_FILE=$(cygpath -m "$GIT_INDEX_FILE")
        export GIT_INDEX_FILE
    fi
    case "$*" in
        *'worktree add '*|*'worktree remove '*)
            local -a argv=("$@")
            local index=$((${#argv[@]} - 1))
            case "$*" in *'worktree add '*) index=$((index - 1));; esac
            argv[index]=$(cygpath -m "${argv[index]}")
            command git "${argv[@]}"
            ;;
        *'rev-parse --show-toplevel')
            local prefix root
            prefix=$(command git rev-parse --show-prefix) || return
            root=$PWD
            while [ -n "$prefix" ]; do
                root=${root%/*}
                prefix=${prefix#*/}
            done
            printf '%s\n' "${root:-/}"
            ;;
        *'rev-parse --path-format=absolute --git-dir --git-common-dir')
            local result
            result=$(command git "$@") || return
            while IFS= read -r line; do cygpath -u "$line"; done <<< "$result"
            ;;
        *) command git "$@";;
    esac
}
export -f git
exec /bin/bash -c "$1"
"#,
            )
            .arg("shim")
            .arg(&args[split + 2]);
    } else {
        shell.arg("-c").arg(&args[split + 2]);
    }
    shell
        .stdin(Stdio::inherit())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit());
    shell.status().unwrap().code().unwrap_or(255)
}

fn posix(path: &Path) -> String {
    let path = path.to_str().unwrap();
    if cfg!(windows) {
        let (drive, rest) = path
            .split_once(':')
            .expect("test temp dir has a drive letter");
        format!("/{}{}", drive.to_ascii_lowercase(), rest.replace('\\', "/"))
    } else {
        path.into()
    }
}

fn local(path: &str) -> PathBuf {
    if cfg!(windows) {
        let original = path.strip_prefix('/').unwrap();
        let (drive, rest) = original.split_once('/').unwrap();
        PathBuf::from(format!("{drive}:/{}", rest))
    } else {
        PathBuf::from(path)
    }
}

fn fake_agy() {
    match env::args().nth(1).as_deref() {
        Some("--version") => {
            println!("agy 1.5.24");
            return;
        }
        Some("models") => {
            println!("gemini-4-hydrogen-high\tGemini 4 (High)");
            return;
        }
        Some("usage") => {
            println!("{}", json!({"command":{"data":{"groups":[]}}}));
            return;
        }
        Some("acp") => {}
        other => panic!("fake agy received unexpected argv {other:?}"),
    }

    let stdout = io::stdout();
    let mut output = stdout.lock();
    let mut send = |line: Value| {
        writeln!(output, "{line}").unwrap();
        output.flush().unwrap();
    };
    let mut sessions = std::collections::HashMap::new();
    let mut session_seq = 0;
    let mut pending = None;
    let mut effort = "low".to_owned();
    for line in io::stdin().lock().lines() {
        let msg: Value = serde_json::from_str(&line.unwrap()).unwrap();
        let id = msg["id"].clone();
        let params = &msg["params"];
        let mut result = json!({});
        let mut update = None;
        match msg["method"].as_str().unwrap_or_default() {
            "initialize" => {
                result = json!({"protocolVersion":1,"agentCapabilities":{"sessionCapabilities":{"close":{}}}});
            }
            "session/new" => {
                session_seq += 1;
                let session = format!("wp46-acp-{session_seq}");
                let cwd = params["cwd"].as_str().unwrap();
                assert!(cwd.starts_with('/') && cwd.contains("测试"));
                sessions.insert(session.clone(), cwd.to_owned());
                result = json!({"sessionId":session,"configOptions":[
                    {"id":"mode","category":"mode","currentValue":"default","options":[{"value":"default","name":"Default"}]},
                    {"id":"thought_level","category":"thought_level","currentValue":effort,
                        "options":[{"value":"low","name":"Low"},{"value":"high","name":"High"}]}
                ]});
                update = Some(
                    json!({"sessionId":session,"update":{"sessionUpdate":"available_commands_update",
                    "availableCommands":[{"name":"plan","description":"Plan on remote"}]}}),
                );
            }
            "session/set_config_option" => {
                if params["configId"] == "thought_level" {
                    effort = params["value"].as_str().unwrap().into();
                }
            }
            "session/cancel" => {
                if let Some(prompt_id) = pending.take() {
                    send(
                        json!({"jsonrpc":"2.0","id":prompt_id,"result":{"stopReason":"cancelled"}}),
                    );
                }
            }
            "" if id == "wp46-approve" => {
                assert_eq!(msg["result"]["outcome"]["optionId"], "allow-once");
                if let Some(prompt_id) = pending.take() {
                    send(
                        json!({"jsonrpc":"2.0","id":prompt_id,"result":{"stopReason":"end_turn"}}),
                    );
                }
                continue;
            }
            "session/prompt" => {
                let sid = params["sessionId"].as_str().unwrap();
                let cwd = &sessions[sid];
                let prompt = params
                    .pointer("/prompt/0/text")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if prompt.starts_with('/') {
                    assert_eq!(prompt, "/plan");
                }
                if prompt.contains("permission") {
                    pending = Some(id);
                    send(
                        json!({"jsonrpc":"2.0","id":"wp46-approve","method":"session/request_permission",
                        "params":{"sessionId":sid,"options":[{"optionId":"allow-once","name":"Allow","kind":"allow_once"}]}}),
                    );
                    continue;
                }
                if prompt.contains("disconnect") {
                    eprintln!("Connection reset by peer");
                    std::process::exit(255);
                }
                if prompt.contains("edit") {
                    fs::write(local(cwd).join("说明 ' file.txt"), "remote change\n").unwrap();
                }
                send(
                    json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":sid,
                    "update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":format!("远端 agy 流式响应 thought_level={effort}")}}}}),
                );
                if prompt == "slow-cancel" {
                    pending = Some(id);
                    continue;
                }
                result = json!({"stopReason":"end_turn"});
            }
            _ => {}
        }
        if !id.is_null() {
            send(json!({"jsonrpc":"2.0","id":id,"result":result}));
        }
        if let Some(params) = update {
            send(json!({"jsonrpc":"2.0","method":"session/update","params":params}));
        }
    }
}

fn git(repo: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(repo)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

fn host(root: &Path) -> SshHostConfig {
    let cli = |name| {
        posix(
            &root
                .join("tools")
                .join(format!("{name}{}", env::consts::EXE_SUFFIX)),
        )
    };
    SshHostConfig {
        id: "wp46".into(),
        name: "Offline Linux".into(),
        host: "offline-wp46".into(),
        port: Some(2233),
        user: Some("fake".into()),
        identity_file: None,
        extra_ssh_args: vec!["-C".into()],
        default_remote_root: Some(posix(root)),
        agy_command: Some(cli("fake agy")),
        codex_command: Some(cli("fake codex")),
        opencode_command: None,
        pi_command: None,
        enabled: true,
        claude_command: None,
    }
}

fn prompt(text: &str) -> Vec<ContentBlock> {
    vec![ContentBlock::Text { text: text.into() }]
}

fn input(workspace_id: &str, provider: &str, title: &str) -> CreateTaskInput {
    CreateTaskInput {
        workspace_id: workspace_id.into(),
        provider: provider.into(),
        model: None,
        mode: None,
        effort: Some(Effort::High),
        approval_policy: ApprovalPolicy::Ask,
        use_worktree: false,
        base_branch: None,
        title: Some(title.into()),
        initial_prompt: vec![],
    }
}

async fn wait_event(
    core: &BraidCore,
    task: &str,
    after: u64,
    predicate: impl Fn(&TaskEvent) -> bool,
) -> TaskEvent {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(40);
    loop {
        let events = core.task_events(task, after, 300).await.unwrap();
        if let Some(event) = events.into_iter().map(|item| item.event).find(&predicate) {
            return event;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "remote task event timed out: {task}"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

async fn wait_status(core: &BraidCore, task: &str, expected: TaskStatus) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(40);
    loop {
        let status = core.task_get(task).await.unwrap().status;
        if status == expected {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "expected {expected:?}, got {status:?}"
        );
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
}

async fn scenario(root: &Path) {
    let repo = root.join("项目 ' pwd");
    fs::create_dir(&repo).unwrap();
    fs::create_dir(root.join("data")).unwrap();
    git(&repo, &["init", "-b", "main"]);
    git(&repo, &["config", "user.email", "offline@example.invalid"]);
    git(&repo, &["config", "user.name", "Braid offline test"]);
    git(&repo, &["config", "core.autocrlf", "false"]);
    let file = "说明 ' file.txt";
    fs::write(repo.join(file), "base\n").unwrap();
    fs::write(repo.join("stable.txt"), "baseline\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "Initial"]);

    let host = host(root);
    let ssh = Ssh::new(host.clone()).unwrap();
    let payload = "it's a literal; $(printf injected) 中文";
    let argv = ssh.argv("printf '%s' \"$1\"", &[payload]);
    assert!(argv.windows(2).any(|p| p == ["-p", "2233"]));
    assert_eq!(
        ssh.checked_output("printf '%s' \"$1\"", &[payload])
            .await
            .unwrap(),
        payload.as_bytes()
    );
    let environment = ssh.test().await;
    assert!(
        environment.reachable && environment.git_version.is_some(),
        "{environment:?}"
    );
    assert_eq!(environment.agy_version.as_deref(), Some("agy 1.5.24"));
    assert_eq!(
        environment.codex_version.as_deref(),
        Some("codex-cli 0.173.0")
    );
    for (alias, expected) in [("host-key", "指纹"), ("auth", "ssh-agent")] {
        let broken = Ssh::new(SshHostConfig {
            host: alias.into(),
            ..host.clone()
        })
        .unwrap();
        assert!(broken.test().await.error.unwrap().contains(expected));
    }
    assert!(
        Ssh::new(SshHostConfig {
            extra_ssh_args: vec!["-o".into(), "BatchMode=no".into()],
            ..host.clone()
        })
        .is_err()
    );

    println!("OpenSSH options, shell quoting and connection errors passed");
    let store = Store::open_in(root.join("db")).await.unwrap();
    store.ssh_hosts().save(&host).await.unwrap();
    let other = SshHostConfig {
        id: "other".into(),
        host: "offline-wp46-other".into(),
        ..host.clone()
    };
    store.ssh_hosts().save(&other).await.unwrap();
    let core = BraidCore::with_git(store.clone(), None);
    let agy = Arc::new(agy_provider_with_config(
        AgyConfig::new().with_ssh(ssh.clone()),
        Default::default(),
    ));
    let codex = Arc::new(codex_provider_with_config(
        CodexConfig::new().with_ssh(ssh.clone()),
        Default::default(),
    ));
    core.register_provider(agy.clone());
    core.register_provider(codex.clone());
    let providers = core.provider_list().await.unwrap();
    assert!(
        providers
            .iter()
            .all(|item| item.status == ProviderStatus::Ready),
        "{providers:?}"
    );
    assert_eq!(providers.len(), 2);
    assert!(core.provider_usage("ssh:wp46:agy").await.unwrap().is_some());
    assert!(
        !core
            .provider_models("ssh:wp46:codex", Some(false))
            .await
            .unwrap()
            .is_empty()
    );

    let remote_repo = posix(&repo);
    let entries = core.ssh_list_dir("wp46", None).await.unwrap();
    assert!(entries.iter().any(|entry| entry.path == remote_repo));
    let ws = core
        .workspace_add_remote("wp46", &remote_repo, None)
        .await
        .unwrap();
    assert!(ws.is_git);
    assert_eq!(ws.path, remote_repo);
    assert!(
        core.workspace_add_remote("wp46", &remote_repo, None)
            .await
            .is_err()
    );
    assert!(
        core.workspace_add_remote("other", &remote_repo, None)
            .await
            .is_ok()
    );
    assert!(
        core.task_create(input(&ws.id, "agy", "wrong target"))
            .await
            .is_err()
    );
    assert_eq!(
        core.workspace_git_branches(&ws.id)
            .await
            .unwrap()
            .current
            .as_deref(),
        Some("main")
    );
    let branch = "topic/验收-'quote";
    core.workspace_git_checkout(&ws.id, branch, true)
        .await
        .unwrap();
    core.workspace_git_checkout(&ws.id, "main", false)
        .await
        .unwrap();
    assert_eq!(
        core.workspace_search_files(&ws.id, "说明", 5)
            .await
            .unwrap(),
        [file]
    );

    let plain = root.join("plain");
    fs::create_dir(&plain).unwrap();
    fs::create_dir(plain.join("node_modules")).unwrap();
    fs::write(plain.join("readme.txt"), "plain").unwrap();
    fs::write(plain.join("node_modules").join("exclude.txt"), "ignored").unwrap();
    let plain_ws = core
        .workspace_add_remote("wp46", &posix(&plain), None)
        .await
        .unwrap();
    assert!(!plain_ws.is_git);
    assert_eq!(
        core.workspace_search_files(&plain_ws.id, "", 10)
            .await
            .unwrap(),
        ["readme.txt"]
    );

    // WP-81: remote directory creation via ssh_create_dir + immediate workspace binding
    let new_dir_local = root.join("新建项目").join("子目录 ' wp81");
    let new_dir_remote = posix(&new_dir_local);
    let created = core
        .ssh_create_dir("wp46", &format!("{new_dir_remote}/"))
        .await
        .unwrap();
    assert_eq!(created, new_dir_remote);
    assert!(new_dir_local.is_dir());
    let parent_entries = core
        .ssh_list_dir("wp46", Some(&posix(&root.join("新建项目"))))
        .await
        .unwrap();
    assert!(
        parent_entries
            .iter()
            .any(|entry| entry.path == created && entry.is_dir)
    );
    assert!(
        core.ssh_create_dir("wp46", &created)
            .await
            .unwrap_err()
            .message
            .contains("已存在")
    );
    assert!(
        core.ssh_create_dir("wp46", &posix(&plain.join("readme.txt")))
            .await
            .unwrap_err()
            .message
            .contains("同名文件")
    );
    for invalid in [
        "relative/dir",
        "/",
        &format!("{}/../escape", posix(root)),
        &format!("{}/.ssh/keys", posix(root)),
        &format!("{}/.git/hooks", posix(root)),
    ] {
        assert!(
            core.ssh_create_dir("wp46", invalid).await.is_err(),
            "expected ssh_create_dir to reject {invalid}"
        );
    }
    let created_ws = core
        .workspace_add_remote("wp46", &created, None)
        .await
        .unwrap();
    assert_eq!(created_ws.path, created);
    assert!(!created_ws.is_git);

    let commands = core
        .provider_commands("ssh:wp46:agy", Some(&ws.id))
        .await
        .unwrap();
    assert!(commands.iter().any(|c| c.name == "plan"));
    let commands = core
        .provider_commands("ssh:wp46:codex", Some(&ws.id))
        .await
        .unwrap();
    assert!(commands.iter().any(|c| c.name == "review"));

    println!("Remote registration, branches and command discovery passed");
    let task = core
        .task_create(input(&ws.id, "ssh:wp46:agy", "SSH agy"))
        .await
        .unwrap();
    fs::write(repo.join("stable.txt"), "staged original\n").unwrap();
    git(&repo, &["add", "--", "stable.txt"]);
    let index = fs::read(repo.join(".git/index")).unwrap();
    let turn = core.task_prompt(&task.id, prompt("edit")).await.unwrap();
    wait_event(
        &core,
        &task.id,
        0,
        |ev| matches!(ev, TaskEvent::MessageDelta { text, .. } if text.contains("流式响应") && text.contains("thought_level=high")),
    )
    .await;
    wait_status(&core, &task.id, TaskStatus::Idle).await;
    assert_eq!(core.diff_turn(&task.id, &turn).await.unwrap()[0].path, file);
    let diff = core.diff_file(&task.id, file, "task").await.unwrap();
    assert_eq!(diff.old_text.as_deref(), Some("base\n"));
    assert_eq!(diff.new_text.as_deref(), Some("remote change\n"));
    assert_eq!(
        core.file_read(&task.id, file)
            .await
            .unwrap()
            .text
            .as_deref(),
        Some("remote change\n")
    );
    assert!(core.file_read(&task.id, "../outside").await.is_err());
    fs::write(repo.join("bytes.bin"), [1u8, 0, 2]).unwrap();
    assert!(core.file_read(&task.id, "bytes.bin").await.unwrap().binary);
    let outside = root.join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("escape.txt"), "outside").unwrap();
    let linked = if cfg!(windows) {
        Command::new("cmd")
            .args(["/d", "/c", "mklink", "/J"])
            .arg(repo.join("escape"))
            .arg(&outside)
            .output()
            .is_ok_and(|output| output.status.success())
    } else {
        Command::new("ln")
            .arg("-s")
            .arg(&outside)
            .arg(repo.join("escape"))
            .status()
            .unwrap()
            .success()
    };
    assert!(linked, "could not create a link for containment test");
    assert!(core.file_read(&task.id, "escape/escape.txt").await.is_err());
    if cfg!(windows) {
        fs::remove_dir(repo.join("escape")).unwrap();
    } else {
        fs::remove_file(repo.join("escape")).unwrap();
    }
    core.file_revert(&task.id, file).await.unwrap();
    assert_eq!(fs::read(repo.join(file)).unwrap(), b"base\n");
    assert_eq!(fs::read(repo.join(".git/index")).unwrap(), index);
    git(
        &repo,
        &["restore", "--staged", "--worktree", "--", "stable.txt"],
    );
    fs::remove_file(repo.join("bytes.bin")).unwrap();
    assert_eq!(agy.pool().active_process_count().await, 1);
    let seq = core.task_get(&task.id).await.unwrap().last_event_seq;
    core.task_prompt(&task.id, prompt("permission"))
        .await
        .unwrap();
    let permission = wait_event(&core, &task.id, seq, |ev| {
        matches!(ev, TaskEvent::PermissionRequested { .. })
    })
    .await;
    let TaskEvent::PermissionRequested { request_id, .. } = permission else {
        unreachable!()
    };
    core.approval_respond(&task.id, &request_id, "allow-once")
        .await
        .unwrap();
    wait_status(&core, &task.id, TaskStatus::Idle).await;
    core.task_prompt(&task.id, prompt("/plan")).await.unwrap();
    wait_status(&core, &task.id, TaskStatus::Idle).await;
    let seq = core.task_get(&task.id).await.unwrap().last_event_seq;
    core.task_prompt(&task.id, prompt("slow-cancel"))
        .await
        .unwrap();
    wait_event(&core, &task.id, seq, |ev| {
        matches!(ev, TaskEvent::MessageDelta { .. })
    })
    .await;
    core.task_cancel(&task.id).await.unwrap();
    wait_status(&core, &task.id, TaskStatus::Cancelled).await;

    println!("Agy ACP, file previews, rollback and index preservation passed");
    let mut spec = input(&ws.id, "ssh:wp46:codex", "SSH Codex");
    spec.use_worktree = true;
    spec.base_branch = Some(branch.into());
    let work = core.task_create(spec).await.unwrap();
    let wt = work.worktree.as_ref().unwrap();
    assert!(
        wt.path
            .starts_with(&format!("{}/braid/worktrees/", posix(&root.join("data"))))
    );
    assert_eq!(wt.base_branch, branch);
    let seq = core.task_get(&work.id).await.unwrap().last_event_seq;
    core.task_prompt(&work.id, prompt("approval"))
        .await
        .unwrap();
    let approve = wait_event(&core, &work.id, seq, |ev| {
        matches!(ev, TaskEvent::PermissionRequested { .. })
    })
    .await;
    let TaskEvent::PermissionRequested {
        request_id,
        options,
        ..
    } = approve
    else {
        unreachable!()
    };
    assert!(core.file_revert(&work.id, file).await.is_err());
    core.approval_respond(&work.id, &request_id, &options[0].id)
        .await
        .unwrap();
    wait_status(&core, &work.id, TaskStatus::Idle).await;
    let seq = core.task_get(&work.id).await.unwrap().last_event_seq;
    core.task_prompt(&work.id, prompt("file-edit"))
        .await
        .unwrap();
    wait_event(
        &core,
        &work.id,
        seq,
        |ev| matches!(ev, TaskEvent::MessageDelta { text, .. } if text.contains("effort=high")),
    )
    .await;
    wait_event(
        &core,
        &work.id,
        seq,
        |ev| matches!(ev, TaskEvent::FileChanged { path, .. } if path == "src/math.js"),
    )
    .await;
    wait_status(&core, &work.id, TaskStatus::Idle).await;
    let seq = core.task_get(&work.id).await.unwrap().last_event_seq;
    core.task_prompt(&work.id, prompt("/plan")).await.unwrap();
    wait_event(
        &core,
        &work.id,
        seq,
        |ev| matches!(ev, TaskEvent::ModeChanged { mode } if mode == "plan"),
    )
    .await;
    wait_status(&core, &work.id, TaskStatus::Idle).await;
    let seq = core.task_get(&work.id).await.unwrap().last_event_seq;
    core.task_prompt(&work.id, prompt("slow-cancel"))
        .await
        .unwrap();
    wait_event(
        &core,
        &work.id,
        seq,
        |ev| matches!(ev, TaskEvent::MessageDelta { text, .. } if text.contains("Starting long")),
    )
    .await;
    core.task_cancel(&work.id).await.unwrap();
    wait_status(&core, &work.id, TaskStatus::Cancelled).await;

    println!("Codex stdio, approval, effort, slash commands and cancel passed");
    ssh.checked_output(
        r#"cd -P "$1" && printf '%s\n' isolated > "$2""#,
        &[&wt.path, "isolated.txt"],
    )
    .await
    .unwrap_or_else(|err| {
        panic!(
            "cannot access {}: {err}; git worktree list: {}",
            wt.path,
            git(&repo, &["worktree", "list", "--porcelain"])
        )
    });

    assert!(!repo.join("isolated.txt").exists());
    core.worktree_commit(&work.id, "提交 ' with $(printf literal)")
        .await
        .unwrap();
    core.worktree_merge(&work.id, Some(MergeStrategy::Squash))
        .await
        .unwrap();
    assert_eq!(fs::read(repo.join("isolated.txt")).unwrap(), b"isolated\n");
    core.worktree_discard(&work.id, Some(true)).await.unwrap();
    assert!(
        ssh.output(r#"test ! -e "$1""#, &[&wt.path])
            .await
            .unwrap()
            .status
            .success()
    );

    let mut spec = input(&ws.id, "ssh:wp46:codex", "conflict");
    spec.use_worktree = true;
    let conflicting = core.task_create(spec).await.unwrap();
    let conflict_wt = conflicting.worktree.as_ref().unwrap();
    ssh.checked_output(
        r#"cd -P "$1" && printf '%s\n' 'branch change' > "$2""#,
        &[&conflict_wt.path, file],
    )
    .await
    .unwrap();
    core.worktree_commit(&conflicting.id, "branch edits")
        .await
        .unwrap();
    fs::write(repo.join(file), "main change\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-m", "main edits"]);
    assert!(
        core.worktree_merge(&conflicting.id, None)
            .await
            .unwrap_err()
            .message
            .contains("冲突")
    );
    assert_eq!(fs::read(repo.join(file)).unwrap(), b"main change\n");
    assert!(git(&repo, &["status", "--porcelain"]).is_empty());
    core.task_delete(&conflicting.id).await.unwrap();
    assert!(
        ssh.output(r#"test ! -e "$1""#, &[&conflict_wt.path])
            .await
            .unwrap()
            .status
            .success()
    );

    // Remote SSH agents can also run in project-free (scratch) sessions using $HOME/.braid/scratch.
    let scratch_spec = input("", "ssh:wp46:codex", "SSH Scratch Codex");
    let scratch_task = core.task_create(scratch_spec).await.unwrap();
    let expected_remote_scratch = posix(&root.join("home").join(".braid").join("scratch"));
    assert_eq!(
        scratch_task.workspace_id,
        braid_core::workspace::SCRATCH_WORKSPACE_ID
    );
    assert_eq!(scratch_task.cwd, expected_remote_scratch);
    assert!(root.join("home").join(".braid").join("scratch").is_dir());
    assert!(scratch_task.worktree.is_none());
    let seq = core
        .task_get(&scratch_task.id)
        .await
        .unwrap()
        .last_event_seq;
    core.task_prompt(&scratch_task.id, prompt("hello scratch remote"))
        .await
        .unwrap();
    wait_status(&core, &scratch_task.id, TaskStatus::Idle).await;
    assert!(
        core.task_get(&scratch_task.id)
            .await
            .unwrap()
            .last_event_seq
            > seq
    );
    let handed = core
        .task_handoff(braid_protocol::HandoffTaskInput {
            source_task_id: scratch_task.id.clone(),
            target_provider: "ssh:wp46:agy".into(),
            title: Some("SSH Scratch Handoff".into()),
            model: None,
            mode: None,
            effort: None,
            approval_policy: ApprovalPolicy::Ask,
            worktree_mode: braid_protocol::HandoffWorktreeMode::Reuse,
            handoff_prompt: "continue on agy".into(),
        })
        .await
        .unwrap();
    assert_eq!(
        handed.workspace_id,
        braid_core::workspace::SCRATCH_WORKSPACE_ID
    );
    assert_eq!(handed.cwd, expected_remote_scratch);
    wait_status(&core, &handed.id, TaskStatus::Idle).await;

    let seq = core.task_get(&task.id).await.unwrap().last_event_seq;
    core.task_prompt(&task.id, prompt("disconnect"))
        .await
        .unwrap();
    wait_event(&core, &task.id, seq, |ev| matches!(ev, TaskEvent::Notice { message, .. } if message.contains("SSH") && message.contains("断开"))).await;
    assert!(store.ssh_hosts().delete("other").await.unwrap());
    core.shutdown().await;
    agy.shutdown_pool().await;
    codex.shutdown_pool().await;
    println!(
        "WP-46 fake SSH: transport, both provider channels, snapshots, diff/revert, file confinement, worktrees and disconnect passed"
    );
}
