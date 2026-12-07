mod common;

use std::fs;

use braid_git::GitError;
use common::TestRepo;

#[tokio::test]
async fn list_branches_orders_current_first_and_tracks_dirty_and_detached_head() {
    let repo = TestRepo::new("分支 测试 仓库").await;
    repo.write("README.md", "# base\n");
    repo.commit_all("initial commit");

    let initial_list = repo
        .git
        .list_branches(&repo.path)
        .await
        .expect("list initial branches");
    let initial_branch = initial_list
        .current
        .clone()
        .expect("initial branch should be present");
    assert_eq!(initial_list.detached_head, None);
    assert!(!initial_list.is_dirty);
    assert_eq!(initial_list.branches, vec![initial_branch.clone()]);

    // Create two extra branches with distinct commits.
    repo.git_ok(&["checkout", "-b", "feat/alpha"]);
    repo.write("alpha.txt", "alpha\n");
    repo.commit_all("add alpha");

    repo.git_ok(&["checkout", "-b", "feat/中文-beta"]);
    repo.write("beta.txt", "beta\n");
    repo.commit_all("add beta");

    // Switch back to initial branch; current must still be pinned first even though newer commits exist on other branches.
    repo.git_ok(&["checkout", &initial_branch]);
    let list = repo
        .git
        .list_branches(&repo.path)
        .await
        .expect("list branches");
    assert_eq!(list.current.as_deref(), Some(initial_branch.as_str()));
    assert_eq!(
        list.branches.first().map(String::as_str),
        Some(initial_branch.as_str())
    );
    assert!(list.branches.contains(&"feat/alpha".to_owned()));
    assert!(list.branches.contains(&"feat/中文-beta".to_owned()));
    assert!(!list.is_dirty);

    // Dirty working tree should flip is_dirty to true.
    repo.write("untracked.txt", "dirty\n");
    let dirty_list = repo
        .git
        .list_branches(&repo.path)
        .await
        .expect("list dirty branches");
    assert!(dirty_list.is_dirty);
    repo.remove("untracked.txt");

    // Detached HEAD must clear `current` and populate `detached_head`.
    repo.git_ok(&["checkout", "--detach", "HEAD"]);
    let detached = repo
        .git
        .list_branches(&repo.path)
        .await
        .expect("list detached branches");
    assert_eq!(detached.current, None);
    assert!(
        detached
            .detached_head
            .as_deref()
            .is_some_and(|sha| sha.len() >= 7),
        "expected short commit sha for detached HEAD, got {:?}",
        detached.detached_head
    );
    assert_eq!(detached.branches.len(), 3);
}

#[tokio::test]
async fn checkout_branch_creates_switches_validates_and_never_discards_dirty_edits() {
    let repo = TestRepo::new("检出 保护 仓库").await;
    repo.write("shared.txt", "base content\n");
    repo.commit_all("base");

    let initial = repo
        .git
        .list_branches(&repo.path)
        .await
        .expect("initial")
        .current
        .expect("initial branch");

    // Reject invalid branch names.
    for bad in ["", "   ", "has space", "../escape", "-leading", "a..b"] {
        let err = repo
            .git
            .checkout_branch(&repo.path, bad, true)
            .await
            .expect_err(&format!("expected invalid branch error for {bad:?}"));
        assert!(
            matches!(err, GitError::InvalidBranch { .. }),
            "unexpected error for {bad:?}: {err:?}"
        );
    }

    // Create and checkout a new branch (including Chinese characters).
    let created = repo
        .git
        .checkout_branch(&repo.path, "feat/中文分支", true)
        .await
        .expect("create and checkout branch");
    assert_eq!(created.current.as_deref(), Some("feat/中文分支"));
    assert_eq!(
        created.branches.first().map(String::as_str),
        Some("feat/中文分支")
    );

    // Duplicate create fails with BranchAlreadyExists.
    let dup_err = repo
        .git
        .checkout_branch(&repo.path, "feat/中文分支", true)
        .await
        .expect_err("duplicate branch should fail");
    assert!(matches!(dup_err, GitError::BranchAlreadyExists { .. }));

    // Switching to nonexistent branch fails with BranchNotFound.
    let missing_err = repo
        .git
        .checkout_branch(&repo.path, "does/not-exist", false)
        .await
        .expect_err("missing branch should fail");
    assert!(matches!(missing_err, GitError::BranchNotFound { .. }));

    // Commit a divergent edit on feat/中文分支, then create an uncommitted conflicting change.
    repo.write("shared.txt", "branch edit\n");
    repo.commit_all("edit on feature branch");

    repo.write("shared.txt", "precious uncommitted user edit\n");
    let conflict_err = repo
        .git
        .checkout_branch(&repo.path, &initial, false)
        .await
        .expect_err("conflicting dirty checkout must fail");
    assert!(
        matches!(conflict_err, GitError::CheckoutFailed { .. }),
        "expected CheckoutFailed, got {conflict_err:?}"
    );
    // Crucial guarantee: user's uncommitted edit is NEVER discarded.
    assert_eq!(
        String::from_utf8(repo.read("shared.txt")).unwrap(),
        "precious uncommitted user edit\n"
    );
    let after_fail = repo.git.list_branches(&repo.path).await.unwrap();
    assert_eq!(after_fail.current.as_deref(), Some("feat/中文分支"));
    assert!(after_fail.is_dirty);
}

#[tokio::test]
async fn worktree_add_with_explicit_base_branch_starts_from_that_branch() {
    let repo = TestRepo::new("worktree 基线 测试").await;
    repo.write("marker.txt", "from main\n");
    repo.commit_all("main commit");

    let main_branch = repo
        .git
        .list_branches(&repo.path)
        .await
        .unwrap()
        .current
        .unwrap();

    repo.git
        .checkout_branch(&repo.path, "release/v1", true)
        .await
        .expect("create release branch");
    repo.write("marker.txt", "from release/v1\n");
    repo.commit_all("release commit");

    // Switch back to main before spawning a worktree rooted on release/v1.
    repo.git
        .checkout_branch(&repo.path, &main_branch, false)
        .await
        .expect("back to main");
    assert_eq!(
        String::from_utf8(repo.read("marker.txt")).unwrap(),
        "from main\n"
    );

    let wt_parent = tempfile::tempdir().unwrap();
    let wt_dir = wt_parent.path().join("wt release");
    let info = repo
        .git
        .worktree_add(&repo.path, &wt_dir, "braid/from-release", "release/v1")
        .await
        .expect("worktree_add from release/v1");
    assert_eq!(info.branch, "braid/from-release");
    assert_eq!(
        fs::read_to_string(wt_dir.join("marker.txt")).unwrap(),
        "from release/v1\n"
    );
    // Main repo remains unchanged on main_branch.
    assert_eq!(
        String::from_utf8(repo.read("marker.txt")).unwrap(),
        "from main\n"
    );
}
