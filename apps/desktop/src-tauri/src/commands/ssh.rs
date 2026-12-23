use std::{collections::BTreeSet, path::PathBuf, sync::Arc};

use braid_core::{
    error::{BraidError, Result},
    ssh::{Ssh, map_ssh_error},
};
use braid_protocol::{RemoteDirEntry, SshHostConfig, SshTestResult, Workspace};
use tauri::State;

use crate::state::AppState;

#[tauri::command]
pub(super) async fn ssh_host_list(state: State<'_, Arc<AppState>>) -> Result<Vec<SshHostConfig>> {
    state
        .core()
        .store()
        .ssh_hosts()
        .list()
        .await
        .map_err(|err| BraidError::new(BraidError::INTERNAL, err.to_string()))
}

#[tauri::command]
pub(super) async fn ssh_host_save(
    state: State<'_, Arc<AppState>>,
    host: SshHostConfig,
) -> Result<SshHostConfig> {
    state.ssh_host_save(host).await
}

#[tauri::command]
pub(super) async fn ssh_host_delete(
    state: State<'_, Arc<AppState>>,
    host_id: String,
) -> Result<()> {
    state.ssh_host_delete(&host_id).await
}

#[tauri::command]
pub(super) async fn ssh_host_test(host: SshHostConfig) -> Result<SshTestResult> {
    Ok(Ssh::new(host).map_err(map_ssh_error)?.test().await)
}

#[tauri::command]
pub(super) async fn ssh_host_reconnect(
    state: State<'_, Arc<AppState>>,
    host_id: String,
) -> Result<SshTestResult> {
    state.core().ssh_host_reconnect(&host_id).await
}

#[tauri::command]
pub(super) async fn ssh_config_aliases() -> Result<Vec<String>> {
    let key = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let Some(home) = std::env::var_os(key) else {
        return Ok(Vec::new());
    };
    let config = PathBuf::from(home).join(".ssh").join("config");
    match tokio::fs::read(config).await {
        Ok(bytes) => Ok(config_aliases(&String::from_utf8_lossy(&bytes))),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(err) => Err(BraidError::new(
            BraidError::INTERNAL,
            format!("无法读取本机 OpenSSH config：{err}"),
        )),
    }
}

fn config_aliases(config: &str) -> Vec<String> {
    let mut aliases = BTreeSet::new();
    for line in config.lines() {
        let line = line.split('#').next().unwrap_or_default().trim_start();
        let Some((keyword, value)) = line.split_once(|c: char| c == '=' || c.is_whitespace())
        else {
            continue;
        };
        if keyword.eq_ignore_ascii_case("Host") {
            for word in value
                .trim_start_matches(|c: char| c == '=' || c.is_whitespace())
                .split_whitespace()
            {
                let alias = word.trim_matches('"');
                if !alias.is_empty()
                    && !alias.starts_with('-')
                    && alias
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._:-%".contains(&b))
                {
                    aliases.insert(alias.to_owned());
                }
            }
        }
    }
    aliases.into_iter().collect()
}

#[tauri::command]
pub(super) async fn ssh_list_dir(
    state: State<'_, Arc<AppState>>,
    ssh_host_id: String,
    remote_path: Option<String>,
) -> Result<Vec<RemoteDirEntry>> {
    state
        .core()
        .ssh_list_dir(&ssh_host_id, remote_path.as_deref())
        .await
}

#[tauri::command]
pub(super) async fn ssh_create_dir(
    state: State<'_, Arc<AppState>>,
    ssh_host_id: String,
    remote_path: String,
) -> Result<String> {
    state
        .core()
        .ssh_create_dir(&ssh_host_id, &remote_path)
        .await
}

#[tauri::command]
pub(super) async fn ssh_upload_attachment(
    state: State<'_, Arc<AppState>>,
    ssh_host_id: String,
    local_path: String,
) -> Result<String> {
    let _route = state.lock_ssh_routing().await;
    state
        .core()
        .ssh_upload_attachment(&ssh_host_id, &local_path)
        .await
}

#[tauri::command]
pub(super) async fn workspace_add_remote(
    state: State<'_, Arc<AppState>>,
    ssh_host_id: String,
    remote_path: String,
    name: Option<String>,
) -> Result<Workspace> {
    let _route = state.lock_ssh_routing().await;
    state
        .core()
        .workspace_add_remote(&ssh_host_id, &remote_path, name.as_deref())
        .await
}

#[cfg(test)]
mod tests {
    use super::config_aliases;

    #[test]
    fn exposes_concrete_aliases_only() {
        assert_eq!(
            config_aliases(
                "Host * *.test !bad qa\nHost=dev \"mac\" # note\n HostName example.test\nHost dev\n"
            ),
            ["dev", "mac", "qa"]
        );
    }
}
