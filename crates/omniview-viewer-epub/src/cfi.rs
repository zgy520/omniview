use std::borrow::Cow;

use crate::search::{extract_raw_block_texts, strip_html_to_raw_utf16_text};

const BLOCK_TAGS: &[&str] = &[
    "p",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "blockquote",
    "pre",
    "figure",
    "table",
    "li",
];

const SKIP_TEXT_TAGS: &[&str] = &["rt", "rp", "annotation", "script", "style"];
const STRIPPED_SUBTREE_TAGS: &[&str] = &[
    "script",
    "style",
    "noscript",
    "iframe",
    "object",
    "embed",
    "annotation-xml",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedCfi {
    pub spine_index: usize,
    pub block_index: usize,
    pub char_offset: Option<usize>,
    pub fragment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CfiStep {
    pub index: usize,
    pub id_assertion: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CfiTextAssertion {
    pub before: Option<String>,
    pub after: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CfiKind {
    Standard {
        spine_index: usize,
        spine_idref: Option<String>,
        steps: Vec<CfiStep>,
        char_offset: Option<usize>,
        text_assertion: Option<CfiTextAssertion>,
        fragment: Option<String>,
    },
    Legacy {
        spine_index: usize,
        block_index: usize,
        char_offset: Option<usize>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawBlockCfiInfo {
    pub cfi_path: String,
    pub tag_lower: String,
    pub id: Option<String>,
    pub text_utf16: String,
    /// Intra-block text slots `(relative CFI path, UTF-16 length)` counted
    /// on the raw publisher DOM. The shell must use these (via
    /// `data-ov-cfi-slots`) instead of counting steps in the sanitized DOM,
    /// where unwrapped/dropped elements shift every step.
    pub text_slots: Vec<(String, usize)>,
}

impl RawBlockCfiInfo {
    fn new(
        node: roxmltree::Node<'_, '_>,
        cfi_path: String,
        tag_lower: String,
        id: Option<String>,
    ) -> Self {
        let mut text_slots = Vec::new();
        collect_text_slots(node, "", &mut text_slots);
        Self {
            cfi_path,
            tag_lower,
            id,
            text_utf16: extract_element_text_utf16(node),
            text_slots,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedChapterTarget {
    pub block_index: usize,
    pub char_offset: Option<usize>,
    pub fragment: Option<String>,
}

/// Escapes EPUB CFI 1.1 special characters (`^ [ ] ( ) , ; =`) using `^`.
pub fn cfi_escape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if matches!(ch, '^' | '[' | ']' | '(' | ')' | ',' | ';' | '=') {
            out.push('^');
        }
        out.push(ch);
    }
    out
}

/// Unescapes an EPUB CFI 1.1 value where `^X` represents `X`.
pub fn cfi_unescape(escaped: &str) -> String {
    let mut out = String::with_capacity(escaped.len());
    let mut chars = escaped.chars();
    while let Some(ch) = chars.next() {
        if ch == '^' {
            if let Some(next) = chars.next() {
                out.push(next);
            }
        } else {
            out.push(ch);
        }
    }
    out
}

/// Converts a 0-based UTF-16 code-unit offset inside `s` to a safe UTF-8 byte boundary.
pub fn utf16_offset_to_byte_index(s: &str, utf16_offset: usize) -> usize {
    let mut u16_acc = 0usize;
    for (byte_idx, ch) in s.char_indices() {
        if u16_acc >= utf16_offset {
            return byte_idx;
        }
        u16_acc += ch.len_utf16();
        if u16_acc > utf16_offset {
            // Offset landed in the middle of a surrogate pair; advance past the scalar.
            return byte_idx + ch.len_utf8();
        }
    }
    s.len()
}

/// Formats a legacy v1 EPUB CFI for `(spine_index, block_index)` without
/// character offset. The `[;ov=1]` parameter marks the legacy block-index
///口径 so it can never be mistaken for a standard element-step CFI
/// (`/4/14` alone is ambiguous); parsers still accept the unmarked form
/// written by older builds.
pub fn format_epub_cfi(spine_index: usize, block_index: usize) -> String {
    format_epub_cfi_offset(spine_index, block_index, None)
}

/// Formats a legacy v1 EPUB CFI including optional character offset inside
/// the block (UTF-16 units from the block start; see `format_epub_cfi`).
pub fn format_epub_cfi_offset(
    spine_index: usize,
    block_index: usize,
    char_offset: Option<usize>,
) -> String {
    let step = (spine_index + 1) * 2;
    match char_offset.filter(|&c| c > 0) {
        Some(off) => format!("epubcfi(/6/{step}!/4/{block_index}:{off}[;ov=1])"),
        None => format!("epubcfi(/6/{step}!/4/{block_index}[;ov=1])"),
    }
}

/// Formats an ID-backed standard CFI path segment when `id` is non-empty.
pub fn format_step_with_id(step: usize, id: Option<&str>) -> String {
    match id.map(str::trim).filter(|s| !s.is_empty()) {
        Some(id_val) => format!("/{step}[{}]", cfi_escape(id_val)),
        None => format!("/{step}"),
    }
}

/// Parses either a standard EPUB CFI 1.1 or a legacy OmniView v1 `/4/{block}[:{off}]` CFI.
pub fn parse_epub_cfi_v2(cfi: &str) -> Option<CfiKind> {
    let trimmed = cfi.trim();
    let inner_raw = trimmed.strip_prefix("epubcfi(")?.strip_suffix(')')?;
    if inner_raw.trim().is_empty() {
        return None;
    }

    let effective = if let Some((prefix, start, _end)) = split_range_cfi(inner_raw) {
        format!("{prefix}{start}")
    } else {
        inner_raw.to_string()
    };

    let (spine_part, loc_part) = split_unescaped_once(&effective, '!')?;
    let (spine_index, spine_idref) = parse_package_spine_path(spine_part)?;

    // Legacy v1 disambiguation: `/6/{step}!/4/{block}[:{off}]` without any `[id]`, deeper `/`, or spine `[idref]`.
    // Newer writers append the `[;ov=1]` version marker; strip it first.
    let loc_part = loc_part.strip_suffix("[;ov=1]").unwrap_or(loc_part);
    if spine_idref.is_none() && !contains_unescaped_bracket(loc_part) && loc_part.starts_with("/4/")
    {
        let tail = &loc_part[3..];
        if !tail.is_empty() && !tail.contains('/') {
            let (blk_str, off_opt) = match tail.split_once(':') {
                Some((b, o)) => (b, Some(o)),
                None => (tail, None),
            };
            if let Ok(block_index) = blk_str.parse::<usize>() {
                let char_offset = match off_opt {
                    Some(o) => Some(o.parse::<usize>().ok()?),
                    None => None,
                };
                return Some(CfiKind::Legacy {
                    spine_index,
                    block_index,
                    char_offset,
                });
            }
            return None;
        }
    }

    let raw_steps = split_path_steps(loc_part)?;
    if raw_steps.is_empty() {
        return None;
    }

    let mut steps = Vec::with_capacity(raw_steps.len());
    let mut final_char_offset = None;
    let mut final_text_assertion = None;
    let mut last_fragment = None;

    for (idx, seg) in raw_steps.iter().enumerate() {
        let is_last = idx + 1 == raw_steps.len();
        let parsed = parse_single_step(seg, is_last)?;
        if parsed.char_offset.is_some() && !is_last {
            return None;
        }
        if parsed.step.index % 2 == 0 {
            if let Some(ref id) = parsed.step.id_assertion {
                last_fragment = Some(id.clone());
            }
        }
        if is_last {
            final_char_offset = parsed.char_offset;
            final_text_assertion = parsed.text_assertion;
        }
        steps.push(parsed.step);
    }

    Some(CfiKind::Standard {
        spine_index,
        spine_idref,
        steps,
        char_offset: final_char_offset,
        text_assertion: final_text_assertion,
        fragment: last_fragment,
    })
}

/// Parses legacy (`epubcfi(/6/6!/4/14)`), CFI v2 (`epubcfi(/6/6!/4/14:28)`),
/// `[id]` assertions (`epubcfi(/6/6!/4/2[sec2]/1:12)`), and range CFIs (`epubcfi(p,s,e)`).
pub fn parse_epub_cfi_extended(cfi: &str) -> Option<ParsedCfi> {
    match parse_epub_cfi_v2(cfi)? {
        CfiKind::Legacy {
            spine_index,
            block_index,
            char_offset,
        } => Some(ParsedCfi {
            spine_index,
            block_index,
            char_offset,
            fragment: None,
        }),
        CfiKind::Standard {
            spine_index,
            steps,
            char_offset,
            fragment,
            ..
        } => {
            let block_index = steps
                .get(1)
                .filter(|s| s.index >= 2 && s.index % 2 == 0)
                .map(|s| (s.index / 2).saturating_sub(1))
                .unwrap_or(0);
            Some(ParsedCfi {
                spine_index,
                block_index,
                char_offset,
                fragment,
            })
        }
    }
}

/// Parses both legacy (`epubcfi(/6/6!/4/14)`) and CFI v2 (`epubcfi(/6/6!/4/14:28)`) forms.
pub fn parse_epub_cfi_full(cfi: &str) -> Option<(usize, usize, Option<usize>)> {
    let parsed = parse_epub_cfi_extended(cfi)?;
    Some((parsed.spine_index, parsed.block_index, parsed.char_offset))
}

/// Backward-compatible CFI parser returning `(spine_index, block_index)`.
pub fn parse_epub_cfi(cfi: &str) -> Option<(usize, usize)> {
    parse_epub_cfi_full(cfi).map(|(s, b, _)| (s, b))
}

fn contains_unescaped_bracket(s: &str) -> bool {
    let mut escaped = false;
    for ch in s.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '^' {
            escaped = true;
            continue;
        }
        if ch == '[' || ch == ']' {
            return true;
        }
    }
    false
}

fn split_range_cfi(inner: &str) -> Option<(&str, &str, &str)> {
    let mut positions = [0usize; 2];
    let mut found = 0usize;
    let mut bracket_depth = 0usize;
    let mut escaped = false;

    for (idx, ch) in inner.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '^' => escaped = true,
            '[' => bracket_depth += 1,
            ']' => bracket_depth = bracket_depth.saturating_sub(1),
            ',' if bracket_depth == 0 => {
                if found < 2 {
                    positions[found] = idx;
                }
                found += 1;
            }
            _ => {}
        }
    }
    if found == 0 {
        return None;
    }
    let first = positions[0];
    if found >= 2 {
        let second = positions[1];
        Some((
            &inner[..first],
            &inner[first + 1..second],
            &inner[second + 1..],
        ))
    } else {
        Some((&inner[..first], &inner[first + 1..], ""))
    }
}

fn split_unescaped_once(s: &str, delim: char) -> Option<(&str, &str)> {
    let mut bracket_depth = 0usize;
    let mut escaped = false;
    for (idx, ch) in s.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '^' => escaped = true,
            '[' => bracket_depth += 1,
            ']' => bracket_depth = bracket_depth.saturating_sub(1),
            c if c == delim && bracket_depth == 0 => {
                return Some((&s[..idx], &s[idx + c.len_utf8()..]));
            }
            _ => {}
        }
    }
    None
}

fn split_path_steps(path: &str) -> Option<Vec<&str>> {
    if !path.starts_with('/') {
        return None;
    }
    let mut parts = Vec::new();
    let mut start = 1usize;
    let mut bracket_depth = 0usize;
    let mut escaped = false;
    for (idx, ch) in path.char_indices().skip(1) {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '^' => escaped = true,
            '[' => bracket_depth += 1,
            ']' => bracket_depth = bracket_depth.saturating_sub(1),
            '/' if bracket_depth == 0 => {
                if idx <= start {
                    return None;
                }
                parts.push(&path[start..idx]);
                start = idx + 1;
            }
            _ => {}
        }
    }
    if escaped || bracket_depth != 0 || start >= path.len() {
        return None;
    }
    parts.push(&path[start..]);
    Some(parts)
}

fn parse_package_spine_path(spine_part: &str) -> Option<(usize, Option<String>)> {
    let steps = split_path_steps(spine_part)?;
    if steps.len() != 2 {
        return None;
    }
    let root = parse_single_step(steps[0], false)?;
    if root.step.index != 6 {
        return None;
    }
    let item = parse_single_step(steps[1], true)?;
    if item.char_offset.is_some() || item.step.index < 2 || item.step.index % 2 != 0 {
        return None;
    }
    Some(((item.step.index / 2) - 1, item.step.id_assertion))
}

struct ParsedStepSeg {
    step: CfiStep,
    char_offset: Option<usize>,
    text_assertion: Option<CfiTextAssertion>,
}

fn find_closing_bracket(s: &str, open_idx: usize) -> Option<usize> {
    let mut escaped = false;
    for (rel, ch) in s[open_idx + 1..].char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == '^' {
            escaped = true;
            continue;
        }
        if ch == ']' {
            return Some(open_idx + 1 + rel);
        }
    }
    None
}

