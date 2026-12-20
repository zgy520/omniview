//! Segmented Markdown indexing and consistent chunk rendering (`MD-01` / `MD-02`, ADR-014).
//!
//! Splits Markdown strictly at top-level CommonMark block boundaries (`tag_depth == 0`) so
//! fenced code blocks, tables, blockquotes, lists, and `$$` math blocks are never cut in half.
//! Carries a whole-document heading/slug index plus reference-link, footnote, and LaTeX macro
//! context so every rendered chunk stays faithful to whole-document rendering.

use super::footnotes::{footnote_key, FootnoteContext};
use super::math::{
    defines_macros, formula_labels, is_numbered, is_prose, FormulaKind, MathContext,
};
use super::slug::SlugRegistry;
use super::source_map::LineIndex;
use omniview_core::CancelToken;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

pub(crate) const MAX_CHUNK_SOURCE_BYTES: usize = 1024 * 1024;
const CANCEL_CHECK_INTERVAL: usize = 1024;
pub const DEFAULT_MD_CHUNK_TARGET_BYTES: usize = 32 * 1024;
pub const MAX_MD_INDEX_BLOCKS: usize = 2_048;
pub const MAX_MD_INDEX_ANCHORS: usize = 8_192;
pub const MAX_MD_SEARCH_HITS: usize = 2_000;

/// Non-heading fragment anchor mapped to its owning chunk (`MD-03`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdAnchorTarget {
    pub id: String,
    pub block_id: u32,
    pub line: usize,
}

