use crate::state::{cleanup_attachment_temp_dirs, spawn_engine, AppState, MAIN_WINDOW_LABEL};
use omniview_core::{AnchorCoordinate, AppError, RecentFileSummary, ResourceStatus};
use omniview_engine::{
    DocBookmarkItem, DocClearBookmarksArgs, DocCloseArgs, DocDeleteBookmarkArgs,
    DocGetIdentityArgs, DocGetResourceStatusArgs, DocIdentity, DocInvokeArgs, DocListBookmarksArgs,
    DocListRecentArgs, DocOpenArgs, DocOpenResponse, DocRemoveRecentArgs, DocSaveReadingStateArgs,
    DocSetActiveArgs, DocUpsertBookmarkArgs, HistoryApplyArgs, HistoryState, OpenHistory,
    ProviderInvokeArgs, RequestCancelArgs, WorkspaceSaveArgs,
};
use tauri::{Manager, State};

#[tauri::command]
pub(crate) async fn history_get(state: State<'_, AppState>) -> Result<HistoryState, AppError> {
    spawn_engine(&state, |engine| engine.history_get()).await
}

#[tauri::command]
pub(crate) async fn history_apply(
    state: State<'_, AppState>,
    expected_recent_epoch: u64,
    expected_restore_epoch: u64,
    change: omniview_core::HistoryChange,
) -> Result<HistoryState, AppError> {
    spawn_engine(&state, move |engine| {
        engine.history_apply(HistoryApplyArgs {
            expected_recent_epoch,
            expected_restore_epoch,
            change,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn workspace_save(
    state: State<'_, AppState>,
    restore_epoch: u64,
    seq: u64,
    snapshot: serde_json::Value,
) -> Result<bool, AppError> {
    spawn_engine(&state, move |engine| {
        engine.workspace_save(WorkspaceSaveArgs {
            restore_epoch,
            seq,
            snapshot,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_open(
    state: State<'_, AppState>,
    uri: String,
    history: OpenHistory,
) -> Result<DocOpenResponse, AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_open_args(DocOpenArgs { uri, history })
    })
    .await
}

/// Opens an ephemeral read-only in-memory snapshot from raw binary frame:
/// `[u32_le header_len][utf8_json { name, is_image }][raw_payload_bytes]`.
/// Zero JSON Base64, zero disk writes, isolated from SQLite/recent history.
#[tauri::command]
pub(crate) async fn doc_open_ephemeral(
    window: tauri::Window,
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<DocOpenResponse, AppError> {
    if window.label() != MAIN_WINDOW_LABEL {
        return Err(AppError::internal("unauthorized_window"));
    }
    let frame = crate::commands::snapshot::extract_binary_request_body(request.body())?;
    if frame.len() < 4 {
        return Err(AppError::internal("invalid_ephemeral_frame"));
    }
    let header_len = u32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
    let payload_start = 4usize
        .checked_add(header_len)
        .filter(|&end| end <= frame.len() && header_len <= 1024)
        .ok_or_else(|| AppError::internal("invalid_ephemeral_header"))?;
    #[derive(serde::Deserialize)]
    struct EphemeralHeader {
        name: String,
        #[serde(default)]
        is_image: bool,
    }
    let header: EphemeralHeader = serde_json::from_slice(&frame[4..payload_start])
        .map_err(|_| AppError::internal("invalid_ephemeral_header"))?;
    let bytes = frame[payload_start..].to_vec();
    spawn_engine(&state, move |engine| {
        engine.doc_open_ephemeral(&header.name, bytes, header.is_image)
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_get_identity(
    state: State<'_, AppState>,
    doc_id: u64,
) -> Result<Option<DocIdentity>, AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_get_identity_args(DocGetIdentityArgs { doc_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_get_resource_status(
    window: tauri::Window,
    state: State<'_, AppState>,
    doc_id: u64,
    request_id: u64,
) -> Result<ResourceStatus, AppError> {
    // Admission check: only the main workspace window may observe bound document status.
    if window.label() != MAIN_WINDOW_LABEL {
        return Err(AppError::resource_status_error(
            "unauthorized_window",
            false,
        ));
    }
    let result = spawn_engine(&state, move |engine| {
        engine.doc_get_resource_status_args(DocGetResourceStatusArgs { doc_id, request_id })
    })
    .await?;
    // Delivery check: ensure the calling main window still exists before delivering status.
    if window
        .app_handle()
        .get_webview_window(MAIN_WINDOW_LABEL)
        .is_none()
        || window.label() != MAIN_WINDOW_LABEL
    {
        return Err(AppError::resource_status_error(
            "unauthorized_window",
            false,
        ));
    }
    Ok(result)
}

#[tauri::command]
pub(crate) async fn doc_set_active(
    state: State<'_, AppState>,
    doc_id: Option<u64>,
    visible_doc_ids: Option<Vec<u64>>,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_set_active_args(DocSetActiveArgs {
            doc_id,
            visible_doc_ids,
        });
        Ok(())
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_close(state: State<'_, AppState>, doc_id: u64) -> Result<(), AppError> {
    cleanup_attachment_temp_dirs(&state, Some(doc_id));
    state.remote_image_allowlist.revoke_doc(doc_id);
    spawn_engine(&state, move |engine| {
        engine.doc_close_args(DocCloseArgs { doc_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_invoke(
    state: State<'_, AppState>,
    doc_id: u64,
    action: String,
    payload: Option<serde_json::Value>,
    request_id: Option<u64>,
) -> Result<serde_json::Value, AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_invoke_args(DocInvokeArgs {
            doc_id,
            action,
            payload,
            request_id,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn provider_invoke(
    state: State<'_, AppState>,
    viewer_kind: String,
    action: String,
    payload: Option<serde_json::Value>,
    request_id: Option<u64>,
) -> Result<serde_json::Value, AppError> {
    spawn_engine(&state, move |engine| {
        engine.provider_invoke_args(ProviderInvokeArgs {
            viewer_kind,
            action,
            payload,
            request_id,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_begin_reading_epoch(state: State<'_, AppState>) -> Result<u64, AppError> {
    spawn_engine(&state, |engine| engine.doc_begin_reading_epoch()).await
}

#[tauri::command]
pub(crate) async fn doc_save_reading_state(
    state: State<'_, AppState>,
    doc_id: u64,
    order: omniview_core::ReadingOrder,
    anchor: Option<AnchorCoordinate>,
    zoom_scale: f64,
    view_state: Option<serde_json::Value>,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_save_reading_state_args(DocSaveReadingStateArgs {
            doc_id,
            order,
            anchor,
            zoom_scale,
            view_state,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_list_recent(
    state: State<'_, AppState>,
    limit: Option<usize>,
) -> Result<Vec<RecentFileSummary>, AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_list_recent_args(DocListRecentArgs { limit })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_remove_recent(
    state: State<'_, AppState>,
    uri: String,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_remove_recent_args(DocRemoveRecentArgs { uri })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_clear_recent(state: State<'_, AppState>) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| engine.doc_clear_recent()).await
}

#[tauri::command]
pub(crate) async fn doc_list_bookmarks(
    state: State<'_, AppState>,
    doc_id: u64,
) -> Result<Vec<DocBookmarkItem>, AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_list_bookmarks_args(DocListBookmarksArgs { doc_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_upsert_bookmark(
    state: State<'_, AppState>,
    doc_id: u64,
    bookmark_id: Option<String>,
    title: String,
    anchor: AnchorCoordinate,
) -> Result<DocBookmarkItem, AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_upsert_bookmark_args(DocUpsertBookmarkArgs {
            doc_id,
            bookmark_id,
            title,
            anchor,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_delete_bookmark(
    state: State<'_, AppState>,
    doc_id: u64,
    bookmark_id: String,
) -> Result<bool, AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_delete_bookmark_args(DocDeleteBookmarkArgs {
            doc_id,
            bookmark_id,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_clear_bookmarks(
    state: State<'_, AppState>,
    doc_id: u64,
) -> Result<usize, AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_clear_bookmarks_args(DocClearBookmarksArgs { doc_id })
    })
    .await
}

#[tauri::command]
pub(crate) fn request_cancel(state: State<'_, AppState>, request_id: u64) {
    state
        .engine
        .request_cancel_args(RequestCancelArgs { request_id });
}
