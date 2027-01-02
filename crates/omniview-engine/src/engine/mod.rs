mod asset;
mod bookmarks;
mod domain;
mod editor;
pub mod editor_frame;
mod event_bus;
pub mod explorer;
mod fs_ops;
mod history;
pub mod ipc;
#[cfg(test)]
mod kernel_tests;
mod notes;
#[cfg(test)]
pub(crate) mod kernel_tests_support {
    pub(crate) use super::kernel_tests::{InMemoryStorage, MockProvider, NullSink};
}
mod plugin;
mod registry;
mod resource_status;

pub use asset::{parse_asset_uri_path, parse_epub_resource_route};
pub use domain::DomainInvokeArgs;
pub use event_bus::DomainEventBus;
pub use explorer::{
    ExplorerFilterKind, ExplorerItem, ExplorerLocateResult, ExplorerLocations, ExplorerLookupArgs,
    ExplorerLookupResult, ExplorerRevalidateResult, ExplorerSearchCancelArgs, ExplorerSearchHit,
    ExplorerSearchStartArgs, ExplorerSearchStartResult, ExplorerSearchStepArgs,
    ExplorerSearchStepResult, ExplorerSnapshotCloseArgs, ExplorerSnapshotContinueArgs,
    ExplorerSnapshotLocateArgs, ExplorerSnapshotMeta, ExplorerSnapshotOpenArgs,
    ExplorerSnapshotResolveArgs, ExplorerSnapshotRevalidateArgs, ExplorerSnapshotStatus,
    ExplorerSnapshotWindow, ExplorerSnapshotWindowArgs, ExplorerSortKey, ExplorerSortState,
    EXPLORER_LOCATIONS_COMMAND,
};
pub use fs_ops::{
    FsArchiveStatus, FsCompressZipArgs, FsCompressZipResult, FsCreateDirArgs, FsCreateFileArgs,
    FsDeleteArgs, FsDeleteFailure, FsDeleteResult, FsDeleteStatus, FsEntryResult, FsExtractZipArgs,
    FsExtractZipResult, FsRenameArgs, FsTransferArgs, FsTransferConflict, FsTransferConflictPolicy,
    FsTransferFailure, FsTransferItemResult, FsTransferMode, FsTransferResult, FsTransferStatus,
};
pub use notes::parse_notes_asset_route;
pub use registry::ProviderRegistry;

