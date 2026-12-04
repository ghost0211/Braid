#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;

fn main() {
    commands::register(tauri::Builder::default())
        .run(tauri::generate_context!())
        .expect("failed to start Braid");
}
