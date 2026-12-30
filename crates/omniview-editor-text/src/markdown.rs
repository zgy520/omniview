use math_core::{LatexToMathML, MathCoreConfig, MathDisplay};
use omniview_core::EditorRenderMarkdownResult;
use pulldown_cmark::{html, Event, Options, Parser, Tag};
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

fn math_converter() -> &'static LatexToMathML {
    static CONV: OnceLock<LatexToMathML> = OnceLock::new();
    CONV.get_or_init(|| {
        LatexToMathML::new(MathCoreConfig::default(), Vec::new()).unwrap_or_default()
    })
}

fn push_mapped_lines(out: &mut String, line_map: &mut Vec<u32>, text: &str, orig_line: u32) {
    if text.is_empty() {
        return;
    }
    if out.is_empty() || out.ends_with('\n') {
        line_map.push(orig_line);
    }
    let bytes = text.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' && i + 1 < bytes.len() {
            line_map.push(orig_line);
        }
    }
    out.push_str(text);
}

fn expand_math_segments(source: &str) -> (String, Vec<u32>) {
    let mut out = String::with_capacity(source.len());
    // Maps 0-based expanded line index -> 1-based original source line number.
    let mut line_map: Vec<u32> = Vec::new();
    let mut in_fence = false;
    let mut pending_block: Option<(u32, String)> = None;

    for (idx, raw_line) in source.split_inclusive('\n').enumerate() {
        let orig_line = (idx + 1) as u32;
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            if pending_block.is_none() {
                in_fence = !in_fence;
            }
            push_mapped_lines(&mut out, &mut line_map, raw_line, orig_line);
            continue;
        }
        if in_fence {
            push_mapped_lines(&mut out, &mut line_map, raw_line, orig_line);
            continue;
        }
        if let Some((start_line, ref mut buf)) = pending_block {
            if trimmed == "$$" {
                let latex = buf.trim();
                let rendered = math_converter()
                    .convert_with_local_state(latex, MathDisplay::Block)
                    .map(|r| r.mathml)
                    .unwrap_or_else(|_| format!("<code>{}</code>", escape_html_basic(latex)));
                push_mapped_lines(&mut out, &mut line_map, "\n\n", start_line);
                push_mapped_lines(&mut out, &mut line_map, &rendered, start_line);
                push_mapped_lines(&mut out, &mut line_map, "\n\n", orig_line);
                pending_block = None;
            } else {
                buf.push_str(raw_line);
            }
            continue;
        }
        if trimmed == "$$" {
            pending_block = Some((orig_line, String::new()));
            continue;
        }
        if trimmed.starts_with("$$") && trimmed.ends_with("$$") && trimmed.len() > 4 {
            let latex = trimmed[2..trimmed.len() - 2].trim();
            let rendered = math_converter()
                .convert_with_local_state(latex, MathDisplay::Block)
                .map(|r| r.mathml)
                .unwrap_or_else(|_| format!("<code>{}</code>", escape_html_basic(latex)));
            push_mapped_lines(&mut out, &mut line_map, &rendered, orig_line);
            push_mapped_lines(&mut out, &mut line_map, "\n", orig_line);
            continue;
        }
        let expanded_line = expand_inline_math(raw_line);
        push_mapped_lines(&mut out, &mut line_map, &expanded_line, orig_line);
    }
    if let Some((start_line, unclosed)) = pending_block {
        push_mapped_lines(&mut out, &mut line_map, "$$\n", start_line);
        push_mapped_lines(&mut out, &mut line_map, &unclosed, start_line);
    }
    (out, line_map)
}

