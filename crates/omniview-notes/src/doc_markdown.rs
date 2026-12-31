//! Writes a note as standard Markdown. The editor writes single notes the same way
//! (`docToMarkdown` in `noteDoc.ts`); `tests/fixtures/note-doc.json` holds both to it.

use omniview_core::note_inline_text;
use serde_json::Value;

const MARK_ORDER: [&str; 7] = [
    "link",
    "bold",
    "italic",
    "strike",
    "underline",
    "highlight",
    "code",
];

fn children(node: &Value) -> &[Value] {
    node.get("content")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

fn kind(node: &Value) -> &str {
    node.get("type").and_then(Value::as_str).unwrap_or("")
}

fn attr<'a>(node: &'a Value, key: &str) -> Option<&'a Value> {
    node.get("attrs")?.get(key)
}

fn mark<'a>(node: &'a Value, name: &str) -> Option<&'a Value> {
    let marks = node.get("marks")?.as_array()?;
    marks.iter().find(|mark| kind(mark) == name)
}

fn href(node: &Value) -> &str {
    mark(node, "link")
        .and_then(|link| attr(link, "href"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

// `None` stands for the start or end of a line.
fn is_space(ch: Option<char>) -> bool {
    ch.is_none_or(char::is_whitespace)
}

fn is_letter(ch: Option<char>) -> bool {
    ch.is_some_and(char::is_alphanumeric)
}

fn is_punct(ch: Option<char>) -> bool {
    !is_space(ch) && !is_letter(ch)
}

fn starts_entity(rest: &[char]) -> bool {
    let rest = rest.strip_prefix(&['#']).unwrap_or(rest);
    let name = rest
        .iter()
        .take_while(|c| c.is_ascii_alphanumeric())
        .count();
    name > 0 && name < 32 && rest.get(name) == Some(&';')
}

/// Escapes only what a Markdown reader would take for a mark: `a[0]` and `2 * 3` stay.
fn escape_inline(text: &str, in_label: bool) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    for (i, &ch) in chars.iter().enumerate() {
        let prev = i.checked_sub(1).map(|p| chars[p]);
        let next = chars.get(i + 1).copied();
        let spaced = prev.is_some() && next.is_some() && is_space(prev) && is_space(next);
        let marks = match ch {
            '\\' => next.is_none_or(|c| c.is_ascii_punctuation()),
            '`' => true,
            '*' => !spaced,
            '_' => !(is_letter(prev) && is_letter(next)),
            '~' => next == Some('~'),
            '[' => in_label,
            ']' => in_label || next == Some('('),
            '<' => next.is_some_and(|c| c.is_ascii_alphabetic() || matches!(c, '/' | '!' | '?')),
            '&' => starts_entity(&chars[i + 1..]),
            _ => false,
        };
        if marks {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

fn longest_backticks(text: &str) -> usize {
    text.split(|c| c != '`').map(str::len).max().unwrap_or(0)
}

fn code_span(text: &str) -> String {
    let fence = "`".repeat(longest_backticks(text) + 1);
    let spaced = text.len() > 1 && text.starts_with(' ') && text.ends_with(' ');
    let pads = text.starts_with('`') || text.ends_with('`') || spaced;
    let pad = if pads && !text.trim().is_empty() {
        " "
    } else {
        ""
    };
    format!("{fence}{pad}{text}{pad}{fence}")
}

fn link_target(href: &str) -> String {
    let mut depth = 0i32;
    for ch in href.chars() {
        depth += i32::from(ch == '(') - i32::from(ch == ')');
        if depth < 0 {
            break;
        }
    }
    let mut out = String::with_capacity(href.len());
    for ch in href.chars() {
        match ch {
            '<' => out.push_str("%3C"),
            '>' => out.push_str("%3E"),
            '(' if depth != 0 => out.push_str("%28"),
            ')' if depth != 0 => out.push_str("%29"),
            c if c.is_whitespace() => {
                let mut bytes = [0; 4];
                for byte in c.encode_utf8(&mut bytes).bytes() {
                    out.push_str(&format!("%{byte:02X}"));
                }
            }
            c => out.push(c),
        }
    }
    out
}

fn wrap_mark(name: &str, body: &str, before: Option<char>, after: Option<char>) -> String {
    let core = body.trim();
    if core.is_empty() {
        return body.to_string();
    }
    let lead = &body[..body.len() - body.trim_start().len()];
    let trail = &body[body.trim_end().len()..];
    let (mark, tag) = match name {
        "underline" => return format!("{lead}<u>{core}</u>{trail}"),
        "highlight" => return format!("{lead}=={core}=={trail}"),
        "bold" => ("**", "strong"),
        "italic" => ("*", "em"),
        _ => ("~~", "del"),
    };
    let prev = if lead.is_empty() { before } else { Some(' ') };
    let next = if trail.is_empty() { after } else { Some(' ') };
    // Readers do not take a mark between a letter and punctuation, or next to another one.
    let opens = !is_letter(prev) || !is_punct(core.chars().next());
    let closes = !is_letter(next) || !is_punct(core.chars().next_back());
    let sign = mark.chars().next();
    if opens && closes && prev != sign && next != sign {
        format!("{lead}{mark}{core}{mark}{trail}")
    } else {
        format!("{lead}<{tag}>{core}</{tag}>{trail}")
    }
}

fn inline(
    nodes: &[Value],
    level: usize,
    before: Option<char>,
    after: Option<char>,
    in_label: bool,
) -> String {
    let is_break = |node: &Value| kind(node) == "hardBreak";
    let Some(&name) = MARK_ORDER.get(level) else {
        return nodes
            .iter()
            .map(|node| {
                if is_break(node) {
                    "<br>".to_string()
                } else {
                    escape_inline(&note_inline_text(node), in_label)
                }
            })
            .collect();
    };
    let mut out = String::new();
    let mut i = 0;
    while i < nodes.len() {
        let on = mark(&nodes[i], name).is_some();
        let same = |node: &Value| {
            mark(node, name).is_some() == on && (name != "link" || href(node) == href(&nodes[i]))
        };
        let end = i + nodes[i..].iter().take_while(|node| same(node)).count();
        let run = &nodes[i..end];
        let prev = out.chars().next_back().or(before);
        let next = match nodes.get(end) {
            Some(node) => note_inline_text(node).chars().next(),
            None => after,
        };
        if !on {
            out.push_str(&inline(run, level + 1, prev, next, in_label));
        } else if name == "code" {
            for node in run {
                if is_break(node) {
                    out.push_str("<br>");
                } else {
                    out.push_str(&code_span(&note_inline_text(node)));
                }
            }
        } else if name == "link" {
            let target = href(&run[0]);
            let label: String = run.iter().map(note_inline_text).collect();
            let single = |node: &Value| {
                node.get("marks")
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len)
                    == 1
            };
            if label == target && run.iter().all(single) {
                out.push_str(&format!("<{}>", link_target(target)));
            } else {
                let label = inline(run, level + 1, Some('['), Some(']'), true);
                out.push_str(&format!("[{label}]({})", link_target(target)));
            }
        } else {
            let inner = Some(match name {
                "bold" | "italic" => '*',
                "strike" => '~',
                _ => '>',
            });
            let body = inline(run, level + 1, inner, inner, in_label);
            out.push_str(&wrap_mark(name, &body, prev, next));
        }
        i = end;
    }
    out
}

/// Keeps the start of a paragraph from being read as a heading, a list, a quote or code.
fn guard_line(line: &str) -> String {
    let rest = line.trim_start_matches([' ', '\t']);
    let indent = &line[..line.len() - rest.len()];
    let columns: usize = indent.chars().map(|c| if c == '\t' { 4 } else { 1 }).sum();
    let ends = |tail: &str| tail.is_empty() || tail.starts_with(char::is_whitespace);
    let hashes = rest.len() - rest.trim_start_matches('#').len();
    let dashes = rest.len() - rest.trim_start_matches('-').len();
    let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let definition = rest
        .strip_prefix('[')
        .and_then(|tail| tail.split_once(']'))
        .is_some_and(|(name, tail)| !name.is_empty() && tail.starts_with(':'));
    let check_box = ["[ ]", "[x]", "[X]"].iter().any(|b| {
        rest.strip_prefix(b)
            .is_some_and(|t| t.starts_with(char::is_whitespace))
    });
    let mut out = if columns > 3 {
        "&nbsp;".repeat(columns)
    } else {
        indent.to_string()
    };
    if ((1..=6).contains(&hashes) && ends(&rest[hashes..]))
        || rest.starts_with('>')
        || rest.strip_prefix(['-', '+']).is_some_and(ends)
        || (dashes >= 3 && rest[dashes..].trim().is_empty())
        || definition
        || check_box
    {
        out.push('\\');
        out.push_str(rest);
    } else if (1..=9).contains(&digits) && rest[digits..].strip_prefix(['.', ')']).is_some_and(ends)
    {
        out.push_str(&rest[..digits]);
        out.push('\\');
        out.push_str(&rest[digits..]);
    } else {
        out.push_str(rest);
    }
    out
}

fn list(node: &Value, image: &dyn Fn(&str, &str) -> String, indent: &str) -> String {
    let start = attr(node, "start").and_then(Value::as_u64).unwrap_or(1);
    let mut lines = Vec::new();
    for (item, number) in children(node).iter().zip(start..) {
        let marker = if kind(node) == "orderedList" {
            format!("{number}. ")
        } else {
            "- ".to_string()
        };
        let parts = children(item);
        let head = parts.first().map_or(String::new(), |line| {
            guard_line(&inline(children(line), 0, None, None, false))
        });
        lines.push(format!("{indent}{marker}{head}"));
        let deeper = format!("{indent}{}", " ".repeat(marker.len().max(4)));
        for below in parts.iter().skip(1) {
            lines.push(block(below, image, &deeper));
        }
    }
    lines.join("\n")
}

fn block(node: &Value, image: &dyn Fn(&str, &str) -> String, indent: &str) -> String {
    let line = || inline(children(node), 0, None, None, false);
    let text = |key: &str| attr(node, key).and_then(Value::as_str).unwrap_or("");
    match kind(node) {
        "heading" => {
            let level = attr(node, "level").and_then(Value::as_u64).unwrap_or(1);
            format!("{} {}", "#".repeat(level.clamp(1, 6) as usize), line())
        }
        "quote" => format!("> {}", guard_line(&line())),
        "todo" => {
            let checked = attr(node, "checked").and_then(Value::as_bool) == Some(true);
            format!("- [{}] {}", if checked { 'x' } else { ' ' }, line())
        }
        "divider" => "---".to_string(),
        "image" => image(text("attachmentId"), text("alt")),
        "codeBlock" => {
            let code = note_inline_text(node);
            let fence = "`".repeat(longest_backticks(&code).max(2) + 1);
            format!("{fence}{}\n{code}\n{fence}", text("language"))
        }
        "bulletList" | "orderedList" => list(node, image, indent),
        _ => guard_line(&line()),
    }
}

/// Colors and alignment have no counterpart in Markdown and are left out.
pub(crate) fn doc_to_markdown(doc: &Value, image: &dyn Fn(&str, &str) -> String) -> String {
    let mut out = String::new();
    let mut last = "";
    for node in children(doc) {
        let text = block(node, image, "");
        if text.is_empty() {
            continue;
        }
        // Check boxes in a row are one list.
        if !last.is_empty() {
            let together = last == "todo" && kind(node) == "todo";
            out.push_str(if together { "\n" } else { "\n\n" });
        }
        out.push_str(&text);
        last = kind(node);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_the_markdown_the_editor_writes() {
        let cases: Vec<Value> =
            serde_json::from_str(include_str!("../../../tests/fixtures/note-doc.json")).unwrap();
        assert!(cases.len() > 10);
        for case in cases {
            let markdown = doc_to_markdown(&case["doc"], &|id, alt| {
                format!("![{alt}](assets/{id}.png)")
            });
            assert_eq!(markdown, case["markdown"], "{}", case["name"]);
            let text = omniview_core::note_text(&serde_json::json!({"doc": case["doc"]}));
            assert_eq!(text.unwrap(), case["text"], "{}", case["name"]);
        }
    }
}
