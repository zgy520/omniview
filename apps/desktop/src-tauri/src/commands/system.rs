use crate::main_window::{build_window, WindowKind};
use crate::picker_trace::PickerTrace;
use crate::shell::{
    copy_system_path_to_clipboard, launch_external_url, launch_open_with_default_app,
    launch_reveal_in_file_manager, pasted_location,
};
use crate::state::{
    release_shell_resources, spawn_engine, AppState, EVENT_DIRECTORY_CHANGED,
    EVENT_HANDOFF_COMMITTED, MAIN_WINDOW_LABEL, SNAPSHOT_OVERLAY_LABEL,
};
use crate::tray::{self, TrayLabels};
use crate::window_registry::{AggregatedDemand, PendingHandoff};
use omniview_core::{AdSlotConfig, AppError, EntitlementStatus};
use omniview_engine::{
    EntitlementApplyTokenArgs, PluginInstallArgs, PluginStatus, PluginStatusArgs, PrefsGetArgs,
    PrefsSetArgs, SessionDemand,
};
use omniview_vfs::uri_from_local_path;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use tauri::{Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

#[cfg(feature = "ipc-contract")]
pub(crate) const PICK_FILE_URI_COMMAND: &str = "pick_file_uri";
#[cfg(feature = "ipc-contract")]
pub(crate) const PICK_FILE_URIS_COMMAND: &str = "pick_file_uris";
#[cfg(feature = "ipc-contract")]
pub(crate) const PICK_DIRECTORY_URI_COMMAND: &str = "pick_directory_uri";
#[cfg(feature = "ipc-contract")]
pub(crate) const TAKE_LAUNCH_FILE_URI_COMMAND: &str = "take_launch_file_uri";
#[cfg(feature = "ipc-contract")]
pub(crate) const TAKE_LAUNCH_FILE_URIS_COMMAND: &str = "take_launch_file_uris";
#[cfg(feature = "ipc-contract")]
pub(crate) const WINDOW_MINIMIZE_COMMAND: &str = "window_minimize";
#[cfg(feature = "ipc-contract")]
pub(crate) const WINDOW_TOGGLE_MAXIMIZE_COMMAND: &str = "window_toggle_maximize";
#[cfg(feature = "ipc-contract")]
pub(crate) const WINDOW_CLOSE_COMMAND: &str = "window_close";
#[cfg(feature = "ipc-contract")]
pub(crate) const WINDOW_HIDE_TO_TRAY_COMMAND: &str = "window_hide_to_tray";
#[cfg(feature = "ipc-contract")]
pub(crate) const TRAY_DESTROY_COMMAND: &str = "tray_destroy";
#[cfg(feature = "ipc-contract")]
pub(crate) const TRAY_DEFER_QUIT_COMMAND: &str = "tray_defer_quit";
#[cfg(feature = "ipc-contract")]
pub(crate) const WINDOW_REQUEST_QUIT_COMMAND: &str = "window_request_quit";

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowReportQuitReadyArgs {
    pub accepted: bool,
}

#[cfg(feature = "ipc-contract")]
impl WindowReportQuitReadyArgs {
    pub const COMMAND: &'static str = "window_report_quit_ready";
}
#[cfg(feature = "ipc-contract")]
pub(crate) const EXPLORER_PREVIEW_RESTORE_FOCUS_COMMAND: &str = "explorer_preview_restore_focus";
#[cfg(feature = "ipc-contract")]
pub(crate) const EXPLORER_READ_OS_FILE_CLIPBOARD_COMMAND: &str = "explorer_read_os_file_clipboard";

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExplorerWriteOsFileClipboardArgs {
    pub uris: Vec<String>,
    pub is_cut: bool,
}

#[cfg(feature = "ipc-contract")]
impl ExplorerWriteOsFileClipboardArgs {
    pub const COMMAND: &'static str = "explorer_write_os_file_clipboard";
}
#[cfg(feature = "ipc-contract")]
pub(crate) const APP_CHECK_UPDATE_COMMAND: &str = "app_check_update";

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowSetAlwaysOnTopArgs {
    pub enabled: bool,
}

#[cfg(feature = "ipc-contract")]
impl WindowSetAlwaysOnTopArgs {
    pub const COMMAND: &'static str = "window_set_always_on_top";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowClaimTabArgs {
    pub window_id: String,
    pub tab_key: String,
}

#[cfg(feature = "ipc-contract")]
impl WindowClaimTabArgs {
    pub const COMMAND: &'static str = "window_claim_tab";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowDetachTabArgs {
    pub source_window_id: String,
    pub tab_key: String,
    pub doc_id: u64,
    pub screen_x: Option<f64>,
    pub screen_y: Option<f64>,
    #[serde(default)]
    pub payload_json: Option<String>,
}

#[cfg(feature = "ipc-contract")]
impl WindowDetachTabArgs {
    pub const COMMAND: &'static str = "window_detach_tab";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowAcceptHandoffArgs {
    pub token: String,
    pub target_window_id: String,
}

#[cfg(feature = "ipc-contract")]
impl WindowAcceptHandoffArgs {
    pub const COMMAND: &'static str = "window_accept_handoff";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowRollbackHandoffArgs {
    pub token: String,
}

#[cfg(feature = "ipc-contract")]
impl WindowRollbackHandoffArgs {
    pub const COMMAND: &'static str = "window_rollback_handoff";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowTakeHandoffPayloadArgs {
    pub token: String,
}

#[cfg(feature = "ipc-contract")]
impl WindowTakeHandoffPayloadArgs {
    pub const COMMAND: &'static str = "window_take_handoff_payload";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowCheckWriteGuardArgs {
    pub window_id: String,
    pub tab_key: String,
    pub epoch: u64,
    pub seq: u64,
}

#[cfg(feature = "ipc-contract")]
impl WindowCheckWriteGuardArgs {
    pub const COMMAND: &'static str = "window_check_write_guard";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WindowUpdateDemandArgs {
    pub window_id: String,
    pub focused_doc_id: Option<u64>,
    pub visible_doc_ids: Vec<u64>,
}

#[cfg(feature = "ipc-contract")]
impl WindowUpdateDemandArgs {
    pub const COMMAND: &'static str = "window_update_demand";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteImageAllowHostArgs {
    pub doc_id: u64,
    pub host: String,
}

#[cfg(feature = "ipc-contract")]
impl RemoteImageAllowHostArgs {
    pub const COMMAND: &'static str = "remote_image_allow_host";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RemoteImageRevokeDocArgs {
    pub doc_id: u64,
}

#[cfg(feature = "ipc-contract")]
impl RemoteImageRevokeDocArgs {
    pub const COMMAND: &'static str = "remote_image_revoke_doc";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
pub(crate) struct OpenExternalUrlArgs {
    pub url: String,
}

#[cfg(feature = "ipc-contract")]
impl OpenExternalUrlArgs {
    pub const COMMAND: &'static str = "open_external_url";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
pub(crate) struct RevealInFileManagerArgs {
    pub uri: String,
}

#[cfg(feature = "ipc-contract")]
impl RevealInFileManagerArgs {
    pub const COMMAND: &'static str = "reveal_in_file_manager";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
pub(crate) struct ExplorerCopySystemPathArgs {
    pub uri: String,
}

#[cfg(feature = "ipc-contract")]
impl ExplorerCopySystemPathArgs {
    pub const COMMAND: &'static str = "explorer_copy_system_path";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExplorerWatchDirectoryArgs {
    pub watch_id: String,
    pub uri: String,
}

#[cfg(feature = "ipc-contract")]
impl ExplorerWatchDirectoryArgs {
    pub const COMMAND: &'static str = "explorer_watch_directory";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExplorerUnwatchDirectoryArgs {
    pub watch_id: String,
}

#[cfg(feature = "ipc-contract")]
impl ExplorerUnwatchDirectoryArgs {
    pub const COMMAND: &'static str = "explorer_unwatch_directory";
}

#[cfg(feature = "ipc-contract")]
pub(crate) const EXPLORER_PASTED_LOCATION_COMMAND: &str = "explorer_pasted_location";

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
pub(crate) struct OpenWithDefaultAppArgs {
    pub uri: String,
}

#[cfg(feature = "ipc-contract")]
impl OpenWithDefaultAppArgs {
    pub const COMMAND: &'static str = "open_with_default_app";
}

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Deserialize, ts_rs::TS)]
pub(crate) struct TraySetLabelsArgs {
    pub labels: TrayLabels,
}

#[cfg(feature = "ipc-contract")]
impl TraySetLabelsArgs {
    pub const COMMAND: &'static str = "tray_set_labels";
}

pub(crate) fn picked_path_to_uri(picked: Option<PathBuf>) -> Result<Option<String>, AppError> {
    match picked {
        Some(os_path) => Ok(Some(uri_from_local_path(&os_path)?.as_str().to_string())),
        None => Ok(None),
    }
}

pub(crate) fn picked_paths_to_uris(picked: Option<Vec<PathBuf>>) -> Vec<String> {
    let mut uris = Vec::new();
    if let Some(files) = picked {
        for os_path in files {
            if let Ok(uri) = uri_from_local_path(&os_path) {
                uris.push(uri.as_str().to_string());
            }
        }
    }
    uris
}

pub(crate) fn take_launch_uri_slots(slot: &Mutex<Vec<String>>) -> Vec<String> {
    std::mem::take(&mut *slot.lock().unwrap_or_else(|p| p.into_inner()))
}

#[cfg_attr(not(feature = "ipc-contract"), allow(dead_code))]
pub(crate) fn take_launch_uri_slot(slot: &Mutex<Vec<String>>) -> Option<String> {
    let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
    if guard.is_empty() {
        None
    } else {
        Some(guard.remove(0))
    }
}

#[tauri::command]
pub(crate) async fn plugin_status(
    state: State<'_, AppState>,
    plugin_id: String,
) -> Result<PluginStatus, AppError> {
    spawn_engine(&state, move |engine| {
        Ok(engine.plugin_status_args(PluginStatusArgs { plugin_id }))
    })
    .await
}

#[tauri::command]
pub(crate) async fn plugin_install(
    state: State<'_, AppState>,
    plugin_id: String,
    local_source_uri: Option<String>,
) -> Result<PluginStatus, AppError> {
    spawn_engine(&state, move |engine| {
        engine.plugin_install_args(PluginInstallArgs {
            plugin_id,
            local_source_uri,
        })
    })
    .await
}

#[tauri::command]
pub(crate) fn entitlement_status(state: State<'_, AppState>) -> EntitlementStatus {
    state.engine.entitlement_status()
}

#[tauri::command]
pub(crate) async fn entitlement_apply_token(
    state: State<'_, AppState>,
    token_json: String,
) -> Result<EntitlementStatus, AppError> {
    spawn_engine(&state, move |engine| {
        engine.entitlement_apply_token_args(EntitlementApplyTokenArgs { token_json })
    })
    .await
}

#[tauri::command]
pub(crate) async fn entitlement_clear_token(
    state: State<'_, AppState>,
) -> Result<EntitlementStatus, AppError> {
    spawn_engine(&state, move |engine| engine.entitlement_clear_token()).await
}

#[tauri::command]
pub(crate) async fn prefs_get(
    state: State<'_, AppState>,
    key: String,
) -> Result<Option<serde_json::Value>, AppError> {
    spawn_engine(&state, move |engine| {
        engine.prefs_get_args(PrefsGetArgs { key })
    })
    .await
}

#[tauri::command]
pub(crate) async fn prefs_set(
    state: State<'_, AppState>,
    key: String,
    value: serde_json::Value,
) -> Result<(), AppError> {
    let is_explorer_preview = key == crate::explorer_preview::EXPLORER_PREVIEW_PREF_KEY;
    let enabled = is_explorer_preview.then(|| value.as_bool()).flatten();
    spawn_engine(&state, move |engine| {
        engine.prefs_set_args(PrefsSetArgs { key, value })
    })
    .await?;
    if let Some(flag) = enabled {
        state.explorer_preview.set_enabled(flag);
    }
    Ok(())
}

/// Restores focus to the Explorer window that triggered the spacebar
/// preview (OPEN-03). False when no live target exists.
#[tauri::command]
pub(crate) fn explorer_preview_restore_focus(state: State<'_, AppState>) -> bool {
    state.explorer_preview.restore_explorer_focus()
}

#[tauri::command]
pub(crate) fn ad_slot_config(state: State<'_, AppState>) -> AdSlotConfig {
    state.engine.ad_slot_config()
}

/// OS boundary file picker: returns canonical `ResourceUri`, never exposing raw OS paths to UI.
#[tauri::command]
pub(crate) async fn pick_file_uri(app: tauri::AppHandle) -> Result<Option<String>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = match app.dialog().file().blocking_pick_file() {
            Some(file_path) => Some(
                file_path
                    .into_path()
                    .map_err(|e| AppError::internal(format!("dialog path: {e}")))?,
            ),
            None => None,
        };
        picked_path_to_uri(picked)
    })
    .await
    .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

