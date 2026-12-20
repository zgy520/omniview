use crate::archive::{decode_text_bytes, EpubArchive};
use crate::cfi::{format_epub_cfi_offset, format_standard_cfis_for_block_offsets};
use crate::opf::EpubPackage;
use crate::sanitize::sanitize_chapter_html;
use memchr::memmem;
use omniview_core::{AppError, CancelToken};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

const DEFAULT_MAX_HITS: usize = 1000;
const HARD_MAX_HITS: usize = 5000;
const CHAPTER_BLOCK_CACHE_MAX_ITEMS: usize = 32;
const CHAPTER_BLOCK_CACHE_MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubSearchHit {
    pub spine_index: usize,
    pub chapter_title: String,
    pub block_index: usize,
    pub occurrence_in_block: usize,
    pub char_offset: usize,
    pub snippet: String,
    pub match_text: String,
    pub cfi: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubSearchResponse {
    pub hits: Vec<EpubSearchHit>,
    pub truncated: bool,
    /// Total matches in the scanned scope, including those beyond the hit
    /// cap; `truncated` is exactly `total_hits > hits.len()`.
    #[serde(default)]
    pub total_hits: usize,
    pub scanned_chapters: usize,
    pub cancelled: bool,
    #[serde(default)]
    pub regex_invalid: bool,
}

/// One `data-ov-block` element: its full content range plus the segments
/// that belong to the block itself (excluding nested block subtrees, so a
/// parent/child pair never double-counts the child's text, while parent
/// text after the child is kept). Each segment carries the raw UTF-16
/// offset of its start within the full block text, so hit offsets still
/// land correctly in the rendered block (which includes nested text).
struct BlockSpan {
    index: usize,
    full: (usize, usize),
    segments: Vec<(usize, usize, usize)>,
}

fn find_tag_end_quoted(html: &str, lt: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut quote: Option<u8> = None;
    let mut i = lt + 1;
    while i < bytes.len() {
        match quote {
            Some(q) if bytes[i] == q => quote = None,
            Some(_) => {}
            None if bytes[i] == b'"' || bytes[i] == b'\'' => quote = Some(bytes[i]),
            None if bytes[i] == b'>' => return Some(i + 1),
            None => {}
        }
        i += 1;
    }
    None
}

fn extract_block_spans(html: &str) -> Vec<BlockSpan> {
    struct Frame {
        tag: String,
        block_pos: Option<usize>,
        seg_start: Option<usize>,
        content_start: usize,
    }
    const VOID_TAGS: &[&str] = &[
        "br", "img", "hr", "input", "meta", "link", "source", "wbr", "col", "area", "base",
        "embed", "track",
    ];
    let mut spans: Vec<BlockSpan> = Vec::new();
    let mut stack: Vec<Frame> = Vec::new();
    let mut cursor = 0usize;
    let innermost_block = |stack: &[Frame]| stack.iter().rposition(|f| f.block_pos.is_some());
    while let Some(rel) = html[cursor..].find('<') {
        let lt = cursor + rel;
        let Some(tag_end) = find_tag_end_quoted(html, lt) else {
            break;
        };
        let inner = html[lt + 1..tag_end - 1].trim();
        let is_closing = inner.starts_with('/');
        let name_part = inner.trim_start_matches('/');
        let tag = name_part
            .split(|c: char| c.is_ascii_whitespace() || c == '/')
            .next()
            .unwrap_or("")
            .to_ascii_lowercase();
        if tag.is_empty() || tag.starts_with('!') || tag.starts_with('?') {
            cursor = tag_end;
            continue;
        }
        if is_closing {
            if let Some(pos) = stack.iter().rposition(|f| f.tag == tag) {
                // Close frames up to and including the match.
                while stack.len() > pos {
                    let frame = stack.pop().unwrap();
                    if let Some(block_pos) = frame.block_pos {
                        if let Some(seg_start) = frame.seg_start {
                            if seg_start < lt {
                                spans[block_pos].segments.push((seg_start, lt, 0));
                            }
                        }
                        spans[block_pos].full = (frame.content_start, lt);
                    }
                }
                // Resume the parent block's own segment after a nested
                // block child (only when it was paused; inline closes keep
                // the running segment).
                if let Some(parent) = innermost_block(&stack) {
                    if stack[parent].seg_start.is_none() {
                        stack[parent].seg_start = Some(tag_end);
                    }
                }
            }
            cursor = tag_end;
            continue;
        }
        let block_index = extract_data_ov_block(inner);
        if let Some(index) = block_index {
            // Pause the parent block segment at the nested block start.
            if let Some(parent) = innermost_block(&stack) {
                if let Some(seg_start) = stack[parent].seg_start.take() {
                    if seg_start < lt {
                        let parent_pos = stack[parent].block_pos.unwrap();
                        spans[parent_pos].segments.push((seg_start, lt, 0));
                    }
                }
            }
            spans.push(BlockSpan {
                index,
                full: (tag_end, html.len()),
                segments: Vec::new(),
            });
            stack.push(Frame {
                tag,
                block_pos: Some(spans.len() - 1),
                seg_start: Some(tag_end),
                content_start: tag_end,
            });
        } else if !VOID_TAGS.contains(&tag.as_str()) && !inner.ends_with('/') {
            stack.push(Frame {
                tag,
                block_pos: None,
                seg_start: None,
                content_start: tag_end,
            });
        }
        cursor = tag_end;
    }
    while let Some(frame) = stack.pop() {
        if let Some(block_pos) = frame.block_pos {
            if let Some(seg_start) = frame.seg_start {
                if seg_start < html.len() {
                    spans[block_pos].segments.push((seg_start, html.len(), 0));
                }
            }
            spans[block_pos].full = (frame.content_start, html.len());
        }
    }
    // Fill each segment's raw UTF-16 base within the full block text.
    for span in &mut spans {
        let mut base = 0usize;
        let mut prev_end: Option<usize> = Some(span.full.0);
        for seg in &mut span.segments {
            if let Some(prev) = prev_end {
                base += strip_html_to_raw_utf16_text(&html[prev..seg.0])
                    .encode_utf16()
                    .count();
            }
            seg.2 = base;
            base += strip_html_to_raw_utf16_text(&html[seg.0..seg.1])
                .encode_utf16()
                .count();
            prev_end = Some(seg.1);
        }
    }
    spans
}

fn extract_data_ov_block(tag_inner: &str) -> Option<usize> {
    let needle = "data-ov-block=\"";
    let start = tag_inner.find(needle)? + needle.len();
    let end = tag_inner[start..].find('"')? + start;
    tag_inner[start..end].parse::<usize>().ok()
}

/// Normalized own-text of one block plus its norm-byte -> raw-UTF16 map
/// (raw offsets include nested block text, matching rendered landing).
fn block_own_text_and_map(html: &str, span: &BlockSpan) -> (String, Vec<usize>) {
    let mut norm = String::new();
    let mut map: Vec<usize> = Vec::new();
    for (seg_start, seg_end, base) in &span.segments {
        let (seg_norm, seg_map, _) = strip_html_to_plain_and_raw_u16(&html[*seg_start..*seg_end]);
        if seg_norm.is_empty() {
            continue;
        }
        if !norm.is_empty() {
            norm.push(' ');
            map.push(*base);
        }
        norm.push_str(&seg_norm);
        // seg_map has one entry per norm byte plus a trailing total.
        for entry in &seg_map[..seg_norm.len()] {
            map.push(base + entry);
        }
    }
    let total = span
        .segments
        .last()
        .map(|(s, e, base)| {
            base + strip_html_to_raw_utf16_text(&html[*s..*e])
                .encode_utf16()
                .count()
        })
        .unwrap_or(0);
    map.push(total);
    (norm, map)
}

/// Extracts `(block_index, normalized_plain_text)` pairs from sanitized chapter HTML
/// containing `data-ov-block="{n}"` attributes, omitting ruby reading `<rt>/<rp>`
/// text, hidden subtrees, and nested-block text (counted in the child only).
pub fn extract_block_texts(sanitized_html: &str) -> Vec<(usize, String)> {
    let spans = extract_block_spans(sanitized_html);
    let mut blocks = Vec::new();
    for span in &spans {
        let (text, _) = block_own_text_and_map(sanitized_html, span);
        if !text.is_empty() {
            blocks.push((span.index, text));
        }
    }
    if blocks.is_empty() {
        let fallback = strip_html_to_plain_text(sanitized_html);
        if !fallback.is_empty() {
            blocks.push((0, fallback));
        }
    }
    blocks
}

/// Extracts `(block_index, raw_utf16_text)` pairs without whitespace collapsing,
/// excluding `<rt>/<rp>/<annotation>/<script>/<style>` and hidden subtrees.
/// The full block content (including nested blocks) is returned, matching
/// the rendered block's character-offset口径.
pub fn extract_raw_block_texts(sanitized_html: &str) -> Vec<(usize, String)> {
    let spans = extract_block_spans(sanitized_html);
    let mut blocks = Vec::new();
    for span in &spans {
        let text = strip_html_to_raw_utf16_text(&sanitized_html[span.full.0..span.full.1]);
        if !text.is_empty() {
            blocks.push((span.index, text));
        }
    }
    if blocks.is_empty() {
        let fallback = strip_html_to_raw_utf16_text(sanitized_html);
        if !fallback.is_empty() {
            blocks.push((0, fallback));
        }
    }
    blocks
}

pub fn extract_chapter_plain_text(sanitized_html: &str) -> String {
    let blocks = extract_block_texts(sanitized_html);
    blocks
        .into_iter()
        .map(|(_, text)| text)
        .collect::<Vec<_>>()
        .join("\n")
}

type ChapterBlocks = Arc<Vec<(usize, String)>>;

struct CachedChapterBlocks {
    byte_size: usize,
    blocks: ChapterBlocks,
}

struct ChapterBlockCacheInner {
    max_items: usize,
    max_bytes: usize,
    total_bytes: usize,
    order: VecDeque<usize>,
    map: HashMap<usize, CachedChapterBlocks>,
}

impl ChapterBlockCacheInner {
    fn new(max_items: usize, max_bytes: usize) -> Self {
        Self {
            max_items: max_items.max(1),
            max_bytes,
            total_bytes: 0,
            order: VecDeque::new(),
            map: HashMap::new(),
        }
    }

    fn blocks_size(blocks: &[(usize, String)]) -> usize {
        blocks
            .iter()
            .map(|(_, text)| text.len() + std::mem::size_of::<(usize, String)>())
            .sum()
    }

    fn get(&mut self, spine_index: usize) -> Option<ChapterBlocks> {
        let hit = self.map.get(&spine_index).map(|c| Arc::clone(&c.blocks))?;
        self.order.retain(|&idx| idx != spine_index);
        self.order.push_back(spine_index);
        Some(hit)
    }

    fn insert(&mut self, spine_index: usize, blocks: ChapterBlocks) {
        let size = Self::blocks_size(&blocks);
        if size > self.max_bytes {
            return;
        }
        if let Some(old) = self.map.remove(&spine_index) {
            self.total_bytes = self.total_bytes.saturating_sub(old.byte_size);
            self.order.retain(|&idx| idx != spine_index);
        }
        while self.order.len() >= self.max_items || self.total_bytes + size > self.max_bytes {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(ev) = self.map.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(ev.byte_size);
            }
        }
        self.total_bytes += size;
        self.order.push_back(spine_index);
        self.map.insert(
            spine_index,
            CachedChapterBlocks {
                byte_size: size,
                blocks,
            },
        );
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

pub struct ChapterBlockCache {
    inner: Mutex<ChapterBlockCacheInner>,
}

impl Default for ChapterBlockCache {
    fn default() -> Self {
        Self::new()
    }
}

impl ChapterBlockCache {
    pub fn new() -> Self {
        Self::with_limits(CHAPTER_BLOCK_CACHE_MAX_ITEMS, CHAPTER_BLOCK_CACHE_MAX_BYTES)
    }

    pub fn with_limits(max_items: usize, max_bytes: usize) -> Self {
        Self {
            inner: Mutex::new(ChapterBlockCacheInner::new(max_items, max_bytes)),
        }
    }

    pub fn get(&self, spine_index: usize) -> Option<Arc<Vec<(usize, String)>>> {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(spine_index)
    }

    pub fn insert(&self, spine_index: usize, blocks: Arc<Vec<(usize, String)>>) {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(spine_index, blocks);
    }

    pub fn len(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .map
            .len()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn total_bytes(&self) -> usize {
        self.inner
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .total_bytes
    }

    pub fn clear(&self) {
        self.inner.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct EpubSearchOptions {
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub use_regex: bool,
    pub max_hits: Option<usize>,
    pub spine_index: Option<usize>,
    /// Progressive search window (EPUB-07): only spine items in
    /// `[spine_start, spine_end)` are scanned; `None` means unbounded.
    /// `spine_index` (single chapter) takes precedence when set.
    pub spine_start: Option<usize>,
    pub spine_end: Option<usize>,
}

pub fn search_epub_book(
    archive: &EpubArchive,
    package: &EpubPackage,
    query: &str,
    case_sensitive: bool,
    max_hits: Option<usize>,
    cancel: &CancelToken,
) -> Result<EpubSearchResponse, AppError> {
    search_epub_book_cached(
        archive,
        package,
        None,
        query,
        case_sensitive,
        max_hits,
        cancel,
    )
}

pub fn search_epub_book_cached(
    archive: &EpubArchive,
    package: &EpubPackage,
    block_cache: Option<&ChapterBlockCache>,
    query: &str,
    case_sensitive: bool,
    max_hits: Option<usize>,
    cancel: &CancelToken,
) -> Result<EpubSearchResponse, AppError> {
    search_epub_book_with_options(
        archive,
        package,
        block_cache,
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

pub fn search_epub_book_with_options(
    archive: &EpubArchive,
    package: &EpubPackage,
    block_cache: Option<&ChapterBlockCache>,
    query: &str,
    opts: EpubSearchOptions,
    cancel: &CancelToken,
) -> Result<EpubSearchResponse, AppError> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return Ok(EpubSearchResponse {
            hits: Vec::new(),
            truncated: false,
            total_hits: 0,
            scanned_chapters: 0,
            cancelled: false,
            regex_invalid: false,
        });
    }

    let compiled_regex: Option<Regex> = if opts.use_regex {
        match RegexBuilder::new(trimmed)
            .case_insensitive(!opts.case_sensitive)
            .size_limit(2 * 1024 * 1024)
            .build()
        {
            Ok(re) => Some(re),
            Err(_) => {
                return Ok(EpubSearchResponse {
                    hits: Vec::new(),
                    truncated: false,
                    total_hits: 0,
                    scanned_chapters: 0,
                    cancelled: false,
                    regex_invalid: true,
                });
            }
        }
    } else {
        None
    };

    let cap = opts
        .max_hits
        .unwrap_or(DEFAULT_MAX_HITS)
        .clamp(1, HARD_MAX_HITS);
    let mut hits: Vec<EpubSearchHit> = Vec::new();
    let mut total_hits = 0usize;
    let mut scanned_chapters = 0usize;
    let mut cancelled = false;

    // Pending hit before CFI assignment (batched per chapter below).
    struct PendingHit {
        block_index: usize,
        occurrence_in_block: usize,
        char_offset: usize,
        snippet: String,
        match_text: String,
    }

    for (spine_index, spine_item) in package.spine.iter().enumerate() {
        if let Some(target_spine) = opts.spine_index {
            if spine_index != target_spine {
                continue;
            }
        } else if spine_index < opts.spine_start.unwrap_or(0)
            || spine_index >= opts.spine_end.unwrap_or(usize::MAX)
        {
            continue;
        }
        if cancel.is_cancelled() {
            cancelled = true;
            break;
        }
        if crate::session::is_image_spine_media_type(&spine_item.media_type) {
            continue;
        }
        scanned_chapters += 1;

        let cached_blocks = block_cache.and_then(|cache| cache.get(spine_index));
        let mut chapter_raw_text: Option<String> = None;
        let mut chapter_sanitized: Option<String> = None;

        let blocks: Arc<Vec<(usize, String)>> = match cached_blocks {
            Some(hit) => hit,
            None => {
                let raw_bytes = match archive.read_entry_arc(&spine_item.href) {
                    Ok(bytes) => bytes,
                    Err(err) if is_blocked_source_error(&err) => return Err(err),
                    Err(_) => continue,
                };
                let raw_text = decode_text_bytes(&raw_bytes);
                let sanitized = sanitize_chapter_html(&raw_text, &spine_item.href);
                let extracted = Arc::new(extract_block_texts(&sanitized));
                if let Some(cache) = block_cache {
                    cache.insert(spine_index, Arc::clone(&extracted));
                }
                chapter_raw_text = Some(raw_text);
                chapter_sanitized = Some(sanitized);
                extracted
            }
        };

        let chapter_title = package
            .toc
            .iter()
            .find(|t| t.spine_index == spine_index)
            .map(|t| t.title.clone())
            .unwrap_or_else(|| spine_item.id.clone());

        // First pass: count every match (for an exact total/truncated) and
        // collect the ones that fit under the cap.
        let mut pending: Vec<PendingHit> = Vec::new();
        let mut chapter_maps: Option<HashMap<usize, Vec<usize>>> = None;
        let load_maps = |chapter_raw_text: &mut Option<String>,
                         chapter_sanitized: &mut Option<String>|
         -> HashMap<usize, Vec<usize>> {
            if chapter_raw_text.is_none() {
                if let Ok(raw_bytes) = archive.read_entry_arc(&spine_item.href) {
                    let raw_text = decode_text_bytes(&raw_bytes);
                    *chapter_sanitized = Some(sanitize_chapter_html(&raw_text, &spine_item.href));
                    *chapter_raw_text = Some(raw_text);
                }
            }
            let mut maps = HashMap::new();
            if let Some(san) = chapter_sanitized.as_deref() {
                for span in extract_block_spans(san) {
                    let (norm, map) = block_own_text_and_map(san, &span);
                    if blocks
                        .iter()
                        .any(|(idx, text)| *idx == span.index && *text == norm)
                    {
                        maps.insert(span.index, map);
                    }
                }
            }
            maps
        };

        for (block_index, block_text) in blocks.iter() {
            if cancel.is_cancelled() {
                cancelled = true;
                break;
            }
            let matches = if let Some(re) = compiled_regex.as_ref() {
                find_regex_matches_in_text(block_text, re, opts.whole_word)
            } else {
                find_matches_in_text_opts(block_text, trimmed, opts.case_sensitive, opts.whole_word)
            };
            if matches.is_empty() {
                continue;
            }
            total_hits += matches.len();
            if hits.len() + pending.len() >= cap {
                continue;
            }
            if chapter_maps.is_none() {
                chapter_maps = Some(load_maps(&mut chapter_raw_text, &mut chapter_sanitized));
            }
            let u16_map = chapter_maps.as_ref().and_then(|maps| maps.get(block_index));
            for (occ_idx, (byte_start, byte_end)) in matches.into_iter().enumerate() {
                if hits.len() + pending.len() >= cap {
                    break;
                }
                let char_offset = u16_map
                    .and_then(|m| m.get(byte_start).copied())
                    .unwrap_or_else(|| block_text[..byte_start].encode_utf16().count());
                pending.push(PendingHit {
                    block_index: *block_index,
                    occurrence_in_block: occ_idx,
                    char_offset,
                    snippet: build_context_snippet(
                        block_text,
                        byte_start,
                        end_byte_clamped(byte_end, block_text.len()),
                        44,
                    ),
                    match_text: block_text[byte_start..byte_end].to_string(),
                });
            }
        }

        // Cross-block phrases: a plain query containing whitespace may span
        // adjacent blocks ("end of chapter" + "start of next"). Search the
        // joined chapter text and keep only boundary-spanning matches.
        if !cancelled && compiled_regex.is_none() && trimmed.contains(char::is_whitespace) {
            let mut joined = String::new();
            let mut starts: Vec<(usize, usize, usize)> = Vec::new(); // (byte_start, block_index, block_byte_len)
            for (block_index, block_text) in blocks.iter() {
                if !joined.is_empty() {
                    joined.push(' ');
                }
                starts.push((joined.len(), *block_index, block_text.len()));
                joined.push_str(block_text);
            }
            let cross =
                find_matches_in_text_opts(&joined, trimmed, opts.case_sensitive, opts.whole_word);
            for (byte_start, byte_end) in cross {
                let Some(&(block_start, block_index, block_len)) = starts
                    .iter()
                    .rev()
                    .find(|(start, _, len)| byte_start >= *start && byte_start < start + len)
                else {
                    continue;
                };
                if byte_end <= block_start + block_len {
                    continue; // within one block: already counted
                }
                total_hits += 1;
                if hits.len() + pending.len() >= cap {
                    continue;
                }
                if chapter_maps.is_none() {
                    chapter_maps = Some(load_maps(&mut chapter_raw_text, &mut chapter_sanitized));
                }
                let in_block = byte_start - block_start;
                let char_offset = chapter_maps
                    .as_ref()
                    .and_then(|maps| maps.get(&block_index))
                    .and_then(|m| m.get(in_block).copied())
                    .unwrap_or_else(|| {
                        blocks
                            .iter()
                            .find(|(idx, _)| *idx == block_index)
                            .map(|(_, text)| text[..in_block].encode_utf16().count())
                            .unwrap_or(0)
                    });
                let occurrence_in_block = pending
                    .iter()
                    .filter(|h| h.block_index == block_index)
                    .count();
                pending.push(PendingHit {
                    block_index,
                    occurrence_in_block,
                    char_offset,
                    snippet: build_context_snippet(&joined, byte_start, byte_end, 44),
                    match_text: joined[byte_start..byte_end].to_string(),
                });
            }
            pending.sort_by_key(|h| (h.block_index, h.char_offset));
        }

        if !pending.is_empty() {
            // One raw-XHTML parse for all CFIs in this chapter.
            if chapter_raw_text.is_none() {
                if let Ok(raw_bytes) = archive.read_entry_arc(&spine_item.href) {
                    chapter_raw_text = Some(decode_text_bytes(&raw_bytes));
                }
            }
            let targets: Vec<(usize, usize)> = pending
                .iter()
                .map(|h| (h.block_index, h.char_offset))
                .collect();
            let cfis = chapter_raw_text
                .as_deref()
                .map(|raw| {
                    format_standard_cfis_for_block_offsets(
                        raw,
                        spine_index,
                        &spine_item.id,
                        &targets,
                    )
                })
                .unwrap_or_else(|| vec![None; targets.len()]);
            for (hit, cfi) in pending.into_iter().zip(cfis) {
                hits.push(EpubSearchHit {
                    spine_index,
                    chapter_title: chapter_title.clone(),
                    block_index: hit.block_index,
                    occurrence_in_block: hit.occurrence_in_block,
                    char_offset: hit.char_offset,
                    snippet: hit.snippet,
                    match_text: hit.match_text,
                    cfi: cfi.unwrap_or_else(|| {
                        format_epub_cfi_offset(spine_index, hit.block_index, Some(hit.char_offset))
                    }),
                });
            }
        }
        if cancelled {
            break;
        }
    }

    Ok(EpubSearchResponse {
        truncated: total_hits > hits.len(),
        total_hits,
        hits,
        scanned_chapters,
        cancelled,
        regex_invalid: false,
    })
}

pub(crate) fn is_blocked_source_error(err: &AppError) -> bool {
    matches!(
        err.params.get("reason").and_then(|v| v.as_str()),
        Some("source_changed" | "missing" | "sharing_violation" | "access_denied")
    )
}

fn find_regex_matches_in_text(text: &str, re: &Regex, whole_word: bool) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    for m in re.find_iter(text) {
        let start = m.start();
        let end = m.end();
        if start == end {
            continue;
        }
        if whole_word {
            let matched = &text[start..end];
            if !passes_word_boundary(text, matched, start, end) {
                continue;
            }
        }
        out.push((start, end));
    }
    out
}

#[inline]
fn end_byte_clamped(end: usize, len: usize) -> usize {
    end.min(len)
}

#[cfg(test)]
fn find_matches_in_text(text: &str, query: &str, case_sensitive: bool) -> Vec<(usize, usize)> {
    find_matches_in_text_opts(text, query, case_sensitive, false)
}

fn is_cjk_script_char(ch: char) -> bool {
    let cp = ch as u32;
    matches!(
        cp,
        0x3040..=0x309F // Hiragana
            | 0x30A0..=0x30FF // Katakana
            | 0x3100..=0x312F // Bopomofo
            | 0x3130..=0x318F // Hangul Compatibility Jamo
            | 0x31F0..=0x31FF // Katakana Phonetic Extensions
            | 0x3400..=0x4DBF // CJK Unified Ideographs Extension A
            | 0x4E00..=0x9FFF // CJK Unified Ideographs
            | 0x1100..=0x11FF // Hangul Jamo
            | 0xAC00..=0xD7AF // Hangul Syllables
            | 0xF900..=0xFAFF // CJK Compatibility Ideographs
            | 0xFF65..=0xFF9F // Halfwidth Katakana
            | 0x20000..=0x2FA1F // CJK Extensions B..F & Compatibility Supplement
    )
}

fn is_cjk_join_char(ch: char) -> bool {
    let cp = ch as u32;
    is_cjk_script_char(ch) || matches!(cp, 0x3001..=0x303F | 0xFF01..=0xFF60)
}

fn is_word_char(ch: char) -> bool {
    (ch.is_alphanumeric() || ch == '_') && !is_cjk_script_char(ch)
}

/// Case-insensitive search folding (EPUB-07), mirrored exactly by the
/// frontend highlighter (`epubSearchHighlight.ts`) so occurrence indices
/// agree: fullwidth ASCII, hiragana/katakana equivalence, halfwidth
/// katakana (including ﾞ/ﾟ voicing), and Latin diacritic stripping
/// (precomposed and combining forms). Case-sensitive and regex search do
/// not fold. Folding may expand (ß→ss) or drop (combining marks) chars.
fn fold_diacritic_char(ch: char) -> Option<&'static str> {
    Some(match ch {
        'à'..='å'
        | 'ā'
        | 'ă'
        | 'ą'
        | 'ǎ'
        | 'ȁ'
        | 'ȃ'
        | 'ạ'
        | 'ả'
        | 'ấ'
        | 'ầ'
        | 'ẩ'
        | 'ẫ'
        | 'ậ'
        | 'ắ'
        | 'ằ'
        | 'ẳ'
        | 'ẵ'
        | 'ặ' => "a",
        'æ' => "ae",
        'ç' | 'ć' | 'ĉ' | 'ċ' | 'č' => "c",
        'ď' | 'đ' | 'ð' => "d",
        'è'..='ë'
        | 'ē'
        | 'ĕ'
        | 'ė'
        | 'ę'
        | 'ě'
        | 'ȅ'
        | 'ȇ'
        | 'ẹ'
        | 'ẻ'
        | 'ẽ'
        | 'ế'
        | 'ề'
        | 'ể'
        | 'ễ'
        | 'ệ' => "e",
        'ĝ' | 'ğ' | 'ġ' | 'ģ' => "g",
        'ĥ' | 'ħ' => "h",
        'ì'..='ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' | 'ị' | 'ỉ' => "i",
        'ĵ' => "j",
        'ķ' => "k",
        'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => "l",
        'ñ' | 'ń' | 'ņ' | 'ň' | 'ŋ' => "n",
        'ò'..='ö'
        | 'ø'
        | 'ō'
        | 'ŏ'
        | 'ő'
        | 'ǒ'
        | 'ȍ'
        | 'ȏ'
        | 'ọ'
        | 'ỏ'
        | 'ố'
        | 'ồ'
        | 'ổ'
        | 'ỗ'
        | 'ộ'
        | 'ớ'
        | 'ờ'
        | 'ở'
        | 'ỡ'
        | 'ợ'
        | 'ơ' => "o",
        'œ' => "oe",
        'ŕ' | 'ŗ' | 'ř' | 'ȑ' | 'ȓ' => "r",
        'ś' | 'ŝ' | 'ş' | 'š' | 'ș' => "s",
        'ß' => "ss",
        'ţ' | 'ť' | 'ŧ' | 'ț' => "t",
        'þ' => "th",
        'ù'..='ü'
        | 'ũ'
        | 'ū'
        | 'ŭ'
        | 'ů'
        | 'ű'
        | 'ų'
        | 'ǔ'
        | 'ȕ'
        | 'ȗ'
        | 'ụ'
        | 'ủ'
        | 'ứ'
        | 'ừ'
        | 'ử'
        | 'ữ'
        | 'ự'
        | 'ư' => "u",
        'ŵ' => "w",
        'ý' | 'ÿ' | 'ŷ' | 'ỳ' | 'ỵ' | 'ỷ' | 'ỹ' => "y",
        'ź' | 'ż' | 'ž' => "z",
        _ => return None,
    })
}

const HALFWIDTH_KANA: &str =
    "をぁぃぅぇぉゃゅょっーあいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわん";

fn voiced_kana(ch: char, handakuten: bool) -> Option<char> {
    Some(match (ch, handakuten) {
        ('う', false) => 'ゔ',
        ('か', false) => 'が',
        ('き', false) => 'ぎ',
        ('く', false) => 'ぐ',
        ('け', false) => 'げ',
        ('こ', false) => 'ご',
        ('さ', false) => 'ざ',
        ('し', false) => 'じ',
        ('す', false) => 'ず',
        ('せ', false) => 'ぜ',
        ('そ', false) => 'ぞ',
        ('た', false) => 'だ',
        ('ち', false) => 'ぢ',
        ('つ', false) => 'づ',
        ('て', false) => 'で',
        ('と', false) => 'ど',
        ('は', false) => 'ば',
        ('ひ', false) => 'び',
        ('ふ', false) => 'ぶ',
        ('へ', false) => 'べ',
        ('ほ', false) => 'ぼ',
        ('は', true) => 'ぱ',
        ('ひ', true) => 'ぴ',
        ('ふ', true) => 'ぷ',
        ('へ', true) => 'ぺ',
        ('ほ', true) => 'ぽ',
        _ => return None,
    })
}

/// Append the folded form of one already-lowercased char to `out`.
/// Returns false when the char is dropped (combining mark / voicing mark
/// consumed by the previous char, which is mutated in place).
fn fold_search_char(ch: char, out: &mut Vec<char>) -> bool {
    let cp = ch as u32;
    match cp {
        0xFF01..=0xFF5E => {
            out.push(char::from_u32(cp - 0xFEE0).unwrap_or(ch));
        }
        0x3000 => out.push(' '),
        // Halfwidth katakana U+FF66..=U+FF9D -> hiragana table.
        0xFF66..=0xFF9D => {
            let idx = (cp - 0xFF66) as usize;
            out.push(HALFWIDTH_KANA.chars().nth(idx).unwrap_or(ch));
        }
        // Halfwidth / combining voicing marks combine with the previous kana.
        0xFF9E | 0xFF9F | 0x3099 | 0x309A => {
            let handakuten = matches!(cp, 0xFF9F | 0x309A);
            if let Some(last) = out.last_mut() {
                if let Some(voiced) = voiced_kana(*last, handakuten) {
                    *last = voiced;
                    return false;
                }
            }
            out.push(if handakuten { '゜' } else { '゛' });
        }
        // Katakana -> hiragana (ァ..ヶ), long-vowel mark kept.
        0x30A1..=0x30F6 => {
            out.push(char::from_u32(cp - 0x60).unwrap_or(ch));
        }
        0x30F7..=0x30FA => {
            // ヷヸヹヺ -> わゐゑを
            out.push(match cp {
                0x30F7 => 'わ',
                0x30F8 => 'ゐ',
                0x30F9 => 'ゑ',
                _ => 'を',
            });
        }
        // Combining diacritical marks are dropped (decomposed form).
        0x0300..=0x036F => return false,
        _ => {
            if let Some(base) = fold_diacritic_char(ch) {
                out.extend(base.chars());
            } else {
                out.push(ch);
            }
        }
    }
    true
}

/// Fold a whole string for case-insensitive search.
fn fold_search_str(s: &str) -> String {
    let mut out: Vec<char> = Vec::with_capacity(s.len());
    for ch in s.chars() {
        for lc in ch.to_lowercase() {
            fold_search_char(lc, &mut out);
        }
    }
    out.into_iter().collect()
}

fn passes_word_boundary(text: &str, query: &str, byte_start: usize, byte_end: usize) -> bool {
    let check_left = query.chars().next().is_some_and(is_word_char);
    let check_right = query.chars().next_back().is_some_and(is_word_char);
    if check_left {
        if let Some(prev) = text[..byte_start].chars().next_back() {
            if is_word_char(prev) {
                return false;
            }
        }
    }
    if check_right {
        if let Some(next) = text[byte_end..].chars().next() {
            if is_word_char(next) {
                return false;
            }
        }
    }
    true
}

fn find_matches_in_text_opts(
    text: &str,
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    if case_sensitive {
        let finder = memmem::Finder::new(query.as_bytes());
        let mut cursor = 0usize;
        while cursor <= text.len() {
            let Some(rel) = finder.find(&text.as_bytes()[cursor..]) else {
                break;
            };
            let start = cursor + rel;
            let end = start + query.len();
            if !whole_word || passes_word_boundary(text, query, start, end) {
                out.push((start, end));
            }
            cursor = end.max(cursor + 1);
        }
        return out;
    }

    // Folded (case/kana/diacritic/fullwidth) match, mapping folded byte
    // offsets back to original bytes. A folded char mutated by a following
    // voicing mark keeps the first char's origin; the match end resolves
    // through the next folded char's origin, so it covers the mark too.
    let mut folded_chars: Vec<char> = Vec::with_capacity(text.len());
    let mut folded_origins: Vec<usize> = Vec::with_capacity(text.len());
    for (orig_byte, ch) in text.char_indices() {
        for lc in ch.to_lowercase() {
            let before = folded_chars.len();
            if fold_search_char(lc, &mut folded_chars) {
                for _ in before..folded_chars.len() {
                    folded_origins.push(orig_byte);
                }
            }
        }
    }
    let mut lower_buf = String::with_capacity(text.len());
    let mut byte_map: Vec<usize> = Vec::with_capacity(text.len() + 1);
    for (ch, origin) in folded_chars.iter().zip(&folded_origins) {
        lower_buf.push(*ch);
        for _ in 0..ch.len_utf8() {
            byte_map.push(*origin);
        }
    }
    byte_map.push(text.len());

    let query_lower = fold_search_str(query);
    if query_lower.is_empty() {
        return out;
    }
    let finder = memmem::Finder::new(query_lower.as_bytes());
    let mut cursor = 0usize;
    while cursor <= lower_buf.len() {
        let Some(rel) = finder.find(&lower_buf.as_bytes()[cursor..]) else {
            break;
        };
        let l_start = cursor + rel;
        let l_end = l_start + query_lower.len();
        if l_start < byte_map.len() && l_end < byte_map.len() {
            let orig_start = byte_map[l_start];
            let orig_end = byte_map[l_end];
            if orig_start < orig_end
                && text.is_char_boundary(orig_start)
                && text.is_char_boundary(orig_end)
                && (!whole_word || passes_word_boundary(text, &query_lower, orig_start, orig_end))
            {
                out.push((orig_start, orig_end));
            }
        }
        cursor = l_end.max(cursor + 1);
    }
    out
}

pub fn build_context_snippet(
    text: &str,
    match_start: usize,
    match_end: usize,
    radius_chars: usize,
) -> String {
    let prefix_chars: Vec<(usize, char)> = text[..match_start].char_indices().collect();
    let snippet_start = if prefix_chars.len() > radius_chars {
        prefix_chars[prefix_chars.len() - radius_chars].0
    } else {
        0
    };
    let suffix_end = text[match_end..]
        .char_indices()
        .nth(radius_chars)
        .map(|(idx, _)| match_end + idx)
        .unwrap_or(text.len());

    let mut out = String::new();
    if snippet_start > 0 {
        out.push('…');
    }
    out.push_str(text[snippet_start..suffix_end].trim());
    if suffix_end < text.len() {
        out.push('…');
    }
    out
}

/// Whether an opening tag hides its subtree from readers/search:
/// `hidden` attribute, `aria-hidden="true"`, or inline
/// `display:none` / `visibility:hidden`.
pub(crate) fn tag_hides_subtree(lower_tag_inner: &str) -> bool {
    let compact: String = lower_tag_inner
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    if compact.contains("display:none") || compact.contains("visibility:hidden") {
        return true;
    }
    if compact.contains("aria-hidden=\"true\"") || compact.contains("aria-hidden='true'") {
        return true;
    }
    // Bare `hidden` attribute (not `hidden-foo`, not a value like `class="hidden"`).
    lower_tag_inner
        .split_ascii_whitespace()
        .any(|tok| tok == "hidden" || tok.starts_with("hidden=") || tok.starts_with("hidden/"))
}

/// Image alternative text for search indexing (EPUB-07): `alt` when
/// non-empty, else `title`, entity-decoded and length-capped so a forged
/// attribute cannot flood the index.
fn extract_img_alt_text(tag_inner: &str) -> Option<String> {
    fn attr_value(tag_inner: &str, name: &str) -> Option<String> {
        let bytes = tag_inner.as_bytes();
        let name_bytes = name.as_bytes();
        let mut i = 0usize;
        while i < bytes.len() {
            // Skip leading whitespace and self-close slashes.
            while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let name_start = i;
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && bytes[i] != b'='
                && bytes[i] != b'/'
                && bytes[i] != b'>'
            {
                i += 1;
            }
            let attr_name = &tag_inner[name_start..i];
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i >= bytes.len() || bytes[i] != b'=' {
                continue;
            }
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            let raw = if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let q = bytes[i];
                i += 1;
                let val_start = i;
                while i < bytes.len() && bytes[i] != q {
                    i += 1;
                }
                let slice = &tag_inner[val_start..i];
                if i < bytes.len() {
                    i += 1;
                }
                slice
            } else {
                let val_start = i;
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && bytes[i] != b'/'
                    && bytes[i] != b'>'
                {
                    i += 1;
                }
                &tag_inner[val_start..i]
            };
            if attr_name.eq_ignore_ascii_case(std::str::from_utf8(name_bytes).unwrap_or(name)) {
                return Some(decode_attr_entities(raw));
            }
        }
        None
    }
    fn decode_attr_entities(raw: &str) -> String {
        let mut out = String::with_capacity(raw.len());
        let mut rest = raw;
        while let Some(amp) = rest.find('&') {
            out.push_str(&rest[..amp]);
            let tail = &rest[amp + 1..];
            let semi = tail.find(';').filter(|&s| s <= 10);
            match semi.and_then(|s| decode_html_entity(&tail[..s]).map(|c| (c, s))) {
                Some((decoded, s)) => {
                    out.push(decoded);
                    rest = &tail[s + 1..];
                }
                None => {
                    out.push('&');
                    rest = tail;
                }
            }
        }
        out.push_str(rest);
        out
    }
    let alt = attr_value(tag_inner, "alt").unwrap_or_default();
    let text = if alt.trim().is_empty() {
        attr_value(tag_inner, "title").unwrap_or_default()
    } else {
        alt
    };
    let capped: String = text.trim().chars().take(512).collect();
    if capped.is_empty() {
        None
    } else {
        Some(capped)
    }
}

/// Returns `(normalized_text, norm_byte_to_raw_utf16_offset, raw_utf16_text)` excluding
/// `<rt>/<rp>/<annotation>/<script>/<style>` and hidden subtrees. Image
/// `alt`/`title` text joins the normalized text only (mapped to the image's
/// raw position), so it is searchable without shifting rendered offsets.
pub fn strip_html_to_plain_and_raw_u16(html: &str) -> (String, Vec<usize>, String) {
    let mut raw_text = String::with_capacity(html.len() / 2 + 16);
    let mut norm_text = String::with_capacity(html.len() / 2 + 16);
    let mut norm_u16_map: Vec<usize> = Vec::with_capacity(html.len() / 2 + 16);
    let mut raw_u16_len = 0usize;
    let mut pending_space = false;
    let mut pending_hard_space = false;
    let mut pending_has_newline = false;
    let mut pending_space_raw_u16 = 0usize;
    let mut last_norm_char: Option<char> = None;

    let bytes = html.as_bytes();
    let mut i = 0usize;
    // Stack of open elements that hide their subtree (ruby annotation,
    // script/style, `hidden`, `aria-hidden="true"`, inline
    // `display:none` / `visibility:hidden`): hidden text is neither
    // searched nor counted in offsets.
    let mut skip_stack: Vec<String> = Vec::new();
    let mut skip_subtree_depth = 0usize;

    let push_char = |ch: char,
                     raw_text: &mut String,
                     norm_text: &mut String,
                     norm_u16_map: &mut Vec<usize>,
                     raw_u16_len: &mut usize,
                     pending_space: &mut bool,
                     pending_hard_space: &mut bool,
                     pending_has_newline: &mut bool,
                     pending_space_raw_u16: &mut usize,
                     last_norm_char: &mut Option<char>| {
        if ch.is_whitespace() {
            if !*pending_space {
                *pending_space = true;
                *pending_has_newline = false;
                *pending_space_raw_u16 = *raw_u16_len;
            }
            if ch == '\n' || ch == '\r' {
                *pending_has_newline = true;
            }
        } else {
            if !norm_text.is_empty() && *pending_space {
                let join_cjk = !*pending_hard_space
                    && *pending_has_newline
                    && last_norm_char.is_some_and(is_cjk_join_char)
                    && is_cjk_join_char(ch);
                if !join_cjk {
                    norm_text.push(' ');
                    norm_u16_map.push(*pending_space_raw_u16);
                }
            }
            *pending_space = false;
            *pending_hard_space = false;
            *pending_has_newline = false;
            let u16_start = *raw_u16_len;
            let utf8_len = ch.len_utf8();
            norm_text.push(ch);
            for _ in 0..utf8_len {
                norm_u16_map.push(u16_start);
            }
            *last_norm_char = Some(ch);
        }
        raw_text.push(ch);
        *raw_u16_len += ch.len_utf16();
    };

    const VOID_TAGS: &[&str] = &[
        "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
        "source", "track", "wbr",
    ];

    while i < bytes.len() {
        if bytes[i] == b'<' {
            let Some(tag_end) = find_tag_end_quoted(html, i) else {
                break;
            };
            let tag_inner = html[i + 1..tag_end - 1].trim();
            let lower_tag = tag_inner.to_ascii_lowercase();
            let tag_name = lower_tag
                .trim_start_matches('/')
                .split(|c: char| c.is_ascii_whitespace() || c == '/')
                .next()
                .unwrap_or("");
            let is_closing = lower_tag.starts_with('/');
            let is_void_or_self_closing = VOID_TAGS.contains(&tag_name) || lower_tag.ends_with('/');

            let hides_subtree = matches!(
                tag_name,
                "rt" | "rp" | "annotation" | "script" | "style" | "template"
            ) || (!is_closing && tag_hides_subtree(&lower_tag));
            let nested_same_hidden = !is_closing
                && !is_void_or_self_closing
                && skip_stack.last().is_some_and(|top| top == tag_name);
            if hides_subtree
                || nested_same_hidden
                || (is_closing && skip_stack.iter().any(|t| t == tag_name))
            {
                if is_closing {
                    if let Some(pos) = skip_stack.iter().rposition(|t| t == tag_name) {
                        skip_stack.truncate(pos);
                    }
                } else if !is_void_or_self_closing {
                    skip_stack.push(tag_name.to_string());
                }
                skip_subtree_depth = skip_stack.len();
            } else if skip_subtree_depth == 0
                && matches!(
                    tag_name,
                    "p" | "br"
                        | "div"
                        | "li"
                        | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "tr"
                        | "td"
                        | "th"
                        | "blockquote"
                        | "pre"
                )
            {
                if !pending_space {
                    pending_space = true;
                    pending_has_newline = false;
                    pending_space_raw_u16 = raw_u16_len;
                }
                if tag_name == "br" {
                    // A line break joins like a source newline (CJK text
                    // split by <br> stays searchable without a space).
                    pending_has_newline = true;
                } else {
                    pending_hard_space = true;
                }
            } else if skip_subtree_depth == 0 && tag_name == "img" && !is_closing {
                // Image alt/title joins the normalized (searchable) text
                // only; every alt char maps to the image's raw position so
                // rendered offsets and CFI landing stay exact.
                if let Some(alt) = extract_img_alt_text(tag_inner) {
                    if !pending_space {
                        pending_space = true;
                        pending_has_newline = false;
                        pending_space_raw_u16 = raw_u16_len;
                    }
                    for ch in alt.chars() {
                        if ch.is_whitespace() {
                            if !pending_space {
                                pending_space = true;
                                pending_has_newline = false;
                                pending_space_raw_u16 = raw_u16_len;
                            }
                        } else {
                            if !norm_text.is_empty() && pending_space {
                                norm_text.push(' ');
                                norm_u16_map.push(pending_space_raw_u16);
                            }
                            pending_space = false;
                            pending_has_newline = false;
                            norm_text.push(ch);
                            for _ in 0..ch.len_utf8() {
                                norm_u16_map.push(raw_u16_len);
                            }
                            last_norm_char = Some(ch);
                        }
                    }
                    if !pending_space {
                        pending_space = true;
                        pending_has_newline = false;
                        pending_space_raw_u16 = raw_u16_len;
                    }
                    pending_hard_space = true;
                }
            }
            i = tag_end;
            continue;
        }
        if skip_subtree_depth == 0 && bytes[i] == b'&' {
            let max_end = bytes.len().min(i + 12);
            let mut semi_idx = None;
            let mut k = i + 1;
            while k < max_end {
                let b = bytes[k];
                if b == b';' {
                    semi_idx = Some(k);
                    break;
                }
                // XML/HTML entities are strictly ASCII alphanumeric or `#x...`.
                if !b.is_ascii_alphanumeric() && b != b'#' {
                    break;
                }
                k += 1;
            }
            if let Some(end_idx) = semi_idx {
                let entity = &html[i + 1..end_idx];
                if let Some(decoded) = decode_html_entity(entity) {
                    push_char(
                        decoded,
                        &mut raw_text,
                        &mut norm_text,
                        &mut norm_u16_map,
                        &mut raw_u16_len,
                        &mut pending_space,
                        &mut pending_hard_space,
                        &mut pending_has_newline,
                        &mut pending_space_raw_u16,
                        &mut last_norm_char,
                    );
                    i = end_idx + 1;
                    continue;
                }
            }
        }
        let Some(ch) = html[i..].chars().next() else {
            break;
        };
        if skip_subtree_depth == 0 {
            push_char(
                ch,
                &mut raw_text,
                &mut norm_text,
                &mut norm_u16_map,
                &mut raw_u16_len,
                &mut pending_space,
                &mut pending_hard_space,
                &mut pending_has_newline,
                &mut pending_space_raw_u16,
                &mut last_norm_char,
            );
        }
        i += ch.len_utf8();
    }

    norm_u16_map.push(raw_u16_len);
    (norm_text, norm_u16_map, raw_text)
}

pub fn strip_html_to_plain_text(html: &str) -> String {
    strip_html_to_plain_and_raw_u16(html).0
}

pub fn strip_html_to_raw_utf16_text(html: &str) -> String {
    strip_html_to_plain_and_raw_u16(html).2
}

fn decode_html_entity(entity: &str) -> Option<char> {
    match entity {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" | "#39" => Some('\''),
        "nbsp" => Some(' '),
        _ if entity.starts_with("#x") || entity.starts_with("#X") => {
            u32::from_str_radix(&entity[2..], 16)
                .ok()
                .and_then(char::from_u32)
        }
        _ if entity.starts_with('#') => entity[1..].parse::<u32>().ok().and_then(char::from_u32),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_blocks_stripping_ruby_annotations_and_entities() {
        let html = r#"<h1 data-ov-block="0">Rust &amp; EPUB</h1><p data-ov-block="1"><ruby>日本語<rt>にほんご</rt></ruby> &lt;streaming&gt; search</p>"#;
        let blocks = extract_block_texts(html);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0], (0, "Rust & EPUB".to_string()));
        assert_eq!(blocks[1], (1, "日本語 <streaming> search".to_string()));
    }

    #[test]
    fn finds_case_insensitive_unicode_matches() {
        let matches =
            find_matches_in_text("Zero-Copy Streaming and zero-copy I/O", "zero-copy", false);
        assert_eq!(matches.len(), 2);
        assert_eq!(
            &"Zero-Copy Streaming and zero-copy I/O"[matches[0].0..matches[0].1],
            "Zero-Copy"
        );
    }

    #[test]
    fn search_populates_and_reuses_block_cache() {
        use crate::opf::{EpubPackage, EpubSpineItem};
        use omniview_core::ResourceHandle;
        use std::io::{Cursor, Read, Write};
        use zip::write::SimpleFileOptions;

        struct MemHandle(Vec<u8>);
        impl ResourceHandle for MemHandle {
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
            ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, omniview_core::AppError>
            {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }

        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = SimpleFileOptions::default();
            w.start_file("OEBPS/ch1.xhtml", opts).unwrap();
            w.write_all(
                b"<html><body><p>Learn <code>Rust</code> programming fast</p></body></html>",
            )
            .unwrap();
            w.finish().unwrap();
        }
        let archive = EpubArchive::open(Arc::new(MemHandle(buf))).unwrap();
        let pkg = EpubPackage {
            title: "Test".into(),
            author: "".into(),
            language: "en".into(),
            publisher: "".into(),
            description: "".into(),
            unique_identifier: "id-1".into(),
            cover_href: None,
            page_progression: "ltr".into(),
            rendition_layout: "reflowable".into(),
            rendition_spread: "auto".into(),
            rendition_orientation: "auto".into(),
            spine: vec![EpubSpineItem {
                index: 0,
                id: "ch1".into(),
                href: "OEBPS/ch1.xhtml".into(),
                media_type: "application/xhtml+xml".into(),
                linear: true,
                properties: String::new(),
                byte_len: 70,
                has_media_overlay: false,
            }],
            toc: vec![],
            landmarks: vec![],
            page_list: vec![],
            contributors: vec![],
            collections: vec![],
            access_modes: vec![],
            accessibility_features: vec![],
            accessibility_hazards: vec![],
            accessibility_summary: String::new(),
            accessibility_conformance: String::new(),
            list_of_illustrations: vec![],
            list_of_tables: vec![],
            epub_version: "3.0".into(),
            pub_date: "2026-01-01".into(),
            rights: "CC-BY".into(),
            subjects: vec!["Rust".into()],
            primary_writing_mode: None,
            font_obfuscation: HashMap::new(),
            media_overlays: Vec::new(),
            media_active_class: None,
            media_playback_active_class: None,
        };

        let cache = ChapterBlockCache::new();
        let cancel = CancelToken::new();
        let first = search_epub_book_cached(
            &archive,
            &pkg,
            Some(&cache),
            "Rust programming",
            false,
            None,
            &cancel,
        )
        .unwrap();
        assert_eq!(first.hits.len(), 1);
        assert_eq!(cache.len(), 1);

        let second =
            search_epub_book_cached(&archive, &pkg, Some(&cache), "fast", false, None, &cancel)
                .unwrap();
        assert_eq!(second.hits.len(), 1);
        assert_eq!(cache.len(), 1);

        // Whole-word check: "gram" must NOT match "programming", while "Rust" matches
        let whole_miss = search_epub_book_with_options(
            &archive,
            &pkg,
            Some(&cache),
            "gram",
            EpubSearchOptions {
                case_sensitive: false,
                whole_word: true,
                use_regex: false,
                max_hits: None,
                spine_index: Some(0),
                ..Default::default()
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(whole_miss.hits.len(), 0);

        let whole_hit = search_epub_book_with_options(
            &archive,
            &pkg,
            Some(&cache),
            "Rust",
            EpubSearchOptions {
                case_sensitive: false,
                whole_word: true,
                use_regex: false,
                max_hits: None,
                spine_index: Some(0),
                ..Default::default()
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(whole_hit.hits.len(), 1);

        let regex_hit = search_epub_book_with_options(
            &archive,
            &pkg,
            Some(&cache),
            r"rust\s+\w{4,}",
            EpubSearchOptions {
                case_sensitive: false,
                whole_word: false,
                use_regex: true,
                max_hits: None,
                spine_index: Some(0),
                ..Default::default()
            },
            &cancel,
        )
        .unwrap();
        assert!(!regex_hit.regex_invalid);
        assert_eq!(regex_hit.hits.len(), 1);
        assert_eq!(regex_hit.hits[0].match_text, "Rust programming");

        let bad_regex = search_epub_book_with_options(
            &archive,
            &pkg,
            Some(&cache),
            r"[unclosed",
            EpubSearchOptions {
                case_sensitive: false,
                whole_word: false,
                use_regex: true,
                max_hits: None,
                spine_index: Some(0),
                ..Default::default()
            },
            &cancel,
        )
        .unwrap();
        assert!(bad_regex.regex_invalid);
        assert_eq!(bad_regex.hits.len(), 0);
    }

    #[test]
    fn strip_html_handles_ampersands_and_ruby_adjacent_to_multibyte_utf8_and_skips_annotations() {
        let html = r#"<p data-ov-block="0">A & B ∈ ℝ and 2 &lt; x & y; <ruby>日本語<rt>にほんご</rt></ruby> <math><semantics><mrow><mi>x</mi><mo>+</mo><mn>1</mn></mrow><annotation encoding="application/x-tex">\frac{x}{1}</annotation></semantics></math></p>"#;
        let blocks = extract_block_texts(html);
        assert_eq!(blocks.len(), 1);
        let plain = &blocks[0].1;
        assert!(plain.contains("A & B ∈ ℝ and 2 < x & y;"));
        assert!(plain.contains("日本語"));
        assert!(!plain.contains("にほんご"));
        assert!(!plain.contains("\\frac"));
    }

    #[test]
    fn chapter_block_cache_enforces_item_and_byte_lru_bounds_and_clears() {
        let cache = ChapterBlockCache::with_limits(2, 128);
        cache.insert(0, Arc::new(vec![(0, "a".repeat(20))]));
        cache.insert(1, Arc::new(vec![(0, "b".repeat(20))]));
        assert_eq!(cache.len(), 2);
        // Touch spine 0 so spine 1 becomes LRU.
        assert!(cache.get(0).is_some());
        cache.insert(2, Arc::new(vec![(0, "c".repeat(20))]));
        assert_eq!(cache.len(), 2);
        assert!(cache.get(1).is_none());
        assert!(cache.get(0).is_some());
        assert!(cache.get(2).is_some());

        // Oversized single entry (> max_bytes) is skipped without evicting existing bounded state.
        cache.insert(3, Arc::new(vec![(0, "x".repeat(200))]));
        assert_eq!(cache.len(), 2);

        cache.clear();
        assert_eq!(cache.len(), 0);
        assert_eq!(cache.total_bytes(), 0);
    }

    #[test]
    fn joins_cjk_source_linebreaks_without_breaking_latin_or_block_boundaries() {
        let html = r#"<p data-ov-block="0">中文
词语 与 Hello
world</p><p data-ov-block="1"><td>苹果</td><td>香蕉</td></p>"#;
        let blocks = extract_block_texts(html);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].1, "中文词语 与 Hello world");
        assert_eq!(blocks[1].1, "苹果 香蕉");

        let (norm, u16_map, raw) = strip_html_to_plain_and_raw_u16("<p>中文\n词语</p>");
        assert_eq!(norm, "中文词语");
        assert_eq!(raw, "中文\n词语");
        let idx = norm.find("词语").unwrap();
        assert_eq!(u16_map[idx], 3);
    }

    #[test]
    fn whole_word_allows_cjk_and_mixed_cjk_latin_while_guarding_latin_words() {
        let m_cjk = find_matches_in_text_opts("这是测试文本", "测试", false, true);
        assert_eq!(m_cjk.len(), 1);
        let m_mix = find_matches_in_text_opts("这是Rust语言", "Rust", false, true);
        assert_eq!(m_mix.len(), 1);
        let m_latin_miss = find_matches_in_text_opts("programming", "gram", false, true);
        assert!(m_latin_miss.is_empty());
    }

    #[test]
    fn case_insensitive_folds_fullwidth_ascii() {
        let sample = "Using Ｒｕｓｔ engine";
        let matches = find_matches_in_text_opts(sample, "rust", false, false);
        assert_eq!(matches.len(), 1);
        assert_eq!(&sample[matches[0].0..matches[0].1], "Ｒｕｓｔ");
    }

    #[test]
    fn nested_blocks_dedupe_hidden_excluded_and_br_joins_cjk() {
        let html = r#"<blockquote data-ov-block="0">intro <p data-ov-block="1">needle inner</p> needle tail</blockquote><p data-ov-block="2">visible <span hidden>needle secret</span><span aria-hidden="true">needle aria</span><span style="display: none">needle styled</span> end</p><p data-ov-block="3">中文<br/>词语</p>"#;
        let blocks = extract_block_texts(html);
        assert_eq!(blocks[0], (0, "intro needle tail".to_string()));
        assert_eq!(blocks[1], (1, "needle inner".to_string()));
        assert_eq!(blocks[2], (2, "visible end".to_string()));
        assert_eq!(blocks[3], (3, "中文词语".to_string()));
        // Parent tail offset includes nested text (rendered landing口径):
        // "intro " (6) + "needle inner" (12) + " " (1) = 19.
        let spans = extract_block_spans(html);
        let (norm, map) = block_own_text_and_map(html, &spans[0]);
        let at = norm.find("needle tail").unwrap();
        assert_eq!(map[at], 19);
    }

    #[test]
    fn truncated_is_exact_with_total_and_cross_block_phrase_found() {
        use crate::opf::{EpubPackage, EpubSpineItem};
        use omniview_core::ResourceHandle;
        use std::io::{Cursor, Read, Write};
        use zip::write::SimpleFileOptions;
        struct MemHandle(Vec<u8>);
        impl ResourceHandle for MemHandle {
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
            ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, omniview_core::AppError>
            {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = SimpleFileOptions::default();
            w.start_file("OEBPS/ch1.xhtml", opts).unwrap();
            w.write_all(b"<html><body><p>alpha beta alpha</p><p>gamma alpha</p></body></html>")
                .unwrap();
            w.finish().unwrap();
        }
        let archive = EpubArchive::open(Arc::new(MemHandle(buf))).unwrap();
        let pkg = EpubPackage {
            title: "T".into(),
            author: "".into(),
            language: "en".into(),
            publisher: "".into(),
            description: "".into(),
            unique_identifier: "id".into(),
            cover_href: None,
            page_progression: "ltr".into(),
            rendition_layout: "reflowable".into(),
            rendition_spread: "auto".into(),
            rendition_orientation: "auto".into(),
            spine: vec![EpubSpineItem {
                index: 0,
                id: "ch1".into(),
                href: "OEBPS/ch1.xhtml".into(),
                media_type: "application/xhtml+xml".into(),
                linear: true,
                properties: String::new(),
                byte_len: 0,
                has_media_overlay: false,
            }],
            toc: vec![],
            landmarks: vec![],
            page_list: vec![],
            contributors: vec![],
            collections: vec![],
            access_modes: vec![],
            accessibility_features: vec![],
            accessibility_hazards: vec![],
            accessibility_summary: String::new(),
            accessibility_conformance: String::new(),
            list_of_illustrations: vec![],
            list_of_tables: vec![],
            epub_version: "3.0".into(),
            pub_date: "".into(),
            rights: "".into(),
            subjects: vec![],
            primary_writing_mode: None,
            font_obfuscation: HashMap::new(),
            media_overlays: Vec::new(),
            media_active_class: None,
            media_playback_active_class: None,
        };
        let cancel = CancelToken::new();
        // Exactly at cap: not truncated, total reported.
        let exact = search_epub_book(&archive, &pkg, "alpha", false, Some(3), &cancel).unwrap();
        assert_eq!(exact.hits.len(), 3);
        assert_eq!(exact.total_hits, 3);
        assert!(!exact.truncated);
        // Below cap: truncated with the true total.
        let capped = search_epub_book(&archive, &pkg, "alpha", false, Some(2), &cancel).unwrap();
        assert_eq!(capped.hits.len(), 2);
        assert_eq!(capped.total_hits, 3);
        assert!(capped.truncated);
        // Phrase spanning the block boundary.
        let cross = search_epub_book(&archive, &pkg, "alpha gamma", false, None, &cancel).unwrap();
        assert_eq!(cross.total_hits, 1);
        assert_eq!(cross.hits[0].block_index, 0);
        assert_eq!(cross.hits[0].match_text, "alpha gamma");
    }

    #[test]
    fn strip_handles_void_hidden_tags_nested_hidden_spans_and_leading_nested_block() {
        let (norm, _, _) = strip_html_to_plain_and_raw_u16(
            r#"<p>Before <img aria-hidden="true" src="x.png"> after</p>"#,
        );
        assert_eq!(norm, "Before after");

        let (norm_nested, _, _) = strip_html_to_plain_and_raw_u16(
            r#"<p><span hidden>secret <span>inner</span> STILL</span> visible</p>"#,
        );
        assert_eq!(norm_nested, "visible");

        let html = r#"<blockquote data-ov-block="0"><p data-ov-block="1">Quoted text</p> — Author</blockquote>"#;
        let spans = extract_block_spans(html);
        assert_eq!(spans[0].index, 0);
        assert_eq!(spans[0].segments.len(), 1);
        // "Quoted text" is 11 UTF-16 code units before " — Author".
        assert_eq!(spans[0].segments[0].2, 11);
        let (norm_bq, map_bq) = block_own_text_and_map(html, &spans[0]);
        assert_eq!(norm_bq, "— Author");
        let author_pos = norm_bq.find("Author").unwrap();
        assert_eq!(map_bq[author_pos], 14);
    }

    #[test]
    fn case_insensitive_folds_kana_and_diacritics_but_case_sensitive_does_not() {
        // Hiragana query matches katakana text and vice versa.
        assert_eq!(
            find_matches_in_text("カタカナの本", "かたかな", false).len(),
            1
        );
        assert_eq!(
            find_matches_in_text("ひらがなの本", "ヒラガナ", false).len(),
            1
        );
        // Halfwidth katakana, including the voicing mark combination.
        assert_eq!(
            find_matches_in_text("ｶﾞｯｺｳへ行く", "がっこう", false).len(),
            1
        );
        assert_eq!(find_matches_in_text("ガッコウ", "ｶﾞｯｺｳ", false).len(), 1);
        // Combining dakuten in the text.
        assert_eq!(
            find_matches_in_text("か\u{3099}っこう", "がっこう", false).len(),
            1
        );
        // Small kana stay distinct (きょう != きよう).
        assert!(find_matches_in_text("きよう", "きょう", false).is_empty());
        // Diacritics: precomposed, decomposed, and accented query forms.
        assert_eq!(
            find_matches_in_text("Un café crème", "cafe creme", false).len(),
            1
        );
        assert_eq!(
            find_matches_in_text("Un cafe\u{301} cre\u{300}me", "café crème", false).len(),
            1
        );
        assert_eq!(
            find_matches_in_text("Die Straße", "strasse", false).len(),
            1
        );
        assert_eq!(
            find_matches_in_text("Œuvre complète", "oeuvre complete", false).len(),
            1
        );
        // Case-sensitive search keeps exact kana/diacritics.
        assert!(find_matches_in_text("カタカナ", "かたかな", true).is_empty());
        assert!(find_matches_in_text("café", "cafe", true).is_empty());
        // Match spans cover the original characters.
        let sample = "ｶﾞｯｺｳ";
        let m = find_matches_in_text(sample, "がっこう", false);
        assert_eq!(&sample[m[0].0..m[0].1], sample);
    }

    #[test]
    fn image_alt_and_title_join_search_text_at_image_position() {
        let html = r#"<p data-ov-block="0">Before <img src="a.png" alt="needle &amp; diagram"> after needle</p><p data-ov-block="1"><img src="b.png" title="title needle"></p><p data-ov-block="2"><img src="c.png" alt="" title="fallback needle"></p><p data-ov-block="3"><img aria-hidden="true" src="d.png" alt="hidden needle"> visible</p>"#;
        let blocks = extract_block_texts(html);
        assert_eq!(blocks[0].1, "Before needle & diagram after needle");
        assert_eq!(blocks[1].1, "title needle");
        assert_eq!(blocks[2].1, "fallback needle");
        assert_eq!(blocks[3].1, "visible");
        // Raw (rendered) text excludes alt, so offsets do not shift.
        let raw = extract_raw_block_texts(html);
        assert_eq!(raw[0].1, "Before  after needle");
        // The alt hit maps to the image position (raw offset 7); the later
        // text hit keeps its exact rendered offset.
        let spans = extract_block_spans(html);
        let (norm, map) = block_own_text_and_map(html, &spans[0]);
        let alt_at = norm.find("needle &").unwrap();
        assert_eq!(map[alt_at], 7);
        let text_at = norm.rfind("needle").unwrap();
        assert_eq!(map[text_at], 14);
    }

    #[test]
    fn spine_range_chunks_sum_to_whole_book_and_over_500_hits_stay_exact() {
        use crate::opf::{EpubPackage, EpubSpineItem};
        use omniview_core::ResourceHandle;
        use std::io::{Cursor, Read, Write};
        use zip::write::SimpleFileOptions;
        struct MemHandle(Vec<u8>);
        impl ResourceHandle for MemHandle {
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
            ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, omniview_core::AppError>
            {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }
        // Chapter 0: 600 hits in one block; chapters 1-2: 2 hits each.
        let big = format!("<html><body><p>{}</p></body></html>", "needle ".repeat(600));
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = SimpleFileOptions::default();
            w.start_file("OEBPS/ch0.xhtml", opts).unwrap();
            w.write_all(big.as_bytes()).unwrap();
            for name in ["OEBPS/ch1.xhtml", "OEBPS/ch2.xhtml"] {
                w.start_file(name, opts).unwrap();
                w.write_all(b"<html><body><p>needle needle</p></body></html>")
                    .unwrap();
            }
            w.finish().unwrap();
        }
        let archive = EpubArchive::open(Arc::new(MemHandle(buf))).unwrap();
        let spine = (0..3)
            .map(|i| EpubSpineItem {
                index: i,
                id: format!("ch{i}"),
                href: format!("OEBPS/ch{i}.xhtml"),
                media_type: "application/xhtml+xml".into(),
                linear: true,
                properties: String::new(),
                byte_len: 0,
                has_media_overlay: false,
            })
            .collect();
        let pkg = EpubPackage {
            title: "T".into(),
            author: "".into(),
            language: "en".into(),
            publisher: "".into(),
            description: "".into(),
            unique_identifier: "id".into(),
            cover_href: None,
            page_progression: "ltr".into(),
            rendition_layout: "reflowable".into(),
            rendition_spread: "auto".into(),
            rendition_orientation: "auto".into(),
            spine,
            toc: vec![],
            landmarks: vec![],
            page_list: vec![],
            contributors: vec![],
            collections: vec![],
            access_modes: vec![],
            accessibility_features: vec![],
            accessibility_hazards: vec![],
            accessibility_summary: String::new(),
            accessibility_conformance: String::new(),
            list_of_illustrations: vec![],
            list_of_tables: vec![],
            epub_version: "3.0".into(),
            pub_date: "".into(),
            rights: "".into(),
            subjects: vec![],
            primary_writing_mode: None,
            font_obfuscation: HashMap::new(),
            media_overlays: Vec::new(),
            media_active_class: None,
            media_playback_active_class: None,
        };
        let cancel = CancelToken::new();
        let opts = |start: usize, end: usize, cap: usize| EpubSearchOptions {
            max_hits: Some(cap),
            spine_start: Some(start),
            spine_end: Some(end),
            ..Default::default()
        };
        // Progressive chunks: totals and scanned counts sum to the book.
        let first = search_epub_book_with_options(
            &archive,
            &pkg,
            None,
            "needle",
            opts(0, 1, 1000),
            &cancel,
        )
        .unwrap();
        assert_eq!(first.total_hits, 600);
        assert_eq!(first.scanned_chapters, 1);
        // Every one of the 600 same-block hits keeps its exact occurrence
        // and char offset (no串位 beyond the old 500 mark cap).
        for (i, hit) in first.hits.iter().enumerate() {
            assert_eq!(hit.occurrence_in_block, i);
            assert_eq!(hit.char_offset, i * 7);
        }
        let rest = search_epub_book_with_options(
            &archive,
            &pkg,
            None,
            "needle",
            opts(1, 3, 1000),
            &cancel,
        )
        .unwrap();
        assert_eq!(rest.total_hits, 4);
        assert_eq!(rest.scanned_chapters, 2);
        assert!(rest.hits.iter().all(|h| h.spine_index >= 1));
        // Truncation inside a chunk still reports the chunk's exact total.
        let capped =
            search_epub_book_with_options(&archive, &pkg, None, "needle", opts(0, 3, 200), &cancel)
                .unwrap();
        assert_eq!(capped.hits.len(), 200);
        assert_eq!(capped.total_hits, 604);
        assert!(capped.truncated);
    }
}
