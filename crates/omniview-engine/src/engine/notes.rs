use super::OmniViewEngine;
use crate::fingerprint::compute_full_blake3;
use omniview_core::{
    AppError, AssetHeadPayload, AssetPayload, AssetRangeOutcome, AssetRangePayload, ByteRangeSpec,
    CancelToken, EngineEvent, ErrorCode, NotePageSnapshot, NotePageSummary, NoteSectionSummary,
    NotebookSummary, NotesAppendBlockResult, NotesAppendDocRefArgs, NotesCasPort,
    NotesCheckSourcesArgs, NotesCreateNotebookArgs, NotesCreatePageArgs, NotesCreateSectionArgs,
    NotesDeleteNotebookArgs, NotesDeletePageArgs, NotesDeleteSectionArgs, NotesDuplicatePageArgs,
    NotesEmptyTrashResult, NotesEnsureDefaultPageArgs, NotesExportMarkdownArgs,
    NotesExportOvnoteArgs, NotesExportResult, NotesImportOvnoteArgs, NotesImportResult,
    NotesIngestAttachmentResult, NotesIngestFileUriArgs, NotesListReferencesArgs,
    NotesLoadPageArgs, NotesMovePageArgs, NotesMoveSectionArgs, NotesPort, NotesProbeFileResult,
    NotesProbeFileUriArgs, NotesReference, NotesRegisterLinkedAttachmentArgs, NotesRelinkResult,
    NotesRelinkSourceArgs, NotesRenameNotebookArgs, NotesRenamePageArgs, NotesRenameSectionArgs,
    NotesReorderPagesArgs, NotesReorderSectionsArgs, NotesRestoreNotebookArgs,
    NotesRestorePageArgs, NotesRestoreSectionArgs, NotesSavePagePatchArgs, NotesSearchHit,
    NotesSearchNotebookArgs, NotesSourceState, NotesTrashSnapshot, NotesTreeSnapshot, ResourceKind,
    ResourceMutationKind, ResourceUri,
};
use omniview_vfs::VfsRouter;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::sync::Arc;

const MAX_SINGLE_RANGE_BYTES: usize = 8 * 1024 * 1024;

/// Parses `omniview-asset://notes/<page_id>/att/<att_id>` into `(page_id, att_id)`.
pub fn parse_notes_asset_route(path: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = path
        .trim_start_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    if parts.len() == 4 && parts[0] == "notes" && parts[2] == "att" {
        let page_id = parts[1];
        let att_id = parts[3];
        if !page_id.is_empty() && !att_id.is_empty() {
            return Some((page_id.to_string(), att_id.to_string()));
        }
    }
    None
}

/// Thin VFS-backed adapter implementing [`NotesCasPort`] for `omniview-notes`.
/// Uses `VfsWriter::write_atomic` for crash-safe CAS writes and `open_seekable_reader()`
/// for bounded HTTP 206 Byte-Range streaming of large local audio/video files.
pub(crate) struct VfsNotesCasAdapter {
    vfs: Arc<VfsRouter>,
}

impl VfsNotesCasAdapter {
    pub(crate) fn new(vfs: Arc<VfsRouter>) -> Self {
        Self { vfs }
    }
}

impl NotesCasPort for VfsNotesCasAdapter {
    fn create_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<(), AppError> {
        self.vfs.writer_for(uri)?.create_atomic(uri, bytes)?;
        Ok(())
    }

    fn write_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<(), AppError> {
        let writer = self.vfs.writer_for(uri)?;
        writer.write_atomic(uri, None, bytes)?;
        Ok(())
    }

