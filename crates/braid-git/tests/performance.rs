mod common;

use std::{path::Path, time::Instant};

use braid_git::DiffTarget;
use common::TestRepo;

#[tokio::test]
#[ignore = "hardware-dependent benchmark; run explicitly with --ignored --nocapture"]
async fn thousand_file_changes_snapshot_and_diff() {
    let repo = TestRepo::new_in(
        "performance repo with spaces",
        Path::new(env!("CARGO_TARGET_TMPDIR")),
    )
    .await;
    for index in 0..1000 {
        repo.write(
            &format!("directory {}/file {index}.txt", index % 20),
            format!("before {index}\n"),
        );
    }
    repo.commit_all("1000 files");
    let baseline = repo.git.snapshot(&repo.path).await.unwrap();
    for index in 0..1000 {
        repo.write(
            &format!("directory {}/file {index}.txt", index % 20),
            format!("after {index}\n"),
        );
    }

    let status = repo.raw_status();
    let index = repo.index_state();
    let started = Instant::now();
    let end = repo.git.snapshot(&repo.path).await.unwrap();
    let snapshot_elapsed = started.elapsed();
    let changes = repo
        .git
        .diff_summary(&repo.path, &baseline, DiffTarget::Tree(end))
        .await
        .unwrap();
    let elapsed = started.elapsed();
    eprintln!(
        "1000-file snapshot: {:.3}s, snapshot + diff_summary: {:.3}s",
        snapshot_elapsed.as_secs_f64(),
        elapsed.as_secs_f64(),
    );

    assert_eq!(changes.len(), 1000);
    assert!(
        changes
            .iter()
            .all(|change| !change.binary && change.additions == 1 && change.deletions == 1)
    );
    assert_eq!(repo.index_state(), index);
    assert_eq!(repo.raw_status(), status);
}
