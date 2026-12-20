use crate::archive::resolve_relative_archive_path;
use std::collections::HashSet;

const RES_PREFIX: &str = "omniview-epub://res/";
const MAX_IMPORT_DEPTH: usize = 8;
pub const PUBLISHER_SCOPE_CLASS: &str = ".ov-epub-publisher";
/// Wrapper elements the shell renders in place of the chapter's `<html>` / `<body>`.
pub const ROOT_HTML_TAG: &str = "ov-html";
pub const ROOT_BODY_TAG: &str = "ov-body";
/// Attribute the shell puts on the `<ov-html>` wrapper so `:root` keeps its class-level specificity.
const ROOT_MARKER_SELECTOR: &str = "[data-ov-root]";
/// The reader's font size (set by the shell on the reading article); 16px is CSS `medium`.
const FONT_SIZE_VAR: &str = "var(--ov-epub-fs, 16px)";
/// `1rem` of the book: the computed font size of the `<ov-html>` wrapper (registered as a length).
const REM_VAR: &str = "var(--ov-epub-rem, 1rem)";

pub type CssImportResolver<'a> = dyn Fn(&str) -> Option<String> + 'a;

/// How publisher CSS is adapted to the reader.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CssOptions {
    /// Reflowable books: absolute font sizes / line heights and `rem` lengths become relative to
    /// the reader's font size, so changing it scales the whole book. Fixed-layout pages keep the
    /// sizes they were designed with.
    pub scale_font_lengths: bool,
}

impl Default for CssOptions {
    fn default() -> Self {
        Self {
            scale_font_lengths: true,
        }
    }
}

impl CssOptions {
    pub fn for_layout(fixed_layout: bool) -> Self {
        Self {
            scale_font_lengths: !fixed_layout,
        }
    }
}

/// Element a style rule (or inline style) applies to, as far as root protections are concerned.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StyleSubject {
    /// `html` / `:root`, rendered as `<ov-html>`.
    Html,
    /// `body`, rendered as `<ov-body>`.
    Body,
    Other,
}

impl StyleSubject {
    fn is_root(self) -> bool {
        self != StyleSubject::Other
    }
}

#[derive(Debug, Clone, Copy)]
struct DeclContext {
    subject: StyleSubject,
    opts: CssOptions,
    /// Inline `style` attributes: `!important` is dropped, because inline important declarations
    /// would beat even the reader's own `!important` layer.
    inline: bool,
}

/// Sanitizes an EPUB CSS stylesheet, rewrites internal `url(...)` references to `omniview-epub://res/`,
/// strips external URLs/dangerous expressions, adds `font-display: swap` to `@font-face`, and scopes
/// all style rules under `.ov-epub-publisher` so publisher styles never leak into the app shell.
pub fn sanitize_and_scope_css(raw_css: &str, css_base_path: &str) -> String {
    sanitize_and_scope_css_with_imports(raw_css, css_base_path, None)
}

/// Sanitizes an EPUB CSS stylesheet and expands relative archive-internal `@import` rules
/// via `resolver` (up to `MAX_IMPORT_DEPTH`, with cycle & duplicate protection).
pub fn sanitize_and_scope_css_with_imports(
    raw_css: &str,
    css_base_path: &str,
    resolver: Option<&CssImportResolver<'_>>,
) -> String {
    sanitize_and_scope_css_with_options(raw_css, css_base_path, resolver, CssOptions::default())
}

/// [`sanitize_and_scope_css_with_imports`] with explicit adaptation options.
pub fn sanitize_and_scope_css_with_options(
    raw_css: &str,
    css_base_path: &str,
    resolver: Option<&CssImportResolver<'_>>,
    opts: CssOptions,
) -> String {
    let no_comments = strip_css_comments(raw_css);
    let mut top_level = String::new();
    let mut layered_rules = String::with_capacity(no_comments.len() + 128);
    let mut active_stack = HashSet::new();
    active_stack.insert(css_base_path.to_ascii_lowercase());
    let mut seen_imports = HashSet::new();
    let mut ctx = ImportCtx {
        resolver,
        depth: 0,
        active_stack: &mut active_stack,
        seen_imports: &mut seen_imports,
        opts,
    };
    process_stylesheet_block(
        &no_comments,
        css_base_path,
        false,
        &mut ctx,
        &mut top_level,
        &mut layered_rules,
    );
    let mut out = String::with_capacity(top_level.len() + layered_rules.len() + 32);
    if !top_level.trim().is_empty() {
        out.push_str(&top_level);
    }
    if !layered_rules.trim().is_empty() {
        out.push_str("@layer ov-epub-pub {\n");
        out.push_str(&layered_rules);
        out.push_str("}\n");
    }
    out
}

struct ImportCtx<'a> {
    resolver: Option<&'a CssImportResolver<'a>>,
    depth: usize,
    active_stack: &'a mut HashSet<String>,
    seen_imports: &'a mut HashSet<String>,
    opts: CssOptions,
}

/// Sanitizes an inline `style="..."` attribute value from EPUB XHTML.
pub fn sanitize_inline_style(raw_style: &str, chapter_base_path: &str) -> Option<String> {
    sanitize_inline_style_with(raw_style, chapter_base_path, CssOptions::default())
}

/// [`sanitize_inline_style`] with explicit adaptation options.
pub fn sanitize_inline_style_with(
    raw_style: &str,
    chapter_base_path: &str,
    opts: CssOptions,
) -> Option<String> {
    sanitize_inline_style_for(raw_style, chapter_base_path, opts, StyleSubject::Other)
}

