//! Standalone headless CLI binary for the Braid remote control gateway (`braid-server`).

use std::env;
use std::net::IpAddr;
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use braid_server::{
    AuthService, BindMode, DEFAULT_PAIRING_TTL_SECS, GatewayStateStore, HeadlessRuntime,
    PairingTicket, RemoteGateway, ResolvedBind, SERVER_VERSION, detect_tailscale_ipv4,
    resolve_bind_addr,
};
use braid_store::DataPaths;
use serde_json::json;
use tracing_subscriber::EnvFilter;

#[derive(Debug)]
enum Command {
    Help,
    Version,
    Serve(ServeArgs),
    Pair(PairArgs),
    Devices(DevicesCommand),
}

#[derive(Debug, Default)]
struct ServeArgs {
    bind: Option<String>,
    port: Option<u16>,
    data_dir: Option<PathBuf>,
    host_name: Option<String>,
    allow_lan: bool,
    mock: bool,
    pair_on_start: bool,
}

#[derive(Debug, Default)]
struct PairArgs {
    data_dir: Option<PathBuf>,
    url: Option<String>,
    ttl: Option<u64>,
    host_name: Option<String>,
    json: bool,
}

#[derive(Debug)]
enum DevicesCommand {
    List {
        data_dir: Option<PathBuf>,
        json: bool,
    },
    Revoke {
        device_id: String,
        data_dir: Option<PathBuf>,
        json: bool,
    },
    RevokeAll {
        data_dir: Option<PathBuf>,
        json: bool,
    },
    Remove {
        device_id: String,
        data_dir: Option<PathBuf>,
        json: bool,
    },
    Prune {
        data_dir: Option<PathBuf>,
        json: bool,
    },
}

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<()> {
    let raw_args: Vec<String> = env::args().skip(1).collect();
    let command = parse_args(&raw_args)?;

    match command {
        Command::Help => {
            print_usage();
            Ok(())
        }
        Command::Version => {
            println!("braid-server {SERVER_VERSION}");
            Ok(())
        }
        Command::Serve(args) => {
            init_tracing();
            cmd_serve(args).await
        }
        Command::Pair(args) => cmd_pair(args).await,
        Command::Devices(cmd) => cmd_devices(cmd),
    }
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("info,braid_server=info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init();
}

fn resolve_data_dir(explicit: Option<PathBuf>) -> Result<PathBuf> {
    match explicit {
        Some(dir) => Ok(dir),
        None => Ok(DataPaths::resolve()
            .context("could not resolve default Braid data directory; pass --data-dir")?
            .data_dir()
            .to_path_buf()),
    }
}

async fn cmd_serve(args: ServeArgs) -> Result<()> {
    let data_dir = resolve_data_dir(args.data_dir)?;
    let state_store = GatewayStateStore::open(&data_dir)?;
    let mut cfg = state_store.read_latest()?.config();

    if let Some(bind) = args.bind.as_deref() {
        if bind.eq_ignore_ascii_case("tailscale") {
            cfg.bind_mode = BindMode::Tailscale;
            cfg.custom_bind_ip = None;
        } else if bind.eq_ignore_ascii_case("loopback") {
            cfg.bind_mode = BindMode::Loopback;
            cfg.custom_bind_ip = None;
        } else {
            let ip: IpAddr = bind
                .parse()
                .with_context(|| format!("invalid --bind value '{bind}'"))?;
            cfg.bind_mode = BindMode::Custom;
            cfg.custom_bind_ip = Some(ip.to_string());
        }
    }
    if let Some(port) = args.port {
        cfg.port = port;
    }
    if let Some(host_name) = args.host_name {
        cfg.host_name = Some(host_name);
    }
    if args.allow_lan {
        cfg.allow_lan = true;
    }

    let detected_tailscale = if cfg.bind_mode == BindMode::Tailscale {
        detect_tailscale_ipv4().await
    } else {
        None
    };
    // Validate bind target early before bootstrapping providers.
    let _ = resolve_bind_addr(&cfg, detected_tailscale)?;

    let headless = HeadlessRuntime::initialize(&data_dir, args.mock).await?;
    let gateway = RemoteGateway::new(Arc::clone(headless.core()), &data_dir)?;
    let status = gateway.start_with_config(cfg, detected_tailscale).await?;

    println!("Braid Remote Gateway v{SERVER_VERSION}");
    println!("  Data Dir : {}", data_dir.display());
    println!("  Host     : {}", status.host_name);
    println!(
        "  Listen   : {}",
        status.listen_addr.as_deref().unwrap_or("-")
    );
    println!("  URL      : {}", status.base_url.as_deref().unwrap_or("-"));
    println!("  Mode     : {:?}", status.bind_mode);
    if args.mock {
        println!("  Provider : mock-only (--mock)");
    }
    if status.fallback_to_loopback
        && let Some(reason) = &status.fallback_reason
    {
        println!("  Notice   : {reason}");
    }
    println!("  Devices  : {} active", status.paired_device_count);

    if args.pair_on_start || status.paired_device_count == 0 {
        let ticket = gateway.create_pairing(Some(DEFAULT_PAIRING_TTL_SECS), None)?;
        println!();
        print_pairing_ticket(&ticket);
    }

    println!();
    println!("Press Ctrl+C to stop.");
    wait_for_shutdown_signal().await;

    println!("\nShutting down remote gateway...");
    let _ = gateway.stop().await;
    headless.shutdown().await;
    Ok(())
}

async fn cmd_pair(args: PairArgs) -> Result<()> {
    let data_dir = resolve_data_dir(args.data_dir)?;
    let store = Arc::new(GatewayStateStore::open(&data_dir)?);
    let auth = AuthService::new(store);
    let cfg = auth.config()?;

    let base_url = match args.url {
        Some(url) => url,
        None => {
            let detected_tailscale = if cfg.bind_mode == BindMode::Tailscale {
                detect_tailscale_ipv4().await
            } else {
                None
            };
            let mut cfg_for_url = cfg.clone();
            if cfg_for_url.port == 0 {
                cfg_for_url.port = braid_server::DEFAULT_PORT;
            }
            let resolved = resolve_bind_addr(&cfg_for_url, detected_tailscale)?;
            ResolvedBind::format_http_base_url(resolved.socket_addr())
        }
    };

    let ticket = auth.create_pairing(&base_url, args.ttl, args.host_name.as_deref())?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&ticket)?);
    } else {
        print_pairing_ticket(&ticket);
    }
    Ok(())
}

