pub mod cas;

use omniview_core::{
    AppError, AssetPayload, AssetRangeOutcome, ByteRangeSpec, CanvasBlockDto, CanvasEdgeDto,
    CanvasViewport, HlcClock, NotePageSnapshot, NotePageSummary, NoteSectionSummary,
    NotebookSummary, NotesAttachmentMode, NotesCasPort, NotesCreateNotebookArgs,
    NotesCreatePageArgs, NotesCreateSectionArgs, NotesDeleteNotebookArgs, NotesDeletePageArgs,
    NotesDeleteSectionArgs, NotesEnsureDefaultPageArgs, NotesIngestAttachmentResult,
    NotesIngestFileUriArgs, NotesLoadPageArgs, NotesPort, NotesProbeFileResult,
    NotesProbeFileUriArgs, NotesRegisterLinkedAttachmentArgs, NotesRenameNotebookArgs,
    NotesRenamePageArgs, NotesRenameSectionArgs, NotesSavePagePatchArgs, NotesStoragePort,
    NotesTreeSnapshot, ResourceUri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES, MAX_CANVAS_PAYLOAD_BYTES,
    MAX_NOTE_TITLE_CHARS,
};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn validate_title(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_NOTE_TITLE_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return Err(AppError::internal("invalid_note_title"));
    }
    Ok(trimmed.to_string())
}

fn validate_viewport(vp: &CanvasViewport) -> Result<(), AppError> {
    if !vp.x.is_finite()
        || !vp.y.is_finite()
        || !vp.zoom.is_finite()
        || !(0.1..=4.0).contains(&vp.zoom)
    {
        return Err(AppError::internal("invalid_canvas_viewport"));
    }
    Ok(())
}

fn validate_block(block: &CanvasBlockDto, expected_page_id: &str) -> Result<(), AppError> {
    if block.id.trim().is_empty()
        || block.page_id != expected_page_id
        || block.block_type.trim().is_empty()
        || block.schema_version < 1
    {
        return Err(AppError::internal("invalid_canvas_block"));
    }
    if !block.x.is_finite()
        || !block.y.is_finite()
        || !block.w.is_finite()
        || !block.h.is_finite()
        || block.w <= 0.0
        || block.h <= 0.0
    {
        return Err(AppError::internal("invalid_canvas_block_geometry"));
    }
    if block.payload_json.len() > MAX_CANVAS_PAYLOAD_BYTES {
        return Err(AppError::internal("canvas_block_payload_too_large"));
    }
    serde_json::from_str::<serde_json::Value>(&block.payload_json)
        .map_err(|_| AppError::internal("invalid_canvas_block_payload_json"))?;
    if let Some(ref anchor) = block.anchor_json {
        if anchor.len() > MAX_CANVAS_PAYLOAD_BYTES {
            return Err(AppError::internal("canvas_block_anchor_too_large"));
        }
        serde_json::from_str::<serde_json::Value>(anchor)
            .map_err(|_| AppError::internal("invalid_canvas_block_anchor_json"))?;
    }
    Ok(())
}

fn validate_edge(edge: &CanvasEdgeDto, expected_page_id: &str) -> Result<(), AppError> {
    if edge.id.trim().is_empty()
        || edge.page_id != expected_page_id
        || edge.from_block_id.trim().is_empty()
        || edge.to_block_id.trim().is_empty()
        || edge.from_block_id == edge.to_block_id
    {
        return Err(AppError::internal("invalid_canvas_edge"));
    }
    if edge.style_json.len() > MAX_CANVAS_PAYLOAD_BYTES {
        return Err(AppError::internal("canvas_edge_style_too_large"));
    }
    serde_json::from_str::<serde_json::Value>(&edge.style_json)
        .map_err(|_| AppError::internal("invalid_canvas_edge_style_json"))?;
    Ok(())
}

/// Pure headless free-form notes & infinite canvas service (ADR-025).
/// Zero dependency on SQLite, VFS concrete implementations, viewers, or platform APIs.
pub struct NotesService {
    storage: Arc<dyn NotesStoragePort>,
    cas: Arc<dyn NotesCasPort>,
    app_data_uri: ResourceUri,
    device_id: String,
    clock: Arc<HlcClock>,
}

impl NotesService {
    pub fn new(
        storage: Arc<dyn NotesStoragePort>,
        cas: Arc<dyn NotesCasPort>,
        app_data_uri: ResourceUri,
        device_id: String,
        clock: Arc<HlcClock>,
    ) -> Self {
        Self {
            storage,
            cas,
            app_data_uri,
            device_id,
            clock,
        }
    }

