//! LaTeX math (`$…$`, `$$…$$`, ```` ```math ```` blocks) rendered to MathML Core with
//! `math-core`; the browser typesets it natively, so no script runs in the reader.
//!
//! A document's formulas are converted together once all of them are known: equation numbers
//! run through the document, `\eqref` reaches equations anywhere (further down too), and macros
//! defined in one formula serve the formulas after it. Documents that use none of this convert
//! each formula on its own, as before.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::sync::OnceLock;

use math_core::{LatexToMathML, MathCoreConfig, MathDisplay};
use omniview_core::CancelToken;

use super::{escape_html, sanitize};

/// Longer formulas are shown as source: they are almost certainly not meant as math, and a
/// pathological input must not stall rendering.
const MAX_TEX_BYTES: usize = 4096;

/// Wrapper class of every formula; `ov-md-math-display` adds block layout with its own
/// horizontal scrolling.
const MATH_CLASS: &str = "ov-md-math";
const DISPLAY_CLASS: &str = "ov-md-math-display";
/// A display formula laid out as a full-width table, its equation number at the end.
const NUMBERED_CLASS: &str = "ov-md-math-numbered";
/// A formula that only defines macros: it shows nothing and takes no space.
const DEFS_CLASS: &str = "ov-md-math-defs";

/// Formulas converted one by one between cancellation checks.
const CANCEL_CHECK_FORMULAS: usize = 256;

/// Environments that number their rows (`\tag` and `\label` belong in these).
const NUMBERED_ENVS: &[&str] = &["equation", "align", "gather", "multline"];

/// Where a formula sits in the document.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum FormulaKind {
    /// `$…$`; GitHub's `` $`…`$ `` form arrives with the backticks inside.
    Inline,
    /// `$$…$$` inside a paragraph.
    Display,
    /// A ```` ```math ```` fenced block, tagged with its source line like other blocks.
    Block(Option<usize>),
}

impl FormulaKind {
    fn display(self) -> MathDisplay {
        match self {
            FormulaKind::Inline => MathDisplay::Inline,
            FormulaKind::Display | FormulaKind::Block(_) => MathDisplay::Block,
        }
    }
}

/// Inline math whose content reads like prose rather than a formula: CJK text without any
/// command. `价格$5和$10元` must stay a price, not become the formula `5和`.
pub(super) fn is_prose(tex: &str) -> bool {
    !tex.contains('\\') && tex.chars().any(is_cjk)
}

/// The HTML of every formula of a document, in document order (see [`formula_html`]); `None`
/// once `cancel` is set.
/// Whole-document math context for one chunk (`MD-02`): macro-defining formulas before the
/// chunk (converted first, results discarded), the equation counter offset, and label numbers
/// so cross-chunk `\eqref` resolves even when its target is in another chunk.
#[derive(Debug, Clone, Default)]
pub(super) struct MathContext {
    pub prefix: Vec<String>,
    pub equation_offset: usize,
    pub labels: HashMap<String, usize>,
}