/// Multi-file OS picker: returns normalized `ResourceUri`s without leaking OS paths.
#[tauri::command]
pub(crate) async fn pick_file_uris(app: tauri::AppHandle) -> Result<Vec<String>, AppError> {
    let trace = crate::picker_trace::PickerTrace::start_if_requested();
    if let Some(trace) = &trace {
        trace.mark("command_entry");
    }
    let watcher = trace.as_ref().map(PickerTrace::spawn_watcher);
    let trace_clone = trace.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        if let Some(trace) = &trace_clone {
            trace.mark("blocking_start");
            trace.mark("plugin_call");
        }
        let picked = app.dialog().file().blocking_pick_files().map(|files| {
            files
                .into_iter()
                .filter_map(|file_path| file_path.into_path().ok())
                .collect::<Vec<_>>()
        });
        if let Some(trace) = &trace_clone {
            trace.mark("plugin_return");
        }
        let uris = picked_paths_to_uris(picked);
        if let Some(trace) = &trace_clone {
            trace.mark("converted");
        }
        uris
    })
    .await
    .map_err(|e| AppError::internal(format!("task join: {e}")))?;
    if let Some(trace) = trace {
        trace.mark("command_done");
        trace.finish(watcher);
    }
    Ok(result)
}

/// Directory picker (EXP-02): returns the canonical directory URI, never a bare path.
#[tauri::command]
pub(crate) async fn pick_directory_uri(app: tauri::AppHandle) -> Result<Option<String>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let picked = match app.dialog().file().blocking_pick_folder() {
            Some(file_path) => Some(
                file_path
                    .into_path()
                    .map_err(|e| AppError::internal(format!("dialog path: {e}")))?,
            ),
            None => None,
        };
        picked_path_to_uri(picked)
    })
    .await
    .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

