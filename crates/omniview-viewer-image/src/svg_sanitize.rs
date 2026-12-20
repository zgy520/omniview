use crate::tile_pyramid::MAX_DECODE_DIMENSION;
use omniview_core::AppError;
use roxmltree::{Document, Node};
use std::borrow::Cow;

const XLINK_NS: &str = "http://www.w3.org/1999/xlink";
const XML_NS: &str = "http://www.w3.org/XML/1998/namespace";
const MAX_SVG_NODES: usize = 200_000;
const MAX_SVG_DEPTH: usize = 128;

fn is_allowed_svg_tag(tag_lower: &str) -> bool {
    matches!(
        tag_lower,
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
            | "textpath"
            | "lineargradient"
            | "radialgradient"
            | "stop"
            | "clippath"
            | "mask"
            | "pattern"
            | "symbol"
            | "use"
            | "image"
            | "filter"
            | "fegaussianblur"
            | "feoffset"
            | "feblend"
            | "fecolormatrix"
            | "fecomposite"
            | "feflood"
            | "femerge"
            | "femergenode"
            | "fedropshadow"
            | "marker"
            | "switch"
            | "style"
    )
}

fn is_allowed_svg_attr(attr_lower: &str) -> bool {
    matches!(
        attr_lower,
        "id" | "class"
            | "style"
            | "viewbox"
            | "preserveaspectratio"
            | "width"
            | "height"
            | "x"
            | "y"
            | "dx"
            | "dy"
            | "x1"
            | "y1"
            | "x2"
            | "y2"
            | "cx"
            | "cy"
            | "r"
            | "rx"
            | "ry"
            | "fx"
            | "fy"
            | "fr"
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
            | "stroke-miterlimit"
            | "stroke-dasharray"
            | "stroke-dashoffset"
            | "stroke-opacity"
            | "opacity"
            | "color"
            | "stop-color"
            | "stop-opacity"
            | "offset"
            | "gradientunits"
            | "gradienttransform"
            | "spreadmethod"
            | "clippathunits"
            | "maskunits"
            | "maskcontentunits"
            | "patternunits"
            | "patterncontentunits"
            | "patterntransform"
            | "clip-path"
            | "clip-rule"
            | "mask"
            | "filter"
            | "filterunits"
            | "primitiveunits"
            | "stddeviation"
            | "in"
            | "in2"
            | "result"
            | "mode"
            | "type"
            | "values"
            | "operator"
            | "flood-color"
            | "flood-opacity"
            | "font-family"
            | "font-size"
            | "font-weight"
            | "font-style"
            | "text-anchor"
            | "dominant-baseline"
            | "letter-spacing"
            | "word-spacing"
            | "display"
            | "visibility"
            | "marker-start"
            | "marker-mid"
            | "marker-end"
            | "markerwidth"
            | "markerheight"
            | "refx"
            | "refy"
            | "orient"
            | "markerunits"
            | "startoffset"
            | "method"
            | "spacing"
            | "paint-order"
            | "vector-effect"
            | "shape-rendering"
            | "mix-blend-mode"
            | "href"
    )
}

fn is_allowed_css_property(prop_lower: &str) -> bool {
    matches!(
        prop_lower,
        "fill"
            | "fill-opacity"
            | "fill-rule"
            | "stroke"
            | "stroke-width"
            | "stroke-linecap"
            | "stroke-linejoin"
            | "stroke-miterlimit"
            | "stroke-dasharray"
            | "stroke-dashoffset"
            | "stroke-opacity"
            | "opacity"
            | "color"
            | "stop-color"
            | "stop-opacity"
            | "font-family"
            | "font-size"
            | "font-weight"
            | "font-style"
            | "text-anchor"
            | "text-decoration"
            | "dominant-baseline"
            | "letter-spacing"
            | "word-spacing"
            | "white-space"
            | "display"
            | "visibility"
            | "transform"
            | "transform-origin"
            | "clip-path"
            | "clip-rule"
            | "mask"
            | "filter"
            | "mix-blend-mode"
            | "paint-order"
            | "vector-effect"
            | "shape-rendering"
    )
}

/// Canonical SVG spelling for an allowlisted tag. XML element names are
/// case-sensitive, so re-emitting an upper-case variant (`<RECT>`) would
/// produce a document the WebView renders as unknown elements (blank).
fn canonical_svg_tag(tag_lower: &str) -> &str {
    match tag_lower {
        "textpath" => "textPath",
        "lineargradient" => "linearGradient",
        "radialgradient" => "radialGradient",
        "clippath" => "clipPath",
        "fegaussianblur" => "feGaussianBlur",
        "feoffset" => "feOffset",
        "feblend" => "feBlend",
        "fecolormatrix" => "feColorMatrix",
        "fecomposite" => "feComposite",
        "feflood" => "feFlood",
        "femerge" => "feMerge",
        "femergenode" => "feMergeNode",
        "fedropshadow" => "feDropShadow",
        other => other,
    }
}