    fn next_hlc(&self) -> String {
        self.clock.now().to_canonical()
    }
}

impl NotesPort for NotesService {
    fn list_tree(&self) -> Result<NotesTreeSnapshot, AppError> {
        self.storage.list_tree()
    }

    fn ensure_default_page(
        &self,
        args: NotesEnsureDefaultPageArgs,
    ) -> Result<NotePageSnapshot, AppError> {
        let tree = self.storage.list_tree()?;
        if let Some(first_page) = tree.pages.first() {
            return self.storage.load_page(&first_page.id);
        }
        let nb_id = if let Some(nb) = tree.notebooks.first() {
            nb.id.clone()
        } else {
            let title = validate_title(&args.default_notebook_title)?;
            let id = Uuid::now_v7().to_string();
            self.storage
                .create_notebook(
                    &id,
                    &title,
                    &self.device_id,
                    &self.next_hlc(),
                    now_unix_ms(),
                )?
                .id
        };
        let sec_id = if let Some(sec) = tree.sections.iter().find(|s| s.notebook_id == nb_id) {
            sec.id.clone()
        } else {
            let title = validate_title(&args.default_section_title)?;
            let id = Uuid::now_v7().to_string();
            self.storage
                .create_section(
                    &id,
                    &nb_id,
                    &title,
                    &self.device_id,
                    &self.next_hlc(),
                    now_unix_ms(),
                )?
                .id
        };
        let title = validate_title(&args.default_page_title)?;
        let page_id = Uuid::now_v7().to_string();
        self.storage.create_page(
            &page_id,
            &sec_id,
            &title,
            &self.device_id,
            &self.next_hlc(),
            now_unix_ms(),
        )?;
        self.storage.load_page(&page_id)
    }

    fn create_notebook(&self, args: NotesCreateNotebookArgs) -> Result<NotebookSummary, AppError> {
        let title = validate_title(&args.title)?;
        let id = Uuid::now_v7().to_string();
        self.storage.create_notebook(
            &id,
            &title,
            &self.device_id,
            &self.next_hlc(),
            now_unix_ms(),
        )
    }

    fn rename_notebook(&self, args: NotesRenameNotebookArgs) -> Result<NotebookSummary, AppError> {
        let title = validate_title(&args.title)?;
        self.storage
            .rename_notebook(&args.notebook_id, &title, &self.next_hlc(), now_unix_ms())
    }

    fn delete_notebook(&self, args: NotesDeleteNotebookArgs) -> Result<(), AppError> {
        self.storage
            .soft_delete_notebook(&args.notebook_id, &self.next_hlc(), now_unix_ms())
    }

    fn create_section(&self, args: NotesCreateSectionArgs) -> Result<NoteSectionSummary, AppError> {
        let title = validate_title(&args.title)?;
        let id = Uuid::now_v7().to_string();
        self.storage.create_section(
            &id,
            &args.notebook_id,
            &title,
            &self.device_id,
            &self.next_hlc(),
            now_unix_ms(),
        )
    }

    fn rename_section(&self, args: NotesRenameSectionArgs) -> Result<NoteSectionSummary, AppError> {
        let title = validate_title(&args.title)?;
        self.storage
            .rename_section(&args.section_id, &title, &self.next_hlc(), now_unix_ms())
    }

    fn delete_section(&self, args: NotesDeleteSectionArgs) -> Result<(), AppError> {
        self.storage
            .soft_delete_section(&args.section_id, &self.next_hlc(), now_unix_ms())
    }

    fn create_page(&self, args: NotesCreatePageArgs) -> Result<NotePageSummary, AppError> {
        let title = validate_title(&args.title)?;
        let id = Uuid::now_v7().to_string();
        self.storage.create_page(
            &id,
            &args.section_id,
            &title,
            &self.device_id,
            &self.next_hlc(),
            now_unix_ms(),
        )
    }

    fn rename_page(&self, args: NotesRenamePageArgs) -> Result<NotePageSummary, AppError> {
        let title = validate_title(&args.title)?;
        self.storage
            .rename_page(&args.page_id, &title, &self.next_hlc(), now_unix_ms())
    }

    fn delete_page(&self, args: NotesDeletePageArgs) -> Result<(), AppError> {
        self.storage
            .soft_delete_page(&args.page_id, &self.next_hlc(), now_unix_ms())
    }

    fn load_page(&self, args: NotesLoadPageArgs) -> Result<NotePageSnapshot, AppError> {
        self.storage.load_page(&args.page_id)
    }

