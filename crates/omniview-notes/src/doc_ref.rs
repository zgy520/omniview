//! Reference cards (`doc_ref`) and the position they point to (ADR-026).

use omniview_core::{AnchorCoordinate, AppError, CanvasBlockDto, ResourceUri};
use serde_json::{json, Value};

/// Version 2 stores an [`AnchorCoordinate`], with text lines counted from zero as everywhere
/// else. Version 1 had shapes of its own and counted lines from one.
pub const DOC_REF_SCHEMA_VERSION: i64 = 2;

/// A text line whose byte position is not known. Payload: `{ "line": <from zero> }`.
pub const TEXT_LINE_FORMAT: &str = "omniview.text_line";
/// A cell in a sheet known only by position. Payload: `{ "sheet_index", "row", "col" }`.
pub const SHEET_INDEX_FORMAT: &str = "omniview.sheet_index";
/// A version 1 position that cannot be interpreted, kept as it was.
pub const LEGACY_FORMAT: &str = "omniview.legacy";

/// Brings a card from an older build or archive up to the current version. Other blocks and
/// newer versions are left alone.
pub fn upgrade_doc_ref(block: &mut CanvasBlockDto) {
    if block.block_type != "doc_ref" || block.schema_version >= DOC_REF_SCHEMA_VERSION {
        return;
    }
    block.anchor_json = block
        .anchor_json
        .take()
        .and_then(|raw| upgrade_anchor(&raw))
        .filter(|anchor| anchor.validate().is_ok())
        .and_then(|anchor| serde_json::to_string(&anchor).ok());
    block.schema_version = DOC_REF_SCHEMA_VERSION;
}

fn upgrade_anchor(raw: &str) -> Option<AnchorCoordinate> {
    let value: Value = serde_json::from_str(raw).ok()?;
    let long = |key: &str| value.get(key).and_then(Value::as_u64);
    let int = |key: &str| long(key).and_then(|n| u32::try_from(n).ok());
    let custom = |format: &str, payload: Value| AnchorCoordinate::Custom {
        format: format.to_string(),
        payload,
    };
    let kind = value.get("kind").and_then(Value::as_str).unwrap_or("");
    let known = match kind {
        "image_ref" => return None,
        "text_byte_range" => {
            let line = long("line_hint").and_then(|n| n.checked_sub(1));
            match (long("start_byte"), long("end_byte")) {
                (Some(start_byte), Some(end_byte)) if start_byte <= end_byte => {
                    Some(AnchorCoordinate::TextByteRange {
                        start_byte,
                        end_byte,
                        line_hint: line,
                    })
                }
                _ => line.map(|line| custom(TEXT_LINE_FORMAT, json!({ "line": line }))),
            }
        }
        "pdf_page_rect" => serde_json::from_value(value.clone())
            .ok()
            .filter(|anchor: &AnchorCoordinate| anchor.validate().is_ok())
            .or_else(|| {
                // Only the page was known: the whole page, as reading progress stores it.
                int("page_index").map(|page_index| AnchorCoordinate::PdfPageRect {
                    page_index,
                    x: 0.0,
                    y: 0.0,
                    w: 1.0,
                    h: 1.0,
                })
            }),
        "epub_chapter" => int("spine_index").map(|spine_index| {
            let step = (u64::from(spine_index) + 1) * 2;
            let block = long("block_index").unwrap_or(0);
            let offset = match long("char_offset") {
                Some(n) if n > 0 => format!(":{n}"),
                _ => String::new(),
            };
            // The block-index form the EPUB viewer keeps resolving for old bookmarks.
            AnchorCoordinate::EpubCfi {
                spine_index,
                cfi: format!("epubcfi(/6/{step}!/4/{block}{offset}[;ov=1])"),
            }
        }),
        "office_location" => match value.get("office_kind").and_then(Value::as_str) {
            Some("docx") => int("paragraph_index").map(|n| office_paragraph("docx", n)),
            Some("pptx") => int("slide_index").map(|n| office_paragraph("slide", n)),
            Some("spreadsheet") => match (int("sheet_index"), int("row"), int("col")) {
                (Some(sheet), Some(row), Some(col)) => Some(custom(
                    SHEET_INDEX_FORMAT,
                    json!({ "sheet_index": sheet, "row": row, "col": col }),
                )),
                _ => None,
            },
            _ => None,
        },
        _ => serde_json::from_value(value.clone()).ok(),
    };
    Some(known.unwrap_or_else(|| custom(LEGACY_FORMAT, value.clone())))
}

fn office_paragraph(section_id: &str, paragraph_index: u32) -> AnchorCoordinate {
    AnchorCoordinate::OfficeParagraph {
        section_id: section_id.to_string(),
        paragraph_index,
    }
}

/// A position of a known kind must be complete. Kinds from newer builds or plugins pass through.
pub fn validate_anchor_json(raw: &str) -> Result<(), AppError> {
    AnchorCoordinate::parse_stored(raw)
        .map(|_| ())
        .map_err(|_| AppError::internal("invalid_canvas_block_anchor_json"))
}

