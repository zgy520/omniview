use crate::archive::{decode_text_bytes, resolve_relative_archive_path, EpubArchive};
pub use crate::cfi::{
    extract_raw_block_cfi_infos, format_epub_cfi, format_epub_cfi_offset, parse_epub_cfi,
    parse_epub_cfi_full, RawBlockCfiInfo,
};
use crate::css::{
    has_unsafe_css_value, sanitize_and_scope_css_with_options, sanitize_inline_style_for,
    sanitize_inline_style_with, CssOptions, StyleSubject,
};
use ammonia::{Builder, UrlRelative};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::HashSet;

const RES_PREFIX: &str = "omniview-epub://res/";
const MAX_ROOT_CLASSES: usize = 16;
const MAX_ROOT_CLASS_LEN: usize = 64;
const MAX_LANG_TAG_LEN: usize = 35;
const MAX_MEDIA_QUERY_LEN: usize = 256;
const ROOT_SCAN_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone)]
pub struct ProcessedChapter {
    pub html: String,
    pub css: String,
    pub viewport: Option<[u32; 2]>,
    pub root: EpubChapterRoot,
}

/// Presentation attributes of one of a chapter's root elements, already validated: classes are
/// restricted to a safe character set, `lang` to BCP 47 characters, `dir` to its keywords, and
/// `style` went through the CSS sanitizer with root protections.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubRootElement {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub class: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub style: Option<String>,
}

/// The chapter's `<html>` and `<body>` attributes; the shell renders them on its `<ov-html>` /
/// `<ov-body>` wrappers so publisher rules such as `body.p-text p` keep matching.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubChapterRoot {
    #[serde(default)]
    pub html: EpubRootElement,
    #[serde(default)]
    pub body: EpubRootElement,
}

pub(crate) fn has_scheme_or_protocol_rel(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.starts_with("//") {
        return true;
    }
    if let Some(colon) = trimmed.find(':') {
        let before = &trimmed[..colon];
        if !before.contains('/') && !before.contains('#') && !before.contains('?') {
            return true;
        }
    }
    false
}

/// Processes a full chapter XHTML document: extracts & sanitizes linked `<link rel="stylesheet">`
/// and `<style>` CSS into scoped `.ov-epub-publisher` rules, extracts fixed-layout viewport
/// dimensions if declared, keeps the root elements' presentation attributes, and sanitizes body
/// HTML/SVG/MathML.
pub fn process_chapter_xhtml(
    raw_xhtml: &str,
    chapter_path: &str,
    archive: &EpubArchive,
    fixed_layout: bool,
) -> ProcessedChapter {
    let opts = CssOptions::for_layout(fixed_layout);
    let css = extract_and_sanitize_chapter_css(raw_xhtml, chapter_path, archive, opts);
    let viewport = extract_viewport_dimensions(raw_xhtml).or_else(|| {
        fixed_layout
            .then(|| extract_fixed_viewport_fallback(raw_xhtml, chapter_path, archive))
            .flatten()
    });
    let root = extract_chapter_root(raw_xhtml, chapter_path, opts);
    let html = sanitize_chapter_html_with(raw_xhtml, chapter_path, opts);
    ProcessedChapter {
        html,
        css,
        viewport,
        root,
    }
}

/// Reads `class`, `lang` (or `xml:lang`), `dir` and `style` of the first `<html>` and `<body>`.
pub fn extract_chapter_root(
    raw_xhtml: &str,
    chapter_path: &str,
    opts: CssOptions,
) -> EpubChapterRoot {
    let element = |tag_name: &str, subject: StyleSubject| -> EpubRootElement {
        // `<html>` and `<body>` start tags sit near the top, after at most the `<head>`.
        let prefix = &raw_xhtml[..floor_char_boundary(raw_xhtml, ROOT_SCAN_BYTES)];
        let Some(tag) = scan_tags(prefix, tag_name).into_iter().next() else {
            return EpubRootElement::default();
        };
        EpubRootElement {
            class: extract_attr(tag, "class").and_then(|c| sanitize_root_classes(&c)),
            lang: extract_attr(tag, "lang")
                .or_else(|| extract_attr(tag, "xml:lang"))
                .and_then(|l| sanitize_lang_tag(&l)),
            dir: extract_attr(tag, "dir").and_then(|d| {
                let norm = d.trim().to_ascii_lowercase();
                matches!(norm.as_str(), "ltr" | "rtl" | "auto").then_some(norm)
            }),
            style: extract_attr(tag, "style")
                .and_then(|s| sanitize_inline_style_for(&s, chapter_path, opts, subject)),
        }
    };
    EpubChapterRoot {
        html: element("html", StyleSubject::Html),
        body: element("body", StyleSubject::Body),
    }
}

/// Keeps class tokens made of letters, digits, `-` and `_`, never the reader's own `ov-` prefix.
fn sanitize_root_classes(raw: &str) -> Option<String> {
    let tokens: Vec<&str> = raw
        .split_ascii_whitespace()
        .filter(|t| {
            t.len() <= MAX_ROOT_CLASS_LEN
                && !t.to_ascii_lowercase().starts_with("ov-")
                && t.chars()
                    .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
        })
        .take(MAX_ROOT_CLASSES)
        .collect();
    (!tokens.is_empty()).then(|| tokens.join(" "))
}

fn sanitize_lang_tag(raw: &str) -> Option<String> {
    let tag = raw.trim();
    (!tag.is_empty()
        && tag.len() <= MAX_LANG_TAG_LEN
        && tag.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
    .then(|| tag.to_string())
}

/// Media query a stylesheet is limited to, or `None` when it always applies. Returns
/// `Some(Err(()))` for a query that cannot be passed through safely.
fn stylesheet_media(tag: &str) -> Option<Result<String, ()>> {
    let media = extract_attr(tag, "media")?;
    let trimmed = media.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("all") {
        return None;
    }
    if trimmed.len() > MAX_MEDIA_QUERY_LEN
        || trimmed.contains(['{', '}', ';', '<', '>'])
        || has_unsafe_css_value(trimmed)
    {
        return Some(Err(()));
    }
    Some(Ok(trimmed.to_string()))
}

fn push_stylesheet(combined: &mut String, scoped: &str, media: Option<&str>) {
    if scoped.trim().is_empty() {
        return;
    }
    match media {
        Some(query) => {
            combined.push_str("@media ");
            combined.push_str(query);
            combined.push_str(" {\n");
            combined.push_str(scoped);
            combined.push_str("}\n");
        }
        None => combined.push_str(scoped),
    }
}

fn floor_char_boundary(s: &str, max_byte: usize) -> usize {
    let mut idx = max_byte.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

pub(crate) fn find_head_slice<'a>(
    raw_xhtml: &'a str,
    lower: &str,
    unclosed_head_limit: Option<usize>,
) -> &'a str {
    if let Some(h_start) = lower.find("<head") {
        let end = lower[h_start..]
            .find("</head>")
            .map(|e| h_start + e)
            .unwrap_or_else(|| {
                unclosed_head_limit
                    .map(|limit| floor_char_boundary(raw_xhtml, h_start.saturating_add(limit)))
                    .unwrap_or(raw_xhtml.len())
            });
        return &raw_xhtml[h_start..end];
    }
    let end = lower
        .find("<body")
        .unwrap_or_else(|| floor_char_boundary(raw_xhtml, 8192));
    &raw_xhtml[..end]
}

/// Extracts fixed-layout `<meta name="viewport" content="width=..., height=...">` dimensions.
pub fn extract_viewport_dimensions(raw_xhtml: &str) -> Option<[u32; 2]> {
    let lower = raw_xhtml.to_ascii_lowercase();
    let head_slice = find_head_slice(raw_xhtml, &lower, Some(8192));

    for tag in scan_tags(head_slice, "meta") {
        let name = extract_attr(tag, "name").unwrap_or_default();
        if !name.eq_ignore_ascii_case("viewport") {
            continue;
        }
        let Some(content) = extract_attr(tag, "content") else {
            continue;
        };
        let mut width: Option<u32> = None;
        let mut height: Option<u32> = None;
        for part in content.split([',', ';']) {
            let Some((k_raw, v_raw)) = part.split_once('=') else {
                continue;
            };
            let k = k_raw.trim().to_ascii_lowercase();
            let v_str = v_raw.trim().trim_end_matches("px").trim();
            if let Ok(num) = v_str.parse::<f32>() {
                if num.is_finite() && (50.0..=10_000.0).contains(&num) {
                    let rounded = num.round() as u32;
                    if k == "width" {
                        width = Some(rounded);
                    } else if k == "height" {
                        height = Some(rounded);
                    }
                }
            }
        }
        if let (Some(w), Some(h)) = (width, height) {
            return Some([w, h]);
        }
    }
    None
}

fn valid_fxl_dim(w: u32, h: u32) -> Option<[u32; 2]> {
    ((16..=16_000).contains(&w) && (16..=16_000).contains(&h)).then_some([w, h])
}

fn parse_svg_len(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    if trimmed.ends_with('%') {
        return None;
    }
    let numeric = trimmed
        .strip_suffix("px")
        .or_else(|| trimmed.strip_suffix("pt"))
        .unwrap_or(trimmed)
        .trim();
    let v = numeric.parse::<f32>().ok()?;
    (v.is_finite() && (16.0..=16_000.0).contains(&v)).then(|| v.round() as u32)
}

fn extract_svg_viewport_dimensions(svg_text: &str) -> Option<[u32; 2]> {
    let prefix = &svg_text[..floor_char_boundary(svg_text, 16 * 1024)];
    for tag in scan_tags(prefix, "svg") {
        if let Some(vb) = extract_attr(tag, "viewbox").or_else(|| extract_attr(tag, "viewBox")) {
            let nums: Vec<f32> = vb
                .split(|c: char| c.is_ascii_whitespace() || c == ',')
                .filter(|s| !s.is_empty())
                .filter_map(|s| s.parse::<f32>().ok())
                .collect();
            if nums.len() == 4
                && nums[2].is_finite()
                && nums[3].is_finite()
                && (16.0..=16_000.0).contains(&nums[2])
                && (16.0..=16_000.0).contains(&nums[3])
            {
                return Some([nums[2].round() as u32, nums[3].round() as u32]);
            }
        }
        if let (Some(w_raw), Some(h_raw)) =
            (extract_attr(tag, "width"), extract_attr(tag, "height"))
        {
            if let (Some(w), Some(h)) = (parse_svg_len(&w_raw), parse_svg_len(&h_raw)) {
                return Some([w, h]);
            }
        }
    }
    None
}