fn parse_id_assertion_body(raw: &str) -> Option<String> {
    let before_param = split_unescaped_once(raw, ';')
        .map(|(l, _)| l)
        .unwrap_or(raw);
    let trimmed = before_param.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(cfi_unescape(trimmed))
    }
}

fn parse_text_assertion_body(raw: &str) -> Option<CfiTextAssertion> {
    let before_param = split_unescaped_once(raw, ';')
        .map(|(l, _)| l)
        .unwrap_or(raw);
    if before_param.is_empty() {
        return None;
    }
    let (before_raw, after_raw) = match split_unescaped_once(before_param, ',') {
        Some((b, a)) => (b, Some(a)),
        None => (before_param, None),
    };
    let before = if before_raw.is_empty() {
        None
    } else {
        Some(cfi_unescape(before_raw))
    };
    let after = after_raw.filter(|s| !s.is_empty()).map(cfi_unescape);
    if before.is_none() && after.is_none() {
        None
    } else {
        Some(CfiTextAssertion { before, after })
    }
}

fn parse_single_step(seg: &str, allow_offset: bool) -> Option<ParsedStepSeg> {
    let bytes = seg.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    let index = seg[..i].parse::<usize>().ok()?;
    if index == 0 {
        return None;
    }
    let mut cursor = i;
    let mut id_assertion = None;
    let mut char_offset = None;
    let mut text_assertion = None;

    if cursor < seg.len() && bytes[cursor] == b'[' {
        let close = find_closing_bracket(seg, cursor)?;
        let body = &seg[cursor + 1..close];
        id_assertion = parse_id_assertion_body(body);
        cursor = close + 1;
    }

    if cursor < seg.len() && bytes[cursor] == b':' {
        if !allow_offset || index % 2 == 0 {
            return None;
        }
        cursor += 1;
        let off_start = cursor;
        while cursor < seg.len() && bytes[cursor].is_ascii_digit() {
            cursor += 1;
        }
        if cursor == off_start {
            return None;
        }
        char_offset = Some(seg[off_start..cursor].parse::<usize>().ok()?);

        if cursor < seg.len() && bytes[cursor] == b'[' {
            let close = find_closing_bracket(seg, cursor)?;
            let body = &seg[cursor + 1..close];
            text_assertion = parse_text_assertion_body(body);
            cursor = close + 1;
        }
    }

    if cursor != seg.len() {
        return None;
    }

    Some(ParsedStepSeg {
        step: CfiStep {
            index,
            id_assertion,
        },
        char_offset,
        text_assertion,
    })
}