pub(super) fn render_formulas_ctx(
    formulas: &[(String, FormulaKind)],
    cancel: Option<&CancelToken>,
    ctx: Option<&MathContext>,
) -> Option<Vec<String>> {
    // Dummy numbered rows advance the converter counter to the chunk offset; their
    // results are discarded with the macro prefix. Grouped align rows keep this O(offset/500)
    // formulas instead of one per prior equation.
    let mut dummies: Vec<String> = Vec::new();
    if let Some(ctx) = ctx {
        let mut remaining = ctx.equation_offset;
        while remaining > 0 {
            let rows = remaining.min(500);
            let body = format!("x{}", "\\\\x".repeat(rows - 1));
            dummies.push(format!("\\begin{{align}}{body}\\end{{align}}"));
            remaining -= rows;
        }
    }
    let prefix_len = ctx.map_or(0, |c| c.prefix.len()) + dummies.len();
    let mut sources: Vec<(&str, FormulaKind)> = Vec::with_capacity(prefix_len + formulas.len());
    if let Some(ctx) = ctx {
        sources.extend(
            ctx.prefix
                .iter()
                .map(|tex| (tex.trim(), FormulaKind::Display)),
        );
        sources.extend(
            dummies
                .iter()
                .map(|tex| (tex.as_str(), FormulaKind::Display)),
        );
    }
    sources.extend(
        formulas
            .iter()
            .map(|(tex, kind)| (formula_source(tex, *kind), *kind)),
    );
    let mathml = if ctx.is_some() || sources.iter().any(|(tex, _)| uses_document_state(tex)) {
        convert_together(&sources, cancel, ctx)?
    } else {
        convert_each(&sources, cancel)?
    };
    let sources = &sources[prefix_len..];
    let mathml = &mathml[prefix_len..];
    Some(
        sources
            .iter()
            .zip(mathml.iter())
            .map(|(&(tex, kind), mathml)| formula_html(kind, tex, mathml.as_deref()))
            .collect(),
    )
}

/// The LaTeX as the author wrote it, without the delimiters' backticks and surrounding spaces.
fn formula_source(tex: &str, kind: FormulaKind) -> &str {
    let tex = match kind {
        FormulaKind::Inline => tex
            .strip_prefix('`')
            .and_then(|rest| rest.strip_suffix('`'))
            .unwrap_or(tex),
        FormulaKind::Display | FormulaKind::Block(_) => tex,
    };
    tex.trim()
}

fn convertible(tex: &str) -> bool {
    !tex.is_empty() && tex.len() <= MAX_TEX_BYTES
}

fn is_cancelled(cancel: Option<&CancelToken>) -> bool {
    cancel.is_some_and(CancelToken::is_cancelled)
}

/// Each formula on its own (local numbering, local macros).
fn convert_each(
    sources: &[(&str, FormulaKind)],
    cancel: Option<&CancelToken>,
) -> Option<Vec<Option<String>>> {
    let mut out = Vec::with_capacity(sources.len());
    for (index, &(tex, kind)) in sources.iter().enumerate() {
        if index % CANCEL_CHECK_FORMULAS == 0 && is_cancelled(cancel) {
            return None;
        }
        out.push(convert_alone(tex, kind));
    }
    Some(out)
}

fn convert_alone(tex: &str, kind: FormulaKind) -> Option<String> {
    if !convertible(tex) {
        return None;
    }
    local_converter()
        .convert_with_local_state(tex, kind.display())
        .ok()
        .map(|result| result.mathml)
}

/// All formulas as one document: a shared equation counter, labels resolved across formulas
/// (forward references included) and macros that stay defined for later formulas.
fn convert_together(
    sources: &[(&str, FormulaKind)],
    cancel: Option<&CancelToken>,
    ctx: Option<&MathContext>,
) -> Option<Vec<Option<String>>> {
    if is_cancelled(cancel) {
        return None;
    }
    let mut defined = HashSet::new();
    // Only convertible formulas take part; the others keep their source.
    let mut batch: Vec<(String, MathDisplay)> = Vec::new();
    let mut ref_links: Vec<Vec<(String, String)>> = Vec::new();
    let mut slots: Vec<Option<usize>> = Vec::with_capacity(sources.len());
    for &(tex, kind) in sources {
        if convertible(tex) {
            slots.push(Some(batch.len()));
            let (prepared, refs) = prepare_with_refs(tex, kind, Some(&mut defined), ctx);
            batch.push((prepared, kind.display()));
            ref_links.push(refs);
        } else {
            slots.push(None);
        }
    }
    let mut results: Vec<Option<String>> = document_converter()
        .convert_all(&batch)
        .into_iter()
        .map(|result| result.ok().map(|result| result.mathml))
        .collect();
    if is_cancelled(cancel) {
        return None;
    }
    Some(
        slots
            .into_iter()
            .zip(sources)
            .map(|(slot, &(tex, kind))| {
                let idx = slot?;
                let refs = &ref_links[idx];
                let converted = results
                    .get_mut(idx)?
                    .take()
                    .map(|m| restore_ref_links(m, refs));
                // A formula that only fails together with the others still renders on its own,
                // as it did before documents were converted as a whole.
                converted.or_else(|| {
                    let (alone, alone_refs) = prepare_with_refs(tex, kind, None, ctx);
                    convert_alone(&alone, kind).map(|m| restore_ref_links(m, &alone_refs))
                })
            })
            .collect(),
    )
}