/// Probes natural pixel dimensions of PNG, GIF, JPEG, WebP, or SVG bytes without external crates.
pub fn probe_image_dimensions(bytes: &[u8], media_type: &str) -> Option<[u32; 2]> {
    if bytes.len() >= 24 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        return valid_fxl_dim(w, h);
    }
    if bytes.len() >= 10 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        let w = u32::from(u16::from_le_bytes([bytes[6], bytes[7]]));
        let h = u32::from(u16::from_le_bytes([bytes[8], bytes[9]]));
        return valid_fxl_dim(w, h);
    }
    if bytes.len() >= 4 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
        let mut i = 2usize;
        while i + 1 < bytes.len() {
            while i < bytes.len() && bytes[i] != 0xFF {
                i += 1;
            }
            while i < bytes.len() && bytes[i] == 0xFF {
                i += 1;
            }
            if i >= bytes.len() {
                break;
            }
            let marker = bytes[i];
            i += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if marker == 0x00 || marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
                continue;
            }
            if i + 2 > bytes.len() {
                break;
            }
            let seg_len = usize::from(u16::from_be_bytes([bytes[i], bytes[i + 1]]));
            if seg_len < 2 || i + seg_len > bytes.len() {
                break;
            }
            if (0xC0..=0xCF).contains(&marker)
                && !matches!(marker, 0xC4 | 0xC8 | 0xCC)
                && seg_len >= 7
            {
                let h = u32::from(u16::from_be_bytes([bytes[i + 3], bytes[i + 4]]));
                let w = u32::from(u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]));
                return valid_fxl_dim(w, h);
            }
            i += seg_len;
        }
    }
    if bytes.len() >= 30 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        let chunk = &bytes[12..16];
        if chunk == b"VP8X" {
            let w = 1 + u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]);
            let h = 1 + u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]);
            return valid_fxl_dim(w, h);
        }
        if chunk == b"VP8L" && bytes[20] == 0x2F {
            let bits = u32::from_le_bytes([bytes[21], bytes[22], bytes[23], bytes[24]]);
            let w = (bits & 0x3FFF) + 1;
            let h = ((bits >> 14) & 0x3FFF) + 1;
            return valid_fxl_dim(w, h);
        }
        if chunk == b"VP8 " && &bytes[23..26] == b"\x9D\x01\x2A" {
            let w = u32::from(u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3FFF);
            let h = u32::from(u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3FFF);
            return valid_fxl_dim(w, h);
        }
    }
    if media_type.to_ascii_lowercase().contains("svg")
        || std::str::from_utf8(&bytes[..bytes.len().min(512)])
            .is_ok_and(|s| s.to_ascii_lowercase().contains("<svg"))
    {
        if let Ok(svg_str) = std::str::from_utf8(bytes) {
            return extract_svg_viewport_dimensions(svg_str);
        }
    }
    None
}

fn extract_fixed_viewport_fallback(
    raw_xhtml: &str,
    chapter_path: &str,
    archive: &EpubArchive,
) -> Option<[u32; 2]> {
    let body = extract_body_inner(raw_xhtml);
    if let Some(svg_dims) = extract_svg_viewport_dimensions(body) {
        return Some(svg_dims);
    }
    let img_tags = scan_tags(body, "img");
    let image_tags = scan_tags(body, "image");
    let href = if img_tags.len() == 1 {
        extract_attr(img_tags[0], "src")
    } else if image_tags.len() == 1 {
        extract_attr(image_tags[0], "href").or_else(|| extract_attr(image_tags[0], "xlink:href"))
    } else {
        None
    }?;
    if has_scheme_or_protocol_rel(&href) {
        return None;
    }
    let resolved = resolve_relative_archive_path(chapter_path, &href)?;
    let bytes = archive.read_entry_arc(&resolved).ok()?;
    probe_image_dimensions(&bytes, "")
}

fn extract_and_sanitize_chapter_css(
    raw_xhtml: &str,
    chapter_path: &str,
    archive: &EpubArchive,
    opts: CssOptions,
) -> String {
    let mut combined = String::new();
    let lower = raw_xhtml.to_ascii_lowercase();

    // 1. Linked stylesheets (<link rel="stylesheet" href="...">) in <head>
    let head_slice = find_head_slice(raw_xhtml, &lower, None);

    let resolver = |path: &str| -> Option<String> {
        archive
            .read_entry_arc(path)
            .ok()
            .map(|bytes| decode_text_bytes(&bytes))
    };

    let mut seen_css = HashSet::new();
    for tag in scan_tags(head_slice, "link") {
        let rel = extract_attr(tag, "rel").unwrap_or_default();
        let type_attr = extract_attr(tag, "type").unwrap_or_default();
        let rel_has = |token: &str| {
            rel.split_whitespace()
                .any(|r| r.eq_ignore_ascii_case(token))
        };
        let is_stylesheet = rel_has("stylesheet") || type_attr.eq_ignore_ascii_case("text/css");
        // Alternate stylesheets (e.g. a night style) only apply when a reader selects them.
        if !is_stylesheet || rel_has("alternate") {
            continue;
        }
        let media = match stylesheet_media(tag) {
            Some(Err(())) => continue,
            Some(Ok(query)) => Some(query),
            None => None,
        };
        let Some(href) = extract_attr(tag, "href") else {
            continue;
        };
        if has_scheme_or_protocol_rel(&href) {
            continue;
        }
        let Some(resolved) = resolve_relative_archive_path(chapter_path, &href) else {
            continue;
        };
        if !seen_css.insert(resolved.to_ascii_lowercase()) {
            continue;
        }
        if let Ok(css_bytes) = archive.read_entry_arc(&resolved) {
            let css_text = decode_text_bytes(&css_bytes);
            let scoped =
                sanitize_and_scope_css_with_options(&css_text, &resolved, Some(&resolver), opts);
            push_stylesheet(&mut combined, &scoped, media.as_deref());
        }
    }

    // 2. Inline <style>...</style> blocks
    let mut cursor = 0usize;
    while let Some(rel_open) = lower[cursor..].find("<style") {
        let abs_open = cursor + rel_open;
        let Some(gt_rel) = lower[abs_open..].find('>') else {
            break;
        };
        let content_start = abs_open + gt_rel + 1;
        let Some(close_rel) = lower[content_start..].find("</style>") else {
            break;
        };
        cursor = content_start + close_rel + "</style>".len();
        let media = match stylesheet_media(&raw_xhtml[abs_open..content_start]) {
            Some(Err(())) => continue,
            Some(Ok(query)) => Some(query),
            None => None,
        };
        let style_raw = &raw_xhtml[content_start..content_start + close_rel];
        let scoped =
            sanitize_and_scope_css_with_options(style_raw, chapter_path, Some(&resolver), opts);
        push_stylesheet(&mut combined, &scoped, media.as_deref());
    }

    combined
}

pub(crate) fn scan_tags<'a>(html: &'a str, tag_name: &str) -> Vec<&'a str> {
    let mut tags = Vec::new();
    let lower = html.to_ascii_lowercase();
    let needle = format!("<{}", tag_name.to_ascii_lowercase());
    let mut cursor = 0usize;
    while let Some(rel) = lower[cursor..].find(&needle) {
        let start = cursor + rel;
        let after = start + needle.len();
        let next_b = html.as_bytes().get(after).copied();
        if !matches!(next_b, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')) {
            cursor = after;
            continue;
        }
        if let Some(gt_rel) = html[after..].find('>') {
            let end = after + gt_rel + 1;
            tags.push(&html[start..end]);
            cursor = end;
        } else {
            break;
        }
    }
    tags
}

pub(crate) fn extract_attr(tag: &str, attr_name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let needle = attr_name.to_ascii_lowercase();
    let mut search_from = 0usize;
    while let Some(rel) = lower[search_from..].find(&needle) {
        let idx = search_from + rel;
        let prev = idx
            .checked_sub(1)
            .and_then(|p| lower.as_bytes().get(p).copied());
        if !matches!(prev, Some(b' ' | b'\t' | b'\r' | b'\n')) {
            search_from = idx + needle.len();
            continue;
        }
        let rest = tag[idx + needle.len()..].trim_start();
        let Some(after_eq) = rest.strip_prefix('=') else {
            search_from = idx + needle.len();
            continue;
        };
        let after_eq = after_eq.trim_start();
        if let Some(quote) = after_eq.chars().next().filter(|c| *c == '"' || *c == '\'') {
            let inner = &after_eq[1..];
            if let Some(end) = inner.find(quote) {
                return Some(inner[..end].replace("&amp;", "&"));
            }
        } else {
            let end = after_eq
                .find(|c: char| c.is_ascii_whitespace() || c == '>' || c == '/')
                .unwrap_or(after_eq.len());
            return Some(after_eq[..end].replace("&amp;", "&"));
        }
        break;
    }
    None
}

/// MathML Core elements allowed inside EPUB chapters (`annotation-xml` is excluded
/// because it can embed arbitrary HTML).
const MATHML_TAGS: &[&str] = &[
    "math",
    "semantics",
    "annotation",
    "mrow",
    "mi",
    "mn",
    "mo",
    "ms",
    "mtext",
    "mspace",
    "msub",
    "msup",
    "msubsup",
    "munder",
    "mover",
    "munderover",
    "mmultiscripts",
    "mprescripts",
    "none",
    "mfrac",
    "msqrt",
    "mroot",
    "mstyle",
    "mpadded",
    "mphantom",
    "menclose",
    "merror",
    "mtable",
    "mtr",
    "mtd",
];

const MATHML_ATTRIBUTES: &[&str] = &[
    "xmlns",
    "display",
    "displaystyle",
    "scriptlevel",
    "mathvariant",
    "mathcolor",
    "mathbackground",
    "mathsize",
    "stretchy",
    "symmetric",
    "largeop",
    "movablelimits",
    "accent",
    "accentunder",
    "lspace",
    "rspace",
    "minsize",
    "maxsize",
    "form",
    "fence",
    "separator",
    "linethickness",
    "width",
    "height",
    "depth",
    "voffset",
    "notation",
    "columnspan",
    "rowspan",
    "columnalign",
    "rowalign",
    "encoding",
];

/// Sanitizes chapter XHTML strictly via `ammonia`, blocks all scripts/event handlers and
/// external tracking images, preserves safe semantics/CSS classes/inline styles/SVG/MathML,
/// rewrites internal links/assets, and annotates blocks for CFI.
pub fn sanitize_chapter_html(raw_xhtml: &str, chapter_path: &str) -> String {
    sanitize_chapter_html_with(raw_xhtml, chapter_path, CssOptions::default())
}

