use crate::link_repair::RawExtractedLink;
use crate::pdfium_guards::{AnnotGuard, BitmapGuard, PageGuard, TextPageGuard};
use crate::scheduler::{PdfiumScheduler, RenderPriority};
use crate::session::{
    PdfAttachmentItem, PdfContentBox, PdfDocumentMetadata, PdfLinkTarget, PdfOutlineItem,
    PdfPageAnnotation, PdfPageLink, PdfPageMetric, PdfRenderCrop, PdfRenderedPrintPage,
    PdfSearchMatch, PdfSearchMatchRect, PdfSearchProgress, PdfSearchResponse, PdfTextSpan,
};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{ColorType, ImageEncoder};
use libloading::{Library, Symbol};
use omniview_core::{AnchorCoordinate, AppError, CancelToken, EngineEvent, EventSink, ReadSeek};
use std::ffi::{c_char, c_int, c_ulong, c_void, CString};
use std::io::SeekFrom;
use std::panic::{self, AssertUnwindSafe};
use std::path::Path;
use std::sync::{Arc, OnceLock};

const FPDF_ERR_PASSWORD: c_ulong = 4;
const FPDF_ANNOT: c_int = 0x01;
const FPDF_LCD_TEXT: c_int = 0x02;
const FPDF_PRINTING: c_int = 0x800;
const FPDF_MATCHCASE: c_ulong = 0x0000_0001;
const FPDF_MATCHWHOLEWORD: c_ulong = 0x0000_0002;
const PDFACTION_GOTO: c_ulong = 1;
const PDFACTION_URI: c_ulong = 3;
const RENDER_FLAGS_DEFAULT: c_int = FPDF_ANNOT | FPDF_LCD_TEXT;
const RENDER_FLAGS_PRINT: c_int = FPDF_ANNOT | FPDF_PRINTING;
const MAX_ATTACHMENT_BYTES: usize = 64 * 1024 * 1024;
const MAX_BITMAP_DIM: u32 = 4096;
const STREAM_CACHE_BYTES: usize = 64 * 1024;
const STREAM_CACHE_BLOCKS: usize = 8;
const ADAPTIVE_JPEG_PNG_THRESHOLD_BYTES: usize = 260 * 1024;
const ADAPTIVE_JPEG_MIN_PIXELS: usize = 400_000;
const ADAPTIVE_JPEG_QUALITY: u8 = 88;

#[repr(C)]
struct FpdfFileAccess {
    m_file_len: c_ulong,
    m_get_block: unsafe extern "C" fn(*mut c_void, c_ulong, *mut u8, c_ulong) -> c_int,
    m_param: *mut c_void,
}

struct StreamBlock {
    block_idx: u64,
    data: Vec<u8>,
    len: usize,
    last_used: u64,
}

struct CustomStreamState {
    reader: Box<dyn ReadSeek + Send>,
    total_len: u64,
    blocks: Vec<StreamBlock>,
    tick: u64,
}

impl CustomStreamState {
    fn new(reader: Box<dyn ReadSeek + Send>, total_len: u64) -> Self {
        Self {
            reader,
            total_len,
            blocks: Vec::with_capacity(STREAM_CACHE_BLOCKS),
            tick: 0,
        }
    }

    fn load_block(&mut self, block_idx: u64) -> Option<usize> {
        self.tick = self.tick.wrapping_add(1);
        let tick = self.tick;
        if let Some(pos) = self.blocks.iter().position(|b| b.block_idx == block_idx) {
            self.blocks[pos].last_used = tick;
            return Some(pos);
        }

        let block_start = block_idx.saturating_mul(STREAM_CACHE_BYTES as u64);
        if block_start >= self.total_len {
            return None;
        }
        let want = (self.total_len - block_start).min(STREAM_CACHE_BYTES as u64) as usize;
        if self.reader.seek(SeekFrom::Start(block_start)).is_err() {
            return None;
        }

        let slot_idx = if self.blocks.len() < STREAM_CACHE_BLOCKS {
            self.blocks.push(StreamBlock {
                block_idx,
                data: vec![0u8; STREAM_CACHE_BYTES],
                len: 0,
                last_used: tick,
            });
            self.blocks.len() - 1
        } else {
            let lru_idx = self
                .blocks
                .iter()
                .enumerate()
                .min_by_key(|(_, b)| b.last_used)
                .map_or(0, |(idx, _)| idx);
            lru_idx
        };

        let buf = &mut self.blocks[slot_idx].data;
        let mut filled = 0usize;
        while filled < want {
            match self.reader.read(&mut buf[filled..want]) {
                Ok(0) => break,
                Ok(n) => filled += n,
                Err(_) => return None,
            }
        }
        self.blocks[slot_idx].block_idx = block_idx;
        self.blocks[slot_idx].len = filled;
        self.blocks[slot_idx].last_used = tick;
        Some(slot_idx)
    }

    fn read_at(&mut self, pos: u64, dst: &mut [u8]) -> bool {
        if dst.is_empty() {
            return true;
        }
        if pos
            .checked_add(dst.len() as u64)
            .is_none_or(|e| e > self.total_len)
        {
            return false;
        }

        // Small/medium reads (<= 64 KiB) are served through the 8-block (512 KiB) aligned LRU cache
        // so jumping between xref, catalog, fonts, and page streams avoids syscall thrashing.
        if dst.len() <= STREAM_CACHE_BYTES {
            let mut copied = 0usize;
            while copied < dst.len() {
                let cur_pos = pos + copied as u64;
                let block_idx = cur_pos / (STREAM_CACHE_BYTES as u64);
                let block_off = (cur_pos % (STREAM_CACHE_BYTES as u64)) as usize;
                let need = (STREAM_CACHE_BYTES - block_off).min(dst.len() - copied);
                let Some(slot_idx) = self.load_block(block_idx) else {
                    return false;
                };
                let block = &self.blocks[slot_idx];
                if block.len < block_off + need {
                    return false;
                }
                dst[copied..copied + need]
                    .copy_from_slice(&block.data[block_off..block_off + need]);
                copied += need;
            }
            return true;
        }

        // Large reads stream directly into PDFium's destination buffer.
        if self.reader.seek(SeekFrom::Start(pos)).is_err() {
            return false;
        }
        let mut filled = 0usize;
        while filled < dst.len() {
            match self.reader.read(&mut dst[filled..]) {
                Ok(0) => return false,
                Ok(n) => filled += n,
                Err(_) => return false,
            }
        }
        true
    }
}