/// Removes addresses on this computer from a block that is about to be shared. They name the
/// user's folders and lead nowhere elsewhere. Plugin payloads stay opaque.
pub fn strip_local_addresses(block: &mut CanvasBlockDto) {
    let source = block.source_uri.take();
    if !matches!(
        block.block_type.as_str(),
        "doc_ref" | "file" | "image" | "audio" | "video"
    ) {
        return;
    }
    let Ok(Value::Object(mut payload)) = serde_json::from_str(&block.payload_json) else {
        return;
    };
    let mut address = source;
    for key in ["uri", "sourceUri", "localUri", "originalUri"] {
        if let Some(Value::String(old)) = payload.remove(key) {
            address.get_or_insert(old);
        }
    }
    // Cards show the name of the address, which can be newer than the stored title.
    if matches!(block.block_type.as_str(), "doc_ref" | "file") {
        let name = address
            .and_then(|uri| ResourceUri::parse(&uri).ok())
            .and_then(|uri| uri.last_segment());
        if let Some(name) = name {
            payload.insert("title".to_string(), Value::String(name));
        }
    }
    block.payload_json = Value::Object(payload).to_string();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card(anchor: Option<&str>) -> CanvasBlockDto {
        CanvasBlockDto {
            id: "ref-1".into(),
            page_id: "p".into(),
            block_type: "doc_ref".into(),
            x: 0.0,
            y: 0.0,
            w: 300.0,
            h: 156.0,
            z_index: 1,
            payload_json: r#"{"title":"old.txt","excerpt":"quoted","sourceUri":"file:///C:/Users/me/old.txt"}"#
                .into(),
            attachment_ids: vec![],
            file_id: None,
            canonical_key: None,
            source_uri: Some("file:///C:/Users/me/new%20name.txt".into()),
            anchor_json: anchor.map(str::to_string),
            source_missing: false,
            fallback_text: Some("quoted".into()),
            schema_version: 1,
            updated_at: 1,
        }
    }

    #[test]
    fn version_1_positions_become_standard_ones_exactly_once() {
        let custom = |format: &str, payload: Value| {
            serde_json::to_value(AnchorCoordinate::Custom {
                format: format.into(),
                payload,
            })
            .unwrap()
        };
        let cases = [
            (
                json!({"kind":"text_byte_range","start_byte":3,"end_byte":9,"line_hint":2}),
                json!({"kind":"text_byte_range","start_byte":3,"end_byte":9,"line_hint":1}),
            ),
            (
                json!({"kind":"text_byte_range","line_hint":3}),
                custom(TEXT_LINE_FORMAT, json!({"line":2})),
            ),
            (
                json!({"kind":"pdf_page_rect","page_index":4}),
                json!({"kind":"pdf_page_rect","page_index":4,"x":0.0,"y":0.0,"w":1.0,"h":1.0}),
            ),
            (
                json!({"kind":"epub_chapter","spine_index":2,"chapter_title":"C","block_index":7,"char_offset":5}),
                json!({"kind":"epub_cfi","spine_index":2,"cfi":"epubcfi(/6/6!/4/7:5[;ov=1])"}),
            ),
            (
                json!({"kind":"epub_chapter","spine_index":0,"block_index":1,"char_offset":0}),
                json!({"kind":"epub_cfi","spine_index":0,"cfi":"epubcfi(/6/2!/4/1[;ov=1])"}),
            ),
            (
                json!({"kind":"office_location","office_kind":"docx","sheet_index":0,"slide_index":0,"paragraph_index":12}),
                json!({"kind":"office_paragraph","section_id":"docx","paragraph_index":12}),
            ),
            (
                json!({"kind":"office_location","office_kind":"pptx","slide_index":3,"paragraph_index":0}),
                json!({"kind":"office_paragraph","section_id":"slide","paragraph_index":3}),
            ),
            (
                json!({"kind":"office_location","office_kind":"spreadsheet","sheet_index":1,"row":8,"col":2}),
                custom(SHEET_INDEX_FORMAT, json!({"sheet_index":1,"row":8,"col":2})),
            ),
            (
                json!({"kind":"epub_chapter","chapter_title":"C"}),
                custom(
                    LEGACY_FORMAT,
                    json!({"kind":"epub_chapter","chapter_title":"C"}),
                ),
            ),
        ];
        for (old, expected) in cases {
            let mut block = card(Some(&old.to_string()));
            upgrade_doc_ref(&mut block);
            let upgraded: Value =
                serde_json::from_str(block.anchor_json.as_deref().unwrap()).unwrap();
            assert_eq!(upgraded, expected, "{old}");
            assert_eq!(block.schema_version, DOC_REF_SCHEMA_VERSION);
            validate_anchor_json(block.anchor_json.as_deref().unwrap()).unwrap();
            let once = block.clone();
            upgrade_doc_ref(&mut block);
            assert_eq!(block, once, "a second pass must not move the line again");
        }
        for nothing in [
            None,
            Some(r#"{"kind":"image_ref","width":4,"height":3}"#),
            Some("not json"),
        ] {
            let mut block = card(nothing);
            upgrade_doc_ref(&mut block);
            assert_eq!(block.anchor_json, None);
        }
        let mut plugin = card(Some(r#"{"kind":"text_byte_range","line_hint":3}"#));
        plugin.block_type = "future.map".into();
        let before = plugin.clone();
        upgrade_doc_ref(&mut plugin);
        assert_eq!(plugin, before);
    }

    #[test]
    fn incomplete_known_positions_are_refused_and_unknown_kinds_kept() {
        assert!(validate_anchor_json(r#"{"kind":"pdf_page_rect","page_index":1}"#).is_err());
        assert!(validate_anchor_json(
            r#"{"kind":"text_byte_range","start_byte":9,"end_byte":1,"line_hint":null}"#
        )
        .is_err());
        assert!(validate_anchor_json("nope").is_err());
        validate_anchor_json(r#"{"kind":"future_kind","at":[1,2]}"#).unwrap();
    }

    #[test]
    fn sharing_drops_addresses_but_keeps_the_current_name() {
        let mut block = card(None);
        strip_local_addresses(&mut block);
        assert_eq!(block.source_uri, None);
        assert!(!block.payload_json.contains("Users"));
        let payload: Value = serde_json::from_str(&block.payload_json).unwrap();
        assert_eq!(payload["title"], "new name.txt");
        assert_eq!(payload["excerpt"], "quoted");
    }
}