/// [`sanitize_chapter_html`] with explicit inline-style adaptation options.
pub fn sanitize_chapter_html_with(raw_xhtml: &str, chapter_path: &str, opts: CssOptions) -> String {
    let body = extract_body_inner(raw_xhtml);
    let mut builder = Builder::default();

    builder.add_tags([
        "ruby",
        "rt",
        "rp",
        "rb",
        "rtc",
        "section",
        "article",
        "header",
        "footer",
        "aside",
        "nav",
        "figure",
        "figcaption",
        "main",
        "mark",
        "time",
        // Safe inline SVG subset for diagrams, callouts & cover wrappers
        "svg",
        "g",
        "path",
        "rect",
        "circle",
        "ellipse",
        "line",
        "polyline",
        "polygon",
        "text",
        "tspan",
        "defs",
        "use",
        "image",
        "symbol",
        "desc",
        "title",
        "lineargradient",
        "linearGradient",
        "radialgradient",
        "radialGradient",
        "stop",
        "clippath",
        "clipPath",
        "marker",
        "pattern",
        "mask",
        // HTML5 archive-internal audio/video playback (no autoplay, no external URLs)
        "audio",
        "video",
        "source",
        "track",
    ]);
    builder.add_tags(MATHML_TAGS.iter().copied());

    builder.add_generic_attributes([
        "id",
        "class",
        "style",
        "lang",
        "dir",
        "title",
        "role",
        "aria-label",
        "aria-labelledby",
        "aria-describedby",
        "aria-hidden",
        // Keep `hidden` so hidden publisher content stays hidden instead of
        // becoming visible (and searchable) after sanitization.
        "hidden",
        "aria-current",
        "epub:type",
        "data-type",
    ]);

    for &tag in MATHML_TAGS {
        builder.add_tag_attributes(tag, MATHML_ATTRIBUTES.iter().copied());
    }

    builder.add_tag_attributes(
        "svg",
        [
            "viewbox",
            "viewBox",
            "width",
            "height",
            "preserveaspectratio",
            "preserveAspectRatio",
            "xmlns",
        ],
    );
    builder.add_tag_attributes(
        "image",
        [
            "href",
            "xlink:href",
            "x",
            "y",
            "width",
            "height",
            "preserveaspectratio",
            "preserveAspectRatio",
            "opacity",
        ],
    );
    builder.add_tag_attributes("use", ["href", "xlink:href", "x", "y", "width", "height"]);
    builder.add_tag_attributes(
        "path",
        [
            "d",
            "fill",
            "fill-opacity",
            "fill-rule",
            "stroke",
            "stroke-width",
            "stroke-dasharray",
            "stroke-dashoffset",
            "stroke-opacity",
            "stroke-linecap",
            "stroke-linejoin",
            "opacity",
            "marker-start",
            "marker-mid",
            "marker-end",
            "clip-path",
            "mask",
            "transform",
        ],
    );
    builder.add_tag_attributes(
        "rect",
        [
            "x",
            "y",
            "rx",
            "ry",
            "width",
            "height",
            "fill",
            "fill-opacity",
            "stroke",
            "stroke-width",
            "stroke-dasharray",
            "stroke-opacity",
            "opacity",
            "clip-path",
            "transform",
        ],
    );
    builder.add_tag_attributes(
        "circle",
        [
            "cx",
            "cy",
            "r",
            "fill",
            "fill-opacity",
            "stroke",
            "stroke-width",
            "stroke-dasharray",
            "opacity",
            "transform",
        ],
    );
    builder.add_tag_attributes(
        "ellipse",
        [
            "cx",
            "cy",
            "rx",
            "ry",
            "fill",
            "fill-opacity",
            "stroke",
            "stroke-width",
            "stroke-dasharray",
            "opacity",
            "transform",
        ],
    );
    builder.add_tag_attributes(
        "line",
        [
            "x1",
            "y1",
            "x2",
            "y2",
            "stroke",
            "stroke-width",
            "stroke-dasharray",
            "stroke-dashoffset",
            "stroke-linecap",
            "stroke-opacity",
            "opacity",
            "marker-start",
            "marker-mid",
            "marker-end",
            "transform",
        ],
    );
    builder.add_tag_attributes(
        "polyline",
        [
            "points",
            "fill",
            "stroke",
            "stroke-width",
            "stroke-dasharray",
            "opacity",
            "marker-start",
            "marker-mid",
            "marker-end",
            "transform",
        ],
    );
    builder.add_tag_attributes(
        "polygon",
        [
            "points",
            "fill",
            "fill-opacity",
            "stroke",
            "stroke-width",
            "stroke-dasharray",
            "opacity",
            "transform",
        ],
    );
    builder.add_tag_attributes(
        "g",
        [
            "fill",
            "fill-opacity",
            "stroke",
            "stroke-width",
            "stroke-dasharray",
            "opacity",
            "clip-path",
            "mask",
            "transform",
        ],
    );
    builder.add_tag_attributes(
        "text",
        [
            "x",
            "y",
            "dx",
            "dy",
            "text-anchor",
            "dominant-baseline",
            "alignment-baseline",
            "fill",
            "opacity",
            "font-size",
            "font-family",
            "font-weight",
            "font-style",
            "text-decoration",
            "transform",
        ],
    );
    builder.add_tag_attributes(
        "tspan",
        [
            "x",
            "y",
            "dx",
            "dy",
            "fill",
            "font-size",
            "font-weight",
            "font-style",
        ],
    );
    builder.add_tag_attributes(
        "symbol",
        [
            "viewbox",
            "viewBox",
            "preserveaspectratio",
            "preserveAspectRatio",
        ],
    );
    builder.add_tag_attributes(
        "linearGradient",
        [
            "x1",
            "y1",
            "x2",
            "y2",
            "gradientunits",
            "gradientUnits",
            "gradienttransform",
            "gradientTransform",
            "spreadmethod",
            "spreadMethod",
        ],
    );
    builder.add_tag_attributes(
        "radialGradient",
        [
            "cx",
            "cy",
            "r",
            "fx",
            "fy",
            "gradientunits",
            "gradientUnits",
            "gradienttransform",
            "gradientTransform",
            "spreadmethod",
            "spreadMethod",
        ],
    );
    builder.add_tag_attributes("stop", ["offset", "stop-color", "stop-opacity"]);
    builder.add_tag_attributes("clipPath", ["clippathunits", "clipPathUnits", "transform"]);
    builder.add_tag_attributes(
        "mask",
        ["maskunits", "maskUnits", "x", "y", "width", "height"],
    );
    builder.add_tag_attributes(
        "pattern",
        [
            "x",
            "y",
            "width",
            "height",
            "patternunits",
            "patternUnits",
            "patterntransform",
            "patternTransform",
            "viewbox",
            "viewBox",
        ],
    );
    builder.add_tag_attributes(
        "marker",
        [
            "viewbox",
            "viewBox",
            "refx",
            "refX",
            "refy",
            "refY",
            "markerwidth",
            "markerWidth",
            "markerheight",
            "markerHeight",
            "markerunits",
            "markerUnits",
            "orient",
            "preserveaspectratio",
            "preserveAspectRatio",
        ],
    );

    builder.add_tag_attributes("img", ["decoding"]);
    builder.add_tag_attributes("pre", ["data-code-language", "data-lang"]);
    builder.add_tag_attributes("code", ["data-code-language", "data-lang"]);
    builder.add_tag_attributes("audio", ["controls", "preload", "loop", "muted", "src"]);
    builder.add_tag_attributes(
        "video",
        [
            "controls",
            "preload",
            "loop",
            "muted",
            "poster",
            "width",
            "height",
            "src",
            "playsinline",
        ],
    );
    builder.add_tag_attributes("source", ["src", "type"]);
    builder.add_tag_attributes("track", ["src", "kind", "srclang", "label", "default"]);

    let mut schemes = HashSet::new();
    for s in ["omniview-epub", "http", "https", "mailto"] {
        schemes.insert(s);
    }
    builder.url_schemes(schemes);
    builder.link_rel(Some("noopener noreferrer"));
    builder.url_relative(UrlRelative::PassThrough);

    let base_path = chapter_path.to_string();
    builder.attribute_filter(move |element, attribute, value| {
        if attribute == "style" {
            return sanitize_inline_style_with(value, &base_path, opts).map(Cow::Owned);
        }
        if matches!(
            attribute,
            "fill" | "stroke" | "clip-path" | "mask" | "marker-start" | "marker-mid" | "marker-end"
        ) {
            let trimmed = value.trim();
            let lower = trimmed.to_ascii_lowercase();
            if lower.contains("url(") && !is_local_fragment_url_only(&lower) {
                return None;
            }
            return Some(Cow::Borrowed(value));
        }
        if (element == "img" && attribute == "src")
            || (element == "image" && (attribute == "href" || attribute == "xlink:href"))
            || ((element == "audio"
                || element == "video"
                || element == "source"
                || element == "track")
                && attribute == "src")
            || (element == "video" && attribute == "poster")
        {
            let trimmed = value.trim();
            if trimmed.is_empty() || has_scheme_or_protocol_rel(trimmed) {
                return None;
            }
            let path_part = trimmed.split(['#', '?']).next().unwrap_or("");
            let resolved = resolve_relative_archive_path(&base_path, path_part)?;
            return Some(Cow::Owned(format!("{RES_PREFIX}{resolved}")));
        }
        if element == "use" && (attribute == "href" || attribute == "xlink:href") {
            let trimmed = value.trim();
            return trimmed.starts_with('#').then_some(Cow::Borrowed(trimmed));
        }
        if element == "a" && attribute == "href" {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return None;
            }
            if trimmed.starts_with('#') {
                return Some(Cow::Borrowed(trimmed));
            }
            let lower = trimmed.to_ascii_lowercase();
            if lower.starts_with("http://")
                || lower.starts_with("https://")
                || lower.starts_with("mailto:")
            {
                return Some(Cow::Borrowed(trimmed));
            }
            if has_scheme_or_protocol_rel(trimmed) {
                return None;
            }
            let (path_part, frag_part) = match trimmed.split_once('#') {
                Some((p, f)) => (p, Some(f)),
                None => (trimmed, None),
            };
            let resolved = resolve_relative_archive_path(&base_path, path_part)?;
            let link = match frag_part {
                Some(frag) if !frag.is_empty() => format!("#ov-epub-link:{resolved}#{frag}"),
                _ => format!("#ov-epub-link:{resolved}"),
            };
            return Some(Cow::Owned(link));
        }
        Some(Cow::Borrowed(value))
    });

    let raw_blocks = extract_raw_block_cfi_infos(raw_xhtml);
    let pre_clean_prefixed = normalize_prefixed_mathml(body);
    let pre_clean_math = rewrite_mfenced_in_mathml(&pre_clean_prefixed);
    let sanitized = builder.clean(&pre_clean_math).to_string();
    let with_async_img = inject_img_async_decoding(&sanitized);
    let with_eq_imgs = annotate_equation_images(&with_async_img);
    let annotated = annotate_blocks_for_cfi(&with_eq_imgs, &raw_blocks);
    wrap_tables_for_horizontal_scroll(&annotated)
}

fn is_mathml_local_tag(local_lower: &str) -> bool {
    MATHML_TAGS.contains(&local_lower)
        || matches!(local_lower, "mfenced" | "annotation-xml" | "mglyph")
}

/// Normalizes namespace-prefixed MathML elements (e.g. `<m:math>`, `<mml:msup>`) into unprefixed
/// MathML elements before sanitization so Chromium/WebView2 MathML Core renders them natively and
/// dangerous `<m:annotation-xml>` elements still fall under `ammonia`'s blocklist.
fn normalize_prefixed_mathml(html: &str) -> Cow<'_, str> {
    let lower = html.to_ascii_lowercase();
    if !lower.contains(":math") {
        return Cow::Borrowed(html);
    }

    let mut prefixes: Vec<String> = Vec::new();
    let bytes = lower.as_bytes();
    let mut scan = 0usize;
    while let Some(rel) = lower[scan..].find(":math") {
        let colon = scan + rel;
        let after_name = colon + ":math".len();
        let valid_after = matches!(
            bytes.get(after_name).copied(),
            Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')
        );
        if valid_after {
            let mut start = colon;
            while start > scan
                && matches!(
                    bytes[start - 1],
                    b'a'..=b'z' | b'0'..=b'9' | b'_' | b'-'
                )
            {
                start -= 1;
            }
            if start > 0 && bytes[start - 1] == b'<' && start < colon {
                let prefix = &lower[start..colon];
                if !prefixes.iter().any(|p| p == prefix) {
                    prefixes.push(prefix.to_string());
                }
            }
        }
        scan = after_name;
    }

    if prefixes.is_empty() {
        return Cow::Borrowed(html);
    }

    let mut out = String::with_capacity(html.len() + 64);
    let mut cursor = 0usize;
    let raw_bytes = html.as_bytes();
    while cursor < raw_bytes.len() {
        let Some(rel_lt) = html[cursor..].find('<') else {
            out.push_str(&html[cursor..]);
            break;
        };
        let lt = cursor + rel_lt;
        out.push_str(&html[cursor..lt]);

        if html[lt..].starts_with("<!--") {
            let end_comment = html[lt + 4..]
                .find("-->")
                .map(|i| lt + 4 + i + 3)
                .unwrap_or(raw_bytes.len());
            out.push_str(&html[lt..end_comment]);
            cursor = end_comment;
            continue;
        }

        let Some(tag_end) = find_tag_end(html, lt) else {
            out.push_str(&html[lt..]);
            break;
        };
        let tag = &html[lt..tag_end];
        if let Some(rewritten) = rewrite_prefixed_math_tag(tag, &prefixes) {
            out.push_str(&rewritten);
        } else {
            out.push_str(tag);
        }
        cursor = tag_end;
    }

    Cow::Owned(out)
}

