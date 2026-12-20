//! EPUB 3 Media Overlays (EPUB-05): bounded parsing of SMIL timing documents into a flat
//! playback timeline. Only in-package references survive: external media/text references
//! (any URI scheme, protocol-relative, `data:`) are dropped, never fetched. Escapable /
//! skip semantics are recorded per segment; the shell decides what to skip (pagebreaks by
//! default). This module never synthesizes speech — it only describes the book's own audio.

use crate::archive::resolve_relative_archive_path;
use crate::opf::strip_harmless_xml_doctype;
use roxmltree::{Document, Node};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// Hard caps against forged SMIL floods. A whole audiobook is typically a few thousand
/// segments per chapter; 50k segments book-wide is far beyond real publications.
pub const MAX_OVERLAY_SEGMENTS: usize = 50_000;
pub const MAX_SMIL_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SMIL_DEPTH: usize = 64;
const MAX_REF_CHARS: usize = 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubMediaOverlaySegment {
    /// Spine index of the text document this segment narrates.
    pub spine_index: usize,
    /// Fragment id inside that document (`None` = whole document / no text anchor).
    pub fragment: Option<String>,
    /// In-package audio path, `None` when the segment has no usable audio
    /// (missing, external, or unresolvable reference).
    pub audio_href: Option<String>,
    pub clip_begin_ms: u64,
    /// `None` = play to the end of the audio file.
    pub clip_end_ms: Option<u64>,
    /// The segment sits inside an `epub:type` structure the reader may skip
    /// (pagebreak / sidebar / footnote …); the shell skips pagebreaks by default.
    pub escapable: bool,
    /// First skippable `epub:type` token found on the segment or an ancestor, if any.
    pub skip_type: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct EpubMediaOverlayTimeline {
    /// Publisher-declared `media:active-class`, sanitized to one class token.
    pub active_class: Option<String>,
    /// Publisher-declared `media:playback-active-class`, sanitized likewise.
    pub playback_active_class: Option<String>,
    pub segments: Vec<EpubMediaOverlaySegment>,
    /// Segment or SMIL-size caps cut the timeline short.
    pub truncated: bool,
    /// Declared overlay documents that were missing or unparsable; reading continues.
    pub missing_overlays: usize,
}

/// One spine item's declared overlay document, resolved at package parse time.
#[derive(Debug, Clone)]
pub struct MediaOverlayRef {
    pub spine_index: usize,
    pub smil_href: String,
}

const SKIPPABLE_TYPES: &[&str] = &[
    "pagebreak",
    "sidebar",
    "footnote",
    "endnote",
    "rearnote",
    "table",
    "table-row",
    "table-cell",
    "list",
    "list-item",
    "figure",
    "aside",
    "annotation",
    "practice",
    "assessment",
    "bibliography",
    "glossary",
    "index",
    "toc",
    "landmarks",
    "loa",
    "loi",
    "lot",
    "lov",
    "colophon",
    "titlepage",
    "copyright-page",
    "dedication",
    "epigraph",
    "foreword",
    "preface",
    "prologue",
    "epilogue",
    "afterword",
    "acknowledgments",
    "contributors",
    "errata",
    "imprint",
    "other-credits",
];

fn epub_type_tokens(node: Node) -> Vec<String> {
    // roxmltree resolves namespaces; `epub:type` arrives with the epub namespace URI.
    // Some producers emit it unnamespaced, so accept both.
    let raw = node
        .attribute(("http://www.idpf.org/2007/ops", "type"))
        .or_else(|| node.attribute("epub:type"))
        .or_else(|| {
            node.attributes()
                .find(|a| a.name() == "type" && a.namespace().is_some_and(|ns| ns.contains("idpf")))
                .map(|a| a.value())
        });
    raw.map(|v| {
        v.split_whitespace()
            .map(|t| t.rsplit(':').next().unwrap_or(t).to_ascii_lowercase())
            .collect()
    })
    .unwrap_or_default()
}

/// True for references that must never leave the package: any URI scheme
/// (`https:`, `file:`, `data:` …) or a protocol-relative `//host/path`.
fn is_external_ref(href: &str) -> bool {
    let trimmed = href.trim();
    if trimmed.starts_with("//") {
        return true;
    }
    let mut chars = trimmed.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() => {}
        _ => return false,
    }
    for c in chars {
        if c == ':' {
            return true;
        }
        if !(c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.')) {
            return false;
        }
    }
    false
}