unsafe extern "C" fn pdfium_get_block(
    param: *mut c_void,
    position: c_ulong,
    p_buf: *mut u8,
    size: c_ulong,
) -> c_int {
    if size == 0 {
        return 1;
    }
    if param.is_null() || p_buf.is_null() {
        return 0;
    }
    let result = panic::catch_unwind(AssertUnwindSafe(|| {
        let state = unsafe { &mut *(param as *mut CustomStreamState) };
        let dst = unsafe { std::slice::from_raw_parts_mut(p_buf, size as usize) };
        #[allow(clippy::unnecessary_cast)]
        let pos_u64 = position as u64;
        if state.read_at(pos_u64, dst) {
            1
        } else {
            0
        }
    }));
    result.unwrap_or(0)
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct FsSizeF {
    width: f32,
    height: f32,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct FsRectF {
    left: f32,
    top: f32,
    right: f32,
    bottom: f32,
}

type FpdfDocument = *mut c_void;
pub(crate) type FpdfPage = *mut c_void;
pub(crate) type FpdfBitmap = *mut c_void;
pub(crate) type FpdfTextPage = *mut c_void;
type FpdfSchHandle = *mut c_void;
type FpdfBookmark = *mut c_void;
type FpdfDest = *mut c_void;
type FpdfAction = *mut c_void;
type FpdfLink = *mut c_void;
pub(crate) type FpdfFormHandle = *mut c_void;
pub(crate) type FpdfAnnotation = *mut c_void;
type FpdfAttachment = *mut c_void;

const FPDF_ANNOT_TEXT: c_int = 1;
const FPDF_ANNOT_LINK: c_int = 2;
const FPDF_ANNOT_FREETEXT: c_int = 3;
const FPDF_ANNOT_HIGHLIGHT: c_int = 9;
const FPDF_ANNOT_UNDERLINE: c_int = 10;
const FPDF_ANNOT_SQUIGGLY: c_int = 11;
const FPDF_ANNOT_STRIKEOUT: c_int = 12;
const FPDF_ANNOT_STAMP: c_int = 13;
const FPDF_ANNOT_INK: c_int = 15;
const FPDF_ANNOT_POPUP: c_int = 16;
const FPDF_ANNOT_WIDGET: c_int = 20;

/// Minimal zero-initialized `FPDF_FORMFILLINFO` (v1) for read-only AcroForm rendering via `FPDF_FFLDraw`.
#[repr(C)]
struct FpdfFormFillInfo {
    version: c_int,
    _callbacks: [*mut c_void; 48],
}

impl FpdfFormFillInfo {
    fn new() -> Self {
        Self {
            version: 1,
            _callbacks: [std::ptr::null_mut(); 48],
        }
    }
}

struct PdfiumApi {
    _lib: Library,
    init_library: unsafe extern "C" fn(),
    get_last_error: unsafe extern "C" fn() -> c_ulong,
    load_mem_document: unsafe extern "C" fn(*const c_void, c_int, *const c_char) -> FpdfDocument,
    load_custom_document:
        Option<unsafe extern "C" fn(*mut FpdfFileAccess, *const c_char) -> FpdfDocument>,
    close_document: unsafe extern "C" fn(FpdfDocument),
    get_page_count: unsafe extern "C" fn(FpdfDocument) -> c_int,
    get_page_size_by_index_f: unsafe extern "C" fn(FpdfDocument, c_int, *mut FsSizeF) -> c_int,
    load_page: unsafe extern "C" fn(FpdfDocument, c_int) -> FpdfPage,
    close_page: unsafe extern "C" fn(FpdfPage),
    get_page_width_f: unsafe extern "C" fn(FpdfPage) -> f32,
    get_page_height_f: unsafe extern "C" fn(FpdfPage) -> f32,
    page_get_rotation: Option<unsafe extern "C" fn(FpdfPage) -> c_int>,
    page_to_device: Option<
        unsafe extern "C" fn(
            FpdfPage,
            c_int,
            c_int,
            c_int,
            c_int,
            c_int,
            f64,
            f64,
            *mut c_int,
            *mut c_int,
        ) -> c_int,
    >,
    form_init_env:
        Option<unsafe extern "C" fn(FpdfDocument, *mut FpdfFormFillInfo) -> FpdfFormHandle>,
    form_exit_env: Option<unsafe extern "C" fn(FpdfFormHandle)>,
    form_on_after_load_page: Option<unsafe extern "C" fn(FpdfPage, FpdfFormHandle)>,
    form_on_before_close_page: Option<unsafe extern "C" fn(FpdfPage, FpdfFormHandle)>,
    form_ffl_draw: Option<
        unsafe extern "C" fn(
            FpdfFormHandle,
            FpdfBitmap,
            FpdfPage,
            c_int,
            c_int,
            c_int,
            c_int,
            c_int,
            c_int,
        ),
    >,
    bitmap_create: unsafe extern "C" fn(c_int, c_int, c_int) -> FpdfBitmap,
    bitmap_fill_rect:
        unsafe extern "C" fn(FpdfBitmap, c_int, c_int, c_int, c_int, c_ulong) -> c_int,
    bitmap_get_buffer: unsafe extern "C" fn(FpdfBitmap) -> *mut c_void,
    bitmap_get_stride: unsafe extern "C" fn(FpdfBitmap) -> c_int,
    bitmap_destroy: unsafe extern "C" fn(FpdfBitmap),
    render_page_bitmap:
        unsafe extern "C" fn(FpdfBitmap, FpdfPage, c_int, c_int, c_int, c_int, c_int, c_int),
    bookmark_get_first_child: unsafe extern "C" fn(FpdfDocument, FpdfBookmark) -> FpdfBookmark,
    bookmark_get_next_sibling: unsafe extern "C" fn(FpdfDocument, FpdfBookmark) -> FpdfBookmark,
    bookmark_get_title: unsafe extern "C" fn(FpdfBookmark, *mut c_void, c_ulong) -> c_ulong,
    bookmark_get_dest: unsafe extern "C" fn(FpdfDocument, FpdfBookmark) -> FpdfDest,
    bookmark_get_action: Option<unsafe extern "C" fn(FpdfBookmark) -> FpdfAction>,
    action_get_dest: Option<unsafe extern "C" fn(FpdfDocument, FpdfAction) -> FpdfDest>,
    action_get_type: Option<unsafe extern "C" fn(FpdfAction) -> c_ulong>,
    action_get_uri_path:
        Option<unsafe extern "C" fn(FpdfDocument, FpdfAction, *mut c_void, c_ulong) -> c_ulong>,
    dest_get_dest_page_index: unsafe extern "C" fn(FpdfDocument, FpdfDest) -> c_int,
    dest_get_location_in_page: Option<
        unsafe extern "C" fn(
            FpdfDest,
            *mut c_int,
            *mut c_int,
            *mut c_int,
            *mut f32,
            *mut f32,
            *mut f32,
        ) -> c_int,
    >,
    link_enumerate: Option<unsafe extern "C" fn(FpdfPage, *mut c_int, *mut FpdfLink) -> c_int>,
    link_get_annot_rect: Option<unsafe extern "C" fn(FpdfLink, *mut FsRectF) -> c_int>,
    link_get_dest: Option<unsafe extern "C" fn(FpdfDocument, FpdfLink) -> FpdfDest>,
    link_get_action: Option<unsafe extern "C" fn(FpdfLink) -> FpdfAction>,
    page_get_annot_count: Option<unsafe extern "C" fn(FpdfPage) -> c_int>,
    page_get_annot: Option<unsafe extern "C" fn(FpdfPage, c_int) -> FpdfAnnotation>,
    page_close_annot: Option<unsafe extern "C" fn(FpdfAnnotation)>,
    annot_get_subtype: Option<unsafe extern "C" fn(FpdfAnnotation) -> c_int>,
    annot_get_rect: Option<unsafe extern "C" fn(FpdfAnnotation, *mut FsRectF) -> c_int>,
    annot_get_string_value: Option<
        unsafe extern "C" fn(FpdfAnnotation, *const c_char, *mut c_void, c_ulong) -> c_ulong,
    >,
    get_page_label:
        Option<unsafe extern "C" fn(FpdfDocument, c_int, *mut c_void, c_ulong) -> c_ulong>,
    get_meta_text:
        Option<unsafe extern "C" fn(FpdfDocument, *const c_char, *mut c_void, c_ulong) -> c_ulong>,
    get_file_version: Option<unsafe extern "C" fn(FpdfDocument, *mut c_int) -> c_int>,
    get_doc_permissions: Option<unsafe extern "C" fn(FpdfDocument) -> c_ulong>,
    get_security_handler_revision: Option<unsafe extern "C" fn(FpdfDocument) -> c_int>,
    doc_get_attachment_count: Option<unsafe extern "C" fn(FpdfDocument) -> c_int>,
    doc_get_attachment: Option<unsafe extern "C" fn(FpdfDocument, c_int) -> FpdfAttachment>,
    attachment_get_name: Option<unsafe extern "C" fn(FpdfAttachment, *mut u16, c_ulong) -> c_ulong>,
    attachment_get_string_value:
        Option<unsafe extern "C" fn(FpdfAttachment, *const c_char, *mut u16, c_ulong) -> c_ulong>,
    attachment_get_file:
        Option<unsafe extern "C" fn(FpdfAttachment, *mut c_void, c_ulong, *mut c_ulong) -> c_int>,
    text_load_page: unsafe extern "C" fn(FpdfPage) -> FpdfTextPage,
    text_close_page: unsafe extern "C" fn(FpdfTextPage),
    text_count_chars: unsafe extern "C" fn(FpdfTextPage) -> c_int,
    text_get_unicode: Option<unsafe extern "C" fn(FpdfTextPage, c_int) -> u32>,
    text_get_font_size: Option<unsafe extern "C" fn(FpdfTextPage, c_int) -> f64>,
    text_get_char_box: Option<
        unsafe extern "C" fn(FpdfTextPage, c_int, *mut f64, *mut f64, *mut f64, *mut f64) -> c_int,
    >,
    text_get_loose_char_box:
        Option<unsafe extern "C" fn(FpdfTextPage, c_int, *mut FsRectF) -> c_int>,
    text_get_text: Option<unsafe extern "C" fn(FpdfTextPage, c_int, c_int, *mut u16) -> c_int>,
    text_count_rects: unsafe extern "C" fn(FpdfTextPage, c_int, c_int) -> c_int,
    text_get_rect:
        unsafe extern "C" fn(FpdfTextPage, c_int, *mut f64, *mut f64, *mut f64, *mut f64) -> c_int,
    text_get_bounded_text:
        unsafe extern "C" fn(FpdfTextPage, f64, f64, f64, f64, *mut u16, c_int) -> c_int,
    text_find_start:
        unsafe extern "C" fn(FpdfTextPage, *const u16, c_ulong, c_int) -> FpdfSchHandle,
    text_find_next: unsafe extern "C" fn(FpdfSchHandle) -> c_int,
    text_get_sch_result_index: unsafe extern "C" fn(FpdfSchHandle) -> c_int,
    text_get_sch_count: unsafe extern "C" fn(FpdfSchHandle) -> c_int,
    text_find_close: unsafe extern "C" fn(FpdfSchHandle),
}

// SAFETY: Every call into `PdfiumApi` is strictly serialized behind `PdfiumScheduler::global()`.
unsafe impl Send for PdfiumApi {}
unsafe impl Sync for PdfiumApi {}

static PDFIUM_INSTANCE: OnceLock<Arc<PdfiumApi>> = OnceLock::new();

pub enum OpenPdfError {
    PasswordRequiredMemory(Vec<u8>),
    PasswordRequiredStream,
    App(AppError),
}

fn load_symbol<T: Copy>(lib: &Library, name: &[u8]) -> Result<T, AppError> {
    // SAFETY: Symbol types match official PDFium C ABI declarations.
    unsafe {
        let sym: Symbol<'_, T> = lib
            .get(name)
            .map_err(|e| AppError::internal(format!("missing pdfium symbol: {e}")))?;
        Ok(*sym)
    }
}

fn load_optional_symbol<T: Copy>(lib: &Library, name: &[u8]) -> Option<T> {
    // SAFETY: Symbol types match official PDFium C ABI declarations.
    unsafe { lib.get::<T>(name).ok().map(|s| *s) }
}

fn load_or_init_pdfium(entry_path: &Path) -> Result<Arc<PdfiumApi>, AppError> {
    if let Some(existing) = PDFIUM_INSTANCE.get() {
        return Ok(Arc::clone(existing));
    }

    let _permit = PdfiumScheduler::global()
        .acquire(RenderPriority::High, None)
        .ok_or_else(|| AppError::internal("cancelled"))?;
    if let Some(existing) = PDFIUM_INSTANCE.get() {
        return Ok(Arc::clone(existing));
    }

    let lib = unsafe {
        Library::new(entry_path)
            .map_err(|e| AppError::plugin_verification_failed(&format!("pdfium: {e}")))?
    };

    let api = PdfiumApi {
        init_library: load_symbol(&lib, b"FPDF_InitLibrary\0")?,
        get_last_error: load_symbol(&lib, b"FPDF_GetLastError\0")?,
        load_mem_document: load_symbol(&lib, b"FPDF_LoadMemDocument\0")?,
        load_custom_document: load_optional_symbol(&lib, b"FPDF_LoadCustomDocument\0"),
        close_document: load_symbol(&lib, b"FPDF_CloseDocument\0")?,
        get_page_count: load_symbol(&lib, b"FPDF_GetPageCount\0")?,
        get_page_size_by_index_f: load_symbol(&lib, b"FPDF_GetPageSizeByIndexF\0")?,
        load_page: load_symbol(&lib, b"FPDF_LoadPage\0")?,
        close_page: load_symbol(&lib, b"FPDF_ClosePage\0")?,
        get_page_width_f: load_symbol(&lib, b"FPDF_GetPageWidthF\0")?,
        get_page_height_f: load_symbol(&lib, b"FPDF_GetPageHeightF\0")?,
        page_get_rotation: load_optional_symbol(&lib, b"FPDFPage_GetRotation\0"),
        page_to_device: load_optional_symbol(&lib, b"FPDF_PageToDevice\0"),
        form_init_env: load_optional_symbol(&lib, b"FPDFDOC_InitFormFillEnvironment\0"),
        form_exit_env: load_optional_symbol(&lib, b"FPDFDOC_ExitFormFillEnvironment\0"),
        form_on_after_load_page: load_optional_symbol(&lib, b"FORM_OnAfterLoadPage\0"),
        form_on_before_close_page: load_optional_symbol(&lib, b"FORM_OnBeforeClosePage\0"),
        form_ffl_draw: load_optional_symbol(&lib, b"FPDF_FFLDraw\0"),
        bitmap_create: load_symbol(&lib, b"FPDFBitmap_Create\0")?,
        bitmap_fill_rect: load_symbol(&lib, b"FPDFBitmap_FillRect\0")?,
        bitmap_get_buffer: load_symbol(&lib, b"FPDFBitmap_GetBuffer\0")?,
        bitmap_get_stride: load_symbol(&lib, b"FPDFBitmap_GetStride\0")?,
        bitmap_destroy: load_symbol(&lib, b"FPDFBitmap_Destroy\0")?,
        render_page_bitmap: load_symbol(&lib, b"FPDF_RenderPageBitmap\0")?,
        bookmark_get_first_child: load_symbol(&lib, b"FPDFBookmark_GetFirstChild\0")?,
        bookmark_get_next_sibling: load_symbol(&lib, b"FPDFBookmark_GetNextSibling\0")?,
        bookmark_get_title: load_symbol(&lib, b"FPDFBookmark_GetTitle\0")?,
        bookmark_get_dest: load_symbol(&lib, b"FPDFBookmark_GetDest\0")?,
        bookmark_get_action: load_optional_symbol(&lib, b"FPDFBookmark_GetAction\0"),
        action_get_dest: load_optional_symbol(&lib, b"FPDFAction_GetDest\0"),
        action_get_type: load_optional_symbol(&lib, b"FPDFAction_GetType\0"),
        action_get_uri_path: load_optional_symbol(&lib, b"FPDFAction_GetURIPath\0"),
        dest_get_dest_page_index: load_symbol(&lib, b"FPDFDest_GetDestPageIndex\0")?,
        dest_get_location_in_page: load_optional_symbol(&lib, b"FPDFDest_GetLocationInPage\0"),
        link_enumerate: load_optional_symbol(&lib, b"FPDFLink_Enumerate\0"),
        link_get_annot_rect: load_optional_symbol(&lib, b"FPDFLink_GetAnnotRect\0"),
        link_get_dest: load_optional_symbol(&lib, b"FPDFLink_GetDest\0"),
        link_get_action: load_optional_symbol(&lib, b"FPDFLink_GetAction\0"),
        page_get_annot_count: load_optional_symbol(&lib, b"FPDFPage_GetAnnotCount\0"),
        page_get_annot: load_optional_symbol(&lib, b"FPDFPage_GetAnnot\0"),
        page_close_annot: load_optional_symbol(&lib, b"FPDFPage_CloseAnnot\0"),
        annot_get_subtype: load_optional_symbol(&lib, b"FPDFAnnot_GetSubtype\0"),
        annot_get_rect: load_optional_symbol(&lib, b"FPDFAnnot_GetRect\0"),
        annot_get_string_value: load_optional_symbol(&lib, b"FPDFAnnot_GetStringValue\0"),
        get_page_label: load_optional_symbol(&lib, b"FPDF_GetPageLabel\0"),
        get_meta_text: load_optional_symbol(&lib, b"FPDF_GetMetaText\0"),
        get_file_version: load_optional_symbol(&lib, b"FPDF_GetFileVersion\0"),
        get_doc_permissions: load_optional_symbol(&lib, b"FPDF_GetDocPermissions\0"),
        get_security_handler_revision: load_optional_symbol(
            &lib,
            b"FPDF_GetSecurityHandlerRevision\0",
        ),
        doc_get_attachment_count: load_optional_symbol(&lib, b"FPDFDoc_GetAttachmentCount\0"),
        doc_get_attachment: load_optional_symbol(&lib, b"FPDFDoc_GetAttachment\0"),
        attachment_get_name: load_optional_symbol(&lib, b"FPDFAttachment_GetName\0"),
        attachment_get_string_value: load_optional_symbol(&lib, b"FPDFAttachment_GetStringValue\0"),
        attachment_get_file: load_optional_symbol(&lib, b"FPDFAttachment_GetFile\0"),
        text_load_page: load_symbol(&lib, b"FPDFText_LoadPage\0")?,
        text_close_page: load_symbol(&lib, b"FPDFText_ClosePage\0")?,
        text_count_chars: load_symbol(&lib, b"FPDFText_CountChars\0")?,
        text_get_unicode: load_optional_symbol(&lib, b"FPDFText_GetUnicode\0"),
        text_get_font_size: load_optional_symbol(&lib, b"FPDFText_GetFontSize\0"),
        text_get_char_box: load_optional_symbol(&lib, b"FPDFText_GetCharBox\0"),
        text_get_loose_char_box: load_optional_symbol(&lib, b"FPDFText_GetLooseCharBox\0"),
        text_get_text: load_optional_symbol(&lib, b"FPDFText_GetText\0"),
        text_count_rects: load_symbol(&lib, b"FPDFText_CountRects\0")?,
        text_get_rect: load_symbol(&lib, b"FPDFText_GetRect\0")?,
        text_get_bounded_text: load_symbol(&lib, b"FPDFText_GetBoundedText\0")?,
        text_find_start: load_symbol(&lib, b"FPDFText_FindStart\0")?,
        text_find_next: load_symbol(&lib, b"FPDFText_FindNext\0")?,
        text_get_sch_result_index: load_symbol(&lib, b"FPDFText_GetSchResultIndex\0")?,
        text_get_sch_count: load_symbol(&lib, b"FPDFText_GetSchCount\0")?,
        text_find_close: load_symbol(&lib, b"FPDFText_FindClose\0")?,
        _lib: lib,
    };

    let init_res = panic::catch_unwind(AssertUnwindSafe(|| unsafe {
        (api.init_library)();
    }));
    if init_res.is_err() {
        return Err(AppError::internal("panic inside FPDF_InitLibrary"));
    }

    let arc = Arc::new(api);
    let _ = PDFIUM_INSTANCE.set(Arc::clone(&arc));
    Ok(arc)
}

fn guarded_ffi<T>(
    priority: RenderPriority,
    cancel: Option<&CancelToken>,
    f: impl FnOnce(&PdfiumApi) -> Result<T, AppError>,
    api: &PdfiumApi,
) -> Result<T, AppError> {
    let Some(_permit) = PdfiumScheduler::global().acquire(priority, cancel) else {
        return Err(AppError::internal("cancelled"));
    };
    panic::catch_unwind(AssertUnwindSafe(|| f(api)))
        .map_err(|_| AppError::internal("panic across PDFium FFI boundary"))?
}

pub fn normalize_rotation_code(rotation_deg: u16) -> c_int {
    match rotation_deg % 360 {
        90 => 1,
        180 => 2,
        270 => 3,
        _ => 0,
    }
}

enum PdfDocBacking {
    Memory {
        _bytes: Vec<u8>,
    },
    CustomStream {
        // Heap-pinned structs whose raw addresses are held by PDFium; dropped strictly
        // AFTER `FPDF_CloseDocument` runs inside `PdfiumDoc::drop`.
        _file_access: Box<FpdfFileAccess>,
        _state: Box<CustomStreamState>,
    },
}

pub struct PdfiumDoc {
    api: Arc<PdfiumApi>,
    _backing: PdfDocBacking,
    _form_info: Option<Box<FpdfFormFillInfo>>,
    form_handle: FpdfFormHandle,
    doc: FpdfDocument,
}

// SAFETY: `PdfiumDoc` access is serialized through `PdfiumScheduler::global()`.
unsafe impl Send for PdfiumDoc {}
unsafe impl Sync for PdfiumDoc {}

impl Drop for PdfiumDoc {
    fn drop(&mut self) {
        let form_ptr = self.form_handle;
        self.form_handle = std::ptr::null_mut();
        let doc_ptr = self.doc;
        self.doc = std::ptr::null_mut();
        if !form_ptr.is_null() || !doc_ptr.is_null() {
            let _ = guarded_ffi(
                RenderPriority::High,
                None,
                |api| {
                    if !form_ptr.is_null() {
                        if let Some(exit_form) = api.form_exit_env {
                            unsafe { exit_form(form_ptr) };
                        }
                    }
                    if !doc_ptr.is_null() {
                        unsafe { (api.close_document)(doc_ptr) };
                    }
                    Ok(())
                },
                &self.api,
            );
        }
    }
}

fn init_form_environment(
    api: &PdfiumApi,
    doc: FpdfDocument,
) -> (FpdfFormHandle, Option<Box<FpdfFormFillInfo>>) {
    let Some(init_fn) = api.form_init_env else {
        return (std::ptr::null_mut(), None);
    };
    if doc.is_null() {
        return (std::ptr::null_mut(), None);
    }
    let mut info = Box::new(FpdfFormFillInfo::new());
    let handle = unsafe { init_fn(doc, &mut *info as *mut FpdfFormFillInfo) };
    if handle.is_null() {
        (std::ptr::null_mut(), None)
    } else {
        (handle, Some(info))
    }
}

impl PdfiumDoc {
    pub fn open_memory(
        entry_path: &Path,
        bytes: Vec<u8>,
        password: Option<&str>,
    ) -> Result<Self, OpenPdfError> {
        let api = load_or_init_pdfium(entry_path).map_err(OpenPdfError::App)?;
        let len_c: c_int = bytes.len().try_into().map_err(|_| {
            OpenPdfError::App(AppError::corrupted_document(
                "PDF exceeds 2GB memory load limit",
            ))
        })?;
        let password_cstr = match password {
            Some(pw) => Some(
                CString::new(pw)
                    .map_err(|_| OpenPdfError::App(AppError::permission_denied("pdf_password")))?,
            ),
            None => None,
        };
        let pw_ptr = password_cstr
            .as_ref()
            .map_or(std::ptr::null(), |s| s.as_ptr());

        let open_outcome = guarded_ffi(
            RenderPriority::High,
            None,
            |a| {
                let ptr = unsafe {
                    (a.load_mem_document)(bytes.as_ptr().cast::<c_void>(), len_c, pw_ptr)
                };
                if ptr.is_null() {
                    let err_code = unsafe { (a.get_last_error)() };
                    Ok((std::ptr::null_mut(), std::ptr::null_mut(), None, err_code))
                } else {
                    let (form_handle, form_info) = init_form_environment(a, ptr);
                    Ok((ptr, form_handle, form_info, 0))
                }
            },
            &api,
        )
        .map_err(OpenPdfError::App)?;

        let (doc_ptr, form_handle, form_info, err_code) = open_outcome;
        if doc_ptr.is_null() {
            if err_code == FPDF_ERR_PASSWORD {
                return Err(OpenPdfError::PasswordRequiredMemory(bytes));
            }
            return Err(OpenPdfError::App(AppError::corrupted_document(format!(
                "PDFium failed to open document (code={err_code})"
            ))));
        }

        Ok(Self {
            api,
            _backing: PdfDocBacking::Memory { _bytes: bytes },
            _form_info: form_info,
            form_handle,
            doc: doc_ptr,
        })
    }

    /// Opens a PDF using PDFium's random-access `FPDF_LoadCustomDocument` stream callback,
    /// avoiding loading 100 MB+ files into RAM while keeping file sharing intact.
    pub fn open_stream(
        entry_path: &Path,
        reader: Box<dyn ReadSeek + Send>,
        total_len: u64,
        password: Option<&str>,
    ) -> Result<Self, OpenPdfError> {
        let api = load_or_init_pdfium(entry_path).map_err(OpenPdfError::App)?;
        let Some(load_custom) = api.load_custom_document else {
            return Err(OpenPdfError::App(AppError::internal(
                "FPDF_LoadCustomDocument unavailable in pdfium library",
            )));
        };
        // c_ulong is u64 on Linux but u32 on Windows, where this conversion
        // is the actual size guard.
        #[allow(clippy::useless_conversion)]
        let len_ulong: c_ulong = total_len.try_into().map_err(|_| {
            OpenPdfError::App(AppError::corrupted_document(
                "PDF exceeds platform custom-stream size limit",
            ))
        })?;
        let password_cstr = match password {
            Some(pw) => Some(
                CString::new(pw)
                    .map_err(|_| OpenPdfError::App(AppError::permission_denied("pdf_password")))?,
            ),
            None => None,
        };
        let pw_ptr = password_cstr
            .as_ref()
            .map_or(std::ptr::null(), |s| s.as_ptr());

        let mut state = Box::new(CustomStreamState::new(reader, total_len));
        let state_ptr: *mut c_void = (&mut *state as *mut CustomStreamState).cast::<c_void>();
        let mut file_access = Box::new(FpdfFileAccess {
            m_file_len: len_ulong,
            m_get_block: pdfium_get_block,
            m_param: state_ptr,
        });
        let access_ptr: *mut FpdfFileAccess = &mut *file_access;

        let open_outcome = guarded_ffi(
            RenderPriority::High,
            None,
            |a| {
                let ptr = unsafe { load_custom(access_ptr, pw_ptr) };
                if ptr.is_null() {
                    let err_code = unsafe { (a.get_last_error)() };
                    Ok((std::ptr::null_mut(), std::ptr::null_mut(), None, err_code))
                } else {
                    let (form_handle, form_info) = init_form_environment(a, ptr);
                    Ok((ptr, form_handle, form_info, 0))
                }
            },
            &api,
        )
        .map_err(OpenPdfError::App)?;

        let (doc_ptr, form_handle, form_info, err_code) = open_outcome;
        if doc_ptr.is_null() {
            if err_code == FPDF_ERR_PASSWORD {
                return Err(OpenPdfError::PasswordRequiredStream);
            }
            return Err(OpenPdfError::App(AppError::corrupted_document(format!(
                "PDFium failed to stream document (code={err_code})"
            ))));
        }

        Ok(Self {
            api,
            _backing: PdfDocBacking::CustomStream {
                _file_access: file_access,
                _state: state,
            },
            _form_info: form_info,
            form_handle,
            doc: doc_ptr,
        })
    }

    pub fn is_streaming(&self) -> bool {
        matches!(self._backing, PdfDocBacking::CustomStream { .. })
    }

    pub fn initial_page_metrics(
        &self,
        max_pages: u32,
    ) -> Result<(u32, Vec<PdfPageMetric>), AppError> {
        guarded_ffi(
            RenderPriority::High,
            None,
            |a| {
                if self.doc.is_null() {
                    return Err(AppError::internal("null PDFium document"));
                }
                let count = unsafe { (a.get_page_count)(self.doc) }.max(0) as u32;
                let limit = count.min(max_pages);
                let mut metrics = Vec::with_capacity(limit as usize);
                for i in 0..limit {
                    let mut sz = FsSizeF::default();
                    let ok = unsafe {
                        (a.get_page_size_by_index_f)(self.doc, i as c_int, &mut sz as *mut FsSizeF)
                    };
                    let label = read_page_label(a, self.doc, i);
                    if ok != 0 && sz.width > 0.0 && sz.height > 0.0 {
                        metrics.push(PdfPageMetric {
                            page_index: i,
                            width_pt: sz.width,
                            height_pt: sz.height,
                            label,
                        });
                    } else {
                        metrics.push(PdfPageMetric {
                            page_index: i,
                            width_pt: 612.0,
                            height_pt: 792.0,
                            label,
                        });
                    }
                }
                Ok((count, metrics))
            },
            &self.api,
        )
    }

    pub fn page_metrics(&self) -> Result<Vec<PdfPageMetric>, AppError> {
        self.page_metrics_cancellable(&CancelToken::new())
    }

    pub fn page_metrics_cancellable(
        &self,
        cancel: &CancelToken,
    ) -> Result<Vec<PdfPageMetric>, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("pdf page metrics cancelled"));
        }
        guarded_ffi(
            RenderPriority::Normal,
            Some(cancel),
            |a| {
                if self.doc.is_null() {
                    return Err(AppError::internal("null PDFium document"));
                }
                let count = unsafe { (a.get_page_count)(self.doc) }.max(0) as u32;
                let mut metrics = Vec::with_capacity(count as usize);
                for i in 0..count {
                    if i % 64 == 0 && cancel.is_cancelled() {
                        return Err(AppError::internal("pdf page metrics cancelled"));
                    }
                    let mut sz = FsSizeF::default();
                    let ok = unsafe {
                        (a.get_page_size_by_index_f)(self.doc, i as c_int, &mut sz as *mut FsSizeF)
                    };
                    let label = read_page_label(a, self.doc, i);
                    if ok != 0 && sz.width > 0.0 && sz.height > 0.0 {
                        metrics.push(PdfPageMetric {
                            page_index: i,
                            width_pt: sz.width,
                            height_pt: sz.height,
                            label,
                        });
                    } else {
                        metrics.push(PdfPageMetric {
                            page_index: i,
                            width_pt: 612.0,
                            height_pt: 792.0,
                            label,
                        });
                    }
                }
                Ok(metrics)
            },
            &self.api,
        )
    }

    pub fn metadata(&self) -> Result<PdfDocumentMetadata, AppError> {
        guarded_ffi(
            RenderPriority::High,
            None,
            |a| {
                if self.doc.is_null() {
                    return Ok(PdfDocumentMetadata::default());
                }
                let pdf_version = a.get_file_version.and_then(|f| {
                    let mut ver: c_int = 0;
                    if unsafe { f(self.doc, &mut ver as *mut c_int) } != 0 && ver > 0 {
                        Some(format!("{}.{}", ver / 10, ver % 10))
                    } else {
                        None
                    }
                });
                #[allow(clippy::unnecessary_cast)]
                let permissions = a
                    .get_doc_permissions
                    .map_or(0, |f| unsafe { f(self.doc) } as u32);
                let encrypted = a
                    .get_security_handler_revision
                    .is_some_and(|f| unsafe { f(self.doc) } >= 0);
                Ok(PdfDocumentMetadata {
                    title: read_meta_text(a, self.doc, c"Title"),
                    author: read_meta_text(a, self.doc, c"Author"),
                    subject: read_meta_text(a, self.doc, c"Subject"),
                    keywords: read_meta_text(a, self.doc, c"Keywords"),
                    creator: read_meta_text(a, self.doc, c"Creator"),
                    producer: read_meta_text(a, self.doc, c"Producer"),
                    creation_date: read_meta_text(a, self.doc, c"CreationDate"),
                    mod_date: read_meta_text(a, self.doc, c"ModDate"),
                    pdf_version,
                    permissions,
                    encrypted,
                })
            },
            &self.api,
        )
    }

    pub fn list_attachments(&self) -> Result<Vec<PdfAttachmentItem>, AppError> {
        guarded_ffi(
            RenderPriority::Normal,
            None,
            |a| {
                let (Some(get_count), Some(get_att)) =
                    (a.doc_get_attachment_count, a.doc_get_attachment)
                else {
                    return Ok(Vec::new());
                };
                if self.doc.is_null() {
                    return Ok(Vec::new());
                }
                let count = unsafe { get_count(self.doc) }.clamp(0, 256);
                let mut out = Vec::with_capacity(count as usize);
                for idx in 0..count {
                    let att = unsafe { get_att(self.doc, idx) };
                    if att.is_null() {
                        continue;
                    }
                    let raw_name = read_attachment_name(a, att)
                        .unwrap_or_else(|| format!("attachment-{}.bin", idx + 1));
                    let name = sanitize_attachment_filename(&raw_name, idx as u32);
                    let mut out_len: c_ulong = 0;
                    if let Some(get_file) = a.attachment_get_file {
                        let _ = unsafe { get_file(att, std::ptr::null_mut(), 0, &mut out_len) };
                    }
                    let modified_date = read_attachment_string(a, att, b"ModDate\0")
                        .or_else(|| read_attachment_string(a, att, b"CreationDate\0"));
                    #[allow(clippy::unnecessary_cast)]
                    let size_bytes = out_len as u64;
                    out.push(PdfAttachmentItem {
                        index: idx as u32,
                        name,
                        size_bytes,
                        modified_date,
                    });
                }
                Ok(out)
            },
            &self.api,
        )
    }

    pub fn extract_attachment(&self, index: u32) -> Result<(String, Vec<u8>), AppError> {
        guarded_ffi(
            RenderPriority::High,
            None,
            |a| {
                let (Some(get_count), Some(get_att), Some(get_file)) = (
                    a.doc_get_attachment_count,
                    a.doc_get_attachment,
                    a.attachment_get_file,
                ) else {
                    return Err(AppError::internal("pdfium attachment api unavailable"));
                };
                if self.doc.is_null() {
                    return Err(AppError::internal("null PDFium document"));
                }
                let count = unsafe { get_count(self.doc) }.max(0) as u32;
                if index >= count {
                    return Err(AppError::invalid_uri(&format!("pdf attachment={index}")));
                }
                let att = unsafe { get_att(self.doc, index as c_int) };
                if att.is_null() {
                    return Err(AppError::invalid_uri(&format!("pdf attachment={index}")));
                }
                let raw_name = read_attachment_name(a, att)
                    .unwrap_or_else(|| format!("attachment-{}.bin", index + 1));
                let safe_name = sanitize_attachment_filename(&raw_name, index);
                let mut needed: c_ulong = 0;
                let ok_size = unsafe { get_file(att, std::ptr::null_mut(), 0, &mut needed) };
                if ok_size == 0 {
                    return Err(AppError::internal("failed to query pdf attachment size"));
                }
                let len = needed as usize;
                if len > MAX_ATTACHMENT_BYTES {
                    return Err(AppError::internal("pdf attachment exceeds 64 MiB limit"));
                }
                let mut buf = vec![0u8; len];
                if len > 0 {
                    let mut written: c_ulong = 0;
                    let ok_read = unsafe {
                        get_file(
                            att,
                            buf.as_mut_ptr().cast::<c_void>(),
                            len as c_ulong,
                            &mut written,
                        )
                    };
                    if ok_read == 0 {
                        return Err(AppError::internal("failed to read pdf attachment bytes"));
                    }
                    buf.truncate((written as usize).min(len));
                }
                Ok((safe_name, buf))
            },
            &self.api,
        )
    }

    /// Renders a PDF page into a tight top-down 32-bit BGRA bitmap using `FPDF_ANNOT | FPDF_PRINTING`
    /// clamped to `max_dim_px` so high-DPI OS printers stay crisp (~300 DPI) without OOM spikes.
    pub fn render_page_bgra_for_print(
        &self,
        page_index: u32,
        max_dim_px: u32,
        cancel: &CancelToken,
    ) -> Result<PdfRenderedPrintPage, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("cancelled"));
        }
        let max_dim = max_dim_px.clamp(256, 3600);
        guarded_ffi(
            RenderPriority::High,
            Some(cancel),
            |a| {
                if cancel.is_cancelled() {
                    return Err(AppError::internal("cancelled"));
                }
                if self.doc.is_null() {
                    return Err(AppError::internal("null PDFium document"));
                }
                let page = unsafe { (a.load_page)(self.doc, page_index as c_int) };
                if page.is_null() {
                    return Err(AppError::invalid_uri(&format!("pdf page={page_index}")));
                }
                let form_active = !self.form_handle.is_null();
                if form_active {
                    if let Some(after_load) = a.form_on_after_load_page {
                        unsafe { after_load(page, self.form_handle) };
                    }
                }
                let _page_guard = PageGuard::with_form(
                    page,
                    a.close_page,
                    if form_active {
                        a.form_on_before_close_page
                    } else {
                        None
                    },
                    self.form_handle,
                );

                let w_pt = unsafe { (a.get_page_width_f)(page) }.max(1.0);
                let h_pt = unsafe { (a.get_page_height_f)(page) }.max(1.0);
                let scale = (max_dim as f32 / w_pt.max(h_pt)).clamp(0.5, 4.5);
                let bmp_w = (w_pt * scale).round().clamp(16.0, max_dim as f32) as u32;
                let bmp_h = (h_pt * scale).round().clamp(16.0, max_dim as f32) as u32;

                let bmp = unsafe { (a.bitmap_create)(bmp_w as c_int, bmp_h as c_int, 1) };
                if bmp.is_null() {
                    return Err(AppError::internal("FPDFBitmap_Create failed for print"));
                }
                let _bmp_guard = BitmapGuard::new(bmp, a.bitmap_destroy);

                unsafe {
                    (a.bitmap_fill_rect)(bmp, 0, 0, bmp_w as c_int, bmp_h as c_int, 0xFFFF_FFFF);
                    (a.render_page_bitmap)(
                        bmp,
                        page,
                        0,
                        0,
                        bmp_w as c_int,
                        bmp_h as c_int,
                        0,
                        RENDER_FLAGS_PRINT,
                    );
                    if form_active {
                        if let Some(ffl_draw) = a.form_ffl_draw {
                            ffl_draw(
                                self.form_handle,
                                bmp,
                                page,
                                0,
                                0,
                                bmp_w as c_int,
                                bmp_h as c_int,
                                0,
                                RENDER_FLAGS_PRINT,
                            );
                        }
                    }
                }

                let buf_ptr = unsafe { (a.bitmap_get_buffer)(bmp) }.cast::<u8>();
                let stride = unsafe { (a.bitmap_get_stride)(bmp) }.max(0) as usize;
                let row_len = (bmp_w as usize) * 4;
                let mut bgra = vec![255u8; row_len * (bmp_h as usize)];
                if !buf_ptr.is_null() && stride >= row_len {
                    for y in 0..(bmp_h as usize) {
                        let src =
                            unsafe { std::slice::from_raw_parts(buf_ptr.add(y * stride), row_len) };
                        bgra[y * row_len..(y + 1) * row_len].copy_from_slice(src);
                    }
                }

                Ok(PdfRenderedPrintPage {
                    width: bmp_w,
                    height: bmp_h,
                    width_pt: w_pt,
                    height_pt: h_pt,
                    bgra,
                })
            },
            &self.api,
        )
    }

    /// Extracts internal destination links and safe external URI links on a page.
    pub fn extract_page_links(&self, page_index: u32) -> Result<Vec<PdfPageLink>, AppError> {
        Ok(self
            .extract_page_links_with_text(page_index)?
            .into_iter()
            .map(|r| r.link)
            .collect())
    }

    /// Extracts page links together with the text inside each internal link's annotation
    /// rectangle so broken chapter-relative GoTo targets can be self-healed against the outline.
    pub fn extract_page_links_with_text(
        &self,
        page_index: u32,
    ) -> Result<Vec<RawExtractedLink>, AppError> {
        guarded_ffi(
            RenderPriority::Normal,
            None,
            |a| {
                let (Some(link_enum), Some(link_rect)) = (a.link_enumerate, a.link_get_annot_rect)
                else {
                    return Ok(Vec::new());
                };
                if self.doc.is_null() {
                    return Ok(Vec::new());
                }
                let page = unsafe { (a.load_page)(self.doc, page_index as c_int) };
                if page.is_null() {
                    return Err(AppError::invalid_uri(&format!("pdf page={page_index}")));
                }
                let _page_guard = PageGuard::new(page, a.close_page);

                let w_pt = unsafe { (a.get_page_width_f)(page) }.max(1.0);
                let h_pt = unsafe { (a.get_page_height_f)(page) }.max(1.0);
                let mut links = Vec::new();
                let mut start_pos: c_int = 0;
                let mut text_page_guard: Option<TextPageGuard> = None;
                let mut text_loaded = false;
                let mut u16_buf: Vec<u16> = Vec::new();
                let mut dest_cache = DestPageCache::new(&[]);

                for _ in 0..1000 {
                    let mut link_ptr: FpdfLink = std::ptr::null_mut();
                    let ok = unsafe { link_enum(page, &mut start_pos, &mut link_ptr) };
                    if ok == 0 || link_ptr.is_null() {
                        break;
                    }

                    let mut rect = FsRectF::default();
                    if unsafe { link_rect(link_ptr, &mut rect) } == 0 {
                        continue;
                    }

                    let target = resolve_link_target(a, self.doc, link_ptr, Some(&mut dest_cache));
                    let Some(target) = target else {
                        continue;
                    };

                    let left_pt = rect.left.min(rect.right);
                    let right_pt = rect.left.max(rect.right);
                    let top_pt = rect.top.max(rect.bottom);
                    let bot_pt = rect.top.min(rect.bottom);

                    let label_text = if matches!(target, PdfLinkTarget::InternalPage { .. }) {
                        if !text_loaded {
                            let tp = unsafe { (a.text_load_page)(page) };
                            if !tp.is_null() {
                                text_page_guard = Some(TextPageGuard::new(tp, a.text_close_page));
                            }
                            text_loaded = true;
                        }
                        if let Some(ref tp_guard) = text_page_guard {
                            read_bounded_link_text(
                                a,
                                tp_guard.as_ptr(),
                                f64::from(left_pt) - 1.0,
                                f64::from(top_pt) + 1.0,
                                f64::from(right_pt) + 1.0,
                                f64::from(bot_pt) - 1.0,
                                &mut u16_buf,
                            )
                        } else {
                            String::new()
                        }
                    } else {
                        String::new()
                    };

                    let (x, y, raw_w, raw_h) = page_rect_to_normalized(
                        a,
                        page,
                        f64::from(w_pt),
                        f64::from(h_pt),
                        f64::from(left_pt),
                        f64::from(bot_pt),
                        f64::from(right_pt),
                        f64::from(top_pt),
                    );
                    let w = raw_w.clamp(0.005, (1.0 - x).max(0.0));
                    let h = raw_h.clamp(0.005, (1.0 - y).max(0.0));

                    let trimmed_label = label_text.trim();
                    links.push(RawExtractedLink {
                        link: PdfPageLink {
                            x,
                            y,
                            w,
                            h,
                            target,
                            label: if trimmed_label.is_empty() {
                                None
                            } else {
                                Some(trimmed_label.to_string())
                            },
                        },
                        label_text,
                    });
                }

                dest_cache.close_all(a);
                Ok(links)
            },
            &self.api,
        )
    }

    /// Extracts read-only PDF comment/note annotations that carry non-empty textual contents.
    pub fn extract_page_annotations(
        &self,
        page_index: u32,
    ) -> Result<Vec<PdfPageAnnotation>, AppError> {
        guarded_ffi(
            RenderPriority::Normal,
            None,
            |a| {
                let (
                    Some(get_count),
                    Some(get_annot),
                    Some(close_annot),
                    Some(get_subtype),
                    Some(get_rect),
                    Some(get_str),
                ) = (
                    a.page_get_annot_count,
                    a.page_get_annot,
                    a.page_close_annot,
                    a.annot_get_subtype,
                    a.annot_get_rect,
                    a.annot_get_string_value,
                )
                else {
                    return Ok(Vec::new());
                };
                if self.doc.is_null() {
                    return Ok(Vec::new());
                }
                let page = unsafe { (a.load_page)(self.doc, page_index as c_int) };
                if page.is_null() {
                    return Err(AppError::invalid_uri(&format!("pdf page={page_index}")));
                }
                let _page_guard = PageGuard::new(page, a.close_page);
                let w_pt = f64::from(unsafe { (a.get_page_width_f)(page) }.max(1.0));
                let h_pt = f64::from(unsafe { (a.get_page_height_f)(page) }.max(1.0));
                let count = unsafe { get_count(page) }.clamp(0, 500);
                let mut out = Vec::new();

                for idx in 0..count {
                    if out.len() >= 200 {
                        break;
                    }
                    let annot = unsafe { get_annot(page, idx) };
                    if annot.is_null() {
                        continue;
                    }
                    let annot_guard = AnnotGuard::new(annot, close_annot);
                    let subtype = unsafe { get_subtype(annot_guard.as_ptr()) };
                    if subtype == FPDF_ANNOT_LINK
                        || subtype == FPDF_ANNOT_WIDGET
                        || subtype == FPDF_ANNOT_POPUP
                    {
                        continue;
                    }
                    let Some(contents) =
                        read_annot_string(get_str, annot_guard.as_ptr(), c"Contents")
                    else {
                        continue;
                    };
                    let mut rect = FsRectF::default();
                    let has_rect = unsafe { get_rect(annot_guard.as_ptr(), &mut rect) } != 0;
                    let author = read_annot_string(get_str, annot_guard.as_ptr(), c"T");
                    let modified_date = read_annot_string(get_str, annot_guard.as_ptr(), c"M");
                    drop(annot_guard);

                    if !has_rect {
                        continue;
                    }
                    let left_pt = f64::from(rect.left.min(rect.right));
                    let right_pt = f64::from(rect.left.max(rect.right));
                    let top_pt = f64::from(rect.top.max(rect.bottom));
                    let bot_pt = f64::from(rect.top.min(rect.bottom));
                    let (x, y, raw_w, raw_h) = page_rect_to_normalized(
                        a, page, w_pt, h_pt, left_pt, bot_pt, right_pt, top_pt,
                    );
                    let w = raw_w.clamp(0.015, (1.0 - x).max(0.015));
                    let h = raw_h.clamp(0.015, (1.0 - y).max(0.015));
                    let kind = match subtype {
                        FPDF_ANNOT_TEXT => "note",
                        FPDF_ANNOT_FREETEXT => "freetext",
                        FPDF_ANNOT_HIGHLIGHT => "highlight",
                        FPDF_ANNOT_UNDERLINE => "underline",
                        FPDF_ANNOT_SQUIGGLY => "squiggly",
                        FPDF_ANNOT_STRIKEOUT => "strikeout",
                        FPDF_ANNOT_STAMP => "stamp",
                        FPDF_ANNOT_INK => "ink",
                        _ => "comment",
                    }
                    .to_string();

                    out.push(PdfPageAnnotation {
                        x,
                        y,
                        w,
                        h,
                        kind,
                        contents,
                        author,
                        modified_date,
                    });
                }

                Ok(out)
            },
            &self.api,
        )
    }

    pub fn outline(&self) -> Result<Vec<PdfOutlineItem>, AppError> {
        self.outline_with_metrics(&[])
    }

    pub fn outline_with_metrics(
        &self,
        page_metrics: &[PdfPageMetric],
    ) -> Result<Vec<PdfOutlineItem>, AppError> {
        self.outline_with_metrics_cancellable(page_metrics, &CancelToken::new())
    }

    pub fn outline_with_metrics_cancellable(
        &self,
        page_metrics: &[PdfPageMetric],
        cancel: &CancelToken,
    ) -> Result<Vec<PdfOutlineItem>, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("pdf outline cancelled"));
        }
        let page_heights: Vec<f32> = page_metrics.iter().map(|m| m.height_pt).collect();
        guarded_ffi(
            RenderPriority::Normal,
            Some(cancel),
            |a| {
                if cancel.is_cancelled() {
                    return Err(AppError::internal("pdf outline cancelled"));
                }
                let mut out = Vec::new();
                if self.doc.is_null() {
                    return Ok(out);
                }
                let mut dest_cache = DestPageCache::new(&page_heights);
                walk_bookmarks(
                    a,
                    self.doc,
                    std::ptr::null_mut(),
                    1,
                    &mut out,
                    &mut dest_cache,
                );
                dest_cache.close_all(a);
                Ok(out)
            },
            &self.api,
        )
    }

    /// Renders a full page or a normalized high-zoom cropped viewport tile (Scheme A)
    /// with `FPDF_ANNOT` (plus `FPDF_LCD_TEXT` for unrotated non-thumbnail pages),
    /// AcroForm `FPDF_FFLDraw`, native 90° rotation, and fast-path adaptive PNG / JPEG encoding.
    #[allow(clippy::too_many_arguments)]
    pub fn render_page_encoded(
        &self,
        page_index: u32,
        scale: f32,
        rotation_deg: u16,
        crop: Option<PdfRenderCrop>,
        priority: RenderPriority,
        lossless: bool,
        cancel: &CancelToken,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("cancelled"));
        }
        let max_scale = if crop.is_some() { 8.0 } else { 4.0 };
        let clamped_scale = scale.clamp(0.2, max_scale);
        let rotate_code = normalize_rotation_code(rotation_deg);
        // Subpixel LCD antialiasing only aligns with horizontal RGB panels at rotation 0 and >0.35x.
        let render_flags = if rotate_code == 0 && clamped_scale > 0.35 {
            RENDER_FLAGS_DEFAULT
        } else {
            FPDF_ANNOT
        };

        let (width_px, height_px, bgra, page_has_text) = guarded_ffi(
            priority,
            Some(cancel),
            |a| {
                if cancel.is_cancelled() {
                    return Err(AppError::internal("cancelled"));
                }
                if self.doc.is_null() {
                    return Err(AppError::internal("null PDFium document"));
                }
                let page = unsafe { (a.load_page)(self.doc, page_index as c_int) };
                if page.is_null() {
                    return Err(AppError::invalid_uri(&format!("pdf page={page_index}")));
                }
                let form_active = !self.form_handle.is_null();
                if form_active {
                    if let Some(after_load) = a.form_on_after_load_page {
                        unsafe { after_load(page, self.form_handle) };
                    }
                }
                let _page_guard = PageGuard::with_form(
                    page,
                    a.close_page,
                    if form_active {
                        a.form_on_before_close_page
                    } else {
                        None
                    },
                    self.form_handle,
                );

                let raw_w_pt = unsafe { (a.get_page_width_f)(page) }.max(1.0);
                let raw_h_pt = unsafe { (a.get_page_height_f)(page) }.max(1.0);
                let (eff_w_pt, eff_h_pt) = if rotate_code % 2 == 1 {
                    (raw_h_pt, raw_w_pt)
                } else {
                    (raw_w_pt, raw_h_pt)
                };

                let (bmp_w, bmp_h, start_x, start_y, full_w, full_h) = if let Some(c) = crop {
                    let cx = c.x.clamp(0.0, 0.999);
                    let cy = c.y.clamp(0.0, 0.999);
                    let cw = c.w.clamp(0.001, 1.0 - cx);
                    let ch = c.h.clamp(0.001, 1.0 - cy);

                    let mut target_full_w = (eff_w_pt * clamped_scale).round().max(16.0);
                    let mut target_full_h = (eff_h_pt * clamped_scale).round().max(16.0);

                    // Ensure cropped tile stays strictly within MAX_BITMAP_DIM to prevent OOM.
                    let est_tile_w = target_full_w * cw;
                    let est_tile_h = target_full_h * ch;
                    if est_tile_w > MAX_BITMAP_DIM as f32 || est_tile_h > MAX_BITMAP_DIM as f32 {
                        let shrink = (MAX_BITMAP_DIM as f32 / est_tile_w)
                            .min(MAX_BITMAP_DIM as f32 / est_tile_h);
                        target_full_w = (target_full_w * shrink).max(16.0);
                        target_full_h = (target_full_h * shrink).max(16.0);
                    }

                    let fw = (target_full_w as u32).max(16);
                    let fh = (target_full_h as u32).max(16);
                    let crop_x = ((cx * fw as f32).floor() as u32).min(fw.saturating_sub(1));
                    let crop_y = ((cy * fh as f32).floor() as u32).min(fh.saturating_sub(1));
                    let crop_w = ((cw * fw as f32).ceil() as u32)
                        .min(fw.saturating_sub(crop_x))
                        .clamp(1, MAX_BITMAP_DIM);
                    let crop_h = ((ch * fh as f32).ceil() as u32)
                        .min(fh.saturating_sub(crop_y))
                        .clamp(1, MAX_BITMAP_DIM);

                    (
                        crop_w,
                        crop_h,
                        -(crop_x as c_int),
                        -(crop_y as c_int),
                        fw as c_int,
                        fh as c_int,
                    )
                } else {
                    let mut px_w = (eff_w_pt * clamped_scale).round().max(16.0);
                    let mut px_h = (eff_h_pt * clamped_scale).round().max(16.0);
                    // Preserve aspect ratio when clamping to MAX_BITMAP_DIM.
                    if px_w > MAX_BITMAP_DIM as f32 || px_h > MAX_BITMAP_DIM as f32 {
                        let shrink =
                            (MAX_BITMAP_DIM as f32 / px_w).min(MAX_BITMAP_DIM as f32 / px_h);
                        px_w = (px_w * shrink).round().max(16.0);
                        px_h = (px_h * shrink).round().max(16.0);
                    }
                    let w = (px_w as u32).clamp(16, MAX_BITMAP_DIM);
                    let h = (px_h as u32).clamp(16, MAX_BITMAP_DIM);
                    (w, h, 0, 0, w as c_int, h as c_int)
                };

                let bmp = unsafe { (a.bitmap_create)(bmp_w as c_int, bmp_h as c_int, 1) };
                if bmp.is_null() {
                    return Err(AppError::internal("FPDFBitmap_Create failed"));
                }
                let _bmp_guard = BitmapGuard::new(bmp, a.bitmap_destroy);

                unsafe {
                    (a.bitmap_fill_rect)(bmp, 0, 0, bmp_w as c_int, bmp_h as c_int, 0xFFFF_FFFF);
                    (a.render_page_bitmap)(
                        bmp,
                        page,
                        start_x,
                        start_y,
                        full_w,
                        full_h,
                        rotate_code,
                        render_flags,
                    );
                    if form_active {
                        if let Some(ffl_draw) = a.form_ffl_draw {
                            ffl_draw(
                                self.form_handle,
                                bmp,
                                page,
                                start_x,
                                start_y,
                                full_w,
                                full_h,
                                rotate_code,
                                render_flags,
                            );
                        }
                    }
                }

                let buf_ptr = unsafe { (a.bitmap_get_buffer)(bmp) }.cast::<u8>();
                let stride = unsafe { (a.bitmap_get_stride)(bmp) }.max(0) as usize;
                let row_bgra_len = (bmp_w as usize) * 4;
                let mut bgra_out = Vec::with_capacity(row_bgra_len * (bmp_h as usize));
                if !buf_ptr.is_null() && stride >= row_bgra_len {
                    if stride == row_bgra_len {
                        let all = unsafe {
                            std::slice::from_raw_parts(buf_ptr, row_bgra_len * (bmp_h as usize))
                        };
                        bgra_out.extend_from_slice(all);
                    } else {
                        for y in 0..(bmp_h as usize) {
                            let src_row = unsafe {
                                std::slice::from_raw_parts(buf_ptr.add(y * stride), row_bgra_len)
                            };
                            bgra_out.extend_from_slice(src_row);
                        }
                    }
                } else {
                    bgra_out.resize(row_bgra_len * (bmp_h as usize), 255);
                }

                let page_has_text = if lossless {
                    true
                } else {
                    let tp = unsafe { (a.text_load_page)(page) };
                    if tp.is_null() {
                        false
                    } else {
                        let _tg = TextPageGuard::new(tp, a.text_close_page);
                        unsafe { (a.text_count_chars)(tp) > 0 }
                    }
                };

                Ok((bmp_w, bmp_h, bgra_out, page_has_text))
            },
            &self.api,
        )?;

        if cancel.is_cancelled() {
            return Err(AppError::internal("cancelled"));
        }

        // Convert BGRA -> RGB8 outside the global PDFium lock so other FFI requests are not blocked.
        let rgb = bgra_to_rgb(&bgra);
        drop(bgra);

        // Protect text-bearing/hybrid pages (or explicit lossless requests) from lossy JPEG compression.
        let allow_jpeg = !lossless && !page_has_text;

        if allow_jpeg && is_likely_high_entropy_photo(&rgb, width_px, height_px) {
            let mut jpg_bytes =
                Vec::with_capacity(((width_px as usize) * (height_px as usize) / 8).max(8192));
            let jpeg_encoder = JpegEncoder::new_with_quality(&mut jpg_bytes, ADAPTIVE_JPEG_QUALITY);
            if jpeg_encoder
                .write_image(&rgb, width_px, height_px, ColorType::Rgb8.into())
                .is_ok()
            {
                return Ok((jpg_bytes, "image/jpeg"));
            }
        }

        let mut png_bytes =
            Vec::with_capacity(((width_px as usize) * (height_px as usize) / 16).max(8192));
        let encoder =
            PngEncoder::new_with_quality(&mut png_bytes, CompressionType::Fast, FilterType::Sub);
        encoder
            .write_image(&rgb, width_px, height_px, ColorType::Rgb8.into())
            .map_err(|e| AppError::internal(format!("encode pdf png: {e}")))?;

        let pixel_count = (width_px as usize).saturating_mul(height_px as usize);
        if allow_jpeg
            && png_bytes.len() > ADAPTIVE_JPEG_PNG_THRESHOLD_BYTES
            && pixel_count >= ADAPTIVE_JPEG_MIN_PIXELS
        {
            let mut jpg_bytes = Vec::with_capacity(png_bytes.len() / 4);
            let jpeg_encoder = JpegEncoder::new_with_quality(&mut jpg_bytes, ADAPTIVE_JPEG_QUALITY);
            if jpeg_encoder
                .write_image(&rgb, width_px, height_px, ColorType::Rgb8.into())
                .is_ok()
                && jpg_bytes.len() * 10 < png_bytes.len() * 6
            {
                return Ok((jpg_bytes, "image/jpeg"));
            }
        }

        Ok((png_bytes, "image/png"))
    }

    /// Computes the normalized non-white content bounding box in unrotated `[0, 1]` page space
    /// using a tiny (~220px) fast raster probe so academic/book margins can be cleanly trimmed.
    pub fn compute_page_content_box(&self, page_index: u32) -> Result<PdfContentBox, AppError> {
        guarded_ffi(
            RenderPriority::Normal,
            None,
            |a| {
                if self.doc.is_null() {
                    return Ok(PdfContentBox::full());
                }
                let page = unsafe { (a.load_page)(self.doc, page_index as c_int) };
                if page.is_null() {
                    return Err(AppError::invalid_uri(&format!("pdf page={page_index}")));
                }
                let form_active = !self.form_handle.is_null();
                if form_active {
                    if let Some(after_load) = a.form_on_after_load_page {
                        unsafe { after_load(page, self.form_handle) };
                    }
                }

                let w_pt = unsafe { (a.get_page_width_f)(page) }.max(1.0);
                let h_pt = unsafe { (a.get_page_height_f)(page) }.max(1.0);
                let probe_scale = (320.0 / w_pt.max(h_pt)).clamp(0.15, 0.6);
                let bmp_w = ((w_pt * probe_scale).round() as u32).clamp(32, 360);
                let bmp_h = ((h_pt * probe_scale).round() as u32).clamp(32, 360);

                let bmp = unsafe { (a.bitmap_create)(bmp_w as c_int, bmp_h as c_int, 1) };
                if bmp.is_null() {
                    return Ok(PdfContentBox::full());
                }
                let _bmp_guard = BitmapGuard::new(bmp, a.bitmap_destroy);

                unsafe {
                    (a.bitmap_fill_rect)(bmp, 0, 0, bmp_w as c_int, bmp_h as c_int, 0xFFFF_FFFF);
                    (a.render_page_bitmap)(
                        bmp,
                        page,
                        0,
                        0,
                        bmp_w as c_int,
                        bmp_h as c_int,
                        0,
                        FPDF_ANNOT,
                    );
                    if form_active {
                        if let Some(ffl_draw) = a.form_ffl_draw {
                            ffl_draw(
                                self.form_handle,
                                bmp,
                                page,
                                0,
                                0,
                                bmp_w as c_int,
                                bmp_h as c_int,
                                0,
                                FPDF_ANNOT,
                            );
                        }
                    }
                }

                let buf_ptr = unsafe { (a.bitmap_get_buffer)(bmp) }.cast::<u8>();
                let stride = unsafe { (a.bitmap_get_stride)(bmp) }.max(0) as usize;

                let mut min_x = bmp_w;
                let mut min_y = bmp_h;
                let mut max_x = 0u32;
                let mut max_y = 0u32;
                let mut found = false;

                if !buf_ptr.is_null() && stride >= (bmp_w as usize) * 4 {
                    for y in 0..bmp_h {
                        let row = unsafe {
                            std::slice::from_raw_parts(
                                buf_ptr.add((y as usize) * stride),
                                (bmp_w as usize) * 4,
                            )
                        };
                        for (x_idx, px) in row.as_chunks::<4>().0.iter().enumerate() {
                            // BGRA channels: detect faint gray lines/captions near edges too
                            if px[0] < 250 || px[1] < 250 || px[2] < 250 {
                                let x = x_idx as u32;
                                if x < min_x {
                                    min_x = x;
                                }
                                if x > max_x {
                                    max_x = x;
                                }
                                if y < min_y {
                                    min_y = y;
                                }
                                if y > max_y {
                                    max_y = y;
                                }
                                found = true;
                            }
                        }
                    }
                }

                if !found || max_x <= min_x || max_y <= min_y {
                    return Ok(PdfContentBox::full());
                }

                let pad = 0.035f32;
                let mut x0 = (min_x as f32 / bmp_w as f32 - pad).clamp(0.0, 0.9);
                let mut y0 = (min_y as f32 / bmp_h as f32 - pad).clamp(0.0, 0.9);
                let mut x1 = ((max_x + 1) as f32 / bmp_w as f32 + pad).clamp(0.1, 1.0);
                let mut y1 = ((max_y + 1) as f32 / bmp_h as f32 + pad).clamp(0.1, 1.0);

                // Avoid over-trimming sparse pages (e.g., cover/chapter title pages)
                if (x1 - x0) < 0.35 {
                    let cx = (x0 + x1) * 0.5;
                    x0 = (cx - 0.175).max(0.0);
                    x1 = (x0 + 0.35).min(1.0);
                }
                if (y1 - y0) < 0.35 {
                    let cy = (y0 + y1) * 0.5;
                    y0 = (cy - 0.175).max(0.0);
                    y1 = (y0 + 0.35).min(1.0);
                }

                Ok(PdfContentBox {
                    x: x0,
                    y: y0,
                    w: (x1 - x0).clamp(0.25, 1.0 - x0),
                    h: (y1 - y0).clamp(0.25, 1.0 - y0),
                })
            },
            &self.api,
        )
    }

    pub fn extract_page_text_spans(&self, page_index: u32) -> Result<Vec<PdfTextSpan>, AppError> {
        guarded_ffi(
            RenderPriority::Normal,
            None,
            |a| {
                if self.doc.is_null() {
                    return Ok(Vec::new());
                }
                let page = unsafe { (a.load_page)(self.doc, page_index as c_int) };
                if page.is_null() {
                    return Err(AppError::invalid_uri(&format!("pdf page={page_index}")));
                }
                let _page_guard = PageGuard::new(page, a.close_page);
                let w_pt = f64::from(unsafe { (a.get_page_width_f)(page) }.max(1.0));
                let h_pt = f64::from(unsafe { (a.get_page_height_f)(page) }.max(1.0));
                let angle_deg = page_intrinsic_rotation_deg(a, page);
                let text_page = unsafe { (a.text_load_page)(page) };
                if text_page.is_null() {
                    return Ok(Vec::new());
                }
                let _text_guard = TextPageGuard::new(text_page, a.text_close_page);

                let char_count = unsafe { (a.text_count_chars)(text_page) };
                let spans = if char_count > 0 {
                    if let (Some(get_unicode), Some(get_loose), Some(get_char_box)) = (
                        a.text_get_unicode,
                        a.text_get_loose_char_box,
                        a.text_get_char_box,
                    ) {
                        extract_text_spans_per_char(
                            a,
                            page,
                            text_page,
                            char_count,
                            w_pt,
                            h_pt,
                            angle_deg,
                            get_unicode,
                            get_loose,
                            get_char_box,
                            a.text_get_font_size,
                        )
                    } else {
                        extract_text_spans_by_rects(
                            a, page, text_page, char_count, w_pt, h_pt, angle_deg,
                        )
                    }
                } else {
                    Vec::new()
                };

                Ok(spans)
            },
            &self.api,
        )
    }

    pub fn search_document(
        &self,
        query: &str,
        case_sensitive: bool,
        doc_id: u64,
        request_id: u64,
        cancel: &CancelToken,
        sink: &dyn EventSink,
    ) -> Result<usize, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(0);
        }
        let mut query_u16: Vec<u16> = trimmed.encode_utf16().collect();
        query_u16.push(0);
        let flags: c_ulong = if case_sensitive { 1 } else { 0 };

        let page_count = guarded_ffi(
            RenderPriority::Low,
            Some(cancel),
            |a| Ok(unsafe { (a.get_page_count)(self.doc) }.max(0) as u32),
            &self.api,
        )?;

        let mut total_hits = 0usize;
        let mut batch: Vec<AnchorCoordinate> = Vec::with_capacity(32);

        for p_idx in 0..page_count {
            if cancel.is_cancelled() || total_hits >= 2000 {
                break;
            }
            // Acquire at Low priority per page so High-priority visible renders preempt immediately.
            let page_hits = match guarded_ffi(
                RenderPriority::Low,
                Some(cancel),
                |a| {
                    let mut found = Vec::new();
                    let page = unsafe { (a.load_page)(self.doc, p_idx as c_int) };
                    if page.is_null() {
                        return Ok(found);
                    }
                    let _page_guard = PageGuard::new(page, a.close_page);
                    let w_pt = f64::from(unsafe { (a.get_page_width_f)(page) }.max(1.0));
                    let h_pt = f64::from(unsafe { (a.get_page_height_f)(page) }.max(1.0));
                    let text_page = unsafe { (a.text_load_page)(page) };
                    if !text_page.is_null() {
                        let _text_guard = TextPageGuard::new(text_page, a.text_close_page);
                        let sch =
                            unsafe { (a.text_find_start)(text_page, query_u16.as_ptr(), flags, 0) };
                        if !sch.is_null() {
                            while unsafe { (a.text_find_next)(sch) } != 0 {
                                let start_idx = unsafe { (a.text_get_sch_result_index)(sch) };
                                let count = unsafe { (a.text_get_sch_count)(sch) };
                                if count > 0 {
                                    let rects = unsafe {
                                        (a.text_count_rects)(text_page, start_idx, count)
                                    };
                                    if rects > 0 {
                                        let (mut l, mut t, mut r, mut b) =
                                            (0.0f64, 0.0f64, 0.0f64, 0.0f64);
                                        if unsafe {
                                            (a.text_get_rect)(
                                                text_page, 0, &mut l, &mut t, &mut r, &mut b,
                                            )
                                        } != 0
                                        {
                                            let (x, y, raw_w, raw_h) = page_rect_to_normalized(
                                                a, page, w_pt, h_pt, l, b, r, t,
                                            );
                                            let w = raw_w.clamp(0.01, (1.0 - x).max(0.0));
                                            let h = raw_h.clamp(0.01, (1.0 - y).max(0.0));
                                            found.push(AnchorCoordinate::PdfPageRect {
                                                page_index: p_idx,
                                                x,
                                                y,
                                                w,
                                                h,
                                            });
                                        }
                                    }
                                }
                            }
                            unsafe { (a.text_find_close)(sch) };
                        }
                    }
                    Ok(found)
                },
                &self.api,
            ) {
                Ok(hits) => hits,
                Err(_) if cancel.is_cancelled() => break,
                Err(e) => return Err(e),
            };

            for hit in page_hits {
                total_hits += 1;
                batch.push(hit);
                if batch.len() >= 32 {
                    sink.emit(EngineEvent::SearchHitBatch {
                        request_id,
                        doc_id,
                        anchors: std::mem::take(&mut batch),
                    });
                }
                if total_hits >= 2000 {
                    break;
                }
            }
        }

        if !batch.is_empty() && !cancel.is_cancelled() {
            sink.emit(EngineEvent::SearchHitBatch {
                request_id,
                doc_id,
                anchors: batch,
            });
        }
        Ok(total_hits)
    }

    /// Rich document search supporting case-sensitivity, whole-word matching,
    /// multi-rectangle wrapped highlights, and context snippets.
    pub fn search_document_detailed(
        &self,
        query: &str,
        case_sensitive: bool,
        whole_word: bool,
        cancel: &CancelToken,
    ) -> Result<PdfSearchResponse, AppError> {
        self.search_document_detailed_streaming(query, case_sensitive, whole_word, cancel, None)
    }

    /// Rich document search that streams incremental batches & scan progress via `EventSink`
    /// while returning the full aggregated `PdfSearchResponse` on completion.
    pub fn search_document_detailed_streaming(
        &self,
        query: &str,
        case_sensitive: bool,
        whole_word: bool,
        cancel: &CancelToken,
        stream_ctx: Option<(u64, u64, &dyn EventSink)>,
    ) -> Result<PdfSearchResponse, AppError> {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(PdfSearchResponse {
                total_matches: 0,
                truncated: false,
                matches: Vec::new(),
                scanned_no_text: false,
            });
        }
        let mut query_u16: Vec<u16> = trimmed.encode_utf16().collect();
        query_u16.push(0);
        let mut flags: c_ulong = 0;
        if case_sensitive {
            flags |= FPDF_MATCHCASE;
        }
        if whole_word {
            flags |= FPDF_MATCHWHOLEWORD;
        }

        let page_count = guarded_ffi(
            RenderPriority::Low,
            Some(cancel),
            |a| Ok(unsafe { (a.get_page_count)(self.doc) }.max(0) as u32),
            &self.api,
        )?;

        const MAX_MATCHES: usize = 1000;
        let mut matches = Vec::new();
        let mut pending_batch: Vec<PdfSearchMatch> = Vec::new();
        let mut truncated = false;
        let mut scanned_pages: u32 = 0;
        let mut total_text_chars: usize = 0;

        for p_idx in 0..page_count {
            if cancel.is_cancelled() {
                break;
            }
            if matches.len() >= MAX_MATCHES {
                truncated = true;
                break;
            }

            let remaining_budget = MAX_MATCHES.saturating_sub(matches.len());
            let (page_matches, page_char_count, page_hit_budget) = match guarded_ffi(
                RenderPriority::Low,
                Some(cancel),
                |a| {
                    let mut found = Vec::new();
                    let mut char_count: usize = 0;
                    let mut hit_budget = false;
                    let page = unsafe { (a.load_page)(self.doc, p_idx as c_int) };
                    if page.is_null() {
                        return Ok((found, 0, false));
                    }
                    let _page_guard = PageGuard::new(page, a.close_page);
                    let w_pt = f64::from(unsafe { (a.get_page_width_f)(page) }.max(1.0));
                    let h_pt = f64::from(unsafe { (a.get_page_height_f)(page) }.max(1.0));
                    let text_page = unsafe { (a.text_load_page)(page) };
                    if !text_page.is_null() {
                        let _text_guard = TextPageGuard::new(text_page, a.text_close_page);
                        let total_chars = unsafe { (a.text_count_chars)(text_page) }.max(0);
                        char_count = total_chars as usize;
                        let sch =
                            unsafe { (a.text_find_start)(text_page, query_u16.as_ptr(), flags, 0) };
                        if !sch.is_null() {
                            while unsafe { (a.text_find_next)(sch) } != 0 {
                                if cancel.is_cancelled() {
                                    break;
                                }
                                if found.len() >= remaining_budget {
                                    hit_budget = true;
                                    break;
                                }
                                let start_idx = unsafe { (a.text_get_sch_result_index)(sch) };
                                let count = unsafe { (a.text_get_sch_count)(sch) };
                                if start_idx < 0 || count <= 0 {
                                    continue;
                                }
                                let rect_count =
                                    unsafe { (a.text_count_rects)(text_page, start_idx, count) }
                                        .clamp(0, 16);
                                let mut rects = Vec::with_capacity(rect_count as usize);
                                for r_idx in 0..rect_count {
                                    let (mut l, mut t, mut r, mut b) =
                                        (0.0f64, 0.0f64, 0.0f64, 0.0f64);
                                    if unsafe {
                                        (a.text_get_rect)(
                                            text_page, r_idx, &mut l, &mut t, &mut r, &mut b,
                                        )
                                    } != 0
                                    {
                                        let (x, y, raw_w, raw_h) = page_rect_to_normalized(
                                            a, page, w_pt, h_pt, l, b, r, t,
                                        );
                                        let w = raw_w.clamp(0.008, (1.0 - x).max(0.0));
                                        let h = raw_h.clamp(0.008, (1.0 - y).max(0.0));
                                        rects.push(PdfSearchMatchRect { x, y, w, h });
                                    }
                                }
                                if rects.is_empty() {
                                    continue;
                                }
                                let (snippet_before, snippet_match, snippet_after) =
                                    extract_match_snippet(
                                        a,
                                        text_page,
                                        start_idx,
                                        count,
                                        total_chars,
                                        trimmed,
                                    );
                                found.push(PdfSearchMatch {
                                    page_index: p_idx,
                                    rects,
                                    snippet_before,
                                    snippet_match,
                                    snippet_after,
                                });
                            }
                            unsafe { (a.text_find_close)(sch) };
                        }
                    }
                    Ok((found, char_count, hit_budget))
                },
                &self.api,
            ) {
                Ok(m) => m,
                Err(_) if cancel.is_cancelled() => break,
                Err(e) => return Err(e),
            };

            total_text_chars = total_text_chars.saturating_add(page_char_count);
            scanned_pages = p_idx + 1;
            if page_hit_budget {
                truncated = true;
            }
            for m in page_matches {
                if matches.len() >= MAX_MATCHES {
                    truncated = true;
                    break;
                }
                if stream_ctx.is_some() {
                    pending_batch.push(m.clone());
                }
                matches.push(m);
            }

            if let Some((doc_id, request_id, sink)) = stream_ctx {
                if !cancel.is_cancelled()
                    && (pending_batch.len() >= 12 || scanned_pages.is_multiple_of(16))
                {
                    let payload = serde_json::to_value(PdfSearchProgress {
                        scanned_pages,
                        total_pages: page_count,
                        matches: std::mem::take(&mut pending_batch),
                        truncated,
                        done: false,
                    })
                    .map_err(|e| AppError::internal(format!("serialize pdf progress: {e}")))?;
                    sink.emit(EngineEvent::viewer_event(
                        doc_id,
                        "pdf",
                        PdfSearchProgress::TOPIC,
                        Some(request_id),
                        payload,
                    ));
                }
            }
        }

        if let Some((doc_id, request_id, sink)) = stream_ctx {
            if !cancel.is_cancelled() {
                let payload = serde_json::to_value(PdfSearchProgress {
                    scanned_pages,
                    total_pages: page_count,
                    matches: std::mem::take(&mut pending_batch),
                    truncated,
                    done: true,
                })
                .map_err(|e| AppError::internal(format!("serialize pdf progress: {e}")))?;
                sink.emit(EngineEvent::viewer_event(
                    doc_id,
                    "pdf",
                    PdfSearchProgress::TOPIC,
                    Some(request_id),
                    payload,
                ));
            }
        }

        let total_matches = matches.len();
        let scanned_no_text = !cancel.is_cancelled()
            && !truncated
            && page_count > 0
            && scanned_pages == page_count
            && total_text_chars == 0
            && total_matches == 0;
        Ok(PdfSearchResponse {
            total_matches,
            truncated,
            matches,
            scanned_no_text,
        })
    }
}