use crate::fingerprint::{
    compute_full_blake3_verified, compute_initial_fingerprints, IdentityStat, InitialFingerprints,
};
use crate::logger::{LogLevel, SanitizedLogger};
use omniview_core::{
    AdSlotConfig, AnchorCoordinate, AppError, CancelHandle, CancelToken, CollationService,
    DocumentCapabilities, DocumentMetadata, DocumentProvider, DocumentSession, DomainEvent,
    DomainEventSubscriber, EngineEvent, EntitlementStatus, EntitlementTier, EventSink, HlcClock,
    InvokeContext, MemoryPressure, OpenRequest, PlatformHost, PluginHostPort, PluginResolver,
    PreferenceScope, ProviderInvokeContext, RecentFileSummary, ResourceHandle, ResourceStatus,
    ResourceUri, StoragePort, VfsAccessor, WorkBudgetStats, WorkPriority, WorkScheduler,
};
use omniview_entitlement::EntitlementService;
use omniview_plugin_host::PluginManager;
use omniview_storage::StorageRepo;
use omniview_vfs::{
    uri_to_local_path, LocalFsProvider, MemoryVfsProvider, VfsRouter, MEMORY_SCHEME,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

struct PluginHostResolverBridge(Arc<dyn PluginHostPort>);

impl PluginResolver for PluginHostResolverBridge {
    fn resolve_verified_entry(&self, plugin_id: &str) -> Result<PathBuf, AppError> {
        self.0.resolve_verified_entry(plugin_id)
    }
}

struct TextEditorDomainSubscriber(Arc<dyn omniview_core::TextEditorPort>);

impl DomainEventSubscriber for TextEditorDomainSubscriber {
    fn on_event(&self, event: &DomainEvent) {
        if let DomainEvent::ResourceMutated {
            mutation,
            uri,
            target_uri,
            is_dir,
            ..
        } = event
        {
            self.0
                .on_resource_mutated(*mutation, uri, target_uri.as_ref(), *is_dir);
        }
    }
}

struct NotesDomainSubscriber {
    notes: Arc<dyn omniview_core::NotesPort>,
    sink: Arc<dyn EventSink>,
}

impl DomainEventSubscriber for NotesDomainSubscriber {
    fn on_event(&self, event: &DomainEvent) {
        if let DomainEvent::ResourceMutated {
            mutation,
            uri,
            target_uri,
            is_dir,
            ..
        } = event
        {
            for page_id in
                self.notes
                    .on_resource_mutated(*mutation, uri, target_uri.as_ref(), *is_dir)
            {
                self.sink.emit(EngineEvent::NotesPageChanged {
                    page_id,
                    source_view_id: None,
                });
            }
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocOpenResponse {
    pub doc_id: u64,
    pub file_id: String,
    pub uri: String,
    pub viewer_kind: String,
    pub capabilities: DocumentCapabilities,
    pub metadata: DocumentMetadata,
    pub fast_fingerprint: String,
    pub canonical_key: Option<String>,
    pub identity_verified: bool,
    pub last_anchor: Option<AnchorCoordinate>,
    pub zoom_scale: f64,
    pub view_state: Option<serde_json::Value>,
    pub open_ms: u64,
}

/// JSON arguments at the document-command boundary. Shared by the shell and contract runner.
#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocOpenArgs {
    pub uri: String,
    pub history: ipc::OpenHistory,
}

impl DocOpenArgs {
    pub const COMMAND: &'static str = "doc_open";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DocInvokeArgs {
    pub doc_id: u64,
    pub action: String,
    pub payload: Option<serde_json::Value>,
    pub request_id: Option<u64>,
}

impl DocInvokeArgs {
    pub const COMMAND: &'static str = "doc_invoke";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProviderInvokeArgs {
    pub viewer_kind: String,
    pub action: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub payload: Option<serde_json::Value>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub request_id: Option<u64>,
}

impl ProviderInvokeArgs {
    pub const COMMAND: &'static str = "provider_invoke";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocBookmarkItem {
    pub id: String,
    pub title: String,
    pub anchor: AnchorCoordinate,
    pub preview: Option<String>,
    pub stale: bool,
    /// Carried over from earlier content of this file; the position is unconfirmed (ADR-022).
    pub needs_review: bool,
    pub created_at: i64,
}

pub(super) struct OpenDocSession {
    pub(super) file_id: String,
    // Never seed this with a historical key matched only by size and edge bytes.
    verified_key: Option<String>,
    pub(super) uri: ResourceUri,
    pub(super) cancel_hash: CancelToken,
    pub(super) cancel_index: CancelToken,
    pub(super) session: Arc<dyn DocumentSession>,
    pub(super) preview: bool,
    /// A write lease is valid only for this session identity and adopted generation.
    bookmark_binding: Arc<std::sync::RwLock<bool>>,
    baseline: resource_status::ResourceBaseline,
}

impl OpenDocSession {
    /// Only drains committed in-memory evidence. No reader or filesystem work.
    fn publish_adoption(&mut self) {
        if let Some(obs) = self.session.take_adopted_observation() {
            if self.baseline.adopt(obs) {
                self.replace_bookmark_binding();
            }
        }
    }

    fn replace_bookmark_binding(&mut self) {
        *self
            .bookmark_binding
            .write()
            .unwrap_or_else(|p| p.into_inner()) = false;
        self.bookmark_binding = Arc::new(std::sync::RwLock::new(true));
    }
}

/// An open document looked up for one engine call, with the cancel token of that call.
pub(super) struct DocCall {
    pub(super) session: Arc<dyn DocumentSession>,
    pub(super) uri: ResourceUri,
    pub(super) cancel: CancelToken,
}

/// Maximum number of recently active open sessions allowed to retain warm caches
/// when switching between tabs. Older background sessions beyond this budget receive
/// `MemoryPressure::BackgroundDoc` on tab switches.
pub const WARM_SESSION_BUDGET: usize = 2;

/// Aggregated visibility demand submitted by shells (no layout tree or window geometry).
///
/// The engine unions demand per session: every doc in `visible_doc_ids` (plus `focused_doc_id`
/// if alive) is shielded from `BackgroundDoc`/`Moderate` trims and keeps its queued `Prefetch`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionDemand {
    pub focused_doc_id: Option<u64>,
    pub visible_doc_ids: Vec<u64>,
    /// EXP-08 preview demand tier: visible preview sessions. `None`
    /// keeps the previous preview demand (formal-demand reports from
    /// the shell must not clear it); `Some(ids)` replaces it. Previews
    /// never enter the formal MRU/warm budget; a visible preview is
    /// shielded from Moderate trims, leaving preview demand trims it
    /// (BackgroundDoc) and cancels its queued Prefetch, and Critical
    /// pressure trims previews like everything else.
    pub preview_doc_ids: Option<Vec<u64>>,
}

#[derive(Default)]
struct ActiveDocBudgetState {
    active_doc_id: Option<u64>,
    /// Deduplicated live document IDs currently visible in at least one pane/window.
    visible_doc_ids: Vec<u64>,
    /// Visible preview session IDs (EXP-08 demand tier).
    preview_doc_ids: Vec<u64>,
    /// Most-recently-active open doc IDs (front = newest).
    mru: VecDeque<u64>,
}

const MAX_PRE_CANCELLED_IDS: usize = 256;
/// How long a pre-cancel (cancel arriving before its task registers) is
/// remembered. After this, the ID is forgotten so a later, unrelated task
/// reusing the ID is not cancelled by a stale request.
const PRE_CANCEL_TTL: std::time::Duration = std::time::Duration::from_secs(30);

/// Cancellation bookkeeping for engine calls.
///
/// A call with a non-zero `request_id` can be cancelled through `request_cancel`. A call bound
/// to an open document is also tracked under its `doc_id`, whatever its `request_id` (including
/// 0), so `doc_close` cancels every task that document still has running.
#[derive(Default)]
pub(super) struct TaskCancelRegistry {
    /// request_id -> (generation, handle). A duplicate registration gets a
    /// fresh generation and cancels the previous owner instead of silently
    /// orphaning it; cleanup only removes its own generation.
    active: HashMap<u64, (u64, CancelHandle)>,
    /// doc_id -> generation -> (request_id, handle) for calls bound to an open document.
    doc_tasks: HashMap<u64, HashMap<u64, (u64, CancelHandle)>>,
    next_generation: u64,
    pre_cancelled: VecDeque<(u64, std::time::Instant)>,
}

impl TaskCancelRegistry {
    pub(super) fn register(registry: &Arc<Mutex<Self>>, request_id: u64) -> CancelToken {
        Self::register_scoped(registry, request_id, None)
    }

    /// Registers the cancel token of one call. A non-zero `request_id` makes it cancellable
    /// through [`Self::cancel`]; `doc_id` ties it to an open document for [`Self::cancel_doc`].
    pub(super) fn register_scoped(
        registry: &Arc<Mutex<Self>>,
        request_id: u64,
        doc_id: Option<u64>,
    ) -> CancelToken {
        if request_id == 0 && doc_id.is_none() {
            return CancelToken::new();
        }
        let (token, superseded) = {
            let mut guard = registry
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if request_id > 0 {
                let now = std::time::Instant::now();
                guard
                    .pre_cancelled
                    .retain(|(_, at)| now.duration_since(*at) < PRE_CANCEL_TTL);
                if let Some(pos) = guard
                    .pre_cancelled
                    .iter()
                    .position(|(id, _)| *id == request_id)
                {
                    guard.pre_cancelled.remove(pos);
                    let token = CancelToken::new();
                    token.cancel();
                    return token;
                }
            }
            guard.next_generation += 1;
            let generation = guard.next_generation;
            let weak_reg = Arc::downgrade(registry);
            let (token, handle) = CancelToken::with_cleanup(move || {
                if let Some(reg) = weak_reg.upgrade() {
                    reg.lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .forget(request_id, doc_id, generation);
                }
            });
            if let Some(doc_id) = doc_id {
                guard
                    .doc_tasks
                    .entry(doc_id)
                    .or_default()
                    .insert(generation, (request_id, handle.clone()));
            }
            let superseded = if request_id > 0 {
                guard.active.insert(request_id, (generation, handle))
            } else {
                None
            };
            (token, superseded)
        };
        // A duplicate request_id supersedes the previous task: cancel it
        // explicitly rather than leaving it running untracked.
        if let Some((_, old_handle)) = superseded {
            old_handle.cancel();
        }
        token
    }

    /// Drops the bookkeeping of a finished call. Only its own generation is removed; a newer
    /// registration for the same request ID must survive this call's completion.
    fn forget(&mut self, request_id: u64, doc_id: Option<u64>, generation: u64) {
        if request_id > 0
            && matches!(self.active.get(&request_id), Some((gen, _)) if *gen == generation)
        {
            self.active.remove(&request_id);
        }
        if let Some(doc_id) = doc_id {
            if let Some(tasks) = self.doc_tasks.get_mut(&doc_id) {
                tasks.remove(&generation);
                if tasks.is_empty() {
                    self.doc_tasks.remove(&doc_id);
                }
            }
        }
    }

    /// Cancels every call still tracked for `doc_id` and unregisters their request IDs.
    pub(super) fn cancel_doc(registry: &Arc<Mutex<Self>>, doc_id: u64) {
        let handles = {
            let mut guard = registry
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let Some(tasks) = guard.doc_tasks.remove(&doc_id) else {
                return;
            };
            let mut handles = Vec::with_capacity(tasks.len());
            for (generation, (request_id, handle)) in tasks {
                if request_id > 0
                    && matches!(guard.active.get(&request_id), Some((gen, _)) if *gen == generation)
                {
                    guard.active.remove(&request_id);
                }
                handles.push(handle);
            }
            handles
        };
        // Signal outside the mutex: a token's cleanup hook locks the registry again.
        for handle in handles {
            handle.cancel();
        }
    }

    #[cfg(test)]
    pub(super) fn doc_task_count(registry: &Arc<Mutex<Self>>, doc_id: u64) -> usize {
        registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .doc_tasks
            .get(&doc_id)
            .map_or(0, HashMap::len)
    }

    pub(super) fn cancel(registry: &Arc<Mutex<Self>>, request_id: u64) {
        let handle = {
            let mut guard = registry
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some((_, handle)) = guard.active.remove(&request_id) {
                Some(handle)
            } else {
                let now = std::time::Instant::now();
                guard
                    .pre_cancelled
                    .retain(|(_, at)| now.duration_since(*at) < PRE_CANCEL_TTL);
                if !guard.pre_cancelled.iter().any(|(id, _)| *id == request_id) {
                    if guard.pre_cancelled.len() >= MAX_PRE_CANCELLED_IDS {
                        guard.pre_cancelled.pop_front();
                    }
                    guard.pre_cancelled.push_back((request_id, now));
                }
                None
            }
        };
        // Signal outside mutex lock to guarantee zero re-entrant deadlock risk.
        if let Some(handle) = handle {
            handle.cancel();
        }
    }

    pub(super) fn active_count(registry: &Arc<Mutex<Self>>) -> usize {
        let guard = registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.active.len()
    }
}

/// Composition-root builder for assembling a pure microkernel [`OmniViewEngine`] with pluggable providers.
pub struct EngineBuilder {
    host: Arc<dyn PlatformHost>,
    sink: Arc<dyn EventSink>,
    vfs: Arc<VfsRouter>,
    memory_vfs: MemoryVfsProvider,
    storage: Arc<dyn StoragePort>,
    notes_storage: Option<Arc<dyn omniview_core::NotesStoragePort>>,
    logger: Arc<SanitizedLogger>,
    clock: Arc<HlcClock>,
    plugin_host: Arc<dyn PluginHostPort>,
    entitlement: Arc<EntitlementService>,
    providers: ProviderRegistry,
    domain_services: HashMap<String, Arc<dyn omniview_core::DomainService>>,
    text_editor: Option<Arc<dyn omniview_core::TextEditorPort>>,
    notes: Option<Arc<dyn omniview_core::NotesPort>>,
    event_bus: Arc<DomainEventBus>,
    scheduler: Arc<WorkScheduler>,
    collation: Arc<CollationService>,
}

impl EngineBuilder {
    pub fn new(host: Arc<dyn PlatformHost>, sink: Arc<dyn EventSink>) -> Result<Self, AppError> {
        let mut router = VfsRouter::new();
        let probe_host = Arc::clone(&host);
        let identity_probe: omniview_vfs::FileIdentityProbe =
            Arc::new(move |file| probe_host.file_object_identity(file));
        router.register(Box::new(
            LocalFsProvider::new().with_identity_probe(identity_probe),
        ));
        let memory_vfs = MemoryVfsProvider::new();
        router.register(Box::new(memory_vfs.clone()));
        for custom_provider in host.register_platform_vfs_providers() {
            router.register(custom_provider);
        }

        let app_data_uri = host.app_data_dir_uri()?;
        let db_path = uri_to_local_path(&app_data_uri)?.join("omniview.db");
        let storage_repo = Arc::new(StorageRepo::open(&db_path)?);
        let storage: Arc<dyn StoragePort> = Arc::clone(&storage_repo) as Arc<dyn StoragePort>;
        let notes_storage: Option<Arc<dyn omniview_core::NotesStoragePort>> =
            Some(Arc::clone(&storage_repo) as Arc<dyn omniview_core::NotesStoragePort>);

        let log_dir_uri = host.log_dir_uri()?;
        let log_dir = uri_to_local_path(&log_dir_uri)?;
        let logger = Arc::new(SanitizedLogger::new(log_dir));
        let clock = Arc::new(HlcClock::new(host.device_id()));
        let plugin_dir_uri = host.plugin_dir_uri()?;
        let plugin_dir = uri_to_local_path(&plugin_dir_uri)?;
        let mut bundled_dirs = Vec::new();
        if let Some(res_uri) = host.bundled_resource_dir_uri()? {
            bundled_dirs.push(uri_to_local_path(&res_uri)?);
        }
        let plugin_host: Arc<dyn PluginHostPort> = Arc::new(PluginManager::with_bundled_dirs(
            plugin_dir,
            bundled_dirs,
            host.plugin_policy(),
        ));
        let entitlement = Arc::new(EntitlementService::load_from_host(host.as_ref())?);
        let collation = Arc::new(CollationService::new(Some(Arc::clone(&host))));

        Ok(Self {
            host,
            sink,
            vfs: Arc::new(router),
            memory_vfs,
            storage,
            notes_storage,
            logger,
            clock,
            plugin_host,
            entitlement,
            providers: ProviderRegistry::new(),
            domain_services: HashMap::new(),
            text_editor: None,
            notes: None,
            event_bus: Arc::new(DomainEventBus::new()),
            scheduler: Arc::new(WorkScheduler::new(
                std::thread::available_parallelism()
                    .map(|n| n.get().clamp(2, 4))
                    .unwrap_or(2),
            )),
            collation,
        })
    }

    /// Replaces the default SQLite storage adapter with a custom [`StoragePort`] (e.g. in-memory test double).
    pub fn with_storage(mut self, storage: Arc<dyn StoragePort>) -> Self {
        self.storage = storage;
        self
    }

    /// Replaces the default plugin host with a custom [`PluginHostPort`].
    pub fn with_plugin_host(mut self, plugin_host: Arc<dyn PluginHostPort>) -> Self {
        self.plugin_host = plugin_host;
        self
    }

    /// Configures an explicit Ed25519 verifying key hex for offline entitlement verification (tests/contracts).
    pub fn with_entitlement_verifying_key_hex(
        mut self,
        public_key_hex: &str,
    ) -> Result<Self, AppError> {
        self.entitlement = Arc::new(EntitlementService::load_with_verifying_key_hex(
            self.host.as_ref(),
            public_key_hex,
        )?);
        Ok(self)
    }

    /// Exposes the read-only VFS port so composition roots can inject it into providers (e.g. text/image).
    pub fn vfs_accessor(&self) -> Arc<dyn VfsAccessor> {
        Arc::clone(&self.vfs) as Arc<dyn VfsAccessor>
    }

    /// Exposes the headless filesystem port for the lightweight text editor crate.
    pub fn editor_fs_port(&self) -> Arc<dyn omniview_core::EditorFsPort> {
        Arc::new(editor::VfsEditorFsAdapter::new(Arc::clone(&self.vfs)))
    }

    /// Exposes the platform app-data directory URI (used for crash-recovery WAL isolation).
    pub fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
        self.host.app_data_dir_uri()
    }

    /// Injects the headless lightweight text editor port (wired in `omniview-wiring`).
    pub fn with_text_editor(mut self, text_editor: Arc<dyn omniview_core::TextEditorPort>) -> Self {
        self.text_editor = Some(text_editor);
        self
    }

    /// Exposes the SQLite-backed notes storage port for `omniview-notes` assembly.
    pub fn notes_storage_port(&self) -> Option<Arc<dyn omniview_core::NotesStoragePort>> {
        self.notes_storage.as_ref().map(Arc::clone)
    }

    /// Exposes the VFS-backed CAS / range-streaming port for `omniview-notes`.
    pub fn notes_cas_port(&self) -> Arc<dyn omniview_core::NotesCasPort> {
        Arc::new(notes::VfsNotesCasAdapter::new(Arc::clone(&self.vfs)))
    }

    /// Exposes the host device identifier for HLC-tagged records.
    pub fn device_id(&self) -> String {
        self.host.device_id().to_string()
    }

    /// Exposes the shared HLC clock.
    pub fn hlc_clock(&self) -> Arc<HlcClock> {
        Arc::clone(&self.clock)
    }

    /// Injects the headless free-form notes & infinite canvas port (wired in `omniview-wiring`).
    pub fn with_notes(mut self, notes: Arc<dyn omniview_core::NotesPort>) -> Self {
        self.notes = Some(notes);
        self
    }

    /// Exposes the plugin resolver port so composition roots can inject it into plugin-backed providers (e.g. PDF).
    pub fn plugin_resolver(&self) -> Arc<dyn PluginResolver> {
        Arc::new(PluginHostResolverBridge(Arc::clone(&self.plugin_host)))
    }

    /// Exposes the shared bounded priority scheduler for providers/extensions that run background jobs.
    pub fn scheduler(&self) -> Arc<WorkScheduler> {
        Arc::clone(&self.scheduler)
    }

    /// Text collation for providers that order names or cells: the platform's where the shell
    /// provides one, the built-in fallback otherwise.
    pub fn collation(&self) -> Arc<CollationService> {
        Arc::clone(&self.collation)
    }

    /// Registers an internal domain event subscriber (e.g. Phase 3 FTS5 / Sync / Phase 4 AI).
    pub fn subscribe_domain_events(self, subscriber: Arc<dyn DomainEventSubscriber>) -> Self {
        self.event_bus.subscribe(subscriber);
        self
    }

    pub fn register_provider(mut self, provider: Arc<dyn DocumentProvider>) -> Self {
        self.providers.register(provider);
        self
    }

    /// Registers a pluggable [`omniview_core::DomainService`] handled via `domain_invoke`.
    pub fn register_domain_service(
        mut self,
        service: Arc<dyn omniview_core::DomainService>,
    ) -> Self {
        self.domain_services
            .insert(service.domain_id().to_string(), service);
        self
    }

    pub fn build(self) -> OmniViewEngine {
        if let Some(editor) = self.text_editor.as_ref() {
            self.event_bus
                .subscribe(Arc::new(TextEditorDomainSubscriber(Arc::clone(editor))));
        }
        if let Some(notes) = self.notes.as_ref() {
            self.event_bus.subscribe(Arc::new(NotesDomainSubscriber {
                notes: Arc::clone(notes),
                sink: Arc::clone(&self.sink),
            }));
        }
        OmniViewEngine {
            host: self.host,
            sink: self.sink,
            vfs: self.vfs,
            memory_vfs: self.memory_vfs,
            storage: self.storage,
            logger: self.logger,
            clock: self.clock,
            plugin_host: self.plugin_host,
            entitlement: self.entitlement,
            providers: self.providers,
            domain_services: self.domain_services,
            text_editor: self.text_editor,
            notes: self.notes,
            event_bus: self.event_bus,
            scheduler: self.scheduler,
            next_doc_id: AtomicU64::new(1),
            next_mutation_op_id: AtomicU64::new(1),
            sessions: Arc::new(Mutex::new(HashMap::new())),
            recent_closed_files: Arc::new(Mutex::new(VecDeque::with_capacity(32))),
            tasks: Arc::new(Mutex::new(TaskCancelRegistry::default())),
            active_budget: Mutex::new(ActiveDocBudgetState::default()),
            history: Arc::new(Mutex::new(history::HistoryGate::default())),
            resource_probes: Arc::new(resource_status::ResourceProbeCoordinator::new()),
            collation: self.collation,
            pending_binding_relocations: Mutex::new(VecDeque::new()),
            binding_relocate_lock: Mutex::new(()),
            explorer: Mutex::new(explorer::ExplorerState::default()),
            explorer_io: explorer::ExplorerIoGate::new(),
            explorer_thumb_io: explorer::ExplorerIoGate::with_capacity(2, 32),
            explorer_search_io: explorer::ExplorerIoGate::with_capacity(2, 2),
            fs_io: explorer::ExplorerIoGate::with_capacity(2, 8),
        }
    }
}

pub struct OmniViewEngine {
    host: Arc<dyn PlatformHost>,
    sink: Arc<dyn EventSink>,
    vfs: Arc<VfsRouter>,
    memory_vfs: MemoryVfsProvider,
    storage: Arc<dyn StoragePort>,
    logger: Arc<SanitizedLogger>,
    clock: Arc<HlcClock>,
    plugin_host: Arc<dyn PluginHostPort>,
    entitlement: Arc<EntitlementService>,
    providers: ProviderRegistry,
    domain_services: HashMap<String, Arc<dyn omniview_core::DomainService>>,
    text_editor: Option<Arc<dyn omniview_core::TextEditorPort>>,
    notes: Option<Arc<dyn omniview_core::NotesPort>>,
    pub(super) event_bus: Arc<DomainEventBus>,
    scheduler: Arc<WorkScheduler>,
    next_doc_id: AtomicU64,
    next_mutation_op_id: AtomicU64,
    sessions: Arc<Mutex<HashMap<u64, OpenDocSession>>>,
    recent_closed_files: Arc<Mutex<VecDeque<(u64, String)>>>,
    tasks: Arc<Mutex<TaskCancelRegistry>>,
    active_budget: Mutex<ActiveDocBudgetState>,
    history: Arc<Mutex<history::HistoryGate>>,
    resource_probes: Arc<resource_status::ResourceProbeCoordinator>,
    collation: Arc<CollationService>,
    pending_binding_relocations: Mutex<VecDeque<fs_ops::PendingBindingRelocation>>,
    binding_relocate_lock: Mutex<()>,
    explorer: Mutex<explorer::ExplorerState>,
    explorer_io: Arc<explorer::ExplorerIoGate>,
    /// Dedicated thumbnail bulkhead so grid image loads never starve directory scans.
    explorer_thumb_io: Arc<explorer::ExplorerIoGate>,
    /// EXP-17: recursive search has its own bulkhead (2 running, at most 1 of
    /// them remote) so it can never occupy directory-scan or document capacity.
    explorer_search_io: Arc<explorer::ExplorerIoGate>,
    /// ADR-023: dedicated bounded bulkhead for structural file-management writes/transfers
    /// so heavy copies or deletes never starve document rendering or directory browsing.
    fs_io: Arc<explorer::ExplorerIoGate>,
}

impl Drop for OmniViewEngine {
    fn drop(&mut self) {
        let sessions = {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            std::mem::take(&mut *guard)
        };
        for (doc_id, session) in sessions {
            session.cancel_hash.cancel();
            session.cancel_index.cancel();
            TaskCancelRegistry::cancel_doc(&self.tasks, doc_id);
        }
        self.resource_probes.shutdown();
        self.scheduler.shutdown(true);
    }
}

impl OmniViewEngine {
    pub fn doc_open_args(&self, args: DocOpenArgs) -> Result<DocOpenResponse, AppError> {
        self.open_with_history(&args.uri, args.history)
    }

    pub fn doc_get_identity(&self, doc_id: u64) -> Result<Option<ipc::DocIdentity>, AppError> {
        let sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let open = sessions
            .get(&doc_id)
            .ok_or_else(|| AppError::internal("unknown_doc_id"))?;
        Ok(open.verified_key.as_ref().map(|key| ipc::DocIdentity {
            doc_id,
            file_id: open.file_id.clone(),
            canonical_key: key.clone(),
        }))
    }

    /// Read-only, bounded, coalesced resource status observation for an open document.
    pub fn doc_get_resource_status(
        &self,
        doc_id: u64,
        request_id: u64,
    ) -> Result<ResourceStatus, AppError> {
        if request_id == 0 || request_id > omniview_core::JS_MAX_SAFE_INTEGER {
            return Err(AppError::resource_status_error("invalid_request_id", false));
        }
        // Baseline lookup and cancel registration happen under the session
        // lock, so a concurrent doc_close either rejects this call or
        // cancels its token; it cannot slip between lookup and registration.
        let (baseline, cancel) = {
            let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
            let open = sessions
                .get_mut(&doc_id)
                .ok_or_else(|| AppError::resource_status_error("unknown_doc_id", false))?;
            open.publish_adoption();
            let baseline = open.baseline.clone();
            let cancel = TaskCancelRegistry::register_scoped(&self.tasks, request_id, Some(doc_id));
            (baseline, cancel)
        };
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        let baseline_gen = baseline.content_generation;
        let (obs_seq, status) = self.resource_probes.check(doc_id, baseline, &cancel)?;
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        let open = sessions
            .get_mut(&doc_id)
            .ok_or_else(|| AppError::resource_status_error("unknown_doc_id", false))?;
        open.publish_adoption();
        if open.baseline.content_generation != baseline_gen {
            return Err(AppError::resource_status_error("stale_generation", true));
        }
        // Delivery fence: an older observation must never be delivered after
        // a newer one for the same baseline. Equal sequence is the same
        // coalesced probe delivered to another subscriber.
        if obs_seq < open.baseline.last_obs_seq {
            return Err(AppError::resource_status_error("stale_observation", true));
        }
        open.baseline.last_obs_seq = obs_seq;
        Ok(status)
    }

    pub fn doc_invoke_args(&self, args: DocInvokeArgs) -> Result<serde_json::Value, AppError> {
        self.doc_invoke(
            args.doc_id,
            &args.action,
            args.payload.unwrap_or_default(),
            args.request_id.unwrap_or(0),
        )
    }

    /// Creates an engine builder with zero built-in viewers; call `register_provider` before `build()`.
    pub fn builder(
        host: Arc<dyn PlatformHost>,
        sink: Arc<dyn EventSink>,
    ) -> Result<EngineBuilder, AppError> {
        EngineBuilder::new(host, sink)
    }

    pub(super) fn get_session_with_uri(
        &self,
        doc_id: u64,
    ) -> Result<(Arc<dyn DocumentSession>, ResourceUri), AppError> {
        let guard = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let open = guard
            .get(&doc_id)
            .ok_or_else(|| AppError::internal(format!("unknown doc_id {doc_id}")))?;
        Ok((Arc::clone(&open.session), open.uri.clone()))
    }

    /// Looks up an open document for one engine call and registers that call's cancel token
    /// under it. Registration happens while the session map is locked, so a concurrent
    /// `doc_close` either rejects the call (document gone) or cancels its token.
    /// `expected_kind` rejects a document of another viewer kind before anything is registered.
    pub(super) fn begin_doc_call(
        &self,
        doc_id: u64,
        request_id: u64,
        expected_kind: Option<&str>,
    ) -> Result<DocCall, AppError> {
        let guard = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let open = guard
            .get(&doc_id)
            .ok_or_else(|| AppError::internal(format!("unknown doc_id {doc_id}")))?;
        if expected_kind.is_some_and(|kind| open.session.viewer_kind() != kind) {
            return Err(AppError::unsupported_format());
        }
        let cancel = TaskCancelRegistry::register_scoped(&self.tasks, request_id, Some(doc_id));
        Ok(DocCall {
            session: Arc::clone(&open.session),
            uri: open.uri.clone(),
            cancel,
        })
    }

    pub(super) fn invoke_context<'a>(
        &self,
        doc_id: u64,
        doc_uri: &'a ResourceUri,
        request_id: u64,
        cancel: CancelToken,
    ) -> InvokeContext<'a> {
        InvokeContext {
            doc_id,
            doc_uri,
            request_id,
            cancel,
            sink: Arc::clone(&self.sink),
        }
    }

    pub fn doc_open(&self, raw_uri: &str) -> Result<DocOpenResponse, AppError> {
        let recent_epoch = self
            .history
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .recent_epoch;
        self.open_with_history(
            raw_uri,
            ipc::OpenHistory {
                recent_epoch,
                restore_epoch: None,
                preview: None,
            },
        )
    }

    fn open_with_history(
        &self,
        raw_uri: &str,
        history: ipc::OpenHistory,
    ) -> Result<DocOpenResponse, AppError> {
        let _ = self.flush_pending_binding_relocations();
        if !(1..=(1_u64 << 53) - 1).contains(&history.recent_epoch) {
            return Err(AppError::internal("invalid_history_epoch"));
        }
        if history.preview == Some(true) && history.restore_epoch.is_some() {
            return Err(AppError::internal("preview_restore_conflict"));
        }
        if let Some(epoch) = history.restore_epoch {
            let gate = self.history.lock().unwrap_or_else(|p| p.into_inner());
            if epoch != gate.restore_epoch || !self.history_flag("restore_session")? {
                return Err(AppError::internal("stale_restore"));
            }
        }
        let start = Instant::now();
        let uri = match ResourceUri::parse(raw_uri) {
            Ok(u) => u,
            Err(err) => {
                self.logger.log(
                    LogLevel::Warn,
                    "doc_open_invalid_uri",
                    Some(&err.code),
                    None,
                    None,
                    None,
                );
                return Err(err);
            }
        };

        let entry = self.vfs.stat(&uri)?;
        // Canonical identity URI (symlink/junction aliases collapse to one).
        let uri = entry.uri.clone();
        let handle = self.vfs.open_read(&uri)?;
        let pre_obs = handle.observe_status(&CancelToken::new()).ok();
        let (detected, provider) = match self.providers.detect(handle.as_ref()) {
            Ok(found) => found,
            Err(err) => {
                self.logger.log(
                    LogLevel::Warn,
                    "doc_open_unsupported",
                    Some(&err.code),
                    None,
                    entry.size_bytes,
                    None,
                );
                return Err(err);
            }
        };

        let handle_arc: Arc<dyn ResourceHandle> = Arc::from(handle);
        let open_req = OpenRequest {
            uri: &uri,
            display_name: &entry.name,
            mime_or_ext: &detected.mime_or_ext,
            handle: Arc::clone(&handle_arc),
        };
        let session = provider.open(&open_req).inspect_err(|err| {
            self.logger.log(
                LogLevel::Warn,
                "doc_open_failed",
                Some(&err.code),
                Some(detected.viewer_kind),
                entry.size_bytes,
                None,
            );
        })?;

        let InitialFingerprints {
            fast: fast_fp,
            full,
            observation: fingerprint_obs,
        } = compute_initial_fingerprints(handle_arc.as_ref())?;
        let (sync_full_hash, sync_content) = full.unzip();
        let post_obs = handle_arc.observe_status(&CancelToken::new()).ok();
        // Don't persist a fingerprint of a different file than the viewer opened.
        if [&pre_obs, &post_obs]
            .into_iter()
            .flatten()
            .any(|obs| resource_status::open_observations_conflict(obs, &fingerprint_obs))
            || pre_obs
                .as_ref()
                .zip(post_obs.as_ref())
                .is_some_and(|(pre, post)| resource_status::open_observations_conflict(pre, post))
        {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        let identity_stat = IdentityStat::from_observation(&fingerprint_obs);
        let baseline = resource_status::ResourceBaseline::from_open(
            Arc::clone(&handle_arc),
            pre_obs,
            Some(fingerprint_obs),
            post_obs,
            entry.size_bytes,
            Some(fast_fp.clone()),
            sync_full_hash.clone(),
        );
        let is_ephemeral = uri.scheme().eq_ignore_ascii_case(MEMORY_SCHEME);
        let isolated = is_ephemeral || history.preview == Some(true);
        let baseline_gen = baseline.content_generation;
        let doc_id = self.next_doc_id.fetch_add(1, Ordering::Relaxed);
        let (
            opened_file_id,
            opened_canonical_key,
            opened_anchor,
            opened_zoom,
            opened_view_state,
            record_recent,
            replaced,
        ) = if isolated {
            // Ephemeral snapshots and Explorer previews never touch SQLite,
            // recent history, device bindings or saved reading state.
            (format!("mem-{doc_id}"), None, None, 1.0, None, false, None)
        } else {
            let mut gate = self.history.lock().unwrap_or_else(|p| p.into_inner());
            if history
                .restore_epoch
                .is_some_and(|epoch| epoch != gate.restore_epoch)
            {
                return Err(AppError::internal("stale_restore"));
            }
            let record_recent = history.recent_epoch == gate.recent_epoch;
            let hlc_str = self.clock.now().to_canonical();
            let opened = self.storage.upsert_opened_file(
                self.host.device_id(),
                record_recent,
                &uri,
                &fast_fp,
                sync_full_hash.as_deref(),
                &|len| {
                    let prefix = sync_content.as_deref()?.get(..usize::try_from(len).ok()?)?;
                    Some(blake3::hash(prefix).to_hex().to_string())
                },
                entry.size_bytes,
                &detected.mime_or_ext,
                &entry.name,
                &hlc_str,
            )?;
            if record_recent {
                if sync_full_hash.is_none() {
                    gate.pending.insert(uri.clone(), doc_id);
                } else {
                    gate.pending.remove(&uri);
                }
            }
            drop(gate);
            (
                opened.file_id,
                opened.canonical_key,
                opened.last_anchor,
                opened.zoom_scale,
                opened.view_state,
                record_recent,
                opened.replaced,
            )
        };
        let cancel_hash = CancelToken::new();
        let cancel_index = CancelToken::new();
        let capabilities = session.capabilities();
        let viewer_kind = session.viewer_kind();
        let verified_key = if isolated {
            None
        } else {
            sync_full_hash.as_ref().and(opened_canonical_key.as_ref())
        };

        {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.insert(
                doc_id,
                OpenDocSession {
                    file_id: opened_file_id.clone(),
                    verified_key: verified_key.cloned(),
                    uri: uri.clone(),
                    cancel_hash: cancel_hash.clone(),
                    cancel_index: cancel_index.clone(),
                    session: Arc::clone(&session),
                    preview: history.preview == Some(true),
                    bookmark_binding: Arc::new(std::sync::RwLock::new(true)),
                    baseline,
                },
            );
        }

        // Preview isolation (EXP-08a): a preview session never enters the
        // formal MRU/warm budget, never becomes the active document,
        // never starts post-open background work (text sparse indexing),
        // and never appears on the ordinary DocumentOpened/Closed stream.
        let is_preview = history.preview == Some(true);
        if !is_preview {
            let mut budget = self
                .active_budget
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            budget.mru.retain(|&id| id != doc_id);
            budget.mru.push_front(doc_id);
            if budget.active_doc_id.is_none() {
                budget.active_doc_id = Some(doc_id);
            }
            drop(budget);
            session.on_opened(doc_id, cancel_index, Arc::clone(&self.sink));
            self.event_bus.publish(&DomainEvent::DocumentOpened {
                doc_id,
                file_id: opened_file_id.clone(),
                uri: uri.clone(),
                viewer_kind: viewer_kind.to_string(),
            });
        }

        // Emit hash-computed events immediately for synchronously hashed small files, or schedule
        // background full BLAKE3 calculation whenever the file exceeded the sync hash threshold.
        if isolated {
            let _ = record_recent;
        } else if sync_full_hash.is_some() {
            if let Some(canonical) = opened_canonical_key.clone() {
                self.event_bus.publish(&DomainEvent::DocumentHashComputed {
                    file_id: opened_file_id.clone(),
                    canonical_key: canonical.clone(),
                    merged_from: None,
                });
                self.sink.emit(EngineEvent::HashComputed {
                    doc_id,
                    file_id: opened_file_id.clone(),
                    canonical_key: canonical,
                    previous_file_id: None,
                });
            }
        } else {
            let history_gate = Arc::clone(&self.history);
            let storage = Arc::clone(&self.storage);
            let clock = Arc::clone(&self.clock);
            let sink = Arc::clone(&self.sink);
            let event_bus = Arc::clone(&self.event_bus);
            let sessions_ref = Arc::clone(&self.sessions);
            let recent_closed_ref = Arc::clone(&self.recent_closed_files);
            let device_id = self.host.device_id().to_string();
            let file_id_bg = opened_file_id.clone();
            let uri_bg = uri.clone();
            let fast_fp_bg = fast_fp.clone();
            let size_bg = entry.size_bytes;
            let mime_bg = detected.mime_or_ext.clone();
            let name_bg = entry.name.clone();
            let cancel_bg = cancel_hash.clone();
            // Reuse the opened handle instead of reopening by URI: a replaced
            // file at the same path is then caught by stat/fingerprint
            // re-verification instead of being hashed as this document.
            let handle_bg = Arc::clone(&handle_arc);

            let cancel_for_sched = cancel_bg.clone();
            let submit_result = self.scheduler.submit_for_doc(
                Some(doc_id),
                WorkPriority::Background,
                Some(cancel_for_sched),
                move || {
                    let verified = compute_full_blake3_verified(
                        handle_bg.as_ref(),
                        &cancel_bg,
                        &fast_fp_bg,
                        identity_stat,
                        replaced.as_ref().map(|old| old.size_bytes),
                    );
                    let mut gate = history_gate.lock().unwrap_or_else(|p| p.into_inner());
                    let owns_binding =
                        gate.release(&uri_bg, doc_id) && gate.recent_epoch == history.recent_epoch;
                    if cancel_bg.is_cancelled() {
                        return;
                    }
                    if let Ok(Some((hex, prefix))) = verified {
                        let appended_after = replaced
                            .filter(|old| prefix.as_ref() == Some(&old.blake3_hex))
                            .map(|old| old.size_bytes);
                        let ts = clock.now().to_canonical();
                        let result = storage.reconcile_opened_file_hash(
                            &device_id,
                            owns_binding,
                            &uri_bg,
                            &file_id_bg,
                            &fast_fp_bg,
                            size_bg,
                            &mime_bg,
                            &name_bg,
                            &hex,
                            appended_after,
                            &ts,
                        );
                        drop(gate);
                        if let Ok((effective_file_id, canonical)) = result {
                            // Publish both fields before either notification, even without a merge.
                            {
                                let mut guard =
                                    sessions_ref.lock().unwrap_or_else(|p| p.into_inner());
                                if let Some(open) = guard.get_mut(&doc_id) {
                                    if open.file_id != effective_file_id {
                                        open.replace_bookmark_binding();
                                    }
                                    open.file_id.clone_from(&effective_file_id);
                                    open.verified_key = Some(canonical.clone());
                                    if open.baseline.content_generation == baseline_gen
                                        && open.baseline.baseline_stable
                                    {
                                        open.baseline.verified_full_hash = Some(hex);
                                    }
                                }
                            }
                            let merged_from = if effective_file_id != file_id_bg {
                                // If the document already closed, point the
                                // save-after-close fallback at the effective
                                // identity, never the tombstone.
                                {
                                    let mut closed = recent_closed_ref
                                        .lock()
                                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                                    for (closed_doc, closed_file) in closed.iter_mut() {
                                        if *closed_doc == doc_id {
                                            *closed_file = effective_file_id.clone();
                                        }
                                    }
                                }
                                Some(file_id_bg.clone())
                            } else {
                                None
                            };
                            // The shell refreshes bookmarks without moving the current view.
                            event_bus.publish(&DomainEvent::DocumentHashComputed {
                                file_id: effective_file_id.clone(),
                                canonical_key: canonical.clone(),
                                merged_from: merged_from.clone(),
                            });
                            sink.emit(EngineEvent::HashComputed {
                                doc_id,
                                file_id: effective_file_id.clone(),
                                canonical_key: canonical,
                                previous_file_id: merged_from,
                            });
                            // Same identity, but carried bookmarks are no longer under review.
                            if appended_after.is_some() {
                                sink.emit(EngineEvent::BookmarksChanged {
                                    file_id: effective_file_id,
                                });
                            }
                        }
                    }
                },
            );
            if submit_result.is_err() {
                self.history
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .release(&uri, doc_id);
                self.logger.log(
                    LogLevel::Warn,
                    "hash_job_rejected",
                    None,
                    Some(viewer_kind),
                    entry.size_bytes,
                    None,
                );
            }
        }

        let open_ms = start.elapsed().as_millis() as u64;
        self.logger.log(
            LogLevel::Info,
            "doc_open",
            None,
            Some(viewer_kind),
            entry.size_bytes,
            Some(open_ms),
        );

        Ok(DocOpenResponse {
            doc_id,
            file_id: opened_file_id,
            uri: uri.as_str().to_string(),
            viewer_kind: viewer_kind.to_string(),
            capabilities,
            metadata: DocumentMetadata {
                title: entry.name,
                mime_or_ext: detected.mime_or_ext,
                size_bytes: entry.size_bytes,
            },
            fast_fingerprint: fast_fp,
            identity_verified: verified_key.is_some(),
            canonical_key: opened_canonical_key,
            last_anchor: opened_anchor,
            zoom_scale: opened_zoom,
            view_state: opened_view_state,
            open_ms,
        })
    }

    /// Opens a bounded read-only in-memory snapshot (`OPEN-01` / ADR-013).
    /// Zero disk writes, isolated from SQLite/recent history/bookmarks, and released on close.
    pub fn doc_open_ephemeral(
        &self,
        leaf_name: &str,
        bytes: Vec<u8>,
        is_image: bool,
    ) -> Result<DocOpenResponse, AppError> {
        let id = uuid::Uuid::now_v7().to_string();
        let uri = self.memory_vfs.insert(&id, leaf_name, bytes, is_image)?;
        let history = ipc::OpenHistory {
            recent_epoch: 1,
            restore_epoch: None,
            preview: None,
        };
        match self.open_with_history(uri.as_str(), history) {
            Ok(resp) => Ok(resp),
            Err(err) => {
                self.memory_vfs.remove(&uri);
                Err(err)
            }
        }
    }

    pub fn memory_entry_count(&self) -> usize {
        self.memory_vfs.entry_count()
    }

    pub fn memory_total_bytes(&self) -> usize {
        self.memory_vfs.total_bytes()
    }

    pub fn doc_close(&self, doc_id: u64) -> Result<(), AppError> {
        let removed = {
            let mut guard = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.remove(&doc_id)
        };
        let closed = if let Some(session) = removed {
            *session
                .bookmark_binding
                .write()
                .unwrap_or_else(|p| p.into_inner()) = false;
            session.cancel_hash.cancel();
            self.history
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .release(&session.uri, doc_id);
            session.cancel_index.cancel();
            // Background work the closed document started (searches, filters, renders) must
            // not keep running or keep the session alive after the tab is gone.
            TaskCancelRegistry::cancel_doc(&self.tasks, doc_id);
            self.scheduler
                .cancel_queued_for_doc(doc_id, WorkPriority::FirstPaint);
            {
                let mut budget = self
                    .active_budget
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                budget.mru.retain(|&id| id != doc_id);
                budget.visible_doc_ids.retain(|&id| id != doc_id);
                if budget.active_doc_id == Some(doc_id) {
                    budget.active_doc_id = budget.mru.front().copied();
                }
            }
            let closed_file_id = session.file_id.clone();
            if !session.preview && !session.uri.scheme().eq_ignore_ascii_case(MEMORY_SCHEME) {
                let mut closed_guard = self
                    .recent_closed_files
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                if closed_guard.len() >= 32 {
                    closed_guard.pop_front();
                }
                closed_guard.push_back((doc_id, session.file_id.clone()));
            }
            if session.uri.scheme().eq_ignore_ascii_case(MEMORY_SCHEME) {
                self.memory_vfs.remove(&session.uri);
            }
            if !session.preview {
                self.event_bus.publish(&DomainEvent::DocumentClosed {
                    doc_id,
                    file_id: closed_file_id,
                });
            }
            true
        } else {
            false
        };
        if closed {
            // Reclaim shared provider caches once the closed session is dropped and none remain open.
            let is_empty = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .is_empty();
            if is_empty {
                for provider in self.providers.iter() {
                    provider.trim_memory_level(MemoryPressure::Critical);
                }
            }
        }
        Ok(())
    }

    /// Track B dual-track command dispatch: routes format-specific actions polymorphically without downcasting.
    pub fn doc_invoke(
        &self,
        doc_id: u64,
        action: &str,
        payload: serde_json::Value,
        request_id: u64,
    ) -> Result<serde_json::Value, AppError> {
        let call = self.begin_doc_call(doc_id, request_id, None)?;
        let ctx = self.invoke_context(doc_id, &call.uri, request_id, call.cancel);
        let result = Arc::clone(&call.session).invoke(action, payload, &ctx);
        // Drain and publish under one lock: concurrent invokes cannot commit
        // observations in reverse order, even after a post-adoption error.
        let mut sessions = self.sessions.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(open) = sessions.get_mut(&doc_id) {
            open.publish_adoption();
        }
        result
    }

    /// Provider-level command dispatch for format actions not bound to an open `doc_id` (e.g. `image.prefetch`).
    pub fn provider_invoke(
        &self,
        viewer_kind: &str,
        action: &str,
        payload: serde_json::Value,
        request_id: u64,
    ) -> Result<serde_json::Value, AppError> {
        let provider = self
            .providers
            .get_by_kind(viewer_kind)
            .ok_or_else(AppError::unsupported_format)?;
        let cancel = if request_id > 0 {
            self.register_cancellable_task(request_id)
        } else {
            CancelToken::new()
        };
        let ctx = ProviderInvokeContext {
            request_id,
            cancel,
            sink: Arc::clone(&self.sink),
        };
        provider.invoke_provider(action, payload, &ctx)
    }

    pub fn doc_uri(&self, doc_id: u64) -> Result<ResourceUri, AppError> {
        let guard = self
            .sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let session = guard
            .get(&doc_id)
            .ok_or_else(|| AppError::internal(format!("unknown doc_id {doc_id}")))?;
        Ok(session.uri.clone())
    }

    pub fn doc_session(&self, doc_id: u64) -> Result<Arc<dyn DocumentSession>, AppError> {
        let (session, _) = self.get_session_with_uri(doc_id)?;
        Ok(session)
    }

    pub fn doc_list_recent(&self, limit: usize) -> Result<Vec<RecentFileSummary>, AppError> {
        let _ = self.flush_pending_binding_relocations();
        self.storage.list_recent_files(self.host.device_id(), limit)
    }

    pub fn doc_remove_recent(&self, raw_uri: &str) -> Result<(), AppError> {
        let _ = self.flush_pending_binding_relocations();
        let uri = ResourceUri::parse(raw_uri)?;
        let mut gate = self.history.lock().unwrap_or_else(|p| p.into_inner());
        self.storage
            .remove_recent_file(self.host.device_id(), uri.as_str())?;
        gate.pending.remove(&uri);
        Ok(())
    }

    pub fn register_cancellable_task(&self, request_id: u64) -> CancelToken {
        TaskCancelRegistry::register(&self.tasks, request_id)
    }

    pub fn request_cancel(&self, request_id: u64) {
        TaskCancelRegistry::cancel(&self.tasks, request_id);
    }

    pub fn active_cancellable_task_count(&self) -> usize {
        TaskCancelRegistry::active_count(&self.tasks)
    }

    pub fn entitlement_status(&self) -> EntitlementStatus {
        self.entitlement.status_with_host(self.host.as_ref())
    }

    pub fn entitlement_apply_token(&self, token_json: &str) -> Result<EntitlementStatus, AppError> {
        self.entitlement
            .apply_token_json(self.host.as_ref(), token_json)
    }

    pub fn entitlement_clear_token(&self) -> Result<EntitlementStatus, AppError> {
        self.entitlement.clear_token(self.host.as_ref())
    }

    pub fn prefs_get(&self, key: &str) -> Result<Option<serde_json::Value>, AppError> {
        preference_scope_for_key(key)?;
        Ok(self
            .storage
            .get_preference(key, self.host.device_id())?
            .map(|(_, v)| v))
    }

    pub fn prefs_set(&self, key: &str, value: serde_json::Value) -> Result<(), AppError> {
        if matches!(
            key,
            "record_recent_files" | "restore_session" | "workspace_session"
        ) {
            return Err(AppError::internal("history_command_required"));
        }
        // Scope is decided by the key registry, never by the caller: syncable
        // preferences go to GlobalSync, device-bound ones stay DeviceLocal.
        let scope = preference_scope_for_key(key)?;
        let hlc = self.clock.now().to_canonical();
        self.storage
            .set_preference(key, scope, self.host.device_id(), &value, &hlc)?;
        self.event_bus.publish(&DomainEvent::PreferenceUpdated {
            key: key.to_string(),
        });
        Ok(())
    }

    pub fn ad_slot_config(&self) -> AdSlotConfig {
        let ad_consent_granted = self
            .storage
            .get_preference("ad_privacy_consent", self.host.device_id())
            .ok()
            .flatten()
            .and_then(|(_, v)| v.as_bool())
            .unwrap_or(false);
        // Paid tiers never see ads; with no sponsor payload shipped, the slot
        // stays disabled regardless of consent.
        let is_free_tier =
            self.entitlement.status_with_host(self.host.as_ref()).tier == EntitlementTier::Free;
        AdSlotConfig {
            enabled: is_free_tier && ad_consent_granted,
            delay_ms: 1500,
            consent_required: !ad_consent_granted,
            // Open-source Community builds ship with no live sponsor payload.
            payload_ready: false,
        }
    }

    /// Applies the shell-aggregated visible session demand (`PERF-01` / ADR-012).
    ///
    /// Cancels queued `Prefetch` only for sessions that left `visible_doc_ids` while keeping
    /// one-shot `Background` hashing and sparse indexing intact. Trims only cold non-visible
    /// sessions beyond `WARM_SESSION_BUDGET`.
    pub fn apply_session_demand(&self, demand: SessionDemand) {
        let (left_visible, cold_sessions, left_preview) = {
            let sessions_guard = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let mut budget = self
                .active_budget
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());

            // Previews never enter MRU/warm accounting (EXP-08a), even if
            // a shell mistakenly reports one as visible/focused.
            let is_formal = |id: &u64| sessions_guard.get(id).is_some_and(|open| !open.preview);
            budget.mru.retain(|id| is_formal(id));
            let prev_visible = std::mem::take(&mut budget.visible_doc_ids);
            let prev_active = budget.active_doc_id;

            // A preview focus report leaves formal demand untouched.
            let focused = match demand.focused_doc_id {
                Some(id) if sessions_guard.get(&id).is_some_and(|state| state.preview) => {
                    prev_active.filter(|id| is_formal(id))
                }
                other => other.filter(|id| is_formal(id)),
            };
            let mut next_visible: Vec<u64> = Vec::with_capacity(demand.visible_doc_ids.len() + 1);
            if let Some(fid) = focused {
                next_visible.push(fid);
            }
            for id in demand.visible_doc_ids {
                if is_formal(&id) && !next_visible.contains(&id) {
                    next_visible.push(id);
                }
            }

            // Preview tier: only real preview sessions count; formal
            // demand reports (None) leave the tier untouched.
            let mut left_preview: Vec<Arc<dyn DocumentSession>> = Vec::new();
            if let Some(requested) = &demand.preview_doc_ids {
                let is_preview = |id: &u64| sessions_guard.get(id).is_some_and(|open| open.preview);
                let next_preview: Vec<u64> = requested
                    .iter()
                    .copied()
                    .filter(|id| is_preview(id))
                    .collect();
                for id in &budget.preview_doc_ids {
                    if !next_preview.contains(id) {
                        if let Some(open) = sessions_guard.get(id) {
                            left_preview.push(Arc::clone(&open.session));
                        }
                    }
                }
                budget.preview_doc_ids = next_preview;
            } else {
                budget
                    .preview_doc_ids
                    .retain(|id| sessions_guard.get(id).is_some_and(|open| open.preview));
            }

            budget.active_doc_id = focused;
            // Promote visible docs to MRU front (keeping focused doc at index 0).
            for &id in next_visible.iter().rev() {
                budget.mru.retain(|&existing| existing != id);
                budget.mru.push_front(id);
            }
            budget.visible_doc_ids = next_visible;

            let mut left = Vec::new();
            for id in prev_visible {
                if !budget.visible_doc_ids.contains(&id) {
                    left.push(id);
                }
            }
            if let Some(prev) = prev_active {
                if !budget.visible_doc_ids.contains(&prev) && !left.contains(&prev) {
                    left.push(prev);
                }
            }

            let mut cold = Vec::new();
            for (idx, id) in budget.mru.iter().enumerate() {
                if idx >= WARM_SESSION_BUDGET && !budget.visible_doc_ids.contains(id) {
                    if let Some(open) = sessions_guard.get(id) {
                        cold.push(Arc::clone(&open.session));
                    }
                }
            }
            (left, cold, left_preview)
        };

        for id in left_visible {
            self.scheduler
                .cancel_queued_tier_for_doc(id, WorkPriority::Prefetch);
        }
        for session in cold_sessions {
            session.trim_memory_level(MemoryPressure::BackgroundDoc);
        }
        // Previews that left demand are trimmed first-class (EXP-08):
        // they never hold warm budget against formal documents.
        for session in left_preview {
            session.trim_memory_level(MemoryPressure::BackgroundDoc);
        }
    }

    /// Notifies the engine which document is currently foreground (`None` when on Home).
    /// Single-pane wrapper over [`Self::apply_session_demand`].
    pub fn doc_set_active(&self, doc_id: Option<u64>) {
        self.apply_session_demand(SessionDemand {
            focused_doc_id: doc_id,
            visible_doc_ids: doc_id.into_iter().collect(),
            preview_doc_ids: None,
        });
    }

    pub fn preview_doc_ids(&self) -> Vec<u64> {
        self.active_budget
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .preview_doc_ids
            .clone()
    }

    pub fn visible_doc_ids(&self) -> Vec<u64> {
        self.active_budget
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .visible_doc_ids
            .clone()
    }

    pub fn active_doc_id(&self) -> Option<u64> {
        self.active_budget
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .active_doc_id
    }

    pub fn scheduler_stats(&self) -> WorkBudgetStats {
        self.scheduler.stats()
    }

    /// Best-effort cache trim across open sessions and providers at the requested pressure level.
    pub fn trim_memory_level(&self, level: MemoryPressure) {
        // Directory snapshots are derived data: reclaim under pressure
        // before touching document sessions (EXP-03).
        match level {
            MemoryPressure::Critical => self.explorer_trim(true),
            MemoryPressure::Moderate => self.explorer_trim(false),
            MemoryPressure::BackgroundDoc => {}
        }
        let sessions: Vec<Arc<dyn DocumentSession>> = {
            let guard = self
                .sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let budget = self
                .active_budget
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let is_protected = |id: u64| {
                budget.active_doc_id == Some(id)
                    || budget.visible_doc_ids.contains(&id)
                    || budget.preview_doc_ids.contains(&id)
            };
            match level {
                MemoryPressure::Critical => {
                    guard.values().map(|s| Arc::clone(&s.session)).collect()
                }
                MemoryPressure::Moderate => guard
                    .iter()
                    .filter(|(&id, _)| !is_protected(id))
                    .map(|(_, s)| Arc::clone(&s.session))
                    .collect(),
                MemoryPressure::BackgroundDoc => budget
                    .mru
                    .iter()
                    .enumerate()
                    .filter(|&(idx, id)| idx >= WARM_SESSION_BUDGET && !is_protected(*id))
                    .filter_map(|(_, id)| guard.get(id).map(|s| Arc::clone(&s.session)))
                    .collect(),
            }
        };
        for session in sessions {
            session.trim_memory_level(level);
        }
        for provider in self.providers.iter() {
            provider.trim_memory_level(level);
        }
    }

    /// Best-effort cache trim across all active sessions and registered providers (e.g., on hide-to-tray).
    pub fn trim_memory(&self) {
        self.trim_memory_level(MemoryPressure::Critical);
    }
}