/// Resolves an in-package reference to (archive path, fragment); `None` for
/// external, empty, or over-long references.
fn resolve_ref(base_file: &str, raw: &str) -> Option<(String, Option<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().count() > MAX_REF_CHARS || is_external_ref(trimmed) {
        return None;
    }
    let (path_part, fragment) = match trimmed.split_once('#') {
        Some((p, f)) => (
            p,
            if f.trim().is_empty() {
                None
            } else {
                Some(f.trim().to_string())
            },
        ),
        None => (trimmed, None),
    };
    let resolved = if path_part.is_empty() {
        resolve_relative_archive_path(base_file, "")?
    } else {
        resolve_relative_archive_path(base_file, path_part)?
    };
    Some((resolved, fragment))
}

/// SMIL clock values: `hh:mm:ss.mmm`, `mm:ss.mmm`, `12.5s`, `500ms`, `2min`, `1h`,
/// or a bare number of seconds. Returns milliseconds, saturating on absurd input.
pub fn parse_smil_clock(raw: &str) -> Option<u64> {
    let value = raw.trim();
    if value.is_empty() {
        return None;
    }
    let (number, multiplier) = if let Some(n) = value.strip_suffix("ms") {
        (n, 1.0)
    } else if let Some(n) = value.strip_suffix("min") {
        (n, 60_000.0)
    } else if let Some(n) = value.strip_suffix('h') {
        (n, 3_600_000.0)
    } else if let Some(n) = value.strip_suffix('s') {
        (n, 1_000.0)
    } else {
        (value, 1_000.0)
    };
    let number = number.trim();
    if number.contains(':') {
        let mut total_ms = 0f64;
        let parts: Vec<&str> = number.split(':').collect();
        if parts.len() > 3 {
            return None;
        }
        for (i, part) in parts.iter().enumerate() {
            let v: f64 = part.trim().parse().ok()?;
            if !v.is_finite() || v < 0.0 {
                return None;
            }
            let scale = match parts.len() - i {
                3 => 3_600_000.0,
                2 => 60_000.0,
                _ => 1_000.0,
            };
            total_ms += v * scale;
        }
        return Some(total_ms.min(u64::MAX as f64) as u64);
    }
    let v: f64 = number.parse().ok()?;
    if !v.is_finite() || v < 0.0 {
        return None;
    }
    Some((v * multiplier).min(u64::MAX as f64) as u64)
}

struct WalkState<'a> {
    smil_href: &'a str,
    default_spine: usize,
    path_to_spine: &'a HashMap<String, usize>,
    segments: Vec<EpubMediaOverlaySegment>,
    truncated: bool,
}

impl WalkState<'_> {
    fn push_segment(
        &mut self,
        text: Option<Node>,
        audio: Option<Node>,
        skip_type: &Option<String>,
    ) {
        if self.segments.len() >= MAX_OVERLAY_SEGMENTS {
            self.truncated = true;
            return;
        }
        let (spine_index, fragment) = match text.and_then(|t| t.attribute("src")) {
            Some(src) => match resolve_ref(self.smil_href, src) {
                Some((path, fragment)) => {
                    let spine = self
                        .path_to_spine
                        .get(&path.to_ascii_lowercase())
                        .copied()
                        .unwrap_or(self.default_spine);
                    (spine, fragment)
                }
                None => (self.default_spine, None),
            },
            None => (self.default_spine, None),
        };
        let (audio_href, clip_begin_ms, clip_end_ms) = match audio {
            Some(a) => {
                let href = a
                    .attribute("src")
                    .and_then(|src| resolve_ref(self.smil_href, src))
                    .map(|(path, _)| path);
                let begin = a
                    .attribute("clipBegin")
                    .and_then(parse_smil_clock)
                    .unwrap_or(0);
                let end = a.attribute("clipEnd").and_then(parse_smil_clock);
                // A clip that ends at or before it begins is producer damage; keep the
                // segment but let it play to the file end rather than stalling playback.
                let end = end.filter(|&e| e > begin);
                (href, begin, end)
            }
            None => (None, 0, None),
        };
        if text.is_none() && audio_href.is_none() {
            return;
        }
        self.segments.push(EpubMediaOverlaySegment {
            spine_index,
            fragment,
            audio_href,
            clip_begin_ms,
            clip_end_ms,
            escapable: skip_type.is_some(),
            skip_type: skip_type.clone(),
        });
    }

    fn walk(&mut self, node: Node, depth: usize, inherited_skip: &Option<String>) {
        if depth > MAX_SMIL_DEPTH || self.truncated {
            if depth > MAX_SMIL_DEPTH {
                self.truncated = true;
            }
            return;
        }
        let mut skip = inherited_skip.clone();
        if skip.is_none() {
            for token in epub_type_tokens(node) {
                if SKIPPABLE_TYPES.contains(&token.as_str()) {
                    skip = Some(token);
                    break;
                }
            }
        }
        let local = node.tag_name().name();
        if local == "par" {
            let text = node
                .children()
                .find(|c| c.is_element() && c.tag_name().name() == "text");
            let audio = node
                .children()
                .find(|c| c.is_element() && c.tag_name().name() == "audio");
            if text.is_some() || audio.is_some() {
                self.push_segment(text, audio, &skip);
                // Nested time containers inside a leaf par are not standard; still walk
                // them so structured producers lose nothing.
                for child in node.children().filter(|c| c.is_element()) {
                    let name = child.tag_name().name();
                    if name == "seq" || name == "par" {
                        self.walk(child, depth + 1, &skip);
                    }
                }
                return;
            }
        }
        if local == "audio" || local == "text" {
            // Bare media/text directly under a seq (some producers omit the par).
            if local == "audio" {
                self.push_segment(None, Some(node), &skip);
            }
            return;
        }
        for child in node.children().filter(|c| c.is_element()) {
            self.walk(child, depth + 1, &skip);
        }
    }
}

