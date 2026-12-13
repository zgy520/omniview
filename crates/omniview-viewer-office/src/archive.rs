use crate::BoxedReadSeek;
use ammonia::Builder;
use omniview_core::{AppError, ResourceHandle};
use roxmltree::{Document, Node};
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::io::{BufReader, Read, Seek};
use std::sync::{Arc, Mutex, RwLock};
use zip::ZipArchive;

pub const MAX_ZIP_ENTRIES: usize = 20_000;
/// Hard cap for a single part we actually decompress into memory (media, sheet XML).
pub const MAX_SINGLE_ENTRY_BYTES: u64 = 32 * 1024 * 1024;
/// Cap on the summed uncompressed size of *core* parts (parts parsed at open time).
/// Non-core parts (media, embeddings, unviewed slides/sheets) are never decompressed
/// at open, so they do not count against this budget.
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 256 * 1024 * 1024;
/// Absolute sanity cap on declared uncompressed size of the whole archive.
pub const MAX_ARCHIVE_DECLARED_BYTES: u64 = 8 * 1024 * 1024 * 1024;
/// Cap for a single XML/text part read into memory. Raised from 16 MiB: long
/// documents legitimately exceed that in `word/document.xml`.
pub const MAX_TEXT_ENTRY_BYTES: u64 = 32 * 1024 * 1024;
pub const MEDIA_CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;
pub const MEDIA_CACHE_MAX_ITEMS: usize = 64;
/// Maximum XML element nesting accepted before parsing. Recursive renderers
/// (sdt/ins/AlternateContent/tables/shape groups/SVG) walk the parsed tree, so
/// unbounded nesting is a stack-overflow vector; legitimate OOXML stays far
/// below this.
pub const MAX_XML_DEPTH: usize = 256;
const MAX_COMPRESSION_RATIO: u64 = 200;
const RATIO_CHECK_MIN_BYTES: u64 = 1024 * 1024;

/// Outcome of tiered ZIP validation: oversized non-core parts are skipped
/// (never decompressed) and surfaced as complex-element reasons instead of
/// rejecting the whole document.
#[derive(Debug, Default, Clone)]
pub(crate) struct ZipValidation {
    pub complex_reasons: Vec<String>,
}

/// Parts that must be parsed to open/render the document. Oversized or
/// zip-bomb core parts reject the document; anything else is deferrable.
fn is_core_part(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower == "[content_types].xml" || lower.starts_with("_rels/") {
        return true;
    }
    if lower.contains("/_rels/") && lower.ends_with(".rels") {
        return true;
    }
    // Only parts parsed eagerly at open (or by calamine's workbook load)
    // reject the document when oversized. Styles, numbering, notes,
    // headers/footers, masters/layouts/themes degrade visibly instead.
    matches!(
        lower.as_str(),
        "word/document.xml"
            | "ppt/presentation.xml"
            | "xl/workbook.xml"
            | "xl/styles.xml"
            | "xl/sharedstrings.xml"
            | "content.xml"
            | "meta.xml"
            | "styles.xml"
    )
}

/// True when a ZIP entry name would escape the archive root after segment
/// normalization. Legal names such as `a..b.png` or `dir/a:b.png` pass: we
/// never extract to the filesystem, entries are only looked up by name.
fn is_unsafe_zip_path(name: &str) -> bool {
    if name.starts_with('/') || name.starts_with('\\') {
        return true;
    }
    let bytes = name.as_bytes();
    // Drive-absolute `C:/...` or `C:\...`
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
    {
        return true;
    }
    name.split(['/', '\\']).any(|seg| seg == "..")
}

pub(crate) fn validate_zip_archive<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
) -> Result<ZipValidation, AppError> {
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(AppError::corrupted_document(
            "zip archive exceeds entry limit",
        ));
    }
    let mut core_uncompressed: u64 = 0;
    let mut declared_total: u64 = 0;
    let mut reasons: BTreeSet<String> = BTreeSet::new();
    for i in 0..archive.len() {
        let file = archive
            .by_index(i)
            .map_err(|_| AppError::corrupted_document("corrupted zip entry"))?;
        let name = file.name();
        if is_unsafe_zip_path(name) {
            return Err(AppError::corrupted_document("unsafe zip archive path"));
        }
        let size = file.size();
        declared_total = declared_total.saturating_add(size);
        if declared_total > MAX_ARCHIVE_DECLARED_BYTES {
            return Err(AppError::corrupted_document(
                "zip archive exceeds uncompressed size limit",
            ));
        }
        let compressed = file.compressed_size().max(1);
        let ratio_bomb = size > RATIO_CHECK_MIN_BYTES && size / compressed > MAX_COMPRESSION_RATIO;
        if is_core_part(name) {
            if size > MAX_SINGLE_ENTRY_BYTES {
                return Err(AppError::corrupted_document(
                    "core zip entry exceeds size limit",
                ));
            }
            if ratio_bomb {
                return Err(AppError::corrupted_document(
                    "core zip entry exceeds compression ratio limit",
                ));
            }
            core_uncompressed = core_uncompressed.saturating_add(size);
            if core_uncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES {
                return Err(AppError::corrupted_document(
                    "zip archive exceeds uncompressed size limit",
                ));
            }
        } else if size > MAX_SINGLE_ENTRY_BYTES || ratio_bomb {
            // Unrelated large media / OLE / unviewed slide or sheet: skip it.
            // It is only decompressed on demand, where the per-part limit in
            // read_zip_bytes_limited still applies.
            reasons.insert("large_media".to_string());
        }
    }
    Ok(ZipValidation {
        complex_reasons: reasons.into_iter().collect(),
    })
}

/// Scan XML text for element nesting depth without building a tree.
/// Handles comments, CDATA, processing instructions and quoted attributes.
pub(crate) fn xml_depth_exceeds(xml: &str, max_depth: usize) -> bool {
    let bytes = xml.as_bytes();
    let mut i = 0usize;
    let mut depth = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        let rest = &xml[i..];
        if rest.starts_with("<!--") {
            match rest.find("-->") {
                Some(end) => i += end + 3,
                None => return false,
            }
            continue;
        }
        if rest.starts_with("<![CDATA[") {
            match rest.find("]]>") {
                Some(end) => i += end + 3,
                None => return false,
            }
            continue;
        }
        if rest.starts_with("<?") {
            match rest.find("?>") {
                Some(end) => i += end + 2,
                None => return false,
            }
            continue;
        }
        if rest.starts_with("<!") {
            match rest.find('>') {
                Some(end) => i += end + 1,
                None => return false,
            }
            continue;
        }
        // Element tag: find closing '>' respecting quoted attribute values.
        let mut j = i + 1;
        let mut quote: u8 = 0;
        while j < bytes.len() {
            let b = bytes[j];
            if quote != 0 {
                if b == quote {
                    quote = 0;
                }
            } else if b == b'"' || b == b'\'' {
                quote = b;
            } else if b == b'>' {
                break;
            }
            j += 1;
        }
        if j >= bytes.len() {
            return false;
        }
        let closing = rest.starts_with("</");
        let self_closing = j > i && bytes[j - 1] == b'/';
        if closing {
            depth = depth.saturating_sub(1);
        } else if !self_closing {
            depth += 1;
            if depth > max_depth {
                return true;
            }
        }
        i = j + 1;
    }
    false
}

