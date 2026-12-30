use crate::error::AppError;
use serde::{Deserialize, Serialize};

/// Cross-phase universal coordinate protocol shared by reading progress, annotations, and RAG citations.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AnchorCoordinate {
    TextByteRange {
        start_byte: u64,
        end_byte: u64,
        /// Counted from zero, like every other line number in the engine.
        line_hint: Option<u64>,
    },
    /// Normalized to the page. `0, 0, 1, 1` stands for the page as a whole.
    PdfPageRect {
        page_index: u32,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
    },
    EpubCfi {
        spine_index: u32,
        cfi: String,
    },
    SpreadsheetCell {
        sheet: String,
        row: u32,
        col: u32,
    },
    OfficeParagraph {
        section_id: String,
        paragraph_index: u32,
    },
    MediaTimestamp {
        start_ms: u64,
        end_ms: Option<u64>,
    },
    WebSelection {
        css_selector: String,
        text_quote: String,
        url_fragment: Option<String>,
    },
    /// Open extension anchor for optional/third-party plugins without modifying `omniview-core`.
    Custom {
        format: String,
        payload: serde_json::Value,
    },
}

/// Upper bounds for anchor string fields persisted in SQLite / sent over IPC.
pub const MAX_ANCHOR_STRING_BYTES: usize = 8 * 1024;
pub const MAX_ANCHOR_PAYLOAD_BYTES: usize = 16 * 1024;

impl AnchorCoordinate {
    const KINDS: [&'static str; 8] = [
        "text_byte_range",
        "pdf_page_rect",
        "epub_cfi",
        "spreadsheet_cell",
        "office_paragraph",
        "media_timestamp",
        "web_selection",
        "custom",
    ];

    /// Reads an anchor stored as text. `None` is a kind this build does not know, which
    /// callers must keep as it is. A known kind has to be complete and valid.
    pub fn parse_stored(raw: &str) -> Result<Option<Self>, AppError> {
        let bad = |_| AppError::internal("invalid_anchor");
        let value: serde_json::Value = serde_json::from_str(raw).map_err(bad)?;
        let known = value
            .get("kind")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|kind| Self::KINDS.contains(&kind));
        if !known {
            return Ok(None);
        }
        let anchor: Self = serde_json::from_value(value).map_err(bad)?;
        anchor.validate()?;
        Ok(Some(anchor))
    }

    /// Validates ranges and string sizes before an anchor is persisted or trusted.
    /// Returns a structured error (no user content echoed) on violation.
    pub fn validate(&self) -> Result<(), AppError> {
        fn bad() -> AppError {
            AppError::internal("invalid_anchor")
        }
        fn check_str(value: &str, allow_empty: bool) -> Result<(), AppError> {
            if (!allow_empty && value.trim().is_empty())
                || value.len() > MAX_ANCHOR_STRING_BYTES
                || value.chars().any(|c| c.is_control() && c != '\t')
            {
                return Err(bad());
            }
            Ok(())
        }
        match self {
            Self::TextByteRange {
                start_byte,
                end_byte,
                ..
            } => {
                if end_byte < start_byte {
                    return Err(bad());
                }
            }
            Self::PdfPageRect { x, y, w, h, .. } => {
                // Normalized page rect: finite, origin inside page, positive size,
                // and the rect must not extend absurdly past the page.
                let finite = [x, y, w, h].iter().all(|v| v.is_finite());
                if !finite
                    || *x < -0.5
                    || *y < -0.5
                    || *x > 1.5
                    || *y > 1.5
                    || *w <= 0.0
                    || *h <= 0.0
                    || *w > 2.0
                    || *h > 2.0
                {
                    return Err(bad());
                }
            }
            Self::EpubCfi { cfi, .. } => check_str(cfi, false)?,
            Self::SpreadsheetCell { sheet, .. } => check_str(sheet, false)?,
            Self::OfficeParagraph { section_id, .. } => check_str(section_id, true)?,
            Self::MediaTimestamp { start_ms, end_ms } => {
                if end_ms.is_some_and(|end| end < *start_ms) {
                    return Err(bad());
                }
            }
            Self::WebSelection {
                css_selector,
                text_quote,
                url_fragment,
            } => {
                check_str(css_selector, true)?;
                check_str(text_quote, true)?;
                if let Some(fragment) = url_fragment {
                    check_str(fragment, true)?;
                }
            }
            Self::Custom { format, payload } => {
                check_str(format, false)?;
                let encoded = serde_json::to_string(payload).map_err(|_| bad())?;
                if encoded.len() > MAX_ANCHOR_PAYLOAD_BYTES {
                    return Err(bad());
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn anchor_coordinate_round_trips_json() {
        let anchor = AnchorCoordinate::TextByteRange {
            start_byte: 1024,
            end_byte: 2048,
            line_hint: Some(42),
        };
        let encoded = serde_json::to_string(&anchor).expect("serialize anchor");
        assert!(encoded.contains("\"kind\":\"text_byte_range\""));
        let decoded: AnchorCoordinate = serde_json::from_str(&encoded).expect("deserialize anchor");
        assert_eq!(decoded, anchor);
    }

    #[test]
    fn stored_anchors_of_unknown_kinds_are_not_errors() {
        for kind in AnchorCoordinate::KINDS {
            // An unlisted kind would read as unknown and skip validation.
            let err = AnchorCoordinate::parse_stored(&format!(r#"{{"kind":"{kind}"}}"#));
            assert!(err.is_err(), "{kind} has required fields");
        }
        assert_eq!(
            AnchorCoordinate::parse_stored(r#"{"kind":"later"}"#).unwrap(),
            None
        );
        assert!(AnchorCoordinate::parse_stored("{").is_err());
    }

    #[test]
    fn validate_rejects_inverted_ranges_non_finite_rects_and_oversized_strings() {
        assert!(AnchorCoordinate::TextByteRange {
            start_byte: 10,
            end_byte: 9,
            line_hint: None,
        }
        .validate()
        .is_err());
        assert!(AnchorCoordinate::PdfPageRect {
            page_index: 0,
            x: f32::NAN,
            y: 0.0,
            w: 0.5,
            h: 0.5,
        }
        .validate()
        .is_err());
        assert!(AnchorCoordinate::PdfPageRect {
            page_index: 0,
            x: 0.1,
            y: 0.1,
            w: 0.0,
            h: 0.5,
        }
        .validate()
        .is_err());
        assert!(AnchorCoordinate::EpubCfi {
            spine_index: 0,
            cfi: "x".repeat(MAX_ANCHOR_STRING_BYTES + 1),
        }
        .validate()
        .is_err());
        assert!(AnchorCoordinate::MediaTimestamp {
            start_ms: 5,
            end_ms: Some(4),
        }
        .validate()
        .is_err());
        assert!(AnchorCoordinate::TextByteRange {
            start_byte: 0,
            end_byte: 0,
            line_hint: Some(0),
        }
        .validate()
        .is_ok());
    }
}
