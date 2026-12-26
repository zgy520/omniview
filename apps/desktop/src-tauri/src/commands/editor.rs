//! Lightweight text editor Tauri command wrappers (ADR-024 / P2-04).
//!
//! All business logic, encoding/EOL fidelity, OCC conflict diffing, and
//! recovery WAL management live inside the headless `omniview-editor-text`
//! crate, wired into `OmniViewEngine` by `omniview-wiring`.

use crate::state::{spawn_engine, AppState};
use omniview_core::AppError;
use omniview_engine::{
    EditorCloseDraftArgs, EditorConfigKind, EditorCreateDraftArgs, EditorDiffWithDiskArgs,
    EditorDiffWithDiskResult, EditorDiscardRecoveryArgs, EditorEncoding, EditorFormatJsonArgs,
    EditorFormatJsonResult, EditorLineEnding, EditorOpenFileArgs, EditorRecoveryItem,
    EditorRecoveryWriteArgs, EditorRenderMarkdownArgs, EditorRenderMarkdownResult, EditorSaveArgs,
    EditorSaveAsArgs, EditorSavePastedImageResult, EditorSaveResult, EditorSessionSnapshot,
    EditorValidateConfigArgs, EditorValidateConfigResult,
};
use omniview_vfs::uri_from_local_path;
use tauri::State;
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
pub(crate) async fn editor_open_file(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    uri: String,
    preferred_encoding: Option<EditorEncoding>,
    initial_line: Option<u64>,
) -> Result<EditorSessionSnapshot, AppError> {
    let snap = spawn_engine(&state, move |engine| {
        engine.editor_open_file_args(EditorOpenFileArgs {
            uri,
            preferred_encoding,
            initial_line,
        })
    })
    .await?;
    state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .track_draft(window.label(), &snap.draft_id);
    Ok(snap)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn editor_create_draft(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    title: Option<String>,
    initial_text: Option<String>,
    encoding: Option<EditorEncoding>,
    line_ending: Option<EditorLineEnding>,
    uri: Option<String>,
    recovery_draft_id: Option<String>,
) -> Result<EditorSessionSnapshot, AppError> {
    let snap = spawn_engine(&state, move |engine| {
        engine.editor_create_draft_args(EditorCreateDraftArgs {
            title,
            initial_text,
            encoding,
            line_ending,
            uri,
            recovery_draft_id,
        })
    })
    .await?;
    state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .track_draft(window.label(), &snap.draft_id);
    Ok(snap)
}

#[tauri::command]
pub(crate) async fn editor_save(
    state: State<'_, AppState>,
    draft_id: String,
    content: String,
    encoding: EditorEncoding,
    line_ending: EditorLineEnding,
    force_overwrite: Option<bool>,
) -> Result<EditorSaveResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_save_args(EditorSaveArgs {
            draft_id,
            content,
            encoding,
            line_ending,
            force_overwrite: force_overwrite.unwrap_or(false),
        })
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn editor_save_as(
    state: State<'_, AppState>,
    draft_id: String,
    target_uri: String,
    content: String,
    encoding: EditorEncoding,
    line_ending: EditorLineEnding,
    force_overwrite: Option<bool>,
) -> Result<EditorSaveResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_save_as_args(EditorSaveAsArgs {
            draft_id,
            target_uri,
            content,
            encoding,
            line_ending,
            force_overwrite: force_overwrite.unwrap_or(false),
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn editor_diff_with_disk(
    state: State<'_, AppState>,
    draft_id: String,
    content: String,
    encoding: EditorEncoding,
    line_ending: EditorLineEnding,
) -> Result<EditorDiffWithDiskResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_diff_with_disk_args(EditorDiffWithDiskArgs {
            draft_id,
            content,
            encoding,
            line_ending,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn editor_write_recovery(
    state: State<'_, AppState>,
    draft_id: String,
    uri: Option<String>,
    title: String,
    content: String,
    encoding: EditorEncoding,
    line_ending: EditorLineEnding,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_write_recovery_args(EditorRecoveryWriteArgs {
            draft_id,
            uri,
            title,
            content,
            encoding,
            line_ending,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn editor_list_recoveries(
    state: State<'_, AppState>,
) -> Result<Vec<EditorRecoveryItem>, AppError> {
    spawn_engine(&state, |engine| engine.editor_list_recoveries()).await
}

#[tauri::command]
pub(crate) async fn editor_discard_recovery(
    state: State<'_, AppState>,
    draft_id: String,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_discard_recovery_args(EditorDiscardRecoveryArgs { draft_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn editor_close_draft(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    draft_id: String,
) -> Result<(), AppError> {
    state
        .window_registry
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .release_draft(window.label(), &draft_id);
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

#[tauri::command]
pub(crate) async fn editor_validate_config(
    state: State<'_, AppState>,
    kind: EditorConfigKind,
    content: String,
) -> Result<EditorValidateConfigResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_validate_config_args(EditorValidateConfigArgs { kind, content })
    })
    .await
}

#[tauri::command]
pub(crate) async fn editor_format_json(
    state: State<'_, AppState>,
    content: String,
    minify: Option<bool>,
) -> Result<EditorFormatJsonResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_format_json_args(EditorFormatJsonArgs {
            content,
            minify: minify.unwrap_or(false),
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn editor_render_markdown_preview(
    state: State<'_, AppState>,
    content: String,
) -> Result<EditorRenderMarkdownResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_render_markdown_preview_args(EditorRenderMarkdownArgs { content })
    })
    .await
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
