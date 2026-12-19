use crate::docx::DocxDoc;
use crate::pptx::PptxDoc;
use crate::spreadsheet::SpreadsheetDoc;
use crate::{
    OfficeDocumentInfo, OfficeKind, PptxSearchResponse, PptxSlideContent, SheetDataEdgeResponse,
    SheetRangeResponse, SheetSearchResponse,
};
use omniview_core::{
    AppError, AssetPayload, AssetProvider, CancelToken, DocumentCapabilities, DocumentMetadata,
    DocumentSession, InvokeContext, OutlineNode, ResourceHandle, TextChunk,
};
use serde::Deserialize;
use std::io::Read;
use std::sync::Arc;

pub const DOCX_HTML_ASSET: &str = "docx-html";

enum OfficeBackend {
    Spreadsheet(Box<SpreadsheetDoc>),
    Docx(Box<DocxDoc>),
    Pptx(Box<PptxDoc>),
    LegacyUnsupported,
}

pub struct OfficeViewerSession {
    title: String,
    format_ext: String,
    backend: OfficeBackend,
}

impl OfficeViewerSession {
    pub fn open(resource: Arc<dyn ResourceHandle>, mime_or_ext: &str) -> Result<Self, AppError> {
        let resource = omniview_core::ObservedHandle::wrap(resource);
        let ext = mime_or_ext.to_ascii_lowercase();
        let title = resource
            .uri()
            .as_str()
            .rsplit('/')
            .next()
            .unwrap_or("office")
            .to_string();

        let backend = match ext.as_str() {
            "xlsx" | "xlsm" | "xlsb" | "xls" | "ods" => {
                OfficeBackend::Spreadsheet(Box::new(SpreadsheetDoc::open(Arc::clone(&resource))?))
            }
            "docx" => OfficeBackend::Docx(Box::new(DocxDoc::open(Arc::clone(&resource))?)),
            "pptx" => OfficeBackend::Pptx(Box::new(PptxDoc::open(Arc::clone(&resource))?)),
            "doc" | "ppt" => {
                let mut reader = resource.open_reader()?;
                let mut hdr = [0u8; 8];
                let n = reader
                    .read(&mut hdr)
                    .map_err(|e| AppError::internal(format!("read legacy header: {e}")))?;
                if n < 8 {
                    return Err(AppError::corrupted_document("truncated legacy office file"));
                }
                OfficeBackend::LegacyUnsupported
            }
            _ => return Err(AppError::unsupported_format()),
        };

        Ok(Self {
            title,
            format_ext: ext,
            backend,
        })
    }

    pub fn capabilities(&self) -> DocumentCapabilities {
        match &self.backend {
            OfficeBackend::Spreadsheet(_) => DocumentCapabilities {
                read: true,
                search: true,
                outline: false,
                text_extract: true,
                edit: false,
                export: false,
            },
            OfficeBackend::Docx(d) => DocumentCapabilities {
                read: true,
                search: true,
                outline: !d.outline.is_empty(),
                text_extract: true,
                edit: false,
                export: false,
            },
            OfficeBackend::Pptx(_) => DocumentCapabilities {
                read: true,
                search: true,
                outline: true,
                text_extract: true,
                edit: false,
                export: false,
            },
            OfficeBackend::LegacyUnsupported => DocumentCapabilities {
                read: true,
                search: false,
                outline: false,
                text_extract: false,
                edit: false,
                export: false,
            },
        }
    }

