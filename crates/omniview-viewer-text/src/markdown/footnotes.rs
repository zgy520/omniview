use pulldown_cmark::{html, CowStr, Event, Tag, TagEnd};
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;

/// Moves footnote definitions out of the document flow into a GitHub-style list at the end.
///
/// - Footnotes are numbered by first reference, in reading order (references inside footnotes
///   count after the body that contains them).
/// - Every id is namespaced (`ov-md-fn-{n}`, `ov-md-fnref-{n}[-{k}]`) so author labels can never
///   collide with headings or with element ids of the surrounding application.
/// - Each footnote gets one back-link per reference. Definitions that are never referenced keep
///   their content and are appended after the referenced ones, without back-links.
/// - References to undefined labels stay literal text (`[^label]`).
///
/// Returns the remaining events and the rendered footnote section (empty when there is none).
/// Whole-document footnote context for rendering one chunk (`MD-02`): global numbers,
/// reference-occurrence offsets before the chunk, and the labels this chunk may emit
/// (referenced here, or never referenced anywhere). Without it a chunk renumbers from 1
/// and repeats every definition in the document.
#[derive(Debug, Clone, Default)]
pub(super) struct FootnoteContext {
    pub numbers: HashMap<String, usize>,
    pub ref_offsets: HashMap<String, usize>,
    pub allowed: HashSet<String>,
}