    fn ensure_dir(&self, uri: &ResourceUri) -> Result<(), AppError> {
        let dir_uri = uri.canonical_directory()?;
        if self.vfs.stat(&dir_uri).is_ok() {
            return Ok(());
        }
        let mut missing = Vec::new();
        let mut cursor = dir_uri;
        while self.vfs.stat(&cursor).is_err() {
            let Some(name) = cursor.last_segment() else {
                break;
            };
            let Some(parent) = cursor.parent_directory() else {
                break;
            };
            if parent.as_str() == cursor.as_str() {
                break;
            }
            missing.push((parent.clone(), name));
            cursor = parent;
        }
        for (parent, name) in missing.into_iter().rev() {
            let ops = self.vfs.file_ops_for(&parent)?;
            match ops.create_dir(&parent, &name) {
                Ok(_) => {}
                Err(err)
                    if err.params.get("reason").and_then(|v| v.as_str())
                        == Some("already_exists") => {}
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }

    fn exists(&self, uri: &ResourceUri) -> Result<bool, AppError> {
        Ok(self.vfs.stat(uri).is_ok())
    }

    fn stat_size(&self, uri: &ResourceUri) -> Result<u64, AppError> {
        let stat = self.vfs.stat(uri)?;
        Ok(stat.size_bytes.unwrap_or(0))
    }

    fn read_full(&self, uri: &ResourceUri, max_bytes: usize) -> Result<Vec<u8>, AppError> {
        let handle = self.vfs.open_read(uri)?;
        let len = handle.size_bytes().unwrap_or(0) as usize;
        if len > max_bytes {
            return Err(AppError::internal("attachment_exceeds_managed_limit"));
        }
        let mut reader = handle.open_seekable_reader()?;
        let mut buf = Vec::with_capacity(len.min(64 * 1024));
        let mut limited = reader.by_ref().take((max_bytes + 1) as u64);
        limited
            .read_to_end(&mut buf)
            .map_err(|e| AppError::internal(format!("notes cas read: {e}")))?;
        if buf.len() > max_bytes {
            return Err(AppError::internal("attachment_exceeds_managed_limit"));
        }
        Ok(buf)
    }

    fn read_range(
        &self,
        uri: &ResourceUri,
        spec: ByteRangeSpec,
    ) -> Result<AssetRangeOutcome, AppError> {
        let handle = self.vfs.open_read(uri)?;
        let mut reader = handle.open_seekable_reader()?;
        let total = match handle.size_bytes() {
            Some(sz) => sz,
            None => reader
                .seek(SeekFrom::End(0))
                .map_err(|e| AppError::internal(format!("notes cas seek end: {e}")))?,
        };
        if total == 0 {
            return Ok(AssetRangeOutcome::Unsatisfiable { total: 0 });
        }
        let (start, mut end) = match spec {
            ByteRangeSpec::From { start, end } => {
                if start >= total {
                    return Ok(AssetRangeOutcome::Unsatisfiable { total });
                }
                let last = end.unwrap_or(total - 1).min(total - 1);
                if last < start {
                    return Ok(AssetRangeOutcome::Unsatisfiable { total });
                }
                (start, last)
            }
            ByteRangeSpec::Suffix(n) => {
                if n == 0 {
                    return Ok(AssetRangeOutcome::Unsatisfiable { total });
                }
                let bounded = n.min(MAX_SINGLE_RANGE_BYTES as u64);
                (total.saturating_sub(bounded), total - 1)
            }
        };
        let requested_len = end - start + 1;
        if requested_len > MAX_SINGLE_RANGE_BYTES as u64 {
            end = start + MAX_SINGLE_RANGE_BYTES as u64 - 1;
        }
        let want = (end - start + 1) as usize;
        reader
            .seek(SeekFrom::Start(start))
            .map_err(|e| AppError::internal(format!("notes cas seek start: {e}")))?;
        let mut bytes = vec![0u8; want];
        let mut filled = 0;
        while filled < want {
            let n = reader
                .read(&mut bytes[filled..])
                .map_err(|e| AppError::internal(format!("notes cas read range: {e}")))?;
            if n == 0 {
                break;
            }
            filled += n;
        }
        bytes.truncate(filled);
        if filled == 0 {
            return Ok(AssetRangeOutcome::Unsatisfiable { total });
        }
        Ok(AssetRangeOutcome::Satisfied(AssetRangePayload {
            mime: "application/octet-stream",
            bytes,
            start,
            end: start + filled as u64 - 1,
            total,
        }))
    }

    fn delete_file(&self, uri: &ResourceUri) -> Result<(), AppError> {
        if !self.exists(uri)? {
            return Ok(());
        }
        let ops = self.vfs.file_ops_for(uri)?;
        match ops.delete_permanent(uri, &CancelToken::new()) {
            Ok(()) => Ok(()),
            Err(err) if err.code == ErrorCode::FileNotFound => Ok(()),
            Err(err) => Err(err),
        }
    }

    fn source_states(&self, uris: &[ResourceUri]) -> Vec<NotesSourceState> {
        // An unplugged drive or an offline share also answers "not found", and can take long to.
        // Its root is asked once, and nothing else on it after that.
        let mut online: HashMap<String, bool> = HashMap::new();
        uris.iter()
            .map(|uri| {
                let mut root = uri.clone();
                while let Some(parent) = root.parent_directory() {
                    root = parent;
                }
                if online.get(root.as_str()) == Some(&false) {
                    return NotesSourceState::Unknown;
                }
                let Err(err) = self.vfs.stat(uri) else {
                    return NotesSourceState::Present;
                };
                let reachable = *online.entry(root.as_str().to_string()).or_insert_with(|| {
                    match self.vfs.stat(&root) {
                        Ok(_) => true,
                        Err(err) => err.code == ErrorCode::PermissionDenied,
                    }
                });
                if reachable && err.code == ErrorCode::FileNotFound {
                    NotesSourceState::Missing
                } else {
                    NotesSourceState::Unknown
                }
            })
            .collect()
    }

    fn resolve_file(&self, uri: &ResourceUri) -> Result<ResourceUri, AppError> {
        let entry = self.vfs.stat(uri)?;
        if entry.kind != ResourceKind::File {
            return Err(AppError::internal("note_source_not_a_file"));
        }
        Ok(entry.uri)
    }

    fn content_key(&self, uri: &ResourceUri) -> Result<String, AppError> {
        let handle = self.vfs.open_read(uri)?;
        compute_full_blake3(handle.as_ref(), &CancelToken::new())?
            .map(|hex| format!("blake3:{hex}"))
            .ok_or_else(|| AppError::internal("notes_content_key_cancelled"))
    }
}

impl OmniViewEngine {
    fn notes_port(&self) -> Result<&dyn NotesPort, AppError> {
        self.notes
            .as_deref()
            .ok_or_else(|| AppError::internal("notes_service_not_configured"))
    }

    pub fn notes_list_tree(&self) -> Result<NotesTreeSnapshot, AppError> {
        self.notes_port()?.list_tree()
    }

    pub fn notes_ensure_default_page_args(
        &self,
        args: NotesEnsureDefaultPageArgs,
    ) -> Result<NotePageSnapshot, AppError> {
        self.notes_port()?.ensure_default_page(args)
    }

    pub fn notes_create_notebook_args(
        &self,
        args: NotesCreateNotebookArgs,
    ) -> Result<NotebookSummary, AppError> {
        let res = self.notes_port()?.create_notebook(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "notebook_created".to_string(),
        });
        Ok(res)
    }

    pub fn notes_rename_notebook_args(
        &self,
        args: NotesRenameNotebookArgs,
    ) -> Result<NotebookSummary, AppError> {
        let res = self.notes_port()?.rename_notebook(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "notebook_renamed".to_string(),
        });
        Ok(res)
    }

