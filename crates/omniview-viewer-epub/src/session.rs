use crate::archive::{
    decode_text_bytes, mime_for_path, normalize_archive_path, EntryRangeOutcome, EpubArchive,
};
use crate::cfi::{
    format_standard_cfi_for_block_offset, legacy_block_exists_in_chapter, parse_epub_cfi_v2,
    resolve_standard_cfi_in_chapter, utf16_offset_to_byte_index, CfiKind,
};
use crate::font::deobfuscate_font;
use crate::opf::{parse_epub_package, EpubPackage, EpubSpineItem, EpubTocItem};
use crate::sanitize::{process_chapter_xhtml, sanitize_chapter_html, EpubChapterRoot};
use crate::search::{
    build_context_snippet, extract_chapter_plain_text, extract_raw_block_texts,
    search_epub_book_with_options, ChapterBlockCache, EpubSearchOptions, EpubSearchResponse,
};
use crate::smil::{
    parse_smil_segments, EpubMediaOverlayTimeline, MAX_OVERLAY_SEGMENTS, MAX_SMIL_BYTES,
};
use crate::writing_mode::{detect_layout_hints, EpubLayoutHints};
use omniview_core::{
    AnchorCoordinate, AppError, AssetPayload, AssetProvider, AssetRangeOutcome, AssetRangePayload,
    BookmarkPreview, ByteRangeSpec, CancelToken, DocumentCapabilities, DocumentMetadata,
    DocumentSession, InvokeContext, OutlineNode, ResourceHandle, TextChunk,
};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};

const CHAPTER_CACHE_MAX_ITEMS: usize = 6;
const CHAPTER_CACHE_MAX_BYTES: usize = 8 * 1024 * 1024;
/// A single chapter larger than the whole cache budget is served but never
/// cached; the byte cap is a hard ceiling, not per-entry-plus-total.
const CHAPTER_CACHE_MAX_SINGLE_BYTES: usize = CHAPTER_CACHE_MAX_BYTES;
const FONT_CACHE_MAX_ITEMS: usize = 16;
const FONT_CACHE_MAX_BYTES: usize = 16 * 1024 * 1024;

pub(crate) fn is_image_spine_media_type(media_type: &str) -> bool {
    media_type.trim().to_ascii_lowercase().starts_with("image/")
}

fn percent_encode_archive_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for (idx, seg) in path.trim_start_matches('/').split('/').enumerate() {
        if idx > 0 {
            out.push('/');
        }
        for &b in seg.as_bytes() {
            if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
                out.push(b as char);
            } else {
                out.push('%');
                let hi = char::from_digit(u32::from(b >> 4), 16)
                    .unwrap_or('0')
                    .to_ascii_uppercase();
                let lo = char::from_digit(u32::from(b & 0x0F), 16)
                    .unwrap_or('0')
                    .to_ascii_uppercase();
                out.push(hi);
                out.push(lo);
            }
        }
    }
    out
}

fn escape_html_attr(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            c => out.push(c),
        }
    }
    out
}

fn default_true() -> bool {
    true
}

fn default_spread() -> String {
    "auto".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubBookInfo {
    pub title: String,
    pub author: String,
    pub language: String,
    pub publisher: String,
    pub description: String,
    pub unique_identifier: String,
    pub cover_href: Option<String>,
    pub page_progression: String,
    pub rendition_layout: String,
    #[serde(default = "default_spread")]
    pub rendition_spread: String,
    #[serde(default = "default_spread")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<String>", optional))]
    pub rendition_orientation: String,
    pub total_spine_bytes: u64,
    pub spine_count: usize,
    pub spine: Vec<EpubSpineItem>,
    pub toc: Vec<EpubTocItem>,
    pub landmarks: Vec<EpubTocItem>,
    #[serde(default)]
    pub page_list: Vec<EpubTocItem>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<Vec<String>>", optional))]
    pub contributors: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<Vec<String>>", optional))]
    pub collections: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<Vec<String>>", optional))]
    pub access_modes: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<Vec<String>>", optional))]
    pub accessibility_features: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<Vec<String>>", optional))]
    pub accessibility_hazards: Vec<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<String>", optional))]
    pub accessibility_summary: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<String>", optional))]
    pub accessibility_conformance: String,
    #[serde(default)]
    #[cfg_attr(
        feature = "ipc-contract",
        ts(as = "Option<Vec<EpubTocItem>>", optional)
    )]
    pub list_of_illustrations: Vec<EpubTocItem>,
    #[serde(default)]
    #[cfg_attr(
        feature = "ipc-contract",
        ts(as = "Option<Vec<EpubTocItem>>", optional)
    )]
    pub list_of_tables: Vec<EpubTocItem>,
    #[serde(default)]
    pub epub_version: String,
    #[serde(default)]
    pub pub_date: String,
    #[serde(default)]
    pub rights: String,
    #[serde(default)]
    pub subjects: Vec<String>,
    /// Principal writing mode the publication declares (`horizontal-tb`, `vertical-rl`,
    /// `vertical-lr`); `None` when it declares none. The shell decides the actual layout.
    #[serde(default)]
    pub writing_mode_hint: Option<String>,
    /// Inline direction the publication declares (`ltr` / `rtl`); `None` when it declares none.
    #[serde(default)]
    pub direction_hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EpubChapterContent {
    pub spine_index: usize,
    pub title: String,
    pub href: String,
    pub html: String,
    pub css: String,
    pub is_fixed_layout: bool,
    #[serde(default = "default_true")]
    pub linear: bool,
    #[serde(default)]
    pub fixed_viewport: Option<[u32; 2]>,
    /// Presentation attributes of the chapter's `<html>` / `<body>`.
    #[serde(default)]
    pub root: EpubChapterRoot,
    pub prev_index: Option<usize>,
    pub next_index: Option<usize>,
}

/// What `epub.read_chapter` returns over IPC: everything about a chapter except its body HTML
/// and publisher CSS, which travel as binary protocol responses (`?ov=body` / `?ov=css` on the
/// chapter's archive path, see [`ChapterPart`]) instead of JSON text (ADR-006).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubChapterMeta {
    pub spine_index: usize,
    pub title: String,
    pub href: String,
    pub is_fixed_layout: bool,
    #[serde(default = "default_true")]
    pub linear: bool,
    #[serde(default)]
    pub fixed_viewport: Option<[u32; 2]>,
    #[serde(default)]
    pub root: EpubChapterRoot,
    pub prev_index: Option<usize>,
    pub next_index: Option<usize>,
}

impl EpubChapterContent {
    pub fn meta(&self) -> EpubChapterMeta {
        EpubChapterMeta {
            spine_index: self.spine_index,
            title: self.title.clone(),
            href: self.href.clone(),
            is_fixed_layout: self.is_fixed_layout,
            linear: self.linear,
            fixed_viewport: self.fixed_viewport,
            root: self.root.clone(),
            prev_index: self.prev_index,
            next_index: self.next_index,
        }
    }
}

/// A processed part of a chapter served over the resource protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChapterPart {
    /// Sanitized body HTML (`?ov=body`).
    Body,
    /// Scoped publisher CSS (`?ov=css`).
    Css,
}