fn read_entry_limited<R: Read>(
    entry: R,
    path: &str,
    max_bytes: u64,
    declared_size: u64,
) -> Result<Vec<u8>, AppError> {
    if declared_size > max_bytes {
        return Err(AppError::corrupted_document(format!(
            "archive part {path} exceeds size limit"
        )));
    }
    let cap = usize::try_from(declared_size.min(max_bytes)).unwrap_or(0);
    let mut buf = Vec::with_capacity(cap);
    entry
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|_| AppError::corrupted_document(format!("failed reading archive part {path}")))?;
    if (buf.len() as u64) > max_bytes {
        return Err(AppError::corrupted_document(format!(
            "archive part {path} exceeds size limit"
        )));
    }
    Ok(buf)
}

pub(crate) fn read_zip_bytes_limited<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    path: &str,
    max_bytes: u64,
) -> Result<Vec<u8>, AppError> {
    let entry = archive
        .by_name(path)
        .map_err(|_| AppError::corrupted_document(format!("missing archive part {path}")))?;
    let declared_size = entry.size();
    read_entry_limited(entry, path, max_bytes, declared_size)
}

/// Read at most `max_bytes` from the start of an entry (for bounded scans
/// such as slide titles); oversized entries are truncated, not rejected.
pub(crate) fn read_zip_bytes_prefix<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    path: &str,
    max_bytes: u64,
) -> Result<Vec<u8>, AppError> {
    let entry = archive
        .by_name(path)
        .map_err(|_| AppError::corrupted_document(format!("missing archive part {path}")))?;
    let mut buf = Vec::new();
    entry
        .take(max_bytes)
        .read_to_end(&mut buf)
        .map_err(|_| AppError::corrupted_document(format!("failed reading archive part {path}")))?;
    Ok(buf)
}

pub(crate) fn read_zip_text_limited<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    path: &str,
    max_bytes: u64,
) -> Result<String, AppError> {
    let bytes = read_zip_bytes_limited(archive, path, max_bytes)?;
    let text = String::from_utf8(bytes)
        .map_err(|_| AppError::corrupted_document(format!("invalid utf8 in {path}")))?;
    let lower = path.to_ascii_lowercase();
    if (lower.ends_with(".xml") || lower.ends_with(".rels") || lower.ends_with(".xml.rels"))
        && xml_depth_exceeds(&text, MAX_XML_DEPTH)
    {
        return Err(AppError::corrupted_document(format!(
            "archive part {path} exceeds xml depth limit"
        )));
    }
    Ok(text)
}

pub(crate) fn normalize_ooxml_target(base_dir: &str, target: &str) -> Option<String> {
    let clean = target.trim().replace('\\', "/");
    if clean.is_empty()
        || clean.starts_with('/')
        || clean.contains("://")
        || clean.starts_with("javascript:")
    {
        return None;
    }
    let mut parts: Vec<&str> = if base_dir.is_empty() {
        Vec::new()
    } else {
        base_dir.split('/').filter(|s| !s.is_empty()).collect()
    };
    for seg in clean.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    Some(parts.join("/"))
}

/// Determine media type from magic bytes, not the (attacker-controlled)
/// extension. Returns None for content that is not a recognized image.
pub(crate) fn sniff_media_mime(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(b"BM") {
        Some("image/bmp")
    } else if bytes.len() >= 4 && &bytes[0..4] == b"\x00\x00\x01\x00" {
        Some("image/x-icon")
    } else if bytes.starts_with(b"II*\x00") || bytes.starts_with(b"MM\x00*") {
        Some("image/tiff")
    } else {
        // SVG is text: allow an XML prolog / comments before the root element.
        // Back up at most 3 bytes if the 4096-byte prefix ends mid-UTF-8 char.
        let max_end = bytes.len().min(4096);
        let mut end = max_end;
        while end > max_end.saturating_sub(4) && std::str::from_utf8(&bytes[..end]).is_err() {
            end -= 1;
        }
        let text = std::str::from_utf8(&bytes[..end]).ok()?;
        let trimmed = text.trim_start_matches('\u{feff}').trim_start();
        if trimmed.starts_with("<svg")
            || (trimmed.starts_with("<?xml") && trimmed.contains("<svg"))
            || (trimmed.starts_with("<!--") && trimmed.contains("<svg"))
        {
            Some("image/svg+xml")
        } else {
            None
        }
    }
}

fn is_allowed_svg_tag(name: &str) -> bool {
    matches!(
        name,
        "svg"
            | "g"
            | "defs"
            | "title"
            | "desc"
            | "path"
            | "rect"
            | "circle"
            | "ellipse"
            | "line"
            | "polyline"
            | "polygon"
            | "text"
            | "tspan"
            | "linearGradient"
            | "radialGradient"
            | "stop"
            | "clipPath"
            | "mask"
            | "pattern"
            | "symbol"
            | "use"
    )
}

fn is_allowed_svg_attr(name: &str) -> bool {
    matches!(
        name,
        "viewBox"
            | "width"
            | "height"
            | "x"
            | "y"
            | "x1"
            | "y1"
            | "x2"
            | "y2"
            | "cx"
            | "cy"
            | "r"
            | "rx"
            | "ry"
            | "d"
            | "points"
            | "transform"
            | "fill"
            | "fill-opacity"
            | "fill-rule"
            | "stroke"
            | "stroke-width"
            | "stroke-linecap"
            | "stroke-linejoin"
            | "stroke-dasharray"
            | "stroke-opacity"
            | "opacity"
            | "stop-color"
            | "stop-opacity"
            | "offset"
            | "gradientUnits"
            | "gradientTransform"
            | "id"
            | "class"
            | "font-size"
            | "font-weight"
            | "font-family"
            | "text-anchor"
            | "dominant-baseline"
            | "preserveAspectRatio"
            | "clip-path"
            | "mask"
            | "patternUnits"
            | "patternTransform"
    )
}

fn is_safe_svg_fragment_ref(val: &str) -> bool {
    let trimmed = val.trim();
    trimmed.starts_with('#')
        && trimmed.len() > 1
        && !trimmed.contains(':')
        && !trimmed.chars().any(char::is_whitespace)
}

fn has_only_safe_fragment_urls(val: &str) -> bool {
    let mut rest = val;
    while let Some(idx) = rest.to_ascii_lowercase().find("url(") {
        let after = &rest[idx + 4..];
        let Some(end) = after.find(')') else {
            return false;
        };
        let inner = after[..end].trim().trim_matches(['"', '\'']).trim();
        if !is_safe_svg_fragment_ref(inner) {
            return false;
        }
        rest = &after[end + 1..];
    }
    true
}

fn is_safe_svg_style(val: &str) -> bool {
    let lower = val.to_ascii_lowercase();
    if lower.contains("javascript:")
        || lower.contains("expression(")
        || lower.contains("@import")
        || lower.contains("behavior:")
        || lower.contains("-moz-binding")
    {
        return false;
    }
    has_only_safe_fragment_urls(val)
}

