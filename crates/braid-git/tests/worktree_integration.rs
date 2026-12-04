mod common;

use std::fs;

use braid_git::{DiffTarget, GitError};
use braid_protocol::{FileChangeKind, MergeStrategy};
use common::TestRepo;

#[tokio::test]
async fn three_worktrees_isolate_concurrent_edits_with_chinese_and_space_paths() {
    let repo = TestRepo::new("中文 仓库 repo").await;
    repo.write("shared/说明 文档.txt", "line 1\nline 2\nline 3\n");
    repo.write("README.md", "# root\n");
    repo.commit_all("initial commit");

    let wt_parent = tempfile::tempdir().expect("create worktree container");
    let wt_root = wt_parent.path().join("隔离 目录");

    let mut infos = Vec::new();
    let mut baselines = Vec::new();

    for idx in 1..=3 {
        let wt_path = wt_root.join(format!("任务 工作区 {idx}"));
        let branch = format!("braid/任务-{idx}");
        let info = repo
            .git
            .worktree_add(&repo.path, &wt_path, &branch, "HEAD")
            .await
            .expect("create worktree");
        assert_eq!(info.branch, branch);
        assert!(!info.base_commit.is_empty());

        let status = repo
            .git
            .status(std::path::Path::new(&info.path))
            .await
            .expect("worktree status");
        assert!(status.is_worktree);
        assert_eq!(status.branch.as_deref(), Some(branch.as_str()));

        let baseline = repo
            .git
            .snapshot(std::path::Path::new(&info.path))
            .await
            .expect("baseline snapshot");
        infos.push(info);
        baselines.push(baseline);
    }

    let listed = repo
        .git
        .worktree_list(&repo.path)
        .await
        .expect("list worktrees");
    assert_eq!(listed.len(), 4, "main + 3 linked worktrees");

    // Each worktree edits the exact same file with distinct content and adds a private file.
    for (idx, info) in infos.iter().enumerate() {
        let n = idx + 1;
        let wt_dir = std::path::Path::new(&info.path);
        fs::write(
            wt_dir.join("shared/说明 文档.txt"),
            format!("line 1\nfrom worktree {n}\nline 3\n"),
        )
        .expect("modify shared file");
        fs::write(
            wt_dir.join(format!("only_{n}.txt")),
            format!("private to {n}\n"),
        )
        .expect("write private file");
    }

    // Source repo must remain completely unmodified.
    assert_eq!(
        String::from_utf8(repo.read("shared/说明 文档.txt")).unwrap(),
        "line 1\nline 2\nline 3\n"
    );
    assert!(!repo.exists("only_1.txt"));

    // Each worktree's diff only shows its own edits.
    for (idx, (info, baseline)) in infos.iter().zip(baselines.iter()).enumerate() {
        let n = idx + 1;
        let wt_dir = std::path::Path::new(&info.path);
        let summary = repo
            .git
            .diff_summary(wt_dir, baseline, DiffTarget::WorkingDir)
            .await
            .expect("diff summary");
        assert_eq!(summary.len(), 2);
        assert!(summary.iter().any(
            |item| item.path == format!("only_{n}.txt") && item.change == FileChangeKind::Added
        ));
        assert!(
            summary
                .iter()
                .any(|item| item.path == "shared/说明 文档.txt"
                    && item.change == FileChangeKind::Modified)
        );

        let file_diff = repo
            .git
            .diff_file(
                wt_dir,
                baseline,
                DiffTarget::WorkingDir,
                "shared/说明 文档.txt",
            )
            .await
            .expect("diff file");
        assert_eq!(
            file_diff.new_text.as_deref(),
            Some(format!("line 1\nfrom worktree {n}\nline 3\n").as_str())
        );
    }

    // Cleanup all 3 worktrees and branches.
    for info in &infos {
        let wt_dir = std::path::Path::new(&info.path);
        repo.git
            .worktree_remove(&repo.path, wt_dir, true)
            .await
            .expect("remove dirty worktree");
        assert!(!wt_dir.exists(), "worktree directory should be removed");
        let deleted = repo
            .git
            .delete_branch(&repo.path, &info.branch, true)
            .await
            .expect("delete branch");
        assert!(deleted);
        // Second delete is idempotent and returns false.
        let deleted_again = repo
            .git
            .delete_branch(&repo.path, &info.branch, true)
            .await
            .expect("delete branch idempotent");
        assert!(!deleted_again);
    }

    let remaining = repo.git.worktree_list(&repo.path).await.unwrap();
    assert_eq!(remaining.len(), 1);
}

