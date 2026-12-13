//! Book-level writing-mode and inline-direction signals for reader shells.
//!
//! This module only reports what the publication itself declares. The shell makes the final
//! layout choice, because only it can consult CLDR text-direction data for the book language
//! (e.g. `Intl.Locale` in a WebView) without the core hardcoding any language list.
//!
//! Signals, strongest first:
//! 1. OPF `<meta name="primary-writing-mode">` (Kindle / EPUB 2 convention).
//! 2. The root styling of the first linear content documents: `<html>` / `<body>` inline styles,
//!    `dir` attributes, and stylesheet rules that select those elements (`html`, `body`, `:root`,
//!    or classes they carry, as in the EBPAJ `<html class="vrtl">` template). Rules targeting
//!    other elements are ignored, so a vertical sidebar class never flips a horizontal book.

use crate::archive::{
    decode_text_bytes, resolve_relative_archive_path, trim_partial_utf8_tail, EpubArchive,
};
use crate::css::{outline_stylesheet, split_declarations};
use crate::opf::EpubPackage;
use crate::sanitize::{extract_attr, find_head_slice, has_scheme_or_protocol_rel, scan_tags};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

/// Linear spine documents probed for root styling (covers often carry none).
const MAX_PROBED_DOCUMENTS: usize = 8;
/// `<head>`, `<html>` and `<body>` start tags sit well within this prefix of a chapter.
const DOCUMENT_PREFIX_BYTES: usize = 64 * 1024;
const MAX_IMPORT_DEPTH: usize = 4;
const MAX_STYLESHEETS: usize = 32;

/// What a publication declares about its principal writing mode and inline direction.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EpubLayoutHints {
    /// `horizontal-tb`, `vertical-rl` or `vertical-lr`; `None` when nothing is declared.
    pub writing_mode: Option<String>,
    /// `ltr` or `rtl`; `None` when nothing is declared.
    pub direction: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WritingMode {
    HorizontalTb,
    VerticalRl,
    VerticalLr,
}

