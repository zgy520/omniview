pub mod drawing;
pub mod numbering;
pub mod styles;
pub mod table;

use crate::archive::{
    normalize_ooxml_target, read_zip_text_limited, sanitize_office_html, validate_zip_archive,
    LazyMediaStore, MAX_TEXT_ENTRY_BYTES,
};
use crate::docx::numbering::{ListStack, NumberingRegistry};
use crate::docx::styles::{
    attr_local, child_named, parse_ppr, parse_rpr, RunStyle, StyleRegistry, VertAlign,
};
use crate::docx::table::render_table;
use crate::{BoxedReadSeek, DocxOutlineItem, DocxPageLayout};
use omniview_core::{AppError, ResourceHandle, TextChunk};
use roxmltree::{Document, Node};
use std::collections::HashMap;
use std::io::{BufReader, Read, Seek};
use std::sync::{Arc, Mutex};
use zip::ZipArchive;

/// Hard cap for resident rendered HTML; larger documents re-render on demand.
const MAX_CACHED_HTML_BYTES: usize = 16 * 1024 * 1024;
const DOCX_BLOCK_TARGET_ELEMS: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocxBlockDescriptor {
    pub block_id: u32,
    pub elem_start: usize,
    pub elem_end: usize,
    pub para_start: u32,
    pub para_end: u32,
    pub estimated_height_px: u32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocxChunkRenderResult {
    pub block_start: usize,
    pub block_count: usize,
    pub html: String,
}

struct ChunkSource {
    xml: String,
    styles: StyleRegistry,
    numbering: NumberingRegistry,
    rels: HashMap<String, String>,
    footnotes: HashMap<String, String>,
    endnotes: HashMap<String, String>,
    header: String,
    footer: String,
}

struct BodyIndex {
    blocks: Vec<DocxBlockDescriptor>,
    ranges: Vec<std::ops::Range<usize>>,
    outline: Vec<DocxOutlineItem>,
    wrapper: String,
}

pub struct DocxDoc {
    chunk_source: Mutex<Option<Arc<ChunkSource>>>,
    ranges: Vec<std::ops::Range<usize>>,
    wrapper: String,
    parts: (Option<String>, Option<String>),
    resource: Arc<dyn ResourceHandle>,
    html_cache: Mutex<Option<Arc<[u8]>>>,
    /// Single-flight gate: concurrent read_html callers share one render.
    render_gate: Mutex<()>,
    pub outline: Vec<DocxOutlineItem>,
    pub blocks: Vec<DocxBlockDescriptor>,
    pub page_layout: Option<DocxPageLayout>,
    pub has_complex_elements: bool,
    pub complex_element_reasons: Vec<String>,
    pub media: LazyMediaStore,
}

pub struct DocxRenderCtx<'a> {
    pub styles: &'a StyleRegistry,
    pub numbering: &'a NumberingRegistry,
    pub rels_map: &'a HashMap<String, String>,
    pub used_media_ids: &'a mut HashMap<String, String>,
    pub footnotes: &'a HashMap<String, String>,
    pub endnotes: &'a HashMap<String, String>,
    pub used_footnotes: &'a mut Vec<(String, String)>,
    pub para_idx: u32,
    pub emit_empty_paragraphs: bool,
    pub in_shape_textbox: bool,
    pub next_grad_id: u32,
}

impl DocxDoc {
    pub fn open(resource: Arc<dyn ResourceHandle>) -> Result<Self, AppError> {
        let reader = resource.open_seekable_reader()?;
        let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
            .map_err(|_| AppError::corrupted_document("invalid docx zip archive"))?;

        let validation = validate_zip_archive(&mut archive)?;

        let doc_xml =
            read_zip_text_limited(&mut archive, "word/document.xml", MAX_TEXT_ENTRY_BYTES)?;
        let styles = StyleRegistry::load(&mut archive);

        let parsed = Document::parse(&doc_xml)
            .map_err(|_| AppError::corrupted_document("malformed word/document.xml"))?;

        let Some(body) = parsed
            .descendants()
            .find(|n| n.is_element() && n.tag_name().name() == "body")
        else {
            return Err(AppError::corrupted_document("missing word/body"));
        };

        let mut complex_reasons: std::collections::BTreeSet<String> =
            validation.complex_reasons.into_iter().collect();
        for node in parsed.descendants().filter(|n| n.is_element()) {
            match node.tag_name().name() {
                "txbxContent" | "AlternateContent" => {
                    complex_reasons.insert("text_boxes".to_string());
                }
                "oMath" | "oMathPara" => {
                    complex_reasons.insert("math".to_string());
                }
                "commentReference" | "commentRangeStart" | "commentRangeEnd" => {
                    complex_reasons.insert("comments".to_string());
                }
                "ins" | "del" | "moveFrom" | "moveTo" => {
                    complex_reasons.insert("tracked_changes".to_string());
                }
                "chart" => {
                    complex_reasons.insert("charts".to_string());
                }
                "relIds" => {
                    complex_reasons.insert("smartart".to_string());
                }
                _ => {}
            }
        }
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index(i) {
                let name = entry.name();
                if name.starts_with("word/charts/") {
                    complex_reasons.insert("charts".to_string());
                } else if name.starts_with("word/comments") {
                    complex_reasons.insert("comments".to_string());
                } else if name.starts_with("word/diagrams/") {
                    complex_reasons.insert("smartart".to_string());
                } else if name.starts_with("word/embeddings/") {
                    complex_reasons.insert("ole_objects".to_string());
                }
            }
        }
        let complex_element_reasons: Vec<String> = complex_reasons.into_iter().collect();
        let has_complex_elements = !complex_element_reasons.is_empty();

        let page_layout = find_sect_pr(body).and_then(parse_page_layout);
        let BodyIndex {
            blocks,
            ranges,
            outline,
            wrapper,
        } = build_body_block_index(body, &styles, &doc_xml)?;
        let parts = find_sect_pr(body)
            .map(extract_header_footer_refs)
            .unwrap_or_default();
        let media = LazyMediaStore::new(Arc::clone(&resource), HashMap::new());