fn find_tag_end(html: &str, lt: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut idx = lt + 1;
    let mut quote: Option<u8> = None;
    while idx < bytes.len() {
        let b = bytes[idx];
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
        } else if b == b'"' || b == b'\'' {
            quote = Some(b);
        } else if b == b'>' {
            return Some(idx + 1);
        }
        idx += 1;
    }
    None
}

fn rewrite_prefixed_math_tag(tag: &str, prefixes: &[String]) -> Option<String> {
    let inner = tag.strip_prefix('<')?.strip_suffix('>')?;
    let is_close = inner.starts_with('/');
    let after_slash = if is_close { &inner[1..] } else { inner }.trim_start();
    let name_end = after_slash
        .find(|c: char| c.is_ascii_whitespace() || c == '/')
        .unwrap_or(after_slash.len());
    let full_name = &after_slash[..name_end];
    let (prefix, local) = full_name.split_once(':')?;
    let prefix_lower = prefix.to_ascii_lowercase();
    if !prefixes.iter().any(|p| p == &prefix_lower) {
        return None;
    }
    let local_lower = local.to_ascii_lowercase();
    if !is_mathml_local_tag(&local_lower) {
        return None;
    }

    if is_close {
        return Some(format!("</{local_lower}>"));
    }

    let rest = &after_slash[name_end..];
    let mut cleaned_rest = rest.to_string();
    for p in prefixes {
        let ns_decl_dq = format!("xmlns:{p}=");
        let _ = &ns_decl_dq;
        // Strip prefixed attribute names like `m:display="block"` -> `display="block"`.
        let pat_prefix = format!("{p}:");
        cleaned_rest = strip_attr_prefix(&cleaned_rest, &pat_prefix);
    }

    if local_lower == "math" && !cleaned_rest.to_ascii_lowercase().contains("xmlns=") {
        if let Some(before_slash) = cleaned_rest.strip_suffix('/') {
            return Some(format!(
                "<{local_lower} xmlns=\"http://www.w3.org/1998/Math/MathML\"{before_slash}/>"
            ));
        }
        return Some(format!(
            "<{local_lower} xmlns=\"http://www.w3.org/1998/Math/MathML\"{cleaned_rest}>"
        ));
    }
    Some(format!("<{local_lower}{cleaned_rest}>"))
}

fn strip_attr_prefix(attrs: &str, prefix_colon: &str) -> String {
    let lower = attrs.to_ascii_lowercase();
    if !lower.contains(prefix_colon) {
        return attrs.to_string();
    }
    let bytes = attrs.as_bytes();
    let mut out = String::with_capacity(attrs.len());
    let mut cursor = 0usize;
    let mut quote: Option<u8> = None;
    while cursor < bytes.len() {
        let b = bytes[cursor];
        if let Some(q) = quote {
            out.push(b as char);
            if b == q {
                quote = None;
            }
            cursor += 1;
            continue;
        }
        if b == b'"' || b == b'\'' {
            quote = Some(b);
            out.push(b as char);
            cursor += 1;
            continue;
        }
        let at_attr_start = cursor == 0 || bytes[cursor - 1].is_ascii_whitespace();
        if at_attr_start && lower[cursor..].starts_with(prefix_colon) {
            // Preserve `xmlns:m=...` so ammonia drops unknown xmlns:m cleanly; strip `m:attr=...`.
            let is_xmlns = cursor >= 6 && lower[cursor - 6..cursor].eq_ignore_ascii_case("xmlns:");
            if !is_xmlns {
                cursor += prefix_colon.len();
                continue;
            }
        }
        let ch = attrs[cursor..].chars().next().unwrap();
        out.push(ch);
        cursor += ch.len_utf8();
    }
    out
}

/// Converts MathML 3 `<mfenced open close separators>` into MathML Core
/// `<mrow><mo fence="true" stretchy="true">...</mo>...</mrow>`, because MathML Core removed
/// native `<mfenced>` rendering in Chromium/WebView2.
fn rewrite_mfenced_in_mathml(html: &str) -> Cow<'_, str> {
    if !html.to_ascii_lowercase().contains("<mfenced") {
        return Cow::Borrowed(html);
    }
    Cow::Owned(rewrite_mfenced_recursive(html))
}

fn rewrite_mfenced_recursive(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() + 64);
    let mut cursor = 0usize;

    while let Some(rel) = lower[cursor..].find("<mfenced") {
        let start = cursor + rel;
        let after_name = start + "<mfenced".len();
        if !matches!(
            lower.as_bytes().get(after_name).copied(),
            Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')
        ) {
            out.push_str(&html[cursor..after_name]);
            cursor = after_name;
            continue;
        }

        // Do not rewrite inside HTML comments.
        if let Some(comment_open) = html[cursor..start].rfind("<!--") {
            let comment_slice = &html[cursor + comment_open..start];
            if !comment_slice.contains("-->") {
                if let Some(end_rel) = html[start..].find("-->") {
                    let end = start + end_rel + 3;
                    out.push_str(&html[cursor..end]);
                    cursor = end;
                    continue;
                }
            }
        }

        out.push_str(&html[cursor..start]);

        let Some(open_tag_end) = find_tag_end(html, start) else {
            out.push_str(&html[start..]);
            return out;
        };
        let open_tag = &html[start..open_tag_end];
        let open_delim = extract_attr(open_tag, "open")
            .map(|v| unescape_xml_entities(&v))
            .unwrap_or_else(|| "(".to_string());
        let close_delim = extract_attr(open_tag, "close")
            .map(|v| unescape_xml_entities(&v))
            .unwrap_or_else(|| ")".to_string());
        let separators: Vec<char> = extract_attr(open_tag, "separators")
            .map(|v| unescape_xml_entities(&v))
            .unwrap_or_else(|| ",".to_string())
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();

        if open_tag.trim_end_matches('>').trim_end().ends_with('/') {
            append_mfenced_mrow(&mut out, &open_delim, &close_delim, &[], &separators);
            cursor = open_tag_end;
            continue;
        }

        let Some((inner_end, close_end)) = find_matching_mfenced_end(html, open_tag_end) else {
            out.push_str(open_tag);
            cursor = open_tag_end;
            continue;
        };

        let inner_rebuilt = rewrite_mfenced_recursive(&html[open_tag_end..inner_end]);
        let children = split_top_level_xml_children(&inner_rebuilt);
        append_mfenced_mrow(&mut out, &open_delim, &close_delim, &children, &separators);
        cursor = close_end;
    }

    out.push_str(&html[cursor..]);
    out
}

fn find_matching_mfenced_end(html: &str, content_start: usize) -> Option<(usize, usize)> {
    let lower = html.to_ascii_lowercase();
    let mut depth = 1usize;
    let mut pos = content_start;

    while let Some(rel_lt) = lower[pos..].find('<') {
        let lt = pos + rel_lt;
        if html[lt..].starts_with("<!--") {
            pos = html[lt + 4..]
                .find("-->")
                .map(|i| lt + 4 + i + 3)
                .unwrap_or(html.len());
            continue;
        }
        let tag_end = find_tag_end(html, lt)?;
        let slice = &lower[lt..tag_end];
        if slice.starts_with("<mfenced")
            && matches!(
                slice.as_bytes().get(8).copied(),
                Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')
            )
        {
            if !slice.trim_end_matches('>').trim_end().ends_with('/') {
                depth += 1;
            }
        } else if slice.starts_with("</mfenced")
            && matches!(
                slice.as_bytes().get(9).copied(),
                Some(b' ' | b'\t' | b'\r' | b'\n' | b'>')
            )
        {
            depth -= 1;
            if depth == 0 {
                return Some((lt, tag_end));
            }
        }
        pos = tag_end;
    }
    None
}

fn split_top_level_xml_children(inner: &str) -> Vec<&str> {
    let mut children = Vec::new();
    let mut depth = 0usize;
    let mut child_start: Option<usize> = None;
    let mut pos = 0usize;

    while pos < inner.len() {
        let Some(rel_lt) = inner[pos..].find('<') else {
            break;
        };
        let lt = pos + rel_lt;
        if inner[lt..].starts_with("<!--") {
            let end_c = inner[lt + 4..]
                .find("-->")
                .map(|i| lt + 4 + i + 3)
                .unwrap_or(inner.len());
            pos = end_c;
            continue;
        }
        let Some(tag_end) = find_tag_end(inner, lt) else {
            break;
        };
        let tag = &inner[lt..tag_end];
        let after_lt = tag[1..].trim_start();
        if after_lt.starts_with('/') {
            if depth > 0 {
                depth -= 1;
                if depth == 0 {
                    if let Some(start) = child_start.take() {
                        children.push(&inner[start..tag_end]);
                    }
                }
            }
        } else if !after_lt.starts_with('!') && !after_lt.starts_with('?') {
            let self_closing = tag.trim_end_matches('>').trim_end().ends_with('/');
            if depth == 0 {
                if self_closing {
                    children.push(tag);
                } else {
                    child_start = Some(lt);
                    depth = 1;
                }
            } else if !self_closing {
                depth += 1;
            }
        }
        pos = tag_end;
    }

    if children.is_empty() && !inner.trim().is_empty() {
        children.push(inner.trim());
    }
    children
}

fn append_mfenced_mrow(
    out: &mut String,
    open_delim: &str,
    close_delim: &str,
    children: &[&str],
    separators: &[char],
) {
    out.push_str("<mrow>");
    if !open_delim.is_empty() {
        out.push_str("<mo fence=\"true\" stretchy=\"true\">");
        push_xml_escaped_text(out, open_delim);
        out.push_str("</mo>");
    }
    for (idx, child) in children.iter().enumerate() {
        if idx > 0 && !separators.is_empty() {
            let sep = separators
                .get(idx - 1)
                .copied()
                .unwrap_or(*separators.last().unwrap());
            out.push_str("<mo separator=\"true\">");
            let mut buf = [0u8; 4];
            push_xml_escaped_text(out, sep.encode_utf8(&mut buf));
            out.push_str("</mo>");
        }
        out.push_str(child);
    }
    if !close_delim.is_empty() {
        out.push_str("<mo fence=\"true\" stretchy=\"true\">");
        push_xml_escaped_text(out, close_delim);
        out.push_str("</mo>");
    }
    out.push_str("</mrow>");
}