/// Parses one SMIL document into segments appended to `out`. Returns `false` when the
/// document is unparsable (the caller counts it as a missing overlay and reading
/// continues without narration for that chapter).
pub fn parse_smil_segments(
    xml: &str,
    smil_href: &str,
    default_spine: usize,
    path_to_spine: &HashMap<String, usize>,
    out: &mut Vec<EpubMediaOverlaySegment>,
) -> (bool, bool) {
    let cleaned = strip_harmless_xml_doctype(xml);
    let Ok(doc) = Document::parse(&cleaned) else {
        return (false, false);
    };
    let mut state = WalkState {
        smil_href,
        default_spine,
        path_to_spine,
        segments: Vec::new(),
        truncated: false,
    };
    // Seed the running count so the book-wide cap holds across SMIL files.
    let already = out.len();
    state.walk(doc.root_element(), 0, &None);
    let room = MAX_OVERLAY_SEGMENTS.saturating_sub(already);
    let truncated = state.truncated || state.segments.len() > room;
    out.extend(state.segments.into_iter().take(room));
    (true, truncated)
}

/// Keeps one safe CSS class token from a publisher declaration; anything else is dropped
/// so a forged class can never break out of the attribute or smuggle selectors.
pub fn sanitize_class_token(raw: &str) -> Option<String> {
    let token = raw.trim();
    if token.is_empty() || token.chars().count() > 64 {
        return None;
    }
    let mut chars = token.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() || c == '_' || c == '-' => {}
        _ => return None,
    }
    if token
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        Some(token.to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path_map() -> HashMap<String, usize> {
        HashMap::from([
            ("oebps/ch1.xhtml".to_string(), 0),
            ("oebps/ch2.xhtml".to_string(), 1),
        ])
    }

    const SMIL: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<smil xmlns="http://www.w3.org/ns/SMIL" xmlns:epub="http://www.idpf.org/2007/ops" version="3.0">
 <body>
  <seq id="s1" epub:textref="ch1.xhtml">
   <par id="p1"><text src="ch1.xhtml#sent1"/><audio src="audio/ch1.mp3" clipBegin="0:00:00.000" clipEnd="0:00:02.500"/></par>
   <par id="p2"><text src="ch1.xhtml#sent2"/><audio src="audio/ch1.mp3" clipBegin="2.5s" clipEnd="5s"/></par>
   <seq epub:type="pagebreak"><par><text src="ch1.xhtml#pb1"/><audio src="audio/ch1.mp3" clipBegin="5000ms" clipEnd="6s"/></par></seq>
   <par><text src="ch2.xhtml#intro"/><audio src="audio/ch2.m4a" clipBegin="0s"/></par>
  </seq>
 </body>
</smil>"#;

    #[test]
    fn parses_par_seq_clips_and_skip_types() {
        let mut out = Vec::new();
        let (ok, truncated) = parse_smil_segments(SMIL, "OEBPS/ch1.smil", 0, &path_map(), &mut out);
        assert!(ok && !truncated);
        assert_eq!(out.len(), 4);
        assert_eq!(out[0].spine_index, 0);
        assert_eq!(out[0].fragment.as_deref(), Some("sent1"));
        assert_eq!(out[0].audio_href.as_deref(), Some("OEBPS/audio/ch1.mp3"));
        assert_eq!((out[0].clip_begin_ms, out[0].clip_end_ms), (0, Some(2500)));
        assert_eq!(
            (out[1].clip_begin_ms, out[1].clip_end_ms),
            (2500, Some(5000))
        );
        assert!(out[2].escapable);
        assert_eq!(out[2].skip_type.as_deref(), Some("pagebreak"));
        assert_eq!(out[3].spine_index, 1);
        assert_eq!(out[3].clip_end_ms, None);
    }

    #[test]
    fn drops_external_refs_and_rejects_entity_documents() {
        let xml = r#"<smil xmlns="http://www.w3.org/ns/SMIL"><body><seq>
          <par><text src="https://evil.example/ch1.xhtml#x"/><audio src="https://evil.example/a.mp3" clipBegin="0s" clipEnd="1s"/></par>
          <par><text src="ch1.xhtml#ok"/><audio src="//evil.example/a.mp3" clipBegin="0s" clipEnd="1s"/></par>
          <par><text src="ch1.xhtml#ok2"/><audio src="data:audio/mpeg;base64,AAAA" clipBegin="0s" clipEnd="1s"/></par>
        </seq></body></smil>"#;
        let mut out = Vec::new();
        let (ok, _) = parse_smil_segments(xml, "OEBPS/ch1.smil", 0, &path_map(), &mut out);
        assert!(ok);
        assert_eq!(out.len(), 3);
        assert!(out.iter().all(|s| s.audio_href.is_none()));
        assert_eq!(out[0].fragment, None);

        let xxe = r#"<?xml version="1.0"?><!DOCTYPE smil [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
          <smil xmlns="http://www.w3.org/ns/SMIL"><body><seq><par><text src="ch1.xhtml#&xxe;"/></par></seq></body></smil>"#;
        let mut out = Vec::new();
        let (ok, _) = parse_smil_segments(xxe, "OEBPS/ch1.smil", 0, &path_map(), &mut out);
        assert!(!ok && out.is_empty());
    }

    #[test]
    fn clock_formats_and_damage() {
        assert_eq!(parse_smil_clock("1:02:03.500"), Some(3_723_500));
        assert_eq!(parse_smil_clock("02:03.5"), Some(123_500));
        assert_eq!(parse_smil_clock("12.5s"), Some(12_500));
        assert_eq!(parse_smil_clock("500ms"), Some(500));
        assert_eq!(parse_smil_clock("2min"), Some(120_000));
        assert_eq!(parse_smil_clock("1h"), Some(3_600_000));
        assert_eq!(parse_smil_clock("7"), Some(7_000));
        assert_eq!(parse_smil_clock(""), None);
        assert_eq!(parse_smil_clock("-3s"), None);
        assert_eq!(parse_smil_clock("junk"), None);
        assert_eq!(parse_smil_clock("1:2:3:4"), None);
    }

    #[test]
    fn segment_flood_is_capped_and_marked_truncated() {
        let mut xml = String::from(r#"<smil xmlns="http://www.w3.org/ns/SMIL"><body><seq>"#);
        for i in 0..(MAX_OVERLAY_SEGMENTS + 5) {
            xml.push_str(&format!(
                r#"<par><text src="ch1.xhtml#s{i}"/><audio src="a.mp3" clipBegin="{i}s" clipEnd="{}s"/></par>"#,
                i + 1
            ));
        }
        xml.push_str("</seq></body></smil>");
        let mut out = Vec::new();
        let (ok, truncated) = parse_smil_segments(&xml, "OEBPS/ch1.smil", 0, &path_map(), &mut out);
        assert!(ok && truncated);
        assert_eq!(out.len(), MAX_OVERLAY_SEGMENTS);
    }

    #[test]
    fn class_token_sanitization() {
        assert_eq!(
            sanitize_class_token(" narrated ").as_deref(),
            Some("narrated")
        );
        assert_eq!(
            sanitize_class_token("-epub-media-overlay-active").as_deref(),
            Some("-epub-media-overlay-active")
        );
        assert_eq!(sanitize_class_token("a b"), None);
        assert_eq!(sanitize_class_token("a.b"), None);
        assert_eq!(sanitize_class_token(""), None);
        assert_eq!(sanitize_class_token("9lives"), None);
    }
}
