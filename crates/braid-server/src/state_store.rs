//! Atomic JSON persistence and hot-reload store for `<data_dir>/remote-gateway.json`.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, SystemTime};

use parking_lot::Mutex;
use ulid::Ulid;

use crate::config::{GATEWAY_STATE_FILENAME, GatewayError, PersistedGatewayState, now_ms};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileStamp {
    modified: Option<SystemTime>,
    len: u64,
}

struct CachedState {
    state: PersistedGatewayState,
    stamp: Option<FileStamp>,
}

/// Thread-safe, cross-process aware atomic JSON store for `<data_dir>/remote-gateway.json`.
pub struct GatewayStateStore {
    path: PathBuf,
    cache: Mutex<CachedState>,
}

impl GatewayStateStore {
    /// Opens or initializes `<data_dir>/remote-gateway.json`.
    pub fn open(data_dir: impl AsRef<Path>) -> Result<Self, GatewayError> {
        let path = data_dir.as_ref().join(GATEWAY_STATE_FILENAME);
        let (state, stamp) = load_from_disk(&path)?;
        Ok(Self {
            path,
            cache: Mutex::new(CachedState { state, stamp }),
        })
    }

    /// Returns the full path to `remote-gateway.json`.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Reads the latest state, reloading from disk if modified externally (e.g. via CLI).
    pub fn read_latest(&self) -> Result<PersistedGatewayState, GatewayError> {
        let mut guard = self.cache.lock();
        self.reload_if_changed_locked(&mut guard)?;
        let mut state = guard.state.clone();
        state.prune_expired_pairings(now_ms());
        Ok(state)
    }

    /// Checks whether the backing file changed on disk, reloads if needed, and returns
    /// `(previous_state, current_state)` when a reload occurred.
    pub fn reload_diff(
        &self,
    ) -> Result<Option<(PersistedGatewayState, PersistedGatewayState)>, GatewayError> {
        let mut guard = self.cache.lock();
        let disk_stamp = file_stamp(&self.path)?;
        if disk_stamp == guard.stamp {
            return Ok(None);
        }
        let previous = guard.state.clone();
        let (mut loaded, stamp) = load_from_disk(&self.path)?;
        loaded.prune_expired_pairings(now_ms());
        guard.state = loaded.clone();
        guard.stamp = stamp;
        Ok(Some((previous, loaded)))
    }

    /// Forces a fresh read from disk, applies `mutate`, prunes expired pairings, and
    /// atomically persists the updated document to disk.
    pub fn update<T>(
        &self,
        mutate: impl FnOnce(&mut PersistedGatewayState) -> Result<T, GatewayError>,
    ) -> Result<T, GatewayError> {
        let mut guard = self.cache.lock();
        let (mut state, _) = load_from_disk(&self.path)?;
        state.prune_expired_pairings(now_ms());
        let output = mutate(&mut state)?;
        state.prune_expired_pairings(now_ms());
        write_atomic(&self.path, &state)?;
        let stamp = file_stamp(&self.path)?;
        guard.state = state;
        guard.stamp = stamp;
        Ok(output)
    }

    /// Forces a fresh read from disk, runs `mutate`, and persists only if `should_save` is `true`.
    pub fn update_if<T>(
        &self,
        mutate: impl FnOnce(&mut PersistedGatewayState) -> Result<(T, bool), GatewayError>,
    ) -> Result<T, GatewayError> {
        let mut guard = self.cache.lock();
        let (mut state, stamp) = load_from_disk(&self.path)?;
        let pruned = state.prune_expired_pairings(now_ms());
        let (output, dirty) = mutate(&mut state)?;
        if dirty || (pruned && stamp.is_some()) {
            state.prune_expired_pairings(now_ms());
            write_atomic(&self.path, &state)?;
            guard.stamp = file_stamp(&self.path)?;
        } else {
            guard.stamp = stamp;
        }
        guard.state = state;
        Ok(output)
    }

    fn reload_if_changed_locked(&self, guard: &mut CachedState) -> Result<(), GatewayError> {
        let disk_stamp = file_stamp(&self.path)?;
        if disk_stamp != guard.stamp {
            let (loaded, stamp) = load_from_disk(&self.path)?;
            guard.state = loaded;
            guard.stamp = stamp;
        }
        Ok(())
    }
}

fn file_stamp(path: &Path) -> Result<Option<FileStamp>, GatewayError> {
    match fs::metadata(path) {
        Ok(meta) => Ok(Some(FileStamp {
            modified: meta.modified().ok(),
            len: meta.len(),
        })),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(GatewayError::Io(err)),
    }
}