/// Cross-chunk Markdown search hit mapped to its owning chunk and within-chunk match index (`MD-03`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdSearchHit {
    pub block_id: u32,
    pub block_hit_index: u32,
    pub line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdSearchResponse {
    pub hits: Vec<MdSearchHit>,
    pub total_hits: usize,
    pub truncated: bool,
    pub render_epoch: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdBlockDescriptor {
    pub block_id: u32,
    pub byte_start: usize,
    pub byte_end: usize,
    pub line_start: usize,
    pub line_end: usize,
    pub estimated_height_px: u32,
    pub heading_offset: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdHeadingIndex {
    pub heading_index: usize,
    pub level: u16,
    pub title: String,
    pub slug: String,
    pub line: usize,
    pub block_id: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MdSharedDefSpan {
    pub byte_start: usize,
    pub byte_end: usize,
    pub label_key: String,
}

#[derive(Debug, Clone)]
pub struct MdDocumentIndex {
    pub blocks: Vec<MdBlockDescriptor>,
    pub headings: Vec<MdHeadingIndex>,
    pub anchors: Vec<MdAnchorTarget>,
    pub shared_defs: Vec<MdSharedDefSpan>,
    // Bounded cache of footnote definitions (aligned with `shared_defs`); over-budget
    // entries are skipped, not fatal to later small definitions.
    cached_defs: Vec<Option<Box<str>>>,
    pub ref_link_defs: Vec<(String, String)>,
    footnote_numbers: HashMap<String, usize>,
    footnote_refs: Vec<(usize, String)>,
    footnote_body_refs: HashMap<String, Vec<String>>,
    globally_unreferenced: HashSet<String>,
    macro_formulas: Vec<(usize, String)>,
    numbered_positions: Vec<usize>,
    equation_labels: HashMap<String, usize>,
    frontmatter_html: String,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub truncated: bool,
    pub render_epoch: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdDocumentIndexResponse {
    pub blocks: Vec<MdBlockDescriptor>,
    pub headings: Vec<MdHeadingIndex>,
    #[serde(default)]
    pub anchors: Vec<MdAnchorTarget>,
    pub total_lines: usize,
    pub total_bytes: usize,
    pub truncated: bool,
    pub render_epoch: u64,
}

impl MdDocumentIndex {
    pub fn to_response(&self) -> MdDocumentIndexResponse {
        MdDocumentIndexResponse {
            blocks: self.blocks.clone(),
            headings: self.headings.clone(),
            anchors: self.anchors.clone(),
            total_lines: self.total_lines,
            total_bytes: self.total_bytes,
            truncated: self.truncated,
            render_epoch: self.render_epoch,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MdChunkRenderResult {
    pub block_start: usize,
    pub block_count: usize,
    pub render_epoch: u64,
    pub html: String,
    pub truncated: bool,
}

fn md_options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_GFM
        | Options::ENABLE_MATH
}

fn normalize_ref_label(label: &str) -> String {
    label
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Raw-HTML tag balance delta of a top-level HTML block; a positive delta means following
/// blocks are inside this container (`<details>`, `<div>`, …) and must not be split away.
fn raw_html_depth_delta(html: &str) -> i32 {
    const VOID: &[&str] = &[
        "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
        "source", "track", "wbr",
    ];
    let bytes = html.as_bytes();
    let mut delta = 0i32;
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        let rest = &html[i + 1..];
        if rest.starts_with('!') || rest.starts_with('?') {
            i += 1;
            continue;
        }
        let (closing, rest) = match rest.strip_prefix('/') {
            Some(r) => (true, r),
            None => (false, rest),
        };
        let name_len = rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
            .count();
        if name_len == 0 {
            i += 1;
            continue;
        }
        let name = rest[..name_len].to_ascii_lowercase();
        let Some(gt) = rest.find('>') else { break };
        let self_closing = rest[..gt].trim_end().ends_with('/');
        if !VOID.contains(&name.as_str()) && !self_closing {
            delta += if closing { -1 } else { 1 };
        }
        i += 1 + (html[i + 1..].len() - rest.len()) + gt + 1;
    }
    delta
}

fn estimate_block_height_px(byte_len: usize, line_count: usize) -> u32 {
    let by_lines = line_count.saturating_mul(24);
    let by_bytes = byte_len / 6;
    by_lines.max(by_bytes).clamp(48, 40_000) as u32
}

/// Scans `source` once into non-splitting top-level CommonMark block groups, a whole-document
/// heading/slug index matching `render_markdown_safe`, and cross-block context definitions
/// (reference links, footnote definitions, and LaTeX macro blocks).
pub fn build_markdown_index(
    source: &str,
    target_chunk_bytes: usize,
    render_epoch: u64,
    cancel: &CancelToken,
) -> Option<MdDocumentIndex> {
    if cancel.is_cancelled() {
        return None;
    }
    let target = target_chunk_bytes.clamp(1, MAX_CHUNK_SOURCE_BYTES);
    let line_index = LineIndex::new(source);
    let total_bytes = source.len();
    let total_lines = if source.is_empty() {
        0
    } else {
        line_index.line_of(source.len().saturating_sub(1)) + 1
    };

    // Strip BOM and YAML frontmatter offset identically to `markdown::render`.
    let clean_source = source.strip_prefix('\u{FEFF}').unwrap_or(source);
    let (frontmatter_html, body) = super::extract_yaml_frontmatter(clean_source);
    let body_offset = source.len() - body.len();

    let mut slugs = SlugRegistry::default();
    let mut headings = Vec::new();
    let mut heading_count: usize = 0;
    let mut open_heading: Option<(u16, usize, String)> = None;

    let mut shared_defs: Vec<MdSharedDefSpan> = Vec::new();
    let mut tag_depth: usize = 0;
    let mut footnote_depth: usize = 0;
    let mut current_footnote_key: Option<String> = None;
    let mut current_top_start: Option<usize> = None;
    let mut current_top_footnote_key: Option<String> = None;
    let mut top_blocks: Vec<(usize, usize)> = Vec::new();
    let mut top_block_headings: Vec<usize> = Vec::new();
    let mut top_block_raw_delta: Vec<i32> = Vec::new();
    let mut pending_heading_offset = 0usize;
    let mut current_top_raw_delta = 0i32;
    let mut footnote_refs: Vec<(usize, String)> = Vec::new();
    let mut footnote_body_refs: HashMap<String, Vec<String>> = HashMap::new();
    let mut footnote_def_order: Vec<String> = Vec::new();
    let mut macro_formulas: Vec<(usize, String)> = Vec::new();
    let mut numbered_positions: Vec<usize> = Vec::new();
    let mut equation_labels: HashMap<String, usize> = HashMap::new();
    let mut equation_label_positions: Vec<(usize, String)> = Vec::new();
    let mut raw_anchor_positions: Vec<(usize, String)> = Vec::new();
    let mut equation_counter = 0usize;
    let mut math_block: Option<(usize, String)> = None;
    let parser = Parser::new_ext(body, md_options());
    let ref_link_defs: Vec<(String, String)> = parser
        .reference_definitions()
        .iter()
        .map(|(label, link_def)| {
            let dest = link_def
                .dest
                .replace('\\', "\\\\")
                .replace('<', "\\<")
                .replace('>', "\\>")
                .replace(['\n', '\r'], "%0A");
            let title_part = match link_def.title.as_deref() {
                Some(t) if !t.is_empty() => format!(
                    " \"{}\"",
                    t.replace('\\', "\\\\")
                        .replace('"', "\\\"")
                        .replace(['\n', '\r'], " ")
                ),
                _ => String::new(),
            };
            let escaped_label = label.replace('\\', "\\\\").replace(']', "\\]");
            (
                normalize_ref_label(label),
                format!("[{escaped_label}]: <{dest}>{title_part}"),
            )
        })
        .collect();

    for (ev_idx, (event, range)) in parser.into_offset_iter().enumerate() {
        if ev_idx.is_multiple_of(CANCEL_CHECK_INTERVAL) && cancel.is_cancelled() {
            return None;
        }
        let abs_start = body_offset + range.start;
        let abs_end = body_offset + range.end;

        if tag_depth == 0 {
            match &event {
                Event::Start(Tag::FootnoteDefinition(label)) => {
                    current_top_start = Some(abs_start);
                    current_top_footnote_key = Some(footnote_key(label));
                    current_top_raw_delta = 0;
                    pending_heading_offset = heading_count;
                }
                Event::Start(_) => {
                    current_top_start = Some(abs_start);
                    current_top_footnote_key = None;
                    current_top_raw_delta = 0;
                    pending_heading_offset = heading_count;
                }
                Event::Rule => {
                    top_blocks.push((abs_start, abs_end));
                    top_block_headings.push(heading_count);
                    top_block_raw_delta.push(0);
                }
                Event::Html(raw) => {
                    top_blocks.push((abs_start, abs_end));
                    top_block_headings.push(heading_count);
                    top_block_raw_delta.push(raw_html_depth_delta(raw));
                }
                _ => {}
            }
        }

        if let Event::Html(raw) | Event::InlineHtml(raw) = &event {
            if current_top_start.is_some() {
                current_top_raw_delta += raw_html_depth_delta(raw);
            }
            if raw_anchor_positions.len() < MAX_MD_INDEX_ANCHORS {
                collect_raw_html_anchors(raw, abs_start, &mut raw_anchor_positions);
            }
        }
        match &event {
            Event::Start(Tag::FootnoteDefinition(label)) => {
                footnote_depth += 1;
                if footnote_depth == 1 {
                    let key = footnote_key(label);
                    if !footnote_def_order.contains(&key) {
                        footnote_def_order.push(key.clone());
                    }
                    current_footnote_key = Some(key);
                }
            }
            Event::End(TagEnd::FootnoteDefinition) => {
                footnote_depth = footnote_depth.saturating_sub(1);
                if footnote_depth == 0 {
                    current_footnote_key = None;
                }
            }
            Event::FootnoteReference(label) => {
                let key = footnote_key(label);
                if footnote_depth == 0 {
                    footnote_refs.push((abs_start, key));
                } else if let Some(owner) = &current_footnote_key {
                    footnote_body_refs
                        .entry(owner.clone())
                        .or_default()
                        .push(key);
                }
            }
            Event::Start(Tag::Heading { level, .. }) if footnote_depth == 0 => {
                open_heading = Some((*level as u16, line_index.line_of(abs_start), String::new()));
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some((lvl, line, title)) = open_heading.take() {
                    let slug = slugs.unique(&title);
                    headings.push(MdHeadingIndex {
                        heading_index: heading_count,
                        level: lvl,
                        title,
                        slug,
                        line,
                        block_id: 0,
                    });
                    heading_count += 1;
                }
            }
            Event::Text(t) | Event::Code(t) => {
                if let Some((_, _, title)) = open_heading.as_mut() {
                    title.push_str(t);
                }
                if let Some((_, tex)) = math_block.as_mut() {
                    tex.push_str(t);
                }
            }
            Event::SoftBreak => {
                if let Some((_, _, title)) = open_heading.as_mut() {
                    title.push('\n');
                }
            }
            Event::InlineMath(t) | Event::DisplayMath(t) => {
                let kind = if matches!(event, Event::InlineMath(_)) {
                    FormulaKind::Inline
                } else {
                    FormulaKind::Display
                };
                if kind == FormulaKind::Inline && is_prose(t) {
                    if let Some((_, _, title)) = open_heading.as_mut() {
                        title.push_str(&format!("${t}$"));
                    }
                } else {
                    if defines_macros(t) {
                        macro_formulas.push((abs_start, t.to_string()));
                    }
                    if is_numbered(t, kind) {
                        equation_counter += 1;
                        numbered_positions.push(abs_start);
                        for label in formula_labels(t) {
                            if !equation_labels.contains_key(&label) {
                                equation_labels.insert(label.clone(), equation_counter);
                                equation_label_positions.push((abs_start, label));
                            }
                        }
                    }
                }
            }
            Event::Start(Tag::CodeBlock(pulldown_cmark::CodeBlockKind::Fenced(info)))
                if info
                    .split_whitespace()
                    .next()
                    .is_some_and(|lang| lang.eq_ignore_ascii_case("math")) =>
            {
                math_block = Some((abs_start, String::new()));
            }
            Event::End(TagEnd::CodeBlock) => {
                if let Some((pos, tex)) = math_block.take() {
                    if defines_macros(&tex) {
                        macro_formulas.push((pos, tex.clone()));
                    }
                    if is_numbered(&tex, FormulaKind::Block(None)) {
                        equation_counter += 1;
                        numbered_positions.push(pos);
                        for label in formula_labels(&tex) {
                            if !equation_labels.contains_key(&label) {
                                equation_labels.insert(label.clone(), equation_counter);
                                equation_label_positions.push((pos, label));
                            }
                        }
                    }
                }
            }
            _ => {}
        }

        match &event {
            Event::Start(_) => tag_depth += 1,
            Event::End(_) => {
                tag_depth = tag_depth.saturating_sub(1);
                if tag_depth == 0 {
                    if let Some(start) = current_top_start.take() {
                        let end = abs_end.max(start).min(total_bytes);
                        if let Some(key) = current_top_footnote_key.take() {
                            // First definition wins, as in whole-document rendering.
                            if !shared_defs.iter().any(|d| d.label_key == key) {
                                shared_defs.push(MdSharedDefSpan {
                                    byte_start: start,
                                    byte_end: end,
                                    label_key: key,
                                });
                            }
                        }
                        top_blocks.push((start, end));
                        top_block_headings.push(pending_heading_offset);
                        top_block_raw_delta.push(current_top_raw_delta);
                        current_top_raw_delta = 0;
                    }
                }
            }
            _ => {}
        }
    }

    // Whole-document footnote numbering, mirroring `relocate_footnotes`: main references
    // first, then references inside bodies in number order, then unreferenced definitions.
    let mut footnote_numbers: HashMap<String, usize> = HashMap::new();
    let mut assign_order: Vec<String> = Vec::new();
    let assign = |key: &str, numbers: &mut HashMap<String, usize>, order: &mut Vec<String>| {
        if footnote_def_order.iter().any(|k| k == key) && !numbers.contains_key(key) {
            numbers.insert(key.to_string(), order.len() + 1);
            order.push(key.to_string());
        }
    };
    for (_, key) in &footnote_refs {
        assign(key, &mut footnote_numbers, &mut assign_order);
    }
    let mut processed = 0;
    while processed < assign_order.len() {
        let owner = assign_order[processed].clone();
        processed += 1;
        if let Some(refs) = footnote_body_refs.get(&owner).cloned() {
            for key in &refs {
                assign(key, &mut footnote_numbers, &mut assign_order);
            }
        }
    }
    let globally_unreferenced: HashSet<String> = footnote_def_order
        .iter()
        .filter(|k| !footnote_numbers.contains_key(*k))
        .cloned()
        .collect();
    for key in &footnote_def_order {
        assign(key, &mut footnote_numbers, &mut assign_order);
    }

    // Merge top-level blocks held inside an unbalanced raw-HTML container so a chunk
    // boundary never tears `<details>…</details>`-style wrappers apart.
    let mut units: Vec<(usize, usize, usize)> = Vec::new(); // (start, end, heading_offset)
    let mut raw_depth = 0i32;
    for (idx, &(start, end)) in top_blocks.iter().enumerate() {
        if raw_depth > 0 {
            if let Some(unit) = units.last_mut() {
                unit.1 = end;
            }
        } else {
            units.push((start, end, top_block_headings[idx]));
        }
        raw_depth = (raw_depth + top_block_raw_delta[idx]).max(0);
    }

    // Group consecutive units into target-sized chunks without splitting any unit. A unit
    // over the single-chunk cap is skipped (truncated) instead of losing the rest.
    let mut blocks = Vec::new();
    let mut truncated = false;
    let mut i = 0usize;
    while i < units.len() {
        if blocks.len() >= MAX_MD_INDEX_BLOCKS {
            truncated = true;
            break;
        }
        if units[i].1 - units[i].0 > MAX_CHUNK_SOURCE_BYTES {
            truncated = true;
            i += 1;
            continue;
        }
        let chunk_start = units[i].0;
        let heading_offset = units[i].2;
        let mut chunk_end = units[i].1;
        i += 1;
        while i < units.len() && chunk_end.saturating_sub(chunk_start) < target {
            if units[i].1 - chunk_start > MAX_CHUNK_SOURCE_BYTES {
                break;
            }
            chunk_end = units[i].1;
            i += 1;
        }
        let line_start = line_index.line_of(chunk_start);
        let line_end = line_index.line_of(chunk_end.saturating_sub(1).max(chunk_start));
        let byte_len = chunk_end.saturating_sub(chunk_start);
        blocks.push(MdBlockDescriptor {
            block_id: blocks.len() as u32,
            byte_start: chunk_start,
            byte_end: chunk_end,
            line_start,
            line_end,
            estimated_height_px: estimate_block_height_px(
                byte_len,
                line_end.saturating_sub(line_start) + 1,
            ),
            heading_offset,
        });
    }

    if truncated {
        headings.retain(|h| {
            blocks
                .iter()
                .any(|b| h.line >= b.line_start && h.line <= b.line_end)
        });
    }
    // Assign owning chunk `block_id` to every heading.
    for h in &mut headings {
        let pos = blocks.partition_point(|b| b.line_end < h.line);
        h.block_id = blocks
            .get(pos)
            .map(|b| b.block_id)
            .unwrap_or_else(|| blocks.len().saturating_sub(1) as u32);
    }

    // Build bounded non-heading anchor index mapped to owning chunks (`MD-03`).
    let mut anchors: Vec<MdAnchorTarget> = Vec::new();
    let mut seen_anchor_ids: HashSet<String> = HashSet::new();
    let find_block_for_line = |line: usize| -> Option<u32> {
        let pos = blocks.partition_point(|b| b.line_end < line);
        let blk = blocks.get(pos)?;
        (line >= blk.line_start && line <= blk.line_end).then_some(blk.block_id)
    };
    let mut push_anchor = |id: String, line: usize| {
        if anchors.len() >= MAX_MD_INDEX_ANCHORS || seen_anchor_ids.contains(&id) {
            return;
        }
        if let Some(block_id) = find_block_for_line(line) {
            seen_anchor_ids.insert(id.clone());
            anchors.push(MdAnchorTarget { id, block_id, line });
        }
    };
    for (byte_pos, label) in &equation_label_positions {
        let line = line_index.line_of(*byte_pos);
        let id = format!("ov-md-math-{}", super::math::equation_anchor_id(label));
        push_anchor(id, line);
    }
    let mut fn_ref_counts: HashMap<usize, usize> = HashMap::new();
    for (byte_pos, key) in &footnote_refs {
        let Some(&num) = footnote_numbers.get(key) else {
            continue;
        };
        let line = line_index.line_of(*byte_pos);
        let nth = {
            let entry = fn_ref_counts.entry(num).or_insert(0);
            *entry += 1;
            *entry
        };
        let ref_id = if nth == 1 {
            format!("ov-md-fnref-{num}")
        } else {
            format!("ov-md-fnref-{num}-{nth}")
        };
        push_anchor(ref_id, line);
        if nth == 1 {
            // In chunked mode, footnote bodies render at the bottom of each referencing chunk.
            push_anchor(format!("ov-md-fn-{num}"), line);
        }
    }
    for def in &shared_defs {
        if let Some(&num) = footnote_numbers.get(&def.label_key) {
            if !fn_ref_counts.contains_key(&num) {
                let line = line_index.line_of(def.byte_start);
                push_anchor(format!("ov-md-fn-{num}"), line);
            }
        }
    }
    for (byte_pos, raw_id) in &raw_anchor_positions {
        let line = line_index.line_of(*byte_pos);
        let scoped = super::sanitize::author_scoped_id(raw_id).into_owned();
        push_anchor(scoped, line);
    }

    let mut remaining = 256 * 1024usize;
    let mut cached_defs = Vec::new();
    for def in &shared_defs {
        if cancel.is_cancelled() {
            return None;
        }
        let text = source.get(def.byte_start..def.byte_end)?;
        let cost = text.len() + std::mem::size_of::<Box<str>>();
        if cost > remaining {
            cached_defs.push(None);
            continue;
        }
        remaining -= cost;
        cached_defs.push(Some(Box::from(text)));
    }
    Some(MdDocumentIndex {
        cached_defs,
        blocks,
        headings,
        anchors,
        shared_defs,
        ref_link_defs,
        footnote_numbers,
        footnote_refs,
        footnote_body_refs,
        globally_unreferenced,
        macro_formulas,
        numbered_positions,
        equation_labels,
        frontmatter_html,
        total_lines,
        total_bytes,
        truncated,
        render_epoch,
    })
}

/// Renders a contiguous slice of indexed Markdown chunks while injecting whole-document
/// reference links, footnote definitions, and LaTeX macro definitions absent from the slice
/// so cross-chunk links, footnotes, and macros match whole-document rendering.
pub fn render_markdown_chunk(
    source: &str,
    index: &MdDocumentIndex,
    block_start: usize,
    block_count: usize,
    cancel: &CancelToken,
) -> Option<MdChunkRenderResult> {
    render_range(index, block_start, block_count, cancel, |a, b| {
        source.get(a..b).map(str::to_owned)
    })
}

pub(crate) fn render_range(
    index: &MdDocumentIndex,
    block_start: usize,
    block_count: usize,
    cancel: &CancelToken,
    mut read: impl FnMut(usize, usize) -> Option<String>,
) -> Option<MdChunkRenderResult> {
    if cancel.is_cancelled() {
        return None;
    }
    if block_start >= index.blocks.len() || block_count == 0 {
        return Some(MdChunkRenderResult {
            block_start,
            block_count: 0,
            render_epoch: index.render_epoch,
            html: String::new(),
            truncated: index.truncated,
        });
    }
    // Clamp the request to the single-render source cap instead of failing the window.
    let mut end_idx = block_start
        .saturating_add(block_count)
        .min(index.blocks.len());
    let byte_start = index.blocks[block_start].byte_start;
    while end_idx > block_start + 1
        && index.blocks[end_idx - 1].byte_end - byte_start > MAX_CHUNK_SOURCE_BYTES
    {
        end_idx -= 1;
    }
    let byte_end = index.blocks[end_idx - 1].byte_end;
    let mut input = read(byte_start, byte_end)?;

    // Footnotes referenced by this slice (transitively through bodies), with global
    // numbering; only those definitions are injected, never the whole list.
    let mut allowed: HashSet<String> = index.globally_unreferenced.clone();
    let mut queue: Vec<String> = index
        .footnote_refs
        .iter()
        .filter(|(pos, _)| *pos >= byte_start && *pos < byte_end)
        .map(|(_, key)| key.clone())
        .collect();
    while let Some(key) = queue.pop() {
        if allowed.insert(key.clone()) {
            if let Some(refs) = index.footnote_body_refs.get(&key) {
                queue.extend(refs.iter().cloned());
            }
        }
    }
    for (i, def) in index.shared_defs.iter().enumerate() {
        if !allowed.contains(&def.label_key)
            || (def.byte_start >= byte_start && def.byte_end <= byte_end)
        {
            continue;
        }
        if cancel.is_cancelled()
            || input.len() + def.byte_end - def.byte_start > 2 * MAX_CHUNK_SOURCE_BYTES
        {
            return None;
        }
        input.push_str("\n\n");
        match index.cached_defs.get(i).and_then(|c| c.as_deref()) {
            Some(text) => input.push_str(text),
            None => input.push_str(&read(def.byte_start, def.byte_end)?),
        }
    }
    // Reference-link definitions actually used by this slice.
    let lowered = input.to_lowercase();
    for (label, def) in &index.ref_link_defs {
        if lowered.contains(&format!("[{label}]")) || lowered.contains(&format!("][{label}]")) {
            if input.len() + def.len() > 2 * MAX_CHUNK_SOURCE_BYTES {
                return None;
            }
            input.push_str("\n\n");
            input.push_str(def);
        }
    }
    let mut ref_offsets: HashMap<String, usize> = HashMap::new();
    for (pos, key) in &index.footnote_refs {
        if *pos < byte_start {
            *ref_offsets.entry(key.clone()).or_default() += 1;
        }
    }
    let heading_start = index.blocks[block_start].heading_offset;
    let heading_end = index
        .blocks
        .get(end_idx)
        .map_or(index.headings.len(), |b| b.heading_offset);
    let ctx = super::ChunkRenderContext {
        headings: index.headings.get(heading_start..heading_end)?.to_vec(),
        footnotes: FootnoteContext {
            numbers: index.footnote_numbers.clone(),
            ref_offsets,
            allowed,
        },
        math: MathContext {
            prefix: index
                .macro_formulas
                .iter()
                .filter(|(pos, _)| *pos < byte_start)
                .map(|(_, tex)| tex.clone())
                .collect(),
            equation_offset: index
                .numbered_positions
                .iter()
                .filter(|pos| **pos < byte_start)
                .count(),
            labels: index.equation_labels.clone(),
        },
    };
    let mut html = super::render_at_line(
        &input,
        Some(cancel),
        false,
        index.blocks[block_start].line_start,
        Some(&ctx),
    )?;
    if block_start == 0 && !index.frontmatter_html.is_empty() {
        html = format!("{}{html}", index.frontmatter_html);
    }
    Some(MdChunkRenderResult {
        block_start,
        block_count: end_idx - block_start,
        render_epoch: index.render_epoch,
        html,
        truncated: index.truncated,
    })
}

/// Extracts author `id` and `<a name>` attribute values from raw HTML tokens so cross-chunk
/// links can locate their owning chunk without waiting for full-document DOM parsing (`MD-03`).
fn collect_raw_html_anchors(raw: &str, abs_start: usize, out: &mut Vec<(usize, String)>) {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() && out.len() < MAX_MD_INDEX_ANCHORS {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        let rest = &raw[i + 1..];
        if rest.starts_with('!') || rest.starts_with('?') || rest.starts_with('/') {
            i += 1;
            continue;
        }
        let name_len = rest
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
            .count();
        if name_len == 0 {
            i += 1;
            continue;
        }
        let tag_name = rest[..name_len].to_ascii_lowercase();
        let Some(gt) = rest.find('>') else { break };
        let attrs = &rest[name_len..gt];
        let mut cursor = 0usize;
        let ab = attrs.as_bytes();
        while cursor < ab.len() && out.len() < MAX_MD_INDEX_ANCHORS {
            while cursor < ab.len() && ab[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            let attr_start = cursor;
            while cursor < ab.len()
                && (ab[cursor].is_ascii_alphanumeric() || ab[cursor] == b'-' || ab[cursor] == b'_')
            {
                cursor += 1;
            }
            let attr_name = &attrs[attr_start..cursor];
            while cursor < ab.len() && ab[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            if cursor >= ab.len() || ab[cursor] != b'=' {
                if attr_start == cursor {
                    cursor += 1;
                }
                continue;
            }
            cursor += 1;
            while cursor < ab.len() && ab[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            if cursor >= ab.len() {
                break;
            }
            let val = if ab[cursor] == b'"' || ab[cursor] == b'\'' {
                let q = ab[cursor];
                cursor += 1;
                let v_start = cursor;
                while cursor < ab.len() && ab[cursor] != q {
                    cursor += 1;
                }
                let v = &attrs[v_start..cursor];
                if cursor < ab.len() {
                    cursor += 1;
                }
                v
            } else {
                let v_start = cursor;
                while cursor < ab.len() && !ab[cursor].is_ascii_whitespace() {
                    cursor += 1;
                }
                &attrs[v_start..cursor]
            };
            let trimmed = val.trim();
            if !trimmed.is_empty()
                && (attr_name.eq_ignore_ascii_case("id")
                    || (tag_name == "a" && attr_name.eq_ignore_ascii_case("name")))
            {
                out.push((abs_start + i, trimmed.to_string()));
            }
        }
        i += 1 + gt + 1;
    }
}

/// Scans indexed Markdown chunks for visible-text matches of `re` matching `readerSearch.ts`
/// semantics (skips non-prose formulas and `math` code blocks, includes block-referenced
/// footnote bodies in global footnote order), enforcing `MAX_MD_SEARCH_HITS` and `CancelToken`.
pub(crate) fn search_chunks(
    index: &MdDocumentIndex,
    re: &regex::Regex,
    cancel: &CancelToken,
    mut read: impl FnMut(usize, usize) -> Option<String>,
) -> Option<MdSearchResponse> {
    if cancel.is_cancelled() {
        return None;
    }
    let mut hits: Vec<MdSearchHit> = Vec::new();
    let mut truncated = false;

    for block in &index.blocks {
        if cancel.is_cancelled() {
            return None;
        }
        let Some(slice) = read(block.byte_start, block.byte_end) else {
            continue;
        };
        let mut block_hit_idx: u32 = 0;
        let line_index = LineIndex::new(&slice);
        let hit = scan_visible_markdown_text(
            &slice,
            block.line_start,
            &line_index,
            block.block_id,
            re,
            cancel,
            true,
            &mut block_hit_idx,
            &mut hits,
            &mut truncated,
        )?;
        if !hit {
            break;
        }

        // Also scan footnote definitions referenced by this block, in global footnote number order
        // (matching `render_range`, regardless of whether the definition sits in this chunk).
        let mut allowed: HashSet<String> = HashSet::new();
        let mut queue: Vec<String> = index
            .footnote_refs
            .iter()
            .filter(|(pos, _)| *pos >= block.byte_start && *pos < block.byte_end)
            .map(|(_, key)| key.clone())
            .collect();
        while let Some(key) = queue.pop() {
            if allowed.insert(key.clone()) {
                if let Some(refs) = index.footnote_body_refs.get(&key) {
                    queue.extend(refs.iter().cloned());
                }
            }
        }
        let mut defs_for_block: Vec<(usize, usize, &MdSharedDefSpan)> = index
            .shared_defs
            .iter()
            .enumerate()
            .filter(|(_, d)| allowed.contains(&d.label_key))
            .filter_map(|(i, d)| Some((index.footnote_numbers.get(&d.label_key).copied()?, i, d)))
            .collect();
        defs_for_block.sort_by_key(|(num, _, _)| *num);

        for (_, i, def) in defs_for_block {
            if cancel.is_cancelled() {
                return None;
            }
            let def_text = match index.cached_defs.get(i).and_then(|c| c.as_deref()) {
                Some(t) => Some(t.to_owned()),
                None => read(def.byte_start, def.byte_end),
            };
            let Some(def_text) = def_text else {
                continue;
            };
            let def_lines = LineIndex::new(&def_text);
            let cont = scan_visible_markdown_text(
                &def_text,
                block.line_start,
                &def_lines,
                block.block_id,
                re,
                cancel,
                false,
                &mut block_hit_idx,
                &mut hits,
                &mut truncated,
            )?;
            if !cont {
                break;
            }
        }
        if truncated {
            break;
        }
    }

    let total_hits = hits.len();
    Some(MdSearchResponse {
        hits,
        total_hits,
        truncated,
        render_epoch: index.render_epoch,
    })
}

#[allow(clippy::too_many_arguments)]
fn scan_visible_markdown_text(
    slice: &str,
    base_line: usize,
    line_index: &LineIndex,
    block_id: u32,
    re: &regex::Regex,
    cancel: &CancelToken,
    skip_footnote_defs: bool,
    block_hit_idx: &mut u32,
    hits: &mut Vec<MdSearchHit>,
    truncated: &mut bool,
) -> Option<bool> {
    let mut run = String::new();
    let mut run_line = base_line;
    let mut in_math_fence = false;
    let mut fn_def_depth = 0usize;

    let mut flush_run = |text: &mut String, line: usize| -> bool {
        if text.is_empty() {
            return true;
        }
        for m in re.find_iter(text.as_str()) {
            if m.as_str().is_empty() {
                continue;
            }
            if hits.len() >= MAX_MD_SEARCH_HITS {
                *truncated = true;
                text.clear();
                return false;
            }
            hits.push(MdSearchHit {
                block_id,
                block_hit_index: *block_hit_idx,
                line,
            });
            *block_hit_idx += 1;
        }
        text.clear();
        true
    };

    for (ev_idx, (event, range)) in Parser::new_ext(slice, md_options())
        .into_offset_iter()
        .enumerate()
    {
        if ev_idx.is_multiple_of(CANCEL_CHECK_INTERVAL) && cancel.is_cancelled() {
            return None;
        }
        if skip_footnote_defs {
            match event {
                Event::Start(Tag::FootnoteDefinition(_)) => {
                    if !flush_run(&mut run, run_line) {
                        return Some(false);
                    }
                    fn_def_depth += 1;
                    continue;
                }
                Event::End(TagEnd::FootnoteDefinition) => {
                    fn_def_depth = fn_def_depth.saturating_sub(1);
                    continue;
                }
                _ if fn_def_depth > 0 => continue,
                _ => {}
            }
        }
        match event {
            Event::Start(Tag::CodeBlock(pulldown_cmark::CodeBlockKind::Fenced(ref info)))
                if info
                    .split_whitespace()
                    .next()
                    .is_some_and(|lang| lang.eq_ignore_ascii_case("math")) =>
            {
                if !flush_run(&mut run, run_line) {
                    return Some(false);
                }
                in_math_fence = true;
            }
            Event::End(TagEnd::CodeBlock) => {
                if !flush_run(&mut run, run_line) {
                    return Some(false);
                }
                in_math_fence = false;
            }
            Event::Text(t) if !in_math_fence => {
                if run.is_empty() {
                    run_line = base_line + line_index.line_of(range.start);
                }
                run.push_str(&t);
            }
            Event::InlineMath(t) if is_prose(&t) && !in_math_fence => {
                if run.is_empty() {
                    run_line = base_line + line_index.line_of(range.start);
                }
                run.push('$');
                run.push_str(&t);
                run.push('$');
            }
            Event::Code(c) if !in_math_fence => {
                if !flush_run(&mut run, run_line) {
                    return Some(false);
                }
                let mut code_text = c.into_string();
                let code_line = base_line + line_index.line_of(range.start);
                if !flush_run(&mut code_text, code_line) {
                    return Some(false);
                }
            }
            Event::InlineMath(_)
            | Event::DisplayMath(_)
            | Event::Start(_)
            | Event::End(_)
            | Event::SoftBreak
            | Event::HardBreak
            | Event::Rule
            | Event::Html(_)
            | Event::InlineHtml(_) => {
                if !flush_run(&mut run, run_line) {
                    return Some(false);
                }
            }
            _ => {}
        }
    }
    if !flush_run(&mut run, run_line) {
        return Some(false);
    }
    Some(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn isolated_chunk_keeps_document_heading_ids_slugs_and_lines() {
        let md = "# Top\n\n***\n\n# Top\n\n# Top\n";
        let cancel = CancelToken::new();
        let idx = build_markdown_index(md, 1, 7, &cancel).unwrap();
        let start = idx.headings[1].block_id as usize;
        let rendered = render_markdown_chunk(md, &idx, start, 2, &cancel).unwrap();
        for (id, line) in [(1, 4), (2, 6)] {
            assert!(
                rendered.html.contains(&format!(
                    r#"id="ov-md-h-{id}" data-source-line="{line}" data-md-slug="top-{id}""#
                )),
                "{}",
                rendered.html
            );
        }
    }

    #[test]
    fn groups_top_level_blocks_without_splitting_fences_tables_or_math() {
        let md = "\
# Top

```rust
fn main() {
    println!(\"line1\");
    println!(\"line2\");
}
```

| A | B |
| - | - |
| 1 | 2 |

$$
\\newcommand{\\vv}{\\mathbf{v}}
$$

# Top

Use [docs][ref] and note[^1] and $\\vv$.

[ref]: https://example.com/docs \"Docs\"
[^1]: Footnote body.
";
        let cancel = CancelToken::new();
        let idx = build_markdown_index(md, 16, 7, &cancel).expect("index built");
        assert!(!idx.truncated);
        assert_eq!(idx.render_epoch, 7);
        assert!(idx.blocks.len() >= 3);

        // Headings keep GitHub duplicate-slug numbering matching whole-doc render.
        assert_eq!(idx.headings.len(), 2);
        assert_eq!(idx.headings[0].slug, "top");
        assert_eq!(idx.headings[1].slug, "top-1");

        // No block splits inside the fenced code block.
        for b in &idx.blocks {
            let slice = &md[b.byte_start..b.byte_end];
            assert!(
                slice.matches("```").count().is_multiple_of(2),
                "fence split across block boundary: {slice:?}"
            );
        }

        // Rendering the chunk containing the ref link, footnote, and macro resolves all three.
        let use_block = idx
            .blocks
            .iter()
            .position(|b| md[b.byte_start..b.byte_end].contains("Use [docs][ref]"))
            .expect("target block");
        let rendered = render_markdown_chunk(md, &idx, use_block, 1, &cancel).expect("render");
        assert_eq!(rendered.render_epoch, 7);
        assert!(rendered.html.contains("https://example.com/docs"));
        assert!(rendered.html.contains("Footnote body."));
        assert!(rendered.html.contains("<math"));
        let mut reads = 0;
        let again = render_range(&idx, use_block, 1, &cancel, |a, b| {
            reads += 1;
            Some(md[a..b].to_owned())
        })
        .unwrap();
        assert_eq!(again.html, rendered.html);
        assert_eq!(reads, 1);
        assert!(idx.cached_defs.iter().any(|c| c.is_some()));
    }

    #[test]
    fn chunk_footnotes_keep_global_numbers_without_repeating_all_defs() {
        let md = "First[^a].\n\n---\n\nSecond[^b] again[^a].\n\n---\n\nPlain.\n\n[^a]: Alpha body.\n[^b]: Beta body.\n";
        let cancel = CancelToken::new();
        let idx = build_markdown_index(md, 1, 1, &cancel).unwrap();
        let second = idx
            .blocks
            .iter()
            .position(|b| md[b.byte_start..b.byte_end].contains("Second"))
            .unwrap();
        let html = render_markdown_chunk(md, &idx, second, 1, &cancel)
            .unwrap()
            .html;
        assert!(html.contains(r#"id="ov-md-fn-2""#), "{html}");
        assert!(html.contains(r#"id="ov-md-fnref-2""#), "{html}");
        assert!(html.contains(r#"id="ov-md-fnref-1-2""#), "{html}");
        assert!(html.contains("Alpha body.") && html.contains("Beta body."));
        let plain = idx
            .blocks
            .iter()
            .position(|b| md[b.byte_start..b.byte_end].contains("Plain"))
            .unwrap();
        let html = render_markdown_chunk(md, &idx, plain, 1, &cancel)
            .unwrap()
            .html;
        assert!(!html.contains("Alpha body."), "{html}");
        assert!(!html.contains("ov-md-footnotes"), "{html}");
    }

    #[test]
    fn chunk_math_uses_prior_macros_equation_offset_and_cross_chunk_eqref() {
        let md = "$$\\newcommand{\\vv}{\\mathbf{v}}$$\n\n---\n\n$$\\begin{equation} a=b \\label{eq:a} \\end{equation}$$\n\n---\n\nUse $\\vv$ and $\\eqref{eq:a}$.\n\n---\n\n$$\\begin{equation} c=d \\end{equation}$$\n";
        let cancel = CancelToken::new();
        let idx = build_markdown_index(md, 1, 1, &cancel).unwrap();
        let use_block = idx
            .blocks
            .iter()
            .position(|b| md[b.byte_start..b.byte_end].contains("Use $"))
            .unwrap();
        let html = render_markdown_chunk(md, &idx, use_block, 1, &cancel)
            .unwrap()
            .html;
        assert!(!html.contains("data-md-math-error"), "{html}");
        assert!(html.contains("(1)"), "{html}");
        let last = idx.blocks.len() - 1;
        let html = render_markdown_chunk(md, &idx, last, 1, &cancel)
            .unwrap()
            .html;
        assert!(html.contains("(2)"), "{html}");
    }

    #[test]
    fn oversize_unit_is_skipped_and_later_blocks_stay_reachable() {
        let big = "x".repeat(MAX_CHUNK_SOURCE_BYTES + 16);
        let md = format!("# Head\n\n{big}\n\n# Tail\n\nEND_SENTINEL\n");
        let cancel = CancelToken::new();
        let idx = build_markdown_index(&md, 32 * 1024, 1, &cancel).unwrap();
        assert!(idx.truncated);
        let last = idx.blocks.len() - 1;
        let html = render_markdown_chunk(&md, &idx, last, 1, &cancel)
            .unwrap()
            .html;
        assert!(html.contains("END_SENTINEL"), "{html}");
        assert!(idx.headings.iter().any(|h| h.title == "Tail"));
    }

    #[test]
    fn block_count_cap_truncates_and_frontmatter_and_details_survive() {
        let mut md =
            String::from("---\ntitle: T\n---\n\n<details>\n\nHidden body.\n\n</details>\n\n");
        for i in 0..(MAX_MD_INDEX_BLOCKS + 5) {
            md.push_str(&format!("para {i}\n\n---\n\n"));
        }
        let cancel = CancelToken::new();
        let idx = build_markdown_index(&md, 1, 1, &cancel).unwrap();
        assert!(idx.truncated);
        assert_eq!(idx.blocks.len(), MAX_MD_INDEX_BLOCKS);
        let first = render_markdown_chunk(&md, &idx, 0, 1, &cancel)
            .unwrap()
            .html;
        assert!(first.contains("title") || first.contains('T'), "{first}");
        // The details container and its body share one chunk.
        let details = idx
            .blocks
            .iter()
            .position(|b| md[b.byte_start..b.byte_end].contains("<details>"))
            .unwrap();
        assert!(
            md[idx.blocks[details].byte_start..idx.blocks[details].byte_end]
                .contains("Hidden body."),
            "{:?}",
            &md[idx.blocks[details].byte_start..idx.blocks[details].byte_end]
        );
    }

    #[test]
    fn synthetic_many_blocks_render_every_sentinel_exactly_once_to_end() {
        let mut md = String::new();
        for i in 0..300 {
            md.push_str(&format!("# Section {i}\n\nSENTINEL_{i} body.\n\n"));
        }
        let cancel = CancelToken::new();
        let idx = build_markdown_index(&md, 256, 1, &cancel).unwrap();
        assert!(!idx.truncated);
        let mut all = String::new();
        for b in 0..idx.blocks.len() {
            all.push_str(
                &render_markdown_chunk(&md, &idx, b, 1, &cancel)
                    .unwrap()
                    .html,
            );
        }
        for i in 0..300 {
            assert_eq!(
                all.matches(&format!("SENTINEL_{i} ")).count(),
                1,
                "sentinel {i}"
            );
        }
        // Multi-block request over the cap clamps instead of failing.
        let clamped = render_markdown_chunk(&md, &idx, 0, idx.blocks.len(), &cancel).unwrap();
        assert!(clamped.block_count >= 1 && clamped.block_count <= idx.blocks.len());
    }

    #[test]
    fn honors_cancel_token_during_index_and_chunk_render() {
        let md = "# Heading\n\nBody text.\n";
        let cancelled = CancelToken::new();
        cancelled.cancel();
        assert!(build_markdown_index(md, 16, 1, &cancelled).is_none());

        let idx = build_markdown_index(md, 16, 1, &CancelToken::new()).expect("index");
        assert!(render_markdown_chunk(md, &idx, 0, 1, &cancelled).is_none());
        let re = regex::Regex::new("Body").unwrap();
        assert!(search_chunks(&idx, &re, &cancelled, |a, b| md
            .get(a..b)
            .map(str::to_owned))
        .is_none());
    }

    #[test]
    fn cross_chunk_eqref_is_clickable_and_anchors_map_to_owning_blocks() {
        let md = "$$\\begin{equation} a=b \\label{eq:a} \\end{equation}$$\n\n---\n\nSee $\\eqref{eq:a}$ and note[^fn].\n\n---\n\n<a name=\"sec-end\"></a>\n\n<div id=\"raw-box\">ok</div>\n\n[^fn]: Footnote needle.\n";
        let cancel = CancelToken::new();
        let idx = build_markdown_index(md, 1, 1, &cancel).unwrap();
        let eq_anchor = idx
            .anchors
            .iter()
            .find(|a| a.id == "ov-md-math-eq:a")
            .expect("eq anchor");
        let fnref_anchor = idx
            .anchors
            .iter()
            .find(|a| a.id == "ov-md-fnref-1")
            .expect("fnref anchor");
        let fndef_anchor = idx
            .anchors
            .iter()
            .find(|a| a.id == "ov-md-fn-1")
            .expect("fn anchor");
        let raw_name = idx
            .anchors
            .iter()
            .find(|a| a.id == "ov-md-user-sec-end")
            .expect("raw name");
        let raw_id = idx
            .anchors
            .iter()
            .find(|a| a.id == "ov-md-user-raw-box")
            .expect("raw id");
        assert_eq!(fnref_anchor.block_id, fndef_anchor.block_id);
        assert!(eq_anchor.block_id < fnref_anchor.block_id);
        assert!(raw_name.block_id > fnref_anchor.block_id);
        assert!(raw_id.block_id >= raw_name.block_id);

        let use_block = fnref_anchor.block_id as usize;
        let html = render_markdown_chunk(md, &idx, use_block, 1, &cancel)
            .unwrap()
            .html;
        assert!(
            html.contains(r##"href="#ov-md-math-eq:a""##),
            "expected clickable cross-chunk eqref anchor in: {html}"
        );
        assert!(html.contains("(1)"), "{html}");

        // Search finds footnote needle in the referencing block, skipping math labels.
        let re = regex::RegexBuilder::new("needle")
            .case_insensitive(true)
            .build()
            .unwrap();
        let res =
            search_chunks(&idx, &re, &cancel, |a, b| md.get(a..b).map(str::to_owned)).unwrap();
        assert_eq!(res.total_hits, 1);
        assert_eq!(res.hits[0].block_id, fnref_anchor.block_id);
        assert_eq!(res.hits[0].block_hit_index, 0);
        assert!(!res.truncated);
    }

    #[test]
    fn cross_chunk_search_skips_math_blocks_and_caps_at_max_hits() {
        let mut md = String::from(
            "$$\\begin{equation} NEEDLE = 1 \\end{equation}$$\n\n```math\nNEEDLE = 2\n```\n\n",
        );
        for i in 0..4 {
            md.push_str(&format!("Paragraph {i} "));
            for _ in 0..600 {
                md.push_str("NEEDLE ");
            }
            md.push_str("\n\n---\n\n");
        }
        let cancel = CancelToken::new();
        let idx = build_markdown_index(&md, 1, 9, &cancel).unwrap();
        let re = regex::Regex::new("NEEDLE").unwrap();
        let res =
            search_chunks(&idx, &re, &cancel, |a, b| md.get(a..b).map(str::to_owned)).unwrap();
        assert_eq!(res.hits.len(), MAX_MD_SEARCH_HITS);
        assert_eq!(res.total_hits, MAX_MD_SEARCH_HITS);
        assert!(res.truncated);
        assert_eq!(res.render_epoch, 9);
        // Math blocks at block 0 and block 1 must NOT produce hits.
        assert!(
            res.hits[0].block_id >= 2,
            "first hit was in block {}",
            res.hits[0].block_id
        );
    }
}
