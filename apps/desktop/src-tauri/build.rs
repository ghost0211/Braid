fn main() {
    #[cfg(target_os = "macos")]
    {
        println!("cargo:rerun-if-changed=src/macos_fullscreen.m");
        cc::Build::new()
            .file("src/macos_fullscreen.m")
            .flag("-fobjc-arc")
            .compile("braid_macos_fullscreen");
    }
    tauri_build::build();
}
