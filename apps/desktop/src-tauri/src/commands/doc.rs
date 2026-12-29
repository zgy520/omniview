use crate::state::{cleanup_attachment_temp_dirs, spawn_engine, AppState, MAIN_WINDOW_LABEL};
use omniview_core::{AnchorCoordinate, AppError, RecentFileSummary, ResourceStatus};
use omniview_engine::{
    DocBookmarkItem, DocClearBookmarksArgs, DocCloseArgs, DocDeleteBookmarkArgs,
    DocGetIdentityArgs, DocGetResourceStatusArgs, DocIdentity, DocInvokeArgs, DocListBookmarksArgs,
    DocListRecentArgs, DocOpenArgs, DocOpenResponse, DocRemoveRecentArgs, DocSaveReadingStateArgs,
    DocSetActiveArgs, DocUpsertBookmarkArgs, DomainInvokeArgs, HistoryApplyArgs, HistoryState,
    OpenHistory, ProviderInvokeArgs, RequestCancelArgs, WorkspaceSaveArgs,
};
use tauri::{Manager, State};

/// Request IDs are window-segmented by the frontend transport: the main
/// window owns the low 32-bit segment, secondary window `win-N` owns segment
/// N, and local sequence numbers start above 100. A window may cancel only
/// request IDs from its own segment.
pub(crate) fn request_id_belongs_to_window(window_label: &str, request_id: u64) -> bool {
    const STRIDE: u64 = 1 << 32;
    let segment = request_id / STRIDE;
    let local = request_id % STRIDE;
    if local <= 100 {
        return false;
    }
    if window_label == MAIN_WINDOW_LABEL {
        return segment == 0;
    }
    let Some(seq) = window_label
        .strip_prefix("win-")
        .and_then(|rest| rest.parse::<u64>().ok())
    else {
        return false;
    };
    seq > 0 && segment == seq
}

fn validate_request_id(label: &str, request_id: Option<u64>) -> Result<(), AppError> {
    // Zero denotes an unnumbered call and never enters the shared ID map.
    if let Some(id) = request_id.filter(|id| *id != 0) {
        if !request_id_belongs_to_window(label, id) {
            return Err(AppError::resource_status_error("invalid_request_id", false));
        }
    }
    Ok(())
}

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
    window: tauri::Window,
    state: State<'_, AppState>,
    restore_epoch: u64,
    seq: u64,
    snapshot: serde_json::Value,
) -> Result<bool, AppError> {
    let next = state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .save_window(
            window.label(),
            WorkspaceSaveArgs {
                restore_epoch,
                seq,
                snapshot,
            },
        )?;
    let Some(next) = next else { return Ok(false) };
    spawn_engine(&state, move |engine| engine.workspace_save(next)).await
}

#[tauri::command]
pub(crate) async fn doc_open(
    window: tauri::Window,
    state: State<'_, AppState>,
    uri: String,
    history: OpenHistory,
) -> Result<DocOpenResponse, AppError> {
    let opened = spawn_engine(&state, move |engine| {
        engine.doc_open_args(DocOpenArgs { uri, history })
    })
    .await?;
    bind_opened(&state, window.label(), opened).await
}