/// `Ok(None)` when the query does not ask for a chapter part (a plain archive resource);
/// `Err` when it names a part that does not exist.
fn parse_chapter_part(query: Option<&str>) -> Result<Option<ChapterPart>, AppError> {
    let Some(query) = query else {
        return Ok(None);
    };
    let Some(value) = query.split('&').find_map(|pair| pair.strip_prefix("ov=")) else {
        return Ok(None);
    };
    match value {
        "body" => Ok(Some(ChapterPart::Body)),
        "css" => Ok(Some(ChapterPart::Css)),
        other => Err(AppError::invalid_uri(&format!(
            "epub chapter part: {other}"
        ))),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubResolvedLocation {
    pub spine_index: usize,
    pub block_index: usize,
    #[serde(default)]
    pub char_offset: Option<usize>,
    #[serde(default)]
    pub fragment: Option<String>,
    #[serde(default)]
    pub stale: bool,
    #[serde(default)]
    pub migrated_cfi: Option<String>,
}

/// Cached chapter: metadata plus the body/CSS bytes exactly once. The
/// `String` forms are materialized on demand by [`CachedChapter::content`]
/// instead of being kept alongside the byte copies.
pub struct CachedChapter {
    pub meta: EpubChapterMeta,
    pub html_bytes: Arc<[u8]>,
    pub css_bytes: Arc<[u8]>,
}

impl CachedChapter {
    pub fn html_str(&self) -> &str {
        std::str::from_utf8(&self.html_bytes).unwrap_or("")
    }

    pub fn content(&self) -> EpubChapterContent {
        EpubChapterContent {
            spine_index: self.meta.spine_index,
            title: self.meta.title.clone(),
            href: self.meta.href.clone(),
            html: String::from_utf8_lossy(&self.html_bytes).into_owned(),
            css: String::from_utf8_lossy(&self.css_bytes).into_owned(),
            is_fixed_layout: self.meta.is_fixed_layout,
            linear: self.meta.linear,
            fixed_viewport: self.meta.fixed_viewport,
            root: self.meta.root.clone(),
            prev_index: self.meta.prev_index,
            next_index: self.meta.next_index,
        }
    }
}

struct ChapterLruCache {
    total_bytes: usize,
    order: VecDeque<usize>,
    map: HashMap<usize, Arc<CachedChapter>>,
}

impl ChapterLruCache {
    fn new() -> Self {
        Self {
            total_bytes: 0,
            order: VecDeque::new(),
            map: HashMap::new(),
        }
    }

    fn get(&mut self, spine_index: usize) -> Option<Arc<CachedChapter>> {
        let hit = self.map.get(&spine_index).cloned()?;
        self.order.retain(|&idx| idx != spine_index);
        self.order.push_back(spine_index);
        Some(hit)
    }

    fn insert(&mut self, spine_index: usize, content: EpubChapterContent) -> Arc<CachedChapter> {
        let size = content.html.len() + content.css.len();
        let meta = content.meta();
        let EpubChapterContent { html, css, .. } = content;
        let entry = Arc::new(CachedChapter {
            meta,
            html_bytes: Arc::from(html.into_bytes().into_boxed_slice()),
            css_bytes: Arc::from(css.into_bytes().into_boxed_slice()),
        });
        if size > CHAPTER_CACHE_MAX_SINGLE_BYTES {
            return entry;
        }
        if let Some(prev) = self.map.remove(&spine_index) {
            self.total_bytes = self
                .total_bytes
                .saturating_sub(prev.html_bytes.len() + prev.css_bytes.len());
            self.order.retain(|&idx| idx != spine_index);
        }
        while !self.order.is_empty()
            && (self.order.len() >= CHAPTER_CACHE_MAX_ITEMS
                || self.total_bytes.saturating_add(size) > CHAPTER_CACHE_MAX_BYTES)
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.map.remove(&oldest) {
                self.total_bytes = self
                    .total_bytes
                    .saturating_sub(removed.html_bytes.len() + removed.css_bytes.len());
            }
        }
        self.total_bytes += size;
        self.order.push_back(spine_index);
        self.map.insert(spine_index, Arc::clone(&entry));
        entry
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

struct DeobfuscatedFontCache {
    total_bytes: usize,
    order: VecDeque<String>,
    map: HashMap<String, Arc<[u8]>>,
}

impl DeobfuscatedFontCache {
    fn new() -> Self {
        Self {
            total_bytes: 0,
            order: VecDeque::new(),
            map: HashMap::new(),
        }
    }

    fn get(&mut self, key: &str) -> Option<Arc<[u8]>> {
        let hit = self.map.get(key).cloned()?;
        self.order.retain(|k| k != key);
        self.order.push_back(key.to_string());
        Some(hit)
    }

    fn insert(&mut self, key: String, bytes: Arc<[u8]>) {
        let size = bytes.len();
        if size > FONT_CACHE_MAX_BYTES {
            return;
        }
        if let Some(prev) = self.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
            self.order.retain(|k| k != &key);
        }
        while !self.order.is_empty()
            && (self.order.len() >= FONT_CACHE_MAX_ITEMS
                || self.total_bytes.saturating_add(size) > FONT_CACHE_MAX_BYTES)
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.map.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.len());
            }
        }
        self.total_bytes += size;
        self.order.push_back(key.clone());
        self.map.insert(key, bytes);
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

pub struct EpubViewerSession {
    archive: EpubArchive,
    package: EpubPackage,
    chapter_cache: Mutex<ChapterLruCache>,
    in_flight_chapters: Mutex<HashMap<usize, Arc<Mutex<()>>>>,
    deobfuscated_fonts: Mutex<DeobfuscatedFontCache>,
    in_flight_fonts: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    search_block_cache: ChapterBlockCache,
    /// Parsed SMIL timeline, built lazily on first narration request (EPUB-05)
    /// so opening an audiobook never pays for overlays nobody plays.
    media_overlay: Mutex<Option<Arc<EpubMediaOverlayTimeline>>>,
    /// Computed on first `book_info()` so `doc_open` stays a pure container/OPF parse.
    layout_hints: OnceLock<EpubLayoutHints>,
    #[cfg(test)]
    chapter_process_count: std::sync::atomic::AtomicUsize,
}

fn extract_heading_title(html: &str) -> Option<String> {
    let lower = html.to_ascii_lowercase();
    for tag in ["<h1", "<h2", "<h3"] {
        if let Some(open) = lower.find(tag) {
            let after_open = &lower[open..];
            let Some(gt_rel) = after_open.find('>') else {
                continue;
            };
            let content_start = open + gt_rel + 1;
            let close_tag = format!("</{}>", &tag[1..]);
            let Some(close_rel) = lower[content_start..].find(&close_tag) else {
                continue;
            };
            let raw_slice = &html[content_start..content_start + close_rel];
            let mut text = String::new();
            let mut in_tag = false;
            for ch in raw_slice.chars() {
                if ch == '<' {
                    in_tag = true;
                } else if ch == '>' {
                    in_tag = false;
                } else if !in_tag {
                    text.push(ch);
                }
            }
            let cleaned = text.split_whitespace().collect::<Vec<_>>().join(" ");
            if !cleaned.is_empty() {
                let capped: String = cleaned.chars().take(80).collect();
                return Some(capped);
            }
        }
    }
    None
}

impl EpubViewerSession {
    pub fn open(handle: Arc<dyn ResourceHandle>) -> Result<Self, AppError> {
        let archive = EpubArchive::open(handle)?;
        let package = parse_epub_package(&archive)?;
        Ok(Self {
            archive,
            package,
            chapter_cache: Mutex::new(ChapterLruCache::new()),
            in_flight_chapters: Mutex::new(HashMap::new()),
            deobfuscated_fonts: Mutex::new(DeobfuscatedFontCache::new()),
            in_flight_fonts: Mutex::new(HashMap::new()),
            search_block_cache: ChapterBlockCache::new(),
            media_overlay: Mutex::new(None),
            layout_hints: OnceLock::new(),
            #[cfg(test)]
            chapter_process_count: std::sync::atomic::AtomicUsize::new(0),
        })
    }

    #[cfg(test)]
    pub(crate) fn chapter_process_count(&self) -> usize {
        self.chapter_process_count
            .load(std::sync::atomic::Ordering::SeqCst)
    }

    fn chapter_gate(&self, spine_index: usize) -> Arc<Mutex<()>> {
        let mut gates = self
            .in_flight_chapters
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        Arc::clone(
            gates
                .entry(spine_index)
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    /// Drops a chapter gate once no waiter holds it, so the gate map does
    /// not grow by one entry per chapter ever read.
    fn release_chapter_gate(&self, spine_index: usize, gate: &Arc<Mutex<()>>) {
        let mut gates = self
            .in_flight_chapters
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if Arc::strong_count(gate) <= 2
            && gates
                .get(&spine_index)
                .is_some_and(|g| Arc::ptr_eq(g, gate))
        {
            gates.remove(&spine_index);
        }
    }

    fn font_gate(&self, key: &str) -> Arc<Mutex<()>> {
        let mut gates = self
            .in_flight_fonts
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        Arc::clone(
            gates
                .entry(key.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    fn release_font_gate(&self, key: &str, gate: &Arc<Mutex<()>>) {
        let mut gates = self
            .in_flight_fonts
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if Arc::strong_count(gate) <= 2 && gates.get(key).is_some_and(|g| Arc::ptr_eq(g, gate)) {
            gates.remove(key);
        }
    }

    pub fn book_info(&self) -> EpubBookInfo {
        let total_spine_bytes = self.package.spine.iter().map(|s| s.byte_len).sum();
        let hints = self
            .layout_hints
            .get_or_init(|| detect_layout_hints(&self.archive, &self.package));
        EpubBookInfo {
            title: self.package.title.clone(),
            author: self.package.author.clone(),
            language: self.package.language.clone(),
            publisher: self.package.publisher.clone(),
            description: self.package.description.clone(),
            unique_identifier: self.package.unique_identifier.clone(),
            cover_href: self.package.cover_href.clone(),
            page_progression: self.package.page_progression.clone(),
            rendition_layout: self.package.rendition_layout.clone(),
            rendition_spread: self.package.rendition_spread.clone(),
            rendition_orientation: self.package.rendition_orientation.clone(),
            total_spine_bytes,
            spine_count: self.package.spine.len(),
            spine: self.package.spine.clone(),
            toc: self.package.toc.clone(),
            landmarks: self.package.landmarks.clone(),
            page_list: self.package.page_list.clone(),
            contributors: self.package.contributors.clone(),
            collections: self.package.collections.clone(),
            access_modes: self.package.access_modes.clone(),
            accessibility_features: self.package.accessibility_features.clone(),
            accessibility_hazards: self.package.accessibility_hazards.clone(),
            accessibility_summary: self.package.accessibility_summary.clone(),
            accessibility_conformance: self.package.accessibility_conformance.clone(),
            list_of_illustrations: self.package.list_of_illustrations.clone(),
            list_of_tables: self.package.list_of_tables.clone(),
            epub_version: self.package.epub_version.clone(),
            pub_date: self.package.pub_date.clone(),
            rights: self.package.rights.clone(),
            subjects: self.package.subjects.clone(),
            writing_mode_hint: hints.writing_mode.clone(),
            direction_hint: hints.direction.clone(),
        }
    }

    pub fn read_chapter(&self, spine_index: usize) -> Result<EpubChapterContent, AppError> {
        Ok(self.read_chapter_cached(spine_index)?.content())
    }

    pub fn read_chapter_cached(&self, spine_index: usize) -> Result<Arc<CachedChapter>, AppError> {
        self.read_chapter_cached_cancel(spine_index, None)
    }

    pub fn read_chapter_cached_cancel(
        &self,
        spine_index: usize,
        cancel: Option<&CancelToken>,
    ) -> Result<Arc<CachedChapter>, AppError> {
        let check_cancel = || -> Result<(), AppError> {
            if cancel.is_some_and(|c| c.is_cancelled()) {
                Err(AppError::internal("epub chapter read cancelled"))
            } else {
                Ok(())
            }
        };
        check_cancel()?;
        {
            let mut cache = self.chapter_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(spine_index) {
                return Ok(hit);
            }
        }

        let gate = self.chapter_gate(spine_index);
        // Single-flight wait that still honours cancellation instead of
        // blocking uninterruptibly behind another reader of this chapter.
        let _gate_guard = loop {
            match gate.try_lock() {
                Ok(guard) => break guard,
                Err(std::sync::TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) => {
                    if let Err(err) = check_cancel() {
                        self.release_chapter_gate(spine_index, &gate);
                        return Err(err);
                    }
                    std::thread::sleep(std::time::Duration::from_millis(2));
                }
            }
        };
        let result = self.read_chapter_uncached(spine_index, &check_cancel);
        drop(_gate_guard);
        self.release_chapter_gate(spine_index, &gate);
        result
    }

    fn read_chapter_uncached(
        &self,
        spine_index: usize,
        check_cancel: &dyn Fn() -> Result<(), AppError>,
    ) -> Result<Arc<CachedChapter>, AppError> {
        check_cancel()?;
        {
            let mut cache = self.chapter_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(spine_index) {
                return Ok(hit);
            }
        }

        let item = self
            .package
            .spine
            .get(spine_index)
            .ok_or_else(|| AppError::invalid_uri(&format!("spine_index={spine_index}")))?;

        #[cfg(test)]
        self.chapter_process_count
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);

        let mut item_layout_override: Option<bool> = None;
        for prop in item.properties.split_whitespace() {
            if prop == "rendition:layout-pre-paginated" {
                item_layout_override = Some(true);
            } else if prop == "rendition:layout-reflowable" {
                item_layout_override = Some(false);
            }
        }
        let is_fixed_layout =
            item_layout_override.unwrap_or(self.package.rendition_layout == "pre-paginated");

        let (processed_html, processed_css, processed_viewport, processed_root) =
            if is_image_spine_media_type(&item.media_type) {
                let raw_bytes = self.archive.read_entry_arc(&item.href)?;
                let viewport =
                    crate::sanitize::probe_image_dimensions(&raw_bytes, &item.media_type);
                let encoded_href = percent_encode_archive_path(&item.href);
                let alt_source = self
                    .package
                    .toc
                    .iter()
                    .find(|t| t.spine_index == spine_index)
                    .map(|t| t.title.as_str())
                    .unwrap_or(item.id.as_str());
                let html = format!(
                    "<figure class=\"ov-epub-image-spine\" data-ov-block=\"0\"><img src=\"omniview-epub://res/{encoded_href}\" alt=\"{}\"/></figure>",
                    escape_html_attr(alt_source)
                );
                let css = ".ov-epub-image-spine{margin:0;display:flex;align-items:center;justify-content:center;min-height:100%;}.ov-epub-image-spine img{max-width:100%;max-height:100%;object-fit:contain;}".to_string();
                (html, css, viewport, EpubChapterRoot::default())
            } else {
                let raw_bytes = self.archive.read_entry_arc(&item.href)?;
                check_cancel()?;
                let raw_text = decode_text_bytes(&raw_bytes);
                let processed =
                    process_chapter_xhtml(&raw_text, &item.href, &self.archive, is_fixed_layout);
                check_cancel()?;
                (
                    processed.html,
                    processed.css,
                    processed.viewport,
                    processed.root,
                )
            };

        let title = self
            .package
            .toc
            .iter()
            .find(|t| t.spine_index == spine_index)
            .map(|t| t.title.clone())
            .or_else(|| extract_heading_title(&processed_html))
            .unwrap_or_else(|| item.id.clone());
        let has_linear = self.package.spine.iter().any(|s| s.linear);
        let prev_index = if has_linear {
            (0..spine_index)
                .rev()
                .find(|&i| self.package.spine[i].linear)
        } else {
            spine_index.checked_sub(1)
        };
        let next_index = if has_linear {
            ((spine_index + 1)..self.package.spine.len()).find(|&i| self.package.spine[i].linear)
        } else if spine_index + 1 < self.package.spine.len() {
            Some(spine_index + 1)
        } else {
            None
        };

        let content = EpubChapterContent {
            spine_index,
            title,
            href: item.href.clone(),
            html: processed_html,
            css: processed_css,
            is_fixed_layout,
            linear: item.linear,
            fixed_viewport: if is_fixed_layout {
                processed_viewport
            } else {
                None
            },
            root: processed_root,
            prev_index,
            next_index,
        };
        check_cancel()?;
        let mut cache = self.chapter_cache.lock().unwrap_or_else(|p| p.into_inner());
        Ok(cache.insert(spine_index, content))
    }

    fn stale_resolved_location() -> EpubResolvedLocation {
        EpubResolvedLocation {
            spine_index: 0,
            block_index: 0,
            char_offset: None,
            fragment: None,
            stale: true,
            migrated_cfi: None,
        }
    }

    pub fn resolve_cfi(&self, cfi: &str) -> Result<EpubResolvedLocation, AppError> {
        let Some(kind) = parse_epub_cfi_v2(cfi) else {
            return Ok(Self::stale_resolved_location());
        };
        match kind {
            CfiKind::Standard {
                spine_index,
                spine_idref,
                steps,
                char_offset,
                text_assertion,
                fragment,
            } => {
                let resolved_spine = match spine_idref.as_deref() {
                    Some(idref) => {
                        if let Some(item) = self.package.spine.get(spine_index) {
                            if item.id == idref {
                                spine_index
                            } else if let Some(found) =
                                self.package.spine.iter().position(|s| s.id == idref)
                            {
                                found
                            } else {
                                return Ok(Self::stale_resolved_location());
                            }
                        } else if let Some(found) =
                            self.package.spine.iter().position(|s| s.id == idref)
                        {
                            found
                        } else {
                            return Ok(Self::stale_resolved_location());
                        }
                    }
                    None => {
                        if spine_index >= self.package.spine.len() {
                            return Ok(Self::stale_resolved_location());
                        }
                        spine_index
                    }
                };

                let Some(item) = self.package.spine.get(resolved_spine) else {
                    return Ok(Self::stale_resolved_location());
                };
                if is_image_spine_media_type(&item.media_type) {
                    let valid = steps.len() <= 2
                        && steps.first().is_none_or(|s| s.index % 2 == 0)
                        && char_offset.is_none();
                    return Ok(if valid {
                        EpubResolvedLocation {
                            spine_index: resolved_spine,
                            block_index: 0,
                            char_offset: None,
                            fragment: None,
                            stale: false,
                            migrated_cfi: None,
                        }
                    } else {
                        Self::stale_resolved_location()
                    });
                }

                let Ok(raw_bytes) = self.archive.read_entry_arc(&item.href) else {
                    return Ok(Self::stale_resolved_location());
                };
                let raw_text = decode_text_bytes(&raw_bytes);
                let Ok(chapter) = self.read_chapter(resolved_spine) else {
                    return Ok(Self::stale_resolved_location());
                };
                let Some(resolved) = resolve_standard_cfi_in_chapter(
                    &raw_text,
                    &chapter.html,
                    &steps,
                    char_offset,
                    text_assertion.as_ref(),
                    fragment.as_deref(),
                ) else {
                    return Ok(Self::stale_resolved_location());
                };
                Ok(EpubResolvedLocation {
                    spine_index: resolved_spine,
                    block_index: resolved.block_index,
                    char_offset: resolved.char_offset,
                    fragment: resolved.fragment,
                    stale: false,
                    migrated_cfi: None,
                })
            }
            CfiKind::Legacy {
                spine_index,
                block_index,
                char_offset,
            } => {
                let Some(item) = self.package.spine.get(spine_index) else {
                    return Ok(Self::stale_resolved_location());
                };
                if is_image_spine_media_type(&item.media_type) {
                    return Ok(if block_index == 0 {
                        EpubResolvedLocation {
                            spine_index,
                            block_index: 0,
                            char_offset: None,
                            fragment: None,
                            stale: false,
                            migrated_cfi: None,
                        }
                    } else {
                        Self::stale_resolved_location()
                    });
                }
                let Ok(chapter) = self.read_chapter(spine_index) else {
                    return Ok(Self::stale_resolved_location());
                };
                if !legacy_block_exists_in_chapter(&chapter.html, block_index) {
                    return Ok(Self::stale_resolved_location());
                }
                if let Some(offset) = char_offset {
                    // Legacy offsets beyond the block's text are stale, not
                    // silently clamped to the block end.
                    let blocks = extract_raw_block_texts(&chapter.html);
                    let text_len = blocks
                        .iter()
                        .find(|(idx, _)| *idx == block_index)
                        .map(|(_, text)| text.encode_utf16().count())
                        .unwrap_or(0);
                    if offset > text_len {
                        return Ok(Self::stale_resolved_location());
                    }
                }
                let migrated_cfi = self
                    .archive
                    .read_entry_arc(&item.href)
                    .ok()
                    .and_then(|bytes| {
                        let raw_text = decode_text_bytes(&bytes);
                        format_standard_cfi_for_block_offset(
                            &raw_text,
                            spine_index,
                            &item.id,
                            block_index,
                            char_offset.unwrap_or(0),
                        )
                    });
                Ok(EpubResolvedLocation {
                    spine_index,
                    block_index,
                    char_offset,
                    fragment: None,
                    stale: false,
                    migrated_cfi,
                })
            }
        }
    }

    pub fn search(
        &self,
        query: &str,
        case_sensitive: bool,
        max_hits: Option<usize>,
        cancel: &CancelToken,
    ) -> Result<EpubSearchResponse, AppError> {
        self.search_with_options(
            query,
            EpubSearchOptions {
                case_sensitive,
                whole_word: false,
                use_regex: false,
                max_hits,
                ..Default::default()
            },
            cancel,
        )
    }

    pub fn search_with_options(
        &self,
        query: &str,
        opts: EpubSearchOptions,
        cancel: &CancelToken,
    ) -> Result<EpubSearchResponse, AppError> {
        search_epub_book_with_options(
            &self.archive,
            &self.package,
            Some(&self.search_block_cache),
            query,
            opts,
            cancel,
        )
    }

    pub fn search_cache_len(&self) -> usize {
        self.search_block_cache.len()
    }

    /// The book's SMIL narration timeline (EPUB-05), parsed once and cached.
    /// Missing or unparsable overlay documents degrade to fewer segments —
    /// never an error that would block reading. Audio references that do not
    /// resolve inside the package are nulled here so the shell can skip them.
    pub fn get_media_overlay(
        &self,
        cancel: &CancelToken,
    ) -> Result<Arc<EpubMediaOverlayTimeline>, AppError> {
        if let Some(hit) = self
            .media_overlay
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
        {
            return Ok(Arc::clone(hit));
        }
        let path_to_spine: HashMap<String, usize> = self
            .package
            .spine
            .iter()
            .map(|item| (item.href.to_ascii_lowercase(), item.index))
            .collect();
        let mut segments = Vec::new();
        let mut truncated = false;
        let mut missing_overlays = 0usize;
        for overlay in &self.package.media_overlays {
            if cancel.is_cancelled() {
                return Err(AppError::internal("epub media overlay parse cancelled"));
            }
            if segments.len() >= MAX_OVERLAY_SEGMENTS {
                truncated = true;
                break;
            }
            if self.archive.entry_size(&overlay.smil_href) > MAX_SMIL_BYTES {
                truncated = true;
                missing_overlays += 1;
                continue;
            }
            let bytes = match self.archive.read_entry(&overlay.smil_href) {
                Ok(bytes) => bytes,
                Err(err) => {
                    if omniview_core::exposed_asset_error(&err).is_some() {
                        return Err(err);
                    }
                    missing_overlays += 1;
                    continue;
                }
            };
            if bytes.len() as u64 > MAX_SMIL_BYTES {
                truncated = true;
                missing_overlays += 1;
                continue;
            }
            let xml = decode_text_bytes(&bytes);
            let (ok, cut) = parse_smil_segments(
                &xml,
                &overlay.smil_href,
                overlay.spine_index,
                &path_to_spine,
                &mut segments,
            );
            if !ok {
                missing_overlays += 1;
            }
            truncated |= cut;
        }
        for segment in &mut segments {
            if let Some(href) = &segment.audio_href {
                if !self.archive.has_entry(href) {
                    segment.audio_href = None;
                }
            }
        }
        let timeline = Arc::new(EpubMediaOverlayTimeline {
            active_class: self.package.media_active_class.clone(),
            playback_active_class: self.package.media_playback_active_class.clone(),
            segments,
            truncated,
            missing_overlays,
        });
        let mut slot = self.media_overlay.lock().unwrap_or_else(|p| p.into_inner());
        Ok(Arc::clone(slot.get_or_insert(timeline)))
    }

    pub fn read_resource(&self, internal_path: &str) -> Result<(Vec<u8>, &'static str), AppError> {
        let (bytes, mime) = self.read_resource_arc(internal_path)?;
        Ok((bytes.to_vec(), mime))
    }

    pub fn read_resource_arc(
        &self,
        internal_path: &str,
    ) -> Result<(Arc<[u8]>, &'static str), AppError> {
        let normalized = normalize_archive_path(internal_path)
            .ok_or_else(|| AppError::invalid_uri(&format!("epub resource: {internal_path}")))?;
        let lower_path = normalized.to_ascii_lowercase();
        if let Some(&obf_kind) = self.package.font_obfuscation.get(&lower_path) {
            if let Some(cached) = self
                .deobfuscated_fonts
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .get(&lower_path)
            {
                return Ok((cached, mime_for_path(&normalized)));
            }
            // Single-flight: concurrent requests for the same obfuscated
            // font deobfuscate once; waiters re-check the cache.
            let gate = self.font_gate(&lower_path);
            let guard = gate.lock().unwrap_or_else(|p| p.into_inner());
            let result = (|| {
                if let Some(cached) = self
                    .deobfuscated_fonts
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .get(&lower_path)
                {
                    return Ok((cached, mime_for_path(&normalized)));
                }
                let raw = self.archive.read_resource_arc(&normalized)?;
                let plain =
                    deobfuscate_font(obf_kind, &self.package.unique_identifier, raw.to_vec());
                let shared: Arc<[u8]> = Arc::from(plain.into_boxed_slice());
                self.deobfuscated_fonts
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .insert(lower_path.clone(), Arc::clone(&shared));
                Ok((shared, mime_for_path(&normalized)))
            })();
            drop(guard);
            self.release_font_gate(&lower_path, &gate);
            return result;
        }
        let bytes = self.archive.read_resource_arc(&normalized)?;
        let mime = mime_for_path(&normalized);
        Ok((bytes, mime))
    }

    /// Bounded byte-range read of a package resource (EPUB-09). `Ok(None)`
    /// for obfuscated fonts: their bytes only exist after whole-font
    /// deobfuscation, so the shell falls back to the full read and slices.
    pub fn read_resource_range(
        &self,
        internal_path: &str,
        spec: ByteRangeSpec,
        cancel: &CancelToken,
    ) -> Result<Option<AssetRangeOutcome>, AppError> {
        let normalized = normalize_archive_path(internal_path)
            .ok_or_else(|| AppError::invalid_uri(&format!("epub resource: {internal_path}")))?;
        if self
            .package
            .font_obfuscation
            .contains_key(&normalized.to_ascii_lowercase())
        {
            return Ok(None);
        }
        let mime = mime_for_path(&normalized);
        Ok(Some(
            match self
                .archive
                .read_resource_range(&normalized, spec, Some(cancel))?
            {
                EntryRangeOutcome::Satisfied(range) => {
                    AssetRangeOutcome::Satisfied(AssetRangePayload {
                        bytes: range.bytes,
                        mime,
                        total: range.total,
                        start: range.start,
                        end: range.end,
                    })
                }
                EntryRangeOutcome::Unsatisfiable { total } => {
                    AssetRangeOutcome::Unsatisfiable { total }
                }
            },
        ))
    }

    /// Spine index of the chapter at `internal_path` (archive path, case-insensitive).
    pub fn spine_index_for_path(&self, internal_path: &str) -> Option<usize> {
        let normalized = normalize_archive_path(internal_path)?.to_ascii_lowercase();
        self.package
            .spine
            .iter()
            .position(|item| item.href.to_ascii_lowercase() == normalized)
    }

    pub fn read_chapter_meta_args(
        &self,
        args: ReadChapterArgs,
    ) -> Result<EpubChapterMeta, AppError> {
        Ok(self.read_chapter_cached(args.spine_index)?.meta.clone())
    }

    pub fn read_chapter_meta_args_cancel(
        &self,
        args: ReadChapterArgs,
        cancel: &CancelToken,
    ) -> Result<EpubChapterMeta, AppError> {
        Ok(self
            .read_chapter_cached_cancel(args.spine_index, Some(cancel))?
            .meta
            .clone())
    }

    pub fn resolve_cfi_args(&self, args: ResolveCfiArgs) -> Result<EpubResolvedLocation, AppError> {
        self.resolve_cfi(&args.cfi)
    }

    pub fn search_args(
        &self,
        args: SearchArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<EpubSearchResponse, AppError> {
        self.search_with_options(
            &args.query,
            EpubSearchOptions {
                case_sensitive: args.case_sensitive,
                whole_word: args.whole_word,
                use_regex: args.use_regex,
                max_hits: args.max_hits,
                spine_index: args.spine_index,
                spine_start: args.spine_start,
                spine_end: args.spine_end,
            },
            &ctx.cancel,
        )
    }

    /// The processed body HTML or publisher CSS of the chapter at `internal_path`, which must be
    /// a spine item of this book.
    pub fn read_chapter_part(
        &self,
        internal_path: &str,
        part: ChapterPart,
    ) -> Result<AssetPayload, AppError> {
        self.read_chapter_part_cancel(internal_path, part, None)
    }

    fn read_chapter_part_cancel(
        &self,
        internal_path: &str,
        part: ChapterPart,
        cancel: Option<&CancelToken>,
    ) -> Result<AssetPayload, AppError> {
        let spine_index = self.spine_index_for_path(internal_path).ok_or_else(|| {
            AppError::invalid_uri(&format!(
                "epub chapter part outside the spine: {internal_path}"
            ))
        })?;
        let content = self.read_chapter_cached_cancel(spine_index, cancel)?;
        Ok(match part {
            ChapterPart::Body => {
                AssetPayload::from_arc(Arc::clone(&content.html_bytes), "text/html; charset=utf-8")
            }
            ChapterPart::Css => {
                AssetPayload::from_arc(Arc::clone(&content.css_bytes), "text/css; charset=utf-8")
            }
        })
    }
}

impl AssetProvider for EpubViewerSession {
    /// Archive resources by path; with `ov=body` / `ov=css` the processed parts of the chapter
    /// at that path (ADR-006).
    fn read_asset(
        &self,
        sub_path: &str,
        query: Option<&str>,
        ctx: &InvokeContext<'_>,
    ) -> Result<AssetPayload, AppError> {
        let internal_path = sub_path.trim_start_matches('/');
        if let Some(part) = parse_chapter_part(query)? {
            return self.read_chapter_part_cancel(internal_path, part, Some(&ctx.cancel));
        }
        let (bytes, mime) = self.read_resource_arc(internal_path)?;
        Ok(AssetPayload::from_arc(bytes, mime))
    }

    fn read_asset_range(
        &self,
        sub_path: &str,
        query: Option<&str>,
        range: ByteRangeSpec,
        ctx: &InvokeContext<'_>,
    ) -> Option<Result<AssetRangeOutcome, AppError>> {
        // Chapter parts are already cache-served slices of processed text;
        // only plain package resources (media) take the range path.
        match parse_chapter_part(query) {
            Ok(Some(_)) => return None,
            Ok(None) => {}
            Err(err) => return Some(Err(err)),
        }
        let internal_path = sub_path.trim_start_matches('/');
        match self.read_resource_range(internal_path, range, &ctx.cancel) {
            Ok(Some(outcome)) => Some(Ok(outcome)),
            Ok(None) => None,
            Err(err) => Some(Err(err)),
        }
    }
}

pub const GET_BOOK_INFO_ACTION: &str = "epub.get_book_info";
pub const GET_MEDIA_OVERLAY_ACTION: &str = "epub.get_media_overlay";

#[derive(Debug, Clone, Copy, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ReadChapterArgs {
    pub spine_index: usize,
}

impl ReadChapterArgs {
    pub const ACTION: &'static str = "epub.read_chapter";
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ResolveCfiArgs {
    pub cfi: String,
}

impl ResolveCfiArgs {
    pub const ACTION: &'static str = "epub.resolve_cfi";
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SearchArgs {
    pub query: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<bool>", optional))]
    pub case_sensitive: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<bool>", optional))]
    pub whole_word: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<bool>", optional))]
    pub use_regex: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub max_hits: Option<usize>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub spine_index: Option<usize>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub spine_start: Option<usize>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub spine_end: Option<usize>,
}

impl SearchArgs {
    pub const ACTION: &'static str = "epub.search";
}

impl DocumentSession for EpubViewerSession {
    fn viewer_kind(&self) -> &'static str {
        "epub"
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
            title: self.package.title.clone(),
            mime_or_ext: "epub".to_string(),
            size_bytes: None,
        })
    }

    fn outline(&self) -> Result<Vec<OutlineNode>, AppError> {
        Ok(self
            .package
            .toc
            .iter()
            .map(|item| OutlineNode {
                title: item.title.clone(),
                level: item.level,
            })
            .collect())
    }

    fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        let mut byte_offset = 0u64;
        for item in &self.package.spine {
            if is_image_spine_media_type(&item.media_type) {
                continue;
            }
            let Ok(raw_bytes) = self.archive.read_entry_arc(&item.href) else {
                continue;
            };
            let raw_text = decode_text_bytes(&raw_bytes);
            let sanitized = sanitize_chapter_html(&raw_text, &item.href);
            let plain = extract_chapter_plain_text(&sanitized);
            if plain.is_empty() {
                continue;
            }
            let chunk_text = format!("{plain}\n");
            let len = chunk_text.len() as u64;
            sink(TextChunk {
                text: chunk_text,
                byte_offset,
            })?;
            byte_offset += len;
        }
        Ok(())
    }

    fn hydrate_bookmark_previews(
        &self,
        anchors: &[AnchorCoordinate],
    ) -> Result<Vec<BookmarkPreview>, AppError> {
        let mut out = Vec::with_capacity(anchors.len());
        for anchor in anchors {
            let AnchorCoordinate::EpubCfi { cfi, .. } = anchor else {
                out.push(BookmarkPreview::default());
                continue;
            };
            let resolved = self.resolve_cfi(cfi)?;
            if resolved.stale {
                out.push(BookmarkPreview {
                    preview: None,
                    stale: true,
                });
                continue;
            }
            let Some(item) = self.package.spine.get(resolved.spine_index) else {
                out.push(BookmarkPreview {
                    preview: None,
                    stale: true,
                });
                continue;
            };
            if is_image_spine_media_type(&item.media_type) {
                out.push(BookmarkPreview {
                    preview: None,
                    stale: false,
                });
                continue;
            }
            let Ok(chapter) = self.read_chapter(resolved.spine_index) else {
                out.push(BookmarkPreview {
                    preview: None,
                    stale: true,
                });
                continue;
            };
            let blocks = extract_raw_block_texts(&chapter.html);
            let matched_block = blocks
                .iter()
                .find(|(idx, _)| *idx == resolved.block_index)
                .or_else(|| blocks.first());

            let snippet = match matched_block {
                Some((_, text)) => {
                    let start_byte =
                        utf16_offset_to_byte_index(text, resolved.char_offset.unwrap_or(0));
                    let end_byte = text[start_byte..]
                        .char_indices()
                        .nth(100)
                        .map(|(b, _)| start_byte + b)
                        .unwrap_or(text.len());
                    build_context_snippet(text, start_byte, end_byte, 20)
                }
                None => String::new(),
            };
            // Only the excerpt: the shell shows the bookmark title (which names the chapter) and
            // formats any surrounding text from its own locale dictionaries.
            out.push(BookmarkPreview {
                preview: (!snippet.is_empty()).then_some(snippet),
                stale: false,
            });
        }
        Ok(out)
    }

    fn invoke(
        self: Arc<Self>,
        action: &str,
        payload: serde_json::Value,
        ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        let to_json = |val: Result<serde_json::Value, serde_json::Error>| {
            val.map_err(|e| AppError::internal(format!("serialize epub response: {e}")))
        };
        match action {
            GET_BOOK_INFO_ACTION => to_json(serde_json::to_value(self.book_info())),
            GET_MEDIA_OVERLAY_ACTION => to_json(serde_json::to_value(
                self.get_media_overlay(&ctx.cancel)?.as_ref(),
            )),
            ReadChapterArgs::ACTION => {
                let args: ReadChapterArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid epub.read_chapter: {e}")))?;
                to_json(serde_json::to_value(
                    self.read_chapter_meta_args_cancel(args, &ctx.cancel)?,
                ))
            }
            ResolveCfiArgs::ACTION => {
                let args: ResolveCfiArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid epub.resolve_cfi: {e}")))?;
                to_json(serde_json::to_value(self.resolve_cfi_args(args)?))
            }
            SearchArgs::ACTION => {
                let args: SearchArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid epub.search: {e}")))?;
                to_json(serde_json::to_value(self.search_args(args, ctx)?))
            }
            _ => Err(AppError::unsupported_action("epub", action)),
        }
    }

    fn as_asset_provider(&self) -> Option<&dyn AssetProvider> {
        Some(self)
    }

    fn trim_memory(&self) {
        self.chapter_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.in_flight_chapters
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, gate| Arc::strong_count(gate) > 1);
        self.deobfuscated_fonts
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.in_flight_fonts
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|_, gate| Arc::strong_count(gate) > 1);
        *self.media_overlay.lock().unwrap_or_else(|p| p.into_inner()) = None;
        self.archive.clear_cache();
        self.search_block_cache.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::{
        extract_heading_title, parse_chapter_part, Arc, AssetRangeOutcome, ByteRangeSpec,
        CancelToken, ChapterPart, EpubViewerSession,
    };

    #[test]
    fn extracts_first_clean_heading_for_chapters_omitted_from_toc() {
        let html = r#"<div id="ch"><h2 data-ov-block="0"><span class="num">9.</span> Regularization </h2><p>Text</p></div>"#;
        assert_eq!(
            extract_heading_title(html).as_deref(),
            Some("9. Regularization")
        );
        assert_eq!(extract_heading_title("<p>No heading</p>"), None);
    }

    /// Three chapters (the middle one non-linear); `ch0.xhtml` links `style.css`.
    fn linear_test_session() -> EpubViewerSession {
        use omniview_core::{ReadSeek, ResourceHandle};
        use std::io::{Cursor, Read, Write};
        struct Mem(Vec<u8>);
        impl ResourceHandle for Mem {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, omniview_core::AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(
                &self,
            ) -> Result<Box<dyn ReadSeek + Send>, omniview_core::AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }

        let mut buf = Vec::new();
        {
            let cur = Cursor::new(&mut buf);
            let mut w = zip::ZipWriter::new(cur);
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("META-INF/container.xml", opts).unwrap();
            w.write_all(br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#).unwrap();
            w.start_file("OEBPS/content.opf", opts).unwrap();
            w.write_all(br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Linear Test</dc:title><meta property="rendition:spread">both</meta></metadata><manifest><item id="s0" href="ch0.xhtml" media-type="application/xhtml+xml"/><item id="s1" href="popup.xhtml" media-type="application/xhtml+xml"/><item id="s2" href="ch1.xhtml" media-type="application/xhtml+xml"/><item id="css" href="style.css" media-type="text/css"/></manifest><spine><itemref idref="s0"/><itemref idref="s1" linear="no"/><itemref idref="s2"/></spine></package>"#).unwrap();
            for (name, body) in [
                (
                    "OEBPS/ch0.xhtml",
                    br#"<html><head><link rel="stylesheet" href="style.css"/></head><body><p>Ch0 &#x4E2D;&#x6587;</p></body></html>"#.as_slice(),
                ),
                (
                    "OEBPS/popup.xhtml",
                    b"<html><body><p>Popup</p></body></html>".as_slice(),
                ),
                (
                    "OEBPS/ch1.xhtml",
                    b"<html><body><p>Ch1</p></body></html>".as_slice(),
                ),
                ("OEBPS/style.css", b"p { text-indent: 1em; }".as_slice()),
            ] {
                w.start_file(name, opts).unwrap();
                w.write_all(body).unwrap();
            }
            w.finish().unwrap();
        }
        EpubViewerSession::open(std::sync::Arc::new(Mem(buf))).unwrap()
    }

    #[test]
    fn sequential_chapter_links_skip_non_linear_spine_items() {
        let session = linear_test_session();
        assert_eq!(session.book_info().rendition_spread, "both");
        let ch0 = session.read_chapter(0).unwrap();
        assert!(ch0.linear);
        assert_eq!(ch0.next_index, Some(2));
        let ch2 = session.read_chapter(2).unwrap();
        assert_eq!(ch2.prev_index, Some(0));
        let popup = session.read_chapter(1).unwrap();
        assert!(!popup.linear);
        assert_eq!(popup.prev_index, Some(0));
        assert_eq!(popup.next_index, Some(2));
    }

    #[test]
    fn serves_chapter_body_and_css_as_protocol_parts_and_keeps_them_out_of_the_meta() {
        assert_eq!(parse_chapter_part(None).unwrap(), None);
        assert_eq!(parse_chapter_part(Some("v=2")).unwrap(), None);
        assert_eq!(
            parse_chapter_part(Some("ov=body")).unwrap(),
            Some(ChapterPart::Body)
        );
        assert_eq!(
            parse_chapter_part(Some("x=1&ov=css")).unwrap(),
            Some(ChapterPart::Css)
        );
        assert!(parse_chapter_part(Some("ov=script")).is_err());

        let session = linear_test_session();
        let full = session.read_chapter(0).unwrap();
        let body = session
            .read_chapter_part("OEBPS/ch0.xhtml", ChapterPart::Body)
            .unwrap();
        assert_eq!(&*body.bytes, full.html.as_bytes());
        assert_eq!(body.mime, "text/html; charset=utf-8");
        assert!(full.html.contains("Ch0 中文"));
        let css = session
            .read_chapter_part("OEBPS/ch0.xhtml", ChapterPart::Css)
            .unwrap();
        assert_eq!(&*css.bytes, full.css.as_bytes());
        assert_eq!(css.mime, "text/css; charset=utf-8");
        assert!(full.css.contains("text-indent: 1em;"));

        // Paths match the spine case-insensitively and percent-decoded, like resources.
        assert_eq!(session.spine_index_for_path("oebps/CH1.xhtml"), Some(2));
        assert_eq!(session.spine_index_for_path("OEBPS/%63h1.xhtml"), Some(2));
        // Only spine items have chapter parts.
        assert!(session
            .read_chapter_part("OEBPS/style.css", ChapterPart::Body)
            .is_err());
        assert!(session
            .read_chapter_part("../OEBPS/ch0.xhtml", ChapterPart::Body)
            .is_err());

        // The IPC metadata carries everything but the body and the CSS.
        let meta = serde_json::to_value(full.meta()).unwrap();
        assert!(meta.get("html").is_none());
        assert!(meta.get("css").is_none());
        assert_eq!(meta["href"], "OEBPS/ch0.xhtml");
        assert_eq!(meta["next_index"], 2);
    }

    fn build_mem_epub(
        files: &[(&str, &[u8])],
    ) -> std::sync::Arc<dyn omniview_core::ResourceHandle> {
        use omniview_core::{ReadSeek, ResourceHandle};
        use std::io::{Cursor, Read, Write};
        struct Mem(Vec<u8>);
        impl ResourceHandle for Mem {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, omniview_core::AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(
                &self,
            ) -> Result<Box<dyn ReadSeek + Send>, omniview_core::AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }
        let mut buf = Vec::new();
        {
            let cur = Cursor::new(&mut buf);
            let mut w = zip::ZipWriter::new(cur);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, body) in files {
                w.start_file(*name, opts).unwrap();
                w.write_all(body).unwrap();
            }
            w.finish().unwrap();
        }
        std::sync::Arc::new(Mem(buf))
    }

    #[test]
    fn media_overlay_timeline_is_lazy_bounded_and_degrades_on_missing_audio() {
        // Synthetic audiobook: ch0 narrated (one clip's audio file absent), ch1
        // declares an overlay whose SMIL document is missing, ch2 has none.
        let container = br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#;
        let opf = br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Audio Test</dc:title><meta property="media:active-class">narrated</meta><meta property="media:playback-active-class">playing</meta></metadata><manifest><item id="c0" href="ch0.xhtml" media-type="application/xhtml+xml" media-overlay="ov0"/><item id="ov0" href="ch0.smil" media-type="application/smil+xml"/><item id="c1" href="ch1.xhtml" media-type="application/xhtml+xml" media-overlay="ov1"/><item id="c2" href="ch2.xhtml" media-type="application/xhtml+xml"/><item id="a0" href="audio/ch0.mp3" media-type="audio/mpeg"/></manifest><spine><itemref idref="c0"/><itemref idref="c1"/><itemref idref="c2"/></spine></package>"#;
        let smil = br#"<?xml version="1.0"?><smil xmlns="http://www.w3.org/ns/SMIL" xmlns:epub="http://www.idpf.org/2007/ops" version="3.0"><body><seq epub:textref="ch0.xhtml"><par><text src="ch0.xhtml#s1"/><audio src="audio/ch0.mp3" clipBegin="0s" clipEnd="2s"/></par><par><text src="ch0.xhtml#s2"/><audio src="audio/gone.mp3" clipBegin="0s" clipEnd="2s"/></par></seq></body></smil>"#;
        let session = EpubViewerSession::open(build_mem_epub(&[
            ("META-INF/container.xml", container),
            ("OEBPS/content.opf", opf),
            (
                "OEBPS/ch0.xhtml",
                b"<html><body><p id=\"s1\">One</p><p id=\"s2\">Two</p></body></html>",
            ),
            ("OEBPS/ch1.xhtml", b"<html><body><p>Ch1</p></body></html>"),
            ("OEBPS/ch2.xhtml", b"<html><body><p>Ch2</p></body></html>"),
            ("OEBPS/ch0.smil", smil),
            // Placeholder bytes: the timeline only checks package presence.
            ("OEBPS/audio/ch0.mp3", b"ID3-synthetic"),
        ]))
        .unwrap();
        let info = session.book_info();
        assert!(info.spine[0].has_media_overlay);
        assert!(
            !info.spine[1].has_media_overlay,
            "dangling overlay id must not light the badge"
        );
        assert!(!info.spine[2].has_media_overlay);
        let timeline = session.get_media_overlay(&CancelToken::new()).unwrap();
        assert_eq!(timeline.active_class.as_deref(), Some("narrated"));
        assert_eq!(timeline.playback_active_class.as_deref(), Some("playing"));
        assert_eq!(timeline.segments.len(), 2);
        assert_eq!(
            timeline.segments[0].audio_href.as_deref(),
            Some("OEBPS/audio/ch0.mp3")
        );
        assert_eq!(
            timeline.segments[1].audio_href, None,
            "missing audio degrades to skip"
        );
        assert_eq!(timeline.missing_overlays, 0);
        assert!(!timeline.truncated);
        // Cached: second call returns the same allocation.
        let again = session.get_media_overlay(&CancelToken::new()).unwrap();
        assert!(Arc::ptr_eq(&timeline, &again));
        // A book without overlays yields an empty timeline, not an error.
        let plain = linear_test_session();
        let empty = plain.get_media_overlay(&CancelToken::new()).unwrap();
        assert!(empty.segments.is_empty());
    }

    #[test]
    fn concurrent_chapter_reads_deduplicate_processing_to_single_pass() {
        let session = std::sync::Arc::new(linear_test_session());
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(3));
        let s1 = std::sync::Arc::clone(&session);
        let b1 = std::sync::Arc::clone(&barrier);
        let t1 = std::thread::spawn(move || {
            b1.wait();
            s1.read_chapter(0).unwrap().href
        });
        let s2 = std::sync::Arc::clone(&session);
        let b2 = std::sync::Arc::clone(&barrier);
        let t2 = std::thread::spawn(move || {
            b2.wait();
            s2.read_chapter_part("OEBPS/ch0.xhtml", ChapterPart::Body)
                .unwrap()
                .bytes
                .len()
        });
        let s3 = std::sync::Arc::clone(&session);
        let b3 = std::sync::Arc::clone(&barrier);
        let t3 = std::thread::spawn(move || {
            b3.wait();
            s3.read_chapter_part("OEBPS/ch0.xhtml", ChapterPart::Css)
                .unwrap()
                .bytes
                .len()
        });

        assert_eq!(t1.join().unwrap(), "OEBPS/ch0.xhtml");
        assert!(t2.join().unwrap() > 0);
        assert!(t3.join().unwrap() > 0);
        assert_eq!(
            session.chapter_process_count(),
            1,
            "concurrent meta + body + css requests must process chapter once"
        );
    }

    #[test]
    fn caches_single_chapter_up_to_the_total_byte_cap() {
        let big_para = "LargeChapterWord ".repeat(300_000); // ~5.1 MB
        let big_xhtml = format!("<html><body><p>{big_para}</p></body></html>");
        let handle = build_mem_epub(&[
            (
                "META-INF/container.xml",
                br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
            ),
            (
                "OEBPS/content.opf",
                br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Large Ch</dc:title></metadata><manifest><item id="c0" href="big.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c0"/></spine></package>"#,
            ),
            ("OEBPS/big.xhtml", big_xhtml.as_bytes()),
        ]);
        let session = EpubViewerSession::open(handle).unwrap();
        let ch = session.read_chapter(0).unwrap();
        assert!(ch.html.len() > 4 * 1024 * 1024);
        assert!(session
            .read_chapter_part("OEBPS/big.xhtml", ChapterPart::Body)
            .is_ok());
        assert!(session
            .read_chapter_part("OEBPS/big.xhtml", ChapterPart::Css)
            .is_ok());
        assert_eq!(
            session.chapter_process_count(),
            1,
            "chapters within the 8 MiB total budget must remain cached for subsequent part reads"
        );
    }

    #[test]
    fn renders_image_spine_items_safely_without_xhtml_decode_and_skips_in_search() {
        let png_bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00";
        let svg_bytes = br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>"#;
        let handle = build_mem_epub(&[
            (
                "META-INF/container.xml",
                br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
            ),
            (
                "OEBPS/content.opf",
                br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Manga</dc:title><meta property="rendition:layout">pre-paginated</meta></metadata><manifest><item id="p1" href="images/page 1.png" media-type="image/png"/><item id="p2" href="images/page2.svg" media-type="image/svg+xml"/><item id="p3" href="text/colophon.xhtml" media-type="application/xhtml+xml"/></manifest><spine page-progression-direction="rtl"><itemref idref="p1"/><itemref idref="p2"/><itemref idref="p3"/></spine></package>"#,
            ),
            ("OEBPS/images/page 1.png", png_bytes),
            ("OEBPS/images/page2.svg", svg_bytes),
            (
                "OEBPS/text/colophon.xhtml",
                br#"<html><body><p>Endnotes matchable</p></body></html>"#,
            ),
        ]);
        let session = EpubViewerSession::open(handle).unwrap();
        let ch0 = session.read_chapter(0).unwrap();
        assert!(ch0.html.contains(r#"class="ov-epub-image-spine""#));
        assert!(ch0
            .html
            .contains(r#"src="omniview-epub://res/OEBPS/images/page%201.png""#));
        assert!(!ch0.html.contains("IHDR"));

        let ch1 = session.read_chapter(1).unwrap();
        assert!(ch1
            .html
            .contains(r#"src="omniview-epub://res/OEBPS/images/page2.svg""#));

        let (res, mime) = session.read_resource("OEBPS/images/page 1.png").unwrap();
        assert_eq!(mime, "image/png");
        assert_eq!(res, png_bytes);

        let search = session
            .search("IHDR", false, None, &omniview_core::CancelToken::new())
            .unwrap();
        assert!(search.hits.is_empty());
        let search_text = session
            .search("matchable", false, None, &omniview_core::CancelToken::new())
            .unwrap();
        assert_eq!(search_text.hits.len(), 1);

        let mut streamed = String::new();
        use omniview_core::DocumentSession;
        session
            .extract_text_stream(&mut |chunk| {
                streamed.push_str(&chunk.text);
                Ok(())
            })
            .unwrap();
        assert!(!streamed.contains("IHDR"));
        assert!(streamed.contains("Endnotes matchable"));
    }

    #[test]
    fn resolve_cfi_marks_invalid_stale_and_migrates_legacy_and_preserves_utf16_ruby_offsets() {
        let ch0 = r#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Ch0</title></head>
<body>
  <p id="intro">Opening line.</p>
  <p id="sample">Alpha <ruby>日本語<rt>にほんご</rt><rp>(</rp></ruby>🙂beta</p>
</body></html>"#;
        let handle = build_mem_epub(&[
            (
                "META-INF/container.xml",
                br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
            ),
            (
                "OEBPS/content.opf",
                br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Anchor v2</dc:title></metadata><manifest><item id="ch0" href="ch0.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="ch0"/></spine></package>"#,
            ),
            ("OEBPS/ch0.xhtml", ch0.as_bytes()),
        ]);
        let session = EpubViewerSession::open(handle).unwrap();

        // 1. Invalid / out-of-bounds CFIs return stale=true instead of silent (0, 0).
        for bad in [
            "broken-cfi",
            "epubcfi(/6/99!/4/2)",
            "epubcfi(/6/2[ch0]!/4/99/1:0)",
            "epubcfi(/6/2[missing-spine]!/4/2)",
            "epubcfi(/6/2!/4/42)",
        ] {
            let loc = session.resolve_cfi(bad).unwrap();
            assert!(loc.stale, "expected stale for {bad}");
        }

        // 2. Search returns UTF-16 offset excluding <rt>/<rp> and standard CFI that resolves cleanly.
        let search = session
            .search("beta", false, None, &omniview_core::CancelToken::new())
            .unwrap();
        assert_eq!(search.hits.len(), 1);
        let hit = &search.hits[0];
        // "Alpha " (6) + "日本語" (3) + "🙂" (2) = 11 UTF-16 units
        assert_eq!(hit.char_offset, 11);
        assert!(
            hit.cfi.starts_with("epubcfi(/6/2[ch0]!/4/4[sample]/3:2)"),
            "{}",
            hit.cfi
        );

        let resolved = session.resolve_cfi(&hit.cfi).unwrap();
        assert!(!resolved.stale);
        assert_eq!(resolved.spine_index, 0);
        assert_eq!(resolved.block_index, 1);
        assert_eq!(resolved.char_offset, Some(11));
        assert_eq!(resolved.fragment, None);

        // 3. Legacy CFI resolves and returns standard migrated_cfi.
        let legacy = session.resolve_cfi("epubcfi(/6/2!/4/1:11)").unwrap();
        assert!(!legacy.stale);
        assert_eq!(legacy.block_index, 1);
        assert_eq!(legacy.char_offset, Some(11));
        assert_eq!(
            legacy.migrated_cfi.as_deref(),
            Some("epubcfi(/6/2[ch0]!/4/4[sample]/3:2)")
        );

        // Legacy offset beyond the block text is stale, not clamped.
        let legacy_over = session
            .resolve_cfi("epubcfi(/6/2!/4/1:9999[;ov=1])")
            .unwrap();
        assert!(legacy_over.stale);

        // 4. Bookmark preview hydration handles stale anchors and slices UTF-16 offsets cleanly.
        use omniview_core::{AnchorCoordinate, DocumentSession};
        let previews = session
            .hydrate_bookmark_previews(&[
                AnchorCoordinate::EpubCfi {
                    spine_index: 0,
                    cfi: hit.cfi.clone(),
                },
                AnchorCoordinate::EpubCfi {
                    spine_index: 0,
                    cfi: "epubcfi(/6/99!/4/2)".to_string(),
                },
            ])
            .unwrap();
        assert_eq!(previews.len(), 2);
        assert!(!previews[0].stale);
        assert!(previews[0]
            .preview
            .as_deref()
            .is_some_and(|p| p.contains("beta") && !p.contains("にほんご")));
        assert!(previews[1].stale);
    }

    #[test]
    fn per_item_rendition_layout_overrides_package_and_image_spine_populates_viewport() {
        let mut png = Vec::from(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".as_slice());
        png.extend_from_slice(&1400u32.to_be_bytes());
        png.extend_from_slice(&2000u32.to_be_bytes());
        let handle = build_mem_epub(&[
            (
                "META-INF/container.xml",
                br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
            ),
            (
                "OEBPS/content.opf",
                br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Manga Mix</dc:title><dc:language>ja</dc:language><meta property="rendition:layout">pre-paginated</meta><meta property="rendition:spread">both</meta></metadata><manifest><item id="m0" href="images/p0.png" media-type="image/png"/><item id="m1" href="text/afterword.xhtml" media-type="application/xhtml+xml"/></manifest><spine page-progression-direction="rtl"><itemref idref="m0" properties="page-spread-right"/><itemref idref="m1" properties="rendition:layout-reflowable"/></spine></package>"#,
            ),
            ("OEBPS/images/p0.png", &png),
            (
                "OEBPS/text/afterword.xhtml",
                br#"<html><body><p>Reflowable afterword in fixed-layout manga.</p></body></html>"#,
            ),
        ]);
        let session = EpubViewerSession::open(handle).unwrap();
        let info = session.book_info();
        assert_eq!(info.page_progression, "rtl");
        assert!(info.spine[0].properties.contains("page-spread-right"));

        let ch0 = session.read_chapter(0).unwrap();
        assert!(ch0.is_fixed_layout);
        assert_eq!(ch0.fixed_viewport, Some([1400, 2000]));

        let ch1 = session.read_chapter(1).unwrap();
        assert!(
            !ch1.is_fixed_layout,
            "spine item rendition:layout-reflowable must override package pre-paginated"
        );
    }

    #[test]
    fn shares_cached_chapter_parts_and_caches_deobfuscated_fonts() {
        let mut raw_font = Vec::from(b"\x00\x01\x00\x00FONT_PAYLOAD_DATA".as_slice());
        raw_font.resize(64, b'A');
        let idpf_obf = crate::font::deobfuscate_font(
            crate::font::FontObfuscation::Idpf,
            "urn:uuid:test-id",
            raw_font.clone(),
        );
        let handle = build_mem_epub(&[
            (
                "META-INF/container.xml",
                br#"<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>"#,
            ),
            (
                "META-INF/encryption.xml",
                br#"<?xml version="1.0"?><encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><enc:CipherData><enc:CipherReference URI="OEBPS/fonts/book.woff2"/></enc:CipherData></enc:EncryptedData></encryption>"#,
            ),
            (
                "OEBPS/content.opf",
                br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="uid" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Perf</dc:title><dc:identifier id="uid">urn:uuid:test-id</dc:identifier></metadata><manifest><item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/><item id="f0" href="fonts/book.woff2" media-type="font/woff2"/></manifest><spine><itemref idref="c0"/></spine></package>"#,
            ),
            (
                "OEBPS/c0.xhtml",
                br#"<html><body><p>Cached body text.</p></body></html>"#,
            ),
            ("OEBPS/fonts/book.woff2", &idpf_obf),
        ]);
        let session = EpubViewerSession::open(handle).unwrap();
        let a = session.read_chapter_cached(0).unwrap();
        let b = session.read_chapter_cached(0).unwrap();
        assert!(std::sync::Arc::ptr_eq(&a, &b));
        assert!(std::sync::Arc::ptr_eq(&a.html_bytes, &b.html_bytes));

        let (f1, _) = session.read_resource_arc("OEBPS/fonts/book.woff2").unwrap();
        let (f2, _) = session.read_resource_arc("OEBPS/fonts/book.woff2").unwrap();
        assert_eq!(f1.as_ref(), raw_font.as_slice());
        assert!(std::sync::Arc::ptr_eq(&f1, &f2));

        // Obfuscated fonts decline the range path (EPUB-09): the shell
        // falls back to the full deobfuscated read and slices.
        let cancel = CancelToken::new();
        assert!(session
            .read_resource_range(
                "OEBPS/fonts/book.woff2",
                ByteRangeSpec::From {
                    start: 0,
                    end: Some(9)
                },
                &cancel,
            )
            .unwrap()
            .is_none());
    }

    #[test]
    fn resource_range_serves_media_slices() {
        let audio: Vec<u8> = (0..4096).map(|i| (i % 253) as u8).collect();
        let handle = build_mem_epub(&[
            (
                "META-INF/container.xml",
                br#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
            ),
            (
                "OEBPS/content.opf",
                br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Media</dc:title></metadata><manifest><item id="c0" href="c0.xhtml" media-type="application/xhtml+xml"/><item id="a0" href="audio.mp3" media-type="audio/mpeg"/></manifest><spine><itemref idref="c0"/></spine></package>"#,
            ),
            (
                "OEBPS/c0.xhtml",
                br#"<html><body><p>chapter</p></body></html>"#,
            ),
            ("OEBPS/audio.mp3", &audio),
        ]);
        let session = EpubViewerSession::open(handle).unwrap();
        let cancel = CancelToken::new();
        let outcome = session
            .read_resource_range("OEBPS/audio.mp3", ByteRangeSpec::Suffix(16), &cancel)
            .unwrap()
            .expect("plain media takes the range path");
        match outcome {
            AssetRangeOutcome::Satisfied(range) => {
                assert_eq!(range.bytes.as_slice(), &audio[audio.len() - 16..]);
                assert_eq!(range.total, audio.len() as u64);
                assert_eq!(range.mime, "audio/mpeg");
            }
            other => panic!("expected satisfied range, got {other:?}"),
        }
    }

    #[test]
    fn chapter_cache_byte_cap_gate_cleanup_cancel_and_trim() {
        use omniview_core::DocumentSession as _;
        // ~9 MiB chapter: served, but larger than the whole 8 MiB cache
        // budget, so it must not be cached (hard byte ceiling).
        let big_para = "LargeChapterWord ".repeat(560_000);
        let big_xhtml = format!("<html><body><p>{big_para}</p></body></html>");
        let handle = build_mem_epub(&[
            (
                "META-INF/container.xml",
                br#"<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>"#,
            ),
            (
                "OEBPS/content.opf",
                br#"<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Big</dc:title></metadata><manifest><item id="c0" href="big.xhtml" media-type="application/xhtml+xml"/><item id="c1" href="small.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c0"/><itemref idref="c1"/></spine></package>"#,
            ),
            ("OEBPS/big.xhtml", big_xhtml.as_bytes()),
            (
                "OEBPS/small.xhtml",
                br#"<html><body><p>small chapter</p></body></html>"#,
            ),
        ]);
        let session = EpubViewerSession::open(handle).unwrap();
        let _ = session.read_chapter(0).unwrap();
        let _ = session.read_chapter(0).unwrap();
        assert_eq!(
            session.chapter_process_count(),
            2,
            "oversized chapter reprocessed, not cached"
        );
        assert!(session.chapter_cache.lock().unwrap().total_bytes <= 8 * 1024 * 1024);
        // Gates are released after reads, not accumulated per chapter.
        assert!(session.in_flight_chapters.lock().unwrap().is_empty());

        // Pre-cancelled read fails fast and leaves no gate behind.
        let cancel = omniview_core::CancelToken::new();
        cancel.cancel();
        assert!(session
            .read_chapter_cached_cancel(1, Some(&cancel))
            .is_err());
        assert!(session.in_flight_chapters.lock().unwrap().is_empty());

        // Trim clears chapter + archive caches.
        let _ = session.read_chapter(1).unwrap();
        assert!(!session.chapter_cache.lock().unwrap().map.is_empty());
        session.trim_memory();
        assert!(session.chapter_cache.lock().unwrap().map.is_empty());
        assert!(session.deobfuscated_fonts.lock().unwrap().map.is_empty());
    }
}