fn unescape_xml_entities(input: &str) -> String {
    input
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

fn push_xml_escaped_text(out: &mut String, text: &str) {
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
}

fn inject_img_async_decoding(html: &str) -> String {
    if !html.contains("<img") {
        return html.to_string();
    }
    let mut out = String::with_capacity(html.len() + 64);
    let mut cursor = 0usize;
    while let Some(rel) = html[cursor..].find("<img") {
        let start = cursor + rel;
        let after = start + 4;
        let next_b = html.as_bytes().get(after).copied();
        if !matches!(next_b, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')) {
            out.push_str(&html[cursor..after]);
            cursor = after;
            continue;
        }
        let Some(gt_rel) = html[after..].find('>') else {
            break;
        };
        let tag_end = after + gt_rel + 1;
        let tag_slice = &html[start..tag_end];
        out.push_str(&html[cursor..start]);
        if tag_slice.to_ascii_lowercase().contains("decoding=") {
            out.push_str(tag_slice);
        } else {
            out.push_str("<img decoding=\"async\"");
            out.push_str(&html[after..tag_end]);
        }
        cursor = tag_end;
    }
    out.push_str(&html[cursor..]);
    out
}

/// Tags high-confidence math/equation `<img>` elements with `data-ov-eq-img="inline"` or `"block"`
/// so CSS can preserve natural aspect ratio during font-size changes, blend white PNG backgrounds in
/// paper/sepia/dark themes without inverting regular diagrams or photos, and use a text cursor for
/// inline symbol glyphs.
fn annotate_equation_images(html: &str) -> String {
    if !html.contains("<img") {
        return html.to_string();
    }
    let mut out = String::with_capacity(html.len() + 128);
    let mut cursor = 0usize;
    while let Some(rel) = html[cursor..].find("<img") {
        let start = cursor + rel;
        let after = start + 4;
        let next_b = html.as_bytes().get(after).copied();
        if !matches!(next_b, Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')) {
            out.push_str(&html[cursor..after]);
            cursor = after;
            continue;
        }
        let Some(gt_rel) = html[after..].find('>') else {
            break;
        };
        let tag_end = after + gt_rel + 1;
        let tag_slice = &html[start..tag_end];
        out.push_str(&html[cursor..start]);

        if let Some(kind) = classify_equation_img(tag_slice, &html[..start]) {
            out.push_str("<img data-ov-eq-img=\"");
            out.push_str(kind);
            out.push('"');
            out.push_str(&html[after..tag_end]);
        } else {
            out.push_str(tag_slice);
        }
        cursor = tag_end;
    }
    out.push_str(&html[cursor..]);
    out
}

fn classify_equation_img(tag: &str, preceding_html: &str) -> Option<&'static str> {
    let lower_tag = tag.to_ascii_lowercase();
    if lower_tag.contains("data-ov-eq-img=") {
        return None;
    }

    let alt = extract_attr(tag, "alt")
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let src = extract_attr(tag, "src")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let style = extract_attr(tag, "style")
        .unwrap_or_default()
        .to_ascii_lowercase();
    let role = extract_attr(tag, "role")
        .unwrap_or_default()
        .to_ascii_lowercase();

    if role == "doc-cover"
        || src.contains("cover")
        || src.contains("logo")
        || src.contains("diagram")
        || src.contains("fig")
        || src.contains("portrait")
        || alt.contains("cover")
        || alt.contains("logo")
        || alt.contains("diagram")
        || alt.contains("photo")
    {
        return None;
    }

    let has_em_height = style.contains("height:") && style.contains("em");
    let has_vertical_middle = style.contains("vertical-align:") && style.contains("middle");
    let filename = src.rsplit('/').next().unwrap_or(&src);
    let eq_filename = filename.contains("-math-")
        || filename.contains("-disp-")
        || filename.contains("_dequ")
        || filename.contains("eqn")
        || is_publisher_eq_token(filename);
    let eq_alt = matches!(alt.as_str(), "equation" | "images" | "math")
        || alt.contains("subscript")
        || alt.contains("superscript")
        || alt.contains("left-parenthesis")
        || alt.contains("double-struck")
        || alt.contains("right-parenthesis");
    let mut ctx_start = preceding_html.len().saturating_sub(140);
    while ctx_start < preceding_html.len() && !preceding_html.is_char_boundary(ctx_start) {
        ctx_start += 1;
    }
    let recent_ctx = &preceding_html[ctx_start..];
    let lower_ctx = recent_ctx.to_ascii_lowercase();
    let inside_eq_container = lower_ctx.contains("informalequation")
        || lower_ctx.contains("equationnumber")
        || lower_ctx.contains("class=\"equation");

    let height_px = extract_attr(tag, "height").and_then(|v| v.trim().parse::<u32>().ok());
    let is_compact_inline_alt = eq_alt && matches!(height_px, Some(h) if h <= 48);

    if !(has_em_height
        || (has_vertical_middle && (eq_filename || eq_alt))
        || eq_filename
        || matches!(alt.as_str(), "equation" | "images" | "math")
        || is_compact_inline_alt
        || inside_eq_container)
    {
        return None;
    }

    // Avoid misclassifying tall photo/diagram plates named like `c01_01.png` unless inside equation wrapper.
    if filename.starts_with('c')
        && !filename.contains("-i")
        && !inside_eq_container
        && matches!(height_px, Some(h) if h > 140)
    {
        return None;
    }

    let is_block = inside_eq_container
        || filename.contains("-disp-")
        || matches!(height_px, Some(h) if h > 44 && !has_em_height);

    Some(if is_block { "block" } else { "inline" })
}

fn is_publisher_eq_token(filename: &str) -> bool {
    let stem = filename
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or(filename);
    let bytes = stem.as_bytes();
    if let Some(pos) = stem.find("-i") {
        let rest = &bytes[pos + 2..];
        if !rest.is_empty() && rest.iter().all(|b| b.is_ascii_digit()) {
            return true;
        }
    }
    if let Some(pos) = stem.find("-eq").or_else(|| stem.find("_eq")) {
        let rest = &bytes[pos + 3..];
        if !rest.is_empty() && rest.iter().all(|b| b.is_ascii_digit()) {
            return true;
        }
    }
    if let Some(rest) = stem.strip_prefix("eq") {
        let digits = rest.strip_prefix('n').unwrap_or(rest);
        if digits.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    if let Some(rest) = stem.strip_prefix("math") {
        let digits = rest
            .strip_prefix('-')
            .or_else(|| rest.strip_prefix('_'))
            .unwrap_or(rest);
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            return true;
        }
    }
    // Wiley / Springer compact chapter-indexed equation tokens such as `c12_1.png`, `c08_19.png`
    if let Some((prefix, suffix)) = stem.split_once('_') {
        if !suffix.is_empty()
            && suffix.bytes().all(|b| b.is_ascii_digit())
            && prefix.len() >= 2
            && prefix.as_bytes()[0] == b'c'
            && prefix[1..].bytes().all(|b| b.is_ascii_digit())
        {
            return true;
        }
    }
    false
}

fn is_local_fragment_url_only(lower_val: &str) -> bool {
    let mut cursor = 0usize;
    let mut found = false;
    while let Some(rel) = lower_val[cursor..].find("url(") {
        let after = cursor + rel + 4;
        let Some(close_rel) = lower_val[after..].find(')') else {
            return false;
        };
        let inner = lower_val[after..after + close_rel]
            .trim()
            .trim_matches(|c| c == '"' || c == '\'')
            .trim();
        if !inner.starts_with('#') || inner.len() <= 1 {
            return false;
        }
        found = true;
        cursor = after + close_rel + 1;
    }
    found
}

fn extract_body_inner(raw: &str) -> &str {
    let lower = raw.to_ascii_lowercase();
    if let Some(body_open) = lower.find("<body") {
        if let Some(gt_rel) = lower[body_open..].find('>') {
            let start = body_open + gt_rel + 1;
            if let Some(close_rel) = lower[start..].rfind("</body>") {
                return &raw[start..start + close_rel];
            }
            return &raw[start..];
        }
    }
    raw
}

fn extract_open_tag_id(html: &str, tag_start: usize) -> Option<&str> {
    let tag_end = find_tag_end(html, tag_start)?;
    let tag_slice = &html[tag_start..tag_end];
    let bytes = tag_slice.as_bytes();
    let needle = "id=\"";
    let mut cursor = 0usize;
    while let Some(rel) = tag_slice[cursor..].find(needle) {
        let attr_start = cursor + rel;
        let has_boundary = attr_start > 0 && bytes[attr_start - 1].is_ascii_whitespace();
        let val_start = attr_start + needle.len();
        if has_boundary {
            if let Some(close_rel) = tag_slice[val_start..].find('"') {
                let val = tag_slice[val_start..val_start + close_rel].trim();
                return (!val.is_empty()).then_some(val);
            }
        }
        cursor = val_start;
    }
    None
}

/// Matches a sanitized block element to its raw block. Order is preserved
/// by sanitization, but elements can be dropped/unwrapped, so a bare
/// tag-name lookahead can steal a dropped block's path. Candidates must
/// agree on id (when present) or on normalized text; otherwise no path is
/// emitted and the shell falls back to the legacy block CFI rather than a
/// wrong standard path.
fn match_raw_block<'a>(
    tag_lower: &str,
    tag_id: Option<&str>,
    block_text: &str,
    raw_blocks: &'a [RawBlockCfiInfo],
    raw_cursor: &mut usize,
) -> Option<&'a RawBlockCfiInfo> {
    let norm = |t: &str| t.split_whitespace().collect::<Vec<_>>().join(" ");
    let want = norm(block_text);
    let text_agrees = |raw: &RawBlockCfiInfo| {
        let have = norm(&raw.text_utf16);
        have == want
            || (!want.is_empty()
                && !have.is_empty()
                && (have.starts_with(&want) || want.starts_with(&have)))
    };
    if let Some(id_val) = tag_id {
        // Duplicate ids: take the first not-yet-consumed raw block with this
        // id+tag whose text also agrees; if none agrees, first id+tag wins
        // only when it is the immediate next raw block.
        let mut first_id_match = None;
        for (pos, raw) in raw_blocks[*raw_cursor..].iter().enumerate() {
            if raw.id.as_deref() == Some(id_val) && raw.tag_lower == tag_lower {
                if first_id_match.is_none() {
                    first_id_match = Some(pos);
                }
                if text_agrees(raw) {
                    *raw_cursor += pos + 1;
                    return Some(raw);
                }
            }
        }
        if let Some(pos) = first_id_match.filter(|&pos| pos == 0) {
            let raw = &raw_blocks[*raw_cursor + pos];
            *raw_cursor += pos + 1;
            return Some(raw);
        }
        return None;
    }
    let lookahead_end = (*raw_cursor + 8).min(raw_blocks.len());
    for (pos, raw) in raw_blocks[*raw_cursor..lookahead_end].iter().enumerate() {
        if raw.tag_lower == tag_lower && raw.id.is_none() && text_agrees(raw) {
            *raw_cursor += pos + 1;
            return Some(raw);
        }
    }
    // Empty blocks (figure/table) have no text to agree on: only the
    // immediate next raw block of the same tag may match.
    if want.is_empty() {
        if let Some(raw) = raw_blocks.get(*raw_cursor) {
            if raw.tag_lower == tag_lower && norm(&raw.text_utf16).is_empty() {
                *raw_cursor += 1;
                return Some(raw);
            }
        }
    }
    None
}

