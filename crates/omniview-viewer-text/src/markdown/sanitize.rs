//! Whitelist sanitizing for Markdown documents that contain raw HTML, and for formulas.
//!
//! Raw HTML tags often span several Markdown blocks (`<details>` … Markdown … `</details>`), so
//! the whole rendered document is sanitized once, after rendering, instead of fragment by
//! fragment. Documents without raw HTML never get here: their output is safe by construction,
//! except formulas, whose MathML is sanitized one by one (each formula is a complete fragment).

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

use ammonia::{Builder, UrlRelative};

use super::{is_remote_image_url, is_safe_url, local_image_src, BLOCKED_HREF, LOCAL_IMAGE_SCHEME};

/// Prefix for ids and anchor names written by the document author, so they can never collide
/// with the renderer's own `ov-md-*` ids or with ids of the surrounding application.
pub(super) const AUTHOR_ID_PREFIX: &str = "ov-md-user-";

/// Attribute that carries a remote image URL until the reader opts in to loading it.
pub(super) const REMOTE_SRC_ATTR: &str = "data-md-remote-src";

const TAGS: &[&str] = &[
    // Document structure written by the renderer and common in READMEs.
    "a",
    "abbr",
    "aside",
    "b",
    "blockquote",
    "br",
    "caption",
    "code",
    "dd",
    "del",
    "details",
    "div",
    "dl",
    "dt",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "img",
    "input",
    "ins",
    "kbd",
    "li",
    "mark",
    "ol",
    "p",
    "picture",
    "pre",
    "q",
    "s",
    "samp",
    "section",
    "small",
    "span",
    "strike",
    "strong",
    "sub",
    "summary",
    "sup",
    "table",
    "tbody",
    "td",
    "tfoot",
    "th",
    "thead",
    "tr",
    "u",
    "ul",
    "var",
    "wbr",
];

/// MathML Core elements written by the formula converter (`annotation-xml`, which can carry
/// HTML, is deliberately missing).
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

