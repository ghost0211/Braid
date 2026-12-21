use braid_protocol::SshHostConfig;
use rusqlite::{OptionalExtension, params};

use crate::{Database, Result, json_column};

/// Persists OpenSSH connection settings by ID.
pub struct SshHosts<'a>(pub(crate) &'a Database);

impl SshHosts<'_> {
    /// Lists saved SSH hosts in stable ID order.
    pub async fn list(&self) -> Result<Vec<SshHostConfig>> {
        self.0
            .run(|db| {
                let mut statement = db.prepare("SELECT config_json FROM ssh_hosts ORDER BY id")?;
                let rows = statement.query_map([], |row| json_column(row, "config_json"))?;
                Ok(rows.collect::<rusqlite::Result<_>>()?)
            })
            .await
    }

    /// Loads one saved SSH host.
    pub async fn get(&self, id: &str) -> Result<Option<SshHostConfig>> {
        let id = id.to_owned();
        self.0
            .run(move |db| {
                Ok(db
                    .query_row(
                        "SELECT config_json FROM ssh_hosts WHERE id = ?1",
                        [id],
                        |row| json_column(row, "config_json"),
                    )
                    .optional()?)
            })
            .await
    }

    /// Inserts or replaces a saved SSH host.
    pub async fn save(&self, host: &SshHostConfig) -> Result<()> {
        let host = host.clone();
        self.0
            .run(move |db| {
                db.execute(
                    "INSERT INTO ssh_hosts (id, config_json) VALUES (?1, ?2)
                 ON CONFLICT (id) DO UPDATE SET config_json = excluded.config_json",
                    params![host.id, serde_json::to_string(&host)?],
                )?;
                Ok(())
            })
            .await
    }

    /// Removes a host without deleting workspace or task history.
    pub async fn delete(&self, id: &str) -> Result<bool> {
        let id = id.to_owned();
        self.0
            .run(move |db| Ok(db.execute("DELETE FROM ssh_hosts WHERE id = ?1", [id])? > 0))
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Store;
    use serde_json::json;

    #[tokio::test]
    async fn ssh_host_claude_command_roundtrips_and_loads_legacy_rows() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open_in(dir.path()).await.unwrap();

        // Insert a legacy JSON row missing `claudeCommand`, `opencodeCommand`, and `piCommand`.
        let legacy_json = json!({
            "id": "legacy-host",
            "name": "Legacy Box",
            "host": "legacy.example",
            "port": 22,
            "user": "dev",
            "identityFile": null,
            "extraSshArgs": [],
            "defaultRemoteRoot": "/home/dev/work",
            "agyCommand": null,
            "codexCommand": null,
            "enabled": true
        })
        .to_string();
        store
            .db
            .run(move |db| {
                db.execute(
                    "INSERT INTO ssh_hosts (id, config_json) VALUES (?1, ?2)",
                    params!["legacy-host", legacy_json],
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let loaded_legacy = store
            .ssh_hosts()
            .get("legacy-host")
            .await
            .unwrap()
            .expect("legacy row");
        assert_eq!(loaded_legacy.claude_command, None);

        let updated = SshHostConfig {
            claude_command: Some("/home/dev/.local/bin/claude".into()),
            ..loaded_legacy
        };
        store.ssh_hosts().save(&updated).await.unwrap();

        let reloaded = store
            .ssh_hosts()
            .get("legacy-host")
            .await
            .unwrap()
            .expect("updated row");
        assert_eq!(reloaded, updated);
        assert_eq!(
            reloaded.claude_command.as_deref(),
            Some("/home/dev/.local/bin/claude")
        );
    }
}