        Ok(Self {
            resource,
            chunk_source: Mutex::new(None),
            ranges,
            wrapper,
            parts,
            html_cache: Mutex::new(None),
            render_gate: Mutex::new(()),
            outline,
            blocks,
            page_layout,
            has_complex_elements,
            complex_element_reasons,
            media,
        })
    }

    pub fn read_html(&self) -> Result<Arc<[u8]>, AppError> {
        {
            let guard = self.html_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(ref bytes) = *guard {
                return Ok(Arc::clone(bytes));
            }
        }
        // Single-flight: serialize renders; waiters reuse the cached result
        // instead of rendering the whole document again.
        let _gate = self.render_gate.lock().unwrap_or_else(|p| p.into_inner());
        {
            let guard = self.html_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(ref bytes) = *guard {
                return Ok(Arc::clone(bytes));
            }
        }
        let (html, used_media_ids) = render_docx_html(&self.resource)?;
        self.media.register_media_paths(used_media_ids);
        if html.len() <= MAX_CACHED_HTML_BYTES {
            let mut guard = self.html_cache.lock().unwrap_or_else(|p| p.into_inner());
            *guard = Some(Arc::clone(&html));
        }
        Ok(html)
    }

    // Keep the bounded source and shared parts only during segmented reading.
    // Concurrent first-window requests share the unzip, and memory pressure can evict it.
    fn chunk_source(&self) -> Result<Arc<ChunkSource>, AppError> {
        let mut slot = self.chunk_source.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(source) = slot.as_ref() {
            return Ok(Arc::clone(source));
        }
        let reader = self.resource.open_seekable_reader()?;
        let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
            .map_err(|_| AppError::corrupted_document("invalid docx zip archive"))?;
        validate_zip_archive(&mut archive)?;
        let xml = read_zip_text_limited(&mut archive, "word/document.xml", MAX_TEXT_ENTRY_BYTES)?;
        let rels = read_rels_map(&mut archive, "word/_rels/document.xml.rels", "word");
        let styles = StyleRegistry::load(&mut archive);
        let numbering = NumberingRegistry::load(&mut archive);
        let mut media = HashMap::new();
        let mut part = |id: &Option<String>| {
            id.as_ref()
                .and_then(|id| rels.get(id))
                .and_then(|path| {
                    render_header_footer_part(&mut archive, path, &styles, &numbering, &mut media)
                })
                .unwrap_or_default()
        };
        let header = part(&self.parts.0);
        let footer = part(&self.parts.1);
        self.media.register_media_paths(media);
        let source = Arc::new(ChunkSource {
            xml,
            styles,
            numbering,
            rels,
            header,
            footer,
            footnotes: read_notes_map(&mut archive, "word/footnotes.xml", "footnote"),
            endnotes: read_notes_map(&mut archive, "word/endnotes.xml", "endnote"),
        });
        *slot = Some(Arc::clone(&source));
        Ok(source)
    }

    /// Renders a contiguous range of top-level DOCX body blocks (`DOC-01` / ADR-014) without
    /// splitting tables or merged cells, preserving exact `para_idx` numbering for outline jumps.
    pub fn read_html_chunk(
        &self,
        block_start: usize,
        block_count: usize,
        cancel: &omniview_core::CancelToken,
    ) -> Result<DocxChunkRenderResult, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("docx chunk render cancelled"));
        }
        if block_start >= self.blocks.len() || block_count == 0 {
            return Ok(DocxChunkRenderResult {
                block_start,
                block_count: 0,
                html: String::new(),
            });
        }
        let end_idx = block_start
            .saturating_add(block_count)
            .min(self.blocks.len());
        let source = self.chunk_source()?;
        if cancel.is_cancelled() {
            return Err(AppError::internal("docx_cancelled"));
        }
        let range = self.ranges[block_start].start..self.ranges[end_idx - 1].end;
        let body_xml = source
            .xml
            .get(range)
            .ok_or_else(|| AppError::corrupted_document("docx_block_range"))?;
        let fragment = format!("{}{body_xml}</body>", self.wrapper);
        let parsed = Document::parse(&fragment)
            .map_err(|_| AppError::corrupted_document("docx_block_xml"))?;
        let para_start = self.blocks[block_start].para_start;
        let mut used_media_ids: HashMap<String, String> = HashMap::new();
        let mut used_footnotes: Vec<(String, String)> = Vec::new();
        let mut outline = Vec::new();
        let mut raw_html = String::new();
        if block_start == 0 && !source.header.is_empty() {
            raw_html.push_str(&format!(
                r#"<header class="ov-docx-header">{}</header>"#,
                source.header
            ));
        }
        let mut ctx = DocxRenderCtx {
            styles: &source.styles,
            numbering: &source.numbering,
            rels_map: &source.rels,
            used_media_ids: &mut used_media_ids,
            footnotes: &source.footnotes,
            endnotes: &source.endnotes,
            used_footnotes: &mut used_footnotes,
            para_idx: para_start,
            emit_empty_paragraphs: true,
            in_shape_textbox: false,
            next_grad_id: 1,
        };
        let mut list_stack = ListStack::default();
        for child in parsed.root_element().children().filter(|n| n.is_element()) {
            if cancel.is_cancelled() {
                return Err(AppError::internal("docx chunk render cancelled"));
            }
            render_body_element(
                child,
                &mut list_stack,
                &mut outline,
                &mut ctx,
                &mut raw_html,
            );
        }
        list_stack.close_all(&mut raw_html);
        append_notes(&mut raw_html, ctx.used_footnotes);
        if end_idx == self.blocks.len() && !source.footer.is_empty() {
            raw_html.push_str(&format!(
                r#"<footer class="ov-docx-footer">{}</footer>"#,
                source.footer
            ));
        }
        self.media.register_media_paths(used_media_ids);
        let clean_html = sanitize_office_html(&raw_html);
        Ok(DocxChunkRenderResult {
            block_start,
            block_count: end_idx - block_start,
            html: clean_html,
        })
    }

    pub fn trim_caches(&self) {
        *self.chunk_source.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.html_cache.lock().unwrap_or_else(|p| p.into_inner()) = None;
        self.media.trim_caches();
    }

    #[cfg(test)]
    pub(crate) fn is_html_cached(&self) -> bool {
        self.html_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some()
    }

    pub fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        const CHUNK_TARGET_BYTES: usize = 16 * 1024;
        let cached_html = {
            self.html_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .as_ref()
                .map(Arc::clone)
        };
        let Some(html_bytes) = cached_html else {
            return stream_docx_body_xml_text(self.resource.as_ref(), CHUNK_TARGET_BYTES, sink);
        };
        let html = std::str::from_utf8(&html_bytes)
            .map_err(|_| AppError::corrupted_document("docx html is not valid utf-8"))?;

        let mut plain = String::new();
        let mut cursor = 0usize;
        let mut byte_offset = 0u64;

        while let Some(rel_lt) = html[cursor..].find('<') {
            let abs_lt = cursor + rel_lt;
            if abs_lt > cursor {
                append_unescaped_html(&html[cursor..abs_lt], &mut plain);
            }
            let Some(rel_gt) = html[abs_lt..].find('>') else {
                cursor = html.len();
                break;
            };
            let abs_gt = abs_lt + rel_gt;
            let tag_inner = html[abs_lt + 1..abs_gt].trim();
            let tag_name = tag_inner
                .trim_start_matches('/')
                .split(|c: char| c.is_ascii_whitespace() || c == '/')
                .next()
                .unwrap_or("");
            let is_closing_or_br =
                tag_inner.starts_with('/') || tag_name.eq_ignore_ascii_case("br");
            if is_closing_or_br
                && matches!(
                    tag_name.to_ascii_lowercase().as_str(),
                    "p" | "h1"
                        | "h2"
                        | "h3"
                        | "h4"
                        | "h5"
                        | "h6"
                        | "li"
                        | "tr"
                        | "br"
                        | "header"
                        | "footer"
                        | "blockquote"
                )
            {
                if !plain.is_empty() && !plain.ends_with('\n') {
                    plain.push('\n');
                }
            } else if is_closing_or_br
                && (tag_name.eq_ignore_ascii_case("td") || tag_name.eq_ignore_ascii_case("th"))
                && !plain.is_empty()
                && !plain.ends_with('\t')
                && !plain.ends_with('\n')
            {
                plain.push('\t');
            }
            if plain.len() >= CHUNK_TARGET_BYTES {
                let text = std::mem::take(&mut plain);
                let len = text.len() as u64;
                sink(TextChunk { text, byte_offset })?;
                byte_offset += len;
            }
            cursor = abs_gt + 1;
        }
        if cursor < html.len() {
            append_unescaped_html(&html[cursor..], &mut plain);
        }

        let trimmed = plain.trim();
        if !trimmed.is_empty() {
            sink(TextChunk {
                text: trimmed.to_string(),
                byte_offset,
            })?;
        }
        Ok(())
    }
}

type RenderedDocxHtml = (Arc<[u8]>, HashMap<String, String>);

// roxmltree validates the XML first. Its positions feature is disabled for all
// formats, so collect only body-child offsets instead of retaining every node.
fn body_child_ranges(xml: &str, body_depth: usize) -> Option<Vec<std::ops::Range<usize>>> {
    let mut ranges = Vec::new();
    let mut depth = 0usize;
    let mut inside = false;
    let mut start = 0;
    let mut cursor = 0;
    while let Some(offset) = xml[cursor..].find('<') {
        let pos = cursor + offset;
        let tag = &xml[pos..];
        let terminator = if tag.starts_with("<!--") {
            Some("-->")
        } else if tag.starts_with("<![CDATA[") {
            Some("]]>")
        } else if tag.starts_with("<?") {
            Some("?>")
        } else {
            None
        };
        if let Some(end) = terminator {
            cursor = pos + tag.find(end)? + end.len();
            continue;
        }
        let mut quote = None;
        let end = tag.bytes().position(|b| {
            if let Some(q) = quote {
                if b == q {
                    quote = None;
                }
            } else if matches!(b, b'"' | b'\'') {
                quote = Some(b);
            } else if b == b'>' {
                return true;
            }
            false
        })?;
        cursor = pos + end + 1;
        if tag.starts_with("</") {
            depth = depth.checked_sub(1)?;
            if inside && depth < body_depth {
                return Some(ranges);
            }
        } else {
            if inside && depth == body_depth {
                start = pos;
            }
            if !tag[..end].ends_with('/') {
                depth += 1;
                if !inside && depth == body_depth {
                    let name = tag[1..end].split_whitespace().next()?;
                    inside = name.rsplit(':').next() == Some("body");
                    continue;
                }
            }
        }
        if inside && depth == body_depth {
            ranges.push(start..cursor);
        }
    }
    None
}

