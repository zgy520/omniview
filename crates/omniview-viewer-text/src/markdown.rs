use omniview_core::CancelToken;
use pulldown_cmark::{
    html, BlockQuoteKind, CodeBlockKind, CowStr, Event, LinkType, Options, Parser, Tag, TagEnd,
};

mod autolink;
pub mod chunk;
mod footnotes;
mod math;
mod sanitize;
mod slug;
mod source_map;

/// Events between cancellation checks while rendering.
const CANCEL_CHECK_INTERVAL: usize = 1024;

/// Link target substituted for unsafe URLs (`javascript:` …); the reader ignores it.
const BLOCKED_HREF: &str = "#blocked-unsafe-url";

/// Scheme of safe local relative image paths, hydrated by the reader via `omniview-asset://`.
const LOCAL_IMAGE_SCHEME: &str = "omniview-md-rel";

/// Most parent folders (`../`) a local image path may climb; the drive or share root still
/// bounds it when the image is read (see ADR-004).
pub(crate) const MAX_IMAGE_PARENT_LEVELS: usize = 64;

/// Renders Markdown to XSS-safe HTML:
/// - Keeps raw HTML only through a strict whitelist (`<details>`, `<kbd>`, `<sup>`, aligned
///   images …): scripts, event handlers, styles, embeds and unsafe URL schemes are removed, and
///   author ids are namespaced (`ov-md-user-*`).
/// - Never lets a remote image load by itself: its URL travels in `data-md-remote-src` until
///   the reader opts in.
/// - Turns bare URLs, `www.` hosts and e-mail addresses into links (GFM autolink literals).
/// - Renders LaTeX math (`$…$`, `$$…$$`, `` $`…`$ ``, ```` ```math ````) as MathML Core; a
///   formula that can not be converted keeps its source, marked `data-md-math-error`.
/// - Parses leading YAML frontmatter into a clean read-only metadata card.
/// - Enables GFM tables, strikethrough, tasklists, footnotes, and GitHub Alerts (`> [!NOTE]`).
/// - Injects deterministic heading IDs (`ov-md-h-{n}`) plus GitHub-compatible slugs
///   (`data-md-slug`) for client-side TOC & anchor navigation.
/// - Emits alerts as structure only (`data-md-alert`); the UI fills in localized titles.
/// - Moves footnotes into a GitHub-style end section with namespaced ids and back-links.
/// - Tags block elements outside footnotes with their 0-based source line (`data-source-line`),
///   in document order, for reading-position memory and source/reader sync.
/// - Rewrites safe local relative image paths (parent folders included) to `omniview-md-rel://`
///   for `omniview-asset://` hydration.
pub fn render_markdown_safe(source: &str) -> String {
    render(source, None, false).unwrap_or_default()
}

/// [`render_markdown_safe`] that gives up and returns `None` once `cancel` is set.
pub fn render_markdown_cancellable(source: &str, cancel: &CancelToken) -> Option<String> {
    render(source, Some(cancel), false)
}

/// `force_whole_sanitize` sanitizes the whole document instead of the raw-HTML regions only
/// (the reference behaviour region sanitizing is tested against).
fn render(
    source: &str,
    cancel: Option<&CancelToken>,
    force_whole_sanitize: bool,
) -> Option<String> {
    render_at_line(source, cancel, force_whole_sanitize, 0, None)
}

/// Whole-document context for rendering one indexed chunk (`MD-02`).
#[derive(Debug, Clone, Default)]
pub(crate) struct ChunkRenderContext {
    headings: Vec<chunk::MdHeadingIndex>,
    footnotes: footnotes::FootnoteContext,
    math: math::MathContext,
}

