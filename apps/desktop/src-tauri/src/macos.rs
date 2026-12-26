//! Native window lifetime and Finder launch environment.
use std::{
    env,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
};

use tauri::{AppHandle, Manager, Runtime, Window, WindowEvent};
use tracing::warn;

use crate::tray::TraySettings;

fn search_path(current: &OsStr, home: Option<&Path>) -> Result<OsString, env::JoinPathsError> {
    let mut paths: Vec<PathBuf> = env::split_paths(current)
        .filter(|p| p.is_absolute())
        .collect();
    let mut append = |path: PathBuf| {
        if !paths.contains(&path) && !path.as_os_str().as_encoded_bytes().contains(&b':') {
            paths.push(path);
        }
    };
    for bin in [
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
        "/opt/homebrew/bin",
        "/usr/local/bin",
    ] {
        append(bin.into());
    }
    if let Some(home) = home.filter(|path| path.is_absolute()) {
        for bin in [
            ".local/bin",
            ".cargo/bin",
            ".bun/bin",
            ".volta/bin",
            ".npm-global/bin",
            "Library/pnpm",
            ".agy/bin",
        ] {
            append(home.join(bin));
        }
    }
    append("/Applications/Visual Studio Code.app/Contents/Resources/app/bin".into());
    env::join_paths(paths)
}

/// Finder does not source login shell files. Keep inherited absolute directories
/// first so terminal launches and user-managed tools retain their priority.
pub(super) fn prepare_path() {
    let current = env::var_os("PATH").unwrap_or_default();
    let home = env::var_os("HOME").map(PathBuf::from);
    if let Ok(paths) = search_path(&current, home.as_deref())
        && paths != current
    {
        // SAFETY: called as the first operation of main, before Tauri, Tokio,
        // logging or any worker threads can read the process environment.
        unsafe { env::set_var("PATH", paths) };
    }
}

unsafe extern "C" {
    fn braid_prepare_fullscreen();
    fn braid_observe_fullscreen(window: *mut std::ffi::c_void);
}

pub(super) fn fullscreen_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    // SAFETY: main calls this before Tauri launches the AppKit event loop.
    unsafe { braid_prepare_fullscreen() };
    tauri::plugin::Builder::<R>::new("macos-fullscreen")
        .on_window_ready(|window| {
            if window.label() != "main" {
                return;
            }
            match window.ns_window() {
                // SAFETY: Tauri runs on_window_ready on the main thread. The
                // NSWindow owns its observer for the rest of its lifetime.
                Ok(raw) => unsafe { braid_observe_fullscreen(raw) },
                Err(err) => warn!(error = %err, "Could not observe macOS full screen"),
            }
        })
        .build()
}

pub(super) fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event
        && window.label() == "main"
        && let Some(settings) = window.try_state::<TraySettings>()
    {
        if settings.should_hide_on_close() {
            match window.hide() {
                Ok(()) => api.prevent_close(),
                Err(err) => warn!(error = %err, "Could not hide Braid window"),
            }
        } else {
            // Shut down before destroying the WebView, just like the File menu.
            api.prevent_close();
            crate::commands::app::request_exit(window.app_handle());
        }
    }
}

pub(super) fn reopen<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window("main")
        && let Err(err) = window
            .show()
            .and_then(|_| window.unminimize())
            .and_then(|_| window.set_focus())
    {
        warn!(error = %err, "Could not reopen Braid from the Dock");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finder_path_supports_tools_without_sourcing_a_shell() {
        let home = Path::new("/Users/中文 user");
        let path = search_path(OsStr::new("/custom/bin:/usr/bin::."), Some(home)).unwrap();
        let dirs: Vec<_> = env::split_paths(&path).collect();
        assert_eq!(dirs[0], Path::new("/custom/bin"));
        assert!(dirs.iter().all(|p| p.is_absolute()));
        assert!(dirs.contains(&home.join(".local/bin")));
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert_eq!(search_path(&path, Some(home)).unwrap(), path);
    }
}