fn build_body_block_index(
    body: Node<'_, '_>,
    styles: &StyleRegistry,
    xml: &str,
) -> Result<BodyIndex, AppError> {
    let mut outline = Vec::new();
    let mut ranges = Vec::new();
    // Retain inherited namespace bindings so each byte range parses independently.
    let mut wrapper = String::from("<body");
    for ns in body.namespaces() {
        wrapper.push_str(" xmlns");
        if let Some(prefix) = ns.name() {
            wrapper.push(':');
            wrapper.push_str(prefix);
        }
        wrapper.push_str("=\"");
        wrapper.push_str(&escape_html_text(ns.uri()).replace('"', "&quot;"));
        wrapper.push('"');
    }
    wrapper.push('>');
    let mut blocks = Vec::new();
    let children: Vec<_> = body.children().filter(|n| n.is_element()).collect();
    let offsets = if children.is_empty() {
        Vec::new()
    } else {
        body_child_ranges(xml, body.ancestors().filter(Node::is_element).count())
            .filter(|v| v.len() == children.len())
            .ok_or_else(|| AppError::corrupted_document("docx_body_index"))?
    };
    let mut idx = 0usize;
    let mut para_cursor: u32 = 0;

    while idx < children.len() {
        let elem_start = idx;
        let para_start = para_cursor;
        let mut est_height: u32 = 0;
        while idx < children.len() && idx - elem_start < DOCX_BLOCK_TARGET_ELEMS {
            let child = children[idx];
            scan_body_element_outline(child, styles, &mut para_cursor, &mut outline);
            match child.tag_name().name() {
                "p" => {
                    est_height = est_height.saturating_add(28);
                }
                "tbl" => {
                    let rows = child
                        .children()
                        .filter(|n| n.is_element() && n.tag_name().name() == "tr")
                        .count();
                    est_height = est_height.saturating_add((rows.max(1) as u32).saturating_mul(32));
                }
                _ => {
                    est_height = est_height.saturating_add(24);
                }
            }
            idx += 1;
        }
        ranges.push(offsets[elem_start].start..offsets[idx - 1].end);
        blocks.push(DocxBlockDescriptor {
            block_id: blocks.len() as u32,
            elem_start,
            elem_end: idx,
            para_start,
            para_end: para_cursor,
            estimated_height_px: est_height.max(48),
        });
    }
    Ok(BodyIndex {
        blocks,
        ranges,
        outline,
        wrapper,
    })
}

fn render_docx_html(resource: &Arc<dyn ResourceHandle>) -> Result<RenderedDocxHtml, AppError> {
    let reader = resource.open_seekable_reader()?;
    let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
        .map_err(|_| AppError::corrupted_document("invalid docx zip archive"))?;

    validate_zip_archive(&mut archive)?;

    let doc_xml = read_zip_text_limited(&mut archive, "word/document.xml", MAX_TEXT_ENTRY_BYTES)?;
    let rels_map = read_rels_map(&mut archive, "word/_rels/document.xml.rels", "word");
    let styles = StyleRegistry::load(&mut archive);
    let numbering = NumberingRegistry::load(&mut archive);
    let footnotes = read_notes_map(&mut archive, "word/footnotes.xml", "footnote");
    let endnotes = read_notes_map(&mut archive, "word/endnotes.xml", "endnote");

    let parsed = Document::parse(&doc_xml)
        .map_err(|_| AppError::corrupted_document("malformed word/document.xml"))?;

    let Some(body) = parsed
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "body")
    else {
        return Err(AppError::corrupted_document("missing word/body"));
    };

    let sect_pr = find_sect_pr(body);
    let (header_rel_id, footer_rel_id) = sect_pr
        .map(extract_header_footer_refs)
        .unwrap_or((None, None));

    let mut used_media_ids: HashMap<String, String> = HashMap::new();
    let mut used_footnotes: Vec<(String, String)> = Vec::new();
    let mut outline = Vec::new();
    let mut raw_html = String::with_capacity(doc_xml.len().min(65536));

    // Optional header
    if let Some(hdr_rid) = header_rel_id {
        if let Some(hdr_part) = rels_map.get(&hdr_rid) {
            if let Some(hdr_html) = render_header_footer_part(
                &mut archive,
                hdr_part,
                &styles,
                &numbering,
                &mut used_media_ids,
            ) {
                raw_html.push_str("<header class=\"ov-docx-header\">");
                raw_html.push_str(&hdr_html);
                raw_html.push_str("</header>");
            }
        }
    }

    let mut ctx = DocxRenderCtx {
        styles: &styles,
        numbering: &numbering,
        rels_map: &rels_map,
        used_media_ids: &mut used_media_ids,
        footnotes: &footnotes,
        endnotes: &endnotes,
        used_footnotes: &mut used_footnotes,
        para_idx: 0,
        emit_empty_paragraphs: true,
        in_shape_textbox: false,
        next_grad_id: 1,
    };

    let mut list_stack = ListStack::default();
    for child in body.children().filter(|n| n.is_element()) {
        render_body_element(
            child,
            &mut list_stack,
            &mut outline,
            &mut ctx,
            &mut raw_html,
        );
    }
    list_stack.close_all(&mut raw_html);

    append_notes(&mut raw_html, ctx.used_footnotes);

    // Optional footer
    if let Some(ftr_rid) = footer_rel_id {
        if let Some(ftr_part) = rels_map.get(&ftr_rid) {
            if let Some(ftr_html) = render_header_footer_part(
                &mut archive,
                ftr_part,
                &styles,
                &numbering,
                &mut used_media_ids,
            ) {
                raw_html.push_str("<footer class=\"ov-docx-footer\">");
                raw_html.push_str(&ftr_html);
                raw_html.push_str("</footer>");
            }
        }
    }

    let clean_html = sanitize_office_html(&raw_html);
    Ok((
        Arc::from(clean_html.into_bytes().into_boxed_slice()),
        used_media_ids,
    ))
}

fn append_notes(raw_html: &mut String, notes: &[(String, String)]) {
    if !notes.is_empty() {
        raw_html.push_str("<section class=\"ov-docx-footnotes\"><hr/><ol>");
        for (note_id, note_text) in notes.iter() {
            raw_html.push_str(&format!(
                "<li id=\"ov-fn-{}\">{}</li>",
                escape_html_text(note_id),
                escape_html_text(note_text)
            ));
        }
        raw_html.push_str("</ol></section>");
    }
}

fn scan_body_element_outline(
    node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    outline: &mut Vec<DocxOutlineItem>,
) {
    match node.tag_name().name() {
        "p" => scan_paragraph_outline(node, styles, para_idx, Some(outline)),
        "tbl" => scan_table_outline(node, styles, para_idx),
        "sdt" => {
            if let Some(content) = child_named(node, "sdtContent") {
                for inner in content.children().filter(|n| n.is_element()) {
                    scan_body_element_outline(inner, styles, para_idx, outline);
                }
            }
        }
        "ins" => {
            for inner in node.children().filter(|n| n.is_element()) {
                scan_body_element_outline(inner, styles, para_idx, outline);
            }
        }
        _ => {}
    }
}

fn scan_paragraph_outline(
    p_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    outline: Option<&mut Vec<DocxOutlineItem>>,
) {
    let idx = *para_idx;
    *para_idx += 1;

    let ppr = child_named(p_node, "pPr");
    let pstyle_id = ppr
        .and_then(|p| child_named(p, "pStyle"))
        .and_then(|n| attr_local(n, "val"));
    let mut para_style = styles.resolve_para_style(pstyle_id);
    if let Some(ppr_node) = ppr {
        para_style.apply_overlay(&parse_ppr(ppr_node, &styles.theme));
    }

    let mut plain_text = String::new();
    scan_p_children_outline(p_node, styles, para_idx, &mut plain_text);

    if let Some(out) = outline {
        if let Some(level) = para_style.heading_level {
            let lvl = level.clamp(1, 6);
            let title_trimmed = plain_text.trim().to_string();
            if !title_trimmed.is_empty() {
                out.push(DocxOutlineItem {
                    title: title_trimmed,
                    level: lvl,
                    paragraph_index: idx,
                });
            }
        }
    }
}

fn scan_p_children_outline(
    node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_text: &mut String,
) {
    for child in node.children().filter(|n| n.is_element()) {
        match child.tag_name().name() {
            "r" => scan_run_outline(child, styles, para_idx, plain_text),
            "hyperlink" => {
                for inner in child.children().filter(|n| n.is_element()) {
                    if inner.tag_name().name() == "r" {
                        scan_run_outline(inner, styles, para_idx, plain_text);
                    }
                }
            }
            "AlternateContent" => scan_alt_content_outline(child, styles, para_idx, plain_text),
            "ins" => scan_p_children_outline(child, styles, para_idx, plain_text),
            "sdt" => {
                if let Some(content) = child_named(child, "sdtContent") {
                    scan_p_children_outline(content, styles, para_idx, plain_text);
                }
            }
            _ => {}
        }
    }
}

fn scan_run_outline(
    run_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_accum: &mut String,
) {
    for child in run_node.children().filter(|n| n.is_element()) {
        match child.tag_name().name() {
            "t" => {
                if let Some(txt) = child.text() {
                    plain_accum.push_str(txt);
                }
            }
            "tab" => plain_accum.push(' '),
            "AlternateContent" => scan_alt_content_outline(child, styles, para_idx, plain_accum),
            "drawing" => scan_drawing_outline(child, styles, para_idx, plain_accum),
            "pict" => scan_pict_outline(child, styles, para_idx, plain_accum),
            _ => {}
        }
    }
}