/// Converts common named HTML/XHTML entities (not predefined in strict XML) into numeric entities
/// so `roxmltree` can parse legacy EPUB 2 XHTML documents cleanly without altering element steps or
/// UTF-16 text lengths.
fn decode_common_html_entities_for_xml(raw: &str) -> Cow<'_, str> {
    if !raw.contains('&') {
        return Cow::Borrowed(raw);
    }
    let bytes = raw.as_bytes();
    let mut out: Option<String> = None;
    let mut last_copied = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'&' {
            let max_end = (i + 16).min(bytes.len());
            if let Some(semi) = (i + 1..max_end).find(|&k| bytes[k] == b';') {
                let name = &raw[i + 1..semi];
                if let Some(replacement) = html_named_entity_numeric(name) {
                    let buf = out.get_or_insert_with(|| String::with_capacity(raw.len()));
                    buf.push_str(&raw[last_copied..i]);
                    buf.push_str(replacement);
                    i = semi + 1;
                    last_copied = i;
                    continue;
                }
            }
        }
        i += 1;
    }
    match out {
        Some(mut buf) => {
            buf.push_str(&raw[last_copied..]);
            Cow::Owned(buf)
        }
        None => Cow::Borrowed(raw),
    }
}

fn html_named_entity_numeric(name: &str) -> Option<&'static str> {
    match name {
        // Keep predefined XML entities unchanged.
        "amp" | "lt" | "gt" | "quot" | "apos" => None,
        "nbsp" => Some("&#x00A0;"),
        "mdash" => Some("&#x2014;"),
        "ndash" => Some("&#x2013;"),
        "hellip" => Some("&#x2026;"),
        "lsquo" => Some("&#x2018;"),
        "rsquo" => Some("&#x2019;"),
        "ldquo" => Some("&#x201C;"),
        "rdquo" => Some("&#x201D;"),
        "laquo" => Some("&#x00AB;"),
        "raquo" => Some("&#x00BB;"),
        "bull" => Some("&#x2022;"),
        "middot" => Some("&#x00B7;"),
        "copy" => Some("&#x00A9;"),
        "reg" => Some("&#x00AE;"),
        "trade" => Some("&#x2122;"),
        "deg" => Some("&#x00B0;"),
        "times" => Some("&#x00D7;"),
        "divide" => Some("&#x00F7;"),
        "plusmn" => Some("&#x00B1;"),
        "sect" => Some("&#x00A7;"),
        "para" => Some("&#x00B6;"),
        "ensp" => Some("&#x2002;"),
        "emsp" => Some("&#x2003;"),
        "thinsp" => Some("&#x2009;"),
        "zwj" => Some("&#x200D;"),
        "zwnj" => Some("&#x200C;"),
        "shy" => Some("&#x00AD;"),
        _ => None,
    }
}

fn parse_xhtml_with_fallback<'a>(
    raw_xhtml: &'a str,
    scratch: &'a mut Option<String>,
) -> Option<roxmltree::Document<'a>> {
    if roxmltree::Document::parse(raw_xhtml).is_ok() {
        return roxmltree::Document::parse(raw_xhtml).ok();
    }
    // Chapters routinely open with `<!DOCTYPE html>` or the XHTML 1.1 public identifier,
    // which the DTD-rejecting parser refuses outright. Drop an entity-free DOCTYPE first:
    // it sits outside the root element, so element steps and text offsets are unchanged.
    // A DTD that declares entities is kept and stays rejected.
    let without_doctype = crate::opf::strip_harmless_xml_doctype(raw_xhtml);
    let normalized = decode_common_html_entities_for_xml(&without_doctype);
    if matches!(without_doctype, Cow::Borrowed(_)) && matches!(normalized, Cow::Borrowed(_)) {
        return None;
    }
    *scratch = Some(normalized.into_owned());
    if let Some(ref s) = *scratch {
        return roxmltree::Document::parse(s).ok();
    }
    None
}

fn find_body_and_prefix<'a, 'input>(
    doc: &'a roxmltree::Document<'input>,
) -> (roxmltree::Node<'a, 'input>, String) {
    let root = doc.root_element();
    let root_name = root.tag_name().name();
    if root_name.eq_ignore_ascii_case("html") {
        let mut elem_idx = 0usize;
        for child in root.children() {
            if child.is_element() {
                elem_idx += 1;
                if child.tag_name().name().eq_ignore_ascii_case("body") {
                    let path = format_step_with_id(elem_idx * 2, child.attribute("id"));
                    return (child, path);
                }
            }
        }
        // Body missing; fall back to first non-head element or root itself.
        let path = format_step_with_id(4, root.attribute("id"));
        return (root, path);
    }
    if root_name.eq_ignore_ascii_case("body") {
        let path = format_step_with_id(4, root.attribute("id"));
        return (root, path);
    }
    (root, "/4/2".to_string())
}

fn is_skipped_text_tag(tag_lower: &str) -> bool {
    SKIP_TEXT_TAGS.contains(&tag_lower)
}

fn is_stripped_subtree_tag(tag_lower: &str) -> bool {
    STRIPPED_SUBTREE_TAGS.contains(&tag_lower)
}

fn extract_element_text_utf16(node: roxmltree::Node<'_, '_>) -> String {
    let mut out = String::new();
    collect_element_text_utf16(node, &mut out);
    out
}

fn collect_element_text_utf16(node: roxmltree::Node<'_, '_>, out: &mut String) {
    for child in node.children() {
        if child.is_text() {
            if let Some(t) = child.text() {
                out.push_str(t);
            }
        } else if child.is_element() {
            let tag = child.tag_name().name().to_ascii_lowercase();
            if is_skipped_text_tag(&tag) || is_stripped_subtree_tag(&tag) {
                continue;
            }
            collect_element_text_utf16(child, out);
        }
    }
}

