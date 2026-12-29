//! Lightweight text editor Tauri command wrappers (ADR-024 / P2-04).
//!
//! All business logic, encoding/EOL fidelity, OCC conflict diffing, and
//! recovery WAL management live inside the headless `omniview-editor-text`
//! crate, wired into `OmniViewEngine` by `omniview-wiring`.

use crate::state::{spawn_engine, AppState};
use omniview_core::AppError;
use omniview_engine::engine::editor_frame;
use omniview_engine::{
    EditorCloseDraftArgs, EditorDiscardRecoveryArgs, EditorRecoveryItem,
    EditorSavePastedImageResult,
};
use omniview_vfs::uri_from_local_path;
use tauri::State;
use tauri_plugin_dialog::DialogExt;

async fn invoke_frame(
    command: &str,
    label: &str,
    state: &State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<tauri::ipc::Response, AppError> {
    let tauri::ipc::InvokeBody::Raw(raw) = request.body() else {
        return Err(AppError::internal("editor_binary_required"));
    };
    let frame = editor_frame::Request::decode(command, raw)?;
    let recovery = frame.recovery_id().map(str::to_owned);
    {
        let mut registry = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if !registry.is_registered(label)
            || frame
                .required_draft()?
                .is_some_and(|id| !registry.owns_draft(label, id))
        {
            return Err(AppError::internal("unauthorized_window"));
        }
        if recovery
            .as_deref()
            .is_some_and(|id| !registry.begin_recovery(label, id, false))
        {
            return Err(AppError::internal("editor_recovery_in_use"));
        }
    }
    let result = spawn_engine(state, move |engine| frame.execute(engine)).await;
    let (bytes, unbound) = {
        let mut registry = state
            .window_registry
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let Some(id) = recovery {
            registry.finish_recovery(&id);
        }
        let reply = result?;
        let unbound = reply
            .opened_draft
            .filter(|id| !registry.track_draft(label, id));
        (reply.bytes, unbound)
    };
    if let Some(draft_id) = unbound {
        spawn_engine(state, move |engine| {
            engine.editor_close_draft_args(EditorCloseDraftArgs { draft_id })
        })
        .await?;
        return Err(AppError::internal("window_closed"));
    }
    Ok(tauri::ipc::Response::new(bytes))
}

macro_rules! editor_commands {
    ($($name:ident),+ $(,)?) => {$(
        #[tauri::command]
        pub(crate) async fn $name(
            window: tauri::WebviewWindow,
            state: State<'_, AppState>,
            request: tauri::ipc::Request<'_>,
        ) -> Result<tauri::ipc::Response, AppError> {
            invoke_frame(stringify!($name), window.label(), &state, request).await
        }
    )+};
}

editor_commands!(
    editor_open_file,
    editor_create_draft,
    editor_save,
    editor_save_as,
    editor_diff_with_disk,
    editor_write_recovery,
    editor_validate_config,
    editor_format_json,
    editor_render_markdown_preview,
);

#[tauri::command]
pub(crate) async fn editor_list_recoveries(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Vec<EditorRecoveryItem>, AppError> {
    if !state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .is_registered(window.label())
    {
        return Err(AppError::internal("unauthorized_window"));
    }
    spawn_engine(&state, |engine| engine.editor_list_recoveries()).await
}

#[tauri::command]
pub(crate) async fn editor_discard_recovery(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    draft_id: String,
) -> Result<(), AppError> {
    if !state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .begin_recovery(window.label(), &draft_id, true)
    {
        return Err(AppError::internal("unauthorized_window"));
    }
    let id = draft_id.clone();
    let result = spawn_engine(&state, move |engine| {
        engine.editor_discard_recovery_args(EditorDiscardRecoveryArgs { draft_id })
    })
    .await;
    state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .finish_recovery(&id);
    result
}

#[tauri::command]
pub(crate) async fn editor_close_draft(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    draft_id: String,
) -> Result<(), AppError> {
    if !state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .release_draft(window.label(), &draft_id)
    {
        return Err(AppError::internal("unauthorized_window"));
    }
    spawn_engine(&state, move |engine| {
        engine.editor_close_draft_args(EditorCloseDraftArgs { draft_id })
    })
    .await
}

#[cfg(feature = "ipc-contract")]
pub(crate) const EDITOR_PICK_SAVE_URI_COMMAND: &str = "editor_pick_save_uri";

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub(crate) struct EditorPickSaveUriArgs {
    pub default_name: String,
}

/// Opens a native OS Save dialog and returns a canonical `ResourceUri` without
/// exposing bare OS paths to the frontend.
#[tauri::command]
pub(crate) async fn editor_pick_save_uri(
    app: tauri::AppHandle,
    default_name: String,
) -> Result<Option<String>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let safe_name = default_name
            .replace(['/', '\\', '\0'], "_")
            .trim()
            .to_string();
        let file_name = if safe_name.is_empty() {
            "untitled.txt".to_string()
        } else {
            safe_name
        };
        let picked = app
            .dialog()
            .file()
            .set_file_name(&file_name)
            .blocking_save_file();
        let Some(file_path) = picked else {
            return Ok(None);
        };
        let path = file_path
            .into_path()
            .map_err(|e| AppError::internal(format!("editor save path: {e}")))?;
        Ok(Some(uri_from_local_path(&path)?.as_str().to_string()))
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

/// Saves a pasted clipboard image as raw binary bytes (ZERO JSON Base64)
/// into the Markdown document's sibling `assets/` directory.
#[tauri::command]
pub(crate) async fn editor_save_pasted_image(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<EditorSavePastedImageResult, AppError> {
    let header_val = request
        .headers()
        .get("x-omniview-doc-uri")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| AppError::internal("missing x-omniview-doc-uri header"))?;
    let doc_uri = percent_decode_header(header_val);
    let bytes =
        crate::commands::snapshot::extract_binary_request_body(request.body())?.into_owned();
    spawn_engine(&state, move |engine| {
        engine.editor_save_pasted_image(&doc_uri, &bytes)
    })
    .await
}