fn scan_alt_content_outline(
    alt_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_accum: &mut String,
) {
    let mut rendered_choice = false;
    for choice in alt_node
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "Choice")
    {
        let mut choice_has_content = false;
        for ch in choice.children().filter(|n| n.is_element()) {
            match ch.tag_name().name() {
                "drawing" if scan_drawing_outline_nonempty(ch, styles, para_idx, plain_accum) => {
                    choice_has_content = true;
                }
                "pict" if scan_pict_outline_nonempty(ch, styles, para_idx, plain_accum) => {
                    choice_has_content = true;
                }
                _ => {}
            }
        }
        if choice_has_content {
            rendered_choice = true;
            break;
        }
    }
    if !rendered_choice {
        if let Some(fb) = child_named(alt_node, "Fallback") {
            for ch in fb.children().filter(|n| n.is_element()) {
                match ch.tag_name().name() {
                    "drawing" => scan_drawing_outline(ch, styles, para_idx, plain_accum),
                    "pict" => scan_pict_outline(ch, styles, para_idx, plain_accum),
                    _ => {}
                }
            }
        }
    }
}

fn scan_drawing_outline(
    drawing_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_accum: &mut String,
) {
    let _ = scan_drawing_outline_nonempty(drawing_node, styles, para_idx, plain_accum);
}

fn scan_drawing_outline_nonempty(
    drawing_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_accum: &mut String,
) -> bool {
    if let Some(wpc_node) = drawing_node
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "wpc")
    {
        scan_wpc_outline(wpc_node, styles, para_idx, plain_accum);
        return true;
    }
    if let Some(wgp_node) = drawing_node
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "wgp")
    {
        scan_wgp_outline(wgp_node, styles, para_idx, plain_accum);
        return true;
    }
    if let Some(wsp_node) = drawing_node
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "wsp")
    {
        scan_wsp_outline(wsp_node, styles, para_idx, plain_accum);
        return true;
    }
    drawing_node
        .descendants()
        .any(|n| n.is_element() && n.tag_name().name() == "blip")
}

fn scan_wpc_outline(
    wpc_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_accum: &mut String,
) {
    for child in wpc_node.children().filter(|n| n.is_element()) {
        match child.tag_name().name() {
            "wsp" => scan_wsp_outline(child, styles, para_idx, plain_accum),
            "wgp" => scan_wgp_outline(child, styles, para_idx, plain_accum),
            _ => {}
        }
    }
}

fn scan_wgp_outline(
    wgp_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_accum: &mut String,
) {
    for child in wgp_node.children().filter(|n| n.is_element()) {
        match child.tag_name().name() {
            "wsp" => scan_wsp_outline(child, styles, para_idx, plain_accum),
            "wgp" => scan_wgp_outline(child, styles, para_idx, plain_accum),
            _ => {}
        }
    }
}

fn scan_wsp_outline(
    wsp_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_accum: &mut String,
) {
    if let Some(tc) = child_named(wsp_node, "txbx").and_then(|tb| child_named(tb, "txbxContent")) {
        for child in tc.children().filter(|n| n.is_element()) {
            match child.tag_name().name() {
                "p" => {
                    for t in child
                        .descendants()
                        .filter(|n| n.is_element() && n.tag_name().name() == "t")
                    {
                        if let Some(txt) = t.text() {
                            plain_accum.push_str(txt);
                        }
                    }
                    scan_paragraph_outline(child, styles, para_idx, None);
                }
                "tbl" => scan_table_outline(child, styles, para_idx),
                _ => {}
            }
        }
    }
}

fn scan_pict_outline(
    pict_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_accum: &mut String,
) {
    let _ = scan_pict_outline_nonempty(pict_node, styles, para_idx, plain_accum);
}

fn scan_pict_outline_nonempty(
    pict_node: Node<'_, '_>,
    styles: &StyleRegistry,
    para_idx: &mut u32,
    plain_accum: &mut String,
) -> bool {
    let mut had = pict_node
        .descendants()
        .any(|n| n.is_element() && n.tag_name().name() == "imagedata");
    for tc in pict_node
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "txbxContent")
    {
        had = true;
        for child in tc.children().filter(|n| n.is_element()) {
            if child.tag_name().name() == "p" {
                scan_paragraph_outline(child, styles, para_idx, None);
            } else if child.tag_name().name() == "tbl" {
                scan_table_outline(child, styles, para_idx);
            }
        }
        for t in tc
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "t")
        {
            if let Some(txt) = t.text() {
                plain_accum.push_str(txt);
            }
        }
    }
    had
}