/// Sanitizes the inline style of a chapter's `<html>` / `<body>` with root protections applied.
pub(crate) fn sanitize_inline_style_for(
    raw_style: &str,
    chapter_base_path: &str,
    opts: CssOptions,
    subject: StyleSubject,
) -> Option<String> {
    let cleaned = sanitize_declarations(
        raw_style,
        chapter_base_path,
        DeclContext {
            subject,
            opts,
            inline: true,
        },
    );
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Raw top-level structure of a stylesheet for light inspection (no sanitizing or scoping).
#[derive(Debug, Default)]
pub(crate) struct StylesheetOutline {
    /// `@import` targets in source order (unresolved, as written).
    pub imports: Vec<String>,
    /// `(selector list, declaration block)` of top-level style rules in source order.
    /// Rules nested in `@media` / `@supports` are not included.
    pub rules: Vec<(String, String)>,
}

pub(crate) fn outline_stylesheet(raw_css: &str) -> StylesheetOutline {
    let src = strip_css_comments(raw_css);
    let bytes = src.as_bytes();
    let mut outline = StylesheetOutline::default();
    let mut i = 0usize;
    let mut prelude_start = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'"' | b'\'' => {
                i = skip_quoted(&src, i);
                continue;
            }
            b';' => {
                if let Some((href, _)) = parse_css_import(&src[prelude_start..i]) {
                    outline.imports.push(href);
                }
                prelude_start = i + 1;
            }
            b'{' => {
                let end = find_matching_brace(&src, i);
                let prelude = src[prelude_start..i].trim();
                if !prelude.starts_with('@') {
                    outline
                        .rules
                        .push((prelude.to_string(), src[i + 1..end].to_string()));
                }
                i = end + 1;
                prelude_start = i;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    outline
}

fn process_stylesheet_block(
    src: &str,
    base_path: &str,
    inside_conditional: bool,
    ctx: &mut ImportCtx<'_>,
    top_level: &mut String,
    out: &mut String,
) {
    let bytes = src.as_bytes();
    let mut i = 0usize;
    let mut prelude_start = 0usize;

    while i < bytes.len() {
        let ch = bytes[i];
        if ch == b'"' || ch == b'\'' {
            i = skip_quoted(src, i);
            continue;
        }
        if ch == b';' {
            let stmt = src[prelude_start..i].trim();
            if !inside_conditional {
                try_expand_import(stmt, base_path, ctx, top_level, out);
            }
            prelude_start = i + 1;
            i += 1;
            continue;
        }
        if ch == b'{' {
            let prelude = src[prelude_start..i].trim();
            let block_end = find_matching_brace(src, i);
            let body = &src[i + 1..block_end];
            if !is_safe_prelude(prelude) {
                // A `}` (or control char) in a prelude would close the
                // `@layer ov-epub-pub` wrapper when re-emitted; drop the rule.
                i = block_end + 1;
                prelude_start = i;
                continue;
            }

            if prelude.starts_with('@') {
                handle_at_rule(prelude, body, base_path, ctx, top_level, out);
            } else {
                // Selectors of one rule may target different subjects (`body, p`): each group
                // gets its own copy so root protections only strip what lands on the wrappers.
                for (subject, scoped) in scope_selector_groups(prelude) {
                    let decls = sanitize_declarations(
                        body,
                        base_path,
                        DeclContext {
                            subject,
                            opts: ctx.opts,
                            inline: false,
                        },
                    );
                    if decls.trim().is_empty() {
                        continue;
                    }
                    if inside_conditional {
                        out.push_str("  ");
                    }
                    out.push_str(&scoped);
                    out.push_str(" { ");
                    out.push_str(decls.trim());
                    out.push_str(" }\n");
                }
            }
            i = block_end + 1;
            prelude_start = i;
            continue;
        }
        i += 1;
    }
}

fn try_expand_import(
    stmt: &str,
    base_path: &str,
    ctx: &mut ImportCtx<'_>,
    top_level: &mut String,
    out: &mut String,
) {
    let Some(resolver) = ctx.resolver else {
        return;
    };
    if ctx.depth >= MAX_IMPORT_DEPTH {
        return;
    }
    let Some((raw_href, media_query)) = parse_css_import(stmt) else {
        return;
    };
    let lower_href = raw_href.to_ascii_lowercase();
    if lower_href.is_empty()
        || lower_href.starts_with("http://")
        || lower_href.starts_with("https://")
        || lower_href.starts_with("//")
        || lower_href.starts_with("data:")
        || lower_href.starts_with("javascript:")
        || lower_href.starts_with("vbscript:")
    {
        return;
    }
    let Some(resolved) = resolve_relative_archive_path(base_path, &raw_href) else {
        return;
    };
    let resolved_lower = resolved.to_ascii_lowercase();
    if ctx.active_stack.contains(&resolved_lower) {
        return;
    }
    let dedup_key = match &media_query {
        Some(mq) => format!("{resolved_lower}::{mq}"),
        None => resolved_lower.clone(),
    };
    if !ctx.seen_imports.insert(dedup_key) {
        return;
    }
    let Some(imported_raw) = resolver(&resolved) else {
        return;
    };
    let imported_clean = strip_css_comments(&imported_raw);
    ctx.active_stack.insert(resolved_lower.clone());
    ctx.depth += 1;
    if let Some(mq) = media_query {
        let mut inner = String::new();
        process_stylesheet_block(&imported_clean, &resolved, true, ctx, top_level, &mut inner);
        if !inner.trim().is_empty() {
            out.push_str("@media ");
            out.push_str(&mq);
            out.push_str(" {\n");
            out.push_str(&inner);
            out.push_str("}\n");
        }
    } else {
        process_stylesheet_block(&imported_clean, &resolved, false, ctx, top_level, out);
    }
    ctx.depth -= 1;
    ctx.active_stack.remove(&resolved_lower);
}

fn parse_css_import(stmt: &str) -> Option<(String, Option<String>)> {
    let trimmed = stmt.trim();
    if !trimmed
        .get(..7)
        .is_some_and(|s| s.eq_ignore_ascii_case("@import"))
    {
        return None;
    }
    let after_kw = trimmed[7..].trim_start();
    if after_kw.is_empty() {
        return None;
    }

    let (href, rest) = if after_kw
        .get(..4)
        .is_some_and(|s| s.eq_ignore_ascii_case("url("))
    {
        let inner_start = 4;
        let close_rel = find_closing_paren(&after_kw[inner_start..])?;
        let raw = after_kw[inner_start..inner_start + close_rel].trim();
        let unquoted = raw.trim_matches(|c| c == '"' || c == '\'').trim();
        (
            unquoted.to_string(),
            after_kw[inner_start + close_rel + 1..].trim(),
        )
    } else {
        let quote = after_kw
            .chars()
            .next()
            .filter(|c| *c == '"' || *c == '\'')?;
        let end = skip_quoted(after_kw, 0);
        if end < 2 || after_kw.as_bytes()[end - 1] != quote as u8 {
            return None;
        }
        let unquoted = after_kw[1..end - 1].trim();
        (unquoted.to_string(), after_kw[end..].trim())
    };

    if href.is_empty() {
        return None;
    }
    let media_query = if rest.is_empty()
        || has_unsafe_css_value(rest)
        || !is_safe_prelude(rest)
        || rest.contains(';')
    {
        None
    } else {
        Some(rest.to_string())
    };
    Some((href, media_query))
}

fn at_rule_name<'a>(lower: &'a str, name: &str) -> Option<&'a str> {
    let rest = lower.strip_prefix(name)?;
    // Keyword boundary: `@mediax` is not `@media`.
    if rest.is_empty() || rest.starts_with(|c: char| c.is_ascii_whitespace() || c == '(') {
        Some(rest.trim())
    } else {
        None
    }
}

/// A prelude (selector list or at-rule condition) that may be re-emitted
/// inside `@layer ov-epub-pub`: no braces that could close the layer, no
/// control characters, balanced parentheses/brackets outside strings.
fn is_safe_prelude(prelude: &str) -> bool {
    if prelude.len() > 4096 {
        return false;
    }
    let bytes = prelude.as_bytes();
    let mut i = 0usize;
    let mut paren = 0i32;
    let mut bracket = 0i32;
    while i < bytes.len() {
        match bytes[i] {
            b'"' | b'\'' => {
                i = skip_quoted(prelude, i);
                continue;
            }
            b'{' | b'}' => return false,
            b'(' => paren += 1,
            b')' => paren -= 1,
            b'[' => bracket += 1,
            b']' => bracket -= 1,
            b if b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r') => return false,
            0x7f => return false,
            _ => {}
        }
        if paren < 0 || bracket < 0 {
            return false;
        }
        i += 1;
    }
    paren == 0 && bracket == 0
}

/// `@media` / `@supports` condition: safe prelude without statement or
/// markup characters, length-capped.
fn is_safe_condition(cond: &str) -> bool {
    !cond.is_empty()
        && cond.len() <= 512
        && is_safe_prelude(cond)
        && !cond.contains([';', '<', '>'])
        && !has_unsafe_css_value(cond)
}

fn handle_at_rule(
    prelude: &str,
    body: &str,
    base_path: &str,
    ctx: &mut ImportCtx<'_>,
    top_level: &mut String,
    out: &mut String,
) {
    let lower = prelude.to_ascii_lowercase();
    if at_rule_name(&lower, "@font-face").is_some() {
        let mut decls = sanitize_font_face_declarations(body, base_path);
        if !decls.trim().is_empty() {
            if !decls.to_ascii_lowercase().contains("font-display") {
                decls.push_str(" font-display: swap;");
            }
            // `@font-face` cannot be layered/scoped; the family name is
            // prefixed (see `prefix_font_family_value`) so a book font can
            // never shadow an app/system family of the same name.
            top_level.push_str("@font-face { ");
            top_level.push_str(decls.trim());
            top_level.push_str(" }\n");
        }
        return;
    }
    for keyword in ["@media", "@supports"] {
        if let Some(cond) = at_rule_name(&lower, keyword) {
            if !is_safe_condition(cond) {
                return;
            }
            let mut inner = String::new();
            process_stylesheet_block(body, base_path, true, ctx, top_level, &mut inner);
            if !inner.trim().is_empty() {
                out.push_str(keyword);
                out.push(' ');
                out.push_str(cond);
                out.push_str(" {\n");
                out.push_str(&inner);
                out.push_str("}\n");
            }
            return;
        }
    }
    for keyword in ["@keyframes", "@-webkit-keyframes"] {
        if let Some(name) = at_rule_name(&lower, keyword) {
            // `animation` is not in the declaration allowlist, so keyframes
            // are inert; still emit them layered under a prefixed name so
            // they can neither collide with app keyframes nor escape.
            let Some(scoped_name) = scoped_keyframes_name(name) else {
                return;
            };
            let mut inner = String::new();
            let bytes = body.as_bytes();
            let mut i = 0usize;
            let mut p_start = 0usize;
            while i < bytes.len() {
                if bytes[i] == b'{' {
                    let stop_sel = body[p_start..i].trim();
                    let end = find_matching_brace(body, i);
                    let decls = sanitize_declarations(
                        &body[i + 1..end],
                        base_path,
                        DeclContext {
                            subject: StyleSubject::Other,
                            opts: ctx.opts,
                            inline: false,
                        },
                    );
                    if is_safe_keyframe_selector(stop_sel) && !decls.trim().is_empty() {
                        inner.push_str("  ");
                        inner.push_str(stop_sel);
                        inner.push_str(" { ");
                        inner.push_str(decls.trim());
                        inner.push_str(" }\n");
                    }
                    i = end + 1;
                    p_start = i;
                    continue;
                }
                i += 1;
            }
            if !inner.trim().is_empty() {
                out.push_str("@keyframes ");
                out.push_str(&scoped_name);
                out.push_str(" {\n");
                out.push_str(&inner);
                out.push_str("}\n");
            }
            return;
        }
    }
}

fn scoped_keyframes_name(name: &str) -> Option<String> {
    let name = name.trim().trim_matches(|c| c == '"' || c == '\'');
    if name.is_empty()
        || name.len() > 128
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_') || (c as u32) >= 0x80)
    {
        return None;
    }
    Some(format!("ov-epub-kf-{name}"))
}

fn is_safe_keyframe_selector(sel: &str) -> bool {
    !sel.is_empty()
        && sel.len() <= 256
        && sel.split(',').all(|part| {
            let part = part.trim().to_ascii_lowercase();
            part == "from"
                || part == "to"
                || part
                    .strip_suffix('%')
                    .is_some_and(|n| n.trim().parse::<f64>().is_ok())
        })
}

const GENERIC_FONT_FAMILIES: &[&str] = &[
    "serif",
    "sans-serif",
    "monospace",
    "cursive",
    "fantasy",
    "system-ui",
    "ui-serif",
    "ui-sans-serif",
    "ui-monospace",
    "ui-rounded",
    "emoji",
    "math",
    "fangsong",
    "inherit",
    "initial",
    "unset",
    "revert",
];