fn cmd_devices(cmd: DevicesCommand) -> Result<()> {
    match cmd {
        DevicesCommand::List { data_dir, json } => {
            let data_dir = resolve_data_dir(data_dir)?;
            let store = Arc::new(GatewayStateStore::open(&data_dir)?);
            let auth = AuthService::new(store);
            let devices = auth.list_devices()?;
            if json {
                println!("{}", serde_json::to_string_pretty(&devices)?);
            } else if devices.is_empty() {
                println!("No paired devices.");
            } else {
                println!(
                    "{:<28} {:<20} {:<10} {:<10} APP VERSION",
                    "DEVICE ID", "NAME", "PLATFORM", "STATUS"
                );
                for dev in devices {
                    let status = if dev.revoked_at.is_some() {
                        "revoked"
                    } else {
                        "active"
                    };
                    println!(
                        "{:<28} {:<20} {:<10} {:<10} {}",
                        dev.id,
                        dev.name,
                        dev.platform,
                        status,
                        dev.app_version.as_deref().unwrap_or("-")
                    );
                }
            }
            Ok(())
        }
        DevicesCommand::Revoke {
            device_id,
            data_dir,
            json,
        } => {
            let data_dir = resolve_data_dir(data_dir)?;
            let store = Arc::new(GatewayStateStore::open(&data_dir)?);
            let auth = AuthService::new(store);
            let found = auth.revoke_device(&device_id)?;
            if !found {
                bail!("device '{device_id}' not found");
            }
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "revoked": true,
                        "deviceId": device_id,
                    }))?
                );
            } else {
                println!("Revoked device {device_id}");
            }
            Ok(())
        }
        DevicesCommand::RevokeAll { data_dir, json } => {
            let data_dir = resolve_data_dir(data_dir)?;
            let store = Arc::new(GatewayStateStore::open(&data_dir)?);
            let auth = AuthService::new(store);
            let count = auth.revoke_all_devices()?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "revokedCount": count,
                    }))?
                );
            } else {
                println!("Revoked {count} active device(s).");
            }
            Ok(())
        }
        DevicesCommand::Remove {
            device_id,
            data_dir,
            json,
        } => {
            let data_dir = resolve_data_dir(data_dir)?;
            let store = Arc::new(GatewayStateStore::open(&data_dir)?);
            let auth = AuthService::new(store);
            let removed = auth.delete_device(&device_id)?;
            if !removed {
                bail!("device '{device_id}' not found");
            }
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "removed": true,
                        "deviceId": device_id,
                    }))?
                );
            } else {
                println!("Removed device {device_id}");
            }
            Ok(())
        }
        DevicesCommand::Prune { data_dir, json } => {
            let data_dir = resolve_data_dir(data_dir)?;
            let store = Arc::new(GatewayStateStore::open(&data_dir)?);
            let auth = AuthService::new(store);
            let count = auth.clear_revoked_devices()?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&json!({
                        "removedCount": count,
                    }))?
                );
            } else {
                println!("Removed {count} revoked device(s).");
            }
            Ok(())
        }
    }
}