pub(super) fn relocate_footnotes_ctx<'a>(
    events: Vec<Event<'a>>,
    ctx: Option<&FootnoteContext>,
) -> (Vec<Event<'a>>, String) {
    let (main, defs, def_index) = split_definitions(events);
    // In chunk mode drop definitions this chunk neither references nor owns as
    // globally-unreferenced, so mounted chunks do not repeat the whole footnote list.
    let (defs, def_index) = match ctx {
        Some(ctx) => {
            let mut kept = Vec::new();
            let mut index = HashMap::new();
            for (key, &old) in &def_index {
                if ctx.allowed.contains(key) {
                    index.insert(key.clone(), kept.len());
                    kept.push((old, key.clone()));
                }
            }
            kept.sort_by_key(|(old, _)| *old);
            let index: HashMap<String, usize> = kept
                .iter()
                .enumerate()
                .map(|(new, (_, key))| (key.clone(), new))
                .collect();
            let mut defs: Vec<Option<Vec<Event<'a>>>> = defs.into_iter().map(Some).collect();
            let kept_defs = kept
                .into_iter()
                .map(|(old, _)| defs[old].take().unwrap_or_default())
                .collect();
            (kept_defs, index)
        }
        None => (defs, def_index),
    };

    let mut numbering = Numbering::new(defs.len());
    if let Some(ctx) = ctx {
        for (key, &def) in &def_index {
            if let Some(&number) = ctx.numbers.get(key) {
                numbering.preset(def, number);
            }
            numbering.ref_counts[def] = ctx.ref_offsets.get(key).copied().unwrap_or(0);
        }
    }
    let main = rewrite_references(main, &def_index, &mut numbering);

    let mut bodies: Vec<Option<Vec<Event<'a>>>> = defs.into_iter().map(Some).collect();
    let mut processed: Vec<(usize, Vec<Event<'a>>)> = Vec::new();
    let mut next_unreferenced = 0usize;
    loop {
        if processed.len() < numbering.order.len() {
            let def = numbering.order[processed.len()];
            let body = bodies[def].take().unwrap_or_default();
            let body = rewrite_references(body, &def_index, &mut numbering);
            processed.push((def, body));
            continue;
        }
        while next_unreferenced < bodies.len() && numbering.number_of[next_unreferenced] != 0 {
            next_unreferenced += 1;
        }
        if next_unreferenced >= bodies.len() {
            break;
        }
        numbering.assign(next_unreferenced);
    }

    if processed.is_empty() {
        return (main, String::new());
    }

    processed.sort_by_key(|(def, _)| numbering.number_of[*def]);
    let mut section =
        String::from(r#"<section class="ov-md-footnotes" data-testid="md-footnotes"><ol>"#);
    for (def, body) in processed {
        let number = numbering.number_of[def];
        let mut body_html = String::new();
        html::push_html(&mut body_html, body.into_iter());
        let backrefs = backref_html(number, &numbering.chunk_refs[def]);
        // Like GitHub, keep the back-links inside the last paragraph when there is one.
        let content_len = body_html.trim_end().len();
        if !backrefs.is_empty() && body_html[..content_len].ends_with("</p>") {
            body_html.insert_str(content_len - "</p>".len(), &backrefs);
        } else {
            body_html.push_str(&backrefs);
        }
        let _ = write!(section, r#"<li id="ov-md-fn-{number}">"#);
        section.push_str(&body_html);
        section.push_str("</li>");
    }
    section.push_str("</ol></section>");
    (main, section)
}

type SplitDefinitions<'a> = (Vec<Event<'a>>, Vec<Vec<Event<'a>>>, HashMap<String, usize>);

fn split_definitions(events: Vec<Event<'_>>) -> SplitDefinitions<'_> {
    let mut main = Vec::with_capacity(events.len());
    let mut defs = Vec::new();
    let mut def_index = HashMap::new();
    let mut current: Option<(String, Vec<Event<'_>>)> = None;
    let mut depth = 0usize;

    for event in events {
        match event {
            Event::Start(Tag::FootnoteDefinition(label)) => {
                depth += 1;
                if depth == 1 {
                    current = Some((footnote_key(&label), Vec::new()));
                }
            }
            Event::End(TagEnd::FootnoteDefinition) => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    if let Some((key, body)) = current.take() {
                        keep_first_definition(key, body, &mut defs, &mut def_index);
                    }
                }
            }
            other => match current.as_mut() {
                Some((_, body)) => body.push(other),
                None => main.push(other),
            },
        }
    }
    if let Some((key, body)) = current.take() {
        keep_first_definition(key, body, &mut defs, &mut def_index);
    }
    (main, defs, def_index)
}

/// The first definition of a label wins, as in GitHub.
fn keep_first_definition<'a>(
    key: String,
    body: Vec<Event<'a>>,
    defs: &mut Vec<Vec<Event<'a>>>,
    def_index: &mut HashMap<String, usize>,
) {
    if let std::collections::hash_map::Entry::Vacant(slot) = def_index.entry(key) {
        slot.insert(defs.len());
        defs.push(body);
    }
}

struct Numbering {
    /// Footnote number per definition; `0` means not numbered yet.
    number_of: Vec<usize>,
    /// Definitions in footnote-number order.
    order: Vec<usize>,
    ref_counts: Vec<usize>,
    /// Reference occurrence numbers emitted by this render, per definition (back-links).
    chunk_refs: Vec<Vec<usize>>,
}

impl Numbering {
    fn new(len: usize) -> Self {
        Self {
            number_of: vec![0; len],
            order: Vec::new(),
            ref_counts: vec![0; len],
            chunk_refs: vec![Vec::new(); len],
        }
    }

    fn preset(&mut self, def: usize, number: usize) {
        self.number_of[def] = number;
    }

    fn assign(&mut self, def: usize) -> usize {
        if self.number_of[def] == 0 {
            self.number_of[def] = self.order.len() + 1;
        }
        if !self.order.contains(&def) {
            self.order.push(def);
        }
        self.number_of[def]
    }
}

fn rewrite_references<'a>(
    events: Vec<Event<'a>>,
    def_index: &HashMap<String, usize>,
    numbering: &mut Numbering,
) -> Vec<Event<'a>> {
    events
        .into_iter()
        .map(|event| match event {
            Event::FootnoteReference(label) => match def_index.get(&footnote_key(&label)) {
                Some(&def) => {
                    let number = numbering.assign(def);
                    numbering.ref_counts[def] += 1;
                    numbering.chunk_refs[def].push(numbering.ref_counts[def]);
                    let ref_id = reference_id(number, numbering.ref_counts[def]);
                    Event::InlineHtml(CowStr::from(format!(
                        r##"<sup class="ov-md-fnref"><a href="#ov-md-fn-{number}" id="{ref_id}" data-md-fnref="{number}">{number}</a></sup>"##
                    )))
                }
                None => Event::Text(CowStr::from(format!("[^{label}]"))),
            },
            other => other,
        })
        .collect()
}

fn reference_id(number: usize, nth: usize) -> String {
    if nth <= 1 {
        format!("ov-md-fnref-{number}")
    } else {
        format!("ov-md-fnref-{number}-{nth}")
    }
}

fn backref_html(number: usize, refs: &[usize]) -> String {
    let mut out = String::new();
    for &nth in refs {
        let ref_id = reference_id(number, nth);
        // U+FE0E keeps the arrow in text presentation instead of an emoji glyph.
        let _ = write!(
            out,
            r##" <a href="#{ref_id}" class="ov-md-fn-backref" data-md-fn-backref="">↩&#xFE0E;"##
        );
        if nth > 1 {
            let _ = write!(out, "<sup>{nth}</sup>");
        }
        out.push_str("</a>");
    }
    out
}

/// Footnote labels match case-insensitively with collapsed whitespace, as in GFM.
pub(super) fn footnote_key(label: &str) -> String {
    label
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}
