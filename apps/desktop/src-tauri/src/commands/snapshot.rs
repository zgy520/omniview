use crate::hotkey::GlobalHotkeyStatus;
use crate::main_window::{build_window, WindowKind};
use crate::snapshot::{self, DesktopRect, OverlayScroll, ScrollProgress};
use crate::state::{
    AppState, PendingScreenSnapshot, EVENT_SCREEN_SNAPSHOT_READY, SNAPSHOT_HOTKEY_PREF_KEY,
    SNAPSHOT_OVERLAY_LABEL,
};
use omniview_core::AppError;
use omniview_snapshot::payload::{
    decode_bitmap_payload, frame_pixels_mut, new_frame_payload, split_frame_payload,
};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

#[cfg(feature = "ipc-contract")]
pub(crate) const TRIGGER_SYSTEM_SNAPSHOT_COMMAND: &str = "trigger_system_snapshot";
#[cfg(feature = "ipc-contract")]
pub(crate) const SHOW_SNAPSHOT_OVERLAY_COMMAND: &str = "show_snapshot_overlay";
#[cfg(feature = "ipc-contract")]
pub(crate) const CLOSE_SNAPSHOT_OVERLAY_COMMAND: &str = "close_snapshot_overlay";
#[cfg(feature = "ipc-contract")]
pub(crate) const SNAPSHOT_HOTKEY_STATUS_COMMAND: &str = "snapshot_hotkey_status";

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, Copy, serde::Deserialize, ts_rs::TS)]
pub(crate) struct SnapshotNudgeCursorArgs {
    pub dx: i32,
    pub dy: i32,
}

#[cfg(feature = "ipc-contract")]
impl SnapshotNudgeCursorArgs {
    pub const COMMAND: &'static str = "snapshot_nudge_cursor";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
pub(crate) struct SnapshotSetHotkeyArgs {
    pub shortcut: String,
}

#[cfg(feature = "ipc-contract")]
impl SnapshotSetHotkeyArgs {
    pub const COMMAND: &'static str = "snapshot_set_hotkey";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, Copy, serde::Deserialize, ts_rs::TS)]
pub(crate) struct SnapshotScrollStartArgs {
    pub rect: [i32; 4],
    #[serde(default)]
    #[ts(optional = nullable)]
    pub controls: Option<[i32; 4]>,
}

#[cfg(feature = "ipc-contract")]
impl SnapshotScrollStartArgs {
    pub const COMMAND: &'static str = "snapshot_scroll_start";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, Copy, serde::Deserialize, ts_rs::TS)]
pub(crate) struct SnapshotScrollNoticeArgs {
    #[serde(default)]
    #[ts(optional = nullable)]
    pub rect: Option<[i32; 4]>,
}

#[cfg(feature = "ipc-contract")]
impl SnapshotScrollNoticeArgs {
    pub const COMMAND: &'static str = "snapshot_scroll_notice";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, Copy, serde::Deserialize, ts_rs::TS)]
pub(crate) struct SnapshotScrollRunArgs {
    pub running: bool,
}

#[cfg(feature = "ipc-contract")]
impl SnapshotScrollRunArgs {
    pub const COMMAND: &'static str = "snapshot_scroll_run";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
pub(crate) struct SnapshotScrollFinishArgs {
    pub action: String,
}

#[cfg(feature = "ipc-contract")]
impl SnapshotScrollFinishArgs {
    pub const COMMAND: &'static str = "snapshot_scroll_finish";
}

#[cfg(feature = "ipc-contract")]
pub(crate) const TAKE_PENDING_SCREEN_SNAPSHOT_COMMAND: &str = "take_pending_screen_snapshot";
#[cfg(feature = "ipc-contract")]
pub(crate) const COPY_SNAPSHOT_TO_CLIPBOARD_COMMAND: &str = "copy_snapshot_to_clipboard";
#[cfg(feature = "ipc-contract")]
pub(crate) const SAVE_SNAPSHOT_PNG_COMMAND: &str = "save_snapshot_png";
#[cfg(feature = "ipc-contract")]
pub(crate) const PIN_SNAPSHOT_COMMAND: &str = "pin_snapshot";

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, Copy, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotScrollPreviewArgs {
    pub max_width: u32,
    pub max_height: u32,
}

#[cfg(feature = "ipc-contract")]
impl SnapshotScrollPreviewArgs {
    pub const COMMAND: &'static str = "snapshot_scroll_preview";
}

/// Ends a scrolling capture, if one is under way, and makes the overlay window whole again.
pub(crate) fn end_scroll(state: &AppState) {
    let ended = state
        .snapshot_scroll
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .take();
    // Dropped outside the lock: it waits for the capture's thread.
    drop(ended);
}

/// Frees the frozen frame and marks the overlay as closed.
pub(crate) fn release_snapshot(state: &AppState) {
    end_scroll(state);
    *state
        .pending_screen_snapshot
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = None;
    *state
        .snapshot_overlay_bounds
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = None;
    state.snapshot_overlay_active.store(false, Ordering::SeqCst);
    state.snapshot_launching.store(false, Ordering::SeqCst);
}

struct LaunchGuard<'a>(&'a AtomicBool);
impl Drop for LaunchGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// Freezes the desktop and brings up the overlay window over the frozen area. Runs off the UI
/// thread (hotkey, tray, command); only the window work is posted to it.
pub(crate) fn launch_system_snapshot_overlay(app: &tauri::AppHandle) -> Result<(), AppError> {
    let state = app.state::<AppState>();
    if state
        .snapshot_overlay_active
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        // Already open or still launching: either the initial capture/window
        // build is in flight, or the window exists but is hidden until the UI
        // paints the frozen frame. A second hotkey press must not capture the
        // desktop again and replace the pending frame under the UI.
        if state.snapshot_launching.load(Ordering::SeqCst) {
            return Ok(());
        }
        if let Some(win) = app.get_webview_window(SNAPSHOT_OVERLAY_LABEL) {
            if win.is_visible().unwrap_or(false) {
                let _ = win.set_focus();
            }
            return Ok(());
        }
        // Stale active flag (e.g. window was destroyed externally); recover cleanly.
        state.snapshot_overlay_active.store(true, Ordering::SeqCst);
    }
    state.snapshot_launching.store(true, Ordering::SeqCst);
    let _launch_guard = LaunchGuard(&state.snapshot_launching);

