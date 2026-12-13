use crate::BoxedReadSeek;
use ammonia::Builder;
use omniview_core::{AppError, ResourceHandle};
use roxmltree::{Document, Node};
use std::borrow::Cow;
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufReader, Read, Seek};
use std::sync::{Arc, Mutex, RwLock};
use zip::ZipArchive;

pub const MAX_ZIP_ENTRIES: usize = 20_000;
pub const MAX_SINGLE_ENTRY_BYTES: u64 = 32 * 1024 * 1024;
pub const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 256 * 1024 * 1024;
pub const MAX_TEXT_ENTRY_BYTES: u64 = 16 * 1024 * 1024;
pub const MEDIA_CACHE_MAX_BYTES: usize = 32 * 1024 * 1024;
pub const MEDIA_CACHE_MAX_ITEMS: usize = 64;

pub(crate) fn validate_zip_archive<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
) -> Result<(), AppError> {
    if archive.len() > MAX_ZIP_ENTRIES {
        return Err(AppError::corrupted_document(
            "zip archive exceeds entry limit",
        ));
    }
    let mut total_uncompressed: u64 = 0;
    for i in 0..archive.len() {
        let file = archive
            .by_index(i)
            .map_err(|_| AppError::corrupted_document("corrupted zip entry"))?;
        let name = file.name();
        if name.starts_with('/')
            || name.starts_with('\\')
            || name.contains("..")
            || name.contains(':')
        {
            return Err(AppError::corrupted_document("unsafe zip archive path"));
        }
        let size = file.size();
        if size > MAX_SINGLE_ENTRY_BYTES {
            return Err(AppError::corrupted_document("zip entry exceeds size limit"));
        }
        total_uncompressed = total_uncompressed.saturating_add(size);
        if total_uncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES {
            return Err(AppError::corrupted_document(
                "zip archive exceeds uncompressed size limit",
            ));
        }
    }
    Ok(())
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

pub(crate) fn read_zip_text_limited<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    path: &str,
    max_bytes: u64,
) -> Result<String, AppError> {
    let bytes = read_zip_bytes_limited(archive, path, max_bytes)?;
    String::from_utf8(bytes)
        .map_err(|_| AppError::corrupted_document(format!("invalid utf8 in {path}")))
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

pub(crate) fn guess_media_mime(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".bmp") {
        "image/bmp"
    } else {
        "application/octet-stream"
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

        let raw_bytes =
            read_zip_bytes_limited(&mut archive, &archive_path, MAX_SINGLE_ENTRY_BYTES)?;
        let mime = guess_media_mime(&archive_path);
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

pub(crate) fn sanitize_inline_css(raw: &str) -> String {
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
        if is_allowed_inline_css_prop(&prop) && is_safe_css_value(&prop, val) {
            kept.push(format!("{prop}:{val}"));
        }
    }
    kept.join(";")
}

fn office_style_filter<'a>(
    _element: &str,
    attribute: &str,
    value: &'a str,
) -> Option<Cow<'a, str>> {
    if attribute == "style" {
        let clean = sanitize_inline_css(value);
        if clean.is_empty() {
            None
        } else {
            Some(Cow::Owned(clean))
        }
    } else if matches!(attribute, "fill" | "stroke") && value.to_ascii_lowercase().contains("url(")
    {
        let trim = value.trim();
        let ok = trim.starts_with("url(#")
            && trim.ends_with(')')
            && trim[5..trim.len() - 1]
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
        if ok {
            Some(Cow::Borrowed(trim))
        } else {
            None
        }
    } else {
        Some(Cow::Borrowed(value))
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
        .attribute_filter(office_style_filter)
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
        .attribute_filter(office_style_filter)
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
}
