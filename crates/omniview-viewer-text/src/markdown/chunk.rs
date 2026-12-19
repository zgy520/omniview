//! Segmented Markdown indexing and consistent chunk rendering (`MD-01` / `MD-02`, ADR-014).
//!
//! Splits Markdown strictly at top-level CommonMark block boundaries (`tag_depth == 0`) so
//! fenced code blocks, tables, blockquotes, lists, and `$$` math blocks are never cut in half.
//! Carries a whole-document heading/slug index plus reference-link, footnote, and LaTeX macro
//! context so every rendered chunk stays faithful to whole-document rendering.

use super::slug::SlugRegistry;
use super::source_map::LineIndex;
use omniview_core::CancelToken;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};

pub(crate) const MAX_CHUNK_SOURCE_BYTES: usize = 1024 * 1024;
const CANCEL_CHECK_INTERVAL: usize = 1024;
pub const DEFAULT_MD_CHUNK_TARGET_BYTES: usize = 32 * 1024;
pub const MAX_MD_INDEX_BLOCKS: usize = 2_048;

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
    pub is_footnote: bool,
}

#[derive(Debug, Clone)]
pub struct MdDocumentIndex {
    pub blocks: Vec<MdBlockDescriptor>,
    pub headings: Vec<MdHeadingIndex>,
    pub shared_defs: Vec<MdSharedDefSpan>,
    // Cache a bounded prefix of shared definitions to avoid reopening the source per footnote.
    cached_defs: Vec<Box<str>>,
    pub ref_link_defs: String,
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

fn is_macro_definition_text(text: &str) -> bool {
    text.contains("\\newcommand")
        || text.contains("\\renewcommand")
        || text.contains("\\providecommand")
        || text.contains("\\def\\")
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
    let (_, body) = super::extract_yaml_frontmatter(clean_source);
    let body_offset = source.len() - body.len();

    let mut slugs = SlugRegistry::default();
    let mut headings = Vec::new();
    let mut heading_count: usize = 0;
    let mut open_heading: Option<(u16, usize, String)> = None;

    let mut shared_defs = Vec::new();
    let mut tag_depth: usize = 0;
    let mut current_top_start: Option<usize> = None;
    let mut current_top_is_footnote = false;
    let mut current_top_math_text = String::new();
    let mut top_blocks: Vec<(usize, usize)> = Vec::new();
    let mut top_block_headings: Vec<usize> = Vec::new();
    let mut pending_heading_offset = 0usize;

    let parser = Parser::new_ext(body, md_options());
    let ref_link_defs: String = {
        let mut defs = Vec::new();
        for (label, link_def) in parser.reference_definitions().iter() {
            let dest = link_def.dest.as_ref();
            let title_part = match link_def.title.as_deref() {
                Some(t) if !t.is_empty() => format!(" \"{}\"", t.replace('"', "\\\"")),
                _ => String::new(),
            };
            defs.push(format!("[{label}]: <{dest}>{title_part}"));
        }
        defs.join("\n")
    };

    for (ev_idx, (event, range)) in parser.into_offset_iter().enumerate() {
        if ev_idx.is_multiple_of(CANCEL_CHECK_INTERVAL) && cancel.is_cancelled() {
            return None;
        }
        let abs_start = body_offset + range.start;
        let abs_end = body_offset + range.end;

        if tag_depth == 0 {
            match &event {
                Event::Start(Tag::FootnoteDefinition(_)) => {
                    current_top_start = Some(abs_start);
                    current_top_is_footnote = true;
                    current_top_math_text.clear();
                    pending_heading_offset = heading_count;
                }
                Event::Start(_) => {
                    current_top_start = Some(abs_start);
                    current_top_is_footnote = false;
                    current_top_math_text.clear();
                    pending_heading_offset = heading_count;
                }
                Event::Rule | Event::Html(_) => {
                    top_blocks.push((abs_start, abs_end));
                    top_block_headings.push(heading_count);
                }
                _ => {}
            }
        }

        match &event {
            Event::Start(Tag::Heading { level, .. }) => {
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
                        block_id: 0, // resolved once top-level blocks are grouped into chunks
                    });
                    heading_count += 1;
                }
            }
            Event::Text(t) | Event::Code(t) => {
                if let Some((_, _, title)) = open_heading.as_mut() {
                    title.push_str(t);
                }
                if is_macro_definition_text(t) {
                    current_top_math_text.push_str(t);
                }
            }
            Event::DisplayMath(t) | Event::InlineMath(t) if is_macro_definition_text(t) => {
                current_top_math_text.push_str(t);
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
                        if current_top_is_footnote || !current_top_math_text.is_empty() {
                            shared_defs.push(MdSharedDefSpan {
                                byte_start: start,
                                byte_end: end,
                                is_footnote: current_top_is_footnote,
                            });
                        }
                        top_blocks.push((start, end));
                        top_block_headings.push(pending_heading_offset);
                        current_top_is_footnote = false;
                        current_top_math_text.clear();
                    }
                }
            }
            _ => {}
        }
    }

    // Group consecutive top-level blocks into target-sized chunks without splitting any block.
    let mut blocks = Vec::new();
    let mut truncated = false;
    let mut i = 0usize;
    while i < top_blocks.len() {
        if blocks.len() >= MAX_MD_INDEX_BLOCKS {
            truncated = true;
            break;
        }
        let chunk_start = top_blocks[i].0;
        let heading_offset = top_block_headings[i];
        let mut chunk_end = top_blocks[i].1;
        i += 1;
        while i < top_blocks.len() && chunk_end.saturating_sub(chunk_start) < target {
            if top_blocks[i].1 - chunk_start > MAX_CHUNK_SOURCE_BYTES {
                break;
            }
            chunk_end = top_blocks[i].1;
            i += 1;
        }
        if chunk_end - chunk_start > MAX_CHUNK_SOURCE_BYTES {
            truncated = true;
            break;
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
        headings.retain(|h| blocks.last().is_some_and(|b| h.line <= b.line_end));
    }
    // Assign owning chunk `block_id` to every heading.
    for h in &mut headings {
        let pos = blocks.partition_point(|b| b.line_end < h.line);
        h.block_id = blocks
            .get(pos)
            .map(|b| b.block_id)
            .unwrap_or_else(|| blocks.len().saturating_sub(1) as u32);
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
            break;
        }
        remaining -= cost;
        cached_defs.push(Box::from(text));
    }
    Some(MdDocumentIndex {
        cached_defs,
        blocks,
        headings,
        shared_defs,
        ref_link_defs,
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
    let end_idx = block_start
        .saturating_add(block_count)
        .min(index.blocks.len());
    let byte_start = index.blocks[block_start].byte_start;
    let byte_end = index.blocks[end_idx - 1].byte_end;

    if byte_end - byte_start > MAX_CHUNK_SOURCE_BYTES {
        return None;
    }
    let mut input = read(byte_start, byte_end)?;
    for (i, def) in index.shared_defs.iter().enumerate() {
        if def.byte_start >= byte_start && def.byte_end <= byte_end {
            continue;
        }
        if cancel.is_cancelled()
            || input.len() + def.byte_end - def.byte_start > 2 * MAX_CHUNK_SOURCE_BYTES
        {
            return None;
        }
        input.push_str("\n\n");
        if let Some(text) = index.cached_defs.get(i) {
            input.push_str(text);
        } else {
            input.push_str(&read(def.byte_start, def.byte_end)?);
        }
    }
    if !index.ref_link_defs.is_empty() {
        input.push_str("\n\n");
        input.push_str(&index.ref_link_defs);
    }
    let heading_start = index.blocks[block_start].heading_offset;
    let heading_end = index
        .blocks
        .get(end_idx)
        .map_or(index.headings.len(), |b| b.heading_offset);
    let html = super::render_at_line(
        &input,
        Some(cancel),
        false,
        index.blocks[block_start].line_start,
        Some(index.headings.get(heading_start..heading_end)?),
    )?;
    Some(MdChunkRenderResult {
        block_start,
        block_count: end_idx - block_start,
        render_epoch: index.render_epoch,
        html,
        truncated: index.truncated,
    })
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
        assert!(!idx.cached_defs.is_empty());
    }

    #[test]
    fn honors_cancel_token_during_index_and_chunk_render() {
        let md = "# Heading\n\nBody text.\n";
        let cancelled = CancelToken::new();
        cancelled.cancel();
        assert!(build_markdown_index(md, 16, 1, &cancelled).is_none());

        let idx = build_markdown_index(md, 16, 1, &CancelToken::new()).expect("index");
        assert!(render_markdown_chunk(md, &idx, 0, 1, &cancelled).is_none());
    }
}