    pub fn notes_delete_notebook_args(
        &self,
        args: NotesDeleteNotebookArgs,
    ) -> Result<(), AppError> {
        self.notes_port()?.delete_notebook(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "notebook_deleted".to_string(),
        });
        Ok(())
    }

    pub fn notes_create_section_args(
        &self,
        args: NotesCreateSectionArgs,
    ) -> Result<NoteSectionSummary, AppError> {
        let res = self.notes_port()?.create_section(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "section_created".to_string(),
        });
        Ok(res)
    }

    pub fn notes_rename_section_args(
        &self,
        args: NotesRenameSectionArgs,
    ) -> Result<NoteSectionSummary, AppError> {
        let res = self.notes_port()?.rename_section(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "section_renamed".to_string(),
        });
        Ok(res)
    }

    pub fn notes_delete_section_args(&self, args: NotesDeleteSectionArgs) -> Result<(), AppError> {
        self.notes_port()?.delete_section(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "section_deleted".to_string(),
        });
        Ok(())
    }

    pub fn notes_create_page_args(
        &self,
        args: NotesCreatePageArgs,
    ) -> Result<NotePageSummary, AppError> {
        let res = self.notes_port()?.create_page(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "page_created".to_string(),
        });
        Ok(res)
    }

    pub fn notes_rename_page_args(
        &self,
        args: NotesRenamePageArgs,
    ) -> Result<NotePageSummary, AppError> {
        let res = self.notes_port()?.rename_page(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "page_renamed".to_string(),
        });
        Ok(res)
    }

    pub fn notes_delete_page_args(&self, args: NotesDeletePageArgs) -> Result<(), AppError> {
        self.notes_port()?.delete_page(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "page_deleted".to_string(),
        });
        Ok(())
    }

    pub fn notes_reorder_sections_args(
        &self,
        args: NotesReorderSectionsArgs,
    ) -> Result<(), AppError> {
        self.notes_port()?.reorder_sections(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "sections_reordered".to_string(),
        });
        Ok(())
    }

    pub fn notes_move_section_args(
        &self,
        args: NotesMoveSectionArgs,
    ) -> Result<NoteSectionSummary, AppError> {
        let res = self.notes_port()?.move_section(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "section_moved".to_string(),
        });
        Ok(res)
    }

    pub fn notes_reorder_pages_args(&self, args: NotesReorderPagesArgs) -> Result<(), AppError> {
        self.notes_port()?.reorder_pages(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "pages_reordered".to_string(),
        });
        Ok(())
    }

    pub fn notes_move_page_args(
        &self,
        args: NotesMovePageArgs,
    ) -> Result<NotePageSummary, AppError> {
        let res = self.notes_port()?.move_page(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "page_moved".to_string(),
        });
        Ok(res)
    }

    pub fn notes_duplicate_page_args(
        &self,
        args: NotesDuplicatePageArgs,
    ) -> Result<NotePageSnapshot, AppError> {
        let res = self.notes_port()?.duplicate_page(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "page_duplicated".to_string(),
        });
        Ok(res)
    }

    pub fn notes_list_trash(&self) -> Result<NotesTrashSnapshot, AppError> {
        self.notes_port()?.list_trash()
    }

    pub fn notes_empty_trash(&self) -> Result<NotesEmptyTrashResult, AppError> {
        let res = self.notes_port()?.empty_trash()?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "trash_emptied".to_string(),
        });
        Ok(res)
    }

    pub fn notes_restore_notebook_args(
        &self,
        args: NotesRestoreNotebookArgs,
    ) -> Result<(), AppError> {
        self.notes_port()?.restore_notebook(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "notebook_restored".to_string(),
        });
        Ok(())
    }

    pub fn notes_restore_section_args(
        &self,
        args: NotesRestoreSectionArgs,
    ) -> Result<(), AppError> {
        self.notes_port()?.restore_section(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "section_restored".to_string(),
        });
        Ok(())
    }

    pub fn notes_restore_page_args(&self, args: NotesRestorePageArgs) -> Result<(), AppError> {
        self.notes_port()?.restore_page(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "page_restored".to_string(),
        });
        Ok(())
    }

    pub fn notes_search_notebook_args(
        &self,
        args: NotesSearchNotebookArgs,
    ) -> Result<Vec<NotesSearchHit>, AppError> {
        self.notes_port()?.search_notebook(args)
    }

    pub fn notes_list_references_args(
        &self,
        args: NotesListReferencesArgs,
    ) -> Result<Vec<NotesReference>, AppError> {
        self.notes_port()?.list_references(args)
    }

    pub fn notes_check_sources_args(&self, args: NotesCheckSourcesArgs) -> Result<(), AppError> {
        let page_id = args.page_id.clone();
        if self.notes_port()?.check_sources(args)? > 0 {
            self.sink.emit(EngineEvent::NotesPageChanged {
                page_id,
                source_view_id: None,
            });
        }
        Ok(())
    }

    pub fn notes_relink_source_args(
        &self,
        args: NotesRelinkSourceArgs,
    ) -> Result<NotesRelinkResult, AppError> {
        let (result, page_ids) = self.notes_port()?.relink_source(args)?;
        for page_id in page_ids {
            self.sink.emit(EngineEvent::NotesPageChanged {
                page_id,
                source_view_id: None,
            });
        }
        Ok(result)
    }

    pub fn notes_load_page_args(
        &self,
        args: NotesLoadPageArgs,
    ) -> Result<NotePageSnapshot, AppError> {
        self.notes_port()?.load_page(args)
    }

    pub fn notes_save_page_patch_args(&self, args: NotesSavePagePatchArgs) -> Result<(), AppError> {
        // A missing source_view_id must not bypass the delete preconditions on IPC.
        if args.expected_deletes.is_none()
            && (!args.delete_block_ids.is_empty() || !args.delete_edge_ids.is_empty())
        {
            return Err(AppError::internal("note_delete_versions_required"));
        }
        let page_id = args.page_id.clone();
        let source_view_id = args.source_view_id.clone();
        self.notes_port()?.save_page_patch(args)?;
        self.sink.emit(EngineEvent::NotesPageChanged {
            page_id,
            source_view_id,
        });
        Ok(())
    }

    pub fn notes_append_doc_ref_args(
        &self,
        args: NotesAppendDocRefArgs,
    ) -> Result<NotesAppendBlockResult, AppError> {
        let res = self.notes_port()?.append_doc_ref(args)?;
        self.sink.emit(EngineEvent::NotesPageChanged {
            page_id: res.page_id.clone(),
            source_view_id: None,
        });
        Ok(res)
    }

    pub fn notes_append_image_bytes(
        &self,
        page_id: Option<&str>,
        defaults: NotesEnsureDefaultPageArgs,
        mime: &str,
        bytes: &[u8],
        caption: Option<&str>,
    ) -> Result<NotesAppendBlockResult, AppError> {
        let res = self
            .notes_port()?
            .append_image_bytes(page_id, defaults, mime, bytes, caption)?;
        self.sink.emit(EngineEvent::NotesPageChanged {
            page_id: res.page_id.clone(),
            source_view_id: None,
        });
        Ok(res)
    }

    pub fn notes_ingest_managed_attachment(
        &self,
        page_id: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<NotesIngestAttachmentResult, AppError> {
        self.notes_port()?
            .ingest_managed_attachment(page_id, mime, bytes)
    }

    pub fn notes_register_linked_attachment_args(
        &self,
        args: NotesRegisterLinkedAttachmentArgs,
    ) -> Result<NotesIngestAttachmentResult, AppError> {
        self.notes_port()?.register_linked_attachment(args)
    }

    pub fn notes_probe_file_uri_args(
        &self,
        args: NotesProbeFileUriArgs,
    ) -> Result<NotesProbeFileResult, AppError> {
        self.notes_port()?.probe_file_uri(args)
    }

    pub fn notes_ingest_file_uri_args(
        &self,
        args: NotesIngestFileUriArgs,
    ) -> Result<NotesIngestAttachmentResult, AppError> {
        self.notes_port()?.ingest_file_uri(args)
    }

    pub fn notes_export_ovnote_args(
        &self,
        args: NotesExportOvnoteArgs,
    ) -> Result<NotesExportResult, AppError> {
        let result = self.notes_port()?.export_ovnote(args)?;
        if let Ok(out_uri) = ResourceUri::parse(&result.output_uri) {
            let _ = self.record_resource_mutation(
                ResourceMutationKind::Created,
                out_uri,
                None,
                false,
                false,
            );
        }
        Ok(result)
    }

    pub fn notes_import_ovnote_args(
        &self,
        args: NotesImportOvnoteArgs,
    ) -> Result<NotesImportResult, AppError> {
        let result = self.notes_port()?.import_ovnote(args)?;
        self.sink.emit(EngineEvent::NotesTreeChanged {
            reason: "ovnote_imported".to_string(),
        });
        Ok(result)
    }

    pub fn notes_export_markdown_dir_args(
        &self,
        args: NotesExportMarkdownArgs,
    ) -> Result<NotesExportResult, AppError> {
        let result = self.notes_port()?.export_markdown_dir(args)?;
        if let Ok(out_uri) = ResourceUri::parse(&result.output_uri) {
            let _ = self.record_resource_mutation(
                ResourceMutationKind::Created,
                out_uri,
                None,
                true,
                false,
            );
        }
        Ok(result)
    }

    pub(super) fn stat_notes_asset(
        &self,
        page_id: &str,
        att_id: &str,
    ) -> Result<AssetHeadPayload, AppError> {
        self.notes_port()?.stat_attachment_asset(page_id, att_id)
    }

    pub fn read_notes_asset(&self, page_id: &str, att_id: &str) -> Result<AssetPayload, AppError> {
        self.notes_port()?.read_attachment_asset(page_id, att_id)
    }

    pub(super) fn read_notes_asset_range(
        &self,
        page_id: &str,
        att_id: &str,
        spec: ByteRangeSpec,
    ) -> Result<AssetRangeOutcome, AppError> {
        self.notes_port()?
            .read_attachment_range(page_id, att_id, spec)
    }

    pub fn notes_gc_unreferenced_attachments(&self) -> Result<u64, AppError> {
        self.notes_port()?.gc_unreferenced_attachments()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_vfs::LocalFsProvider;

    #[test]
    fn suffix_range_larger_than_cap_keeps_file_tail() {
        let dir = std::env::temp_dir().join(format!("ov-suffix-range-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("big.bin");
        let total = MAX_SINGLE_RANGE_BYTES + 2 * 1024 * 1024;
        let mut bytes = vec![0u8; total];
        bytes[total - 1] = 0xAB;
        bytes[total - MAX_SINGLE_RANGE_BYTES] = 0xCD;
        std::fs::write(&file, &bytes).unwrap();

        let mut router = VfsRouter::new();
        router.register(Box::new(LocalFsProvider::new()));
        let adapter = VfsNotesCasAdapter::new(Arc::new(router));
        let uri = omniview_vfs::uri_from_local_path(&file).unwrap();
        let out = adapter
            .read_range(&uri, ByteRangeSpec::Suffix(total as u64))
            .unwrap();
        match out {
            AssetRangeOutcome::Satisfied(payload) => {
                assert_eq!(payload.start, (total - MAX_SINGLE_RANGE_BYTES) as u64);
                assert_eq!(payload.end, (total - 1) as u64);
                assert_eq!(payload.bytes.len(), MAX_SINGLE_RANGE_BYTES);
                assert_eq!(payload.bytes[0], 0xCD);
                assert_eq!(*payload.bytes.last().unwrap(), 0xAB);
            }
            other => panic!("expected satisfied range, got {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