impl WritingMode {
    fn as_str(self) -> &'static str {
        match self {
            Self::HorizontalTb => "horizontal-tb",
            Self::VerticalRl => "vertical-rl",
            Self::VerticalLr => "vertical-lr",
        }
    }

    /// Parses CSS Writing Modes 3 values plus the SVG 1.1 / `-epub-` legacy aliases.
    fn parse(value: &str) -> Option<Self> {
        match value {
            "horizontal-tb" | "lr-tb" | "lr" | "rl-tb" | "rl" => Some(Self::HorizontalTb),
            "vertical-rl" | "tb-rl" | "tb" | "sideways-rl" => Some(Self::VerticalRl),
            "vertical-lr" | "sideways-lr" => Some(Self::VerticalLr),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Direction {
    Ltr,
    Rtl,
}

impl Direction {
    fn as_str(self) -> &'static str {
        match self {
            Self::Ltr => "ltr",
            Self::Rtl => "rtl",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "ltr" => Some(Self::Ltr),
            "rtl" => Some(Self::Rtl),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootKind {
    Html,
    Body,
}

#[derive(Debug, Default)]
struct RootElement {
    classes: Vec<String>,
    style: Option<String>,
    dir_attr: Option<Direction>,
}

impl RootElement {
    fn from_tag(tag: &str) -> Self {
        Self {
            classes: extract_attr(tag, "class")
                .map(|c| c.split_whitespace().map(ToString::to_string).collect())
                .unwrap_or_default(),
            style: extract_attr(tag, "style"),
            dir_attr: extract_attr(tag, "dir")
                .and_then(|d| Direction::parse(&d.trim().to_ascii_lowercase())),
        }
    }
}

#[derive(Debug, Default, Clone, Copy)]
struct Declared {
    writing_mode: Option<WritingMode>,
    direction: Option<Direction>,
}

pub fn detect_layout_hints(archive: &EpubArchive, package: &EpubPackage) -> EpubLayoutHints {
    let mut writing_mode = None;
    let mut direction = None;
    match package.primary_writing_mode.as_deref() {
        Some("horizontal-lr") => {
            writing_mode = Some(WritingMode::HorizontalTb);
            direction = Some(Direction::Ltr);
        }
        Some("horizontal-rl") => {
            writing_mode = Some(WritingMode::HorizontalTb);
            direction = Some(Direction::Rtl);
        }
        Some("vertical-rl") => writing_mode = Some(WritingMode::VerticalRl),
        Some("vertical-lr") => writing_mode = Some(WritingMode::VerticalLr),
        _ => {}
    }

    // Probe several documents and take a majority vote: front matter
    // (cover/title/colophon) often declares a different mode than the body,
    // so "first declaration wins" misclassifies whole books. Ties keep the
    // earliest declaration; an OPF primary-writing-mode still wins outright.
    let documents = package
        .spine
        .iter()
        .filter(|s| s.linear && (s.media_type.is_empty() || s.media_type.contains("html")))
        .take(MAX_PROBED_DOCUMENTS);
    let mut mode_votes: Vec<(WritingMode, usize, usize)> = Vec::new();
    let mut dir_votes: Vec<(Direction, usize, usize)> = Vec::new();
    for (order, item) in documents.enumerate() {
        let Some(declared) = probe_document(archive, &item.href) else {
            continue;
        };
        if let Some(mode) = declared.writing_mode {
            match mode_votes.iter_mut().find(|(m, _, _)| *m == mode) {
                Some((_, count, _)) => *count += 1,
                None => mode_votes.push((mode, 1, order)),
            }
        }
        if let Some(dir) = declared.direction {
            match dir_votes.iter_mut().find(|(d, _, _)| *d == dir) {
                Some((_, count, _)) => *count += 1,
                None => dir_votes.push((dir, 1, order)),
            }
        }
    }
    let majority = |votes: &[(WritingMode, usize, usize)]| {
        votes
            .iter()
            .max_by(|a, b| a.1.cmp(&b.1).then(b.2.cmp(&a.2)))
            .map(|(mode, _, _)| *mode)
    };
    if writing_mode.is_none() {
        writing_mode = majority(&mode_votes);
    }
    if direction.is_none() {
        direction = dir_votes
            .iter()
            .max_by(|a, b| a.1.cmp(&b.1).then(b.2.cmp(&a.2)))
            .map(|(dir, _, _)| *dir);
    }

    EpubLayoutHints {
        writing_mode: writing_mode.map(|w| w.as_str().to_string()),
        direction: direction.map(|d| d.as_str().to_string()),
    }
}

/// Principal writing mode and direction declared by one content document.
fn probe_document(archive: &EpubArchive, doc_path: &str) -> Option<Declared> {
    let mut bytes = archive
        .read_entry_prefix(doc_path, DOCUMENT_PREFIX_BYTES)
        .ok()?;
    trim_partial_utf8_tail(&mut bytes);
    let text = decode_text_bytes(&bytes);
    let lower = text.to_ascii_lowercase();

    let html = scan_tags(&text, "html")
        .first()
        .map(|t| RootElement::from_tag(t))
        .unwrap_or_default();
    let body = scan_tags(&text, "body")
        .first()
        .map(|t| RootElement::from_tag(t))
        .unwrap_or_default();

    let rules = collect_document_rules(archive, doc_path, &text, &lower);
    let on_html = declared_on(&rules, &html, RootKind::Html);
    let on_body = declared_on(&rules, &body, RootKind::Body);

    // CSS Writing Modes 3 §8: an HTML document's principal writing mode comes from <body>.
    Some(Declared {
        writing_mode: on_body.writing_mode.or(on_html.writing_mode),
        direction: on_body
            .direction
            .or(body.dir_attr)
            .or(on_html.direction)
            .or(html.dir_attr),
    })
}

/// Style rules that apply to the document, in cascade order: linked stylesheets (imports first),
/// then `<style>` blocks in `<head>`.
fn collect_document_rules(
    archive: &EpubArchive,
    doc_path: &str,
    text: &str,
    lower: &str,
) -> Vec<(String, String)> {
    let head = find_head_slice(text, lower, None);
    let mut seen = HashSet::new();
    let mut rules = Vec::new();

    for tag in scan_tags(head, "link") {
        let rel = extract_attr(tag, "rel").unwrap_or_default();
        let is_stylesheet = rel
            .split_whitespace()
            .any(|r| r.eq_ignore_ascii_case("stylesheet"))
            || extract_attr(tag, "type").is_some_and(|t| t.eq_ignore_ascii_case("text/css"));
        if !is_stylesheet {
            continue;
        }
        let Some(href) = extract_attr(tag, "href") else {
            continue;
        };
        if has_scheme_or_protocol_rel(&href) {
            continue;
        }
        if let Some(css_path) = resolve_relative_archive_path(doc_path, &href) {
            collect_sheet_rules(archive, &css_path, 0, &mut seen, &mut rules);
        }
    }

    let head_lower = head.to_ascii_lowercase();
    let mut cursor = 0usize;
    while let Some(rel_open) = head_lower[cursor..].find("<style") {
        let open = cursor + rel_open;
        let Some(gt_rel) = head_lower[open..].find('>') else {
            break;
        };
        let content_start = open + gt_rel + 1;
        let Some(close_rel) = head_lower[content_start..].find("</style") else {
            break;
        };
        let outline = outline_stylesheet(&head[content_start..content_start + close_rel]);
        for href in &outline.imports {
            if has_scheme_or_protocol_rel(href) {
                continue;
            }
            if let Some(css_path) = resolve_relative_archive_path(doc_path, href) {
                collect_sheet_rules(archive, &css_path, 1, &mut seen, &mut rules);
            }
        }
        rules.extend(outline.rules);
        cursor = content_start + close_rel;
    }
    rules
}

fn collect_sheet_rules(
    archive: &EpubArchive,
    css_path: &str,
    depth: usize,
    seen: &mut HashSet<String>,
    rules: &mut Vec<(String, String)>,
) {
    if depth > MAX_IMPORT_DEPTH
        || seen.len() >= MAX_STYLESHEETS
        || !seen.insert(css_path.to_ascii_lowercase())
    {
        return;
    }
    let Ok(bytes) = archive.read_entry_arc(css_path) else {
        return;
    };
    let outline = outline_stylesheet(&decode_text_bytes(&bytes));
    for href in &outline.imports {
        if has_scheme_or_protocol_rel(href) {
            continue;
        }
        if let Some(imported) = resolve_relative_archive_path(css_path, href) {
            collect_sheet_rules(archive, &imported, depth + 1, seen, rules);
        }
    }
    rules.extend(outline.rules);
}

/// Writing mode and direction set on `el` by matching rules, then by its inline style
/// (later declarations win; selector specificity is not modelled).
fn declared_on(rules: &[(String, String)], el: &RootElement, kind: RootKind) -> Declared {
    let mut out = Declared::default();
    for (selectors, block) in rules {
        if selectors
            .split(',')
            .any(|sel| selector_matches_root(sel, el, kind))
        {
            apply_declarations(block, &mut out);
        }
    }
    if let Some(style) = &el.style {
        apply_declarations(style, &mut out);
    }
    out
}

fn apply_declarations(block: &str, out: &mut Declared) {
    for decl in split_declarations(block) {
        let Some((prop, value)) = decl.split_once(':') else {
            continue;
        };
        let prop = prop.trim().to_ascii_lowercase();
        let value = value.trim().to_ascii_lowercase();
        let value = value.trim_end_matches("!important").trim();
        match prop.as_str() {
            "writing-mode" | "-webkit-writing-mode" | "-epub-writing-mode" => {
                if let Some(mode) = WritingMode::parse(value) {
                    out.writing_mode = Some(mode);
                }
            }
            "direction" => {
                if let Some(dir) = Direction::parse(value) {
                    out.direction = Some(dir);
                }
            }
            _ => {}
        }
    }
}

/// Whether a single compound selector (no combinators) selects the given root element:
/// an optional `html` / `body` / `*` type, then only classes the element carries and `:root`.
fn selector_matches_root(selector: &str, el: &RootElement, kind: RootKind) -> bool {
    let sel = selector.trim();
    if sel.is_empty()
        || sel
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '>' | '+' | '~' | '[' | '#' | '|'))
    {
        return false;
    }
    let type_end = sel.find(['.', ':']).unwrap_or(sel.len());
    let type_ok = match sel[..type_end].to_ascii_lowercase().as_str() {
        "" | "*" => true,
        "html" => kind == RootKind::Html,
        "body" => kind == RootKind::Body,
        _ => false,
    };
    if !type_ok {
        return false;
    }

    let mut rest = &sel[type_end..];
    while !rest.is_empty() {
        let marker = rest.as_bytes()[0];
        let name_end = rest[1..].find(['.', ':']).map_or(rest.len(), |p| p + 1);
        let name = &rest[1..name_end];
        let ok = match marker {
            b'.' => !name.is_empty() && el.classes.iter().any(|c| c == name),
            b':' => name.eq_ignore_ascii_case("root") && kind == RootKind::Html,
            _ => false,
        };
        if !ok {
            return false;
        }
        rest = &rest[name_end..];
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::opf::parse_epub_package;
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

    const CONTAINER: &str = r#"<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>"#;

    /// Builds a book whose spine lists `docs` in order; `extra` adds stylesheets and the like.
    fn hints_for(meta: &str, docs: &[(&str, &str)], extra: &[(&str, &str)]) -> EpubLayoutHints {
        let manifest: String = docs
            .iter()
            .enumerate()
            .map(|(i, (href, _))| {
                format!(r#"<item id="d{i}" href="{href}" media-type="application/xhtml+xml"/>"#)
            })
            .collect();
        let spine: String = (0..docs.len())
            .map(|i| format!(r#"<itemref idref="d{i}"/>"#))
            .collect();
        let opf = format!(
            r#"<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="uid">hint-test</dc:identifier><dc:title>T</dc:title><dc:language>ja</dc:language>{meta}
  </metadata>
  <manifest>{manifest}</manifest>
  <spine page-progression-direction="rtl">{spine}</spine>
</package>"#
        );
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = SimpleFileOptions::default();
            let mut put = |name: &str, body: &str| {
                w.start_file(name, opts).unwrap();
                w.write_all(body.as_bytes()).unwrap();
            };
            put("META-INF/container.xml", CONTAINER);
            put("OEBPS/content.opf", &opf);
            for (href, body) in docs {
                put(&format!("OEBPS/{href}"), body);
            }
            for (path, body) in extra {
                put(path, body);
            }
            w.finish().unwrap();
        }
        let archive = EpubArchive::open(Arc::new(MemHandle(buf))).unwrap();
        let package = parse_epub_package(&archive).unwrap();
        detect_layout_hints(&archive, &package)
    }

    fn doc(html_attrs: &str, head: &str, body_attrs: &str) -> String {
        format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml"{html_attrs}><head><title>x</title>{head}</head>
<body{body_attrs}><p>本文</p></body></html>"#
        )
    }

    fn hint(mode: Option<&str>, dir: Option<&str>) -> EpubLayoutHints {
        EpubLayoutHints {
            writing_mode: mode.map(ToString::to_string),
            direction: dir.map(ToString::to_string),
        }
    }

    const EBPAJ_BOOK_STYLE: &str = r#"@charset "UTF-8"; @import url("style-standard.css");"#;
    const EBPAJ_STANDARD: &str = r#"
        .hltr { -epub-writing-mode: horizontal-tb; writing-mode: horizontal-tb; }
        .vrtl { -epub-writing-mode: vertical-rl; -webkit-writing-mode: vertical-rl; writing-mode: vertical-rl; }
        .tate-sidebar { writing-mode: vertical-rl; }
    "#;
    const EBPAJ_LINK: &str =
        r#"<link rel="stylesheet" type="text/css" href="../style/book-style.css"/>"#;

    #[test]
    fn primary_writing_mode_meta_wins_over_document_styling() {
        let body = doc(
            "",
            "<style>body { writing-mode: horizontal-tb; }</style>",
            "",
        );
        let meta = r#"<meta name="primary-writing-mode" content="vertical-rl"/>"#;
        assert_eq!(
            hints_for(meta, &[("text/a.xhtml", &body)], &[]),
            hint(Some("vertical-rl"), None)
        );
        let meta_rl = r#"<meta name="primary-writing-mode" content="horizontal-rl"/>"#;
        assert_eq!(
            hints_for(meta_rl, &[("text/a.xhtml", &doc("", "", ""))], &[]),
            hint(Some("horizontal-tb"), Some("rtl"))
        );
    }

    #[test]
    fn ebpaj_root_class_selects_the_matching_rule_and_skips_unstyled_cover() {
        let cover = doc("", "", "");
        let vertical = doc(r#" class="vrtl""#, EBPAJ_LINK, "");
        let horizontal = doc(r#" class="hltr""#, EBPAJ_LINK, r#" class="p-text""#);
        let extra = [
            ("OEBPS/style/book-style.css", EBPAJ_BOOK_STYLE),
            ("OEBPS/style/style-standard.css", EBPAJ_STANDARD),
        ];
        assert_eq!(
            hints_for(
                "",
                &[("text/cover.xhtml", &cover), ("text/p1.xhtml", &vertical)],
                &extra
            ),
            hint(Some("vertical-rl"), None)
        );
        assert_eq!(
            hints_for("", &[("text/p1.xhtml", &horizontal)], &extra),
            hint(Some("horizontal-tb"), None)
        );
    }

    #[test]
    fn body_styling_overrides_html_and_other_elements_are_ignored() {
        let body_wins = doc(
            "",
            "<style>html { writing-mode: vertical-rl; } body { writing-mode: horizontal-tb; }</style>",
            "",
        );
        assert_eq!(
            hints_for("", &[("a.xhtml", &body_wins)], &[]),
            hint(Some("horizontal-tb"), None)
        );

        let epub_prefixed = doc(
            "",
            "<style>:root { -epub-writing-mode: tb-rl; }</style>",
            "",
        );
        assert_eq!(
            hints_for("", &[("a.xhtml", &epub_prefixed)], &[]),
            hint(Some("vertical-rl"), None)
        );

        let inline = doc("", "", r#" style="writing-mode: vertical-rl !important""#);
        assert_eq!(
            hints_for("", &[("a.xhtml", &inline)], &[]),
            hint(Some("vertical-rl"), None)
        );

        let unrelated = doc(
            "",
            "<style>.tate { writing-mode: vertical-rl; } p.v, body p { writing-mode: vertical-rl; }</style>",
            "",
        );
        assert_eq!(
            hints_for("", &[("a.xhtml", &unrelated)], &[]),
            hint(None, None)
        );
    }

    #[test]
    fn reports_declared_direction_from_dir_attributes_and_css() {
        let html_dir = doc(r#" dir="rtl""#, "", "");
        assert_eq!(
            hints_for("", &[("a.xhtml", &html_dir)], &[]),
            hint(None, Some("rtl"))
        );
        let body_css = doc(
            r#" dir="rtl""#,
            "<style>body { direction: ltr; }</style>",
            "",
        );
        assert_eq!(
            hints_for("", &[("a.xhtml", &body_css)], &[]),
            hint(None, Some("ltr"))
        );
        let body_dir_beats_html_css = doc(
            "",
            "<style>html { direction: rtl; }</style>",
            r#" dir="ltr""#,
        );
        assert_eq!(
            hints_for("", &[("a.xhtml", &body_dir_beats_html_css)], &[]),
            hint(None, Some("ltr"))
        );
    }

    #[test]
    fn unstyled_books_declare_nothing() {
        let plain = doc("", "", "");
        assert_eq!(
            hints_for("", &[("a.xhtml", &plain), ("b.xhtml", &plain)], &[]),
            hint(None, None)
        );
    }

    #[test]
    fn majority_of_probed_documents_wins_over_front_matter() {
        let horizontal = doc(
            "",
            "<style>body { writing-mode: horizontal-tb; }</style>",
            "",
        );
        let vertical = doc("", "<style>body { writing-mode: vertical-rl; }</style>", "");
        // Cover + title horizontal, body vertical: first-wins would say
        // horizontal; the majority of the first 8 documents is vertical.
        let docs: Vec<(String, String)> = [
            ("cover.xhtml", &horizontal),
            ("title.xhtml", &horizontal),
            ("c1.xhtml", &vertical),
            ("c2.xhtml", &vertical),
            ("c3.xhtml", &vertical),
            ("c4.xhtml", &vertical),
        ]
        .iter()
        .map(|(href, body)| (href.to_string(), (*body).clone()))
        .collect();
        let refs: Vec<(&str, &str)> = docs
            .iter()
            .map(|(href, body)| (href.as_str(), body.as_str()))
            .collect();
        assert_eq!(hints_for("", &refs, &[]), hint(Some("vertical-rl"), None));
    }
}