/// Canonical SVG spelling for an allowlisted attribute (see
/// [`canonical_svg_tag`]); `viewbox` in particular is inert in XML SVG.
fn canonical_svg_attr(attr_lower: &str) -> &str {
    match attr_lower {
        "viewbox" => "viewBox",
        "preserveaspectratio" => "preserveAspectRatio",
        "gradientunits" => "gradientUnits",
        "gradienttransform" => "gradientTransform",
        "spreadmethod" => "spreadMethod",
        "clippathunits" => "clipPathUnits",
        "maskunits" => "maskUnits",
        "maskcontentunits" => "maskContentUnits",
        "patternunits" => "patternUnits",
        "patterncontentunits" => "patternContentUnits",
        "patterntransform" => "patternTransform",
        "filterunits" => "filterUnits",
        "primitiveunits" => "primitiveUnits",
        "stddeviation" => "stdDeviation",
        "markerwidth" => "markerWidth",
        "markerheight" => "markerHeight",
        "refx" => "refX",
        "refy" => "refY",
        "markerunits" => "markerUnits",
        "startoffset" => "startOffset",
        other => other,
    }
}

/// Sanitizes SVG markup via strict allowlist XML DOM parsing (`roxmltree`).
/// Only known safe static SVG elements, attributes, local `#id` references, raster `data:image/*`
/// URIs (on `<image>` only), and allowlisted CSS presentation properties are retained.
fn decode_svg_text(raw: &[u8]) -> Result<String, AppError> {
    // UTF-16 with BOM (common from Windows editors).
    if raw.starts_with(&[0xFF, 0xFE]) || raw.starts_with(&[0xFE, 0xFF]) {
        let little = raw[0] == 0xFF;
        let units: Vec<u16> = raw[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| {
                if little {
                    u16::from_le_bytes(*c)
                } else {
                    u16::from_be_bytes(*c)
                }
            })
            .collect();
        return String::from_utf16(&units)
            .map_err(|_| AppError::corrupted_document("invalid UTF-16 in SVG document"));
    }
    let body = raw.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(raw);
    if let Ok(text) = std::str::from_utf8(body) {
        return Ok(text.to_string());
    }
    // Declared legacy single-byte encodings: map bytes through Latin-1
    // (windows-1252 printable range approximated; control range is rare in
    // SVG text and remains inert).
    let head = String::from_utf8_lossy(&body[..body.len().min(256)]).to_ascii_lowercase();
    if head.contains("iso-8859-1")
        || head.contains("windows-1252")
        || head.contains("latin1")
        || head.contains("us-ascii")
    {
        return Ok(body.iter().map(|&b| b as char).collect());
    }
    Err(AppError::corrupted_document(
        "unsupported text encoding in SVG document",
    ))
}

/// Reject pathologically nested markup before the XML parser / serializer
/// recursion sees it. Approximate tag scan (comments/CDATA/PI skipped);
/// roxmltree remains the authority on well-formedness.
fn check_svg_nesting_depth(text: &str) -> Result<(), AppError> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    let mut depth = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if text[i..].starts_with("<!--") {
            i = text[i..].find("-->").map_or(bytes.len(), |e| i + e + 3);
            continue;
        }
        if text[i..].starts_with("<![CDATA[") {
            i = text[i..].find("]]>").map_or(bytes.len(), |e| i + e + 3);
            continue;
        }
        if text[i..].starts_with("<?") || text[i..].starts_with("<!") {
            i = text[i..].find('>').map_or(bytes.len(), |e| i + e + 1);
            continue;
        }
        let mut end_rel = None;
        let mut quote: Option<u8> = None;
        for (rel, &b) in bytes[i + 1..].iter().enumerate() {
            match quote {
                Some(q) if b == q => quote = None,
                Some(_) => {}
                None if b == b'"' || b == b'\'' => quote = Some(b),
                None if b == b'>' => {
                    end_rel = Some(rel + 1);
                    break;
                }
                None => {}
            }
        }
        let Some(end_rel) = end_rel else {
            break;
        };
        let tag = &text[i + 1..i + end_rel];
        if let Some(rest) = tag.strip_prefix('/') {
            let _ = rest;
            depth = depth.saturating_sub(1);
        } else if !tag.trim_end().ends_with('/') {
            depth += 1;
            if depth > MAX_SVG_DEPTH {
                return Err(AppError::corrupted_document(
                    "SVG exceeds maximum nesting depth",
                ));
            }
        }
        i += end_rel + 1;
    }
    Ok(())
}

/// Removes a prolog `<!DOCTYPE ...>` that declares no entities, so the DTD-rejecting
/// parser accepts ordinary exported SVGs: Inkscape, Illustrator, Graphviz and matplotlib
/// all emit the W3C public identifier. Nothing is fetched or expanded; the declaration
/// sits outside the root element and the sanitizer re-serializes from its allowlist.
///
/// A DTD that declares `<!ENTITY` is left in place and therefore stays rejected by the
/// parser: entity expansion is the mechanism behind XXE and "billion laughs" payloads.
/// Byte range of a prolog `<!DOCTYPE ...>` declaration, if one is present
/// and well-formed enough to delimit.
fn find_prolog_doctype(text: &str) -> Option<(usize, usize)> {
    const KEYWORD: &[u8] = b"<!doctype";
    let bytes = text.as_bytes();

    // Only whitespace, `<?...?>` and `<!--...-->` may precede the DOCTYPE in the prolog.
    let mut pos = 0usize;
    let start = loop {
        while bytes.get(pos).is_some_and(u8::is_ascii_whitespace) {
            pos += 1;
        }
        let rest = &bytes[pos..];
        if rest.starts_with(b"<?") {
            pos += text[pos..].find("?>")? + 2;
        } else if rest.starts_with(b"<!--") {
            pos += text[pos..].find("-->")? + 3;
        } else if rest.len() > KEYWORD.len()
            && rest[..KEYWORD.len()].eq_ignore_ascii_case(KEYWORD)
            && rest[KEYWORD.len()].is_ascii_whitespace()
        {
            break pos;
        } else {
            return None;
        }
    };

    // The declaration ends at the first `>` outside quotes and outside `[...]`.
    let mut quote: Option<u8> = None;
    let mut bracket_depth = 0usize;
    for (idx, &b) in bytes.iter().enumerate().skip(start + KEYWORD.len()) {
        if let Some(q) = quote {
            if b == q {
                quote = None;
            }
            continue;
        }
        match b {
            b'"' | b'\'' => quote = Some(b),
            b'[' => bracket_depth += 1,
            b']' => bracket_depth = bracket_depth.saturating_sub(1),
            b'>' if bracket_depth == 0 => return Some((start, idx + 1)),
            _ => {}
        }
    }
    None
}