    let captured = match snapshot::capture_desktop() {
        Ok(c) => c,
        Err(err) => {
            state.snapshot_overlay_active.store(false, Ordering::SeqCst);
            return Err(err);
        }
    };

    let bounds = captured.bounds;
    let seq = state.snapshot_seq.fetch_add(1, Ordering::SeqCst) + 1;
    *state
        .pending_screen_snapshot
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(PendingScreenSnapshot {
        payload: captured.payload,
    });
    *state
        .snapshot_overlay_bounds
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(bounds);

    let app_for_ui = app.clone();
    let scheduled = app.run_on_main_thread(move || {
        let state = app_for_ui.state::<AppState>();
        let _launch_guard = LaunchGuard(&state.snapshot_launching);
        let win_res = if let Some(existing) = app_for_ui.get_webview_window(SNAPSHOT_OVERLAY_LABEL)
        {
            Ok(existing)
        } else {
            let builder = tauri::WebviewWindowBuilder::new(
                &app_for_ui,
                SNAPSHOT_OVERLAY_LABEL,
                tauri::WebviewUrl::App("index.html?mode=snapshot-overlay".into()),
            )
            // Not a text for users: the window has no frame and stays out of the taskbar.
            .title(SNAPSHOT_OVERLAY_LABEL)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .skip_taskbar(true)
            .always_on_top(true)
            .resizable(false)
            .visible(false)
            .focused(false);
            build_window(builder, WindowKind::SnapshotOverlay)
        };

        match win_res {
            Ok(win) => {
                let _ = win.set_always_on_top(true);
                // Placed while still hidden: the UI reveals the window once it has painted the
                // frozen frame, so no blank window flashes up.
                #[cfg(target_os = "windows")]
                if let Ok(hwnd) = win.hwnd() {
                    // Whole, whatever an earlier scrolling capture left behind.
                    snapshot::close_hole(hwnd.0);
                    snapshot::place_overlay(hwnd.0, bounds, false);
                }
                let _ =
                    app_for_ui.emit_to(SNAPSHOT_OVERLAY_LABEL, EVENT_SCREEN_SNAPSHOT_READY, seq);
            }
            Err(_) => release_snapshot(&app_for_ui.state::<AppState>()),
        }
    });
    if scheduled.is_err() {
        release_snapshot(&state);
        return Err(AppError::internal(
            "failed to schedule snapshot overlay on main thread",
        ));
    }
    // Hand ownership of clearing `snapshot_launching` to the main-thread closure.
    std::mem::forget(_launch_guard);