async fn bind_opened(
    state: &State<'_, AppState>,
    window: &str,
    opened: DocOpenResponse,
) -> Result<DocOpenResponse, AppError> {
    let doc = opened.doc_id;
    if state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .track_doc(window, doc)
    {
        return Ok(opened);
    }
    spawn_engine(state, move |engine| engine.doc_close(doc)).await?;
    Err(AppError::internal("window_closed"))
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
    let registered = state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .is_registered(window.label());
    if !registered {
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
    let opened = spawn_engine(&state, move |engine| {
        engine.doc_open_ephemeral(&header.name, bytes, header.is_image)
    })
    .await?;
    bind_opened(&state, window.label(), opened).await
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
    // Admission check: only the window that owns the document may observe
    // its status. This supports the owning secondary window and rejects a
    // main window querying a document it does not own.
    let owns_doc = |state: &State<'_, AppState>| {
        state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .owns_doc(window.label(), doc_id)
    };
    validate_request_id(window.label(), Some(request_id))?;
    if !owns_doc(&state) {
        return Err(AppError::resource_status_error(
            "unauthorized_window",
            false,
        ));
    }
    let result = spawn_engine(&state, move |engine| {
        engine.doc_get_resource_status_args(DocGetResourceStatusArgs { doc_id, request_id })
    })
    .await?;
    // Delivery check: ownership must still hold when the result is delivered
    // (tab handoff/close during the probe revokes delivery).
    if window
        .app_handle()
        .get_webview_window(window.label())
        .is_none()
        || !owns_doc(&state)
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
    preview_doc_ids: Option<Vec<u64>>,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.doc_set_active_args(DocSetActiveArgs {
            doc_id,
            visible_doc_ids,
            preview_doc_ids,
        });
        Ok(())
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_close(
    window: tauri::Window,
    state: State<'_, AppState>,
    doc_id: u64,
) -> Result<(), AppError> {
    if !state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .release_doc(window.label(), doc_id)
    {
        return Ok(());
    }
    cleanup_attachment_temp_dirs(&state, Some(doc_id));
    state.remote_image_allowlist.revoke_doc(doc_id);
    spawn_engine(&state, move |engine| {
        engine.doc_close_args(DocCloseArgs { doc_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn doc_invoke(
    window: tauri::Window,
    state: State<'_, AppState>,
    doc_id: u64,
    action: String,
    payload: Option<serde_json::Value>,
    request_id: Option<u64>,
) -> Result<serde_json::Value, AppError> {
    validate_request_id(window.label(), request_id)?;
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
    window: tauri::Window,
    state: State<'_, AppState>,
    viewer_kind: String,
    action: String,
    payload: Option<serde_json::Value>,
    request_id: Option<u64>,
) -> Result<serde_json::Value, AppError> {
    validate_request_id(window.label(), request_id)?;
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
pub(crate) async fn domain_invoke(
    window: tauri::Window,
    state: State<'_, AppState>,
    domain: String,
    action: String,
    payload: Option<serde_json::Value>,
    request_id: Option<u64>,
) -> Result<serde_json::Value, AppError> {
    // Desktop editor calls must pass through the typed, window-scoped adapters.
    if domain == "editor" {
        return Err(AppError::unsupported_operation("editor_domain_transport"));
    }
    validate_request_id(window.label(), request_id)?;
    if let Some(obj) = payload.as_ref().and_then(|v| v.as_object()) {
        for key in ["requestId", "request_id"] {
            if let Some(inner_id) = obj.get(key).and_then(|v| v.as_u64()) {
                validate_request_id(window.label(), Some(inner_id))?;
            }
        }
    }
    spawn_engine(&state, move |engine| {
        engine.domain_invoke_args(DomainInvokeArgs {
            domain,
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
    window: tauri::Window,
    state: State<'_, AppState>,
    doc_id: u64,
    order: omniview_core::ReadingOrder,
    anchor: Option<AnchorCoordinate>,
    zoom_scale: f64,
    view_state: Option<serde_json::Value>,
) -> Result<(), AppError> {
    if !state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .owns_doc(window.label(), doc_id)
    {
        return Err(AppError::internal("stale_document_owner"));
    }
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
pub(crate) async fn doc_apply_bookmark_intent(
    window: tauri::Window,
    state: State<'_, AppState>,
    doc_id: u64,
    expected_file_id: String,
    content_generation: u64,
    intent: omniview_core::BookmarkIntent,
) -> Result<omniview_core::BookmarkOutcome, AppError> {
    spawn_engine(&state, move |engine| {
        let state = window.state::<AppState>();
        let owner = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if !owner.owns_doc(window.label(), doc_id) {
            return Err(AppError::internal("stale_document_owner"));
        }
        engine.doc_apply_bookmark_intent_args(omniview_engine::DocApplyBookmarkIntentArgs {
            doc_id,
            expected_file_id,
            content_generation,
            intent,
        })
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
pub(crate) fn request_cancel(window: tauri::Window, state: State<'_, AppState>, request_id: u64) {
    // Window-scoped cancellation: knowing another window's predictable
    // request ID is not authority to cancel its work.
    if !request_id_belongs_to_window(window.label(), request_id) {
        return;
    }
    state
        .engine
        .request_cancel_args(RequestCancelArgs { request_id });
}

#[cfg(test)]
mod tests {
    use super::request_id_belongs_to_window;
    use crate::window_registry::WindowRegistry;

    #[test]
    fn request_cancel_is_scoped_to_the_owning_window_segment() {
        const STRIDE: u64 = 1 << 32;
        assert!(super::validate_request_id("main", Some(STRIDE + 101)).is_err());
        assert!(super::validate_request_id("win-1", Some(101)).is_err());
        assert!(super::validate_request_id("win-1", Some(0)).is_ok());
        assert!(request_id_belongs_to_window("main", 101));
        assert!(!request_id_belongs_to_window("main", STRIDE + 101));
        assert!(request_id_belongs_to_window("win-1", STRIDE + 101));
        assert!(!request_id_belongs_to_window("win-1", 101));
        assert!(!request_id_belongs_to_window("win-2", STRIDE + 101));
        assert!(!request_id_belongs_to_window("win-1", STRIDE + 100));
        assert!(!request_id_belongs_to_window("other", 101));
    }

    #[test]
    fn resource_status_authorization_follows_document_ownership() {
        let mut registry = WindowRegistry::new();
        registry.register_window("win-1");
        assert!(registry.track_doc("win-1", 42));
        // Owning secondary window is authorized; non-owning main is not.
        assert!(registry.owns_doc("win-1", 42));
        assert!(!registry.owns_doc("main", 42));
        assert!(!registry.owns_doc("win-1", 43));
    }
}