fn collect_raw_blocks<'a, 'input>(
    node: roxmltree::Node<'a, 'input>,
    cur_path: &str,
    out_blocks: &mut Vec<(roxmltree::Node<'a, 'input>, RawBlockCfiInfo)>,
) {
    let mut elem_idx = 0usize;
    for child in node.children() {
        if !child.is_element() {
            continue;
        }
        elem_idx += 1;
        let tag_lower = child.tag_name().name().to_ascii_lowercase();
        if is_stripped_subtree_tag(&tag_lower) {
            continue;
        }
        let child_path = format!(
            "{cur_path}{}",
            format_step_with_id(elem_idx * 2, child.attribute("id"))
        );
        if BLOCK_TAGS.contains(&tag_lower.as_str()) {
            let id = child
                .attribute("id")
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            out_blocks.push((
                child,
                RawBlockCfiInfo::new(child, child_path.clone(), tag_lower, id),
            ));
        }
        collect_raw_blocks(child, &child_path, out_blocks);
    }
}

fn collect_raw_leaf_div_blocks<'a, 'input>(
    node: roxmltree::Node<'a, 'input>,
    cur_path: &str,
    out_blocks: &mut Vec<(roxmltree::Node<'a, 'input>, RawBlockCfiInfo)>,
) {
    let mut elem_idx = 0usize;
    for child in node.children() {
        if !child.is_element() {
            continue;
        }
        elem_idx += 1;
        let tag_lower = child.tag_name().name().to_ascii_lowercase();
        if is_stripped_subtree_tag(&tag_lower) {
            continue;
        }
        let child_path = format!(
            "{cur_path}{}",
            format_step_with_id(elem_idx * 2, child.attribute("id"))
        );
        if tag_lower == "div" {
            let has_nested_div = child.descendants().any(|d| {
                d != child && d.is_element() && d.tag_name().name().eq_ignore_ascii_case("div")
            });
            if !has_nested_div {
                let id = child
                    .attribute("id")
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                out_blocks.push((
                    child,
                    RawBlockCfiInfo::new(child, child_path.clone(), tag_lower, id),
                ));
                continue;
            }
        }
        collect_raw_leaf_div_blocks(child, &child_path, out_blocks);
    }
}

fn collect_all_raw_blocks<'a, 'input>(
    doc: &'a roxmltree::Document<'input>,
) -> Vec<(roxmltree::Node<'a, 'input>, RawBlockCfiInfo)> {
    let (body, body_path) = find_body_and_prefix(doc);
    let mut blocks = Vec::new();
    let root_tag = body.tag_name().name().to_ascii_lowercase();
    if BLOCK_TAGS.contains(&root_tag.as_str()) {
        let id = body
            .attribute("id")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        blocks.push((
            body,
            RawBlockCfiInfo::new(body, body_path.clone(), root_tag, id),
        ));
    }
    collect_raw_blocks(body, &body_path, &mut blocks);
    if blocks.is_empty() {
        collect_raw_leaf_div_blocks(body, &body_path, &mut blocks);
    }
    blocks
}

/// Extracts ordered raw-XHTML block CFI metadata (standard path from `<html>`, tag, id, UTF-16 text).
/// Returns an empty vector when `raw_xhtml` is not well-formed XML/XHTML.
pub fn extract_raw_block_cfi_infos(raw_xhtml: &str) -> Vec<RawBlockCfiInfo> {
    let mut scratch = None;
    let Some(doc) = parse_xhtml_with_fallback(raw_xhtml, &mut scratch) else {
        return Vec::new();
    };
    collect_all_raw_blocks(&doc)
        .into_iter()
        .map(|(_, info)| info)
        .collect()
}

fn collect_text_slots<'a>(
    node: roxmltree::Node<'a, '_>,
    rel_prefix: &str,
    out: &mut Vec<(String, usize)>,
) {
    let mut elem_idx = 0usize;
    let mut pending_text_u16 = 0usize;
    let mut text_slot_index = 1usize;

    for child in node.children() {
        if child.is_text() {
            if let Some(t) = child.text() {
                pending_text_u16 += t.encode_utf16().count();
            }
        } else if child.is_element() {
            if pending_text_u16 > 0 {
                out.push((format!("{rel_prefix}/{text_slot_index}"), pending_text_u16));
                pending_text_u16 = 0;
            }
            elem_idx += 1;
            text_slot_index = elem_idx * 2 + 1;
            let tag_lower = child.tag_name().name().to_ascii_lowercase();
            if is_skipped_text_tag(&tag_lower) || is_stripped_subtree_tag(&tag_lower) {
                continue;
            }
            let elem_path = format!(
                "{rel_prefix}{}",
                format_step_with_id(elem_idx * 2, child.attribute("id"))
            );
            collect_text_slots(child, &elem_path, out);
        }
    }
    if pending_text_u16 > 0 {
        out.push((format!("{rel_prefix}/{text_slot_index}"), pending_text_u16));
    }
}

/// Formats a standard EPUB CFI 1.1 for `(spine_index, target_block_index, block_utf16_offset)`
/// computed strictly from raw XHTML element steps and UTF-16 code units excluding `<rt>/<rp>`.
pub fn format_standard_cfi_for_block_offset(
    raw_xhtml: &str,
    spine_index: usize,
    spine_idref: &str,
    target_block_index: usize,
    block_utf16_offset: usize,
) -> Option<String> {
    format_standard_cfis_for_block_offsets(
        raw_xhtml,
        spine_index,
        spine_idref,
        &[(target_block_index, block_utf16_offset)],
    )
    .into_iter()
    .next()
    .flatten()
}

/// Batch form of [`format_standard_cfi_for_block_offset`]: parses the raw
/// XHTML and collects blocks once for many `(block_index, utf16_offset)`
/// targets (search hits), instead of re-parsing the chapter per hit.
pub fn format_standard_cfis_for_block_offsets(
    raw_xhtml: &str,
    spine_index: usize,
    spine_idref: &str,
    targets: &[(usize, usize)],
) -> Vec<Option<String>> {
    let mut scratch = None;
    let Some(doc) = parse_xhtml_with_fallback(raw_xhtml, &mut scratch) else {
        return vec![None; targets.len()];
    };
    let raw_blocks = collect_all_raw_blocks(&doc);
    targets
        .iter()
        .map(|&(block_index, offset)| {
            let (_, info) = raw_blocks.get(block_index)?;
            Some(format_cfi_from_block_info(
                spine_index,
                spine_idref,
                info,
                offset,
            ))
        })
        .collect()
}