    pub fn info(&self) -> OfficeDocumentInfo {
        match &self.backend {
            OfficeBackend::Spreadsheet(s) => {
                let reasons = s.complex_element_reasons();
                OfficeDocumentInfo {
                    kind: OfficeKind::Spreadsheet,
                    title: self.title.clone(),
                    format_ext: self.format_ext.clone(),
                    has_complex_elements: !reasons.is_empty(),
                    complex_element_reasons: reasons,
                    sheets: s.initial_sheets().to_vec(),
                    docx_outline: Vec::new(),
                    docx_page_layout: None,
                    slide_count: 0,
                    slides: Vec::new(),
                    aspect_ratio: 16.0 / 9.0,
                    canvas_width: 960.0,
                    canvas_height: 540.0,
                }
            }
            OfficeBackend::Docx(d) => OfficeDocumentInfo {
                kind: OfficeKind::Docx,
                title: self.title.clone(),
                format_ext: self.format_ext.clone(),
                has_complex_elements: d.has_complex_elements,
                complex_element_reasons: d.complex_element_reasons.clone(),
                sheets: Vec::new(),
                docx_outline: d.outline.clone(),
                docx_page_layout: d.page_layout.clone(),
                slide_count: 0,
                slides: Vec::new(),
                aspect_ratio: 16.0 / 9.0,
                canvas_width: 960.0,
                canvas_height: 540.0,
            },
            OfficeBackend::Pptx(p) => OfficeDocumentInfo {
                kind: OfficeKind::Pptx,
                title: self.title.clone(),
                format_ext: self.format_ext.clone(),
                has_complex_elements: p.has_complex_elements,
                complex_element_reasons: p.complex_element_reasons.clone(),
                sheets: Vec::new(),
                docx_outline: Vec::new(),
                docx_page_layout: None,
                slide_count: p.slide_count(),
                slides: p.summaries.clone(),
                aspect_ratio: p.aspect_ratio,
                canvas_width: p.canvas_width,
                canvas_height: p.canvas_height,
            },
            OfficeBackend::LegacyUnsupported => OfficeDocumentInfo {
                kind: OfficeKind::LegacyUnsupported,
                title: self.title.clone(),
                format_ext: self.format_ext.clone(),
                has_complex_elements: true,
                complex_element_reasons: Vec::new(),
                sheets: Vec::new(),
                docx_outline: Vec::new(),
                docx_page_layout: None,
                slide_count: 0,
                slides: Vec::new(),
                aspect_ratio: 16.0 / 9.0,
                canvas_width: 960.0,
                canvas_height: 540.0,
            },
        }
    }

    pub fn read_sheet_range(
        &self,
        sheet_index: usize,
        row_start: usize,
        row_count: usize,
        col_start: usize,
        col_count: usize,
    ) -> Result<SheetRangeResponse, AppError> {
        match &self.backend {
            OfficeBackend::Spreadsheet(s) => {
                s.read_range(sheet_index, row_start, row_count, col_start, col_count)
            }
            _ => Err(AppError::unsupported_format()),
        }
    }

    pub fn get_slide(&self, slide_index: u32) -> Result<PptxSlideContent, AppError> {
        match &self.backend {
            OfficeBackend::Pptx(p) => p.get_slide(slide_index),
            _ => Err(AppError::unsupported_format()),
        }
    }

    pub fn search_sheet(
        &self,
        args: SheetSearchArgs,
        cancel: &CancelToken,
    ) -> Result<SheetSearchResponse, AppError> {
        match &self.backend {
            OfficeBackend::Spreadsheet(s) => s.search_sheet(
                args.sheet_index,
                &args.query,
                args.case_sensitive,
                args.max_hits.unwrap_or(500),
                cancel,
            ),
            _ => Err(AppError::unsupported_format()),
        }
    }

    pub fn search_pptx(
        &self,
        args: PptxSearchArgs,
        cancel: &CancelToken,
    ) -> Result<PptxSearchResponse, AppError> {
        match &self.backend {
            OfficeBackend::Pptx(p) => p.search_pptx(
                &args.query,
                args.case_sensitive,
                args.max_hits.unwrap_or(200),
                cancel,
            ),
            _ => Err(AppError::unsupported_format()),
        }
    }