fn has_balanced_quotes_and_no_delimiters(val: &str) -> bool {
    if val
        .chars()
        .any(|c| matches!(c, '{' | '}' | ';' | '\n' | '\r' | '\0'))
    {
        return false;
    }
    let bytes = val.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let q = bytes[i];
            let end = skip_quoted(val, i);
            if end <= i + 1 || bytes[end - 1] != q {
                return false;
            }
            // Verify closing quote is not escaped by an odd trailing backslash run.
            let mut backslashes = 0usize;
            let mut k = end - 1;
            while k > i + 1 && bytes[k - 1] == b'\\' {
                backslashes += 1;
                k -= 1;
            }
            if backslashes % 2 == 1 {
                return false;
            }
            i = end;
            continue;
        }
        i += 1;
    }
    true
}

fn escape_css_string_literal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 8);
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => match chars.peek().copied() {
                Some('\\') => {
                    chars.next();
                    out.push_str("\\\\");
                }
                Some('"') => {
                    chars.next();
                    out.push_str("\\\"");
                }
                Some('\'') => {
                    chars.next();
                    out.push_str("\\'");
                }
                Some(c) if c.is_ascii_hexdigit() => {
                    chars.next();
                    out.push('\\');
                    out.push(c);
                }
                Some(c) if c < ' ' && c != '\t' => {
                    chars.next();
                }
                Some(c) => {
                    chars.next();
                    out.push_str("\\\\");
                    out.push(c);
                }
                None => {
                    // Trailing backslash must not escape the closing quote.
                    out.push_str("\\\\");
                }
            },
            '"' => out.push_str("\\\""),
            c if c < ' ' && c != '\t' => {}
            c => out.push(c),
        }
    }
    out
}

/// Prefixes each non-generic family in a `font-family` value with
/// `ov-epub-`, keeping the original as fallback: `@font-face` families are
/// renamed the same way, so book fonts resolve to the book face while a
/// plain system-font reference still falls through to the system font.
/// Values using `var()` are left alone (the custom property is scoped).
fn prefix_font_family_value(val: &str, keep_fallback: bool) -> String {
    if val.to_ascii_lowercase().contains("var(") {
        return if has_balanced_quotes_and_no_delimiters(val) {
            val.to_string()
        } else {
            String::new()
        };
    }
    let mut out: Vec<String> = Vec::new();
    for part in split_top_level(val, b',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let (core, important) = match part.to_ascii_lowercase().rfind("!important") {
            Some(idx) if part[idx..].trim().eq_ignore_ascii_case("!important") => {
                (part[..idx].trim(), " !important")
            }
            _ => (part, ""),
        };
        if !has_balanced_quotes_and_no_delimiters(core) {
            continue;
        }
        let is_quoted = (core.starts_with('"') && core.ends_with('"') && core.len() >= 2)
            || (core.starts_with('\'') && core.ends_with('\'') && core.len() >= 2);
        let raw_inner = if is_quoted {
            core[1..core.len() - 1].trim()
        } else {
            core.trim()
        };
        let decoded = decode_css_escapes(raw_inner);
        let unquoted = decoded.trim();
        if unquoted.is_empty()
            || unquoted
                .chars()
                .any(|c| matches!(c, '{' | '}' | ';' | '\n' | '\r' | '\0'))
        {
            continue;
        }
        if GENERIC_FONT_FAMILIES.contains(&unquoted.to_ascii_lowercase().as_str())
            || unquoted.starts_with("ov-epub-")
        {
            out.push(format!("{core}{important}"));
            continue;
        }
        let escaped = escape_css_string_literal(raw_inner);
        if keep_fallback {
            out.push(format!("\"ov-epub-{escaped}\", {core}{important}"));
        } else {
            out.push(format!("\"ov-epub-{escaped}\"{important}"));
        }
    }
    if out.is_empty() {
        String::new()
    } else {
        out.join(", ")
    }
}

/// Scopes every selector of a list under the publisher root and groups them by subject, in the
/// order html, body, other. `html` / `body` / `:root` map to the `<ov-html>` / `<ov-body>`
/// wrappers with unchanged specificity, so the publisher's own rule priorities are preserved.
fn scope_selector_groups(prelude: &str) -> Vec<(StyleSubject, String)> {
    let mut groups: [(StyleSubject, Vec<String>); 3] = [
        (StyleSubject::Html, Vec::new()),
        (StyleSubject::Body, Vec::new()),
        (StyleSubject::Other, Vec::new()),
    ];
    for raw_sel in split_top_level(prelude, b',') {
        let trimmed = raw_sel.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((mapped, subject)) = map_selector(trimmed) else {
            continue;
        };
        let scoped = format!("{PUBLISHER_SCOPE_CLASS} {mapped}");
        if let Some((_, list)) = groups.iter_mut().find(|(s, _)| *s == subject) {
            list.push(scoped);
        }
    }
    groups
        .into_iter()
        .filter(|(_, list)| !list.is_empty())
        .map(|(subject, list)| (subject, list.join(", ")))
        .collect()
}

/// Splits on `sep` outside quotes, parentheses and brackets (`:is(a, b)`, `[x="a,b"]`).
fn split_top_level(src: &str, sep: u8) -> Vec<&str> {
    let bytes = src.as_bytes();
    let mut parts = Vec::new();
    let mut depth = 0usize;
    let mut start = 0usize;
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => {
                i += 2;
                continue;
            }
            b'"' | b'\'' => {
                i = skip_quoted(src, i);
                continue;
            }
            b'(' | b'[' => depth += 1,
            b')' | b']' => depth = depth.saturating_sub(1),
            b if b == sep && depth == 0 => {
                parts.push(&src[start..i]);
                start = i + 1;
            }
            _ => {}
        }
        i += 1;
    }
    parts.push(&src[start.min(src.len())..]);
    parts
}

/// End of the compound selector starting at `start`: the next whitespace or combinator outside
/// quotes, parentheses and brackets.
fn compound_end(sel: &str, start: usize) -> usize {
    let bytes = sel.as_bytes();
    let mut depth = 0usize;
    let mut i = start;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => {
                i += 2;
                continue;
            }
            b'"' | b'\'' => {
                i = skip_quoted(sel, i);
                continue;
            }
            b'(' | b'[' => depth += 1,
            b')' | b']' => depth = depth.saturating_sub(1),
            b if depth == 0 && (b.is_ascii_whitespace() || matches!(b, b'>' | b'+' | b'~')) => {
                return i;
            }
            _ => {}
        }
        i += 1;
    }
    bytes.len().min(sel.len())
}

/// Maps one complex selector onto the rendered DOM; `None` drops it (namespaced element types,
/// dangling combinators). Returns the mapped selector and the subject of its last compound.
fn map_selector(sel: &str) -> Option<(String, StyleSubject)> {
    let bytes = sel.as_bytes();
    let mut out = String::with_capacity(sel.len() + 16);
    let mut subject = StyleSubject::Other;
    let mut i = 0usize;
    while i < bytes.len() {
        let end = compound_end(sel, i);
        let (mapped, compound_subject) = map_compound(&sel[i..end])?;
        out.push_str(&mapped);
        subject = compound_subject;
        let mut j = end;
        let mut combinator: Option<u8> = None;
        while j < bytes.len()
            && (bytes[j].is_ascii_whitespace() || matches!(bytes[j], b'>' | b'+' | b'~'))
        {
            if !bytes[j].is_ascii_whitespace() {
                if combinator.is_some() {
                    return None;
                }
                combinator = Some(bytes[j]);
            }
            j += 1;
        }
        if j >= bytes.len() {
            if combinator.is_some() {
                return None;
            }
            break;
        }
        match combinator {
            Some(c) => {
                out.push(' ');
                out.push(c as char);
                out.push(' ');
            }
            None => out.push(' '),
        }
        i = j;
    }
    if out.is_empty() {
        None
    } else {
        Some((out, subject))
    }
}

fn map_compound(compound: &str) -> Option<(String, StyleSubject)> {
    if compound.is_empty() {
        return None;
    }
    let type_end = compound
        .find(['.', '#', '[', ':'])
        .unwrap_or(compound.len());
    let type_part = &compound[..type_end];
    if type_part.contains('|') {
        // Namespaced element types (`svg|a`, `*|*`) cannot be expressed against the HTML DOM.
        return None;
    }
    let rest = map_attribute_namespaces(&compound[type_end..]);
    let lower_type = type_part.to_ascii_lowercase();
    Some(match lower_type.as_str() {
        "html" => (format!("{ROOT_HTML_TAG}{rest}"), StyleSubject::Html),
        "body" => (format!("{ROOT_BODY_TAG}{rest}"), StyleSubject::Body),
        "" if starts_with_root_pseudo(&rest) => (
            format!("{ROOT_MARKER_SELECTOR}{}", &rest[":root".len()..]),
            StyleSubject::Html,
        ),
        _ => (format!("{type_part}{rest}"), StyleSubject::Other),
    })
}