fn render_at_line(
    source: &str,
    cancel: Option<&CancelToken>,
    force_whole_sanitize: bool,
    first_line: usize,
    chunk_ctx: Option<&ChunkRenderContext>,
) -> Option<String> {
    let indexed_headings = chunk_ctx.map(|c| c.headings.as_slice());
    let clean_source = source.strip_prefix('\u{FEFF}').unwrap_or(source);
    let (frontmatter_html, body) = if first_line == 0 {
        extract_yaml_frontmatter(clean_source)
    } else {
        (String::new(), source)
    };
    // `body` is a suffix of `source`, so its offsets shift by a constant into source lines.
    let line_index = source_map::LineIndex::new(source);
    let body_offset = source.len() - body.len();

    let options = Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_GFM
        | Options::ENABLE_MATH;

    let mut heading_idx: usize = 0;
    let mut slugs = slug::SlugRegistry::default();
    // Index of the open heading's start event in `transformed`, plus its collected text.
    let mut open_heading: Option<(usize, String)> = None;
    let mut alert_stack: Vec<Option<BlockQuoteKind>> = Vec::new();
    // Footnote definitions move to the end of the document, so their blocks get no source line.
    let mut footnote_depth: usize = 0;
    // Whether each open table got a line-tagged wrapper.
    let mut table_wraps: Vec<bool> = Vec::new();
    let mut transformed: Vec<Event<'_>> = Vec::new();
    // Raw HTML is sanitized region by region: a region is a run of complete top-level blocks
    // from the block holding the first raw tag until the raw tags are balanced again.
    let mut regions = RawRegions::default();
    // Open tags of any kind, to find top-level block boundaries.
    let mut tag_depth: usize = 0;
    // A text run is linkified as a whole: the parser may split it into several events.
    let mut pending_text: Vec<CowStr<'_>> = Vec::new();
    // Contexts whose text never becomes an autolink: links/image alt text, code blocks and
    // raw `<a>` / `<code>`-like elements.
    let mut link_depth: usize = 0;
    let mut code_block_depth: usize = 0;
    let mut raw_no_link_depth: usize = 0;
    let mut remote_image: Option<RemoteImage<'_>> = None;
    // An open ```` ```math ```` block: its source line and the formula collected so far.
    let mut math_block: Option<(Option<usize>, String)> = None;
    // Formulas are converted together after the loop (document-wide numbering, references and
    // macros); until then each one holds an empty placeholder event at `formula_slots[i]`.
    let mut formulas: Vec<(String, math::FormulaKind)> = Vec::new();
    let mut formula_slots: Vec<usize> = Vec::new();

    for (index, (event, range)) in Parser::new_ext(body, options)
        .into_offset_iter()
        .enumerate()
    {
        if index % CANCEL_CHECK_INTERVAL == 0 && cancel.is_some_and(CancelToken::is_cancelled) {
            return None;
        }
        // Region bookkeeping happens between events: here every event before this one is
        // fully written, and `tag_depth` is still the depth after the previous event.
        if tag_depth == 0 {
            regions.top_block_ended(transformed.len());
            if matches!(event, Event::Start(_) | Event::Rule) {
                regions.top_block_started(transformed.len());
            }
        }
        match &event {
            Event::Start(_) => tag_depth += 1,
            Event::End(_) => tag_depth = tag_depth.saturating_sub(1),
            _ => {}
        }
        // A remote image collapses into one tag carrying its alt text.
        if let Some(image) = remote_image.as_mut() {
            if image.absorb(&event) {
                if let Some(done) = remote_image.take() {
                    transformed.push(done.into_event());
                }
            }
            continue;
        }
        if let Some((_, tex)) = math_block.as_mut() {
            match event {
                Event::Text(text) => tex.push_str(&text),
                Event::End(TagEnd::CodeBlock) => {
                    if let Some((line, tex)) = math_block.take() {
                        formulas.push((tex, math::FormulaKind::Block(line)));
                        formula_slots.push(transformed.len());
                        transformed.push(Event::Html(CowStr::Borrowed("")));
                    }
                }
                _ => {}
            }
            continue;
        }
        if !matches!(event, Event::Text(_)) {
            flush_text(&mut pending_text, &mut transformed);
        }
        let source_line = (footnote_depth == 0)
            .then(|| first_line + line_index.line_of(body_offset + range.start));
        match event {
            Event::Html(raw) => {
                regions.raw_html(&raw, footnote_depth > 0);
                transformed.push(Event::Html(raw));
            }
            Event::InlineHtml(raw) => {
                regions.raw_html(&raw, footnote_depth > 0);
                raw_no_link_depth = track_raw_no_link(&raw, raw_no_link_depth);
                transformed.push(Event::InlineHtml(raw));
            }
            Event::Text(text) => {
                if let Some((_, heading_text)) = open_heading.as_mut() {
                    heading_text.push_str(&text);
                }
                if link_depth == 0 && code_block_depth == 0 && raw_no_link_depth == 0 {
                    pending_text.push(text);
                } else {
                    flush_text(&mut pending_text, &mut transformed);
                    transformed.push(Event::Text(text));
                }
            }
            Event::Code(code) => {
                if let Some((_, heading_text)) = open_heading.as_mut() {
                    heading_text.push_str(&code);
                }
                transformed.push(Event::Code(code));
            }
            Event::SoftBreak => {
                if let Some((_, heading_text)) = open_heading.as_mut() {
                    heading_text.push('\n');
                }
                transformed.push(Event::SoftBreak);
            }
            Event::Rule => match source_line {
                Some(line) => transformed.push(Event::Html(CowStr::from(format!(
                    "<hr data-source-line=\"{line}\" />\n"
                )))),
                None => transformed.push(Event::Rule),
            },
            Event::Start(Tag::FootnoteDefinition(label)) => {
                footnote_depth += 1;
                transformed.push(Event::Start(Tag::FootnoteDefinition(label)));
            }
            Event::End(TagEnd::FootnoteDefinition) => {
                footnote_depth = footnote_depth.saturating_sub(1);
                transformed.push(Event::End(TagEnd::FootnoteDefinition));
            }
            Event::Start(Tag::Table(alignments)) => {
                table_wraps.push(source_line.is_some());
                if let Some(line) = source_line {
                    transformed.push(Event::Html(CowStr::from(format!(
                        r#"<div class="ov-md-table-wrap" data-source-line="{line}">"#
                    ))));
                }
                transformed.push(Event::Start(Tag::Table(alignments)));
            }
            Event::End(TagEnd::Table) => {
                transformed.push(Event::End(TagEnd::Table));
                if table_wraps.pop().unwrap_or(false) {
                    transformed.push(Event::Html(CowStr::from("</div>\n")));
                }
            }
            Event::Start(Tag::BlockQuote(kind)) => {
                alert_stack.push(kind);
                if let Some(alert_kind) = kind {
                    let cls = alert_kind_class(alert_kind);
                    let line_attr = source_line
                        .map(|line| format!(r#" data-source-line="{line}""#))
                        .unwrap_or_default();
                    transformed.push(Event::Html(CowStr::from(format!(
                        r#"<div class="ov-md-alert ov-md-alert-{cls}" data-testid="md-alert-{cls}" data-md-alert="{cls}" role="note"{line_attr}><div class="ov-md-alert-title" data-md-alert-title="{cls}"></div>"#
                    ))));
                } else {
                    push_block_start(&mut transformed, Tag::BlockQuote(None), source_line);
                }
            }
            Event::End(TagEnd::BlockQuote(_)) => {
                let kind = alert_stack.pop().flatten();
                if kind.is_some() {
                    transformed.push(Event::Html(CowStr::from("</div>")));
                } else {
                    transformed.push(Event::End(TagEnd::BlockQuote(None)));
                }
            }
            Event::Start(Tag::Heading {
                level,
                classes,
                mut attrs,
                ..
            }) => {
                // Appended shared definitions must not claim another chunk's anchors.
                let number = match indexed_headings {
                    Some(headings) => headings.get(heading_idx).map(|h| h.heading_index),
                    None => Some(heading_idx),
                };
                let id = number.map(|n| CowStr::from(format!("ov-md-h-{n}")));
                if let Some(line) = source_line {
                    attrs.push((
                        CowStr::from("data-source-line"),
                        Some(CowStr::from(line.to_string())),
                    ));
                }
                open_heading = Some((transformed.len(), String::new()));
                transformed.push(Event::Start(Tag::Heading {
                    level,
                    id,
                    classes,
                    attrs,
                }));
            }
            Event::End(TagEnd::Heading(level)) => {
                if let Some((start_idx, heading_text)) = open_heading.take() {
                    let slug = match indexed_headings {
                        Some(headings) => headings.get(heading_idx).map(|h| h.slug.clone()),
                        None => Some(slugs.unique(&heading_text)),
                    };
                    heading_idx += 1;
                    if let (Some(slug), Some(Event::Start(Tag::Heading { attrs, .. }))) =
                        (slug, transformed.get_mut(start_idx))
                    {
                        attrs.push((CowStr::from("data-md-slug"), Some(CowStr::from(slug))));
                    }
                }
                transformed.push(Event::End(TagEnd::Heading(level)));
            }
            Event::Start(Tag::Link {
                link_type,
                dest_url,
                title,
                id,
            }) => {
                link_depth += 1;
                let safe_dest = if is_safe_url(&dest_url) {
                    dest_url
                } else {
                    BLOCKED_HREF.into()
                };
                transformed.push(Event::Start(Tag::Link {
                    link_type,
                    dest_url: safe_dest,
                    title,
                    id,
                }));
            }
            Event::End(TagEnd::Link) => {
                link_depth = link_depth.saturating_sub(1);
                transformed.push(Event::End(TagEnd::Link));
            }
            Event::Start(Tag::Image {
                link_type,
                dest_url,
                title,
                id,
            }) => {
                if is_remote_image_url(&dest_url) {
                    remote_image = Some(RemoteImage::new(dest_url, title));
                    continue;
                }
                link_depth += 1;
                if let Some(local_src) = local_image_src(&dest_url) {
                    transformed.push(Event::Start(Tag::Image {
                        link_type,
                        dest_url: CowStr::from(local_src),
                        title,
                        id,
                    }));
                }
            }
            Event::End(TagEnd::Image) => {
                link_depth = link_depth.saturating_sub(1);
                transformed.push(Event::End(TagEnd::Image));
            }
            Event::InlineMath(tex) => {
                if math::is_prose(&tex) {
                    // Dollar amounts in CJK text stay text, delimiters included.
                    let literal = CowStr::from(format!("${tex}$"));
                    if let Some((_, heading_text)) = open_heading.as_mut() {
                        heading_text.push_str(&literal);
                    }
                    if link_depth == 0 && code_block_depth == 0 && raw_no_link_depth == 0 {
                        pending_text.push(literal);
                    } else {
                        transformed.push(Event::Text(literal));
                    }
                } else {
                    formulas.push((tex.into_string(), math::FormulaKind::Inline));
                    formula_slots.push(transformed.len());
                    transformed.push(Event::InlineHtml(CowStr::Borrowed("")));
                }
            }
            Event::DisplayMath(tex) => {
                formulas.push((tex.into_string(), math::FormulaKind::Display));
                formula_slots.push(transformed.len());
                transformed.push(Event::InlineHtml(CowStr::Borrowed("")));
            }
            Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(info)))
                if info
                    .split_whitespace()
                    .next()
                    .is_some_and(|lang| lang.eq_ignore_ascii_case("math")) =>
            {
                math_block = Some((source_line, String::new()));
            }
            Event::Start(tag @ (Tag::Paragraph | Tag::List(_) | Tag::Item | Tag::CodeBlock(_))) => {
                if matches!(tag, Tag::CodeBlock(_)) {
                    code_block_depth += 1;
                }
                push_block_start(&mut transformed, tag, source_line)
            }
            Event::End(TagEnd::CodeBlock) => {
                code_block_depth = code_block_depth.saturating_sub(1);
                transformed.push(Event::End(TagEnd::CodeBlock));
            }
            other => transformed.push(other),
        }
    }
    flush_text(&mut pending_text, &mut transformed);
    if let Some(unterminated) = remote_image.take() {
        transformed.push(unterminated.into_event());
    }
    // Filling the placeholders keeps every index, so region bounds stay valid.
    let rendered = math::render_formulas_ctx(&formulas, cancel, chunk_ctx.map(|c| &c.math))?;
    for (slot, html) in formula_slots.into_iter().zip(rendered) {
        if let Some(event) = transformed.get_mut(slot) {
            *event = match event {
                // A ```` ```math ```` block is a block: end it like other block output.
                Event::Html(_) => Event::Html(CowStr::from(html + "\n")),
                _ => Event::InlineHtml(CowStr::from(html)),
            };
        }
    }
    regions.finish(transformed.len());
    let sanitize_mode = if regions.bounds.is_empty() {
        SanitizeMode::None
    } else if regions.whole_document || force_whole_sanitize {
        SanitizeMode::Whole
    } else {
        SanitizeMode::Regions(regions.bounds.len())
    };
    let transformed = match sanitize_mode {
        SanitizeMode::Regions(_) => insert_region_markers(transformed, &regions.bounds),
        _ => transformed,
    };

    let (transformed, footnotes_html) =
        footnotes::relocate_footnotes_ctx(transformed, chunk_ctx.map(|c| &c.footnotes));

    let mut html_out = String::with_capacity(
        frontmatter_html.len()
            + footnotes_html.len()
            + body.len().saturating_mul(2).min(512 * 1024),
    );
    html_out.push_str(&frontmatter_html);
    html::push_html(&mut html_out, transformed.into_iter());
    html_out.push_str(&footnotes_html);
    if !matches!(sanitize_mode, SanitizeMode::None) && cancel.is_some_and(CancelToken::is_cancelled)
    {
        return None;
    }
    let html_out = match sanitize_mode {
        SanitizeMode::None => html_out,
        SanitizeMode::Whole => sanitize::sanitize_whole_document(&html_out),
        SanitizeMode::Regions(count) => sanitize::sanitize_regions(&html_out, count),
    };
    Some(html_out)
}

