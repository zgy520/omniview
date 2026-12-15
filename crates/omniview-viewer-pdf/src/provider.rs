use crate::worker::{PdfWorkerConfig, PdfWorkerRegistry};
use crate::{GlobalPdfRenderCache, PdfViewerSession};
use omniview_core::{
    AppError, CancelToken, DocumentProvider, DocumentSession, OpenRequest, PluginResolver,
    WorkPriority, WorkScheduler,
};
use std::sync::{Arc, Mutex};

pub const PDFIUM_PLUGIN_ID: &str = "omniview.viewer.pdfium";

pub(crate) struct PdfPrefetchJob {
    session: Arc<PdfViewerSession>,
    page_indices: Vec<u32>,
    scale: f32,
    rotation_deg: u16,
    lossless: bool,
    cancel: CancelToken,
}

#[derive(Default)]
pub(crate) struct PdfPrefetchSlot {
    pending: Option<PdfPrefetchJob>,
    worker_running: bool,
}

impl PdfPrefetchSlot {
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn schedule(
        slot_arc: &Arc<Mutex<Self>>,
        scheduler: Option<&Arc<WorkScheduler>>,
        doc_id: Option<u64>,
        session: Arc<PdfViewerSession>,
        page_indices: Vec<u32>,
        scale: f32,
        rotation_deg: u16,
        lossless: bool,
    ) {
        if page_indices.is_empty() {
            return;
        }
        let cancel = session.reset_prefetch_token();
        if let Some(sched) = scheduler {
            let cancel_job = cancel.clone();
            let _ = sched.submit_for_doc(doc_id, WorkPriority::Prefetch, Some(cancel), move || {
                session.prefetch_pages_with_options(
                    &page_indices,
                    scale,
                    rotation_deg,
                    lossless,
                    &cancel_job,
                );
            });
            return;
        }
        let should_spawn = {
            let mut slot = slot_arc
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if let Some(prev) = slot.pending.take() {
                prev.cancel.cancel();
            }
            slot.pending = Some(PdfPrefetchJob {
                session,
                page_indices,
                scale,
                rotation_deg,
                lossless,
                cancel,
            });
            if slot.worker_running {
                false
            } else {
                slot.worker_running = true;
                true
            }
        };
        if should_spawn {
            let worker_slot = Arc::clone(slot_arc);
            std::thread::spawn(move || loop {
                let job = {
                    let mut slot = worker_slot
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner());
                    match slot.pending.take() {
                        Some(j) => j,
                        None => {
                            slot.worker_running = false;
                            return;
                        }
                    }
                };
                job.session.prefetch_pages_with_options(
                    &job.page_indices,
                    job.scale,
                    job.rotation_deg,
                    job.lossless,
                    &job.cancel,
                );
            });
        }
    }
}

pub struct PdfViewerProvider {
    plugin_resolver: Option<Arc<dyn PluginResolver>>,
    render_cache: Arc<GlobalPdfRenderCache>,
    prefetch_slot: Arc<Mutex<PdfPrefetchSlot>>,
    scheduler: Option<Arc<WorkScheduler>>,
    worker_config: Option<PdfWorkerConfig>,
    worker_registry: Arc<PdfWorkerRegistry>,
}

impl PdfViewerProvider {
    pub fn new(plugin_resolver: Option<Arc<dyn PluginResolver>>) -> Self {
        Self {
            plugin_resolver,
            render_cache: GlobalPdfRenderCache::default_shared(),
            prefetch_slot: Arc::new(Mutex::new(PdfPrefetchSlot::default())),
            scheduler: None,
            worker_config: None,
            worker_registry: Arc::new(PdfWorkerRegistry::new(6, None)),
        }
    }

    pub fn with_scheduler(mut self, scheduler: Arc<WorkScheduler>) -> Self {
        self.scheduler = Some(scheduler);
        self
    }

    pub fn with_worker_config(mut self, config: PdfWorkerConfig) -> Self {
        let max_active = config.max_active_workers;
        let idle_ttl = config.idle_ttl;
        self.worker_config = Some(config);
        self.worker_registry = Arc::new(PdfWorkerRegistry::new(max_active, idle_ttl));
        self
    }

    pub fn active_worker_count(&self) -> usize {
        self.worker_registry.active_count()
    }
}

impl DocumentProvider for PdfViewerProvider {
    fn id(&self) -> &'static str {
        "omniview.viewer.pdf"
    }

    fn viewer_kind(&self) -> &'static str {
        "pdf"
    }

    fn sniff_magic(&self, header: &[u8], _ext: Option<&str>) -> Option<String> {
        if header.starts_with(b"%PDF-") {
            Some("pdf".into())
        } else {
            None
        }
    }

    fn match_extension(&self, ext: &str) -> Option<String> {
        (ext == "pdf").then(|| "pdf".into())
    }

    fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
        let entry_path = self
            .plugin_resolver
            .as_ref()
            .and_then(|r| r.resolve_verified_entry(PDFIUM_PLUGIN_ID).ok());
        let mut session = PdfViewerSession::open_with_worker(
            Arc::clone(&req.handle),
            req.display_name.to_string(),
            entry_path.as_deref(),
            Arc::clone(&self.render_cache),
            self.worker_config.clone(),
            Some(Arc::clone(&self.worker_registry)),
        )?;
        session.set_runtime_hooks(
            self.plugin_resolver.as_ref().map(Arc::clone),
            Arc::clone(&self.prefetch_slot),
            self.scheduler.as_ref().map(Arc::clone),
        );
        Ok(Arc::new(session))
    }

    fn trim_memory(&self) {
        self.render_cache.clear();
        self.worker_registry.hibernate_all_idle();
    }
}