fn format_cfi_from_block_info(
    spine_index: usize,
    spine_idref: &str,
    block_info: &RawBlockCfiInfo,
    block_utf16_offset: usize,
) -> String {
    let spine_step = (spine_index + 1) * 2;
    let spine_seg = format_step_with_id(spine_step, Some(spine_idref));
    let slots = &block_info.text_slots;
    if slots.is_empty() {
        let needs_v2_tag = spine_idref.trim().is_empty()
            && !contains_unescaped_bracket(&block_info.cfi_path)
            && block_info
                .cfi_path
                .strip_prefix("/4/")
                .is_some_and(|tail| !tail.contains('/'));
        let suffix = if needs_v2_tag { "[;ov=2]" } else { "" };
        return format!("epubcfi(/6{spine_seg}!{}{suffix})", block_info.cfi_path);
    }
    let mut cum_u16 = 0usize;
    let mut chosen_rel = &slots[0].0;
    let mut in_node_u16 = 0usize;
    for (idx, (rel_path, slot_len)) in slots.iter().enumerate() {
        let is_last = idx + 1 == slots.len();
        if block_utf16_offset < cum_u16 + *slot_len
            || (is_last && block_utf16_offset <= cum_u16 + *slot_len)
        {
            chosen_rel = rel_path;
            in_node_u16 = block_utf16_offset.saturating_sub(cum_u16).min(*slot_len);
            break;
        }
        cum_u16 += *slot_len;
        if is_last {
            chosen_rel = rel_path;
            in_node_u16 = *slot_len;
        }
    }
    format!(
        "epubcfi(/6{spine_seg}!{}{chosen_rel}:{in_node_u16})",
        block_info.cfi_path
    )
}

fn step_to_element_child<'a, 'input>(
    parent: roxmltree::Node<'a, 'input>,
    step: &CfiStep,
) -> Option<roxmltree::Node<'a, 'input>> {
    if step.index < 2 || !step.index.is_multiple_of(2) {
        return None;
    }
    let target_ordinal = step.index / 2;
    let mut cur_ordinal = 0usize;
    for child in parent.children() {
        if child.is_element() {
            cur_ordinal += 1;
            if cur_ordinal == target_ordinal {
                if let Some(ref expected_id) = step.id_assertion {
                    if child.attribute("id") == Some(expected_id.as_str()) {
                        return Some(child);
                    }
                    return None;
                }
                return Some(child);
            }
        }
    }
    None
}

fn find_element_by_id<'a, 'input>(
    doc: &'a roxmltree::Document<'input>,
    id: &str,
) -> Option<roxmltree::Node<'a, 'input>> {
    doc.descendants()
        .find(|n| n.is_element() && n.attribute("id") == Some(id))
}

fn walk_steps_from_root<'a, 'input>(
    doc: &'a roxmltree::Document<'input>,
    elem_steps: &[CfiStep],
) -> Option<roxmltree::Node<'a, 'input>> {
    if elem_steps.is_empty() {
        return None;
    }
    let root = doc.root_element();
    let root_name = root.tag_name().name();
    let cur = if root_name.eq_ignore_ascii_case("html") {
        let first = &elem_steps[0];
        if let Some(child) = step_to_element_child(root, first) {
            child
        } else {
            let id = first.id_assertion.as_deref()?;
            find_element_by_id(doc, id)?
        }
    } else if root_name.eq_ignore_ascii_case("body") {
        // Synthetic chapter snippet wrapped at `<body>` has virtual `/4` root step.
        let first = &elem_steps[0];
        if let Some(ref expected_id) = first.id_assertion {
            if root.attribute("id") != Some(expected_id.as_str()) {
                return find_element_by_id(doc, expected_id);
            }
        } else if first.index != 4 {
            return None;
        }
        root
    } else {
        // Single-element fragment treated as `/4/2`
        if elem_steps.len() < 2 {
            return None;
        }
        let second = &elem_steps[1];
        if let Some(ref id) = second.id_assertion {
            if root.attribute("id") != Some(id.as_str()) {
                return find_element_by_id(doc, id);
            }
        }
        return walk_remaining_steps(doc, root, &elem_steps[2..]);
    };

    walk_remaining_steps(doc, cur, &elem_steps[1..])
}

fn walk_remaining_steps<'a, 'input>(
    doc: &'a roxmltree::Document<'input>,
    mut cur: roxmltree::Node<'a, 'input>,
    remaining: &[CfiStep],
) -> Option<roxmltree::Node<'a, 'input>> {
    for step in remaining {
        if let Some(next) = step_to_element_child(cur, step) {
            cur = next;
        } else {
            let id = step.id_assertion.as_deref()?;
            cur = find_element_by_id(doc, id)?;
        }
    }
    Some(cur)
}

fn slot_utf16_offset_within_ancestor(
    ancestor: roxmltree::Node<'_, '_>,
    target_elem: roxmltree::Node<'_, '_>,
    text_slot_step: Option<usize>,
    in_slot_u16: usize,
) -> usize {
    struct State {
        total_u16: usize,
        resolved: Option<usize>,
    }

    fn walk(
        node: roxmltree::Node<'_, '_>,
        target_elem: roxmltree::Node<'_, '_>,
        text_slot_step: Option<usize>,
        in_slot_u16: usize,
        state: &mut State,
    ) {
        if state.resolved.is_some() {
            return;
        }
        if node == target_elem && text_slot_step.is_none() {
            state.resolved = Some(state.total_u16);
            return;
        }

        let is_target = node == target_elem;
        let target_slot = if is_target { text_slot_step } else { None };
        let mut current_slot = 1usize;
        let mut in_text_run = false;

        for child in node.children() {
            if state.resolved.is_some() {
                return;
            }
            if child.is_text() {
                in_text_run = true;
                let text = child.text().unwrap_or("");
                let u16_len = text.encode_utf16().count();
                if target_slot == Some(current_slot) {
                    let cur_slot_end = state.total_u16 + u16_len;
                    // Advance within coalesced text nodes until offset falls in this node.
                    let rem = in_slot_u16;
                    if rem <= u16_len {
                        state.resolved = Some(state.total_u16 + rem);
                        return;
                    }
                    state.total_u16 = cur_slot_end;
                    // Subtract handled u16 from remaining by adjusting: handled cleanly via direct sum below.
                } else {
                    state.total_u16 += u16_len;
                }
            } else if child.is_element() {
                if target_slot == Some(current_slot) {
                    // Text assertion/offset was at or after the end of this slot.
                    state.resolved = Some(state.total_u16);
                    return;
                }
                let _ = in_text_run;
                in_text_run = false;
                current_slot += 2;
                let tag = child.tag_name().name().to_ascii_lowercase();
                if is_skipped_text_tag(&tag) || is_stripped_subtree_tag(&tag) {
                    if child == target_elem {
                        state.resolved = Some(state.total_u16);
                        return;
                    }
                    continue;
                }
                walk(child, target_elem, text_slot_step, in_slot_u16, state);
            }
        }
        if target_slot == Some(current_slot) {
            state.resolved = Some(state.total_u16);
        }
    }

    if let Some(slot_step) = text_slot_step {
        // Precise two-step: find start UTF-16 offset of `slot_step` within `target_elem`, and sum UTF-16 before `target_elem`.
        let pre_target = {
            let mut s = State {
                total_u16: 0,
                resolved: None,
            };
            walk(ancestor, target_elem, None, 0, &mut s);
            s.resolved.unwrap_or(s.total_u16)
        };
        let slot_len_before =
            compute_slot_start_and_clamped_offset(target_elem, slot_step, in_slot_u16);
        return pre_target + slot_len_before;
    }

    let mut state = State {
        total_u16: 0,
        resolved: None,
    };
    walk(ancestor, target_elem, None, 0, &mut state);
    state.resolved.unwrap_or(state.total_u16)
}