fn starts_with_root_pseudo(s: &str) -> bool {
    s.get(..5).is_some_and(|p| p.eq_ignore_ascii_case(":root"))
        && !s
            .as_bytes()
            .get(5)
            .is_some_and(|&b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Rewrites namespaced attribute selectors for the HTML DOM, where `epub:type` is a plain
/// attribute name: `[epub|type~="x"]` → `[epub\:type~="x"]`, `[*|lang]` / `[|lang]` → `[lang]`.
/// The dash-match operator `|=` is left alone.
fn map_attribute_namespaces(src: &str) -> String {
    if !src.contains('|') {
        return src.to_string();
    }
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(src.len() + 4);
    let mut i = 0usize;
    while i < bytes.len() {
        match bytes[i] {
            b'"' | b'\'' => {
                let end = skip_quoted(src, i);
                out.push_str(&src[i..end]);
                i = end;
            }
            b'[' => {
                out.push('[');
                i += 1;
                while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                if src[i..].starts_with("*|") {
                    i += 2;
                } else if src[i..].starts_with('|') && !src[i..].starts_with("|=") {
                    i += 1;
                }
                let first_end = scan_css_name(bytes, i);
                let first = &src[i..first_end];
                i = first_end;
                if bytes.get(i) == Some(&b'|')
                    && bytes.get(i + 1) != Some(&b'=')
                    && !first.is_empty()
                {
                    let second_end = scan_css_name(bytes, i + 1);
                    out.push_str(first);
                    out.push_str("\\:");
                    out.push_str(&src[i + 1..second_end]);
                    i = second_end;
                } else {
                    out.push_str(first);
                }
            }
            _ => {
                let Some(ch) = src[i..].chars().next() else {
                    break;
                };
                out.push(ch);
                i += ch.len_utf8();
            }
        }
    }
    out
}

fn scan_css_name(bytes: &[u8], start: usize) -> usize {
    let mut i = start;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_') || b >= 0x80 {
            i += 1;
        } else if b == b'\\' && i + 1 < bytes.len() {
            i += 2;
        } else {
            break;
        }
    }
    i
}

fn sanitize_font_face_declarations(body: &str, base_path: &str) -> String {
    let mut out = String::new();
    for decl in split_declarations(body) {
        let Some((prop_raw, val_raw)) = decl.split_once(':') else {
            continue;
        };
        let prop = prop_raw.trim().to_ascii_lowercase();
        let val = val_raw.trim();
        if val.is_empty() {
            continue;
        }
        if matches!(
            prop.as_str(),
            "font-family"
                | "font-style"
                | "font-weight"
                | "font-stretch"
                | "font-display"
                | "unicode-range"
        ) {
            if !has_unsafe_css_value(val) && has_balanced_quotes_and_no_delimiters(val) {
                let val = if prop == "font-family" {
                    prefix_font_family_value(val, false)
                } else {
                    val.to_string()
                };
                if !val.trim().is_empty() {
                    out.push_str(&format!("{prop}: {val}; "));
                }
            }
        } else if prop == "src" {
            let rewritten = rewrite_css_urls(val, base_path, true);
            if !rewritten.trim().is_empty() && !has_unsafe_css_value(&rewritten) {
                out.push_str(&format!("src: {rewritten}; "));
            }
        }
    }
    out
}

fn sanitize_declarations(body: &str, base_path: &str, ctx: DeclContext) -> String {
    let is_root_selector = ctx.subject.is_root();
    let mut out = String::new();
    for decl in split_declarations(body) {
        let Some((prop_raw, val_raw)) = decl.split_once(':') else {
            continue;
        };
        let prop = prop_raw.trim().to_ascii_lowercase();
        let val = if ctx.inline {
            strip_important(val_raw.trim())
        } else {
            val_raw.trim()
        };
        if prop.is_empty() || val.is_empty() || has_unsafe_css_value(val) {
            continue;
        }
        if !is_allowed_css_declaration(&prop, val, is_root_selector) {
            continue;
        }
        if is_neutral_canvas_override(&prop, val) {
            continue;
        }
        let rewritten = rewrite_css_urls(val, base_path, false);
        if rewritten.trim().is_empty() {
            continue;
        }
        let rewritten = if prop == "font-family" {
            prefix_font_family_value(&rewritten, true)
        } else {
            rewritten
        };
        if rewritten.trim().is_empty() {
            continue;
        }
        let adapted = if ctx.opts.scale_font_lengths {
            // `rem` in the root's own font-size refers to the initial size, i.e. the reader's.
            let rem_var = if ctx.subject == StyleSubject::Html && prop == "font-size" {
                FONT_SIZE_VAR
            } else {
                REM_VAR
            };
            normalize_font_lengths(&prop, &rewritten, rem_var)
        } else {
            rewritten
        };
        out.push_str(&format!("{prop}: {adapted}; "));
    }
    out
}

/// Removes a trailing `!important` (with optional whitespace after `!`).
fn strip_important(val: &str) -> &str {
    let trimmed = val.trim_end();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.ends_with("important") {
        return trimmed;
    }
    let head = &trimmed[..trimmed.len() - "important".len()];
    let head_trimmed = head.trim_end();
    match head_trimmed.strip_suffix('!') {
        Some(rest) => rest.trim_end(),
        None => trimmed,
    }
}

/// CSS absolute length units in px (CSS Values 4: 1in = 96px).
fn px_per_unit(unit: &str) -> Option<f64> {
    Some(match unit {
        "px" => 1.0,
        "pt" => 96.0 / 72.0,
        "pc" => 16.0,
        "in" => 96.0,
        "cm" => 96.0 / 2.54,
        "mm" => 96.0 / 25.4,
        "q" => 96.0 / 101.6,
        _ => return None,
    })
}

/// `font-size` keywords relative to `medium` (CSS Fonts 4 scaling factors).
fn font_size_keyword_ratio(keyword: &str) -> Option<f64> {
    Some(match keyword.to_ascii_lowercase().as_str() {
        "xx-small" => 3.0 / 5.0,
        "x-small" => 3.0 / 4.0,
        "small" => 8.0 / 9.0,
        "medium" => 1.0,
        "large" => 6.0 / 5.0,
        "x-large" => 3.0 / 2.0,
        "xx-large" => 2.0,
        "xxx-large" => 3.0,
        _ => return None,
    })
}

fn format_factor(k: f64) -> String {
    let s = format!("{k:.4}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s.is_empty() || s == "-" {
        "0".to_string()
    } else {
        s.to_string()
    }
}

