use tauri::{Builder, Runtime};

pub(crate) fn register<R: Runtime>(builder: Builder<R>) -> Builder<R> {
    builder
}