fn compute_slot_start_and_clamped_offset(
    target_elem: roxmltree::Node<'_, '_>,
    target_slot_step: usize,
    in_slot_u16: usize,
) -> usize {
    let mut prefix_u16 = 0usize;
    let mut slot_u16 = 0usize;
    let mut current_slot = 1usize;

    for child in target_elem.children() {
        if child.is_text() {
            let len = child.text().unwrap_or("").encode_utf16().count();
            if current_slot < target_slot_step {
                prefix_u16 += len;
            } else if current_slot == target_slot_step {
                slot_u16 += len;
            }
        } else if child.is_element() {
            current_slot += 2;
            if current_slot <= target_slot_step {
                let tag = child.tag_name().name().to_ascii_lowercase();
                if !is_skipped_text_tag(&tag) && !is_stripped_subtree_tag(&tag) {
                    prefix_u16 += extract_element_text_utf16(child).encode_utf16().count();
                }
            }
        }
    }
    prefix_u16 + in_slot_u16.min(slot_u16)
}

fn refine_offset_with_text_assertion(
    block_text: &str,
    hint_u16: usize,
    assertion: Option<&CfiTextAssertion>,
) -> usize {
    let Some(ass) = assertion else {
        return hint_u16;
    };
    let split_byte = utf16_offset_to_byte_index(block_text, hint_u16);
    let prefix = &block_text[..split_byte];
    let suffix = &block_text[split_byte..];
    let before_ok = ass.before.as_deref().is_none_or(|b| prefix.ends_with(b));
    let after_ok = ass.after.as_deref().is_none_or(|a| suffix.starts_with(a));
    if before_ok && after_ok {
        return hint_u16;
    }

    if let (Some(b), Some(a)) = (ass.before.as_deref(), ass.after.as_deref()) {
        let combined = format!("{b}{a}");
        if let Some(pos) = block_text.find(&combined) {
            return block_text[..pos + b.len()].encode_utf16().count();
        }
    }
    if let Some(a) = ass.after.as_deref() {
        if let Some(pos) = block_text.find(a) {
            return block_text[..pos].encode_utf16().count();
        }
    }
    if let Some(b) = ass.before.as_deref() {
        if let Some(pos) = block_text.find(b) {
            return block_text[..pos + b.len()].encode_utf16().count();
        }
    }
    hint_u16
}

fn find_rendered_block_by_cfi_path(sanitized_html: &str, cfi_path: &str) -> Option<usize> {
    let escaped_needle = format!("data-ov-cfi-path=\"{}\"", escape_attr_basic(cfi_path));
    if let Some(pos) = sanitized_html.find(&escaped_needle) {
        if let Some(blk) = extract_block_attr_near_tag(sanitized_html, pos) {
            return Some(blk);
        }
    }
    None
}

fn find_rendered_block_by_id(sanitized_html: &str, id: &str) -> Option<usize> {
    let needle = format!("id=\"{}\"", escape_attr_basic(id));
    let pos = sanitized_html.find(&needle)?;
    if let Some(blk) = extract_block_attr_near_tag(sanitized_html, pos) {
        return Some(blk);
    }
    // Look backward for nearest enclosing `data-ov-block` opening tag.
    let prefix = &sanitized_html[..pos];
    let attr_pos = prefix.rfind("data-ov-block=\"")?;
    extract_block_attr_near_tag(sanitized_html, attr_pos)
}

fn extract_block_attr_near_tag(html: &str, attr_pos: usize) -> Option<usize> {
    let tag_start = html[..attr_pos].rfind('<')?;
    let tag_end = html[attr_pos..].find('>')? + attr_pos;
    let tag = &html[tag_start..=tag_end];
    let needle = "data-ov-block=\"";
    let rel = tag.find(needle)? + needle.len();
    let end = tag[rel..].find('"')?;
    tag[rel..rel + end].parse::<usize>().ok()
}

fn escape_attr_basic(val: &str) -> String {
    val.replace('&', "&amp;").replace('"', "&quot;")
}

/// Resolves a parsed standard EPUB CFI against `raw_xhtml` (true publisher DOM) and maps it to the
/// rendered `data-ov-block` index + UTF-16 offset in `sanitized_html`. Returns `None` if invalid,
/// out-of-bounds, or unlocatable (never silently falls back to `(0, 0)`).
pub fn resolve_standard_cfi_in_chapter(
    raw_xhtml: &str,
    sanitized_html: &str,
    steps: &[CfiStep],
    char_offset: Option<usize>,
    text_assertion: Option<&CfiTextAssertion>,
    fragment: Option<&str>,
) -> Option<ResolvedChapterTarget> {
    let mut scratch = None;
    let Some(doc) = parse_xhtml_with_fallback(raw_xhtml, &mut scratch) else {
        // Non-XML fallback: only succeed if we have an explicit matching element `id` or text assertion.
        if let Some(frag) = fragment {
            if let Some(blk) = find_rendered_block_by_id(sanitized_html, frag) {
                return Some(ResolvedChapterTarget {
                    block_index: blk,
                    char_offset,
                    // Block + char offset is the unified landing口径; the
                    // element id must not be re-applied by the shell (an
                    // inline/section id would shift the landing).
                    fragment: None,
                });
            }
        }
        return None;
    };

    let (elem_steps, text_slot_step) = match steps.last() {
        Some(last) if last.index % 2 == 1 => (&steps[..steps.len() - 1], Some(last.index)),
        _ => (steps, None),
    };

    let target_elem = walk_steps_from_root(&doc, elem_steps)
        .or_else(|| fragment.and_then(|id| find_element_by_id(&doc, id)))?;

    let raw_blocks = collect_all_raw_blocks(&doc);
    let raw_match = raw_blocks
        .iter()
        .enumerate()
        .find(|(_, (node, _))| *node == target_elem)
        .or_else(|| {
            // Walk ancestors up to enclosing block
            let mut cur = target_elem.parent();
            while let Some(anc) = cur {
                if let Some(found) = raw_blocks.iter().enumerate().find(|(_, (n, _))| *n == anc) {
                    return Some(found);
                }
                cur = anc.parent();
            }
            None
        })
        .or_else(|| {
            // Container such as `<section>` wrapping blocks: pick first descendant block.
            raw_blocks
                .iter()
                .enumerate()
                .find(|(_, (node, _))| node.ancestors().any(|a| a == target_elem))
        });

    let Some((_, (raw_block_node, raw_info))) = raw_match else {
        // `<body/>` itself (empty or blockless): map block 0 if sanitized has content and fragment resolved.
        if let Some(frag) = fragment {
            if let Some(blk) = find_rendered_block_by_id(sanitized_html, frag) {
                return Some(ResolvedChapterTarget {
                    block_index: blk,
                    char_offset,
                    // Block + char offset is the unified landing口径; the
                    // element id must not be re-applied by the shell (an
                    // inline/section id would shift the landing).
                    fragment: None,
                });
            }
        }
        return None;
    };

    let computed_u16 = if *raw_block_node == target_elem
        || raw_block_node.descendants().any(|d| d == target_elem)
    {
        let base_u16 = slot_utf16_offset_within_ancestor(
            *raw_block_node,
            target_elem,
            text_slot_step,
            char_offset.unwrap_or(0),
        );
        refine_offset_with_text_assertion(&raw_info.text_utf16, base_u16, text_assertion)
    } else {
        0
    };

    // Map raw block -> rendered `data-ov-block` index cleanly via path -> id -> text fallback.
    let rendered_block_idx = find_rendered_block_by_cfi_path(sanitized_html, &raw_info.cfi_path)
        .or_else(|| {
            raw_info
                .id
                .as_deref()
                .and_then(|id| find_rendered_block_by_id(sanitized_html, id))
        })
        .or_else(|| {
            let trimmed = raw_info.text_utf16.trim();
            if trimmed.is_empty() {
                return None;
            }
            let rendered_blocks = extract_raw_block_texts(sanitized_html);
            rendered_blocks
                .into_iter()
                .find(|(_, t)| t.trim() == trimmed || (!trimmed.is_empty() && t.contains(trimmed)))
                .map(|(idx, _)| idx)
        })?;

    // Only emit `char_offset` if a text step or positive offset exists.
    let out_offset = if text_slot_step.is_some() || computed_u16 > 0 {
        Some(computed_u16)
    } else {
        None
    };

    let _ = fragment;
    Some(ResolvedChapterTarget {
        block_index: rendered_block_idx,
        char_offset: out_offset,
        // Unified landing口径: block index + UTF-16 char offset inside the
        // block. `fragment` stays `None` so the shell never re-lands on the
        // id element and then applies the block offset inside it.
        fragment: None,
    })
}

