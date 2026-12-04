mod common;

use std::fs;

use braid_git::DiffTarget;
use braid_protocol::FileChangeKind;
use common::TestRepo;

#[tokio::test]
async fn status_reports_branch_tracking_and_changes() {
    let repo = TestRepo::new("状态 repo with spaces").await;
    repo.write("tracked.txt", "base\n");
    repo.commit_all("base");

    let remote = repo.path.parent().unwrap().join("远端 remote.git");
    let output = std::process::Command::new(repo.git.executable())
        .args(["init", "--bare", "--quiet"])
        .arg(&remote)
        .stdin(std::process::Stdio::null())
        .output()
        .expect("create bare remote");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let remote_text = remote.to_string_lossy().into_owned();
    repo.git_ok(&["remote", "add", "origin", remote_text.as_str()]);
    repo.git_ok(&["push", "--quiet", "--set-upstream", "origin", "HEAD"]);

    repo.write("ahead.txt", "ahead\n");
    repo.commit_all("ahead");
    repo.write("tracked.txt", "changed\n");
    repo.write("未跟踪 文件.txt", "new\n");

    assert!(repo.git.is_repo(&repo.path).await);
    assert_eq!(
        fs::canonicalize(repo.git.repo_root(&repo.path).await.unwrap()).unwrap(),
        fs::canonicalize(&repo.path).unwrap()
    );
    let status = repo.git.status(&repo.path).await.unwrap();
    assert!(status.branch.is_some());
    assert_eq!((status.ahead, status.behind), (1, 0));
    assert_eq!(status.changed, 1);
    assert_eq!(status.untracked, 1);
    assert!(!status.is_worktree);

    assert!(!repo.git.is_repo(repo.path.parent().unwrap()).await);
}

#[tokio::test]
async fn snapshots_leave_user_status_and_index_unchanged() {
    let repo = TestRepo::new("快照 index 隔离").await;
    repo.write("tracked.txt", "base\n");
    repo.commit_all("base");
    let original = repo.git.snapshot(&repo.path).await.unwrap();

    repo.write("tracked.txt", "staged\n");
    repo.git_ok(&["add", "tracked.txt"]);
    repo.write("tracked.txt", "working tree\n");
    repo.write("untracked 中文.txt", "new\n");

    let status_before = repo.raw_status();
    let index_before = repo.index_state();
    repo.git.snapshot(&repo.path).await.unwrap();
    assert_eq!(repo.raw_status(), status_before);
    assert_eq!(repo.index_state(), index_before);
    assert_eq!(
        repo.git_ok(&["show", ":tracked.txt"]),
        b"staged\n",
        "the staged blob must still be what the user's index contains"
    );

    let status_before_diff = repo.raw_status();
    let index_before_diff = repo.index_state();
    let changes = repo
        .git
        .diff_summary(&repo.path, &original, DiffTarget::WorkingDir)
        .await
        .unwrap();
    assert_eq!(changes.len(), 2);
    assert_eq!(repo.raw_status(), status_before_diff);
    assert_eq!(repo.index_state(), index_before_diff);
}

