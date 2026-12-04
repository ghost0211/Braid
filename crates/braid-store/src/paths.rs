//! Locations shared by the database and its callers.

use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
};

use directories::BaseDirs;

use crate::{Result, StoreError};

/// Paths relative to one Braid application data directory.
#[derive(Clone, Debug)]
pub struct DataPaths {
    data_dir: PathBuf,
}

impl DataPaths {
    /// Uses `BRAID_DATA_DIR` when set, otherwise the platform's per-user data directory.
    pub fn resolve() -> Result<Self> {
        Self::resolve_with(env::var_os("BRAID_DATA_DIR"))
    }

    fn resolve_with(override_dir: Option<OsString>) -> Result<Self> {
        match override_dir {
            Some(dir) if dir.is_empty() => Err(StoreError::EmptyDataDirectory),
            Some(dir) => Ok(Self::from_dir(dir)),
            None => BaseDirs::new()
                .map(|dirs| Self::from_dir(dirs.data_dir().join("Braid")))
                .ok_or(StoreError::DataDirectoryUnavailable),
        }
    }

    /// Uses an explicit directory, which can be created when opening a store.
    pub fn from_dir(data_dir: impl Into<PathBuf>) -> Self {
        Self {
            data_dir: data_dir.into(),
        }
    }

    /// Returns the application data directory.
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Returns the SQLite database path.
    pub fn database(&self) -> PathBuf {
        self.data_dir.join("braid.db")
    }

    /// Returns the directory for application logs.
    pub fn logs(&self) -> PathBuf {
        self.data_dir.join("logs")
    }

    /// Returns the directory for per-task raw protocol logs.
    pub fn raw_logs(&self) -> PathBuf {
        self.logs().join("raw")
    }

    /// Returns the reserved snapshots directory.
    pub fn snapshots(&self) -> PathBuf {
        self.data_dir.join("snapshots")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_platform_paths_and_override() -> Result<()> {
        let platform = DataPaths::resolve_with(None)?;
        assert!(platform.data_dir().is_absolute());
        assert!(platform.data_dir().ends_with("Braid"));

        let dir = tempfile::tempdir()?;
        let path = dir.path().join("应用 数据");
        let paths = DataPaths::resolve_with(Some(path.clone().into_os_string()))?;
        assert_eq!(paths.database(), path.join("braid.db"));
        assert_eq!(paths.raw_logs(), path.join("logs/raw"));
        assert_eq!(paths.snapshots(), path.join("snapshots"));
        assert!(matches!(
            DataPaths::resolve_with(Some(OsString::new())),
            Err(StoreError::EmptyDataDirectory)
        ));
        Ok(())
    }
}
