use crate::state::{spawn_engine, AppState};
use omniview_core::AppError;
use omniview_engine::{
    NotePageSnapshot, NotePageSummary, NoteSectionSummary, NotebookSummary, NotesAppendBlockResult,
    NotesAppendDocRefArgs, NotesCheckSourcesArgs, NotesCreateNotebookArgs, NotesCreatePageArgs,
    NotesCreateSectionArgs, NotesDeleteNotebookArgs, NotesDeletePageArgs, NotesDeleteSectionArgs,
    NotesDuplicatePageArgs, NotesEmptyTrashResult, NotesEnsureDefaultPageArgs,
    NotesExportMarkdownArgs, NotesExportOvnoteArgs, NotesExportResult, NotesExportScope,
    NotesImportOvnoteArgs, NotesImportResult, NotesIngestAttachmentResult, NotesIngestFileUriArgs,
    NotesListReferencesArgs, NotesLoadPageArgs, NotesMovePageArgs, NotesMoveSectionArgs,
    NotesProbeFileResult, NotesProbeFileUriArgs, NotesReference, NotesRegisterLinkedAttachmentArgs,
    NotesRelinkResult, NotesRelinkScope, NotesRelinkSourceArgs, NotesRenameNotebookArgs,
    NotesRenamePageArgs, NotesRenameSectionArgs, NotesReorderPagesArgs, NotesReorderSectionsArgs,
    NotesRestoreNotebookArgs, NotesRestorePageArgs, NotesRestoreSectionArgs,
    NotesSavePagePatchArgs, NotesSearchHit, NotesSearchNotebookArgs, NotesTrashSnapshot,
    NotesTreeSnapshot,
};
use omniview_vfs::uri_from_local_path;
use tauri::State;
use tauri_plugin_dialog::DialogExt;

#[cfg(feature = "ipc-contract")]
pub(crate) const NOTES_PICK_EXPORT_OVNOTE_URI_COMMAND: &str = "notes_pick_export_ovnote_uri";