/// Registry of preference keys the shell may read/write, with the storage
/// scope each key belongs to. Unknown keys are rejected so arbitrary
/// key/value data cannot be persisted through the generic prefs IPC.
/// Namespaced extension keys (`ext.<name>`) are device-local and size-bounded
/// by the storage layer.
fn preference_scope_for_key(key: &str) -> Result<PreferenceScope, AppError> {
    let scope = match key {
        // Syncable user preferences.
        "theme"
        | "locale"
        | "default_fit_mode"
        | "reader_toc_side"
        | "pdf.lossless_render"
        | "image.wheel_action"
        | "epub_typography_defaults"
        | "epub_search_prefs"
        | "epub_autoscroll_prefs"
        | "structured_view_prefs"
        | "editor.prefs" => PreferenceScope::GlobalSync,
        // Device-bound state: paths/session, consent, hotkeys, tool settings.
        "workspace_session"
        | "notes.prefs"
        | "home.favorites"
        | "shortcuts.overrides"
        | "ad_privacy_consent"
        | "close_to_tray"
        | "record_recent_files"
        | "restore_session"
        | "snapshot_global_hotkey"
        | "snapshot_tool_settings"
        | "explorer_space_preview_enabled"
        | "update_check_prefs"
        | "explorer.quick_access"
        | "explorer.display_prefs" => PreferenceScope::DeviceLocal,
        _ if key.starts_with("ext.")
            && key.len() <= 128
            && key[4..].bytes().all(|b| {
                b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.' | b'-')
            }) =>
        {
            PreferenceScope::DeviceLocal
        }
        _ => return Err(AppError::internal("unknown_preference_key")),
    };
    Ok(scope)
}