    pub fn project_sheet_args(
        &self,
        args: ProjectSheetArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<SheetProjection, AppError> {
        match &self.backend {
            OfficeBackend::Spreadsheet(s) => s.project_sheet(args, &ctx.cancel),
            _ => Err(AppError::unsupported_format()),
        }
    }

    pub fn projected_range_args(
        &self,
        args: ProjectedRangeArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<SheetRangeResponse, AppError> {
        match &self.backend {
            OfficeBackend::Spreadsheet(s) => {
                s.read_projected_window(&args.window, Some(&args.physical_rows), &ctx.cancel)
            }
            _ => Err(AppError::unsupported_format()),
        }
    }

    pub fn read_sheet_range_args(
        &self,
        args: SheetRangeArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<SheetRangeResponse, AppError> {
        match &self.backend {
            OfficeBackend::Spreadsheet(s) => s.read_window(&args, &ctx.cancel),
            _ => Err(AppError::unsupported_format()),
        }
    }

    pub fn get_slide_args(&self, args: GetSlideArgs) -> Result<PptxSlideContent, AppError> {
        self.get_slide(args.slide_index)
    }

    pub fn search_sheet_args(
        &self,
        args: SheetSearchArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<SheetSearchResponse, AppError> {
        self.search_sheet(args, &ctx.cancel)
    }

    pub fn search_pptx_args(
        &self,
        args: PptxSearchArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<PptxSearchResponse, AppError> {
        self.search_pptx(args, &ctx.cancel)
    }

    pub fn docx_blocks_args(&self) -> Result<Vec<crate::docx::DocxBlockDescriptor>, AppError> {
        match &self.backend {
            OfficeBackend::Docx(d) => Ok(d.blocks.clone()),
            _ => Err(AppError::unsupported_action("office", DOCX_BLOCKS_ACTION)),
        }
    }

    pub fn docx_render_chunk_args(
        &self,
        args: DocxRenderChunkArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<crate::docx::DocxChunkRenderResult, AppError> {
        match &self.backend {
            OfficeBackend::Docx(d) => {
                d.read_html_chunk(args.block_start, args.block_count, &ctx.cancel)
            }
            _ => Err(AppError::unsupported_action(
                "office",
                DocxRenderChunkArgs::ACTION,
            )),
        }
    }

    pub fn scan_pptx_titles_args(
        &self,
        args: PptxScanTitlesArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<crate::PptxTitleScanResponse, AppError> {
        match &self.backend {
            OfficeBackend::Pptx(p) => {
                p.scan_titles(args.start_slide, args.max_slides.unwrap_or(50), &ctx.cancel)
            }
            _ => Err(AppError::unsupported_action(
                "office",
                PptxScanTitlesArgs::ACTION,
            )),
        }
    }

    pub fn find_sheet_data_edge_args(
        &self,
        args: SheetDataEdgeArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<SheetDataEdgeResponse, AppError> {
        match &self.backend {
            OfficeBackend::Spreadsheet(s) => s.find_data_edge(
                args.sheet_index,
                args.row,
                args.col,
                args.dr,
                args.dc,
                &ctx.cancel,
            ),
            _ => Err(AppError::unsupported_format()),
        }
    }

    pub fn read_docx_html(&self) -> Result<Arc<[u8]>, AppError> {
        match &self.backend {
            OfficeBackend::Docx(d) => d.read_html(),
            _ => Err(AppError::unsupported_format()),
        }
    }

    pub fn read_media(&self, media_id: &str) -> Result<(Arc<[u8]>, &'static str), AppError> {
        match &self.backend {
            OfficeBackend::Docx(d) => d.media.read_media(media_id),
            OfficeBackend::Pptx(p) => p.media.read_media(media_id),
            _ => Err(AppError::file_not_found(media_id)),
        }
    }
}

impl AssetProvider for OfficeViewerSession {
    fn read_asset(
        &self,
        sub_path: &str,
        _query: Option<&str>,
        ctx: &InvokeContext<'_>,
    ) -> Result<AssetPayload, AppError> {
        if ctx.cancel.is_cancelled() {
            return Err(AppError::internal("office asset request cancelled"));
        }
        let trimmed = sub_path.trim_start_matches('/');
        if trimmed == DOCX_HTML_ASSET {
            let bytes = self.read_docx_html()?;
            return Ok(AssetPayload::from_arc(bytes, "text/html; charset=utf-8"));
        }
        let media_id = trimmed.strip_prefix("media/").unwrap_or(trimmed).trim();
        if media_id.is_empty() {
            return Err(AppError::invalid_uri(sub_path));
        }
        let (bytes, mime) = self.read_media(media_id)?;
        Ok(AssetPayload::from_arc(bytes, mime))
    }
}

pub const GET_INFO_ACTION: &str = "office.get_info";
pub const DOCX_BLOCKS_ACTION: &str = "office.docx_blocks";

#[derive(Debug, Clone, Copy, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct DocxRenderChunkArgs {
    pub block_start: usize,
    pub block_count: usize,
}

impl DocxRenderChunkArgs {
    pub const ACTION: &'static str = "office.docx_render_chunk";
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetRangeArgs {
    pub sheet_index: usize,
    pub row_start: usize,
    pub row_count: usize,
    pub col_start: usize,
    pub col_count: usize,
    #[serde(default = "default_include_formulas")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<bool>", optional))]
    pub include_formulas: bool,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ProjectSheetArgs {
    pub sheet_index: usize,
    pub freeze_rows: usize,
    pub sort_col: Option<usize>,
    pub descending: bool,
    pub filters: Vec<(usize, String)>,
}
impl ProjectSheetArgs {
    pub const ACTION: &'static str = "office.project_sheet";
}

#[derive(Debug, serde::Serialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetProjection {
    pub row_map: Vec<u32>,
    pub blocked_by_merge: bool,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ProjectedRangeArgs {
    pub window: SheetRangeArgs,
    pub physical_rows: Vec<u32>,
}
impl ProjectedRangeArgs {
    pub const ACTION: &'static str = "office.projected_range";
}

fn default_include_formulas() -> bool {
    true
}

impl SheetRangeArgs {
    pub const ACTION: &'static str = "office.sheet_range";
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct GetSlideArgs {
    pub slide_index: u32,
}

impl GetSlideArgs {
    pub const ACTION: &'static str = "office.get_slide";
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetSearchArgs {
    pub sheet_index: usize,
    pub query: String,
    #[serde(default)]
    pub case_sensitive: bool,
    pub max_hits: Option<usize>,
}

impl SheetSearchArgs {
    pub const ACTION: &'static str = "office.search_sheet";
}

#[derive(Debug, Clone, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PptxSearchArgs {
    pub query: String,
    #[serde(default)]
    pub case_sensitive: bool,
    pub max_hits: Option<usize>,
}

impl PptxSearchArgs {
    pub const ACTION: &'static str = "office.search_pptx";
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PptxScanTitlesArgs {
    #[serde(default)]
    pub start_slide: u32,
    pub max_slides: Option<u32>,
}

impl PptxScanTitlesArgs {
    pub const ACTION: &'static str = "office.scan_pptx_titles";
}

#[derive(Debug, Clone, Copy, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct SheetDataEdgeArgs {
    pub sheet_index: usize,
    pub row: usize,
    pub col: usize,
    pub dr: i8,
    pub dc: i8,
}

impl SheetDataEdgeArgs {
    pub const ACTION: &'static str = "office.sheet_data_edge";
}

impl DocumentSession for OfficeViewerSession {
    fn viewer_kind(&self) -> &'static str {
        "office"
    }

    fn capabilities(&self) -> DocumentCapabilities {
        OfficeViewerSession::capabilities(self)
    }

    fn metadata(&self) -> Result<DocumentMetadata, AppError> {
        Ok(DocumentMetadata {
            title: self.title.clone(),
            mime_or_ext: self.format_ext.clone(),
            size_bytes: None,
        })
    }

    fn outline(&self) -> Result<Vec<OutlineNode>, AppError> {
        match &self.backend {
            OfficeBackend::Docx(d) => Ok(d
                .outline
                .iter()
                .map(|item| OutlineNode {
                    title: item.title.clone(),
                    level: item.level,
                })
                .collect()),
            OfficeBackend::Pptx(p) => Ok(p
                .summaries
                .iter()
                .map(|slide| OutlineNode {
                    title: slide.title.clone(),
                    level: 1,
                })
                .collect()),
            OfficeBackend::Spreadsheet(_) | OfficeBackend::LegacyUnsupported => Ok(Vec::new()),
        }
    }

    fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        match &self.backend {
            OfficeBackend::Spreadsheet(s) => s.extract_text_stream(sink),
            OfficeBackend::Docx(d) => d.extract_text_stream(sink),
            OfficeBackend::Pptx(p) => p.extract_text_stream(sink),
            OfficeBackend::LegacyUnsupported => Err(AppError::unsupported_action(
                "office",
                "extract_text_stream",
            )),
        }
    }

    fn invoke(
        self: Arc<Self>,
        action: &str,
        payload: serde_json::Value,
        ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        let to_json = |val: Result<serde_json::Value, serde_json::Error>| {
            val.map_err(|e| AppError::internal(format!("serialize office response: {e}")))
        };
        match action {
            GET_INFO_ACTION => to_json(serde_json::to_value(self.info())),
            DOCX_BLOCKS_ACTION => to_json(serde_json::to_value(self.docx_blocks_args()?)),
            DocxRenderChunkArgs::ACTION => {
                let args: DocxRenderChunkArgs = serde_json::from_value(payload).map_err(|e| {
                    AppError::internal(format!("invalid office.docx_render_chunk: {e}"))
                })?;
                to_json(serde_json::to_value(
                    self.docx_render_chunk_args(args, ctx)?,
                ))
            }
            ProjectSheetArgs::ACTION => {
                let args = serde_json::from_value(payload)
                    .map_err(|_| AppError::internal("invalid_sheet_projection"))?;
                to_json(serde_json::to_value(self.project_sheet_args(args, ctx)?))
            }
            ProjectedRangeArgs::ACTION => {
                let args = serde_json::from_value(payload)
                    .map_err(|_| AppError::internal("invalid_projected_range"))?;
                to_json(serde_json::to_value(self.projected_range_args(args, ctx)?))
            }
            SheetRangeArgs::ACTION => {
                let args: SheetRangeArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid office.sheet_range: {e}")))?;
                to_json(serde_json::to_value(self.read_sheet_range_args(args, ctx)?))
            }
            GetSlideArgs::ACTION => {
                let args: GetSlideArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid office.get_slide: {e}")))?;
                to_json(serde_json::to_value(self.get_slide_args(args)?))
            }
            SheetSearchArgs::ACTION => {
                let args: SheetSearchArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid office.search_sheet: {e}")))?;
                to_json(serde_json::to_value(self.search_sheet_args(args, ctx)?))
            }
            PptxSearchArgs::ACTION => {
                let args: PptxSearchArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid office.search_pptx: {e}")))?;
                to_json(serde_json::to_value(self.search_pptx_args(args, ctx)?))
            }
            PptxScanTitlesArgs::ACTION => {
                let args: PptxScanTitlesArgs = serde_json::from_value(payload).map_err(|e| {
                    AppError::internal(format!("invalid office.scan_pptx_titles: {e}"))
                })?;
                to_json(serde_json::to_value(self.scan_pptx_titles_args(args, ctx)?))
            }
            SheetDataEdgeArgs::ACTION => {
                let args: SheetDataEdgeArgs = serde_json::from_value(payload).map_err(|e| {
                    AppError::internal(format!("invalid office.sheet_data_edge: {e}"))
                })?;
                to_json(serde_json::to_value(
                    self.find_sheet_data_edge_args(args, ctx)?,
                ))
            }
            _ => Err(AppError::unsupported_action("office", action)),
        }
    }

    fn as_asset_provider(&self) -> Option<&dyn AssetProvider> {
        Some(self)
    }

    fn trim_memory(&self) {
        match &self.backend {
            OfficeBackend::Spreadsheet(s) => s.trim_caches(),
            OfficeBackend::Docx(d) => d.trim_caches(),
            OfficeBackend::Pptx(p) => p.trim_caches(),
            OfficeBackend::LegacyUnsupported => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ErrorCode, ReadSeek, ResourceUri};
    use std::io::Cursor;
    use std::path::{Path, PathBuf};

    struct NoopSink;

    impl omniview_core::EventSink for NoopSink {
        fn emit(&self, _event: omniview_core::EngineEvent) {}
    }

    struct MemHandle {
        uri: ResourceUri,
        bytes: Vec<u8>,
    }

    impl ResourceHandle for MemHandle {
        fn uri(&self) -> &ResourceUri {
            &self.uri
        }
        fn try_local_path(&self) -> Option<&Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            Some(self.bytes.len() as u64)
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
    }

    fn generated_offices_dir() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(|p| p.parent())
            .expect("workspace root")
            .join("tests")
            .join(".generated")
            .join("offices")
    }

    #[test]
    fn opens_xlsx_range_docx_sanitized_media_pptx_and_legacy_notice() {
        let dir = generated_offices_dir();
        if !dir.exists() {
            return;
        }

        // 1. Multi-sheet XLSX
        let xlsx_bytes = std::fs::read(dir.join("workbook_sample.xlsx")).expect("read xlsx");
        let xlsx_handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/workbook_sample.xlsx").expect("uri"),
            bytes: xlsx_bytes,
        });
        let xlsx_session = OfficeViewerSession::open(xlsx_handle, "xlsx").expect("open xlsx");
        let info = xlsx_session.info();
        assert_eq!(info.kind, OfficeKind::Spreadsheet);
        assert_eq!(info.sheets.len(), 2);
        let r0 = xlsx_session
            .read_sheet_range(0, 0, 10, 0, 10)
            .expect("range");
        assert_eq!(r0.rows[1][1], "财务概览");
        let r1 = xlsx_session
            .read_sheet_range(1, 0, 10, 0, 10)
            .expect("sheet 1");
        assert_eq!(r1.rows[1][1], "180");

        // 2. DOCX sanitization & embedded media
        let docx_bytes = std::fs::read(dir.join("document_sample.docx")).expect("read docx");
        let docx_handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/document_sample.docx").expect("uri"),
            bytes: docx_bytes,
        });
        let docx_session = OfficeViewerSession::open(docx_handle, "docx").expect("open docx");
        let d_info = docx_session.info();
        assert_eq!(d_info.kind, OfficeKind::Docx);
        assert_eq!(d_info.docx_outline.len(), 2);
        let html_bytes = docx_session.read_docx_html().expect("docx html bytes");
        let html = std::str::from_utf8(&html_bytes).expect("utf8 html");
        assert!(html.contains("OmniView Office Preview Overview"));
        assert!(!html.contains("<script>"));
        assert!(!html.contains("javascript:"));
        let uri = ResourceUri::parse("file:///D:/offices/document_sample.docx").expect("uri");
        let sink: Arc<dyn omniview_core::EventSink> = Arc::new(NoopSink);
        let ctx = InvokeContext {
            doc_id: 1,
            doc_uri: &uri,
            request_id: 0,
            cancel: omniview_core::CancelToken::new(),
            sink,
        };
        let asset = docx_session
            .read_asset(DOCX_HTML_ASSET, None, &ctx)
            .expect("docx-html asset");
        assert_eq!(asset.mime, "text/html; charset=utf-8");
        assert_eq!(&*asset.bytes, &*html_bytes);
        let (png, mime) = docx_session.read_media("img_rIdImg1").expect("docx media");
        assert_eq!(mime, "image/png");
        assert!(png.starts_with(b"\x89PNG"));

        // 3. PPTX slides & embedded media (registered lazily when get_slide runs)
        let pptx_bytes = std::fs::read(dir.join("slides_sample.pptx")).expect("read pptx");
        let pptx_handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/slides_sample.pptx").expect("uri"),
            bytes: pptx_bytes,
        });
        let pptx_session = OfficeViewerSession::open(pptx_handle, "pptx").expect("open pptx");
        let p_info = pptx_session.info();
        assert_eq!(p_info.kind, OfficeKind::Pptx);
        assert_eq!(p_info.slide_count, 2);
        let s0 = pptx_session.get_slide(0).expect("slide 0");
        assert!(s0.html.contains("OmniView Architecture Deck"));
        let (s_png, _) = pptx_session
            .read_media("slide_0_rIdSlideImg1")
            .expect("slide img");
        assert!(s_png.starts_with(b"\x89PNG"));

        // 4. Legacy .doc boundary notice
        let doc_bytes = std::fs::read(dir.join("legacy_sample.doc")).expect("read doc");
        let doc_handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/legacy_sample.doc").expect("uri"),
            bytes: doc_bytes,
        });
        let doc_session = OfficeViewerSession::open(doc_handle, "doc").expect("open legacy doc");
        assert_eq!(doc_session.info().kind, OfficeKind::LegacyUnsupported);
    }

