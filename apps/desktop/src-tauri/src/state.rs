use crate::dir_watch::DirectoryWatches;
use crate::explorer_preview::ExplorerPreviewManager;
use crate::hotkey::GlobalHotkeyManager;
use crate::remote_image::RemoteImageAllowlist;
use crate::snapshot::{DesktopRect, OverlayScroll};
use crate::window_registry::WindowRegistry;
use omniview_core::AppError;
use omniview_engine::OmniViewEngine;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};

pub(crate) const MAIN_WINDOW_LABEL: &str = "main";
pub(crate) const SNAPSHOT_OVERLAY_LABEL: &str = "snapshot-overlay";
pub(crate) const SNAPSHOT_HOTKEY_PREF_KEY: &str = "snapshot_global_hotkey";
pub(crate) const EVENT_ENGINE_EVENT: &str = "omniview://engine-event";
pub(crate) const EVENT_OPEN_EXTERNAL_URI: &str = "omniview://open-external-uri";
pub(crate) const EVENT_OS_FILE_DROP: &str = "omniview://os-file-drop";
pub(crate) const EVENT_EXPLORER_PREVIEW_URI: &str = "omniview://explorer-preview-uri";
pub(crate) const EVENT_DIRECTORY_CHANGED: &str = "omniview://directory-changed";
pub(crate) const EVENT_DRAG_STATE: &str = "omniview://drag-state";
pub(crate) const EVENT_CLOSE_REQUESTED: &str = "omniview://close-requested";
pub(crate) const EVENT_QUIT_REQUESTED: &str = "omniview://quit-requested";
pub(crate) const EVENT_QUIT_CANCELLED: &str = "omniview://quit-cancelled";
pub(crate) const EVENT_SCREEN_SNAPSHOT_READY: &str = "omniview://screen-snapshot-ready";
pub(crate) const EVENT_HANDOFF_COMMITTED: &str = "omniview://window-handoff-committed";

#[derive(Debug, Clone, serde::Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub(crate) struct OsFileDropPayload {
    pub(crate) uris: Vec<String>,
    pub(crate) x: f64,
    pub(crate) y: f64,
}

pub(crate) struct PendingScreenSnapshot {
    pub(crate) payload: Vec<u8>,
}

pub(crate) struct AppState {
    pub(crate) engine: Arc<OmniViewEngine>,
    pub(crate) launch_uris: Mutex<Vec<String>>,
    pub(crate) allow_close: AtomicBool,
    pub(crate) attachment_temp_dirs: Mutex<HashMap<u64, Vec<PathBuf>>>,
    pub(crate) remote_image_allowlist: Arc<RemoteImageAllowlist>,
    pub(crate) pending_screen_snapshot: Mutex<Option<PendingScreenSnapshot>>,
    /// The desktop area the frozen frame covers; the overlay window is stretched over it.
    pub(crate) snapshot_overlay_bounds: Mutex<Option<DesktopRect>>,
    pub(crate) snapshot_overlay_active: AtomicBool,
    pub(crate) snapshot_launching: AtomicBool,
    pub(crate) snapshot_seq: AtomicU64,
    /// The scrolling capture under way in the overlay, if any.
    pub(crate) snapshot_scroll: Mutex<Option<OverlayScroll>>,
    pub(crate) hotkey_manager: Arc<GlobalHotkeyManager>,
    pub(crate) window_registry: Mutex<WindowRegistry>,
    pub(crate) handoff_payloads: Mutex<HashMap<String, String>>,
    pub(crate) explorer_preview: Arc<ExplorerPreviewManager>,
    pub(crate) directory_watches: Arc<DirectoryWatches>,
}

pub(crate) fn remove_attachment_temp_dirs(
    map: &Mutex<HashMap<u64, Vec<PathBuf>>>,
    doc_id: Option<u64>,
) {
    let dirs: Vec<PathBuf> = {
        let mut guard = map.lock().unwrap_or_else(|p| p.into_inner());
        match doc_id {
            Some(id) => guard.remove(&id).unwrap_or_default(),
            None => guard.drain().flat_map(|(_, v)| v).collect(),
        }
    };
    for dir in dirs {
        let _ = std::fs::remove_dir_all(&dir);
    }
}

pub(crate) fn cleanup_attachment_temp_dirs(state: &AppState, doc_id: Option<u64>) {
    remove_attachment_temp_dirs(&state.attachment_temp_dirs, doc_id);
}

/// Releases what the shell holds before the process ends: attachment temp dirs, the system-wide
/// hotkey, a scrolling capture, the snapshot overlay window and the pinned images. It also
/// lets the main window close. Safe to repeat.
pub(crate) fn release_shell_resources(app: &AppHandle) {
    let state = app.state::<AppState>();
    cleanup_attachment_temp_dirs(&state, None);
    state.remote_image_allowlist.clear();
    state.allow_close.store(true, Ordering::SeqCst);
    state.hotkey_manager.shutdown();
    state.explorer_preview.shutdown();
    state.directory_watches.release_all();
    crate::commands::snapshot::end_scroll(&state);
    crate::snapshot::close_all_pins();
    if let Some(overlay) = app.get_webview_window(SNAPSHOT_OVERLAY_LABEL) {
        let _ = overlay.destroy();
    }
}

pub(crate) async fn spawn_engine<T, F>(state: &State<'_, AppState>, f: F) -> Result<T, AppError>
where
    T: Send + 'static,
    F: FnOnce(&OmniViewEngine) -> Result<T, AppError> + Send + 'static,
{
    let engine = Arc::clone(&state.engine);
    tauri::async_runtime::spawn_blocking(move || f(&engine))
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}