    fn save_page_patch(&self, args: NotesSavePagePatchArgs) -> Result<(), AppError> {
        if let Some(ref vp) = args.viewport {
            validate_viewport(vp)?;
        }
        for block in &args.upsert_blocks {
            validate_block(block, &args.page_id)?;
        }
        for edge in &args.upsert_edges {
            validate_edge(edge, &args.page_id)?;
        }
        self.storage
            .apply_page_patch(&args, &self.device_id, &self.next_hlc(), now_unix_ms())
    }

    fn ingest_managed_attachment(
        &self,
        page_id: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<NotesIngestAttachmentResult, AppError> {
        let hlc_ts = self.next_hlc();
        let ctx = cas::CasContext {
            storage: self.storage.as_ref(),
            cas: self.cas.as_ref(),
            app_data_uri: &self.app_data_uri,
            device_id: &self.device_id,
            hlc_ts: &hlc_ts,
        };
        cas::ingest_managed(&ctx, page_id, mime, bytes)
    }

    fn register_linked_attachment(
        &self,
        args: NotesRegisterLinkedAttachmentArgs,
    ) -> Result<NotesIngestAttachmentResult, AppError> {
        cas::register_linked(
            self.storage.as_ref(),
            &self.device_id,
            &self.next_hlc(),
            &args.page_id,
            &args.uri,
            &args.mime,
            args.size_bytes,
        )
    }

    fn probe_file_uri(
        &self,
        args: NotesProbeFileUriArgs,
    ) -> Result<NotesProbeFileResult, AppError> {
        let uri = ResourceUri::parse(&args.uri)?;
        let size_bytes = self.cas.stat_size(&uri)?;
        let title = cas::uri_basename(&uri);
        let mime = cas::infer_mime_from_name(&title).to_string();
        Ok(NotesProbeFileResult {
            uri: uri.as_str().to_string(),
            title,
            mime,
            size_bytes: size_bytes.min(i64::MAX as u64) as i64,
        })
    }

    fn ingest_file_uri(
        &self,
        args: NotesIngestFileUriArgs,
    ) -> Result<NotesIngestAttachmentResult, AppError> {
        let uri = ResourceUri::parse(&args.uri)?;
        let title = cas::uri_basename(&uri);
        let mime = args
            .mime
            .as_deref()
            .map(cas::normalize_mime)
            .unwrap_or_else(|| cas::infer_mime_from_name(&title).to_string());
        match args.mode {
            NotesAttachmentMode::Linked => {
                let size_bytes = self.cas.stat_size(&uri)?.min(i64::MAX as u64) as i64;
                cas::register_linked(
                    self.storage.as_ref(),
                    &self.device_id,
                    &self.next_hlc(),
                    &args.page_id,
                    uri.as_str(),
                    &mime,
                    size_bytes,
                )
            }
            NotesAttachmentMode::Managed => {
                let bytes = self
                    .cas
                    .read_full(&uri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES)?;
                let hlc_ts = self.next_hlc();
                let ctx = cas::CasContext {
                    storage: self.storage.as_ref(),
                    cas: self.cas.as_ref(),
                    app_data_uri: &self.app_data_uri,
                    device_id: &self.device_id,
                    hlc_ts: &hlc_ts,
                };
                cas::ingest_managed(&ctx, &args.page_id, &mime, &bytes)
            }
        }
    }

    fn read_attachment_asset(&self, page_id: &str, att_id: &str) -> Result<AssetPayload, AppError> {
        cas::read_asset(
            self.storage.as_ref(),
            self.cas.as_ref(),
            &self.app_data_uri,
            page_id,
            att_id,
        )
    }

    fn read_attachment_range(
        &self,
        page_id: &str,
        att_id: &str,
        spec: ByteRangeSpec,
    ) -> Result<AssetRangeOutcome, AppError> {
        cas::read_asset_range(
            self.storage.as_ref(),
            self.cas.as_ref(),
            &self.app_data_uri,
            page_id,
            att_id,
            spec,
        )
    }

    fn on_resource_mutated(
        &self,
        kind: omniview_core::ResourceMutationKind,
        old_uri: &ResourceUri,
        target_uri: Option<&ResourceUri>,
        is_dir: bool,
    ) {
        if matches!(
            kind,
            omniview_core::ResourceMutationKind::Renamed
                | omniview_core::ResourceMutationKind::Moved
        ) {
            if let Some(target) = target_uri {
                let _ = self.storage.relocate_uris(
                    old_uri.as_str(),
                    target.as_str(),
                    is_dir,
                    &self.next_hlc(),
                    now_unix_ms(),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{AssetRangePayload, CanvasAttachmentDto, NotesAttachmentMode};
    use std::collections::HashMap;
    use std::sync::Mutex;

    #[derive(Default)]
    struct MemState {
        notebooks: HashMap<String, (NotebookSummary, Option<String>)>,
        sections: HashMap<String, (NoteSectionSummary, Option<String>)>,
        pages: HashMap<String, (NotePageSummary, CanvasViewport, Option<String>)>,
        blocks: HashMap<String, (CanvasBlockDto, Option<String>)>,
        edges: HashMap<String, (CanvasEdgeDto, Option<String>)>,
        attachments: HashMap<String, CanvasAttachmentDto>,
        cas_files: HashMap<String, Vec<u8>>,
        cas_writes: usize,
    }

    #[derive(Default)]
    struct MemBackend(Mutex<MemState>);

    impl NotesStoragePort for MemBackend {
        fn list_tree(&self) -> Result<NotesTreeSnapshot, AppError> {
            let st = self.0.lock().unwrap();
            Ok(NotesTreeSnapshot {
                notebooks: st
                    .notebooks
                    .values()
                    .filter(|(_, del)| del.is_none())
                    .map(|(n, _)| n.clone())
                    .collect(),
                sections: st
                    .sections
                    .values()
                    .filter(|(_, del)| del.is_none())
                    .map(|(s, _)| s.clone())
                    .collect(),
                pages: st
                    .pages
                    .values()
                    .filter(|(_, _, del)| del.is_none())
                    .map(|(p, _, _)| p.clone())
                    .collect(),
            })
        }

        fn page_exists(&self, page_id: &str) -> Result<bool, AppError> {
            let st = self.0.lock().unwrap();
            Ok(st.pages.get(page_id).is_some_and(|(_, _, d)| d.is_none()))
        }

        fn create_notebook(
            &self,
            id: &str,
            title: &str,
            _device_id: &str,
            _hlc_ts: &str,
            now_ms: i64,
        ) -> Result<NotebookSummary, AppError> {
            let item = NotebookSummary {
                id: id.to_string(),
                title: title.to_string(),
                sort_order: 0,
                updated_at: now_ms,
            };
            self.0
                .lock()
                .unwrap()
                .notebooks
                .insert(id.to_string(), (item.clone(), None));
            Ok(item)
        }

        fn rename_notebook(
            &self,
            id: &str,
            title: &str,
            _hlc: &str,
            now_ms: i64,
        ) -> Result<NotebookSummary, AppError> {
            let mut st = self.0.lock().unwrap();
            let entry = st.notebooks.get_mut(id).unwrap();
            entry.0.title = title.to_string();
            entry.0.updated_at = now_ms;
            Ok(entry.0.clone())
        }

        fn soft_delete_notebook(&self, id: &str, hlc: &str, _now_ms: i64) -> Result<(), AppError> {
            let mut st = self.0.lock().unwrap();
            if let Some(entry) = st.notebooks.get_mut(id) {
                entry.1 = Some(hlc.to_string());
            }
            let sec_ids: Vec<String> = st
                .sections
                .values()
                .filter(|(s, _)| s.notebook_id == id)
                .map(|(s, _)| s.id.clone())
                .collect();
            for sid in sec_ids {
                if let Some(sec) = st.sections.get_mut(&sid) {
                    sec.1 = Some(hlc.to_string());
                }
                for (p, _, del) in st.pages.values_mut() {
                    if p.section_id == sid {
                        *del = Some(hlc.to_string());
                    }
                }
            }
            Ok(())
        }

        fn create_section(
            &self,
            id: &str,
            notebook_id: &str,
            title: &str,
            _device_id: &str,
            _hlc_ts: &str,
            now_ms: i64,
        ) -> Result<NoteSectionSummary, AppError> {
            let item = NoteSectionSummary {
                id: id.to_string(),
                notebook_id: notebook_id.to_string(),
                title: title.to_string(),
                sort_order: 0,
                updated_at: now_ms,
            };
            self.0
                .lock()
                .unwrap()
                .sections
                .insert(id.to_string(), (item.clone(), None));
            Ok(item)
        }

        fn rename_section(
            &self,
            id: &str,
            title: &str,
            _hlc: &str,
            now_ms: i64,
        ) -> Result<NoteSectionSummary, AppError> {
            let mut st = self.0.lock().unwrap();
            let entry = st.sections.get_mut(id).unwrap();
            entry.0.title = title.to_string();
            entry.0.updated_at = now_ms;
            Ok(entry.0.clone())
        }

        fn soft_delete_section(&self, id: &str, hlc: &str, _now_ms: i64) -> Result<(), AppError> {
            let mut st = self.0.lock().unwrap();
            if let Some(sec) = st.sections.get_mut(id) {
                sec.1 = Some(hlc.to_string());
            }
            for (p, _, del) in st.pages.values_mut() {
                if p.section_id == id {
                    *del = Some(hlc.to_string());
                }
            }
            Ok(())
        }

        fn create_page(
            &self,
            id: &str,
            section_id: &str,
            title: &str,
            _device_id: &str,
            _hlc_ts: &str,
            now_ms: i64,
        ) -> Result<NotePageSummary, AppError> {
            let item = NotePageSummary {
                id: id.to_string(),
                section_id: section_id.to_string(),
                title: title.to_string(),
                sort_order: 0,
                updated_at: now_ms,
            };
            self.0.lock().unwrap().pages.insert(
                id.to_string(),
                (item.clone(), CanvasViewport::default(), None),
            );
            Ok(item)
        }

        fn rename_page(
            &self,
            id: &str,
            title: &str,
            _hlc: &str,
            now_ms: i64,
        ) -> Result<NotePageSummary, AppError> {
            let mut st = self.0.lock().unwrap();
            let entry = st.pages.get_mut(id).unwrap();
            entry.0.title = title.to_string();
            entry.0.updated_at = now_ms;
            Ok(entry.0.clone())
        }

        fn soft_delete_page(&self, id: &str, hlc: &str, _now_ms: i64) -> Result<(), AppError> {
            if let Some(entry) = self.0.lock().unwrap().pages.get_mut(id) {
                entry.2 = Some(hlc.to_string());
            }
            Ok(())
        }

        fn load_page(&self, page_id: &str) -> Result<NotePageSnapshot, AppError> {
            let st = self.0.lock().unwrap();
            let (page, viewport, del) = st
                .pages
                .get(page_id)
                .ok_or_else(|| AppError::internal("not_found"))?;
            if del.is_some() {
                return Err(AppError::internal("deleted"));
            }
            Ok(NotePageSnapshot {
                page: page.clone(),
                viewport: *viewport,
                blocks: st
                    .blocks
                    .values()
                    .filter(|(b, d)| d.is_none() && b.page_id == page_id)
                    .map(|(b, _)| b.clone())
                    .collect(),
                edges: st
                    .edges
                    .values()
                    .filter(|(e, d)| d.is_none() && e.page_id == page_id)
                    .map(|(e, _)| e.clone())
                    .collect(),
            })
        }

        fn apply_page_patch(
            &self,
            patch: &NotesSavePagePatchArgs,
            _device_id: &str,
            hlc_ts: &str,
            _now_ms: i64,
        ) -> Result<(), AppError> {
            let mut st = self.0.lock().unwrap();
            if let Some(vp) = patch.viewport {
                if let Some(p) = st.pages.get_mut(&patch.page_id) {
                    p.1 = vp;
                }
            }
            for b in &patch.upsert_blocks {
                st.blocks.insert(b.id.clone(), (b.clone(), None));
            }
            for id in &patch.delete_block_ids {
                if let Some(entry) = st.blocks.get_mut(id) {
                    entry.1 = Some(hlc_ts.to_string());
                }
            }
            for e in &patch.upsert_edges {
                st.edges.insert(e.id.clone(), (e.clone(), None));
            }
            for id in &patch.delete_edge_ids {
                if let Some(entry) = st.edges.get_mut(id) {
                    entry.1 = Some(hlc_ts.to_string());
                }
            }
            Ok(())
        }

        fn get_attachment(&self, att_id: &str) -> Result<Option<CanvasAttachmentDto>, AppError> {
            Ok(self.0.lock().unwrap().attachments.get(att_id).cloned())
        }

        fn find_attachment_by_hash(
            &self,
            blake3_hash: &str,
            mode: NotesAttachmentMode,
        ) -> Result<Option<CanvasAttachmentDto>, AppError> {
            Ok(self
                .0
                .lock()
                .unwrap()
                .attachments
                .values()
                .find(|a| a.blake3_hash == blake3_hash && a.storage_mode == mode)
                .cloned())
        }

        fn insert_attachment(
            &self,
            att: &CanvasAttachmentDto,
            _device_id: &str,
            _hlc_ts: &str,
            _now_ms: i64,
        ) -> Result<(), AppError> {
            self.0
                .lock()
                .unwrap()
                .attachments
                .insert(att.id.clone(), att.clone());
            Ok(())
        }

        fn increment_attachment_ref(&self, att_id: &str, _hlc_ts: &str) -> Result<i64, AppError> {
            let mut st = self.0.lock().unwrap();
            let entry = st.attachments.get_mut(att_id).unwrap();
            entry.ref_count += 1;
            Ok(entry.ref_count)
        }

        fn relocate_uris(
            &self,
            old_uri: &str,
            new_uri: &str,
            is_dir: bool,
            _hlc_ts: &str,
            _now_ms: i64,
        ) -> Result<u64, AppError> {
            let relocate = |cur: &str| -> Option<String> {
                if cur == old_uri {
                    return Some(new_uri.to_string());
                }
                if is_dir {
                    let prefix = format!("{}/", old_uri.trim_end_matches('/'));
                    if let Some(rest) = cur.strip_prefix(&prefix) {
                        return Some(format!("{}/{rest}", new_uri.trim_end_matches('/')));
                    }
                }
                None
            };
            let mut st = self.0.lock().unwrap();
            let mut count = 0u64;
            for att in st.attachments.values_mut() {
                if let Some(ref cur) = att.local_uri {
                    if let Some(next) = relocate(cur) {
                        att.local_uri = Some(next);
                        count += 1;
                    }
                }
            }
            for (b, _) in st.blocks.values_mut() {
                if let Some(ref cur) = b.source_uri {
                    if let Some(next) = relocate(cur) {
                        b.source_uri = Some(next);
                        count += 1;
                    }
                }
            }
            Ok(count)
        }
    }

    impl NotesCasPort for MemBackend {
        fn write_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<(), AppError> {
            let mut st = self.0.lock().unwrap();
            st.cas_writes += 1;
            st.cas_files
                .insert(uri.as_str().to_string(), bytes.to_vec());
            Ok(())
        }

        fn exists(&self, uri: &ResourceUri) -> Result<bool, AppError> {
            Ok(self.0.lock().unwrap().cas_files.contains_key(uri.as_str()))
        }

        fn stat_size(&self, uri: &ResourceUri) -> Result<u64, AppError> {
            let st = self.0.lock().unwrap();
            let data = st
                .cas_files
                .get(uri.as_str())
                .ok_or_else(|| AppError::internal("missing"))?;
            Ok(data.len() as u64)
        }

        fn read_full(&self, uri: &ResourceUri, max_bytes: usize) -> Result<Vec<u8>, AppError> {
            let st = self.0.lock().unwrap();
            let data = st
                .cas_files
                .get(uri.as_str())
                .ok_or_else(|| AppError::internal("missing"))?;
            if data.len() > max_bytes {
                return Err(AppError::internal("too_large"));
            }
            Ok(data.clone())
        }

        fn read_range(
            &self,
            uri: &ResourceUri,
            spec: ByteRangeSpec,
        ) -> Result<AssetRangeOutcome, AppError> {
            let st = self.0.lock().unwrap();
            let data = st
                .cas_files
                .get(uri.as_str())
                .ok_or_else(|| AppError::internal("missing"))?;
            let total = data.len() as u64;
            let (start, end) = match spec {
                ByteRangeSpec::From { start, end } => {
                    if start >= total {
                        return Ok(AssetRangeOutcome::Unsatisfiable { total });
                    }
                    (start, end.unwrap_or(total - 1).min(total - 1))
                }
                ByteRangeSpec::Suffix(n) => {
                    if total == 0 || n == 0 {
                        return Ok(AssetRangeOutcome::Unsatisfiable { total });
                    }
                    (total.saturating_sub(n), total - 1)
                }
            };
            Ok(AssetRangeOutcome::Satisfied(AssetRangePayload {
                mime: "application/octet-stream",
                bytes: data[start as usize..=end as usize].to_vec(),
                start,
                end,
                total,
            }))
        }
    }

    fn make_service() -> (NotesService, Arc<MemBackend>) {
        let backend = Arc::new(MemBackend::default());
        let service = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            ResourceUri::parse("file:///D:/app").unwrap(),
            "dev-1".to_string(),
            Arc::new(HlcClock::new("dev-1")),
        );
        (service, backend)
    }

    #[test]
    fn cas_deduplicates_and_streams_byte_ranges_for_managed_and_linked() {
        let (svc, backend) = make_service();
        let page = svc
            .ensure_default_page(NotesEnsureDefaultPageArgs {
                default_notebook_title: "NB".into(),
                default_section_title: "SEC".into(),
                default_page_title: "PAGE".into(),
            })
            .unwrap();

        let payload = b"0123456789abcdef";
        let first = svc
            .ingest_managed_attachment(&page.page.id, "video/mp4", payload)
            .unwrap();
        let second = svc
            .ingest_managed_attachment(&page.page.id, "video/mp4", payload)
            .unwrap();

        assert_eq!(first.attachment.id, second.attachment.id);
        assert_eq!(second.attachment.ref_count, 2);
        assert_eq!(backend.0.lock().unwrap().cas_writes, 1);

        let shard = &first.attachment.blake3_hash[..2];
        let expected_key = format!(
            "file:///D:/app/notes_assets/{shard}/{}.mp4",
            first.attachment.blake3_hash
        );
        assert!(backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .contains_key(&expected_key));

        let head = svc
            .read_attachment_range(
                &page.page.id,
                &first.attachment.id,
                ByteRangeSpec::From {
                    start: 0,
                    end: Some(3),
                },
            )
            .unwrap();
        match head {
            AssetRangeOutcome::Satisfied(r) => {
                assert_eq!(r.mime, "video/mp4");
                assert_eq!(r.bytes, b"0123");
                assert_eq!((r.start, r.end, r.total), (0, 3, 16));
            }
            _ => panic!("expected satisfied"),
        }

        let tail = svc
            .read_attachment_range(
                &page.page.id,
                &first.attachment.id,
                ByteRangeSpec::Suffix(4),
            )
            .unwrap();
        match tail {
            AssetRangeOutcome::Satisfied(r) => assert_eq!(r.bytes, b"cdef"),
            _ => panic!("expected satisfied"),
        }

        let oob = svc
            .read_attachment_range(
                &page.page.id,
                &first.attachment.id,
                ByteRangeSpec::From {
                    start: 99,
                    end: None,
                },
            )
            .unwrap();
        assert!(matches!(
            oob,
            AssetRangeOutcome::Unsatisfiable { total: 16 }
        ));

        // Linked attachment reads directly from its registered URI without copying into CAS.
        let linked_uri = "file:///D:/media/big.webm";
        backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .insert(linked_uri.to_string(), b"WEBMDATA".to_vec());
        let linked = svc
            .register_linked_attachment(NotesRegisterLinkedAttachmentArgs {
                page_id: page.page.id.clone(),
                uri: linked_uri.to_string(),
                mime: "video/webm".to_string(),
                size_bytes: 8,
            })
            .unwrap();
        assert_eq!(linked.attachment.storage_mode, NotesAttachmentMode::Linked);
        assert_eq!(backend.0.lock().unwrap().cas_writes, 1);
        let full = svc
            .read_attachment_asset(&page.page.id, &linked.attachment.id)
            .unwrap();
        assert_eq!(full.mime, "video/webm");
        assert_eq!(full.bytes.as_ref(), b"WEBMDATA");
    }

    #[test]
    fn unknown_blocks_stay_lossless_across_sibling_edits() {
        let (svc, _backend) = make_service();
        let page = svc
            .ensure_default_page(NotesEnsureDefaultPageArgs {
                default_notebook_title: "NB".into(),
                default_section_title: "SEC".into(),
                default_page_title: "PAGE".into(),
            })
            .unwrap();

        let raw_future_payload = r#"{"nodes":[{"id":"n1","extra":[1,2,3]}],"futureFlag":true}"#;
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.page.id.clone(),
            viewport: Some(CanvasViewport {
                x: 10.0,
                y: 20.0,
                zoom: 1.25,
            }),
            upsert_blocks: vec![
                CanvasBlockDto {
                    id: "blk-future".into(),
                    page_id: page.page.id.clone(),
                    block_type: "future.mindmap".into(),
                    x: 100.0,
                    y: 200.0,
                    w: 320.0,
                    h: 220.0,
                    z_index: 1,
                    payload_json: raw_future_payload.into(),
                    source_uri: None,
                    anchor_json: None,
                    fallback_text: Some("Mindmap fallback".into()),
                    schema_version: 3,
                    updated_at: 100,
                },
                CanvasBlockDto {
                    id: "blk-text".into(),
                    page_id: page.page.id.clone(),
                    block_type: "text".into(),
                    x: 10.0,
                    y: 10.0,
                    w: 240.0,
                    h: 100.0,
                    z_index: 0,
                    payload_json: r#"{"text":"v1"}"#.into(),
                    source_uri: None,
                    anchor_json: None,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 100,
                },
            ],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
        })
        .unwrap();

        // Update only sibling text block.
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.page.id.clone(),
            viewport: None,
            upsert_blocks: vec![CanvasBlockDto {
                id: "blk-text".into(),
                page_id: page.page.id.clone(),
                block_type: "text".into(),
                x: 20.0,
                y: 30.0,
                w: 240.0,
                h: 100.0,
                z_index: 0,
                payload_json: r#"{"text":"v2"}"#.into(),
                source_uri: None,
                anchor_json: None,
                fallback_text: None,
                schema_version: 1,
                updated_at: 200,
            }],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
        })
        .unwrap();

        let reloaded = svc
            .load_page(NotesLoadPageArgs {
                page_id: page.page.id,
            })
            .unwrap();
        let future = reloaded
            .blocks
            .iter()
            .find(|b| b.id == "blk-future")
            .expect("future block kept");
        assert_eq!(future.block_type, "future.mindmap");
        assert_eq!(future.schema_version, 3);
        assert_eq!(future.payload_json, raw_future_payload);
        assert_eq!(future.fallback_text.as_deref(), Some("Mindmap fallback"));
    }