fn read_attachment_name(api: &PdfiumApi, att: FpdfAttachment) -> Option<String> {
    let get_name = api.attachment_get_name?;
    let needed = unsafe { get_name(att, std::ptr::null_mut(), 0) };
    if needed <= 2 || needed > 4096 {
        return None;
    }
    let mut buf = vec![0u16; (needed as usize).div_ceil(2)];
    let written = unsafe { get_name(att, buf.as_mut_ptr(), (buf.len() * 2) as c_ulong) };
    if written <= 2 {
        return None;
    }
    let units = ((written as usize) / 2).min(buf.len());
    let slice = &buf[..units];
    let trimmed_len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    let text = String::from_utf16_lossy(&slice[..trimmed_len])
        .trim()
        .to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn read_attachment_string(api: &PdfiumApi, att: FpdfAttachment, key_nul: &[u8]) -> Option<String> {
    let get_str = api.attachment_get_string_value?;
    let needed = unsafe {
        get_str(
            att,
            key_nul.as_ptr().cast::<c_char>(),
            std::ptr::null_mut(),
            0,
        )
    };
    if needed <= 2 || needed > 4096 {
        return None;
    }
    let mut buf = vec![0u16; (needed as usize).div_ceil(2)];
    let written = unsafe {
        get_str(
            att,
            key_nul.as_ptr().cast::<c_char>(),
            buf.as_mut_ptr(),
            (buf.len() * 2) as c_ulong,
        )
    };
    if written <= 2 {
        return None;
    }
    let units = ((written as usize) / 2).min(buf.len());
    let slice = &buf[..units];
    let trimmed_len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    let text = String::from_utf16_lossy(&slice[..trimmed_len])
        .trim()
        .to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn is_windows_reserved_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    matches!(
        stem.to_ascii_uppercase().as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

pub(crate) fn sanitize_attachment_filename(raw: &str, index: u32) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or(raw).trim();
    let cleaned: String = base
        .chars()
        .map(|ch| {
            if matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch.is_control()
            {
                '_'
            } else {
                ch
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches(['.', ' ']);
    if trimmed.is_empty() {
        format!("attachment-{}.bin", index + 1)
    } else if is_windows_reserved_device_name(trimmed) {
        format!("_{trimmed}").chars().take(160).collect()
    } else {
        trimmed.chars().take(160).collect()
    }
}

fn read_page_label(api: &PdfiumApi, doc: FpdfDocument, page_index: u32) -> Option<String> {
    let get_label = api.get_page_label?;
    let needed = unsafe { get_label(doc, page_index as c_int, std::ptr::null_mut(), 0) };
    if needed <= 2 || needed > 512 {
        return None;
    }
    let mut buf = vec![0u16; (needed as usize).div_ceil(2)];
    let written = unsafe {
        get_label(
            doc,
            page_index as c_int,
            buf.as_mut_ptr().cast::<c_void>(),
            needed,
        )
    };
    if written <= 2 {
        return None;
    }
    let s = decode_utf16_cstr(&buf).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn read_meta_text(api: &PdfiumApi, doc: FpdfDocument, tag: &std::ffi::CStr) -> Option<String> {
    let get_meta = api.get_meta_text?;
    let needed = unsafe { get_meta(doc, tag.as_ptr(), std::ptr::null_mut(), 0) };
    if needed <= 2 || needed > 8192 {
        return None;
    }
    let mut buf = vec![0u16; (needed as usize).div_ceil(2)];
    let written = unsafe { get_meta(doc, tag.as_ptr(), buf.as_mut_ptr().cast::<c_void>(), needed) };
    if written <= 2 {
        return None;
    }
    let s = decode_utf16_cstr(&buf).trim().to_string();
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

fn is_safe_external_uri(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")
}

fn read_bounded_link_text(
    api: &PdfiumApi,
    text_page: FpdfTextPage,
    left: f64,
    top: f64,
    right: f64,
    bottom: f64,
    u16_buf: &mut Vec<u16>,
) -> String {
    let needed = unsafe {
        (api.text_get_bounded_text)(text_page, left, top, right, bottom, std::ptr::null_mut(), 0)
    };
    if needed <= 0 {
        return String::new();
    }
    let req_len = (needed as usize + 1).min(512);
    if u16_buf.len() < req_len {
        u16_buf.resize(req_len, 0);
    }
    let written = unsafe {
        (api.text_get_bounded_text)(
            text_page,
            left,
            top,
            right,
            bottom,
            u16_buf.as_mut_ptr(),
            req_len as c_int,
        )
    };
    if written <= 0 {
        return String::new();
    }
    let u_len = (written as usize).min(u16_buf.len());
    decode_utf16_cstr(&u16_buf[..u_len])
        .replace(['\r', '\n'], " ")
        .trim()
        .to_string()
}

/// Maps a PDF page-space rectangle `(left, bottom, right, top)` into normalized `[0.0, 1.0]`
/// top-down visual coordinates using `FPDF_PageToDevice` so intrinsic `/Rotate` and non-zero
/// `/CropBox` origins match the rendered bitmap identically.
#[allow(clippy::too_many_arguments)]
fn page_rect_to_normalized(
    api: &PdfiumApi,
    page: FpdfPage,
    w_pt: f64,
    h_pt: f64,
    left: f64,
    bottom: f64,
    right: f64,
    top: f64,
) -> (f32, f32, f32, f32) {
    if let Some(p2d) = api.page_to_device {
        let dev_w = (w_pt * 100.0).round().clamp(100.0, 10_000_000.0) as c_int;
        let dev_h = (h_pt * 100.0).round().clamp(100.0, 10_000_000.0) as c_int;
        let corners = [(left, bottom), (left, top), (right, bottom), (right, top)];
        let mut min_x = f64::INFINITY;
        let mut max_x = f64::NEG_INFINITY;
        let mut min_y = f64::INFINITY;
        let mut max_y = f64::NEG_INFINITY;
        let mut mapped = 0usize;
        for (px, py) in corners {
            let (mut dx, mut dy) = (0 as c_int, 0 as c_int);
            if unsafe { p2d(page, 0, 0, dev_w, dev_h, 0, px, py, &mut dx, &mut dy) } != 0 {
                let nx = f64::from(dx) / f64::from(dev_w);
                let ny = f64::from(dy) / f64::from(dev_h);
                min_x = min_x.min(nx);
                max_x = max_x.max(nx);
                min_y = min_y.min(ny);
                max_y = max_y.max(ny);
                mapped += 1;
            }
        }
        if mapped == 4 && min_x.is_finite() && min_y.is_finite() {
            let x0 = min_x.clamp(0.0, 1.0);
            let x1 = max_x.clamp(0.0, 1.0);
            let y0 = min_y.clamp(0.0, 1.0);
            let y1 = max_y.clamp(0.0, 1.0);
            let x = x0 as f32;
            let y = y0 as f32;
            let w = ((x1 - x0) as f32).clamp(0.0, 1.0 - x);
            let h = ((y1 - y0) as f32).clamp(0.0, 1.0 - y);
            return (x, y, w, h);
        }
    }

    let x = ((left / w_pt) as f32).clamp(0.0, 1.0);
    let w = (((right - left) / w_pt) as f32).clamp(0.0, 1.0 - x);
    let y = (((h_pt - top) / h_pt) as f32).clamp(0.0, 1.0);
    let h = (((top - bottom) / h_pt) as f32).clamp(0.0, 1.0 - y);
    (x, y, w, h)
}

struct DestPageCache<'a> {
    page_heights: &'a [f32],
    loaded: Vec<(u32, FpdfPage)>,
    verified_standard: usize,
    saw_nonstandard: bool,
}

impl<'a> DestPageCache<'a> {
    const MAX_CACHED_PAGES: usize = 16;
    const STANDARD_VERIFY_BUDGET: usize = 64;

    fn new(page_heights: &'a [f32]) -> Self {
        Self {
            page_heights,
            loaded: Vec::with_capacity(Self::MAX_CACHED_PAGES),
            verified_standard: 0,
            saw_nonstandard: false,
        }
    }

    fn can_use_fast_path(&self, page_index: u32) -> bool {
        !self.saw_nonstandard
            && self.verified_standard >= Self::STANDARD_VERIFY_BUDGET
            && (page_index as usize) < self.page_heights.len()
    }

    fn fast_height(&self, page_index: u32) -> Option<f32> {
        self.page_heights
            .get(page_index as usize)
            .copied()
            .filter(|&h| h > 1.0)
    }

    fn get_or_load(&mut self, api: &PdfiumApi, doc: FpdfDocument, page_index: u32) -> FpdfPage {
        if let Some(pos) = self.loaded.iter().position(|(idx, _)| *idx == page_index) {
            let entry = self.loaded.remove(pos);
            let ptr = entry.1;
            self.loaded.push(entry);
            return ptr;
        }
        let loaded = unsafe { (api.load_page)(doc, page_index as c_int) };
        if !loaded.is_null() {
            if self.loaded.len() >= Self::MAX_CACHED_PAGES {
                let (_, oldest) = self.loaded.remove(0);
                if !oldest.is_null() {
                    unsafe { (api.close_page)(oldest) };
                }
            }
            self.loaded.push((page_index, loaded));
        }
        loaded
    }

    fn close_all(&mut self, api: &PdfiumApi) {
        for (_, page) in self.loaded.drain(..) {
            if !page.is_null() {
                unsafe { (api.close_page)(page) };
            }
        }
    }
}

fn bgra_to_rgb(bgra: &[u8]) -> Vec<u8> {
    // PDF-06 measurement (synthetic 893x1263 page, release): per-pixel
    // `extend_from_slice` cost ~13.6 ms, more than the PNG Fast encode
    // itself; writing into a pre-sized buffer via exact chunks costs
    // ~1.9 ms for identical output.
    let pixels = bgra.len() / 4;
    let mut rgb = vec![0u8; pixels * 3];
    for (dst, px) in rgb
        .as_chunks_mut::<3>()
        .0
        .iter_mut()
        .zip(bgra[..pixels * 4].as_chunks::<4>().0)
    {
        dst[0] = px[2];
        dst[1] = px[1];
        dst[2] = px[0];
    }
    rgb
}

/// Samples up to 24 scanlines to detect photographic/scanned pages before running PNG deflate.
fn is_likely_high_entropy_photo(rgb: &[u8], width: u32, height: u32) -> bool {
    let w = width as usize;
    let h = height as usize;
    if w < 64 || h < 64 || w.saturating_mul(h) < ADAPTIVE_JPEG_MIN_PIXELS || rgb.len() < w * h * 3 {
        return false;
    }
    let row_stride = w * 3;
    let row_step = (h / 24).max(1);
    let col_step = (w / 96).max(1);
    let mut total_samples = 0usize;
    let mut non_white = 0usize;
    let mut total_transitions = 0usize;
    let mut varied_transitions = 0usize;

    for y in (0..h).step_by(row_step) {
        let row = &rgb[y * row_stride..(y + 1) * row_stride];
        let mut prev_px: Option<[u8; 3]> = None;
        for x in (0..w).step_by(col_step) {
            let off = x * 3;
            let px = [row[off], row[off + 1], row[off + 2]];
            total_samples += 1;
            if px[0] < 245 || px[1] < 245 || px[2] < 245 {
                non_white += 1;
            }
            if let Some(prev) = prev_px {
                total_transitions += 1;
                let diff = px[0].abs_diff(prev[0]) as u16
                    + px[1].abs_diff(prev[1]) as u16
                    + px[2].abs_diff(prev[2]) as u16;
                if diff >= 2 {
                    varied_transitions += 1;
                }
            }
            prev_px = Some(px);
        }
    }

    total_samples > 0
        && total_transitions > 0
        && non_white * 100 >= total_samples * 45
        && varied_transitions * 100 >= total_transitions * 35
}

fn trim_unpaired_surrogates(units: &[u16]) -> &[u16] {
    let mut start = 0usize;
    let mut end = units.len();
    if start < end && (0xDC00..=0xDFFF).contains(&units[start]) {
        start += 1;
    }
    if end > start && (0xD800..=0xDBFF).contains(&units[end - 1]) {
        end -= 1;
    }
    &units[start..end]
}

fn read_dest_target_y(
    api: &PdfiumApi,
    doc: FpdfDocument,
    dest: FpdfDest,
    page_index: u32,
    page_cache: Option<&mut DestPageCache<'_>>,
) -> Option<f32> {
    let get_loc = api.dest_get_location_in_page?;
    if dest.is_null() {
        return None;
    }
    let (mut has_x, mut has_y, mut has_zoom) = (0 as c_int, 0 as c_int, 0 as c_int);
    let (mut x, mut y, mut zoom) = (0.0f32, 0.0f32, 0.0f32);
    let ok = unsafe {
        get_loc(
            dest,
            &mut has_x,
            &mut has_y,
            &mut has_zoom,
            &mut x,
            &mut y,
            &mut zoom,
        )
    };
    if ok == 0 || has_y == 0 || !y.is_finite() {
        return None;
    }

    let mut cache_opt = page_cache;
    if let Some(cache) = cache_opt.as_deref() {
        if cache.can_use_fast_path(page_index) {
            if let Some(h) = cache.fast_height(page_index) {
                if y < -2.0 || y > h + 2.0 {
                    return None;
                }
                return Some(((h - y) / h).clamp(0.0, 1.0));
            }
        }
    }

    if let Some(p2d) = api.page_to_device {
        let mut owned_page: FpdfPage = std::ptr::null_mut();
        let page = if let Some(cache) = cache_opt.as_deref_mut() {
            cache.get_or_load(api, doc, page_index)
        } else {
            owned_page = unsafe { (api.load_page)(doc, page_index as c_int) };
            owned_page
        };

        if !page.is_null() {
            let w_pt = f64::from(unsafe { (api.get_page_width_f)(page) }.max(1.0));
            let h_pt = f64::from(unsafe { (api.get_page_height_f)(page) }.max(1.0));
            let dev_w = (w_pt * 100.0).round().clamp(100.0, 10_000_000.0) as c_int;
            let dev_h = (h_pt * 100.0).round().clamp(100.0, 10_000_000.0) as c_int;
            let px = if has_x != 0 && x.is_finite() {
                f64::from(x)
            } else {
                0.0
            };
            let py = f64::from(y);
            let (mut dx, mut dy) = (0 as c_int, 0 as c_int);
            let mapped = unsafe { p2d(page, 0, 0, dev_w, dev_h, 0, px, py, &mut dx, &mut dy) };
            if !owned_page.is_null() {
                unsafe { (api.close_page)(owned_page) };
            }
            if mapped != 0 {
                let norm_y = f64::from(dy) / f64::from(dev_h);
                if (-0.05..=1.05).contains(&norm_y) {
                    let clamped = (norm_y as f32).clamp(0.0, 1.0);
                    if let Some(cache) = cache_opt {
                        if let Some(h_fast) = cache.fast_height(page_index) {
                            let approx = ((h_fast - y) / h_fast).clamp(0.0, 1.0);
                            if (clamped - approx).abs() > 0.01 {
                                cache.saw_nonstandard = true;
                            } else {
                                cache.verified_standard += 1;
                            }
                        }
                    }
                    return Some(clamped);
                }
                return None;
            }
        }
    }

    let mut sz = FsSizeF::default();
    let got_sz = unsafe {
        (api.get_page_size_by_index_f)(doc, page_index as c_int, &mut sz as *mut FsSizeF)
    };
    if got_sz == 0 || sz.height <= 1.0 {
        return None;
    }
    if y < -2.0 || y > sz.height + 2.0 {
        return None;
    }
    let norm_y = ((sz.height - y) / sz.height).clamp(0.0, 1.0);
    Some(norm_y)
}

fn resolve_link_target(
    api: &PdfiumApi,
    doc: FpdfDocument,
    link: FpdfLink,
    mut dest_cache: Option<&mut DestPageCache<'_>>,
) -> Option<PdfLinkTarget> {
    if let Some(get_dest) = api.link_get_dest {
        let dest = unsafe { get_dest(doc, link) };
        if !dest.is_null() {
            let idx = unsafe { (api.dest_get_dest_page_index)(doc, dest) };
            if idx >= 0 {
                let page_index = idx as u32;
                let target_y =
                    read_dest_target_y(api, doc, dest, page_index, dest_cache.as_deref_mut());
                return Some(PdfLinkTarget::InternalPage {
                    page_index,
                    target_y,
                });
            }
        }
    }

    let get_action = api.link_get_action?;
    let action = unsafe { get_action(link) };
    if action.is_null() {
        return None;
    }

    let action_type = api.action_get_type.map_or(0, |f| unsafe { f(action) });
    if action_type == PDFACTION_GOTO {
        if let Some(action_dest) = api.action_get_dest {
            let dest = unsafe { action_dest(doc, action) };
            if !dest.is_null() {
                let idx = unsafe { (api.dest_get_dest_page_index)(doc, dest) };
                if idx >= 0 {
                    let page_index = idx as u32;
                    let target_y = read_dest_target_y(api, doc, dest, page_index, dest_cache);
                    return Some(PdfLinkTarget::InternalPage {
                        page_index,
                        target_y,
                    });
                }
            }
        }
    } else if action_type == PDFACTION_URI {
        if let Some(get_uri) = api.action_get_uri_path {
            let needed = unsafe { get_uri(doc, action, std::ptr::null_mut(), 0) };
            if needed > 1 && needed <= 4096 {
                let mut bytes = vec![0u8; needed as usize];
                let written =
                    unsafe { get_uri(doc, action, bytes.as_mut_ptr().cast::<c_void>(), needed) };
                if written > 1 {
                    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
                    let uri = String::from_utf8_lossy(&bytes[..end]).trim().to_string();
                    if is_safe_external_uri(&uri) {
                        return Some(PdfLinkTarget::ExternalUri { uri });
                    }
                }
            }
        }
    }

    None
}

fn read_text_range(api: &PdfiumApi, text_page: FpdfTextPage, start: c_int, count: c_int) -> String {
    if count <= 0 {
        return String::new();
    }
    let Some(get_text) = api.text_get_text else {
        return String::new();
    };
    let safe_count = count.min(256);
    let mut buf = vec![0u16; (safe_count as usize) + 2];
    let written = unsafe { get_text(text_page, start, safe_count, buf.as_mut_ptr()) };
    if written <= 0 {
        return String::new();
    }
    let raw_slice = &buf[..(written as usize).min(buf.len())];
    let nul_end = raw_slice
        .iter()
        .position(|&c| c == 0)
        .unwrap_or(raw_slice.len());
    let safe_units = trim_unpaired_surrogates(&raw_slice[..nul_end]);
    String::from_utf16_lossy(safe_units)
}

fn normalize_snippet_ws(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut prev_ws = false;
    for ch in raw.chars() {
        if ch.is_whitespace() || ch.is_control() {
            if !prev_ws {
                out.push(' ');
                prev_ws = true;
            }
        } else {
            out.push(ch);
            prev_ws = false;
        }
    }
    out
}

fn extract_match_snippet(
    api: &PdfiumApi,
    text_page: FpdfTextPage,
    start_idx: c_int,
    count: c_int,
    total_chars: c_int,
    fallback_query: &str,
) -> (String, String, String) {
    let win_start = (start_idx - 36).max(0);
    let match_end = (start_idx + count).min(total_chars);
    let win_end = (match_end + 48).min(total_chars);

    let before_raw = read_text_range(api, text_page, win_start, start_idx - win_start);
    let match_raw = read_text_range(api, text_page, start_idx, match_end - start_idx);
    let after_raw = read_text_range(api, text_page, match_end, win_end - match_end);

    let mut before = normalize_snippet_ws(&before_raw);
    let before_trimmed = before.trim_start();
    if before_trimmed.len() != before.len() {
        before = before_trimmed.to_string();
    }
    if win_start > 0 && !before.is_empty() {
        before = format!("…{before}");
    }

    let matched = {
        let m = normalize_snippet_ws(&match_raw).trim().to_string();
        if m.is_empty() {
            fallback_query.to_string()
        } else {
            m
        }
    };

    let mut after = normalize_snippet_ws(&after_raw);
    let after_trimmed = after.trim_end();
    if after_trimmed.len() != after.len() {
        after = after_trimmed.to_string();
    }
    if win_end < total_chars && !after.is_empty() {
        after.push('…');
    }

    (before, matched, after)
}

fn resolve_bookmark_dest(api: &PdfiumApi, doc: FpdfDocument, bookmark: FpdfBookmark) -> FpdfDest {
    let direct = unsafe { (api.bookmark_get_dest)(doc, bookmark) };
    if !direct.is_null() {
        return direct;
    }
    if let (Some(get_action), Some(action_get_dest)) =
        (api.bookmark_get_action, api.action_get_dest)
    {
        let action = unsafe { get_action(bookmark) };
        if !action.is_null() {
            return unsafe { action_get_dest(doc, action) };
        }
    }
    std::ptr::null_mut()
}

fn walk_bookmarks(
    api: &PdfiumApi,
    doc: FpdfDocument,
    parent: FpdfBookmark,
    level: u16,
    out: &mut Vec<PdfOutlineItem>,
    dest_cache: &mut DestPageCache<'_>,
) {
    if level > 8 || out.len() >= 2000 {
        return;
    }
    let mut cur = unsafe { (api.bookmark_get_first_child)(doc, parent) };
    while !cur.is_null() {
        if out.len() >= 2000 {
            break;
        }
        let title_bytes = unsafe { (api.bookmark_get_title)(cur, std::ptr::null_mut(), 0) };
        let mut title = String::new();
        if title_bytes >= 2 {
            let mut buf = vec![0u16; (title_bytes as usize).div_ceil(2)];
            let _ = unsafe {
                (api.bookmark_get_title)(cur, buf.as_mut_ptr().cast::<c_void>(), title_bytes)
            };
            title = decode_utf16_cstr(&buf);
        }
        let dest = resolve_bookmark_dest(api, doc, cur);
        let (page_index, target_y) = if dest.is_null() {
            (None, None)
        } else {
            let pi_raw = unsafe { (api.dest_get_dest_page_index)(doc, dest) };
            if pi_raw < 0 {
                (None, None)
            } else {
                let pi = pi_raw as u32;
                let ty = read_dest_target_y(api, doc, dest, pi, Some(dest_cache));
                (Some(pi), ty)
            }
        };
        if !title.is_empty() {
            out.push(PdfOutlineItem {
                title,
                level,
                page_index,
                target_y,
            });
        }
        walk_bookmarks(api, doc, cur, level + 1, out, dest_cache);
        cur = unsafe { (api.bookmark_get_next_sibling)(doc, cur) };
    }
}

fn decode_utf16_cstr(slice: &[u16]) -> String {
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    String::from_utf16_lossy(&slice[..end])
}

fn push_unicode_code(units: &mut Vec<u16>, code: u32) {
    if code <= 0xFFFF {
        units.push(code as u16);
    } else if let Some(ch) = char::from_u32(code) {
        let mut buf = [0u16; 2];
        units.extend_from_slice(ch.encode_utf16(&mut buf));
    }
}

fn read_annot_string(
    get_str: unsafe extern "C" fn(FpdfAnnotation, *const c_char, *mut c_void, c_ulong) -> c_ulong,
    annot: FpdfAnnotation,
    key: &std::ffi::CStr,
) -> Option<String> {
    let bytes = unsafe { get_str(annot, key.as_ptr(), std::ptr::null_mut(), 0) };
    if bytes <= 2 || bytes > 65_536 {
        return None;
    }
    let mut buf = vec![0u16; (bytes as usize).div_ceil(2)];
    let written = unsafe {
        get_str(
            annot,
            key.as_ptr(),
            buf.as_mut_ptr().cast::<c_void>(),
            bytes,
        )
    };
    if written <= 2 {
        return None;
    }
    let text = decode_utf16_cstr(&buf).trim().to_string();
    if text.is_empty() {
        None
    } else {
        Some(text)
    }
}

fn page_intrinsic_rotation_deg(api: &PdfiumApi, page: FpdfPage) -> u16 {
    let Some(get_rot) = api.page_get_rotation else {
        return 0;
    };
    match unsafe { get_rot(page) } {
        1 => 90,
        2 => 180,
        3 => 270,
        _ => 0,
    }
}

#[allow(clippy::too_many_arguments)]
fn extract_text_spans_per_char(
    api: &PdfiumApi,
    page: FpdfPage,
    text_page: FpdfTextPage,
    char_count: c_int,
    w_pt: f64,
    h_pt: f64,
    angle_deg: u16,
    get_unicode: unsafe extern "C" fn(FpdfTextPage, c_int) -> u32,
    get_loose_box: unsafe extern "C" fn(FpdfTextPage, c_int, *mut FsRectF) -> c_int,
    get_char_box: unsafe extern "C" fn(
        FpdfTextPage,
        c_int,
        *mut f64,
        *mut f64,
        *mut f64,
        *mut f64,
    ) -> c_int,
    get_font_size: Option<unsafe extern "C" fn(FpdfTextPage, c_int) -> f64>,
) -> Vec<PdfTextSpan> {
    struct SpanAcc {
        units: Vec<u16>,
        left: f64,
        right: f64,
        non_space_right: f64,
        loose_top: f64,
        loose_bottom: f64,
        tight_top: f64,
        tight_bottom: f64,
        has_tight: bool,
        max_font_size: f64,
    }

    let mut spans = Vec::new();
    let mut cur: Option<SpanAcc> = None;

    let flush = |cur: &mut Option<SpanAcc>, spans: &mut Vec<PdfTextSpan>| {
        let Some(acc) = cur.take() else {
            return;
        };
        let text = String::from_utf16_lossy(&acc.units);
        let trimmed_end = text.trim_end_matches([' ', '\t']);
        if trimmed_end.trim().is_empty() {
            return;
        }
        let final_text = trimmed_end.to_string();

        // Compute crisp vertical span bounds: use tight glyph union + generous padding clamped to
        // PDFium's loose font ascent/descent box so adjacent lines bridge cleanly for drag
        // selection without bleeding into unrelated lines.
        let (bot_pt, top_pt) = if acc.has_tight && acc.tight_top > acc.tight_bottom {
            let tight_h = acc.tight_top - acc.tight_bottom;
            let fs = acc.max_font_size.max(6.0);
            if tight_h >= fs * 0.82 {
                let pad = fs * 0.22;
                (
                    (acc.tight_bottom - pad).max(acc.loose_bottom),
                    (acc.tight_top + pad).min(acc.loose_top),
                )
            } else {
                let mid = (acc.tight_top + acc.tight_bottom) * 0.5;
                let half = (fs * 0.62).max(tight_h * 0.65);
                (
                    (mid - half).max(acc.loose_bottom),
                    (mid + half).min(acc.loose_top),
                )
            }
        } else {
            (acc.loose_bottom, acc.loose_top)
        };

        let effective_right = acc.non_space_right.max(acc.left);
        let (x, y, w, h) = page_rect_to_normalized(
            api,
            page,
            w_pt,
            h_pt,
            acc.left,
            bot_pt,
            effective_right,
            top_pt,
        );
        if w > 0.0 && h > 0.0 {
            spans.push(PdfTextSpan {
                text: final_text,
                x,
                y,
                w,
                h,
                angle_deg,
            });
        }
    };

    let limit = char_count.min(40_000);
    for idx in 0..limit {
        let code = unsafe { get_unicode(text_page, idx) };
        if code == 0 || code == 0x0A || code == 0x0D {
            flush(&mut cur, &mut spans);
            continue;
        }
        let is_space = code == u32::from(b' ') || code == u32::from(b'\t') || code == 0x00A0;

        let mut loose = FsRectF::default();
        let has_loose = unsafe { get_loose_box(text_page, idx, &mut loose) } != 0
            && loose.right > loose.left
            && loose.top > loose.bottom;

        let (mut dl, mut dr, mut db, mut dt) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
        let has_tight_char =
            unsafe { get_char_box(text_page, idx, &mut dl, &mut dr, &mut db, &mut dt) } != 0
                && dr > dl
                && dt > db;

        let (l, r, b, t) = if has_loose {
            (
                f64::from(loose.left),
                f64::from(loose.right),
                f64::from(loose.bottom),
                f64::from(loose.top),
            )
        } else if has_tight_char {
            (dl, dr, db, dt)
        } else {
            if is_space {
                if let Some(acc) = cur.as_mut() {
                    if acc.units.last().copied() != Some(b' ' as u16) {
                        acc.units.push(b' ' as u16);
                    }
                }
            }
            continue;
        };

        let fs = get_font_size
            .map(|f| unsafe { f(text_page, idx) })
            .filter(|v| v.is_finite() && *v > 1.0 && *v < 500.0)
            .unwrap_or_else(|| (t - b).max(6.0));

        let ch_h = (t - b).max(1.0);
        let ch_mid = (t + b) * 0.5;

        if let Some(acc) = cur.as_mut() {
            let sp_h = (acc.loose_top - acc.loose_bottom).max(1.0);
            let sp_mid = (acc.loose_top + acc.loose_bottom) * 0.5;
            let ref_h = sp_h.max(ch_h);
            let same_line = (ch_mid - sp_mid).abs() <= ref_h * 0.65;
            let gap = l - acc.right;
            let same_run = same_line && gap >= -ref_h * 0.5 && gap <= ref_h * 1.8;

            if same_run {
                if gap > ref_h * 0.22 && !is_space && acc.units.last().copied() != Some(b' ' as u16)
                {
                    acc.units.push(b' ' as u16);
                }
                if is_space {
                    acc.units.push(b' ' as u16);
                } else {
                    push_unicode_code(&mut acc.units, code);
                }
                acc.left = acc.left.min(l);
                acc.right = acc.right.max(r);
                if !is_space {
                    acc.non_space_right = acc.non_space_right.max(r);
                }
                acc.loose_top = acc.loose_top.max(t);
                acc.loose_bottom = acc.loose_bottom.min(b);
                if has_tight_char && !is_space {
                    if acc.has_tight {
                        acc.tight_top = acc.tight_top.max(dt);
                        acc.tight_bottom = acc.tight_bottom.min(db);
                    } else {
                        acc.tight_top = dt;
                        acc.tight_bottom = db;
                        acc.has_tight = true;
                    }
                }
                if !is_space {
                    acc.max_font_size = acc.max_font_size.max(fs);
                }
                continue;
            }
        }

        flush(&mut cur, &mut spans);
        if !is_space {
            let mut units = Vec::with_capacity(2);
            push_unicode_code(&mut units, code);
            cur = Some(SpanAcc {
                units,
                left: l,
                right: r,
                non_space_right: r,
                loose_top: t,
                loose_bottom: b,
                tight_top: if has_tight_char { dt } else { t },
                tight_bottom: if has_tight_char { db } else { b },
                has_tight: has_tight_char,
                max_font_size: fs,
            });
        }
    }

    flush(&mut cur, &mut spans);
    spans
}

fn extract_text_spans_by_rects(
    a: &PdfiumApi,
    page: FpdfPage,
    text_page: FpdfTextPage,
    char_count: c_int,
    w_pt: f64,
    h_pt: f64,
    angle_deg: u16,
) -> Vec<PdfTextSpan> {
    let mut spans = Vec::new();
    let rect_count = unsafe { (a.text_count_rects)(text_page, 0, char_count) };
    let mut u16_buf: Vec<u16> = vec![0; 512];
    for r_idx in 0..rect_count.min(8000) {
        let (mut l, mut t, mut r, mut b) = (0.0f64, 0.0f64, 0.0f64, 0.0f64);
        let ok = unsafe { (a.text_get_rect)(text_page, r_idx, &mut l, &mut t, &mut r, &mut b) };
        if ok == 0 {
            continue;
        }
        let needed =
            unsafe { (a.text_get_bounded_text)(text_page, l, t, r, b, std::ptr::null_mut(), 0) };
        if needed <= 0 {
            continue;
        }
        let req_len = (needed as usize + 1).min(4096);
        if u16_buf.len() < req_len {
            u16_buf.resize(req_len, 0);
        }
        let written = unsafe {
            (a.text_get_bounded_text)(
                text_page,
                l,
                t,
                r,
                b,
                u16_buf.as_mut_ptr(),
                req_len as c_int,
            )
        };
        if written <= 0 {
            continue;
        }
        let u_len = (written as usize).min(u16_buf.len());
        let text = decode_utf16_cstr(&u16_buf[..u_len]);
        if text.trim().is_empty() {
            continue;
        }
        let (x, y, w, h) = page_rect_to_normalized(a, page, w_pt, h_pt, l, b, r, t);
        if w > 0.0 && h > 0.0 {
            spans.push(PdfTextSpan {
                text,
                x,
                y,
                w,
                h,
                angle_deg,
            });
        }
    }
    spans
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct CountingReader {
        data: Vec<u8>,
        pos: u64,
        reads: Arc<AtomicUsize>,
    }

    impl Read for CountingReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            self.reads.fetch_add(1, Ordering::Relaxed);
            let start = (self.pos as usize).min(self.data.len());
            let n = buf.len().min(self.data.len() - start);
            buf[..n].copy_from_slice(&self.data[start..start + n]);
            self.pos += n as u64;
            Ok(n)
        }
    }

    impl std::io::Seek for CountingReader {
        fn seek(&mut self, pos: SeekFrom) -> std::io::Result<u64> {
            let next = match pos {
                SeekFrom::Start(p) => p as i64,
                SeekFrom::End(d) => self.data.len() as i64 + d,
                SeekFrom::Current(d) => self.pos as i64 + d,
            };
            self.pos = next.max(0) as u64;
            Ok(self.pos)
        }
    }

    #[test]
    fn custom_stream_lru_caches_multiple_distant_blocks() {
        let total = STREAM_CACHE_BYTES * 12;
        let mut data = vec![0u8; total];
        for (i, b) in data.iter_mut().enumerate() {
            *b = (i % 251) as u8;
        }
        let reads = Arc::new(AtomicUsize::new(0));
        let mut state = CustomStreamState::new(
            Box::new(CountingReader {
                data: data.clone(),
                pos: 0,
                reads: Arc::clone(&reads),
            }),
            total as u64,
        );

        let mut buf0 = [0u8; 256];
        let mut buf10 = [0u8; 256];
        // Alternate reading block 0 and block 10 repeatedly: only 2 underlying reads should occur.
        for _ in 0..5 {
            assert!(state.read_at(128, &mut buf0));
            assert_eq!(&buf0[..], &data[128..128 + 256]);
            let off10 = STREAM_CACHE_BYTES * 10 + 64;
            assert!(state.read_at(off10 as u64, &mut buf10));
            assert_eq!(&buf10[..], &data[off10..off10 + 256]);
        }
        assert_eq!(reads.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn high_entropy_probe_distinguishes_text_from_photos() {
        let w = 800u32;
        let h = 800u32;
        let mut white_page = vec![255u8; (w * h * 3) as usize];
        // Simulate crisp dark text stripes covering ~5% of the page.
        for y in 40..80 {
            for x in 40..600 {
                let off = ((y * w + x) * 3) as usize;
                white_page[off..off + 3].copy_from_slice(&[20, 20, 20]);
            }
        }
        assert!(!is_likely_high_entropy_photo(&white_page, w, h));

        // Simulate continuous-tone photographic gradient + subtle grain.
        let mut photo = Vec::with_capacity((w * h * 3) as usize);
        let mut rng: u32 = 0x1234_5678;
        for y in 0..h {
            for x in 0..w {
                rng = rng.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
                let g = ((rng >> 25) & 7) as u8;
                photo.push(((x * 180 / w) as u8).saturating_add(g));
                photo.push(((y * 180 / h) as u8).saturating_add(g));
                photo.push((((x + y) * 90 / (w + h)) as u8).saturating_add(g));
            }
        }
        assert!(is_likely_high_entropy_photo(&photo, w, h));
    }

    #[test]
    fn bgra_to_rgb_swaps_channels_and_drops_alpha_and_tail() {
        // Two pixels (B,G,R,A) plus a trailing partial pixel.
        let bgra = [10, 20, 30, 255, 40, 50, 60, 128, 99, 98];
        assert_eq!(bgra_to_rgb(&bgra), vec![30, 20, 10, 60, 50, 40]);
        assert!(bgra_to_rgb(&[]).is_empty());
    }

    #[test]
    fn trims_unpaired_utf16_surrogates_at_snippet_boundaries() {
        // High surrogate 0xD83D + Low surrogate 0xDE00 ('😀'), flanked by ASCII.
        let units: [u16; 4] = [0x0041, 0xD83D, 0xDE00, 0x0042];
        // Window ending right after high surrogate drops the dangling 0xD83D.
        assert_eq!(trim_unpaired_surrogates(&units[..2]), &[0x0041]);
        // Window starting right on low surrogate drops the dangling 0xDE00.
        assert_eq!(trim_unpaired_surrogates(&units[2..]), &[0x0042]);
        // Intact surrogate pair stays untouched.
        assert_eq!(trim_unpaired_surrogates(&units), &units);
    }

    #[test]
    fn prefixes_windows_reserved_device_names_in_attachments() {
        assert_eq!(sanitize_attachment_filename("CON", 0), "_CON");
        assert_eq!(sanitize_attachment_filename("con.txt", 0), "_con.txt");
        assert_eq!(sanitize_attachment_filename("NUL.pdf", 0), "_NUL.pdf");
        assert_eq!(sanitize_attachment_filename("com1.csv", 0), "_com1.csv");
        assert_eq!(sanitize_attachment_filename("LPT9", 0), "_LPT9");
        assert_eq!(
            sanitize_attachment_filename("../../evil\\aux.pdf", 0),
            "_aux.pdf"
        );
        assert_eq!(
            sanitize_attachment_filename("console.txt", 0),
            "console.txt"
        );
    }
}