fn escape_xml(input: &str, out: &mut String) {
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
}

fn serialize_svg_node(node: Node<'_, '_>, is_root: bool, out: &mut String) {
    if node.is_text() {
        if let Some(txt) = node.text() {
            escape_xml(txt, out);
        }
        return;
    }
    if !node.is_element() {
        return;
    }
    let tag = node.tag_name().name();
    if !is_allowed_svg_tag(tag) {
        return;
    }
    out.push('<');
    out.push_str(tag);
    if is_root {
        out.push_str(" xmlns=\"http://www.w3.org/2000/svg\"");
    }
    for attr in node.attributes() {
        let name = attr.name();
        let val = attr.value();
        if name.to_ascii_lowercase().starts_with("on") || name == "xmlns" {
            continue;
        }
        if name == "href" {
            if is_safe_svg_fragment_ref(val) {
                out.push_str(" href=\"");
                escape_xml(val.trim(), out);
                out.push('"');
            }
            continue;
        }
        if name == "style" {
            if is_safe_svg_style(val) {
                out.push_str(" style=\"");
                escape_xml(val, out);
                out.push('"');
            }
            continue;
        }
        if is_allowed_svg_attr(name) && has_only_safe_fragment_urls(val) {
            out.push(' ');
            out.push_str(name);
            out.push_str("=\"");
            escape_xml(val, out);
            out.push('"');
        }
    }
    out.push('>');
    for child in node.children() {
        serialize_svg_node(child, false, out);
    }
    out.push_str("</");
    out.push_str(tag);
    out.push('>');
}

pub(crate) fn sanitize_svg_bytes(raw: &[u8]) -> Option<Vec<u8>> {
    let text = std::str::from_utf8(raw).ok()?;
    if xml_depth_exceeds(text, MAX_XML_DEPTH) {
        return None;
    }
    let doc = Document::parse(text).ok()?;
    let root = doc.root_element();
    if root.tag_name().name() != "svg" {
        return None;
    }
    let mut out = String::with_capacity(text.len().min(65536));
    serialize_svg_node(root, true, &mut out);
    Some(out.into_bytes())
}

struct MediaLruEntry {
    bytes: Arc<[u8]>,
    mime: &'static str,
}

struct MediaLruCache {
    order: VecDeque<String>,
    entries: HashMap<String, MediaLruEntry>,
    total_bytes: usize,
    max_bytes: usize,
    max_items: usize,
}

impl MediaLruCache {
    fn new(max_bytes: usize, max_items: usize) -> Self {
        Self {
            order: VecDeque::new(),
            entries: HashMap::new(),
            total_bytes: 0,
            max_bytes,
            max_items,
        }
    }

    fn touch(&mut self, key: &str) {
        if let Some(pos) = self.order.iter().position(|k| k == key) {
            self.order.remove(pos);
        }
        self.order.push_back(key.to_string());
    }

    fn get(&mut self, key: &str) -> Option<(Arc<[u8]>, &'static str)> {
        let entry = self.entries.get(key)?;
        let res = (Arc::clone(&entry.bytes), entry.mime);
        self.touch(key);
        Some(res)
    }

    fn insert(&mut self, key: String, bytes: Arc<[u8]>, mime: &'static str) {
        let byte_len = bytes.len();
        if byte_len > self.max_bytes / 2 {
            return;
        }
        if let Some(prev) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.bytes.len());
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while (!self.entries.is_empty() && self.entries.len() >= self.max_items)
            || (!self.entries.is_empty() && self.total_bytes + byte_len > self.max_bytes)
        {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len());
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(byte_len);
        self.order.push_back(key.clone());
        self.entries.insert(key, MediaLruEntry { bytes, mime });
    }

    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

pub struct LazyMediaStore {
    resource: Arc<dyn ResourceHandle>,
    media_paths: RwLock<HashMap<String, String>>,
    cache: Mutex<MediaLruCache>,
}

impl LazyMediaStore {
    pub fn new(resource: Arc<dyn ResourceHandle>, media_paths: HashMap<String, String>) -> Self {
        Self::with_limits(
            resource,
            media_paths,
            MEDIA_CACHE_MAX_BYTES,
            MEDIA_CACHE_MAX_ITEMS,
        )
    }

    pub(crate) fn with_limits(
        resource: Arc<dyn ResourceHandle>,
        media_paths: HashMap<String, String>,
        max_bytes: usize,
        max_items: usize,
    ) -> Self {
        Self {
            resource,
            media_paths: RwLock::new(media_paths),
            cache: Mutex::new(MediaLruCache::new(max_bytes, max_items)),
        }
    }

    pub fn register_media_paths(&self, paths: HashMap<String, String>) {
        if paths.is_empty() {
            return;
        }
        let mut guard = self.media_paths.write().unwrap_or_else(|p| p.into_inner());
        for (k, v) in paths {
            guard.entry(k).or_insert(v);
        }
    }

    pub fn read_media(&self, media_id: &str) -> Result<(Arc<[u8]>, &'static str), AppError> {
        {
            let mut guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = guard.get(media_id) {
                return Ok(hit);
            }
        }

        let archive_path = {
            let guard = self.media_paths.read().unwrap_or_else(|p| p.into_inner());
            guard
                .get(media_id)
                .cloned()
                .ok_or_else(|| AppError::file_not_found(media_id))?
        };

        let reader = self.resource.open_seekable_reader()?;
        let mut archive = ZipArchive::new(BufReader::new(BoxedReadSeek(reader)))
            .map_err(|_| AppError::corrupted_document("invalid office zip archive"))?;
        // Re-validate on every reopen: the file may have been replaced since
        // the document was opened.
        validate_zip_archive(&mut archive)?;

        let raw_bytes =
            read_zip_bytes_limited(&mut archive, &archive_path, MAX_SINGLE_ENTRY_BYTES)?;
        // Magic bytes win over the extension; unrecognized content (e.g. HTML
        // or script renamed to .png) is refused rather than served.
        let mime = match sniff_media_mime(&raw_bytes) {
            Some(m) => m,
            None => {
                return Err(AppError::corrupted_document(
                    "embedded media has unrecognized content type",
                ))
            }
        };
        let final_bytes = if mime == "image/svg+xml" {
            sanitize_svg_bytes(&raw_bytes)
                .ok_or_else(|| AppError::corrupted_document("unsafe or malformed svg media"))?
        } else {
            raw_bytes
        };

        let shared: Arc<[u8]> = Arc::from(final_bytes.into_boxed_slice());
        {
            let mut guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            guard.insert(media_id.to_string(), Arc::clone(&shared), mime);
        }
        Ok((shared, mime))
    }

    pub fn trim_caches(&self) {
        self.cache.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }
}