fn load_from_disk(path: &Path) -> Result<(PersistedGatewayState, Option<FileStamp>), GatewayError> {
    let stamp = file_stamp(path)?;
    if stamp.is_none() {
        return Ok((PersistedGatewayState::default(), None));
    }
    let bytes = fs::read(path)?;
    let state: PersistedGatewayState = serde_json::from_slice(&bytes)?;
    Ok((state, stamp))
}

pub(crate) fn write_atomic(path: &Path, state: &impl serde::Serialize) -> Result<(), GatewayError> {
    if let Some(parent) = path.parent()
        && !parent.as_os_str().is_empty()
    {
        fs::create_dir_all(parent)?;
    }

    let payload = serde_json::to_vec_pretty(state)?;
    let tmp_name = format!(".{}.{}.tmp", GATEWAY_STATE_FILENAME, Ulid::generate());
    let tmp_path = path
        .parent()
        .map(|p| p.join(&tmp_name))
        .unwrap_or_else(|| PathBuf::from(&tmp_name));

    let write_res = (|| -> Result<(), GatewayError> {
        let mut options = OpenOptions::new();
        options.create_new(true).write(true);

        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }

        let mut file = options.open(&tmp_path)?;
        file.write_all(&payload)?;
        file.sync_all()?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }

        drop(file);
        replace_file_with_retry(&tmp_path, path)?;
        Ok(())
    })();

    if write_res.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_res
}

fn replace_file_with_retry(src: &Path, dst: &Path) -> Result<(), GatewayError> {
    let mut last_err = None;
    for attempt in 0..4 {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_err = Some(err);
                if attempt < 3 {
                    thread::sleep(Duration::from_millis(10 * (attempt + 1) as u64));
                }
            }
        }
    }
    Err(GatewayError::Io(
        last_err.expect("at least one rename attempt ran"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{
        BindMode, DevicePlatform, GatewayConfig, PairedDeviceRecord, PendingPairingRecord,
    };

    #[test]
    fn atomic_persistence_prunes_expired_and_hot_reloads_across_instances() {
        let dir = tempfile::tempdir().unwrap();
        let data_dir = dir.path().join("中文 数据目录");
        let store_a = GatewayStateStore::open(&data_dir).unwrap();
        let store_b = GatewayStateStore::open(&data_dir).unwrap();

        let now = now_ms();
        store_a
            .update(|s| {
                s.apply_config(GatewayConfig {
                    enabled: true,
                    bind_mode: BindMode::Loopback,
                    custom_bind_ip: None,
                    port: 7500,
                    host_name: Some("Test-PC".to_owned()),
                    allow_lan: false,
                });
                s.pending_pairings.push(PendingPairingRecord {
                    id: "expired".to_owned(),
                    code_hash: "deadbeef".to_owned(),
                    created_at: now - 10_000,
                    expires_at: now - 1,
                });
                s.pending_pairings.push(PendingPairingRecord {
                    id: "valid".to_owned(),
                    code_hash: "cafebabe".to_owned(),
                    created_at: now,
                    expires_at: now + 60_000,
                });
                s.devices.push(PairedDeviceRecord {
                    id: "dev-1".to_owned(),
                    name: "Pixel".to_owned(),
                    platform: DevicePlatform::Android,
                    app_version: Some("0.4.0".to_owned()),
                    client_id: None,
                    token_hash: "0123456789abcdef".to_owned(),
                    created_at: now,
                    last_seen_at: now,
                    revoked_at: None,
                });
                Ok(())
            })
            .unwrap();

        // Store B sees changes written by Store A immediately via hot-reload.
        let reloaded = store_b.read_latest().unwrap();
        assert!(reloaded.enabled);
        assert_eq!(reloaded.port, 7500);
        assert_eq!(reloaded.host_name.as_deref(), Some("Test-PC"));
        assert_eq!(reloaded.pending_pairings.len(), 1);
        assert_eq!(reloaded.pending_pairings[0].id, "valid");
        assert_eq!(reloaded.devices.len(), 1);
        assert!(reloaded.devices[0].is_active());

        // Revocation written by Store B is immediately visible in Store A.
        store_b
            .update(|s| {
                s.devices[0].revoked_at = Some(now + 100);
                Ok(())
            })
            .unwrap();
        let after_revoke = store_a.read_latest().unwrap();
        assert!(!after_revoke.devices[0].is_active());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(store_a.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }
}
