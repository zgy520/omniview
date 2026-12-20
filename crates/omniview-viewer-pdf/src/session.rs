use crate::link_repair::{DocumentLinkContext, RawExtractedLink};
use crate::pdfium_ffi::{normalize_rotation_code, OpenPdfError, PdfiumDoc};
use crate::precheck::{validate_pdf_stream, validate_pdf_structure};
use crate::provider::{PdfPrefetchSlot, PDFIUM_PLUGIN_ID};
use crate::scheduler::{PdfiumScheduler, RenderPriority};
use crate::signature::{scan_signatures, PdfSignatureInfo};
use crate::worker::{
    HibernateReason, PdfWorkerClient, PdfWorkerConfig, PdfWorkerLifecycle, PdfWorkerRegistry,
    WorkerOpenOutcome,
};
use omniview_core::{
    AppError, AssetPayload, AssetProvider, CancelToken, DocumentCapabilities, DocumentMetadata,
    DocumentSession, EventSink, InvokeContext, OutlineNode, PluginResolver, ResourceHandle,
    TextChunk,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::io::{Read, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const MAX_RENDER_CACHE_BYTES: usize = 64 * 1024 * 1024;
const DEFAULT_GLOBAL_RENDER_CACHE_BYTES: usize = 64 * 1024 * 1024;
const MAX_BITMAP_DIM_F: f32 = 4096.0;
const MAX_TEXT_CACHE_PAGES: usize = 64;
const MAX_TEXT_CACHE_BYTES: usize = 16 * 1024 * 1024;
const INITIAL_PAGE_METRICS_LIMIT: u32 = 32;
const MAX_CONTENT_BOX_CACHE_PAGES: usize = 256;
const MAX_LINKS_CACHE_PAGES: usize = 128;
const MAX_ANNOTATIONS_CACHE_PAGES: usize = 128;
const STREAMING_THRESHOLD_BYTES: u64 = 4 * 1024 * 1024;
const MAX_PDF_STREAM_BYTES: u64 = 2 * 1024 * 1024 * 1024 - 1;
/// Worker binary frames are capped at 128 MiB; a non-local PDF sent to the
/// worker from memory must stay within that bound instead of being read
/// without limit first.
const MAX_PDF_MEMORY_TRANSFER_BYTES: u64 = 128 * 1024 * 1024;

static NEXT_PDF_SESSION_ID: AtomicU64 = AtomicU64::new(1);

pub const GET_INFO_ACTION: &str = "pdf.get_info";
pub const GET_INITIAL_INFO_ACTION: &str = "pdf.get_initial_info";
pub const GET_DOCUMENT_DETAILS_ACTION: &str = "pdf.get_document_details";
pub const LIST_ALL_ANNOTATIONS_ACTION: &str = "pdf.list_all_annotations";
pub const GET_SIGNATURES_ACTION: &str = "pdf.get_signatures";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfPageMetric {
    pub page_index: u32,
    pub width_pt: f32,
    pub height_pt: f32,
    #[serde(default)]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfOutlineItem {
    pub title: String,
    pub level: u16,
    #[serde(default)]
    pub page_index: Option<u32>,
    #[serde(default)]
    pub target_y: Option<f32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfDocumentMetadata {
    pub title: Option<String>,
    pub author: Option<String>,
    pub subject: Option<String>,
    pub keywords: Option<String>,
    pub creator: Option<String>,
    pub producer: Option<String>,
    pub creation_date: Option<String>,
    pub mod_date: Option<String>,
    pub pdf_version: Option<String>,
    pub permissions: u32,
    pub encrypted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfAttachmentItem {
    pub index: u32,
    pub name: String,
    pub size_bytes: u64,
    #[serde(default)]
    pub modified_date: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfDocumentInfo {
    pub plugin_installed: bool,
    pub password_required: bool,
    pub page_count: u32,
    pub title: String,
    pub pages: Vec<PdfPageMetric>,
    pub outline: Vec<PdfOutlineItem>,
    #[serde(default)]
    pub metadata: PdfDocumentMetadata,
    #[serde(default)]
    pub attachments: Vec<PdfAttachmentItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfInitialInfo {
    pub plugin_installed: bool,
    pub password_required: bool,
    pub page_count: u32,
    pub title: String,
    pub initial_pages: Vec<PdfPageMetric>,
    pub encrypted: bool,
    pub details_complete: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfDocumentDetails {
    pub page_count: u32,
    pub pages: Vec<PdfPageMetric>,
    pub outline: Vec<PdfOutlineItem>,
    #[serde(default)]
    pub metadata: PdfDocumentMetadata,
    #[serde(default)]
    pub attachments: Vec<PdfAttachmentItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "target_kind", rename_all = "snake_case")]
pub enum PdfLinkTarget {
    InternalPage {
        page_index: u32,
        #[serde(default)]
        target_y: Option<f32>,
    },
    ExternalUri {
        uri: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfPageLink {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub target: PdfLinkTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfPageAnnotation {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub kind: String,
    pub contents: String,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub modified_date: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfDocumentAnnotationItem {
    pub page_index: u32,
    pub annot_index: u32,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    pub kind: String,
    pub contents: String,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub modified_date: Option<String>,
}

#[derive(Debug, Clone)]
pub struct PdfRenderedPrintPage {
    pub width: u32,
    pub height: u32,
    pub width_pt: f32,
    pub height_pt: f32,
    pub bgra: Vec<u8>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfSearchMatchRect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfSearchMatch {
    pub page_index: u32,
    pub rects: Vec<PdfSearchMatchRect>,
    pub snippet_before: String,
    pub snippet_match: String,
    pub snippet_after: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfSearchResponse {
    pub total_matches: usize,
    pub truncated: bool,
    pub matches: Vec<PdfSearchMatch>,
    #[serde(default)]
    pub scanned_no_text: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfSearchProgress {
    pub scanned_pages: u32,
    pub total_pages: u32,
    pub matches: Vec<PdfSearchMatch>,
    pub truncated: bool,
    pub done: bool,
}

impl PdfSearchProgress {
    pub const TOPIC: &'static str = "search_progress";
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfContentBox {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl PdfContentBox {
    pub fn full() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            w: 1.0,
            h: 1.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfTextSpan {
    pub text: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    /// Intrinsic clockwise text orientation in degrees (`0`, `90`, `180`, `270`) derived from the page `/Rotate`.
    #[serde(default)]
    pub angle_deg: u16,
}

/// Normalized `[0.0, 1.0]` sub-page crop region for high-zoom viewport rendering (Scheme A).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct PdfRenderCrop {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

#[derive(Debug, Clone, Copy)]
pub struct PdfRenderRequest {
    pub page_index: u32,
    pub scale: f32,
    pub rotation_deg: u16,
    pub crop: Option<PdfRenderCrop>,
    pub priority: RenderPriority,
    pub lossless: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct QuantizedCrop {
    x: u16,
    y: u16,
    w: u16,
    h: u16,
}

impl QuantizedCrop {
    fn from_crop(crop: PdfRenderCrop) -> Self {
        let q = |v: f32| (v.clamp(0.0, 1.0) * 1000.0).round() as u16;
        Self {
            x: q(crop.x),
            y: q(crop.y),
            w: q(crop.w),
            h: q(crop.h),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct RenderKey {
    page_index: u32,
    scale_milli: u32,
    rotation_code: u8,
    crop: Option<QuantizedCrop>,
    lossless: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct GlobalRenderKey {
    session_id: u64,
    key: RenderKey,
}

struct CachedEncodedPage {
    bytes: Arc<[u8]>,
    mime: &'static str,
}

struct PagePngLruCache {
    map: HashMap<GlobalRenderKey, CachedEncodedPage>,
    order: VecDeque<GlobalRenderKey>,
    total_bytes: usize,
    budget_bytes: usize,
}

impl PagePngLruCache {
    fn new(budget_bytes: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            budget_bytes,
        }
    }

    fn contains(&self, key: GlobalRenderKey) -> bool {
        self.map.contains_key(&key)
    }

    fn get(&mut self, key: GlobalRenderKey) -> Option<(Arc<[u8]>, &'static str)> {
        if let Some(hit) = self.map.get(&key) {
            let out = (Arc::clone(&hit.bytes), hit.mime);
            if let Some(pos) = self.order.iter().position(|&k| k == key) {
                self.order.remove(pos);
            }
            self.order.push_back(key);
            return Some(out);
        }
        None
    }

    fn insert(&mut self, key: GlobalRenderKey, bytes: Arc<[u8]>, mime: &'static str) {
        let len = bytes.len();
        if len > self.budget_bytes {
            return;
        }
        if let Some(old) = self.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes.len());
            if let Some(pos) = self.order.iter().position(|&k| k == key) {
                self.order.remove(pos);
            }
        }
        while self.total_bytes + len > self.budget_bytes {
            let Some(evict) = self.order.pop_front() else {
                break;
            };
            if let Some(ev_entry) = self.map.remove(&evict) {
                self.total_bytes = self.total_bytes.saturating_sub(ev_entry.bytes.len());
            }
        }
        self.total_bytes += len;
        self.map.insert(key, CachedEncodedPage { bytes, mime });
        self.order.push_back(key);
    }

    fn evict_session(&mut self, session_id: u64) {
        self.order.retain(|k| k.session_id != session_id);
        let mut removed_bytes = 0usize;
        self.map.retain(|k, v| {
            if k.session_id == session_id {
                removed_bytes = removed_bytes.saturating_add(v.bytes.len());
                false
            } else {
                true
            }
        });
        self.total_bytes = self.total_bytes.saturating_sub(removed_bytes);
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

enum InFlightState {
    Running,
    Done(Result<(Arc<[u8]>, &'static str), AppError>),
}

struct InFlightRender {
    state: Mutex<InFlightState>,
    cvar: Condvar,
}

enum SingleFlightTicket {
    Leader(Arc<InFlightRender>),
    Follower(Arc<InFlightRender>),
}

struct InFlightGuard<'a> {
    cache: &'a GlobalPdfRenderCache,
    key: GlobalRenderKey,
    slot: Arc<InFlightRender>,
    completed: bool,
}

impl<'a> InFlightGuard<'a> {
    fn complete(mut self, result: Result<(Arc<[u8]>, &'static str), AppError>) {
        self.completed = true;
        self.cache.finish_in_flight(self.key, &self.slot, result);
    }
}

impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        if !self.completed {
            self.cache.finish_in_flight(
                self.key,
                &self.slot,
                Err(AppError::internal("render_aborted")),
            );
        }
    }
}

/// Shared multi-tab PDF page render LRU cache enforcing a global memory budget across all open PDFs,
/// with per-key in-flight single-flight deduplication.
pub struct GlobalPdfRenderCache {
    inner: Mutex<PagePngLruCache>,
    in_flight: Mutex<HashMap<GlobalRenderKey, Arc<InFlightRender>>>,
}

impl GlobalPdfRenderCache {
    pub fn new(budget_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(PagePngLruCache::new(budget_bytes)),
            in_flight: Mutex::new(HashMap::new()),
        }
    }

    pub fn default_shared() -> Arc<Self> {
        Arc::new(Self::new(DEFAULT_GLOBAL_RENDER_CACHE_BYTES))
    }

    pub fn total_bytes(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .total_bytes
    }

    pub fn entry_count(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .map
            .len()
    }

    pub fn evict_session(&self, session_id: u64) {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .evict_session(session_id);
        self.in_flight
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|k, _| k.session_id != session_id);
    }

    pub fn clear(&self) {
        self.inner.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }

    fn contains(&self, key: GlobalRenderKey) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .contains(key)
    }

    fn is_cached_or_in_flight(&self, key: GlobalRenderKey) -> bool {
        if self.contains(key) {
            return true;
        }
        self.in_flight
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .contains_key(&key)
    }

    fn get(&self, key: GlobalRenderKey) -> Option<(Arc<[u8]>, &'static str)> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(key)
    }

    fn insert(&self, key: GlobalRenderKey, bytes: Arc<[u8]>, mime: &'static str) {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(key, bytes, mime);
    }

    fn begin_or_join(&self, key: GlobalRenderKey) -> SingleFlightTicket {
        let mut map = self.in_flight.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = map.get(&key) {
            return SingleFlightTicket::Follower(Arc::clone(existing));
        }
        let slot = Arc::new(InFlightRender {
            state: Mutex::new(InFlightState::Running),
            cvar: Condvar::new(),
        });
        map.insert(key, Arc::clone(&slot));
        SingleFlightTicket::Leader(slot)
    }

    fn finish_in_flight(
        &self,
        key: GlobalRenderKey,
        slot: &Arc<InFlightRender>,
        result: Result<(Arc<[u8]>, &'static str), AppError>,
    ) {
        {
            let mut map = self.in_flight.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(cur) = map.get(&key) {
                if Arc::ptr_eq(cur, slot) {
                    map.remove(&key);
                }
            }
        }
        {
            let mut st = slot.state.lock().unwrap_or_else(|p| p.into_inner());
            *st = InFlightState::Done(result);
        }
        slot.cvar.notify_all();
    }

    fn get_or_render_with<F>(
        &self,
        key: GlobalRenderKey,
        cache_result: bool,
        cancel: &CancelToken,
        render_fn: F,
    ) -> Result<(Arc<[u8]>, &'static str), AppError>
    where
        F: Fn() -> Result<(Vec<u8>, &'static str), AppError>,
    {
        loop {
            if cancel.is_cancelled() {
                return Err(AppError::internal("cancelled"));
            }
            if let Some((hit_bytes, hit_mime)) = self.get(key) {
                return Ok((hit_bytes, hit_mime));
            }
            match self.begin_or_join(key) {
                SingleFlightTicket::Leader(slot) => {
                    let guard = InFlightGuard {
                        cache: self,
                        key,
                        slot: Arc::clone(&slot),
                        completed: false,
                    };
                    let outcome = match render_fn() {
                        Ok((encoded_vec, mime)) => {
                            let encoded: Arc<[u8]> = Arc::from(encoded_vec);
                            if cache_result {
                                self.insert(key, Arc::clone(&encoded), mime);
                            }
                            Ok((encoded, mime))
                        }
                        Err(e) => Err(e),
                    };
                    guard.complete(outcome.clone());
                    return outcome;
                }
                SingleFlightTicket::Follower(slot) => {
                    let mut st = slot.state.lock().unwrap_or_else(|p| p.into_inner());
                    let retry_after_leader_cancel = loop {
                        match &*st {
                            InFlightState::Done(res) => {
                                let is_leader_cancel = res.as_ref().is_err_and(|e| {
                                    e.params
                                        .get("detail")
                                        .and_then(|v| v.as_str())
                                        .is_some_and(|d| d == "cancelled" || d == "render_aborted")
                                });
                                if is_leader_cancel && !cancel.is_cancelled() {
                                    break true;
                                }
                                return res.clone();
                            }
                            InFlightState::Running => {
                                if cancel.is_cancelled() {
                                    return Err(AppError::internal("cancelled"));
                                }
                                let (next, _) = slot
                                    .cvar
                                    .wait_timeout(st, Duration::from_millis(15))
                                    .unwrap_or_else(|p| p.into_inner());
                                st = next;
                            }
                        }
                    };
                    if retry_after_leader_cancel {
                        continue;
                    }
                }
            }
        }
    }
}

struct BoundedPageLru<T: Clone> {
    map: HashMap<u32, T>,
    order: VecDeque<u32>,
    max_pages: usize,
}

impl<T: Clone> BoundedPageLru<T> {
    fn new(max_pages: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            max_pages: max_pages.max(1),
        }
    }

    fn get(&mut self, page_index: u32) -> Option<T> {
        if let Some(hit) = self.map.get(&page_index).cloned() {
            if let Some(pos) = self.order.iter().position(|&k| k == page_index) {
                self.order.remove(pos);
            }
            self.order.push_back(page_index);
            return Some(hit);
        }
        None
    }

    fn insert(&mut self, page_index: u32, value: T) {
        if self.map.contains_key(&page_index) {
            if let Some(pos) = self.order.iter().position(|&k| k == page_index) {
                self.order.remove(pos);
            }
        } else if self.order.len() >= self.max_pages {
            if let Some(evict) = self.order.pop_front() {
                self.map.remove(&evict);
            }
        }
        self.map.insert(page_index, value);
        self.order.push_back(page_index);
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
    }
}

struct BoundedBytePageLru<T: Clone> {
    map: HashMap<u32, (T, usize)>,
    order: VecDeque<u32>,
    total_bytes: usize,
    max_pages: usize,
    max_bytes: usize,
}

impl<T: Clone> BoundedBytePageLru<T> {
    fn new(max_pages: usize, max_bytes: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            max_pages: max_pages.max(1),
            max_bytes: max_bytes.max(1),
        }
    }

    fn get(&mut self, page_index: u32) -> Option<T> {
        if let Some((hit, _)) = self.map.get(&page_index) {
            let cloned = hit.clone();
            if let Some(pos) = self.order.iter().position(|&k| k == page_index) {
                self.order.remove(pos);
            }
            self.order.push_back(page_index);
            return Some(cloned);
        }
        None
    }

    fn insert(&mut self, page_index: u32, value: T, size_bytes: usize) {
        let clamped_bytes = size_bytes.max(1);
        if let Some((_, old_bytes)) = self.map.remove(&page_index) {
            self.total_bytes = self.total_bytes.saturating_sub(old_bytes);
            if let Some(pos) = self.order.iter().position(|&k| k == page_index) {
                self.order.remove(pos);
            }
        }
        if clamped_bytes > self.max_bytes {
            return;
        }
        while (self.order.len() >= self.max_pages
            || self.total_bytes.saturating_add(clamped_bytes) > self.max_bytes)
            && !self.order.is_empty()
        {
            if let Some(evict) = self.order.pop_front() {
                if let Some((_, evicted_bytes)) = self.map.remove(&evict) {
                    self.total_bytes = self.total_bytes.saturating_sub(evicted_bytes);
                }
            }
        }
        self.map.insert(page_index, (value, clamped_bytes));
        self.order.push_back(page_index);
        self.total_bytes = self.total_bytes.saturating_add(clamped_bytes);
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

fn estimate_text_spans_bytes(spans: &[PdfTextSpan]) -> usize {
    spans
        .iter()
        .map(|span| span.text.len().saturating_add(64))
        .sum::<usize>()
        .max(64)
}

enum LockedBacking {
    Memory(Vec<u8>),
    #[allow(dead_code)]
    Stream {
        total_len: u64,
    },
}

#[derive(Clone)]
enum PdfBackend {
    InProcess(Arc<PdfiumDoc>),
    OutOfProcess(Arc<PdfWorkerClient>),
}

type PdfSummaryTuple = (
    Vec<PdfPageMetric>,
    Vec<PdfOutlineItem>,
    Vec<PdfAttachmentItem>,
    PdfDocumentMetadata,
);

impl PdfBackend {
    fn is_streaming(&self) -> bool {
        match self {
            Self::InProcess(doc) => doc.is_streaming(),
            Self::OutOfProcess(client) => client.is_streaming(),
        }
    }

    fn is_alive(&self) -> bool {
        match self {
            Self::InProcess(_) => true,
            Self::OutOfProcess(client) => client.is_alive(),
        }
    }

    fn has_high_priority_waiter(&self) -> bool {
        match self {
            Self::InProcess(_) => PdfiumScheduler::global().has_high_priority_waiter(),
            Self::OutOfProcess(client) => client.has_high_priority_in_flight(),
        }
    }

    fn shutdown_worker(&self) {
        if let Self::OutOfProcess(client) = self {
            client.shutdown();
        }
    }

    fn get_summary(&self) -> Result<PdfSummaryTuple, AppError> {
        match self {
            Self::InProcess(doc) => {
                let pages = doc.page_metrics()?;
                let outline = doc.outline_with_metrics(&pages)?;
                let attachments = doc.list_attachments().unwrap_or_default();
                let metadata = doc.metadata()?;
                Ok((pages, outline, attachments, metadata))
            }
            Self::OutOfProcess(client) => {
                let summary = client.get_summary()?;
                Ok((
                    summary.pages,
                    summary.outline,
                    summary.attachments,
                    summary.metadata,
                ))
            }
        }
    }

    fn get_initial_info(
        &self,
        max_initial_pages: u32,
    ) -> Result<(u32, Vec<PdfPageMetric>), AppError> {
        match self {
            Self::InProcess(doc) => doc.initial_page_metrics(max_initial_pages),
            Self::OutOfProcess(client) => {
                let summary = client.get_initial_info(max_initial_pages)?;
                Ok((summary.page_count, summary.initial_pages))
            }
        }
    }

    fn get_document_details(&self, cancel: &CancelToken) -> Result<PdfSummaryTuple, AppError> {
        match self {
            Self::InProcess(doc) => {
                let pages = doc.page_metrics_cancellable(cancel)?;
                if cancel.is_cancelled() {
                    return Err(AppError::internal("pdf details cancelled"));
                }
                let outline = doc.outline_with_metrics_cancellable(&pages, cancel)?;
                if cancel.is_cancelled() {
                    return Err(AppError::internal("pdf details cancelled"));
                }
                let attachments = doc.list_attachments().unwrap_or_default();
                if cancel.is_cancelled() {
                    return Err(AppError::internal("pdf details cancelled"));
                }
                let metadata = doc.metadata()?;
                Ok((pages, outline, attachments, metadata))
            }
            Self::OutOfProcess(client) => {
                let summary = client.get_document_details(cancel)?;
                Ok((
                    summary.pages,
                    summary.outline,
                    summary.attachments,
                    summary.metadata,
                ))
            }
        }
    }

    fn page_metrics(&self) -> Result<Vec<PdfPageMetric>, AppError> {
        match self {
            Self::InProcess(doc) => doc.page_metrics(),
            Self::OutOfProcess(client) => client.page_metrics(),
        }
    }

    fn outline_with_metrics(
        &self,
        pages: &[PdfPageMetric],
    ) -> Result<Vec<PdfOutlineItem>, AppError> {
        match self {
            Self::InProcess(doc) => doc.outline_with_metrics(pages),
            Self::OutOfProcess(client) => client.outline_with_metrics(pages),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn render_page_encoded(
        &self,
        page_index: u32,
        scale: f32,
        rotation_deg: u16,
        crop: Option<PdfRenderCrop>,
        priority: RenderPriority,
        lossless: bool,
        cancel: &CancelToken,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        match self {
            Self::InProcess(doc) => doc.render_page_encoded(
                page_index,
                scale,
                rotation_deg,
                crop,
                priority,
                lossless,
                cancel,
            ),
            Self::OutOfProcess(client) => client.render_page_encoded(
                page_index,
                scale,
                rotation_deg,
                crop,
                priority,
                lossless,
                cancel,
            ),
        }
    }

    fn extract_page_text_spans(&self, page_index: u32) -> Result<Vec<PdfTextSpan>, AppError> {
        match self {
            Self::InProcess(doc) => doc.extract_page_text_spans(page_index),
            Self::OutOfProcess(client) => client.extract_page_text_spans(page_index),
        }
    }

    fn compute_page_content_box(&self, page_index: u32) -> Result<PdfContentBox, AppError> {
        match self {
            Self::InProcess(doc) => doc.compute_page_content_box(page_index),
            Self::OutOfProcess(client) => client.compute_page_content_box(page_index),
        }
    }

    fn extract_page_links_with_text(
        &self,
        page_index: u32,
    ) -> Result<Vec<RawExtractedLink>, AppError> {
        match self {
            Self::InProcess(doc) => doc.extract_page_links_with_text(page_index),
            Self::OutOfProcess(client) => client.extract_page_links_with_text(page_index),
        }
    }

    fn extract_page_annotations(
        &self,
        page_index: u32,
    ) -> Result<Vec<PdfPageAnnotation>, AppError> {
        match self {
            Self::InProcess(doc) => doc.extract_page_annotations(page_index),
            Self::OutOfProcess(client) => client.extract_page_annotations(page_index),
        }
    }

    fn extract_attachment(&self, index: u32) -> Result<(String, Vec<u8>), AppError> {
        match self {
            Self::InProcess(doc) => doc.extract_attachment(index),
            Self::OutOfProcess(client) => client.extract_attachment(index),
        }
    }

    fn render_page_bgra_for_print(
        &self,
        page_index: u32,
        max_dim_px: u32,
        cancel: &CancelToken,
    ) -> Result<PdfRenderedPrintPage, AppError> {
        match self {
            Self::InProcess(doc) => doc.render_page_bgra_for_print(page_index, max_dim_px, cancel),
            Self::OutOfProcess(client) => {
                client.render_page_bgra_for_print(page_index, max_dim_px, cancel)
            }
        }
    }

    fn search_document_detailed(
        &self,
        query: &str,
        case_sensitive: bool,
        whole_word: bool,
        cancel: &CancelToken,
    ) -> Result<PdfSearchResponse, AppError> {
        match self {
            Self::InProcess(doc) => {
                doc.search_document_detailed(query, case_sensitive, whole_word, cancel)
            }
            Self::OutOfProcess(client) => client.search_document_detailed_streaming(
                query,
                case_sensitive,
                whole_word,
                cancel,
                None,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn search_document_detailed_streaming(
        &self,
        query: &str,
        case_sensitive: bool,
        whole_word: bool,
        cancel: &CancelToken,
        stream_ctx: Option<(u64, u64, &dyn EventSink)>,
    ) -> Result<PdfSearchResponse, AppError> {
        match self {
            Self::InProcess(doc) => doc.search_document_detailed_streaming(
                query,
                case_sensitive,
                whole_word,
                cancel,
                stream_ctx,
            ),
            Self::OutOfProcess(client) => client.search_document_detailed_streaming(
                query,
                case_sensitive,
                whole_word,
                cancel,
                stream_ctx,
            ),
        }
    }

    fn search_document(
        &self,
        query: &str,
        case_sensitive: bool,
        doc_id: u64,
        request_id: u64,
        cancel: &CancelToken,
        sink: &dyn EventSink,
    ) -> Result<usize, AppError> {
        match self {
            Self::InProcess(doc) => {
                doc.search_document(query, case_sensitive, doc_id, request_id, cancel, sink)
            }
            Self::OutOfProcess(client) => {
                client.search_document(query, case_sensitive, doc_id, request_id, cancel, sink)
            }
        }
    }
}

enum PdfState {
    PendingPlugin,
    Locked {
        library_path: PathBuf,
        backing: LockedBacking,
    },
    Dormant {
        library_path: PathBuf,
        #[allow(dead_code)]
        is_streaming: bool,
    },
    Ready {
        backend: PdfBackend,
        library_path: PathBuf,
    },
}

#[derive(Default)]
struct WorkerActivity {
    in_flight: usize,
    hibernating: bool,
}

struct SessionWorkerController {
    session_id: u64,
    state: Mutex<PdfState>,
    /// Document property: it needed a password to open. Drives metadata and
    /// re-locking on hibernate/crash; it is NOT a permanent lifecycle pin.
    document_encrypted: AtomicBool,
    worker_registry: Option<Arc<PdfWorkerRegistry>>,
    activity: Mutex<WorkerActivity>,
    activity_cv: Condvar,
    last_used: Mutex<Instant>,
}

/// RAII request-activity marker. While alive, the worker counts as busy and
/// cannot be hibernated by idle TTL, LRU capacity, or memory trim. Dropping
/// it touches the registry (fresh `last_used`, trim re-run) before the busy
/// count drops, so a just-finished long request is never instantly reaped.
struct WorkerActivityGuard {
    controller: Arc<SessionWorkerController>,
}

impl Drop for WorkerActivityGuard {
    fn drop(&mut self) {
        self.controller.mark_used();
        self.controller.touch_if_out_of_process();
        let mut activity = self
            .controller
            .activity
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        activity.in_flight = activity.in_flight.saturating_sub(1);
        self.controller.activity_cv.notify_all();
    }
}

impl SessionWorkerController {
    fn mark_used(&self) {
        *self.last_used.lock().unwrap_or_else(|p| p.into_inner()) = Instant::now();
    }

    fn touch_if_out_of_process(self: &Arc<Self>) {
        self.mark_used();
        let registered = {
            let guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            matches!(
                &*guard,
                PdfState::Ready {
                    backend: PdfBackend::OutOfProcess(_),
                    ..
                }
            )
        };
        if registered {
            if let Some(reg) = &self.worker_registry {
                let lifecycle: Arc<dyn PdfWorkerLifecycle> = Arc::clone(self) as _;
                reg.touch(self.session_id, &lifecycle);
            }
        }
    }

    /// Begin a request: wait out any in-progress hibernation, then count as
    /// busy and touch the registry (request-start `last_used` refresh).
    fn begin_activity(self: &Arc<Self>) -> WorkerActivityGuard {
        {
            let mut activity = self.activity.lock().unwrap_or_else(|p| p.into_inner());
            while activity.hibernating {
                activity = self
                    .activity_cv
                    .wait(activity)
                    .unwrap_or_else(|p| p.into_inner());
            }
            activity.in_flight += 1;
            self.mark_used();
        }
        self.touch_if_out_of_process();
        WorkerActivityGuard {
            controller: Arc::clone(self),
        }
    }

    fn handle_dead_client(&self, dead_client: &Arc<PdfWorkerClient>) {
        let to_shutdown = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            match &*guard {
                PdfState::Ready {
                    backend: PdfBackend::OutOfProcess(cur),
                    library_path,
                } if Arc::ptr_eq(cur, dead_client) || !cur.is_alive() => {
                    let lib = library_path.clone();
                    let streaming = cur.is_streaming();
                    let cur_clone = Arc::clone(cur);
                    if self.document_encrypted.load(Ordering::Acquire) {
                        *guard = PdfState::Locked {
                            library_path: lib,
                            backing: LockedBacking::Stream { total_len: 0 },
                        };
                    } else {
                        *guard = PdfState::Dormant {
                            library_path: lib,
                            is_streaming: streaming,
                        };
                    }
                    Some(cur_clone)
                }
                _ => None,
            }
        };
        if let Some(reg) = &self.worker_registry {
            reg.remove(self.session_id);
        }
        if let Some(client) = to_shutdown {
            client.shutdown();
        }
    }
}

impl PdfWorkerLifecycle for SessionWorkerController {
    fn in_flight_requests(&self) -> usize {
        self.activity
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .in_flight
    }

    fn idle_ttl_eligible(&self) -> bool {
        // Gentle TTL keeps password-unlocked workers alive so a reader is
        // not interrupted by a password prompt after 180s on one page.
        // Capacity pressure and explicit trim can still reclaim them.
        !self.document_encrypted.load(Ordering::Acquire)
    }

    fn try_hibernate(&self, reason: HibernateReason, not_used_since: Option<Instant>) -> bool {
        if reason == HibernateReason::IdleTtl && !self.idle_ttl_eligible() {
            return false;
        }
        {
            let mut activity = self.activity.lock().unwrap_or_else(|p| p.into_inner());
            if activity.in_flight > 0 || activity.hibernating {
                return false;
            }
            if let Some(cutoff) = not_used_since {
                let last_used = *self.last_used.lock().unwrap_or_else(|p| p.into_inner());
                if last_used > cutoff {
                    return false;
                }
            }
            // Claim: new requests wait in begin_activity until hibernation
            // completes, then wake a fresh worker (or see the locked state).
            activity.hibernating = true;
        }
        let (to_shutdown, not_out_of_process) = {
            let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
            match &*guard {
                PdfState::Ready {
                    backend: PdfBackend::OutOfProcess(client),
                    library_path,
                } => {
                    let lib = library_path.clone();
                    let is_streaming = client.is_streaming();
                    let client_clone = Arc::clone(client);
                    if self.document_encrypted.load(Ordering::Acquire) {
                        // Reclaiming an unlocked encrypted worker re-locks
                        // the document; the password is never retained.
                        *guard = PdfState::Locked {
                            library_path: lib,
                            backing: LockedBacking::Stream { total_len: 0 },
                        };
                    } else {
                        *guard = PdfState::Dormant {
                            library_path: lib,
                            is_streaming,
                        };
                    }
                    (Some(client_clone), false)
                }
                _ => (None, true),
            }
        };
        let hibernated = to_shutdown.is_some();
        if hibernated || not_out_of_process {
            if let Some(reg) = &self.worker_registry {
                reg.remove(self.session_id);
            }
        }
        if let Some(client) = to_shutdown {
            client.shutdown();
        }
        {
            let mut activity = self.activity.lock().unwrap_or_else(|p| p.into_inner());
            activity.hibernating = false;
        }
        self.activity_cv.notify_all();
        hibernated
    }
}

pub struct PdfViewerSession {
    session_id: u64,
    handle: Arc<dyn ResourceHandle>,
    title: String,
    stream_threshold_bytes: u64,
    controller: Arc<SessionWorkerController>,
    wake_lock: Mutex<()>,
    info_cache: Mutex<Option<PdfDocumentInfo>>,
    signatures_cache: Mutex<Option<PdfSignatureInfo>>,
    info_build_lock: Mutex<()>,
    render_cache: Arc<GlobalPdfRenderCache>,
    text_cache: Mutex<BoundedBytePageLru<Vec<PdfTextSpan>>>,
    content_box_cache: Mutex<BoundedPageLru<PdfContentBox>>,
    links_cache: Mutex<BoundedPageLru<Vec<PdfPageLink>>>,
    annotations_cache: Mutex<BoundedPageLru<Vec<PdfPageAnnotation>>>,
    link_context: Mutex<Option<Arc<DocumentLinkContext>>>,
    prefetch_cancel: Mutex<CancelToken>,
    plugin_resolver: Option<Arc<dyn PluginResolver>>,
    prefetch_slot: Option<Arc<Mutex<PdfPrefetchSlot>>>,
    scheduler: Option<Arc<omniview_core::WorkScheduler>>,
    worker_config: Option<PdfWorkerConfig>,
}

impl Drop for PdfViewerSession {
    fn drop(&mut self) {
        self.render_cache.evict_session(self.session_id);
        if let Some(reg) = &self.controller.worker_registry {
            reg.remove(self.session_id);
        }
        let guard = self
            .controller
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if let PdfState::Ready { backend, .. } = &*guard {
            backend.shutdown_worker();
        }
    }
}

impl PdfViewerSession {
    pub(crate) fn set_runtime_hooks(
        &mut self,
        plugin_resolver: Option<Arc<dyn PluginResolver>>,
        prefetch_slot: Arc<Mutex<PdfPrefetchSlot>>,
        scheduler: Option<Arc<omniview_core::WorkScheduler>>,
    ) {
        self.plugin_resolver = plugin_resolver;
        self.prefetch_slot = Some(prefetch_slot);
        self.scheduler = scheduler;
    }
    pub fn open(
        handle: Arc<dyn ResourceHandle>,
        title: String,
        pdfium_entry_path: Option<&Path>,
    ) -> Result<Self, AppError> {
        Self::open_with_options(
            handle,
            title,
            pdfium_entry_path,
            STREAMING_THRESHOLD_BYTES,
            Arc::new(GlobalPdfRenderCache::new(MAX_RENDER_CACHE_BYTES)),
            None,
            None,
        )
    }

    pub fn open_with_shared_cache(
        handle: Arc<dyn ResourceHandle>,
        title: String,
        pdfium_entry_path: Option<&Path>,
        shared_cache: Arc<GlobalPdfRenderCache>,
    ) -> Result<Self, AppError> {
        Self::open_with_options(
            handle,
            title,
            pdfium_entry_path,
            STREAMING_THRESHOLD_BYTES,
            shared_cache,
            None,
            None,
        )
    }

    pub(crate) fn open_with_worker(
        handle: Arc<dyn ResourceHandle>,
        title: String,
        pdfium_entry_path: Option<&Path>,
        shared_cache: Arc<GlobalPdfRenderCache>,
        worker_config: Option<PdfWorkerConfig>,
        worker_registry: Option<Arc<PdfWorkerRegistry>>,
    ) -> Result<Self, AppError> {
        Self::open_with_options(
            handle,
            title,
            pdfium_entry_path,
            STREAMING_THRESHOLD_BYTES,
            shared_cache,
            worker_config,
            worker_registry,
        )
    }

    pub fn open_isolated(
        handle: Arc<dyn ResourceHandle>,
        title: String,
        pdfium_entry_path: Option<&Path>,
        worker_config: PdfWorkerConfig,
    ) -> Result<Self, AppError> {
        Self::open_with_options(
            handle,
            title,
            pdfium_entry_path,
            STREAMING_THRESHOLD_BYTES,
            Arc::new(GlobalPdfRenderCache::new(MAX_RENDER_CACHE_BYTES)),
            Some(worker_config),
            None,
        )
    }

    pub fn open_with_stream_threshold(
        handle: Arc<dyn ResourceHandle>,
        title: String,
        pdfium_entry_path: Option<&Path>,
        stream_threshold_bytes: u64,
    ) -> Result<Self, AppError> {
        Self::open_with_options(
            handle,
            title,
            pdfium_entry_path,
            stream_threshold_bytes,
            Arc::new(GlobalPdfRenderCache::new(MAX_RENDER_CACHE_BYTES)),
            None,
            None,
        )
    }

    fn open_worker_once(
        handle: &Arc<dyn ResourceHandle>,
        entry: &Path,
        stream_threshold_bytes: u64,
        cfg: &PdfWorkerConfig,
        password: Option<&str>,
        cached_small_bytes: Option<&[u8]>,
    ) -> Result<PdfBackend, OpenPdfError> {
        // Send an already validated small snapshot directly. A local streaming worker
        // must reopen by path, so fence both sides of that open (including wake/retry).
        if let Some(local_path) = handle.try_local_path().filter(|_| {
            !cached_small_bytes.is_some_and(|bytes| bytes.len() as u64 <= stream_threshold_bytes)
        }) {
            let (client, outcome) = guarded_worker_open(handle.as_ref(), || {
                PdfWorkerClient::spawn_and_open_local(
                    cfg,
                    entry,
                    local_path,
                    stream_threshold_bytes,
                    password,
                )
            })
            .map_err(OpenPdfError::App)?;
            return match outcome {
                WorkerOpenOutcome::Ready => Ok(PdfBackend::OutOfProcess(client)),
                WorkerOpenOutcome::PasswordRequired => {
                    client.shutdown();
                    Err(OpenPdfError::PasswordRequiredStream)
                }
            };
        }
        // A retained snapshot is borrowed across a worker-death retry, so
        // the retry reuses the verified bytes instead of reopening by path.
        let owned_bytes;
        let bytes: &[u8] = match cached_small_bytes {
            Some(b) => b,
            None => {
                owned_bytes = read_all_bytes(
                    handle.as_ref(),
                    resolve_stream_size(handle.as_ref()),
                    MAX_PDF_MEMORY_TRANSFER_BYTES,
                )
                .map_err(OpenPdfError::App)?;
                &owned_bytes
            }
        };
        if bytes.len() as u64 > MAX_PDF_MEMORY_TRANSFER_BYTES {
            return Err(OpenPdfError::App(AppError::corrupted_document(
                "PDF exceeds in-memory worker transfer limit",
            )));
        }
        let (client, outcome) = PdfWorkerClient::spawn_and_open_memory(cfg, entry, bytes, password)
            .map_err(OpenPdfError::App)?;
        match outcome {
            WorkerOpenOutcome::Ready => Ok(PdfBackend::OutOfProcess(client)),
            WorkerOpenOutcome::PasswordRequired => {
                client.shutdown();
                Err(OpenPdfError::PasswordRequiredMemory(bytes.to_vec()))
            }
        }
    }

    fn open_backend_with(
        handle: &Arc<dyn ResourceHandle>,
        entry: &Path,
        stream_threshold_bytes: u64,
        worker_config: Option<&PdfWorkerConfig>,
        password: Option<&str>,
        cached_small_bytes: Option<Vec<u8>>,
    ) -> Result<PdfBackend, OpenPdfError> {
        if let Some(cfg) = worker_config {
            // Opening is idempotent: if the worker process dies during
            // spawn/open, retry exactly once on a fresh worker. Deterministic
            // failures (handshake mismatch, password, corrupt file) are not
            // retried.
            let mut attempt = 0;
            loop {
                attempt += 1;
                let result = Self::open_worker_once(
                    handle,
                    entry,
                    stream_threshold_bytes,
                    cfg,
                    password,
                    cached_small_bytes.as_deref(),
                );
                match result {
                    Err(OpenPdfError::App(ref err))
                        if attempt == 1 && error_is_worker_death(err) =>
                    {
                        continue;
                    }
                    other => return other,
                }
            }
        }

        let size_hint = resolve_stream_size(handle.as_ref());
        let use_streaming = size_hint.is_some_and(|sz| sz > stream_threshold_bytes);
        if use_streaming {
            let total_len = size_hint.unwrap_or(0);
            let reader = handle.open_seekable_reader().map_err(OpenPdfError::App)?;
            let doc = PdfiumDoc::open_stream(entry, reader, total_len, password)?;
            Ok(PdfBackend::InProcess(Arc::new(doc)))
        } else {
            let bytes = match cached_small_bytes {
                Some(b) => b,
                None => read_all_bytes(handle.as_ref(), size_hint, stream_threshold_bytes)
                    .map_err(OpenPdfError::App)?,
            };
            let doc = PdfiumDoc::open_memory(entry, bytes, password)?;
            Ok(PdfBackend::InProcess(Arc::new(doc)))
        }
    }

    fn open_with_options(
        handle: Arc<dyn ResourceHandle>,
        title: String,
        pdfium_entry_path: Option<&Path>,
        stream_threshold_bytes: u64,
        render_cache: Arc<GlobalPdfRenderCache>,
        worker_config: Option<PdfWorkerConfig>,
        worker_registry: Option<Arc<PdfWorkerRegistry>>,
    ) -> Result<Self, AppError> {
        let handle = omniview_core::ObservedHandle::wrap(handle);
        let size_hint = resolve_stream_size(handle.as_ref());
        if let Some(sz) = size_hint {
            if sz > MAX_PDF_STREAM_BYTES {
                return Err(AppError::corrupted_document("PDF exceeds 2GB safety limit"));
            }
        }

        let use_streaming = size_hint.is_some_and(|sz| sz > stream_threshold_bytes);

        let initial_state = if use_streaming {
            let total_len = size_hint.unwrap_or(0);
            let mut reader = handle.open_seekable_reader()?;
            validate_pdf_stream(reader.as_mut(), total_len)?;
            drop(reader);
            match pdfium_entry_path {
                Some(entry) => match Self::open_backend_with(
                    &handle,
                    entry,
                    stream_threshold_bytes,
                    worker_config.as_ref(),
                    None,
                    None,
                ) {
                    Ok(backend) => PdfState::Ready {
                        backend,
                        library_path: entry.to_path_buf(),
                    },
                    Err(OpenPdfError::PasswordRequiredStream) => PdfState::Locked {
                        library_path: entry.to_path_buf(),
                        backing: LockedBacking::Stream { total_len },
                    },
                    Err(OpenPdfError::PasswordRequiredMemory(locked_bytes)) => PdfState::Locked {
                        library_path: entry.to_path_buf(),
                        backing: LockedBacking::Memory(locked_bytes),
                    },
                    Err(OpenPdfError::App(e)) => return Err(e),
                },
                None => PdfState::PendingPlugin,
            }
        } else {
            let bytes = read_all_bytes(handle.as_ref(), size_hint, stream_threshold_bytes)?;
            // Immediately validates PDF header, EOF, and startxref before touching FFI;
            // also releases Windows file handle right after reading.
            validate_pdf_structure(&bytes)?;

            match pdfium_entry_path {
                Some(entry) => match Self::open_backend_with(
                    &handle,
                    entry,
                    stream_threshold_bytes,
                    worker_config.as_ref(),
                    None,
                    Some(bytes),
                ) {
                    Ok(backend) => PdfState::Ready {
                        backend,
                        library_path: entry.to_path_buf(),
                    },
                    Err(OpenPdfError::PasswordRequiredMemory(locked_bytes)) => PdfState::Locked {
                        library_path: entry.to_path_buf(),
                        backing: LockedBacking::Memory(locked_bytes),
                    },
                    Err(OpenPdfError::PasswordRequiredStream) => PdfState::Locked {
                        library_path: entry.to_path_buf(),
                        backing: LockedBacking::Stream {
                            total_len: size_hint.unwrap_or(0),
                        },
                    },
                    Err(OpenPdfError::App(e)) => return Err(e),
                },
                None => PdfState::PendingPlugin,
            }
        };

        let initial_encrypted = matches!(initial_state, PdfState::Locked { .. });
        let is_out_of_process = matches!(
            &initial_state,
            PdfState::Ready {
                backend: PdfBackend::OutOfProcess(_),
                ..
            }
        );
        let session_id = NEXT_PDF_SESSION_ID.fetch_add(1, Ordering::Relaxed);
        let controller = Arc::new(SessionWorkerController {
            session_id,
            state: Mutex::new(initial_state),
            document_encrypted: AtomicBool::new(initial_encrypted),
            worker_registry,
            activity: Mutex::new(WorkerActivity::default()),
            activity_cv: Condvar::new(),
            last_used: Mutex::new(Instant::now()),
        });
        if is_out_of_process {
            controller.touch_if_out_of_process();
        }

        Ok(Self {
            session_id,
            handle,
            title,
            stream_threshold_bytes,
            controller,
            wake_lock: Mutex::new(()),
            info_cache: Mutex::new(None),
            signatures_cache: Mutex::new(None),
            info_build_lock: Mutex::new(()),
            render_cache,
            text_cache: Mutex::new(BoundedBytePageLru::new(
                MAX_TEXT_CACHE_PAGES,
                MAX_TEXT_CACHE_BYTES,
            )),
            content_box_cache: Mutex::new(BoundedPageLru::new(MAX_CONTENT_BOX_CACHE_PAGES)),
            links_cache: Mutex::new(BoundedPageLru::new(MAX_LINKS_CACHE_PAGES)),
            annotations_cache: Mutex::new(BoundedPageLru::new(MAX_ANNOTATIONS_CACHE_PAGES)),
            link_context: Mutex::new(None),
            prefetch_cancel: Mutex::new(CancelToken::new()),
            plugin_resolver: None,
            prefetch_slot: None,
            scheduler: None,
            worker_config,
        })
    }

    pub fn is_streaming(&self) -> bool {
        let guard = self
            .controller
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        match &*guard {
            PdfState::Ready { backend, .. } => backend.is_streaming(),
            PdfState::Dormant { is_streaming, .. } => *is_streaming,
            PdfState::Locked {
                backing: LockedBacking::Stream { .. },
                ..
            } => true,
            _ => false,
        }
    }

    pub fn is_worker_dormant(&self) -> bool {
        matches!(
            *self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner()),
            PdfState::Dormant { .. }
        )
    }

    /// A backend transition (plugin attach / password unlock) must not keep
    /// page-derived data from the previous backend generation.
    fn clear_backend_caches(&self) {
        *self.info_cache.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self
            .signatures_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
        *self.link_context.lock().unwrap_or_else(|p| p.into_inner()) = None;
        self.text_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.content_box_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.links_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.annotations_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.render_cache.evict_session(self.session_id);
    }

    fn attach_pdfium_state(&self, library_path: &Path) -> Result<(), AppError> {
        let _activity = self.controller.begin_activity();
        let needs_load = {
            let guard = self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            matches!(*guard, PdfState::PendingPlugin)
        };
        if needs_load {
            let size_hint = resolve_stream_size(self.handle.as_ref());
            let use_streaming = size_hint.is_some_and(|sz| sz > self.stream_threshold_bytes);
            let small_bytes = if use_streaming {
                let total_len = size_hint.unwrap_or(0);
                let mut reader = self.handle.open_seekable_reader()?;
                validate_pdf_stream(reader.as_mut(), total_len)?;
                None
            } else {
                let bytes =
                    read_all_bytes(self.handle.as_ref(), size_hint, self.stream_threshold_bytes)?;
                validate_pdf_structure(&bytes)?;
                Some(bytes)
            };
            let next_state = match Self::open_backend_with(
                &self.handle,
                library_path,
                self.stream_threshold_bytes,
                self.worker_config.as_ref(),
                None,
                small_bytes,
            ) {
                Ok(backend) => PdfState::Ready {
                    backend,
                    library_path: library_path.to_path_buf(),
                },
                Err(OpenPdfError::PasswordRequiredStream) => PdfState::Locked {
                    library_path: library_path.to_path_buf(),
                    backing: LockedBacking::Stream {
                        total_len: size_hint.unwrap_or(0),
                    },
                },
                Err(OpenPdfError::PasswordRequiredMemory(locked_bytes)) => PdfState::Locked {
                    library_path: library_path.to_path_buf(),
                    backing: LockedBacking::Memory(locked_bytes),
                },
                Err(OpenPdfError::App(e)) => return Err(e),
            };
            let mut touched_oop = false;
            {
                let mut guard = self
                    .controller
                    .state
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                if matches!(*guard, PdfState::PendingPlugin) {
                    if matches!(next_state, PdfState::Locked { .. }) {
                        self.controller
                            .document_encrypted
                            .store(true, Ordering::Release);
                    }
                    touched_oop = matches!(
                        &next_state,
                        PdfState::Ready {
                            backend: PdfBackend::OutOfProcess(_),
                            ..
                        }
                    );
                    *guard = next_state;
                    drop(guard);
                    self.clear_backend_caches();
                }
            }
            if touched_oop {
                self.controller.touch_if_out_of_process();
            }
        }
        Ok(())
    }

    pub fn attach_pdfium(&self, library_path: &Path) -> Result<PdfDocumentInfo, AppError> {
        self.attach_pdfium_state(library_path)?;
        self.info()
    }

    /// Unlocks a password-protected PDF in memory without persisting the password anywhere.
    pub fn unlock(&self, password: &str) -> Result<PdfDocumentInfo, AppError> {
        // Count as busy so a concurrent hibernate cannot kill the worker
        // being unlocked (or the one just spawned) mid-flight.
        let _activity = self.controller.begin_activity();
        enum UnlockSource {
            Memory(PathBuf, Vec<u8>),
            Stream(PathBuf),
        }

        let source = {
            let guard = self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            match &*guard {
                PdfState::PendingPlugin => {
                    return Err(AppError::plugin_not_installed("omniview.viewer.pdfium"))
                }
                PdfState::Ready { backend, .. } if backend.is_alive() => {
                    drop(guard);
                    return self.info();
                }
                PdfState::Ready { library_path, .. } => UnlockSource::Stream(library_path.clone()),
                PdfState::Dormant { library_path, .. } => {
                    UnlockSource::Stream(library_path.clone())
                }
                PdfState::Locked {
                    library_path,
                    backing: LockedBacking::Memory(bytes),
                } => UnlockSource::Memory(library_path.clone(), bytes.clone()),
                PdfState::Locked {
                    library_path,
                    backing: LockedBacking::Stream { .. },
                } => UnlockSource::Stream(library_path.clone()),
            }
        };

        let (lib_path, small_bytes) = match source {
            UnlockSource::Memory(library_path, bytes_clone) => (library_path, Some(bytes_clone)),
            UnlockSource::Stream(library_path) => (library_path, None),
        };

        match Self::open_backend_with(
            &self.handle,
            &lib_path,
            self.stream_threshold_bytes,
            self.worker_config.as_ref(),
            Some(password),
            small_bytes,
        ) {
            Ok(backend) => {
                let is_oop = matches!(&backend, PdfBackend::OutOfProcess(_));
                {
                    let mut guard = self
                        .controller
                        .state
                        .lock()
                        .unwrap_or_else(|p| p.into_inner());
                    *guard = PdfState::Ready {
                        backend,
                        library_path: lib_path,
                    };
                    drop(guard);
                    self.clear_backend_caches();
                }
                if is_oop {
                    self.controller.touch_if_out_of_process();
                }
                self.info()
            }
            Err(OpenPdfError::PasswordRequiredMemory(_) | OpenPdfError::PasswordRequiredStream) => {
                Err(AppError::permission_denied("pdf_password_incorrect"))
            }
            Err(OpenPdfError::App(e)) => Err(e),
        }
    }

    pub fn info(&self) -> Result<PdfDocumentInfo, AppError> {
        {
            let guard = self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            match &*guard {
                PdfState::PendingPlugin => {
                    return Ok(PdfDocumentInfo {
                        plugin_installed: false,
                        password_required: false,
                        page_count: 0,
                        title: self.title.clone(),
                        pages: Vec::new(),
                        outline: Vec::new(),
                        metadata: PdfDocumentMetadata::default(),
                        attachments: Vec::new(),
                    });
                }
                PdfState::Locked { .. } => {
                    return Ok(PdfDocumentInfo {
                        plugin_installed: true,
                        password_required: true,
                        page_count: 0,
                        title: self.title.clone(),
                        pages: Vec::new(),
                        outline: Vec::new(),
                        metadata: PdfDocumentMetadata {
                            encrypted: true,
                            ..PdfDocumentMetadata::default()
                        },
                        attachments: Vec::new(),
                    });
                }
                PdfState::Dormant { .. } | PdfState::Ready { .. } => {}
            }
        }

        {
            let cached = self.info_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(info) = cached.as_ref() {
                return Ok(info.clone());
            }
        }

        // Single-flight info construction so concurrent callers share one full scan.
        let _build_guard = self
            .info_build_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        {
            let cached = self.info_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(info) = cached.as_ref() {
                return Ok(info.clone());
            }
        }

        let (pages, outline, attachments, mut metadata) =
            self.run_with_backend_retry(|backend| backend.get_summary())?;
        if self.controller.document_encrypted.load(Ordering::Acquire) {
            metadata.encrypted = true;
        }
        {
            let mut ctx_guard = self.link_context.lock().unwrap_or_else(|p| p.into_inner());
            if ctx_guard.is_none() {
                *ctx_guard = Some(Arc::new(DocumentLinkContext::from_outline(
                    &outline,
                    pages.len() as u32,
                )));
            }
        }
        let built = PdfDocumentInfo {
            plugin_installed: true,
            password_required: false,
            page_count: pages.len() as u32,
            title: self.title.clone(),
            pages,
            outline,
            metadata,
            attachments,
        };
        *self.info_cache.lock().unwrap_or_else(|p| p.into_inner()) = Some(built.clone());
        Ok(built)
    }

    pub fn initial_info(&self) -> Result<PdfInitialInfo, AppError> {
        {
            let guard = self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            match &*guard {
                PdfState::PendingPlugin => {
                    return Ok(PdfInitialInfo {
                        plugin_installed: false,
                        password_required: false,
                        page_count: 0,
                        title: self.title.clone(),
                        initial_pages: Vec::new(),
                        encrypted: false,
                        details_complete: true,
                    });
                }
                PdfState::Locked { .. } => {
                    return Ok(PdfInitialInfo {
                        plugin_installed: true,
                        password_required: true,
                        page_count: 0,
                        title: self.title.clone(),
                        initial_pages: Vec::new(),
                        encrypted: true,
                        details_complete: true,
                    });
                }
                PdfState::Dormant { .. } | PdfState::Ready { .. } => {}
            }
        }

        {
            let cached = self.info_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(info) = cached.as_ref() {
                let limit = INITIAL_PAGE_METRICS_LIMIT as usize;
                return Ok(PdfInitialInfo {
                    plugin_installed: true,
                    password_required: false,
                    page_count: info.page_count,
                    title: self.title.clone(),
                    initial_pages: info.pages.iter().take(limit).cloned().collect(),
                    encrypted: info.metadata.encrypted,
                    details_complete: true,
                });
            }
        }

        let (page_count, initial_pages) = self.run_with_backend_retry(|backend| {
            backend.get_initial_info(INITIAL_PAGE_METRICS_LIMIT)
        })?;
        Ok(PdfInitialInfo {
            plugin_installed: true,
            password_required: false,
            page_count,
            title: self.title.clone(),
            initial_pages,
            encrypted: self.controller.document_encrypted.load(Ordering::Acquire),
            details_complete: false,
        })
    }

    pub fn get_document_details(
        &self,
        cancel: &CancelToken,
    ) -> Result<PdfDocumentDetails, AppError> {
        {
            let guard = self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            match &*guard {
                PdfState::PendingPlugin => {
                    return Err(AppError::plugin_not_installed("omniview.viewer.pdfium"));
                }
                PdfState::Locked { .. } => {
                    return Err(AppError::permission_denied("pdf_password_required"));
                }
                PdfState::Dormant { .. } | PdfState::Ready { .. } => {}
            }
        }

        {
            let cached = self.info_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(info) = cached.as_ref() {
                return Ok(PdfDocumentDetails {
                    page_count: info.page_count,
                    pages: info.pages.clone(),
                    outline: info.outline.clone(),
                    metadata: info.metadata.clone(),
                    attachments: info.attachments.clone(),
                });
            }
        }

        if cancel.is_cancelled() {
            return Err(AppError::internal("pdf details cancelled"));
        }

        let _build_guard = self
            .info_build_lock
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        {
            let cached = self.info_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(info) = cached.as_ref() {
                return Ok(PdfDocumentDetails {
                    page_count: info.page_count,
                    pages: info.pages.clone(),
                    outline: info.outline.clone(),
                    metadata: info.metadata.clone(),
                    attachments: info.attachments.clone(),
                });
            }
        }
        if cancel.is_cancelled() {
            return Err(AppError::internal("pdf details cancelled"));
        }

        let (pages, outline, attachments, mut metadata) =
            self.run_with_backend_retry(|backend| backend.get_document_details(cancel))?;
        if self.controller.document_encrypted.load(Ordering::Acquire) {
            metadata.encrypted = true;
        }
        {
            let mut ctx_guard = self.link_context.lock().unwrap_or_else(|p| p.into_inner());
            if ctx_guard.is_none() {
                *ctx_guard = Some(Arc::new(DocumentLinkContext::from_outline(
                    &outline,
                    pages.len() as u32,
                )));
            }
        }
        let page_count = pages.len() as u32;
        let built = PdfDocumentInfo {
            plugin_installed: true,
            password_required: false,
            page_count,
            title: self.title.clone(),
            pages: pages.clone(),
            outline: outline.clone(),
            metadata: metadata.clone(),
            attachments: attachments.clone(),
        };
        *self.info_cache.lock().unwrap_or_else(|p| p.into_inner()) = Some(built);
        Ok(PdfDocumentDetails {
            page_count,
            pages,
            outline,
            metadata,
            attachments,
        })
    }

    /// Streaming backends keep reading the live source after open, so an
    /// uncached operation must re-verify the adopted object before and after
    /// it runs; otherwise an in-place rewrite mixes new bytes into the old
    /// session. Memory-snapshot backends need no check and keep serving the
    /// adopted bytes after replacement/deletion. Cached pages/text bypass
    /// this path entirely and remain available as the old snapshot.
    fn verify_streaming_source(&self, backend: &PdfBackend) -> Result<(), AppError> {
        verify_streaming_source(self.handle.as_ref(), backend.is_streaming())
    }

    fn get_ready_backend(&self) -> Result<PdfBackend, AppError> {
        let respawn_lib = {
            let mut guard = self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            match &*guard {
                PdfState::PendingPlugin => {
                    return Err(AppError::plugin_not_installed("omniview.viewer.pdfium"))
                }
                PdfState::Locked { .. } => {
                    return Err(AppError::permission_denied("pdf_password_required"))
                }
                PdfState::Ready {
                    backend,
                    library_path,
                } => {
                    if backend.is_alive() {
                        let out = backend.clone();
                        drop(guard);
                        if matches!(out, PdfBackend::OutOfProcess(_)) {
                            self.controller.touch_if_out_of_process();
                        }
                        return Ok(out);
                    }
                    let lib = library_path.clone();
                    if self.controller.document_encrypted.load(Ordering::Acquire) {
                        *guard = PdfState::Locked {
                            library_path: lib,
                            backing: LockedBacking::Stream { total_len: 0 },
                        };
                        return Err(AppError::permission_denied("pdf_password_required"));
                    }
                    let is_streaming = backend.is_streaming();
                    *guard = PdfState::Dormant {
                        library_path: lib.clone(),
                        is_streaming,
                    };
                    lib
                }
                PdfState::Dormant { library_path, .. } => library_path.clone(),
            }
        };

        let _wake = self.wake_lock.lock().unwrap_or_else(|p| p.into_inner());
        {
            let guard = self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            match &*guard {
                PdfState::Ready { backend, .. } if backend.is_alive() => {
                    let out = backend.clone();
                    drop(guard);
                    if matches!(out, PdfBackend::OutOfProcess(_)) {
                        self.controller.touch_if_out_of_process();
                    }
                    return Ok(out);
                }
                PdfState::Locked { .. } => {
                    return Err(AppError::permission_denied("pdf_password_required"))
                }
                PdfState::PendingPlugin => {
                    return Err(AppError::plugin_not_installed("omniview.viewer.pdfium"))
                }
                _ => {}
            }
        }

        let new_backend = Self::open_backend_with(
            &self.handle,
            &respawn_lib,
            self.stream_threshold_bytes,
            self.worker_config.as_ref(),
            None,
            None,
        )
        .map_err(|e| match e {
            OpenPdfError::PasswordRequiredMemory(_) | OpenPdfError::PasswordRequiredStream => {
                AppError::permission_denied("pdf_password_required")
            }
            OpenPdfError::App(err) => err,
        })?;

        let is_oop = matches!(&new_backend, PdfBackend::OutOfProcess(_));
        {
            let mut guard = self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            *guard = PdfState::Ready {
                backend: new_backend.clone(),
                library_path: respawn_lib,
            };
        }
        if is_oop {
            self.controller.touch_if_out_of_process();
        }
        Ok(new_backend)
    }

    fn run_with_backend<T>(
        &self,
        f: impl FnMut(&PdfBackend) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        self.run_with_backend_inner(f, &|| false)
    }

    /// All PDF read operations are idempotent, so a request whose worker
    /// process died mid-flight is retried exactly once on a fresh worker.
    /// Timeouts and protocol violations are not retried (they would simply
    /// repeat), and neither are requests that already streamed progress.
    fn run_with_backend_retry<T>(
        &self,
        f: impl FnMut(&PdfBackend) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        self.run_with_backend_inner(f, &|| true)
    }

    fn run_with_backend_inner<T>(
        &self,
        mut f: impl FnMut(&PdfBackend) -> Result<T, AppError>,
        retry_allowed: &dyn Fn() -> bool,
    ) -> Result<T, AppError> {
        let _activity = self.controller.begin_activity();
        let mut attempt = 0;
        loop {
            attempt += 1;
            let backend = match self.get_ready_backend() {
                Ok(backend) => backend,
                Err(err) => {
                    if attempt == 1 && retry_allowed() && error_is_worker_death(&err) {
                        continue;
                    }
                    return Err(err);
                }
            };
            self.verify_streaming_source(&backend)?;
            let res = f(&backend);
            // Discard a result produced while the source was being replaced
            // or rewritten in place; it may contain torn/new-generation bytes
            // and must not be delivered or cached.
            self.verify_streaming_source(&backend)?;
            if let Err(ref err) = res {
                if let PdfBackend::OutOfProcess(ref client) = backend {
                    let crashed_reason = err
                        .params
                        .get("reason")
                        .and_then(|v| v.as_str())
                        .is_some_and(|r| r == "plugin_worker_crashed");
                    if !client.is_alive() || crashed_reason {
                        self.controller.handle_dead_client(client);
                    }
                    if attempt == 1
                        && retry_allowed()
                        && error_is_worker_death(err)
                        && !self.controller.document_encrypted.load(Ordering::Acquire)
                    {
                        continue;
                    }
                }
            }
            return res;
        }
    }

    pub fn test_crash_worker(&self) -> Result<(), AppError> {
        self.run_with_backend(|backend| match backend {
            PdfBackend::OutOfProcess(client) => client.invoke_test_crash(),
            PdfBackend::InProcess(_) => Err(AppError::unsupported_action("pdf", "test_crash")),
        })
    }

    pub fn test_sleep_worker(&self, millis: u64, cancel: &CancelToken) -> Result<(), AppError> {
        self.run_with_backend(|backend| match backend {
            PdfBackend::OutOfProcess(client) => client.invoke_test_sleep(millis, cancel),
            PdfBackend::InProcess(_) => Err(AppError::unsupported_action("pdf", "test_sleep")),
        })
    }

    fn build_render_key_with_page_dims(
        req: PdfRenderRequest,
        page_max_dim_pt: Option<f32>,
    ) -> RenderKey {
        let max_scale = if req.crop.is_some() { 8.0 } else { 4.0 };
        let mut effective_scale = req.scale.clamp(0.2, max_scale);
        if req.crop.is_none() {
            if let Some(max_pt) = page_max_dim_pt {
                if max_pt > 1.0 {
                    let max_dim_scale = MAX_BITMAP_DIM_F / max_pt;
                    effective_scale = effective_scale.min(max_dim_scale).max(0.2);
                }
            }
        }
        RenderKey {
            page_index: req.page_index,
            scale_milli: (effective_scale * 1000.0).round() as u32,
            rotation_code: normalize_rotation_code(req.rotation_deg) as u8,
            crop: req.crop.map(QuantizedCrop::from_crop),
            lossless: req.lossless,
        }
    }

    fn global_render_key(&self, req: PdfRenderRequest) -> GlobalRenderKey {
        let page_max_dim_pt = if req.crop.is_none() {
            self.info_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
                .and_then(|info| info.pages.get(req.page_index as usize))
                .map(|m| m.width_pt.max(m.height_pt))
        } else {
            None
        };
        GlobalRenderKey {
            session_id: self.session_id,
            key: Self::build_render_key_with_page_dims(req, page_max_dim_pt),
        }
    }

    pub fn render_page(
        &self,
        page_index: u32,
        scale: f32,
        cancel: &CancelToken,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let (bytes, mime) = self.render_page_with_options(
            PdfRenderRequest {
                page_index,
                scale,
                rotation_deg: 0,
                crop: None,
                priority: if scale <= 0.35 {
                    RenderPriority::Low
                } else {
                    RenderPriority::High
                },
                lossless: false,
            },
            cancel,
        )?;
        Ok((bytes.to_vec(), mime))
    }

    pub fn render_page_with_options(
        &self,
        req: PdfRenderRequest,
        cancel: &CancelToken,
    ) -> Result<(Arc<[u8]>, &'static str), AppError> {
        let key = self.global_render_key(req);
        if let Some((hit_bytes, hit_mime)) = self.render_cache.get(key) {
            return Ok((hit_bytes, hit_mime));
        }

        // Ephemeral low-res placeholders (0.5x during fast scroll or thumbnail previews)
        // share single-flight deduplication but bypass the 64 MiB HiDPI render LRU so
        // they never evict full-resolution pages.
        let cache_result = !(req.priority == RenderPriority::Low && req.scale <= 0.55);
        self.render_cache
            .get_or_render_with(key, cache_result, cancel, || {
                self.run_with_backend_retry(|backend| {
                    backend.render_page_encoded(
                        req.page_index,
                        req.scale,
                        req.rotation_deg,
                        req.crop,
                        req.priority,
                        req.lossless,
                        cancel,
                    )
                })
            })
    }

    /// Region-copy raster: bypasses the render LRU entirely (no get, no
    /// insert, no single-flight) so a copy always reflects the current
    /// source and never evicts viewport pages.
    fn render_region_copy(
        &self,
        req: PdfRenderRequest,
        cancel: &CancelToken,
    ) -> Result<(Arc<[u8]>, &'static str), AppError> {
        let (bytes, mime) = self.run_with_backend_retry(|backend| {
            backend.render_page_encoded(
                req.page_index,
                req.scale,
                req.rotation_deg,
                req.crop,
                RenderPriority::High,
                true,
                cancel,
            )
        })?;
        Ok((Arc::from(bytes), mime))
    }

    /// Cancels any previous prefetch batch for this session and returns a fresh token.
    pub fn reset_prefetch_token(&self) -> CancelToken {
        let mut guard = self
            .prefetch_cancel
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard.cancel();
        let next = CancelToken::new();
        *guard = next.clone();
        next
    }

    /// Background best-effort prefetch for adjacent pages at `Normal` priority.
    /// Automatically yields if high-priority visible renders are waiting or cancelled.
    pub fn prefetch_pages(&self, page_indices: &[u32], scale: f32, rotation_deg: u16) {
        let cancel = self.reset_prefetch_token();
        self.prefetch_pages_with_options(page_indices, scale, rotation_deg, false, &cancel);
    }

    pub fn prefetch_pages_with_cancel(
        &self,
        page_indices: &[u32],
        scale: f32,
        rotation_deg: u16,
        cancel: &CancelToken,
    ) {
        self.prefetch_pages_with_options(page_indices, scale, rotation_deg, false, cancel);
    }

    pub fn prefetch_pages_with_options(
        &self,
        page_indices: &[u32],
        scale: f32,
        rotation_deg: u16,
        lossless: bool,
        cancel: &CancelToken,
    ) {
        if cancel.is_cancelled() {
            return;
        }
        let _activity = self.controller.begin_activity();
        let Ok(backend) = self.get_ready_backend() else {
            return;
        };
        if self.verify_streaming_source(&backend).is_err() {
            return;
        }
        for &page_index in page_indices.iter().take(4) {
            if cancel.is_cancelled() || backend.has_high_priority_waiter() {
                break;
            }
            let req = PdfRenderRequest {
                page_index,
                scale: scale.clamp(0.2, 4.0),
                rotation_deg,
                crop: None,
                priority: RenderPriority::Normal,
                lossless,
            };
            let key = self.global_render_key(req);
            if self.render_cache.is_cached_or_in_flight(key) {
                continue;
            }
            let _ = self.render_cache.get_or_render_with(key, true, cancel, || {
                self.verify_streaming_source(&backend)?;
                let rendered = backend.render_page_encoded(
                    req.page_index,
                    req.scale,
                    req.rotation_deg,
                    None,
                    RenderPriority::Normal,
                    req.lossless,
                    cancel,
                )?;
                self.verify_streaming_source(&backend)?;
                Ok(rendered)
            });
        }
    }

    pub fn get_page_text(&self, page_index: u32) -> Result<Vec<PdfTextSpan>, AppError> {
        {
            let mut cache = self.text_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(page_index) {
                return Ok(hit);
            }
        }
        let spans =
            self.run_with_backend_retry(|backend| backend.extract_page_text_spans(page_index))?;
        let byte_size = estimate_text_spans_bytes(&spans);
        let mut cache = self.text_cache.lock().unwrap_or_else(|p| p.into_inner());
        cache.insert(page_index, spans.clone(), byte_size);
        Ok(spans)
    }

    pub fn get_page_content_box(&self, page_index: u32) -> Result<PdfContentBox, AppError> {
        {
            let mut cache = self
                .content_box_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(page_index) {
                return Ok(hit);
            }
        }
        let bbox =
            self.run_with_backend_retry(|backend| backend.compute_page_content_box(page_index))?;
        let mut cache = self
            .content_box_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        cache.insert(page_index, bbox);
        Ok(bbox)
    }

    fn get_or_build_link_context(
        &self,
        backend: &PdfBackend,
    ) -> Result<Arc<DocumentLinkContext>, AppError> {
        {
            let guard = self.link_context.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(ctx) = &*guard {
                return Ok(Arc::clone(ctx));
            }
        }
        // Populate via single-flight info() first so we never duplicate page_metrics + outline scans.
        let _ = self.info();
        {
            let guard = self.link_context.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(ctx) = &*guard {
                return Ok(Arc::clone(ctx));
            }
        }
        let pages = backend.page_metrics()?;
        let outline = backend.outline_with_metrics(&pages)?;
        let built = Arc::new(DocumentLinkContext::from_outline(
            &outline,
            pages.len() as u32,
        ));
        let mut guard = self.link_context.lock().unwrap_or_else(|p| p.into_inner());
        Ok(Arc::clone(guard.get_or_insert_with(|| Arc::clone(&built))))
    }

    pub fn get_page_links(&self, page_index: u32) -> Result<Vec<PdfPageLink>, AppError> {
        {
            let mut cache = self.links_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(page_index) {
                return Ok(hit);
            }
        }
        let links = self.run_with_backend_retry(|backend| {
            let ctx = self.get_or_build_link_context(backend)?;
            let raw_links = backend.extract_page_links_with_text(page_index)?;
            Ok(ctx.repair_page_links(page_index, raw_links))
        })?;
        let mut cache = self.links_cache.lock().unwrap_or_else(|p| p.into_inner());
        cache.insert(page_index, links.clone());
        Ok(links)
    }

    pub fn get_page_annotations(
        &self,
        page_index: u32,
    ) -> Result<Vec<PdfPageAnnotation>, AppError> {
        {
            let mut cache = self
                .annotations_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(page_index) {
                return Ok(hit);
            }
        }
        let annots =
            self.run_with_backend_retry(|backend| backend.extract_page_annotations(page_index))?;
        let mut cache = self
            .annotations_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        cache.insert(page_index, annots.clone());
        Ok(annots)
    }

    pub fn list_all_annotations(
        &self,
        cancel: &CancelToken,
    ) -> Result<Vec<PdfDocumentAnnotationItem>, AppError> {
        let info = self.info()?;
        const MAX_DOC_ANNOTS: usize = 1000;
        let mut all = Vec::new();
        for p_idx in 0..info.page_count {
            if cancel.is_cancelled() || all.len() >= MAX_DOC_ANNOTS {
                break;
            }
            let page_annots = self.get_page_annotations(p_idx)?;
            for (annot_idx, a) in page_annots.into_iter().enumerate() {
                if all.len() >= MAX_DOC_ANNOTS {
                    break;
                }
                all.push(PdfDocumentAnnotationItem {
                    page_index: p_idx,
                    annot_index: annot_idx as u32,
                    x: a.x,
                    y: a.y,
                    w: a.w,
                    h: a.h,
                    kind: a.kind,
                    contents: a.contents,
                    author: a.author,
                    modified_date: a.modified_date,
                });
            }
        }
        Ok(all)
    }

    /// Read-only signature dictionary inspection (PDF-03). Display only:
    /// no cryptographic verification is performed or implied. Runs lazily
    /// (properties panel) so opening a document never pays the scan, and
    /// the result is cached for the session.
    pub fn get_signatures(&self, cancel: &CancelToken) -> Result<PdfSignatureInfo, AppError> {
        {
            let guard = self
                .controller
                .state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            // The scan reads raw bytes only and needs no PDFium, so a
            // pending-plugin session may still answer; a locked document
            // must not leak signature metadata before unlock.
            if matches!(&*guard, PdfState::Locked { .. }) {
                return Err(AppError::permission_denied("pdf_password_required"));
            }
        }
        {
            let cached = self
                .signatures_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(info) = cached.as_ref() {
                return Ok(info.clone());
            }
        }
        if cancel.is_cancelled() {
            return Err(AppError::internal("pdf signature scan cancelled"));
        }
        let encrypted = self.controller.document_encrypted.load(Ordering::Acquire);
        // Read through the observed handle and re-verify afterwards, like
        // read_all_bytes: a replacement or in-place rewrite during the scan
        // must not silently become this session's signature list.
        let (mut reader, observation) = self.handle.open_seekable_reader_observed(cancel)?;
        let file_len = match observation.size_bytes.or_else(|| self.handle.size_bytes()) {
            Some(size) => size,
            None => reader
                .seek(SeekFrom::End(0))
                .map_err(|e| AppError::internal(format!("seek pdf signatures: {e}")))?,
        };
        let info = scan_signatures(&mut reader, file_len, encrypted, cancel)?;
        drop(reader);
        drop(self.handle.open_seekable_reader()?);
        *self
            .signatures_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(info.clone());
        Ok(info)
    }

    pub fn extract_attachment(&self, index: u32) -> Result<(String, Vec<u8>), AppError> {
        self.run_with_backend_retry(|backend| backend.extract_attachment(index))
    }

    pub fn render_page_for_print(
        &self,
        page_index: u32,
        max_dim_px: u32,
        cancel: &CancelToken,
    ) -> Result<PdfRenderedPrintPage, AppError> {
        self.run_with_backend_retry(|backend| {
            backend.render_page_bgra_for_print(page_index, max_dim_px, cancel)
        })
    }

    pub fn search_detailed(
        &self,
        query: &str,
        case_sensitive: bool,
        whole_word: bool,
        cancel: &CancelToken,
    ) -> Result<PdfSearchResponse, AppError> {
        self.run_with_backend_retry(|backend| {
            backend.search_document_detailed(query, case_sensitive, whole_word, cancel)
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn search_detailed_streaming(
        &self,
        query: &str,
        case_sensitive: bool,
        whole_word: bool,
        doc_id: u64,
        request_id: u64,
        cancel: &CancelToken,
        sink: &dyn EventSink,
    ) -> Result<PdfSearchResponse, AppError> {
        let counting = CountingSink {
            inner: sink,
            emitted: std::sync::atomic::AtomicUsize::new(0),
        };
        self.run_with_backend_inner(
            |backend| {
                backend.search_document_detailed_streaming(
                    query,
                    case_sensitive,
                    whole_word,
                    cancel,
                    Some((doc_id, request_id, &counting)),
                )
            },
            &|| counting.emitted.load(std::sync::atomic::Ordering::Relaxed) == 0,
        )
    }

    pub fn get_info_resolved(&self) -> Result<PdfDocumentInfo, AppError> {
        let mut info = self.info()?;
        if !info.plugin_installed {
            if let Some(resolver) = &self.plugin_resolver {
                if let Ok(entry) = resolver.resolve_verified_entry(PDFIUM_PLUGIN_ID) {
                    info = self.attach_pdfium(&entry)?;
                }
            }
        }
        Ok(info)
    }

    pub fn get_initial_info_resolved(&self) -> Result<PdfInitialInfo, AppError> {
        let mut info = self.initial_info()?;
        if !info.plugin_installed {
            if let Some(resolver) = &self.plugin_resolver {
                if let Ok(entry) = resolver.resolve_verified_entry(PDFIUM_PLUGIN_ID) {
                    self.attach_pdfium_state(&entry)?;
                    info = self.initial_info()?;
                }
            }
        }
        Ok(info)
    }

    pub fn unlock_args(&self, args: UnlockArgs) -> Result<PdfDocumentInfo, AppError> {
        self.unlock(&args.password)
    }

    pub fn prefetch_pages_args(self: Arc<Self>, args: PrefetchPagesArgs) -> Result<(), AppError> {
        self.prefetch_pages_for_doc(None, args)
    }

    pub fn prefetch_pages_for_doc(
        self: Arc<Self>,
        doc_id: Option<u64>,
        args: PrefetchPagesArgs,
    ) -> Result<(), AppError> {
        if let Some(slot) = self.prefetch_slot.clone() {
            let sched = self.scheduler.clone();
            PdfPrefetchSlot::schedule(
                &slot,
                sched.as_ref(),
                doc_id,
                self,
                args.page_indices,
                args.scale,
                args.rotation_deg,
                args.lossless,
            );
        }
        Ok(())
    }

    pub fn get_page_text_args(&self, args: PageIndexArgs) -> Result<Vec<PdfTextSpan>, AppError> {
        self.get_page_text(args.page_index)
    }

    pub fn get_page_content_box_args(
        &self,
        args: PageIndexArgs,
    ) -> Result<PdfContentBox, AppError> {
        self.get_page_content_box(args.page_index)
    }

    pub fn get_page_links_args(&self, args: PageIndexArgs) -> Result<Vec<PdfPageLink>, AppError> {
        self.get_page_links(args.page_index)
    }

    pub fn get_page_annotations_args(
        &self,
        args: PageIndexArgs,
    ) -> Result<Vec<PdfPageAnnotation>, AppError> {
        self.get_page_annotations(args.page_index)
    }

    pub fn search_detailed_args(
        &self,
        args: PdfSearchDetailedArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<PdfSearchResponse, AppError> {
        self.search_detailed_streaming(
            &args.query,
            args.case_sensitive,
            args.whole_word,
            ctx.doc_id,
            ctx.request_id,
            &ctx.cancel,
            ctx.sink.as_ref(),
        )
    }

    pub fn search_args(
        self: Arc<Self>,
        args: PdfSearchArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<(), AppError> {
        let doc_id = ctx.doc_id;
        let request_id = ctx.request_id;
        let cancel = ctx.cancel.clone();
        let sink = Arc::clone(&ctx.sink);
        std::thread::spawn(move || {
            let _ = self.search(
                &args.query,
                args.case_sensitive,
                doc_id,
                request_id,
                &cancel,
                sink.as_ref(),
            );
        });
        Ok(())
    }

    pub fn search(
        &self,
        query: &str,
        case_sensitive: bool,
        doc_id: u64,
        request_id: u64,
        cancel: &CancelToken,
        sink: &dyn EventSink,
    ) -> Result<usize, AppError> {
        let counting = CountingSink {
            inner: sink,
            emitted: std::sync::atomic::AtomicUsize::new(0),
        };
        self.run_with_backend_inner(
            |backend| {
                backend.search_document(
                    query,
                    case_sensitive,
                    doc_id,
                    request_id,
                    cancel,
                    &counting,
                )
            },
            &|| counting.emitted.load(std::sync::atomic::Ordering::Relaxed) == 0,
        )
    }
}

fn error_is_worker_death(err: &AppError) -> bool {
    err.params
        .get("worker_died")
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

/// Counts streamed progress so a crashed streaming search is only retried
/// when nothing was emitted yet (retrying after partial batches would
/// duplicate hits in the UI).
struct CountingSink<'a> {
    inner: &'a dyn EventSink,
    emitted: std::sync::atomic::AtomicUsize,
}

impl EventSink for CountingSink<'_> {
    fn emit(&self, event: omniview_core::EngineEvent) {
        self.emitted
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        self.inner.emit(event);
    }
}

fn verify_streaming_source(
    handle: &dyn ResourceHandle,
    is_streaming: bool,
) -> Result<(), AppError> {
    if is_streaming {
        drop(handle.open_seekable_reader()?);
    }
    Ok(())
}

fn guarded_worker_open<T>(
    handle: &dyn ResourceHandle,
    open: impl FnOnce() -> Result<T, AppError>,
) -> Result<T, AppError> {
    drop(handle.open_seekable_reader()?);
    let worker = open()?;
    // PdfWorkerClient shuts down on Drop if the second observation rejects it.
    drop(handle.open_seekable_reader()?);
    Ok(worker)
}

fn resolve_stream_size(handle: &dyn ResourceHandle) -> Option<u64> {
    if let Some(sz) = handle.size_bytes() {
        return Some(sz);
    }
    let mut reader = handle.open_seekable_reader().ok()?;
    reader.seek(SeekFrom::End(0)).ok()
}

fn read_all_bytes(
    handle: &dyn ResourceHandle,
    size_hint: Option<u64>,
    max_bytes: u64,
) -> Result<Vec<u8>, AppError> {
    if size_hint.is_some_and(|size| size > max_bytes) {
        return Err(AppError::corrupted_document(
            "PDF exceeds in-memory safety limit",
        ));
    }
    // Open through the observed handle so the bytes come from the adopted
    // object, read at most max_bytes + 1, then re-verify: a replacement or
    // in-place rewrite during the read must not become the snapshot.
    let (mut reader, observation) = handle.open_seekable_reader_observed(&CancelToken::new())?;
    let expected_size = observation.size_bytes.or(size_hint);
    if expected_size.is_some_and(|size| size > max_bytes) {
        return Err(AppError::corrupted_document(
            "PDF exceeds in-memory safety limit",
        ));
    }
    let capacity = expected_size
        .unwrap_or(8192)
        .min(max_bytes)
        .min(16 * 1024 * 1024) as usize;
    let mut bytes = Vec::with_capacity(capacity);
    Read::by_ref(&mut reader)
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|e| AppError::internal(format!("read pdf: {e}")))?;
    if bytes.len() as u64 > max_bytes {
        return Err(AppError::corrupted_document(
            "PDF exceeds in-memory safety limit",
        ));
    }
    if expected_size.is_some_and(|size| size != bytes.len() as u64) {
        return Err(AppError::resource_status_error("source_changed", true));
    }
    drop(reader);
    drop(handle.open_seekable_reader()?);
    Ok(bytes)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct UnlockArgs {
    pub password: String,
}

impl UnlockArgs {
    pub const ACTION: &'static str = "pdf.unlock";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PrefetchPagesArgs {
    pub page_indices: Vec<u32>,
    pub scale: f32,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub rotation_deg: u16,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub lossless: bool,
}

impl PrefetchPagesArgs {
    pub const ACTION: &'static str = "pdf.prefetch_pages";
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PageIndexArgs {
    pub page_index: u32,
}

impl PageIndexArgs {
    pub const GET_PAGE_TEXT_ACTION: &'static str = "pdf.get_page_text";
    pub const GET_PAGE_CONTENT_BOX_ACTION: &'static str = "pdf.get_page_content_box";
    pub const GET_PAGE_LINKS_ACTION: &'static str = "pdf.get_page_links";
    pub const GET_PAGE_ANNOTATIONS_ACTION: &'static str = "pdf.get_page_annotations";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfSearchArgs {
    pub query: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub case_sensitive: bool,
}

impl PdfSearchArgs {
    pub const ACTION: &'static str = "pdf.search";
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfSearchDetailedArgs {
    pub query: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub case_sensitive: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub whole_word: bool,
}

impl PdfSearchDetailedArgs {
    pub const ACTION: &'static str = "pdf.search_detailed";
}

/// PDF-01 region-copy intent (`purpose=region-copy`): unlike viewport renders,
/// bad parameters, copy permissions, and the pixel budget are enforced
/// strictly here — never fail-open to a whole page, never silently downscale.
pub(crate) const REGION_COPY_MAX_PIXELS: u64 = 16 * 1024 * 1024;
pub(crate) const REGION_COPY_MAX_DIM: u32 = 4096;
const PDF_COPY_PERMISSION_BIT: u32 = 0x10;

fn region_copy_error(reason: &'static str) -> AppError {
    AppError::resource_status_error(reason, true)
}

pub(crate) fn pdf_copy_allowed(encrypted: bool, permissions: u32) -> bool {
    !encrypted || permissions & PDF_COPY_PERMISSION_BIT != 0
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct RegionCopyRequest {
    pub scale: f32,
    pub rotation_deg: u16,
    pub crop: PdfRenderCrop,
}

/// True when the query carries any `purpose` parameter at all.
fn query_has_purpose(query: Option<&str>) -> bool {
    query.is_some_and(|q| {
        q.split('&')
            .any(|pair| pair.split_once('=').is_some_and(|(k, _)| k == "purpose"))
    })
}

/// Strict parse for region-copy intent. Every parameter must be present,
/// finite, in range, and unduplicated; unknown keys are rejected so a
/// malformed request can never degrade into a viewport render.
pub(crate) fn parse_region_copy_query(query: Option<&str>) -> Result<RegionCopyRequest, AppError> {
    let invalid = || region_copy_error("pdf_region_invalid_params");
    let q = query.ok_or_else(invalid)?;
    let mut seen: Vec<&str> = Vec::new();
    let mut scale: Option<f32> = None;
    let mut rotation_deg: u16 = 0;
    let mut cx: Option<f32> = None;
    let mut cy: Option<f32> = None;
    let mut cw: Option<f32> = None;
    let mut ch: Option<f32> = None;
    let mut lossless = false;
    let mut purpose_ok = false;
    for pair in q.split('&') {
        if pair.is_empty() {
            return Err(invalid());
        }
        let (k, v) = pair.split_once('=').ok_or_else(invalid)?;
        if seen.contains(&k) {
            return Err(invalid());
        }
        seen.push(k);
        let parse_f32 = |raw: &str| -> Result<f32, AppError> {
            let parsed: f32 = raw.parse().map_err(|_| invalid())?;
            if parsed.is_finite() {
                Ok(parsed)
            } else {
                Err(invalid())
            }
        };
        match k {
            "purpose" => {
                if v != "region-copy" {
                    return Err(invalid());
                }
                purpose_ok = true;
            }
            "scale" => scale = Some(parse_f32(v)?),
            "rot" => {
                rotation_deg = match v {
                    "0" => 0,
                    "90" => 90,
                    "180" => 180,
                    "270" => 270,
                    _ => return Err(invalid()),
                };
            }
            "cx" => cx = Some(parse_f32(v)?),
            "cy" => cy = Some(parse_f32(v)?),
            "cw" => cw = Some(parse_f32(v)?),
            "ch" => ch = Some(parse_f32(v)?),
            "lossless" => lossless = v == "1" || v.eq_ignore_ascii_case("true"),
            // Session nonce / cancellable request id travel with every asset URL.
            "s" | "req" => {}
            _ => return Err(invalid()),
        }
    }
    let (Some(scale), Some(x), Some(y), Some(w), Some(h)) = (scale, cx, cy, cw, ch) else {
        return Err(invalid());
    };
    if !purpose_ok
        || !lossless
        || !(0.2..=8.0).contains(&scale)
        || !(0.0..=1.0).contains(&x)
        || !(0.0..=1.0).contains(&y)
        || w <= 0.0
        || h <= 0.0
        || w > 1.0
        || h > 1.0
        || x + w > 1.0001
        || y + h > 1.0001
    {
        return Err(invalid());
    }
    Ok(RegionCopyRequest {
        scale,
        rotation_deg,
        crop: PdfRenderCrop {
            x,
            y,
            w: w.min(1.0 - x),
            h: h.min(1.0 - y),
        },
    })
}

/// Output tile size mirroring the FFI math (full page rounds, tile ceils),
/// refusing anything past the single-side cap or the 16 MP budget.
pub(crate) fn region_copy_output_dims(
    metric: &PdfPageMetric,
    req: &RegionCopyRequest,
) -> Result<(u32, u32), AppError> {
    if !metric.width_pt.is_finite()
        || !metric.height_pt.is_finite()
        || metric.width_pt <= 0.0
        || metric.height_pt <= 0.0
    {
        return Err(region_copy_error("pdf_region_invalid_params"));
    }
    let sideways = req.rotation_deg == 90 || req.rotation_deg == 270;
    let (width_pt, height_pt) = if sideways {
        (metric.height_pt, metric.width_pt)
    } else {
        (metric.width_pt, metric.height_pt)
    };
    let full_w = (width_pt * req.scale).round().max(1.0);
    let full_h = (height_pt * req.scale).round().max(1.0);
    let out_w = (req.crop.w * full_w).ceil().max(1.0);
    let out_h = (req.crop.h * full_h).ceil().max(1.0);
    if out_w > REGION_COPY_MAX_DIM as f32
        || out_h > REGION_COPY_MAX_DIM as f32
        || out_w as u64 * out_h as u64 > REGION_COPY_MAX_PIXELS
    {
        return Err(region_copy_error("pdf_region_over_budget"));
    }
    Ok((out_w as u32, out_h as u32))
}

impl AssetProvider for PdfViewerSession {
    fn read_asset(
        &self,
        sub_path: &str,
        query: Option<&str>,
        ctx: &InvokeContext<'_>,
    ) -> Result<AssetPayload, AppError> {
        let parts: Vec<&str> = sub_path
            .trim_start_matches('/')
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();
        match parts.as_slice() {
            ["page", page_str] => {
                let page_index = page_str
                    .parse::<u32>()
                    .map_err(|_| AppError::invalid_uri(sub_path))?;
                if query_has_purpose(query) {
                    let req = parse_region_copy_query(query)?;
                    // Permissions and page size come from the loaded info
                    // (building it on first copy), never from the request.
                    let info = self.info()?;
                    if !info.plugin_installed {
                        return Err(AppError::plugin_not_installed(PDFIUM_PLUGIN_ID));
                    }
                    if info.password_required
                        || !pdf_copy_allowed(info.metadata.encrypted, info.metadata.permissions)
                    {
                        return Err(region_copy_error("pdf_copy_restricted"));
                    }
                    let metric = info
                        .pages
                        .get(page_index as usize)
                        .ok_or_else(|| region_copy_error("pdf_region_invalid_params"))?;
                    region_copy_output_dims(metric, &req)?;
                    let (bytes, mime) = self.render_region_copy(
                        PdfRenderRequest {
                            page_index,
                            scale: req.scale,
                            rotation_deg: req.rotation_deg,
                            crop: Some(req.crop),
                            priority: RenderPriority::High,
                            lossless: true,
                        },
                        &ctx.cancel,
                    )?;
                    return Ok(AssetPayload::from_arc(bytes, mime));
                }
                let mut scale = 1.0f32;
                let mut rotation_deg = 0u16;
                let mut cx: Option<f32> = None;
                let mut cy: Option<f32> = None;
                let mut cw: Option<f32> = None;
                let mut ch: Option<f32> = None;
                let mut pri_raw: Option<&str> = None;
                let mut lossless = false;
                if let Some(q) = query {
                    for pair in q.split('&') {
                        if let Some((k, v)) = pair.split_once('=') {
                            match k {
                                "scale" => {
                                    if let Ok(parsed) = v.parse::<f32>() {
                                        scale = parsed;
                                    }
                                }
                                "rot" => {
                                    if let Ok(parsed) = v.parse::<u16>() {
                                        rotation_deg = parsed;
                                    }
                                }
                                "cx" => cx = v.parse::<f32>().ok(),
                                "cy" => cy = v.parse::<f32>().ok(),
                                "cw" => cw = v.parse::<f32>().ok(),
                                "ch" => ch = v.parse::<f32>().ok(),
                                "pri" => pri_raw = Some(v),
                                "lossless" => {
                                    lossless = v == "1" || v.eq_ignore_ascii_case("true");
                                }
                                _ => {}
                            }
                        }
                    }
                }
                let crop = match (cx, cy, cw, ch) {
                    (Some(x), Some(y), Some(w), Some(h)) if w > 0.0 && h > 0.0 => {
                        Some(PdfRenderCrop { x, y, w, h })
                    }
                    _ => None,
                };
                let priority = match pri_raw {
                    Some(raw) => RenderPriority::from_str_opt(Some(raw)),
                    None if scale <= 0.35 => RenderPriority::Low,
                    None => RenderPriority::High,
                };
                let (bytes, mime) = self.render_page_with_options(
                    PdfRenderRequest {
                        page_index,
                        scale,
                        rotation_deg,
                        crop,
                        priority,
                        lossless,
                    },
                    &ctx.cancel,
                )?;
                Ok(AssetPayload::from_arc(bytes, mime))
            }
            ["print", "page", page_str] => {
                let page_index = page_str
                    .parse::<u32>()
                    .map_err(|_| AppError::invalid_uri(sub_path))?;
                let mut max_dim = 2400u32;
                if let Some(q) = query {
                    for pair in q.split('&') {
                        if let Some(("max_dim", v)) = pair.split_once('=') {
                            if let Ok(parsed) = v.parse::<u32>() {
                                max_dim = parsed;
                            }
                        }
                    }
                }
                let rendered = self.render_page_for_print(page_index, max_dim, &ctx.cancel)?;
                let mut out = Vec::with_capacity(8 + rendered.bgra.len());
                out.extend_from_slice(&rendered.width.to_le_bytes());
                out.extend_from_slice(&rendered.height.to_le_bytes());
                out.extend_from_slice(&rendered.bgra);
                Ok(AssetPayload::from_vec(out, "application/octet-stream"))
            }
            ["attachment", index_str] => {
                let index = index_str
                    .parse::<u32>()
                    .map_err(|_| AppError::invalid_uri(sub_path))?;
                let (name, bytes) = self.extract_attachment(index)?;
                let name_bytes = name.as_bytes();
                let mut out = Vec::with_capacity(4 + name_bytes.len() + bytes.len());
                out.extend_from_slice(&(name_bytes.len() as u32).to_le_bytes());
                out.extend_from_slice(name_bytes);
                out.extend_from_slice(&bytes);
                Ok(AssetPayload::from_vec(out, "application/octet-stream"))
            }
            _ => Err(AppError::invalid_uri(sub_path)),
        }
    }
}

impl DocumentSession for PdfViewerSession {
    fn viewer_kind(&self) -> &'static str {
        "pdf"
    }

    fn capabilities(&self) -> DocumentCapabilities {
        DocumentCapabilities {
            read: true,
            search: true,
            outline: true,
            text_extract: true,
            edit: false,
            export: false,
        }
    }

    fn metadata(&self) -> Result<DocumentMetadata, AppError> {
        Ok(DocumentMetadata {
            title: self.title.clone(),
            mime_or_ext: "pdf".to_string(),
            size_bytes: self.handle.size_bytes(),
        })
    }

    fn outline(&self) -> Result<Vec<OutlineNode>, AppError> {
        let info = self.info()?;
        Ok(info
            .outline
            .into_iter()
            .map(|item| OutlineNode {
                title: item.title,
                level: item.level,
            })
            .collect())
    }

    fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let info = self.info()?;
        if !info.plugin_installed || info.password_required {
            return Ok(());
        }
        for page_index in 0..info.page_count {
            let spans = self.get_page_text(page_index)?;
            if spans.is_empty() {
                continue;
            }
            let text = spans
                .into_iter()
                .map(|span| span.text)
                .collect::<Vec<_>>()
                .join(" ");
            sink(TextChunk {
                text,
                byte_offset: u64::from(page_index),
            })?;
        }
        Ok(())
    }

    fn invoke(
        self: Arc<Self>,
        action: &str,
        payload: serde_json::Value,
        ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        let to_json = |val: Result<serde_json::Value, serde_json::Error>| {
            val.map_err(|e| AppError::internal(format!("serialize pdf response: {e}")))
        };
        match action {
            GET_INFO_ACTION => to_json(serde_json::to_value(self.get_info_resolved()?)),
            GET_INITIAL_INFO_ACTION => {
                to_json(serde_json::to_value(self.get_initial_info_resolved()?))
            }
            GET_DOCUMENT_DETAILS_ACTION => to_json(serde_json::to_value(
                self.get_document_details(&ctx.cancel)?,
            )),
            UnlockArgs::ACTION => {
                let args: UnlockArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid pdf.unlock: {e}")))?;
                to_json(serde_json::to_value(self.unlock_args(args)?))
            }
            PrefetchPagesArgs::ACTION => {
                let args: PrefetchPagesArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid pdf.prefetch_pages: {e}")))?;
                self.prefetch_pages_for_doc(Some(ctx.doc_id), args)?;
                Ok(serde_json::Value::Null)
            }
            PageIndexArgs::GET_PAGE_TEXT_ACTION => {
                let args: PageIndexArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid pdf.get_page_text: {e}")))?;
                to_json(serde_json::to_value(self.get_page_text_args(args)?))
            }
            PageIndexArgs::GET_PAGE_CONTENT_BOX_ACTION => {
                let args: PageIndexArgs = serde_json::from_value(payload).map_err(|e| {
                    AppError::internal(format!("invalid pdf.get_page_content_box: {e}"))
                })?;
                to_json(serde_json::to_value(self.get_page_content_box_args(args)?))
            }
            PageIndexArgs::GET_PAGE_LINKS_ACTION => {
                let args: PageIndexArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid pdf.get_page_links: {e}")))?;
                to_json(serde_json::to_value(self.get_page_links_args(args)?))
            }
            PageIndexArgs::GET_PAGE_ANNOTATIONS_ACTION => {
                let args: PageIndexArgs = serde_json::from_value(payload).map_err(|e| {
                    AppError::internal(format!("invalid pdf.get_page_annotations: {e}"))
                })?;
                to_json(serde_json::to_value(self.get_page_annotations_args(args)?))
            }
            LIST_ALL_ANNOTATIONS_ACTION => to_json(serde_json::to_value(
                self.list_all_annotations(&ctx.cancel)?,
            )),
            GET_SIGNATURES_ACTION => {
                to_json(serde_json::to_value(self.get_signatures(&ctx.cancel)?))
            }
            PdfSearchDetailedArgs::ACTION => {
                let args: PdfSearchDetailedArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid pdf.search_detailed: {e}")))?;
                to_json(serde_json::to_value(self.search_detailed_args(args, ctx)?))
            }
            PdfSearchArgs::ACTION => {
                let args: PdfSearchArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid pdf.search: {e}")))?;
                self.search_args(args, ctx)?;
                Ok(serde_json::Value::Null)
            }
            _ => Err(AppError::unsupported_action("pdf", action)),
        }
    }

    fn as_asset_provider(&self) -> Option<&dyn AssetProvider> {
        Some(self)
    }

    fn trim_memory(&self) {
        self.text_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.content_box_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.links_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.annotations_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.render_cache.evict_session(self.session_id);
        self.controller.try_hibernate(HibernateReason::Trim, None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ErrorCode, ReadSeek, ResourceUri};
    use std::io::Cursor;

    struct MemPdf {
        uri: ResourceUri,
        bytes: Vec<u8>,
    }
    impl ResourceHandle for MemPdf {
        fn uri(&self) -> &ResourceUri {
            &self.uri
        }
        fn try_local_path(&self) -> Option<&Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            Some(self.bytes.len() as u64)
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
    }

    #[test]
    fn local_worker_wake_checks_replacement_before_and_during_open() {
        use omniview_core::{
            ObjectIdentity, ObservationScope, ObservedHandle, ResourceAvailability,
            ResourceObservation,
        };
        struct ChangingFile(ResourceUri, Arc<AtomicU64>);
        impl ResourceHandle for ChangingFile {
            fn uri(&self) -> &ResourceUri {
                &self.0
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(16)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                unreachable!()
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new([0u8; 16])))
            }
            fn observe_status(&self, _: &CancelToken) -> Result<ResourceObservation, AppError> {
                let mut obs = ResourceObservation::cached_only(Some(16));
                obs.availability = ResourceAvailability::Available;
                obs.scope = ObservationScope::OpenedObject;
                obs.modified_unix_nanos = Some(self.1.load(Ordering::SeqCst) as u128);
                obs.created_unix_nanos = Some(1);
                obs.object_identity = Some(ObjectIdentity {
                    scope: "win32_file_id".to_string(),
                    key: vec![1, 2, 3],
                });
                Ok(obs)
            }
        }
        let rev = Arc::new(AtomicU64::new(1));
        let handle = ObservedHandle::wrap(Arc::new(ChangingFile(
            ResourceUri::try_from("file:///D:/test.pdf".to_string()).unwrap(),
            rev.clone(),
        )));
        guarded_worker_open(handle.as_ref(), || Ok(())).unwrap();
        let err = guarded_worker_open(handle.as_ref(), || {
            rev.store(2, Ordering::SeqCst);
            Ok(())
        })
        .unwrap_err();
        assert_eq!(err.params["reason"], "source_changed");
        let err = guarded_worker_open::<()>(handle.as_ref(), || panic!("stale worker started"))
            .unwrap_err();
        assert_eq!(err.params["reason"], "source_changed");
    }

    #[test]
    fn streaming_source_verification_rejects_replacement_but_snapshot_continues() {
        use omniview_core::{
            ObjectIdentity, ObservationScope, ObservedHandle, ResourceAvailability,
            ResourceObservation,
        };
        struct ChangingFile(ResourceUri, Arc<AtomicU64>);
        impl ResourceHandle for ChangingFile {
            fn uri(&self) -> &ResourceUri {
                &self.0
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(16)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new([0u8; 16])))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new([0u8; 16])))
            }
            fn observe_status(&self, _: &CancelToken) -> Result<ResourceObservation, AppError> {
                let mut obs = ResourceObservation::cached_only(Some(16));
                obs.availability = ResourceAvailability::Available;
                obs.scope = ObservationScope::OpenedObject;
                obs.modified_unix_nanos = Some(10);
                obs.created_unix_nanos = Some(1);
                obs.object_identity = Some(ObjectIdentity {
                    scope: "win32_file_id".to_string(),
                    key: vec![self.1.load(Ordering::SeqCst) as u8],
                });
                Ok(obs)
            }
        }
        let identity = Arc::new(AtomicU64::new(1));
        let handle = ObservedHandle::wrap(Arc::new(ChangingFile(
            ResourceUri::parse("file:///D:/streaming.pdf").unwrap(),
            identity.clone(),
        )));
        verify_streaming_source(handle.as_ref(), true).unwrap();
        identity.store(2, Ordering::SeqCst);
        // Same size and mtime rename-over: streaming reads fail closed,
        // while an independent memory snapshot keeps serving adopted bytes.
        let err = verify_streaming_source(handle.as_ref(), true).unwrap_err();
        assert_eq!(err.params["reason"], "source_changed");
        verify_streaming_source(handle.as_ref(), false).unwrap();
    }

    #[test]
    fn small_snapshot_read_is_bounded_and_reverified_after_read() {
        use omniview_core::{
            ObjectIdentity, ObservationScope, ObservedHandle, ResourceAvailability,
            ResourceObservation,
        };
        use std::io::{Seek, SeekFrom};

        struct FlipOnEof {
            inner: Cursor<Vec<u8>>,
            identity: Arc<AtomicU64>,
        }
        impl Read for FlipOnEof {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let n = self.inner.read(buf)?;
                if n == 0 {
                    self.identity.store(2, Ordering::SeqCst);
                }
                Ok(n)
            }
        }
        impl Seek for FlipOnEof {
            fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
                self.inner.seek(pos)
            }
        }
        struct ChangingFile {
            uri: ResourceUri,
            identity: Arc<AtomicU64>,
        }
        impl ResourceHandle for ChangingFile {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(16)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(vec![0u8; 16])))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(FlipOnEof {
                    inner: Cursor::new(vec![0u8; 16]),
                    identity: self.identity.clone(),
                }))
            }
            fn observe_status(&self, _: &CancelToken) -> Result<ResourceObservation, AppError> {
                let mut obs = ResourceObservation::cached_only(Some(16));
                obs.availability = ResourceAvailability::Available;
                obs.scope = ObservationScope::OpenedObject;
                obs.modified_unix_nanos = Some(10);
                obs.created_unix_nanos = Some(1);
                obs.object_identity = Some(ObjectIdentity {
                    scope: "win32_file_id".to_string(),
                    key: vec![self.identity.load(Ordering::SeqCst) as u8],
                });
                Ok(obs)
            }
        }

        let identity = Arc::new(AtomicU64::new(1));
        let handle = ObservedHandle::wrap(Arc::new(ChangingFile {
            uri: ResourceUri::parse("file:///D:/small.pdf").unwrap(),
            identity,
        }));
        // Unknown/stale size hints cannot make the snapshot read unbounded.
        let err = read_all_bytes(handle.as_ref(), None, 8).unwrap_err();
        assert_eq!(err.code, ErrorCode::CorruptedDocument);
        // Replacement during the read is caught by the post-read verification
        // instead of becoming the adopted snapshot.
        let err = read_all_bytes(handle.as_ref(), Some(16), 16).unwrap_err();
        assert_eq!(err.params["reason"], "source_changed");
    }

    #[test]
    fn backend_transition_clears_page_derived_caches() {
        let session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/valid.pdf").unwrap(),
                bytes: b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n10\n%%EOF\n"
                    .to_vec(),
            }),
            "valid.pdf".to_string(),
            None,
        )
        .expect("pending plugin session");
        *session.info_cache.lock().unwrap() = Some(PdfDocumentInfo {
            plugin_installed: true,
            password_required: false,
            page_count: 1,
            title: "stale".to_string(),
            pages: Vec::new(),
            outline: Vec::new(),
            metadata: PdfDocumentMetadata::default(),
            attachments: Vec::new(),
        });
        session.text_cache.lock().unwrap().insert(0, Vec::new(), 64);
        session.links_cache.lock().unwrap().insert(0, Vec::new());
        session.clear_backend_caches();
        assert!(session.info_cache.lock().unwrap().is_none());
        assert!(session.link_context.lock().unwrap().is_none());
        assert!(session.text_cache.lock().unwrap().get(0).is_none());
        assert!(session.links_cache.lock().unwrap().get(0).is_none());
    }

    #[test]
    fn enforces_lru_render_cache_budget_with_zero_copy_arc() {
        let mut cache = PagePngLruCache::new(100);
        let key0 = GlobalRenderKey {
            session_id: 1,
            key: RenderKey {
                page_index: 0,
                scale_milli: 500,
                rotation_code: 0,
                crop: None,
                lossless: false,
            },
        };
        let key1 = GlobalRenderKey {
            session_id: 2,
            key: RenderKey {
                page_index: 1,
                scale_milli: 500,
                rotation_code: 1,
                crop: Some(QuantizedCrop {
                    x: 0,
                    y: 0,
                    w: 500,
                    h: 500,
                }),
                lossless: false,
            },
        };
        cache.insert(key0, Arc::from(vec![1u8; 60]), "image/png");
        cache.insert(key1, Arc::from(vec![2u8; 60]), "image/jpeg");
        assert!(cache.get(key0).is_none());
        let (hit_bytes, hit_mime) = cache.get(key1).expect("key1 retained");
        assert_eq!(hit_bytes.len(), 60);
        assert_eq!(hit_mime, "image/jpeg");

        // Evicting session 2 releases its bytes immediately.
        cache.evict_session(2);
        assert_eq!(cache.total_bytes, 0);
        assert!(cache.get(key1).is_none());

        // BoundedPageLru evicts least-recently-used page when exceeding capacity.
        let mut lru: BoundedPageLru<u32> = BoundedPageLru::new(2);
        lru.insert(0, 10);
        lru.insert(1, 20);
        assert_eq!(lru.get(0), Some(10));
        lru.insert(2, 30);
        assert_eq!(lru.get(1), None);
        assert_eq!(lru.get(0), Some(10));
        assert_eq!(lru.get(2), Some(30));
    }

    #[test]
    fn opens_valid_pdf_in_pending_plugin_mode_and_rejects_broken_pdf() {
        let valid_uri = ResourceUri::parse("file:///D:/valid.pdf").unwrap();
        let valid_bytes =
            b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n10\n%%EOF\n".to_vec();
        let session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: valid_uri,
                bytes: valid_bytes,
            }),
            "valid.pdf".to_string(),
            None,
        )
        .expect("pending plugin session");
        let info = session.info().expect("info");
        assert!(!info.plugin_installed);
        assert!(!info.password_required);

        let bad_uri = ResourceUri::parse("file:///D:/bad.pdf").unwrap();
        let err = match PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: bad_uri,
                bytes: b"%PDF-CORRUPT".to_vec(),
            }),
            "bad.pdf".to_string(),
            None,
        ) {
            Ok(_) => panic!("corrupted pdf must fail"),
            Err(e) => e,
        };
        assert_eq!(err.code, ErrorCode::CorruptedDocument);
    }

    #[test]
    fn get_signatures_scans_without_pdfium_and_caches() {
        let bytes = crate::signature::tests::signed_pdf(b"Zhang San", 4096, b"");
        let session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/signed.pdf").unwrap(),
                bytes,
            }),
            "signed.pdf".to_string(),
            None,
        )
        .expect("pending plugin session");
        let info = session
            .get_signatures(&CancelToken::new())
            .expect("signatures");
        assert_eq!(info.signatures.len(), 1);
        assert_eq!(info.signatures[0].signer_name.as_deref(), Some("Zhang San"));
        assert!(info.signatures[0].has_appearance);
        // Second call serves the session cache.
        let again = session
            .get_signatures(&CancelToken::new())
            .expect("cached signatures");
        assert_eq!(again.signatures.len(), 1);
    }

    fn build_broken_toc_test_pdf() -> Vec<u8> {
        // 10-page PDF (0..9):
        //   p0: Cover
        //   p1: Contents with chapter-relative corrupted GoTo links:
        //       "Chapter 1 Alpha" -> dest 0 (true: 3)
        //       "1.1 Intro"       -> dest 1 (true: 4)
        //       "1.2 Nested"      -> dest 2 (true: 5, not in outline)
        //       "Chapter 2 Beta"  -> dest 0 (true: 7)
        //       "2.1 Deep Dive"   -> dest 1 (true: 8)
        //   Outlines accurately point to p1, p3, p4, p7, p8.
        let page_count = 10usize;
        let mut objs: Vec<Option<Vec<u8>>> = vec![None; 64];
        let font_id = 3usize;
        let pages_id = 2usize;
        let first_page_id = 4usize; // pages: 4..13
        let first_content_id = 14usize; // contents: 14..23
        let first_annot_id = 24usize; // 5 link annots on page 1: 24..28
        let outlines_id = 29usize;
        let bm_base = 30usize; // 5 outline items: 30..34

        objs[font_id] = Some(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec());

        let toc_lines = [
            ("Chapter 1 Alpha", 0usize, 700),
            ("1.1 Intro", 1usize, 660),
            ("1.2 Nested", 2usize, 620),
            ("Chapter 2 Beta", 0usize, 580),
            ("2.1 Deep Dive", 1usize, 540),
        ];

        for (i, &(_, raw_dest_idx, y)) in toc_lines.iter().enumerate() {
            let dest_page_obj = first_page_id + raw_dest_idx;
            let annot = format!(
                "<< /Type /Annot /Subtype /Link /Rect [60 {} 320 {}] /Border [0 0 0] /A << /S /GoTo /D [{} 0 R /Fit] >> >>",
                y - 4,
                y + 18,
                dest_page_obj
            );
            objs[first_annot_id + i] = Some(annot.into_bytes());
        }

        let mut kids = String::new();
        for p in 0..page_count {
            let pid = first_page_id + p;
            let cid = first_content_id + p;
            kids.push_str(&format!("{pid} 0 R "));

            let stream_text = if p == 1 {
                let mut s = String::from("BT /F1 14 Tf\n");
                for (label, _, y) in &toc_lines {
                    s.push_str(&format!("1 0 0 1 70 {y} Tm ({label}) Tj\n"));
                }
                s.push_str("ET\n");
                s
            } else {
                format!("BT /F1 14 Tf 70 700 Tm (Page {}) Tj ET\n", p + 1)
            };
            objs[cid] = Some(
                format!(
                    "<< /Length {} >>\nstream\n{}endstream",
                    stream_text.len(),
                    stream_text
                )
                .into_bytes(),
            );

            let annots_part = if p == 1 {
                format!(
                    " /Annots [{} 0 R {} 0 R {} 0 R {} 0 R {} 0 R]",
                    first_annot_id,
                    first_annot_id + 1,
                    first_annot_id + 2,
                    first_annot_id + 3,
                    first_annot_id + 4
                )
            } else {
                String::new()
            };
            objs[pid] = Some(
                format!(
                    "<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {cid} 0 R{annots_part} >>"
                )
                .into_bytes(),
            );
        }

        objs[pages_id] = Some(
            format!(
                "<< /Type /Pages /Kids [{}] /Count {} >>",
                kids.trim(),
                page_count
            )
            .into_bytes(),
        );

        // Flat outline items (level 1): Contents(1), Chapter 1. Alpha(3), 1.1 Intro(4), Chapter 2. Beta(7), 2.1 Deep Dive(8)
        // Nest 1.1 under Chapter 1 and 2.1 under Chapter 2 so chapter ranges [3..7) and [7..10) are cleanly structured.
        let bm_contents = bm_base;
        let bm_ch1 = bm_base + 1;
        let bm_s11 = bm_base + 2;
        let bm_ch2 = bm_base + 3;
        let bm_s21 = bm_base + 4;

        objs[outlines_id] = Some(
            format!("<< /Type /Outlines /First {bm_contents} 0 R /Last {bm_ch2} 0 R /Count 5 >>")
                .into_bytes(),
        );
        objs[bm_contents] = Some(
            format!(
                "<< /Title (Contents) /Parent {outlines_id} 0 R /Next {bm_ch1} 0 R /Dest [{} 0 R /Fit] >>",
                first_page_id + 1
            )
            .into_bytes(),
        );
        objs[bm_ch1] = Some(
            format!(
                "<< /Title (Chapter 1. Alpha) /Parent {outlines_id} 0 R /Prev {bm_contents} 0 R /Next {bm_ch2} 0 R /First {bm_s11} 0 R /Last {bm_s11} 0 R /Count 1 /Dest [{} 0 R /Fit] >>",
                first_page_id + 3
            )
            .into_bytes(),
        );
        objs[bm_s11] = Some(
            format!(
                "<< /Title (1.1 Intro) /Parent {bm_ch1} 0 R /Dest [{} 0 R /Fit] >>",
                first_page_id + 4
            )
            .into_bytes(),
        );
        objs[bm_ch2] = Some(
            format!(
                "<< /Title (Chapter 2. Beta) /Parent {outlines_id} 0 R /Prev {bm_ch1} 0 R /First {bm_s21} 0 R /Last {bm_s21} 0 R /Count 1 /Dest [{} 0 R /Fit] >>",
                first_page_id + 7
            )
            .into_bytes(),
        );
        objs[bm_s21] = Some(
            format!(
                "<< /Title (2.1 Deep Dive) /Parent {bm_ch2} 0 R /Dest [{} 0 R /Fit] >>",
                first_page_id + 8
            )
            .into_bytes(),
        );

        objs[1] = Some(
            format!("<< /Type /Catalog /Pages {pages_id} 0 R /Outlines {outlines_id} 0 R >>")
                .into_bytes(),
        );

        let max_id = bm_s21;
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = vec![0usize; max_id + 1];
        for id in 1..=max_id {
            offsets[id] = out.len();
            let body = objs[id].as_ref().expect("object present");
            out.extend_from_slice(format!("{id} 0 obj\n").as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref_pos = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", max_id + 1).as_bytes());
        for &off in &offsets[1..=max_id] {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n",
                max_id + 1
            )
            .as_bytes(),
        );
        out
    }

    #[test]
    fn self_heals_broken_chapter_relative_toc_links_with_real_pdfium() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }
        let uri = ResourceUri::parse("file:///D:/broken_toc.pdf").unwrap();
        let bytes = build_broken_toc_test_pdf();
        let session = PdfViewerSession::open(
            Arc::new(MemPdf { uri, bytes }),
            "broken_toc.pdf".to_string(),
            Some(&dll),
        )
        .expect("open synthetic broken-toc pdf");
        let info = session.info().expect("info");
        assert_eq!(info.page_count, 10);
        assert_eq!(info.outline.len(), 5);

        let links = session.get_page_links(1).expect("page 1 links");
        assert_eq!(links.len(), 5);
        let dests: Vec<u32> = links
            .iter()
            .map(|l| match l.target {
                PdfLinkTarget::InternalPage { page_index, .. } => page_index,
                PdfLinkTarget::ExternalUri { .. } => panic!("expected internal link"),
            })
            .collect();
        // Raw destinations were [0, 1, 2, 0, 1]; repaired targets must be [3, 4, 5, 7, 8].
        assert_eq!(dests, vec![3, 4, 5, 7, 8]);
    }

    fn build_xyz_dest_test_pdf() -> Vec<u8> {
        // 3-page PDF where outline item "Midway Section" and a page-0 link both use
        // `/XYZ 0 396 0` on page 2 (height 792 -> normalized top-down Y = 0.5).
        let mut objs: Vec<Option<Vec<u8>>> = vec![None; 16];
        objs[2] = Some(b"<< /Type /Pages /Kids [4 0 R 5 0 R 6 0 R] /Count 3 >>".to_vec());
        objs[3] = Some(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec());
        let mk_stream = |s: &str| -> Vec<u8> {
            format!("<< /Length {} >>\nstream\n{}endstream", s.len(), s).into_bytes()
        };
        objs[7] = Some(mk_stream(
            "BT /F1 14 Tf 1 0 0 1 70 700 Tm (Jump to Midway) Tj ET\n",
        ));
        objs[8] = Some(mk_stream(
            "BT /F1 14 Tf 1 0 0 1 70 700 Tm (Page Two) Tj ET\n",
        ));
        objs[9] = Some(mk_stream(
            "BT /F1 14 Tf 1 0 0 1 70 396 Tm (Midway Target) Tj ET\n",
        ));
        objs[10] = Some(
            b"<< /Type /Annot /Subtype /Link /Rect [60 690 260 720] /Border [0 0 0] /Dest [6 0 R /XYZ 0 396 0] >>".to_vec(),
        );
        objs[4] = Some(
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 7 0 R /Annots [10 0 R] >>".to_vec(),
        );
        objs[5] = Some(
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 8 0 R >>".to_vec(),
        );
        objs[6] = Some(
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 9 0 R >>".to_vec(),
        );
        objs[11] = Some(b"<< /Type /Outlines /First 12 0 R /Last 12 0 R /Count 1 >>".to_vec());
        objs[12] = Some(
            b"<< /Title (Midway Section) /Parent 11 0 R /Dest [6 0 R /XYZ 0 396 0] >>".to_vec(),
        );
        objs[1] = Some(b"<< /Type /Catalog /Pages 2 0 R /Outlines 11 0 R >>".to_vec());

        let max_id = 12usize;
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = vec![0usize; max_id + 1];
        for id in 1..=max_id {
            offsets[id] = out.len();
            let body = objs[id].as_ref().expect("obj");
            out.extend_from_slice(format!("{id} 0 obj\n").as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref_pos = out.len();
        out.extend_from_slice(format!("xref\n0 {}\n0000000000 65535 f \n", max_id + 1).as_bytes());
        for &off in &offsets[1..=max_id] {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n",
                max_id + 1
            )
            .as_bytes(),
        );
        out
    }

    #[test]
    fn streams_pdf_via_custom_document_and_extracts_xyz_target_y_with_real_pdfium() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }
        let uri = ResourceUri::parse("file:///D:/xyz_stream.pdf").unwrap();
        let bytes = build_xyz_dest_test_pdf();
        // Force streaming path (`threshold = 0`) to exercise `FPDF_LoadCustomDocument`.
        let session = PdfViewerSession::open_with_stream_threshold(
            Arc::new(MemPdf { uri, bytes }),
            "xyz_stream.pdf".to_string(),
            Some(&dll),
            0,
        )
        .expect("open streaming pdf");
        assert!(session.is_streaming());

        let info = session.info().expect("info");
        assert_eq!(info.page_count, 3);
        assert_eq!(info.outline.len(), 1);
        assert_eq!(info.outline[0].page_index, Some(2));
        let outline_y = info.outline[0].target_y.expect("outline target_y");
        assert!((outline_y - 0.5).abs() < 0.02, "got outline_y={outline_y}");

        let links = session.get_page_links(0).expect("page 0 links");
        assert_eq!(links.len(), 1);
        match links[0].target {
            PdfLinkTarget::InternalPage {
                page_index,
                target_y,
            } => {
                assert_eq!(page_index, 2);
                let y = target_y.expect("link target_y");
                assert!((y - 0.5).abs() < 0.02, "got link target_y={y}");
            }
            _ => panic!("expected internal link"),
        }

        // Verify rendering and search both work seamlessly over the custom stream.
        let (png, mime) = session
            .render_page(2, 1.0, &CancelToken::new())
            .expect("render streamed page");
        assert_eq!(mime, "image/png");
        assert!(png.starts_with(b"\x89PNG"));

        let search = session
            .search_detailed("Midway Target", false, false, &CancelToken::new())
            .expect("search streamed pdf");
        assert_eq!(search.total_matches, 1);
        assert_eq!(search.matches[0].page_index, 2);

        // Verify per-char merged text extraction preserves complete line text without truncation
        let spans = session.get_page_text(2).expect("extract page 2 text");
        assert_eq!(spans.len(), 1);
        assert_eq!(spans[0].text, "Midway Target");
        assert!(spans[0].w > 0.05 && spans[0].h > 0.01);
    }

    fn assemble_test_pdf(objects: &[Vec<u8>]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = vec![0usize; objects.len() + 1];
        for (idx, body) in objects.iter().enumerate() {
            let id = idx + 1;
            offsets[id] = out.len();
            out.extend_from_slice(format!("{id} 0 obj\n").as_bytes());
            out.extend_from_slice(body);
            out.extend_from_slice(b"\nendobj\n");
        }
        let xref_pos = out.len();
        out.extend_from_slice(
            format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
        );
        for &off in &offsets[1..] {
            out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        out
    }

    fn dark_pixel_bbox(png_bytes: &[u8]) -> (f32, f32, f32, f32) {
        let img = image::load_from_memory(png_bytes)
            .expect("decode png")
            .to_rgb8();
        let (w, h) = img.dimensions();
        let (mut min_x, mut min_y, mut max_x, mut max_y) = (w, h, 0u32, 0u32);
        for y in 0..h {
            for x in 0..w {
                let p = img.get_pixel(x, y);
                if p[0] < 220 || p[1] < 220 || p[2] < 220 {
                    min_x = min_x.min(x);
                    min_y = min_y.min(y);
                    max_x = max_x.max(x);
                    max_y = max_y.max(y);
                }
            }
        }
        (
            min_x as f32 / w as f32,
            min_y as f32 / h as f32,
            (max_x + 1 - min_x) as f32 / w as f32,
            (max_y + 1 - min_y) as f32 / h as f32,
        )
    }

    #[test]
    fn aligns_text_links_search_and_dest_on_rotated_and_cropbox_pdfs_with_real_pdfium() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }

        // 1) Intrinsic /Rotate 90 page
        let rot_stream = "0 0 0 rg BT /F1 18 Tf 100 700 Td (IntrinsicRotatedText) Tj ET\n";
        let rot_pdf = assemble_test_pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate 90 /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R /Annots [8 0 R] >>".to_vec(),
            format!(
                "<< /Length {} >>\nstream\n{rot_stream}endstream",
                rot_stream.len()
            )
            .into_bytes(),
            b"<< /Type /Outlines /First 7 0 R /Last 7 0 R /Count 1 >>".to_vec(),
            b"<< /Title (TopOfRotatedPage) /Parent 6 0 R /Dest [4 0 R /XYZ 100 700 0] >>".to_vec(),
            b"<< /Type /Annot /Subtype /Link /Rect [95 690 290 725] /Border [0 0 0] /A << /S /URI /URI (https://example.com/rot90) >> >>".to_vec(),
        ]);

        let rot_session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/rot90_verify.pdf").unwrap(),
                bytes: rot_pdf,
            }),
            "rot90_verify.pdf".into(),
            Some(&dll),
        )
        .expect("open rotated pdf");

        let (rot_png, _) = rot_session
            .render_page(0, 1.0, &CancelToken::new())
            .expect("render rot90");
        let (rx, ry, _rw, _rh) = dark_pixel_bbox(&rot_png);
        let rot_spans = rot_session.get_page_text(0).expect("rot90 text");
        assert_eq!(rot_spans.len(), 1);
        assert_eq!(rot_spans[0].angle_deg, 90);
        assert!(
            (rot_spans[0].x - rx).abs() < 0.04 && (rot_spans[0].y - ry).abs() < 0.04,
            "rot90 span {:?} must align with rendered text ({rx:.3}, {ry:.3})",
            rot_spans[0]
        );
        assert!(
            rot_spans[0].h > rot_spans[0].w,
            "rot90 span must be vertical"
        );

        let rot_links = rot_session.get_page_links(0).expect("rot90 links");
        assert_eq!(rot_links.len(), 1);
        assert!(
            (rot_links[0].x - rx).abs() < 0.05 && (rot_links[0].y - ry).abs() < 0.05,
            "rot90 link {:?} must align with rendered text ({rx:.3}, {ry:.3})",
            rot_links[0]
        );

        let rot_search = rot_session
            .search_detailed("IntrinsicRotatedText", false, false, &CancelToken::new())
            .expect("rot90 search");
        assert_eq!(rot_search.total_matches, 1);
        let srect = rot_search.matches[0].rects[0];
        assert!(
            (srect.x - rx).abs() < 0.04 && (srect.y - ry).abs() < 0.04,
            "rot90 search rect {:?} must align with rendered text ({rx:.3}, {ry:.3})",
            srect
        );

        let rot_info = rot_session.info().expect("rot90 info");
        let rot_dest_y = rot_info.outline[0].target_y.expect("rot90 target_y");
        assert!(
            (rot_dest_y - ry).abs() < 0.04,
            "rot90 outline target_y={rot_dest_y} should match ry={ry}"
        );

        // 2) Non-zero /CropBox [100 100 500 700] inside /MediaBox [0 0 612 792]
        let crop_stream = "0 0 0 rg BT /F1 16 Tf 150 650 Td (CropBoxText) Tj ET\n";
        let crop_pdf = assemble_test_pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R /Outlines 6 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /CropBox [100 100 500 700] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R /Annots [8 0 R] >>".to_vec(),
            format!(
                "<< /Length {} >>\nstream\n{crop_stream}endstream",
                crop_stream.len()
            )
            .into_bytes(),
            b"<< /Type /Outlines /First 7 0 R /Last 7 0 R /Count 1 >>".to_vec(),
            b"<< /Title (CropHeading) /Parent 6 0 R /Dest [4 0 R /XYZ 150 650 0] >>".to_vec(),
            b"<< /Type /Annot /Subtype /Link /Rect [145 640 270 670] /Border [0 0 0] /A << /S /URI /URI (https://example.com/crop) >> >>".to_vec(),
        ]);

        let crop_session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/cropbox_verify.pdf").unwrap(),
                bytes: crop_pdf,
            }),
            "cropbox_verify.pdf".into(),
            Some(&dll),
        )
        .expect("open cropbox pdf");

        let (crop_png, _) = crop_session
            .render_page(0, 2.0, &CancelToken::new())
            .expect("render cropbox 2x");
        // Verify compact RGB8 + Default + Sub PNG encoding (well under 200 KB for sparse 2x page)
        assert!(
            crop_png.len() < 128 * 1024,
            "2x PNG must be compact RGB8 compressed, got {} bytes",
            crop_png.len()
        );
        let (cx, cy, _cw, _ch) = dark_pixel_bbox(&crop_png);
        let crop_spans = crop_session.get_page_text(0).expect("crop text");
        assert_eq!(crop_spans.len(), 1);
        assert_eq!(crop_spans[0].angle_deg, 0);
        assert!(
            (crop_spans[0].x - cx).abs() < 0.04 && (crop_spans[0].y - cy).abs() < 0.04,
            "cropbox span {:?} must align with rendered text ({cx:.3}, {cy:.3})",
            crop_spans[0]
        );
        // Second call hits text LRU cache with identical spans
        assert_eq!(crop_session.get_page_text(0).unwrap().len(), 1);

        let crop_links = crop_session.get_page_links(0).expect("crop links");
        assert_eq!(crop_links.len(), 1);
        assert!(
            (crop_links[0].x - cx).abs() < 0.05 && (crop_links[0].y - cy).abs() < 0.05,
            "cropbox link {:?} must align with rendered text ({cx:.3}, {cy:.3})",
            crop_links[0]
        );

        let crop_info = crop_session.info().expect("crop info");
        let crop_dest_y = crop_info.outline[0].target_y.expect("crop target_y");
        assert!(
            (crop_dest_y - 0.0833).abs() < 0.03,
            "cropbox target_y={crop_dest_y} should be ~0.0833"
        );
    }

    #[test]
    fn preserves_null_dest_outline_containers_as_none_with_real_pdfium() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }
        let mut objs: Vec<Vec<u8>> = Vec::new();
        objs.push(b"<< /Type /Catalog /Pages 2 0 R /Outlines 12 0 R >>".to_vec());
        objs.push(b"<< /Type /Pages /Kids [4 0 R 6 0 R 8 0 R 10 0 R] /Count 4 >>".to_vec());
        objs.push(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec());
        for i in 0..4 {
            let content_id = 5 + i * 2;
            objs.push(
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>"
                )
                .into_bytes(),
            );
            let s = format!("BT /F1 14 Tf 70 700 Td (Page {}) Tj ET\n", i + 1);
            objs.push(format!("<< /Length {} >>\nstream\n{s}endstream", s.len()).into_bytes());
        }
        objs.push(b"<< /Type /Outlines /First 13 0 R /Last 14 0 R /Count 3 >>".to_vec());
        objs.push(
            b"<< /Title (Chapter 1) /Parent 12 0 R /Next 14 0 R /Dest [6 0 R /Fit] >>".to_vec(),
        );
        objs.push(
            b"<< /Title (Part II Container) /Parent 12 0 R /Prev 13 0 R /First 15 0 R /Last 15 0 R /Count 1 >>"
                .to_vec(),
        );
        objs.push(b"<< /Title (Chapter 2) /Parent 14 0 R /Dest [10 0 R /Fit] >>".to_vec());

        let session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/nulldest_verify.pdf").unwrap(),
                bytes: assemble_test_pdf(&objs),
            }),
            "nulldest_verify.pdf".into(),
            Some(&dll),
        )
        .expect("open nulldest pdf");

        let info = session.info().expect("info");
        assert_eq!(info.outline.len(), 3);
        assert_eq!(info.outline[0].page_index, Some(1));
        assert_eq!(info.outline[1].title, "Part II Container");
        assert_eq!(info.outline[1].page_index, None);
        assert_eq!(info.outline[2].page_index, Some(3));
    }

    #[test]
    fn renders_acroform_text_field_without_ap_stream_and_reports_rotate_270_with_real_pdfium() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }

        // 1) Blank page with an AcroForm /Tx widget containing /V but NO /AP appearance stream.
        let form_pdf = assemble_test_pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [5 0 R] /NeedAppearances true /DR << /Font << /Helv 3 0 R >> >> /DA (/Helv 18 Tf 0 g) >> >>".to_vec(),
            b"<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [5 0 R] >>".to_vec(),
            b"<< /Type /Annot /Subtype /Widget /FT /Tx /T (FullName) /V (OmniFormValue) /DA (/Helv 18 Tf 0 g) /Rect [100 600 420 660] /P 4 0 R >>".to_vec(),
        ]);

        let form_session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/acroform_no_ap.pdf").unwrap(),
                bytes: form_pdf,
            }),
            "acroform_no_ap.pdf".into(),
            Some(&dll),
        )
        .expect("open acroform pdf");

        let (form_img, mime) = form_session
            .render_page(0, 1.5, &CancelToken::new())
            .expect("render acroform page");
        assert_eq!(mime, "image/png");
        let (fx, fy, fw, fh) = dark_pixel_bbox(&form_img);
        // Widget rect [100 600 420 660] on 612x792 maps to x in [0.16, 0.69], y in [0.16, 0.24].
        assert!(
            fw > 0.05
                && fh > 0.005
                && (0.14..=0.30).contains(&fx)
                && (0.14..=0.28).contains(&fy),
            "expected rendered AcroForm text inside widget rect, got bbox=({fx:.3}, {fy:.3}, {fw:.3}, {fh:.3})"
        );

        // 2) Intrinsic /Rotate 270 page reports angle_deg == 270 on extracted spans.
        let rot270_stream = "0 0 0 rg BT /F1 18 Tf 100 700 Td (Rotated270Text) Tj ET\n";
        let rot270_pdf = assemble_test_pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Rotate 270 /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>".to_vec(),
            format!(
                "<< /Length {} >>\nstream\n{rot270_stream}endstream",
                rot270_stream.len()
            )
            .into_bytes(),
        ]);
        let rot270_session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/rot270_verify.pdf").unwrap(),
                bytes: rot270_pdf,
            }),
            "rot270_verify.pdf".into(),
            Some(&dll),
        )
        .expect("open rot270 pdf");
        let spans270 = rot270_session.get_page_text(0).expect("rot270 text");
        assert_eq!(spans270.len(), 1);
        assert_eq!(spans270[0].angle_deg, 270);
    }

    #[test]
    fn switches_high_entropy_scanned_page_to_jpeg_and_preserves_mime_in_cache() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }

        // Deterministic photographic gradient + subtle paper grain to simulate a scanned PDF page.
        let img_w: u32 = 512;
        let img_h: u32 = 512;
        let mut raw_rgb = Vec::with_capacity((img_w * img_h * 3) as usize);
        let mut state: u32 = 0x1234_5678;
        for y in 0..img_h {
            let fy = y as f32 / img_h as f32;
            for x in 0..img_w {
                let fx = x as f32 / img_w as f32;
                state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let grain = ((state >> 24) as i32 % 13) - 6;
                let r = (128.0 + 95.0 * (fx * 9.0 + fy * 3.0).sin() + grain as f32)
                    .clamp(0.0, 255.0) as u8;
                let g = (128.0 + 90.0 * (fy * 11.0 - fx * 4.0).cos() + grain as f32)
                    .clamp(0.0, 255.0) as u8;
                let b =
                    (128.0 + 85.0 * ((fx + fy) * 7.0).sin() + grain as f32).clamp(0.0, 255.0) as u8;
                raw_rgb.push(r);
                raw_rgb.push(g);
                raw_rgb.push(b);
            }
        }
        let mut img_obj = format!(
            "<< /Type /XObject /Subtype /Image /Width {img_w} /Height {img_h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length {} >>\nstream\n",
            raw_rgb.len()
        )
        .into_bytes();
        img_obj.extend_from_slice(&raw_rgb);
        img_obj.extend_from_slice(b"\nendstream");

        let draw_stream = "q 612 0 0 792 0 0 cm /Im0 Do Q\n";
        let scanned_pdf = assemble_test_pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>".to_vec(),
            format!(
                "<< /Length {} >>\nstream\n{draw_stream}endstream",
                draw_stream.len()
            )
            .into_bytes(),
            img_obj.clone(),
        ]);

        let session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/scanned_photo.pdf").unwrap(),
                bytes: scanned_pdf,
            }),
            "scanned_photo.pdf".into(),
            Some(&dll),
        )
        .expect("open scanned pdf");

        let (first_bytes, first_mime) = session
            .render_page(0, 1.5, &CancelToken::new())
            .expect("render scanned page");
        assert_eq!(first_mime, "image/jpeg");
        assert!(
            first_bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
            "expected JPEG SOI header"
        );
        assert!(
            first_bytes.len() < 450 * 1024,
            "JPEG payload should be compact, got {} bytes",
            first_bytes.len()
        );

        // Cache hit must preserve `image/jpeg` MIME and exact payload.
        let (cached_bytes, cached_mime) = session
            .render_page(0, 1.5, &CancelToken::new())
            .expect("render cached scanned page");
        assert_eq!(cached_mime, "image/jpeg");
        assert_eq!(cached_bytes, first_bytes);

        // Lossless toggle forces PNG and stays isolated in cache key from JPEG entry.
        let (lossless_bytes, lossless_mime) = session
            .render_page_with_options(
                PdfRenderRequest {
                    page_index: 0,
                    scale: 1.5,
                    rotation_deg: 0,
                    crop: None,
                    priority: RenderPriority::High,
                    lossless: true,
                },
                &CancelToken::new(),
            )
            .expect("render lossless scanned page");
        assert_eq!(lossless_mime, "image/png");
        assert!(lossless_bytes.starts_with(b"\x89PNG"));

        // Hybrid page (text + high-entropy photo) forces PNG even with lossless=false.
        let hybrid_draw =
            "q 612 0 0 792 0 0 cm /Im0 Do Q\nBT /F1 12 Tf 40 740 Td (Caption Text) Tj ET\n";
        let hybrid_pdf = assemble_test_pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> /XObject << /Im0 5 0 R >> >> /Contents 4 0 R >>".to_vec(),
            format!(
                "<< /Length {} >>\nstream\n{hybrid_draw}endstream",
                hybrid_draw.len()
            )
            .into_bytes(),
            img_obj,
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        ]);
        let hybrid_session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/hybrid_photo.pdf").unwrap(),
                bytes: hybrid_pdf,
            }),
            "hybrid_photo.pdf".into(),
            Some(&dll),
        )
        .expect("open hybrid pdf");
        let (hybrid_bytes, hybrid_mime) = hybrid_session
            .render_page(0, 1.5, &CancelToken::new())
            .expect("render hybrid page");
        assert_eq!(hybrid_mime, "image/png");
        assert!(hybrid_bytes.starts_with(b"\x89PNG"));
    }

    #[test]
    fn extracts_readonly_annotations_and_evicts_shared_cache_on_drop_with_real_pdfium() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }

        let pdf_bytes = assemble_test_pdf(&[
            b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
            b"<< /Type /Pages /Kids [4 0 R] /Count 1 >>".to_vec(),
            b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R /Annots [6 0 R 7 0 R 8 0 R] >>".to_vec(),
            b"<< /Length 41 >>\nstream\nBT /F1 16 Tf 80 700 Td (Annotated) Tj ET\nendstream".to_vec(),
            b"<< /Type /Annot /Subtype /Text /Rect [100 680 124 704] /T (Alice) /Contents (Check theorem 2 proof) /M (D:20260501120000Z) >>".to_vec(),
            b"<< /Type /Annot /Subtype /Highlight /Rect [78 695 180 718] /T (Bob) /Contents (Key citation) >>".to_vec(),
            b"<< /Type /Annot /Subtype /Highlight /Rect [78 650 180 670] >>".to_vec(),
        ]);

        let shared_cache = Arc::new(GlobalPdfRenderCache::new(1024 * 1024));
        let session_a = PdfViewerSession::open_with_shared_cache(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/annot_a.pdf").unwrap(),
                bytes: pdf_bytes.clone(),
            }),
            "annot_a.pdf".into(),
            Some(&dll),
            Arc::clone(&shared_cache),
        )
        .expect("open annot_a");

        let annots = session_a.get_page_annotations(0).expect("extract annots");
        // Empty-contents highlight (obj 8) is skipped; Text + Highlight with Contents remain.
        assert_eq!(annots.len(), 2);
        assert_eq!(annots[0].kind, "note");
        assert_eq!(annots[0].author.as_deref(), Some("Alice"));
        assert_eq!(annots[0].contents, "Check theorem 2 proof");
        assert_eq!(annots[1].kind, "highlight");
        assert_eq!(annots[1].author.as_deref(), Some("Bob"));
        assert_eq!(annots[1].contents, "Key citation");

        // Shared cache tracks both sessions and frees session_a's entries immediately upon Drop.
        let session_b = PdfViewerSession::open_with_shared_cache(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/annot_b.pdf").unwrap(),
                bytes: pdf_bytes,
            }),
            "annot_b.pdf".into(),
            Some(&dll),
            Arc::clone(&shared_cache),
        )
        .expect("open annot_b");

        let _ = session_a.render_page(0, 1.0, &CancelToken::new()).unwrap();
        let _ = session_b.render_page(0, 1.0, &CancelToken::new()).unwrap();
        assert_eq!(shared_cache.entry_count(), 2);
        let bytes_both = shared_cache.total_bytes();
        assert!(bytes_both > 0);

        drop(session_a);
        assert_eq!(shared_cache.entry_count(), 1);
        assert!(shared_cache.total_bytes() < bytes_both);

        drop(session_b);
        assert_eq!(shared_cache.entry_count(), 0);
        assert_eq!(shared_cache.total_bytes(), 0);
    }

    #[test]
    fn streams_pdf_search_progress_batches_and_honors_cancel_with_real_pdfium() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }

        // Build an 18-page PDF so the 16-page periodic progress flush + final done flush both trigger.
        let mut objs: Vec<Vec<u8>> = Vec::new();
        objs.push(b"<< /Type /Catalog /Pages 2 0 R >>".to_vec());
        let mut kids = String::new();
        for i in 0..18 {
            let page_id = 4 + i * 2;
            if i > 0 {
                kids.push(' ');
            }
            kids.push_str(&format!("{page_id} 0 R"));
        }
        objs.push(format!("<< /Type /Pages /Kids [{kids}] /Count 18 >>").into_bytes());
        objs.push(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec());
        for i in 0..18 {
            let content_id = 5 + i * 2;
            objs.push(
                format!(
                    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>"
                )
                .into_bytes(),
            );
            let txt = if i == 2 || i == 17 {
                format!(
                    "BT /F1 14 Tf 70 700 Td (OmniStreamNeedle page {}) Tj ET\n",
                    i + 1
                )
            } else {
                format!("BT /F1 14 Tf 70 700 Td (Filler page {}) Tj ET\n", i + 1)
            };
            objs.push(format!("<< /Length {} >>\nstream\n{txt}endstream", txt.len()).into_bytes());
        }

        let session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/stream_search.pdf").unwrap(),
                bytes: assemble_test_pdf(&objs),
            }),
            "stream_search.pdf".into(),
            Some(&dll),
        )
        .expect("open stream search pdf");

        struct VecSink(Mutex<Vec<omniview_core::EngineEvent>>);
        impl EventSink for VecSink {
            fn emit(&self, event: omniview_core::EngineEvent) {
                self.0.lock().unwrap().push(event);
            }
        }

        let sink = VecSink(Mutex::new(Vec::new()));
        let res = session
            .search_detailed_streaming(
                "OmniStreamNeedle",
                false,
                false,
                99,
                777,
                &CancelToken::new(),
                &sink,
            )
            .expect("streaming search");
        assert_eq!(res.total_matches, 2);

        let events = sink.0.lock().unwrap();
        let progress_events: Vec<_> = events
            .iter()
            .filter_map(|e| match e {
                omniview_core::EngineEvent::ViewerEvent {
                    doc_id,
                    viewer_kind,
                    topic,
                    request_id,
                    payload,
                } if viewer_kind == "pdf" && topic == "search_progress" => Some((
                    request_id.unwrap_or(0),
                    *doc_id,
                    payload["scanned_pages"].as_u64().unwrap_or(0) as u32,
                    payload["total_pages"].as_u64().unwrap_or(0) as u32,
                    payload["matches"].as_array().map_or(0, Vec::len),
                    payload["done"].as_bool().unwrap_or(false),
                )),
                _ => None,
            })
            .collect();
        assert!(
            progress_events.len() >= 2,
            "expected periodic + final progress events, got {progress_events:?}"
        );
        assert!(progress_events
            .iter()
            .any(|e| !e.5 && e.2 == 16 && e.3 == 18));
        let last = progress_events.last().unwrap();
        assert_eq!(last.0, 777);
        assert_eq!(last.1, 99);
        assert_eq!(last.2, 18);
        assert_eq!(last.3, 18);
        assert!(last.5);
        let streamed_total: usize = progress_events.iter().map(|e| e.4).sum();
        assert_eq!(streamed_total, 2);

        // Pre-cancelled token bails immediately without emitting any events.
        let cancelled = CancelToken::new();
        cancelled.cancel();
        let cancel_sink = VecSink(Mutex::new(Vec::new()));
        let cancelled_res = session.search_detailed_streaming(
            "OmniStreamNeedle",
            false,
            false,
            99,
            778,
            &cancelled,
            &cancel_sink,
        );
        assert!(cancelled_res.is_err());
        assert!(cancel_sink.0.lock().unwrap().is_empty());
    }

    #[test]
    fn extracts_attachments_lists_all_annotations_renders_print_bitmap_and_detects_scanned_pdf() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }
        let attached_payload = b"invoice,amount\nINV-001,199.00\n";
        // Build a 2-page no-text (scanned-style) PDF with an embedded CSV attachment and a page-2 comment annotation.
        let objects: Vec<Vec<u8>> = vec![
            b"<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles 6 0 R >> >>".to_vec(),
            b"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R >>".to_vec(),
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Annots [9 0 R] >>"
                .to_vec(),
            // Pure vector rectangle (0 text characters) -> simulates image-only/scanned PDF
            b"<< /Length 28 >>\nstream\n0.2 0.3 0.4 rg 50 50 100 100 re f\nendstream".to_vec(),
            b"<< /Names [(invoice.csv) 7 0 R] >>".to_vec(),
            b"<< /Type /Filespec /F (../invoice.csv) /UF (../invoice.csv) /EF << /F 8 0 R >> >>"
                .to_vec(),
            format!(
                "<< /Type /EmbeddedFile /Length {} >>\nstream\n{}\nendstream",
                attached_payload.len(),
                std::str::from_utf8(attached_payload).unwrap()
            )
            .into_bytes(),
            b"<< /Type /Annot /Subtype /Text /Rect [100 600 124 624] /T (Reviewer) /Contents (Check total amount) >>"
                .to_vec(),
        ];

        let session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/combo_a.pdf").unwrap(),
                bytes: assemble_test_pdf(&objects),
            }),
            "combo-a.pdf".to_string(),
            Some(&dll),
        )
        .expect("open");

        // 1. Embedded attachment listed with path-traversal sanitized filename & exact extracted bytes
        let info = session.info().expect("info");
        assert_eq!(info.attachments.len(), 1);
        assert_eq!(info.attachments[0].name, "invoice.csv");
        assert_eq!(
            info.attachments[0].size_bytes,
            attached_payload.len() as u64
        );
        let (safe_name, raw_bytes) = session.extract_attachment(0).expect("extract attachment");
        assert_eq!(safe_name, "invoice.csv");
        assert_eq!(raw_bytes, attached_payload);

        // 2. Document-wide annotations overview finds annotation on page 2 (index 1)
        let all_annots = session
            .list_all_annotations(&CancelToken::new())
            .expect("list all annotations");
        assert_eq!(all_annots.len(), 1);
        assert_eq!(all_annots[0].page_index, 1);
        assert_eq!(all_annots[0].author.as_deref(), Some("Reviewer"));
        assert!(all_annots[0].contents.contains("Check total amount"));

        // 3. Print BGRA bitmap renders crisply within requested dimension cap
        let print_bmp = session
            .render_page_for_print(0, 1200, &CancelToken::new())
            .expect("render print page");
        assert!(print_bmp.width > 0 && print_bmp.height <= 1200);
        assert_eq!(
            print_bmp.bgra.len(),
            (print_bmp.width as usize) * (print_bmp.height as usize) * 4
        );

        // 4. Searching a 0-character scanned PDF sets scanned_no_text = true
        let search_res = session
            .search_detailed("anything", false, false, &CancelToken::new())
            .expect("search");
        assert_eq!(search_res.total_matches, 0);
        assert!(search_res.scanned_no_text);
    }

    #[test]
    fn single_flight_deduplicates_concurrent_renders_and_retries_after_leader_cancel() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let cache = Arc::new(GlobalPdfRenderCache::new(1024 * 1024));
        let key = GlobalRenderKey {
            session_id: 99,
            key: PdfViewerSession::build_render_key_with_page_dims(
                PdfRenderRequest {
                    page_index: 0,
                    scale: 1.5,
                    rotation_deg: 0,
                    crop: None,
                    priority: RenderPriority::High,
                    lossless: false,
                },
                None,
            ),
        };

        // 1) Concurrent non-cancelled callers share a single render execution.
        let render_calls = Arc::new(AtomicUsize::new(0));
        let entered = Arc::new(std::sync::Barrier::new(2));
        let c1 = Arc::clone(&cache);
        let calls1 = Arc::clone(&render_calls);
        let b1 = Arc::clone(&entered);
        let t1 = std::thread::spawn(move || {
            c1.get_or_render_with(key, true, &CancelToken::new(), || {
                calls1.fetch_add(1, Ordering::SeqCst);
                b1.wait();
                std::thread::sleep(Duration::from_millis(30));
                Ok((vec![1, 2, 3, 4], "image/png"))
            })
        });

        let c2 = Arc::clone(&cache);
        let calls2 = Arc::clone(&render_calls);
        let b2 = Arc::clone(&entered);
        let t2 = std::thread::spawn(move || {
            b2.wait();
            c2.get_or_render_with(key, true, &CancelToken::new(), || {
                calls2.fetch_add(1, Ordering::SeqCst);
                Ok((vec![9, 9, 9], "image/png"))
            })
        });

        let (b_a, m_a) = t1.join().unwrap().unwrap();
        let (b_b, m_b) = t2.join().unwrap().unwrap();
        assert_eq!(render_calls.load(Ordering::SeqCst), 1);
        assert_eq!(m_a, "image/png");
        assert_eq!(m_b, "image/png");
        assert_eq!(&*b_a, &[1, 2, 3, 4]);
        assert_eq!(&*b_b, &[1, 2, 3, 4]);

        // 2) If leader is cancelled, non-cancelled follower retries cleanly instead of failing.
        let key2 = GlobalRenderKey {
            session_id: 100,
            ..key
        };
        let leader_cancel = CancelToken::new();
        let lc_clone = leader_cancel.clone();
        let entered2 = Arc::new(std::sync::Barrier::new(2));
        let e2_a = Arc::clone(&entered2);
        let cache_l = Arc::clone(&cache);
        let t_leader = std::thread::spawn(move || {
            cache_l.get_or_render_with(key2, true, &lc_clone, || {
                e2_a.wait();
                std::thread::sleep(Duration::from_millis(25));
                Err(AppError::internal("cancelled"))
            })
        });

        let cache_f = Arc::clone(&cache);
        let e2_b = Arc::clone(&entered2);
        let t_follower = std::thread::spawn(move || {
            e2_b.wait();
            std::thread::sleep(Duration::from_millis(5));
            leader_cancel.cancel();
            cache_f.get_or_render_with(key2, true, &CancelToken::new(), || {
                Ok((vec![7, 8, 9], "image/jpeg"))
            })
        });

        assert!(t_leader.join().unwrap().is_err());
        let (f_bytes, f_mime) = t_follower.join().unwrap().unwrap();
        assert_eq!(f_mime, "image/jpeg");
        assert_eq!(&*f_bytes, &[7, 8, 9]);
    }

    #[test]
    fn canonical_render_key_deduplicates_oversized_pages_and_aligns_high_scale_prefetch() {
        // Oversized 5000x7000 pt CAD page clamps at 4096 / 7000 ≈ 0.585x,
        // so 1.5x, 2.5x, and 4.0x must all share the exact same canonical RenderKey.
        let make_req = |scale: f32| PdfRenderRequest {
            page_index: 0,
            scale,
            rotation_deg: 0,
            crop: None,
            priority: RenderPriority::High,
            lossless: false,
        };
        let k1 = PdfViewerSession::build_render_key_with_page_dims(make_req(1.5), Some(7000.0));
        let k2 = PdfViewerSession::build_render_key_with_page_dims(make_req(2.5), Some(7000.0));
        let k3 = PdfViewerSession::build_render_key_with_page_dims(make_req(4.0), Some(7000.0));
        assert_eq!(k1, k2);
        assert_eq!(k2, k3);

        // Normal A4 (792 pt) keeps distinct scales up to 4.0x.
        let a4_3 = PdfViewerSession::build_render_key_with_page_dims(make_req(3.0), Some(792.0));
        let a4_35 = PdfViewerSession::build_render_key_with_page_dims(make_req(3.5), Some(792.0));
        assert_ne!(a4_3, a4_35);

        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }
        let pdf = build_xyz_dest_test_pdf();
        let session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/prefetch_scale_4x.pdf").unwrap(),
                bytes: pdf,
            }),
            "prefetch_scale_4x.pdf".into(),
            Some(&dll),
        )
        .expect("open");

        let cancel = CancelToken::new();
        // Best-effort prefetch gives way whenever another test in this binary is queued on
        // the process-wide PDFium scheduler at High priority, so keep offering it until it
        // gets to run. The deadline only bounds a hang; the assertions are unchanged.
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            session.prefetch_pages_with_cancel(&[0], 3.5, 0, &cancel);
            if session.render_cache.entry_count() == 1 || Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        let entries_after_prefetch = session.render_cache.entry_count();
        assert_eq!(entries_after_prefetch, 1);

        // High-DPI request at 3.5x hits the prefetched entry without creating a second cache entry.
        let (_bytes, mime) = session
            .render_page_with_options(make_req(3.5), &cancel)
            .expect("render 3.5x hit");
        assert_eq!(mime, "image/png");
        assert_eq!(session.render_cache.entry_count(), 1);
    }

    #[test]
    fn bounded_byte_page_lru_evicts_by_byte_budget() {
        let mut lru: BoundedBytePageLru<String> = BoundedBytePageLru::new(64, 100);
        lru.insert(0, "a".repeat(60), 60);
        lru.insert(1, "b".repeat(60), 60);
        assert!(lru.get(0).is_none());
        assert!(lru.get(1).is_some());
        // Single entry larger than max_bytes is skipped rather than blowing the budget.
        lru.insert(2, "c".repeat(200), 200);
        assert!(lru.get(2).is_none());
        assert!(lru.get(1).is_some());
    }

    #[test]
    fn initial_info_and_cancellable_details_respect_cancel_token() {
        let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
        if !dll.exists() {
            return;
        }
        let pdf = build_broken_toc_test_pdf();
        let session = PdfViewerSession::open(
            Arc::new(MemPdf {
                uri: ResourceUri::parse("file:///D:/progressive_cancel.pdf").unwrap(),
                bytes: pdf,
            }),
            "progressive_cancel.pdf".into(),
            Some(&dll),
        )
        .expect("open");

        let init = session.initial_info().expect("initial_info");
        assert!(init.plugin_installed);
        assert_eq!(init.page_count, 10);
        assert_eq!(init.initial_pages.len(), 10);
        assert!(!init.details_complete);

        let cancelled = CancelToken::new();
        cancelled.cancel();
        let err = session
            .get_document_details(&cancelled)
            .expect_err("cancelled details must abort");
        assert_eq!(err.code, ErrorCode::InternalError);

        let active = CancelToken::new();
        let details = session.get_document_details(&active).expect("details");
        assert_eq!(details.page_count, 10);
        assert_eq!(details.pages.len(), 10);
        assert!(!details.outline.is_empty());

        let init_after = session.initial_info().expect("initial_info after cache");
        assert!(init_after.details_complete);
    }
    fn fake_worker_config(crash_state: Option<&Path>) -> PdfWorkerConfig {
        let script = r#"
import json, os, struct, sys
crash_state = sys.argv[1]
inp = sys.stdin.buffer
out = sys.stdout.buffer
def read_frame():
    header = inp.read(17)
    if len(header) < 17:
        return None
    req_id = struct.unpack('<Q', header[4:12])[0]
    kind = header[12]
    length = struct.unpack('<I', header[13:17])[0]
    payload = inp.read(length) if length else b''
    return req_id, kind, payload
def write_frame(req_id, kind, payload):
    out.write(b'OVPF' + struct.pack('<Q', req_id) + bytes([kind]) + struct.pack('<I', len(payload)) + payload)
    out.flush()
read_frame()
write_frame(0, 8, json.dumps({"protocol_version": 1}).encode())
while True:
    frame = read_frame()
    if frame is None:
        break
    req_id, kind, payload = frame
    if kind == 7:
        break
    if kind == 2:
        write_frame(req_id, 3, json.dumps({"status": "ok", "data": {"is_streaming": False}}).encode())
        continue
    req = json.loads(payload.decode())
    if req.get("op") == "render_page":
        if crash_state != "-" and not os.path.exists(crash_state):
            open(crash_state, "w").write("crashed")
            sys.exit(139)
        body = b"\x89PNG\r\n\x1a\nfake"
        write_frame(req_id, 4, struct.pack('<I', 9) + b"image/png" + body)
    elif req.get("op") == "open_local":
        write_frame(req_id, 3, json.dumps({"status": "ok", "data": {"is_streaming": False}}).encode())
    else:
        write_frame(req_id, 3, json.dumps({"status": "ok", "data": {}}).encode())
"#;
        let path = std::env::temp_dir().join(format!(
            "omniview-fake-pdf-session-worker-{}.py",
            std::process::id()
        ));
        std::fs::write(&path, script).expect("write fake worker");
        let python = crate::worker::tests::find_python_for_tests();
        let mut config = PdfWorkerConfig::for_executable(python);
        config.args = vec![
            "-u".to_string(),
            path.to_string_lossy().into_owned(),
            crash_state
                .map(|p| p.to_string_lossy().into_owned())
                .unwrap_or_else(|| "-".to_string()),
        ];
        config
    }

    #[test]
    fn crashed_worker_request_retries_once_on_fresh_worker() {
        let crash_state = std::env::temp_dir().join(format!(
            "omniview-fake-pdf-crash-state-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&crash_state);
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemPdf {
            uri: ResourceUri::parse("file:///tmp/fake.pdf").expect("uri"),
            bytes: b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n10\n%%EOF\n"
                .to_vec(),
        });
        let session = PdfViewerSession::open_isolated(
            handle,
            "fake.pdf".into(),
            Some(Path::new("pdfium.dll")),
            fake_worker_config(Some(&crash_state)),
        )
        .expect("open with fake worker");
        let (bytes, mime) = session
            .render_page(0, 1.0, &CancelToken::new())
            .expect("render must retry once after worker crash");
        assert_eq!(mime, "image/png");
        assert!(bytes.starts_with(b"\x89PNG"));
        assert!(crash_state.exists(), "first worker really crashed");
        let _ = std::fs::remove_file(&crash_state);
    }

    #[test]
    fn controller_hibernate_refuses_busy_and_relocks_encrypted_under_pressure() {
        let (client, _outcome) = PdfWorkerClient::spawn_and_open_memory(
            &fake_worker_config(None),
            Path::new("pdfium.dll"),
            b"%PDF-1.4 fake",
            None,
        )
        .expect("spawn fake worker");
        let controller = Arc::new(SessionWorkerController {
            session_id: 4242,
            state: Mutex::new(PdfState::Ready {
                backend: PdfBackend::OutOfProcess(client),
                library_path: PathBuf::from("pdfium.dll"),
            }),
            document_encrypted: AtomicBool::new(true),
            worker_registry: None,
            activity: Mutex::new(WorkerActivity::default()),
            activity_cv: Condvar::new(),
            last_used: Mutex::new(Instant::now()),
        });
        // Busy: no reason may hibernate.
        let guard = controller.begin_activity();
        assert!(!controller.try_hibernate(HibernateReason::Trim, None));
        assert!(!controller.try_hibernate(HibernateReason::Capacity, None));
        drop(guard);
        // Idle encrypted: gentle TTL refuses, capacity reclaims + re-locks.
        assert!(!controller.try_hibernate(HibernateReason::IdleTtl, None));
        assert!(controller.try_hibernate(HibernateReason::Capacity, None));
        assert!(matches!(
            *controller.state.lock().unwrap(),
            PdfState::Locked { .. }
        ));
    }

    #[test]
    fn stale_dormant_registry_entry_is_removed_instead_of_spinning_reaper() {
        let registry = Arc::new(PdfWorkerRegistry::new(4, Some(Duration::from_millis(15))));
        let controller = Arc::new(SessionWorkerController {
            session_id: 9191,
            state: Mutex::new(PdfState::Dormant {
                library_path: PathBuf::from("pdfium.dll"),
                is_streaming: false,
            }),
            document_encrypted: AtomicBool::new(false),
            worker_registry: Some(Arc::clone(&registry)),
            activity: Mutex::new(WorkerActivity::default()),
            activity_cv: Condvar::new(),
            last_used: Mutex::new(Instant::now()),
        });
        let hook: Arc<dyn PdfWorkerLifecycle> = Arc::clone(&controller) as _;
        registry.touch(9191, &hook);
        assert_eq!(registry.active_count(), 1);
        let deadline = Instant::now() + Duration::from_secs(2);
        while registry.active_count() > 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(15));
        }
        assert_eq!(registry.active_count(), 0);
    }

    #[test]
    fn ephemeral_low_res_render_bypasses_lru_without_evicting_hidpi_entries() {
        let cache = Arc::new(GlobalPdfRenderCache::new(16));
        let hi_key = GlobalRenderKey {
            session_id: 7,
            key: PdfViewerSession::build_render_key_with_page_dims(
                PdfRenderRequest {
                    page_index: 0,
                    scale: 2.0,
                    rotation_deg: 0,
                    crop: None,
                    priority: RenderPriority::High,
                    lossless: true,
                },
                None,
            ),
        };
        let low_key = GlobalRenderKey {
            session_id: 7,
            key: PdfViewerSession::build_render_key_with_page_dims(
                PdfRenderRequest {
                    page_index: 1,
                    scale: 0.5,
                    rotation_deg: 0,
                    crop: None,
                    priority: RenderPriority::Low,
                    lossless: false,
                },
                None,
            ),
        };

        let (hi_bytes, _) = cache
            .get_or_render_with(hi_key, true, &CancelToken::new(), || {
                Ok((vec![1u8; 12], "image/png"))
            })
            .expect("render hidpi");
        assert_eq!(hi_bytes.len(), 12);
        assert!(cache.get(hi_key).is_some());

        // Low-res ephemeral render uses cache_result=false: does not enter LRU and does not evict hi_key.
        let (low_bytes, _) = cache
            .get_or_render_with(low_key, false, &CancelToken::new(), || {
                Ok((vec![2u8; 12], "image/jpeg"))
            })
            .expect("render low");
        assert_eq!(low_bytes.len(), 12);
        assert!(
            cache.get(low_key).is_none(),
            "ephemeral low-res placeholder must not pollute 64 MiB render LRU"
        );
        assert!(
            cache.get(hi_key).is_some(),
            "ephemeral low-res placeholder must not evict HiDPI page"
        );
    }

    #[test]
    fn dpr_scale_switch_uses_distinct_keys_and_stays_within_budget() {
        // PDF-05 synthetic cache-layer load (no pdfium): the same page at
        // DPR 1 (scale 1.5) and DPR 2 (scale 2.75) must not alias, returning
        // to DPR 1 must hit the retained entry, and total encoded bytes must
        // never exceed the global budget however many scales accumulate.
        let cache = GlobalPdfRenderCache::new(100);
        let key = |page: u32, scale: f32| GlobalRenderKey {
            session_id: 9,
            key: PdfViewerSession::build_render_key_with_page_dims(
                PdfRenderRequest {
                    page_index: page,
                    scale,
                    rotation_deg: 0,
                    crop: None,
                    priority: RenderPriority::High,
                    lossless: false,
                },
                Some(842.0),
            ),
        };
        let renders = std::sync::atomic::AtomicUsize::new(0);
        let render = |cache: &GlobalPdfRenderCache, page: u32, scale: f32, len: usize| {
            cache
                .get_or_render_with(key(page, scale), true, &CancelToken::new(), || {
                    renders.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    Ok((vec![7u8; len], "image/png"))
                })
                .expect("render")
        };
        render(&cache, 0, 1.5, 40);
        render(&cache, 0, 2.75, 40);
        assert_eq!(renders.load(std::sync::atomic::Ordering::SeqCst), 2);
        // Cross back to DPR 1: retained entry hits, no re-render.
        render(&cache, 0, 1.5, 40);
        assert_eq!(renders.load(std::sync::atomic::Ordering::SeqCst), 2);
        // Accumulating more pages/scales evicts LRU instead of growing past budget.
        for page in 1..8 {
            render(&cache, page, 2.75, 40);
            assert!(cache.total_bytes() <= 100, "budget exceeded");
        }
        // A single entry larger than the whole budget is served but not retained.
        let (bytes, _) = render(&cache, 99, 8.0, 500);
        assert_eq!(bytes.len(), 500);
        assert!(cache.get(key(99, 8.0)).is_none());
        assert!(cache.total_bytes() <= 100);
    }

    #[test]
    fn pdf_prefetch_dispatches_via_work_scheduler_and_purges_on_doc_tier_cancel() {
        use omniview_core::{WorkPriority, WorkScheduler};

        let scheduler = Arc::new(WorkScheduler::new(1));
        let blocker_gate = Arc::new(std::sync::Barrier::new(2));
        let entered = Arc::new(std::sync::Barrier::new(2));
        {
            let g = Arc::clone(&blocker_gate);
            let e = Arc::clone(&entered);
            scheduler
                .submit(WorkPriority::FirstPaint, move || {
                    e.wait();
                    g.wait();
                })
                .expect("submit blocker");
        }
        entered.wait();

        let slot = Arc::new(Mutex::new(PdfPrefetchSlot::default()));
        let handle = Arc::new(MemPdf {
            uri: ResourceUri::parse("file:///D:/sched_prefetch.pdf").unwrap(),
            bytes: b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n10\n%%EOF\n"
                .to_vec(),
        });
        let mut session = PdfViewerSession::open(handle, "sched.pdf".into(), None).expect("open");
        session.set_runtime_hooks(None, Arc::clone(&slot), Some(Arc::clone(&scheduler)));
        let session = Arc::new(session);

        session
            .prefetch_pages_for_doc(
                Some(42),
                PrefetchPagesArgs {
                    page_indices: vec![1, 2],
                    scale: 1.5,
                    rotation_deg: 0,
                    lossless: true,
                },
            )
            .expect("schedule via WorkScheduler");

        assert_eq!(
            scheduler.stats().queued_by_tier[WorkPriority::Prefetch as usize],
            1,
            "PDF prefetch must queue on shared WorkScheduler::Prefetch"
        );
        let purged = scheduler.cancel_queued_tier_for_doc(42, WorkPriority::Prefetch);
        assert_eq!(
            purged, 1,
            "tab-switch Prefetch purge must immediately drop queued PDF prefetch"
        );

        blocker_gate.wait();
        scheduler.shutdown(false);
    }

    #[test]
    fn region_copy_query_is_strict_and_never_fail_open() {
        let ok = parse_region_copy_query(Some(
            "scale=4.17&rot=90&cx=0.1000&cy=0.1000&cw=0.4000&ch=0.4000&lossless=1&purpose=region-copy&req=7&s=abc",
        ))
        .expect("valid region-copy query");
        assert_eq!(ok.rotation_deg, 90);
        assert!((ok.scale - 4.17).abs() < 0.001);

        let reason = |q: Option<&str>| {
            parse_region_copy_query(q)
                .unwrap_err()
                .params
                .get("reason")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        };
        for bad in [
            // Missing crop member must not degrade to a whole page.
            "scale=4.17&cx=0.1&cy=0.1&cw=0.4&lossless=1&purpose=region-copy",
            "scale=NaN&cx=0.1&cy=0.1&cw=0.4&ch=0.4&lossless=1&purpose=region-copy",
            "scale=inf&cx=0.1&cy=0.1&cw=0.4&ch=0.4&lossless=1&purpose=region-copy",
            "scale=99&cx=0.1&cy=0.1&cw=0.4&ch=0.4&lossless=1&purpose=region-copy",
            "scale=4.17&rot=45&cx=0.1&cy=0.1&cw=0.4&ch=0.4&lossless=1&purpose=region-copy",
            "scale=4.17&cx=-0.1&cy=0.1&cw=0.4&ch=0.4&lossless=1&purpose=region-copy",
            "scale=4.17&cx=0.8&cy=0.1&cw=0.4&ch=0.4&lossless=1&purpose=region-copy",
            "scale=4.17&cx=0.1&cy=0.1&cw=0&ch=0.4&lossless=1&purpose=region-copy",
            "scale=4.17&cx=0.1&cy=0.1&cw=0.4&ch=0.4&purpose=region-copy",
            "scale=4.17&scale=2&cx=0.1&cy=0.1&cw=0.4&ch=0.4&lossless=1&purpose=region-copy",
            "scale=4.17&cx=0.1&cy=0.1&cw=0.4&ch=0.4&lossless=1&purpose=other",
            "scale=4.17&cx=0.1&cy=0.1&cw=0.4&ch=0.4&lossless=1&purpose=region-copy&pri=low",
        ] {
            assert_eq!(
                reason(Some(bad)).as_deref(),
                Some("pdf_region_invalid_params"),
                "{bad}"
            );
        }
        assert_eq!(reason(None).as_deref(), Some("pdf_region_invalid_params"));
    }

    #[test]
    fn region_copy_budget_refuses_single_side_and_pixel_overflow() {
        // 20x5 inch page, full-width selection at 300 DPI: 6000x1500 is
        // inside 16 MP but past the 4096 single-side cap — refuse, no shrink.
        let metric = PdfPageMetric {
            page_index: 0,
            width_pt: 1440.0,
            height_pt: 360.0,
            label: None,
        };
        let req = RegionCopyRequest {
            scale: 4.17,
            rotation_deg: 0,
            crop: PdfRenderCrop {
                x: 0.0,
                y: 0.0,
                w: 1.0,
                h: 1.0,
            },
        };
        let err = region_copy_output_dims(&metric, &req).unwrap_err();
        assert_eq!(
            err.params.get("reason").and_then(|v| v.as_str()),
            Some("pdf_region_over_budget")
        );

        // Letter half-page at 300 DPI fits; rotation swaps the sides.
        let letter = PdfPageMetric {
            page_index: 0,
            width_pt: 612.0,
            height_pt: 792.0,
            label: None,
        };
        let half = RegionCopyRequest {
            crop: PdfRenderCrop {
                x: 0.0,
                y: 0.0,
                w: 0.5,
                h: 0.5,
            },
            ..req
        };
        let (w, h) = region_copy_output_dims(&letter, &half).expect("fits");
        assert!(w <= REGION_COPY_MAX_DIM && h <= REGION_COPY_MAX_DIM);
        let rotated = RegionCopyRequest {
            rotation_deg: 90,
            ..half
        };
        let (rw, rh) = region_copy_output_dims(&letter, &rotated).expect("rotated fits");
        assert_eq!((rw, rh), (h, w));

        // 4096x4096 exactly is 16 MP and allowed; one pixel more is not.
        let square = PdfPageMetric {
            page_index: 0,
            width_pt: 4096.0,
            height_pt: 4096.0,
            label: None,
        };
        let unit = RegionCopyRequest {
            scale: 1.0,
            rotation_deg: 0,
            crop: PdfRenderCrop {
                x: 0.0,
                y: 0.0,
                w: 1.0,
                h: 1.0,
            },
        };
        assert_eq!(
            region_copy_output_dims(&square, &unit).expect("exact budget"),
            (4096, 4096)
        );
    }

    #[test]
    fn region_copy_permission_bit_is_enforced() {
        assert!(pdf_copy_allowed(false, 0));
        assert!(!pdf_copy_allowed(true, 0));
        assert!(!pdf_copy_allowed(true, 0x04)); // print only
        assert!(pdf_copy_allowed(true, 0x10)); // copy
        assert!(pdf_copy_allowed(true, 0x14));
    }
}