fn print_pairing_ticket(ticket: &PairingTicket) {
    println!("One-time Pairing Ticket (valid for {}s):", ticket.ttl_secs);
    println!("  Code : {}", ticket.code);
    println!("  URI  : {}", ticket.uri);
    println!("  Host : {}", ticket.host_name);
    println!("  URL  : {}", ticket.base_url);
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut sigterm = signal(SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(ref mut s) = sigterm {
                    s.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

fn parse_args(args: &[String]) -> Result<Command> {
    let Some(first) = args.first() else {
        return Ok(Command::Help);
    };

    match first.as_str() {
        "-h" | "--help" | "help" => Ok(Command::Help),
        "-V" | "--version" | "version" => Ok(Command::Version),
        "serve" => parse_serve_args(&args[1..]).map(Command::Serve),
        "pair" => parse_pair_args(&args[1..]).map(Command::Pair),
        "devices" => parse_devices_args(&args[1..]).map(Command::Devices),
        other => bail!("unknown subcommand '{other}'. Run `braid-server --help` for usage."),
    }
}

fn take_value<'a>(args: &'a [String], i: &mut usize, flag: &str) -> Result<&'a str> {
    if let Some((_, val)) = args[*i].split_once('=') {
        return Ok(val);
    }
    *i += 1;
    args.get(*i)
        .map(String::as_str)
        .ok_or_else(|| anyhow::anyhow!("missing value for {flag}"))
}

fn flag_name(arg: &str) -> &str {
    arg.split_once('=').map_or(arg, |(name, _)| name)
}

fn parse_serve_args(args: &[String]) -> Result<ServeArgs> {
    let mut out = ServeArgs::default();
    let mut i = 0;
    while i < args.len() {
        match flag_name(&args[i]) {
            "-h" | "--help" => {
                print_usage();
                std::process::exit(0);
            }
            "--bind" => {
                out.bind = Some(take_value(args, &mut i, "--bind")?.to_owned());
            }
            "--port" => {
                let raw = take_value(args, &mut i, "--port")?;
                out.port = Some(
                    raw.parse::<u16>()
                        .with_context(|| format!("invalid --port '{raw}'"))?,
                );
            }
            "--data-dir" => {
                out.data_dir = Some(PathBuf::from(take_value(args, &mut i, "--data-dir")?));
            }
            "--host-name" => {
                out.host_name = Some(take_value(args, &mut i, "--host-name")?.to_owned());
            }
            "--allow-lan" => out.allow_lan = true,
            "--mock" => out.mock = true,
            "--pair-on-start" => out.pair_on_start = true,
            other => bail!("unknown flag '{other}' for `serve`"),
        }
        i += 1;
    }
    Ok(out)
}

fn parse_pair_args(args: &[String]) -> Result<PairArgs> {
    let mut out = PairArgs::default();
    let mut i = 0;
    while i < args.len() {
        match flag_name(&args[i]) {
            "-h" | "--help" => {
                print_usage();
                std::process::exit(0);
            }
            "--data-dir" => {
                out.data_dir = Some(PathBuf::from(take_value(args, &mut i, "--data-dir")?));
            }
            "--url" => {
                out.url = Some(take_value(args, &mut i, "--url")?.to_owned());
            }
            "--ttl" => {
                let raw = take_value(args, &mut i, "--ttl")?;
                out.ttl = Some(
                    raw.parse::<u64>()
                        .with_context(|| format!("invalid --ttl '{raw}'"))?,
                );
            }
            "--host-name" => {
                out.host_name = Some(take_value(args, &mut i, "--host-name")?.to_owned());
            }
            "--json" => out.json = true,
            other => bail!("unknown flag '{other}' for `pair`"),
        }
        i += 1;
    }
    Ok(out)
}

fn parse_devices_args(args: &[String]) -> Result<DevicesCommand> {
    let Some(sub) = args.first() else {
        bail!(
            "expected `devices list`, `devices revoke <device-id>`, `devices revoke-all`, `devices remove <device-id>`, or `devices prune`"
        );
    };
    let rest = &args[1..];
    match sub.as_str() {
        "list" => {
            let mut data_dir = None;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match flag_name(&rest[i]) {
                    "--data-dir" => {
                        data_dir = Some(PathBuf::from(take_value(rest, &mut i, "--data-dir")?));
                    }
                    "--json" => json = true,
                    other => bail!("unknown flag '{other}' for `devices list`"),
                }
                i += 1;
            }
            Ok(DevicesCommand::List { data_dir, json })
        }
        "revoke" => {
            let mut device_id = None;
            let mut data_dir = None;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match flag_name(&rest[i]) {
                    "--data-dir" => {
                        data_dir = Some(PathBuf::from(take_value(rest, &mut i, "--data-dir")?));
                    }
                    "--json" => json = true,
                    other if other.starts_with('-') => {
                        bail!("unknown flag '{other}' for `devices revoke`");
                    }
                    positional => {
                        if device_id.is_some() {
                            bail!("unexpected positional argument '{positional}'");
                        }
                        device_id = Some(positional.to_owned());
                    }
                }
                i += 1;
            }
            let device_id = device_id
                .ok_or_else(|| anyhow::anyhow!("missing <device-id> for `devices revoke`"))?;
            Ok(DevicesCommand::Revoke {
                device_id,
                data_dir,
                json,
            })
        }
        "revoke-all" => {
            let mut data_dir = None;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match flag_name(&rest[i]) {
                    "--data-dir" => {
                        data_dir = Some(PathBuf::from(take_value(rest, &mut i, "--data-dir")?));
                    }
                    "--json" => json = true,
                    other => bail!("unknown flag '{other}' for `devices revoke-all`"),
                }
                i += 1;
            }
            Ok(DevicesCommand::RevokeAll { data_dir, json })
        }
        "remove" => {
            let mut device_id = None;
            let mut data_dir = None;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match flag_name(&rest[i]) {
                    "--data-dir" => {
                        data_dir = Some(PathBuf::from(take_value(rest, &mut i, "--data-dir")?));
                    }
                    "--json" => json = true,
                    other if other.starts_with('-') => {
                        bail!("unknown flag '{other}' for `devices remove`");
                    }
                    positional => {
                        if device_id.is_some() {
                            bail!("unexpected positional argument '{positional}'");
                        }
                        device_id = Some(positional.to_owned());
                    }
                }
                i += 1;
            }
            let device_id = device_id
                .ok_or_else(|| anyhow::anyhow!("missing <device-id> for `devices remove`"))?;
            Ok(DevicesCommand::Remove {
                device_id,
                data_dir,
                json,
            })
        }
        "prune" => {
            let mut data_dir = None;
            let mut json = false;
            let mut i = 0;
            while i < rest.len() {
                match flag_name(&rest[i]) {
                    "--data-dir" => {
                        data_dir = Some(PathBuf::from(take_value(rest, &mut i, "--data-dir")?));
                    }
                    "--json" => json = true,
                    other => bail!("unknown flag '{other}' for `devices prune`"),
                }
                i += 1;
            }
            Ok(DevicesCommand::Prune { data_dir, json })
        }
        other => bail!("unknown `devices` subcommand '{other}'"),
    }
}