enum SanitizeMode {
    /// No raw HTML: the output is safe by construction.
    None,
    Whole,
    /// Only the given number of marked raw-HTML regions.
    Regions(usize),
}

/// Raw-HTML regions as `[start, end)` ranges of the transformed event list.
#[derive(Default)]
struct RawRegions {
    /// Event index where the current top-level block started.
    top_block_start: usize,
    /// Start of the open region, if any.
    open: Option<usize>,
    /// Raw elements left open by the raw HTML seen so far.
    raw_depth: usize,
    bounds: Vec<(usize, usize)>,
    /// Raw HTML inside a footnote definition, which moves to the end of the document: region
    /// bounds would not survive the move, so the whole document is sanitized.
    whole_document: bool,
}

impl RawRegions {
    fn top_block_started(&mut self, at: usize) {
        self.top_block_start = at;
    }

    fn raw_html(&mut self, raw: &str, in_footnote: bool) {
        self.whole_document |= in_footnote;
        if self.open.is_none() {
            // A region right after the previous one extends it.
            self.open = match self.bounds.last() {
                Some(&(start, end)) if end == self.top_block_start => {
                    self.bounds.pop();
                    Some(start)
                }
                _ => Some(self.top_block_start),
            };
        }
        self.raw_depth = sanitize::track_raw_depth(raw, self.raw_depth);
    }

    /// Called after each event that leaves no tag open.
    fn top_block_ended(&mut self, at: usize) {
        if self.raw_depth == 0 {
            if let Some(start) = self.open.take() {
                self.bounds.push((start, at));
            }
        }
    }

    fn finish(&mut self, at: usize) {
        if let Some(start) = self.open.take() {
            self.bounds.push((start, at));
        }
    }
}

/// `events` with a start marker before and an end marker after each region.
fn insert_region_markers<'a>(events: Vec<Event<'a>>, bounds: &[(usize, usize)]) -> Vec<Event<'a>> {
    let marker = |start: bool, index: usize| {
        Event::Html(CowStr::from(sanitize::region_marker(start, index)))
    };
    let mut out = Vec::with_capacity(events.len() + bounds.len() * 2);
    let mut next = 0usize;
    let mut open: Option<usize> = None;
    for (i, event) in events.into_iter().enumerate() {
        if let Some(region) = open.filter(|&region| bounds[region].1 == i) {
            out.push(marker(false, region));
            open = None;
        }
        if open.is_none() && next < bounds.len() && bounds[next].0 == i {
            out.push(marker(true, next));
            open = Some(next);
            next += 1;
        }
        out.push(event);
    }
    if let Some(region) = open {
        out.push(marker(false, region));
    }
    out
}

/// A remote image being collected: its URL, title and plain alt text.
struct RemoteImage<'a> {
    url: CowStr<'a>,
    title: CowStr<'a>,
    alt: String,
    /// Images nested in the alt text (CommonMark allows them; only their text counts).
    nested: usize,
}

impl<'a> RemoteImage<'a> {
    fn new(url: CowStr<'a>, title: CowStr<'a>) -> Self {
        Self {
            url,
            title,
            alt: String::new(),
            nested: 0,
        }
    }

    /// Takes the next event inside the image; returns `true` at the image's end.
    fn absorb(&mut self, event: &Event<'_>) -> bool {
        match event {
            Event::Start(Tag::Image { .. }) => self.nested += 1,
            Event::End(TagEnd::Image) if self.nested == 0 => return true,
            Event::End(TagEnd::Image) => self.nested -= 1,
            Event::Text(text) | Event::Code(text) => self.alt.push_str(text),
            Event::SoftBreak | Event::HardBreak => self.alt.push(' '),
            _ => {}
        }
        false
    }

    /// The image without `src`: nothing is fetched until the reader opts in.
    fn into_event(self) -> Event<'a> {
        let mut tag = format!(
            r#"<img {}="{}" alt="{}""#,
            sanitize::REMOTE_SRC_ATTR,
            escape_html(self.url.trim()),
            escape_html(&self.alt)
        );
        if !self.title.is_empty() {
            tag.push_str(&format!(r#" title="{}""#, escape_html(&self.title)));
        }
        tag.push_str(" />");
        Event::InlineHtml(CowStr::from(tag))
    }
}

/// Emits a pending text run, with bare URLs and e-mail addresses turned into links.
fn flush_text<'a>(pending: &mut Vec<CowStr<'a>>, out: &mut Vec<Event<'a>>) {
    let text = match pending.len() {
        0 => return,
        1 => pending.remove(0),
        _ => CowStr::from(
            pending
                .drain(..)
                .map(|t| t.into_string())
                .collect::<String>(),
        ),
    };
    let Some(segments) = autolink::split(&text) else {
        out.push(Event::Text(text));
        return;
    };
    for segment in segments {
        match segment {
            autolink::Segment::Text(plain) => {
                out.push(Event::Text(CowStr::from(plain.to_string())))
            }
            autolink::Segment::Url { text: label, href } => {
                push_link(out, LinkType::Autolink, href, label)
            }
            autolink::Segment::Email(address) => {
                push_link(out, LinkType::Email, address.to_string(), address)
            }
        }
    }
}

fn push_link<'a>(out: &mut Vec<Event<'a>>, link_type: LinkType, href: String, label: &str) {
    out.push(Event::Start(Tag::Link {
        link_type,
        dest_url: CowStr::from(href),
        title: CowStr::Borrowed(""),
        id: CowStr::Borrowed(""),
    }));
    out.push(Event::Text(CowStr::from(label.to_string())));
    out.push(Event::End(TagEnd::Link));
}