/// Plain text of a sanitized block element starting at `tag_start`, up to
/// its matching close tag (nested same-tag elements counted). Used only to
/// verify raw-block matching; nested block text is included, mirroring the
/// raw block text.
fn sanitized_block_text(html: &str, html_lower: &str, tag_start: usize, tag_lower: &str) -> String {
    let Some(open_end) = find_tag_end(html, tag_start) else {
        return String::new();
    };
    let bytes = html_lower.as_bytes();
    let tag_bytes = tag_lower.as_bytes();
    let mut depth = 1usize;
    let mut cursor = open_end;
    let mut end = html.len();
    while let Some(rel_lt) = html_lower[cursor..].find('<') {
        let lt = cursor + rel_lt;
        let Some(tag_end) = find_tag_end(html, lt) else {
            break;
        };
        let after_lt = lt + 1;
        if bytes.get(after_lt) == Some(&b'/') {
            let name_start = after_lt + 1;
            let name_end = name_start + tag_bytes.len();
            if name_end <= bytes.len()
                && &bytes[name_start..name_end] == tag_bytes
                && matches!(
                    bytes.get(name_end).copied(),
                    Some(b'>' | b' ' | b'\t' | b'\n' | b'\r')
                )
            {
                depth -= 1;
                if depth == 0 {
                    end = lt;
                    break;
                }
            }
        } else {
            let name_start = after_lt;
            let name_end = name_start + tag_bytes.len();
            if name_end <= bytes.len()
                && &bytes[name_start..name_end] == tag_bytes
                && matches!(
                    bytes.get(name_end).copied(),
                    Some(b'>' | b'/' | b' ' | b'\t' | b'\n' | b'\r')
                )
            {
                let inner = html[after_lt..tag_end - 1].trim_end();
                if !inner.ends_with('/') {
                    depth += 1;
                }
            }
        }
        cursor = tag_end;
    }
    crate::search::strip_html_to_raw_utf16_text(&html[open_end..end])
}

fn cfi_slots_attr(info: &RawBlockCfiInfo) -> Option<String> {
    if info.text_slots.is_empty() {
        return None;
    }
    let encoded = info
        .text_slots
        .iter()
        .map(|(path, len)| format!("{path}:{len}"))
        .collect::<Vec<_>>()
        .join(",");
    // Cap the annotation; oversized blocks fall back to legacy CFI in the
    // shell instead of bloating the chapter HTML.
    (encoded.len() <= 8192).then_some(encoded)
}