fn print_usage() {
    println!(
        "\
Braid Remote Control Gateway (braid-server {SERVER_VERSION})

USAGE:
  braid-server serve [OPTIONS]
  braid-server pair [OPTIONS]
  braid-server devices list [--data-dir <dir>] [--json]
  braid-server devices revoke <device-id> [--data-dir <dir>] [--json]
  braid-server devices revoke-all [--data-dir <dir>] [--json]
  braid-server devices remove <device-id> [--data-dir <dir>] [--json]
  braid-server devices prune [--data-dir <dir>] [--json]

SERVE OPTIONS:
  --bind <tailscale|loopback|<ip>>  Bind mode or explicit IP (default: tailscale)
  --port <port>                     Listening TCP port (default: 7433)
  --data-dir <dir>                  Override Braid data directory
  --host-name <name>                Override advertised host name
  --allow-lan                       Explicitly allow non-loopback/non-Tailscale custom IPs
  --mock                            Register only MockProvider (no external Agent CLI)
  --pair-on-start                   Issue and print a one-time pairing code on startup

PAIR OPTIONS:
  --data-dir <dir>                  Override Braid data directory
  --url <base-url>                  Override advertised gateway base URL
  --ttl <seconds>                   Pairing code TTL in seconds (clamped 60..=900, default 300)
  --host-name <name>                Override advertised host name in URI
  --json                            Emit pairing ticket as JSON"
    );
}