#[cfg(test)]
mod registry_tests {
    use super::*;

    #[test]
    fn duplicate_request_id_supersedes_previous_and_cleanup_is_generation_scoped() {
        let registry = Arc::new(Mutex::new(TaskCancelRegistry::default()));
        let first = TaskCancelRegistry::register(&registry, 7);
        let second = TaskCancelRegistry::register(&registry, 7);
        assert!(first.is_cancelled(), "superseded task is cancelled");
        assert!(!second.is_cancelled());
        assert_eq!(TaskCancelRegistry::active_count(&registry), 1);
        // Completing the superseded task must not unregister the newer one.
        drop(first);
        assert_eq!(TaskCancelRegistry::active_count(&registry), 1);
        TaskCancelRegistry::cancel(&registry, 7);
        assert!(second.is_cancelled());
        drop(second);
        assert_eq!(TaskCancelRegistry::active_count(&registry), 0);
    }

    #[test]
    fn pre_cancel_is_consumed_once() {
        let registry = Arc::new(Mutex::new(TaskCancelRegistry::default()));
        TaskCancelRegistry::cancel(&registry, 9);
        let token = TaskCancelRegistry::register(&registry, 9);
        assert!(token.is_cancelled());
        drop(token);
        // A later task reusing the ID is not cancelled by the consumed request.
        let token2 = TaskCancelRegistry::register(&registry, 9);
        assert!(!token2.is_cancelled());
    }

