use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::Mutex;

/// Keeps the window event handler independent of SQLite and the async runtime.
pub(crate) struct TraySettings {
    pub(crate) settings_write: Mutex<()>,
    close_to_tray: AtomicBool,
    explicit_exit: AtomicBool,
}

impl TraySettings {
    pub(crate) fn new(close_to_tray: bool) -> Self {
        Self {
            settings_write: Mutex::new(()),
            close_to_tray: AtomicBool::new(close_to_tray),
            explicit_exit: AtomicBool::new(false),
        }
    }

    pub(crate) fn set_close_to_tray(&self, enabled: bool) {
        self.close_to_tray.store(enabled, Ordering::Release);
    }

    pub(crate) fn begin_explicit_exit(&self) {
        self.explicit_exit.store(true, Ordering::Release);
    }

    #[cfg(any(windows, target_os = "macos", test))]
    pub(crate) fn should_hide_on_close(&self) -> bool {
        self.close_to_tray.load(Ordering::Acquire) && !self.explicit_exit.load(Ordering::Acquire)
    }
}

#[cfg(windows)]
pub(crate) use windows::{install, on_window_event};

#[cfg(windows)]
mod windows {
    use tauri::image::Image;
    use tauri::menu::MenuBuilder;
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri::{App, AppHandle, Emitter, Manager, Runtime, Window, WindowEvent};
    use tracing::warn;

    use super::TraySettings;
    use crate::commands::app::request_exit;

    const MAIN_WINDOW: &str = "main";
    const TRAY_ID: &str = "braid-tray";
    const TRAY_TOOLTIP: &str = "Braid";
    const TRAY_ACTION_EVENT: &str = "braid://tray-action";
    const FALLBACK_ICON: Image<'_> = tauri::include_image!("icons/32x32.png");

    const SHOW: &str = "braid-tray-show";
    const NEW_TASK: &str = "braid-tray-new-task";
    const CHECK_UPDATES: &str = "braid-tray-check-updates";
    const EXIT: &str = "braid-tray-exit";
    const MENU_ITEMS: [Option<(&str, &str)>; 5] = [
        Some((SHOW, "显示主窗口")),
        Some((NEW_TASK, "新建聊天")),
        Some((CHECK_UPDATES, "检查更新…")),
        None,
        Some((EXIT, "退出 Braid")),
    ];

    /// Installs the Windows tray during Tauri setup on the main thread.
    pub(crate) fn install<R: Runtime>(app: &App<R>) -> tauri::Result<()> {
        let mut menu = MenuBuilder::new(app);
        for item in MENU_ITEMS {
            menu = match item {
                Some((id, text)) => menu.text(id, text),
                None => menu.separator(),
            };
        }
        let menu = menu.build()?;
        let icon = app.default_window_icon().cloned().unwrap_or(FALLBACK_ICON);

        TrayIconBuilder::with_id(TRAY_ID)
            .icon(icon)
            .tooltip(TRAY_TOOLTIP)
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_tray_icon_event(|tray, event| {
                if activates_main_window(&event) {
                    dispatch_to_main_window(tray.app_handle(), None);
                }
            })
            .on_menu_event(|app, event| {
                let action = match event.id().as_ref() {
                    SHOW => None,
                    NEW_TASK => Some("newTask"),
                    CHECK_UPDATES => Some("checkUpdates"),
                    EXIT => return request_exit(app),
                    _ => return,
                };
                dispatch_to_main_window(app, action);
            })
            .build(app)?;
        Ok(())
    }

    fn activates_main_window(event: &TrayIconEvent) -> bool {
        matches!(
            event,
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            }
        )
    }

    fn dispatch_to_main_window<R: Runtime>(app: &AppHandle<R>, action: Option<&str>) {
        let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
            return;
        };
        let result = (|| {
            if !window.is_visible()? {
                window.show()?;
            }
            if window.is_minimized()? {
                window.unminimize()?;
            }
            window.set_focus()?;
            if let Some(action) = action {
                app.emit_to(MAIN_WINDOW, TRAY_ACTION_EVENT, action)?;
            }
            Ok::<_, tauri::Error>(())
        })();
        if let Err(err) = result {
            warn!(error = %err, action, "Could not handle system tray activation");
        }
    }

    /// Hides the main window only while a tray icon can restore it.
    pub(crate) fn on_window_event<R: Runtime>(window: &Window<R>, event: &WindowEvent) {
        if let WindowEvent::CloseRequested { api, .. } = event
            && window.label() == MAIN_WINDOW
            && let Some(settings) = window.try_state::<TraySettings>()
            && settings.should_hide_on_close()
            && window.app_handle().tray_by_id(TRAY_ID).is_some()
        {
            match window.hide() {
                Ok(()) => api.prevent_close(),
                Err(err) => warn!(error = %err, "Could not hide the main window"),
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn tray_uses_a_braid_icon_and_the_expected_menu_order() {
            assert_eq!(TRAY_TOOLTIP, "Braid");
            assert_eq!((FALLBACK_ICON.width(), FALLBACK_ICON.height()), (32, 32));
            assert_eq!(FALLBACK_ICON.rgba().len(), 32 * 32 * 4);
            assert_eq!(
                MENU_ITEMS.map(|item| item.map(|(_, label)| label)),
                [
                    Some("显示主窗口"),
                    Some("新建聊天"),
                    Some("检查更新…"),
                    None,
                    Some("退出 Braid"),
                ]
            );
        }

        #[test]
        fn only_left_release_or_left_double_click_opens_main_window() {
            let id = tauri::tray::TrayIconId::new(TRAY_ID);
            let position = tauri::PhysicalPosition::new(0.0, 0.0);
            let rect = tauri::Rect::default();
            let click = |button, button_state| TrayIconEvent::Click {
                id: id.clone(),
                position,
                rect,
                button,
                button_state,
            };
            let double_click = |button| TrayIconEvent::DoubleClick {
                id: id.clone(),
                position,
                rect,
                button,
            };

            assert!(activates_main_window(&click(
                MouseButton::Left,
                MouseButtonState::Up
            )));
            assert!(!activates_main_window(&click(
                MouseButton::Left,
                MouseButtonState::Down
            )));
            assert!(!activates_main_window(&click(
                MouseButton::Right,
                MouseButtonState::Up
            )));
            assert!(activates_main_window(&double_click(MouseButton::Left)));
            assert!(!activates_main_window(&double_click(MouseButton::Right)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_policy_uses_the_saved_setting_and_updates_live() {
        let settings = TraySettings::new(false);
        assert!(!settings.should_hide_on_close());
        settings.set_close_to_tray(true);
        assert!(settings.should_hide_on_close());
        settings.set_close_to_tray(false);
        assert!(!settings.should_hide_on_close());
    }

    #[test]
    fn explicit_exit_bypasses_close_to_tray_even_if_settings_change() {
        let settings = TraySettings::new(true);
        assert!(settings.should_hide_on_close());
        settings.begin_explicit_exit();
        assert!(!settings.should_hide_on_close());
        settings.set_close_to_tray(true);
        assert!(!settings.should_hide_on_close());
    }
}