fn scan_table_outline(tbl_node: Node<'_, '_>, styles: &StyleRegistry, para_idx: &mut u32) {
    let mut header_rows: Vec<Vec<(Node<'_, '_>, bool)>> = Vec::new();
    let mut body_rows: Vec<Vec<(Node<'_, '_>, bool)>> = Vec::new();
    let mut in_leading_headers = true;
    for row_node in tbl_node
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "tr")
    {
        let is_header = child_named(row_node, "trPr")
            .and_then(|trpr| child_named(trpr, "tblHeader"))
            .is_some();
        if !is_header {
            in_leading_headers = false;
        }
        let cells: Vec<(Node<'_, '_>, bool)> = row_node
            .children()
            .filter(|n| n.is_element() && n.tag_name().name() == "tc")
            .map(|tc| {
                let vmerge_cont = child_named(tc, "tcPr")
                    .and_then(|p| child_named(p, "vMerge"))
                    .is_some_and(|vm| {
                        !attr_local(vm, "val").is_some_and(|v| v.eq_ignore_ascii_case("restart"))
                    });
                (tc, vmerge_cont)
            })
            .collect();
        if in_leading_headers && is_header {
            header_rows.push(cells);
        } else {
            body_rows.push(cells);
        }
    }
    for row in header_rows.into_iter().chain(body_rows) {
        for (tc, is_vmerge_cont) in row {
            if is_vmerge_cont {
                continue;
            }
            for child in tc.children().filter(|n| n.is_element()) {
                match child.tag_name().name() {
                    "p" => scan_paragraph_outline(child, styles, para_idx, None),
                    "tbl" => scan_table_outline(child, styles, para_idx),
                    "sdt" => {
                        if let Some(content) = child_named(child, "sdtContent") {
                            for inner in content.children().filter(|n| n.is_element()) {
                                if inner.tag_name().name() == "p" {
                                    scan_paragraph_outline(inner, styles, para_idx, None);
                                } else if inner.tag_name().name() == "tbl" {
                                    scan_table_outline(inner, styles, para_idx);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}

fn stream_docx_body_xml_text(
    resource: &dyn ResourceHandle,
    chunk_target_bytes: usize,
    sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
) -> Result<(), AppError> {
    let reader = resource.open_seekable_reader()?;
    let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
        .map_err(|_| AppError::corrupted_document("invalid docx zip archive"))?;
    let doc_xml = read_zip_text_limited(&mut archive, "word/document.xml", MAX_TEXT_ENTRY_BYTES)?;
    let parsed = Document::parse(&doc_xml)
        .map_err(|_| AppError::corrupted_document("malformed word/document.xml"))?;
    let Some(body) = parsed
        .descendants()
        .find(|n| n.is_element() && n.tag_name().name() == "body")
    else {
        return Err(AppError::corrupted_document("missing word/body"));
    };

    let mut buf = String::new();
    let mut byte_offset = 0u64;
    for child in body.children().filter(|n| n.is_element()) {
        collect_docx_xml_plain_text(child, &mut buf, chunk_target_bytes, &mut byte_offset, sink)?;
    }
    let trimmed = buf.trim();
    if !trimmed.is_empty() {
        sink(TextChunk {
            text: trimmed.to_string(),
            byte_offset,
        })?;
    }
    Ok(())
}

fn flush_plain_chunk_if_needed(
    buf: &mut String,
    chunk_target_bytes: usize,
    byte_offset: &mut u64,
    sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
) -> Result<(), AppError> {
    if buf.len() >= chunk_target_bytes {
        let text = std::mem::take(buf);
        let len = text.len() as u64;
        sink(TextChunk {
            text,
            byte_offset: *byte_offset,
        })?;
        *byte_offset += len;
    }
    Ok(())
}

fn collect_docx_xml_plain_text(
    node: Node<'_, '_>,
    buf: &mut String,
    chunk_target_bytes: usize,
    byte_offset: &mut u64,
    sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
) -> Result<(), AppError> {
    match node.tag_name().name() {
        "t" => {
            if let Some(txt) = node.text() {
                buf.push_str(txt);
            }
        }
        "tab" => buf.push('\t'),
        "br" => buf.push('\n'),
        "AlternateContent" => {
            let mut used_choice = false;
            for choice in node
                .children()
                .filter(|n| n.is_element() && n.tag_name().name() == "Choice")
            {
                let prev_len = buf.len();
                for ch in choice.children().filter(|n| n.is_element()) {
                    collect_docx_xml_plain_text(ch, buf, chunk_target_bytes, byte_offset, sink)?;
                }
                if buf.len() > prev_len || choice.descendants().any(|n| n.is_element()) {
                    used_choice = true;
                    break;
                }
            }
            if !used_choice {
                if let Some(fb) = child_named(node, "Fallback") {
                    for ch in fb.children().filter(|n| n.is_element()) {
                        collect_docx_xml_plain_text(
                            ch,
                            buf,
                            chunk_target_bytes,
                            byte_offset,
                            sink,
                        )?;
                    }
                }
            }
        }
        "p" | "tr" => {
            let start_len = buf.len();
            for ch in node.children().filter(|n| n.is_element()) {
                collect_docx_xml_plain_text(ch, buf, chunk_target_bytes, byte_offset, sink)?;
            }
            if buf.len() > start_len && !buf.ends_with('\n') {
                buf.push('\n');
            }
        }
        "tc" => {
            let start_len = buf.len();
            for ch in node.children().filter(|n| n.is_element()) {
                collect_docx_xml_plain_text(ch, buf, chunk_target_bytes, byte_offset, sink)?;
            }
            if buf.len() > start_len && !buf.ends_with('\t') && !buf.ends_with('\n') {
                buf.push('\t');
            }
        }
        _ => {
            for ch in node.children().filter(|n| n.is_element()) {
                collect_docx_xml_plain_text(ch, buf, chunk_target_bytes, byte_offset, sink)?;
            }
        }
    }
    flush_plain_chunk_if_needed(buf, chunk_target_bytes, byte_offset, sink)
}

fn append_unescaped_html(src: &str, out: &mut String) {
    let mut rest = src;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        if let Some(semi) = after.find(';').filter(|&i| i <= 12) {
            let entity = &after[..semi];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" | "#39" | "#x27" => Some('\''),
                "nbsp" => Some(' '),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
            } else {
                out.push('&');
                out.push_str(entity);
                out.push(';');
            }
            rest = &after[semi + 1..];
        } else {
            out.push('&');
            rest = after;
        }
    }
    out.push_str(rest);
}

fn render_body_element(
    node: Node<'_, '_>,
    list_stack: &mut ListStack,
    outline: &mut Vec<DocxOutlineItem>,
    ctx: &mut DocxRenderCtx<'_>,
    out: &mut String,
) {
    match node.tag_name().name() {
        "p" => render_paragraph_in_ctx(node, list_stack, outline, ctx, out),
        "tbl" => {
            list_stack.close_all(out);
            render_table(node, ctx, out);
        }
        "sdt" => {
            if let Some(content) = child_named(node, "sdtContent") {
                for inner in content.children().filter(|n| n.is_element()) {
                    render_body_element(inner, list_stack, outline, ctx, out);
                }
            }
        }
        "ins" => {
            for inner in node.children().filter(|n| n.is_element()) {
                render_body_element(inner, list_stack, outline, ctx, out);
            }
        }
        _ => {}
    }
}

fn find_sect_pr<'a>(body: Node<'a, 'a>) -> Option<Node<'a, 'a>> {
    if let Some(direct) = child_named(body, "sectPr") {
        return Some(direct);
    }
    body.descendants()
        .rfind(|n| n.is_element() && n.tag_name().name() == "sectPr")
}

fn twips_to_px(twips: f64) -> f64 {
    (twips * 96.0) / 1440.0
}

fn parse_page_layout(sect_pr: Node<'_, '_>) -> Option<DocxPageLayout> {
    let pg_sz = child_named(sect_pr, "pgSz");
    let pg_mar = child_named(sect_pr, "pgMar");
    if pg_sz.is_none() && pg_mar.is_none() {
        return None;
    }
    let w_twips = pg_sz
        .and_then(|n| attr_local(n, "w"))
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(11906.0);
    let h_twips = pg_sz
        .and_then(|n| attr_local(n, "h"))
        .and_then(|s| s.parse::<f64>().ok())
        .unwrap_or(16838.0);
    let landscape = pg_sz
        .and_then(|n| attr_local(n, "orient"))
        .is_some_and(|o| o.eq_ignore_ascii_case("landscape"));

    let margin_top_px = twips_to_px(
        pg_mar
            .and_then(|n| attr_local(n, "top"))
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(1440.0),
    )
    .clamp(12.0, 240.0);
    let margin_right_px = twips_to_px(
        pg_mar
            .and_then(|n| attr_local(n, "right"))
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(1440.0),
    )
    .clamp(12.0, 240.0);
    let margin_bottom_px = twips_to_px(
        pg_mar
            .and_then(|n| attr_local(n, "bottom"))
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(1440.0),
    )
    .clamp(12.0, 240.0);
    let margin_left_px = twips_to_px(
        pg_mar
            .and_then(|n| attr_local(n, "left"))
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(1440.0),
    )
    .clamp(12.0, 240.0);

    Some(DocxPageLayout {
        width_px: twips_to_px(w_twips).clamp(360.0, 1800.0),
        height_px: twips_to_px(h_twips).clamp(360.0, 2400.0),
        margin_top_px,
        margin_right_px,
        margin_bottom_px,
        margin_left_px,
        landscape,
    })
}

fn extract_header_footer_refs(sect_pr: Node<'_, '_>) -> (Option<String>, Option<String>) {
    let mut header_rid = None;
    let mut footer_rid = None;
    for child in sect_pr.children().filter(|n| n.is_element()) {
        match child.tag_name().name() {
            "headerReference" => {
                let kind = attr_local(child, "type").unwrap_or("default");
                if kind == "default" || header_rid.is_none() {
                    header_rid = attr_local(child, "id").map(ToString::to_string);
                }
            }
            "footerReference" => {
                let kind = attr_local(child, "type").unwrap_or("default");
                if kind == "default" || footer_rid.is_none() {
                    footer_rid = attr_local(child, "id").map(ToString::to_string);
                }
            }
            _ => {}
        }
    }
    (header_rid, footer_rid)
}

fn render_header_footer_part<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    part_path: &str,
    styles: &StyleRegistry,
    numbering: &NumberingRegistry,
    used_media_ids: &mut HashMap<String, String>,
) -> Option<String> {
    let xml = read_zip_text_limited(archive, part_path, MAX_TEXT_ENTRY_BYTES).ok()?;
    let doc = Document::parse(&xml).ok()?;
    let part_dir = part_path.rsplit_once('/').map(|(d, _)| d).unwrap_or("word");
    let part_file = part_path
        .rsplit_once('/')
        .map(|(_, f)| f)
        .unwrap_or(part_path);
    let rels_path = format!("{part_dir}/_rels/{part_file}.rels");
    let rels_map = read_rels_map(archive, &rels_path, part_dir);

    let empty_notes = HashMap::new();
    let mut used_notes = Vec::new();
    let mut ctx = DocxRenderCtx {
        styles,
        numbering,
        rels_map: &rels_map,
        used_media_ids,
        footnotes: &empty_notes,
        endnotes: &empty_notes,
        used_footnotes: &mut used_notes,
        para_idx: 100_000,
        emit_empty_paragraphs: false,
        in_shape_textbox: false,
        next_grad_id: 100_000,
    };
    let mut list_stack = ListStack::default();
    let mut dummy_outline = Vec::new();
    let mut out = String::new();
    for child in doc.root_element().children().filter(|n| n.is_element()) {
        render_body_element(
            child,
            &mut list_stack,
            &mut dummy_outline,
            &mut ctx,
            &mut out,
        );
    }
    list_stack.close_all(&mut out);
    if out.trim().is_empty() {
        None
    } else {
        Some(out)
    }
}

fn read_rels_map<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    rels_path: &str,
    base_dir: &str,
) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(xml) = read_zip_text_limited(archive, rels_path, MAX_TEXT_ENTRY_BYTES) else {
        return map;
    };
    let Ok(doc) = Document::parse(&xml) else {
        return map;
    };
    for node in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "Relationship")
    {
        if let (Some(id), Some(target)) = (node.attribute("Id"), node.attribute("Target")) {
            let mode = node.attribute("TargetMode").unwrap_or("");
            if mode.eq_ignore_ascii_case("External") {
                map.insert(id.to_string(), format!("external:{target}"));
            } else if let Some(resolved) = normalize_ooxml_target(base_dir, target) {
                map.insert(id.to_string(), resolved);
            }
        }
    }
    map
}

fn read_notes_map<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    path: &str,
    item_tag: &str,
) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(xml) = read_zip_text_limited(archive, path, MAX_TEXT_ENTRY_BYTES) else {
        return map;
    };
    let Ok(doc) = Document::parse(&xml) else {
        return map;
    };
    for note in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == item_tag)
    {
        let kind = attr_local(note, "type").unwrap_or("");
        if matches!(kind, "separator" | "continuationSeparator") {
            continue;
        }
        let Some(id) = attr_local(note, "id") else {
            continue;
        };
        let mut txt = String::new();
        for t in note
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "t")
        {
            if let Some(s) = t.text() {
                txt.push_str(s);
            }
        }
        let trimmed = txt.trim();
        if !trimmed.is_empty() {
            map.insert(id.to_string(), trimmed.to_string());
        }
    }
    map
}