fn strip_harmless_doctype(text: &str) -> Cow<'_, str> {
    let Some((start, end)) = find_prolog_doctype(text) else {
        return Cow::Borrowed(text);
    };
    if text[start..end].to_ascii_lowercase().contains("<!entity") {
        return Cow::Borrowed(text);
    }

    let mut cleaned = String::with_capacity(text.len() - (end - start));
    cleaned.push_str(&text[..start]);
    cleaned.push_str(&text[end..]);
    Cow::Owned(cleaned)
}

pub fn sanitize_svg(raw: &[u8]) -> Result<(Vec<u8>, u32, u32), AppError> {
    let decoded = decode_svg_text(raw)?;
    // Entity-declaring DTDs (typical of Illustrator exports that define
    // namespace/colour entities) are a supported-format boundary, not file
    // corruption: report them as unsupported so the UI does not tell the
    // user a valid file is damaged. Nothing is expanded or fetched.
    if let Some((start, end)) = find_prolog_doctype(&decoded) {
        if decoded[start..end]
            .to_ascii_lowercase()
            .contains("<!entity")
        {
            return Err(AppError::unsupported_format());
        }
    }
    let text = strip_harmless_doctype(&decoded);
    check_svg_nesting_depth(&text)?;

    let doc = Document::parse(&text).map_err(|e| {
        // An entity reference with no (permitted) declaration is the same
        // boundary as above, not corruption.
        if e.to_string().to_ascii_lowercase().contains("entity") {
            AppError::unsupported_format()
        } else {
            AppError::corrupted_document(format!("malformed SVG XML: {e}"))
        }
    })?;
    let root = doc.root_element();
    if !root.tag_name().name().eq_ignore_ascii_case("svg") {
        return Err(AppError::corrupted_document("missing <svg> root element"));
    }

    let node_count = doc.descendants().take(MAX_SVG_NODES + 1).count();
    if node_count > MAX_SVG_NODES {
        return Err(AppError::corrupted_document(
            "SVG exceeds maximum node limit",
        ));
    }

    let (width, height) = parse_svg_dimensions_from_root(root);
    if width == 0 || height == 0 || width > MAX_DECODE_DIMENSION || height > MAX_DECODE_DIMENSION {
        return Err(AppError::corrupted_document(format!(
            "SVG dimensions {width}x{height} exceed safety limits"
        )));
    }

    let mut out = String::with_capacity(text.len().min(512 * 1024));
    serialize_safe_node(root, &mut out, true, 0);
    Ok((out.into_bytes(), width, height))
}

fn serialize_safe_node(node: Node<'_, '_>, out: &mut String, is_root: bool, depth: usize) {
    if depth > MAX_SVG_DEPTH {
        return;
    }
    if node.is_text() {
        if let Some(txt) = node.text() {
            push_escaped_text(txt, out);
        }
        return;
    }
    if !node.is_element() {
        return;
    }

    let tag_lower = node.tag_name().name().to_ascii_lowercase();
    if !is_allowed_svg_tag(&tag_lower) {
        return;
    }
    let tag_name = canonical_svg_tag(&tag_lower);

    out.push('<');
    out.push_str(tag_name);

    if is_root {
        let mut has_default_ns = false;
        let mut has_xlink_ns = false;
        for ns in node.namespaces() {
            match ns.name() {
                None => {
                    if ns.uri() == "http://www.w3.org/2000/svg" {
                        has_default_ns = true;
                        out.push_str(" xmlns=\"http://www.w3.org/2000/svg\"");
                    }
                }
                Some(prefix) => {
                    if prefix == "xlink" && ns.uri() == XLINK_NS {
                        has_xlink_ns = true;
                        out.push_str(" xmlns:xlink=\"http://www.w3.org/1999/xlink\"");
                    }
                }
            }
        }
        if !has_default_ns {
            out.push_str(" xmlns=\"http://www.w3.org/2000/svg\"");
        }
        if !has_xlink_ns && doc_uses_xlink(node) {
            out.push_str(" xmlns:xlink=\"http://www.w3.org/1999/xlink\"");
        }
    }

    let mut emitted_attrs: Vec<String> = Vec::new();
    for attr in node.attributes() {
        let attr_lower = attr.name().to_ascii_lowercase();
        // Only unqualified attributes, `xlink:href` and `xml:space` survive.
        // Flattening a foreign-namespace attribute to its local name could
        // emit duplicate attributes (invalid XML, blank render) or smuggle
        // a second value past the checks below.
        let full_attr_name = match attr.namespace() {
            None if is_allowed_svg_attr(&attr_lower) => canonical_svg_attr(&attr_lower).to_string(),
            Some(XLINK_NS) if attr_lower == "href" => "xlink:href".to_string(),
            Some(XML_NS) if attr_lower == "space" => "xml:space".to_string(),
            _ => continue,
        };
        if emitted_attrs.contains(&full_attr_name) {
            continue;
        }

        let sanitized_value = if attr_lower == "href" {
            let allow_data_raster = tag_lower == "image";
            let Some(safe_href) = sanitize_href_value(attr.value(), allow_data_raster) else {
                continue;
            };
            safe_href
        } else if attr_lower == "style" {
            let safe_decls = sanitize_css_declarations(attr.value());
            if safe_decls.is_empty() {
                continue;
            }
            safe_decls
        } else {
            let Some(safe_val) = sanitize_attr_value(&attr_lower, attr.value()) else {
                continue;
            };
            safe_val
        };

        emitted_attrs.push(full_attr_name.clone());
        out.push(' ');
        out.push_str(&full_attr_name);
        out.push_str("=\"");
        push_escaped_attr(&sanitized_value, out);
        out.push('"');
    }

    if !node.has_children() {
        out.push_str("/>");
        return;
    }

    out.push('>');
    if tag_lower == "style" {
        let mut css_buf = String::new();
        for child in node.children() {
            if let Some(txt) = child.text() {
                css_buf.push_str(txt);
            }
        }
        let safe_css = sanitize_css_stylesheet(&css_buf);
        push_escaped_text(&safe_css, out);
    } else {
        for child in node.children() {
            serialize_safe_node(child, out, false, depth + 1);
        }
    }
    out.push_str("</");
    out.push_str(tag_name);
    out.push('>');
}