    #[test]
    fn cancel_doc_cancels_only_that_documents_calls_and_unregisters_their_requests() {
        let registry = Arc::new(Mutex::new(TaskCancelRegistry::default()));
        let a_request = TaskCancelRegistry::register_scoped(&registry, 11, Some(1));
        let a_untracked = TaskCancelRegistry::register_scoped(&registry, 0, Some(1));
        let b_request = TaskCancelRegistry::register_scoped(&registry, 12, Some(2));
        let unbound = TaskCancelRegistry::register(&registry, 13);
        assert_eq!(TaskCancelRegistry::active_count(&registry), 3);
        assert_eq!(TaskCancelRegistry::doc_task_count(&registry, 1), 2);

        TaskCancelRegistry::cancel_doc(&registry, 1);
        assert!(a_request.is_cancelled());
        assert!(
            a_untracked.is_cancelled(),
            "calls without a request id are cancelled with their document"
        );
        assert!(!b_request.is_cancelled());
        assert!(!unbound.is_cancelled());
        assert_eq!(TaskCancelRegistry::doc_task_count(&registry, 1), 0);
        assert_eq!(
            TaskCancelRegistry::active_count(&registry),
            2,
            "the closed document's request id is unregistered at once"
        );

        // The closed document's tasks finishing later leave other bookkeeping intact.
        drop(a_request);
        drop(a_untracked);
        assert_eq!(TaskCancelRegistry::active_count(&registry), 2);
        assert_eq!(TaskCancelRegistry::doc_task_count(&registry, 2), 1);

        drop(b_request);
        drop(unbound);
        assert_eq!(TaskCancelRegistry::active_count(&registry), 0);
        assert_eq!(TaskCancelRegistry::doc_task_count(&registry, 2), 0);
    }