/// Presentation attributes of MathML Core elements (none of them takes a URL or script).
const MATHML_ATTRIBUTES: &[&str] = &[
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

/// Inline style properties the formula converter writes (table alignment, rules, spacing,
/// colors, sizes).
const MATH_STYLE_PROPERTIES: &[&str] = &[
    "color",
    "font-size",
    "font-variant-caps",
    "margin-left",
    "padding",
    "padding-left",
    "padding-right",
    "padding-top",
    "padding-bottom",
    "width",
    "text-align",
    "justify-items",
    "border-left",
    "border-right",
    "border-top",
    "border-bottom",
];

/// Attributes the renderer writes on any element (`data-*` hooks used by the reader UI).
const GENERIC_ATTRIBUTES: &[&str] = &[
    "id",
    "class",
    "title",
    "lang",
    "dir",
    // Filtered per element: table alignment, formula layout; dropped everywhere else.
    "style",
    "data-source-line",
    "data-md-slug",
    "data-md-alert",
    "data-md-alert-title",
    "data-md-fnref",
    "data-md-fn-backref",
    "data-md-tex",
    "data-md-math-error",
    "data-testid",
];

const TAG_ATTRIBUTES: &[(&str, &[&str])] = &[
    ("a", &["href", "name"]),
    (
        "img",
        &["src", "alt", "width", "height", "align", REMOTE_SRC_ATTR],
    ),
    ("input", &["type", "checked", "disabled"]),
    ("details", &["open"]),
    ("ol", &["start"]),
    ("div", &["align", "role"]),
    ("p", &["align"]),
    ("h1", &["align"]),
    ("h2", &["align"]),
    ("h3", &["align"]),
    ("h4", &["align"]),
    ("h5", &["align"]),
    ("h6", &["align"]),
    ("table", &["align"]),
    ("tr", &["align"]),
    ("td", &["align", "colspan", "rowspan", "width"]),
    ("th", &["align", "colspan", "rowspan", "width"]),
];

/// Classes the renderer itself writes; author classes could reach application styles
/// (e.g. fixed overlays), so nothing else survives.
const RENDERER_CLASSES: &[&str] = &[
    "ov-md-table-wrap",
    "ov-md-alert",
    "ov-md-alert-note",
    "ov-md-alert-tip",
    "ov-md-alert-important",
    "ov-md-alert-warning",
    "ov-md-alert-caution",
    "ov-md-alert-title",
    "ov-md-frontmatter",
    "ov-md-fm-item",
    "ov-md-fm-key",
    "ov-md-fm-val",
    "ov-md-fnref",
    "ov-md-fn-backref",
    "ov-md-footnotes",
    "ov-md-math",
    "ov-md-math-display",
    "ov-md-math-numbered",
    "ov-md-math-defs",
];

/// Sanitizes author raw HTML, then defers remote image loading. Author ids are
/// always re-prefixed: an author-written `ov-md-h-0` must not impersonate a
/// renderer heading/footnote/math id.
pub(super) fn sanitize_document(html: &str) -> String {
    let clean = builder(true).clean(html).to_string();
    defer_remote_image_sources(&clean)
}

/// Sanitizes a whole rendered document (fallback when raw-HTML regions cannot
/// be trusted): renderer ids are re-prefixed along with author ids, and
/// fragment hrefs are rewritten to match so footnote/math links still resolve.
pub(super) fn sanitize_whole_document(html: &str) -> String {
    sanitize_document(html).replace("href=\"#ov-md-", "href=\"#ov-md-user-ov-md-")
}

/// Sanitizes one complete renderer fragment (a formula's MathML), whose ids and
/// fragment hrefs are renderer-generated and must stay paired.
pub(super) fn sanitize_fragment(html: &str) -> String {
    builder(false).clean(html).to_string()
}

/// Delimiters of raw-HTML regions in the rendered output. Private-use characters only reach the
/// output when the document itself contains them; any extra or missing marker is detected and
/// the whole document is sanitized instead.
const MARKER_OPEN: char = '\u{E000}';
const MARKER_CLOSE: char = '\u{E001}';

/// Marker written before (`start`) or after a raw-HTML region with index `index`. It ends with a
/// newline, as block output does, so the HTML writer adds no extra one after it.
pub(super) fn region_marker(start: bool, index: usize) -> String {
    let kind = if start { 'S' } else { 'E' };
    format!("{MARKER_OPEN}{kind}{index}{MARKER_CLOSE}\n")
}

/// Sanitizes only the `count` marked raw-HTML regions of `html` (each a run of complete
/// top-level blocks); everything outside them is renderer output, safe by construction. Falls
/// back to sanitizing the whole document when the markers are not exactly the expected ones.
pub(super) fn sanitize_regions(html: &str, count: usize) -> String {
    match split_regions(html, count) {
        Some(parts) => {
            let mut out = String::with_capacity(html.len());
            for (index, part) in parts.into_iter().enumerate() {
                if index % 2 == 0 {
                    out.push_str(part);
                } else {
                    out.push_str(&sanitize_document(part));
                }
            }
            out
        }
        // Marker forgery fallback: author rules apply to the whole document.
        None => sanitize_whole_document(&strip_markers(html)),
    }
}

/// `html` cut at the markers: outside, region 0, outside, region 1, …, outside. `None` unless
/// the markers are exactly `S0 E0 S1 E1 …` for `count` regions.
fn split_regions(html: &str, count: usize) -> Option<Vec<&str>> {
    let mut parts = Vec::with_capacity(count * 2 + 1);
    let mut cursor = 0usize;
    let mut expected = 0usize;
    for (pos, _) in html.match_indices(MARKER_OPEN) {
        let (start, index) = (expected.is_multiple_of(2), expected / 2);
        let marker = region_marker(start, index);
        if index >= count || pos < cursor || !html[pos..].starts_with(&marker) {
            return None;
        }
        parts.push(&html[cursor..pos]);
        cursor = pos + marker.len();
        expected += 1;
    }
    if expected != count * 2 {
        return None;
    }
    parts.push(&html[cursor..]);
    Some(parts)
}

/// Removes every well-formed region marker.
fn strip_markers(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(pos) = rest.find(MARKER_OPEN) {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + MARKER_OPEN.len_utf8()..];
        let body_len = after.find(MARKER_CLOSE).filter(|&end| {
            let body = &after[..end];
            body.len() >= 2
                && matches!(body.as_bytes()[0], b'S' | b'E')
                && body[1..].bytes().all(|b| b.is_ascii_digit())
        });
        match body_len {
            Some(end) => {
                let after_marker = &after[end + MARKER_CLOSE.len_utf8()..];
                rest = after_marker.strip_prefix('\n').unwrap_or(after_marker);
            }
            None => {
                out.push(MARKER_OPEN);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// Net number of raw HTML elements `raw` leaves open (void and self-closed tags, comments and
/// declarations count as nothing), added to `depth`. Errs on the open side, which only makes a
/// region larger.
pub(super) fn track_raw_depth(raw: &str, mut depth: usize) -> usize {
    const VOID: &[&str] = &[
        "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source",
        "track", "wbr",
    ];
    let mut rest = raw;
    while let Some(pos) = rest.find('<') {
        rest = &rest[pos + 1..];
        if let Some(after) = rest.strip_prefix("!--") {
            rest = after.find("-->").map_or("", |end| &after[end + 3..]);
            continue;
        }
        if rest.starts_with('!') || rest.starts_with('?') {
            rest = rest.find('>').map_or("", |end| &rest[end + 1..]);
            continue;
        }
        let (closing, tag) = match rest.strip_prefix('/') {
            Some(tag) => (true, tag),
            None => (false, rest),
        };
        let name_len = tag
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-')
            .count();
        if name_len == 0 || !tag.as_bytes()[0].is_ascii_alphabetic() {
            continue;
        }
        let name = tag[..name_len].to_ascii_lowercase();
        let end = tag_end(tag);
        let self_closed = end.is_some_and(|end| tag[..end].ends_with('/'));
        if VOID.contains(&name.as_str()) || self_closed {
            // No change.
        } else if closing {
            depth = depth.saturating_sub(1);
        } else {
            depth += 1;
        }
        rest = end.map_or("", |end| &tag[end + 1..]);
    }
    depth
}

/// Offset of the `>` closing a tag, skipping quoted attribute values.
fn tag_end(tag: &str) -> Option<usize> {
    let mut quote: Option<u8> = None;
    for (i, b) in tag.bytes().enumerate() {
        match (quote, b) {
            (Some(q), _) if b == q => quote = None,
            (Some(_), _) => {}
            (None, b'"' | b'\'') => quote = Some(b),
            (None, b'>') => return Some(i),
            _ => {}
        }
    }
    None
}

fn builder(author: bool) -> &'static Builder<'static> {
    static AUTHOR_BUILDER: OnceLock<Builder<'static>> = OnceLock::new();
    static RENDERER_BUILDER: OnceLock<Builder<'static>> = OnceLock::new();
    let cell = if author {
        &AUTHOR_BUILDER
    } else {
        &RENDERER_BUILDER
    };
    cell.get_or_init(|| {
        let mut tag_attributes = TAG_ATTRIBUTES
            .iter()
            .map(|&(tag, attrs)| (tag, attrs.iter().copied().collect::<HashSet<_>>()))
            .collect::<HashMap<_, _>>();
        for &tag in MATHML_TAGS {
            tag_attributes.insert(tag, MATHML_ATTRIBUTES.iter().copied().collect());
        }
        let mut builder = Builder::empty();
        builder
            .tags(TAGS.iter().chain(MATHML_TAGS).copied().collect())
            .generic_attributes(GENERIC_ATTRIBUTES.iter().copied().collect())
            .tag_attributes(tag_attributes)
            .url_schemes(
                ["http", "https", "mailto", LOCAL_IMAGE_SCHEME]
                    .into_iter()
                    .collect(),
            )
            .url_relative(UrlRelative::PassThrough)
            // Task-list checkboxes are the only inputs; they can never be edited.
            .set_tag_attribute_value("input", "type", "checkbox")
            .set_tag_attribute_value("input", "disabled", "")
            // Links are opened by the reader, never by the browser, so no `rel` is needed.
            .link_rel(None)
            .attribute_filter(if author {
                filter_attribute_author
            } else {
                filter_attribute_renderer
            });
        builder
    })
}

fn filter_attribute_author<'u>(
    element: &str,
    attribute: &str,
    value: &'u str,
) -> Option<Cow<'u, str>> {
    filter_attribute(element, attribute, value, true)
}

fn filter_attribute_renderer<'u>(
    element: &str,
    attribute: &str,
    value: &'u str,
) -> Option<Cow<'u, str>> {
    filter_attribute(element, attribute, value, false)
}

