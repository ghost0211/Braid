//! GitHub CLI adapter. No credential storage or direct network access.
use braid_git::Git;
use braid_protocol::{
    CreatePrInput, CreatePrResult, GitBranchTarget, GitHubAvailability as Availability,
    GitHubCheckLogResult, GitHubCheckRun, GitHubPrStatus, GitHubReviewComment, GitPushResult,
};
use serde_json::Value;
use std::{path::Path, process::Stdio, time::Duration};
use tokio::process::Command;

use crate::{
    error::{BraidError, Result},
    project_config::{LOG_LIMIT, log_tail, redact, tail},
    support::map_git_error,
};

const FIELDS: &str = "number,title,url,state,isDraft,reviewDecision,statusCheckRollup";
const THREADS: &str = r#"query($owner:String!,$repo:String!,$pr:Int!){
 repository(owner:$owner,name:$repo){pullRequest(number:$pr){
 reviewThreads(last:100){nodes{isResolved path line comments(last:1){nodes{author{login} body}}}}
 }}}"#;

fn error(reason: &str) -> BraidError {
    BraidError::new(BraidError::CONFLICT, reason)
}

struct Reply {
    ok: bool,
    stdout: String,
    truncated: bool,
}

trait Cli {
    async fn call(&self, cwd: &Path, args: &[&str]) -> std::io::Result<Reply>;
}

struct Gh;
impl Cli for Gh {
    async fn call(&self, cwd: &Path, args: &[&str]) -> std::io::Result<Reply> {
        let program = std::env::var_os("PATH")
            .into_iter()
            .flat_map(|paths| std::env::split_paths(&paths).collect::<Vec<_>>())
            .filter(|dir| dir.is_absolute())
            .map(|dir| dir.join(if cfg!(windows) { "gh.exe" } else { "gh" }))
            .find(|p| p.is_file())
            .ok_or(std::io::ErrorKind::NotFound)?;
        let mut command = Command::new(program);
        command
            .current_dir(cwd)
            .args(args)
            .env("GH_PROMPT_DISABLED", "1")
            .env("GH_HOST", "github.com")
            .env("GH_NO_UPDATE_NOTIFIER", "1")
            .env("GH_PAGER", "cat")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        let mut child = command.spawn()?;
        let pipe = child.stdout.take().unwrap();
        let limit = match args[0] {
            "run" => LOG_LIMIT * 2,
            "auth" => 0,
            _ => 2 * 1024 * 1024,
        };
        let (status, (bytes, truncated)) = tokio::time::timeout(Duration::from_secs(60), async {
            tokio::try_join!(child.wait(), tail(pipe, limit))
        })
        .await
        .map_err(|_| std::io::ErrorKind::TimedOut)??;
        Ok(Reply {
            ok: status.success(),
            stdout: String::from_utf8_lossy(&bytes).into_owned(),
            truncated,
        })
    }
}

fn run_id(link: &str, repo: &str) -> Option<String> {
    let link = link.to_ascii_lowercase();
    let path = link.strip_prefix(&format!(
        "https://github.com/{}/actions/runs/",
        repo.to_ascii_lowercase()
    ))?;
    let id = path.split(['/', '?', '#']).next()?;
    valid_id(id).then(|| id.to_owned())
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 20 && id.bytes().all(|c| c.is_ascii_digit())
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_default().to_owned()
}

fn comments(value: &Value) -> Option<Vec<GitHubReviewComment>> {
    let threads = value
        .pointer("/data/repository/pullRequest/reviewThreads/nodes")?
        .as_array()?;
    Some(
        threads
            .iter()
            .filter(|v| v["isResolved"] == false)
            .filter_map(|v| {
                let comment = v.pointer("/comments/nodes/0")?;
                Some(GitHubReviewComment {
                    author: text(&comment["author"]["login"]),
                    body: redact(comment["body"].as_str()?)
                        .chars()
                        .take(1200)
                        .collect(),
                    path: text(&v["path"]),
                    line: v["line"].as_u64().and_then(|n| n.try_into().ok()),
                })
            })
            .take(20)
            .collect(),
    )
}

