//! Lightweight text editor Tauri command wrappers (ADR-024 / P2-04).
//!
//! All business logic, encoding/EOL fidelity, OCC conflict diffing, and
//! recovery WAL management live inside the headless `omniview-editor-text`
//! crate, wired into `OmniViewEngine` by `omniview-wiring`.

use crate::state::{spawn_engine, AppState};
use omniview_core::AppError;
use omniview_engine::{
    EditorCloseDraftArgs, EditorCreateDraftArgs, EditorDiscardRecoveryArgs, EditorEncoding,
    EditorLineEnding, EditorOpenFileArgs, EditorRecoveryItem, EditorRecoveryWriteArgs,
    EditorSaveArgs, EditorSaveAsArgs, EditorSaveResult, EditorSessionSnapshot,
};
use omniview_vfs::uri_from_local_path;
use tauri::State;
use tauri_plugin_dialog::DialogExt;

#[tauri::command]
pub(crate) async fn editor_open_file(
    state: State<'_, AppState>,
    uri: String,
    preferred_encoding: Option<EditorEncoding>,
    initial_line: Option<u64>,
) -> Result<EditorSessionSnapshot, AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_open_file_args(EditorOpenFileArgs {
            uri,
            preferred_encoding,
            initial_line,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn editor_create_draft(
    state: State<'_, AppState>,
    title: Option<String>,
    initial_text: Option<String>,
    encoding: Option<EditorEncoding>,
    line_ending: Option<EditorLineEnding>,
) -> Result<EditorSessionSnapshot, AppError> {
    spawn_engine(&state, move |engine| {
        engine.editor_create_draft_args(EditorCreateDraftArgs {
            title,
            initial_text,
            encoding,
            line_ending,
        })
    })
    .await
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
    state: State<'_, AppState>,
    draft_id: String,
) -> Result<(), AppError> {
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