    Ok(())
}

/// Freezes the desktop and opens the topmost frameless overlay window over it.
#[tauri::command]
pub(crate) async fn trigger_system_snapshot(app: tauri::AppHandle) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || launch_system_snapshot_overlay(&app))
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

/// Hands over the frozen frame as raw `[u32 w][u32 h][RGBA][metadata JSON]` bytes and frees it
/// on this side.
#[tauri::command]
pub(crate) fn take_pending_screen_snapshot(
    state: State<'_, AppState>,
) -> Result<tauri::ipc::Response, AppError> {
    let payload = {
        let mut guard = state
            .pending_screen_snapshot
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard.take().map(|p| p.payload).unwrap_or_default()
    };
    Ok(tauri::ipc::Response::new(payload))
}

/// Reveals and focuses the overlay once the frontend has painted the frozen frame.
#[tauri::command]
pub(crate) fn show_snapshot_overlay(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    if !state.snapshot_overlay_active.load(Ordering::SeqCst) {
        return Ok(());
    }
    let bounds = {
        *state
            .snapshot_overlay_bounds
            .lock()
            .unwrap_or_else(|p| p.into_inner())
    };
    if let Some(win) = app.get_webview_window(SNAPSHOT_OVERLAY_LABEL) {
        let _ = win.set_always_on_top(true);
        let _ = win.show();
        #[cfg(target_os = "windows")]
        if let (Some(bounds), Ok(hwnd)) = (bounds, win.hwnd()) {
            snapshot::place_overlay(hwnd.0, bounds, true);
        }
        #[cfg(not(target_os = "windows"))]
        let _ = bounds;
        let _ = win.set_focus();
    }
    Ok(())
}

/// Hides the overlay and frees the frozen frame.
#[tauri::command]
pub(crate) fn close_snapshot_overlay(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<(), AppError> {
    release_snapshot(&state);
    if let Some(win) = app.get_webview_window(SNAPSHOT_OVERLAY_LABEL) {
        let _ = win.set_always_on_top(false);
        let _ = win.hide();
    }
    Ok(())
}

/// Moves the mouse pointer by a pixel step while the overlay is open: the keyboard way to aim.
#[tauri::command]
pub(crate) fn snapshot_nudge_cursor(
    state: State<'_, AppState>,
    dx: i32,
    dy: i32,
) -> Result<(), AppError> {
    if !state.snapshot_overlay_active.load(Ordering::SeqCst) {
        return Ok(());
    }
    let bounds = {
        *state
            .snapshot_overlay_bounds
            .lock()
            .unwrap_or_else(|p| p.into_inner())
    };
    match bounds {
        Some(bounds) => snapshot::nudge_cursor(dx, dy, bounds),
        None => Ok(()),
    }
}

#[tauri::command]
pub(crate) fn snapshot_hotkey_status(state: State<'_, AppState>) -> GlobalHotkeyStatus {
    state.hotkey_manager.status()
}

#[tauri::command]
pub(crate) fn snapshot_set_hotkey(
    state: State<'_, AppState>,
    shortcut: String,
) -> Result<GlobalHotkeyStatus, AppError> {
    let status = state
        .hotkey_manager
        .set_shortcut(&shortcut)
        .map_err(AppError::internal)?;
    let stored = if status.enabled {
        status.shortcut.clone()
    } else {
        "off".to_string()
    };
    let _ = state
        .engine
        .prefs_set(SNAPSHOT_HOTKEY_PREF_KEY, serde_json::Value::String(stored));
    Ok(status)
}

/// Extracts raw binary bytes from a Tauri v2 IPC request.
/// Supports the zero-copy `InvokeBody::Raw` fast path (`http://ipc.localhost`) as well as
/// `InvokeBody::Json` byte-array fallback when a WebView falls back to `window.ipc.postMessage`.
pub(crate) fn extract_binary_request_body(
    body: &tauri::ipc::InvokeBody,
) -> Result<std::borrow::Cow<'_, [u8]>, AppError> {
    match body {
        tauri::ipc::InvokeBody::Raw(raw) => Ok(std::borrow::Cow::Borrowed(raw.as_slice())),
        tauri::ipc::InvokeBody::Json(serde_json::Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let n = item
                    .as_u64()
                    .ok_or_else(|| AppError::internal("invalid byte in binary IPC array"))?;
                let byte = u8::try_from(n)
                    .map_err(|_| AppError::internal("byte out of range in binary IPC array"))?;
                out.push(byte);
            }
            Ok(std::borrow::Cow::Owned(out))
        }
        _ => Err(AppError::internal("expected raw binary snapshot payload")),
    }
}

/// Writes an annotated `[u32 w][u32 h][RGBA]` snapshot directly into the native OS image clipboard.
#[tauri::command]
pub(crate) fn copy_snapshot_to_clipboard(request: tauri::ipc::Request<'_>) -> Result<(), AppError> {
    let bytes = extract_binary_request_body(request.body())?;
    let (width, height, rgba) = decode_bitmap_payload(&bytes)?;
    snapshot::write_rgba_to_clipboard(width, height, rgba)
}

/// How long the UI thread may take to bring up a pinned image before the command gives up.
const PIN_CREATE_TIMEOUT: Duration = Duration::from_secs(3);

/// Pins a picture to the screen as a small window that stays on top. The request is the
/// bitmap `[u32 w][u32 h][RGBA]` followed by JSON: `{ "x", "y", "labels" }`, where `x`, `y` is
/// the desktop pixel the picture's top-left pixel lands on and `labels` are the entries of the
/// pin's menu in the user's language. The clipboard is left alone.
#[tauri::command]
pub(crate) fn pin_snapshot(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), AppError> {
    let bytes = extract_binary_request_body(request.body())?;
    let frame = split_frame_payload(&bytes)?;
    let placement = snapshot::parse_pin_request(frame.meta)?;
    let (width, height) = (frame.width, frame.height);
    let rgba = frame.rgba.to_vec();

    // A window lives on the thread that creates it. This runs at once when the command is
    // already on the UI thread, and is queued for it otherwise.
    let (done, created) = std::sync::mpsc::channel();
    let app_for_ui = app.clone();
    app.run_on_main_thread(move || {
        let _ = done.send(snapshot::create_pin(
            &app_for_ui,
            width,
            height,
            rgba,
            placement,
        ));
    })
    .map_err(|_| AppError::internal("failed to schedule the pinned image on the main thread"))?;
    created
        .recv_timeout(PIN_CREATE_TIMEOUT)
        .map_err(|_| AppError::internal("the pinned image was not created in time"))?
}

/// Asks where to save a PNG file. The overlay stays on top of everything, so it steps back
/// while the dialog is open; when the user backs out, it comes forward again.
fn pick_png_path(app: &tauri::AppHandle) -> Result<Option<PathBuf>, AppError> {
    let overlay = app
        .get_webview_window(SNAPSHOT_OVERLAY_LABEL)
        .filter(|win| win.is_visible().unwrap_or(false));
    if let Some(win) = &overlay {
        let _ = win.set_always_on_top(false);
    }
    let picked = app
        .dialog()
        .file()
        .set_file_name(snapshot::default_file_name())
        .add_filter("PNG", &["png"])
        .blocking_save_file();
    let Some(file_path) = picked else {
        if let Some(win) = &overlay {
            let _ = win.set_always_on_top(true);
            let _ = win.set_focus();
        }
        return Ok(None);
    };
    file_path
        .into_path()
        .map(Some)
        .map_err(|e| AppError::internal(format!("save snapshot path: {e}")))
}

/// Opens a native OS Save dialog and writes raw PNG bytes for an annotated snapshot.
#[tauri::command]
pub(crate) async fn save_snapshot_png(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, AppError> {
    let png_bytes = extract_binary_request_body(request.body())?.into_owned();
    if png_bytes.len() < 8 || &png_bytes[..4] != b"\x89PNG" {
        return Err(AppError::internal("invalid PNG payload"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let Some(os_path) = pick_png_path(&app)? else {
            return Ok(false);
        };
        std::fs::write(&os_path, &png_bytes)
            .map_err(|e| AppError::internal(format!("write snapshot png: {e}")))?;
        Ok(true)
    })
    .await
    .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

fn percent_decode_header(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex, 16) {
                    out.push(val);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Saves raw PNG snapshot bytes directly into an Explorer directory URI (ZERO JSON Base64).
#[tauri::command]
pub(crate) async fn snapshot_save_to_dir_uri(
    state: tauri::State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, AppError> {
    let dir_uri = request
        .headers()
        .get("x-omniview-dir-uri")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode_header)
        .ok_or_else(|| AppError::internal("missing x-omniview-dir-uri header"))?;
    let file_name = request
        .headers()
        .get("x-omniview-file-name")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode_header)
        .ok_or_else(|| AppError::internal("missing x-omniview-file-name header"))?;
    let png_bytes = extract_binary_request_body(request.body())?.into_owned();
    if png_bytes.len() < 8 || &png_bytes[..4] != b"\x89PNG" {
        return Err(AppError::internal("invalid PNG payload"));
    }
    crate::state::spawn_engine(&state, move |engine| {
        engine
            .save_binary_to_dir_uri(&dir_uri, &file_name, &png_bytes)
            .map(|u| u.as_str().to_string())
    })
    .await
}

pub(crate) fn desktop_rect(rect: [i32; 4]) -> DesktopRect {
    DesktopRect {
        left: rect[0],
        top: rect[1],
        right: rect[2],
        bottom: rect[3],
    }
}

/// Runs `job` with the scrolling capture that is under way.
fn with_scroll<T>(
    state: &AppState,
    job: impl FnOnce(&OverlayScroll) -> Result<T, AppError>,
) -> Result<T, AppError> {
    let guard = state
        .snapshot_scroll
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    let scroll = guard
        .as_ref()
        .ok_or_else(|| AppError::internal("no scroll capture is under way"))?;
    job(scroll)
}

/// Prepares a scrolling capture of `rect` (`[left, top, right, bottom]` in desktop pixels):
/// the overlay window gets a hole there, so that what lies behind shows through and can be
/// scrolled. Nothing is captured until `snapshot_scroll_run(true)`.
#[tauri::command]
pub(crate) fn snapshot_scroll_start(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    rect: [i32; 4],
    controls: Option<[i32; 4]>,
) -> Result<ScrollProgress, AppError> {
    if window.label() != SNAPSHOT_OVERLAY_LABEL
        || !state.snapshot_overlay_active.load(Ordering::SeqCst)
    {
        return Err(AppError::internal("no capture is open"));
    }
    let bounds = (*state
        .snapshot_overlay_bounds
        .lock()
        .unwrap_or_else(|p| p.into_inner()))
    .ok_or_else(|| AppError::internal("no capture is open"))?;
    let win = app
        .get_webview_window(SNAPSHOT_OVERLAY_LABEL)
        .ok_or_else(|| AppError::internal("the capture window is gone"))?;
    #[cfg(target_os = "windows")]
    let hwnd = win
        .hwnd()
        .map_err(|e| AppError::internal(format!("capture window handle: {e}")))?
        .0 as isize;
    #[cfg(not(target_os = "windows"))]
    let hwnd = {
        let _ = win;
        0isize
    };

    end_scroll(&state);
    let scroll = OverlayScroll::open(
        &app,
        hwnd,
        bounds,
        desktop_rect(rect),
        controls.map(desktop_rect),
    )?;
    let progress = scroll.progress()?;
    *state
        .snapshot_scroll
        .lock()
        .unwrap_or_else(|p| p.into_inner()) = Some(scroll);
    Ok(progress)
}

/// Keeps a part of the scrolled area covered by the overlay window, so that the UI can show
/// a message there; without `rect` the whole area is uncovered again.
#[tauri::command]
pub(crate) fn snapshot_scroll_notice(
    state: State<'_, AppState>,
    rect: Option<[i32; 4]>,
) -> Result<(), AppError> {
    with_scroll(&state, |scroll| scroll.set_notice(rect.map(desktop_rect)))
}

/// Starts, continues (`running`) or stops a scrolling capture.
#[tauri::command]
pub(crate) fn snapshot_scroll_run(
    state: State<'_, AppState>,
    running: bool,
) -> Result<ScrollProgress, AppError> {
    with_scroll(&state, |scroll| scroll.set_running(running))
}

/// The long picture so far, made smaller to fit `max_width` by `max_height`, as raw
/// `[u32 w][u32 h][RGBA]` bytes; empty while there is none.
#[tauri::command]
pub(crate) async fn snapshot_scroll_preview(
    app: tauri::AppHandle,
    max_width: u32,
    max_height: u32,
) -> Result<tauri::ipc::Response, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let preview = with_scroll(&state, |scroll| {
            scroll.preview(max_width.min(1024), max_height.min(4096))
        })?;
        let Some((width, height, rgba)) = preview else {
            return Ok(tauri::ipc::Response::new(Vec::new()));
        };
        let mut payload = new_frame_payload(width, height, &[])?;
        frame_pixels_mut(&mut payload)?.copy_from_slice(&rgba);
        Ok(tauri::ipc::Response::new(payload))
    })
    .await
    .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

fn finish_scroll(app: &tauri::AppHandle, action: &str) -> Result<bool, AppError> {
    let state = app.state::<AppState>();
    match action {
        "cancel" => {
            end_scroll(&state);
            Ok(true)
        }
        "copy" => {
            with_scroll(&state, |s| {
                s.set_running(false)?;
                s.export(None)
            })?;
            end_scroll(&state);
            Ok(true)
        }
        "save" => {
            // Stopped first: the dialog may cover the area.
            with_scroll(&state, |scroll| scroll.set_running(false))?;
            let Some(os_path) = pick_png_path(app)? else {
                return Ok(false);
            };
            with_scroll(&state, |s| s.export(Some(&os_path)))?;
            end_scroll(&state);
            Ok(true)
        }
        _ => Err(AppError::internal("unknown way to finish a scroll capture")),
    }
}

/// Ends a scrolling capture. `action`: `copy` puts the long picture on the clipboard, `save`
/// asks for a PNG file to write it to, `cancel` throws it away. Returns `false` when the user
/// backed out of the save dialog; the capture is then still there, stopped.
#[tauri::command]
pub(crate) async fn snapshot_scroll_finish(
    app: tauri::AppHandle,
    action: String,
) -> Result<bool, AppError> {
    tauri::async_runtime::spawn_blocking(move || finish_scroll(&app, &action))
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

#[cfg(test)]
mod tests {
    use super::extract_binary_request_body;

    #[test]
    fn extracts_binary_request_body_from_raw_and_json_array_fallback() {
        let raw = tauri::ipc::InvokeBody::Raw(vec![137, 80, 78, 71]);
        let extracted = extract_binary_request_body(&raw).expect("raw body");
        assert!(matches!(extracted, std::borrow::Cow::Borrowed(_)));
        assert_eq!(extracted.as_ref(), &[137, 80, 78, 71]);

        let json_arr = tauri::ipc::InvokeBody::Json(serde_json::json!([137, 80, 78, 71]));
        assert_eq!(
            extract_binary_request_body(&json_arr)
                .expect("json fallback")
                .as_ref(),
            &[137, 80, 78, 71]
        );

        let bad_val = tauri::ipc::InvokeBody::Json(serde_json::json!([256]));
        assert!(extract_binary_request_body(&bad_val).is_err());
    }
}