fn doc_uses_xlink(root: Node<'_, '_>) -> bool {
    root.descendants()
        .any(|n| n.is_element() && n.attributes().any(|a| a.namespace() == Some(XLINK_NS)))
}

fn is_safe_fragment_id(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.starts_with('#')
        && trimmed.len() > 1
        && !trimmed[1..].chars().any(|c| {
            c.is_whitespace() || c.is_control() || matches!(c, '(' | ')' | ':' | '\'' | '"')
        })
}

fn sanitize_href_value(raw: &str, allow_data_raster: bool) -> Option<String> {
    let trimmed = raw.trim();
    if is_safe_fragment_id(trimmed) {
        return Some(trimmed.to_string());
    }
    if allow_data_raster {
        let compact: String = trimmed
            .chars()
            .filter(|c| !c.is_whitespace() && !c.is_control())
            .collect();
        let lower = compact.to_ascii_lowercase();
        // Base64 raster payloads only: a non-base64 `data:image/png,...`
        // body could carry markup the WebView might sniff as SVG.
        for prefix in [
            "data:image/png;base64,",
            "data:image/jpeg;base64,",
            "data:image/jpg;base64,",
            "data:image/webp;base64,",
            "data:image/gif;base64,",
        ] {
            if lower.starts_with(prefix) {
                let payload = &compact[prefix.len()..];
                let padding = payload.len() - payload.trim_end_matches('=').len();
                let body = &payload[..payload.len() - padding];
                if !body.is_empty()
                    && padding <= 2
                    && body
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
                {
                    return Some(compact);
                }
                return None;
            }
        }
    }
    None
}

const ALLOWED_CSS_FUNCTIONS: &[&str] = &[
    "url",
    "rgb",
    "rgba",
    "hsl",
    "hsla",
    "calc",
    "min",
    "max",
    "clamp",
    "translate",
    "translatex",
    "translatey",
    "scale",
    "scalex",
    "scaley",
    "rotate",
    "skewx",
    "skewy",
    "matrix",
    "blur",
    "brightness",
    "contrast",
    "drop-shadow",
    "grayscale",
    "hue-rotate",
    "invert",
    "opacity",
    "saturate",
    "sepia",
];

/// Only allowlisted CSS functions may appear (blocks image-set(), cross-fade(),
/// element(), paint(), var(), env(), expression(), ... in any property).
fn validate_css_functions(input: &str) -> Option<()> {
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'(' {
            // Walk back over the function name.
            let mut start = i;
            while start > 0
                && (bytes[start - 1].is_ascii_alphanumeric() || bytes[start - 1] == b'-')
            {
                start -= 1;
            }
            if start == i {
                return None;
            }
            let name = input[start..i].to_ascii_lowercase();
            if !ALLOWED_CSS_FUNCTIONS.contains(&name.as_str()) {
                return None;
            }
        }
        i += 1;
    }
    Some(())
}

fn is_css_presentation_attr(attr_lower: &str) -> bool {
    matches!(
        attr_lower,
        "fill"
            | "stroke"
            | "filter"
            | "clip-path"
            | "mask"
            | "marker-start"
            | "marker-mid"
            | "marker-end"
            | "transform"
            | "cursor"
            | "background"
            | "background-image"
            | "offset-path"
            | "shape-outside"
    )
}

fn sanitize_attr_value(attr_lower: &str, raw: &str) -> Option<String> {
    if raw.contains('\\') {
        return None;
    }
    let lower = raw.to_ascii_lowercase();
    if lower.contains("javascript:") || lower.contains("vbscript:") {
        return None;
    }
    if is_css_presentation_attr(attr_lower) {
        validate_css_functions(raw)?;
    }
    validate_css_urls_only_fragments(raw)
}