fn expand_inline_math(line: &str) -> String {
    if !line.contains('$') {
        return line.to_string();
    }
    let bytes = line.as_bytes();
    let mut out = String::with_capacity(line.len());
    let mut i = 0usize;
    let mut in_code = false;
    while i < bytes.len() {
        if bytes[i] == b'`' {
            in_code = !in_code;
            out.push('`');
            i += 1;
            continue;
        }
        if !in_code && bytes[i] == b'$' && (i == 0 || bytes[i - 1] != b'\\') {
            if let Some(rel_end) = line[i + 1..].find('$') {
                let expr = &line[i + 1..i + 1 + rel_end];
                if !expr.is_empty()
                    && !expr.starts_with(' ')
                    && !expr.ends_with(' ')
                    && !expr.contains('`')
                {
                    if let Ok(mml) =
                        math_converter().convert_with_local_state(expr, MathDisplay::Inline)
                    {
                        out.push_str(&mml.mathml);
                        i = i + 1 + rel_end + 1;
                        continue;
                    }
                }
            }
        }
        let ch = line[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn escape_html_basic(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn line_number_at_offset(line_starts: &[usize], offset: usize) -> u32 {
    match line_starts.binary_search(&offset) {
        Ok(idx) => (idx + 1) as u32,
        Err(idx) => idx.max(1) as u32,
    }
}

fn build_sanitizer() -> &'static ammonia::Builder<'static> {
    static SANITIZER: OnceLock<ammonia::Builder<'static>> = OnceLock::new();
    SANITIZER.get_or_init(|| {
        let mut builder = ammonia::Builder::default();
        let math_tags: HashSet<&'static str> = [
            "math",
            "mrow",
            "mi",
            "mn",
            "mo",
            "msup",
            "msub",
            "msubsup",
            "mfrac",
            "msqrt",
            "mroot",
            "mtable",
            "mtr",
            "mtd",
            "mtext",
            "mspace",
            "mover",
            "munder",
            "munderover",
            "semantics",
            "annotation",
            "input",
        ]
        .into_iter()
        .collect();
        builder.add_tags(math_tags);
        builder.add_generic_attributes(["data-source-line", "class"]);
        let mut tag_attrs: HashMap<&'static str, HashSet<&'static str>> = HashMap::new();
        builder.add_tag_attributes("input", ["type", "checked", "disabled"]);
        builder.attribute_filter(|element, attribute, value| {
            if element == "input" && attribute == "type" {
                return (value.eq_ignore_ascii_case("checkbox")).then_some("checkbox".into());
            }
            Some(value.into())
        });
        tag_attrs.insert("math", ["xmlns", "display"].into_iter().collect());
        tag_attrs.insert("annotation", ["encoding"].into_iter().collect());
        for (tag, attrs) in tag_attrs {
            builder.add_tag_attributes(tag, attrs);
        }
        builder.url_schemes(["http", "https", "mailto"].into_iter().collect());
        builder
    })
}

/// Renders Markdown into sanitized HTML with `data-source-line` markers on
/// top-level block elements for editor ↔ preview synchronized scrolling.
pub fn render_markdown_preview(content: &str) -> EditorRenderMarkdownResult {
    let (expanded, line_map) = expand_math_segments(content);
    let mut line_starts = vec![0usize];
    for (idx, b) in expanded.bytes().enumerate() {
        if b == b'\n' {
            line_starts.push(idx + 1);
        }
    }

    let opts = Options::ENABLE_TABLES
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS;

    let mut raw_html = String::with_capacity(expanded.len().saturating_mul(2));
    let mut block_count = 0u32;
    let mut depth = 0usize;
    let mut wrapped_top_block = false;
    let mut events: Vec<Event<'_>> = Vec::new();

    for (ev, range) in Parser::new_ext(&expanded, opts).into_offset_iter() {
        match &ev {
            Event::Start(tag) => {
                let is_top_block = depth == 0
                    && matches!(
                        tag,
                        Tag::Paragraph
                            | Tag::Heading { .. }
                            | Tag::BlockQuote(_)
                            | Tag::CodeBlock(_)
                            | Tag::List(_)
                            | Tag::Table(_)
                    );
                if is_top_block {
                    let expanded_line = line_number_at_offset(&line_starts, range.start);
                    let line = line_map
                        .get((expanded_line.saturating_sub(1)) as usize)
                        .copied()
                        .unwrap_or(expanded_line);
                    block_count = block_count.saturating_add(1);
                    html::push_html(&mut raw_html, events.drain(..));
                    raw_html.push_str(&format!("<div data-source-line=\"{line}\">"));
                    wrapped_top_block = true;
                    depth += 1;
                    events.push(ev);
                    continue;
                }
                depth += 1;
            }
            Event::End(_) if depth > 0 => {
                depth -= 1;
                events.push(ev);
                if depth == 0 && wrapped_top_block {
                    html::push_html(&mut raw_html, events.drain(..));
                    raw_html.push_str("</div>");
                    wrapped_top_block = false;
                }
                continue;
            }
            _ => {}
        }
        events.push(ev);
    }
    html::push_html(&mut raw_html, events.drain(..));

    let clean_html = build_sanitizer().clean(&raw_html).to_string();
    EditorRenderMarkdownResult {
        html: clean_html,
        block_count,
    }
}