#[cfg(feature = "ipc-contract")]
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NotesPickExportOvnoteUriArgs {
    pub default_name: Option<String>,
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
pub(crate) async fn notes_reorder_sections(
    state: State<'_, AppState>,
    notebook_id: String,
    ordered_ids: Vec<String>,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_reorder_sections_args(NotesReorderSectionsArgs {
            notebook_id,
            ordered_ids,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_move_section(
    state: State<'_, AppState>,
    section_id: String,
    target_notebook_id: String,
) -> Result<NoteSectionSummary, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_move_section_args(NotesMoveSectionArgs {
            section_id,
            target_notebook_id,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_reorder_pages(
    state: State<'_, AppState>,
    section_id: String,
    ordered_ids: Vec<String>,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_reorder_pages_args(NotesReorderPagesArgs {
            section_id,
            ordered_ids,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_move_page(
    state: State<'_, AppState>,
    page_id: String,
    target_section_id: String,
) -> Result<NotePageSummary, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_move_page_args(NotesMovePageArgs {
            page_id,
            target_section_id,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_duplicate_page(
    state: State<'_, AppState>,
    page_id: String,
    new_title: String,
) -> Result<NotePageSnapshot, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_duplicate_page_args(NotesDuplicatePageArgs { page_id, new_title })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_list_trash(
    state: State<'_, AppState>,
) -> Result<NotesTrashSnapshot, AppError> {
    spawn_engine(&state, |engine| engine.notes_list_trash()).await
}

#[tauri::command]
pub(crate) async fn notes_empty_trash(
    state: State<'_, AppState>,
) -> Result<NotesEmptyTrashResult, AppError> {
    spawn_engine(&state, |engine| engine.notes_empty_trash()).await
}

#[tauri::command]
pub(crate) async fn notes_restore_notebook(
    state: State<'_, AppState>,
    notebook_id: String,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_restore_notebook_args(NotesRestoreNotebookArgs { notebook_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_restore_section(
    state: State<'_, AppState>,
    section_id: String,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_restore_section_args(NotesRestoreSectionArgs { section_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_restore_page(
    state: State<'_, AppState>,
    page_id: String,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_restore_page_args(NotesRestorePageArgs { page_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_search_notebook(
    state: State<'_, AppState>,
    notebook_id: Option<String>,
    query: String,
    limit: Option<u32>,
) -> Result<Vec<NotesSearchHit>, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_search_notebook_args(NotesSearchNotebookArgs {
            notebook_id,
            query,
            limit,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_list_references(
    state: State<'_, AppState>,
    uri: String,
    file_id: Option<String>,
    canonical_key: Option<String>,
) -> Result<Vec<NotesReference>, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_list_references_args(NotesListReferencesArgs {
            uri,
            file_id,
            canonical_key,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_check_sources(
    state: State<'_, AppState>,
    page_id: String,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_check_sources_args(NotesCheckSourcesArgs { page_id })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_relink_source(
    state: State<'_, AppState>,
    old_uri: String,
    new_uri: String,
    scope: NotesRelinkScope,
    block_id: Option<String>,
    accept_different: bool,
) -> Result<NotesRelinkResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_relink_source_args(NotesRelinkSourceArgs {
            old_uri,
            new_uri,
            scope,
            block_id,
            accept_different,
        })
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
#[allow(clippy::too_many_arguments)]
pub(crate) async fn notes_save_page_patch(
    state: State<'_, AppState>,
    page_id: String,
    viewport: Option<omniview_engine::CanvasViewport>,
    upsert_blocks: Vec<omniview_engine::CanvasBlockDto>,
    delete_block_ids: Vec<String>,
    upsert_edges: Vec<omniview_engine::CanvasEdgeDto>,
    delete_edge_ids: Vec<String>,
    expected_deletes: Option<omniview_engine::NotesDeleteVersions>,
    source_view_id: Option<String>,
) -> Result<(), AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_save_page_patch_args(NotesSavePagePatchArgs {
            page_id,
            viewport,
            upsert_blocks,
            delete_block_ids,
            upsert_edges,
            delete_edge_ids,
            expected_deletes,
            source_view_id,
        })
    })
    .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn notes_append_doc_ref(
    state: State<'_, AppState>,
    page_id: Option<String>,
    default_notebook_title: String,
    default_section_title: String,
    default_page_title: String,
    title: String,
    source_uri: String,
    viewer_kind: Option<String>,
    excerpt: String,
    line_hint: Option<u64>,
    file_id: Option<String>,
    canonical_key: Option<String>,
    anchor: Option<omniview_core::AnchorCoordinate>,
) -> Result<NotesAppendBlockResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_append_doc_ref_args(NotesAppendDocRefArgs {
            page_id,
            default_notebook_title,
            default_section_title,
            default_page_title,
            title,
            source_uri,
            viewer_kind,
            excerpt,
            line_hint,
            file_id,
            canonical_key,
            anchor,
        })
    })
    .await
}

/// Appends an image block from raw binary bytes (ZERO JSON Base64) into CAS + target canvas page.
#[tauri::command]
pub(crate) async fn notes_append_image_block(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<NotesAppendBlockResult, AppError> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(percent_decode_header)
    };
    let page_id = header("x-omniview-page-id").filter(|s| !s.is_empty());
    let mime = header("x-omniview-mime").unwrap_or_else(|| "image/png".to_string());
    let defaults = NotesEnsureDefaultPageArgs {
        default_notebook_title: header("x-omniview-default-notebook")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Notes".to_string()),
        default_section_title: header("x-omniview-default-section")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "General".to_string()),
        default_page_title: header("x-omniview-default-page")
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Page 1".to_string()),
    };
    let caption = header("x-omniview-caption");
    let bytes =
        crate::commands::snapshot::extract_binary_request_body(request.body())?.into_owned();
    spawn_engine(&state, move |engine| {
        engine.notes_append_image_bytes(
            page_id.as_deref(),
            defaults,
            &mime,
            &bytes,
            caption.as_deref(),
        )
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

fn is_windows_reserved_stem(stem: &str) -> bool {
    let upper = stem.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (upper.len() == 4
            && (upper.starts_with("COM") || upper.starts_with("LPT"))
            && matches!(upper.as_bytes()[3], b'1'..=b'9'))
}

fn sanitize_ovnote_filename(raw: Option<&str>) -> String {
    let base = raw.unwrap_or("").trim();
    let without_ext = if base.len() >= 7 && base[base.len() - 7..].eq_ignore_ascii_case(".ovnote") {
        &base[..base.len() - 7]
    } else {
        base
    };
    let mut cleaned = String::with_capacity(without_ext.len().min(120));
    let mut last_underscore = false;
    let mut last_space = false;
    for ch in without_ext.chars() {
        let forbidden =
            matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control();
        if forbidden {
            if !last_underscore && !last_space && !cleaned.is_empty() {
                cleaned.push('_');
                last_underscore = true;
                last_space = false;
            }
            continue;
        }
        if ch.is_whitespace() {
            if !last_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_space = true;
                last_underscore = false;
            }
            continue;
        }
        cleaned.push(ch);
        last_underscore = false;
        last_space = false;
    }
    let trimmed = cleaned.trim().trim_end_matches(['.', ' ']);
    let truncated: String = trimmed.chars().take(120).collect();
    let final_stem = truncated.trim().trim_end_matches(['.', ' ']);
    let safe_stem = if final_stem.is_empty() || final_stem == "." || final_stem == ".." {
        "canvas".to_string()
    } else {
        let prefix = final_stem.split('.').next().unwrap_or(final_stem);
        if is_windows_reserved_stem(prefix) {
            match final_stem.find('.') {
                Some(dot) => format!("{}_{}", &final_stem[..dot], &final_stem[dot..]),
                None => format!("{final_stem}_"),
            }
        } else {
            final_stem.to_string()
        }
    };
    format!("{safe_stem}.ovnote")
}

#[tauri::command]
pub(crate) async fn notes_pick_export_ovnote_uri(
    app: tauri::AppHandle,
    default_name: Option<String>,
) -> Result<Option<String>, AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let file_name = sanitize_ovnote_filename(default_name.as_deref());
        let picked = app
            .dialog()
            .file()
            .add_filter("OmniView Note", &["ovnote"])
            .set_file_name(&file_name)
            .blocking_save_file();
        let Some(file_path) = picked else {
            return Ok(None);
        };
        let path = file_path
            .into_path()
            .map_err(|e| AppError::internal(format!("notes export path: {e}")))?;
        Ok(Some(uri_from_local_path(&path)?.as_str().to_string()))
    })
    .await
    .map_err(|e| AppError::internal(format!("task join: {e}")))?
}

#[tauri::command]
pub(crate) async fn notes_export_ovnote(
    state: State<'_, AppState>,
    scope: NotesExportScope,
    target_id: String,
    output_uri: String,
) -> Result<NotesExportResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_export_ovnote_args(NotesExportOvnoteArgs {
            scope,
            target_id,
            output_uri,
        })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_import_ovnote(
    state: State<'_, AppState>,
    input_uri: String,
) -> Result<NotesImportResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_import_ovnote_args(NotesImportOvnoteArgs { input_uri })
    })
    .await
}

#[tauri::command]
pub(crate) async fn notes_export_markdown_dir(
    state: State<'_, AppState>,
    scope: NotesExportScope,
    target_id: String,
    output_dir_uri: String,
) -> Result<NotesExportResult, AppError> {
    spawn_engine(&state, move |engine| {
        engine.notes_export_markdown_dir_args(NotesExportMarkdownArgs {
            scope,
            target_id,
            output_dir_uri,
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::sanitize_ovnote_filename;

    #[test]
    fn sanitizes_ovnote_export_filenames() {
        assert_eq!(
            sanitize_ovnote_filename(Some("A/B:C?.ovnote")),
            "A_B_C_.ovnote"
        );
        assert_eq!(sanitize_ovnote_filename(Some("CON.txt")), "CON_.txt.ovnote");
        assert_eq!(sanitize_ovnote_filename(Some("   ")), "canvas.ovnote");
        assert_eq!(sanitize_ovnote_filename(None), "canvas.ovnote");
    }
}
