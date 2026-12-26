#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod events;
mod logging;
#[cfg(target_os = "macos")]
mod macos;
mod state;
mod tray;

use std::sync::Arc;

use braid_store::{DataPaths, Store};
use tauri::{Manager, RunEvent};
use tauri_plugin_window_state::StateFlags;
use tracing::{error, info};

use crate::state::AppState;
use crate::tray::TraySettings;

fn main() {
    #[cfg(target_os = "macos")]
    macos::prepare_path();

    let log_path = match DataPaths::resolve() {
        Ok(paths) => logging::init_logging(&paths.logs()),
        Err(_) => logging::init_logging(&std::env::temp_dir().join("braid").join("logs")),
    };
    info!(log_file = %log_path.display(), "Starting Braid desktop application");

    let window_state_flags =
        StateFlags::SIZE | StateFlags::POSITION | StateFlags::MAXIMIZED | StateFlags::FULLSCREEN;

    let builder = tauri::Builder::default();
    // Observe full-screen transitions before window-state can restore the main window.
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(macos::fullscreen_plugin());

    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(window_state_flags)
                .build(),
        )
        .setup(|app| {
            let (state, close_to_tray) = tauri::async_runtime::block_on(async {
                let store = Store::open().await?;
                let close_to_tray = store.settings().get().await?.close_to_tray;
                let state = AppState::initialize(store).await?;
                Ok::<_, anyhow::Error>((state, close_to_tray))
            })?;
            let state = Arc::new(state);
            events::spawn_event_bridge(app.handle().clone(), Arc::clone(state.core()));
            app.manage(state);
            app.manage(TraySettings::new(close_to_tray));
            #[cfg(windows)]
            if let Err(err) = tray::install(app) {
                tracing::warn!(error = %err, "Could not initialize the system tray");
            }
            Ok(())
        });

    #[cfg(windows)]
    let builder = builder.on_window_event(tray::on_window_event);

    #[cfg(target_os = "macos")]
    let builder = builder.on_window_event(macos::on_window_event);

    let app = commands::register(builder)
        .build(tauri::generate_context!())
        .unwrap_or_else(|err| {
            error!(error = %err, "Failed to build Braid desktop application");
            panic!("failed to build Braid: {err}");
        });

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => macos::reopen(app_handle),
        RunEvent::ExitRequested { api, .. } => {
            if let Some(state) = app_handle.try_state::<Arc<AppState>>()
                && !state.is_shutdown_completed()
            {
                api.prevent_exit();
                if state.try_begin_shutdown() {
                    let state = Arc::clone(state.inner());
                    let handle = app_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        state.run_shutdown().await;
                        handle.exit(0);
                    });
                }
            }
        }
        RunEvent::Exit => {
            if let Some(state) = app_handle.try_state::<Arc<AppState>>()
                && !state.is_shutdown_completed()
                && state.try_begin_shutdown()
            {
                let state = Arc::clone(state.inner());
                tauri::async_runtime::block_on(state.run_shutdown());
            }
        }
        _ => {}
    });
}