/// Returns and consumes the initial file URI passed via CLI / OS "Open with", if any.
/// Also marks the frontend ready for external-URI events (see `shell`).
#[tauri::command]
pub(crate) fn take_launch_file_uri(state: State<'_, AppState>) -> Option<String> {
    let queued = crate::shell::drain_queued_external_uris();
    let mut launch = take_launch_uri_slots(&state.launch_uris);
    launch.extend(queued);
    if launch.is_empty() {
        None
    } else {
        let first = launch.remove(0);
        // Keep the rest for the multi-file take instead of dropping them.
        *state.launch_uris.lock().unwrap_or_else(|p| p.into_inner()) = launch;
        Some(first)
    }
}

/// Returns and consumes all initial file URIs passed via CLI / OS multi-selection launch,
/// plus any external URIs queued while the frontend was still starting.
#[tauri::command]
pub(crate) fn take_launch_file_uris(state: State<'_, AppState>) -> Vec<String> {
    let mut launch = take_launch_uri_slots(&state.launch_uris);
    launch.extend(crate::shell::drain_queued_external_uris());
    launch
}

/// Opens validated external `http`/`https`/`mailto` URLs in the system default browser/handler.
#[tauri::command]
pub(crate) async fn open_external_url(url: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || launch_external_url(&url))
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