#[tokio::test]
async fn diffs_and_restores_all_supported_file_kinds() {
    let repo = TestRepo::new("仓库 with 中文 and spaces").await;
    let rename_contents = (0..30)
        .map(|index| format!("line {index}"))
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    repo.write("modified.txt", "before\n");
    repo.write("deleted.txt", "delete me\n");
    repo.write("old name.txt", &rename_contents);
    repo.write("binary.dat", [0, 1, 2, 3, 0, 255]);
    repo.write(".gitignore", "*.log\nignored-dir/\n");
    repo.write("ignored.log", "base ignored\n");
    repo.write("ignored-dir/file.txt", "ignored\n");
    repo.commit_all("base");
    let baseline = repo.git.snapshot(&repo.path).await.unwrap();

    repo.write("modified.txt", "after\nsecond\n");
    repo.remove("deleted.txt");
    repo.rename("old name.txt", "新 名称.txt");
    let renamed = (0..30)
        .map(|index| {
            if index == 0 {
                "changed line 0".to_owned()
            } else {
                format!("line {index}")
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    repo.write("新 名称.txt", &renamed);
    repo.write("binary.dat", [0, 1, 9, 3, 0, 255]);
    repo.write("中文 未跟踪.txt", "你好\n");
    repo.write("ignored.log", "changed ignored\n");
    repo.write("ignored-dir/new.txt", "ignored new\n");

    let working = repo
        .git
        .diff_summary(&repo.path, &baseline, DiffTarget::WorkingDir)
        .await
        .unwrap();
    let end = repo.git.snapshot(&repo.path).await.unwrap();
    let tree = repo
        .git
        .diff_summary(&repo.path, &baseline, DiffTarget::Tree(end.clone()))
        .await
        .unwrap();
    assert_eq!(working, tree);
    assert_eq!(working.len(), 5, "{working:#?}");

    let modified = summary(&working, "modified.txt");
    assert_eq!(modified.change, FileChangeKind::Modified);
    assert_eq!((modified.additions, modified.deletions), (2, 1));
    assert!(!modified.binary);

    let deleted = summary(&working, "deleted.txt");
    assert_eq!(deleted.change, FileChangeKind::Deleted);
    assert_eq!((deleted.additions, deleted.deletions), (0, 1));

    let renamed_summary = summary(&working, "新 名称.txt");
    assert_eq!(
        renamed_summary.change,
        FileChangeKind::Renamed {
            from: "old name.txt".into()
        }
    );
    assert_eq!(
        (renamed_summary.additions, renamed_summary.deletions),
        (1, 1)
    );

    let added = summary(&working, "中文 未跟踪.txt");
    assert_eq!(added.change, FileChangeKind::Added);
    assert_eq!((added.additions, added.deletions), (1, 0));

    let binary = summary(&working, "binary.dat");
    assert_eq!(binary.change, FileChangeKind::Modified);
    assert!(binary.binary);
    assert_eq!((binary.additions, binary.deletions), (0, 0));
    assert!(!working.iter().any(|entry| entry.path.contains("ignored")));

    let modified_file = repo
        .git
        .diff_file(
            &repo.path,
            &baseline,
            DiffTarget::Tree(end.clone()),
            "modified.txt",
        )
        .await
        .unwrap();
    assert_eq!(modified_file.old_text.as_deref(), Some("before\n"));
    assert_eq!(modified_file.new_text.as_deref(), Some("after\nsecond\n"));
    assert!(modified_file.unified.contains("-before"));
    assert!(modified_file.unified.contains("+after"));
    assert!(modified_file.unified.contains("+second"));

    let added_file = repo
        .git
        .diff_file(
            &repo.path,
            &baseline,
            DiffTarget::Tree(end.clone()),
            "中文 未跟踪.txt",
        )
        .await
        .unwrap();
    assert_eq!(added_file.old_text, None);
    assert_eq!(added_file.new_text.as_deref(), Some("你好\n"));

    let deleted_file = repo
        .git
        .diff_file(
            &repo.path,
            &baseline,
            DiffTarget::Tree(end.clone()),
            "deleted.txt",
        )
        .await
        .unwrap();
    assert_eq!(deleted_file.old_text.as_deref(), Some("delete me\n"));
    assert_eq!(deleted_file.new_text, None);

    let renamed_file = repo
        .git
        .diff_file(
            &repo.path,
            &baseline,
            DiffTarget::Tree(end.clone()),
            "新 名称.txt",
        )
        .await
        .unwrap();
    assert_eq!(
        renamed_file.old_text.as_deref(),
        Some(rename_contents.as_str())
    );
    assert_eq!(renamed_file.new_text.as_deref(), Some(renamed.as_str()));
    assert!(
        renamed_file.unified.contains("rename from old name.txt"),
        "{}",
        renamed_file.unified
    );

    let binary_file = repo
        .git
        .diff_file(
            &repo.path,
            &baseline,
            DiffTarget::Tree(end.clone()),
            "binary.dat",
        )
        .await
        .unwrap();
    assert!(binary_file.binary);
    assert_eq!(binary_file.old_text, None);
    assert_eq!(binary_file.new_text, None);
    assert!(binary_file.unified.contains("Binary files"));

    assert_eq!(
        repo.git
            .read_file_at(&repo.path, &baseline, "modified.txt")
            .await
            .unwrap()
            .as_deref(),
        Some(b"before\n".as_slice())
    );
    assert_eq!(
        repo.git
            .read_file_at(&repo.path, &baseline, "missing.txt")
            .await
            .unwrap(),
        None
    );

    repo.git
        .restore_file(&repo.path, &baseline, "modified.txt")
        .await
        .unwrap();
    assert_eq!(repo.read("modified.txt"), b"before\n");
    repo.git
        .restore_file(&repo.path, &baseline, "deleted.txt")
        .await
        .unwrap();
    assert_eq!(repo.read("deleted.txt"), b"delete me\n");
    repo.git
        .restore_file(&repo.path, &baseline, "中文 未跟踪.txt")
        .await
        .unwrap();
    assert!(!repo.exists("中文 未跟踪.txt"));
}

#[tokio::test]
async fn empty_repository_can_be_snapshotted_and_diffed() {
    let repo = TestRepo::new("空仓库 with spaces").await;
    assert!(repo.git.is_repo(&repo.path).await);
    assert!(!repo.exists(".git/index"));

    let empty = repo.git.snapshot(&repo.path).await.unwrap();
    assert_eq!(empty.len(), 40);
    assert!(!repo.exists(".git/index"));

    repo.write(".gitignore", "*.log\n");
    repo.write("中文 文件.txt", "第一版\n");
    repo.write("ignored.log", "ignored\n");
    let first = repo.git.snapshot(&repo.path).await.unwrap();
    assert_eq!(
        repo.git
            .read_file_at(&repo.path, &first, "中文 文件.txt")
            .await
            .unwrap()
            .as_deref(),
        Some("第一版\n".as_bytes())
    );

    repo.write("中文 文件.txt", "第二版\n");
    repo.write("added.txt", "new\n");
    let changes = repo
        .git
        .diff_summary(&repo.path, &first, DiffTarget::WorkingDir)
        .await
        .unwrap();
    assert_eq!(changes.len(), 2);
    assert_eq!(
        summary(&changes, "中文 文件.txt").change,
        FileChangeKind::Modified
    );
    assert_eq!(summary(&changes, "added.txt").change, FileChangeKind::Added);
    assert!(!changes.iter().any(|entry| entry.path == "ignored.log"));
    assert!(!repo.exists(".git/index"));
}

#[tokio::test]
async fn files_over_two_megabytes_only_return_the_unified_diff() {
    let repo = TestRepo::new("大文件 with spaces").await;
    let large = "a".repeat(2 * 1024 * 1024 + 1);
    repo.write("large.txt", &large);
    repo.commit_all("large base");
    let baseline = repo.git.snapshot(&repo.path).await.unwrap();

    let mut changed = large;
    changed.replace_range(..1, "b");
    repo.write("large.txt", &changed);
    let diff = repo
        .git
        .diff_file(&repo.path, &baseline, DiffTarget::WorkingDir, "large.txt")
        .await
        .unwrap();
    assert!(!diff.binary);
    assert_eq!(diff.old_text, None);
    assert_eq!(diff.new_text, None);
    assert!(!diff.unified.is_empty());
}

fn summary<'a>(
    changes: &'a [braid_protocol::FileDiffSummary],
    path: &str,
) -> &'a braid_protocol::FileDiffSummary {
    changes
        .iter()
        .find(|change| change.path == path)
        .unwrap_or_else(|| panic!("missing diff summary for {path}: {changes:#?}"))
}
