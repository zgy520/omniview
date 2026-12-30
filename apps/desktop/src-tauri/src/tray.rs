//! System tray residency: the icon, its localized menu and the quit handshake.
//!
//! Tray texts are rendered by the frontend and passed through `tray_set_labels`. The shell does
//! not keep its own translations.

use crate::commands::snapshot::launch_system_snapshot_overlay;
use crate::state::{
    release_shell_resources, EVENT_QUIT_CANCELLED, EVENT_QUIT_REQUESTED, MAIN_WINDOW_LABEL,
    SNAPSHOT_OVERLAY_LABEL,
};
use omniview_core::AppError;
use serde::Deserialize;
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

const TRAY_ID: &str = "omniview-tray";
const MENU_OPEN: &str = "tray-open";
const MENU_SNAPSHOT: &str = "tray-snapshot";
const MENU_QUIT: &str = "tray-quit";

/// How long the frontend gets to answer "Quit" before the shell exits anyway.
/// Deferred immediately when any window has unsaved editor/canvas changes.
const QUIT_WATCHDOG: Duration = Duration::from_secs(2);
/// Generation counter so a `defer_quit` disarms any in-flight watchdog.
static QUIT_GENERATION: AtomicU64 = AtomicU64::new(0);
/// Tracks which windows still need to approve/flush during an active multi-window quit.
static PENDING_QUIT_WINDOWS: Mutex<Option<HashSet<String>>> = Mutex::new(None);
/// Windows fades a clicked menu out; capturing at once could freeze it into the screenshot.
const MENU_FADE_OUT: Duration = Duration::from_millis(250);

/// Tray texts, already rendered in the active language by the frontend.
#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS, serde::Serialize))]
pub(crate) struct TrayLabels {
    pub(crate) tooltip: String,
    pub(crate) open: String,
    pub(crate) snapshot: String,
    pub(crate) quit: String,
}

pub(crate) fn is_active(app: &AppHandle) -> bool {
    app.tray_by_id(TRAY_ID).is_some()
}

/// Brings the main window back, whether it was minimized or hidden to the tray.
pub(crate) fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        return;
    }
    crate::main_window::present_main_window(app);
}

/// Creates the tray icon on first use; later calls only replace its texts.
pub(crate) fn apply_labels(app: &AppHandle, labels: &TrayLabels) -> Result<(), AppError> {
    let menu =
        build_menu(app, labels).map_err(|e| AppError::internal(format!("tray menu: {e}")))?;

    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        tray.set_menu(Some(menu))
            .map_err(|e| AppError::internal(format!("tray menu: {e}")))?;
        return tray
            .set_tooltip(Some(&labels.tooltip))
            .map_err(|e| AppError::internal(format!("tray tooltip: {e}")));
    }

    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| AppError::internal("tray icon: the app has no default window icon"))?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(&labels.tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(handle_menu_event)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)
        .map(|_| ())
        .map_err(|e| AppError::internal(format!("tray icon: {e}")))
}

pub(crate) fn destroy(app: &AppHandle) -> Result<(), AppError> {
    if app.tray_by_id(TRAY_ID).is_some() {
        let _ = app
            .remove_tray_by_id(TRAY_ID)
            .ok_or_else(|| AppError::internal("tray remove failed"))?;
    }
    Ok(())
}

fn build_menu(app: &AppHandle, labels: &TrayLabels) -> tauri::Result<Menu<tauri::Wry>> {
    let open = MenuItem::with_id(app, MENU_OPEN, menu_text(&labels.open), true, None::<&str>)?;
    let snapshot = MenuItem::with_id(
        app,
        MENU_SNAPSHOT,
        menu_text(&labels.snapshot),
        true,
        None::<&str>,
    )?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, menu_text(&labels.quit), true, None::<&str>)?;
    Menu::with_items(app, &[&open, &snapshot, &separator, &quit])
}

/// Native menus read `&` as a mnemonic marker; dictionary text has to show it literally.
fn menu_text(label: &str) -> String {
    label.replace('&', "&&")
}

fn handle_menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        MENU_OPEN => show_main_window(app),
        MENU_SNAPSHOT => capture_from_tray(app.clone()),
        MENU_QUIT => request_quit(app),
        _ => {}
    }
}

/// Captures off the UI thread, like the hotkey path, once the tray menu is gone from the screen.
fn capture_from_tray(app: AppHandle) {
    let _ = std::thread::Builder::new()
        .name("omniview-tray-snapshot".to_string())
        .spawn(move || {
            std::thread::sleep(MENU_FADE_OUT);
            let _ = launch_system_snapshot_overlay(&app);
        });
}

