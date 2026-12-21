use braid_core::ssh::Ssh;
use braid_git::Git;
use braid_protocol::SshHostConfig;

#[tokio::test]
#[ignore = "requires a configured OpenSSH alias and POSIX working directory"]
async fn real_ssh_read_only_smoke() {
    let host = std::env::var("BRAID_TEST_SSH_HOST").expect("set BRAID_TEST_SSH_HOST");
    let dir = std::env::var("BRAID_TEST_SSH_DIR").expect("set BRAID_TEST_SSH_DIR");
    let ssh = Ssh::new(SshHostConfig {
        id: "smoke".into(),
        name: "SSH smoke".into(),
        host,
        enabled: true,
        port: None,
        user: None,
        identity_file: None,
        extra_ssh_args: vec![],
        default_remote_root: None,
        agy_command: None,
        codex_command: None,
        opencode_command: None,
        pi_command: None,
        claude_command: None,
    })
    .unwrap();
    let result = ssh.test().await;
    assert!(result.reachable, "{:?}", result.error);
    assert!(
        matches!(result.os.as_deref(), Some("Linux" | "Darwin")),
        "{result:?}"
    );
    let dir = ssh.canonical_dir(Some(&dir)).await.unwrap();
    let git = Git::over_ssh(ssh);
    if git.is_repo(std::path::Path::new(&dir)).await {
        git.list_branches(std::path::Path::new(&dir)).await.unwrap();
    }
}