fn check(v: &Value, repo: &str) -> GitHubCheckRun {
    GitHubCheckRun {
        name: v["name"]
            .as_str()
            .or(v["context"].as_str())
            .unwrap_or("CI")
            .into(),
        status: ["conclusion", "state", "status"]
            .iter()
            .find_map(|k| v[*k].as_str().filter(|s| !s.is_empty()))
            .unwrap_or("UNKNOWN")
            .to_ascii_uppercase(),
        run_id: ["detailsUrl", "targetUrl"]
            .iter()
            .find_map(|k| run_id(v[*k].as_str()?, repo)),
    }
}

async fn json(cli: &impl Cli, cwd: &Path, args: &[&str]) -> Option<Value> {
    let reply = cli.call(cwd, args).await.ok()?;
    if !reply.ok || reply.truncated {
        return None;
    }
    serde_json::from_str(&reply.stdout).ok()
}

async fn inspect(
    cli: &impl Cli,
    cwd: &Path,
    target: &GitBranchTarget,
    status: &mut GitHubPrStatus,
) -> Availability {
    match cli
        .call(cwd, &["auth", "status", "--hostname", "github.com"])
        .await
    {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Availability::MissingCli,
        Err(_) => return Availability::Unavailable,
        Ok(reply) if !reply.ok => return Availability::SignedOut,
        _ => {}
    }
    let repo = &target.repository;
    let Some(Value::Array(prs)) = json(
        cli,
        cwd,
        &[
            "pr",
            "list",
            "--repo",
            repo,
            "--head",
            &target.branch,
            "--state",
            "all",
            "--limit",
            "1",
            "--json",
            FIELDS,
        ],
    )
    .await
    else {
        return Availability::Unavailable;
    };
    let Some(pr) = prs.first() else {
        return Availability::NoPr;
    };
    let Some(number) = pr["number"].as_u64().and_then(|n| u32::try_from(n).ok()) else {
        return Availability::Unavailable;
    };
    status.number = Some(number);
    status.title = text(&pr["title"]);
    status.url = format!("https://github.com/{repo}/pull/{number}");
    status.state = text(&pr["state"]);
    status.draft = pr["isDraft"].as_bool().unwrap_or_default();
    status.review_decision = pr["reviewDecision"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(String::from);
    status.checks = pr["statusCheckRollup"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|v| check(v, repo))
        .collect();
    let (owner, name) = repo.split_once('/').unwrap();
    if let Some(response) = json(
        cli,
        cwd,
        &[
            "api",
            "graphql",
            "-f",
            &format!("query={THREADS}"),
            "-f",
            &format!("owner={owner}"),
            "-f",
            &format!("repo={name}"),
            "-F",
            &format!("pr={number}"),
        ],
    )
    .await
        && let Some(items) = comments(&response)
    {
        status.comments = items;
        status.reviews_available = true;
    }
    Availability::Ready
}

async fn status_with(cli: &impl Cli, git: &Git, cwd: &Path) -> GitHubPrStatus {
    let mut status = GitHubPrStatus::default();
    let Some(repo) = git.github_origin(cwd).await else {
        return status;
    };
    let Ok(target) = git.github_target(cwd, repo).await else {
        status.availability = Availability::Detached;
        return status;
    };
    status.commits = git.commits_ahead(cwd).await.unwrap_or_default();
    status.availability = inspect(cli, cwd, &target, &mut status).await;
    status.target = Some(target);
    status
}

pub(crate) async fn status(git: &Git, cwd: &Path) -> GitHubPrStatus {
    status_with(&Gh, git, cwd).await
}

async fn verify(git: &Git, cwd: &Path, target: &GitBranchTarget) -> Result<()> {
    let stale = || error("Origin or branch changed. Refresh and try again.");
    let repo = git.github_origin(cwd).await.ok_or_else(stale)?;
    if &git.github_target(cwd, repo).await.map_err(map_git_error)? != target {
        return Err(stale());
    }
    Ok(())
}

async fn failed_log(
    cli: &impl Cli,
    cwd: &Path,
    repo: &str,
    id: &str,
) -> Result<GitHubCheckLogResult> {
    if !valid_id(id) {
        return Err(error("Invalid run ID"));
    }
    let reply = cli
        .call(cwd, &["run", "view", id, "--log-failed", "--repo", repo])
        .await
        .ok()
        .filter(|r| r.ok)
        .ok_or_else(|| error("Could not load failed jobs from GitHub Actions."))?;
    let (output, truncated) = log_tail(&reply.stdout, reply.truncated);
    Ok(GitHubCheckLogResult { output, truncated })
}

pub(crate) async fn log(
    git: &Git,
    cwd: &Path,
    target: &GitBranchTarget,
    id: &str,
) -> Result<GitHubCheckLogResult> {
    verify(git, cwd, target).await?;
    failed_log(&Gh, cwd, &target.repository, id).await
}

pub(crate) async fn push(git: &Git, cwd: &Path, target: &GitBranchTarget) -> Result<GitPushResult> {
    tokio::time::timeout(Duration::from_secs(120), git.push_confirmed(cwd, target))
        .await
        .map_err(|_| error("Push timed out. Refresh before retrying."))?
        .map_err(map_git_error)?;
    Ok(GitPushResult {
        branch: target.branch.clone(),
    })
}

pub(crate) async fn create(git: &Git, cwd: &Path, input: &CreatePrInput) -> Result<CreatePrResult> {
    verify(git, cwd, &input.target).await?;
    git.check_literal_branch(cwd, &input.base)
        .await
        .map_err(map_git_error)?;
    if input.title.trim().is_empty()
        || input.title.chars().any(char::is_control)
        || input.base == input.target.branch
    {
        return Err(error("Invalid PR base or title"));
    }
    // Explicit --head prevents gh from offering to fork/push the branch.
    let repo = &input.target.repository;
    let mut args = vec![
        "pr",
        "create",
        "--repo",
        repo,
        "--head",
        &input.target.branch,
        "--base",
        &input.base,
        "--title",
        &input.title,
        "--body",
        &input.body,
    ];
    if input.draft {
        args.push("--draft");
    }
    let reply = Gh
        .call(cwd, &args)
        .await
        .ok()
        .filter(|r| r.ok)
        .ok_or_else(|| {
            error("Could not create PR. Verify the branch has been pushed and check permissions.")
        })?;
    let url = reply.stdout.trim();
    if !url
        .to_ascii_lowercase()
        .strip_prefix(&format!(
            "https://github.com/{}/pull/",
            repo.to_ascii_lowercase()
        ))
        .is_some_and(valid_id)
    {
        return Err(error(
            "Unexpected response. Refresh PR status before retrying.",
        ));
    }
    Ok(CreatePrResult { url: url.into() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io;

    struct FakeGh(Availability);
    impl Cli for FakeGh {
        async fn call(&self, cwd: &Path, args: &[&str]) -> io::Result<Reply> {
            assert!(cwd.ends_with("中文 项目"));
            let stdout = match args {
                ["auth", ..] if self.0 == Availability::MissingCli => {
                    return Err(io::ErrorKind::NotFound.into());
                }
                ["auth", ..] => String::new(),
                ["pr", "list", ..] if self.0 == Availability::NoPr => "[]".into(),
                ["pr", "list", ..] if self.0 == Availability::Unavailable => "invalid".into(),
                ["pr", "list", "--repo", "demo/test", "--head", "feature", ..] => r#"[{
                    "number":23,"title":"验证","state":"OPEN","isDraft":true,
                    "reviewDecision":"CHANGES_REQUESTED","statusCheckRollup":[
                        {"name":"lint","conclusion":"FAILURE",
                         "detailsUrl":"https://github.com/Demo/Test/actions/runs/123/job/4"},
                        {"context":"build","state":"PENDING"}
                    ]
                }]"#
                .into(),
                ["api", "graphql", ..] => r#"{"data":{"repository":{"pullRequest":{
                    "reviewThreads":{"nodes":[{"isResolved":true},
                        {"isResolved":false,"path":"src/x","line":42,"comments":{
                            "nodes":[{"author":{"login":"dev"},"body":"fix this"}]
                        }}
                    ]}
                }}}}"#
                    .into(),
                ["run", "view", "123", "--log-failed", "--repo", "demo/test"] => format!(
                    "{}\nAuthorization: Bearer sample\nghp_sample\nAPI_KEY = sample\nfailed",
                    "中".repeat(5000)
                ),
                _ => panic!("unexpected command {args:?}"),
            };
            Ok(Reply {
                ok: self.0 != Availability::SignedOut,
                stdout,
                truncated: false,
            })
        }
    }

    #[tokio::test]
    async fn fake_gh_log_filtered_bounded_and_validated() {
        let cwd = Path::new("中文 项目");
        let gh = FakeGh(Availability::Ready);
        assert!(failed_log(&gh, cwd, "demo/test", "--help").await.is_err());
        let log = failed_log(&gh, cwd, "demo/test", "123").await.unwrap();
        assert!(log.truncated && log.output.len() <= LOG_LIMIT && log.output.ends_with("failed"));
        assert!(!log.output.contains("sample"));
    }

    #[tokio::test]
    async fn fake_gh_degrades_and_reads_pr_in_local_repo() {
        let temp = tempfile::tempdir().unwrap();
        let cwd = temp.path().join("中文 项目");
        std::fs::create_dir(&cwd).unwrap();
        let git = Git::detect().await.unwrap();
        let run = |args: &[&str]| {
            let out = std::process::Command::new(git.executable())
                .current_dir(&cwd)
                .args(args)
                .output()
                .unwrap();
            assert!(out.status.success(), "{:?}", out.stderr);
        };
        run(&["init", "-b", "feature"]);
        run(&[
            "-c",
            "user.name=Demo",
            "-c",
            "user.email=a@example.org",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "first",
        ]);
        assert_eq!(
            status_with(&FakeGh(Availability::Ready), &git, &cwd)
                .await
                .availability,
            Availability::NotGitHub
        );
        run(&[
            "remote",
            "add",
            "origin",
            "https://github.com/demo/test.git",
        ]);
        for state in [
            Availability::MissingCli,
            Availability::SignedOut,
            Availability::NoPr,
            Availability::Unavailable,
            Availability::Ready,
        ] {
            let s = status_with(&FakeGh(state), &git, &cwd).await;
            assert_eq!(s.availability, state);
            if state == Availability::Ready {
                assert!(s.draft && s.reviews_available);
                assert_eq!(s.number, Some(23));
                assert_eq!(s.review_decision.as_deref(), Some("CHANGES_REQUESTED"));
                assert_eq!(s.checks[0].run_id.as_deref(), Some("123"));
                assert_eq!(s.checks[0].status, "FAILURE");
                assert_eq!(s.checks[1].status, "PENDING");
                assert_eq!(s.comments.len(), 1);
                assert_eq!(s.comments[0].body, "fix this");
                assert!(s.commits[0].contains("first"));
                let mut stale = s.target.unwrap();
                stale.head.clear();
                assert!(verify(&git, &cwd, &stale).await.is_err());
            }
        }
        for branch in ["-u", "main\nother", "@{-1}", "bad branch"] {
            assert!(git.check_literal_branch(&cwd, branch).await.is_err());
        }
    }
}