/// Reveals a `file://` resource in the OS file manager, selecting the file when present.
#[tauri::command]
pub(crate) async fn reveal_in_file_manager(uri: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || launch_reveal_in_file_manager(&uri))
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

/// EXP-14: copies the system path for a canonical URI to the clipboard
/// inside the host boundary; the bare path never returns to the frontend.
#[tauri::command]
pub(crate) async fn explorer_copy_system_path(uri: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || copy_system_path_to_clipboard(&uri))
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

/// EXP-35: reports changes of the folder on screen to the calling window. `false`
/// means the folder cannot be watched and the page should recheck it on a timer.
#[tauri::command]
pub(crate) async fn explorer_watch_directory(
    window: tauri::Window,
    state: State<'_, AppState>,
    watch_id: String,
    uri: String,
) -> Result<bool, AppError> {
    let watches = Arc::clone(&state.directory_watches);
    tauri::async_runtime::spawn_blocking(move || {
        let label = window.label().to_string();
        let event_id = watch_id.clone();
        watches.watch(&label, &watch_id, &uri, move || {
            let _ = window.emit_to(window.label(), EVENT_DIRECTORY_CHANGED, event_id.as_str());
        })
    })
    .await
    .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

#[tauri::command]
pub(crate) fn explorer_unwatch_directory(
    window: tauri::Window,
    state: State<'_, AppState>,
    watch_id: String,
) {
    state.directory_watches.unwatch(window.label(), &watch_id);
}

/// EXP-36: the folder or file whose system path is on the clipboard, as a URI.
#[tauri::command]
pub(crate) async fn explorer_pasted_location() -> Result<Option<String>, AppError> {
    tauri::async_runtime::spawn_blocking(pasted_location)
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

/// Writes canonical `file://` URIs to the OS file clipboard (`CF_HDROP`).
#[tauri::command]
pub(crate) async fn explorer_write_os_file_clipboard(
    uris: Vec<String>,
    is_cut: bool,
) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::shell::write_os_file_clipboard(&uris, is_cut)
    })
    .await
    .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