fn is_allowed_inline_css_prop(prop: &str) -> bool {
    matches!(
        prop,
        "color"
            | "background-color"
            | "background"
            | "font-size"
            | "font-weight"
            | "font-style"
            | "font-family"
            | "text-decoration"
            | "text-align"
            | "text-align-last"
            | "text-indent"
            | "line-height"
            | "vertical-align"
            | "list-style-type"
            | "white-space"
            | "writing-mode"
            | "pointer-events"
            | "object-fit"
            | "letter-spacing"
            | "margin"
            | "margin-top"
            | "margin-bottom"
            | "margin-left"
            | "margin-right"
            | "margin-inline-start"
            | "margin-inline-end"
            | "padding"
            | "padding-top"
            | "padding-bottom"
            | "padding-left"
            | "padding-right"
            | "padding-inline-start"
            | "padding-inline-end"
            | "width"
            | "min-width"
            | "max-width"
            | "height"
            | "min-height"
            | "max-height"
            | "box-sizing"
            | "border"
            | "border-top"
            | "border-bottom"
            | "border-left"
            | "border-right"
            | "border-color"
            | "border-style"
            | "border-width"
            | "border-radius"
            | "opacity"
            | "overflow"
            | "position"
            | "left"
            | "top"
            | "right"
            | "bottom"
            | "transform"
            | "transform-origin"
            | "display"
            | "flex-direction"
            | "justify-content"
            | "align-items"
            | "z-index"
            | "table-layout"
            | "border-collapse"
    )
}

fn is_safe_css_value(prop: &str, val: &str) -> bool {
    let trimmed = val.trim();
    if trimmed.is_empty() || trimmed.len() > 300 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("url(")
        || lower.contains("expression")
        || lower.contains("javascript:")
        || lower.contains("vbscript:")
        || lower.contains("data:")
        || lower.contains("@import")
        || lower.contains("behavior:")
        || lower.contains("-moz-binding")
        || lower.contains("/*")
        || lower.contains("*/")
        || trimmed.contains(['{', '}', ';', '<', '>', '\\', '?'])
    {
        return false;
    }
    if prop == "position" {
        return matches!(lower.as_str(), "absolute" | "relative");
    }
    if prop == "background" {
        return lower.starts_with('#')
            || lower.starts_with("rgb(")
            || lower.starts_with("rgba(")
            || lower.starts_with("linear-gradient(")
            || lower.starts_with("radial-gradient(")
            || matches!(lower.as_str(), "transparent" | "none");
    }
    true
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CssPolicy {
    /// Flowing document: absolutely positioned shapes must stay bounded and
    /// must never intercept clicks or stack above app chrome.
    Docx,
    /// Slide stage: content is clipped by the stage container, so positioning
    /// is freer but still bounded.
    Slide,
}

/// Rewrite CSS length tokens in a value clamped to `[min_px, max_px]` (scaled
/// proportionally for non-px absolute/relative units, case-insensitively).
fn clamp_css_px_lengths(val: &str, min_px: f64, max_px: f64) -> String {
    let mut out = String::with_capacity(val.len());
    let bytes = val.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let prev_is_ident = i > 0
            && (bytes[i - 1].is_ascii_alphanumeric() || matches!(bytes[i - 1], b'#' | b'-' | b'_'));
        let is_num_start = !prev_is_ident
            && (bytes[i].is_ascii_digit()
                || (bytes[i] == b'-' && i + 1 < bytes.len() && bytes[i + 1].is_ascii_digit())
                || (bytes[i] == b'.' && i + 1 < bytes.len() && bytes[i + 1].is_ascii_digit()));
        if is_num_start {
            let start = i;
            if bytes[i] == b'-' {
                i += 1;
            }
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            let unit_start = i;
            if i < bytes.len() && bytes[i] == b'%' {
                i += 1;
            } else {
                while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
                    i += 1;
                }
            }
            let unit_raw = &val[unit_start..i];
            let unit_lower = unit_raw.to_ascii_lowercase();
            let bounds = match unit_lower.as_str() {
                "px" => Some((min_px, max_px)),
                "pt" => Some((min_px * 0.75, max_px * 0.75)),
                "pc" => Some((min_px / 16.0, max_px / 16.0)),
                "in" => Some((min_px / 96.0, max_px / 96.0)),
                "cm" => Some((min_px / 37.795, max_px / 37.795)),
                "mm" => Some((min_px / 3.7795, max_px / 3.7795)),
                "q" => Some((min_px * 0.945, max_px * 0.945)),
                "em" | "rem" | "ch" | "ex" | "lh" => Some((
                    (min_px / 16.0).min(0.0).max(min_px),
                    (max_px / 16.0).max(1.0),
                )),
                "vw" | "vh" | "vmin" | "vmax" => {
                    Some((if min_px < 0.0 { -100.0 } else { 0.0 }, 100.0))
                }
                "%" => Some((if min_px < 0.0 { -200.0 } else { 0.0 }, 400.0)),
                _ => None,
            };
            if let Some((u_min, u_max)) = bounds {
                if let Ok(n) = val[start..unit_start].parse::<f64>() {
                    if n >= u_min && n <= u_max {
                        out.push_str(&val[start..unit_start]);
                        out.push_str(&unit_lower);
                    } else {
                        let clamped = n.clamp(u_min, u_max);
                        out.push_str(&format!("{clamped}{unit_lower}"));
                    }
                    continue;
                }
            }
            out.push_str(&val[start..i]);
            continue;
        }
        // Copy one UTF-8 char.
        let ch_len = val[i..].chars().next().map_or(1, char::len_utf8);
        out.push_str(&val[i..i + ch_len]);
        i += ch_len;
    }
    out
}

fn sanitize_transform(val: &str) -> Option<String> {
    let mut kept: Vec<String> = Vec::new();
    for part in val.split_whitespace() {
        let lower = part.to_ascii_lowercase();
        if let Some(inner) = lower
            .strip_prefix("rotate(")
            .and_then(|r| r.strip_suffix("deg)"))
        {
            if let Ok(deg) = inner.parse::<f64>() {
                kept.push(format!("rotate({}deg)", deg.clamp(-360.0, 360.0)));
            }
        } else if matches!(
            lower.as_str(),
            "scalex(-1)" | "scaley(-1)" | "scale(-1)" | "scale(1)"
        ) {
            kept.push(part.to_string());
        }
        // translate/matrix/skew etc. are dropped: they can move content over
        // UI chrome outside its layout box.
    }
    if kept.is_empty() {
        None
    } else {
        Some(kept.join(" "))
    }
}