/// Disarms any pending quit watchdog and brings the dirty window
/// (falling back to the main window) to front so confirmation dialogs remain visible.
/// Keeps `PENDING_QUIT_WINDOWS` intact so other windows still coordinate their decision.
pub(crate) fn defer_quit(app: &AppHandle, window_label: &str) {
    QUIT_GENERATION.fetch_add(1, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window(window_label) {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        return;
    }
    show_main_window(app);
}

/// What a window's answer means for the coordinated quit.
#[derive(Debug, PartialEq, Eq)]
enum QuitAnswer {
    /// Every window has agreed.
    Exit,
    /// Other windows still have to answer.
    Waiting,
    /// This answer called the quit off.
    CalledOff,
    /// No quit is under way, or it was called off before.
    NotQuitting,
}

fn record_quit_answer(
    pending: &mut Option<HashSet<String>>,
    window_label: &str,
    accepted: bool,
) -> QuitAnswer {
    if !accepted {
        return match pending.take() {
            Some(_) => QuitAnswer::CalledOff,
            None => QuitAnswer::NotQuitting,
        };
    }
    let Some(waiting) = pending.as_mut() else {
        return QuitAnswer::NotQuitting;
    };
    waiting.remove(window_label);
    if !waiting.is_empty() {
        return QuitAnswer::Waiting;
    }
    *pending = None;
    QuitAnswer::Exit
}

fn workspace_window_labels(app: &AppHandle) -> Vec<String> {
    app.webview_windows()
        .into_keys()
        .filter(|label| label != SNAPSHOT_OVERLAY_LABEL)
        .collect()
}

/// Reports a window's decision during an active multi-window quit coordinator.
/// Returns `true` if a coordinated quit was active and handled this report. Windows that agreed
/// earlier hold their input, so calling the quit off is announced to all of them.
pub(crate) fn report_quit_ready(app: &AppHandle, window_label: &str, accepted: bool) -> bool {
    let answer = record_quit_answer(
        &mut PENDING_QUIT_WINDOWS
            .lock()
            .unwrap_or_else(|p| p.into_inner()),
        window_label,
        accepted,
    );
    if !accepted || answer == QuitAnswer::Exit {
        QUIT_GENERATION.fetch_add(1, Ordering::SeqCst);
    }
    match answer {
        QuitAnswer::Exit => {
            release_shell_resources(app);
            app.exit(0);
        }
        QuitAnswer::CalledOff => {
            for label in workspace_window_labels(app) {
                let _ = app.emit_to(&label, EVENT_QUIT_CANCELLED, ());
            }
        }
        QuitAnswer::Waiting | QuitAnswer::NotQuitting => {}
    }
    !accepted || answer != QuitAnswer::NotQuitting
}

/// Clears a destroyed window from the pending quit set so closing it never hangs exit.
pub(crate) fn remove_pending_quit_window(app: &AppHandle, window_label: &str) {
    let _ = report_quit_ready(app, window_label, true);
}

/// Asks all open workspace windows to save reading state (or defer when dirty) before exiting.
/// The watchdog covers a WebView that can no longer answer; `defer_quit` disarms it.
pub(crate) fn request_quit(app: &AppHandle) {
    let labels = workspace_window_labels(app);
    if labels.is_empty() {
        release_shell_resources(app);
        app.exit(0);
        return;
    }
    *PENDING_QUIT_WINDOWS
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(labels.iter().cloned().collect());
    let gen = QUIT_GENERATION
        .fetch_add(1, Ordering::SeqCst)
        .wrapping_add(1);
    for label in &labels {
        let _ = app.emit_to(label, EVENT_QUIT_REQUESTED, ());
    }
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("omniview-quit-watchdog".to_string())
        .spawn(move || {
            std::thread::sleep(QUIT_WATCHDOG);
            if QUIT_GENERATION.load(Ordering::SeqCst) != gen {
                return;
            }
            *PENDING_QUIT_WINDOWS
                .lock()
                .unwrap_or_else(|p| p.into_inner()) = None;
            release_shell_resources(&app);
            app.exit(0);
        });
}

#[cfg(test)]
mod tests {
    use super::{menu_text, record_quit_answer, QuitAnswer, TrayLabels};
    use std::collections::HashSet;

    #[test]
    fn the_app_exits_only_after_every_window_agreed() {
        let windows = || Some(HashSet::from(["main".to_string(), "w2".to_string()]));

        let mut pending = windows();
        assert_eq!(
            record_quit_answer(&mut pending, "main", true),
            QuitAnswer::Waiting
        );
        assert_eq!(
            record_quit_answer(&mut pending, "w2", true),
            QuitAnswer::Exit
        );
        assert_eq!(pending, None);

        // The first window already agreed, so it has to hear that the second one refused.
        let mut pending = windows();
        record_quit_answer(&mut pending, "main", true);
        assert_eq!(
            record_quit_answer(&mut pending, "w2", false),
            QuitAnswer::CalledOff
        );
        assert_eq!(
            record_quit_answer(&mut pending, "main", true),
            QuitAnswer::NotQuitting
        );
        assert_eq!(
            record_quit_answer(&mut pending, "main", false),
            QuitAnswer::NotQuitting
        );
    }

    #[test]
    fn menu_text_shows_ampersands_literally() {
        assert_eq!(menu_text("Capture & Annotate"), "Capture && Annotate");
        assert_eq!(menu_text("Quit"), "Quit");
    }

    #[test]
    fn tray_labels_accept_the_payload_sent_by_the_frontend() {
        let labels: TrayLabels = serde_json::from_value(serde_json::json!({
            "tooltip": "OmniView",
            "open": "Open OmniView",
            "snapshot": "Capture Snapshot",
            "quit": "Quit",
        }))
        .expect("tray labels payload");
        assert_eq!(labels.tooltip, "OmniView");
        assert_eq!(labels.open, "Open OmniView");
        assert_eq!(labels.snapshot, "Capture Snapshot");
        assert_eq!(labels.quit, "Quit");
    }
}