    #[test]
    fn rejects_corrupted_office_and_zip_slip() {
        let dir = generated_offices_dir();
        if dir.exists() {
            for bad in ["corrupted.xlsx", "corrupted.docx"] {
                let ext = bad.rsplit_once('.').map(|(_, e)| e).unwrap_or("xlsx");
                let bytes = std::fs::read(dir.join(bad)).expect("read bad");
                let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
                    uri: ResourceUri::parse(&format!("file:///D:/offices/{bad}")).expect("uri"),
                    bytes,
                });
                let res = OfficeViewerSession::open(handle, ext);
                assert!(res.is_err());
                if let Err(err) = res {
                    assert_eq!(err.code, ErrorCode::CorruptedDocument);
                }
            }
        }

        // Zip Slip protection
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            zw.start_file("../evil.xml", opts).expect("start");
            std::io::Write::write_all(&mut zw, b"x").expect("write");
            zw.finish().expect("finish");
        }
        let slip_handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/slip.docx").expect("uri"),
            bytes: cursor.into_inner(),
        });
        let slip_res = OfficeViewerSession::open(slip_handle, "docx");
        assert!(slip_res.is_err());
        if let Err(err) = slip_res {
            assert_eq!(err.code, ErrorCode::CorruptedDocument);
        }
    }

    fn build_zip_handle(uri_str: &str, files: &[(&str, &[u8])]) -> Arc<dyn ResourceHandle> {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default();
            for (name, data) in files {
                zw.start_file(*name, opts).expect("start");
                std::io::Write::write_all(&mut zw, data).expect("write");
            }
            zw.finish().expect("finish");
        }
        Arc::new(MemHandle {
            uri: ResourceUri::parse(uri_str).expect("uri"),
            bytes: cursor.into_inner(),
        })
    }

    #[test]
    fn extract_text_stream_emits_real_chunks_for_docx_xlsx_and_pptx() {
        // DOCX
        let docx = build_zip_handle(
            "file:///D:/offices/text.docx",
            &[(
                "word/document.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Hello &amp; Welcome</w:t></w:r></w:p>
    <w:p><w:r><w:t>Second Paragraph</w:t></w:r></w:p>
  </w:body>
</w:document>"#,
            )],
        );
        let docx_session = OfficeViewerSession::open(docx, "docx").expect("open docx");
        let mut docx_out = String::new();
        let mut docx_offset = 0u64;
        docx_session
            .extract_text_stream(&mut |chunk| {
                assert_eq!(chunk.byte_offset, docx_offset);
                docx_offset += chunk.text.len() as u64;
                docx_out.push_str(&chunk.text);
                Ok(())
            })
            .expect("docx text stream");
        assert!(docx_out.contains("Hello & Welcome"));
        assert!(docx_out.contains("Second Paragraph"));

        // XLSX
        let xlsx = build_zip_handle(
            "file:///D:/offices/text.xlsx",
            &[
                (
                    "[Content_Types].xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
                ),
                (
                    "_rels/.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/workbook.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Quarter</t></is></c><c r="B1"><v>42</v></c></row>
  </sheetData>
</worksheet>"#,
                ),
            ],
        );
        let xlsx_session = OfficeViewerSession::open(xlsx, "xlsx").expect("open xlsx");
        let mut xlsx_out = String::new();
        xlsx_session
            .extract_text_stream(&mut |chunk| {
                xlsx_out.push_str(&chunk.text);
                Ok(())
            })
            .expect("xlsx text stream");
        assert!(xlsx_out.contains("[Summary]"));
        assert!(xlsx_out.contains("Quarter\t42"));

        // PPTX
        let pptx = build_zip_handle(
            "file:///D:/offices/text.pptx",
            &[
                (
                    "ppt/presentation.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst>
</p:presentation>"#,
                ),
                (
                    "ppt/_rels/presentation.xml.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/>
</Relationships>"#,
                ),
                (
                    "ppt/slides/slide1.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Headline</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:sld>"#,
                ),
            ],
        );
        let pptx_session = OfficeViewerSession::open(pptx, "pptx").expect("open pptx");
        let mut pptx_out = String::new();
        pptx_session
            .extract_text_stream(&mut |chunk| {
                pptx_out.push_str(&chunk.text);
                Ok(())
            })
            .expect("pptx text stream");
        assert!(pptx_out.contains("Slide Headline"));
    }

    #[test]
    fn reports_complex_element_reasons_for_xlsx_and_docx() {
        let xlsx = build_zip_handle(
            "file:///D:/offices/complex.xlsx",
            &[
                (
                    "[Content_Types].xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>"#,
                ),
                (
                    "_rels/.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/workbook.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="S1" sheetId="1" r:id="rId1"/></sheets>
</workbook>"#,
                ),
                (
                    "xl/_rels/workbook.xml.rels",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>"#,
                ),
                (
                    "xl/worksheets/sheet1.xml",
                    br#"<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>
  <conditionalFormatting sqref="A1"><cfRule type="cellIs" priority="1"/></conditionalFormatting>
</worksheet>"#,
                ),
                ("xl/charts/chart1.xml", b"<chartSpace/>"),
                ("xl/comments1.xml", b"<comments/>"),
            ],
        );
        let xlsx_info = OfficeViewerSession::open(xlsx, "xlsx")
            .expect("open complex xlsx")
            .info();
        assert!(xlsx_info.has_complex_elements);
        assert!(xlsx_info
            .complex_element_reasons
            .contains(&"charts".to_string()));
        assert!(xlsx_info
            .complex_element_reasons
            .contains(&"comments".to_string()));
        assert!(xlsx_info
            .complex_element_reasons
            .contains(&"conditional_formatting".to_string()));

        let docx = build_zip_handle(
            "file:///D:/offices/complex.docx",
            &[(
                "word/document.xml",
                br#"<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:ins w:id="1"><w:r><w:t>Tracked</w:t></w:r></w:ins><w:commentReference w:id="0"/></w:p>
  </w:body>
</w:document>"#,
            )],
        );
        let docx_info = OfficeViewerSession::open(docx, "docx")
            .expect("open complex docx")
            .info();
        assert!(docx_info.has_complex_elements);
        assert!(docx_info
            .complex_element_reasons
            .contains(&"tracked_changes".to_string()));
        assert!(docx_info
            .complex_element_reasons
            .contains(&"comments".to_string()));
    }
    #[test]
    fn docx_deep_nesting_is_rejected_not_stack_overflow_and_large_ole_is_skipped() {
        // 400-deep sdt nesting exceeds the XML depth budget.
        let mut body = String::new();
        for _ in 0..400 {
            body.push_str("<w:sdt><w:sdtContent>");
        }
        body.push_str("<w:p><w:r><w:t>deep</w:t></w:r></w:p>");
        for _ in 0..400 {
            body.push_str("</w:sdtContent></w:sdt>");
        }
        let doc_xml = format!(
            "<?xml version=\"1.0\"?><w:document xmlns:w=\"http://schemas.openxmlformats.org/wordprocessingml/2006/main\"><w:body>{body}</w:body></w:document>"
        );
        let deep = build_zip_handle(
            "file:///D:/offices/deep.docx",
            &[("word/document.xml", doc_xml.as_bytes())],
        );
        let err = OfficeViewerSession::open(deep, "docx")
            .err()
            .expect("deep nesting must be rejected");
        assert_eq!(err.code, ErrorCode::CorruptedDocument);

        // 40 MiB OLE embedding does not reject the document.
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            zw.start_file("word/document.xml", opts).expect("start");
            std::io::Write::write_all(
                &mut zw,
                br#"<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello</w:t></w:r></w:p></w:body></w:document>"#,
            )
            .expect("write");
            zw.start_file("word/embeddings/oleObject1.bin", opts)
                .expect("start ole");
            let chunk = vec![0u8; 1024 * 1024];
            for _ in 0..40 {
                std::io::Write::write_all(&mut zw, &chunk).expect("write ole");
            }
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/ole.docx").expect("uri"),
            bytes: cursor.into_inner(),
        });
        let session = OfficeViewerSession::open(handle, "docx").expect("large OLE must open");
        let info = session.info();
        assert!(info.has_complex_elements);
        assert!(
            info.complex_element_reasons
                .contains(&"large_media".to_string()),
            "reasons: {:?}",
            info.complex_element_reasons
        );
        let html = session.read_docx_html().expect("docx html");
        assert!(String::from_utf8_lossy(&html).contains("Hello"));
    }

    #[test]
    fn pptx_oversized_unviewed_slide_does_not_reject_open() {
        let mut cursor = std::io::Cursor::new(Vec::new());
        {
            let mut zw = zip::ZipWriter::new(&mut cursor);
            let opts = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            let files: &[(&str, &[u8])] = &[
                (
                    "ppt/presentation.xml",
                    br#"<?xml version="1.0"?><p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>"#,
                ),
                (
                    "ppt/_rels/presentation.xml.rels",
                    br#"<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide2.xml"/></Relationships>"#,
                ),
                (
                    "ppt/slides/slide1.xml",
                    br#"<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>First Slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>"#,
                ),
            ];
            for (name, data) in files {
                zw.start_file(*name, opts).expect("start");
                std::io::Write::write_all(&mut zw, data).expect("write");
            }
            // Slide 2 is a 40 MiB XML part (padding comment).
            zw.start_file("ppt/slides/slide2.xml", opts)
                .expect("start s2");
            std::io::Write::write_all(
                &mut zw,
                br#"<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><!--"#,
            )
            .expect("write s2 head");
            let chunk = vec![b'x'; 1024 * 1024];
            for _ in 0..40 {
                std::io::Write::write_all(&mut zw, &chunk).expect("write s2 pad");
            }
            std::io::Write::write_all(&mut zw, b"--><p:cSld/></p:sld>").expect("write s2 tail");
            zw.finish().expect("finish");
        }
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/offices/big.pptx").expect("uri"),
            bytes: cursor.into_inner(),
        });
        let session =
            OfficeViewerSession::open(handle, "pptx").expect("oversized unviewed slide opens");
        assert_eq!(session.info().slide_count, 2);
        let first = session.get_slide(0).expect("first slide renders");
        assert!(first.html.contains("First Slide"));
        // Viewing the oversized slide fails explicitly for that slide only.
        assert!(session.get_slide(1).is_err());
        // Search reports truncation instead of silently skipping it.
        let search = session
            .search_pptx(
                PptxSearchArgs {
                    query: "First".to_string(),
                    case_sensitive: false,
                    max_hits: Some(10),
                },
                &omniview_core::CancelToken::new(),
            )
            .expect("search");
        assert_eq!(search.total_hits, 1);
        assert!(search.truncated);
    }
}