fn sanitize_inline_css(raw: &str, policy: CssPolicy) -> String {
    let mut kept = Vec::new();
    for decl in raw.split(';') {
        let trimmed = decl.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((prop_raw, val_raw)) = trimmed.split_once(':') else {
            continue;
        };
        let prop = prop_raw.trim().to_ascii_lowercase();
        let val = val_raw.trim();
        if !is_allowed_inline_css_prop(&prop) || !is_safe_css_value(&prop, val) {
            continue;
        }
        let lower = val.to_ascii_lowercase();
        let sanitized: Option<String> = match prop.as_str() {
            "pointer-events" => match policy {
                // Document shapes never intercept clicks meant for the app.
                CssPolicy::Docx => {
                    if lower == "none" {
                        Some(val.to_string())
                    } else {
                        None
                    }
                }
                CssPolicy::Slide => {
                    if matches!(lower.as_str(), "none" | "auto") {
                        Some(val.to_string())
                    } else {
                        None
                    }
                }
            },
            "z-index" => val.parse::<i64>().ok().map(|z| {
                let cap = match policy {
                    CssPolicy::Docx => 5,
                    CssPolicy::Slide => 1000,
                };
                z.clamp(0, cap).to_string()
            }),
            "transform" => sanitize_transform(val),
            "left" | "right" => Some(clamp_css_px_lengths(
                val,
                match policy {
                    CssPolicy::Docx => 0.0,
                    CssPolicy::Slide => -2000.0,
                },
                4000.0,
            )),
            "top" | "bottom" => Some(clamp_css_px_lengths(
                val,
                match policy {
                    CssPolicy::Docx => 0.0,
                    CssPolicy::Slide => -2000.0,
                },
                6000.0,
            )),
            "width" | "min-width" | "max-width" => Some(clamp_css_px_lengths(val, 0.0, 4000.0)),
            "height" | "min-height" | "max-height" => Some(clamp_css_px_lengths(val, 0.0, 6000.0)),
            "font-size" => Some(clamp_css_px_lengths(val, 6.0, 200.0)),
            _ if prop.starts_with("margin") || prop.starts_with("padding") => {
                Some(clamp_css_px_lengths(val, -200.0, 1000.0))
            }
            _ => Some(val.to_string()),
        };
        if let Some(v) = sanitized {
            kept.push(format!("{prop}:{v}"));
        }
    }
    // Absolutely positioned document shapes are decorative overlays: they
    // must never intercept clicks meant for text or app chrome.
    if policy == CssPolicy::Docx
        && kept.iter().any(|d| d == "position:absolute")
        && !kept.iter().any(|d| d.starts_with("pointer-events:"))
    {
        kept.push("pointer-events:none".to_string());
    }
    kept.join(";")
}

/// Explicit external-link scheme whitelist. Internal anchors must use our
/// `ov-` namespace so document content cannot forge app anchors.
fn is_allowed_href(value: &str) -> bool {
    let v = value.trim();
    if v.is_empty() || v.chars().any(|c| c.is_control() || c == '\\') || v.starts_with("//") {
        return false;
    }
    if let Some(frag) = v.strip_prefix('#') {
        return frag.starts_with("ov-")
            && frag
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    }
    let Some((scheme, rest)) = v.split_once(':') else {
        return false;
    };
    if !scheme
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
        || !scheme
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic())
    {
        return false;
    }
    match scheme.to_ascii_lowercase().as_str() {
        "http" | "https" => rest.starts_with("//") && rest.len() > 2,
        "mailto" | "tel" => !rest.is_empty(),
        _ => false,
    }
}

fn is_ov_prefixed_token(token: &str) -> bool {
    token.starts_with("ov-")
        && token.len() > 3
        && token
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn office_attribute_filter<'a>(
    policy: CssPolicy,
    _element: &str,
    attribute: &str,
    value: &'a str,
) -> Option<Cow<'a, str>> {
    match attribute {
        "style" => {
            let clean = sanitize_inline_css(value, policy);
            if clean.is_empty() {
                None
            } else {
                Some(Cow::Owned(clean))
            }
        }
        "href" => {
            if is_allowed_href(value) {
                Some(Cow::Borrowed(value.trim()))
            } else {
                None
            }
        }
        "id" => {
            if is_ov_prefixed_token(value.trim()) {
                Some(Cow::Borrowed(value.trim()))
            } else {
                None
            }
        }
        "class" => {
            let kept: Vec<&str> = value
                .split_whitespace()
                .filter(|t| is_ov_prefixed_token(t))
                .collect();
            if kept.is_empty() {
                None
            } else {
                Some(Cow::Owned(kept.join(" ")))
            }
        }
        "fill" | "stroke" if value.to_ascii_lowercase().contains("url(") => {
            let trim = value.trim();
            let ok = trim.starts_with("url(#ov-")
                && trim.ends_with(')')
                && trim[5..trim.len() - 1]
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
            if ok {
                Some(Cow::Borrowed(trim))
            } else {
                None
            }
        }
        _ => Some(Cow::Borrowed(value)),
    }
}

pub(crate) fn sanitize_office_html(raw: &str) -> String {
    let tags: HashSet<&'static str> = HashSet::from([
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "p",
        "div",
        "span",
        "strong",
        "em",
        "u",
        "s",
        "sub",
        "sup",
        "blockquote",
        "hr",
        "pre",
        "code",
        "ul",
        "ol",
        "li",
        "table",
        "colgroup",
        "col",
        "thead",
        "tbody",
        "tfoot",
        "tr",
        "th",
        "td",
        "img",
        "br",
        "a",
        "section",
        "header",
        "footer",
        "figure",
        "figcaption",
        "svg",
        "g",
        "defs",
        "linearGradient",
        "lineargradient",
        "radialGradient",
        "radialgradient",
        "stop",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
    ]);
    let style_props: HashSet<&'static str> = HashSet::from([
        "color",
        "background-color",
        "background",
        "font-size",
        "font-weight",
        "font-style",
        "font-family",
        "text-decoration",
        "text-align",
        "text-align-last",
        "text-indent",
        "line-height",
        "vertical-align",
        "list-style-type",
        "white-space",
        "writing-mode",
        "pointer-events",
        "letter-spacing",
        "margin",
        "margin-top",
        "margin-bottom",
        "margin-left",
        "margin-right",
        "margin-inline-start",
        "margin-inline-end",
        "padding",
        "padding-top",
        "padding-bottom",
        "padding-left",
        "padding-right",
        "padding-inline-start",
        "padding-inline-end",
        "width",
        "min-width",
        "max-width",
        "height",
        "min-height",
        "max-height",
        "box-sizing",
        "border",
        "border-top",
        "border-bottom",
        "border-left",
        "border-right",
        "border-color",
        "border-style",
        "border-width",
        "border-radius",
        "opacity",
        "overflow",
        "position",
        "left",
        "top",
        "right",
        "bottom",
        "transform",
        "transform-origin",
        "display",
        "flex-direction",
        "justify-content",
        "align-items",
        "writing-mode",
        "pointer-events",
        "object-fit",
        "z-index",
        "table-layout",
        "border-collapse",
    ]);
    let office_svg_attrs = &[
        "viewBox",
        "viewbox",
        "width",
        "height",
        "x",
        "y",
        "x1",
        "y1",
        "x2",
        "y2",
        "cx",
        "cy",
        "r",
        "rx",
        "ry",
        "d",
        "points",
        "fill",
        "fill-opacity",
        "stroke",
        "stroke-width",
        "stroke-dasharray",
        "stroke-linecap",
        "stroke-linejoin",
        "stroke-opacity",
        "opacity",
        "offset",
        "stop-color",
        "stop-opacity",
        "preserveAspectRatio",
        "preserveaspectratio",
        "gradientUnits",
        "gradientunits",
        "transform",
    ];
    Builder::new()
        .tags(tags)
        .add_generic_attributes(&["id", "class", "style"])
        .filter_style_properties(style_props)
        .add_tag_attributes("img", &["data-ov-media", "alt", "width"])
        .add_tag_attributes("a", &["href"])
        .add_tag_attributes("td", &["colspan", "rowspan"])
        .add_tag_attributes("th", &["colspan", "rowspan"])
        .add_tag_attributes("ol", &["start"])
        .add_tag_attributes("svg", office_svg_attrs)
        .add_tag_attributes("g", office_svg_attrs)
        .add_tag_attributes("linearGradient", office_svg_attrs)
        .add_tag_attributes("lineargradient", office_svg_attrs)
        .add_tag_attributes("radialGradient", office_svg_attrs)
        .add_tag_attributes("radialgradient", office_svg_attrs)
        .add_tag_attributes("stop", office_svg_attrs)
        .add_tag_attributes("path", office_svg_attrs)
        .add_tag_attributes("rect", office_svg_attrs)
        .add_tag_attributes("circle", office_svg_attrs)
        .add_tag_attributes("ellipse", office_svg_attrs)
        .add_tag_attributes("line", office_svg_attrs)
        .add_tag_attributes("polyline", office_svg_attrs)
        .add_tag_attributes("polygon", office_svg_attrs)
        .link_rel(Some("noopener noreferrer"))
        .url_schemes(HashSet::from(["http", "https", "mailto", "tel"]))
        .attribute_filter(|el, attr, val| office_attribute_filter(CssPolicy::Docx, el, attr, val))
        .clean(raw)
        .to_string()
}