/// Re-expresses publisher lengths relative to the reader's font size: absolute units and
/// keywords in `font-size` / `line-height`, and `rem` in every property.
fn normalize_font_lengths(prop: &str, val: &str, rem_var: &str) -> String {
    let scales_absolute = matches!(prop, "font-size" | "line-height");
    if prop == "font-size" {
        let core = strip_important(val);
        if let Some(k) = font_size_keyword_ratio(core.trim()) {
            return format!(
                "calc({} * {FONT_SIZE_VAR}){}",
                format_factor(k),
                &val[core.len()..]
            );
        }
    }
    let lower = val.to_ascii_lowercase();
    if !scales_absolute && !lower.contains("rem") {
        return val.to_string();
    }
    let bytes = val.as_bytes();
    let mut out = String::with_capacity(val.len() + 24);
    let mut i = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' || b == b'\'' {
            let end = skip_quoted(val, i);
            out.push_str(&val[i..end]);
            i = end;
            continue;
        }
        let prev_is_name = i > 0 && is_css_name_byte(bytes[i - 1]);
        if lower[i..].starts_with("url(") && !prev_is_name {
            if let Some(close) = find_closing_paren(&val[i + 4..]) {
                let end = i + 4 + close + 1;
                out.push_str(&val[i..end]);
                i = end;
                continue;
            }
        }
        if !prev_is_name && (i == 0 || bytes[i - 1] != b'#') && starts_css_number(bytes, i) {
            let num_end = scan_css_number(bytes, i);
            let mut unit_end = num_end;
            while unit_end < bytes.len() && bytes[unit_end].is_ascii_alphabetic() {
                unit_end += 1;
            }
            let unit = lower[num_end..unit_end].to_string();
            let factor = if unit == "rem" {
                Some((1.0, rem_var))
            } else if scales_absolute {
                px_per_unit(&unit).map(|px| (px / 16.0, FONT_SIZE_VAR))
            } else {
                None
            };
            let number = val[i..num_end].parse::<f64>().ok();
            match (factor, number) {
                (Some((f, var)), Some(n)) if n != 0.0 && n.is_finite() => {
                    out.push_str(&format!("calc({} * {var})", format_factor(n * f)));
                }
                _ => out.push_str(&val[i..unit_end]),
            }
            i = unit_end;
            continue;
        }
        let Some(ch) = val[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn is_css_name_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_') || b >= 0x80
}

fn starts_css_number(bytes: &[u8], i: usize) -> bool {
    let digit_at = |j: usize| bytes.get(j).is_some_and(|b| b.is_ascii_digit());
    match bytes[i] {
        b'0'..=b'9' => true,
        b'.' => digit_at(i + 1),
        b'+' | b'-' => digit_at(i + 1) || (bytes.get(i + 1) == Some(&b'.') && digit_at(i + 2)),
        _ => false,
    }
}

fn scan_css_number(bytes: &[u8], start: usize) -> usize {
    let mut i = start;
    if matches!(bytes.get(i), Some(b'+' | b'-')) {
        i += 1;
    }
    while bytes.get(i).is_some_and(|b| b.is_ascii_digit()) {
        i += 1;
    }
    if bytes.get(i) == Some(&b'.') && bytes.get(i + 1).is_some_and(|b| b.is_ascii_digit()) {
        i += 1;
        while bytes.get(i).is_some_and(|b| b.is_ascii_digit()) {
            i += 1;
        }
    }
    if matches!(bytes.get(i), Some(b'e' | b'E')) {
        let mut j = i + 1;
        if matches!(bytes.get(j), Some(b'+' | b'-')) {
            j += 1;
        }
        if bytes.get(j).is_some_and(|b| b.is_ascii_digit()) {
            i = j;
            while bytes.get(i).is_some_and(|b| b.is_ascii_digit()) {
                i += 1;
            }
        }
    }
    i
}

fn is_neutral_canvas_override(prop: &str, val: &str) -> bool {
    let norm: String = val
        .to_ascii_lowercase()
        .chars()
        .filter(|c| !c.is_ascii_whitespace())
        .collect();
    let v = norm.trim_end_matches("!important");
    if prop == "background-color" || prop == "background" {
        return matches!(v, "#fff" | "#ffffff" | "white" | "rgb(255,255,255)");
    }
    if prop == "color" {
        return matches!(v, "#000" | "#000000" | "black" | "rgb(0,0,0)");
    }
    false
}

fn is_allowed_css_declaration(prop: &str, val: &str, is_root_selector: bool) -> bool {
    if prop.starts_with("--") {
        return prop.len() > 2
            && prop
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    }

    if prop == "position" {
        if is_root_selector {
            return false;
        }
        let norm = val
            .to_ascii_lowercase()
            .trim()
            .trim_end_matches("!important")
            .trim()
            .to_string();
        return matches!(norm.as_str(), "relative" | "static");
    }

    is_allowed_css_property(prop, is_root_selector)
}

fn is_allowed_css_property(prop: &str, is_root_selector: bool) -> bool {
    // Document root selectors (`body`, `html`, `:root`) must never override OmniView's
    // reading canvas background, theme foreground, viewport dimensions, or scroll/column geometry.
    if is_root_selector
        && (prop.starts_with("column")
            || matches!(
                prop,
                "background"
                    | "background-color"
                    | "background-image"
                    | "color"
                    | "width"
                    | "height"
                    | "min-width"
                    | "max-width"
                    | "min-height"
                    | "max-height"
                    | "inline-size"
                    | "max-inline-size"
                    | "block-size"
                    | "max-block-size"
                    | "margin"
                    | "margin-top"
                    | "margin-bottom"
                    | "margin-left"
                    | "margin-right"
                    | "margin-inline"
                    | "margin-block"
                    | "padding"
                    | "padding-top"
                    | "padding-bottom"
                    | "padding-left"
                    | "padding-right"
                    | "overflow"
                    | "overflow-x"
                    | "overflow-y"
                    | "position"
                    | "display"
                    | "float"
                    | "transform"
                    | "transform-origin"
            ))
    {
        return false;
    }

    // Disallow shell-escaping positioning & layout hijacking
    if matches!(prop, "position" | "z-index" | "behavior" | "-moz-binding") {
        return false;
    }

    // Explicitly disallow external resource/frame injection vectors; allow standard EPUB styling
    prop.starts_with("font")
        || prop.starts_with("text-")
        || prop.starts_with("line-")
        || prop.starts_with("letter-")
        || prop.starts_with("word-")
        || prop.starts_with("margin")
        || prop.starts_with("padding")
        || prop.starts_with("border")
        || prop.starts_with("background")
        || prop.starts_with("list-")
        || prop.starts_with("break-")
        || prop.starts_with("page-break-")
        || prop.starts_with("ruby-")
        || prop.starts_with("-webkit-ruby-")
        || prop.starts_with("-webkit-writing-mode")
        || prop.starts_with("-webkit-text-emphasis")
        || prop.starts_with("-epub-")
        || matches!(
            prop,
            "-webkit-text-combine"
                | "-webkit-text-orientation"
                | "hanging-punctuation"
                | "punctuation-trim"
                | "color"
                | "opacity"
                | "display"
                | "visibility"
                | "float"
                | "clear"
                | "vertical-align"
                | "white-space"
                | "overflow-wrap"
                | "overflow-x"
                | "hyphens"
                | "width"
                | "min-width"
                | "max-width"
                | "height"
                | "min-height"
                | "max-height"
                | "inline-size"
                | "max-inline-size"
                | "block-size"
                | "max-block-size"
                | "box-sizing"
                | "box-shadow"
                | "orphans"
                | "widows"
                | "writing-mode"
                | "direction"
                | "unicode-bidi"
                | "table-layout"
                | "border-collapse"
                | "border-spacing"
                | "caption-side"
                | "empty-cells"
                | "quotes"
                | "counter-reset"
                | "counter-increment"
                | "content"
                | "object-fit"
                | "object-position"
                | "aspect-ratio"
                | "overflow-y"
                | "flex"
                | "flex-direction"
                | "flex-wrap"
                | "align-items"
                | "justify-content"
                | "place-items"
                | "justify-items"
                | "gap"
                | "row-gap"
                | "column-gap"
                | "grid-template-columns"
                | "grid-template-rows"
                | "grid-column"
                | "grid-row"
                | "grid-auto-flow"
                | "transform"
                | "transform-origin"
                | "fill"
                | "stroke"
                | "stroke-width"
                | "stroke-dasharray"
                | "stroke-dashoffset"
                | "stroke-linecap"
                | "stroke-linejoin"
                | "fill-opacity"
                | "stroke-opacity"
        )
}

pub(crate) fn has_unsafe_css_value(val: &str) -> bool {
    let lower = val.to_ascii_lowercase();
    lower.contains("expression(")
        || lower.contains("javascript:")
        || lower.contains("vbscript:")
        || lower.contains("-moz-binding")
        || lower.contains("</style")
}

/// Rewrites every resource reference in a declaration value to `omniview-epub://res/<archive_path>`
/// and drops the whole declaration (empty result) when any reference points outside the book.
///
/// Besides `url(...)` tokens this covers the forms a browser also fetches: bare string arguments of
/// `image-set()` / `-webkit-image-set()`, `image()` / `src()`, and function names spelled with CSS
/// escapes (`\75 rl(` is a real `url(` to the CSS tokenizer).
fn rewrite_css_urls(val: &str, base_path: &str, allow_fonts: bool) -> String {
    let Some(normalized) = normalize_resource_references(val) else {
        return String::new();
    };
    rewrite_url_tokens(&normalized, base_path, allow_fonts)
}

/// Pre-pass over a declaration value before `url(...)` rewriting.
///
/// Returns `None` when the declaration must be dropped. Bare strings passed to `image-set()` are
/// wrapped as `url(<string>)`, so the single `url()` rule set decides whether they stay.
fn normalize_resource_references(val: &str) -> Option<String> {
    let bytes = val.as_bytes();
    let mut out = String::with_capacity(val.len() + 16);
    let mut depth = 0usize;
    // Paren depths at which an `image-set(` argument list is open.
    let mut image_set_depths: Vec<usize> = Vec::new();
    let mut i = 0usize;

    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' || b == b'\'' {
            let end = skip_quoted(val, i);
            let raw = &val[i..end];
            if string_references_remote(&decode_css_escapes(string_token_inner(raw))) {
                return None;
            }
            if image_set_depths.last() == Some(&depth) {
                out.push_str("url(");
                out.push_str(raw);
                out.push(')');
            } else {
                out.push_str(raw);
            }
            i = end;
            continue;
        }
        if is_css_ident_start(val, i) {
            let (end, has_escape) = scan_css_ident(val, i);
            let name_raw = &val[i..end];
            if bytes.get(end) != Some(&b'(') {
                out.push_str(name_raw);
                i = end;
                continue;
            }
            // Legitimate stylesheets never escape function names; an escaped one only serves to
            // hide `url(` / `image-set(` from naive scanners.
            if has_escape {
                return None;
            }
            let name = name_raw.to_ascii_lowercase();
            if name == "url" {
                let close = find_closing_paren(&val[end + 1..])?;
                let token_end = end + 1 + close + 1;
                out.push_str(&val[i..token_end]);
                i = token_end;
                continue;
            }
            if matches!(name.as_str(), "src" | "image" | "element" | "-moz-element") {
                return None;
            }
            let in_image_set = image_set_depths.last() == Some(&depth);
            if in_image_set && name != "type" && !name.ends_with("gradient") {
                // `var()` / `attr()` / `env()` could smuggle an unchecked string into image-set().
                return None;
            }
            out.push_str(name_raw);
            out.push('(');
            depth += 1;
            if name == "image-set" || name == "-webkit-image-set" {
                image_set_depths.push(depth);
            }
            i = end + 1;
            continue;
        }
        if b == b'(' {
            depth += 1;
        } else if b == b')' {
            if image_set_depths.last() == Some(&depth) {
                image_set_depths.pop();
            }
            depth = depth.saturating_sub(1);
        }
        let Some(ch) = val[i..].chars().next() else {
            break;
        };
        out.push(ch);
        i += ch.len_utf8();
    }
    Some(out)
}

fn string_token_inner(raw: &str) -> &str {
    let Some(quote) = raw.chars().next() else {
        return raw;
    };
    let body = &raw[quote.len_utf8()..];
    body.strip_suffix(quote).unwrap_or(body)
}

