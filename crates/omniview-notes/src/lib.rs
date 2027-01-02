pub mod cas;
mod doc_markdown;
pub mod doc_ref;
pub mod export;
mod reading_order;

use omniview_core::{
    note_attachment_ids, AppError, AssetHeadPayload, AssetPayload, AssetRangeOutcome,
    ByteRangeSpec, CanvasBlockDto, CanvasEdgeDto, CanvasViewport, HlcClock, NotePageSnapshot,
    NotePageSummary, NoteSectionSummary, NotebookSummary, NotesAppendBlockResult,
    NotesAppendDocRefArgs, NotesAttachmentMode, NotesCasPort, NotesCheckSourcesArgs,
    NotesCreateNotebookArgs, NotesCreatePageArgs, NotesCreateSectionArgs, NotesDeleteNotebookArgs,
    NotesDeletePageArgs, NotesDeleteSectionArgs, NotesDuplicatePageArgs, NotesEmptyTrashResult,
    NotesEnsureDefaultPageArgs, NotesExportMarkdownArgs, NotesExportOvnoteArgs, NotesExportResult,
    NotesImportOvnoteArgs, NotesImportResult, NotesIngestAttachmentResult, NotesIngestFileUriArgs,
    NotesListReferencesArgs, NotesLoadPageArgs, NotesMovePageArgs, NotesMoveSectionArgs, NotesPort,
    NotesProbeFileResult, NotesProbeFileUriArgs, NotesReference, NotesRegisterLinkedAttachmentArgs,
    NotesRelinkResult, NotesRelinkScope, NotesRelinkSourceArgs, NotesRenameNotebookArgs,
    NotesRenamePageArgs, NotesRenameSectionArgs, NotesReorderPagesArgs, NotesReorderSectionsArgs,
    NotesRestoreNotebookArgs, NotesRestorePageArgs, NotesRestoreSectionArgs,
    NotesSavePagePatchArgs, NotesSearchHit, NotesSearchNotebookArgs, NotesSourceState,
    NotesStoragePort, NotesTrashSnapshot, NotesTreeSnapshot, ResourceUri,
    MAX_CANVAS_MANAGED_ATTACHMENT_BYTES, MAX_CANVAS_PAYLOAD_BYTES, MAX_NOTE_TITLE_CHARS,
};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

/// Cards listed for one file (ADR-027).
const MAX_REFERENCES: usize = 200;

fn now_unix_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub(crate) fn validate_title(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_NOTE_TITLE_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return Err(AppError::internal("invalid_note_title"));
    }
    Ok(trimmed.to_string())
}

pub(crate) fn validate_viewport(vp: &CanvasViewport) -> Result<(), AppError> {
    if !vp.x.is_finite()
        || !vp.y.is_finite()
        || !vp.zoom.is_finite()
        || !(0.1..=4.0).contains(&vp.zoom)
    {
        return Err(AppError::internal("invalid_canvas_viewport"));
    }
    Ok(())
}

pub(crate) fn validate_block(
    block: &CanvasBlockDto,
    expected_page_id: &str,
) -> Result<(), AppError> {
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
        if block.block_type == "doc_ref" {
            doc_ref::validate_anchor_json(anchor)?;
        } else {
            serde_json::from_str::<serde_json::Value>(anchor)
                .map_err(|_| AppError::internal("invalid_canvas_block_anchor_json"))?;
        }
    }
    Ok(())
}

pub(crate) fn validate_edge(edge: &CanvasEdgeDto, expected_page_id: &str) -> Result<(), AppError> {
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

fn rects_overlap_with_gap(
    ax: f64,
    ay: f64,
    aw: f64,
    ah: f64,
    b: &CanvasBlockDto,
    gap: f64,
) -> bool {
    ax < b.x + b.w + gap && ax + aw + gap > b.x && ay < b.y + b.h + gap && ay + ah + gap > b.y
}

fn next_slot_position(
    existing: &[CanvasBlockDto],
    viewport: &CanvasViewport,
    card_w: f64,
    card_h: f64,
) -> (f64, f64, i64) {
    let max_z = existing.iter().map(|b| b.z_index).max().unwrap_or(0);
    if existing.is_empty() {
        return (80.0, 80.0, max_z + 1);
    }
    let zoom = if viewport.zoom.is_finite() && viewport.zoom > 0.05 {
        viewport.zoom
    } else {
        1.0
    };
    let vp_moved = viewport.x.abs() > 8.0 || viewport.y.abs() > 8.0 || (zoom - 1.0).abs() > 0.05;
    let max_y = existing.iter().map(|b| b.y + b.h).fold(0.0_f64, f64::max);
    let snap8 = |v: f64| (v / 8.0).round() * 8.0;

    if vp_moved || max_y > 900.0 {
        let base_x = if vp_moved {
            snap8((-viewport.x + 64.0) / zoom)
        } else {
            80.0
        };
        let base_y = if vp_moved {
            snap8((-viewport.y + 64.0) / zoom)
        } else {
            80.0
        };
        for row in 0..4 {
            for col in 0..3 {
                let cx = snap8(base_x + f64::from(col) * (card_w + 24.0));
                let cy = snap8(base_y + f64::from(row) * (card_h + 24.0));
                if !existing
                    .iter()
                    .any(|b| rects_overlap_with_gap(cx, cy, card_w, card_h, b, 16.0))
                {
                    return (cx, cy, max_z + 1);
                }
            }
        }
        let y = snap8(max_y + 32.0);
        return (base_x, y, max_z + 1);
    }

    let y = snap8(max_y + 32.0);
    (80.0, y, max_z + 1)
}

const MAX_ORIGIN_ENTRIES: usize = 2048;
const MAX_PENDING_URI_MUTATIONS: usize = 256;

#[derive(Debug, Clone)]
enum PendingNotesUriMutation {
    Relocate {
        old_uri: String,
        target_uri: String,
        is_dir: bool,
        hlc_ts: String,
        now_ms: i64,
    },
    MarkMissing {
        old_uri: String,
        is_dir: bool,
        hlc_ts: String,
        now_ms: i64,
    },
}

/// Pure headless free-form notes & infinite canvas service (ADR-025).
/// Zero dependency on SQLite, VFS concrete implementations, viewers, or platform APIs.
pub struct NotesService {
    storage: Arc<dyn NotesStoragePort>,
    cas: Arc<dyn NotesCasPort>,
    app_data_uri: ResourceUri,
    device_id: String,
    clock: Arc<HlcClock>,
    /// Serializes CAS ingest and GC so a concurrent ingest cannot race with unlink.
    cas_gc_lock: Mutex<()>,
    /// Held while checking for, and creating, the page an empty notebook opens with.
    default_page: Mutex<()>,
    /// Tracks originating pages for newly ingested attachments so pre-save drafts load immediately
    /// (even when two pages ingest identical deduplicated bytes) while blocking cross-page IDOR.
    origin_pages_by_att: Mutex<OriginRegistry>,
    /// Start timestamp of this service session; lazy GC only reaps abandoned rows older than this.
    session_started_at_ms: i64,
    session_gc_done: AtomicBool,
    /// FIFO compensation queue for transient URI mutation DB failures.
    pending_uri_mutations: Mutex<VecDeque<PendingNotesUriMutation>>,
    uri_mutation_lock: Mutex<()>,
}

#[derive(Default)]
struct OriginRegistry {
    by_att: HashMap<String, HashSet<String>>,
    order: VecDeque<String>,
}

impl OriginRegistry {
    fn insert(&mut self, att_id: &str, page_id: &str) {
        if let Some(pages) = self.by_att.get_mut(att_id) {
            pages.insert(page_id.to_string());
            return;
        }
        while self.by_att.len() >= MAX_ORIGIN_ENTRIES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.by_att.remove(&oldest);
        }
        let mut pages = HashSet::new();
        pages.insert(page_id.to_string());
        self.by_att.insert(att_id.to_string(), pages);
        self.order.push_back(att_id.to_string());
    }

    fn contains(&self, att_id: &str, page_id: &str) -> bool {
        self.by_att
            .get(att_id)
            .is_some_and(|pages| pages.contains(page_id))
    }

    fn remove_page_atts(&mut self, page_id: &str, att_ids: &BTreeSet<String>) {
        for att_id in att_ids {
            let remove_key = match self.by_att.get_mut(att_id) {
                Some(pages) => {
                    pages.remove(page_id);
                    pages.is_empty()
                }
                None => false,
            };
            if remove_key {
                self.by_att.remove(att_id);
            }
        }
    }

    fn active_att_ids(&self) -> BTreeSet<String> {
        self.by_att.keys().cloned().collect()
    }
}

fn collect_persisted_att_ids(blocks: &[CanvasBlockDto]) -> BTreeSet<String> {
    let mut ids = BTreeSet::new();
    for block in blocks {
        for id in &block.attachment_ids {
            if !id.is_empty() {
                ids.insert(id.clone());
            }
        }
        if block.block_type == "text" {
            if let Ok(val) = serde_json::from_str::<serde_json::Value>(&block.payload_json) {
                ids.extend(note_attachment_ids(&val));
            }
        }
    }
    ids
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
            cas_gc_lock: Mutex::new(()),
            default_page: Mutex::new(()),
            origin_pages_by_att: Mutex::new(OriginRegistry::default()),
            session_started_at_ms: now_unix_ms(),
            session_gc_done: AtomicBool::new(false),
            pending_uri_mutations: Mutex::new(VecDeque::new()),
            uri_mutation_lock: Mutex::new(()),
        }
    }

    fn apply_uri_mutation(&self, item: &PendingNotesUriMutation) -> Result<Vec<String>, AppError> {
        match item {
            PendingNotesUriMutation::Relocate {
                old_uri,
                target_uri,
                is_dir,
                hlc_ts,
                now_ms,
            } => self.storage.relocate_uris(
                &self.device_id,
                old_uri,
                target_uri,
                *is_dir,
                hlc_ts,
                *now_ms,
            ),
            PendingNotesUriMutation::MarkMissing {
                old_uri,
                is_dir,
                hlc_ts,
                now_ms,
            } => self
                .storage
                .mark_uri_missing(&self.device_id, old_uri, *is_dir, hlc_ts, *now_ms),
        }
    }

    fn drain_pending_uri_mutations_locked(&self, out: &mut Vec<String>) {
        loop {
            let next = self
                .pending_uri_mutations
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .pop_front();
            let Some(item) = next else {
                break;
            };
            match self.apply_uri_mutation(&item) {
                Ok(pages) => {
                    for page_id in pages {
                        if !out.contains(&page_id) {
                            out.push(page_id);
                        }
                    }
                }
                Err(_) => {
                    self.pending_uri_mutations
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .push_front(item);
                    break;
                }
            }
        }
    }

    fn enqueue_uri_mutation(&self, item: PendingNotesUriMutation) {
        let mut queue = self
            .pending_uri_mutations
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if queue.len() >= MAX_PENDING_URI_MUTATIONS {
            queue.pop_front();
        }
        queue.push_back(item);
    }

    fn flush_pending_uri_mutations(&self) -> Vec<String> {
        if self
            .pending_uri_mutations
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty()
        {
            return Vec::new();
        }
        let _guard = self
            .uri_mutation_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let mut affected = Vec::new();
        self.drain_pending_uri_mutations_locked(&mut affected);
        affected
    }

    fn record_att_origin(&self, att_id: &str, page_id: &str) {
        self.origin_pages_by_att
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(att_id, page_id);
    }

    fn has_origin_page(&self, att_id: &str, page_id: &str) -> bool {
        self.origin_pages_by_att
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .contains(att_id, page_id)
    }

    fn active_origin_att_ids(&self) -> BTreeSet<String> {
        self.origin_pages_by_att
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .active_att_ids()
    }

    fn clear_origin_for_page_atts(&self, page_id: &str, att_ids: &BTreeSet<String>) {
        self.origin_pages_by_att
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove_page_atts(page_id, att_ids);
    }

    fn maybe_run_session_gc(&self) {
        if self.session_gc_done.swap(true, Ordering::AcqRel) {
            return;
        }
        let _guard = self.cas_gc_lock.lock().unwrap_or_else(|p| p.into_inner());
        let hlc_ts = self.next_hlc();
        let _ = self
            .storage
            .reap_abandoned_managed_attachments(self.session_started_at_ms, &hlc_ts);
        let protected = self.active_origin_att_ids();
        let _ = cas::gc_unreferenced_managed(
            self.storage.as_ref(),
            self.cas.as_ref(),
            &self.app_data_uri,
            None,
            Some(&protected),
        );
    }

    fn next_hlc(&self) -> String {
        self.clock.now().to_canonical()
    }

    /// Whether every attachment of the block is a managed file that is really there.
    fn has_own_copy(&self, block: &CanvasBlockDto) -> bool {
        !block.attachment_ids.is_empty()
            && block.attachment_ids.iter().all(|id| {
                self.storage
                    .get_attachment(id)
                    .ok()
                    .flatten()
                    .filter(|att| att.storage_mode == NotesAttachmentMode::Managed)
                    .and_then(|att| {
                        cas::cas_object_uri(&self.app_data_uri, &att.blake3_hash, &att.mime).ok()
                    })
                    .is_some_and(|uri| self.cas.exists(&uri).unwrap_or(false))
            })
    }

    /// Addresses on this device the card cannot do without. None if it has a copy of its own.
    fn source_addresses(&self, block: &CanvasBlockDto) -> Result<Vec<String>, AppError> {
        let mut addresses = Vec::new();
        let mut managed = false;
        for id in &block.attachment_ids {
            if let Some(att) = self.storage.get_attachment(id)? {
                match att.storage_mode {
                    NotesAttachmentMode::Managed => managed = true,
                    NotesAttachmentMode::Linked => addresses.extend(att.local_uri),
                }
            }
        }
        // The picture on an excerpt card is a preview, not a copy.
        if !managed || block.block_type == "doc_ref" {
            addresses.extend(block.source_uri.clone().filter(|uri| !uri.is_empty()));
        }
        Ok(addresses)
    }

    fn mark_missing_revived_attachments(&self, revived: &[(String, String)], now_ms: i64) {
        for (block_id, att_id) in revived {
            if let Ok(Some(att)) = self.storage.get_attachment(att_id) {
                let exists = match att.storage_mode {
                    NotesAttachmentMode::Managed => {
                        cas::cas_object_uri(&self.app_data_uri, &att.blake3_hash, &att.mime)
                            .and_then(|u| self.cas.exists(&u))
                            .unwrap_or(false)
                    }
                    NotesAttachmentMode::Linked => att
                        .local_uri
                        .as_deref()
                        .and_then(|s| ResourceUri::parse(s).ok())
                        .and_then(|u| self.cas.exists(&u).ok())
                        .unwrap_or(false),
                };
                if !exists {
                    let _ = self.storage.set_block_source_missing(
                        block_id,
                        &self.device_id,
                        true,
                        now_ms,
                    );
                }
            }
        }
    }
}

impl NotesPort for NotesService {
    fn list_tree(&self) -> Result<NotesTreeSnapshot, AppError> {
        self.maybe_run_session_gc();
        self.storage.list_tree()
    }

