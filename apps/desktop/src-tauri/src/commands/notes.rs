use crate::state::{spawn_engine, AppState};
use omniview_core::AppError;
use omniview_engine::{
    NotePageSnapshot, NotePageSummary, NoteSectionSummary, NotebookSummary,
    NotesCreateNotebookArgs, NotesCreatePageArgs, NotesCreateSectionArgs, NotesDeleteNotebookArgs,
    NotesDeletePageArgs, NotesDeleteSectionArgs, NotesEnsureDefaultPageArgs,
    NotesIngestAttachmentResult, NotesIngestFileUriArgs, NotesLoadPageArgs, NotesProbeFileResult,
    NotesProbeFileUriArgs, NotesRegisterLinkedAttachmentArgs, NotesRenameNotebookArgs,
    NotesRenamePageArgs, NotesRenameSectionArgs, NotesSavePagePatchArgs, NotesTreeSnapshot,
};
use tauri::State;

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

#[tauri::command]
pub(crate) async fn notes_list_tree(
    state: State<'_, AppState>,
) -> Result<NotesTreeSnapshot, AppError> {
    spawn_engine(&state, |engine| engine.notes_list_tree()).await
}

#[tauri::command]
pub(crate) async fn notes_ensure_default_page(
    state: State<'_, AppState>,
    default_notebook_title: String,
    default_section_title: String,
    default_page_title: String,
) -> Result<NotePageSnapshot, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_ensure_default_page_args(NotesEnsureDefaultPageArgs {
            default_notebook_title,
            default_section_title,
            default_page_title,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_create_notebook(
    state: State<'_, AppState>,
    title: String,
) -> Result<NotebookSummary, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_create_notebook_args(NotesCreateNotebookArgs { title })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_rename_notebook(
    state: State<'_, AppState>,
    notebook_id: String,
    title: String,
) -> Result<NotebookSummary, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_rename_notebook_args(NotesRenameNotebookArgs { notebook_id, title })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_delete_notebook(
    state: State<'_, AppState>,
    notebook_id: String,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_delete_notebook_args(NotesDeleteNotebookArgs { notebook_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_create_section(
    state: State<'_, AppState>,
    notebook_id: String,
    title: String,
) -> Result<NoteSectionSummary, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_create_section_args(NotesCreateSectionArgs { notebook_id, title })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_rename_section(
    state: State<'_, AppState>,
    section_id: String,
    title: String,
) -> Result<NoteSectionSummary, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_rename_section_args(NotesRenameSectionArgs { section_id, title })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_delete_section(
    state: State<'_, AppState>,
    section_id: String,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_delete_section_args(NotesDeleteSectionArgs { section_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_create_page(
    state: State<'_, AppState>,
    section_id: String,
    title: String,
) -> Result<NotePageSummary, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_create_page_args(NotesCreatePageArgs { section_id, title })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_rename_page(
    state: State<'_, AppState>,
    page_id: String,
    title: String,
) -> Result<NotePageSummary, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_rename_page_args(NotesRenamePageArgs { page_id, title })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_delete_page(
    state: State<'_, AppState>,
    page_id: String,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_delete_page_args(NotesDeletePageArgs { page_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_load_page(
    state: State<'_, AppState>,
    page_id: String,
) -> Result<NotePageSnapshot, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_load_page_args(NotesLoadPageArgs { page_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_save_page_patch(
    state: State<'_, AppState>,
    page_id: String,
    viewport: Option<omniview_engine::CanvasViewport>,
    upsert_blocks: Vec<omniview_engine::CanvasBlockDto>,
    delete_block_ids: Vec<String>,
    upsert_edges: Vec<omniview_engine::CanvasEdgeDto>,
    delete_edge_ids: Vec<String>,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_save_page_patch_args(NotesSavePagePatchArgs {
            page_id,
            viewport,
            upsert_blocks,
            delete_block_ids,
            upsert_edges,
            delete_edge_ids,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_register_linked_attachment(
    state: State<'_, AppState>,
    page_id: String,
    uri: String,
    mime: String,
    size_bytes: i64,
) -> Result<NotesIngestAttachmentResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_register_linked_attachment_args(NotesRegisterLinkedAttachmentArgs {
            page_id,
            uri,
            mime,
            size_bytes,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_probe_file_uri(
    state: State<'_, AppState>,
    uri: String,
) -> Result<NotesProbeFileResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_probe_file_uri_args(NotesProbeFileUriArgs { uri })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_ingest_file_uri(
    state: State<'_, AppState>,
    page_id: String,
    uri: String,
    mode: omniview_engine::NotesAttachmentMode,
    mime: Option<String>,
) -> Result<NotesIngestAttachmentResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_ingest_file_uri_args(NotesIngestFileUriArgs {
            page_id,
            uri,
            mode,
            mime,
        })
    })
    .await
}

/// Ingests raw binary media bytes (ZERO JSON Base64) into the BLAKE3 CAS directory.
#[tauri::command]
pub(crate) async fn notes_ingest_attachment(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<NotesIngestAttachmentResult, AppError> {
    let page_id = request
        .headers()
        .get("x-omniview-page-id")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode_header)
        .ok_or_else(|| AppError::internal("missing x-omniview-page-id header"))?;
    let mime = request
        .headers()
        .get("x-omniview-mime")
        .and_then(|v| v.to_str().ok())
        .map(percent_decode_header)
        .unwrap_or_else(|| "application/octet-stream".to_string());
    let bytes =
        crate::commands::snapshot::extract_binary_request_body(request.body())?.into_owned();
    spawn_engine(&state, move |engine| {
        engine.notes_ingest_managed_attachment(&page_id, &mime, &bytes)
    })
    .await
}