fn escape_cfi_path_attr(path: &str) -> String {
    path.replace('&', "&amp;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn annotate_blocks_for_cfi(html: &str, raw_blocks: &[RawBlockCfiInfo]) -> String {
    const BLOCK_PREFIXES: &[(&str, &str)] = &[
        ("<p", "p"),
        ("<h1", "h1"),
        ("<h2", "h2"),
        ("<h3", "h3"),
        ("<h4", "h4"),
        ("<h5", "h5"),
        ("<h6", "h6"),
        ("<blockquote", "blockquote"),
        ("<pre", "pre"),
        ("<figure", "figure"),
        ("<table", "table"),
        ("<li", "li"),
    ];
    let html_lower = html.to_ascii_lowercase();
    let mut out = String::with_capacity(html.len() + 256);
    let mut cursor = 0usize;
    let mut block_idx = 0usize;
    let mut raw_cursor = 0usize;

    while let Some(rel_lt) = html[cursor..].find('<') {
        let abs_lt = cursor + rel_lt;
        out.push_str(&html[cursor..abs_lt]);
        let rest_bytes = html.as_bytes();
        let matched = BLOCK_PREFIXES.iter().find(|&&(prefix, _)| {
            let p_bytes = prefix.as_bytes();
            rest_bytes.len() > abs_lt + p_bytes.len()
                && rest_bytes[abs_lt..abs_lt + p_bytes.len()].eq_ignore_ascii_case(p_bytes)
                && matches!(
                    rest_bytes[abs_lt + p_bytes.len()],
                    b'>' | b' ' | b'\t' | b'\n' | b'\r'
                )
        });
        if let Some(&(prefix, tag_lower)) = matched {
            out.push_str(prefix);
            out.push_str(&format!(" data-ov-block=\"{block_idx}\""));
            let tag_id = extract_open_tag_id(html, abs_lt);
            let block_text = sanitized_block_text(html, &html_lower, abs_lt, tag_lower);
            if let Some(info) =
                match_raw_block(tag_lower, tag_id, &block_text, raw_blocks, &mut raw_cursor)
            {
                out.push_str(&format!(
                    " data-ov-cfi-path=\"{}\"",
                    escape_cfi_path_attr(&info.cfi_path)
                ));
                if let Some(slots) = cfi_slots_attr(info) {
                    out.push_str(&format!(
                        " data-ov-cfi-slots=\"{}\"",
                        escape_cfi_path_attr(&slots)
                    ));
                }
            }
            block_idx += 1;
            cursor = abs_lt + prefix.len();
        } else {
            out.push('<');
            cursor = abs_lt + 1;
        }
    }
    out.push_str(&html[cursor..]);
    if block_idx == 0 {
        return annotate_leaf_div_blocks(&out, raw_blocks);
    }
    out
}

fn annotate_leaf_div_blocks(html: &str, raw_blocks: &[RawBlockCfiInfo]) -> String {
    let lower = html.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut out = String::with_capacity(html.len() + 128);
    let mut cursor = 0usize;
    let mut block_idx = 0usize;
    let mut raw_cursor = 0usize;

    while let Some(rel_lt) = lower[cursor..].find("<div") {
        let abs_lt = cursor + rel_lt;
        let next_b = bytes.get(abs_lt + 4).copied();
        if !matches!(next_b, Some(b'>' | b' ' | b'\t' | b'\n' | b'\r')) {
            out.push_str(&html[cursor..abs_lt + 4]);
            cursor = abs_lt + 4;
            continue;
        }
        let Some(tag_end_after) = find_tag_end(html, abs_lt) else {
            break;
        };
        let tag_end = tag_end_after - 1;
        let after_open = &lower[tag_end + 1..];
        let next_nested_div = after_open.find("<div");
        let next_close_div = after_open.find("</div>");
        let is_leaf_div = match (next_nested_div, next_close_div) {
            (Some(nd), Some(cd)) => cd < nd,
            (None, Some(_)) => true,
            _ => false,
        };
        if is_leaf_div {
            out.push_str(&html[cursor..abs_lt + 4]);
            out.push_str(&format!(" data-ov-block=\"{block_idx}\""));
            let tag_id = extract_open_tag_id(html, abs_lt);
            let block_text = sanitized_block_text(html, &lower, abs_lt, "div");
            if let Some(info) =
                match_raw_block("div", tag_id, &block_text, raw_blocks, &mut raw_cursor)
            {
                out.push_str(&format!(
                    " data-ov-cfi-path=\"{}\"",
                    escape_cfi_path_attr(&info.cfi_path)
                ));
                if let Some(slots) = cfi_slots_attr(info) {
                    out.push_str(&format!(
                        " data-ov-cfi-slots=\"{}\"",
                        escape_cfi_path_attr(&slots)
                    ));
                }
            }
            block_idx += 1;
            cursor = abs_lt + 4;
        } else {
            out.push_str(&html[cursor..tag_end + 1]);
            cursor = tag_end + 1;
        }
    }
    out.push_str(&html[cursor..]);
    out
}

/// Wraps each top-level `<table>...</table>` in `<div class="ov-epub-table-wrap">...</div>`
/// (leaving nested inner tables unwrapped) so wide matrix or data tables scroll horizontally
/// instead of overflowing or getting clipped in single/two-column paginated views.
fn wrap_tables_for_horizontal_scroll(html: &str) -> String {
    if !html.to_ascii_lowercase().contains("<table") {
        return html.to_string();
    }
    let lower = html.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut out = String::with_capacity(html.len() + 64);
    let mut cursor = 0usize;
    let mut table_depth = 0usize;

    while let Some(rel_lt) = lower[cursor..].find('<') {
        let lt = cursor + rel_lt;
        out.push_str(&html[cursor..lt]);
        let Some(tag_end) = find_tag_end(html, lt) else {
            out.push_str(&html[lt..]);
            cursor = html.len();
            break;
        };
        let slice_lower = &lower[lt..tag_end];
        let is_open_table = slice_lower.starts_with("<table")
            && matches!(
                bytes.get(lt + 6).copied(),
                Some(b' ' | b'\t' | b'\r' | b'\n' | b'>' | b'/')
            );
        let is_close_table = slice_lower.starts_with("</table")
            && matches!(
                bytes.get(lt + 7).copied(),
                Some(b' ' | b'\t' | b'\r' | b'\n' | b'>')
            );

        if is_open_table {
            if table_depth == 0 {
                out.push_str("<div class=\"ov-epub-table-wrap\">");
            }
            if !slice_lower.trim_end_matches('>').trim_end().ends_with('/') {
                table_depth += 1;
            }
            out.push_str(&html[lt..tag_end]);
            if slice_lower.trim_end_matches('>').trim_end().ends_with('/') && table_depth == 0 {
                out.push_str("</div>");
            }
        } else if is_close_table && table_depth > 0 {
            table_depth -= 1;
            out.push_str(&html[lt..tag_end]);
            if table_depth == 0 {
                out.push_str("</div>");
            }
        } else {
            out.push_str(&html[lt..tag_end]);
        }
        cursor = tag_end;
    }

    out.push_str(&html[cursor..]);
    if table_depth > 0 {
        out.push_str("</div>");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mem_archive(files: &[(&str, &str)]) -> EpubArchive {
        use omniview_core::{AppError, ReadSeek, ResourceHandle};
        use std::io::{Cursor, Read, Write};
        use std::sync::Arc;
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
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }

        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            for (name, body) in files {
                w.start_file(*name, SimpleFileOptions::default()).unwrap();
                w.write_all(body.as_bytes()).unwrap();
            }
            w.finish().unwrap();
        }
        EpubArchive::open(Arc::new(MemHandle(buf))).unwrap()
    }

    #[test]
    fn keeps_validated_root_attributes_of_html_and_body() {
        let doc = r#"<?xml version="1.0"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="ja" class="vrtl hltr&quot;onload" dir="RTL" style="font-size: 10px; background: #000; writing-mode: vertical-rl !important">
<head><title>t</title></head>
<body class="p-text ov-epub-vertical bad&lt;x" lang="ja-JP" dir="sideways" style="margin: 5%; line-height: 1.8">
<p>本文</p></body></html>"#;
        let root = extract_chapter_root(doc, "OEBPS/text/p1.xhtml", CssOptions::default());
        assert_eq!(root.html.class.as_deref(), Some("vrtl"));
        assert_eq!(root.html.lang.as_deref(), Some("ja"));
        assert_eq!(root.html.dir.as_deref(), Some("rtl"));
        assert_eq!(
            root.html.style.as_deref(),
            Some("font-size: calc(0.625 * var(--ov-epub-fs, 16px)); writing-mode: vertical-rl;")
        );
        // The reader's own `ov-` classes and unsafe tokens are dropped; geometry is protected.
        assert_eq!(root.body.class.as_deref(), Some("p-text"));
        assert_eq!(root.body.lang.as_deref(), Some("ja-JP"));
        assert_eq!(root.body.dir, None);
        assert_eq!(root.body.style.as_deref(), Some("line-height: 1.8;"));

        let fixed = extract_chapter_root(doc, "OEBPS/text/p1.xhtml", CssOptions::for_layout(true));
        assert_eq!(
            fixed.html.style.as_deref(),
            Some("font-size: 10px; writing-mode: vertical-rl;")
        );
        assert_eq!(
            extract_chapter_root("<p>fragment</p>", "a.xhtml", CssOptions::default()),
            EpubChapterRoot::default()
        );
    }

    #[test]
    fn skips_alternate_stylesheets_and_limits_media_specific_ones() {
        let archive = mem_archive(&[
            ("OEBPS/main.css", "p { text-indent: 1em; }"),
            ("OEBPS/night.css", "p { color: #eeeeee; }"),
            ("OEBPS/print.css", "p { orphans: 4; }"),
            ("OEBPS/kindle.css", "p { word-spacing: 2px; }"),
            ("OEBPS/evil.css", "p { letter-spacing: 3px; }"),
        ]);
        let doc = r#"<html><head>
<link rel="stylesheet" href="main.css"/>
<link rel="alternate stylesheet" title="Night" href="night.css"/>
<link rel="stylesheet" media="print" href="print.css"/>
<link rel="stylesheet" media="amzn-kf8" href="kindle.css"/>
<link rel="stylesheet" media="screen{}p{" href="evil.css"/>
<style media="screen and (min-width: 40em)">h1 { text-align: center; }</style>
</head><body><p>x</p></body></html>"#;
        let processed = process_chapter_xhtml(doc, "OEBPS/ch.xhtml", &archive, false);
        let css = &processed.css;
        assert!(css.contains("text-indent: 1em;"));
        assert!(!css.contains("#eeeeee"), "{css}");
        assert!(css.contains("@media print {\n@layer ov-epub-pub"));
        assert!(css.contains("@media amzn-kf8 {"));
        assert!(!css.contains("letter-spacing"));
        assert!(css.contains("@media screen and (min-width: 40em) {"));
        assert!(css.contains("text-align: center;"));
    }

    #[test]
    fn sanitizes_xss_external_trackers_zip_slip_while_keeping_ruby_svg_and_classes() {
        let dirty = r#"<html><body>
            <h1 class="chapter-title" style="text-align: center; position: fixed;">Heading</h1>
            <script>alert(1)</script>
            <img src="x" onerror="alert(2)"/>
            <iframe src="https://evil.example"></iframe>
            <a href="javascript:alert(3)">bad</a>
            <img src="https://tracker.example/pixel.gif"/>
            <img src="../../../etc/passwd"/>
            <img src="../images/cover.png" alt="ok"/>
            <svg viewBox="0 0 100 100"><image xlink:href="../images/cover.png" width="100" height="100"/><script>alert(4)</script></svg>
            <p class="callout"><ruby>漢字<rt>かんじ</rt></ruby> <a href="ch2.xhtml#sec">Next</a></p>
        </body></html>"#;

        let clean = sanitize_chapter_html(dirty, "OEBPS/text/ch1.xhtml");
        let lower = clean.to_ascii_lowercase();
        assert!(!lower.contains("<script"));
        assert!(!lower.contains("onerror"));
        assert!(!lower.contains("<iframe"));
        assert!(!lower.contains("javascript:"));
        assert!(!lower.contains("tracker.example"));
        assert!(!lower.contains("etc/passwd"));
        assert!(!lower.contains("position: fixed"));
        assert!(clean.contains("class=\"chapter-title\""));
        assert!(clean.contains("text-align: center;"));
        assert!(clean.contains("omniview-epub://res/OEBPS/images/cover.png"));
        assert!(clean.contains("<svg"));
        assert!(clean.contains("#ov-epub-link:OEBPS/text/ch2.xhtml#sec"));
        assert!(clean.contains("<ruby>漢字<rt>かんじ</rt></ruby>"));
        assert!(clean.contains("data-ov-block=\"0\""));
    }

    #[test]
    fn preserves_epub_type_and_role_for_noteref_footnotes() {
        let html = r##"<body><p>Text<a epub:type="noteref" role="doc-noteref" href="#fn1">1</a></p><aside id="fn1" epub:type="footnote"><p>Note body</p></aside></body>"##;
        let clean = sanitize_chapter_html(html, "OEBPS/ch1.xhtml");
        assert!(clean.contains("epub:type=\"noteref\""));
        assert!(clean.contains("role=\"doc-noteref\""));
        assert!(clean.contains("epub:type=\"footnote\""));
    }

    #[test]
    fn round_trips_epub_cfi() {
        let cfi = format_epub_cfi(2, 14);
        assert_eq!(cfi, "epubcfi(/6/6!/4/14[;ov=1])");
        assert_eq!(parse_epub_cfi(&cfi), Some((2, 14)));
    }

    #[test]
    fn preserves_mathml_and_extended_svg_while_stripping_annotation_xml() {
        let html = r##"<body>
            <p>Formula:
                <math display="block" xmlns="http://www.w3.org/1998/Math/MathML">
                    <semantics>
                        <mrow><mi>E</mi><mo>=</mo><mfrac><mrow><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></mrow><mn>1</mn></mfrac></mrow>
                        <annotation-xml encoding="application/xhtml+xml"><script>alert(1)</script></annotation-xml>
                    </semantics>
                </math>
            </p>
            <svg viewBox="0 0 120 80">
                <title>Architecture Flow</title>
                <defs>
                    <linearGradient id="g1" x1="0%" y1="0%" x2="100%" y2="0%">
                        <stop offset="0%" stop-color="#3b82f6" stop-opacity="0.8" />
                        <stop offset="100%" stop-color="#1d4ed8" />
                    </linearGradient>
                    <marker id="arrow" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" orient="auto">
                        <path d="M 0 0 L 10 5 L 0 10 z" fill="#1d4ed8" />
                    </marker>
                </defs>
                <rect x="10" y="10" width="40" height="20" fill="url(#g1)" />
                <line x1="50" y1="20" x2="100" y2="20" stroke="#1d4ed8" stroke-dasharray="4 2" marker-end="url(#arrow)" />
                <path d="M 0 0 L 10 10" marker-end="url(https://evil.example/a.svg)" />
            </svg>
        </body>"##;

        let clean = sanitize_chapter_html(html, "OEBPS/ch1.xhtml");
        let lower = clean.to_ascii_lowercase();
        assert!(lower.contains("<math"));
        assert!(lower.contains("<mfrac>"));
        assert!(lower.contains("<msup>"));
        assert!(!lower.contains("annotation-xml"));
        assert!(!lower.contains("<script"));
        assert!(lower.contains("<title>architecture flow</title>"));
        assert!(lower.contains("<lineargradient"));
        assert!(lower.contains("<marker"));
        assert!(lower.contains("stroke-dasharray=\"4 2\""));
        assert!(lower.contains("marker-end=\"url(#arrow)\""));
        assert!(!lower.contains("evil.example"));
    }

    #[test]
    fn extracts_fixed_layout_viewport_dimensions() {
        let html = r#"<html><head><meta name="viewport" content="width=1200, height=1600" /></head><body></body></html>"#;
        assert_eq!(extract_viewport_dimensions(html), Some([1200, 1600]));

        let invalid = r#"<html><head><meta name="viewport" content="width=device-width, initial-scale=1.0" /></head><body></body></html>"#;
        assert_eq!(extract_viewport_dimensions(invalid), None);
    }

    #[test]
    fn sanitizes_audio_video_blocks_autoplay_external_media_and_adds_async_decoding() {
        let html = r#"<body>
            <img src="../images/diag.png" alt="Diagram" />
            <audio controls autoplay src="../media/clip.mp3"></audio>
            <video controls autoplay poster="../images/poster.jpg">
                <source src="../media/demo.mp4" type="video/mp4" />
                <source src="https://evil.example/tracker.mp4" type="video/mp4" />
                <track src="../media/sub.vtt" kind="subtitles" srclang="en" label="English" />
            </video>
        </body>"#;

        let clean = sanitize_chapter_html(html, "OEBPS/text/ch1.xhtml");
        let lower = clean.to_ascii_lowercase();
        assert!(lower.contains("<img decoding=\"async\""));
        assert!(lower.contains("omniview-epub://res/oebps/images/diag.png"));
        assert!(lower.contains("<audio"));
        assert!(lower.contains("omniview-epub://res/oebps/media/clip.mp3"));
        assert!(lower.contains("omniview-epub://res/oebps/media/demo.mp4"));
        assert!(lower.contains("omniview-epub://res/oebps/media/sub.vtt"));
        assert!(!lower.contains("autoplay"));
        assert!(!lower.contains("evil.example"));
    }

    #[test]
    fn normalizes_prefixed_mathml_and_rewrites_mfenced_to_mrow() {
        let html = r##"<body xmlns:m="http://www.w3.org/1998/Math/MathML">
            <p epub:type="bodymatter">Prefixed formula:
                <m:math m:display="block">
                    <m:mrow>
                        <m:mfenced open="(" close=")"><m:mtable><m:mtr><m:mtd><m:mi>n</m:mi></m:mtd></m:mtr><m:mtr><m:mtd><m:mi>k</m:mi></m:mtd></m:mtr></m:mtable></m:mfenced>
                        <m:mo>+</mo>
                        <m:mfenced open="[" close="]" separators=",;"><m:mi>a</m:mi><m:mi>b</m:mi><m:mi>c</m:mi></m:mfenced>
                    </m:mrow>
                    <m:annotation-xml encoding="application/xhtml+xml"><script>alert(1)</script></m:annotation-xml>
                </m:math>
            </p>
        </body>"##;

        let clean = sanitize_chapter_html(html, "OEBPS/ch1.xhtml");
        let lower = clean.to_ascii_lowercase();
        assert!(lower.contains("<math"));
        assert!(lower.contains("display=\"block\""));
        assert!(!lower.contains("<m:"));
        assert!(!lower.contains("</m:"));
        assert!(!lower.contains("<mfenced"));
        assert!(!lower.contains("annotation-xml"));
        assert!(!lower.contains("<script"));
        // Single-child binomial inside mfenced gets fences without stray comma separator
        assert!(clean.contains("<mo fence=\"true\" stretchy=\"true\">(</mo><mtable>"));
        assert!(!clean.contains("<mtable><mo separator"));
        // Multi-child vector gets `,` then `;`
        assert!(clean.contains("<mi>a</mi><mo separator=\"true\">,</mo><mi>b</mi><mo separator=\"true\">;</mo><mi>c</mi>"));
        // Non-MathML epub:type remains intact
        assert!(clean.contains("epub:type=\"bodymatter\""));
    }

    #[test]
    fn classifies_equation_images_without_marking_regular_diagrams_or_covers() {
        let html = r##"<body>
            <p>Inline symbol <img src="images/c01-i0004.png" alt="images" style="vertical-align:middle;height:1.35em;" width="83" height="23" data-ov-eq-img="spoof" /></p>
            <div class="informalEquation"><img src="images/c1-disp-0001.png" alt="images" width="417" height="90" /></div>
            <figure><img src="images/c01f001.png" alt="Diagram of network flow" width="556" height="431" data-ov-eq-img="inline" /></figure>
        </body>"##;

        let clean = sanitize_chapter_html(html, "OEBPS/c01.xhtml");
        assert!(clean.contains("src=\"omniview-epub://res/OEBPS/images/c01-i0004.png\""));
        assert!(clean.contains("data-ov-eq-img=\"inline\""));
        assert!(clean.contains("data-ov-eq-img=\"block\""));
        // Untrusted attribute on regular diagram is stripped and NOT re-added.
        let diag_idx = clean.find("c01f001.png").unwrap();
        let tag_start = clean[..diag_idx].rfind("<img").unwrap();
        let tag_end = diag_idx + clean[diag_idx..].find('>').unwrap();
        assert!(!clean[tag_start..tag_end].contains("data-ov-eq-img"));
    }

    #[test]
    fn classify_equation_img_handles_multibyte_utf8_context_near_window_boundary() {
        let mut prefix = String::from("<p>");
        // Fill ~139 bytes ending in a multi-byte character so len - 140 splits a UTF-8 sequence.
        for _ in 0..46 {
            prefix.push('’');
        }
        prefix.push_str(
            r#"<img src="images/c01-i0001.png" alt="images" style="vertical-align:middle;height:1.1em;" width="20" height="18" /></p>"#,
        );
        let clean = sanitize_chapter_html(&prefix, "OEBPS/c01.xhtml");
        assert!(clean.contains("data-ov-eq-img=\"inline\""));
    }

    #[test]
    fn wraps_only_top_level_tables_in_scroll_container() {
        let html = r#"<body><table><tr><td>outer<table><tr><td>inner</td></tr></table></td></tr></table></body>"#;
        let clean = sanitize_chapter_html(html, "OEBPS/ch1.xhtml");
        assert_eq!(clean.matches("class=\"ov-epub-table-wrap\"").count(), 1);
        assert!(clean.starts_with("<div class=\"ov-epub-table-wrap\"><table data-ov-block=\"0\""));
        assert!(clean.ends_with("</table></div>"));
    }

    #[test]
    fn head_slice_handles_multibyte_utf8_across_8192_byte_boundary_without_head_or_body() {
        let mut sbo_fragment = String::from("<div id=\"sbo-rt-content\"><p>");
        while sbo_fragment.len() < 8191 {
            sbo_fragment.push('a');
        }
        // Bytes 8191..8194 span '’' (U+2019 RIGHT SINGLE QUOTATION MARK), crossing 8192.
        sbo_fragment.push_str("’s algorithm</p></div>");
        assert!(extract_viewport_dimensions(&sbo_fragment).is_none());

        let css_head = find_head_slice(&sbo_fragment, &sbo_fragment.to_ascii_lowercase(), None);
        assert!(css_head.len() <= 8192 && css_head.ends_with('a'));
        assert!(!sanitize_chapter_html(&sbo_fragment, "OEBPS/ch09.xhtml").is_empty());

        let mut unclosed_head =
            String::from("<head><meta name=\"viewport\" content=\"width=600, height=800\">");
        while unclosed_head.len() < 8191 {
            unclosed_head.push('a');
        }
        unclosed_head.push_str("’<p>body</p>");
        assert_eq!(
            extract_viewport_dimensions(&unclosed_head),
            Some([600, 800])
        );
    }

    #[test]
    fn annotates_leaf_div_blocks_when_chapter_lacks_semantic_block_tags() {
        let html = r#"<body><div class="wrapper"><div class="line">Alpha</div><div class="line">Beta</div></div></body>"#;
        let clean = sanitize_chapter_html(html, "OEBPS/divonly.xhtml");
        assert!(clean.contains(
            "<div data-ov-block=\"0\" data-ov-cfi-path=\"/4/2/2\" data-ov-cfi-slots=\"/1:5\" class=\"line\">Alpha</div>"
        ));
        assert!(clean.contains(
            "<div data-ov-block=\"1\" data-ov-cfi-path=\"/4/2/4\" data-ov-cfi-slots=\"/1:4\" class=\"line\">Beta</div>"
        ));
        assert!(!clean.contains("data-ov-block=\"2\""));
        assert!(!clean.contains("data-ov-cfi-path=\"/4/2\""));
    }

    #[test]
    fn strips_publisher_authored_ov_block_and_cfi_path_attributes() {
        let html = r#"<?xml version="1.0"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head>
<body>
  <script>alert(1)</script>
  <p data-ov-block="99" data-ov-cfi-path="/4/999" id="real-p">Hello <span data-ov-block="5">spoofed</span> world</p>
</body></html>"#;
        let clean = sanitize_chapter_html(html, "OEBPS/spoof.xhtml");
        assert!(!clean.contains("data-ov-block=\"99\""));
        assert!(!clean.contains("data-ov-block=\"5\""));
        assert!(!clean.contains("data-ov-cfi-path=\"/4/999\""));
        assert!(clean.contains("data-ov-block=\"0\""));
        assert!(clean.contains("data-ov-cfi-path=\"/4/4[real-p]\""));
        assert!(clean.contains("<span>spoofed</span>"));
    }

    #[test]
    fn classifies_chapter_equation_pngs_and_preserves_code_language_and_xref_attrs() {
        let html = r#"<body>
            <p>Modulo <img src="images/c12_1.png" alt="double-struck Z" width="25" height="26" /> and figure <img src="images/c12f001.png" alt="Figure 12-1" width="512" height="240" /></p>
            <p><a data-type="xref" href="ch03.xhtml#sec_1">Chapter 3</a></p>
            <pre data-type="programlisting" data-code-language="rust">fn main() {}</pre>
        </body>"#;
        let clean = sanitize_chapter_html(html, "OEBPS/c12.xhtml");
        let eq_pos = clean.find("c12_1.png").unwrap();
        let eq_tag_start = clean[..eq_pos].rfind("<img").unwrap();
        let eq_tag_end = eq_pos + clean[eq_pos..].find('>').unwrap();
        assert!(clean[eq_tag_start..eq_tag_end].contains("data-ov-eq-img=\"inline\""));

        let fig_pos = clean.find("c12f001.png").unwrap();
        let fig_tag_start = clean[..fig_pos].rfind("<img").unwrap();
        let fig_tag_end = fig_pos + clean[fig_pos..].find('>').unwrap();
        assert!(!clean[fig_tag_start..fig_tag_end].contains("data-ov-eq-img"));

        assert!(clean.contains("data-type=\"xref\""));
        assert!(clean.contains("data-code-language=\"rust\""));
    }

    #[test]
    fn probes_png_gif_jpeg_webp_svg_dimensions_and_falls_back_in_fixed_layout() {
        // Minimal valid PNG header (24 bytes): 1200x1600
        let mut png = Vec::from(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR".as_slice());
        png.extend_from_slice(&1200u32.to_be_bytes());
        png.extend_from_slice(&1600u32.to_be_bytes());
        assert_eq!(
            probe_image_dimensions(&png, "image/png"),
            Some([1200, 1600])
        );

        // Minimal GIF89a header: 800x600
        let mut gif = Vec::from(b"GIF89a".as_slice());
        gif.extend_from_slice(&800u16.to_le_bytes());
        gif.extend_from_slice(&600u16.to_le_bytes());
        assert_eq!(probe_image_dimensions(&gif, "image/gif"), Some([800, 600]));

        // Minimal JPEG SOF0 header: 1024x1448
        let jpeg = [
            0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x04, 0x00, 0x00, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x05,
            0xA8, // 1448
            0x04, 0x00, // 1024
            0x03, 0x01, 0x11, 0x00, 0xFF, 0xD9,
        ];
        assert_eq!(
            probe_image_dimensions(&jpeg, "image/jpeg"),
            Some([1024, 1448])
        );

        // SVG viewBox fallback in FXL XHTML lacking <meta name="viewport">
        let svg_xhtml = br#"<html><body><svg viewBox="0 0 900 1280"><rect width="900" height="1280"/></svg></body></html>"#;
        let arc = mem_archive(&[("OEBPS/p1.xhtml", std::str::from_utf8(svg_xhtml).unwrap())]);
        let processed = process_chapter_xhtml(
            std::str::from_utf8(svg_xhtml).unwrap(),
            "OEBPS/p1.xhtml",
            &arc,
            true,
        );
        assert_eq!(processed.viewport, Some([900, 1280]));

        // Image-only FXL XHTML fallback reading referenced PNG from archive
        struct MemArcHandle(Vec<u8>);
        impl omniview_core::ResourceHandle for MemArcHandle {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(
                &self,
            ) -> Result<Box<dyn std::io::Read + Send>, omniview_core::AppError> {
                Ok(Box::new(std::io::Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(
                &self,
            ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, omniview_core::AppError>
            {
                Ok(Box::new(std::io::Cursor::new(self.0.clone())))
            }
        }
        let mut zip_buf = Vec::new();
        {
            use std::io::Write;
            let mut w = zip::ZipWriter::new(std::io::Cursor::new(&mut zip_buf));
            let opts = zip::write::SimpleFileOptions::default();
            w.start_file("OEBPS/page.png", opts).unwrap();
            w.write_all(&png).unwrap();
            w.finish().unwrap();
        }
        let img_arc = EpubArchive::open(std::sync::Arc::new(MemArcHandle(zip_buf))).unwrap();
        let img_xhtml = r#"<html><body><img src="page.png" alt="Manga"/></body></html>"#;
        let img_proc = process_chapter_xhtml(img_xhtml, "OEBPS/p2.xhtml", &img_arc, true);
        assert_eq!(img_proc.viewport, Some([1200, 1600]));
    }

    #[test]
    fn preserves_safe_aria_attributes_while_stripping_event_handlers_and_scripts() {
        let html = r#"
          <nav aria-label="Chapter Navigation" aria-describedby="nav-desc" onclick="alert(1)">
            <span id="nav-desc" aria-hidden="true">Summary</span>
            <a href="ch2.xhtml" aria-labelledby="ch2-lbl" aria-current="page">
              <span id="ch2-lbl">Next</span>
            </a>
            <script>alert(1)</script>
          </nav>
        "#;
        let sanitized = sanitize_chapter_html(html, "OEBPS/ch1.xhtml");
        assert!(sanitized.contains(r#"aria-label="Chapter Navigation""#));
        assert!(sanitized.contains(r#"aria-describedby="nav-desc""#));
        assert!(sanitized.contains(r#"aria-hidden="true""#));
        assert!(sanitized.contains(r#"aria-labelledby="ch2-lbl""#));
        assert!(sanitized.contains(r#"aria-current="page""#));
        assert!(!sanitized.contains("onclick"));
        assert!(!sanitized.contains("<script"));
    }

    #[test]
    fn escapes_cfi_slots_and_preserves_annotation_across_prefix_tags_and_attr_angles() {
        let html = r#"<html><body>
          <p>A <span id="x&quot;&gt;&lt;style&gt;body{display:none}&lt;/style&gt;&lt;b a=&quot;">t</span></p>
          <p title="a&lt;p">Prefix <picture><img src="a.png" alt="pic"/></picture> <code>code</code> tail</p>
        </body></html>"#;
        let clean = sanitize_chapter_html(html, "OEBPS/ch1.xhtml");
        assert!(!clean.contains("<style>"), "{clean}");
        assert!(!clean.contains("</style>"), "{clean}");
        assert!(
            clean.contains("data-ov-cfi-slots=\"/1:2,/2[x&quot;&gt;&lt;style&gt;"),
            "{clean}"
        );
        assert!(clean.contains("data-ov-block=\"1\""), "{clean}");
        assert!(clean.contains("data-ov-cfi-path=\"/2/4\""), "{clean}");
    }
}