/// Validates that every `url(...)` inside a value refers solely to a local `#id` fragment.
fn validate_css_urls_only_fragments(input: &str) -> Option<String> {
    let lower = input.to_ascii_lowercase();
    let mut i = 0usize;
    while let Some(rel) = lower[i..].find("url(") {
        let abs = i + rel;
        let after = &input[abs + 4..];
        let close_rel = after.find(')')?;
        let inner = after[..close_rel].trim().trim_matches(['"', '\'']).trim();
        if !is_safe_fragment_id(inner) {
            return None;
        }
        i = abs + 4 + close_rel + 1;
    }
    Some(input.to_string())
}

fn strip_css_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("/*") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 2..].find("*/") {
            rest = &rest[start + 2 + end + 2..];
        } else {
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn sanitize_css_declarations(input: &str) -> String {
    let no_comments = strip_css_comments(input);
    let mut kept = Vec::new();
    for decl in no_comments.split(';') {
        let decl = decl.trim();
        if decl.is_empty() {
            continue;
        }
        let Some((raw_prop, raw_val)) = decl.split_once(':') else {
            continue;
        };
        let prop = raw_prop.trim();
        let val = raw_val.trim();
        if prop.is_empty()
            || val.is_empty()
            || prop.contains('\\')
            || val.contains('\\')
            || val.to_ascii_lowercase().contains("expression(")
            || val.to_ascii_lowercase().contains("javascript:")
            || val.to_ascii_lowercase().contains("vbscript:")
        {
            continue;
        }
        let prop_lower = prop.to_ascii_lowercase();
        if !is_allowed_css_property(&prop_lower) {
            continue;
        }
        if validate_css_functions(val).is_none() {
            continue;
        }
        let Some(safe_val) = validate_css_urls_only_fragments(val) else {
            continue;
        };
        kept.push(format!("{prop_lower}: {safe_val}"));
    }
    kept.join("; ")
}

fn is_safe_css_selector(sel: &str) -> bool {
    let trimmed = sel.trim();
    if trimmed.is_empty() || trimmed.starts_with('@') || trimmed.contains('\\') {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("javascript:") || lower.contains("expression(") {
        return false;
    }
    trimmed.chars().all(|c| {
        c.is_ascii_alphanumeric()
            || matches!(
                c,
                ' ' | '\t'
                    | '\n'
                    | '\r'
                    | '.'
                    | '#'
                    | ','
                    | '>'
                    | '+'
                    | '~'
                    | '*'
                    | '-'
                    | '_'
                    | ':'
            )
    })
}

fn sanitize_css_stylesheet(input: &str) -> String {
    let no_comments = strip_css_comments(input);
    let mut out = String::new();
    let mut rest = no_comments.as_str();

    while let Some(brace_open) = rest.find('{') {
        let header = rest[..brace_open].trim();
        let after_open = &rest[brace_open + 1..];
        let Some(brace_close) = after_open.find('}') else {
            break;
        };
        let body = &after_open[..brace_close];
        rest = &after_open[brace_close + 1..];

        // Drop @-rules (such as @import, @font-face) entirely; validate normal selector lists.
        let selector_part = header.rsplit(';').next().unwrap_or(header).trim();
        if !is_safe_css_selector(selector_part) {
            continue;
        }
        let safe_body = sanitize_css_declarations(body);
        if safe_body.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push(' ');
        }
        out.push_str(selector_part);
        out.push_str(" { ");
        out.push_str(&safe_body);
        out.push_str("; }");
    }

    out
}

fn push_escaped_text(s: &str, out: &mut String) {
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
}

fn push_escaped_attr(s: &str, out: &mut String) {
    for ch in s.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

fn parse_svg_dimensions_from_root(root: Node<'_, '_>) -> (u32, u32) {
    let w = root.attribute("width").and_then(parse_numeric_dim);
    let h = root.attribute("height").and_then(parse_numeric_dim);
    if let (Some(wv), Some(hv)) = (w, h) {
        return (wv.max(1), hv.max(1));
    }

    if let Some(vb) = root
        .attribute("viewBox")
        .or_else(|| root.attribute("viewbox"))
    {
        let nums: Vec<f64> = vb
            .split(|c: char| c.is_whitespace() || c == ',')
            .filter(|s| !s.is_empty())
            .filter_map(|s| s.parse::<f64>().ok())
            .collect();
        if nums.len() == 4 && nums[2] > 0.0 && nums[3] > 0.0 {
            return (nums[2].round() as u32, nums[3].round() as u32);
        }
    }

    (800, 600)
}

fn parse_numeric_dim(raw: &str) -> Option<u32> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.ends_with('%') {
        return None;
    }
    let digits: String = trimmed
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let value: f64 = digits.parse().ok()?;
    if !value.is_finite() || value < 0.0 {
        return None;
    }
    let unit = trimmed[digits.len()..].trim();
    // CSS absolute lengths at 96dpi; font-relative units assume 16px root.
    // Viewport units are unknowable here: fall back to viewBox.
    let factor = match unit {
        "" | "px" => 1.0,
        "pt" => 96.0 / 72.0,
        "pc" => 16.0,
        "in" => 96.0,
        "cm" => 96.0 / 2.54,
        "mm" => 96.0 / 25.4,
        "q" => 96.0 / 101.6,
        "em" | "rem" => 16.0,
        _ => return None,
    };
    Some((value * factor).round() as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_scripts_event_handlers_foreign_objects_and_javascript_hrefs() {
        let dirty = br#"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="320" height="200" onload="alert(2)">
            <!-- comment -->
            <script>alert(1)</script>
            <foreignObject width="100" height="50"><body>bad</body></foreignObject>
            <style>@import url('https://evil.com/leak.css'); .a { fill: url(#grad1); background: url(https://evil.com/bg.png); }</style>
            <a href="javascript:alert(3)"><rect fill="url(#grad1)" width="10" height="10"/></a>
            <image xlink:href="https://evil.com/track.png" width="20" height="20"/>
        </svg>"#;
        let (clean_bytes, w, h) = sanitize_svg(dirty).expect("valid svg");
        assert_eq!((w, h), (320, 200));
        let clean = String::from_utf8(clean_bytes).expect("utf8");
        let lower = clean.to_ascii_lowercase();
        assert!(!lower.contains("<script"));
        assert!(!lower.contains("foreignobject"));
        assert!(!lower.contains("onload"));
        assert!(!lower.contains("javascript:"));
        assert!(!lower.contains("@import"));
        assert!(!lower.contains("https://evil.com"));
        assert!(lower.contains("url(#grad1)"));
        // <a> is not allowlisted, so its subtree is stripped completely.
        assert!(!lower.contains("<a"));
    }

    #[test]
    fn allowlist_blocks_animate_set_external_use_and_css_escapes() {
        let dirty = br##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="400" height="300">
            <defs><linearGradient id="g1"><stop offset="0%" stop-color="#111"/></linearGradient></defs>
            <animate attributeName="x" from="0" to="100" dur="1s"/>
            <set attributeName="onload" to="alert(1)"/>
            <use xlink:href="https://evil.com/sprite.svg#icon" width="20" height="20"/>
            <use xlink:href="data:image/svg+xml;base64,PHN2Zz4=" width="20" height="20"/>
            <use xlink:href="#local-sym" width="20" height="20"/>
            <image xlink:href="data:image/png;base64,AAAA" width="10" height="10"/>
            <rect style="fill: \75rl(https://evil.com/x.png); stroke: #222" width="10" height="10"/>
            <rect style="fill: url(#g1)" width="10" height="10"/>
        </svg>"##;
        let (clean_bytes, _, _) = sanitize_svg(dirty).expect("sanitize");
        let clean = String::from_utf8(clean_bytes).expect("utf8");
        let lower = clean.to_ascii_lowercase();
        assert!(!lower.contains("<animate"));
        assert!(!lower.contains("<set"));
        assert!(!lower.contains("https://evil.com"));
        assert!(!lower.contains("data:image/svg+xml"));
        assert!(!lower.contains("\\75rl"));
        assert!(lower.contains("xlink:href=\"#local-sym\""));
        assert!(lower.contains("xlink:href=\"data:image/png;base64,aaaa\""));
        assert!(lower.contains("stroke: #222"));
        assert!(lower.contains("fill: url(#g1)"));
    }

    #[test]
    fn rejects_oversized_svg_dimensions() {
        let huge = br#"<svg xmlns="http://www.w3.org/2000/svg" width="50000" height="50000"><rect width="10" height="10"/></svg>"#;
        assert!(sanitize_svg(huge).is_err());
    }
    #[test]
    fn rejects_deeply_nested_svg_and_image_set_css() {
        let mut deep =
            String::from("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\">");
        for _ in 0..300 {
            deep.push_str("<g>");
        }
        for _ in 0..300 {
            deep.push_str("</g>");
        }
        deep.push_str("</svg>");
        assert!(
            sanitize_svg(deep.as_bytes()).is_err(),
            "deep nesting rejected"
        );

        let dirty = br#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">
            <rect style="fill: image-set(url(https://evil.com/x.png) 1x); stroke: #111" width="5" height="5"/>
            <rect style="fill: cross-fade(url(#a), url(#b), 50%)" width="5" height="5"/>
            <rect fill="paint(worklet)" width="5" height="5"/>
        </svg>"#;
        let (clean, _, _) = sanitize_svg(dirty).expect("sanitize");
        let clean = String::from_utf8(clean).unwrap().to_ascii_lowercase();
        assert!(!clean.contains("image-set"));
        assert!(!clean.contains("cross-fade"));
        assert!(!clean.contains("paint("));
        assert!(!clean.contains("evil.com"));
        assert!(clean.contains("stroke: #111"));
    }

    #[test]
    fn decodes_utf16_svg_and_converts_absolute_units() {
        let text = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1in\" height=\"72pt\"><rect width=\"5\" height=\"5\"/></svg>";
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in text.encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        let (_, w, h) = sanitize_svg(&utf16).expect("utf16 svg");
        assert_eq!((w, h), (96, 96));
    }

    const SVG_BODY: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30" viewBox="0 0 40 30"><rect width="40" height="30" fill="#3366cc"/></svg>"##;

    #[test]
    fn accepts_exported_svgs_whose_prolog_carries_an_entity_free_doctype() {
        let (baseline, _, _) = sanitize_svg(SVG_BODY.as_bytes()).expect("svg without doctype");
        let prologs = [
            // Inkscape / Illustrator / Graphviz / matplotlib.
            concat!(
                "<?xml version=\"1.0\" encoding=\"UTF-8\" standalone=\"no\"?>\n",
                "<!-- Generator: Adobe Illustrator 16.0.0, SVG Export Plug-In -->\n",
                "<!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\" ",
                "\"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd\">\n",
            ),
            "<!DOCTYPE svg>\n",
            "\u{feff}<?xml version=\"1.0\"?>\r\n<!doctype svg SYSTEM 'svg11.dtd'>\r\n",
            // An internal subset is fine as long as it declares no entities; `>` and `]`
            // inside quotes must not end the declaration early.
            "<!DOCTYPE svg [\n  <!ATTLIST svg note CDATA \"a > b ] c\">\n]>\n",
        ];
        for prolog in prologs {
            let doc = format!("{prolog}{SVG_BODY}");
            let (clean, w, h) = sanitize_svg(doc.as_bytes())
                .unwrap_or_else(|e| panic!("{prolog:?} must open: {e:?}"));
            assert_eq!((w, h), (40, 30), "{prolog:?}");
            assert_eq!(
                clean, baseline,
                "{prolog:?} must sanitize to the same bytes"
            );
            let lower = String::from_utf8(clean).unwrap().to_ascii_lowercase();
            assert!(!lower.contains("doctype"));
        }

        // UTF-16 input goes through the same prolog handling after decoding.
        let doc =
            format!("<!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\" \"svg11.dtd\">{SVG_BODY}");
        let mut utf16 = vec![0xFF, 0xFE];
        for unit in doc.encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(sanitize_svg(&utf16).expect("utf16 doctype").0, baseline);
    }

    #[test]
    fn keeps_rejecting_doctypes_that_declare_entities() {
        let payloads = [
            // External entity (XXE).
            r#"<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///c:/windows/win.ini">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&xxe;</text></svg>"#,
            // Nested internal entities ("billion laughs").
            r#"<!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;&a;&a;&a;"><!ENTITY c "&b;&b;&b;&b;&b;&b;&b;&b;">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text>&c;</text></svg>"#,
            // Parameter entity pulling an external DTD.
            r#"<!DOCTYPE svg [<!ENTITY % ext SYSTEM "http://evil.example/x.dtd"> %ext;]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>"#,
            // Declared but unused entities are rejected as well: the DTD is never parsed.
            r#"<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "svg11.dtd" [<!ENTITY ns_ai "http://ns.adobe.com/AdobeIllustrator/10.0/">]><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>"#,
        ];
        for payload in payloads {
            assert!(
                matches!(strip_harmless_doctype(payload), Cow::Borrowed(_)),
                "entity-declaring DTD must be left for the parser to reject"
            );
            // A valid-but-entity-bearing file is unsupported, not corrupted:
            // the UI must not tell the user their Illustrator export is damaged.
            let err = sanitize_svg(payload.as_bytes()).expect_err("entity DTD rejected");
            assert_eq!(
                err.code,
                omniview_core::ErrorCode::UnsupportedFormat,
                "{payload}"
            );
        }
        // An entity reference with no declaration is the same boundary.
        let err = sanitize_svg(
            br##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:i="&ns_ai;" width="10" height="10"><rect fill="&brand;" width="5" height="5"/></svg>"##,
        )
        .expect_err("undeclared entity rejected");
        assert_eq!(err.code, omniview_core::ErrorCode::UnsupportedFormat);
    }

    #[test]
    fn illustrator_export_without_entities_opens_and_drops_metadata() {
        // Typical entity-free Illustrator output: generator comment, public
        // DOCTYPE, Adobe namespaces, RDF metadata, entity-free gradient refs.
        let doc = concat!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n",
            "<!-- Generator: Adobe Illustrator 28.0.0, SVG Export Plug-In -->\n",
            "<!DOCTYPE svg PUBLIC \"-//W3C//DTD SVG 1.1//EN\" ",
            "\"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd\">\n",
            "<svg xmlns=\"http://www.w3.org/2000/svg\" ",
            "xmlns:xlink=\"http://www.w3.org/1999/xlink\" ",
            "xmlns:i=\"http://ns.adobe.com/AdobeIllustrator/10.0/\" ",
            "width=\"100px\" height=\"50px\" viewBox=\"0 0 100 50\">",
            "<metadata><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">",
            "<rdf:Description rdf:about=\"\"/></rdf:RDF></metadata>",
            "<defs><linearGradient id=\"g\" gradientUnits=\"userSpaceOnUse\">",
            "<stop offset=\"0\" stop-color=\"#3366CC\"/></linearGradient></defs>",
            "<rect i:layer=\"yes\" fill=\"url(#g)\" width=\"100\" height=\"50\"/>",
            "</svg>",
        );
        let (clean, w, h) = sanitize_svg(doc.as_bytes()).expect("illustrator svg opens");
        assert_eq!((w, h), (100, 50));
        let clean = String::from_utf8(clean).unwrap();
        assert!(clean.contains("fill=\"url(#g)\""), "{clean}");
        assert!(clean.contains("linearGradient"), "{clean}");
        assert!(!clean.to_ascii_lowercase().contains("metadata"), "{clean}");
        assert!(!clean.contains("i:layer"), "{clean}");
        assert!(!clean.to_ascii_lowercase().contains("doctype"), "{clean}");
    }

    #[test]
    fn blocks_external_references_in_every_channel() {
        let dirty = br##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10">
            <style>@font-face { font-family: X; src: url(https://evil.example/f.woff2); }
                   @import 'https://evil.example/x.css';
                   .a { fill: url(file:///etc/passwd); stroke: #111; }</style>
            <image href="//evil.example/track.png" width="5" height="5"/>
            <image href="file:///c:/secret.png" width="5" height="5"/>
            <image href="data:image/png,%3Csvg%20onload%3Dalert(1)%3E" width="5" height="5"/>
            <image href="data:image/png;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+" width="5" height="5"/>
            <use href="sprite.svg#icon" width="5" height="5"/>
            <rect class="a" clip-path="url(https://evil.example/c.svg#c)" width="5" height="5"/>
        </svg>"##;
        let (clean, _, _) = sanitize_svg(dirty).expect("sanitize");
        let lower = String::from_utf8(clean).unwrap().to_ascii_lowercase();
        assert!(!lower.contains("evil.example"), "{lower}");
        assert!(!lower.contains("file://"), "{lower}");
        assert!(!lower.contains("@font-face"), "{lower}");
        assert!(!lower.contains("@import"), "{lower}");
        assert!(!lower.contains("sprite.svg"), "{lower}");
        // Non-base64 data payloads are dropped; a base64 raster payload is
        // retained verbatim (inert as an <img> raster, never sniffed markup).
        assert!(!lower.contains("%3csvg"), "{lower}");
        assert!(
            lower.contains("data:image/png;base64,phn2zybvbmxvy"),
            "{lower}"
        );
        assert!(lower.contains("stroke: #111"), "{lower}");
    }

    #[test]
    fn foreign_namespace_attrs_cannot_duplicate_or_flatten() {
        let dirty = br##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:foo="http://evil.example/ns" width="10" height="10">
            <rect fill="#111111" foo:fill="#222222" foo:href="https://evil.example/x" width="5" height="5"/>
            <text xml:space="preserve" foo:space="default">x</text>
        </svg>"##;
        let (clean, _, _) = sanitize_svg(dirty).expect("sanitize");
        let clean = String::from_utf8(clean).unwrap();
        assert_eq!(clean.matches("fill=").count(), 1, "{clean}");
        assert!(clean.contains("fill=\"#111111\""), "{clean}");
        assert!(!clean.contains("evil.example"), "{clean}");
        assert!(clean.contains("xml:space=\"preserve\""), "{clean}");
        // Output must stay well-formed XML.
        assert!(Document::parse(&clean).is_ok(), "{clean}");
    }

    #[test]
    fn canonicalizes_tag_and_attribute_case() {
        let dirty = br##"<SVG xmlns="http://www.w3.org/2000/svg" WIDTH="40" HEIGHT="30" viewbox="0 0 40 30"><DEFS><LINEARGRADIENT ID="g" GRADIENTUNITS="userSpaceOnUse"><STOP offset="0" stop-color="#111"/></LINEARGRADIENT></DEFS><RECT fill="url(#g)" width="40" height="30"/></SVG>"##;
        let (clean, w, h) = sanitize_svg(dirty).expect("sanitize");
        assert_eq!((w, h), (40, 30));
        let clean = String::from_utf8(clean).unwrap();
        assert!(clean.starts_with("<svg "), "{clean}");
        assert!(clean.contains("viewBox=\"0 0 40 30\""), "{clean}");
        assert!(clean.contains("<linearGradient"), "{clean}");
        assert!(clean.contains("gradientUnits="), "{clean}");
        assert!(clean.contains("<rect"), "{clean}");
    }

    #[test]
    fn rejects_node_floods_and_malformed_xml() {
        let mut flood =
            String::from("<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\">");
        for _ in 0..(MAX_SVG_NODES + 1) {
            flood.push_str("<rect/>");
        }
        flood.push_str("</svg>");
        assert!(
            sanitize_svg(flood.as_bytes()).is_err(),
            "node flood rejected"
        );
        assert!(
            sanitize_svg(b"<svg><rect></svg>").is_err(),
            "malformed rejected"
        );
        assert!(
            sanitize_svg(b"<html><body>x</body></html>").is_err(),
            "non-svg root rejected"
        );
    }

    #[test]
    fn preserves_parentheses_in_non_css_attrs_and_tracks_quotes_in_depth_check() {
        let mut svg = String::from(
            r#"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" id="Layer (1)">"#,
        );
        for i in 0..140 {
            svg.push_str(&format!(
                r#"<rect id="r{i}" data-expr="a > b" width="1" height="1" font-family="Times (Bold)"/>"#
            ));
        }
        svg.push_str("</svg>");
        let (clean, w, h) = sanitize_svg(svg.as_bytes()).expect("valid svg");
        assert_eq!((w, h), (10, 10));
        let clean = String::from_utf8(clean).unwrap();
        assert!(clean.contains(r#"id="Layer (1)""#), "{clean}");
        assert!(clean.contains(r#"font-family="Times (Bold)""#), "{clean}");
    }

    #[test]
    fn doctype_stripping_only_touches_the_prolog() {
        // Text that merely looks like a DOCTYPE inside the document is content, not prolog.
        let body = r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><desc><![CDATA[<!DOCTYPE svg>]]></desc><rect width="5" height="5"/></svg>"##;
        assert!(matches!(strip_harmless_doctype(body), Cow::Borrowed(_)));
        assert!(sanitize_svg(body.as_bytes()).is_ok());

        // Malformed prologs are left untouched for the parser to judge.
        for broken in [
            "<!DOCTYPE svg PUBLIC \"unterminated",
            "<!DOCTYPEsvg><svg/>",
            "<?xml version=\"1.0\"",
            "<!-- never closed <!DOCTYPE svg><svg/>",
        ] {
            assert!(matches!(strip_harmless_doctype(broken), Cow::Borrowed(_)));
        }
    }
}