#[tokio::test]
async fn clean_merges_support_no_ff_and_squash_strategies() {
    let repo = TestRepo::new("merge clean 仓库").await;
    repo.write("app.txt", "base\n");
    repo.commit_all("base");

    let wt_parent = tempfile::tempdir().unwrap();

    // --- 1. NoFf merge ---
    let wt1_path = wt_parent.path().join("wt noff");
    let wt1 = repo
        .git
        .worktree_add(&repo.path, &wt1_path, "braid/feat-noff", "HEAD")
        .await
        .unwrap();
    fs::write(
        std::path::Path::new(&wt1.path).join("noff.txt"),
        "from noff\n",
    )
    .unwrap();
    let sha1 = repo
        .git
        .commit_all(std::path::Path::new(&wt1.path), "feat: add noff file")
        .await
        .unwrap();
    assert_eq!(sha1.len(), 40);

    // Committing again on clean tree yields NothingToCommit.
    let err = repo
        .git
        .commit_all(std::path::Path::new(&wt1.path), "empty")
        .await
        .unwrap_err();
    assert!(matches!(err, GitError::NothingToCommit));

    let noff_outcome = repo
        .git
        .merge_into(&repo.path, &wt1.branch, MergeStrategy::NoFf)
        .await
        .unwrap();
    assert!(!noff_outcome.already_up_to_date);
    assert_eq!(noff_outcome.strategy, MergeStrategy::NoFf);
    assert_eq!(repo.read("noff.txt"), b"from noff\n");

    // Verify merge commit has 2 parents (true --no-ff).
    let parents =
        String::from_utf8(repo.git_ok(&["rev-list", "--parents", "-n", "1", "HEAD"])).unwrap();
    assert_eq!(
        parents.split_whitespace().count(),
        3,
        "HEAD + 2 parent commits for --no-ff merge"
    );

    // --- 2. Squash merge (2 commits in worktree -> 1 commit in source) ---
    let wt2_path = wt_parent.path().join("wt squash");
    let wt2 = repo
        .git
        .worktree_add(&repo.path, &wt2_path, "braid/feat-squash", "HEAD")
        .await
        .unwrap();
    fs::write(
        std::path::Path::new(&wt2.path).join("squash.txt"),
        "part 1\n",
    )
    .unwrap();
    repo.git
        .commit_all(std::path::Path::new(&wt2.path), "wip 1")
        .await
        .unwrap();
    fs::write(
        std::path::Path::new(&wt2.path).join("squash.txt"),
        "part 1\npart 2\n",
    )
    .unwrap();
    repo.git
        .commit_all(std::path::Path::new(&wt2.path), "wip 2")
        .await
        .unwrap();

    let squash_outcome = repo
        .git
        .merge_into(&repo.path, &wt2.branch, MergeStrategy::Squash)
        .await
        .unwrap();
    assert!(!squash_outcome.already_up_to_date);
    assert_eq!(squash_outcome.strategy, MergeStrategy::Squash);
    assert_eq!(repo.read("squash.txt"), b"part 1\npart 2\n");
    assert!(!repo.git.has_uncommitted_changes(&repo.path).await.unwrap());

    // Verify squash commit has exactly 1 parent.
    let squash_parents =
        String::from_utf8(repo.git_ok(&["rev-list", "--parents", "-n", "1", "HEAD"])).unwrap();
    assert_eq!(
        squash_parents.split_whitespace().count(),
        2,
        "HEAD + 1 parent commit for --squash merge"
    );

    repo.git
        .worktree_remove(&repo.path, std::path::Path::new(&wt1.path), true)
        .await
        .unwrap();
    repo.git
        .worktree_remove(&repo.path, std::path::Path::new(&wt2.path), true)
        .await
        .unwrap();
}

#[tokio::test]
async fn conflicting_merge_stops_safely_without_corrupting_source_workspace() {
    let repo = TestRepo::new("conflict 安全 仓库").await;
    repo.write("src/说明 文档.txt", "line 1\noriginal\nline 3\n");
    repo.write("untouched.txt", "keep me\n");
    repo.commit_all("initial");

    let wt_parent = tempfile::tempdir().unwrap();
    let wt_path = wt_parent.path().join("conflict wt");
    let wt = repo
        .git
        .worktree_add(&repo.path, &wt_path, "braid/conflict-branch", "HEAD")
        .await
        .unwrap();

    // Diverging edit on source main branch.
    repo.write("src/说明 文档.txt", "line 1\nmain version\nline 3\n");
    repo.commit_all("main edit");

    // Conflicting edit on worktree branch.
    fs::write(
        std::path::Path::new(&wt.path).join("src/说明 文档.txt"),
        "line 1\nworktree version\nline 3\n",
    )
    .unwrap();
    repo.git
        .commit_all(std::path::Path::new(&wt.path), "worktree edit")
        .await
        .unwrap();

    // Snapshot source state before merge attempt.
    let head_before = repo.git_ok(&["rev-parse", "HEAD"]);
    let status_before = repo.raw_status();
    let index_before = repo.index_state();
    let file_before = repo.read("src/说明 文档.txt");

    // Both NoFf and Squash must detect conflict and keep source 100% untouched.
    for strategy in [MergeStrategy::NoFf, MergeStrategy::Squash] {
        let err = repo
            .git
            .merge_into(&repo.path, &wt.branch, strategy)
            .await
            .expect_err("merge should report conflict");
        match err {
            GitError::MergeConflict { files, branch, .. } => {
                assert_eq!(branch, "braid/conflict-branch");
                assert_eq!(files, vec!["src/说明 文档.txt".to_owned()]);
            }
            other => panic!("expected MergeConflict, got {other:?}"),
        }

        assert_eq!(repo.git_ok(&["rev-parse", "HEAD"]), head_before);
        assert_eq!(repo.raw_status(), status_before);
        assert_eq!(repo.index_state().contents, index_before.contents);
        assert_eq!(repo.read("src/说明 文档.txt"), file_before);
        assert!(
            !repo
                .output(&["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])
                .status
                .success(),
            "MERGE_HEAD must not exist after safe conflict stop"
        );
    }

    // Dirty tracked file in source also blocks merge safely.
    repo.write("untouched.txt", "dirty local edit\n");
    let dirty_err = repo
        .git
        .merge_into(&repo.path, &wt.branch, MergeStrategy::NoFf)
        .await
        .unwrap_err();
    assert!(matches!(dirty_err, GitError::DirtyWorkingTree(_)));
    assert_eq!(repo.read("untouched.txt"), b"dirty local edit\n");

    repo.git
        .worktree_remove(&repo.path, std::path::Path::new(&wt.path), true)
        .await
        .unwrap();
    repo.git
        .delete_branch(&repo.path, &wt.branch, true)
        .await
        .unwrap();
}