/// Reads canonical `file://` URIs from the OS file clipboard (`CF_HDROP`).
#[tauri::command]
pub(crate) async fn explorer_read_os_file_clipboard(
) -> Result<Option<crate::shell::OsFileClipboardPayload>, AppError> {
    tauri::async_runtime::spawn_blocking(crate::shell::read_os_file_clipboard)
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

/// Opens a validated local `file://` resource with the operating system's default application.
#[tauri::command]
pub(crate) async fn open_with_default_app(uri: String) -> Result<(), AppError> {
    tauri::async_runtime::spawn_blocking(move || launch_open_with_default_app(&uri))
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

#[tauri::command]
pub(crate) fn window_minimize(window: tauri::Window) -> Result<(), AppError> {
    window
        .minimize()
        .map_err(|e| AppError::internal(format!("window minimize: {e}")))
}

#[tauri::command]
pub(crate) fn window_toggle_maximize(window: tauri::Window) -> Result<bool, AppError> {
    let is_max = window
        .is_maximized()
        .map_err(|e| AppError::internal(format!("window state: {e}")))?;
    if is_max {
        window
            .unmaximize()
            .map_err(|e| AppError::internal(format!("window unmaximize: {e}")))?;
        Ok(false)
    } else {
        window
            .maximize()
            .map_err(|e| AppError::internal(format!("window maximize: {e}")))?;
        Ok(true)
    }
}

#[tauri::command]
pub(crate) fn window_set_always_on_top(
    window: tauri::Window,
    enabled: bool,
) -> Result<bool, AppError> {
    window
        .set_always_on_top(enabled)
        .map_err(|e| AppError::internal(format!("window always on top: {e}")))?;
    Ok(enabled)
}

/// Ends the app for real when closing the main window; secondary detached windows close
/// independently without releasing global shell resources or exiting the process (ADR-016).
#[tauri::command]
pub(crate) fn window_close(window: tauri::Window) -> Result<(), AppError> {
    let last = window
        .state::<AppState>()
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .is_last_window();
    if last {
        release_shell_resources(window.app_handle());
    }
    // The frontend has already flushed this window. Do not emit another CloseRequested.
    window
        .destroy()
        .map_err(|e| AppError::internal(format!("window close: {e}")))
}

/// Claims tab ownership for `window_id` and returns its monotonic epoch (`WS-03`, ADR-016).
#[tauri::command]
pub(crate) fn window_claim_tab(
    window: tauri::Window,
    state: State<'_, AppState>,
    window_id: String,
    tab_key: String,
) -> u64 {
    let mut reg = state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    if window.label() != window_id {
        return 0;
    }
    reg.claim_tab(&window_id, &tab_key)
}

/// Phase 1 of ADR-016 atomic tab detach: allocates a secondary window and handoff token,
/// then opens the detached WebView window. Rolls back automatically if window creation fails.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn window_detach_tab(
    window: tauri::Window,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    source_window_id: String,
    tab_key: String,
    doc_id: u64,
    screen_x: Option<f64>,
    screen_y: Option<f64>,
    payload_json: Option<String>,
) -> Result<PendingHandoff, AppError> {
    let handoff = {
        let mut reg = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if window.label() != source_window_id || !reg.owns_doc(&source_window_id, doc_id) {
            return Err(AppError::internal("stale_document_owner"));
        }
        reg.begin_detach(&source_window_id, &tab_key, doc_id)
            .map_err(AppError::internal)?
    };
    if let Some(payload) = payload_json {
        let mut payloads = state
            .handoff_payloads
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        payloads.insert(handoff.token.clone(), payload);
    }

    let target_url = format!(
        "index.html?windowId={}&handoffToken={}",
        handoff.target_window_id, handoff.token
    );
    let mut builder = tauri::WebviewWindowBuilder::new(
        &app,
        &handoff.target_window_id,
        tauri::WebviewUrl::App(target_url.into()),
    )
    .inner_size(1100.0, 760.0)
    .min_inner_size(640.0, 420.0)
    .decorations(false)
    .center();
    builder = crate::main_window::apply_initial_appearance(&app, builder);
    if let (Some(x), Some(y)) = (screen_x, screen_y) {
        if x.is_finite() && y.is_finite() {
            builder = builder.position(x, y);
        }
    }
    if build_window(builder, WindowKind::Detached).is_err() {
        let mut payloads = state
            .handoff_payloads
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        payloads.remove(&handoff.token);
        drop(payloads);
        let mut reg = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let _ = reg.rollback_handoff(&handoff.token);
        return Err(AppError::internal("detach_window_build_failed"));
    }
    Ok(handoff)
}

/// Phase 2 of ADR-016 atomic tab detach: confirms target window mount exclusively once
/// and notifies the source window so it can remove the transferred tab without closing `doc_id`.
#[tauri::command]
pub(crate) fn window_accept_handoff(
    window: tauri::Window,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    token: String,
    target_window_id: String,
) -> Result<PendingHandoff, AppError> {
    let handoff = {
        let mut reg = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if window.label() != target_window_id
            || !reg
                .pending(&token)
                .is_some_and(|h| reg.owns_doc(&h.source_window_id, h.doc_id))
        {
            return Err(AppError::internal("stale_document_owner"));
        }
        reg.accept_handoff(&token, &target_window_id)
            .map_err(AppError::internal)?
    };
    if let Some(src) = app.get_webview_window(&handoff.source_window_id) {
        let _ = src.emit_to(src.label(), EVENT_HANDOFF_COMMITTED, &handoff);
    }
    Ok(handoff)
}

/// Takes and removes the serialized tab snapshot associated with a detach handoff token.
#[tauri::command]
pub(crate) fn window_take_handoff_payload(
    window: tauri::Window,
    state: State<'_, AppState>,
    token: String,
) -> Option<String> {
    let reg = state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    if reg.pending(&token)?.target_window_id != window.label() {
        return None;
    }
    let mut payloads = state
        .handoff_payloads
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    payloads.remove(&token)
}

/// Rolls back an unconfirmed handoff and destroys the detached window if it still exists.
#[tauri::command]
pub(crate) fn window_rollback_handoff(
    window: tauri::Window,
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    token: String,
) -> Result<Option<PendingHandoff>, AppError> {
    let rolled_back = {
        let mut reg = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if !reg.pending(&token).is_some_and(|h| {
            window.label() == h.source_window_id || window.label() == h.target_window_id
        }) {
            return Ok(None);
        }
        state
            .handoff_payloads
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&token);
        reg.rollback_handoff(&token)
    };
    if let Some(ref handoff) = rolled_back {
        if let Some(win) = app.get_webview_window(&handoff.target_window_id) {
            let _ = win.destroy();
        }
    }
    Ok(rolled_back)
}

