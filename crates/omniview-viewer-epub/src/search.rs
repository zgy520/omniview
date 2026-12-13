use crate::archive::{decode_text_bytes, EpubArchive};
use crate::cfi::{format_epub_cfi_offset, format_standard_cfi_for_block_offset};
use crate::opf::EpubPackage;
use crate::sanitize::sanitize_chapter_html;
use memchr::memmem;
use omniview_core::CancelToken;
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
    pub scanned_chapters: usize,
    pub cancelled: bool,
    #[serde(default)]
    pub regex_invalid: bool,
}

fn extract_block_slice_ranges(sanitized_html: &str) -> HashMap<usize, (usize, usize)> {
    let mut ranges = HashMap::new();
    let needle = "data-ov-block=\"";
    let mut positions = Vec::new();

    for idx in memmem::find_iter(sanitized_html.as_bytes(), needle.as_bytes()) {
        let num_start = idx + needle.len();
        if let Some(quote_rel) = sanitized_html[num_start..].find('"') {
            if let Ok(block_idx) = sanitized_html[num_start..num_start + quote_rel].parse::<usize>()
            {
                if let Some(gt_rel) = sanitized_html[num_start + quote_rel..].find('>') {
                    let content_start = num_start + quote_rel + gt_rel + 1;
                    positions.push((idx, block_idx, content_start));
                }
            }
        }
    }

    for (pos_i, &(_, block_idx, content_start)) in positions.iter().enumerate() {
        let slice_end = positions
            .get(pos_i + 1)
            .and_then(|&(next_attr_idx, _, _)| sanitized_html[..next_attr_idx].rfind('<'))
            .unwrap_or(sanitized_html.len());
        if content_start >= slice_end {
            continue;
        }
        ranges
            .entry(block_idx)
            .or_insert((content_start, slice_end));
    }
    ranges
}

fn extract_block_slices(sanitized_html: &str) -> Vec<(usize, &str)> {
    let mut slices = Vec::new();
    let needle = "data-ov-block=\"";
    let mut positions = Vec::new();

    for idx in memmem::find_iter(sanitized_html.as_bytes(), needle.as_bytes()) {
        let num_start = idx + needle.len();
        if let Some(quote_rel) = sanitized_html[num_start..].find('"') {
            if let Ok(block_idx) = sanitized_html[num_start..num_start + quote_rel].parse::<usize>()
            {
                if let Some(gt_rel) = sanitized_html[num_start + quote_rel..].find('>') {
                    let content_start = num_start + quote_rel + gt_rel + 1;
                    positions.push((idx, block_idx, content_start));
                }
            }
        }
    }

    for (pos_i, &(_, block_idx, content_start)) in positions.iter().enumerate() {
        let slice_end = positions
            .get(pos_i + 1)
            .and_then(|&(next_attr_idx, _, _)| sanitized_html[..next_attr_idx].rfind('<'))
            .unwrap_or(sanitized_html.len());
        if content_start >= slice_end {
            continue;
        }
        slices.push((block_idx, &sanitized_html[content_start..slice_end]));
    }
    slices
}