    #[test]
    fn hierarchy_soft_delete_hides_children_from_tree() {
        let (svc, backend) = make_service();
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs {
                title: "Work".into(),
            })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id.clone(),
                title: "Design".into(),
            })
            .unwrap();
        let page = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "Canvas 1".into(),
            })
            .unwrap();
        svc.delete_notebook(NotesDeleteNotebookArgs {
            notebook_id: nb.id.clone(),
        })
        .unwrap();
        let tree = svc.list_tree().unwrap();
        assert!(tree.notebooks.is_empty());
        assert!(tree.sections.is_empty());
        assert!(tree.pages.is_empty());
        // Physical row still exists with HLC tombstone.
        assert!(backend.0.lock().unwrap().pages.contains_key(&page.id));
    }

    #[test]
    fn probe_and_ingest_file_uri_support_managed_dedup_and_linked_zero_copy() {
        let (svc, backend) = make_service();
        let page = svc
            .ensure_default_page(NotesEnsureDefaultPageArgs {
                default_notebook_title: "NB".into(),
                default_section_title: "SEC".into(),
                default_page_title: "PAGE".into(),
            })
            .unwrap();

        let src_uri = "file:///D:/clips/Demo%20Video.mp4";
        backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .insert(src_uri.to_string(), b"MP4PAYLOAD123456".to_vec());

        let probed = svc
            .probe_file_uri(NotesProbeFileUriArgs {
                uri: src_uri.to_string(),
            })
            .unwrap();
        assert_eq!(probed.title, "Demo Video.mp4");
        assert_eq!(probed.mime, "video/mp4");
        assert_eq!(probed.size_bytes, 16);

        let managed_a = svc
            .ingest_file_uri(NotesIngestFileUriArgs {
                page_id: page.page.id.clone(),
                uri: src_uri.to_string(),
                mode: NotesAttachmentMode::Managed,
                mime: None,
            })
            .unwrap();
        let managed_b = svc
            .ingest_file_uri(NotesIngestFileUriArgs {
                page_id: page.page.id.clone(),
                uri: src_uri.to_string(),
                mode: NotesAttachmentMode::Managed,
                mime: None,
            })
            .unwrap();
        assert_eq!(managed_a.attachment.id, managed_b.attachment.id);
        assert_eq!(managed_b.attachment.ref_count, 2);
        assert_eq!(backend.0.lock().unwrap().cas_writes, 1);

        let linked = svc
            .ingest_file_uri(NotesIngestFileUriArgs {
                page_id: page.page.id.clone(),
                uri: src_uri.to_string(),
                mode: NotesAttachmentMode::Linked,
                mime: None,
            })
            .unwrap();
        assert_eq!(linked.attachment.storage_mode, NotesAttachmentMode::Linked);
        assert_eq!(linked.attachment.local_uri.as_deref(), Some(src_uri));
        assert_eq!(backend.0.lock().unwrap().cas_writes, 1);

        // Oversized managed ingest is refused cleanly.
        let huge_uri = "file:///D:/clips/huge.mp4";
        backend.0.lock().unwrap().cas_files.insert(
            huge_uri.to_string(),
            vec![0u8; MAX_CANVAS_MANAGED_ATTACHMENT_BYTES + 1],
        );
        assert!(svc
            .ingest_file_uri(NotesIngestFileUriArgs {
                page_id: page.page.id,
                uri: huge_uri.to_string(),
                mode: NotesAttachmentMode::Managed,
                mime: None,
            })
            .is_err());
    }
}