/// Rejects late, stale-epoch, or wrong-window state writes after ownership transfers (`WS-03`).
#[tauri::command]
pub(crate) fn window_check_write_guard(
    window: tauri::Window,
    state: State<'_, AppState>,
    window_id: String,
    tab_key: String,
    epoch: u64,
    seq: u64,
) -> bool {
    let mut reg = state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner());
    window.label() == window_id && reg.check_write_guard(&window_id, &tab_key, epoch, seq)
}

/// Updates one window's visible document contribution and applies the cross-window union to engine.
#[tauri::command]
pub(crate) fn window_update_demand(
    window: tauri::Window,
    state: State<'_, AppState>,
    window_id: String,
    focused_doc_id: Option<u64>,
    visible_doc_ids: Vec<u64>,
) -> Result<AggregatedDemand, AppError> {
    if window.label() != window_id {
        return Err(AppError::internal("window_mismatch"));
    }
    let demand = {
        let mut reg = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        reg.update_window_demand(&window_id, focused_doc_id, visible_doc_ids)
    };
    state.engine.apply_session_demand(SessionDemand {
        focused_doc_id: demand.focused_doc_id,
        visible_doc_ids: demand.visible_doc_ids.clone(),
        preview_doc_ids: None,
    });
    Ok(demand)
}