/// Tracks raw HTML elements whose text must not be linkified (`<a>`, `<code>`, `<pre>`,
/// `<kbd>`, `<samp>`), returning the new nesting depth.
fn track_raw_no_link(raw: &str, depth: usize) -> usize {
    let tag = raw.trim();
    let (closing, rest) = match tag.strip_prefix("</") {
        Some(rest) => (true, rest),
        None => match tag.strip_prefix('<') {
            Some(rest) => (false, rest),
            None => return depth,
        },
    };
    let name_len = rest.bytes().take_while(u8::is_ascii_alphanumeric).count();
    let name = rest[..name_len].to_ascii_lowercase();
    if !matches!(name.as_str(), "a" | "code" | "pre" | "kbd" | "samp") {
        depth
    } else if closing {
        depth.saturating_sub(1)
    } else if tag.ends_with("/>") {
        depth
    } else {
        depth + 1
    }
}

/// Pushes a block start, as line-tagged raw HTML when the block has a source line.
fn push_block_start<'a>(events: &mut Vec<Event<'a>>, tag: Tag<'a>, source_line: Option<usize>) {
    match source_line.and_then(|line| source_map::open_block_with_line(&tag, line)) {
        Some(open_html) => events.push(Event::Html(CowStr::from(open_html))),
        None => events.push(Event::Start(tag)),
    }
}

fn alert_kind_class(kind: BlockQuoteKind) -> &'static str {
    match kind {
        BlockQuoteKind::Note => "note",
        BlockQuoteKind::Tip => "tip",
        BlockQuoteKind::Important => "important",
        BlockQuoteKind::Warning => "warning",
        BlockQuoteKind::Caution => "caution",
    }
}