fn filter_attribute<'u>(
    element: &str,
    attribute: &str,
    value: &'u str,
    author: bool,
) -> Option<Cow<'u, str>> {
    match (element, attribute) {
        (_, "id") | ("a", "name") if author => Some(author_scoped_id(value)),
        (_, "class") => renderer_classes(value),
        ("div", "role") => (value == "note").then_some(Cow::Borrowed(value)),
        ("img", "src") => image_src(value),
        ("img", REMOTE_SRC_ATTR) => is_remote_image_url(value).then_some(Cow::Borrowed(value)),
        ("img" | "td" | "th", "width" | "height") => {
            is_length(value).then_some(Cow::Borrowed(value))
        }
        ("td" | "th", "style") => is_text_align(value).then_some(Cow::Borrowed(value)),
        // `\textsc` in a formula writes a small-caps span.
        ("span", "style") => filter_style(value, &["font-variant-caps"]),
        (tag, "style") if MATHML_TAGS.contains(&tag) => filter_style(value, MATH_STYLE_PROPERTIES),
        (_, "style") => None,
        (_, "href") => Some(if is_safe_url(value) {
            Cow::Borrowed(value)
        } else {
            Cow::Borrowed(BLOCKED_HREF)
        }),
        _ => Some(Cow::Borrowed(value)),
    }
}

