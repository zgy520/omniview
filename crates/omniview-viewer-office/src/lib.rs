use omniview_core::ReadSeek;
use serde::{Deserialize, Serialize};
use std::io::{Read, Seek, SeekFrom};

pub mod archive;
pub mod docx;
pub mod pptx;
pub mod provider;
pub mod session;
pub mod spreadsheet;

pub use docx::{DocxBlockDescriptor, DocxChunkRenderResult};
pub use provider::OfficeViewerProvider;
pub use session::{
    DocxRenderChunkArgs, GetSlideArgs, OfficeViewerSession, PptxScanTitlesArgs, PptxSearchArgs,
    ProjectSheetArgs, ProjectedRangeArgs, SheetDataEdgeArgs, SheetProjection, SheetRangeArgs,
    SheetSearchArgs, DOCX_BLOCKS_ACTION, GET_INFO_ACTION,
};

pub(crate) struct BoxedReadSeek(pub(crate) Box<dyn ReadSeek + Send>);

impl Read for BoxedReadSeek {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        self.0.read(buf)
    }
}

impl Seek for BoxedReadSeek {
    fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
        self.0.seek(pos)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum OfficeKind {
    Spreadsheet,
    Docx,
    Pptx,
    LegacyUnsupported,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetMeta {
    pub index: usize,
    pub name: String,
    pub row_count: usize,
    pub col_count: usize,
    #[serde(default)]
    pub hidden: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetCellStyle {
    pub bold: bool,
    pub italic: bool,
    pub color: Option<String>,
    pub bg_color: Option<String>,
    pub align: Option<String>,
    pub valign: Option<String>,
    pub wrap: bool,
    pub border_mask: u8,
    pub font_size: Option<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetMergeRange {
    pub start_row: usize,
    pub start_col: usize,
    pub end_row: usize,
    pub end_col: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetFormulaCell {
    pub row: usize,
    pub col: usize,
    pub formula: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetRangeResponse {
    pub sheet_index: usize,
    pub sheet_name: String,
    pub total_rows: usize,
    pub total_cols: usize,
    pub row_start: usize,
    pub col_start: usize,
    pub rows: Vec<Vec<String>>,
    #[serde(default)]
    pub cell_types: Vec<Vec<u8>>,
    #[serde(default)]
    pub cell_styles: Vec<Vec<u16>>,
    #[serde(default)]
    pub styles: Vec<SheetCellStyle>,
    #[serde(default)]
    pub formulas: Vec<SheetFormulaCell>,
    #[serde(default)]
    pub merges: Vec<SheetMergeRange>,
    #[serde(default)]
    pub col_widths: Vec<u16>,
    #[serde(default)]
    pub row_heights: Vec<u16>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub hidden_cols: Vec<usize>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub hidden_rows: Vec<usize>,
    #[serde(default)]
    pub freeze_rows: usize,
    #[serde(default)]
    pub freeze_cols: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetSearchHit {
    pub row: usize,
    pub col: usize,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetSearchResponse {
    pub hits: Vec<SheetSearchHit>,
    pub total_hits: u32,
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetDataEdgeResponse {
    pub row: usize,
    pub col: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocxOutlineItem {
    pub title: String,
    pub level: u16,
    pub paragraph_index: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocxPageLayout {
    pub width_px: f64,
    pub height_px: f64,
    pub margin_top_px: f64,
    pub margin_right_px: f64,
    pub margin_bottom_px: f64,
    pub margin_left_px: f64,
    pub landscape: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PptxSlideSummary {
    pub slide_index: u32,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PptxSlideContent {
    pub slide_index: u32,
    pub title: String,
    pub html: String,
    pub aspect_ratio: f64,
    pub canvas_width: f64,
    pub canvas_height: f64,
    pub notes: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PptxTitleScanResponse {
    pub summaries: Vec<PptxSlideSummary>,
    pub next_slide: Option<u32>,
    pub truncated: bool,
    #[serde(default)]
    pub complex_element_reasons: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PptxSearchHit {
    pub slide_index: u32,
    pub title: String,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PptxSearchResponse {
    pub hits: Vec<PptxSearchHit>,
    pub total_hits: u32,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct OfficeDocumentInfo {
    pub kind: OfficeKind,
    pub title: String,
    pub format_ext: String,
    pub has_complex_elements: bool,
    #[serde(default)]
    pub complex_element_reasons: Vec<String>,
    pub sheets: Vec<SheetMeta>,
    pub docx_outline: Vec<DocxOutlineItem>,
    pub docx_page_layout: Option<DocxPageLayout>,
    pub slide_count: u32,
    pub slides: Vec<PptxSlideSummary>,
    pub aspect_ratio: f64,
    pub canvas_width: f64,
    pub canvas_height: f64,
}