pub(crate) fn escape_html_text(input: &str) -> String {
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

fn escape_docx_text_preserving_spaces(input: &str, preserve_all_spaces: bool) -> String {
    let chars: Vec<char> = input.chars().collect();
    let len = chars.len();
    let mut out = String::with_capacity(input.len());
    for (idx, &ch) in chars.iter().enumerate() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            ' ' => {
                let prev_space = idx > 0 && chars[idx - 1] == ' ';
                let at_edge = idx == 0 || idx + 1 == len;
                if preserve_all_spaces || prev_space || at_edge {
                    out.push('\u{00A0}');
                } else {
                    out.push(' ');
                }
            }
            c => out.push(c),
        }
    }
    out
}

fn render_alternate_content(
    alt_node: Node<'_, '_>,
    ctx: &mut DocxRenderCtx<'_>,
    plain_accum: &mut String,
    out_has_anchor: &mut bool,
    out: &mut String,
) {
    let mut rendered = false;
    for choice in alt_node
        .children()
        .filter(|n| n.is_element() && n.tag_name().name() == "Choice")
    {
        let mut choice_buf = String::new();
        for ch in choice.children().filter(|n| n.is_element()) {
            match ch.tag_name().name() {
                "drawing" => drawing::render_drawing_element(
                    ch,
                    ctx,
                    plain_accum,
                    out_has_anchor,
                    &mut choice_buf,
                ),
                "pict" => drawing::render_pict_fallback(ch, ctx, plain_accum, &mut choice_buf),
                _ => {}
            }
        }
        if !choice_buf.is_empty() {
            out.push_str(&choice_buf);
            rendered = true;
            break;
        }
    }

    if !rendered {
        if let Some(fb) = child_named(alt_node, "Fallback") {
            for ch in fb.children().filter(|n| n.is_element()) {
                match ch.tag_name().name() {
                    "drawing" => {
                        drawing::render_drawing_element(ch, ctx, plain_accum, out_has_anchor, out)
                    }
                    "pict" => drawing::render_pict_fallback(ch, ctx, plain_accum, out),
                    _ => {}
                }
            }
        }
    }
}

fn render_run(
    run_node: Node<'_, '_>,
    base_run: &RunStyle,
    ctx: &mut DocxRenderCtx<'_>,
    plain_accum: &mut String,
    out_had_page_break: &mut bool,
    out_has_anchor: &mut bool,
    out: &mut String,
) {
    let mut effective = base_run.clone();
    if let Some(rpr) = child_named(run_node, "rPr") {
        if let Some(rstyle_id) = child_named(rpr, "rStyle").and_then(|n| attr_local(n, "val")) {
            effective.apply_overlay(&ctx.styles.resolve_char_style(Some(rstyle_id)));
        }
        effective.apply_overlay(&parse_rpr(rpr, &ctx.styles.theme));
    }

    let bold = effective.bold.unwrap_or(false);
    let italic = effective.italic.unwrap_or(false);
    let underline = effective.underline.unwrap_or(false);
    let strike = effective.strike.unwrap_or(false);

    let mut inner = String::new();
    let mut block_drawing = String::new();
    let mut has_page_break = false;

    for child in run_node.children().filter(|n| n.is_element()) {
        match child.tag_name().name() {
            "t" => {
                if let Some(txt) = child.text() {
                    plain_accum.push_str(txt);
                    let preserve_all = underline || txt.trim().is_empty();
                    inner.push_str(&escape_docx_text_preserving_spaces(txt, preserve_all));
                }
            }
            "br" => {
                if attr_local(child, "type").is_some_and(|t| t == "page") {
                    has_page_break = true;
                } else {
                    inner.push_str("<br/>");
                }
            }
            "tab" => {
                plain_accum.push(' ');
                inner.push_str("\u{00A0}\u{00A0}\u{00A0}\u{00A0}");
            }
            "footnoteReference" | "endnoteReference" => {
                if let Some(note_id) = attr_local(child, "id") {
                    let note_map = if child.tag_name().name() == "endnoteReference" {
                        ctx.endnotes
                    } else {
                        ctx.footnotes
                    };
                    if let Some(note_text) = note_map.get(note_id) {
                        let key = if child.tag_name().name() == "endnoteReference" {
                            format!("end-{note_id}")
                        } else {
                            note_id.to_string()
                        };
                        if !ctx.used_footnotes.iter().any(|(k, _)| k == &key) {
                            ctx.used_footnotes.push((key.clone(), note_text.clone()));
                        }
                        let disp_num = ctx
                            .used_footnotes
                            .iter()
                            .position(|(k, _)| k == &key)
                            .map(|i| i + 1)
                            .unwrap_or(1);
                        inner.push_str(&format!(
                            "<a class=\"ov-docx-fn-ref\" href=\"#ov-fn-{}\"><sup>[{disp_num}]</sup></a>",
                            escape_html_text(&key)
                        ));
                    }
                }
            }
            "AlternateContent" => {
                render_alternate_content(
                    child,
                    ctx,
                    plain_accum,
                    out_has_anchor,
                    &mut block_drawing,
                );
            }
            "drawing" => {
                drawing::render_drawing_element(
                    child,
                    ctx,
                    plain_accum,
                    out_has_anchor,
                    &mut block_drawing,
                );
            }
            "pict" => {
                drawing::render_pict_fallback(child, ctx, plain_accum, &mut block_drawing);
            }
            _ => {}
        }
    }

    if has_page_break {
        *out_had_page_break = true;
        out.push_str("<hr class=\"ov-docx-page-break\"/>");
    }
    if !inner.is_empty() {
        match effective.vert_align {
            Some(VertAlign::Superscript) => inner = format!("<sup>{inner}</sup>"),
            Some(VertAlign::Subscript) => inner = format!("<sub>{inner}</sub>"),
            _ => {}
        }
        if bold {
            inner = format!("<strong>{inner}</strong>");
        }
        if italic {
            inner = format!("<em>{inner}</em>");
        }
        if underline {
            inner = format!("<u>{inner}</u>");
        }
        if strike {
            inner = format!("<s>{inner}</s>");
        }

        let css = effective.to_inline_css(base_run);
        if !css.is_empty() {
            inner = format!("<span style=\"{css}\">{inner}</span>");
        }
        out.push_str(&inner);
    }
    if !block_drawing.is_empty() {
        out.push_str(&block_drawing);
    }
}

fn render_p_children(
    node: Node<'_, '_>,
    base_run: &RunStyle,
    ctx: &mut DocxRenderCtx<'_>,
    plain_text: &mut String,
    out_had_page_break: &mut bool,
    out_has_anchor: &mut bool,
    body_html: &mut String,
) {
    for child in node.children().filter(|n| n.is_element()) {
        match child.tag_name().name() {
            "r" => render_run(
                child,
                base_run,
                ctx,
                plain_text,
                out_had_page_break,
                out_has_anchor,
                body_html,
            ),
            "hyperlink" => {
                let mut link_html = String::new();
                for inner in child.children().filter(|n| n.is_element()) {
                    if inner.tag_name().name() == "r" {
                        render_run(
                            inner,
                            base_run,
                            ctx,
                            plain_text,
                            out_had_page_break,
                            out_has_anchor,
                            &mut link_html,
                        );
                    }
                }
                let href = attr_local(child, "id")
                    .and_then(|id| ctx.rels_map.get(id))
                    .and_then(|t| t.strip_prefix("external:"))
                    .unwrap_or("");
                if !href.is_empty() {
                    body_html.push_str(&format!(
                        "<a href=\"{}\">{link_html}</a>",
                        escape_html_text(href)
                    ));
                } else {
                    body_html.push_str(&link_html);
                }
            }
            "AlternateContent" => {
                render_alternate_content(child, ctx, plain_text, out_has_anchor, body_html);
            }
            "ins" => render_p_children(
                child,
                base_run,
                ctx,
                plain_text,
                out_had_page_break,
                out_has_anchor,
                body_html,
            ),
            "sdt" => {
                if let Some(content) = child_named(child, "sdtContent") {
                    render_p_children(
                        content,
                        base_run,
                        ctx,
                        plain_text,
                        out_had_page_break,
                        out_has_anchor,
                        body_html,
                    );
                }
            }
            _ => {}
        }
    }
}

