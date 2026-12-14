//! CLI and line-delimited JSON-RPC entry points for local orchestration.
mod client;
mod tools;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::io::{self, BufRead, Write};
use tools::{TOOLS, Tool};

const USAGE: &str = "braid [--json] <command>
  workspaces | providers | tasks [--workspace ID] [--status STATUS]
  create --workspace ID --provider ID --prompt TEXT [--model MODEL] [--effort LEVEL]
         [--worktree] [--base-branch BRANCH] [--approval-policy POLICY]
  status ID | prompt ID TEXT | wait ID [--timeout SECONDS] | diff ID [--file PATH]
  cancel ID | mcp";

/// Run a CLI command or serve MCP until stdin closes.
pub async fn run() -> Result<()> {
    let mut argv = std::env::args().skip(1).peekable();
    let mut compact = argv.next_if(|arg| arg == "--json").is_some();
    let command = argv.next().unwrap_or_else(|| "--help".into());
    if command == "mcp" {
        ensure!(argv.all(|arg| arg == "--json"), "Usage: braid mcp");
        return serve().await;
    }
    if matches!(command.as_str(), "--help" | "-h" | "help") {
        println!("{USAGE}");
        return Ok(());
    }
    let result = cli(&command, argv, &mut compact).await;
    match result {
        Ok(value) if compact => println!("{value}"),
        Ok(value) => println!("{}", serde_json::to_string_pretty(&value)?),
        Err(err) if compact => {
            eprintln!("{}", json!({"error":err.to_string()}));
            std::process::exit(1);
        }
        Err(err) => return Err(err),
    }
    Ok(())
}

async fn cli(
    command: &str,
    mut argv: impl Iterator<Item = String>,
    compact: &mut bool,
) -> Result<Value> {
    let tool = TOOLS
        .iter()
        .find(|tool| tool.command == command)
        .context(USAGE)?;
    let mut args = json!({});
    while let Some(arg) = argv.next() {
        let (key, value) = match arg.as_str() {
            "--json" => {
                *compact = true;
                continue;
            }
            "--worktree" => ("useWorktree", json!(true)),
            "--timeout" => (
                "timeout",
                json!(argv.next().context("Missing timeout")?.parse::<u64>()?),
            ),
            flag if flag.starts_with("--") => {
                let key = match flag {
                    "--workspace" => "workspaceId",
                    "--base-branch" => "baseBranch",
                    "--approval-policy" => "approvalPolicy",
                    "--file" => "path",
                    "--model" | "--effort" | "--provider" | "--status" | "--prompt" => &flag[2..],
                    _ => bail!(USAGE),
                };
                (key, json!(argv.next().context("Missing option value")?))
            }
            _ if args.get("taskId").is_none() => ("taskId", json!(arg)),
            _ if command == "prompt" => ("prompt", json!(arg)),
            _ => bail!(USAGE),
        };
        ensure!(args.get(key).is_none(), "Repeated argument {key}");
        args[key] = value;
    }
    tool.validate(&args)?;
    tool.execute(args).await
}

fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

async fn dispatch(request: Value) -> Option<Value> {
    let id = &request["id"];
    if request["jsonrpc"] != "2.0"
        || !request["method"].is_string()
        || !(id.is_string() || id.is_number() || id.is_null())
    {
        return Some(error(&Value::Null, -32600, "Invalid Request"));
    }
    // JSON-RPC notifications (including notifications/initialized) have no reply.
    request.get("id")?;
    let params = &request["params"];
    if request.get("params").is_some() && !params.is_object() {
        return Some(error(id, -32602, "Invalid params"));
    }
    let result = match request["method"].as_str()? {
        "initialize" => {
            const SUPPORTED: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
            let version = params["protocolVersion"]
                .as_str()
                .filter(|version| SUPPORTED.contains(version))
                .unwrap_or(SUPPORTED[0]);
            json!({"protocolVersion":version,"capabilities":{"tools":{"listChanged":false}},
                "serverInfo":{"name":"braid","version":crate::SERVER_VERSION}})
        }
        "ping" => json!({}),
        "tools/list" => json!({"tools":TOOLS.iter().map(Tool::schema).collect::<Vec<_>>()}),
        "tools/call" => {
            let Some(tool) = TOOLS.iter().find(|t| params["name"] == t.name) else {
                return Some(error(id, -32602, "Unknown tool"));
            };
            let args = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));
            if let Err(err) = tool.validate(&args) {
                return Some(error(id, -32602, &err.to_string()));
            }
            let (text, failed) = match tool.execute(args).await {
                Ok(data) => (data.to_string(), false),
                Err(err) => (err.to_string(), true),
            };
            json!({"content":[{"type":"text","text":text}],"isError":failed})
        }
        _ => return Some(error(id, -32601, "Method not found")),
    };
    Some(json!({"jsonrpc":"2.0","id":id,"result":result}))
}

fn write_reply(reply: Value) -> Result<()> {
    let mut out = io::stdout().lock();
    writeln!(out, "{reply}")?;
    out.flush()?;
    Ok(())
}

async fn serve() -> Result<()> {
    // A long wait must not block ping or a subsequent cancellation.
    let mut waits = tokio::task::JoinSet::new();
    for line in io::stdin().lock().lines() {
        while let Some(result) = waits.try_join_next() {
            result??;
        }
        let Ok(request) = serde_json::from_str::<Value>(&line?) else {
            write_reply(error(&Value::Null, -32700, "Parse error"))?;
            continue;
        };
        if request["method"] == "tools/call" && request["params"]["name"] == "braid_wait_task" {
            waits.spawn(async move {
                if let Some(reply) = dispatch(request).await {
                    write_reply(reply)?;
                }
                Ok::<_, anyhow::Error>(())
            });
        } else if let Some(reply) = dispatch(request).await {
            write_reply(reply)?;
        }
    }
    while let Some(result) = waits.join_next().await {
        result??;
    }
    Ok(())
}