fn escape_html(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

fn extract_yaml_frontmatter(source: &str) -> (String, &str) {
    let rest = if let Some(r) = source.strip_prefix("---\r\n") {
        r
    } else if let Some(r) = source.strip_prefix("---\n") {
        r
    } else {
        return (String::new(), source);
    };

    // Find closing `---` delimiter within first 8 KiB
    let search_cap = rest.len().min(8192);
    let mut cursor = 0usize;
    let mut end_delim_start = None;
    let mut body_start = None;
    while cursor < search_cap {
        let line_end = rest[cursor..search_cap]
            .find('\n')
            .map(|rel| cursor + rel)
            .unwrap_or(search_cap);
        let line = rest[cursor..line_end].trim_end_matches('\r').trim();
        if line == "---" || line == "..." {
            end_delim_start = Some(cursor);
            body_start = Some(if line_end < rest.len() {
                line_end + 1
            } else {
                rest.len()
            });
            break;
        }
        if line_end >= search_cap {
            break;
        }
        cursor = line_end + 1;
    }

    let (Some(fm_end), Some(b_start)) = (end_delim_start, body_start) else {
        return (String::new(), source);
    };

    let fm_block = &rest[..fm_end];
    let mut pairs: Vec<(String, String)> = Vec::new();
    for raw_line in fm_block.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(item) = trimmed.strip_prefix("- ") {
            if let Some(last) = pairs.last_mut() {
                if !last.1.is_empty() {
                    last.1.push_str(", ");
                }
                last.1
                    .push_str(item.trim().trim_matches('"').trim_matches('\''));
            }
            continue;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim();
            if key.is_empty() || key.len() > 64 {
                continue;
            }
            let val = v.trim().trim_matches('"').trim_matches('\'');
            pairs.push((key.to_string(), val.to_string()));
        }
    }

    if pairs.is_empty() {
        return (String::new(), &rest[b_start..]);
    }

    // Frontmatter always opens the file (after an optional BOM), so it starts at line 0.
    let mut card = String::from(
        r#"<aside class="ov-md-frontmatter" data-testid="md-frontmatter" data-source-line="0">"#,
    );
    for (k, v) in pairs.into_iter().take(24) {
        if v.is_empty() {
            continue;
        }
        card.push_str(r#"<span class="ov-md-fm-item"><span class="ov-md-fm-key">"#);
        card.push_str(&escape_html(&k));
        card.push_str(r#"</span><span class="ov-md-fm-val">"#);
        card.push_str(&escape_html(&v));
        card.push_str("</span></span>");
    }
    card.push_str("</aside>");
    (card, &rest[b_start..])
}

fn is_safe_url(url: &str) -> bool {
    let trimmed = url.trim().to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.starts_with('#') || trimmed.starts_with('/') {
        return true;
    }
    if let Some((scheme, _)) = trimmed.split_once(':') {
        // Relative path containing ':' in query/fragment without scheme-like prefix is safe if '/' precedes ':'
        if scheme.contains('/') {
            return true;
        }
        return matches!(scheme, "http" | "https" | "mailto");
    }
    true
}

fn is_remote_image_url(url: &str) -> bool {
    let lower = url.trim().to_ascii_lowercase();
    lower.starts_with("http://") || lower.starts_with("https://")
}

/// `omniview-md-rel://` source for a safe local relative image path, lexically normalized so
/// that any `..` segments lead (`a/../../img/x.png` becomes `../img/x.png`); `None` for schemes,
/// absolute paths, encoded traversal or separators, `:` (an NTFS stream) and more than
/// [`MAX_IMAGE_PARENT_LEVELS`] parent folders. Whether the parents exist is checked on load.
fn local_image_src(url: &str) -> Option<String> {
    let trimmed = url.trim();
    // `:` also covers every scheme (`javascript:`, `data:`, `file:`, `C:`); remote images are
    // handled before this is called.
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains(':') {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    // Reject absolute paths, and percent-encoded separators or colons that a local adapter
    // would later decode into real ones (`..%5C..%5Csecret.png`).
    if trimmed.starts_with('/') || trimmed.starts_with('\\') {
        return None;
    }
    if ["%2f", "%5c", "%00", "%3a"]
        .iter()
        .any(|encoded| lower.contains(encoded))
    {
        return None;
    }
    let normalized = trimmed.replace('\\', "/");
    let mut parents = 0usize;
    let mut kept: Vec<&str> = Vec::new();
    for seg in normalized.split('/') {
        match seg {
            // `%2e` is decoded to `.` by every URL parser on the way.
            "." | "%2e" | "%2E" => {}
            ".." => {
                if kept.pop().is_none() {
                    parents += 1;
                }
            }
            _ => {
                // Encoded dots would turn into `..` only after this check.
                let seg_lower = seg.to_ascii_lowercase();
                if seg_lower == "%2e%2e" || seg_lower == "%2e." || seg_lower == ".%2e" {
                    return None;
                }
                kept.push(seg);
            }
        }
    }
    if parents > MAX_IMAGE_PARENT_LEVELS || kept.iter().all(|seg| seg.is_empty()) {
        return None;
    }
    Some(format!(
        "{LOCAL_IMAGE_SCHEME}://{}{}",
        "../".repeat(parents),
        kept.join("/")
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_raw_html_and_javascript_urls() {
        let md = "# Title\n\n## Section A\n\n<script>alert(1)</script>\n\n[xss](javascript:alert(1)) [ok](https://example.com)\n";
        let html = render_markdown_safe(md);
        assert!(!html.contains("<script>"));
        assert!(!html.contains("javascript:"));
        assert!(html.contains(
            r#"<h1 id="ov-md-h-0" data-source-line="0" data-md-slug="title">Title</h1>"#
        ));
        assert!(html.contains(
            r#"<h2 id="ov-md-h-1" data-source-line="2" data-md-slug="section-a">Section A</h2>"#
        ));
        assert!(html.contains("https://example.com"));
    }

    #[test]
    fn alerts_carry_kind_only_and_no_english_title() {
        let md = "> [!NOTE]\n> a\n\n> [!TIP]\n> b\n\n> [!IMPORTANT]\n> c\n\n> [!WARNING]\n> d\n\n> [!CAUTION]\n> e\n";
        let html = render_markdown_safe(md);
        for (kind, line) in [
            ("note", 0),
            ("tip", 3),
            ("important", 6),
            ("warning", 9),
            ("caution", 12),
        ] {
            assert!(
                html.contains(&format!(
                    r#"data-md-alert="{kind}" role="note" data-source-line="{line}"><div class="ov-md-alert-title" data-md-alert-title="{kind}"></div>"#
                )),
                "kind: {kind}\n{html}"
            );
        }
        for label in ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"] {
            assert!(!html.contains(label), "english title leaked: {label}");
        }
    }

    #[test]
    fn headings_get_github_slugs_with_duplicate_suffixes() {
        let md = "# Usage\n\n## my_section\n\n## Usage\n\n### `code` *and* text\n\nSetext\nheading\n---\n";
        let html = render_markdown_safe(md);
        assert!(html.contains(r#"id="ov-md-h-0" data-source-line="0" data-md-slug="usage""#));
        assert!(html.contains(r#"id="ov-md-h-1" data-source-line="2" data-md-slug="my_section""#));
        assert!(html.contains(r#"id="ov-md-h-2" data-source-line="4" data-md-slug="usage-1""#));
        assert!(
            html.contains(r#"id="ov-md-h-3" data-source-line="6" data-md-slug="code-and-text""#)
        );
        assert!(
            html.contains(r#"id="ov-md-h-4" data-source-line="8" data-md-slug="setextheading""#)
        );
    }

    /// All `data-source-line` values in document order.
    fn source_lines(html: &str) -> Vec<usize> {
        html.split(r#"data-source-line=""#)
            .skip(1)
            .map(|rest| {
                rest[..rest.find('"').expect("closing quote")]
                    .parse()
                    .expect("line number")
            })
            .collect()
    }

    #[test]
    fn tags_blocks_with_zero_based_source_lines_in_document_order() {
        let md = concat!(
            "\u{FEFF}---\r\ntitle: T\r\n---\r\n\r\n", // 0-3: BOM + frontmatter
            "# H\r\n\r\n",                            // 4
            "para\r\nline2\r\n\r\n",                  // 6
            "- a\r\n- b\r\n  - nested\r\n\r\n",       // 9-11
            "3. x\r\n\r\n",                           // 13
            "> q\r\n\r\n",                            // 15
            "> [!NOTE]\r\n> n\r\n\r\n",               // 17-18
            "```rs\r\ncode\r\n```\r\n\r\n",           // 20
            "    indented\r\n\r\n",                   // 24
            "| a | b |\r\n|---|---|\r\n| 1 | 2 |\r\n\r\n", // 26
            "---\r\n\r\n",                            // 30
            "Ref[^1]\r\n\r\n",                        // 32
            "[^1]: Foot.\r\n"                         // 34 (moved to the end, untagged)
        );
        let html = render_markdown_safe(md);
        for expected in [
            r#"data-testid="md-frontmatter" data-source-line="0">"#,
            r#"<h1 id="ov-md-h-0" data-source-line="4""#,
            r#"<p data-source-line="6">para"#,
            r#"<ul data-source-line="9">"#,
            r#"<li data-source-line="9">a"#,
            r#"<li data-source-line="10">b"#,
            r#"<li data-source-line="11">nested"#,
            r#"<ol start="3" data-source-line="13">"#,
            r#"<blockquote data-source-line="15">"#,
            r#"<p data-source-line="15">q</p>"#,
            r#"role="note" data-source-line="17">"#,
            r#"<p data-source-line="18">n</p>"#,
            r#"<pre data-source-line="20"><code class="language-rs">code"#,
            r#"<pre data-source-line="24"><code>indented"#,
            r#"<div class="ov-md-table-wrap" data-source-line="26"><table>"#,
            r#"<hr data-source-line="30" />"#,
            r#"<p data-source-line="32">Ref"#,
            r#"<li id="ov-md-fn-1"><p>Foot."#,
        ] {
            assert!(html.contains(expected), "missing {expected}\n{html}");
        }
        let lines = source_lines(&html);
        assert!(lines.windows(2).all(|w| w[0] <= w[1]), "{lines:?}");
        assert_eq!(lines.last(), Some(&32));
    }

    #[test]
    fn cancelled_render_returns_none() {
        let md = "# Title\n\npara\n".repeat(2_000);
        let cancel = CancelToken::new();
        assert!(render_markdown_cancellable(&md, &cancel).is_some());
        cancel.cancel();
        assert_eq!(render_markdown_cancellable(&md, &cancel), None);
    }

    #[test]
    fn footnotes_move_to_a_numbered_end_section_with_back_links() {
        let md = concat!(
            "Intro[^root] and[^b] again[^ROOT] missing[^nope].\n\n",
            "[^b]: Second note cites[^c].\n\n",
            "[^root]: First note.\n\n",
            "[^c]: Nested note.\n\n",
            "[^orphan]: Never referenced.\n\n",
            "# After\n"
        );
        let html = render_markdown_safe(md);

        // Namespaced ids only: an author label must never become a raw element id.
        assert!(!html.contains(r#"id="root""#));
        assert!(!html.contains("footnote-definition"));
        assert!(html.contains(
            r##"<sup class="ov-md-fnref"><a href="#ov-md-fn-1" id="ov-md-fnref-1" data-md-fnref="1">1</a></sup>"##
        ));
        assert!(html.contains(r#"id="ov-md-fnref-2" data-md-fnref="2">2</a>"#));
        // Second reference to the same (case-insensitive) label reuses the number.
        assert!(html.contains(r#"id="ov-md-fnref-1-2" data-md-fnref="1">1</a>"#));
        assert!(html.contains("missing[^nope]."));

        // Definitions leave the flow and land after the last block, in reference order.
        let section_at = html
            .find(r#"data-testid="md-footnotes""#)
            .expect("footnote section");
        assert!(html.find("After</h1>").expect("heading") < section_at);
        let first = html
            .find(r#"<li id="ov-md-fn-1"><p>First note."#)
            .expect("fn 1");
        let second = html
            .find(r#"<li id="ov-md-fn-2"><p>Second note cites"#)
            .expect("fn 2");
        let nested = html
            .find(r#"<li id="ov-md-fn-3"><p>Nested note."#)
            .expect("fn 3");
        let orphan = html
            .find(r#"<li id="ov-md-fn-4"><p>Never referenced.</p>"#)
            .expect("fn 4");
        assert!(section_at < first && first < second && second < nested && nested < orphan);

        // One back-link per reference, inside the last paragraph.
        assert!(html.contains(
            r##"First note. <a href="#ov-md-fnref-1" class="ov-md-fn-backref" data-md-fn-backref="">↩&#xFE0E;</a> <a href="#ov-md-fnref-1-2" class="ov-md-fn-backref" data-md-fn-backref="">↩&#xFE0E;<sup>2</sup></a></p>"##
        ));
        assert!(html.contains(r#"id="ov-md-fnref-3" data-md-fnref="3">3</a>"#));
        assert!(!html[orphan..].contains("ov-md-fn-backref"));
    }

    #[test]
    fn documents_without_footnotes_have_no_footnote_section() {
        let html = render_markdown_safe("# Plain\n\nNo notes here.\n");
        assert!(!html.contains("md-footnotes"));
    }

    #[test]
    fn rejects_images_with_encoded_separators_or_traversal() {
        let md = concat!(
            "![a](..%5C..%5Csecret.png) ![b](a%2F..%2F..%2Fsecret.png) ",
            "![c](img%5csecret.png) ![d](%2e%2e/secret.png) ![e](x%00.png) ",
            "![f](img/a.png:secret.png) ![g](a%3Asecret.png) ![h](.%2E/secret.png) ",
            "![ok](100%25%20done.png)\n"
        );
        let html = render_markdown_safe(md);
        assert!(!html.contains("secret.png"), "{html}");
        assert!(!html.contains("x%00.png"));
        assert!(html.contains("omniview-md-rel://100%25%20done.png"));
    }

    #[test]
    fn normalizes_parent_folder_images_so_that_parents_lead() {
        let md = concat!(
            "![p](../assets/a.png) ![q](img/../../b.png) ![r](./x/./../c.png) ",
            "![s](%2E/../enc.png)\n\n",
            "<details>\n<summary>more</summary>\n\n",
            "![t](../../t.png)\n\n",
            "<img src=\"../raw.png\" alt=\"raw\"> <img src=\"..\\..\\win.png\" alt=\"win\">\n\n",
            "</details>\n\n",
            "![u](img/..) ![v](..) ![w](../)\n",
        );
        let html = render_markdown_safe(md);
        for expected in [
            r#"src="omniview-md-rel://../assets/a.png""#,
            r#"src="omniview-md-rel://../b.png""#,
            r#"src="omniview-md-rel://c.png""#,
            r#"src="omniview-md-rel://../enc.png""#,
            r#"src="omniview-md-rel://../../t.png""#,
            r#"src="omniview-md-rel://../raw.png""#,
            r#"src="omniview-md-rel://../../win.png""#,
        ] {
            assert!(html.contains(expected), "missing {expected}\n{html}");
        }
        // Folders are no images.
        assert_eq!(html.matches("omniview-md-rel://").count(), 7, "{html}");
    }

    #[test]
    fn caps_how_many_parent_folders_an_image_may_climb() {
        let deepest = format!("{}x.png", "../".repeat(MAX_IMAGE_PARENT_LEVELS));
        let src = local_image_src(&deepest).expect("within the cap");
        assert_eq!(src, format!("{LOCAL_IMAGE_SCHEME}://{deepest}"));
        let too_deep = format!("../{deepest}");
        assert_eq!(local_image_src(&too_deep), None);
    }

    #[test]
    fn parses_frontmatter_github_alerts_footnotes_and_safe_local_images() {
        let md = concat!(
            "---\n",
            "title: Architecture Guide\n",
            "author: OmniView\n",
            "tags:\n",
            "  - rust\n",
            "  - tauri\n",
            "---\n\n",
            "# Overview\n\n",
            "> [!WARNING]\n",
            "> Do not bypass security checks.\n\n",
            "![Local](./images/arch.png) ![Parent](../shared/logo.png) ![Web](https://example.com/a.png)\n\n",
            "Ref[^1]\n\n",
            "[^1]: Footnote detail.\n"
        );
        let html = render_markdown_safe(md);
        assert!(html.contains(r#"data-testid="md-frontmatter""#));
        assert!(html.contains("Architecture Guide"));
        assert!(html.contains("rust, tauri"));
        assert!(html.contains(r#"data-testid="md-alert-warning""#));
        assert!(html.contains("Do not bypass security checks."));
        assert!(html.contains("omniview-md-rel://images/arch.png"));
        assert!(html.contains("omniview-md-rel://../shared/logo.png"));
        assert!(
            html.contains(r#"<img data-md-remote-src="https://example.com/a.png" alt="Web" />"#)
        );
        assert!(!html.contains(r#" src="https://"#));
        assert!(html.contains("Footnote detail."));
    }

    #[test]
    fn keeps_whitelisted_readme_html_with_nested_markdown() {
        let md = concat!(
            "<p align=\"center\"><img src=\"docs/logo.png\" width=\"200\" alt=\"Logo\"></p>\n\n",
            "<details open>\n",
            "<summary>Press <kbd>Ctrl</kbd>+<kbd>K</kbd></summary>\n\n",
            "Inner **markdown** with H<sub>2</sub>O and x<sup>2</sup>.\n\n",
            "</details>\n\n",
            "Line<br>break and <mark>marked</mark> <abbr title=\"HyperText\">HTML</abbr>\n\n",
            "<a name=\"install\"></a>\n\n",
            "## Install\n",
        );
        let html = render_markdown_safe(md);
        for expected in [
            r#"<p align="center"><img src="omniview-md-rel://docs/logo.png" width="200" alt="Logo"></p>"#,
            r#"<details open="">"#,
            "<summary>Press <kbd>Ctrl</kbd>+<kbd>K</kbd></summary>",
            r#"Inner <strong>markdown</strong> with H<sub>2</sub>O and x<sup>2</sup>."#,
            "</details>",
            "Line<br>break and <mark>marked</mark>",
            r#"<abbr title="HyperText">HTML</abbr>"#,
            r#"<a name="ov-md-user-install"></a>"#,
            r#"<h2 id="ov-md-h-0" data-source-line="13" data-md-slug="install">Install</h2>"#,
        ] {
            assert!(html.contains(expected), "missing {expected}\n{html}");
        }
    }

    #[test]
    fn removes_scripts_handlers_embeds_styles_and_unsafe_urls_from_raw_html() {
        let md = concat!(
            "<script>alert(1)</script>\n\n",
            "<img src=x onerror=alert(1)> <img src=\"//cdn.example/pixel.gif\"> ",
            "<img src=\"data:image/png;base64,AAAA\"> <img src=\"img/a.png:secret.png\">\n\n",
            "<a href=\"javascript:alert(1)\">js</a> <a href=\"vbscript:x\">vb</a> ",
            "<a href=\"data:text/html,x\">data</a> <a href=\"omniview-md-rel://x\">rel</a>\n\n",
            "<iframe src=\"https://evil.example\"></iframe>\n\n",
            "<svg onload=alert(1)><circle/></svg>\n\n",
            "<div style=\"position:fixed;inset:0\" onclick=\"steal()\" class=\"fixed inset-0\">overlay</div>\n\n",
            "<meta http-equiv=\"refresh\" content=\"0;url=https://evil.example\">\n\n",
            "<base href=\"https://evil.example/\">\n\n",
            "<form action=\"https://evil.example\"><input type=\"text\" name=\"q\" value=\"v\">",
            "<button formaction=\"https://evil.example\">go</button></form>\n\n",
            "<object data=\"x.swf\"></object><embed src=\"x.swf\">\n\n",
            "<style>body{display:none}</style>\n\n",
            "<!-- secret comment -->\n\n",
            "<div id=\"root\" role=\"button\">dup</div>\n\n",
            "<img data-md-remote-src=\"javascript:alert(2)\" alt=\"spoof\">\n",
        );
        let html = render_markdown_safe(md);
        let lower = html.to_ascii_lowercase();
        for banned in [
            "<script",
            "alert(",
            "onerror",
            "onclick",
            "onload",
            "steal",
            "javascript:",
            "vbscript:",
            "data:",
            "<iframe",
            "<svg",
            "<meta",
            "<base",
            "<form",
            "<button",
            "<object",
            "<embed",
            "<style",
            "display:none",
            "secret",
            "position:fixed",
            "inset-0",
            "evil.example",
            "cdn.example",
            "x.swf",
            "role=",
        ] {
            assert!(!lower.contains(banned), "leaked {banned}\n{html}");
        }
        assert!(html.contains(r#"<img src="omniview-md-rel://x">"#));
        assert!(
            html.contains(r#"<input type="checkbox" disabled="">"#),
            "{html}"
        );
        assert!(html.contains(r#"<div id="ov-md-user-root">dup</div>"#));
        assert!(html.contains(r##"<a href="#blocked-unsafe-url">rel</a>"##));
        assert!(html.contains("overlay") && html.contains("go"));
        assert!(html.contains(r#"<img alt="spoof">"#));
    }

    /// Values of `attr` in document order.
    fn attribute_values(html: &str, attr: &str) -> Vec<String> {
        let needle = format!(r#" {attr}=""#);
        html.split(needle.as_str())
            .skip(1)
            .map(|rest| rest[..rest.find('"').expect("closing quote")].to_string())
            .collect()
    }

    #[test]
    fn sanitizing_keeps_every_renderer_attribute() {
        let md = concat!(
            "---\ntitle: T\n---\n\n",
            "# Title\n\n",
            "> [!NOTE]\n> n\n\n",
            "- [x] done\n- [ ] todo\n\n",
            "| L | C | R |\n|:--|:-:|--:|\n| 1 | 2 | 3 |\n\n",
            "```rust\nfn main() {}\n```\n\n",
            "3. third\n\n",
            "![Local](img/a.png \"Tip\") ![Remote](https://example.com/r.png)\n\n",
            "Text[^1] https://auto.example\n\n",
            "$$\\begin{aligned} a &= b \\\\ c &= d \\end{aligned}$$ $\\color{red}{x}$ ",
            "$\\cancel{y}$ $\\textsc{Hi}$ $\\badcmd$\n\n",
            "```math\n\\begin{pmatrix} 1 & 0 \\\\ 0 & 1 \\end{pmatrix}\n```\n\n",
            "[^1]: Note.\n",
        );
        let plain = render_markdown_safe(md);
        // The whole document goes through the whitelist here, renderer output included.
        let sanitized = render(&format!("{md}\n<br>\n"), None, true).expect("rendered");
        assert_ne!(plain, sanitized, "the raw <br> must trigger sanitizing");
        // Whole-document sanitizing re-prefixes renderer ids too (author ids
        // must never impersonate them); every other attribute is unchanged.
        assert_eq!(
            attribute_values(&sanitized, "id"),
            attribute_values(&plain, "id")
                .iter()
                .map(|id| format!("ov-md-user-{id}"))
                .collect::<Vec<_>>(),
            "{sanitized}"
        );
        assert_eq!(
            attribute_values(&sanitized, "href"),
            attribute_values(&plain, "href")
                .iter()
                .map(|href| href.replace("#ov-md-", "#ov-md-user-ov-md-"))
                .collect::<Vec<_>>(),
            "{sanitized}"
        );
        for attr in [
            "class",
            "role",
            "style",
            "src",
            "alt",
            "title",
            "start",
            "type",
            "checked",
            "display",
            "displaystyle",
            "scriptlevel",
            "notation",
            "stretchy",
            "data-md-tex",
            "data-md-math-error",
            "data-source-line",
            "data-md-slug",
            "data-md-alert",
            "data-md-alert-title",
            "data-md-fnref",
            "data-md-fn-backref",
            "data-md-remote-src",
            "data-testid",
        ] {
            assert_eq!(
                attribute_values(&plain, attr),
                attribute_values(&sanitized, attr),
                "attribute {attr}\n{sanitized}"
            );
        }
        assert!(sanitized.contains(r#"<th style="text-align: center">C</th>"#));
        // Formula layout survives the whitelist: table cell alignment, color, polyfill classes.
        for expected in [
            r#"<mtd style="text-align: right; justify-items: end; padding-right: 0">"#,
            r#"<mrow style="color: #FF0000">"#,
            r#"<menclose notation="updiagonalstrike">"#,
            r#"class="menclose-updiagonalstrike""#,
            r#"<span style="font-variant-caps: small-caps">"#,
        ] {
            assert!(plain.contains(expected), "missing {expected}\n{plain}");
            assert!(
                sanitized.contains(expected),
                "missing {expected}\n{sanitized}"
            );
        }
    }

    #[test]
    fn renders_math_and_keeps_dollar_amounts_as_text() {
        // Source lines: 0 inline, 2 CJK prices, 4 display, 8 math block, 12 code + error, 14 heading.
        let md = concat!(
            "Inline $x^2$ and $`\\sqrt{2}`$; escaped \\$5 and \\$10; price $5 and $10.\n\n",
            "价格$5和$10元。\n\n",
            "$$\n\\int_0^1 x\\,dx\n$$\n\n",
            "```math\n\\frac{a}{b}\n```\n\n",
            "`$x$` stays code and $\\badcmd{x}$ fails.\n\n",
            "## Euler $e^{i\\pi}$\n",
        );
        let html = render_markdown_safe(md);
        for expected in [
            r#"Inline <span class="ov-md-math" data-md-tex="x^2"><math><msup>"#,
            r#"<span class="ov-md-math" data-md-tex="\sqrt{2}"><math><msqrt>"#,
            "; escaped $5 and $10; price $5 and $10.</p>",
            r#"<p data-source-line="2">价格$5和$10元。</p>"#,
            r#"<span class="ov-md-math ov-md-math-display" data-md-tex="\int_0^1 x\,dx"><math display="block">"#,
            r#"<div class="ov-md-math ov-md-math-display" data-source-line="8" data-md-tex="\frac{a}{b}"><math display="block"><mfrac>"#,
            "<code>$x$</code> stays code",
            r#"data-md-tex="\badcmd{x}" data-md-math-error=""><code>\badcmd{x}</code></span> fails."#,
            r#"data-md-slug="euler">Euler <span class="ov-md-math""#,
        ] {
            assert!(html.contains(expected), "missing {expected}\n{html}");
        }
        assert!(
            !html.contains("<pre data-source-line=\"8\""),
            "math block rendered as code\n{html}"
        );
    }

    #[test]
    fn remote_images_never_carry_a_src() {
        let md = concat!(
            "![md](https://a.example/md.png \"T\") ![insecure](http://b.example/i.png)\n\n",
            "<img src=\"https://img.shields.io/badge/ci-passing-green.svg\" alt=\"CI\">\n",
            "<picture><source srcset=\"https://a.example/dark.png\" media=\"(prefers-color-scheme: dark)\">",
            "<img src=\"HTTPS://a.example/light.png\" alt=\"logo\"></picture>\n",
        );
        let html = render_markdown_safe(md);
        assert!(!html.to_ascii_lowercase().contains(" src=\"http"), "{html}");
        assert!(!html.contains("srcset") && !html.contains("<source"));
        assert_eq!(
            attribute_values(&html, "data-md-remote-src"),
            [
                "https://a.example/md.png",
                "http://b.example/i.png",
                "https://img.shields.io/badge/ci-passing-green.svg",
                "HTTPS://a.example/light.png",
            ]
        );
        assert!(html.contains(r#"alt="md" title="T""#));
        assert!(html.contains("<picture>"));

        // Without raw HTML the remote image is written directly, alt text included.
        let plain = render_markdown_safe("![A *b* `c`](https://x.example/p.png)\n");
        assert!(
            plain.contains(r#"<img data-md-remote-src="https://x.example/p.png" alt="A b c" />"#)
        );
    }

    #[test]
    fn links_bare_urls_except_in_code_and_existing_links() {
        let md = concat!(
            "Visit https://example.com/docs, or www.rust-lang.org. Mail team@example.org.\n\n",
            "详见 https://a.com/x，谢谢\n\n",
            "`https://code.example` and [see https://in.link](https://target.example)\n\n",
            "```\nhttps://block.example\n```\n\n",
            "# Heading https://heading.example\n\n",
            "Split &amp; https://after-entity.example/a_b_c path\n",
        );
        let html = render_markdown_safe(md);
        for expected in [
            r#"Visit <a href="https://example.com/docs">https://example.com/docs</a>, or "#,
            r#"<a href="https://www.rust-lang.org">www.rust-lang.org</a>. Mail "#,
            r#"<a href="mailto:team@example.org">team@example.org</a>."#,
            r#"详见 <a href="https://a.com/x">https://a.com/x</a>，谢谢"#,
            "<code>https://code.example</code>",
            r#"<a href="https://target.example">see https://in.link</a>"#,
            "<code>https://block.example\n</code>",
            r#"Heading <a href="https://heading.example">https://heading.example</a></h1>"#,
            r#"Split &amp; <a href="https://after-entity.example/a_b_c">https://after-entity.example/a_b_c</a> path"#,
        ] {
            assert!(html.contains(expected), "missing {expected}\n{html}");
        }
        assert!(!html.contains(r#"href="https://in.link""#));
        assert!(!html.contains(r#"href="https://block.example""#));
        assert!(!html.contains(r#"href="https://code.example""#));
    }

    #[test]
    fn raw_anchors_and_code_elements_are_not_linkified() {
        let md = "<a href=\"https://raw.example\">https://raw-anchor.example</a> and <code>https://raw-code.example</code> then https://free.example\n";
        let html = render_markdown_safe(md);
        assert!(html.contains(r#"<a href="https://raw.example">https://raw-anchor.example</a>"#));
        assert!(html.contains("<code>https://raw-code.example</code>"));
        assert!(html.contains(r#"<a href="https://free.example">https://free.example</a>"#));
    }

    /// Documents mixing raw HTML with Markdown in every position a region can start or end.
    const RAW_HTML_DOCS: &[&str] = &[
        concat!(
            "# Readme\n\n",
            "<p align=\"center\"><img src=\"docs/logo.png\" width=\"200\" alt=\"Logo\"></p>\n\n",
            "Intro with <kbd>Ctrl</kbd> and a [link](https://example.com) and https://auto.example.\n\n",
            "<details open>\n<summary>More</summary>\n\n",
            "- item **one**\n- item two\n\n",
            "| a | b |\n|:-:|--:|\n| 1 <br> x | 2 |\n\n",
            "</details>\n\n",
            "---\n\n",
            "> [!NOTE]\n> Alert with <sup>sup</sup>\n\n",
            "![remote](https://a.example/r.png) <img src=\"https://b.example/i.png\" alt=\"i\">\n\n",
            "Math $x^2$ and <span>span</span>\n\n",
            "```rust\nlet a = \"<b>\";\n```\n\n",
            "Text[^1].\n\n",
            "[^1]: A plain note.\n\n",
            "## End <em>raw</em>\n",
        ),
        concat!(
            "<script>alert(1)</script>\n\n",
            "Para <img src=x onerror=alert(1)> and <a href=\"javascript:alert(1)\">js</a>.\n\n",
            "<div class=\"fixed inset-0\" style=\"position:fixed\">overlay</div>\n\n",
            "<iframe src=\"https://evil.example\"></iframe>\n\n",
            "Safe paragraph.\n\n",
            "<style>body{display:none}</style>\n",
        ),
        "<div>\n\n# Title in an unclosed div\n\nMore <b>bold\n\nand the rest.\n",
        "Plain start.\n\n<!-- <div> comment only -->\n\nPlain end with <br/> a break.\n",
        concat!(
            "$$\\begin{equation} a \\label{eq:a} \\end{equation}$$\n\n",
            "<details>\n<summary>Proof</summary>\n\n",
            "```math\nb = c \\tag{B}\n```\n\n",
            "See $\\eqref{eq:a}$ and $\\eqref{eq:c}$.\n\n",
            "</details>\n\n",
            "$$\\begin{align} c \\label{eq:c} \\end{align}$$\n",
        ),
    ];

    #[test]
    fn numbers_equations_and_links_references_across_the_document() {
        let md = RAW_HTML_DOCS[RAW_HTML_DOCS.len() - 1];
        let html = render_markdown_safe(md);
        for expected in [
            // Outside the raw-HTML region: renderer output as is.
            r#"<span class="ov-md-math ov-md-math-display ov-md-math-numbered" data-md-tex="\begin{equation} a \label{eq:a} \end{equation}">"#,
            r#"id="ov-md-math-eq:a"><mtext>(1)</mtext>"#,
            // Inside `<details>`, after the whitelist: classes, ids and links survive.
            r#"<div class="ov-md-math ov-md-math-display ov-md-math-numbered" data-source-line="5" data-md-tex="b = c \tag{B}">"#,
            "<mtext>(B)</mtext>",
            r##"<mtext><a href="#ov-md-math-eq:a">(1)</a></mtext>"##,
            // A forward reference to the equation after the region.
            r##"<mtext><a href="#ov-md-math-eq:c">(2)</a></mtext>"##,
            r#"id="ov-md-math-eq:c"><mtext>(2)</mtext>"#,
        ] {
            assert!(html.contains(expected), "missing {expected}\n{html}");
        }
        assert!(!html.contains("data-md-math-error"), "{html}");

        // A formula that only defines a macro takes no space; later formulas use the macro.
        let defs = render_markdown_safe("$$\\newcommand{\\vv}{\\mathbf{v}}$$\n\nSpeed $\\vv$.\n");
        assert!(
            defs.contains(r#"class="ov-md-math ov-md-math-display ov-md-math-defs""#),
            "{defs}"
        );
        assert!(defs.contains("𝐯"), "{defs}");
    }

    #[test]
    fn region_sanitizing_matches_whole_document_sanitizing() {
        for md in RAW_HTML_DOCS {
            let regions = render_markdown_safe(md);
            let whole = render(md, None, true).expect("rendered");
            // Re-sanitizing normalizes the renderer output outside the regions the same
            // way; author ids already prefixed in the regions gain a second prefix.
            assert_eq!(
                sanitize::sanitize_document(&regions)
                    .replace("ov-md-user-ov-md-user-", "ov-md-user-"),
                whole.replace("href=\"#ov-md-user-ov-md-", "href=\"#ov-md-"),
                "{md}"
            );
            assert!(!regions.contains('\u{E000}'), "marker left in {regions}");
        }
    }

    #[test]
    fn leaves_renderer_output_outside_raw_html_regions_untouched() {
        let md = "# Title\n\n---\n\nBefore.\n\nLine<br>break.\n\nAfter.\n\n---\n";
        let html = render_markdown_safe(md);
        let plain = render_markdown_safe(&md.replace("<br>", ""));
        // Only the paragraph holding the raw tag went through the sanitizer.
        assert!(html.starts_with(&plain[..plain.find("<p data-source-line=\"6\">").unwrap()]));
        assert!(
            html.contains(r#"<p data-source-line="6">Line<br>break.</p>"#),
            "{html}"
        );
        assert!(html
            .ends_with("<p data-source-line=\"8\">After.</p>\n<hr data-source-line=\"10\" />\n"));
    }

    #[test]
    fn falls_back_to_whole_document_sanitizing_when_regions_can_not_be_trusted() {
        // Raw HTML in a footnote moves to the end of the document with its definition.
        let footnote =
            render_markdown_safe("Ref[^1].\n\n[^1]: <img src=x onerror=alert(1)> note\n");
        assert!(!footnote.contains("onerror"), "{footnote}");
        assert!(footnote.contains("note"));
        // Marker characters written by the author can not end a region early.
        let forged = render_markdown_safe(
            "<b>\u{E000}E0\u{E001}</b>\n\n&#xE000;E0&#xE001; <img src=x onerror=alert(1)>\n",
        );
        assert!(!forged.contains("onerror"), "{forged}");
        assert!(!forged.contains("<b>\u{E000}E0"), "{forged}");
    }

    #[test]
    fn sanitizes_one_small_region_of_a_large_document() {
        let mut md = String::from("Line<br>break at the top.\n\n");
        for i in 0..2000 {
            md.push_str(&format!(
                "## Section {i}\n\nParagraph {i} with `code`, **bold** and a [link](#s{i}).\n\n- a\n- b\n\n"
            ));
        }
        let regions = render_markdown_safe(&md);
        let whole = render(&md, None, true).expect("rendered");
        assert_eq!(
            sanitize::sanitize_document(&regions).replace("ov-md-user-ov-md-user-", "ov-md-user-"),
            whole.replace("href=\"#ov-md-user-ov-md-", "href=\"#ov-md-")
        );
        // Everything after the first paragraph is the renderer's own output.
        let plain = render_markdown_safe(&md.replacen("<br>", "", 1));
        let tail = &plain[plain.find("<h2").unwrap()..];
        assert!(regions.ends_with(tail));
    }
}