/// Extracts `(block_index, normalized_plain_text)` pairs from sanitized chapter HTML
/// containing `data-ov-block="{n}"` attributes, omitting ruby reading `<rt>/<rp>` text.
pub fn extract_block_texts(sanitized_html: &str) -> Vec<(usize, String)> {
    let mut blocks = Vec::new();
    for (block_idx, slice) in extract_block_slices(sanitized_html) {
        let text = strip_html_to_plain_text(slice);
        if !text.is_empty() {
            blocks.push((block_idx, text));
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
/// excluding `<rt>/<rp>/<annotation>/<script>/<style>`.
pub fn extract_raw_block_texts(sanitized_html: &str) -> Vec<(usize, String)> {
    let mut blocks = Vec::new();
    for (block_idx, slice) in extract_block_slices(sanitized_html) {
        let text = strip_html_to_raw_utf16_text(slice);
        if !text.is_empty() {
            blocks.push((block_idx, text));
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
}

pub fn search_epub_book(
    archive: &EpubArchive,
    package: &EpubPackage,
    query: &str,
    case_sensitive: bool,
    max_hits: Option<usize>,
    cancel: &CancelToken,
) -> EpubSearchResponse {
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
) -> EpubSearchResponse {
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
            spine_index: None,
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
) -> EpubSearchResponse {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return EpubSearchResponse {
            hits: Vec::new(),
            truncated: false,
            scanned_chapters: 0,
            cancelled: false,
            regex_invalid: false,
        };
    }

    let compiled_regex: Option<Regex> = if opts.use_regex {
        match RegexBuilder::new(trimmed)
            .case_insensitive(!opts.case_sensitive)
            .size_limit(2 * 1024 * 1024)
            .build()
        {
            Ok(re) => Some(re),
            Err(_) => {
                return EpubSearchResponse {
                    hits: Vec::new(),
                    truncated: false,
                    scanned_chapters: 0,
                    cancelled: false,
                    regex_invalid: true,
                };
            }
        }
    } else {
        None
    };

    let cap = opts
        .max_hits
        .unwrap_or(DEFAULT_MAX_HITS)
        .clamp(1, HARD_MAX_HITS);
    let mut hits = Vec::new();
    let mut truncated = false;
    let mut scanned_chapters = 0usize;
    let mut cancelled = false;

    for (spine_index, spine_item) in package.spine.iter().enumerate() {
        if let Some(target_spine) = opts.spine_index {
            if spine_index != target_spine {
                continue;
            }
        }
        if cancel.is_cancelled() {
            cancelled = true;
            break;
        }
        if hits.len() >= cap {
            truncated = true;
            break;
        }
        if crate::session::is_image_spine_media_type(&spine_item.media_type) {
            continue;
        }
        scanned_chapters += 1;

        let cached_blocks = block_cache.and_then(|cache| cache.get(spine_index));

        let mut chapter_raw_text: Option<String> = None;
        let mut chapter_sanitized: Option<String> = None;
        let mut chapter_block_ranges: Option<HashMap<usize, (usize, usize)>> = None;

        let blocks: Arc<Vec<(usize, String)>> = match cached_blocks {
            Some(hit) => hit,
            None => {
                let Ok(raw_bytes) = archive.read_entry_arc(&spine_item.href) else {
                    continue;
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
            // Lazily load raw XHTML + sanitized slices only for chapters that matched, so
            // hit offsets are reported in unified UTF-16 code units with standard CFI v2.
            if chapter_raw_text.is_none() {
                if let Ok(raw_bytes) = archive.read_entry_arc(&spine_item.href) {
                    let raw_text = decode_text_bytes(&raw_bytes);
                    let sanitized = sanitize_chapter_html(&raw_text, &spine_item.href);
                    chapter_raw_text = Some(raw_text);
                    chapter_sanitized = Some(sanitized);
                }
            }
            if chapter_block_ranges.is_none() {
                if let Some(san) = chapter_sanitized.as_deref() {
                    chapter_block_ranges = Some(extract_block_slice_ranges(san));
                }
            }
            let u16_map_for_block = chapter_sanitized.as_deref().and_then(|san| {
                let slice = chapter_block_ranges
                    .as_ref()
                    .and_then(|ranges| ranges.get(block_index).copied())
                    .map(|(s, e)| &san[s..e])
                    .or(if *block_index == 0 { Some(san) } else { None })?;
                let (norm, u16_map, _) = strip_html_to_plain_and_raw_u16(slice);
                (norm == *block_text).then_some(u16_map)
            });

            let mut fallback_byte_pos = 0usize;
            let mut fallback_u16_acc = 0usize;

            for (occ_idx, (byte_start, byte_end)) in matches.into_iter().enumerate() {
                if hits.len() >= cap {
                    truncated = true;
                    break;
                }
                let char_offset = if let Some(m) = u16_map_for_block
                    .as_ref()
                    .and_then(|m| m.get(byte_start).copied())
                {
                    m
                } else {
                    if byte_start >= fallback_byte_pos {
                        fallback_u16_acc += block_text[fallback_byte_pos..byte_start]
                            .encode_utf16()
                            .count();
                        fallback_byte_pos = byte_start;
                    } else {
                        fallback_u16_acc = block_text[..byte_start].encode_utf16().count();
                        fallback_byte_pos = byte_start;
                    }
                    fallback_u16_acc
                };
                let match_text = block_text[byte_start..byte_end].to_string();
                let snippet = build_context_snippet(
                    block_text,
                    byte_start,
                    end_byte_clamped(byte_end, block_text.len()),
                    44,
                );
                let cfi = chapter_raw_text
                    .as_deref()
                    .and_then(|raw| {
                        format_standard_cfi_for_block_offset(
                            raw,
                            spine_index,
                            &spine_item.id,
                            *block_index,
                            char_offset,
                        )
                    })
                    .unwrap_or_else(|| {
                        format_epub_cfi_offset(spine_index, *block_index, Some(char_offset))
                    });
                hits.push(EpubSearchHit {
                    spine_index,
                    chapter_title: chapter_title.clone(),
                    block_index: *block_index,
                    occurrence_in_block: occ_idx,
                    char_offset,
                    snippet,
                    match_text,
                    cfi,
                });
            }
            if truncated || cancelled {
                break;
            }
        }
        if truncated || cancelled {
            break;
        }
    }

    EpubSearchResponse {
        hits,
        truncated,
        scanned_chapters,
        cancelled,
        regex_invalid: false,
    }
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

fn fold_case_insensitive_char(ch: char) -> char {
    let cp = ch as u32;
    if (0xFF01..=0xFF5E).contains(&cp) {
        char::from_u32(cp - 0xFEE0).unwrap_or(ch)
    } else if cp == 0x3000 {
        ' '
    } else {
        ch
    }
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

    // Unicode-aware case-insensitive + fullwidth-ASCII match mapping folded offsets back to original bytes
    let mut lower_buf = String::with_capacity(text.len());
    let mut byte_map: Vec<usize> = Vec::with_capacity(text.len() + 1);
    for (orig_byte, ch) in text.char_indices() {
        let folded = fold_case_insensitive_char(ch);
        for lc in folded.to_lowercase() {
            let lc_len = lc.len_utf8();
            lower_buf.push(lc);
            for _ in 0..lc_len {
                byte_map.push(orig_byte);
            }
        }
    }
    byte_map.push(text.len());

    let query_lower: String = query
        .chars()
        .flat_map(|c| fold_case_insensitive_char(c).to_lowercase())
        .collect();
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
                && (!whole_word || passes_word_boundary(text, query, orig_start, orig_end))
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

/// Returns `(normalized_text, norm_byte_to_raw_utf16_offset, raw_utf16_text)` excluding
/// `<rt>/<rp>/<annotation>/<script>/<style>`.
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

    while i < bytes.len() {
        if bytes[i] == b'<' {
            let Some(gt_rel) = html[i..].find('>') else {
                break;
            };
            let tag_inner = html[i + 1..i + gt_rel].trim();
            let lower_tag = tag_inner.to_ascii_lowercase();
            let tag_name = lower_tag
                .trim_start_matches('/')
                .split(|c: char| c.is_ascii_whitespace() || c == '/')
                .next()
                .unwrap_or("");
            let is_closing = lower_tag.starts_with('/');

            if matches!(tag_name, "rt" | "rp" | "annotation" | "script" | "style") {
                if is_closing {
                    skip_subtree_depth = skip_subtree_depth.saturating_sub(1);
                } else if !lower_tag.ends_with('/') {
                    skip_subtree_depth += 1;
                }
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
                pending_hard_space = true;
            }
            i += gt_rel + 1;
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
            spine: vec![EpubSpineItem {
                index: 0,
                id: "ch1".into(),
                href: "OEBPS/ch1.xhtml".into(),
                media_type: "application/xhtml+xml".into(),
                linear: true,
                properties: String::new(),
                byte_len: 70,
            }],
            toc: vec![],
            landmarks: vec![],
            page_list: vec![],
            epub_version: "3.0".into(),
            pub_date: "2026-01-01".into(),
            rights: "CC-BY".into(),
            subjects: vec!["Rust".into()],
            primary_writing_mode: None,
            font_obfuscation: HashMap::new(),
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
        );
        assert_eq!(first.hits.len(), 1);
        assert_eq!(cache.len(), 1);

        let second =
            search_epub_book_cached(&archive, &pkg, Some(&cache), "fast", false, None, &cancel);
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
            },
            &cancel,
        );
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
            },
            &cancel,
        );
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
            },
            &cancel,
        );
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
            },
            &cancel,
        );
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
}