pub(crate) fn sanitize_slide_html(raw: &str) -> String {
    let tags: HashSet<&'static str> = HashSet::from([
        "h1",
        "h2",
        "h3",
        "h4",
        "p",
        "div",
        "span",
        "strong",
        "em",
        "u",
        "s",
        "sub",
        "sup",
        "ul",
        "ol",
        "li",
        "table",
        "colgroup",
        "col",
        "thead",
        "tbody",
        "tr",
        "th",
        "td",
        "img",
        "br",
        "a",
        "svg",
        "g",
        "defs",
        "linearGradient",
        "lineargradient",
        "radialGradient",
        "radialgradient",
        "stop",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
    ]);
    let style_props: HashSet<&'static str> = HashSet::from([
        "color",
        "background-color",
        "background",
        "font-size",
        "font-weight",
        "font-style",
        "font-family",
        "text-decoration",
        "text-align",
        "text-align-last",
        "text-indent",
        "line-height",
        "vertical-align",
        "list-style-type",
        "margin",
        "margin-top",
        "margin-bottom",
        "margin-inline-start",
        "margin-inline-end",
        "padding",
        "padding-top",
        "padding-bottom",
        "padding-left",
        "padding-right",
        "width",
        "height",
        "box-sizing",
        "border",
        "border-top",
        "border-bottom",
        "border-left",
        "border-right",
        "border-radius",
        "opacity",
        "overflow",
        "position",
        "left",
        "top",
        "transform",
        "transform-origin",
        "display",
        "flex-direction",
        "justify-content",
        "align-items",
        "writing-mode",
        "pointer-events",
        "object-fit",
        "z-index",
        "table-layout",
        "border-collapse",
    ]);
    let svg_attrs = &[
        "viewBox",
        "viewbox",
        "width",
        "height",
        "x",
        "y",
        "x1",
        "y1",
        "x2",
        "y2",
        "cx",
        "cy",
        "r",
        "rx",
        "ry",
        "d",
        "points",
        "fill",
        "fill-opacity",
        "stroke",
        "stroke-width",
        "stroke-dasharray",
        "stroke-linecap",
        "stroke-linejoin",
        "opacity",
        "offset",
        "stop-color",
        "stop-opacity",
        "preserveAspectRatio",
        "preserveaspectratio",
        "gradientUnits",
        "gradientunits",
        "transform",
    ];
    Builder::new()
        .tags(tags)
        .add_generic_attributes(&["id", "class", "style"])
        .filter_style_properties(style_props)
        .add_tag_attributes("img", &["data-ov-media", "alt"])
        .add_tag_attributes("a", &["href"])
        .add_tag_attributes("td", &["colspan", "rowspan"])
        .add_tag_attributes("th", &["colspan", "rowspan"])
        .add_tag_attributes("svg", svg_attrs)
        .add_tag_attributes("g", svg_attrs)
        .add_tag_attributes("linearGradient", svg_attrs)
        .add_tag_attributes("lineargradient", svg_attrs)
        .add_tag_attributes("radialGradient", svg_attrs)
        .add_tag_attributes("radialgradient", svg_attrs)
        .add_tag_attributes("stop", svg_attrs)
        .add_tag_attributes("path", svg_attrs)
        .add_tag_attributes("rect", svg_attrs)
        .add_tag_attributes("circle", svg_attrs)
        .add_tag_attributes("ellipse", svg_attrs)
        .add_tag_attributes("line", svg_attrs)
        .add_tag_attributes("polyline", svg_attrs)
        .add_tag_attributes("polygon", svg_attrs)
        .link_rel(Some("noopener noreferrer"))
        .url_schemes(HashSet::from(["http", "https", "mailto", "tel"]))
        .attribute_filter(|el, attr, val| office_attribute_filter(CssPolicy::Slide, el, attr, val))
        .clean(raw)
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ErrorCode, ReadSeek, ResourceUri};
    use std::io::{Cursor, Write};
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingMemHandle {
        uri: ResourceUri,
        bytes: Vec<u8>,
        seekable_opens: AtomicUsize,
    }

    impl CountingMemHandle {
        fn new(bytes: Vec<u8>) -> Self {
            Self {
                uri: ResourceUri::parse("file:///D:/offices/test.docx").expect("uri"),
                bytes,
                seekable_opens: AtomicUsize::new(0),
            }
        }
    }

    impl ResourceHandle for CountingMemHandle {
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
            self.seekable_opens.fetch_add(1, Ordering::SeqCst);
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
    }

    fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in entries {
                zw.start_file(*name, opts).expect("start file");
                zw.write_all(data).expect("write");
            }
            zw.finish().expect("finish");
        }
        cursor.into_inner()
    }

    #[test]
    fn rejects_zip_slip_and_oversized_entries() {
        let slip_zip = build_zip(&[("../evil.xml", b"x")]);
        let mut archive = ZipArchive::new(Cursor::new(slip_zip)).unwrap();
        let err = validate_zip_archive(&mut archive).unwrap_err();
        assert_eq!(err.code, ErrorCode::CorruptedDocument);

        let big_zip = build_zip(&[("word/document.xml", &[b'a'; 128])]);
        let mut archive = ZipArchive::new(Cursor::new(big_zip)).unwrap();
        let err = read_zip_text_limited(&mut archive, "word/document.xml", 64).unwrap_err();
        assert_eq!(err.code, ErrorCode::CorruptedDocument);
    }

    #[test]
    fn sanitizes_svg_and_blocks_non_svg_roots() {
        let hostile = br##"<svg viewBox="0 0 100 100" onload="alert(1)"><script>alert(1)</script><foreignObject><div>x</div></foreignObject><use href="https://evil.example/x.svg#a"/><use href="#grad"/><rect x="1" y="2" width="10" height="10" onclick="evil()" fill="red"/></svg>"##;
        let clean_bytes = sanitize_svg_bytes(hostile).expect("sanitized svg");
        let clean = String::from_utf8(clean_bytes).unwrap();
        assert!(clean.contains("<svg xmlns=\"http://www.w3.org/2000/svg\""));
        assert!(clean.contains("<rect"));
        assert!(clean.contains("href=\"#grad\""));
        assert!(!clean.contains("<script"));
        assert!(!clean.contains("foreignObject"));
        assert!(!clean.contains("onload"));
        assert!(!clean.contains("onclick"));
        assert!(!clean.contains("https://evil.example"));

        assert!(sanitize_svg_bytes(b"<html><body>nope</body></html>").is_none());
    }

    #[test]
    fn lazy_media_store_loads_on_demand_and_evicts_lru() {
        let zip_bytes = build_zip(&[
            ("word/media/a.png", b"\x89PNG\r\n\x1a\naaaaaaaaaa"),
            ("word/media/b.png", b"\x89PNG\r\n\x1a\nbbbbbbbbbb"),
            ("word/media/c.png", b"\x89PNG\r\n\x1a\ncccccccccc"),
            (
                "word/media/d.svg",
                br#"<svg width="10" height="10"><script>bad()</script><circle cx="5" cy="5" r="4"/></svg>"#,
            ),
        ]);
        let handle = Arc::new(CountingMemHandle::new(zip_bytes));
        let paths = HashMap::from([
            ("a".to_string(), "word/media/a.png".to_string()),
            ("b".to_string(), "word/media/b.png".to_string()),
            ("c".to_string(), "word/media/c.png".to_string()),
            ("d".to_string(), "word/media/d.svg".to_string()),
        ]);
        // Max bytes = 40 -> each 18-byte item fits (<= 20), max 2 items fit in 40 bytes.
        let store = LazyMediaStore::with_limits(handle.clone(), paths, 40, 2);

        assert_eq!(handle.seekable_opens.load(Ordering::SeqCst), 0);

        let (a1, mime_a) = store.read_media("a").unwrap();
        assert_eq!(mime_a, "image/png");
        assert_eq!(handle.seekable_opens.load(Ordering::SeqCst), 1);

        let (a2, _) = store.read_media("a").unwrap();
        assert!(Arc::ptr_eq(&a1, &a2));
        assert_eq!(handle.seekable_opens.load(Ordering::SeqCst), 1);

        let _ = store.read_media("b").unwrap();
        assert_eq!(handle.seekable_opens.load(Ordering::SeqCst), 2);

        // Touch `a`, then insert `c` so `b` is evicted instead of `a`.
        let _ = store.read_media("a").unwrap();
        let _ = store.read_media("c").unwrap();
        assert_eq!(handle.seekable_opens.load(Ordering::SeqCst), 3);

        let (a3, _) = store.read_media("a").unwrap();
        assert!(Arc::ptr_eq(&a1, &a3));
        assert_eq!(handle.seekable_opens.load(Ordering::SeqCst), 3);

        let _ = store.read_media("b").unwrap();
        assert_eq!(handle.seekable_opens.load(Ordering::SeqCst), 4);

        let (svg_bytes, svg_mime) = store.read_media("d").unwrap();
        assert_eq!(svg_mime, "image/svg+xml");
        let svg_str = std::str::from_utf8(&svg_bytes).unwrap();
        assert!(!svg_str.contains("<script"));
        assert!(svg_str.contains("<circle"));
    }

    #[test]
    fn sanitizes_office_and_slide_html_styles_and_vectors() {
        let doc_html = sanitize_office_html(
            r##"<p style="color:#1d4ed8;background-image:url(https://evil.test/x);position:fixed">Hello<script>alert(1)</script></p><a href="#ov-fn-1">1</a><svg viewBox="0 0 20 20"><defs><linearGradient id="ov-dg-1" x1="0%" y1="0%" x2="100%" y2="0%"><stop offset="0%" stop-color="#FF0000" stop-opacity="0.8"/></linearGradient></defs><rect x="0" y="0" width="20" height="20" fill="url(#ov-dg-1)"/><rect x="0" y="0" width="5" height="5" fill="url(https://evil.test/g.svg#x)"/></svg>"##,
        );
        assert!(doc_html.contains("color:#1d4ed8"));
        assert!(!doc_html.contains("evil.test"));
        assert!(!doc_html.contains("position:fixed"));
        assert!(!doc_html.contains("<script>"));
        assert!(doc_html.contains("href=\"#ov-fn-1\""));
        assert!(doc_html.contains("<linearGradient"), "got: {doc_html}");
        assert!(doc_html.contains("url(#ov-dg-1)"), "got: {doc_html}");

        let slide_html = sanitize_slide_html(
            r##"<div style="position:absolute;left:10px;top:20px;width:200px;height:100px;background:linear-gradient(180deg,#fff,#ddd)"><svg viewBox="0 0 200 100" width="200" height="100"><rect x="0" y="0" width="200" height="100" rx="8" fill="#2563eb" stroke="#1e40af" stroke-width="2"/></svg></div>"##,
        );
        assert!(
            slide_html.contains("position:absolute") || slide_html.contains("position: absolute"),
            "got: {slide_html}"
        );
        assert!(slide_html.contains("linear-gradient"), "got: {slide_html}");
        assert!(slide_html.contains("<svg"), "got: {slide_html}");
        assert!(slide_html.contains("<rect"), "got: {slide_html}");
        assert!(slide_html.contains("#2563eb"), "got: {slide_html}");
    }
    fn build_zip_deflated(entries: &[(&str, usize)]) -> Vec<u8> {
        // Entries filled with zeros, deflated: declared size is large while
        // the archive itself stays tiny.
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            let chunk = vec![0u8; 1024 * 1024];
            for (name, mib) in entries {
                zw.start_file(*name, opts).expect("start");
                for _ in 0..*mib {
                    zw.write_all(&chunk).expect("write");
                }
            }
            zw.finish().expect("finish");
        }
        cursor.into_inner()
    }

    #[test]
    fn tiered_zip_validation_skips_large_media_but_rejects_core_bombs() {
        // Unrelated 40 MiB video + OLE embedding: skipped with a reason.
        let zip = build_zip_deflated(&[
            ("word/document.xml", 1),
            ("word/media/video.mp4", 40),
            ("word/embeddings/oleObject1.bin", 40),
        ]);
        let mut archive = ZipArchive::new(Cursor::new(zip)).unwrap();
        let validation = validate_zip_archive(&mut archive).expect("large media must not reject");
        assert!(validation
            .complex_reasons
            .contains(&"large_media".to_string()));

        // Total declared size far beyond the old 256 MiB cap, all non-core.
        let many: Vec<(String, usize)> = (0..9)
            .map(|i| (format!("ppt/media/movie{i}.mp4"), 40))
            .collect();
        let refs: Vec<(&str, usize)> = many.iter().map(|(n, m)| (n.as_str(), *m)).collect();
        let zip = build_zip_deflated(&refs);
        let mut archive = ZipArchive::new(Cursor::new(zip)).unwrap();
        assert!(validate_zip_archive(&mut archive).is_ok());

        // Oversized core part still rejects.
        let zip = build_zip_deflated(&[("word/document.xml", 40)]);
        let mut archive = ZipArchive::new(Cursor::new(zip)).unwrap();
        assert!(validate_zip_archive(&mut archive).is_err());

        // Compression-ratio bomb in a core part rejects even below size cap.
        let zip = build_zip_deflated(&[("xl/sharedStrings.xml", 4)]);
        let mut archive = ZipArchive::new(Cursor::new(zip)).unwrap();
        assert!(validate_zip_archive(&mut archive).is_err());
    }

    #[test]
    fn zip_path_validation_allows_legal_dots_and_colons() {
        for ok_name in [
            "word/media/a..b.png",
            "word/media/dir/a:b.png",
            "a.../b.xml",
        ] {
            let zip = build_zip(&[(ok_name, b"x")]);
            let mut archive = ZipArchive::new(Cursor::new(zip)).unwrap();
            assert!(
                validate_zip_archive(&mut archive).is_ok(),
                "{ok_name} should be allowed"
            );
        }
        for bad_name in [
            "../evil.xml",
            "word/../../evil.xml",
            "word\\..\\evil.xml",
            "/abs.xml",
        ] {
            let zip = build_zip(&[(bad_name, b"x")]);
            let mut archive = ZipArchive::new(Cursor::new(zip)).unwrap();
            assert!(
                validate_zip_archive(&mut archive).is_err(),
                "{bad_name} should be rejected"
            );
        }
    }

    #[test]
    fn prefixed_zip_archive_is_recognized() {
        let zip = build_zip(&[("word/document.xml", b"<w:document/>")]);
        let mut prefixed = b"SELF-EXTRACTING-STUB-PREFIX".to_vec();
        prefixed.extend_from_slice(&zip);
        let mut archive = ZipArchive::new(Cursor::new(prefixed)).expect("prefixed zip opens");
        assert!(validate_zip_archive(&mut archive).is_ok());
        let text = read_zip_text_limited(&mut archive, "word/document.xml", 1024)
            .expect("read prefixed entry");
        assert!(text.contains("w:document"));
    }

    #[test]
    fn xml_depth_guard_rejects_deep_nesting() {
        let deep = format!("{}x{}", "<a>".repeat(400), "</a>".repeat(400));
        assert!(xml_depth_exceeds(&deep, MAX_XML_DEPTH));
        let shallow = format!("{}x{}", "<a>".repeat(50), "</a>".repeat(50));
        assert!(!xml_depth_exceeds(&shallow, MAX_XML_DEPTH));
        // Comments / CDATA / quoted attrs must not count as nesting.
        let tricky = format!(
            "<a title=\"{}\"><!-- {} --><![CDATA[{}]]></a>",
            "<b>".repeat(400),
            "<b>".repeat(400),
            "<b>".repeat(400)
        );
        assert!(!xml_depth_exceeds(&tricky, MAX_XML_DEPTH));

        let zip = build_zip(&[("word/document.xml", deep.as_bytes())]);
        let mut archive = ZipArchive::new(Cursor::new(zip)).unwrap();
        assert!(read_zip_text_limited(&mut archive, "word/document.xml", 1 << 20).is_err());
    }

    #[test]
    fn docx_sanitizer_bounds_positioning_and_forged_anchors() {
        let html = sanitize_office_html(
            r##"<div id="app-root" class="ov-docx-shape evil" style="position:absolute;left:-99999px;top:-99999px;width:99999px;height:99999px;z-index:99999;pointer-events:auto;transform:translate(5000px,5000px) rotate(720deg)">x</div><a href="javascript:alert(1)">a</a><a href="data:text/html;base64,PHNjcmlwdD4=">b</a><a href="//evil.test/x">c</a><a href="relative/path">d</a><a href="https://example.com/x">e</a><a href="mailto:a@example.com">f</a><a href="#ov-fn-1">g</a><a href="#app-root">h</a><p id="ov-p-3" class="ov-align-center">i</p>"##,
        );
        assert!(!html.contains("app-root"), "got: {html}");
        assert!(!html.contains("evil"), "got: {html}");
        assert!(html.contains("ov-docx-shape"), "got: {html}");
        assert!(!html.contains("-99999"), "got: {html}");
        assert!(!html.contains("99999"), "got: {html}");
        assert!(!html.contains("pointer-events:auto"), "got: {html}");
        assert!(!html.contains("translate"), "got: {html}");
        assert!(html.contains("rotate(360deg)"), "got: {html}");
        assert!(!html.contains("javascript:"), "got: {html}");
        assert!(!html.contains("data:text"), "got: {html}");
        assert!(!html.contains("evil.test"), "got: {html}");
        assert!(!html.contains("relative/path"), "got: {html}");
        assert!(html.contains("https://example.com/x"), "got: {html}");
        assert!(html.contains("mailto:a@example.com"), "got: {html}");
        assert!(html.contains("href=\"#ov-fn-1\""), "got: {html}");
        assert!(html.contains("id=\"ov-p-3\""), "got: {html}");
    }

    #[test]
    fn media_mime_comes_from_magic_bytes_not_extension() {
        let zip_bytes = build_zip(&[
            ("word/media/fake.png", b"\xff\xd8\xff\xe0jpeg-bytes"),
            (
                "word/media/evil.png",
                b"<html><script>alert(1)</script></html>",
            ),
        ]);
        let handle = Arc::new(CountingMemHandle::new(zip_bytes));
        let paths = HashMap::from([
            ("fake".to_string(), "word/media/fake.png".to_string()),
            ("evil".to_string(), "word/media/evil.png".to_string()),
        ]);
        let store = LazyMediaStore::new(handle, paths);
        let (_, mime) = store.read_media("fake").expect("jpeg in png clothing");
        assert_eq!(mime, "image/jpeg");
        assert!(store.read_media("evil").is_err());
    }

    #[test]
    fn clamps_uppercase_px_and_non_px_units_and_sniffs_svg_across_4096_utf8_boundary() {
        let css_html = sanitize_office_html(
            r#"<div style="position:absolute;left:-99999PX;width:99999PT;font-size:9999vw">x</div>"#,
        );
        assert!(!css_html.contains("99999"), "got: {css_html}");
        assert!(!css_html.contains("9999vw"), "got: {css_html}");
        assert!(css_html.contains("font-size:100vw"), "got: {css_html}");

        // Place a 3-byte UTF-8 CJK character ('中') straddling byte 4096.
        let mut svg = b"<svg xmlns='http://www.w3.org/2000/svg'><!-- ".to_vec();
        while svg.len() < 4095 {
            svg.push(b'a');
        }
        svg.extend_from_slice("中".as_bytes());
        svg.extend_from_slice(b" --></svg>");
        assert_eq!(sniff_media_mime(&svg), Some("image/svg+xml"));
    }
}