pub fn render_paragraph_in_ctx(
    p_node: Node<'_, '_>,
    list_stack: &mut ListStack,
    outline: &mut Vec<DocxOutlineItem>,
    ctx: &mut DocxRenderCtx<'_>,
    out: &mut String,
) {
    let idx = ctx.para_idx;
    ctx.para_idx += 1;

    let ppr = child_named(p_node, "pPr");
    let pstyle_id = ppr
        .and_then(|p| child_named(p, "pStyle"))
        .and_then(|n| attr_local(n, "val"));
    let mut para_style = ctx.styles.resolve_para_style(pstyle_id);
    if ctx.in_shape_textbox {
        para_style.space_before_pt = None;
        para_style.space_after_pt = None;
        para_style.space_before_lines = None;
        para_style.space_after_lines = None;
        para_style.indent_left_pt = None;
        para_style.indent_left_chars = None;
        para_style.indent_first_pt = None;
        para_style.indent_first_chars = None;
    }
    if let Some(ppr_node) = ppr {
        para_style.apply_overlay(&parse_ppr(ppr_node, &ctx.styles.theme));
    }

    if para_style.page_break_before {
        list_stack.close_all(out);
        out.push_str("<hr class=\"ov-docx-page-break\"/>");
    }

    let mut body_html = String::new();
    let mut plain_text = String::new();
    let mut had_page_break = false;
    let mut has_anchor = false;
    let base_run = para_style.run.clone();
    render_p_children(
        p_node,
        &base_run,
        ctx,
        &mut plain_text,
        &mut had_page_break,
        &mut has_anchor,
        &mut body_html,
    );

    if body_html.is_empty() {
        if para_style.page_break_before || had_page_break || !ctx.emit_empty_paragraphs {
            return;
        }
        list_stack.close_all(out);
        let mut empty_style = para_style;
        if empty_style.run.font_size_pt.is_none() {
            empty_style.run.font_size_pt = empty_style.mark_run.font_size_pt;
        }
        let empty_css = empty_style.to_inline_css(false);
        let empty_attr = if empty_css.is_empty() {
            String::new()
        } else {
            format!(" style=\"{empty_css}\"")
        };
        out.push_str(&format!(
            "<p id=\"ov-p-{idx}\" class=\"ov-docx-empty\"{empty_attr}>&nbsp;</p>"
        ));
        return;
    }

    let is_list_item = para_style.heading_level.is_none() && para_style.num_id.is_some();
    if is_list_item {
        let num_id = para_style.num_id.unwrap_or(1);
        let ilvl = para_style.ilvl.unwrap_or(0);
        let level_def = ctx.numbering.level_for(num_id, ilvl);
        list_stack.enter(ilvl, level_def, out);
    } else {
        list_stack.close_all(out);
    }

    let align_class = match para_style.align {
        Some("center") => " class=\"ov-align-center\"",
        Some("end") => " class=\"ov-align-end\"",
        Some("justify") => " class=\"ov-align-justify\"",
        Some("distribute") => " class=\"ov-align-distribute\"",
        _ => "",
    };
    let mut inline_css = para_style.to_inline_css(is_list_item);
    if has_anchor {
        if !inline_css.is_empty() {
            inline_css.push(';');
        }
        inline_css.push_str("position:relative");
    }
    let style_attr = if inline_css.is_empty() {
        String::new()
    } else {
        format!(" style=\"{inline_css}\"")
    };

    if let Some(level) = para_style.heading_level {
        let lvl = level.clamp(1, 6);
        let title_trimmed = plain_text.trim().to_string();
        if !title_trimmed.is_empty() {
            outline.push(DocxOutlineItem {
                title: title_trimmed,
                level: lvl,
                paragraph_index: idx,
            });
        }
        out.push_str(&format!(
            "<h{lvl} id=\"ov-p-{idx}\"{align_class}{style_attr}>{body_html}</h{lvl}>"
        ));
    } else if is_list_item {
        out.push_str(&format!(
            "<li id=\"ov-p-{idx}\"{style_attr}>{body_html}</li>"
        ));
    } else {
        out.push_str(&format!(
            "<p id=\"ov-p-{idx}\"{align_class}{style_attr}>{body_html}</p>"
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ReadSeek, ResourceUri};
    use std::io::{Cursor, Write};
    use std::path::Path;

    struct MemHandle {
        uri: ResourceUri,
        bytes: Vec<u8>,
    }

    impl ResourceHandle for MemHandle {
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

    fn build_docx_zip(entries: &[(&str, &[u8])]) -> Arc<dyn ResourceHandle> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                zw.start_file(*name, opts).expect("start");
                zw.write_all(data).expect("write");
            }
            zw.finish().expect("finish");
        }
        Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/rich.docx").expect("uri"),
            bytes: cursor.into_inner(),
        })
    }

    #[test]
    fn renders_inherited_styles_toggle_override_nested_lists_merged_tables_sdt_and_footnotes() {
        let styles_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="StrongPara">
    <w:name w:val="StrongPara"/>
    <w:rPr><w:b/><w:color w:val="1D4ED8"/><w:sz w:val="28"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="CustomH1">
    <w:name w:val="Custom Heading"/>
    <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
  </w:style>
</w:styles>"#;

        let numbering_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:abstractNum w:abstractNumId="1">
    <w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl>
    <w:lvl w:ilvl="1"><w:numFmt w:val="lowerLetter"/></w:lvl>
  </w:abstractNum>
  <w:num w:numId="10"><w:abstractNumId w:val="1"/></w:num>
</w:numbering>"#;

        let footnotes_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:id="1"><w:p><w:r><w:t>Footnote explanation</w:t></w:r></w:p></w:footnote>
</w:footnotes>"#;

        let doc_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
            xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"
            xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="CustomH1"/></w:pPr>
      <w:r><w:t>Section Title</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:pStyle w:val="StrongPara"/></w:pPr>
      <w:r><w:t>InheritedBold</w:t></w:r>
      <w:r><w:rPr><w:b w:val="0"/></w:rPr><w:t>NotBold</w:t></w:r>
      <w:r><w:footnoteReference w:id="1"/></w:r>
    </w:p>
    <w:sdt><w:sdtContent>
      <w:p><w:r><w:t>InsideSDT</w:t></w:r></w:p>
    </w:sdtContent></w:sdt>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="10"/></w:numPr></w:pPr>
      <w:r><w:t>Step 1</w:t></w:r>
    </w:p>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="10"/></w:numPr></w:pPr>
      <w:r><w:t>Substep a</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="6000"/></w:tblGrid>
      <w:tr>
        <w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>MergedHeader</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>RowSpan2</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>R1C2</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>
        <w:tc><w:p><w:r><w:t>R2C2</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:sectPr>
      <w:pgSz w:w="12240" w:h="15840"/>
      <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/>
    </w:sectPr>
  </w:body>
</w:document>"#;

        let handle = build_docx_zip(&[
            ("word/document.xml", doc_xml),
            ("word/styles.xml", styles_xml),
            ("word/numbering.xml", numbering_xml),
            ("word/footnotes.xml", footnotes_xml),
        ]);
        let doc = DocxDoc::open(handle).expect("open rich docx");
        let chunk = doc
            .read_html_chunk(0, 1, &omniview_core::CancelToken::new())
            .unwrap();
        assert!(chunk.html.contains("Footnote explanation"));
        assert!(chunk.html.contains("InsideSDT"));
        let html_bytes = doc.read_html().expect("docx html");
        let html = std::str::from_utf8(&html_bytes).expect("utf8");

        assert_eq!(doc.outline.len(), 1);
        assert_eq!(doc.outline[0].title, "Section Title");
        assert!(doc.page_layout.is_some());
        assert!(html.contains("<h1 id=\"ov-p-0\""));
        assert!(html.contains("<strong>InheritedBold</strong>"));
        assert!(!html.contains("<strong>NotBold</strong>"));
        assert!(html.contains("InsideSDT"));
        assert!(html.contains("<ol"));
        assert!(html.contains("lower-alpha"));
        assert!(html.contains("colspan=\"2\""));
        assert!(html.contains("rowspan=\"2\""));
        assert!(html.contains("<thead>"));
        assert!(html.contains("Footnote explanation"));
        assert!(html.contains("href=\"#ov-fn-1\""));
    }

    #[test]
    fn preserves_cn_cover_spaces_tabs_char_indents_ea_fonts_empty_paras_and_isolates_ppr_rpr() {
        let styles_xml =
            r##"<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="Times New Roman" w:eastAsia="仿宋_GB2312"/><w:sz w:val="28"/></w:rPr>
  </w:style>
</w:styles>"##
                .as_bytes();

        let doc_xml = r##"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr>
        <w:ind w:leftChars="400"/>
        <w:rPr><w:u w:val="single"/></w:rPr>
      </w:pPr>
      <w:r><w:t>选题指南编号</w:t></w:r>
      <w:r><w:rPr><w:u w:val="single"/></w:rPr><w:t xml:space="preserve">        28        </w:t></w:r>
    </w:p>
    <w:p><w:pPr><w:jc w:val="distribute"/></w:pPr><w:r><w:t>责任单位</w:t></w:r></w:p>
    <w:p/>
    <w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>2026年1月</w:t></w:r></w:p>
  </w:body>
</w:document>"##.as_bytes();

        let handle = build_docx_zip(&[
            ("word/document.xml", doc_xml),
            ("word/styles.xml", styles_xml),
        ]);
        let doc = DocxDoc::open(handle).expect("open cn cover docx");
        let html_bytes = doc.read_html().expect("docx html");
        let html = std::str::from_utf8(&html_bytes).expect("utf8");

        // Paragraph-mark <w:pPr><w:rPr><w:u/> must NOT underline the label run
        assert!(!html.contains("<u>选题指南编号</u>"));
        assert!(html.contains("选题指南编号<u>"));
        // Underlined fill spaces are preserved as non-breaking spaces
        assert!(html.contains("&nbsp;28&nbsp;") || html.contains("\u{00A0}28\u{00A0}"));
        // leftChars=400 resolves with base 14pt -> 56.0pt indent
        assert!(html.contains("margin-inline-start:56.0pt"));
        // Dual CJK font stack preserves Times New Roman + FangSong fallback
        assert!(html.contains("FangSong"));
        assert!(html.contains("仿宋_GB2312"));
        // Distribute justification and empty spacer paragraph are preserved
        assert!(html.contains("text-align-last:justify"));
        assert!(html.contains("ov-docx-empty"));
    }

    #[test]
    fn renders_alternate_content_wpc_canvas_shapes_connectors_vertical_text_and_anchors() {
        let doc_xml = r##"<w:document
  xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas"
  xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"
  xmlns:v="urn:schemas-microsoft-com:vml">
  <w:body>
    <w:p>
      <w:r>
        <mc:AlternateContent>
          <mc:Choice Requires="wps">
            <w:drawing>
              <wp:anchor>
                <wp:positionH relativeFrom="column"><wp:posOffset>952500</wp:posOffset></wp:positionH>
                <wp:positionV relativeFrom="paragraph"><wp:posOffset>190500</wp:posOffset></wp:positionV>
                <wp:extent cx="952500" cy="476250"/>
                <a:graphic><a:graphicData><wps:wsp>
                  <wps:spPr><a:prstGeom prst="roundRect"/><a:solidFill><a:srgbClr val="EFF6FF"/></a:solidFill></wps:spPr>
                  <wps:bodyPr anchor="ctr"/>
                  <wps:txbx><w:txbxContent><w:p><w:r><w:t>FloatingBadge</w:t></w:r></w:p></w:txbxContent></wps:txbx>
                </wps:wsp></a:graphicData></a:graphic>
              </wp:anchor>
            </w:drawing>
          </mc:Choice>
          <mc:Fallback><w:pict><v:shape><v:textbox><w:txbxContent><w:p><w:r><w:t>DuplicateFallbackShouldSkip</w:t></w:r></w:p></w:txbxContent></v:textbox></v:shape></w:pict></mc:Fallback>
        </mc:AlternateContent>
      </w:r>
      <w:r>
        <mc:AlternateContent>
          <mc:Choice Requires="wpc">
            <w:drawing>
              <wp:inline>
                <wp:extent cx="4762500" cy="2857500"/>
                <a:graphic><a:graphicData><wpc:wpc>
                  <wps:wsp>
                    <wps:spPr><a:xfrm><a:off x="95250" y="95250"/><a:ext cx="1905000" cy="952500"/></a:xfrm><a:prstGeom prst="rect"/><a:noFill/><a:ln w="12700"><a:prstDash val="lgDash"/><a:solidFill><a:srgbClr val="1D4ED8"/></a:solidFill></a:ln></wps:spPr>
                    <wps:bodyPr anchor="ctr" vert="eaVert"/>
                    <wps:txbx><w:txbxContent><w:p><w:r><w:t>纵向框</w:t></w:r></w:p></w:txbxContent></wps:txbx>
                  </wps:wsp>
                  <wps:wsp>
                    <wps:spPr><a:xfrm flipH="1"><a:off x="2000250" y="571500"/><a:ext cx="952500" cy="19050"/></a:xfrm><a:prstGeom prst="straightConnector1"/><a:ln w="12700"><a:solidFill><a:srgbClr val="1D4ED8"/></a:solidFill><a:tailEnd type="triangle"/></a:ln></wps:spPr>
                  </wps:wsp>
                  <wps:wsp>
                    <wps:spPr>
                      <a:xfrm><a:off x="3048000" y="95250"/><a:ext cx="952500" cy="600000"/></a:xfrm>
                      <a:prstGeom prst="downArrow"/>
                      <a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FDE68A"/></a:gs><a:gs pos="100000"><a:srgbClr val="D97706"><a:alpha val="50000"/></a:srgbClr></a:gs></a:gsLst><a:lin ang="5400000"/></a:gradFill>
                    </wps:spPr>
                  </wps:wsp>
                </wpc:wpc></a:graphicData></a:graphic>
              </wp:inline>
            </w:drawing>
          </mc:Choice>
        </mc:AlternateContent>
      </w:r>
    </w:p>
  </w:body>
</w:document>"##.as_bytes();

        let handle = build_docx_zip(&[("word/document.xml", doc_xml)]);
        let doc = DocxDoc::open(handle).expect("open wpc docx");
        let html_bytes = doc.read_html().expect("docx html");
        let html = std::str::from_utf8(&html_bytes).expect("utf8");

        assert!(html.contains("ov-docx-canvas"));
        assert!(html.contains("<svg"));
        assert!(html.contains("stroke-dasharray=\"9 4\""));
        assert!(html.contains("<polygon"));
        assert!(html.contains("linearGradient"));
        assert!(html.contains("url(#ov-dg-"));
        assert!(html.contains("stop-opacity=\"0.500\""));
        assert!(html.contains("writing-mode:vertical-rl"));
        assert!(html.contains("纵向框"));
        assert!(html.contains("FloatingBadge"));
        assert!(!html.contains("DuplicateFallbackShouldSkip"));
    }

    #[test]
    fn docx_lazy_html_starts_uncached_evicts_on_trim_and_preserves_outline_indices() {
        let styles_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:pPr><w:outlineLvl w:val="0"/></w:pPr>
  </w:style>
</w:styles>"#;
        let doc_xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"
  xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
  xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>First Chapter</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Cell One</w:t></w:r></w:p><w:p><w:r><w:t>Cell Two</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
    <w:p><w:r><w:drawing><wp:inline><wp:extent cx="952500" cy="476250"/><a:graphic><a:graphicData><wps:wsp><wps:txbx><w:txbxContent><w:p><w:r><w:t>Shape Box</w:t></w:r></w:p></w:txbxContent></wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Second Chapter</w:t></w:r></w:p>
  </w:body>
</w:document>"#;
        let handle = build_docx_zip(&[
            ("word/document.xml", doc_xml),
            ("word/styles.xml", styles_xml),
        ]);
        let doc = DocxDoc::open(handle).expect("open lazy docx");
        assert!(
            !doc.is_html_cached(),
            "open must not eagerly render/cache full HTML"
        );
        assert_eq!(doc.outline.len(), 2);
        assert_eq!(doc.outline[0].paragraph_index, 0);
        assert_eq!(doc.outline[1].paragraph_index, 5);

        let mut streamed = String::new();
        doc.extract_text_stream(&mut |chunk| {
            streamed.push_str(&chunk.text);
            Ok(())
        })
        .expect("extract text stream");
        assert!(streamed.contains("First Chapter"));
        assert!(streamed.contains("Second Chapter"));
        assert!(
            !doc.is_html_cached(),
            "extract_text_stream should not populate html cache"
        );

        let html_bytes = doc.read_html().expect("lazy html");
        assert!(doc.is_html_cached());
        let html = std::str::from_utf8(&html_bytes).expect("utf8");
        for item in &doc.outline {
            assert!(
                html.contains(&format!("id=\"ov-p-{}\"", item.paragraph_index)),
                "missing outline anchor ov-p-{} in {html}",
                item.paragraph_index
            );
        }

        doc.trim_caches();
        assert!(!doc.is_html_cached(), "trim_caches must evict cached HTML");

        let rebuilt = doc.read_html().expect("rebuild html after trim");
        assert_eq!(&*rebuilt, &*html_bytes);
        assert!(doc.is_html_cached());

        // DOC-01: single-pass block index and cancellable chunk rendering preserve outline anchors.
        assert!(!doc.blocks.is_empty());
        let chunk = doc
            .read_html_chunk(0, 1, &omniview_core::CancelToken::new())
            .expect("chunk 0");
        assert_eq!(chunk.block_start, 0);
        assert_eq!(chunk.block_count, 1);
        assert!(chunk.html.contains("First Chapter"));
        let cancelled = omniview_core::CancelToken::new();
        cancelled.cancel();
        assert!(doc.read_html_chunk(0, 1, &cancelled).is_err());
    }
}