/// Checks if a legacy v1 `(block_index, char_offset)` exists inside `sanitized_html`.
pub fn legacy_block_exists_in_chapter(sanitized_html: &str, block_index: usize) -> bool {
    let needle = format!("data-ov-block=\"{block_index}\"");
    if sanitized_html.contains(&needle) {
        return true;
    }
    if block_index == 0 && !sanitized_html.contains("data-ov-block=\"") {
        let plain = strip_html_to_raw_utf16_text(sanitized_html);
        return !plain.trim().is_empty();
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sanitize::sanitize_chapter_html;

    #[test]
    fn parses_legacy_and_offset_cfi_v2() {
        let legacy = format_epub_cfi(2, 14);
        assert_eq!(legacy, "epubcfi(/6/6!/4/14[;ov=1])");
        assert_eq!(parse_epub_cfi_full(&legacy), Some((2, 14, None)));
        assert_eq!(
            parse_epub_cfi_v2(&legacy),
            Some(CfiKind::Legacy {
                spine_index: 2,
                block_index: 14,
                char_offset: None,
            })
        );

        let v2 = format_epub_cfi_offset(2, 14, Some(37));
        assert_eq!(v2, "epubcfi(/6/6!/4/14:37[;ov=1])");
        // Unmarked legacy written by older builds still parses as legacy.
        assert_eq!(
            parse_epub_cfi_full("epubcfi(/6/6!/4/14:37)"),
            Some((2, 14, Some(37)))
        );
        assert_eq!(parse_epub_cfi_full(&v2), Some((2, 14, Some(37))));
        assert_eq!(parse_epub_cfi(&v2), Some((2, 14)));
    }

    #[test]
    fn parses_standard_cfi_with_escaping_id_text_assertion_and_range() {
        let cfi = "epubcfi(/6/6[ch^;3]!/4/10[sec^,2]/1:15[前文^,,后文])";
        let parsed = parse_epub_cfi_v2(cfi).expect("valid standard CFI");
        match parsed {
            CfiKind::Standard {
                spine_index,
                spine_idref,
                steps,
                char_offset,
                text_assertion,
                fragment,
            } => {
                assert_eq!(spine_index, 2);
                assert_eq!(spine_idref.as_deref(), Some("ch;3"));
                assert_eq!(steps.len(), 3);
                assert_eq!(steps[0].index, 4);
                assert_eq!(steps[1].index, 10);
                assert_eq!(steps[1].id_assertion.as_deref(), Some("sec,2"));
                assert_eq!(steps[2].index, 1);
                assert_eq!(char_offset, Some(15));
                assert_eq!(
                    text_assertion,
                    Some(CfiTextAssertion {
                        before: Some("前文,".to_string()),
                        after: Some("后文".to_string()),
                    })
                );
                assert_eq!(fragment.as_deref(), Some("sec,2"));
            }
            _ => panic!("expected Standard variant"),
        }

        let range = parse_epub_cfi_v2("epubcfi(/6/4[c2]!/4/8,/1:4,/1:20)").unwrap();
        match range {
            CfiKind::Standard {
                spine_index,
                char_offset,
                ..
            } => {
                assert_eq!(spine_index, 1);
                assert_eq!(char_offset, Some(4));
            }
            _ => panic!("expected Standard variant for range"),
        }

        // Invalid syntax / out-of-range offsets must be rejected
        assert!(parse_epub_cfi_v2("not-a-cfi").is_none());
        assert!(parse_epub_cfi_v2("epubcfi(/6/3!/4/2)").is_none()); // odd spine step
        assert!(parse_epub_cfi_v2("epubcfi(/6/2!/4/2[x]:10)").is_none()); // offset on even element step
                                                                          // Legacy block 0 parses cleanly as Legacy, while 0 steps inside standard paths reject
        assert_eq!(
            parse_epub_cfi_v2("epubcfi(/6/2!/4/0)"),
            Some(CfiKind::Legacy {
                spine_index: 0,
                block_index: 0,
                char_offset: None,
            })
        );
        assert!(parse_epub_cfi_v2("epubcfi(/6/2!/4/0/1)").is_none()); // 0 step in standard path
        assert!(parse_epub_cfi_v2("epubcfi(/6/2!/0/2)").is_none()); // 0 step in standard path
    }

    #[test]
    fn round_trips_standard_cfi_across_utf16_ruby_emoji_and_script_siblings() {
        let raw = r#"<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>Vector</title></head>
<body>
  <script>alert("stripped")</script>
  <p id="p0">Alpha</p>
  <p id="p1">Hello <ruby>日本語<rt>にほんご</rt><rp>(</rp></ruby>🙂world</p>
</body>
</html>"#;
        let sanitized = sanitize_chapter_html(raw, "OEBPS/ch1.xhtml");
        // UTF-16 inside p1 (excluding <rt>/<rp>):
        // "Hello " = 6, "日本語" = 3 (total 9), "🙂" = 2 (total 11), "world" = 5 (total 16)
        // Offset 9 = start of "🙂" -> inside `<p id="p1">`'s 3rd text slot (/3:0)
        // Offset 11 = start of "world" -> (/3:2)
        let cfi_smile =
            format_standard_cfi_for_block_offset(raw, 0, "ch1", 1, 9).expect("format smile");
        assert_eq!(cfi_smile, "epubcfi(/6/2[ch1]!/4/6[p1]/3:0)");

        let cfi_world =
            format_standard_cfi_for_block_offset(raw, 0, "ch1", 1, 11).expect("format world");
        assert_eq!(cfi_world, "epubcfi(/6/2[ch1]!/4/6[p1]/3:2)");

        let CfiKind::Standard {
            steps,
            char_offset,
            text_assertion,
            fragment,
            ..
        } = parse_epub_cfi_v2(&cfi_world).unwrap()
        else {
            panic!("expected standard");
        };
        let resolved = resolve_standard_cfi_in_chapter(
            raw,
            &sanitized,
            &steps,
            char_offset,
            text_assertion.as_ref(),
            fragment.as_deref(),
        )
        .expect("resolve standard");
        assert_eq!(resolved.block_index, 1);
        assert_eq!(resolved.char_offset, Some(11));
        // Block+offset is authoritative; fragment must not be re-applied.
        assert_eq!(resolved.fragment, None);
    }

    #[test]
    fn survives_sanitization_block_drift_via_id_and_text_fallback() {
        let raw = r#"<?xml version="1.0"?>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>t</title></head>
<body>
  <p>First</p>
  <p id="target-p">Second paragraph with 中文 and text</p>
</body></html>"#;
        let cfi = format_standard_cfi_for_block_offset(raw, 0, "ch0", 1, 10).unwrap();
        let CfiKind::Standard {
            steps,
            char_offset,
            text_assertion,
            fragment,
            ..
        } = parse_epub_cfi_v2(&cfi).unwrap()
        else {
            panic!();
        };

        // Simulate shifted rendered block indices (now block 7!) with stale path attribute removed.
        let drifted_sanitized = r#"<p data-ov-block="5">Prepended</p><p data-ov-block="7" id="target-p">Second paragraph with 中文 and text</p>"#;
        let resolved = resolve_standard_cfi_in_chapter(
            raw,
            drifted_sanitized,
            &steps,
            char_offset,
            text_assertion.as_ref(),
            fragment.as_deref(),
        )
        .expect("resolved via id fallback");
        assert_eq!(resolved.block_index, 7);
        assert_eq!(resolved.char_offset, Some(10));
    }

    #[test]
    fn chapters_with_an_entity_free_doctype_keep_standard_cfi() {
        // `&nbsp;` also exercises the named-entity fallback together with the DOCTYPE.
        let body = r#"<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>t</title></head>
<body>
  <h1>Heading</h1>
  <p id="p1">Hello&nbsp;<em>brave</em> world</p>
</body></html>"#;
        let plain = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n{body}");
        let expected_infos = extract_raw_block_cfi_infos(&plain);
        assert_eq!(expected_infos.len(), 2);
        let expected_cfi =
            format_standard_cfi_for_block_offset(&plain, 1, "ch2", 1, 8).expect("plain chapter");
        assert_eq!(expected_cfi, "epubcfi(/6/4[ch2]!/4/4[p1]/2/1:2)");

        for doctype in [
            "<!DOCTYPE html>",
            "<!DOCTYPE html PUBLIC \"-//W3C//DTD XHTML 1.1//EN\" \"http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd\">",
        ] {
            let raw = format!("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n{doctype}\n{body}");
            assert_eq!(
                extract_raw_block_cfi_infos(&raw),
                expected_infos,
                "{doctype}"
            );
            let cfi = format_standard_cfi_for_block_offset(&raw, 1, "ch2", 1, 8)
                .unwrap_or_else(|| panic!("{doctype}: must format a standard CFI"));
            assert_eq!(cfi, expected_cfi, "{doctype}");

            // The shell writes standard CFIs only when the sanitizer annotates the blocks.
            let sanitized = sanitize_chapter_html(&raw, "OEBPS/ch2.xhtml");
            assert!(
                sanitized.contains("data-ov-cfi-path=\"/4/4[p1]\""),
                "{doctype}: {sanitized}"
            );
            let CfiKind::Standard {
                steps,
                char_offset,
                text_assertion,
                fragment,
                ..
            } = parse_epub_cfi_v2(&cfi).unwrap()
            else {
                panic!("{doctype}: standard");
            };
            let resolved = resolve_standard_cfi_in_chapter(
                &raw,
                &sanitized,
                &steps,
                char_offset,
                text_assertion.as_ref(),
                fragment.as_deref(),
            )
            .unwrap_or_else(|| panic!("{doctype}: resolve"));
            assert_eq!(resolved.block_index, 1, "{doctype}");
            assert_eq!(resolved.char_offset, Some(8), "{doctype}");
        }

        // A DTD that declares entities is never stripped, so the chapter stays unparsed
        // here and callers keep their existing fallback.
        let hostile = format!(
            "<?xml version=\"1.0\"?>\n<!DOCTYPE html [<!ENTITY xxe SYSTEM \"file:///etc/passwd\">]>\n{body}"
        );
        assert!(extract_raw_block_cfi_infos(&hostile).is_empty());
        assert!(format_standard_cfi_for_block_offset(&hostile, 1, "ch2", 1, 8).is_none());
    }

    #[test]
    fn shared_cfi_vectors_land_on_the_same_character() {
        // Same fixture the TypeScript suite asserts against
        // (apps/desktop/src/__tests__/epubCfi.test.ts).
        let raw_fixture = include_str!("../tests/fixtures/cfi_vectors.json");
        let vectors: serde_json::Value = serde_json::from_str(raw_fixture).unwrap();
        for v in vectors.as_array().unwrap() {
            let name = v["name"].as_str().unwrap();
            let raw = v["raw"].as_str().unwrap();
            let spine = v["spine_index"].as_u64().unwrap() as usize;
            let idref = v["spine_idref"].as_str().unwrap();
            let block = v["block_index"].as_u64().unwrap() as usize;
            let offset = v["char_offset"].as_u64().unwrap() as usize;
            let cfi = format_standard_cfi_for_block_offset(raw, spine, idref, block, offset)
                .unwrap_or_else(|| panic!("{name}: format"));
            assert_eq!(cfi, v["cfi"].as_str().unwrap(), "{name}");
            // Sanitizer must annotate the Rust-counted slots the shell uses.
            let sanitized = sanitize_chapter_html(raw, "OEBPS/ch1.xhtml");
            let fixture_sanitized = v["sanitized"].as_str().unwrap();
            if let Some(slots) = fixture_sanitized
                .split("data-ov-cfi-slots=\"")
                .nth(1)
                .and_then(|rest| rest.split('"').next())
                .filter(|slots| !slots.is_empty())
            {
                assert!(
                    sanitized.contains(&format!("data-ov-cfi-slots=\"{slots}\"")),
                    "{name}: sanitized slots missing in {sanitized}"
                );
            }
            let CfiKind::Standard {
                steps,
                char_offset,
                text_assertion,
                fragment,
                ..
            } = parse_epub_cfi_v2(&cfi).unwrap()
            else {
                panic!("{name}: standard");
            };
            let resolved = resolve_standard_cfi_in_chapter(
                raw,
                &sanitized,
                &steps,
                char_offset,
                text_assertion.as_ref(),
                fragment.as_deref(),
            )
            .unwrap_or_else(|| panic!("{name}: resolve"));
            assert_eq!(resolved.block_index, block, "{name}");
            assert_eq!(resolved.char_offset, Some(offset), "{name}");
            assert_eq!(resolved.fragment, None, "{name}");
            let infos = extract_raw_block_cfi_infos(raw);
            let text = &infos[block].text_utf16;
            let byte = utf16_offset_to_byte_index(text, offset);
            assert_eq!(
                text[byte..]
                    .chars()
                    .next()
                    .map(|c| c.to_string())
                    .as_deref(),
                Some(v["landing"].as_str().unwrap()),
                "{name}"
            );
        }
    }
}