    fn ensure_default_page(
        &self,
        args: NotesEnsureDefaultPageArgs,
    ) -> Result<NotePageSnapshot, AppError> {
        // Deleting the last page makes every open canvas ask for a new one at the same time.
        let _one_at_a_time = self
            .default_page
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let tree = self.storage.list_tree()?;
        if let Some(first_page) = tree.pages.first() {
            return self.storage.load_page(&first_page.id, &self.device_id);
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
        self.storage.load_page(&page_id, &self.device_id)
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

    // Deleting only moves things to the trash. Attachments stay on disk, or a restored page
    // would come back without its images and recordings (ADR-010, principle 11).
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

    fn reorder_sections(&self, args: NotesReorderSectionsArgs) -> Result<(), AppError> {
        if args.ordered_ids.is_empty() {
            return Ok(());
        }
        self.storage.reorder_sections(
            &args.notebook_id,
            &args.ordered_ids,
            &self.next_hlc(),
            now_unix_ms(),
        )
    }

    fn move_section(&self, args: NotesMoveSectionArgs) -> Result<NoteSectionSummary, AppError> {
        self.storage.move_section(
            &args.section_id,
            &args.target_notebook_id,
            &self.next_hlc(),
            now_unix_ms(),
        )
    }

    fn reorder_pages(&self, args: NotesReorderPagesArgs) -> Result<(), AppError> {
        if args.ordered_ids.is_empty() {
            return Ok(());
        }
        self.storage.reorder_pages(
            &args.section_id,
            &args.ordered_ids,
            &self.next_hlc(),
            now_unix_ms(),
        )
    }

    fn move_page(&self, args: NotesMovePageArgs) -> Result<NotePageSummary, AppError> {
        self.storage.move_page(
            &args.page_id,
            &args.target_section_id,
            &self.next_hlc(),
            now_unix_ms(),
        )
    }

    fn duplicate_page(&self, args: NotesDuplicatePageArgs) -> Result<NotePageSnapshot, AppError> {
        let title = validate_title(&args.new_title)?;
        let new_page_id = Uuid::now_v7().to_string();
        self.storage.duplicate_page(
            &args.page_id,
            &new_page_id,
            &title,
            &self.device_id,
            &self.next_hlc(),
            now_unix_ms(),
        )
    }

    fn list_trash(&self) -> Result<NotesTrashSnapshot, AppError> {
        self.storage.list_trash()
    }

    fn empty_trash(&self) -> Result<NotesEmptyTrashResult, AppError> {
        // Holds off new attachments, so one with the same content is not removed underneath.
        let _guard = self.cas_gc_lock.lock().unwrap_or_else(|p| p.into_inner());
        let erased = self.storage.empty_trash(&self.next_hlc(), now_unix_ms())?;
        let protected = self.active_origin_att_ids();
        // The content is gone already. A file that cannot be removed now is retried next time.
        let files_removed = cas::gc_unreferenced_managed(
            self.storage.as_ref(),
            self.cas.as_ref(),
            &self.app_data_uri,
            Some(&erased.attachment_ids),
            Some(&protected),
        )
        .unwrap_or(0);
        Ok(NotesEmptyTrashResult {
            items_erased: erased.items,
            files_removed: u32::try_from(files_removed).unwrap_or(u32::MAX),
        })
    }

    fn restore_notebook(&self, args: NotesRestoreNotebookArgs) -> Result<(), AppError> {
        let now_ms = now_unix_ms();
        let revived = self
            .storage
            .restore_notebook(&args.notebook_id, &self.next_hlc(), now_ms)?;
        self.mark_missing_revived_attachments(&revived, now_ms);
        Ok(())
    }

    fn restore_section(&self, args: NotesRestoreSectionArgs) -> Result<(), AppError> {
        let now_ms = now_unix_ms();
        let revived = self
            .storage
            .restore_section(&args.section_id, &self.next_hlc(), now_ms)?;
        self.mark_missing_revived_attachments(&revived, now_ms);
        Ok(())
    }

    fn restore_page(&self, args: NotesRestorePageArgs) -> Result<(), AppError> {
        let now_ms = now_unix_ms();
        let revived = self
            .storage
            .restore_page(&args.page_id, &self.next_hlc(), now_ms)?;
        self.mark_missing_revived_attachments(&revived, now_ms);
        Ok(())
    }

    fn search_notebook(
        &self,
        args: NotesSearchNotebookArgs,
    ) -> Result<Vec<NotesSearchHit>, AppError> {
        let _ = self.flush_pending_uri_mutations();
        let query = args.query.trim();
        if query.is_empty() {
            return Ok(Vec::new());
        }
        let limit = args.limit.unwrap_or(50).clamp(1, 100) as usize;
        self.storage
            .search_notebook(args.notebook_id.as_deref(), query, limit)
    }

    fn list_references(
        &self,
        args: NotesListReferencesArgs,
    ) -> Result<Vec<NotesReference>, AppError> {
        let _ = self.flush_pending_uri_mutations();
        let known = |value: Option<String>| value.filter(|s| !s.trim().is_empty());
        let args = NotesListReferencesArgs {
            uri: ResourceUri::parse(&args.uri)?.as_str().to_string(),
            file_id: known(args.file_id),
            canonical_key: known(args.canonical_key),
        };
        self.storage.list_references(&args, MAX_REFERENCES)
    }

    fn check_sources(&self, args: NotesCheckSourcesArgs) -> Result<u32, AppError> {
        let _ = self.flush_pending_uri_mutations();
        let page = self.load_page(NotesLoadPageArgs {
            page_id: args.page_id,
        })?;
        let mut wanted: BTreeSet<String> = BTreeSet::new();
        let mut cards: Vec<(String, bool, Vec<String>)> = Vec::new();
        for block in page.blocks {
            let addresses = self.source_addresses(&block)?;
            if !addresses.is_empty() {
                wanted.extend(addresses.iter().cloned());
                cards.push((block.id, block.source_missing, addresses));
            }
        }
        // Each file is looked up once, however many cards quote it. No lock is held meanwhile.
        let uris: Vec<ResourceUri> = wanted
            .iter()
            .filter_map(|raw| ResourceUri::parse(raw).ok())
            .collect();
        let states: HashMap<String, NotesSourceState> = uris
            .iter()
            .map(|uri| uri.as_str().to_string())
            .zip(self.cas.source_states(&uris))
            .collect();
        let now_ms = now_unix_ms();
        let mut changed = 0;
        for (block_id, was_missing, addresses) in cards {
            let state_of = |raw: &String| {
                ResourceUri::parse(raw)
                    .ok()
                    .and_then(|uri| states.get(uri.as_str()).copied())
                    .unwrap_or(NotesSourceState::Unknown)
            };
            let missing = if addresses
                .iter()
                .any(|raw| state_of(raw) == NotesSourceState::Missing)
            {
                true
            } else if addresses
                .iter()
                .all(|raw| state_of(raw) == NotesSourceState::Present)
            {
                false
            } else {
                continue;
            };
            if missing != was_missing {
                self.storage.set_block_source_missing(
                    &block_id,
                    &self.device_id,
                    missing,
                    now_ms,
                )?;
                changed += 1;
            }
        }
        Ok(changed)
    }

    fn relink_source(
        &self,
        args: NotesRelinkSourceArgs,
    ) -> Result<(NotesRelinkResult, Vec<String>), AppError> {
        let _ = self.flush_pending_uri_mutations();
        let old_uri = ResourceUri::parse(&args.old_uri)?;
        let block_id = match args.scope {
            NotesRelinkScope::All => None,
            NotesRelinkScope::Block => Some(
                args.block_id
                    .as_deref()
                    .filter(|id| !id.trim().is_empty())
                    .ok_or_else(|| AppError::internal("note_relink_block_required"))?,
            ),
        };
        let new_uri = self.cas.resolve_file(&ResourceUri::parse(&args.new_uri)?)?;
        if !args.accept_different {
            let quoted = self
                .storage
                .quoted_content_keys(old_uri.as_str(), block_id)?;
            if !quoted.is_empty() && !quoted.contains(&self.cas.content_key(&new_uri)?) {
                let unchanged = NotesRelinkResult {
                    content_differs: true,
                    pages: 0,
                    blocks: 0,
                };
                return Ok((unchanged, Vec::new()));
            }
        }
        let new_mime = cas::infer_mime_from_name(&cas::uri_basename(&new_uri));
        let linked_meta = self.cas.stat_size(&new_uri).ok().map(|sz| {
            let safe_size = sz.min(i64::MAX as u64) as i64;
            let hash = blake3::hash(format!("linked:{}:{safe_size}", new_uri.as_str()).as_bytes())
                .to_hex()
                .to_string();
            (new_mime, safe_size, hash)
        });
        let done = self.storage.relink_source(
            &self.device_id,
            old_uri.as_str(),
            new_uri.as_str(),
            block_id,
            linked_meta.as_ref().map(|(m, s, h)| (*m, *s, h.as_str())),
            &self.next_hlc(),
            now_unix_ms(),
        )?;
        if done.blocks == 0 {
            return Err(AppError::internal("note_source_not_found"));
        }
        let result = NotesRelinkResult {
            content_differs: false,
            pages: u32::try_from(done.page_ids.len()).unwrap_or(u32::MAX),
            blocks: done.blocks,
        };
        Ok((result, done.page_ids))
    }

    fn load_page(&self, args: NotesLoadPageArgs) -> Result<NotePageSnapshot, AppError> {
        let _ = self.flush_pending_uri_mutations();
        let mut page = self.storage.load_page(&args.page_id, &self.device_id)?;
        page.blocks.iter_mut().for_each(doc_ref::upgrade_doc_ref);
        // Older versions marked a block missing when only the imported original was deleted.
        // The picture on an excerpt card is a preview, not a copy: the card needs its source.
        for block in page
            .blocks
            .iter_mut()
            .filter(|b| b.source_missing && b.block_type != "doc_ref")
        {
            block.source_missing = !self.has_own_copy(block);
        }
        Ok(page)
    }

    fn save_page_patch(&self, mut args: NotesSavePagePatchArgs) -> Result<(), AppError> {
        if let Some(ref vp) = args.viewport {
            validate_viewport(vp)?;
        }
        for block in &mut args.upsert_blocks {
            doc_ref::upgrade_doc_ref(block);
            validate_block(block, &args.page_id)?;
        }
        for edge in &args.upsert_edges {
            validate_edge(edge, &args.page_id)?;
        }
        let _guard = self.cas_gc_lock.lock().unwrap_or_else(|p| p.into_inner());
        let hlc_ts = self.next_hlc();
        self.storage
            .apply_page_patch(&args, &self.device_id, &hlc_ts, now_unix_ms())?;
        let persisted_atts = collect_persisted_att_ids(&args.upsert_blocks);
        if !persisted_atts.is_empty() {
            self.clear_origin_for_page_atts(&args.page_id, &persisted_atts);
        }
        // Keep deduplicated attachments alive while another page still holds an unsaved draft.
        let pending_origins = self.active_origin_att_ids();
        if !pending_origins.is_empty() {
            let keep_hlc = self.next_hlc();
            for att_id in pending_origins {
                if self.storage.get_attachment(&att_id)?.is_none() {
                    let _ = self.storage.increment_attachment_ref(&att_id, &keep_hlc);
                }
            }
        }
        Ok(())
    }

    fn append_doc_ref(
        &self,
        args: NotesAppendDocRefArgs,
    ) -> Result<NotesAppendBlockResult, AppError> {
        let parsed_uri = ResourceUri::parse(&args.source_uri)?;
        let anchor_json = match args.anchor {
            Some(ref anchor) => {
                anchor.validate()?;
                Some(
                    serde_json::to_string(anchor)
                        .map_err(|_| AppError::internal("invalid_canvas_block_anchor_json"))?,
                )
            }
            None => None,
        };
        let target_snap = match args.page_id.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(pid) if self.storage.page_exists(pid)? => {
                self.storage.load_page(pid, &self.device_id)?
            }
            _ => self.ensure_default_page(NotesEnsureDefaultPageArgs {
                default_notebook_title: args.default_notebook_title,
                default_section_title: args.default_section_title,
                default_page_title: args.default_page_title,
            })?,
        };
        let (x, y, z_index) =
            next_slot_position(&target_snap.blocks, &target_snap.viewport, 300.0, 156.0);
        let page_id = target_snap.page.id;
        let now = now_unix_ms();
        let payload = serde_json::json!({
            "title": args.title,
            "viewerKind": args.viewer_kind.unwrap_or_else(|| "text".to_string()),
            "excerpt": args.excerpt,
            "lineHint": args.line_hint,
        });
        let block = CanvasBlockDto {
            id: format!("ref-{}", Uuid::now_v7()),
            page_id: page_id.clone(),
            block_type: "doc_ref".to_string(),
            x,
            y,
            w: 300.0,
            h: 156.0,
            z_index,
            payload_json: payload.to_string(),
            attachment_ids: Vec::new(),
            file_id: args.file_id.filter(|s| !s.trim().is_empty()),
            canonical_key: args.canonical_key.filter(|s| !s.trim().is_empty()),
            source_uri: Some(parsed_uri.as_str().to_string()),
            anchor_json,
            source_missing: false,
            fallback_text: Some(args.excerpt),
            schema_version: doc_ref::DOC_REF_SCHEMA_VERSION,
            updated_at: now,
        };
        self.save_page_patch(NotesSavePagePatchArgs {
            page_id: page_id.clone(),
            viewport: None,
            upsert_blocks: vec![block.clone()],
            delete_block_ids: Vec::new(),
            upsert_edges: Vec::new(),
            delete_edge_ids: Vec::new(),
            expected_deletes: None,
            source_view_id: None,
        })?;
        Ok(NotesAppendBlockResult { page_id, block })
    }

    fn append_image_bytes(
        &self,
        page_id_opt: Option<&str>,
        defaults: NotesEnsureDefaultPageArgs,
        mime: &str,
        bytes: &[u8],
        caption: Option<&str>,
    ) -> Result<NotesAppendBlockResult, AppError> {
        let target_snap = match page_id_opt.filter(|s| !s.trim().is_empty()) {
            Some(pid) if self.storage.page_exists(pid)? => {
                self.storage.load_page(pid, &self.device_id)?
            }
            _ => self.ensure_default_page(defaults)?,
        };
        let page_id = target_snap.page.id;
        let ingested = self.ingest_managed_attachment(&page_id, mime, bytes)?;
        let (x, y, z_index) =
            next_slot_position(&target_snap.blocks, &target_snap.viewport, 340.0, 260.0);
        let now = now_unix_ms();
        let payload = serde_json::json!({
            "attachmentId": ingested.attachment.id,
            "mime": ingested.attachment.mime,
            "caption": caption.unwrap_or(""),
            "rotation": 0,
        });
        let block = CanvasBlockDto {
            id: format!("img-{}", Uuid::now_v7()),
            page_id: page_id.clone(),
            block_type: "image".to_string(),
            x,
            y,
            w: 340.0,
            h: 260.0,
            z_index,
            payload_json: payload.to_string(),
            attachment_ids: vec![ingested.attachment.id],
            file_id: None,
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 1,
            updated_at: now,
        };
        self.save_page_patch(NotesSavePagePatchArgs {
            page_id: page_id.clone(),
            viewport: None,
            upsert_blocks: vec![block.clone()],
            delete_block_ids: Vec::new(),
            upsert_edges: Vec::new(),
            delete_edge_ids: Vec::new(),
            expected_deletes: None,
            source_view_id: None,
        })?;
        Ok(NotesAppendBlockResult { page_id, block })
    }

    fn ingest_managed_attachment(
        &self,
        page_id: &str,
        mime: &str,
        bytes: &[u8],
    ) -> Result<NotesIngestAttachmentResult, AppError> {
        let _guard = self.cas_gc_lock.lock().unwrap_or_else(|p| p.into_inner());
        let hlc_ts = self.next_hlc();
        let ctx = cas::CasContext {
            storage: self.storage.as_ref(),
            cas: self.cas.as_ref(),
            app_data_uri: &self.app_data_uri,
            device_id: &self.device_id,
            hlc_ts: &hlc_ts,
        };
        let res = cas::ingest_managed(&ctx, page_id, mime, bytes)?;
        self.record_att_origin(&res.attachment.id, page_id);
        Ok(res)
    }

    fn register_linked_attachment(
        &self,
        args: NotesRegisterLinkedAttachmentArgs,
    ) -> Result<NotesIngestAttachmentResult, AppError> {
        let res = cas::register_linked(
            self.storage.as_ref(),
            &self.device_id,
            &self.next_hlc(),
            &args.page_id,
            &args.uri,
            &args.mime,
            args.size_bytes,
        )?;
        self.record_att_origin(&res.attachment.id, &args.page_id);
        Ok(res)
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
                let res = cas::register_linked(
                    self.storage.as_ref(),
                    &self.device_id,
                    &self.next_hlc(),
                    &args.page_id,
                    uri.as_str(),
                    &mime,
                    size_bytes,
                )?;
                self.record_att_origin(&res.attachment.id, &args.page_id);
                Ok(res)
            }
            NotesAttachmentMode::Managed => {
                // Read outside `cas_gc_lock` so slow SMB/disk I/O does not stall saves or GC.
                let bytes = self
                    .cas
                    .read_full(&uri, MAX_CANVAS_MANAGED_ATTACHMENT_BYTES)?;
                let _guard = self.cas_gc_lock.lock().unwrap_or_else(|p| p.into_inner());
                let hlc_ts = self.next_hlc();
                let ctx = cas::CasContext {
                    storage: self.storage.as_ref(),
                    cas: self.cas.as_ref(),
                    app_data_uri: &self.app_data_uri,
                    device_id: &self.device_id,
                    hlc_ts: &hlc_ts,
                };
                let res = cas::ingest_managed(&ctx, &args.page_id, &mime, &bytes)?;
                self.record_att_origin(&res.attachment.id, &args.page_id);
                Ok(res)
            }
        }
    }

    fn stat_attachment_asset(
        &self,
        page_id: &str,
        att_id: &str,
    ) -> Result<AssetHeadPayload, AppError> {
        let origin_allowed = self.has_origin_page(att_id, page_id);
        cas::stat_asset_with_origin(
            self.storage.as_ref(),
            self.cas.as_ref(),
            &self.app_data_uri,
            page_id,
            att_id,
            origin_allowed,
        )
    }

    fn read_attachment_asset(&self, page_id: &str, att_id: &str) -> Result<AssetPayload, AppError> {
        let origin_allowed = self.has_origin_page(att_id, page_id);
        cas::read_asset_with_origin(
            self.storage.as_ref(),
            self.cas.as_ref(),
            &self.app_data_uri,
            page_id,
            att_id,
            origin_allowed,
        )
    }

    fn read_attachment_range(
        &self,
        page_id: &str,
        att_id: &str,
        spec: ByteRangeSpec,
    ) -> Result<AssetRangeOutcome, AppError> {
        let origin_allowed = self.has_origin_page(att_id, page_id);
        cas::read_asset_range_with_origin(
            self.storage.as_ref(),
            self.cas.as_ref(),
            &self.app_data_uri,
            page_id,
            att_id,
            spec,
            origin_allowed,
        )
    }

    fn gc_unreferenced_attachments(&self) -> Result<u64, AppError> {
        let _guard = self.cas_gc_lock.lock().unwrap_or_else(|p| p.into_inner());
        let protected = self.active_origin_att_ids();
        cas::gc_unreferenced_managed(
            self.storage.as_ref(),
            self.cas.as_ref(),
            &self.app_data_uri,
            None,
            Some(&protected),
        )
    }

    fn on_resource_mutated(
        &self,
        kind: omniview_core::ResourceMutationKind,
        old_uri: &ResourceUri,
        target_uri: Option<&ResourceUri>,
        is_dir: bool,
    ) -> Vec<String> {
        let pending = match kind {
            omniview_core::ResourceMutationKind::Renamed
            | omniview_core::ResourceMutationKind::Moved => {
                target_uri.map(|target| PendingNotesUriMutation::Relocate {
                    old_uri: old_uri.as_str().to_string(),
                    target_uri: target.as_str().to_string(),
                    is_dir,
                    hlc_ts: self.next_hlc(),
                    now_ms: now_unix_ms(),
                })
            }
            omniview_core::ResourceMutationKind::Deleted => {
                Some(PendingNotesUriMutation::MarkMissing {
                    old_uri: old_uri.as_str().to_string(),
                    is_dir,
                    hlc_ts: self.next_hlc(),
                    now_ms: now_unix_ms(),
                })
            }
            _ => None,
        };
        let _guard = self
            .uri_mutation_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let mut affected = Vec::new();
        self.drain_pending_uri_mutations_locked(&mut affected);
        if let Some(item) = pending {
            let queue_empty = self
                .pending_uri_mutations
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .is_empty();
            if queue_empty {
                match self.apply_uri_mutation(&item) {
                    Ok(pages) => {
                        for page_id in pages {
                            if !affected.contains(&page_id) {
                                affected.push(page_id);
                            }
                        }
                    }
                    Err(_) => {
                        self.enqueue_uri_mutation(item);
                    }
                }
            } else {
                self.enqueue_uri_mutation(item);
            }
        }
        affected
    }

    fn export_ovnote(&self, args: NotesExportOvnoteArgs) -> Result<NotesExportResult, AppError> {
        let _guard = self.cas_gc_lock.lock().unwrap_or_else(|p| p.into_inner());
        let ctx = export::ExportContext {
            storage: self.storage.as_ref(),
            cas: self.cas.as_ref(),
            app_data_uri: &self.app_data_uri,
            device_id: &self.device_id,
        };
        export::export_ovnote(&ctx, &args)
    }

    fn import_ovnote(&self, args: NotesImportOvnoteArgs) -> Result<NotesImportResult, AppError> {
        let _guard = self.cas_gc_lock.lock().unwrap_or_else(|p| p.into_inner());
        let ctx = export::ExportContext {
            storage: self.storage.as_ref(),
            cas: self.cas.as_ref(),
            app_data_uri: &self.app_data_uri,
            device_id: &self.device_id,
        };
        export::import_ovnote(&ctx, &|| self.next_hlc(), &args)
    }

    fn export_markdown_dir(
        &self,
        args: NotesExportMarkdownArgs,
    ) -> Result<NotesExportResult, AppError> {
        // Serialize folder selection and keep attachments alive until publication completes.
        let _guard = self.cas_gc_lock.lock().unwrap_or_else(|p| p.into_inner());
        let ctx = export::ExportContext {
            storage: self.storage.as_ref(),
            cas: self.cas.as_ref(),
            app_data_uri: &self.app_data_uri,
            device_id: &self.device_id,
        };
        export::export_markdown_dir(&ctx, &args)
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
        cas_dirs: std::collections::HashSet<String>,
        cas_writes: usize,
        fail_uri_mutation: bool,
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
            let mut page_ids = Vec::new();
            for sid in sec_ids {
                if let Some(sec) = st.sections.get_mut(&sid) {
                    sec.1 = Some(hlc.to_string());
                }
                for (p, _, del) in st.pages.values_mut() {
                    if p.section_id == sid && del.is_none() {
                        *del = Some(hlc.to_string());
                        page_ids.push(p.id.clone());
                    }
                }
            }
            Self::tombstone_pages_blocks(&mut st, &page_ids, hlc);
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
            let mut page_ids = Vec::new();
            for (p, _, del) in st.pages.values_mut() {
                if p.section_id == id && del.is_none() {
                    *del = Some(hlc.to_string());
                    page_ids.push(p.id.clone());
                }
            }
            Self::tombstone_pages_blocks(&mut st, &page_ids, hlc);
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
            let mut st = self.0.lock().unwrap();
            if let Some(entry) = st.pages.get_mut(id) {
                entry.2 = Some(hlc.to_string());
            }
            Self::tombstone_pages_blocks(&mut st, &[id.to_string()], hlc);
            Ok(())
        }

        fn restore_page(
            &self,
            id: &str,
            _hlc: &str,
            _now_ms: i64,
        ) -> Result<Vec<(String, String)>, AppError> {
            let mut st = self.0.lock().unwrap();
            let page_del = st
                .pages
                .get_mut(id)
                .and_then(|entry| entry.2.take())
                .ok_or_else(|| AppError::internal("not_found"))?;
            let mut revived = Vec::new();
            let mut inc_atts = Vec::new();
            for (b, del) in st.blocks.values_mut() {
                if b.page_id == id && del.as_deref() == Some(page_del.as_str()) {
                    *del = None;
                    for aid in &b.attachment_ids {
                        revived.push((b.id.clone(), aid.clone()));
                        inc_atts.push(aid.clone());
                    }
                }
            }
            for aid in inc_atts {
                if let Some(att) = st.attachments.get_mut(&aid) {
                    att.ref_count += 1;
                }
            }
            Ok(revived)
        }

        fn set_block_source_missing(
            &self,
            block_id: &str,
            _device_id: &str,
            missing: bool,
            _now_ms: i64,
        ) -> Result<(), AppError> {
            let mut st = self.0.lock().unwrap();
            if let Some((b, _)) = st.blocks.get_mut(block_id) {
                b.source_missing = missing;
            }
            Ok(())
        }

        fn load_page(&self, page_id: &str, _device_id: &str) -> Result<NotePageSnapshot, AppError> {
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
                let existing = st.blocks.get(&b.id).cloned();
                if let Some((old_b, del)) = existing {
                    let new_att = Self::extract_att_id(&b.payload_json);
                    if del.is_some() {
                        if let Some(att_id) = new_att {
                            if let Some(att) = st.attachments.get_mut(&att_id) {
                                att.ref_count += 1;
                            }
                        }
                    } else {
                        let old_att = Self::extract_att_id(&old_b.payload_json);
                        if old_att != new_att {
                            if let Some(att_id) = old_att {
                                if let Some(att) = st.attachments.get_mut(&att_id) {
                                    att.ref_count = (att.ref_count - 1).max(0);
                                }
                            }
                            if let Some(att_id) = new_att {
                                if let Some(att) = st.attachments.get_mut(&att_id) {
                                    att.ref_count += 1;
                                }
                            }
                        }
                    }
                }
                st.blocks.insert(b.id.clone(), (b.clone(), None));
            }
            for id in &patch.delete_block_ids {
                let att_id = st.blocks.get_mut(id).and_then(|(b, del)| {
                    if del.is_none() {
                        *del = Some(hlc_ts.to_string());
                        Self::extract_att_id(&b.payload_json)
                    } else {
                        None
                    }
                });
                if let Some(att_id) = att_id {
                    if let Some(att) = st.attachments.get_mut(&att_id) {
                        att.ref_count = (att.ref_count - 1).max(0);
                    }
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

        fn list_live_managed_attachments(&self) -> Result<Vec<CanvasAttachmentDto>, AppError> {
            let st = self.0.lock().unwrap();
            Ok(st
                .attachments
                .values()
                .filter(|a| a.storage_mode == NotesAttachmentMode::Managed)
                .filter(|a| a.ref_count > 0 || Self::in_trash(&st, &a.id))
                .cloned()
                .collect())
        }

        fn list_orphan_managed_attachments(&self) -> Result<Vec<CanvasAttachmentDto>, AppError> {
            let st = self.0.lock().unwrap();
            Ok(st
                .attachments
                .values()
                .filter(|a| a.storage_mode == NotesAttachmentMode::Managed)
                .filter(|a| a.ref_count <= 0 && !Self::in_trash(&st, &a.id))
                .cloned()
                .collect())
        }

        fn relocate_uris(
            &self,
            _device_id: &str,
            old_uri: &str,
            new_uri: &str,
            is_dir: bool,
            _hlc_ts: &str,
            _now_ms: i64,
        ) -> Result<Vec<String>, AppError> {
            let relocate = |cur: &str| -> Option<String> {
                omniview_core::relocate_uri_str(cur, old_uri, new_uri, is_dir)
            };
            let mut st = self.0.lock().unwrap();
            if st.fail_uri_mutation {
                return Err(AppError::internal("database is locked"));
            }
            let mut pages = std::collections::BTreeSet::new();
            let mut touched_atts = std::collections::BTreeSet::new();
            for att in st.attachments.values_mut() {
                if let Some(ref cur) = att.local_uri {
                    if let Some(next) = relocate(cur) {
                        att.local_uri = Some(next);
                        touched_atts.insert(att.id.clone());
                    }
                }
            }
            for (b, del) in st.blocks.values_mut() {
                if del.is_some() {
                    continue;
                }
                if b.attachment_ids.iter().any(|id| touched_atts.contains(id)) {
                    b.source_missing = false;
                    pages.insert(b.page_id.clone());
                }
                if let Some(ref cur) = b.source_uri {
                    if let Some(next) = relocate(cur) {
                        b.source_uri = Some(next);
                        b.source_missing = false;
                        pages.insert(b.page_id.clone());
                    }
                }
            }
            Ok(pages.into_iter().collect())
        }

        fn mark_uri_missing(
            &self,
            _device_id: &str,
            uri: &str,
            is_dir: bool,
            _hlc_ts: &str,
            _now_ms: i64,
        ) -> Result<Vec<String>, AppError> {
            let mut st = self.0.lock().unwrap();
            if st.fail_uri_mutation {
                return Err(AppError::internal("database is locked"));
            }
            let missing_atts: std::collections::BTreeSet<String> = st
                .attachments
                .values()
                .filter(|a| {
                    a.local_uri
                        .as_deref()
                        .is_some_and(|u| omniview_core::uri_matches_target(u, uri, is_dir))
                })
                .map(|a| a.id.clone())
                .collect();
            let mut pages = std::collections::BTreeSet::new();
            for (b, del) in st.blocks.values_mut() {
                if del.is_some() {
                    continue;
                }
                let hit_ref = b
                    .source_uri
                    .as_deref()
                    .is_some_and(|u| omniview_core::uri_matches_target(u, uri, is_dir));
                let hit_att = b.attachment_ids.iter().any(|id| missing_atts.contains(id));
                if hit_ref || hit_att {
                    b.source_missing = true;
                    pages.insert(b.page_id.clone());
                }
            }
            Ok(pages.into_iter().collect())
        }
    }

    impl NotesCasPort for MemBackend {
        fn create_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<(), AppError> {
            let mut st = self.0.lock().unwrap();
            if st.cas_files.contains_key(uri.as_str()) {
                return Err(AppError::write_conflict(uri.as_str()));
            }
            st.cas_writes += 1;
            st.cas_files
                .insert(uri.as_str().to_string(), bytes.to_vec());
            Ok(())
        }

        fn write_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<(), AppError> {
            let mut st = self.0.lock().unwrap();
            st.cas_writes += 1;
            st.cas_files
                .insert(uri.as_str().to_string(), bytes.to_vec());
            Ok(())
        }

        fn ensure_dir(&self, uri: &ResourceUri) -> Result<(), AppError> {
            self.0
                .lock()
                .unwrap()
                .cas_dirs
                .insert(uri.as_str().to_string());
            Ok(())
        }

        fn exists(&self, uri: &ResourceUri) -> Result<bool, AppError> {
            let st = self.0.lock().unwrap();
            Ok(st.cas_files.contains_key(uri.as_str())
                || st
                    .cas_dirs
                    .contains(&format!("{}/", uri.as_str().trim_end_matches('/'))))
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

        fn delete_file(&self, uri: &ResourceUri) -> Result<(), AppError> {
            self.0.lock().unwrap().cas_files.remove(uri.as_str());
            Ok(())
        }
    }

    impl MemBackend {
        fn extract_att_id(payload_json: &str) -> Option<String> {
            serde_json::from_str::<serde_json::Value>(payload_json)
                .ok()
                .and_then(|v| v.get("attachmentId")?.as_str().map(str::to_string))
                .filter(|s| !s.is_empty())
        }

        fn in_trash(st: &MemState, att_id: &str) -> bool {
            st.blocks.values().any(|(b, del)| {
                del.is_some()
                    && b.attachment_ids.iter().any(|id| id == att_id)
                    && st.pages.get(&b.page_id).is_some_and(|p| p.2 == *del)
            })
        }

        fn tombstone_pages_blocks(st: &mut MemState, page_ids: &[String], hlc: &str) {
            let mut dec = Vec::new();
            for (b, del) in st.blocks.values_mut() {
                if del.is_none() && page_ids.contains(&b.page_id) {
                    *del = Some(hlc.to_string());
                    if let Some(att_id) = Self::extract_att_id(&b.payload_json) {
                        dec.push(att_id);
                    }
                }
            }
            for att_id in dec {
                if let Some(att) = st.attachments.get_mut(&att_id) {
                    att.ref_count = (att.ref_count - 1).max(0);
                }
            }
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
    fn simultaneous_default_page_requests_create_one_page() {
        for _ in 0..50 {
            let (svc, _backend) = make_service();
            let start = std::sync::Barrier::new(4);
            std::thread::scope(|scope| {
                for _ in 0..4 {
                    scope.spawn(|| {
                        start.wait();
                        svc.ensure_default_page(NotesEnsureDefaultPageArgs {
                            default_notebook_title: "NB".into(),
                            default_section_title: "SEC".into(),
                            default_page_title: "PAGE".into(),
                        })
                        .unwrap();
                    });
                }
            });
            let tree = svc.list_tree().unwrap();
            assert_eq!(
                (tree.notebooks.len(), tree.sections.len(), tree.pages.len()),
                (1, 1, 1)
            );
        }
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

        let payload = b"\x00\x00\x00\x18ftypmp42cdef";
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
                assert_eq!(r.bytes, b"\x00\x00\x00\x18");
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
                    attachment_ids: Vec::new(),
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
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
                    attachment_ids: Vec::new(),
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 100,
                },
            ],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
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
                attachment_ids: Vec::new(),
                file_id: None,
                canonical_key: None,
                source_uri: None,
                anchor_json: None,
                source_missing: false,
                fallback_text: None,
                schema_version: 1,
                updated_at: 200,
            }],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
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
        backend.0.lock().unwrap().cas_files.insert(
            src_uri.to_string(),
            b"\x00\x00\x00\x18ftypmp423456".to_vec(),
        );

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

    #[test]
    fn export_ovnote_preserves_unknown_blocks_managed_assets_and_linked_refs() {
        use std::io::Read;
        let (svc, backend) = make_service();
        let page = svc
            .ensure_default_page(NotesEnsureDefaultPageArgs {
                default_notebook_title: "NB".into(),
                default_section_title: "SEC".into(),
                default_page_title: "Research".into(),
            })
            .unwrap();
        let img_bytes = b"\x89PNG\r\n\x1a\nfake-png-body";
        let managed = svc
            .ingest_managed_attachment(&page.page.id, "image/png", img_bytes)
            .unwrap();
        let linked = svc
            .register_linked_attachment(NotesRegisterLinkedAttachmentArgs {
                page_id: page.page.id.clone(),
                uri: "file:///D:/videos/big.mp4".into(),
                mime: "video/mp4".into(),
                size_bytes: 200 * 1024 * 1024,
            })
            .unwrap();
        let unknown_payload = r#"{"nodes":[{"id":"n1","label":"root"}],"extra":42}"#;
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.page.id.clone(),
            viewport: Some(CanvasViewport {
                x: 10.0,
                y: 20.0,
                zoom: 1.25,
            }),
            upsert_blocks: vec![
                CanvasBlockDto {
                    id: "blk-img".into(),
                    page_id: page.page.id.clone(),
                    block_type: "image".into(),
                    x: 0.0,
                    y: 0.0,
                    w: 320.0,
                    h: 240.0,
                    z_index: 1,
                    payload_json: serde_json::json!({
                        "attachmentId": managed.attachment.id,
                        "caption": "Diagram"
                    })
                    .to_string(),
                    attachment_ids: vec![managed.attachment.id.clone()],
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 1,
                },
                CanvasBlockDto {
                    id: "blk-vid".into(),
                    page_id: page.page.id.clone(),
                    block_type: "video".into(),
                    x: 0.0,
                    y: 300.0,
                    w: 400.0,
                    h: 240.0,
                    z_index: 2,
                    payload_json: serde_json::json!({
                        "attachmentId": linked.attachment.id,
                        "title": "Big Demo"
                    })
                    .to_string(),
                    attachment_ids: vec![linked.attachment.id.clone()],
                    file_id: None,
                    canonical_key: None,
                    source_uri: Some("file:///D:/videos/big.mp4".into()),
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 2,
                },
                CanvasBlockDto {
                    id: "blk-unk".into(),
                    page_id: page.page.id.clone(),
                    block_type: "future.mindmap".into(),
                    x: 400.0,
                    y: 0.0,
                    w: 240.0,
                    h: 160.0,
                    z_index: 3,
                    payload_json: unknown_payload.to_string(),
                    attachment_ids: Vec::new(),
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: Some("Mindmap fallback".into()),
                    schema_version: 7,
                    updated_at: 3,
                },
            ],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        let out_uri = "file:///D:/exports/research.ovnote";
        let res = svc
            .export_ovnote(NotesExportOvnoteArgs {
                scope: omniview_core::NotesExportScope::Page,
                target_id: page.page.id.clone(),
                output_uri: out_uri.into(),
            })
            .unwrap();
        assert_eq!(res.pages_exported, 1);
        assert_eq!(res.blocks_exported, 3);
        assert_eq!(res.managed_assets_exported, 1);
        assert_eq!(res.linked_assets_referenced, 1);

        let zip_bytes = backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .get(out_uri)
            .unwrap()
            .clone();
        let mut archive = zip::ZipArchive::new(std::io::Cursor::new(zip_bytes)).unwrap();
        let mut manifest_str = String::new();
        archive
            .by_name("manifest.json")
            .unwrap()
            .read_to_string(&mut manifest_str)
            .unwrap();
        let manifest: export::OvnoteManifest = serde_json::from_str(&manifest_str).unwrap();
        assert_eq!(manifest.format, export::OVNOTE_FORMAT);
        assert_eq!(manifest.attachments.len(), 2);

        let managed_entry = manifest
            .attachments
            .iter()
            .find(|a| a.id == managed.attachment.id)
            .unwrap();
        let mut asset_bytes = Vec::new();
        archive
            .by_name(managed_entry.archive_path.as_deref().unwrap())
            .unwrap()
            .read_to_end(&mut asset_bytes)
            .unwrap();
        assert_eq!(
            blake3::hash(&asset_bytes).to_hex().as_str(),
            managed.attachment.blake3_hash
        );

        let linked_entry = manifest
            .attachments
            .iter()
            .find(|a| a.id == linked.attachment.id)
            .unwrap();
        assert!(linked_entry.archive_path.is_none());
        assert_eq!(linked_entry.local_uri, None);
        assert!(!manifest_str.contains("D:/videos"));

        let mut page_json = String::new();
        archive
            .by_name(&manifest.pages[0].path)
            .unwrap()
            .read_to_string(&mut page_json)
            .unwrap();
        assert!(!page_json.contains("D:/videos"));
        let loaded: NotePageSnapshot = serde_json::from_str(&page_json).unwrap();
        let unk = loaded.blocks.iter().find(|b| b.id == "blk-unk").unwrap();
        assert_eq!(unk.block_type, "future.mindmap");
        assert_eq!(unk.schema_version, 7);
        assert_eq!(unk.payload_json, unknown_payload);
        assert_eq!(unk.fallback_text.as_deref(), Some("Mindmap fallback"));
    }

    #[test]
    fn markdown_export_preserves_literal_names_and_retries_publication_conflicts() {
        let (svc, backend) = make_service();
        let page = svc
            .ensure_default_page(NotesEnsureDefaultPageArgs {
                default_notebook_title: "NB#".into(),
                default_section_title: "SEC".into(),
                default_page_title: "Plan#one".into(),
            })
            .unwrap();
        for title in ["Plan#two", "Plan%20x", "plan%20X", "Taken"] {
            svc.create_page(NotesCreatePageArgs {
                section_id: page.page.section_id.clone(),
                title: title.into(),
            })
            .unwrap();
        }
        let root = "file:///D:/exports/NB%23/";
        backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .insert(format!("{root}Taken.md"), b"original".to_vec());
        let notebook = svc.list_tree().unwrap().notebooks[0].id.clone();
        let export = || {
            svc.export_markdown_dir(NotesExportMarkdownArgs {
                scope: omniview_core::NotesExportScope::Notebook,
                target_id: notebook.clone(),
                output_dir_uri: "file:///D:/exports/".into(),
            })
            .unwrap()
        };
        let first = export();
        assert_eq!(first.pages_exported, 5);
        assert_eq!(first.output_uri, root);
        assert_ne!(export().output_uri, root);
        let st = backend.0.lock().unwrap();
        for name in ["Plan%23one.md", "Plan%23two.md", "Taken-2.md"] {
            assert!(st.cas_files.contains_key(&format!("{root}{name}")));
        }
        assert_eq!(st.cas_files[&format!("{root}Taken.md")], b"original");
        let paths: Vec<_> = st
            .cas_files
            .keys()
            .filter(|k| k.starts_with(root))
            .map(|k| k.to_lowercase())
            .collect();
        assert_eq!(paths.len(), 6);
        assert!(paths.contains(&format!("{root}plan%2520x-2.md").to_lowercase()));
    }

    #[test]
    fn export_markdown_dir_renders_all_blocks_timestamps_edges_and_sanitizes_titles() {
        assert_eq!(export::sanitize_export_name("CON"), "CON_");
        assert_eq!(export::sanitize_export_name("a/b:c*?"), "a_b_c_");
        assert_eq!(export::sanitize_export_name("..."), "note");

        let (svc, backend) = make_service();
        let page = svc
            .ensure_default_page(NotesEnsureDefaultPageArgs {
                default_notebook_title: "NB".into(),
                default_section_title: "SEC".into(),
                default_page_title: "a/b:c*?".into(),
            })
            .unwrap();
        let audio = svc
            .ingest_managed_attachment(&page.page.id, "audio/mpeg", b"ID3fake-mp3")
            .unwrap();

        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.page.id.clone(),
            viewport: None,
            upsert_blocks: vec![
                CanvasBlockDto {
                    id: "b1".into(),
                    page_id: page.page.id.clone(),
                    block_type: "text".into(),
                    x: 0.0,
                    y: 0.0,
                    w: 200.0,
                    h: 100.0,
                    z_index: 1,
                    payload_json: serde_json::json!({"doc": {"type": "doc", "content": [{"type": "paragraph", "content": [
                        {"type": "text", "text": "Hello "},
                        {"type": "text", "text": "World", "marks": [{"type": "bold"}]}
                    ]}]}})
                    .to_string(),
                    attachment_ids: Vec::new(),
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 1,
                },
                CanvasBlockDto {
                    id: "b2".into(),
                    page_id: page.page.id.clone(),
                    block_type: "audio".into(),
                    x: 0.0,
                    y: 120.0,
                    w: 280.0,
                    h: 120.0,
                    z_index: 2,
                    payload_json: serde_json::json!({
                        "attachmentId": audio.attachment.id,
                        "title": "Interview",
                        "timestamps": [
                            { "timeSec": 125.0, "label": "Key point" },
                            { "id": "t2", "timeMs": 65000, "text": "Quote" }
                        ]
                    })
                    .to_string(),
                    attachment_ids: vec![audio.attachment.id.clone()],
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 2,
                },
                CanvasBlockDto {
                    id: "b3".into(),
                    page_id: page.page.id.clone(),
                    block_type: "future.flow".into(),
                    x: 0.0,
                    y: 260.0,
                    w: 240.0,
                    h: 120.0,
                    z_index: 3,
                    payload_json: r#"{"steps":[1,2]}"#.to_string(),
                    attachment_ids: Vec::new(),
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: Some("Flow fallback".into()),
                    schema_version: 3,
                    updated_at: 3,
                },
            ],
            delete_block_ids: vec![],
            upsert_edges: vec![CanvasEdgeDto {
                id: "e1".into(),
                page_id: page.page.id.clone(),
                from_block_id: "b1".into(),
                to_block_id: "b2".into(),
                from_port: "right".into(),
                to_port: "left".into(),
                style_json: "{}".into(),
                label: Some("mentions".into()),
                updated_at: 1,
            }],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        let res = svc
            .export_markdown_dir(NotesExportMarkdownArgs {
                scope: omniview_core::NotesExportScope::Page,
                target_id: page.page.id.clone(),
                output_dir_uri: "file:///D:/exports/".into(),
            })
            .unwrap();
        assert_eq!(res.output_uri, "file:///D:/exports/a_b_c_/");
        assert_eq!(res.managed_assets_exported, 1);

        let st = backend.0.lock().unwrap();
        let md_bytes = st
            .cas_files
            .get("file:///D:/exports/a_b_c_/a_b_c_.md")
            .unwrap();
        let md = std::str::from_utf8(md_bytes).unwrap();
        assert!(md.contains("Hello **World**"));
        assert!(md.contains("[02:05] Key point"));
        assert!(md.contains("[01:05] Quote"));
        assert!(md.contains("Flow fallback"));
        assert!(md.contains("future.flow"));
        assert!(md.contains("## Connections"));
        assert!(md.contains("mentions"));
        let asset_key = format!(
            "file:///D:/exports/a_b_c_/assets/{}.mp3",
            audio.attachment.id
        );
        assert!(st.cas_files.contains_key(&asset_key));
    }

    #[test]
    fn export_1000_blocks_stress_roundtrip() {
        let (svc, backend) = make_service();
        let page = svc
            .ensure_default_page(NotesEnsureDefaultPageArgs {
                default_notebook_title: "StressNB".into(),
                default_section_title: "StressSec".into(),
                default_page_title: "StressPage".into(),
            })
            .unwrap();
        let blocks: Vec<CanvasBlockDto> = (0..1000)
            .map(|i| CanvasBlockDto {
                id: format!("blk-{i:04}"),
                page_id: page.page.id.clone(),
                block_type: if i % 10 == 0 { "future.custom" } else { "text" }.into(),
                x: ((i % 25) * 320) as f64,
                y: ((i / 25) * 200) as f64,
                w: 280.0,
                h: 160.0,
                z_index: i as i64,
                payload_json: serde_json::json!({ "text": format!("Block {i}") }).to_string(),
                attachment_ids: Vec::new(),
                file_id: None,
                canonical_key: None,
                source_uri: None,
                anchor_json: None,
                source_missing: false,
                fallback_text: (i % 10 == 0).then(|| format!("Custom {i}")),
                schema_version: 1,
                updated_at: i as i64,
            })
            .collect();
        let edges: Vec<CanvasEdgeDto> = (0..200)
            .map(|i| CanvasEdgeDto {
                id: format!("edg-{i:03}"),
                page_id: page.page.id.clone(),
                from_block_id: format!("blk-{i:04}"),
                to_block_id: format!("blk-{:04}", i + 1),
                from_port: "right".into(),
                to_port: "left".into(),
                style_json: "{}".into(),
                label: None,
                updated_at: i as i64,
            })
            .collect();
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.page.id.clone(),
            viewport: None,
            upsert_blocks: blocks,
            delete_block_ids: vec![],
            upsert_edges: edges,
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        let ov = svc
            .export_ovnote(NotesExportOvnoteArgs {
                scope: omniview_core::NotesExportScope::Page,
                target_id: page.page.id.clone(),
                output_uri: "file:///D:/exports/stress.ovnote".into(),
            })
            .unwrap();
        assert_eq!(ov.blocks_exported, 1000);
        let md = svc
            .export_markdown_dir(NotesExportMarkdownArgs {
                scope: omniview_core::NotesExportScope::Page,
                target_id: page.page.id,
                output_dir_uri: "file:///D:/exports/".into(),
            })
            .unwrap();
        assert_eq!(md.blocks_exported, 1000);
        assert!(backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .contains_key("file:///D:/exports/StressPage/StressPage.md"));
    }

    #[test]
    fn gc_removes_orphan_managed_blob_preserves_shared_and_linked() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/app-data/").unwrap();
        let svc = NotesService::new(
            backend.clone(),
            backend.clone(),
            app_data.clone(),
            "dev-1".to_string(),
            Arc::new(HlcClock::new("dev-1")),
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs { title: "GC".into() })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id,
                title: "S".into(),
            })
            .unwrap();
        let pg1 = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "P1".into(),
            })
            .unwrap();
        let pg2 = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id,
                title: "P2".into(),
            })
            .unwrap();

        let bytes = b"\x89PNG\r\n\x1a\nunique-managed-png";
        let m1 = svc
            .ingest_managed_attachment(&pg1.id, "image/png", bytes)
            .unwrap();
        let m2 = svc
            .ingest_managed_attachment(&pg2.id, "image/png", bytes)
            .unwrap();
        assert_eq!(m1.attachment.id, m2.attachment.id);
        assert_eq!(m2.attachment.ref_count, 2);

        let linked_uri = "file:///D:/videos/huge.mp4";
        backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .insert(linked_uri.to_string(), b"video-data".to_vec());
        let linked = svc
            .register_linked_attachment(NotesRegisterLinkedAttachmentArgs {
                page_id: pg1.id.clone(),
                uri: linked_uri.into(),
                mime: "video/mp4".into(),
                size_bytes: 100 * 1024 * 1024,
            })
            .unwrap();

        // stat_attachment_asset returns metadata even when registered size > 64 MiB.
        let head = svc
            .stat_attachment_asset(&pg1.id, &linked.attachment.id)
            .unwrap();
        assert_eq!(head.mime, "video/mp4");
        assert_eq!(head.total_bytes, 10);

        let cas_uri = cas::cas_object_uri(&app_data, &m1.attachment.blake3_hash, "image/png")
            .unwrap()
            .as_str()
            .to_string();

        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: pg1.id.clone(),
            viewport: None,
            upsert_blocks: vec![
                CanvasBlockDto {
                    id: "b1".into(),
                    page_id: pg1.id.clone(),
                    block_type: "image".into(),
                    x: 0.0,
                    y: 0.0,
                    w: 100.0,
                    h: 100.0,
                    z_index: 1,
                    payload_json: format!(r#"{{"attachmentId":"{}"}}"#, m1.attachment.id),
                    attachment_ids: vec![m1.attachment.id.clone()],
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 1,
                },
                CanvasBlockDto {
                    id: "bv".into(),
                    page_id: pg1.id.clone(),
                    block_type: "video".into(),
                    x: 120.0,
                    y: 0.0,
                    w: 100.0,
                    h: 100.0,
                    z_index: 2,
                    payload_json: format!(r#"{{"attachmentId":"{}"}}"#, linked.attachment.id),
                    attachment_ids: vec![linked.attachment.id.clone()],
                    file_id: None,
                    canonical_key: None,
                    source_uri: Some(linked_uri.into()),
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 1,
                },
            ],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: pg2.id.clone(),
            viewport: None,
            upsert_blocks: vec![CanvasBlockDto {
                id: "b2".into(),
                page_id: pg2.id.clone(),
                block_type: "image".into(),
                x: 0.0,
                y: 0.0,
                w: 100.0,
                h: 100.0,
                z_index: 1,
                payload_json: format!(r#"{{"attachmentId":"{}"}}"#, m2.attachment.id),
                attachment_ids: vec![m2.attachment.id.clone()],
                file_id: None,
                canonical_key: None,
                source_uri: None,
                anchor_json: None,
                source_missing: false,
                fallback_text: None,
                schema_version: 1,
                updated_at: 2,
            }],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        // Deleting pg1 decrements ref_count 2 -> 1; CAS blob MUST remain and linked file untouched.
        svc.delete_page(NotesDeletePageArgs { page_id: pg1.id })
            .unwrap();
        assert!(backend.0.lock().unwrap().cas_files.contains_key(&cas_uri));
        assert!(backend.0.lock().unwrap().cas_files.contains_key(linked_uri));

        // With pg2 gone too, both pages sit in the trash and can come back: even a full
        // sweep keeps the blob.
        svc.delete_page(NotesDeletePageArgs {
            page_id: pg2.id.clone(),
        })
        .unwrap();
        assert_eq!(svc.gc_unreferenced_attachments().unwrap(), 0);
        assert!(backend.0.lock().unwrap().cas_files.contains_key(&cas_uri));
        svc.restore_page(NotesRestorePageArgs {
            page_id: pg2.id.clone(),
        })
        .unwrap();
        let restored = svc
            .load_page(NotesLoadPageArgs {
                page_id: pg2.id.clone(),
            })
            .unwrap();
        assert!(!restored.blocks[0].source_missing);
        assert!(svc
            .read_attachment_asset(&pg2.id, &m2.attachment.id)
            .is_ok());
        assert!(backend.0.lock().unwrap().cas_files.contains_key(linked_uri));
    }

    #[test]
    fn append_doc_ref_and_image_bytes_create_clean_envelope_blocks() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let svc = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            app_data,
            "dev-1".to_string(),
            Arc::new(HlcClock::new("dev-1".to_string())),
        );

        let ref_res = svc
            .append_doc_ref(NotesAppendDocRefArgs {
                page_id: None,
                default_notebook_title: "Notes".into(),
                default_section_title: "General".into(),
                default_page_title: "Page 1".into(),
                title: "guide.md".into(),
                source_uri: "file:///D:/docs/guide.md".into(),
                viewer_kind: Some("text".into()),
                excerpt: "Key sentence".into(),
                line_hint: Some(42),
                file_id: Some("f-1".into()),
                canonical_key: Some("blake3:feed".into()),
                anchor: Some(omniview_core::AnchorCoordinate::TextByteRange {
                    start_byte: 10,
                    end_byte: 22,
                    line_hint: Some(41),
                }),
            })
            .unwrap();
        assert_eq!(ref_res.block.schema_version, 2);
        assert_eq!(
            ref_res.block.anchor_json.as_deref(),
            Some(r#"{"kind":"text_byte_range","start_byte":10,"end_byte":22,"line_hint":41}"#)
        );
        assert_eq!(ref_res.block.block_type, "doc_ref");
        assert_eq!(
            ref_res.block.source_uri.as_deref(),
            Some("file:///D:/docs/guide.md")
        );
        assert_eq!(ref_res.block.file_id.as_deref(), Some("f-1"));
        assert_eq!(ref_res.block.canonical_key.as_deref(), Some("blake3:feed"));
        assert!(!ref_res.block.payload_json.contains("sourceUri"));

        let img_res = svc
            .append_image_bytes(
                Some(&ref_res.page_id),
                NotesEnsureDefaultPageArgs {
                    default_notebook_title: "Notes".into(),
                    default_section_title: "General".into(),
                    default_page_title: "Page 1".into(),
                },
                "image/png",
                b"\x89PNG\r\n\x1a\nfake",
                Some("Cap"),
            )
            .unwrap();
        assert_eq!(img_res.page_id, ref_res.page_id);
        assert_eq!(img_res.block.block_type, "image");
        assert_eq!(img_res.block.attachment_ids.len(), 1);
        assert!(img_res.block.y > ref_res.block.y);

        // Smart placement keeps new excerpts inside a scrolled viewport or clear beside tall media.
        let (vp_x, vp_y, _) = next_slot_position(
            &[ref_res.block.clone(), img_res.block.clone()],
            &CanvasViewport {
                x: -1200.0,
                y: -900.0,
                zoom: 1.0,
            },
            300.0,
            156.0,
        );
        assert!(vp_x >= 1200.0 && vp_y >= 900.0);
        let tall_block = CanvasBlockDto {
            id: "tall-img".into(),
            page_id: ref_res.page_id.clone(),
            block_type: "image".into(),
            x: 80.0,
            y: 80.0,
            w: 280.0,
            h: 4000.0,
            z_index: 1,
            payload_json: "{}".into(),
            attachment_ids: vec![],
            file_id: None,
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 1,
            updated_at: 1,
        };
        let (beside_x, beside_y, _) = next_slot_position(
            &[tall_block],
            &CanvasViewport {
                x: 0.0,
                y: 0.0,
                zoom: 1.0,
            },
            300.0,
            156.0,
        );
        assert!(beside_x > 360.0 && beside_y < 900.0);

        // A preview picture on the excerpt card does not stand in for a deleted source, while a
        // picture the page owns does.
        for block in [ref_res.block, img_res.block.clone()] {
            svc.save_page_patch(NotesSavePagePatchArgs {
                page_id: ref_res.page_id.clone(),
                viewport: None,
                upsert_blocks: vec![CanvasBlockDto {
                    attachment_ids: img_res.block.attachment_ids.clone(),
                    source_missing: true,
                    ..block
                }],
                delete_block_ids: vec![],
                upsert_edges: vec![],
                delete_edge_ids: vec![],
                expected_deletes: None,
                source_view_id: None,
            })
            .unwrap();
        }
        let page = svc
            .load_page(NotesLoadPageArgs {
                page_id: ref_res.page_id,
            })
            .unwrap();
        for block in page.blocks {
            assert_eq!(block.source_missing, block.block_type == "doc_ref");
        }
    }

    #[test]
    fn gc_preserves_blob_when_mime_alias_shares_same_extension() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/app").unwrap();
        let svc = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            app_data.clone(),
            "dev-1".to_string(),
            Arc::new(HlcClock::new("dev-1".to_string())),
        );
        let bytes = b"fake-webm-media-payload";
        let hash = blake3::hash(bytes).to_hex().to_string();
        let shared_uri = cas::cas_object_uri(&app_data, &hash, "audio/webm").unwrap();
        assert_eq!(
            shared_uri,
            cas::cas_object_uri(&app_data, &hash, "video/webm").unwrap()
        );
        backend.write_atomic(&shared_uri, bytes).unwrap();
        backend
            .insert_attachment(
                &omniview_core::CanvasAttachmentDto {
                    id: "att-audio-dead".to_string(),
                    blake3_hash: hash.clone(),
                    mime: "audio/webm".to_string(),
                    size_bytes: bytes.len() as i64,
                    storage_mode: NotesAttachmentMode::Managed,
                    local_uri: None,
                    ref_count: 0,
                },
                "dev-1",
                "0001:0:dev-1",
                1,
            )
            .unwrap();
        backend
            .insert_attachment(
                &omniview_core::CanvasAttachmentDto {
                    id: "att-video-live".to_string(),
                    blake3_hash: hash,
                    mime: "video/webm".to_string(),
                    size_bytes: bytes.len() as i64,
                    storage_mode: NotesAttachmentMode::Managed,
                    local_uri: None,
                    ref_count: 1,
                },
                "dev-1",
                "0002:0:dev-1",
                2,
            )
            .unwrap();

        let removed = svc.gc_unreferenced_attachments().unwrap();
        assert_eq!(removed, 0);
        assert!(backend.exists(&shared_uri).unwrap());
    }

    #[test]
    fn deleting_page_b_does_not_gc_recently_deleted_block_blob_on_page_a() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/app").unwrap();
        let svc = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            app_data.clone(),
            "dev-1".to_string(),
            Arc::new(HlcClock::new("dev-1".to_string())),
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs { title: "NB".into() })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id,
                title: "Sec".into(),
            })
            .unwrap();
        let page_a = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "A".into(),
            })
            .unwrap();
        let page_b = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id,
                title: "B".into(),
            })
            .unwrap();

        let img_a = svc
            .ingest_managed_attachment(&page_a.id, "image/png", b"\x89PNG\r\n\x1a\npage-a-unique")
            .unwrap();
        let uri_a = cas::cas_object_uri(
            &app_data,
            &img_a.attachment.blake3_hash,
            &img_a.attachment.mime,
        )
        .unwrap();
        let blk_a = CanvasBlockDto {
            id: "blk-a".into(),
            page_id: page_a.id.clone(),
            block_type: "image".into(),
            x: 0.0,
            y: 0.0,
            w: 100.0,
            h: 100.0,
            z_index: 1,
            payload_json: format!(r#"{{"attachmentId":"{}"}}"#, img_a.attachment.id),
            attachment_ids: vec![img_a.attachment.id.clone()],
            file_id: None,
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 1,
            updated_at: 1,
        };
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page_a.id.clone(),
            viewport: None,
            upsert_blocks: vec![blk_a],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();
        // Delete block on Page A (undoable: blob must still exist on disk).
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page_a.id.clone(),
            viewport: None,
            upsert_blocks: vec![],
            delete_block_ids: vec!["blk-a".into()],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        // Deleting unrelated Page B must NOT wipe Page A's undoable blob.
        svc.delete_page(NotesDeletePageArgs { page_id: page_b.id })
            .unwrap();
        assert!(backend.exists(&uri_a).unwrap());
    }

    #[test]
    fn rejects_mime_mismatch_and_unsafe_svg_and_blocks_cross_page_idor() {
        let backend = Arc::new(MemBackend::default());
        let svc = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            ResourceUri::parse("file:///D:/appdata").unwrap(),
            "dev-sec".to_string(),
            Arc::new(HlcClock::new("dev-sec")),
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs {
                title: "Sec".into(),
            })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id,
                title: "Main".into(),
            })
            .unwrap();
        let page_a = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "A".into(),
            })
            .unwrap();
        let page_b = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id,
                title: "B".into(),
            })
            .unwrap();

        // 1. Magic-byte MIME mismatch rejected.
        assert!(svc
            .ingest_managed_attachment(&page_a.id, "image/png", b"not-a-real-png")
            .is_err());

        // 2. Unsafe SVG rejected; benign SVG accepted.
        assert!(svc
            .ingest_managed_attachment(
                &page_a.id,
                "image/svg+xml",
                br#"<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>"#,
            )
            .is_err());
        assert!(svc
            .ingest_managed_attachment(
                &page_a.id,
                "image/svg+xml",
                br#"<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>"#,
            )
            .is_err());
        let svg_ok = svc
            .ingest_managed_attachment(
                &page_a.id,
                "image/svg+xml",
                br#"<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4"/></svg>"#,
            )
            .unwrap();

        // 3. Pre-save access works for originating page_a, rejected for unrelated page_b.
        assert!(svc
            .read_attachment_asset(&page_a.id, &svg_ok.attachment.id)
            .is_ok());
        // Simulate real DB ownership check (MemBackend's default returns true; test cas directly).
        struct StrictOwnership<'a>(&'a MemBackend, &'a str, &'a str);
        impl NotesStoragePort for StrictOwnership<'_> {
            fn list_tree(&self) -> Result<NotesTreeSnapshot, AppError> {
                self.0.list_tree()
            }
            fn page_exists(&self, p: &str) -> Result<bool, AppError> {
                self.0.page_exists(p)
            }
            fn page_references_attachment(&self, p: &str, a: &str) -> Result<bool, AppError> {
                Ok(p == self.1 && a == self.2)
            }
            fn create_notebook(
                &self,
                id: &str,
                t: &str,
                d: &str,
                h: &str,
                n: i64,
            ) -> Result<NotebookSummary, AppError> {
                self.0.create_notebook(id, t, d, h, n)
            }
            fn rename_notebook(
                &self,
                id: &str,
                t: &str,
                h: &str,
                n: i64,
            ) -> Result<NotebookSummary, AppError> {
                self.0.rename_notebook(id, t, h, n)
            }
            fn soft_delete_notebook(&self, id: &str, h: &str, n: i64) -> Result<(), AppError> {
                self.0.soft_delete_notebook(id, h, n)
            }
            fn create_section(
                &self,
                id: &str,
                nb: &str,
                t: &str,
                d: &str,
                h: &str,
                n: i64,
            ) -> Result<NoteSectionSummary, AppError> {
                self.0.create_section(id, nb, t, d, h, n)
            }
            fn rename_section(
                &self,
                id: &str,
                t: &str,
                h: &str,
                n: i64,
            ) -> Result<NoteSectionSummary, AppError> {
                self.0.rename_section(id, t, h, n)
            }
            fn soft_delete_section(&self, id: &str, h: &str, n: i64) -> Result<(), AppError> {
                self.0.soft_delete_section(id, h, n)
            }
            fn create_page(
                &self,
                id: &str,
                s: &str,
                t: &str,
                d: &str,
                h: &str,
                n: i64,
            ) -> Result<NotePageSummary, AppError> {
                self.0.create_page(id, s, t, d, h, n)
            }
            fn rename_page(
                &self,
                id: &str,
                t: &str,
                h: &str,
                n: i64,
            ) -> Result<NotePageSummary, AppError> {
                self.0.rename_page(id, t, h, n)
            }
            fn soft_delete_page(&self, id: &str, h: &str, n: i64) -> Result<(), AppError> {
                self.0.soft_delete_page(id, h, n)
            }
            fn load_page(&self, p: &str, d: &str) -> Result<NotePageSnapshot, AppError> {
                self.0.load_page(p, d)
            }
            fn apply_page_patch(
                &self,
                p: &NotesSavePagePatchArgs,
                d: &str,
                h: &str,
                n: i64,
            ) -> Result<(), AppError> {
                self.0.apply_page_patch(p, d, h, n)
            }
            fn get_attachment(&self, a: &str) -> Result<Option<CanvasAttachmentDto>, AppError> {
                self.0.get_attachment(a)
            }
            fn find_attachment_by_hash(
                &self,
                h: &str,
                m: NotesAttachmentMode,
            ) -> Result<Option<CanvasAttachmentDto>, AppError> {
                self.0.find_attachment_by_hash(h, m)
            }
            fn insert_attachment(
                &self,
                a: &CanvasAttachmentDto,
                d: &str,
                h: &str,
                n: i64,
            ) -> Result<(), AppError> {
                self.0.insert_attachment(a, d, h, n)
            }
            fn increment_attachment_ref(&self, a: &str, h: &str) -> Result<i64, AppError> {
                self.0.increment_attachment_ref(a, h)
            }
            fn list_orphan_managed_attachments(
                &self,
            ) -> Result<Vec<CanvasAttachmentDto>, AppError> {
                self.0.list_orphan_managed_attachments()
            }
            fn relocate_uris(
                &self,
                d: &str,
                o: &str,
                n: &str,
                is_dir: bool,
                h: &str,
                now: i64,
            ) -> Result<Vec<String>, AppError> {
                self.0.relocate_uris(d, o, n, is_dir, h, now)
            }
            fn mark_uri_missing(
                &self,
                d: &str,
                u: &str,
                is_dir: bool,
                h: &str,
                now: i64,
            ) -> Result<Vec<String>, AppError> {
                self.0.mark_uri_missing(d, u, is_dir, h, now)
            }
        }
        let strict = StrictOwnership(&backend, &page_a.id, &svg_ok.attachment.id);
        let root_uri = ResourceUri::parse("file:///D:/appdata").unwrap();
        assert!(cas::read_asset(
            &strict,
            backend.as_ref(),
            &root_uri,
            &page_a.id,
            &svg_ok.attachment.id
        )
        .is_ok());
        assert!(cas::read_asset(
            &strict,
            backend.as_ref(),
            &root_uri,
            &page_b.id,
            &svg_ok.attachment.id
        )
        .is_err());
    }

    #[test]
    fn export_and_import_ovnote_round_trips_blocks_edges_assets_and_unknown_blocks() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/appdata").unwrap();
        let svc = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            app_data.clone(),
            "dev-rt".to_string(),
            Arc::new(HlcClock::new("dev-rt")),
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs {
                title: "RoundTrip NB".into(),
            })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id.clone(),
                title: "Sec 1".into(),
            })
            .unwrap();
        let page = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id,
                title: "Page Alpha".into(),
            })
            .unwrap();
        let img = svc
            .ingest_managed_attachment(&page.id, "image/png", b"\x89PNG\r\n\x1a\nroundtrip-png")
            .unwrap();
        let b1 = CanvasBlockDto {
            id: "b1".into(),
            page_id: page.id.clone(),
            block_type: "image".into(),
            x: 10.0,
            y: 20.0,
            w: 200.0,
            h: 150.0,
            z_index: 1,
            payload_json: serde_json::json!({
                "attachmentId": img.attachment.id,
                "caption": "pic"
            })
            .to_string(),
            attachment_ids: vec![img.attachment.id.clone()],
            file_id: None,
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 1,
            updated_at: 1,
        };
        let b2 = CanvasBlockDto {
            id: "b2".into(),
            page_id: page.id.clone(),
            block_type: "future.widget".into(),
            x: 300.0,
            y: 20.0,
            w: 180.0,
            h: 100.0,
            z_index: 2,
            payload_json: r#"{"custom":[1,2,3]}"#.into(),
            attachment_ids: vec![],
            file_id: None,
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: Some("Widget fallback".into()),
            schema_version: 4,
            updated_at: 2,
        };
        // Cards from an older build: a line counted from one, and addresses in three places.
        let source_card = |id: &str, block_type: &str, payload: serde_json::Value| CanvasBlockDto {
            id: id.into(),
            block_type: block_type.into(),
            payload_json: payload.to_string(),
            source_uri: Some("file:///D:/private/new%20name.txt".into()),
            schema_version: 1,
            fallback_text: None,
            ..b2.clone()
        };
        let quote = CanvasBlockDto {
            anchor_json: Some(
                r#"{"kind":"text_byte_range","start_byte":3,"end_byte":9,"line_hint":2}"#.into(),
            ),
            canonical_key: Some("blake3:feed".into()),
            ..source_card(
                "b3",
                "doc_ref",
                serde_json::json!({ "title": "old.txt", "excerpt": "quoted" }),
            )
        };
        let file = source_card(
            "b4",
            "file",
            serde_json::json!({ "title": "old.txt", "uri": "file:///D:/private/old.txt", "sizeBytes": 7 }),
        );
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.id.clone(),
            viewport: Some(CanvasViewport {
                x: 5.0,
                y: 10.0,
                zoom: 1.25,
            }),
            upsert_blocks: vec![b1, b2, quote, file],
            delete_block_ids: vec![],
            upsert_edges: vec![CanvasEdgeDto {
                id: "e1".into(),
                page_id: page.id.clone(),
                from_block_id: "b1".into(),
                to_block_id: "b2".into(),
                from_port: "right".into(),
                to_port: "left".into(),
                style_json: "{}".into(),
                label: Some("links".into()),
                updated_at: 3,
            }],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        let archive_uri = "file:///D:/exports/roundtrip.ovnote";
        let exp = svc
            .export_ovnote(NotesExportOvnoteArgs {
                scope: omniview_core::NotesExportScope::Notebook,
                target_id: nb.id.clone(),
                output_uri: archive_uri.into(),
            })
            .unwrap();
        assert_eq!(exp.pages_exported, 1);
        assert_eq!(exp.managed_assets_exported, 1);

        let md_dir = "file:///D:/exports/md/";
        svc.export_markdown_dir(NotesExportMarkdownArgs {
            scope: omniview_core::NotesExportScope::Notebook,
            target_id: nb.id.clone(),
            output_dir_uri: md_dir.into(),
        })
        .unwrap();
        let md = backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .iter()
            .find(|(k, _)| k.starts_with(md_dir) && k.ends_with(".md"))
            .map(|(_, v)| String::from_utf8(v.clone()).unwrap())
            .unwrap();
        assert!(!md.contains("private"), "{md}");
        assert!(md.contains("- Source: new name.txt (`"), "{md}");
        assert!(md.contains("\n- new name.txt\n"), "{md}");
        assert!(md.contains("![pic](assets/"), "{md}");

        let imp = svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: archive_uri.into(),
            })
            .unwrap();
        assert_ne!(imp.notebook_id, nb.id);
        assert_eq!(imp.pages_imported, 1);
        assert_eq!(imp.blocks_imported, 4);
        assert_eq!(imp.managed_assets_imported, 1);

        let imported_page_id = imp.first_page_id.expect("first imported page");
        let snap = svc
            .load_page(NotesLoadPageArgs {
                page_id: imported_page_id,
            })
            .unwrap();
        assert_eq!(snap.blocks.len(), 4);
        assert!(!serde_json::to_string(&snap).unwrap().contains("private"));
        for kind in ["doc_ref", "file"] {
            let card = snap.blocks.iter().find(|b| b.block_type == kind).unwrap();
            assert!(card.source_missing, "{kind} has nothing to open");
            assert!(card.payload_json.contains("new name.txt"));
        }
        let quote = snap
            .blocks
            .iter()
            .find(|b| b.block_type == "doc_ref")
            .unwrap();
        assert_eq!(quote.canonical_key.as_deref(), Some("blake3:feed"));
        assert_eq!(quote.schema_version, 2);
        assert!(quote
            .anchor_json
            .as_deref()
            .unwrap()
            .contains(r#""line_hint":1"#));
        assert_eq!(snap.edges.len(), 1);
        assert_eq!(snap.edges[0].label.as_deref(), Some("links"));
        let unknown = snap
            .blocks
            .iter()
            .find(|b| b.block_type == "future.widget")
            .expect("unknown block preserved");
        assert_eq!(unknown.schema_version, 4);
        assert_eq!(unknown.fallback_text.as_deref(), Some("Widget fallback"));
        assert_eq!(unknown.payload_json, r#"{"custom":[1,2,3]}"#);
    }

    #[test]
    fn imported_archives_cannot_name_addresses_to_visit() {
        use std::io::{Cursor, Read, Write};
        const REMOTE: &str = "file://evil.example/share/x.txt";
        let backend = Arc::new(MemBackend::default());
        let svc = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            ResourceUri::parse("file:///D:/appdata").unwrap(),
            "dev-import".to_string(),
            Arc::new(HlcClock::new("dev-import")),
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs { title: "NB".into() })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id.clone(),
                title: "S".into(),
            })
            .unwrap();
        let page = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id,
                title: "P".into(),
            })
            .unwrap();
        let good = "file:///D:/exports/good.ovnote";
        svc.export_ovnote(NotesExportOvnoteArgs {
            scope: omniview_core::NotesExportScope::Notebook,
            target_id: nb.id,
            output_uri: good.into(),
        })
        .unwrap();

        // What a hand-made archive could say, which no export of ours does.
        let block = |id: &str, kind: &str, payload: serde_json::Value, atts: &[&str]| {
            serde_json::json!({
                "id": id, "page_id": page.id, "block_type": kind,
                "x": 0.0, "y": 0.0, "w": 100.0, "h": 100.0, "z_index": 1,
                "payload_json": payload.to_string(), "attachment_ids": atts,
                "file_id": null, "canonical_key": null, "source_uri": REMOTE,
                "anchor_json": null, "source_missing": false, "fallback_text": null,
                "schema_version": 2, "updated_at": 1,
            })
        };
        let blocks = serde_json::json!([
            block(
                "b1",
                "doc_ref",
                serde_json::json!({ "title": "t", "sourceUri": REMOTE }),
                &[]
            ),
            block(
                "b2",
                "file",
                serde_json::json!({ "title": "t", "uri": REMOTE }),
                &[]
            ),
            block(
                "b3",
                "video",
                serde_json::json!({ "attachmentId": "far", "localUri": REMOTE }),
                &["far"]
            ),
            block(
                "b4",
                "future.widget",
                serde_json::json!({ "n": 1 }),
                &["far"]
            ),
        ]);
        let far = serde_json::json!({
            "id": "far", "blake3_hash": "0", "mime": "video/mp4", "size_bytes": 1,
            "storage_mode": NotesAttachmentMode::Linked, "archive_path": null, "local_uri": REMOTE,
        });
        let archive = backend
            .read_full(&ResourceUri::parse(good).unwrap(), 1024 * 1024)
            .unwrap();
        let mut zin = zip::ZipArchive::new(Cursor::new(archive)).unwrap();
        let mut zout = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for idx in 0..zin.len() {
            let mut entry = zin.by_index(idx).unwrap();
            let name = entry.name().to_string();
            let mut data = Vec::new();
            entry.read_to_end(&mut data).unwrap();
            let mut json: serde_json::Value = serde_json::from_slice(&data).unwrap();
            if name == "manifest.json" {
                json["attachments"] = serde_json::json!([far]);
            } else {
                json["blocks"] = blocks.clone();
            }
            zout.start_file(name, zip::write::SimpleFileOptions::default())
                .unwrap();
            zout.write_all(json.to_string().as_bytes()).unwrap();
        }
        let evil = "file:///D:/exports/evil.ovnote";
        backend
            .write_atomic(
                &ResourceUri::parse(evil).unwrap(),
                &zout.finish().unwrap().into_inner(),
            )
            .unwrap();

        let imported = svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: evil.into(),
            })
            .unwrap();
        let snap = svc
            .load_page(NotesLoadPageArgs {
                page_id: imported.first_page_id.unwrap(),
            })
            .unwrap();
        assert_eq!(snap.blocks.len(), 4);
        for card in &snap.blocks {
            assert_eq!(
                svc.source_addresses(card).unwrap(),
                Vec::<String>::new(),
                "{} would be looked up when the page opens",
                card.block_type
            );
            assert!(!serde_json::to_string(card).unwrap().contains("evil"));
            assert!(
                card.source_missing,
                "{} asks to be relinked",
                card.block_type
            );
        }
    }

    #[test]
    fn inline_image_in_text_block_exports_markdown_and_roundtrips_ovnote() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/appdata").unwrap();
        let svc = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            app_data,
            "dev-inline".to_string(),
            Arc::new(HlcClock::new("dev-inline")),
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs {
                title: "Inline NB".into(),
            })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id.clone(),
                title: "Sec".into(),
            })
            .unwrap();
        let page = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "Inline Page".into(),
            })
            .unwrap();
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let att = svc
            .ingest_managed_attachment(&page.id, "image/png", png)
            .unwrap();
        let old_att_id = att.attachment.id.clone();

        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.id.clone(),
            viewport: None,
            upsert_blocks: vec![CanvasBlockDto {
                id: "blk-inline-txt".into(),
                page_id: page.id.clone(),
                block_type: "text".into(),
                x: 20.0,
                y: 20.0,
                w: 360.0,
                h: 120.0,
                z_index: 1,
                payload_json: serde_json::json!({
                    "doc": {"type": "doc", "content": [
                        {"type": "paragraph", "content": [{"type": "text", "text": "Before"}]},
                        {"type": "image", "attrs": {"attachmentId": old_att_id, "alt": "shot"}},
                        {"type": "paragraph", "content": [{"type": "text", "text": "After"}]}
                    ]},
                    "bg": "default"
                })
                .to_string(),
                attachment_ids: vec![old_att_id.clone()],
                file_id: None,
                canonical_key: None,
                source_uri: None,
                anchor_json: None,
                source_missing: false,
                fallback_text: None,
                schema_version: 1,
                updated_at: 1,
            }],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        // The Markdown export points to the exported picture.
        let md_dir = "file:///D:/exports/inline_md/";
        let md_res = svc
            .export_markdown_dir(NotesExportMarkdownArgs {
                scope: omniview_core::NotesExportScope::Page,
                target_id: page.id.clone(),
                output_dir_uri: md_dir.into(),
            })
            .unwrap();
        assert_eq!(md_res.managed_assets_exported, 1);
        let md_bytes = backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .iter()
            .find(|(k, _)| k.starts_with(md_dir) && k.ends_with(".md"))
            .map(|(_, v)| v.clone())
            .expect("markdown file written");
        let md_text = String::from_utf8(md_bytes).unwrap();
        assert!(md_text.contains("Before\n\n![shot](assets/"));

        // An `.ovnote` round trip gives the picture the id it has in the new notebook.
        let ovnote_uri = "file:///D:/exports/inline_rt.ovnote";
        svc.export_ovnote(NotesExportOvnoteArgs {
            scope: omniview_core::NotesExportScope::Notebook,
            target_id: nb.id.clone(),
            output_uri: ovnote_uri.into(),
        })
        .unwrap();
        let imp = svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: ovnote_uri.into(),
            })
            .unwrap();
        let snap = svc
            .load_page(NotesLoadPageArgs {
                page_id: imp.first_page_id.unwrap(),
            })
            .unwrap();
        let imported_txt = &snap.blocks[0];
        assert_eq!(imported_txt.attachment_ids.len(), 1);
        let new_att_id = &imported_txt.attachment_ids[0];
        // Identical managed PNG bytes are deduplicated by BLAKE3 hash inside CAS.
        assert_eq!(new_att_id, &old_att_id);
        assert!(imported_txt
            .payload_json
            .contains(&format!("\"attachmentId\":\"{new_att_id}\"")));

        // Exports say how many attachments they had to leave out, each counted once.
        let mut block = svc
            .load_page(NotesLoadPageArgs {
                page_id: page.id.clone(),
            })
            .unwrap()
            .blocks
            .remove(0);
        block.payload_json = serde_json::json!({
            "doc": {"type": "doc", "content": [
                {"type": "image", "attrs": {"attachmentId": old_att_id}},
                {"type": "image", "attrs": {"attachmentId": old_att_id}},
                {"type": "image", "attrs": {"attachmentId": "nope"}}
            ]},
        })
        .to_string();
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.id.clone(),
            viewport: None,
            upsert_blocks: vec![block],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();
        let export = |name: &str| {
            let archive = svc
                .export_ovnote(NotesExportOvnoteArgs {
                    scope: omniview_core::NotesExportScope::Page,
                    target_id: page.id.clone(),
                    output_uri: format!("file:///D:/exports/{name}.ovnote"),
                })
                .unwrap();
            let folder = svc
                .export_markdown_dir(NotesExportMarkdownArgs {
                    scope: omniview_core::NotesExportScope::Page,
                    target_id: page.id.clone(),
                    output_dir_uri: format!("file:///D:/exports/{name}/"),
                })
                .unwrap();
            [archive, folder].map(|res| (res.managed_assets_exported, res.missing_assets))
        };
        assert_eq!(export("unknown"), [(1, 1); 2]);
        backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .retain(|uri, _| !uri.starts_with("file:///D:/appdata"));
        assert_eq!(export("lost"), [(0, 2); 2]);
    }

    #[test]
    fn corrupt_ovnote_leaves_zero_partial_notebooks_and_markdown_export_strips_ov_wrappers() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/appdata").unwrap();
        let svc = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            app_data.clone(),
            "dev-corner".to_string(),
            Arc::new(HlcClock::new("dev-corner")),
        );

        // 1. Corrupt .ovnote archive leaves 0 notebooks/sections/pages.
        let bad_uri = "file:///D:/exports/bad.ovnote";
        backend
            .write_atomic(&ResourceUri::parse(bad_uri).unwrap(), b"NOT_A_ZIP_AT_ALL")
            .unwrap();
        assert!(svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: bad_uri.into(),
            })
            .is_err());
        let empty_tree = svc.list_tree().unwrap();
        assert!(empty_tree.notebooks.is_empty());
        assert!(empty_tree.sections.is_empty());
        assert!(empty_tree.pages.is_empty());

        // 2. Build a notebook with aligned/colored text (plus fenced code block) & an image,
        //    delete + restore the page so its CAS blob is GC'd, and verify both Markdown and
        //    .ovnote exports succeed, with colors and alignment left out of the Markdown.
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs {
                title: "Clean Export".into(),
            })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id.clone(),
                title: "Sec".into(),
            })
            .unwrap();
        let page = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "Page A".into(),
            })
            .unwrap();
        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR";
        let att = svc
            .ingest_managed_attachment(&page.id, "image/png", png)
            .unwrap();
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.id.clone(),
            viewport: None,
            upsert_blocks: vec![
                CanvasBlockDto {
                    id: "txt-1".into(),
                    page_id: page.id.clone(),
                    block_type: "text".into(),
                    x: 10.0,
                    y: 10.0,
                    w: 300.0,
                    h: 120.0,
                    z_index: 1,
                    payload_json: serde_json::json!({
                        "doc": {"type": "doc", "content": [
                            {"type": "heading", "attrs": {"level": 1, "align": "center"}, "content": [
                                {"type": "text", "text": "Heading", "marks": [{"type": "color", "attrs": {"value": "red"}}]}
                            ]},
                            {"type": "codeBlock", "attrs": {"language": "html"}, "content": [
                                {"type": "text", "text": "<b>KeepInFence</b>"}
                            ]}
                        ]}
                    })
                    .to_string(),
                    attachment_ids: vec![],
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 1,
                },
                CanvasBlockDto {
                    id: "img-1".into(),
                    page_id: page.id.clone(),
                    block_type: "image".into(),
                    x: 10.0,
                    y: 160.0,
                    w: 200.0,
                    h: 160.0,
                    z_index: 2,
                    payload_json: serde_json::json!({
                        "attachmentId": att.attachment.id,
                        "mime": "image/png",
                    })
                    .to_string(),
                    attachment_ids: vec![att.attachment.id.clone()],
                    file_id: None,
                    canonical_key: None,
                    source_uri: None,
                    anchor_json: None,
                    source_missing: false,
                    fallback_text: None,
                    schema_version: 1,
                    updated_at: 2,
                },
            ],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        // Tamper an exported .ovnote's managed asset bytes so BLAKE3 check fails mid-import,
        // and verify zero notebooks are added to `list_tree()`!
        let valid_ovnote_uri = "file:///D:/exports/valid_before_gc.ovnote";
        svc.export_ovnote(NotesExportOvnoteArgs {
            scope: omniview_core::NotesExportScope::Notebook,
            target_id: nb.id.clone(),
            output_uri: valid_ovnote_uri.into(),
        })
        .unwrap();
        let valid_zip_bytes = backend
            .read_full(&ResourceUri::parse(valid_ovnote_uri).unwrap(), 1024 * 1024)
            .unwrap();
        // Build a tampered .ovnote whose manifest has a wrong blake3_hash for the managed asset.
        let tampered_uri = "file:///D:/exports/tampered.ovnote";
        {
            use std::io::{Cursor, Read, Write};
            let mut zin = zip::ZipArchive::new(Cursor::new(valid_zip_bytes)).unwrap();
            let mut out_buf = Cursor::new(Vec::new());
            {
                let mut zout = zip::ZipWriter::new(&mut out_buf);
                let opts = zip::write::SimpleFileOptions::default();
                for idx in 0..zin.len() {
                    let mut entry = zin.by_index(idx).unwrap();
                    let name = entry.name().to_string();
                    let mut data = Vec::new();
                    entry.read_to_end(&mut data).unwrap();
                    if name == "manifest.json" {
                        let s = String::from_utf8(data)
                            .unwrap()
                            .replace(&att.attachment.blake3_hash, &"0".repeat(64));
                        data = s.into_bytes();
                    }
                    zout.start_file(name, opts).unwrap();
                    zout.write_all(&data).unwrap();
                }
                zout.finish().unwrap();
            }
            backend
                .write_atomic(
                    &ResourceUri::parse(tampered_uri).unwrap(),
                    &out_buf.into_inner(),
                )
                .unwrap();
        }
        assert!(svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: tampered_uri.into(),
            })
            .is_err());
        assert_eq!(svc.list_tree().unwrap().notebooks.len(), 1);

        // Delete & restore `page` -> the image survives the trash.
        svc.delete_page(NotesDeletePageArgs {
            page_id: page.id.clone(),
        })
        .unwrap();
        svc.restore_page(NotesRestorePageArgs {
            page_id: page.id.clone(),
        })
        .unwrap();
        let blob = cas::cas_object_uri(&app_data, &att.attachment.blake3_hash, "image/png")
            .unwrap()
            .as_str()
            .to_string();
        assert!(backend.0.lock().unwrap().cas_files.contains_key(&blob));

        // A blob lost by other means: exports must still succeed and say what is missing.
        backend.0.lock().unwrap().cas_files.remove(&blob);

        let md_dir = "file:///D:/exports/after_restore_md/";
        let md_res = svc
            .export_markdown_dir(NotesExportMarkdownArgs {
                scope: omniview_core::NotesExportScope::Notebook,
                target_id: nb.id.clone(),
                output_dir_uri: md_dir.into(),
            })
            .unwrap();
        assert_eq!(md_res.pages_exported, 1);
        assert_eq!(md_res.managed_assets_exported, 0);
        let md_bytes = backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .iter()
            .find(|(k, _)| k.starts_with(md_dir) && k.ends_with(".md"))
            .map(|(_, v)| v.clone())
            .expect("markdown written");
        let md_str = String::from_utf8(md_bytes).unwrap();
        assert!(
            md_str.contains("# Heading\n\n```html\n<b>KeepInFence</b>\n```"),
            "{md_str}"
        );
        assert!(!md_str.contains("center") && !md_str.contains("red"));

        let post_restore_ovnote = "file:///D:/exports/after_restore.ovnote";
        svc.export_ovnote(NotesExportOvnoteArgs {
            scope: omniview_core::NotesExportScope::Notebook,
            target_id: nb.id.clone(),
            output_uri: post_restore_ovnote.into(),
        })
        .unwrap();
        let imp = svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: post_restore_ovnote.into(),
            })
            .unwrap();
        let imp_snap = svc
            .load_page(NotesLoadPageArgs {
                page_id: imp.first_page_id.unwrap(),
            })
            .unwrap();
        let imp_img = imp_snap
            .blocks
            .iter()
            .find(|b| b.block_type == "image")
            .unwrap();
        assert!(imp_img.source_missing);
    }

    #[test]
    fn cas_dedup_pre_save_attachment_survives_other_page_delete_and_gc() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let clock = Arc::new(HlcClock::new("dev-1".to_string()));
        let svc = NotesService::new(
            backend.clone(),
            backend.clone(),
            app_data.clone(),
            "dev-1".to_string(),
            clock,
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs {
                title: "Main".into(),
            })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id.clone(),
                title: "Sec".into(),
            })
            .unwrap();
        let p1 = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "P1".into(),
            })
            .unwrap();
        let p2 = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "P2".into(),
            })
            .unwrap();

        let png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".to_vec();
        let att1 = svc
            .ingest_managed_attachment(&p1.id, "image/png", &png)
            .unwrap();
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: p1.id.clone(),
            viewport: None,
            upsert_blocks: vec![CanvasBlockDto {
                id: "b1".into(),
                page_id: p1.id.clone(),
                block_type: "image".into(),
                x: 0.0,
                y: 0.0,
                w: 100.0,
                h: 100.0,
                z_index: 1,
                payload_json: serde_json::json!({ "attachmentId": att1.attachment.id }).to_string(),
                attachment_ids: vec![att1.attachment.id.clone()],
                file_id: None,
                canonical_key: None,
                source_uri: None,
                anchor_json: None,
                source_missing: false,
                fallback_text: None,
                schema_version: 1,
                updated_at: 1,
            }],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        // Page 2 ingests identical bytes (dedup returns same attachment id) BEFORE saving.
        let att2 = svc
            .ingest_managed_attachment(&p2.id, "image/png", &png)
            .unwrap();
        assert_eq!(att2.attachment.id, att1.attachment.id);

        // Page 1 deletes its block and saves. Page 2's unsaved draft must still read & keep the CAS file.
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: p1.id.clone(),
            viewport: None,
            upsert_blocks: vec![],
            delete_block_ids: vec!["b1".into()],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        assert!(svc
            .read_attachment_asset(&p2.id, &att2.attachment.id)
            .is_ok());
        assert_eq!(svc.gc_unreferenced_attachments().unwrap(), 0);
        let blob = cas::cas_object_uri(&app_data, &att1.attachment.blake3_hash, "image/png")
            .unwrap()
            .as_str()
            .to_string();
        assert!(backend.0.lock().unwrap().cas_files.contains_key(&blob));
    }

    #[test]
    fn import_ovnote_accepts_dir_entries_validates_fields_and_skips_unreferenced_atts() {
        use std::io::{Cursor, Read, Write};
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let clock = Arc::new(HlcClock::new("dev-1".to_string()));
        let svc = NotesService::new(
            backend.clone(),
            backend.clone(),
            app_data.clone(),
            "dev-1".to_string(),
            clock,
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs {
                title: "Src".into(),
            })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id.clone(),
                title: "S".into(),
            })
            .unwrap();
        let page = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "P".into(),
            })
            .unwrap();
        let att = svc
            .ingest_managed_attachment(
                &page.id,
                "image/png",
                b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR",
            )
            .unwrap();
        let src_zip_uri = "file:///D:/exports/src.ovnote";
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.id.clone(),
            viewport: None,
            upsert_blocks: vec![CanvasBlockDto {
                id: "b-img".into(),
                page_id: page.id.clone(),
                block_type: "image".into(),
                x: 0.0,
                y: 0.0,
                w: 80.0,
                h: 80.0,
                z_index: 1,
                payload_json: serde_json::json!({ "attachmentId": att.attachment.id }).to_string(),
                attachment_ids: vec![att.attachment.id.clone()],
                file_id: None,
                canonical_key: None,
                source_uri: None,
                anchor_json: None,
                source_missing: false,
                fallback_text: None,
                schema_version: 1,
                updated_at: 1,
            }],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();
        svc.export_ovnote(NotesExportOvnoteArgs {
            scope: omniview_core::NotesExportScope::Notebook,
            target_id: nb.id.clone(),
            output_uri: src_zip_uri.into(),
        })
        .unwrap();
        let base_bytes = backend
            .read_full(&ResourceUri::parse(src_zip_uri).unwrap(), 1024 * 1024)
            .unwrap();

        let rebuild = |mutate: &dyn Fn(&str, Vec<u8>) -> Vec<u8>, add_dirs: bool| {
            let mut zin = zip::ZipArchive::new(Cursor::new(base_bytes.clone())).unwrap();
            let mut out = Cursor::new(Vec::new());
            {
                let mut zout = zip::ZipWriter::new(&mut out);
                let opts = zip::write::SimpleFileOptions::default();
                if add_dirs {
                    zout.add_directory("pages/", opts).unwrap();
                    zout.add_directory("assets/", opts).unwrap();
                }
                for idx in 0..zin.len() {
                    let mut entry = zin.by_index(idx).unwrap();
                    let name = entry.name().to_string();
                    let mut data = Vec::new();
                    entry.read_to_end(&mut data).unwrap();
                    let data = mutate(&name, data);
                    zout.start_file(name, opts).unwrap();
                    zout.write_all(&data).unwrap();
                }
                zout.finish().unwrap();
            }
            out.into_inner()
        };

        // 1. Standard ZIP with directory entries succeeds.
        let dir_zip_uri = "file:///D:/exports/with_dirs.ovnote";
        backend
            .write_atomic(
                &ResourceUri::parse(dir_zip_uri).unwrap(),
                &rebuild(&|_, d| d, true),
            )
            .unwrap();
        let ok = svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: dir_zip_uri.into(),
            })
            .unwrap();
        assert_eq!(ok.pages_imported, 1);
        assert_eq!(ok.managed_assets_imported, 1);

        // 2. Unreferenced manifest attachment is skipped cleanly.
        let unref_zip_uri = "file:///D:/exports/unref_att.ovnote";
        let unref_bytes = rebuild(
            &|name, data| {
                if name.starts_with("pages/") {
                    let mut val: serde_json::Value = serde_json::from_slice(&data).unwrap();
                    val["blocks"] = serde_json::json!([]);
                    serde_json::to_vec(&val).unwrap()
                } else {
                    data
                }
            },
            false,
        );
        backend
            .write_atomic(&ResourceUri::parse(unref_zip_uri).unwrap(), &unref_bytes)
            .unwrap();
        let unref = svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: unref_zip_uri.into(),
            })
            .unwrap();
        assert_eq!(unref.managed_assets_imported, 0);

        // 3. Invalid title (ERASED_TITLE "\u{1}") and zero-width geometry are rejected.
        let bad_title_uri = "file:///D:/exports/bad_title.ovnote";
        let bad_title = rebuild(
            &|name, data| {
                if name == "manifest.json" {
                    let mut val: serde_json::Value = serde_json::from_slice(&data).unwrap();
                    val["tree"]["notebooks"][0]["title"] = serde_json::json!("\u{1}");
                    serde_json::to_vec(&val).unwrap()
                } else {
                    data
                }
            },
            false,
        );
        backend
            .write_atomic(&ResourceUri::parse(bad_title_uri).unwrap(), &bad_title)
            .unwrap();
        assert!(svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: bad_title_uri.into(),
            })
            .is_err());

        let bad_geom_uri = "file:///D:/exports/bad_geom.ovnote";
        let bad_geom = rebuild(
            &|name, data| {
                if name.starts_with("pages/") {
                    let mut val: serde_json::Value = serde_json::from_slice(&data).unwrap();
                    val["blocks"][0]["w"] = serde_json::json!(0.0);
                    serde_json::to_vec(&val).unwrap()
                } else {
                    data
                }
            },
            false,
        );
        backend
            .write_atomic(&ResourceUri::parse(bad_geom_uri).unwrap(), &bad_geom)
            .unwrap();
        assert!(svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: bad_geom_uri.into(),
            })
            .is_err());

        let bad_vp_uri = "file:///D:/exports/bad_vp.ovnote";
        let bad_vp = rebuild(
            &|name, data| {
                if name.starts_with("pages/") {
                    let mut val: serde_json::Value = serde_json::from_slice(&data).unwrap();
                    val["viewport"]["zoom"] = serde_json::json!(99.0);
                    serde_json::to_vec(&val).unwrap()
                } else {
                    data
                }
            },
            false,
        );
        backend
            .write_atomic(&ResourceUri::parse(bad_vp_uri).unwrap(), &bad_vp)
            .unwrap();
        assert!(svc
            .import_ovnote(NotesImportOvnoteArgs {
                input_uri: bad_vp_uri.into(),
            })
            .is_err());
    }

    #[test]
    fn lazy_session_gc_runs_once_on_list_tree_and_protects_live_trashed_and_origin_atts() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/appdata/").unwrap();
        let clock = Arc::new(HlcClock::new("dev-1".to_string()));
        let svc = NotesService::new(
            backend.clone(),
            backend.clone(),
            app_data.clone(),
            "dev-1".to_string(),
            clock,
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs { title: "GC".into() })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id.clone(),
                title: "S".into(),
            })
            .unwrap();
        let live_page = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "Live".into(),
            })
            .unwrap();
        let trashed_page = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id.clone(),
                title: "Trash".into(),
            })
            .unwrap();

        let live_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRlive";
        let trash_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRtrash";
        let orphan_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRorphan";
        let inflight_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDRinflight";

        let live_att = svc
            .ingest_managed_attachment(&live_page.id, "image/png", live_bytes)
            .unwrap();
        let trash_att = svc
            .ingest_managed_attachment(&trashed_page.id, "image/png", trash_bytes)
            .unwrap();
        let orphan_att = svc
            .ingest_managed_attachment(&live_page.id, "image/png", orphan_bytes)
            .unwrap();
        let inflight_att = svc
            .ingest_managed_attachment(&live_page.id, "image/png", inflight_bytes)
            .unwrap();

        // Persist live & trashed attachments on blocks; trash `trashed_page`.
        let img_block = |id: &str, page_id: &str, att_id: &str| CanvasBlockDto {
            id: id.into(),
            page_id: page_id.into(),
            block_type: "image".into(),
            x: 0.0,
            y: 0.0,
            w: 100.0,
            h: 100.0,
            z_index: 1,
            payload_json: serde_json::json!({ "attachmentId": att_id }).to_string(),
            attachment_ids: vec![att_id.into()],
            file_id: None,
            canonical_key: None,
            source_uri: None,
            anchor_json: None,
            source_missing: false,
            fallback_text: None,
            schema_version: 1,
            updated_at: 1,
        };
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: live_page.id.clone(),
            viewport: None,
            upsert_blocks: vec![img_block("b-live", &live_page.id, &live_att.attachment.id)],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: trashed_page.id.clone(),
            viewport: None,
            upsert_blocks: vec![img_block(
                "b-trash",
                &trashed_page.id,
                &trash_att.attachment.id,
            )],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();
        svc.delete_page(NotesDeletePageArgs {
            page_id: trashed_page.id.clone(),
        })
        .unwrap();

        // Mark `orphan_att` as a prior-session orphan (ref_count = 0, not in origin registry),
        // and simulate `inflight_att` having ref_count = 0 while still tracked in `origin_pages_by_att`.
        {
            let mut st = backend.0.lock().unwrap();
            st.attachments
                .get_mut(&orphan_att.attachment.id)
                .unwrap()
                .ref_count = 0;
            st.attachments
                .get_mut(&inflight_att.attachment.id)
                .unwrap()
                .ref_count = 0;
        }
        svc.clear_origin_for_page_atts(
            &live_page.id,
            &BTreeSet::from([orphan_att.attachment.id.clone()]),
        );

        let uri_for = |hash: &str| {
            cas::cas_object_uri(&app_data, hash, "image/png")
                .unwrap()
                .as_str()
                .to_string()
        };
        let live_uri = uri_for(&live_att.attachment.blake3_hash);
        let trash_uri = uri_for(&trash_att.attachment.blake3_hash);
        let orphan_uri = uri_for(&orphan_att.attachment.blake3_hash);
        let inflight_uri = uri_for(&inflight_att.attachment.blake3_hash);

        // First `list_tree()` triggers lazy session GC once.
        let _ = svc.list_tree().unwrap();
        {
            let files = &backend.0.lock().unwrap().cas_files;
            assert!(files.contains_key(&live_uri));
            assert!(files.contains_key(&trash_uri));
            assert!(files.contains_key(&inflight_uri));
            assert!(!files.contains_key(&orphan_uri));
        }

        // Re-creating the orphan blob and calling `list_tree()` again must NOT run session GC a second time.
        backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .insert(orphan_uri.clone(), orphan_bytes.to_vec());
        let _ = svc.list_tree().unwrap();
        assert!(backend
            .0
            .lock()
            .unwrap()
            .cas_files
            .contains_key(&orphan_uri));
    }

    #[test]
    fn failed_uri_mutations_replay_in_fifo_order_and_stay_bounded() {
        let backend = Arc::new(MemBackend::default());
        let app_data = ResourceUri::parse("file:///D:/app").unwrap();
        let svc = NotesService::new(
            Arc::clone(&backend) as Arc<dyn NotesStoragePort>,
            Arc::clone(&backend) as Arc<dyn NotesCasPort>,
            app_data,
            "dev-1".to_string(),
            Arc::new(HlcClock::new("dev-1".to_string())),
        );
        let nb = svc
            .create_notebook(NotesCreateNotebookArgs { title: "NB".into() })
            .unwrap();
        let sec = svc
            .create_section(NotesCreateSectionArgs {
                notebook_id: nb.id,
                title: "S".into(),
            })
            .unwrap();
        let page = svc
            .create_page(NotesCreatePageArgs {
                section_id: sec.id,
                title: "P".into(),
            })
            .unwrap();
        let uri_a = ResourceUri::parse("file:///D:/work/a.txt").unwrap();
        let uri_b = ResourceUri::parse("file:///D:/work/b.txt").unwrap();
        let uri_c = ResourceUri::parse("file:///D:/work/c.txt").unwrap();
        svc.save_page_patch(NotesSavePagePatchArgs {
            page_id: page.id.clone(),
            viewport: None,
            upsert_blocks: vec![CanvasBlockDto {
                id: "blk-ref".into(),
                page_id: page.id.clone(),
                block_type: "file".into(),
                x: 0.0,
                y: 0.0,
                w: 200.0,
                h: 60.0,
                z_index: 1,
                payload_json: serde_json::json!({ "uri": uri_a.as_str(), "name": "a.txt" })
                    .to_string(),
                attachment_ids: vec![],
                file_id: None,
                canonical_key: None,
                source_uri: Some(uri_a.as_str().to_string()),
                anchor_json: None,
                source_missing: false,
                fallback_text: None,
                schema_version: 1,
                updated_at: 1,
            }],
            delete_block_ids: vec![],
            upsert_edges: vec![],
            delete_edge_ids: vec![],
            expected_deletes: None,
            source_view_id: None,
        })
        .unwrap();

        backend.0.lock().unwrap().fail_uri_mutation = true;
        assert!(svc
            .on_resource_mutated(
                omniview_core::ResourceMutationKind::Renamed,
                &uri_a,
                Some(&uri_b),
                false,
            )
            .is_empty());
        assert!(svc
            .on_resource_mutated(
                omniview_core::ResourceMutationKind::Renamed,
                &uri_b,
                Some(&uri_c),
                false,
            )
            .is_empty());
        assert_eq!(svc.pending_uri_mutations.lock().unwrap().len(), 2);

        backend.0.lock().unwrap().fail_uri_mutation = false;
        let loaded = svc
            .load_page(NotesLoadPageArgs {
                page_id: page.id.clone(),
            })
            .unwrap();
        assert_eq!(loaded.blocks[0].source_uri.as_deref(), Some(uri_c.as_str()));
        assert!(svc.pending_uri_mutations.lock().unwrap().is_empty());

        // Subsequent deletion replays normally and marks source_missing.
        backend.0.lock().unwrap().fail_uri_mutation = true;
        assert!(svc
            .on_resource_mutated(
                omniview_core::ResourceMutationKind::Deleted,
                &uri_c,
                None,
                false,
            )
            .is_empty());
        backend.0.lock().unwrap().fail_uri_mutation = false;
        let pages = svc.on_resource_mutated(
            omniview_core::ResourceMutationKind::Created,
            &uri_a,
            None,
            false,
        );
        assert_eq!(pages, vec![page.id.clone()]);
        let loaded_after = svc
            .load_page(NotesLoadPageArgs { page_id: page.id })
            .unwrap();
        assert!(loaded_after.blocks[0].source_missing);

        // Queue stays bounded under sustained failure.
        backend.0.lock().unwrap().fail_uri_mutation = true;
        for i in 0..(MAX_PENDING_URI_MUTATIONS + 20) {
            let from = ResourceUri::parse(&format!("file:///D:/work/n{i}.txt")).unwrap();
            let to = ResourceUri::parse(&format!("file:///D:/work/m{i}.txt")).unwrap();
            let _ = svc.on_resource_mutated(
                omniview_core::ResourceMutationKind::Renamed,
                &from,
                Some(&to),
                false,
            );
        }
        assert_eq!(
            svc.pending_uri_mutations.lock().unwrap().len(),
            MAX_PENDING_URI_MUTATIONS
        );
    }
}