#[cfg(target_os = "windows")]
fn trim_process_working_set() {
    extern "system" {
        fn GetCurrentProcess() -> *mut std::ffi::c_void;
        fn SetProcessWorkingSetSize(
            process: *mut std::ffi::c_void,
            minimum_working_set_size: usize,
            maximum_working_set_size: usize,
        ) -> i32;
    }
    unsafe {
        let _ = SetProcessWorkingSetSize(GetCurrentProcess(), usize::MAX, usize::MAX);
    }
}

#[cfg(not(target_os = "windows"))]
fn trim_process_working_set() {}

/// Hides the main window to the system tray. Returns `false` when there is no tray icon, so the
/// caller can close for real instead of leaving a hidden window nobody can bring back.
#[tauri::command]
pub(crate) fn window_hide_to_tray(app: tauri::AppHandle) -> Result<bool, AppError> {
    if !tray::is_active(&app) {
        return Ok(false);
    }
    let Some(main) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return Ok(false);
    };
    main.set_always_on_top(false)
        .map_err(|e| AppError::internal(format!("window always on top: {e}")))?;
    main.hide()
        .map_err(|e| AppError::internal(format!("window hide: {e}")))?;
    if let Some(state) = app.try_state::<AppState>() {
        if !state.snapshot_overlay_active.load(Ordering::SeqCst) {
            if let Some(overlay) = app.get_webview_window(SNAPSHOT_OVERLAY_LABEL) {
                let _ = overlay.destroy();
            }
        }
        let mut registry = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let demand = registry.update_window_demand(MAIN_WINDOW_LABEL, None, Vec::new());
        let last = registry.is_last_window();
        drop(registry);
        state.engine.apply_session_demand(SessionDemand {
            focused_doc_id: demand.focused_doc_id,
            visible_doc_ids: demand.visible_doc_ids,
            preview_doc_ids: if last { Some(Vec::new()) } else { None },
        });
        if !last {
            return Ok(true);
        }
        let engine = Arc::clone(&state.engine);
        std::thread::spawn(move || {
            engine.trim_memory();
            trim_process_working_set();
        });
    }
    Ok(true)
}