    #[test]
    fn finished_document_calls_leave_no_bookkeeping() {
        let registry = Arc::new(Mutex::new(TaskCancelRegistry::default()));
        let token = TaskCancelRegistry::register_scoped(&registry, 0, Some(5));
        assert_eq!(TaskCancelRegistry::doc_task_count(&registry, 5), 1);
        drop(token);
        assert!(registry.lock().unwrap().doc_tasks.is_empty());
        // Closing a document with nothing running is a no-op.
        TaskCancelRegistry::cancel_doc(&registry, 5);
        assert_eq!(TaskCancelRegistry::active_count(&registry), 0);
    }

    #[test]
    fn request_superseded_by_another_document_stays_with_its_new_owner() {
        let registry = Arc::new(Mutex::new(TaskCancelRegistry::default()));
        let first = TaskCancelRegistry::register_scoped(&registry, 7, Some(1));
        let second = TaskCancelRegistry::register_scoped(&registry, 7, Some(2));
        assert!(first.is_cancelled());
        assert!(!second.is_cancelled());
        // Closing the first document must not unregister request 7, now owned by document 2.
        TaskCancelRegistry::cancel_doc(&registry, 1);
        assert!(!second.is_cancelled());
        assert_eq!(TaskCancelRegistry::active_count(&registry), 1);
        TaskCancelRegistry::cancel(&registry, 7);
        assert!(second.is_cancelled());
    }