/// Whether a CSS string would resolve to another origin if a browser used it as a URL.
///
/// Mirrors the WHATWG URL parser's leniency: tabs/newlines are removed, `\` counts as `/`, and
/// leading/trailing C0 controls and spaces are trimmed.
fn string_references_remote(decoded: &str) -> bool {
    let cleaned: String = decoded
        .chars()
        .filter(|c| !matches!(c, '\t' | '\n' | '\r'))
        .map(|c| if c == '\\' { '/' } else { c })
        .collect();
    let trimmed = cleaned.trim_matches(|c: char| c <= ' ');
    trimmed.starts_with("//") || trimmed.contains("://")
}

/// Decodes CSS escapes (`\HEX{1,6}` + optional whitespace, `\<newline>`, `\<char>`).
fn decode_css_escapes(src: &str) -> String {
    if !src.contains('\\') {
        return src.to_string();
    }
    let mut out = String::with_capacity(src.len());
    let mut chars = src.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\\' {
            out.push(c);
            continue;
        }
        let Some(&next) = chars.peek() else {
            break;
        };
        if next.is_ascii_hexdigit() {
            let mut code = 0u32;
            let mut digits = 0;
            while digits < 6 {
                match chars.peek().and_then(|h| h.to_digit(16)) {
                    Some(d) => {
                        code = code * 16 + d;
                        digits += 1;
                        chars.next();
                    }
                    None => break,
                }
            }
            if matches!(chars.peek(), Some(' ' | '\t' | '\n' | '\r' | '\u{c}')) {
                chars.next();
            }
            out.push(
                char::from_u32(code)
                    .filter(|&ch| ch != '\0')
                    .unwrap_or('\u{fffd}'),
            );
        } else if next == '\n' {
            chars.next();
        } else {
            out.push(next);
            chars.next();
        }
    }
    out
}

fn is_css_ident_start(src: &str, i: usize) -> bool {
    let bytes = src.as_bytes();
    match bytes[i] {
        b'a'..=b'z' | b'A'..=b'Z' | b'_' | b'-' => true,
        b'\\' => bytes.get(i + 1).is_some_and(|&n| n != b'\n'),
        b if b >= 0x80 => true,
        _ => false,
    }
}

/// Scans an identifier starting at `start`; returns its end and whether it used escapes.
fn scan_css_ident(src: &str, start: usize) -> (usize, bool) {
    let bytes = src.as_bytes();
    let mut i = start;
    let mut has_escape = false;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphanumeric() || b == b'_' || b == b'-' {
            i += 1;
        } else if b == b'\\' {
            if bytes.get(i + 1).is_none_or(|&n| n == b'\n') {
                break;
            }
            has_escape = true;
            i += 1;
            if bytes[i].is_ascii_hexdigit() {
                let mut digits = 0;
                while i < bytes.len() && digits < 6 && bytes[i].is_ascii_hexdigit() {
                    i += 1;
                    digits += 1;
                }
                if i < bytes.len() && matches!(bytes[i], b' ' | b'\t' | b'\n' | b'\r' | 0x0c) {
                    i += 1;
                }
            } else if let Some(ch) = src[i..].chars().next() {
                i += ch.len_utf8();
            }
        } else if b >= 0x80 {
            match src[i..].chars().next() {
                Some(ch) => i += ch.len_utf8(),
                None => break,
            }
        } else {
            break;
        }
    }
    (i, has_escape)
}

/// Rewrites `url(...)` tokens to `omniview-epub://res/<archive_path>` and strips any external
/// `http://`, `https://`, `//`, or unsafe `data:` URLs.
fn rewrite_url_tokens(val: &str, base_path: &str, allow_fonts: bool) -> String {
    let lower = val.to_ascii_lowercase();
    if !lower.contains("url(") {
        return val.to_string();
    }
    let mut out = String::with_capacity(val.len() + 32);
    let mut cursor = 0usize;

    while let Some(rel) = lower[cursor..].find("url(") {
        let start = cursor + rel;
        out.push_str(&val[cursor..start]);

        let after_paren = start + 4;
        let Some(close_rel) = find_closing_paren(&val[after_paren..]) else {
            return String::new();
        };
        let raw_inner = val[after_paren..after_paren + close_rel].trim();
        let unquoted = raw_inner.trim_matches(|c| c == '"' || c == '\'').trim();
        let inner_lower = unquoted.to_ascii_lowercase();

        if unquoted.is_empty()
            || inner_lower.starts_with("http://")
            || inner_lower.starts_with("https://")
            || inner_lower.starts_with("//")
            || inner_lower.starts_with("javascript:")
        {
            return String::new();
        }
        if inner_lower.starts_with("data:") {
            let safe_data = inner_lower.starts_with("data:image/png;")
                || inner_lower.starts_with("data:image/jpeg;")
                || inner_lower.starts_with("data:image/gif;")
                || inner_lower.starts_with("data:image/webp;")
                || (allow_fonts && inner_lower.starts_with("data:font/"));
            if !safe_data {
                return String::new();
            }
            out.push_str("url(\"");
            out.push_str(unquoted);
            out.push_str("\")");
        } else if unquoted.starts_with('#') {
            out.push_str("url(\"");
            out.push_str(unquoted);
            out.push_str("\")");
        } else {
            let path_part = unquoted.split(['#', '?']).next().unwrap_or("");
            let Some(resolved) = resolve_relative_archive_path(base_path, path_part) else {
                return String::new();
            };
            out.push_str("url(\"");
            out.push_str(RES_PREFIX);
            out.push_str(&resolved);
            out.push_str("\")");
        }

        cursor = after_paren + close_rel + 1;
    }
    out.push_str(&val[cursor..]);
    out
}

fn strip_css_comments(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            let end = skip_quoted(input, i);
            out.push_str(&input[i..end]);
            i = end;
            continue;
        }
        if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
            if let Some(close) = input[i + 2..].find("*/") {
                i = i + 2 + close + 2;
                continue;
            }
            break;
        }
        if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn skip_quoted(src: &str, start: usize) -> usize {
    let quote = src.as_bytes()[start];
    let bytes = src.as_bytes();
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 2;
            continue;
        }
        if bytes[i] == quote {
            return i + 1;
        }
        i += 1;
    }
    bytes.len()
}

/// Returns the byte index of the `}` closing the block opened at `open_idx`.
///
/// An unclosed block runs to the end of the stylesheet (CSS Syntax Level 3 §5.4.8 auto-closes
/// blocks at EOF), so the result is then `src.len()`. Callers slice the body as
/// `&src[open_idx + 1..end]`, which stays in bounds and on a character boundary either way.
fn find_matching_brace(src: &str, open_idx: usize) -> usize {
    let bytes = src.as_bytes();
    let mut depth = 0usize;
    let mut i = open_idx;
    while i < bytes.len() {
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            i = skip_quoted(src, i);
            continue;
        }
        if bytes[i] == b'{' {
            depth += 1;
        } else if bytes[i] == b'}' {
            depth = depth.saturating_sub(1);
            if depth == 0 {
                return i;
            }
        }
        i += 1;
    }
    bytes.len()
}

fn find_closing_paren(src: &str) -> Option<usize> {
    let bytes = src.as_bytes();
    let mut i = 0usize;
    let mut depth = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            i = skip_quoted(src, i);
            continue;
        }
        if bytes[i] == b'(' {
            depth += 1;
        } else if bytes[i] == b')' {
            if depth == 0 {
                return Some(i);
            }
            depth -= 1;
        }
        i += 1;
    }
    None
}