pub(super) fn author_scoped_id(value: &str) -> Cow<'_, str> {
    // Always prefix, even when the author already used the renderer namespace:
    // `ov-md-h-0` becomes `ov-md-user-ov-md-h-0`, never the heading's own id.
    Cow::Owned(format!("{AUTHOR_ID_PREFIX}{value}"))
}

fn renderer_classes(value: &str) -> Option<Cow<'_, str>> {
    let kept: Vec<&str> = value
        .split_ascii_whitespace()
        .filter(|class| {
            RENDERER_CLASSES.contains(class) || is_language_class(class) || is_formula_class(class)
        })
        .collect();
    (!kept.is_empty()).then(|| Cow::Owned(kept.join(" ")))
}

/// Classes of the formula converter (`menclose-*` polyfills, `math-core-*` text fonts).
fn is_formula_class(class: &str) -> bool {
    ["menclose-", "math-core-"].iter().any(|prefix| {
        class.strip_prefix(prefix).is_some_and(|rest| {
            !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
    })
}

/// Keeps the declarations of `allowed` properties whose values are plain lengths, keywords or
/// hex colors (no functions such as `url()`, no quotes or escapes).
fn filter_style<'u>(value: &str, allowed: &[&str]) -> Option<Cow<'u, str>> {
    let kept: Vec<String> = value
        .split(';')
        .filter_map(|declaration| {
            let (property, val) = declaration.split_once(':')?;
            let property = property.trim().to_ascii_lowercase();
            let val = val.trim();
            let plain = !val.is_empty()
                && val.bytes().all(|b| {
                    b.is_ascii_alphanumeric() || matches!(b, b'#' | b'.' | b'%' | b' ' | b'-')
                });
            (plain && allowed.contains(&property.as_str())).then(|| format!("{property}: {val}"))
        })
        .collect();
    (!kept.is_empty()).then(|| Cow::Owned(kept.join("; ")))
}

fn is_language_class(class: &str) -> bool {
    class.strip_prefix("language-").is_some_and(|lang| {
        !lang.is_empty()
            && lang
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'+' | b'#' | b'.'))
    })
}