    #[test]
    fn pre_cancelled_document_call_is_born_cancelled_without_bookkeeping() {
        let registry = Arc::new(Mutex::new(TaskCancelRegistry::default()));
        TaskCancelRegistry::cancel(&registry, 21);
        let token = TaskCancelRegistry::register_scoped(&registry, 21, Some(3));
        assert!(token.is_cancelled());
        assert_eq!(TaskCancelRegistry::doc_task_count(&registry, 3), 0);
        assert_eq!(TaskCancelRegistry::active_count(&registry), 0);
    }

    #[test]
    fn preference_registry_scopes_and_rejects_unknown_keys() {
        assert_eq!(
            preference_scope_for_key("theme").unwrap(),
            PreferenceScope::GlobalSync
        );
        assert_eq!(
            preference_scope_for_key("workspace_session").unwrap(),
            PreferenceScope::DeviceLocal
        );
        assert_eq!(
            preference_scope_for_key("home.favorites").unwrap(),
            PreferenceScope::DeviceLocal
        );
        assert_eq!(
            preference_scope_for_key("editor.prefs").unwrap(),
            PreferenceScope::GlobalSync
        );
        assert_eq!(
            preference_scope_for_key("notes.prefs").unwrap(),
            PreferenceScope::DeviceLocal
        );
        assert!(preference_scope_for_key("home.unknown").is_err());
        assert_eq!(
            preference_scope_for_key("shortcuts.overrides").unwrap(),
            PreferenceScope::DeviceLocal
        );
        assert_eq!(
            preference_scope_for_key("update_check_prefs").unwrap(),
            PreferenceScope::DeviceLocal
        );
        // Viewer-level behaviour toggles the desktop shell persists must stay registered,
        // otherwise prefs_get/prefs_set reject them and the choice is silently lost.
        for key in [
            "pdf.lossless_render",
            "image.wheel_action",
            "epub_autoscroll_prefs",
        ] {
            assert_eq!(
                preference_scope_for_key(key).unwrap(),
                PreferenceScope::GlobalSync,
                "{key} must be a registered syncable preference"
            );
        }
        assert_eq!(
            preference_scope_for_key("ext.my_feature").unwrap(),
            PreferenceScope::DeviceLocal
        );
        assert!(preference_scope_for_key("arbitrary_key").is_err());
        assert!(preference_scope_for_key("../../etc/passwd").is_err());
        assert!(preference_scope_for_key("").is_err());
    }
}