/// Creates the tray icon on first use and sets its texts, rendered by the frontend in the
/// active language.
#[tauri::command]
pub(crate) fn tray_set_labels(app: tauri::AppHandle, labels: TrayLabels) -> Result<(), AppError> {
    tray::apply_labels(&app, &labels)
}

/// Removes the system tray icon when "close to tray" residency is turned off.
#[tauri::command]
pub(crate) fn tray_destroy(app: tauri::AppHandle) -> Result<(), AppError> {
    tray::destroy(&app)
}

/// Disarms any in-flight quit watchdog/coordinator and surfaces the calling dirty window
/// so unsaved confirmation dialogs stay interactive.
#[tauri::command]
pub(crate) fn tray_defer_quit(window: tauri::WebviewWindow, app: tauri::AppHandle) {
    tray::defer_quit(&app, window.label());
}

/// Initiates coordinated quit across all open windows (`File > Quit` when multi-window).
/// Returns `true` when coordinated quit started, `false` when only one window is open.
#[tauri::command]
pub(crate) fn window_request_quit(app: tauri::AppHandle, state: State<'_, AppState>) -> bool {
    let last = state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .is_last_window();
    if last {
        return false;
    }
    tray::request_quit(&app);
    true
}

/// Reports this window's decision during a coordinated multi-window quit.
#[tauri::command]
pub(crate) fn window_report_quit_ready(
    window: tauri::WebviewWindow,
    app: tauri::AppHandle,
    accepted: bool,
) -> bool {
    tray::report_quit_ready(&app, window.label(), accepted)
}

/// Grants one host for one document. The document must currently be open and be a Markdown
/// document (the only kind that renders remote images); consent for a guessed, closed, or
/// non-Markdown doc_id is refused instead of accumulating in the allowlist.
#[tauri::command]
pub(crate) fn remote_image_allow_host(
    state: State<'_, AppState>,
    doc_id: u64,
    host: String,
) -> Result<(), AppError> {
    crate::remote_image::ensure_remote_image_doc(&state.engine, doc_id)?;
    let _ = state.remote_image_allowlist.allow(doc_id, &host)?;
    Ok(())
}

#[tauri::command]
pub(crate) fn remote_image_revoke_doc(state: State<'_, AppState>, doc_id: u64) {
    state.remote_image_allowlist.revoke_doc(doc_id);
}

/// Checks GitHub Releases (`releases/latest`) for a newer stable desktop version.
#[tauri::command]
pub(crate) async fn app_check_update() -> Result<crate::update_check::UpdateCheckResult, AppError> {
    tauri::async_runtime::spawn_blocking(crate::update_check::check_latest_release)
        .await
        .map_err(|e| AppError::internal(format!("task join: {e}")))?
}