/// Remote images keep their URL (moved aside later); local ones go through the same path checks
/// as Markdown images; anything else is dropped.
fn image_src(value: &str) -> Option<Cow<'_, str>> {
    if is_remote_image_url(value) {
        return Some(Cow::Borrowed(value));
    }
    let local = value
        .strip_prefix(LOCAL_IMAGE_SCHEME)
        .and_then(|rest| rest.strip_prefix("://"))
        .unwrap_or(value);
    local_image_src(local).map(Cow::Owned)
}

fn is_length(value: &str) -> bool {
    let number = value
        .strip_suffix('%')
        .or_else(|| value.strip_suffix("px"))
        .unwrap_or(value);
    !number.is_empty()
        && number.len() <= 8
        && number.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && number.bytes().filter(|&b| b == b'.').count() <= 1
}

/// The only inline style the renderer writes: table column alignment.
fn is_text_align(value: &str) -> bool {
    matches!(
        value.trim().trim_end_matches(';'),
        "text-align: left" | "text-align: center" | "text-align: right"
    )
}

/// Moves the `src` of remote `<img>` tags to [`REMOTE_SRC_ATTR`], so nothing is fetched until
/// the reader opts in.
///
/// Works on the sanitizer's serialized output, where every attribute is written as
/// ` name="value"` with `"` escaped inside values and `<` escaped in text. A `<img` that occurs
/// inside an attribute value therefore never parses as a tag with a `src` URL.
fn defer_remote_image_sources(html: &str) -> String {
    let mut out = String::with_capacity(html.len());
    let mut rest = html;
    while let Some(pos) = rest.find("<img") {
        out.push_str(&rest[..pos]);
        let after = &rest[pos + "<img".len()..];
        out.push_str("<img");
        match parse_attributes(after) {
            Some((attrs, consumed)) => {
                write_img_attributes(&mut out, &attrs);
                out.push('>');
                rest = &after[consumed..];
            }
            None => rest = after,
        }
    }
    out.push_str(rest);
    out
}

/// Parses ` name="value"` pairs up to the closing `>`; returns them and the bytes consumed.
fn parse_attributes(text: &str) -> Option<(Vec<(&str, &str)>, usize)> {
    let bytes = text.as_bytes();
    let mut attrs = Vec::new();
    let mut i = 0usize;
    loop {
        match bytes.get(i)? {
            b'>' => return Some((attrs, i + 1)),
            b' ' => i += 1,
            _ => return None,
        }
        let name_start = i;
        while i < bytes.len() && !matches!(bytes[i], b' ' | b'=' | b'>' | b'"') {
            i += 1;
        }
        if i == name_start || bytes.get(i..i + 2)? != b"=\"" {
            return None;
        }
        let name = &text[name_start..i];
        i += 2;
        let value_len = text[i..].find('"')?;
        attrs.push((name, &text[i..i + value_len]));
        i += value_len + 1;
    }
}