/// The formula as handed to the converter; `data-md-tex` keeps what the author wrote.
/// - `\ref` becomes `\eqref`, which is all the converter knows (the number shows in brackets).
/// - Labels with non-ASCII characters, which the converter rejects, get an ASCII stand-in, the
///   same wherever the label appears.
/// - With `defined` (the macros defined so far in the document), a second `\newcommand` of the
///   same name becomes `\renewcommand`: the later definition wins, as in MathJax.
/// - A display formula with `\tag` or `\label` outside a numbered environment is wrapped in
///   `equation`, where they are allowed: `\tag{A}` shows `(A)`, `\label` gets the next number.
fn restore_ref_links(mut mathml: String, refs: &[(String, String)]) -> String {
    for (token, link_html) in refs {
        let needle = format!("<mtext>{token}</mtext>");
        if mathml.contains(&needle) {
            mathml = mathml.replace(&needle, link_html);
        }
    }
    mathml
}

#[cfg(test)]
fn prepare(
    tex: &str,
    kind: FormulaKind,
    defined: Option<&mut HashSet<String>>,
    ctx: Option<&MathContext>,
) -> String {
    prepare_with_refs(tex, kind, defined, ctx).0
}

fn prepare_with_refs(
    tex: &str,
    kind: FormulaKind,
    mut defined: Option<&mut HashSet<String>>,
    ctx: Option<&MathContext>,
) -> (String, Vec<(String, String)>) {
    let mut edits: Vec<(usize, usize, Cow<'_, str>)> = Vec::new();
    let mut ref_links: Vec<(String, String)> = Vec::new();
    let mut tagged = false;
    let mut in_numbered_env = false;
    for (start, end) in commands(tex) {
        let name = &tex[start + 1..end];
        match name {
            "label" | "eqref" | "ref" => {
                tagged |= name == "label";
                let resolved = (name != "label")
                    .then(|| braced_arg(tex, end))
                    .flatten()
                    .and_then(|(a, b)| ctx?.labels.get(&tex[a..b]).map(|n| (a, b, *n)));
                if let Some((arg_start, arg_end, number)) = resolved {
                    // Target equation lives in another chunk: emit a placeholder token that
                    // `restore_ref_links` wraps in a clickable `<a href="#ov-md-math-...">` (`MD-03`).
                    let label = &tex[arg_start..arg_end];
                    let anchor_id = escape_html(&equation_anchor_id(label));
                    let display_num = if name == "eqref" {
                        format!("({number})")
                    } else {
                        number.to_string()
                    };
                    let token = format!("OVMDREF{}", ref_links.len());
                    ref_links.push((
                        token.clone(),
                        format!(r##"<mtext><a href="#ov-md-math-{anchor_id}">{display_num}</a></mtext>"##),
                    ));
                    edits.push((start, arg_end + 1, Cow::Owned(format!(r"\text{{{token}}}"))));
                } else {
                    if name == "ref" {
                        edits.push((start, end, Cow::Borrowed("\\eqref")));
                    }
                    if let Some((arg_start, arg_end)) = braced_arg(tex, end) {
                        let label = &tex[arg_start..arg_end];
                        if !label.is_ascii() {
                            edits.push((arg_start, arg_end, Cow::Owned(ascii_label(label))));
                        }
                    }
                }
            }
            "tag" => tagged = true,
            "begin" => {
                in_numbered_env |= braced_arg(tex, end).is_some_and(|(arg_start, arg_end)| {
                    let env = &tex[arg_start..arg_end];
                    NUMBERED_ENVS.contains(&env.strip_suffix('*').unwrap_or(env))
                });
            }
            "newcommand" | "renewcommand" | "providecommand" | "def" => {
                if let (Some(defined), Some(macro_name)) =
                    (defined.as_deref_mut(), defined_macro(tex, end))
                {
                    let repeated = !defined.insert(macro_name.to_string());
                    if name == "newcommand" && repeated {
                        edits.push((start, end, Cow::Borrowed("\\renewcommand")));
                    }
                }
            }
            _ => {}
        }
    }
    let mut out = String::with_capacity(tex.len() + 32);
    let wrap = kind != FormulaKind::Inline && tagged && !in_numbered_env;
    if wrap {
        out.push_str("\\begin{equation}");
    }
    let mut cursor = 0;
    for (start, end, replacement) in edits {
        out.push_str(&tex[cursor..start]);
        out.push_str(&replacement);
        cursor = end;
    }
    out.push_str(&tex[cursor..]);
    if wrap {
        out.push_str("\\end{equation}");
    }
    (out, ref_links)
}

/// Whether the formula consumes an equation number (numbered environment, or a display
/// formula with `\label`/`\tag` that `prepare` wraps in `equation`).
pub(super) fn is_numbered(tex: &str, kind: FormulaKind) -> bool {
    let mut tagged = false;
    for (start, end) in commands(tex) {
        match &tex[start + 1..end] {
            "label" | "tag" => tagged = true,
            "begin"
                if braced_arg(tex, end).is_some_and(|(a, b)| {
                    NUMBERED_ENVS.contains(&&tex[a..b]) && !tex[a..b].ends_with('*')
                }) =>
            {
                return true;
            }
            _ => {}
        }
    }
    tagged && kind != FormulaKind::Inline
}

/// Labels defined by a formula, in order.
pub(super) fn formula_labels(tex: &str) -> Vec<String> {
    commands(tex)
        .into_iter()
        .filter(|(start, end)| &tex[*start + 1..*end] == "label")
        .filter_map(|(_, end)| braced_arg(tex, end).map(|(a, b)| tex[a..b].to_string()))
        .collect()
}

/// Whether a formula defines macros that later formulas rely on.
pub(super) fn defines_macros(tex: &str) -> bool {
    commands(tex).into_iter().any(|(start, end)| {
        matches!(
            &tex[start + 1..end],
            "newcommand"
                | "renewcommand"
                | "providecommand"
                | "def"
                | "let"
                | "gdef"
                | "edef"
                | "DeclareMathOperator"
                | "NewDocumentCommand"
        )
    })
}

/// Whether the formula takes part in document-wide state: numbering, labels, references or
/// macro definitions.
fn uses_document_state(tex: &str) -> bool {
    commands(tex)
        .into_iter()
        .any(|(start, end)| match &tex[start + 1..end] {
            "label"
            | "eqref"
            | "ref"
            | "tag"
            | "newcommand"
            | "renewcommand"
            | "providecommand"
            | "def"
            | "let"
            | "gdef"
            | "edef"
            | "DeclareMathOperator"
            | "NewDocumentCommand" => true,
            "begin" => braced_arg(tex, end).is_some_and(|(arg_start, arg_end)| {
                NUMBERED_ENVS.contains(&&tex[arg_start..arg_end])
            }),
            _ => false,
        })
}

/// Byte ranges of the commands (`\name`, letters only) in `tex`, from the backslash to the end of
/// the name. Control symbols such as `\\` or `\{` are skipped whole, so `\\label` is not a label.
fn commands(tex: &str) -> Vec<(usize, usize)> {
    let bytes = tex.as_bytes();
    let mut out = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'\\' {
            i += 1;
            continue;
        }
        let start = i;
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_alphabetic() {
            i += 1;
        }
        if i == start + 1 {
            // `\` is ASCII, so `i` is on a character boundary.
            i += tex[i..].chars().next().map_or(0, char::len_utf8);
        } else {
            out.push((start, i));
        }
    }
    out
}

/// Content range of the `{…}` group right after `from` (spaces and a `*` allowed before it).
fn braced_arg(tex: &str, from: usize) -> Option<(usize, usize)> {
    let rest = &tex[from..];
    let skipped = rest.len() - rest.trim_start_matches([' ', '\t', '\n', '\r', '*']).len();
    let open = from + skipped;
    if tex.as_bytes().get(open) != Some(&b'{') {
        return None;
    }
    let close = tex[open + 1..].find('}')?;
    Some((open + 1, open + 1 + close))
}

/// Name of the macro defined by `\newcommand{\name}`, `\newcommand\name` or `\def\name`, where
/// `from` is the end of the defining command.
fn defined_macro(tex: &str, from: usize) -> Option<&str> {
    let rest = tex[from..].trim_start_matches([' ', '\t', '\n', '\r', '*']);
    let rest = rest.strip_prefix('{').map_or(rest, str::trim_start);
    let name = rest.strip_prefix('\\')?;
    let len = name
        .bytes()
        .take_while(u8::is_ascii_alphabetic)
        .count()
        .max(name.chars().next().map_or(0, char::len_utf8));
    (len > 0).then(|| &name[..len])
}

/// Anchor id suffix matching `math-core`'s `id_prefix = "ov-md-math-"` generation (`MD-03`).
pub(super) fn equation_anchor_id(label: &str) -> String {
    if !label.is_ascii() {
        return ascii_label(label);
    }
    let mut out = String::with_capacity(label.len());
    for byte in label.bytes() {
        match byte {
            b' ' => out.push_str("%20"),
            b'"' | b'#' | b'%' | b'<' | b'>' | b'\\' | b'^' | b'`' | b'{' | b'|' | b'}' => {
                let _ = write!(out, "%{byte:02X}");
            }
            _ => out.push(byte as char),
        }
    }
    out
}

/// ASCII stand-in for a label with non-ASCII characters: the hex of its UTF-8 bytes. Stable, so
/// a label and its references always agree.
fn ascii_label(label: &str) -> String {
    let mut out = String::from("ov-u");
    for byte in label.bytes() {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// The formula wrapped in `<{tag} class=… data-md-tex=…>`. A formula that can not be
/// converted keeps its source in a `<code>` and is marked `data-md-math-error`; the reader adds
/// a localized hint. The converter escapes text, and its output still goes through the HTML
/// whitelist (it can emit links via `\href`, for instance).
fn formula_html(kind: FormulaKind, tex: &str, mathml: Option<&str>) -> String {
    let (tag, mut class, source_line) = match kind {
        FormulaKind::Inline => ("span", MATH_CLASS.to_string(), None),
        FormulaKind::Display => ("span", format!("{MATH_CLASS} {DISPLAY_CLASS}"), None),
        FormulaKind::Block(line) => ("div", format!("{MATH_CLASS} {DISPLAY_CLASS}"), line),
    };
    let line_attr = source_line
        .map(|line| format!(r#" data-source-line="{line}""#))
        .unwrap_or_default();
    let source = escape_html(tex);
    match mathml {
        Some(mathml) => {
            if is_empty_math(mathml) {
                class.push(' ');
                class.push_str(DEFS_CLASS);
            } else if has_full_width_table(mathml) {
                class.push(' ');
                class.push_str(NUMBERED_CLASS);
            }
            let mathml = sanitize::sanitize_fragment(mathml);
            format!(r#"<{tag} class="{class}"{line_attr} data-md-tex="{source}">{mathml}</{tag}>"#)
        }
        None => format!(
            r#"<{tag} class="{class}"{line_attr} data-md-tex="{source}" data-md-math-error=""><code>{source}</code></{tag}>"#
        ),
    }
}

/// Output of a formula that only defines macros.
fn is_empty_math(mathml: &str) -> bool {
    mathml == "<math></math>" || mathml == r#"<math display="block"></math>"#
}

/// Numbered environments (and their starred forms) come out as a full-width table, with columns
/// for the equation numbers.
fn has_full_width_table(mathml: &str) -> bool {
    mathml
        .strip_prefix(r#"<math display="block"><mtable"#)
        .and_then(|rest| rest.split_once('>'))
        .is_some_and(|(attrs, _)| attrs.contains("width: 100%"))
}

fn config(global_group: bool) -> MathCoreConfig {
    MathCoreConfig {
        // Equation tags get ids; keep them inside the renderer's namespace.
        id_prefix: "ov-md-math-".to_string(),
        global_group,
        ..Default::default()
    }
}

/// Converter for formulas on their own: definitions stay local to the formula.
fn local_converter() -> &'static LatexToMathML {
    static CONVERTER: OnceLock<LatexToMathML> = OnceLock::new();
    CONVERTER.get_or_init(|| LatexToMathML::new(config(false), Vec::new()).unwrap_or_default())
}

/// Converter for whole documents: top-level definitions stay defined for later formulas.
fn document_converter() -> &'static LatexToMathML {
    static CONVERTER: OnceLock<LatexToMathML> = OnceLock::new();
    CONVERTER.get_or_init(|| LatexToMathML::new(config(true), Vec::new()).unwrap_or_default())
}

fn is_cjk(c: char) -> bool {
    matches!(c,
        '\u{3000}'..='\u{30FF}'   // CJK punctuation, hiragana, katakana
        | '\u{3400}'..='\u{4DBF}' // CJK extension A
        | '\u{4E00}'..='\u{9FFF}' // CJK unified ideographs
        | '\u{AC00}'..='\u{D7AF}' // Hangul syllables
        | '\u{F900}'..='\u{FAFF}' // CJK compatibility ideographs
        | '\u{FF00}'..='\u{FFEF}') // full-width forms
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render(formulas: &[(&str, FormulaKind)]) -> Vec<String> {
        let owned: Vec<(String, FormulaKind)> = formulas
            .iter()
            .map(|&(tex, kind)| (tex.to_string(), kind))
            .collect();
        render_formulas_ctx(&owned, None, None).expect("not cancelled")
    }

    fn render_one(tex: &str, kind: FormulaKind) -> String {
        render(&[(tex, kind)]).remove(0)
    }

    const INLINE: FormulaKind = FormulaKind::Inline;
    const DISPLAY: FormulaKind = FormulaKind::Display;

    #[test]
    fn converts_inline_and_display_formulas_to_mathml() {
        let inline = render_one("x^2", INLINE);
        assert!(
            inline.starts_with(r#"<span class="ov-md-math" data-md-tex="x^2"><math>"#),
            "{inline}"
        );
        assert!(inline.contains("<msup><mi>x</mi><mn>2</mn></msup>"));
        let display = render_one(r"\frac{a}{b}", DISPLAY);
        assert!(display.contains(r#"class="ov-md-math ov-md-math-display""#));
        assert!(display.contains(r#"<math display="block">"#));
        assert!(display.contains("<mfrac>"));
        let block = render_one("\\sum_{i=0}^N x_i\n", FormulaKind::Block(Some(7)));
        assert!(block.starts_with(
            r#"<div class="ov-md-math ov-md-math-display" data-source-line="7" data-md-tex="\sum_{i=0}^N x_i">"#
        ), "{block}");
    }

    #[test]
    fn accepts_github_backtick_inline_math() {
        let html = render_one(r"`\sqrt{2}`", INLINE);
        assert!(html.contains(r#"data-md-tex="\sqrt{2}""#));
        assert!(html.contains("<msqrt>"));
    }

    #[test]
    fn falls_back_to_marked_source_for_invalid_or_oversized_formulas() {
        let unknown = render_one(r"\unknowncommand{x}", INLINE);
        assert_eq!(
            unknown,
            r#"<span class="ov-md-math" data-md-tex="\unknowncommand{x}" data-md-math-error=""><code>\unknowncommand{x}</code></span>"#
        );
        let unbalanced = render_one(r"\frac{a}{", DISPLAY);
        assert!(unbalanced.contains("data-md-math-error"));
        let huge = render_one(&"x+".repeat(3000), INLINE);
        assert!(huge.contains("data-md-math-error") && !huge.contains("<math"));
    }

    #[test]
    fn escapes_text_and_drops_unsafe_links_from_formulas() {
        let html = render_one(r#"\text{<script>alert(1)</script> & "q"} < y"#, DISPLAY);
        assert!(!html.contains("<script"), "{html}");
        assert!(html.contains("&lt;script&gt;"));
        let link = render_one(r"\href{javascript:alert(1)}{click}", INLINE);
        assert!(!link.contains(r#"href="javascript"#), "{link}");
        let source = render_one(r#"\badcmd{"><img src=x onerror=alert(1)>}"#, INLINE);
        assert!(!source.contains("<img"), "{source}");
    }

    #[test]
    fn detects_prose_between_dollar_signs() {
        assert!(is_prose("5和"));
        assert!(is_prose("価格"));
        assert!(!is_prose(r"\text{面积} = a^2"));
        assert!(!is_prose("x+y"));
    }

    #[test]
    fn numbers_equations_through_the_document_and_resolves_references_both_ways() {
        let html = render(&[
            (r"\eqref{eq:later} \ref{eq:first}", INLINE),
            (
                r"\begin{equation} E=mc^2 \label{eq:first} \end{equation}",
                DISPLAY,
            ),
            (
                r"\begin{equation*} \text{unnumbered} \end{equation*}",
                DISPLAY,
            ),
            (
                r"\begin{align} a &= b \label{eq:later} \\ c &= d \notag \end{align}",
                DISPLAY,
            ),
            (r"\begin{equation} z \end{equation}", DISPLAY),
        ]);
        // Forward and backward references link to the equations' rows.
        assert!(
            html[0].contains(r##"<a href="#ov-md-math-eq:later">(2)</a>"##),
            "{}",
            html[0]
        );
        assert!(html[0].contains(r##"<a href="#ov-md-math-eq:first">(1)</a>"##));
        assert!(
            html[1].contains(r#"id="ov-md-math-eq:first""#),
            "{}",
            html[1]
        );
        assert!(html[1].contains("<mtext>(1)</mtext>"));
        assert!(!html[2].contains("<mtext>("), "starred: no number");
        assert!(html[3].contains("<mtext>(2)</mtext>") && !html[3].contains("(3)"));
        assert!(html[4].contains("<mtext>(3)</mtext>"), "{}", html[4]);
        for numbered in &html[1..] {
            assert!(
                numbered.contains(r#"class="ov-md-math ov-md-math-display ov-md-math-numbered""#)
            );
        }
    }

    #[test]
    fn allows_tag_and_label_in_plain_display_math() {
        let html = render(&[
            (r"x = 1 \tag{A}", DISPLAY),
            (r"y = 2 \label{eq:y}", FormulaKind::Block(Some(3))),
            (r"\eqref{eq:y} \eqref{missing}", INLINE),
        ]);
        assert!(html[0].contains("<mtext>(A)</mtext>"), "{}", html[0]);
        assert!(
            html[1].contains(r#"id="ov-md-math-eq:y""#) && html[1].contains("<mtext>(1)</mtext>")
        );
        assert!(html[2].contains(r##"<a href="#ov-md-math-eq:y">(1)</a>"##));
        assert!(
            html[2].contains("(??)"),
            "undefined references stay visible"
        );
        // The author's source is kept for "Copy LaTeX".
        assert!(html[0].contains(r#"data-md-tex="x = 1 \tag{A}""#));
    }

    #[test]
    fn accepts_non_ascii_labels() {
        let html = render(&[
            (
                r"\begin{equation} E = mc^2 \label{能量} \end{equation}",
                DISPLAY,
            ),
            (r"见 \eqref{能量}", INLINE),
        ]);
        let id = ascii_label("能量");
        assert!(
            html[0].contains(&format!(r#"id="ov-md-math-{id}""#)),
            "{}",
            html[0]
        );
        assert!(
            html[1].contains(&format!(r##"<a href="#ov-md-math-{id}">(1)</a>"##)),
            "{}",
            html[1]
        );
        assert!(html[1].contains(r#"data-md-tex="见 \eqref{能量}""#));
    }

    #[test]
    fn shares_macros_with_later_formulas_and_lets_redefinitions_win() {
        let html = render(&[
            (r"\newcommand{\vect}[1]{\mathbf{#1}}", DISPLAY),
            (r"\vect{v}", INLINE),
            (r"\newcommand{\vect}[1]{\vec{#1}} \vect{w}", INLINE),
            (r"\def\N{\mathbb{N}} \N", INLINE),
            (r"\N \vect{u}", INLINE),
        ]);
        assert!(
            html[0].contains(DEFS_CLASS) && html[0].contains(r#"<math display="block"></math>"#),
            "{}",
            html[0]
        );
        assert!(html[1].contains("𝐯"), "{}", html[1]);
        assert!(!html[2].contains("data-md-math-error"), "{}", html[2]);
        assert!(html[3].contains("ℕ"));
        assert!(
            html[4].contains("ℕ") && !html[4].contains("data-md-math-error"),
            "{}",
            html[4]
        );
    }

    #[test]
    fn documents_without_shared_state_render_exactly_as_formulas_alone() {
        let formulas = [(r"\frac{1}{2}", DISPLAY), (r"x_i", INLINE)];
        let together = render(&formulas);
        for (html, &(tex, kind)) in together.iter().zip(&formulas) {
            assert_eq!(html, &render_one(tex, kind));
        }
    }

    #[test]
    fn a_formula_failing_only_in_the_document_still_renders_on_its_own() {
        // The redefinition breaks `\alpha` for the rest of the document; the formula using it
        // falls back to converting alone, as every formula did before.
        let html = render(&[
            (r"\renewcommand{\alpha}{\nosuchcommand}", DISPLAY),
            (r"\alpha", INLINE),
        ]);
        assert!(!html[1].contains("data-md-math-error"), "{}", html[1]);
        assert!(html[1].contains("α"), "{}", html[1]);
        let prepared = prepare(
            r"\newcommand{\a}{x} \newcommand{\a}{y}",
            INLINE,
            Some(&mut HashSet::new()),
            None,
        );
        assert_eq!(prepared, r"\newcommand{\a}{x} \renewcommand{\a}{y}");
    }

    #[test]
    fn prepares_references_labels_and_wrapping_without_touching_control_symbols() {
        assert_eq!(prepare(r"\ref{a}", INLINE, None, None), r"\eqref{a}");
        assert_eq!(
            prepare(r"a \\label{x}", INLINE, None, None),
            r"a \\label{x}"
        );
        assert_eq!(
            prepare(r"x \tag{1}", DISPLAY, None, None),
            r"\begin{equation}x \tag{1}\end{equation}"
        );
        assert_eq!(prepare(r"x \tag{1}", INLINE, None, None), r"x \tag{1}");
        let in_env = r"\begin{align*} x \tag{1} \end{align*}";
        assert_eq!(prepare(in_env, DISPLAY, None, None), in_env);
        assert!(!uses_document_state(
            r"\begin{aligned} a \end{aligned} \\ \refx"
        ));
        assert!(uses_document_state(r"\begin{gather} a \end{gather}"));
    }
}