pub(crate) fn split_declarations(body: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let bytes = body.as_bytes();
    let mut i = 0usize;
    let mut start = 0usize;
    let mut paren_depth = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'"' || bytes[i] == b'\'' {
            i = skip_quoted(body, i);
            continue;
        }
        if bytes[i] == b'(' {
            paren_depth += 1;
        } else if bytes[i] == b')' {
            paren_depth = paren_depth.saturating_sub(1);
        } else if bytes[i] == b';' && paren_depth == 0 {
            out.push(&body[start..i]);
            start = i + 1;
        }
        i += 1;
    }
    if start < body.len() {
        out.push(&body[start..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scopes_publisher_css_rewrites_urls_and_strips_external_trackers() {
        let raw = r#"
            @import url("https://evil.example/track.css");
            @font-face {
                font-family: "BookSerif";
                src: url("../fonts/book.woff2") format("woff2");
            }
            body { background-color: #ffffff; color: #000000; font-family: "BookSerif", serif; }
            .callout, div.note > p { border-left: 4px solid #3b82f6; background: #eff6ff; }
            .tracker { background-image: url("https://tracker.example/px.gif"); }
            .evil { width: expression(alert(1)); position: fixed; }
        "#;

        let scoped = sanitize_and_scope_css(raw, "OEBPS/styles/main.css");
        assert!(!scoped.contains("evil.example"));
        assert!(!scoped.contains("tracker.example"));
        assert!(!scoped.contains("expression("));
        assert!(!scoped.contains("position: fixed"));
        assert!(scoped.contains("url(\"omniview-epub://res/OEBPS/fonts/book.woff2\")"));
        assert!(scoped.contains("font-display: swap;"));
        // body must not override canvas bg/fg, but font-family survives on the body wrapper
        assert!(
            scoped.contains(".ov-epub-publisher ov-body { font-family: \"ov-epub-BookSerif\", \"BookSerif\", serif; }")
        );
        assert!(!scoped.contains("background-color: #ffffff"));
        assert!(scoped.contains(".ov-epub-publisher .callout, .ov-epub-publisher div.note > p"));
    }

    #[test]
    fn sanitizes_inline_style_attributes() {
        let clean = sanitize_inline_style(
            "text-align: center; position: fixed; color: #b91c1c; background-image: url(https://evil.test/x.png)",
            "OEBPS/text/ch1.xhtml",
        )
        .unwrap();
        assert!(clean.contains("text-align: center;"));
        assert!(clean.contains("color: #b91c1c;"));
        assert!(!clean.contains("position"));
        assert!(!clean.contains("evil.test"));
    }

    #[test]
    fn expands_relative_css_imports_preserves_vars_and_relative_position() {
        let main_css = r#"
            @import "base.css";
            @import url("https://tracker.example/ext.css");
            :root { --note-bg: #eef2ff; }
            .note {
                position: relative;
                background-color: var(--note-bg);
                fill: url(#grad1);
            }
            .pinned { position: fixed; }
        "#;
        let base_css = r#"
            @import "main.css";
            p { line-height: 1.65; }
        "#;
        let out = sanitize_and_scope_css_with_imports(
            main_css,
            "OEBPS/styles/main.css",
            Some(&|path| {
                if path == "OEBPS/styles/base.css" {
                    Some(base_css.to_string())
                } else {
                    None
                }
            }),
        );
        assert!(out.contains("line-height: 1.65;"));
        assert!(!out.contains("tracker.example"));
        assert!(out.contains("--note-bg: #eef2ff;"));
        assert!(out.contains("background-color: var(--note-bg);"));
        assert!(out.contains("position: relative;"));
        assert!(!out.contains("position: fixed;"));
        assert!(out.contains("url(\"#grad1\")"));
    }

    #[test]
    fn preserves_nested_parens_in_unquoted_urls_and_handles_multibyte_import_prefix() {
        let css = r#"
            @import "中文样式.css";
            @规则_非ASCII {};
            .badge { background-image: url(../images/epub_(2).png); }
        "#;
        let out = sanitize_and_scope_css(css, "OEBPS/styles/main.css");
        assert!(out.contains("omniview-epub://res/OEBPS/images/epub_(2).png"));
        assert!(parse_css_import("@中文").is_none());
    }

    #[test]
    fn auto_closes_unterminated_blocks_at_end_of_stylesheet_without_panicking() {
        // `{` as the very last byte used to produce a reversed slice range.
        assert_eq!(sanitize_and_scope_css("p {", "OEBPS/s.css"), "");
        let ascii_tail = sanitize_and_scope_css("p { color: #b91c1c", "OEBPS/s.css");
        assert!(ascii_tail.contains(".ov-epub-publisher p { color: #b91c1c; }"));
        // A multibyte final character used to split a UTF-8 sequence.
        let cjk_tail = sanitize_and_scope_css("p { font-family: 宋体", "OEBPS/s.css");
        assert!(cjk_tail.contains("font-family: \"ov-epub-宋体\", 宋体;"));
        let nested = sanitize_and_scope_css("@media screen { p { text-indent: 2em", "OEBPS/s.css");
        assert!(nested.contains("text-indent: 2em;"));
        let keyframes =
            sanitize_and_scope_css("@keyframes fade { from { opacity: 0", "OEBPS/s.css");
        assert!(keyframes.contains("@keyframes ov-epub-kf-fade"));
        assert!(keyframes.contains("opacity: 0;"));
        let keyframes_cjk = sanitize_and_scope_css("@keyframes 淡 { from {", "OEBPS/s.css");
        assert!(!keyframes_cjk.contains("from {"));
        assert_eq!(sanitize_and_scope_css("{", "OEBPS/s.css"), "");
        assert_eq!(sanitize_and_scope_css("a{b{c{", "OEBPS/s.css"), "");
    }

    #[test]
    fn drops_remote_image_set_strings_and_escaped_resource_functions() {
        let hostile = [
            r#".a { background-image: image-set("https://t.example/a.png" 1x); }"#,
            r#".a { background-image: -webkit-image-set('//t.example/a.png' 1x); }"#,
            r#".a { background-image: image-set("\68 ttps://t.example/a.png" 1x); }"#,
            r#".a { background-image: image-set("https:\\\\t.example/a.png" 1x); }"#,
            r#".a { background: \75 rl(https://t.example/a.png); }"#,
            r#".a { background: u\72l("https://t.example/a.png"); }"#,
            r#".a { background-image: image-s\65t("a.png" 1x); }"#,
            r#".a { background-image: src("https://t.example/a.png"); }"#,
            r#".a { background-image: image("https://t.example/a.png"); }"#,
            r#".a { --bg: "https://t.example/a.png"; }"#,
            r#".a { background-image: image-set(var(--bg) 1x); }"#,
            r#".a { --bg: image-set("//t.example/a.png" 1x); }"#,
        ];
        for css in hostile {
            let out = sanitize_and_scope_css(css, "OEBPS/styles/main.css");
            assert!(
                !out.contains("t.example"),
                "leaked remote reference: {css} -> {out}"
            );
            assert!(
                !out.contains("image-set(var"),
                "kept unchecked image-set: {css} -> {out}"
            );
            assert!(
                !out.contains("a.png"),
                "kept hostile declaration: {css} -> {out}"
            );
        }

        let inline = sanitize_inline_style(
            r#"color: #b91c1c; background-image: image-set("https://t.example/a.png" 1x)"#,
            "OEBPS/text/ch1.xhtml",
        )
        .unwrap();
        assert_eq!(inline, "color: #b91c1c;");
        assert!(
            sanitize_inline_style(r"background: \75 rl(//t.example/x)", "OEBPS/ch.xhtml").is_none()
        );
    }

    #[test]
    fn rewrites_local_image_set_strings_and_keeps_escaped_text() {
        let css = r#"
            .hero { background-image: image-set("../img/a.png" 1x, url("../img/a@2x.png") 2x, "../img/a.avif" type("image/avif") 1x); }
            .q::before { content: "\201C"; }
            .song { font-family: "\5B8B\4F53", serif; }
            .plain { font-family: \5B8B\4F53; }
            .grad { background-image: image-set(linear-gradient(red, blue) 1x); }
        "#;
        let out = sanitize_and_scope_css(css, "OEBPS/styles/main.css");
        assert!(out.contains(
            r#"image-set(url("omniview-epub://res/OEBPS/img/a.png") 1x, url("omniview-epub://res/OEBPS/img/a@2x.png") 2x, url("omniview-epub://res/OEBPS/img/a.avif") type("image/avif") 1x)"#
        ));
        assert!(out.contains(r#"content: "\201C";"#));
        assert!(out.contains(r#"font-family: "ov-epub-\5B8B\4F53", "\5B8B\4F53", serif;"#));
        assert!(out.contains(r#"font-family: "ov-epub-\5B8B\4F53", \5B8B\4F53;"#));
        assert!(out.contains("image-set(linear-gradient(red, blue) 1x)"));
    }

    #[test]
    fn maps_root_selectors_to_wrappers_with_unchanged_specificity() {
        let css = r#"
            html { font-size: 62.5%; background: #000; }
            body.p-text p { text-indent: 1em; }
            html.vrtl .tcy, :root.x span { text-combine-upright: all; }
            html > body > div.main { line-height: 1.5; }
            :root { --accent: #b91c1c; }
            body, p { margin: 0; font-style: italic; }
            BODY.Upper { font-weight: bold; }
            .callout + p ~ ul > li { color: #b91c1c; }
        "#;
        let out = sanitize_and_scope_css(css, "OEBPS/s.css");
        assert!(
            out.contains(".ov-epub-publisher ov-html { font-size: 62.5%; }"),
            "{out}"
        );
        assert!(out.contains(".ov-epub-publisher ov-body.p-text p { text-indent: 1em; }"));
        assert!(out.contains(
            ".ov-epub-publisher ov-html.vrtl .tcy, .ov-epub-publisher [data-ov-root].x span"
        ));
        assert!(
            out.contains(".ov-epub-publisher ov-html > ov-body > div.main { line-height: 1.5; }")
        );
        assert!(out.contains(".ov-epub-publisher [data-ov-root] { --accent: #b91c1c; }"));
        // Root protections only strip what lands on the wrappers.
        assert!(out.contains(".ov-epub-publisher ov-body { font-style: italic; }"));
        assert!(out.contains(".ov-epub-publisher p { margin: 0; font-style: italic; }"));
        assert!(out.contains(".ov-epub-publisher ov-body.Upper { font-weight: bold; }"));
        assert!(out.contains(".ov-epub-publisher .callout + p ~ ul > li { color: #b91c1c; }"));
        assert!(!out.contains("background"));
    }

    #[test]
    fn splits_selector_lists_at_top_level_and_maps_attribute_namespaces() {
        let css = r#"
            :is(h1, h2).title, p[data-x="a,b"] { letter-spacing: 0.1em; }
            aside[epub|type~="footnote"], *[*|lang|="en"] { font-size: 0.9em; }
            svg|a, *|* { color: #1d4ed8; }
            p > { color: #1d4ed8; }
        "#;
        let out = sanitize_and_scope_css(css, "OEBPS/s.css");
        assert!(out.contains(
            ".ov-epub-publisher :is(h1, h2).title, .ov-epub-publisher p[data-x=\"a,b\"] { letter-spacing: 0.1em; }"
        ), "{out}");
        assert!(out.contains(
            r#".ov-epub-publisher aside[epub\:type~="footnote"], .ov-epub-publisher *[lang|="en"]"#
        ));
        // Namespaced element types and dangling combinators are dropped.
        assert!(!out.contains("#1d4ed8"));
    }

    #[test]
    fn drops_important_from_inline_styles_only() {
        let inline = sanitize_inline_style(
            "line-height: 1.2 !important; color: #b91c1c ! IMPORTANT; text-indent: 2em",
            "OEBPS/ch.xhtml",
        )
        .unwrap();
        assert_eq!(
            inline,
            "line-height: 1.2; color: #b91c1c; text-indent: 2em;"
        );
        let sheet = sanitize_and_scope_css("p { text-indent: 2em !important; }", "OEBPS/s.css");
        assert!(sheet.contains("text-indent: 2em !important;"));
    }

    #[test]
    fn rescales_absolute_font_lengths_and_rem_for_reflowable_books() {
        let css = r#"
            html { font-size: 0.625rem; }
            body { font-size: 12pt; line-height: 18px; }
            h1 { font-size: x-large !important; margin-block: 2rem 1em; }
            small.note { font-size: 1.4rem; letter-spacing: 1px; }
            p { font-size: 100%; line-height: 1.6; text-indent: 1em; }
            .zero { font-size: 0px; }
            .bg { background-image: url("../img/12px.png"); width: 10rem; }
        "#;
        let out = sanitize_and_scope_css(css, "OEBPS/styles/s.css");
        // The root's own rem refers to the initial size: the reader's font size.
        assert!(
            out.contains("ov-html { font-size: calc(0.625 * var(--ov-epub-fs, 16px)); }"),
            "{out}"
        );
        assert!(out.contains(
            "ov-body { font-size: calc(1 * var(--ov-epub-fs, 16px)); line-height: calc(1.125 * var(--ov-epub-fs, 16px)); }"
        ));
        assert!(out.contains(
            "h1 { font-size: calc(1.5 * var(--ov-epub-fs, 16px)) !important; margin-block: calc(2 * var(--ov-epub-rem, 1rem)) 1em; }"
        ));
        // Other properties keep absolute units; only rem follows the book root.
        assert!(out.contains(
            "small.note { font-size: calc(1.4 * var(--ov-epub-rem, 1rem)); letter-spacing: 1px; }"
        ));
        assert!(out.contains("p { font-size: 100%; line-height: 1.6; text-indent: 1em; }"));
        assert!(out.contains(".zero { font-size: 0px; }"));
        assert!(out.contains("url(\"omniview-epub://res/OEBPS/img/12px.png\")"));
        assert!(out.contains("width: calc(10 * var(--ov-epub-rem, 1rem));"));

        // Fixed-layout pages keep their authored sizes.
        let fixed = sanitize_and_scope_css_with_options(
            css,
            "OEBPS/styles/s.css",
            None,
            CssOptions::for_layout(true),
        );
        assert!(fixed.contains("ov-body { font-size: 12pt; line-height: 18px; }"));
        assert!(fixed.contains("width: 10rem;"));
        assert!(!fixed.contains("--ov-epub"));
    }

    #[test]
    fn allows_safe_cjk_typography_properties_while_blocking_unsafe_values() {
        let css = r#"
            .tcy {
                text-combine-upright: all;
                -webkit-text-combine: horizontal;
                text-orientation: upright;
                -webkit-text-orientation: sideways-right;
            }
            .em {
                text-emphasis-style: filled sesame;
                -webkit-text-emphasis: dot #b91c1c;
                text-spacing-trim: space-first;
                hanging-punctuation: allow-end;
                line-break: strict;
                word-break: keep-all;
                text-autospace: ideograph-alpha;
                punctuation-trim: start;
                -epub-text-emphasis: filled sesame;
                text-emphasis-position: over right;
            }
            .evil {
                text-emphasis: expression(alert(1));
                background-image: url("https://tracker.example/x.png");
            }
        "#;
        let out = sanitize_and_scope_css(css, "OEBPS/styles/cjk.css");
        assert!(out.contains("text-combine-upright: all;"), "{out}");
        assert!(out.contains("-webkit-text-combine: horizontal;"), "{out}");
        assert!(out.contains("text-orientation: upright;"), "{out}");
        assert!(
            out.contains("-webkit-text-orientation: sideways-right;"),
            "{out}"
        );
        assert!(out.contains("text-emphasis-style: filled sesame;"), "{out}");
        assert!(out.contains("-webkit-text-emphasis: dot #b91c1c;"), "{out}");
        assert!(out.contains("text-spacing-trim: space-first;"), "{out}");
        assert!(out.contains("hanging-punctuation: allow-end;"), "{out}");
        assert!(out.contains("line-break: strict;"), "{out}");
        assert!(out.contains("word-break: keep-all;"), "{out}");
        assert!(out.contains("text-autospace: ideograph-alpha;"), "{out}");
        assert!(out.contains("punctuation-trim: start;"), "{out}");
        assert!(out.contains("-epub-text-emphasis: filled sesame;"), "{out}");
        assert!(out.contains("text-emphasis-position: over right;"), "{out}");
        assert!(!out.contains("expression("), "{out}");
        assert!(!out.contains("tracker.example"), "{out}");
    }

    #[test]
    fn allows_safe_modern_layout_css_on_inner_elements_only() {
        let css = r#"
            body { overflow-y: scroll; }
            .card {
                aspect-ratio: 3 / 4;
                object-position: center top;
                grid-template-rows: auto 1fr;
                grid-column: span 2;
                grid-row: 1;
                grid-auto-flow: dense;
                place-items: center;
                justify-items: stretch;
                overflow-y: auto;
                position: fixed;
                z-index: 9999;
            }
        "#;
        let out = sanitize_and_scope_css(css, "OEBPS/styles/grid.css");
        assert!(!out.contains("overflow-y: scroll;"), "{out}");
        assert!(out.contains("aspect-ratio: 3 / 4;"), "{out}");
        assert!(out.contains("object-position: center top;"), "{out}");
        assert!(out.contains("grid-template-rows: auto 1fr;"), "{out}");
        assert!(out.contains("grid-column: span 2;"), "{out}");
        assert!(out.contains("overflow-y: auto;"), "{out}");
        assert!(!out.contains("position: fixed"), "{out}");
        assert!(!out.contains("z-index: 9999"), "{out}");
    }

    #[test]
    fn prelude_brace_cannot_escape_the_publisher_layer() {
        for css in [
            "@media } body { color: red } x { p { color: blue } }",
            "@supports (display: block) } .evil { color: red }",
            "} .evil { color: red } p { color: blue }",
            "@media screen; } .evil { color: red }",
            "@mediax screen { p { color: red } }",
            "@keyframes } { from { opacity: 0 } }",
            "@keyframes fade } { from { opacity: 0 } }",
            "p\u{1} { color: red }",
        ] {
            let out = sanitize_and_scope_css(css, "OEBPS/s.css");
            assert!(
                !out.contains(".evil") && !out.contains("color: red"),
                "prelude injection leaked: {css:?} -> {out}"
            );
        }
        // Legitimate conditional rules still pass, scoped inside the layer.
        let ok = sanitize_and_scope_css(
            "@media screen and (max-width: 600px) { p { color: blue } } @supports (display: grid) { div { display: grid } }",
            "OEBPS/s.css",
        );
        assert!(ok.contains("@media screen and (max-width: 600px)"));
        assert!(ok.contains(".ov-epub-publisher p { color: blue; }"));
        assert!(ok.contains("@supports (display: grid)"));
        // Keyframes are layered + renamed; font faces renamed without fallback.
        let kf = sanitize_and_scope_css(
            "@keyframes fade { from { opacity: 0 } to { opacity: 1 } } @font-face { font-family: Georgia; src: url(f.woff2); } p { font-family: Georgia, serif; }",
            "OEBPS/s.css",
        );
        assert!(kf.contains("@layer ov-epub-pub"));
        assert!(kf.contains("@keyframes ov-epub-kf-fade"));
        assert!(!kf.contains("@keyframes fade"));
        assert!(kf.contains("font-family: \"ov-epub-Georgia\";"));
        assert!(kf.contains("font-family: \"ov-epub-Georgia\", Georgia, serif;"));
    }

    #[test]
    fn font_family_backslash_quote_cannot_escape_top_level_css() {
        for css in [
            r#"@font-face { font-family: "a\"; } body { display: none !important; } /*"; src: url(f.woff2); }"#,
            r#"@font-face { font-family: 'foo\'; src: url(f.woff2); } body { color: red; }"#,
            r#"p { font-family: "a\"; } } body { color: red; } /*"; }"#,
        ] {
            let out = sanitize_and_scope_css(css, "OEBPS/s.css");
            assert!(
                !out.contains("display: none") && !out.contains("color: red"),
                "font-family escape leaked: {css:?} -> {out}"
            );
        }
        // Trailing backslash or balanced escaped quote inside a clean quoted name stays safe.
        let safe_tail = sanitize_and_scope_css(
            r#"@font-face { font-family: "a\\"; src: url(f.woff2); } p { font-family: "a\"", serif; }"#,
            "OEBPS/s.css",
        );
        assert!(safe_tail.contains("\"ov-epub-a\\\\\""), "{safe_tail}");
        assert!(safe_tail.contains("\"ov-epub-a\\\"\""), "{safe_tail}");
    }
}