fn write_img_attributes(out: &mut String, attrs: &[(&str, &str)]) {
    let has_remote_attr = attrs.iter().any(|&(name, _)| name == REMOTE_SRC_ATTR);
    for &(name, value) in attrs {
        let name = if name == "src" && is_remote_image_url(value) {
            if has_remote_attr {
                continue;
            }
            REMOTE_SRC_ATTR
        } else {
            name
        };
        out.push(' ');
        out.push_str(name);
        out.push_str("=\"");
        out.push_str(value);
        out.push('"');
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defers_only_real_remote_image_sources() {
        let html = concat!(
            r#"<p><img src="https://a.example/x.png" alt="x"> "#,
            r#"<img src="omniview-md-rel://y.png"> "#,
            r#"<img alt="b" src="http://b.example/y.png" data-md-remote-src="https://c.example/z.png"> "#,
            r#"<a title="<img src=" href="https://e.example/p.png">t</a> &lt;img src="https://f.example"&gt;</p>"#,
        );
        assert_eq!(
            defer_remote_image_sources(html),
            concat!(
                r#"<p><img data-md-remote-src="https://a.example/x.png" alt="x"> "#,
                r#"<img src="omniview-md-rel://y.png"> "#,
                r#"<img alt="b" data-md-remote-src="https://c.example/z.png"> "#,
                r#"<a title="<img src=" href="https://e.example/p.png">t</a> &lt;img src="https://f.example"&gt;</p>"#,
            )
        );
    }

    #[test]
    fn keeps_only_renderer_classes_and_scopes_author_ids() {
        assert_eq!(
            renderer_classes("fixed inset-0 ov-md-alert z-50").as_deref(),
            Some("ov-md-alert")
        );
        assert_eq!(renderer_classes("ov-md-toc-handle fixed"), None);
        assert_eq!(
            renderer_classes("language-c++").as_deref(),
            Some("language-c++")
        );
        assert_eq!(renderer_classes(r#"language-x"y"#), None);
        assert_eq!(author_scoped_id("root"), "ov-md-user-root");
        assert_eq!(author_scoped_id("ov-md-h-2"), "ov-md-user-ov-md-h-2");
        assert_eq!(
            author_scoped_id("ov-md-user-ov-md-h-2"),
            "ov-md-user-ov-md-user-ov-md-h-2"
        );
        let forged = sanitize_document(
            r##"<div id="ov-md-h-0"></div><a name="ov-md-fn-1" href="#ov-md-h-0">x</a>"##,
        );
        assert!(forged.contains(r#"id="ov-md-user-ov-md-h-0""#), "{forged}");
        assert!(
            forged.contains(r#"name="ov-md-user-ov-md-fn-1""#),
            "{forged}"
        );
        assert!(!forged.contains(r#"id="ov-md-h-0""#), "{forged}");
    }

    #[test]
    fn validates_lengths_and_alignment_styles() {
        for ok in ["200", "50%", "12.5px"] {
            assert!(is_length(ok), "{ok}");
        }
        for bad in ["", "1e9", "100vh", "1.2.3", "999999999"] {
            assert!(!is_length(bad), "{bad}");
        }
        assert!(is_text_align("text-align: center"));
        assert!(!is_text_align("text-align: center; position: fixed"));
    }

    #[test]
    fn counts_raw_elements_left_open() {
        assert_eq!(track_raw_depth("<details open>", 0), 1);
        assert_eq!(
            track_raw_depth("<summary>More <kbd>K</kbd></summary>", 1),
            1
        );
        assert_eq!(track_raw_depth("</details>", 1), 0);
        assert_eq!(track_raw_depth("</p></div>", 0), 0);
        for balanced in [
            "<br>",
            "<br/>",
            "<img src=\"a>b\" alt='x>y'>",
            "<!-- <div> -->",
            "<!DOCTYPE html>",
            "<a href=\"x\">t</a>",
            "<x-tag/>",
            "a < b and 3<4",
        ] {
            assert_eq!(track_raw_depth(balanced, 0), 0, "{balanced}");
        }
        assert_eq!(track_raw_depth("<x-tag data-a=\"1\">", 0), 1);
        assert_eq!(track_raw_depth("<!-- unterminated <div>", 0), 0);
    }

    #[test]
    fn splits_exactly_the_expected_region_markers() {
        let html = format!(
            "a{}b{}c{}d{}e",
            region_marker(true, 0),
            region_marker(false, 0),
            region_marker(true, 1),
            region_marker(false, 1)
        );
        assert_eq!(split_regions(&html, 2), Some(vec!["a", "b", "c", "d", "e"]));
        assert_eq!(split_regions(&html, 1), None);
        assert_eq!(split_regions(&html, 3), None);
        let forged = format!(
            "a{}b{}x{}c",
            region_marker(true, 0),
            region_marker(false, 0),
            region_marker(false, 0)
        );
        assert_eq!(split_regions(&forged, 1), None);
        assert_eq!(strip_markers(&forged), "abxc");
        assert_eq!(
            strip_markers("keep \u{E000} lone and \u{E000}Sx\u{E001}"),
            "keep \u{E000} lone and \u{E000}Sx\u{E001}"
        );
    }
}
