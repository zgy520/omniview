//! The document format of canvas notes (ADR-028), as far as storage and search need it. The
//! format is described in `apps/desktop/src/components/canvas/noteDoc.ts`.

use serde_json::Value;

/// Notes from before this format name their pictures in their text.
const LEGACY_IMAGE: &str = "](ov-att://";

fn children(node: &Value) -> impl Iterator<Item = &Value> {
    node.get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
}

fn kind(node: &Value) -> &str {
    node.get("type").and_then(Value::as_str).unwrap_or("")
}

/// The visible text of one line, without its formats.
pub fn note_inline_text(node: &Value) -> String {
    match kind(node) {
        "text" => node
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        "hardBreak" => "\n".to_string(),
        _ => children(node).map(note_inline_text).collect(),
    }
}

fn push_lines(node: &Value, indent: &str, out: &mut Vec<String>) {
    let attr = |key: &str| node.get("attrs").and_then(|attrs| attrs.get(key));
    match kind(node) {
        list @ ("bulletList" | "orderedList") => {
            let start = attr("start").and_then(Value::as_u64).unwrap_or(1);
            for (item, number) in children(node).zip(start..) {
                let marker = if list == "orderedList" {
                    format!("{number}. ")
                } else {
                    "- ".to_string()
                };
                let mut parts = children(item);
                let first = parts.next().map(note_inline_text).unwrap_or_default();
                out.push(format!("{indent}{marker}{first}"));
                for below in parts {
                    push_lines(below, &format!("{indent}    "), out);
                }
            }
        }
        "todo" => {
            let checked = attr("checked").and_then(Value::as_bool).unwrap_or(false);
            let mark = if checked { 'x' } else { ' ' };
            out.push(format!("- [{mark}] {}", note_inline_text(node)));
        }
        "divider" => out.push("---".to_string()),
        "image" => {
            if let Some(alt) = attr("alt")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.push(alt.to_string());
            }
        }
        _ => out.push(note_inline_text(node)),
    }
}

/// Readable text of a note: every character as typed, with list markers and check boxes. Notes
/// from before this format hold their text as it is.
pub fn note_text(payload: &Value) -> Option<String> {
    let Some(doc) = payload.get("doc") else {
        return payload
            .get("text")
            .and_then(Value::as_str)
            .map(str::to_string);
    };
    let mut lines = Vec::new();
    for node in children(doc) {
        push_lines(node, "", &mut lines);
    }
    Some(lines.join("\n"))
}

/// Addresses behind the text of a note.
pub fn note_links(payload: &Value) -> Vec<String> {
    fn visit(node: &Value, out: &mut Vec<String>) {
        for mark in node
            .get("marks")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let href = mark.get("attrs").and_then(|attrs| attrs.get("href"));
            if let Some(href) = href.and_then(Value::as_str) {
                if !out.iter().any(|known| known == href) {
                    out.push(href.to_string());
                }
            }
        }
        children(node).for_each(|child| visit(child, out));
    }
    let mut out = Vec::new();
    if let Some(doc) = payload.get("doc") {
        visit(doc, &mut out);
    }
    out
}

/// Pictures a note refers to, wherever they are named: also by formats of a later version, and by
/// the text of notes from before this format. Nothing that is still named may be cleaned up.
pub fn note_attachment_ids(payload: &Value) -> Vec<String> {
    fn add(id: &str, out: &mut Vec<String>) {
        if !id.is_empty() && !out.iter().any(|known| known == id) {
            out.push(id.to_string());
        }
    }
    fn visit(value: &Value, out: &mut Vec<String>) {
        match value {
            Value::String(text) => {
                for rest in text.split(LEGACY_IMAGE).skip(1) {
                    if let Some((id, _)) = rest.split_once(')') {
                        add(id, out);
                    }
                }
            }
            Value::Array(items) => items.iter().for_each(|item| visit(item, out)),
            Value::Object(fields) => {
                for (key, field) in fields {
                    match field {
                        Value::String(id) if key == "attachmentId" => add(id, out),
                        _ => visit(field, out),
                    }
                }
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    visit(payload, &mut out);
    out
}

/// Gives the pictures of a note new ids, for a copy that has its own.
pub fn remap_note_attachments(payload: &mut Value, new_id: &dyn Fn(&str) -> Option<String>) {
    match payload {
        Value::String(text) if text.contains(LEGACY_IMAGE) => {
            let mut parts = text.split(LEGACY_IMAGE);
            let mut out = parts.next().unwrap_or("").to_string();
            for rest in parts {
                out.push_str(LEGACY_IMAGE);
                match rest.split_once(')') {
                    Some((id, after)) => {
                        out.push_str(&new_id(id).unwrap_or_else(|| id.to_string()));
                        out.push(')');
                        out.push_str(after);
                    }
                    None => out.push_str(rest),
                }
            }
            *text = out;
        }
        Value::Array(items) => {
            for item in items {
                remap_note_attachments(item, new_id);
            }
        }
        Value::Object(fields) => {
            for (key, field) in fields.iter_mut() {
                match field {
                    Value::String(id) if key == "attachmentId" => {
                        if let Some(new) = new_id(id) {
                            *id = new;
                        }
                    }
                    _ => remap_note_attachments(field, new_id),
                }
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_text_links_and_pictures_and_remaps_them() {
        let mut note = json!({"doc": {"type": "doc", "content": [
            {"type": "paragraph", "content": [
                {"type": "text", "text": "if a=="},
                {"type": "text", "text": "b", "marks": [{"type": "bold"}, {"type": "link", "attrs": {"href": "https://a.b/c"}}]},
                {"type": "hardBreak"},
                {"type": "text", "text": "2*3*4"}
            ]},
            {"type": "orderedList", "attrs": {"start": 3}, "content": [{"type": "listItem", "content": [
                {"type": "paragraph", "content": [{"type": "text", "text": "x"}]},
                {"type": "bulletList", "content": [{"type": "listItem", "content": [{"type": "paragraph"}]}]}
            ]}]},
            {"type": "todo", "attrs": {"checked": true}, "content": [{"type": "text", "text": "done"}]},
            {"type": "image", "attrs": {"attachmentId": "one", "alt": "shot"}},
            {"type": "later", "attrs": {"parts": [{"attachmentId": "two"}]}}
        ]}});
        assert_eq!(
            note_text(&note).unwrap(),
            "if a==b\n2*3*4\n3. x\n    - \n- [x] done\nshot\n"
        );
        assert_eq!(note_links(&note), ["https://a.b/c"]);
        assert_eq!(note_attachment_ids(&note), ["one", "two"]);
        remap_note_attachments(&mut note, &|id| (id == "one").then(|| "new".to_string()));
        assert_eq!(note_attachment_ids(&note), ["new", "two"]);

        let mut old = json!({"text": "a ![](ov-att://one) b ![x](ov-att://two) c"});
        assert_eq!(note_attachment_ids(&old), ["one", "two"]);
        remap_note_attachments(&mut old, &|id| (id == "two").then(|| "new".to_string()));
        assert_eq!(old["text"], "a ![](ov-att://one) b ![x](ov-att://new) c");
        assert_eq!(note_text(&json!({"rows": []})), None);
    }
}
