use omniview_core::{
    AnchorCoordinate, AppError, CollationKind, EngineEvent, EventSink, FallbackCollator,
    FormFactor, PlatformHost, PlatformKind, PluginPolicy, ResourceUri, TextCollator, VfsProvider,
};
use omniview_engine::{DocOpenResponse, OmniViewEngine};
use omniview_plugin_host::{PluginManager, PDFIUM_PLUGIN_ID};
use omniview_vfs::uri_from_local_path;
use omniview_viewer_epub::{
    EpubBookInfo, EpubChapterContent, EpubChapterMeta, EpubResolvedLocation,
};
use omniview_viewer_image::{
    ImageAssetKind, ImageDocumentInfo, ImageSiblingItem, ImageSiblingSort, ImageSiblingWindow,
    ImageSiblingWindowArgs, ImageSiblingWindowKey,
};
use omniview_viewer_office::{OfficeDocumentInfo, PptxSlideContent, SheetRangeResponse};
use omniview_viewer_pdf::{
    PdfContentBox, PdfDocumentInfo, PdfPageLink, PdfRenderRequest, PdfSearchResponse, PdfTextSpan,
    RenderPriority,
};
use omniview_viewer_text::{TextDocumentInfo, TextViewportResponse};
use omniview_wiring::create_desktop_engine;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};
use uuid::Uuid;

fn new_engine(
    host: Arc<dyn PlatformHost>,
    sink: Arc<dyn EventSink>,
) -> Result<OmniViewEngine, AppError> {
    create_desktop_engine(host, sink)
}

fn first_action(engine: &OmniViewEngine) -> omniview_core::ReadingOrder {
    omniview_core::ReadingOrder {
        write_epoch: engine.doc_begin_reading_epoch().unwrap(),
        action_seq: 1,
    }
}

fn require_generated_dir(sub: Option<&str>) -> PathBuf {
    let mut dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root")
        .join("tests")
        .join(".generated");
    if let Some(sub) = sub {
        dir = dir.join(sub);
    }
    assert!(
        dir.exists(),
        "missing QA fixtures at {}; run: python tests/generators/generate_all.py --profile smoke",
        dir.display()
    );
    dir
}

/// Background work (hashing, indexing, streamed search) takes longer on a busy machine, so waits
/// for it are bounded by a deadline rather than a short iteration count. The deadline only
/// bounds a hang; the assertions after the wait are unchanged.
const BACKGROUND_WAIT: Duration = Duration::from_secs(30);

/// Polls `done` until it holds or `BACKGROUND_WAIT` passes; returns whether it held.
fn wait_until(mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + BACKGROUND_WAIT;
    loop {
        if done() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

/// The `doc_open` red line (AGENTS.md: open within 200 ms).
const OPEN_BUDGET_MS: u64 = 200;
/// Opens measured against the red line. A real regression misses the budget every time; a
/// single scheduling hiccup on a busy machine does not fail the run.
const OPEN_ATTEMPTS: usize = 3;

/// Opens `uri`, which must meet `OPEN_BUDGET_MS` on one of `OPEN_ATTEMPTS` opens (the document
/// is closed between attempts). Returns the open document.
fn open_within_budget(engine: &OmniViewEngine, uri: &str) -> DocOpenResponse {
    let mut timings = Vec::with_capacity(OPEN_ATTEMPTS);
    for attempt in 1..=OPEN_ATTEMPTS {
        let doc = engine.doc_open(uri).expect("open document");
        timings.push(doc.open_ms);
        if doc.open_ms < OPEN_BUDGET_MS {
            return doc;
        }
        if attempt < OPEN_ATTEMPTS {
            engine.doc_close(doc.doc_id).expect("close before retry");
        }
    }
    panic!("doc_open missed the {OPEN_BUDGET_MS} ms budget on every attempt: {timings:?} ms");
}

trait TestEngineExt {
    fn text_get_info(&self, doc_id: u64) -> Result<TextDocumentInfo, AppError>;
    fn text_read_viewport(
        &self,
        doc_id: u64,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<TextViewportResponse, AppError>;
    fn text_render_markdown(&self, doc_id: u64) -> Result<String, AppError>;
    fn text_read_markdown_image(
        &self,
        doc_id: u64,
        rel_path: &str,
    ) -> Result<(Vec<u8>, &'static str), AppError>;
    fn image_get_info(&self, doc_id: u64) -> Result<ImageDocumentInfo, AppError>;
    fn image_list_siblings(&self, doc_id: u64) -> Result<Vec<ImageSiblingItem>, AppError>;
    fn image_sibling_window(
        &self,
        doc_id: u64,
        args: &ImageSiblingWindowArgs,
    ) -> Result<ImageSiblingWindow, AppError>;
    fn image_read_asset(
        &self,
        doc_id: u64,
        kind: ImageAssetKind,
    ) -> Result<(Vec<u8>, &'static str), AppError>;
    fn epub_get_book_info(&self, doc_id: u64) -> Result<EpubBookInfo, AppError>;
    fn epub_read_chapter(
        &self,
        doc_id: u64,
        spine_index: usize,
    ) -> Result<EpubChapterContent, AppError>;
    fn epub_resolve_cfi(&self, doc_id: u64, cfi: &str) -> Result<EpubResolvedLocation, AppError>;
    fn epub_read_resource(
        &self,
        doc_id: u64,
        internal_path: &str,
    ) -> Result<(Vec<u8>, &'static str), AppError>;
    fn office_get_info(&self, doc_id: u64) -> Result<OfficeDocumentInfo, AppError>;
    fn office_sheet_range(
        &self,
        doc_id: u64,
        sheet_index: usize,
        row_start: usize,
        row_count: usize,
        col_start: usize,
        col_count: usize,
    ) -> Result<SheetRangeResponse, AppError>;
    fn office_get_slide(&self, doc_id: u64, slide_index: u32)
        -> Result<PptxSlideContent, AppError>;
    fn office_read_media(
        &self,
        doc_id: u64,
        media_id: &str,
    ) -> Result<(Vec<u8>, &'static str), AppError>;
    fn pdf_get_info(&self, doc_id: u64) -> Result<PdfDocumentInfo, AppError>;
    fn pdf_unlock(&self, doc_id: u64, password: &str) -> Result<PdfDocumentInfo, AppError>;
    fn pdf_render_page(
        &self,
        doc_id: u64,
        page_index: u32,
        scale: f32,
        request_id: u64,
    ) -> Result<(Vec<u8>, &'static str), AppError>;
    fn pdf_render_page_with_options(
        &self,
        doc_id: u64,
        req: PdfRenderRequest,
        request_id: u64,
    ) -> Result<(Vec<u8>, &'static str), AppError>;
    fn pdf_get_page_text(&self, doc_id: u64, page_index: u32)
        -> Result<Vec<PdfTextSpan>, AppError>;
    fn pdf_get_page_content_box(
        &self,
        doc_id: u64,
        page_index: u32,
    ) -> Result<PdfContentBox, AppError>;
    fn pdf_get_page_links(
        &self,
        doc_id: u64,
        page_index: u32,
    ) -> Result<Vec<PdfPageLink>, AppError>;
    fn pdf_search(
        &self,
        doc_id: u64,
        query: String,
        case_sensitive: bool,
        request_id: u64,
    ) -> Result<(), AppError>;
    fn pdf_search_detailed(
        &self,
        doc_id: u64,
        query: String,
        case_sensitive: bool,
        whole_word: bool,
        request_id: u64,
    ) -> Result<PdfSearchResponse, AppError>;
}

fn decode<T: serde::de::DeserializeOwned>(val: serde_json::Value) -> Result<T, AppError> {
    serde_json::from_value(val).map_err(|e| AppError::internal(format!("decode: {e}")))
}

impl TestEngineExt for OmniViewEngine {
    fn text_get_info(&self, doc_id: u64) -> Result<TextDocumentInfo, AppError> {
        decode(self.doc_invoke(doc_id, "text.get_info", serde_json::Value::Null, 0)?)
    }
    fn text_read_viewport(
        &self,
        doc_id: u64,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<TextViewportResponse, AppError> {
        decode(self.doc_invoke(
            doc_id,
            "text.read_viewport",
            serde_json::json!({
                "start_line": start_line,
                "line_count": line_count,
                "col_start": col_start,
                "max_cols": max_cols,
            }),
            0,
        )?)
    }
    fn text_render_markdown(&self, doc_id: u64) -> Result<String, AppError> {
        // Same route the desktop shell serves through `omniview-asset://`.
        let asset = self
            .read_asset_uri(&format!("/text/{doc_id}/md-html"), None)
            .ok_or_else(|| AppError::internal("md-html route not recognised"))??;
        assert_eq!(asset.mime, "text/html; charset=utf-8");
        Ok(String::from_utf8(asset.bytes.to_vec()).expect("utf-8 html"))
    }
    fn text_read_markdown_image(
        &self,
        doc_id: u64,
        rel_path: &str,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let asset = self.read_doc_asset(doc_id, &format!("md-img/{rel_path}"), None, 0)?;
        Ok((asset.bytes.to_vec(), asset.mime))
    }
    fn image_get_info(&self, doc_id: u64) -> Result<ImageDocumentInfo, AppError> {
        decode(self.doc_invoke(doc_id, "image.get_info", serde_json::Value::Null, 0)?)
    }
    fn image_list_siblings(&self, doc_id: u64) -> Result<Vec<ImageSiblingItem>, AppError> {
        decode(self.doc_invoke(doc_id, "image.list_siblings", serde_json::Value::Null, 0)?)
    }
    fn image_sibling_window(
        &self,
        doc_id: u64,
        args: &ImageSiblingWindowArgs,
    ) -> Result<ImageSiblingWindow, AppError> {
        let payload = serde_json::to_value(args).expect("serialize sibling window args");
        decode(self.doc_invoke(doc_id, ImageSiblingWindowArgs::ACTION, payload, 0)?)
    }
    fn image_read_asset(
        &self,
        doc_id: u64,
        kind: ImageAssetKind,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let sub = match kind {
            ImageAssetKind::Raw => "raw".to_string(),
            ImageAssetKind::Preview => "preview".to_string(),
            ImageAssetKind::Thumb => "thumb".to_string(),
            ImageAssetKind::Tile { z, x, y } => format!("tile/{z}/{x}/{y}"),
            ImageAssetKind::Page { index } => format!("page/{index}"),
        };
        let asset = self.read_doc_asset(doc_id, &sub, None, 0)?;
        Ok((asset.bytes.to_vec(), asset.mime))
    }
    fn epub_get_book_info(&self, doc_id: u64) -> Result<EpubBookInfo, AppError> {
        decode(self.doc_invoke(doc_id, "epub.get_book_info", serde_json::Value::Null, 0)?)
    }
    /// Assembles a chapter the way the desktop client does (ADR-006): metadata over IPC, body
    /// and publisher CSS over the `omniview-epub` protocol route.
    fn epub_read_chapter(
        &self,
        doc_id: u64,
        spine_index: usize,
    ) -> Result<EpubChapterContent, AppError> {
        let value = self.doc_invoke(
            doc_id,
            "epub.read_chapter",
            serde_json::json!({ "spine_index": spine_index }),
            0,
        )?;
        assert!(
            value.get("html").is_none() && value.get("css").is_none(),
            "chapter text must not travel over JSON IPC"
        );
        let meta: EpubChapterMeta = decode(value)?;
        let part = |query: &str| -> Result<String, AppError> {
            let asset = self
                .read_epub_asset_path(&format!("/{doc_id}/{}", meta.href), Some(query))
                .expect("epub route")?;
            Ok(String::from_utf8(asset.bytes.to_vec()).expect("utf-8 chapter part"))
        };
        Ok(EpubChapterContent {
            html: part("ov=body")?,
            css: part("ov=css")?,
            spine_index: meta.spine_index,
            title: meta.title,
            href: meta.href,
            is_fixed_layout: meta.is_fixed_layout,
            linear: meta.linear,
            fixed_viewport: meta.fixed_viewport,
            root: meta.root,
            prev_index: meta.prev_index,
            next_index: meta.next_index,
        })
    }
    fn epub_resolve_cfi(&self, doc_id: u64, cfi: &str) -> Result<EpubResolvedLocation, AppError> {
        decode(self.doc_invoke(
            doc_id,
            "epub.resolve_cfi",
            serde_json::json!({ "cfi": cfi }),
            0,
        )?)
    }
    fn epub_read_resource(
        &self,
        doc_id: u64,
        internal_path: &str,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let asset = self.read_doc_asset(doc_id, internal_path, None, 0)?;
        Ok((asset.bytes.to_vec(), asset.mime))
    }
    fn office_get_info(&self, doc_id: u64) -> Result<OfficeDocumentInfo, AppError> {
        decode(self.doc_invoke(doc_id, "office.get_info", serde_json::Value::Null, 0)?)
    }
    fn office_sheet_range(
        &self,
        doc_id: u64,
        sheet_index: usize,
        row_start: usize,
        row_count: usize,
        col_start: usize,
        col_count: usize,
    ) -> Result<SheetRangeResponse, AppError> {
        decode(self.doc_invoke(
            doc_id,
            "office.sheet_range",
            serde_json::json!({
                "sheet_index": sheet_index,
                "row_start": row_start,
                "row_count": row_count,
                "col_start": col_start,
                "col_count": col_count,
            }),
            0,
        )?)
    }
    fn office_get_slide(
        &self,
        doc_id: u64,
        slide_index: u32,
    ) -> Result<PptxSlideContent, AppError> {
        decode(self.doc_invoke(
            doc_id,
            "office.get_slide",
            serde_json::json!({ "slide_index": slide_index }),
            0,
        )?)
    }
    fn office_read_media(
        &self,
        doc_id: u64,
        media_id: &str,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let asset = self.read_doc_asset(doc_id, &format!("media/{media_id}"), None, 0)?;
        Ok((asset.bytes.to_vec(), asset.mime))
    }
    fn pdf_get_info(&self, doc_id: u64) -> Result<PdfDocumentInfo, AppError> {
        decode(self.doc_invoke(doc_id, "pdf.get_info", serde_json::Value::Null, 0)?)
    }
    fn pdf_unlock(&self, doc_id: u64, password: &str) -> Result<PdfDocumentInfo, AppError> {
        decode(self.doc_invoke(
            doc_id,
            "pdf.unlock",
            serde_json::json!({ "password": password }),
            0,
        )?)
    }
    fn pdf_render_page(
        &self,
        doc_id: u64,
        page_index: u32,
        scale: f32,
        request_id: u64,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let asset = self.read_doc_asset(
            doc_id,
            &format!("page/{page_index}"),
            Some(&format!("scale={scale}")),
            request_id,
        )?;
        Ok((asset.bytes.to_vec(), asset.mime))
    }
    fn pdf_render_page_with_options(
        &self,
        doc_id: u64,
        req: PdfRenderRequest,
        request_id: u64,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let mut q = format!("scale={}&rot={}", req.scale, req.rotation_deg);
        if let Some(c) = req.crop {
            q.push_str(&format!("&cx={}&cy={}&cw={}&ch={}", c.x, c.y, c.w, c.h));
        }
        let pri = match req.priority {
            RenderPriority::High => "high",
            RenderPriority::Normal => "normal",
            RenderPriority::Low => "low",
        };
        q.push_str(&format!("&pri={pri}"));
        let asset = self.read_doc_asset(
            doc_id,
            &format!("page/{}", req.page_index),
            Some(&q),
            request_id,
        )?;
        Ok((asset.bytes.to_vec(), asset.mime))
    }
    fn pdf_get_page_text(
        &self,
        doc_id: u64,
        page_index: u32,
    ) -> Result<Vec<PdfTextSpan>, AppError> {
        decode(self.doc_invoke(
            doc_id,
            "pdf.get_page_text",
            serde_json::json!({ "page_index": page_index }),
            0,
        )?)
    }
    fn pdf_get_page_content_box(
        &self,
        doc_id: u64,
        page_index: u32,
    ) -> Result<PdfContentBox, AppError> {
        decode(self.doc_invoke(
            doc_id,
            "pdf.get_page_content_box",
            serde_json::json!({ "page_index": page_index }),
            0,
        )?)
    }
    fn pdf_get_page_links(
        &self,
        doc_id: u64,
        page_index: u32,
    ) -> Result<Vec<PdfPageLink>, AppError> {
        decode(self.doc_invoke(
            doc_id,
            "pdf.get_page_links",
            serde_json::json!({ "page_index": page_index }),
            0,
        )?)
    }
    fn pdf_search(
        &self,
        doc_id: u64,
        query: String,
        case_sensitive: bool,
        request_id: u64,
    ) -> Result<(), AppError> {
        let _ = self.doc_invoke(
            doc_id,
            "pdf.search",
            serde_json::json!({ "query": query, "case_sensitive": case_sensitive }),
            request_id,
        )?;
        Ok(())
    }
    fn pdf_search_detailed(
        &self,
        doc_id: u64,
        query: String,
        case_sensitive: bool,
        whole_word: bool,
        request_id: u64,
    ) -> Result<PdfSearchResponse, AppError> {
        decode(self.doc_invoke(
            doc_id,
            "pdf.search_detailed",
            serde_json::json!({
                "query": query,
                "case_sensitive": case_sensitive,
                "whole_word": whole_word,
            }),
            request_id,
        )?)
    }
}

struct TestHost {
    root: PathBuf,
}

impl PlatformHost for TestHost {
    fn platform_kind(&self) -> PlatformKind {
        PlatformKind::Windows
    }
    fn form_factor(&self) -> FormFactor {
        FormFactor::Desktop
    }
    fn plugin_policy(&self) -> PluginPolicy {
        PluginPolicy::DynamicDownload
    }
    fn device_id(&self) -> &str {
        "test-win-device"
    }
    fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("data"))
    }
    fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("cache"))
    }
    fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("plugins"))
    }
    fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("logs"))
    }
    fn system_locale(&self) -> Option<String> {
        Some("en".into())
    }
    fn secure_store_get(&self, _key: &str) -> Result<Option<String>, AppError> {
        Ok(None)
    }
    fn secure_store_set(&self, _key: &str, _value: &str) -> Result<(), AppError> {
        Ok(())
    }
    fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
        Vec::new()
    }
}

struct CaptureSink {
    events: Mutex<Vec<EngineEvent>>,
}

impl EventSink for CaptureSink {
    fn emit(&self, event: EngineEvent) {
        self.events
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(event);
    }
}

#[test]
fn opens_restores_anchor_emits_hash_and_sanitizes_logs() {
    let root = std::env::temp_dir().join(format!("omniview_engine_test_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let secret_sample = root.join("TOP_SECRET_USER_PATH_MARKER.txt");
    fs::write(&secret_sample, b"line 1\nline 2\nline 3\n").expect("write test doc");

    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });

    let engine = new_engine(host.clone(), sink.clone()).expect("init engine");
    let uri = uri_from_local_path(&secret_sample).expect("file uri");

    let resp1 = engine.doc_open(uri.as_str()).expect("open doc 1");
    assert_eq!(resp1.viewer_kind, "text");
    assert!(resp1.last_anchor.is_none());

    let saved_anchor = AnchorCoordinate::TextByteRange {
        start_byte: 7,
        end_byte: 13,
        line_hint: Some(2),
    };
    engine
        .doc_save_reading_state(
            resp1.doc_id,
            first_action(&engine),
            Some(saved_anchor.clone()),
            1.0,
            None,
        )
        .expect("save anchor");

    // Wait for the background BLAKE3 event
    wait_until(|| {
        sink.events
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .any(|e| matches!(e, EngineEvent::HashComputed { .. }))
    });
    let events = sink.events.lock().unwrap_or_else(|p| p.into_inner());
    assert!(
        events
            .iter()
            .any(|e| matches!(e, EngineEvent::HashComputed { .. })),
        "expected HashComputed event"
    );
    drop(events);
    engine.doc_close(resp1.doc_id).expect("close doc");
    drop(engine);

    // Simulated restart: reopen engine and verify anchor & canonical_key restored
    let engine2 = new_engine(host, sink).expect("reinit engine");
    let resp2 = engine2.doc_open(uri.as_str()).expect("reopen doc");
    assert_eq!(resp2.last_anchor, Some(saved_anchor));
    assert!(resp2.canonical_key.is_some());

    // Trigger invalid URI error and verify sanitized logs contain zero raw paths
    let _ = engine2.doc_open("C:\\SENSITIVE_LOCAL_PATH\\leak.txt");
    let log_content = fs::read_to_string(root.join("logs").join("omniview.log")).expect("read log");
    assert!(
        !log_content.contains("TOP_SECRET_USER_PATH_MARKER"),
        "log leaked filename!"
    );
    assert!(
        !log_content.contains("SENSITIVE_LOCAL_PATH"),
        "log leaked invalid path!"
    );

    drop(engine2);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn fast_fingerprint_and_open_meets_200ms_budget_on_100mb_if_generated() {
    let generated = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root")
        .join("tests")
        .join(".generated")
        .join("large_100mb.txt");
    if !generated.exists() {
        // Also test on an inline 8MB temp file so test always exercises multi-MB chunking.
        let root = std::env::temp_dir().join(format!("omniview_bench_8mb_{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create root");
        let big = root.join("sample_8mb.txt");
        fs::write(&big, vec![b'a'; 8 * 1024 * 1024]).expect("write 8mb");
        let host = Arc::new(TestHost { root: root.clone() });
        let sink = Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        });
        let engine = new_engine(host, sink).expect("engine");
        let uri = uri_from_local_path(&big).expect("uri");
        let resp = open_within_budget(&engine, uri.as_str());
        engine.doc_close(resp.doc_id).expect("close");
        drop(engine);
        let _ = fs::remove_dir_all(&root);
        return;
    }

    let root = std::env::temp_dir().join(format!("omniview_bench_100mb_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");
    let uri = uri_from_local_path(&generated).expect("100mb uri");
    let resp = open_within_budget(&engine, uri.as_str());
    let first_vp = engine
        .text_read_viewport(resp.doc_id, 0, 10, 0, 120)
        .expect("read first screen");
    assert_eq!(first_vp.lines.len(), 10);
    assert!(first_vp.lines[0].text.contains("omniview::bench"));

    // Wait for background sparse line indexing completion
    wait_until(|| {
        engine
            .text_get_info(resp.doc_id)
            .expect("info")
            .indexing_complete
    });
    let info = engine.text_get_info(resp.doc_id).expect("final info");
    assert!(info.indexing_complete);
    assert!(
        info.total_lines > 500_000,
        "total_lines={}",
        info.total_lines
    );

    let mid_vp = engine
        .text_read_viewport(resp.doc_id, 500_000, 5, 0, 120)
        .expect("read line 500k");
    assert_eq!(mid_vp.lines.len(), 5);
    assert!(mid_vp.lines[0].text.contains("omniview::bench"));

    engine.doc_close(resp.doc_id).expect("close");
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn reads_python_generated_multi_encoding_and_long_json_samples() {
    let gen_dir = require_generated_dir(None);

    let root = std::env::temp_dir().join(format!("omniview_qa_suite_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");

    let cases = [
        ("gb18030_zh.txt", "GB18030", "简体中文"),
        ("shift_jis_ja.txt", "Shift_JIS", "日本語"),
        ("euc_kr_ko.txt", "EUC-KR", "한국어"),
        ("utf16le_mixed.txt", "UTF-16LE", "UTF-16LE"),
        ("table_1k.csv", "UTF-8", "locale"),
    ];

    for (fname, expected_enc, expected_substr) in cases {
        let file_path = gen_dir.join(fname);
        assert!(
            file_path.exists(),
            "missing smoke fixture {}",
            file_path.display()
        );
        let uri = uri_from_local_path(&file_path).expect("uri");
        let doc = engine.doc_open(uri.as_str()).expect("open");
        let info = engine.text_get_info(doc.doc_id).expect("info");
        assert_eq!(info.encoding, expected_enc, "file: {fname}");
        let vp = engine
            .text_read_viewport(doc.doc_id, 0, 5, 0, 200)
            .expect("viewport");
        assert!(
            vp.lines[0].text.contains(expected_substr),
            "file {fname} line0={}",
            vp.lines[0].text
        );
        engine.doc_close(doc.doc_id).expect("close");
    }

    let json_10mb = gen_dir.join("minified_10mb.json");
    if json_10mb.exists() {
        let uri = uri_from_local_path(&json_10mb).expect("json uri");
        let doc = engine.doc_open(uri.as_str()).expect("open 10mb json");
        let vp = engine
            .text_read_viewport(doc.doc_id, 0, 5, 0, 120)
            .expect("read json viewport");
        assert_eq!(vp.lines.len(), 1);
        assert!(vp.lines[0].truncated);
        assert_eq!(vp.lines[0].text.chars().count(), 120);
        engine.doc_close(doc.doc_id).expect("close");
    }

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn image_siblings_keep_the_open_file_listed_in_directories_beyond_two_thousand_entries() {
    let sample = fs::read(require_generated_dir(Some("images")).join("sample.png"))
        .expect("read sample.png");

    let root = std::env::temp_dir().join(format!("omniview_img_bigdir_{}", Uuid::new_v4()));
    let album = root.join("album");
    fs::create_dir_all(&album).expect("create album");
    // More images than the 2,000-entry sibling window, plus files the listing filters out.
    const IMAGES: usize = 2_300;
    const WINDOW: usize = 2_000;
    let image_name = |i: usize| format!("img_{i:05}.png");
    let opened = [0, 1_150, IMAGES - 1];
    for i in 0..IMAGES {
        // Only the files that get opened need to be real images.
        let bytes: &[u8] = if opened.contains(&i) { &sample } else { b"x" };
        fs::write(album.join(image_name(i)), bytes).expect("write image");
    }
    for i in 0..40 {
        fs::write(album.join(format!("note_{i:03}.txt")), b"not an image").expect("write note");
    }

    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");

    for index in opened {
        let uri = uri_from_local_path(&album.join(image_name(index))).expect("uri");
        let doc = engine.doc_open(uri.as_str()).expect("open image");
        let siblings = engine.image_list_siblings(doc.doc_id).expect("siblings");
        assert_eq!(siblings.len(), WINDOW, "index {index}");
        assert!(
            siblings.iter().all(|s| s.display_name.ends_with(".png")),
            "index {index}: only images are listed"
        );
        let pos = siblings
            .iter()
            .position(|s| s.uri == doc.uri)
            .unwrap_or_else(|| panic!("index {index}: the open image must be among its siblings"));
        // The window is cut around the open image, so its real neighbours are reachable.
        let start = index.saturating_sub(WINDOW / 2).min(IMAGES - WINDOW);
        assert_eq!(pos, index - start, "index {index}");
        assert_eq!(siblings[0].display_name, image_name(start));
        assert_eq!(
            siblings[WINDOW - 1].display_name,
            image_name(start + WINDOW - 1)
        );
        if pos > 0 {
            assert_eq!(siblings[pos - 1].display_name, image_name(index - 1));
        }
        if pos + 1 < WINDOW {
            assert_eq!(siblings[pos + 1].display_name, image_name(index + 1));
        }
        engine.doc_close(doc.doc_id).expect("close image");
    }

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

/// One image of an album on disk, as the file system reports it.
struct AlbumFile {
    name: String,
    size: u64,
    modified: i64,
}

/// Writes `IMG_<n>.png` for every `n` below `count`. Sizes and times repeat and follow no
/// order of the names. The files `is_real` picks hold `sample`, a real image, and can be
/// opened; the others only have to be listed.
fn write_album(dir: &Path, count: usize, is_real: impl Fn(usize) -> bool, sample: &[u8]) {
    use std::io::Write;
    fs::create_dir_all(dir).expect("create album");
    let filler = [b'x'; 13];
    for n in 0..count {
        let mut file = fs::File::create(dir.join(format!("IMG_{n}.png"))).expect("create image");
        let bytes = if is_real(n) {
            sample
        } else {
            &filler[..1 + (n * 37) % 13]
        };
        file.write_all(bytes).expect("write image");
        let modified = UNIX_EPOCH + Duration::from_secs(1_600_000_000 + ((n * 101) % 900) as u64);
        file.set_modified(modified).expect("set image time");
    }
}

/// The images of `dir` as the file system reports them.
fn read_album(dir: &Path) -> Vec<AlbumFile> {
    let mut files = Vec::new();
    for entry in fs::read_dir(dir).expect("read album") {
        let entry = entry.expect("album entry");
        let meta = entry.metadata().expect("album entry metadata");
        let name = entry.file_name().into_string().expect("unicode name");
        if meta.is_file() && name.ends_with(".png") {
            let modified = meta.modified().expect("modified time");
            files.push(AlbumFile {
                name,
                size: meta.len(),
                modified: modified.duration_since(UNIX_EPOCH).expect("time").as_secs() as i64,
            });
        }
    }
    files
}

/// The names of `files` in the order `sort` asks for, by the built-in collation: worked out
/// apart from the engine, to check the engine against.
fn album_order(files: &[AlbumFile], sort: ImageSiblingSort) -> Vec<String> {
    let mut keyed: Vec<(Vec<u8>, &AlbumFile)> = files
        .iter()
        .map(|file| {
            let mut key = Vec::new();
            assert!(FallbackCollator.sort_key(&file.name, &mut key));
            (key, file)
        })
        .collect();
    keyed.sort_by(|(key_a, a), (key_b, b)| {
        let by_value = match sort {
            ImageSiblingSort::Name => std::cmp::Ordering::Equal,
            ImageSiblingSort::MtimeDesc => b.modified.cmp(&a.modified),
            ImageSiblingSort::SizeDesc => b.size.cmp(&a.size),
        };
        by_value
            .then_with(|| key_a.cmp(key_b))
            .then_with(|| a.name.cmp(&b.name))
    });
    keyed
        .into_iter()
        .map(|(_, file)| file.name.clone())
        .collect()
}

fn sibling_args(sort: ImageSiblingSort, center: Option<u64>) -> ImageSiblingWindowArgs {
    ImageSiblingWindowArgs {
        sort,
        locale: Some("en".into()),
        center,
        radius: 200,
        held: None,
        refresh: false,
    }
}

fn sibling_key(window: &ImageSiblingWindow) -> ImageSiblingWindowKey {
    ImageSiblingWindowKey {
        version: window.version,
        start: window.start,
        count: window.count,
    }
}

fn sibling_names(window: &ImageSiblingWindow) -> Vec<&str> {
    window
        .items
        .iter()
        .map(|item| item.display_name.as_str())
        .collect()
}

/// Steps through an album the way the image viewer does: it holds one window of the order,
/// opens the neighbour that window names, and asks with every image opened whether the
/// window still serves.
struct AlbumWalk<'a> {
    engine: &'a OmniViewEngine,
    sort: ImageSiblingSort,
    doc: DocOpenResponse,
    window: ImageSiblingWindow,
    current: u64,
    /// How many windows were sent in full, the first included.
    windows_sent: usize,
    /// How long each window request took, in milliseconds.
    request_ms: Vec<f64>,
}

impl<'a> AlbumWalk<'a> {
    fn open(engine: &'a OmniViewEngine, uri: &str, sort: ImageSiblingSort) -> Self {
        let doc = engine.doc_open(uri).expect("open image");
        let started = Instant::now();
        let window = engine
            .image_sibling_window(doc.doc_id, &sibling_args(sort, None))
            .expect("first window");
        let request_ms = vec![started.elapsed().as_secs_f64() * 1e3];
        let current = window.current.expect("the open image has a position");
        Self {
            engine,
            sort,
            doc,
            window,
            current,
            windows_sent: 1,
            request_ms,
        }
    }

    /// The name at `position`, which the window held must cover.
    fn name_at(&self, position: u64) -> &str {
        &self.window.items[(position - self.window.start) as usize].display_name
    }

    /// Opens the image `delta` positions on and closes the one that was open. Returns its
    /// name.
    fn step(&mut self, delta: i64) -> String {
        let target = self
            .current
            .checked_add_signed(delta)
            .expect("in the order");
        let item = &self.window.items[(target - self.window.start) as usize];
        let next = self.engine.doc_open(&item.uri).expect("open neighbour");
        self.engine
            .doc_close(self.doc.doc_id)
            .expect("close previous");
        self.doc = next;
        let started = Instant::now();
        let answer = self
            .engine
            .image_sibling_window(
                self.doc.doc_id,
                &ImageSiblingWindowArgs {
                    held: Some(sibling_key(&self.window)),
                    ..sibling_args(self.sort, None)
                },
            )
            .expect("window after a step");
        self.request_ms.push(started.elapsed().as_secs_f64() * 1e3);
        self.current = answer.current.expect("the open image has a position");
        if !answer.unchanged {
            self.windows_sent += 1;
            self.window = answer;
        }
        self.name_at(self.current).to_string()
    }

    fn close(self) {
        self.engine.doc_close(self.doc.doc_id).expect("close image");
    }
}

#[test]
fn image_sibling_windows_walk_a_real_directory_in_every_order() {
    let sample = fs::read(require_generated_dir(Some("images")).join("sample.png"))
        .expect("read sample.png");
    let root = std::env::temp_dir().join(format!("omniview_img_windows_{}", Uuid::new_v4()));
    let album = root.join("album");
    const IMAGES: usize = 2_600;
    // Opened in turn: both ends, both sides of the first window's edge, and the middle.
    let opened = [0usize, 1, 200, 201, 1_300, 2_598, 2_599];
    // And walked through from the middle.
    let walked = 1_290..=1_460;
    write_album(
        &album,
        IMAGES,
        |n| opened.contains(&n) || walked.contains(&n),
        &sample,
    );
    for i in 0..25 {
        fs::write(album.join(format!("note_{i}.txt")), b"not an image").expect("write note");
    }
    fs::create_dir(album.join("folder.png")).expect("a directory with the name of an image");
    let files = read_album(&album);
    assert_eq!(files.len(), IMAGES);
    let distinct = |value: fn(&AlbumFile) -> i64| {
        let mut values: Vec<i64> = files.iter().map(value).collect();
        values.sort_unstable();
        values.dedup();
        values.len()
    };
    // The times and sizes written are the ones read back, with many ties among them.
    assert_eq!(distinct(|file| file.modified), 900);
    assert_eq!(distinct(|file| file.size as i64), 14);

    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");
    let uri_of = |name: &str| uri_from_local_path(&album.join(name)).expect("uri");

    for sort in [
        ImageSiblingSort::Name,
        ImageSiblingSort::MtimeDesc,
        ImageSiblingSort::SizeDesc,
    ] {
        let expected = album_order(&files, sort);
        if sort == ImageSiblingSort::Name {
            // By number, which is not the order the file system keeps the names in.
            assert_eq!(expected[..3], ["IMG_0.png", "IMG_1.png", "IMG_2.png"]);
            assert_eq!(expected[IMAGES - 1], "IMG_2599.png");
        }
        for n in opened {
            let name = format!("IMG_{n}.png");
            let position = expected.iter().position(|e| *e == name).expect("listed");
            let doc = engine.doc_open(uri_of(&name).as_str()).expect("open image");
            let window = engine
                .image_sibling_window(doc.doc_id, &sibling_args(sort, None))
                .expect("window");
            assert_eq!(window.total, IMAGES as u64);
            assert_eq!(window.current, Some(position as u64), "{sort:?} {name}");
            let start = position.saturating_sub(200);
            let end = (position + 201).min(IMAGES);
            assert_eq!(
                (window.start, window.count),
                (start as u64, (end - start) as u64)
            );
            assert_eq!(
                sibling_names(&window),
                expected[start..end],
                "{sort:?} {name}"
            );
            assert_eq!(window.items[position - start].uri, doc.uri);
            assert!(!window.scan_truncated && !window.unchanged);
            assert_eq!(window.collation, CollationKind::Fallback);

            // Asked again with the window held: nothing is sent a second time.
            let again = engine
                .image_sibling_window(
                    doc.doc_id,
                    &ImageSiblingWindowArgs {
                        held: Some(sibling_key(&window)),
                        ..sibling_args(sort, None)
                    },
                )
                .expect("window again");
            assert!(again.unchanged && again.items.is_empty());
            assert_eq!(sibling_key(&again), sibling_key(&window));
            engine.doc_close(doc.doc_id).expect("close image");
        }

        // The ends of the order by position, as Home and End ask for them, from the middle.
        let doc = engine
            .doc_open(uri_of("IMG_1300.png").as_str())
            .expect("open middle");
        let first = engine
            .image_sibling_window(doc.doc_id, &sibling_args(sort, Some(0)))
            .expect("first images");
        assert_eq!(first.start, 0);
        assert_eq!(sibling_names(&first), expected[..201]);
        let last = engine
            .image_sibling_window(doc.doc_id, &sibling_args(sort, Some(IMAGES as u64 - 1)))
            .expect("last images");
        assert_eq!(sibling_names(&last), expected[IMAGES - 201..]);
        // Each image is listed under the URI it is opened with, with its size and time.
        for (item, name) in last.items.iter().zip(&expected[IMAGES - 201..]) {
            assert_eq!(item.uri, uri_of(name).as_str());
            let file = files.iter().find(|f| f.name == *name).expect("on disk");
            assert_eq!(item.size_bytes, Some(file.size));
            assert_eq!(item.modified_at, Some(file.modified));
        }
        engine.doc_close(doc.doc_id).expect("close middle");
    }

    // Stepping from the middle by name: every step lands on the true neighbour, and the
    // window is sent anew only when the open image nears its edge.
    let expected = album_order(&files, ImageSiblingSort::Name);
    let mut walk = AlbumWalk::open(
        &engine,
        uri_of("IMG_1300.png").as_str(),
        ImageSiblingSort::Name,
    );
    for name in &expected[1_301..=1_460] {
        assert_eq!(walk.step(1), *name);
    }
    // Windows of 200 on each side, replaced with fewer than 50 ahead: at 1300 and 1451.
    assert_eq!(walk.windows_sent, 2);
    assert_eq!((walk.window.start, walk.window.count), (1_251, 401));
    // Straight back again, past the image the walk began with.
    for name in expected[1_290..1_460].iter().rev() {
        assert_eq!(walk.step(-1), *name);
    }
    assert_eq!(walk.windows_sent, 3);
    assert_eq!(walk.window.start, 1_100);

    // An image deleted behind the viewer's back stays listed until the directory is looked
    // at again; a caller that found it gone asks for that.
    fs::remove_file(album.join("IMG_1291.png")).expect("delete neighbour");
    let stale = walk.window.total;
    let fresh = engine
        .image_sibling_window(
            walk.doc.doc_id,
            &ImageSiblingWindowArgs {
                held: Some(sibling_key(&walk.window)),
                refresh: true,
                ..sibling_args(ImageSiblingSort::Name, None)
            },
        )
        .expect("window after a deletion");
    assert_eq!(stale, IMAGES as u64);
    assert!(!fresh.unchanged);
    assert_eq!(fresh.total, IMAGES as u64 - 1);
    assert_eq!(fresh.current, Some(1_290));
    let near = (fresh.current.unwrap() - fresh.start) as usize;
    assert_eq!(fresh.items[near].display_name, "IMG_1290.png");
    assert_eq!(fresh.items[near + 1].display_name, "IMG_1292.png");

    // An image that appears and is opened is found among its siblings without being asked.
    fs::write(album.join("IMG_1290b.png"), &sample).expect("write new image");
    let added = engine
        .doc_open(uri_of("IMG_1290b.png").as_str())
        .expect("open new image");
    let window = engine
        .image_sibling_window(added.doc_id, &sibling_args(ImageSiblingSort::Name, None))
        .expect("window of the new image");
    assert_eq!(window.total, IMAGES as u64);
    assert_eq!(window.current, Some(1_291));
    let near = (1_291 - window.start) as usize;
    assert_eq!(window.items[near - 1].display_name, "IMG_1290.png");
    assert_eq!(window.items[near].uri, added.uri);
    assert_eq!(window.items[near + 1].display_name, "IMG_1292.png");
    engine.doc_close(added.doc_id).expect("close new image");

    // The older action is served from the same listing.
    let listed = engine
        .image_list_siblings(walk.doc.doc_id)
        .expect("list siblings");
    assert_eq!(listed.len(), 2_000);
    assert_eq!(listed[1_000].uri, walk.doc.uri);
    assert_eq!(listed[1_001].display_name, "IMG_1290b.png");

    // Another directory takes the place of this one in the engine, which keeps one. Back in
    // the first, the window a viewer held of it is not taken for one of the new listing.
    let other = root.join("other album");
    write_album(&other, 3, |_| true, &sample);
    let by_name = sibling_args(ImageSiblingSort::Name, None);
    let before = engine
        .image_sibling_window(walk.doc.doc_id, &by_name)
        .expect("window before leaving");
    let holding_before = ImageSiblingWindowArgs {
        held: Some(sibling_key(&before)),
        ..by_name.clone()
    };
    let elsewhere_uri = uri_from_local_path(&other.join("IMG_1.png")).expect("uri");
    let elsewhere = engine
        .doc_open(elsewhere_uri.as_str())
        .expect("open in another directory");
    let there = engine
        .image_sibling_window(elsewhere.doc_id, &holding_before)
        .expect("window in another directory");
    assert!(!there.unchanged);
    assert_ne!(there.version, before.version);
    assert_eq!((there.total, there.current), (3, Some(1)));
    assert_eq!(
        sibling_names(&there),
        ["IMG_0.png", "IMG_1.png", "IMG_2.png"]
    );
    let back = engine
        .image_sibling_window(walk.doc.doc_id, &holding_before)
        .expect("window back in the first directory");
    assert!(!back.unchanged);
    assert_ne!(back.version, before.version);
    assert_ne!(back.version, there.version);
    assert_eq!(
        (back.total, back.current, back.start),
        (before.total, before.current, before.start)
    );
    assert_eq!(sibling_names(&back), sibling_names(&before));
    engine
        .doc_close(elsewhere.doc_id)
        .expect("close in another directory");
    walk.close();

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn opens_python_generated_images_exif_svg_tiff_tiles_and_siblings() {
    let img_dir = require_generated_dir(Some("images"));

    let root = std::env::temp_dir().join(format!("omniview_img_suite_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");

    // 1. Standard PNG + sibling listing (corrupted.png and generated fixtures share folder)
    let png_uri = uri_from_local_path(&img_dir.join("sample.png")).expect("png uri");
    let png_doc = engine.doc_open(png_uri.as_str()).expect("open sample.png");
    assert_eq!(png_doc.viewer_kind, "image");
    let png_info = engine.image_get_info(png_doc.doc_id).expect("png info");
    assert_eq!((png_info.width, png_info.height), (256, 256));
    let siblings = engine
        .image_list_siblings(png_doc.doc_id)
        .expect("list siblings");
    assert!(siblings.len() >= 9);
    engine.doc_close(png_doc.doc_id).expect("close png");

    // 2. JPEG with EXIF Orientation=6 (16x8 raw becomes 8x16 display) + camera tags
    let jpg_uri = uri_from_local_path(&img_dir.join("sample_exif_rot6.jpg")).expect("jpg uri");
    let jpg_doc = engine.doc_open(jpg_uri.as_str()).expect("open exif jpg");
    let jpg_info = engine.image_get_info(jpg_doc.doc_id).expect("jpg info");
    assert_eq!(jpg_info.exif.orientation, 6);
    assert_eq!((jpg_info.width, jpg_info.height), (8, 16));
    assert_eq!(jpg_info.exif.camera_make.as_deref(), Some("OmniCam"));
    engine.doc_close(jpg_doc.doc_id).expect("close jpg");

    // 3. Animated GIF
    let gif_uri = uri_from_local_path(&img_dir.join("sample_anim.gif")).expect("gif uri");
    let gif_doc = engine.doc_open(gif_uri.as_str()).expect("open gif");
    let gif_info = engine.image_get_info(gif_doc.doc_id).expect("gif info");
    assert!(gif_info.is_animated);
    engine.doc_close(gif_doc.doc_id).expect("close gif");

    // 4. WebP, BMP, ICO, TIFF
    for name in ["sample.webp", "sample.bmp", "sample.ico", "sample.tiff"] {
        let u = uri_from_local_path(&img_dir.join(name)).expect("uri");
        let d = engine.doc_open(u.as_str()).expect(name);
        let (raw, mime) = engine
            .image_read_asset(d.doc_id, ImageAssetKind::Raw)
            .expect("asset");
        assert!(!raw.is_empty(), "{name} empty");
        if name == "sample.tiff" {
            assert_eq!(mime, "image/png");
        }
        engine.doc_close(d.doc_id).expect("close");
    }

    // 5. Malicious SVG sanitization
    let svg_uri = uri_from_local_path(&img_dir.join("malicious.svg")).expect("svg uri");
    let svg_doc = engine
        .doc_open(svg_uri.as_str())
        .expect("open malicious.svg");
    let (clean_svg, svg_mime) = engine
        .image_read_asset(svg_doc.doc_id, ImageAssetKind::Raw)
        .expect("svg raw");
    assert_eq!(svg_mime, "image/svg+xml");
    let svg_str = String::from_utf8(clean_svg)
        .expect("utf8")
        .to_ascii_lowercase();
    assert!(!svg_str.contains("<script"));
    assert!(!svg_str.contains("foreignobject"));
    assert!(!svg_str.contains("onload"));
    assert!(!svg_str.contains("javascript:"));
    engine.doc_close(svg_doc.doc_id).expect("close svg");

    // 6. Corrupted PNG error mapping (and ensure failed opens do not pollute Recent Files)
    let bad_uri = uri_from_local_path(&img_dir.join("corrupted.png")).expect("bad uri");
    let err = engine
        .doc_open(bad_uri.as_str())
        .expect_err("corrupted png must fail");
    assert_eq!(err.code, omniview_core::ErrorCode::CorruptedDocument);
    let recent = engine.doc_list_recent(20).expect("list recent");
    assert!(
        !recent.iter().any(|r| r.display_name == "corrupted.png"),
        "corrupted file must not enter Recent Files"
    );

    // 7. Huge 8000x8000 PNG tile pyramid
    let huge_path = img_dir.join("huge_8000x8000.png");
    if huge_path.exists() {
        let huge_uri = uri_from_local_path(&huge_path).expect("huge uri");
        let huge_doc = open_within_budget(&engine, huge_uri.as_str());
        let huge_info = engine.image_get_info(huge_doc.doc_id).expect("huge info");
        assert!(huge_info.is_tiled);
        assert_eq!((huge_info.width, huge_info.height), (8000, 8000));
        let (preview, _) = engine
            .image_read_asset(huge_doc.doc_id, ImageAssetKind::Preview)
            .expect("preview");
        assert!(preview.starts_with(b"\x89PNG\r\n\x1a\n"));
        let (tile, _) = engine
            .image_read_asset(huge_doc.doc_id, ImageAssetKind::Tile { z: 0, x: 0, y: 0 })
            .expect("tile 0,0");
        assert!(tile.starts_with(b"\x89PNG\r\n\x1a\n"));
        engine.doc_close(huge_doc.doc_id).expect("close huge");
    }

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn opens_python_generated_epubs_sanitizes_xss_preserves_ruby_and_restores_cfi() {
    let epub_dir = require_generated_dir(Some("epubs"));

    let root = std::env::temp_dir().join(format!("omniview_epub_suite_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host.clone(), sink.clone()).expect("engine");

    // 1. Standard multi-chapter EPUB + TOC + embedded PNG + CFI persistence across restart
    let std_uri =
        uri_from_local_path(&epub_dir.join("standard_multichapter.epub")).expect("std uri");
    let std_doc = engine.doc_open(std_uri.as_str()).expect("open std epub");
    assert_eq!(std_doc.viewer_kind, "epub");
    assert!(std_doc.capabilities.outline);
    assert!(std_doc.capabilities.search);
    assert!(std_doc.capabilities.text_extract);
    let book = engine
        .epub_get_book_info(std_doc.doc_id)
        .expect("book info");
    assert_eq!(book.title, "OmniView Engineering Handbook");
    assert_eq!(book.spine_count, 4);
    assert!(book.total_spine_bytes > 0);
    assert!(book.spine.iter().all(|s| s.byte_len > 0));
    assert!(book.toc.len() >= 4);

    // Full-book search via epub.search
    let search_val = engine
        .doc_invoke(
            std_doc.doc_id,
            "epub.search",
            serde_json::json!({ "query": "Pagination", "case_sensitive": false }),
            0,
        )
        .expect("epub search");
    let search_res: omniview_viewer_epub::EpubSearchResponse =
        serde_json::from_value(search_val).expect("decode search response");
    assert!(!search_res.hits.is_empty());
    assert_eq!(search_res.hits[0].spine_index, 1);

    // Bookmark persistence + preview hydration
    let bm = engine
        .doc_upsert_bookmark(
            std_doc.doc_id,
            None,
            "Ch3 Checkpoint".to_string(),
            AnchorCoordinate::EpubCfi {
                spine_index: 2,
                cfi: "epubcfi(/6/6!/4/1)".to_string(),
            },
        )
        .expect("upsert epub bookmark");
    assert!(!bm.stale);
    let bm_preview = bm.preview.as_deref().unwrap_or("");
    assert!(bm_preview.contains("Paragraph A for CFI checkpoint testing"));
    // Excerpt only: the shell formats any surrounding text from its own dictionaries.
    assert!(!bm_preview.contains(" — "));

    let ch1 = engine
        .epub_read_chapter(std_doc.doc_id, 0)
        .expect("read ch1");
    assert!(ch1
        .html
        .contains("omniview-epub://res/OEBPS/images/cover.png"));
    assert!(ch1
        .html
        .contains("#ov-epub-link:OEBPS/text/ch2.xhtml#sec-latency"));
    let (cover_png, mime) = engine
        .epub_read_resource(std_doc.doc_id, "OEBPS/images/cover.png")
        .expect("cover png");
    assert_eq!(mime, "image/png");
    assert!(cover_png.starts_with(b"\x89PNG\r\n\x1a\n"));

    // Chapter parts (ADR-006): only spine items, only known parts, never outside the archive;
    // without `ov=` the same path is still the raw archive resource.
    let route = |path: &str, query: Option<&str>| {
        engine
            .read_epub_asset_path(&format!("/{}/{path}", std_doc.doc_id), query)
            .expect("epub route")
    };
    let body_part = route(&ch1.href, Some("ov=body")).expect("body part");
    assert_eq!(body_part.mime, "text/html; charset=utf-8");
    assert_eq!(&*body_part.bytes, ch1.html.as_bytes());
    assert_eq!(
        route(&ch1.href, Some("ov=css")).expect("css part").mime,
        "text/css; charset=utf-8"
    );
    assert!(route("OEBPS/images/cover.png", Some("ov=body")).is_err());
    assert!(route(&ch1.href, Some("ov=script")).is_err());
    assert!(route("../../etc/passwd", Some("ov=body")).is_err());
    let raw = route(&ch1.href, None).expect("raw chapter resource");
    assert_eq!(raw.mime, "application/xhtml+xml");
    assert_ne!(&*raw.bytes, ch1.html.as_bytes());

    let legacy_loc = engine
        .epub_resolve_cfi(std_doc.doc_id, "epubcfi(/6/6!/4/2)")
        .expect("resolve legacy cfi");
    assert!(!legacy_loc.stale);
    assert_eq!((legacy_loc.spine_index, legacy_loc.block_index), (2, 2));
    assert!(legacy_loc.migrated_cfi.is_some());

    let stale_loc = engine
        .epub_resolve_cfi(std_doc.doc_id, "epubcfi(/6/999!/4/2)")
        .expect("resolve stale cfi");
    assert!(stale_loc.stale);

    let search_hit = &search_res.hits[0];
    let cfi = AnchorCoordinate::EpubCfi {
        spine_index: search_hit.spine_index as u32,
        cfi: search_hit.cfi.clone(),
    };
    engine
        .doc_save_reading_state(
            std_doc.doc_id,
            first_action(&engine),
            Some(cfi.clone()),
            1.0,
            None,
        )
        .expect("save cfi");
    engine.doc_close(std_doc.doc_id).expect("close std");

    // 2. Malicious XSS & zip-slip EPUB
    let xss_uri = uri_from_local_path(&epub_dir.join("malicious_xss.epub")).expect("xss uri");
    let xss_doc = engine.doc_open(xss_uri.as_str()).expect("open xss epub");
    let xss_ch = engine
        .epub_read_chapter(xss_doc.doc_id, 0)
        .expect("read xss ch1");
    let lower = xss_ch.html.to_ascii_lowercase();
    assert!(!lower.contains("<script"));
    assert!(!lower.contains("onerror"));
    assert!(!lower.contains("<iframe"));
    assert!(!lower.contains("javascript:"));
    assert!(!lower.contains("tracker.example"));
    assert!(!lower.contains("etc/passwd"));
    assert!(xss_ch
        .html
        .contains("Normal sanitized paragraph content must still appear cleanly."));
    assert!(engine
        .epub_read_resource(xss_doc.doc_id, "../../etc/passwd")
        .is_err());
    engine.doc_close(xss_doc.doc_id).expect("close xss");

    // 3. Vertical RTL CJK Ruby EPUB
    let vert_uri = uri_from_local_path(&epub_dir.join("vertical_ruby_cjk.epub")).expect("vert uri");
    let vert_doc = engine.doc_open(vert_uri.as_str()).expect("open vert epub");
    let vert_info = engine
        .epub_get_book_info(vert_doc.doc_id)
        .expect("vert info");
    assert_eq!(vert_info.page_progression, "rtl");
    // No root styling: the shell infers vertical writing from RTL progression + CJK language.
    assert_eq!(vert_info.writing_mode_hint, None);
    let vert_ch = engine
        .epub_read_chapter(vert_doc.doc_id, 0)
        .expect("read vert ch1");
    assert!(vert_ch.html.contains("<ruby>"));
    assert!(vert_ch.html.contains("<rt>"));
    engine.doc_close(vert_doc.doc_id).expect("close vert");

    // 4. Corrupted EPUB error & Recent Files isolation
    let bad_uri = uri_from_local_path(&epub_dir.join("corrupted.epub")).expect("bad uri");
    let err = engine
        .doc_open(bad_uri.as_str())
        .expect_err("corrupted epub must fail");
    assert_eq!(err.code, omniview_core::ErrorCode::CorruptedDocument);
    let recent = engine.doc_list_recent(20).expect("recent");
    assert!(!recent.iter().any(|r| r.display_name == "corrupted.epub"));

    // 5. Rich technical EPUB (IDPF font obfuscation, publisher CSS scoping, inline SVG, cover, multi-token nav)
    let rich_path = epub_dir.join("oreilly_style_rich.epub");
    assert!(
        rich_path.is_file(),
        "missing smoke fixture {}",
        rich_path.display()
    );
    {
        let rich_uri = uri_from_local_path(&rich_path).expect("rich uri");
        let rich_doc = engine.doc_open(rich_uri.as_str()).expect("open rich epub");
        let rich_info = engine
            .epub_get_book_info(rich_doc.doc_id)
            .expect("rich info");
        assert_eq!(rich_info.author, "Ada Lovelace, Grace Hopper");
        assert_eq!(rich_info.publisher, "O'Reilly Technical QA");
        assert_eq!(
            rich_info.cover_href.as_deref(),
            Some("OEBPS/images/cover.png")
        );
        assert!(rich_info
            .toc
            .iter()
            .any(|t| t.title == "Part I · Foundations"));
        assert!(rich_info
            .toc
            .iter()
            .any(|t| t.title == "Chapter 1: Rich Formatting"));

        let rich_ch = engine
            .epub_read_chapter(rich_doc.doc_id, 0)
            .expect("read rich ch1");
        assert!(rich_ch.css.contains("@layer ov-epub-pub"));
        assert!(rich_ch.css.contains(".ov-epub-publisher .callout"));
        assert!(rich_ch
            .css
            .contains("omniview-epub://res/OEBPS/fonts/book.woff2"));
        assert!(!rich_ch.css.contains("tracker.example"));
        assert!(rich_ch.html.contains("class=\"callout\""));
        assert!(rich_ch.html.contains("<svg"));

        let (font_bytes, font_mime) = engine
            .epub_read_resource(rich_doc.doc_id, "OEBPS/fonts/book.woff2")
            .expect("deobfuscated font");
        assert_eq!(font_mime, "font/woff2");
        assert!(font_bytes.starts_with(b"wOF2"));
        engine.doc_close(rich_doc.doc_id).expect("close rich");
    }

    // 6. Writing-mode / direction signals declared by the publication itself
    let layout_hints = |name: &str| -> (String, Option<String>, Option<String>) {
        let path = epub_dir.join(name);
        assert!(path.is_file(), "missing smoke fixture {}", path.display());
        let uri = uri_from_local_path(&path).expect("hint uri");
        let doc = engine.doc_open(uri.as_str()).expect("open hint epub");
        let info = engine.epub_get_book_info(doc.doc_id).expect("hint info");
        engine.doc_close(doc.doc_id).expect("close hint epub");
        (
            info.page_progression,
            info.writing_mode_hint,
            info.direction_hint,
        )
    };
    assert_eq!(
        layout_hints("rtl_arabic_horizontal.epub"),
        ("rtl".to_string(), None, Some("rtl".to_string()))
    );
    assert_eq!(
        layout_hints("ebpaj_vertical_ja.epub"),
        ("rtl".to_string(), Some("vertical-rl".to_string()), None)
    );
    assert_eq!(
        layout_hints("ebpaj_horizontal_ja.epub"),
        ("ltr".to_string(), Some("horizontal-tb".to_string()), None)
    );
    assert_eq!(
        layout_hints("vertical_lr_cjk.epub"),
        ("ltr".to_string(), Some("vertical-lr".to_string()), None)
    );

    // 7. Malformed / hostile publisher CSS: chapter still loads and nothing remote survives
    let hostile_path = epub_dir.join("hostile_css.epub");
    assert!(
        hostile_path.is_file(),
        "missing smoke fixture {}",
        hostile_path.display()
    );
    {
        let hostile_uri = uri_from_local_path(&hostile_path).expect("hostile uri");
        let hostile_doc = engine
            .doc_open(hostile_uri.as_str())
            .expect("open hostile epub");
        let ch = engine
            .epub_read_chapter(hostile_doc.doc_id, 0)
            .expect("unterminated CSS blocks must not fail the chapter");
        assert!(ch.html.contains("Hostile CSS chapter still renders."));
        assert!(
            !ch.css.contains("tracker.example"),
            "css leaked: {}",
            ch.css
        );
        assert!(
            !ch.html.contains("tracker.example"),
            "html leaked: {}",
            ch.html
        );
        assert!(ch.css.contains("omniview-epub://res/OEBPS/images/ok.png"));
        assert!(ch.css.contains("color: #b91c1c;"));
        assert!(ch.css.contains("font-family: \"ov-epub-宋体\", 宋体;"));
        engine.doc_close(hostile_doc.doc_id).expect("close hostile");
    }

    // 8. Publisher cascade: root attributes, scaled sizes, alternate/print sheets, namespaces
    let cascade_path = epub_dir.join("publisher_cascade.epub");
    assert!(
        cascade_path.is_file(),
        "missing smoke fixture {}",
        cascade_path.display()
    );
    {
        let cascade_uri = uri_from_local_path(&cascade_path).expect("cascade uri");
        let cascade_doc = engine
            .doc_open(cascade_uri.as_str())
            .expect("open cascade epub");
        let ch = engine
            .epub_read_chapter(cascade_doc.doc_id, 0)
            .expect("read cascade ch1");
        assert_eq!(ch.root.html.class.as_deref(), Some("book"));
        assert_eq!(ch.root.html.lang.as_deref(), Some("en"));
        assert_eq!(ch.root.body.class.as_deref(), Some("novel"));
        // Inline root style: scaled to the reader's size, `!important` dropped.
        assert_eq!(
            ch.root.body.style.as_deref(),
            Some("font-size: calc(1 * var(--ov-epub-fs, 16px));")
        );
        let css = &ch.css;
        assert!(
            css.contains(".ov-epub-publisher ov-html { font-size: 62.5%; }"),
            "{css}"
        );
        assert!(css.contains(
            ".ov-epub-publisher ov-body.novel { font-size: calc(1.6 * var(--ov-epub-rem, 1rem)); line-height: calc(1.125 * var(--ov-epub-fs, 16px)); }"
        ));
        assert!(css
            .contains("h1 { font-size: calc(2 * var(--ov-epub-fs, 16px)); text-align: center; }"));
        assert!(css.contains(".ov-epub-publisher :is(h2, h3).subtitle"));
        assert!(css.contains(r#".ov-epub-publisher aside[epub\:type~="footnote"]"#));
        assert!(css.contains("list-style-type: square;"));
        assert!(css.contains("line-height: 1.1 !important;"));
        assert!(css.contains("@media print {"));
        assert!(
            !css.contains("#dddddd"),
            "alternate stylesheet leaked: {css}"
        );
        assert!(ch.html.contains("epub:type=\"footnote\""));
        engine.doc_close(cascade_doc.doc_id).expect("close cascade");
    }

    // 8b. Media A/V EPUB: opens cleanly, serves chapters, strips autoplay & remote media, serves poster PNG
    let media_path = epub_dir.join("media_av_sample.epub");
    assert!(
        media_path.is_file(),
        "missing smoke fixture {}",
        media_path.display()
    );
    {
        let media_uri = uri_from_local_path(&media_path).expect("media uri");
        let media_doc = engine
            .doc_open(media_uri.as_str())
            .expect("open media epub");
        let media_ch = engine
            .epub_read_chapter(media_doc.doc_id, 0)
            .expect("read media ch1");
        assert!(media_ch.html.contains("<audio"));
        assert!(media_ch.html.contains("<video"));
        assert!(!media_ch.html.contains("autoplay="));
        let (poster, poster_mime) = engine
            .epub_read_resource(media_doc.doc_id, "OEBPS/media/poster.png")
            .expect("poster png");
        assert_eq!(poster_mime, "image/png");
        assert!(poster.starts_with(b"\x89PNG"));
        let media_ch2 = engine
            .epub_read_chapter(media_doc.doc_id, 1)
            .expect("read media ch2");
        assert!(!media_ch2.html.contains("tracker.example"));
        engine
            .doc_close(media_doc.doc_id)
            .expect("close media epub");
    }

    // 8c. Image-spine pre-paginated RTL manga EPUB
    let comic_path = epub_dir.join("image_spine_comic.epub");
    assert!(
        comic_path.is_file(),
        "missing smoke fixture {}",
        comic_path.display()
    );
    {
        let comic_uri = uri_from_local_path(&comic_path).expect("comic uri");
        let comic_doc = engine
            .doc_open(comic_uri.as_str())
            .expect("open comic epub");
        let comic_info = engine
            .epub_get_book_info(comic_doc.doc_id)
            .expect("comic info");
        assert_eq!(comic_info.rendition_layout, "pre-paginated");
        assert_eq!(comic_info.page_progression, "rtl");
        let p0 = engine
            .epub_read_chapter(comic_doc.doc_id, 0)
            .expect("read comic page 0");
        assert!(p0.html.contains(r#"class="ov-epub-image-spine""#));
        assert!(p0
            .html
            .contains("omniview-epub://res/OEBPS/images/page1.png"));
        let (p0_bytes, p0_mime) = engine
            .epub_read_resource(comic_doc.doc_id, "OEBPS/images/page1.png")
            .expect("comic page1 png");
        assert_eq!(p0_mime, "image/png");
        assert!(p0_bytes.starts_with(b"\x89PNG"));
        engine
            .doc_close(comic_doc.doc_id)
            .expect("close comic epub");
    }

    // 8d. EPUB 2.0 + NCX-only TOC + Shift_JIS chapter decoding
    let epub2_path = epub_dir.join("epub2_ncx_legacy.epub");
    assert!(
        epub2_path.is_file(),
        "missing smoke fixture {}",
        epub2_path.display()
    );
    {
        let epub2_uri = uri_from_local_path(&epub2_path).expect("epub2 uri");
        let epub2_doc = engine.doc_open(epub2_uri.as_str()).expect("open epub2");
        let epub2_info = engine
            .epub_get_book_info(epub2_doc.doc_id)
            .expect("epub2 info");
        assert_eq!(epub2_info.epub_version, "2.0");
        assert_eq!(epub2_info.toc.len(), 1);
        assert_eq!(epub2_info.toc[0].title, "Legacy Chapter One");
        let epub2_ch = engine
            .epub_read_chapter(epub2_doc.doc_id, 0)
            .expect("read epub2 shift_jis ch0");
        assert!(epub2_ch.html.contains("日本語シフトJIS章テスト"));
        engine.doc_close(epub2_doc.doc_id).expect("close epub2");
    }

    // 9. Reopen standard EPUB on fresh engine instance -> CFI v2 & exact character offset restored
    drop(engine);
    let engine2 = new_engine(host, sink).expect("reinit");
    let reopened = engine2.doc_open(std_uri.as_str()).expect("reopen std");
    assert_eq!(reopened.last_anchor, Some(cfi.clone()));
    let resolved_after_restart = engine2
        .epub_resolve_cfi(reopened.doc_id, &search_hit.cfi)
        .expect("resolve restarted cfi");
    assert!(!resolved_after_restart.stale);
    assert_eq!(resolved_after_restart.spine_index, search_hit.spine_index);
    assert_eq!(resolved_after_restart.block_index, search_hit.block_index);
    assert_eq!(
        resolved_after_restart.char_offset,
        Some(search_hit.char_offset)
    );
    let reopened_ch = engine2
        .epub_read_chapter(reopened.doc_id, resolved_after_restart.spine_index)
        .expect("read reopened chapter");
    let raw_blocks = omniview_viewer_epub::search::extract_raw_block_texts(&reopened_ch.html);
    let (_, block_plain) = raw_blocks
        .iter()
        .find(|(idx, _)| *idx == resolved_after_restart.block_index)
        .expect("reopened target block exists");
    let byte_off = omniview_viewer_epub::cfi::utf16_offset_to_byte_index(
        block_plain,
        resolved_after_restart.char_offset.unwrap_or(0),
    );
    assert!(
        block_plain[byte_off..]
            .to_lowercase()
            .starts_with(&search_hit.match_text.to_lowercase()),
        "expected '{}' at utf-16 offset {:?} in '{}'",
        search_hit.match_text,
        resolved_after_restart.char_offset,
        block_plain
    );
    engine2.doc_close(reopened.doc_id).expect("close reopened");

    drop(engine2);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn validates_pdf_plugin_lifecycle_rejects_corrupted_pdfs_and_persists_anchor() {
    let pdf_dir = require_generated_dir(Some("pdfs"));

    let root = std::env::temp_dir().join(format!("omniview_pdf_suite_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host.clone(), sink.clone()).expect("engine");

    assert!(!engine.plugin_status(PDFIUM_PLUGIN_ID).installed);

    // Corrupted PDFs fail cleanly before entering Recent Files
    for bad_name in ["corrupted_header.pdf", "corrupted_xref.pdf"] {
        let bad_uri = uri_from_local_path(&pdf_dir.join(bad_name)).expect("bad pdf uri");
        let err = engine
            .doc_open(bad_uri.as_str())
            .expect_err("corrupted pdf must fail");
        assert_eq!(err.code, omniview_core::ErrorCode::CorruptedDocument);
    }
    let recent = engine.doc_list_recent(20).expect("list recent");
    assert!(!recent.iter().any(|r| r.display_name.contains("corrupted")));

    // Valid 5p & 500p PDFs open safely in PendingPlugin mode without crashing when PDFium is absent
    let std_uri = uri_from_local_path(&pdf_dir.join("standard_5p.pdf")).expect("5p uri");
    let doc_5p = engine.doc_open(std_uri.as_str()).expect("open 5p pdf");
    assert_eq!(doc_5p.viewer_kind, "pdf");
    assert!(doc_5p.capabilities.outline);
    assert!(doc_5p.capabilities.search);
    let info_5p = engine.pdf_get_info(doc_5p.doc_id).expect("5p info");
    assert!(!info_5p.plugin_installed);

    let anchor = AnchorCoordinate::PdfPageRect {
        page_index: 3,
        x: 0.0,
        y: 0.0,
        w: 1.0,
        h: 1.0,
    };
    engine
        .doc_save_reading_state(
            doc_5p.doc_id,
            first_action(&engine),
            Some(anchor.clone()),
            1.25,
            None,
        )
        .expect("save pdf anchor");
    engine.doc_close(doc_5p.doc_id).expect("close 5p");

    let large_path = pdf_dir.join("large_500p.pdf");
    if large_path.exists() {
        let lg_uri = uri_from_local_path(&large_path).expect("500p uri");
        let doc_lg = open_within_budget(&engine, lg_uri.as_str());
        engine.doc_close(doc_lg.doc_id).expect("close 500p");
    }

    // Reopen on fresh engine instance verifies PdfPageRect restoration
    drop(engine);
    let engine2 = new_engine(host, sink).expect("reinit");
    let reopened = engine2.doc_open(std_uri.as_str()).expect("reopen 5p");
    assert_eq!(reopened.last_anchor, Some(anchor));
    engine2.doc_close(reopened.doc_id).expect("close reopened");

    drop(engine2);
    let _ = fs::remove_dir_all(&root);
}

struct BundledTestHost {
    root: PathBuf,
    bundled_dir: PathBuf,
}

impl PlatformHost for BundledTestHost {
    fn platform_kind(&self) -> PlatformKind {
        PlatformKind::Windows
    }
    fn form_factor(&self) -> FormFactor {
        FormFactor::Desktop
    }
    fn plugin_policy(&self) -> PluginPolicy {
        PluginPolicy::DynamicDownload
    }
    fn device_id(&self) -> &str {
        "test-win-bundled-device"
    }
    fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("data"))
    }
    fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("cache"))
    }
    fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("plugins"))
    }
    fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
        uri_from_local_path(&self.root.join("logs"))
    }
    fn system_locale(&self) -> Option<String> {
        Some("en".into())
    }
    fn secure_store_get(&self, _key: &str) -> Result<Option<String>, AppError> {
        Ok(None)
    }
    fn secure_store_set(&self, _key: &str, _value: &str) -> Result<(), AppError> {
        Ok(())
    }
    fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
        Vec::new()
    }
    fn bundled_resource_dir_uri(&self) -> Result<Option<ResourceUri>, AppError> {
        Ok(Some(uri_from_local_path(&self.bundled_dir)?))
    }
}

#[test]
#[ignore = "Release PDFium overview asset benchmark"]
fn bench_overview_assets() {
    let root = std::env::temp_dir().join(format!("omniview_overview_{}", Uuid::new_v4()));
    fs::create_dir(&root).unwrap();
    let engine = new_engine(
        Arc::new(BundledTestHost {
            root: root.clone(),
            bundled_dir: Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../apps/desktop/src-tauri/resources"),
        }),
        Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    )
    .unwrap();
    let uri =
        uri_from_local_path(&require_generated_dir(Some("pdfs")).join("overview_mixed_500p.pdf"))
            .unwrap();
    let doc = engine.doc_open(uri.as_str()).unwrap();
    assert_eq!(engine.pdf_get_info(doc.doc_id).unwrap().page_count, 500);
    let page = |index, query: &str| {
        engine
            .read_doc_asset(doc.doc_id, &format!("page/{index}"), Some(query), 0)
            .unwrap()
            .bytes
    };
    let ms = |start: Instant| start.elapsed().as_secs_f64() * 1000.0;
    let start = Instant::now();
    let original = page(0, "scale=1.50&pri=high");
    let baseline = ms(start);
    let start = Instant::now();
    let mut bytes = 0;
    for i in 0..6 {
        let thumbnail = page(i, "scale=0.25&pri=low");
        assert!(!thumbnail.is_empty());
        bytes += thumbnail.len();
    }
    let batch = ms(start);
    let start = Instant::now();
    let target = page(499, "scale=1.50&pri=high");
    let hd = ms(start);
    assert!(Arc::ptr_eq(&original, &page(0, "scale=1.50&pri=high")));
    println!(
        "OV_OVERVIEW_JSON={}",
        serde_json::json!({"baseline_ms":baseline,"six_low_ms":batch,"six_bytes":bytes,"target_ms":hd,"two_hd_bytes":original.len()+target.len()})
    );
    engine.doc_close(doc.doc_id).unwrap();
    drop(engine);
    let _ = fs::remove_dir_all(root);
}

#[test]
fn renders_real_pdf_pages_extracts_text_and_searches_when_bundled_pdfium_present() {
    let workspace_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root")
        .to_path_buf();
    let res_dir = workspace_root
        .join("apps")
        .join("desktop")
        .join("src-tauri")
        .join("resources");
    let pdf_dir = require_generated_dir(Some("pdfs"));
    assert!(
        pdf_dir.join("standard_5p.pdf").is_file(),
        "missing smoke fixture standard_5p.pdf"
    );
    if !res_dir
        .join(PluginManager::pdfium_entry_filename())
        .is_file()
    {
        return;
    }

    let root = std::env::temp_dir().join(format!("omniview_real_pdfium_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(BundledTestHost {
        root: root.clone(),
        bundled_dir: res_dir,
    });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink.clone()).expect("engine");

    let status = engine.plugin_status(PDFIUM_PLUGIN_ID);
    assert!(status.installed, "bundled pdfium must be discovered");
    assert!(status.entry_ready);

    let std_uri = uri_from_local_path(&pdf_dir.join("standard_5p.pdf")).expect("5p uri");
    let doc_5p = engine.doc_open(std_uri.as_str()).expect("open standard_5p");
    let info_5p = engine.pdf_get_info(doc_5p.doc_id).expect("pdf info");
    assert!(info_5p.plugin_installed);
    assert_eq!(info_5p.page_count, 5);
    assert_eq!(info_5p.outline.len(), 5);

    let (png, mime) = engine
        .pdf_render_page(doc_5p.doc_id, 0, 1.0, 0)
        .expect("render page 0");
    assert_eq!(mime, "image/png");
    assert!(png.starts_with(b"\x89PNG\r\n\x1a\n"));
    assert!(png.len() > 1000);

    let spans = engine
        .pdf_get_page_text(doc_5p.doc_id, 0)
        .expect("extract page 0 text");
    let joined: String = spans.iter().map(|s| s.text.as_str()).collect();
    assert!(
        joined.contains("OmniViewSearchToken"),
        "unexpected page text: {joined}"
    );

    engine
        .pdf_search(doc_5p.doc_id, "OmniViewSearchToken".into(), false, 9901)
        .expect("start pdf search");
    let mut hit_count = 0usize;
    wait_until(|| {
        hit_count = sink
            .events
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .filter_map(|e| match e {
                EngineEvent::SearchHitBatch {
                    request_id: 9901,
                    anchors,
                    ..
                } => Some(anchors.len()),
                _ => None,
            })
            .sum();
        hit_count >= 5
    });
    assert!(
        hit_count >= 5,
        "expected hits across 5 pages, got {hit_count}"
    );
    // Verify PDF-P0: 90-degree rotation swaps PNG dimensions (portrait 612x792 -> landscape)
    let (rot_png, _) = engine
        .pdf_render_page_with_options(
            doc_5p.doc_id,
            PdfRenderRequest {
                page_index: 0,
                scale: 1.0,
                rotation_deg: 90,
                crop: None,
                priority: RenderPriority::High,
                lossless: false,
            },
            0,
        )
        .expect("render rotated page 0");
    assert!(rot_png.starts_with(b"\x89PNG\r\n\x1a\n"));
    let rot_w = u32::from_be_bytes([rot_png[16], rot_png[17], rot_png[18], rot_png[19]]);
    let rot_h = u32::from_be_bytes([rot_png[20], rot_png[21], rot_png[22], rot_png[23]]);
    assert!(
        rot_w > rot_h,
        "90-deg rotated portrait page must have width > height, got {rot_w}x{rot_h}"
    );

    // Verify PDF-P0 Scheme A: high-zoom cropped viewport tile (5.0x scale, 50%x50% region)
    let (crop_png, _) = engine
        .pdf_render_page_with_options(
            doc_5p.doc_id,
            PdfRenderRequest {
                page_index: 0,
                scale: 5.0,
                rotation_deg: 0,
                crop: Some(omniview_viewer_pdf::PdfRenderCrop {
                    x: 0.0,
                    y: 0.0,
                    w: 0.5,
                    h: 0.5,
                }),
                priority: RenderPriority::High,
                lossless: false,
            },
            0,
        )
        .expect("render Scheme A cropped tile");
    assert!(crop_png.starts_with(b"\x89PNG\r\n\x1a\n"));
    let crop_w = u32::from_be_bytes([crop_png[16], crop_png[17], crop_png[18], crop_png[19]]);
    let crop_h = u32::from_be_bytes([crop_png[20], crop_png[21], crop_png[22], crop_png[23]]);
    assert!(
        (1500..=1560).contains(&crop_w) && (1950..=2010).contains(&crop_h),
        "expected ~1530x1980 cropped tile at 5x, got {crop_w}x{crop_h}"
    );

    // Verify PDF-P1: auto margin trim content box trims blank page margins safely
    let cbox = engine
        .pdf_get_page_content_box(doc_5p.doc_id, 0)
        .expect("compute content box");
    assert!(
        cbox.x > 0.02 && cbox.w < 0.96 && cbox.h < 0.96,
        "expected trimmed margins on synthetic page 0, got {cbox:?}"
    );

    engine.doc_close(doc_5p.doc_id).expect("close 5p");

    // Verify PDF-P0: GoTo Action outline resolution + annotation rendering
    let action_path = pdf_dir.join("action_outline_annot.pdf");
    if action_path.is_file() {
        let act_uri = uri_from_local_path(&action_path).expect("action pdf uri");
        let doc_act = engine.doc_open(act_uri.as_str()).expect("open action pdf");
        let info_act = engine.pdf_get_info(doc_act.doc_id).expect("action info");
        let pages: Vec<Option<u32>> = info_act.outline.iter().map(|o| o.page_index).collect();
        assert_eq!(
            pages,
            vec![Some(0), Some(1), Some(2), Some(3)],
            "GoTo Action outline bookmarks must resolve exact page indices"
        );
        let (annot_png, _) = engine
            .pdf_render_page(doc_act.doc_id, 0, 1.0, 0)
            .expect("render annotated page 0");
        assert!(annot_png.starts_with(b"\x89PNG\r\n\x1a\n"));
        engine.doc_close(doc_act.doc_id).expect("close action pdf");
    }

    // Verify PDF-P0: password-protected PDF lock -> wrong password -> unlock -> render
    let enc_path = pdf_dir.join("encrypted_rc4.pdf");
    if enc_path.is_file() {
        let enc_uri = uri_from_local_path(&enc_path).expect("enc pdf uri");
        let doc_enc = engine
            .doc_open(enc_uri.as_str())
            .expect("open encrypted pdf");
        let locked_info = engine.pdf_get_info(doc_enc.doc_id).expect("locked info");
        assert!(locked_info.plugin_installed);
        assert!(
            locked_info.password_required,
            "encrypted PDF must request password"
        );
        assert_eq!(locked_info.page_count, 0);

        let wrong_err = engine
            .pdf_unlock(doc_enc.doc_id, "wrong-pass")
            .expect_err("wrong password must fail");
        assert_eq!(wrong_err.code, omniview_core::ErrorCode::PermissionDenied);

        let unlocked = engine
            .pdf_unlock(doc_enc.doc_id, "omniview123")
            .expect("unlock with valid user password");
        assert!(!unlocked.password_required);
        assert_eq!(unlocked.page_count, 1);

        let spans = engine
            .pdf_get_page_text(doc_enc.doc_id, 0)
            .expect("extract unlocked text");
        let text: String = spans.iter().map(|s| s.text.as_str()).collect();
        assert!(
            text.contains("Unlocked OmniView Encrypted PDF"),
            "unexpected unlocked text: {text}"
        );
        engine
            .doc_close(doc_enc.doc_id)
            .expect("close encrypted pdf");
    }

    // Verify PDF-P2: page labels, document metadata, internal/external links, rich search
    let acad_path = pdf_dir.join("academic_links_labels.pdf");
    if acad_path.is_file() {
        let acad_uri = uri_from_local_path(&acad_path).expect("acad uri");
        let doc_acad = engine
            .doc_open(acad_uri.as_str())
            .expect("open academic pdf");
        let info_acad = engine.pdf_get_info(doc_acad.doc_id).expect("academic info");
        let labels: Vec<Option<String>> = info_acad.pages.iter().map(|p| p.label.clone()).collect();
        assert_eq!(
            labels,
            vec![
                Some("i".into()),
                Some("ii".into()),
                Some("1".into()),
                Some("2".into())
            ]
        );
        assert_eq!(info_acad.metadata.author.as_deref(), Some("OmniView QA"));
        assert_eq!(info_acad.metadata.pdf_version.as_deref(), Some("1.4"));
        assert_eq!(info_acad.outline.len(), 2);
        assert_eq!(info_acad.outline[0].level, 1);
        assert_eq!(info_acad.outline[1].level, 2);

        let links = engine
            .pdf_get_page_links(doc_acad.doc_id, 0)
            .expect("extract page 0 links");
        assert!(
            links.iter().any(|l| matches!(
                l.target,
                omniview_viewer_pdf::PdfLinkTarget::InternalPage { page_index: 3, .. }
            )),
            "expected internal link to page 3, got {links:?}"
        );
        assert!(
            links.iter().any(|l| matches!(
                &l.target,
                omniview_viewer_pdf::PdfLinkTarget::ExternalUri { uri } if uri == "https://example.com/omniview"
            )),
            "expected external URI link, got {links:?}"
        );

        let rich_all = engine
            .pdf_search_detailed(doc_acad.doc_id, "TokenAlpha".into(), false, false, 9910)
            .expect("search insensitive");
        assert_eq!(rich_all.total_matches, 5);
        assert!(!rich_all.matches[0].snippet_match.is_empty());

        let rich_exact = engine
            .pdf_search_detailed(doc_acad.doc_id, "TokenAlpha".into(), true, true, 9911)
            .expect("search case+whole");
        assert_eq!(
            rich_exact.total_matches, 3,
            "case+whole-word should skip tokenalpha and TokenAlphaWhole"
        );

        engine
            .doc_close(doc_acad.doc_id)
            .expect("close academic pdf");
    }

    let large_path = pdf_dir.join("large_500p.pdf");
    if large_path.is_file() {
        let lg_uri = uri_from_local_path(&large_path).expect("500p uri");
        let doc_lg = open_within_budget(&engine, lg_uri.as_str());
        let info_lg = engine.pdf_get_info(doc_lg.doc_id).expect("500p info");
        assert_eq!(info_lg.page_count, 500);
        let (last_png, last_mime) = engine
            .pdf_render_page(doc_lg.doc_id, 499, 0.5, 0)
            .expect("render page 499");
        assert_eq!(last_mime, "image/png");
        assert!(last_png.starts_with(b"\x89PNG\r\n\x1a\n"));
        engine.doc_close(doc_lg.doc_id).expect("close 500p");
    }

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn opens_python_generated_office_files_rejects_corrupted_and_persists_anchors() {
    let office_dir = require_generated_dir(Some("offices"));

    let root = std::env::temp_dir().join(format!("omniview_office_suite_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host.clone(), sink.clone()).expect("engine");

    // 1. Corrupted Office files fail cleanly and never enter Recent Files
    for bad in [
        "corrupted.xlsx",
        "corrupted_first_sheet.xlsx",
        "corrupted.docx",
    ] {
        let bad_uri = uri_from_local_path(&office_dir.join(bad)).expect("bad uri");
        let err = engine
            .doc_open(bad_uri.as_str())
            .expect_err("corrupted office must fail");
        assert_eq!(err.code, omniview_core::ErrorCode::CorruptedDocument);
    }
    let recent = engine.doc_list_recent(20).expect("list recent");
    assert!(!recent.iter().any(|r| r.display_name.contains("corrupted")));

    // 2. Workbook & SpreadsheetCell anchor persistence
    let xlsx_uri = uri_from_local_path(&office_dir.join("workbook_sample.xlsx")).expect("xlsx uri");
    let xlsx_doc = engine.doc_open(xlsx_uri.as_str()).expect("open xlsx");
    assert_eq!(xlsx_doc.viewer_kind, "office");
    let x_info = engine.office_get_info(xlsx_doc.doc_id).expect("xlsx info");
    assert_eq!(x_info.sheets.len(), 2);
    let r0 = engine
        .office_sheet_range(xlsx_doc.doc_id, 0, 0, 10, 0, 10)
        .expect("sheet range");
    assert_eq!(r0.rows[1][1], "财务概览");
    let cell_anchor = AnchorCoordinate::SpreadsheetCell {
        sheet: "Metrics".into(),
        row: 2,
        col: 1,
    };
    engine
        .doc_save_reading_state(
            xlsx_doc.doc_id,
            first_action(&engine),
            Some(cell_anchor.clone()),
            1.0,
            None,
        )
        .expect("save cell anchor");
    engine.doc_close(xlsx_doc.doc_id).expect("close xlsx");

    // 3. Large 100k XLSX windowed range
    let large_xlsx = office_dir.join("large_100k.xlsx");
    if large_xlsx.is_file() {
        let lg_uri = uri_from_local_path(&large_xlsx).expect("100k uri");
        let lg_doc = engine.doc_open(lg_uri.as_str()).expect("open 100k xlsx");
        let tail = engine
            .office_sheet_range(lg_doc.doc_id, 0, 99_990, 10, 0, 6)
            .expect("read tail window");
        assert_eq!(tail.total_rows, 100_000);
        assert_eq!(tail.rows.len(), 10);
        assert_eq!(tail.rows[9][1], "ITEM-100000");
        engine.doc_close(lg_doc.doc_id).expect("close 100k xlsx");
    }

    // 4. DOCX sanitized HTML (via asset route) + lazy zero-copy media
    let docx_uri = uri_from_local_path(&office_dir.join("document_sample.docx")).expect("docx uri");
    let docx_doc = engine.doc_open(docx_uri.as_str()).expect("open docx");
    let d_info = engine.office_get_info(docx_doc.doc_id).expect("docx info");
    assert_eq!(d_info.kind, omniview_viewer_office::OfficeKind::Docx);
    let docx_asset = engine
        .read_asset_uri(&format!("/office/{}/docx-html", docx_doc.doc_id), None)
        .expect("docx-html route matched")
        .expect("docx-html bytes");
    assert_eq!(docx_asset.mime, "text/html; charset=utf-8");
    let html = std::str::from_utf8(&docx_asset.bytes).expect("utf8 docx html");
    assert!(!html.contains("<script>"));
    assert!(!html.contains("javascript:"));
    let (png, mime) = engine
        .office_read_media(docx_doc.doc_id, "img_rIdImg1")
        .expect("docx media");
    assert_eq!(mime, "image/png");
    assert!(png.starts_with(b"\x89PNG"));
    engine.doc_close(docx_doc.doc_id).expect("close docx");

    // 5. PPTX slides & OfficeParagraph anchor
    let pptx_uri = uri_from_local_path(&office_dir.join("slides_sample.pptx")).expect("pptx uri");
    let pptx_doc = engine.doc_open(pptx_uri.as_str()).expect("open pptx");
    let p_info = engine.office_get_info(pptx_doc.doc_id).expect("pptx info");
    assert_eq!(p_info.slide_count, 2);
    let slide1 = engine
        .office_get_slide(pptx_doc.doc_id, 1)
        .expect("slide 1");
    assert!(slide1.html.contains("Slide 2"));
    engine.doc_close(pptx_doc.doc_id).expect("close pptx");

    // 6. Legacy .doc boundary notice
    let doc_uri = uri_from_local_path(&office_dir.join("legacy_sample.doc")).expect("doc uri");
    let legacy_doc = engine.doc_open(doc_uri.as_str()).expect("open legacy doc");
    let l_info = engine
        .office_get_info(legacy_doc.doc_id)
        .expect("legacy info");
    assert_eq!(
        l_info.kind,
        omniview_viewer_office::OfficeKind::LegacyUnsupported
    );
    engine.doc_close(legacy_doc.doc_id).expect("close legacy");

    // 7. Rich Office fixtures: XLSX styles/merges/formulas/freeze/hidden + DOCX layout/tables/notes + PPTX SVG/notes + searches
    let rich_xlsx = office_dir.join("workbook_rich.xlsx");
    if rich_xlsx.is_file() {
        let rich_xlsx_uri = uri_from_local_path(&rich_xlsx).expect("rich xlsx uri");
        let r_doc = engine
            .doc_open(rich_xlsx_uri.as_str())
            .expect("open rich xlsx");
        let r_info = engine
            .office_get_info(r_doc.doc_id)
            .expect("rich xlsx info");
        assert_eq!(r_info.sheets.len(), 2);
        assert!(!r_info.sheets[0].hidden);
        assert!(r_info.sheets[1].hidden);

        let range = engine
            .office_sheet_range(r_doc.doc_id, 0, 0, 10, 0, 4)
            .expect("rich sheet range");
        assert_eq!(range.freeze_rows, 2);
        assert_eq!(range.freeze_cols, 1);
        assert!(!range.merges.is_empty());
        assert!(!range.styles.is_empty());
        assert!(range.formulas.iter().any(|f| f.formula.contains("SUM(")));

        let search_val = engine
            .doc_invoke(
                r_doc.doc_id,
                "office.search_sheet",
                serde_json::json!({ "sheet_index": 0, "query": "APAC", "max_hits": 1 }),
                0,
            )
            .expect("search_sheet");
        let hits = search_val["hits"].as_array().expect("hits array");
        assert_eq!(hits.len(), 1, "max_hits must bound returned hits");
        engine.doc_close(r_doc.doc_id).expect("close rich xlsx");
    }

    let rich_docx = office_dir.join("document_rich.docx");
    if rich_docx.is_file() {
        let rich_docx_uri = uri_from_local_path(&rich_docx).expect("rich docx uri");
        let d_doc = engine
            .doc_open(rich_docx_uri.as_str())
            .expect("open rich docx");
        let d_info = engine
            .office_get_info(d_doc.doc_id)
            .expect("rich docx info");
        assert!(d_info.docx_page_layout.is_some());
        assert!(d_info.docx_outline.len() >= 2);
        let d_asset = engine
            .read_asset_uri(&format!("/office/{}/docx-html", d_doc.doc_id), None)
            .expect("rich docx asset route")
            .expect("rich docx html bytes");
        let d_html = std::str::from_utf8(&d_asset.bytes).expect("utf8 rich docx");
        assert!(d_html.contains("colspan="));
        assert!(d_html.contains("rowspan="));
        assert!(d_html.contains("<ol>"));
        assert!(d_html.contains("ov-docx-header"));
        assert!(d_html.contains("ov-docx-footer"));
        assert!(d_html.contains("ov-docx-footnotes"));
        assert!(d_html.contains("Inserted revision."));
        assert!(!d_html.contains("Deleted old wording"));
        engine.doc_close(d_doc.doc_id).expect("close rich docx");
    }

    let rich_pptx = office_dir.join("slides_rich.pptx");
    if rich_pptx.is_file() {
        let rich_pptx_uri = uri_from_local_path(&rich_pptx).expect("rich pptx uri");
        let p_doc = engine
            .doc_open(rich_pptx_uri.as_str())
            .expect("open rich pptx");
        let p_info = engine
            .office_get_info(p_doc.doc_id)
            .expect("rich pptx info");
        assert!(p_info.canvas_width > 0.0 && p_info.canvas_height > 0.0);
        let slide0 = engine
            .office_get_slide(p_doc.doc_id, 0)
            .expect("rich slide 0");
        assert!(slide0.notes.as_deref().unwrap_or("").contains("15MB"));
        assert!(slide0.html.contains("<svg"));

        let pptx_search = engine
            .doc_invoke(
                p_doc.doc_id,
                "office.search_pptx",
                serde_json::json!({ "query": "Search Target", "limit": 10 }),
                0,
            )
            .expect("search_pptx");
        let hits = pptx_search["hits"].as_array().expect("pptx hits");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["slide_index"], 1);
        engine.doc_close(p_doc.doc_id).expect("close rich pptx");
    }

    // 8. Reopen workbook on fresh engine -> SpreadsheetCell restored
    drop(engine);
    let engine2 = new_engine(host, sink).expect("reinit");
    let reopened = engine2.doc_open(xlsx_uri.as_str()).expect("reopen xlsx");
    assert_eq!(reopened.last_anchor, Some(cell_anchor));
    engine2.doc_close(reopened.doc_id).expect("close reopened");

    drop(engine2);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn shortcut_overrides_survive_restart_and_reset() {
    let root = std::env::temp_dir().join(format!("omniview_shortcuts_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let key = "shortcuts.overrides";
    let saved = serde_json::json!({"open_file": "Ctrl+Shift+O"});
    let engine = new_engine(host.clone(), sink.clone()).unwrap();
    engine.prefs_set(key, saved.clone()).unwrap();
    drop(engine);
    let engine = new_engine(host.clone(), sink.clone()).unwrap();
    assert_eq!(engine.prefs_get(key).unwrap(), Some(saved));
    engine.prefs_set(key, serde_json::json!({})).unwrap();
    drop(engine);
    let engine = new_engine(host, sink).unwrap();
    assert_eq!(engine.prefs_get(key).unwrap(), Some(serde_json::json!({})));
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn explorer_display_prefs_survive_restart() {
    let root = std::env::temp_dir().join(format!("omniview_exp_prefs_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let key = "explorer.display_prefs";
    let saved = serde_json::json!({
        "global": { "viewMode": "grid", "density": "compact", "sortKey": "modified", "sortDesc": true, "showHidden": false },
        "perDirectory": {}
    });
    let engine = new_engine(host.clone(), sink.clone()).unwrap();
    engine.prefs_set(key, saved.clone()).unwrap();
    drop(engine);
    let engine = new_engine(host, sink).unwrap();
    assert_eq!(engine.prefs_get(key).unwrap(), Some(saved));
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn home_favorites_survive_history_clear_and_restart() {
    let root = std::env::temp_dir().join(format!("omniview_favorites_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let key = "home.favorites";
    let favorites = serde_json::json!([{
        "uri": "file:///C:/qa/sample.txt", "displayName": "sample.txt",
        "ext": "txt", "pinned": true, "addedAt": 123
    }]);
    let engine = new_engine(host.clone(), sink.clone()).unwrap();
    assert_eq!(engine.prefs_get(key).unwrap(), None);
    engine.prefs_set(key, favorites.clone()).unwrap();
    engine.doc_clear_recent().unwrap();
    assert_eq!(engine.prefs_get(key).unwrap(), Some(favorites.clone()));
    drop(engine);

    let engine = new_engine(host.clone(), sink.clone()).unwrap();
    assert_eq!(engine.prefs_get(key).unwrap(), Some(favorites));
    engine.prefs_set(key, serde_json::json!([])).unwrap();
    drop(engine);
    let engine = new_engine(host, sink).unwrap();
    assert_eq!(engine.prefs_get(key).unwrap(), Some(serde_json::json!([])));
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn persists_preferences_controls_ad_consent_and_rejects_invalid_entitlement_token() {
    let root = std::env::temp_dir().join(format!("omniview_prefs_ent_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host.clone(), sink.clone()).expect("engine");

    assert_eq!(
        engine.entitlement_status().tier,
        omniview_core::EntitlementTier::Free
    );
    // GDPR opt-in: ad slot consent defaults to off
    let initial_ad = engine.ad_slot_config();
    assert!(!initial_ad.enabled);
    assert!(initial_ad.consent_required);

    engine
        .prefs_set("theme", serde_json::json!("dark"))
        .expect("set theme");
    engine
        .prefs_set("ad_privacy_consent", serde_json::json!(true))
        .expect("set consent true");
    let opted_in_ad = engine.ad_slot_config();
    assert!(opted_in_ad.enabled);
    assert!(!opted_in_ad.consent_required);

    engine
        .prefs_set("ad_privacy_consent", serde_json::json!(false))
        .expect("set consent false");
    assert!(!engine.ad_slot_config().enabled);

    let err = engine
        .entitlement_apply_token("{\"sub\":\"x\",\"tier\":\"pro\",\"issued_at\":1,\"expires_at\":2,\"grace_until\":3,\"signature\":\"00\"}")
        .expect_err("forged token must fail");
    assert_eq!(err.code, omniview_core::ErrorCode::EntitlementRequired);

    // Token signed with publicly-known RFC 8032 test vector #1 private seed must also be rejected
    // when production entitlement key is not explicitly configured.
    let rfc_token = r#"{"sub":"contract-qa","tier":"pro","issued_at":1700000000,"expires_at":4102444800,"grace_until":4105036800,"features":["batch_export"],"signature":"9c42d1bac011a2802bf8fb1f10e11b8e665dfbbc6f38ff57bb62c0348dbc208b637adc8363cc442087908634711563f68231f81d0ff9992560fdd39924b7a106"}"#;
    let rfc_err = engine
        .entitlement_apply_token(rfc_token)
        .expect_err("RFC 8032 test token must fail in production engine");
    assert_eq!(rfc_err.code, omniview_core::ErrorCode::EntitlementRequired);

    drop(engine);
    let engine2 = new_engine(host, sink).expect("reinit");
    assert_eq!(
        engine2.prefs_get("theme").expect("get theme"),
        Some(serde_json::json!("dark"))
    );
    assert!(!engine2.ad_slot_config().enabled);

    drop(engine2);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn persists_bookmarks_across_restart_rename_and_truncation() {
    let root = std::env::temp_dir().join(format!("omniview_bm_engine_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let log_path = root.join("incident.log");
    let log_body = "\
2026-12-05T01:00:00Z INFO Boot complete
2026-12-05T01:00:05Z WARN High latency detected
2026-12-05T01:00:10Z ERROR Connection refused to upstream
2026-12-05T01:00:15Z INFO Recovered
";
    fs::write(&log_path, log_body.as_bytes()).expect("write log");

    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });

    let uri1 = uri_from_local_path(&log_path).expect("uri1");
    let line1_off = "2026-12-05T01:00:00Z INFO Boot complete\n".len() as u64;
    let line2_off = line1_off + "2026-12-05T01:00:05Z WARN High latency detected\n".len() as u64;

    let bm1_id: String;
    let bm2_id: String;
    {
        let engine = new_engine(host.clone(), sink.clone()).expect("engine 1");
        let open1 = engine.doc_open(uri1.as_str()).expect("open 1");
        assert!(engine
            .doc_list_bookmarks(open1.doc_id)
            .expect("empty initial")
            .is_empty());

        let bm1 = engine
            .doc_upsert_bookmark(
                open1.doc_id,
                None,
                "".to_string(),
                AnchorCoordinate::TextByteRange {
                    start_byte: line1_off,
                    end_byte: line1_off,
                    line_hint: Some(1),
                },
            )
            .expect("upsert bm1");
        let bm1_edited = engine
            .doc_upsert_bookmark(
                open1.doc_id,
                Some(bm1.id.clone()),
                "Latency spike start".to_string(),
                AnchorCoordinate::TextByteRange {
                    start_byte: line1_off,
                    end_byte: line1_off,
                    line_hint: Some(1),
                },
            )
            .expect("edit bm1 note");
        assert_eq!(bm1_edited.id, bm1.id);
        bm1_id = bm1_edited.id;

        let bm2 = engine
            .doc_upsert_bookmark(
                open1.doc_id,
                None,
                "Upstream down".to_string(),
                AnchorCoordinate::TextByteRange {
                    start_byte: line2_off,
                    end_byte: line2_off,
                    line_hint: Some(2),
                },
            )
            .expect("upsert bm2");
        bm2_id = bm2.id;

        engine.doc_close(open1.doc_id).expect("close 1");
    }

    // 1. Simulated app restart: reopen same URI and confirm both bookmarks & previews restore
    {
        let engine2 = new_engine(host.clone(), sink.clone()).expect("engine 2");
        let open2 = engine2.doc_open(uri1.as_str()).expect("reopen");
        let restored = engine2
            .doc_list_bookmarks(open2.doc_id)
            .expect("restored list");
        assert_eq!(restored.len(), 2);
        assert_eq!(restored[0].id, bm1_id);
        assert_eq!(restored[0].title, "Latency spike start");
        assert!(!restored[0].stale);
        assert!(restored[0]
            .preview
            .as_deref()
            .unwrap_or("")
            .contains("WARN High latency detected"));

        assert_eq!(restored[1].id, bm2_id);
        assert_eq!(restored[1].title, "Upstream down");
        assert!(restored[1]
            .preview
            .as_deref()
            .unwrap_or("")
            .contains("ERROR Connection refused"));

        // Delete first bookmark and confirm soft-delete persists
        assert!(engine2
            .doc_delete_bookmark(open2.doc_id, bm1_id.clone())
            .expect("delete bm1"));
        engine2.doc_close(open2.doc_id).expect("close 2");
    }

    // 2. Rename/move same file to a new path -> canonical key matches and preserves bookmark
    let moved_path = root.join("incident-renamed.log");
    fs::rename(&log_path, &moved_path).expect("rename moved");
    let moved_uri = uri_from_local_path(&moved_path).expect("moved uri");
    let moved_file_id: String;
    {
        let engine3 = new_engine(host.clone(), sink.clone()).expect("engine 3");
        let open_moved = engine3.doc_open(moved_uri.as_str()).expect("open moved");
        moved_file_id = open_moved.file_id.clone();
        let moved_bms = engine3
            .doc_list_bookmarks(open_moved.doc_id)
            .expect("moved bms");
        assert_eq!(moved_bms.len(), 1);
        assert_eq!(moved_bms[0].id, bm2_id);
        assert_eq!(moved_bms[0].title, "Upstream down");
        assert!(!moved_bms[0].stale);
        engine3.doc_close(open_moved.doc_id).expect("close moved");
    }

    // 3. Replace file at the same path -> new file identity, old bookmarks come along for review
    fs::write(&moved_path, b"short\n").expect("replace log");
    {
        let engine4 = new_engine(host, sink).expect("engine 4");
        let open_replaced = engine4.doc_open(moved_uri.as_str()).expect("open replaced");
        assert_ne!(
            open_replaced.file_id, moved_file_id,
            "replaced file at same path must not inherit old file_id"
        );
        let carried = engine4
            .doc_list_bookmarks(open_replaced.doc_id)
            .expect("replaced bms");
        assert_eq!(carried.len(), 1);
        assert_eq!(carried[0].title, "Upstream down");
        assert_ne!(carried[0].id, bm2_id, "the old content keeps its own copy");
        assert!(
            carried.iter().all(|b| b.needs_review),
            "a carried bookmark must never look confirmed"
        );
        assert!(
            carried[0].stale,
            "the old position is outside the new content"
        );
        let cleared = engine4
            .doc_apply_bookmark_intent_args(omniview_engine::DocApplyBookmarkIntentArgs {
                doc_id: open_replaced.doc_id,
                expected_file_id: open_replaced.file_id.clone(),
                content_generation: 1,
                intent: omniview_core::BookmarkIntent::ClearUnreviewed,
            })
            .expect("clear unreviewed");
        assert_eq!(
            cleared,
            omniview_core::BookmarkOutcome::Cleared { count: 1 }
        );

        // Out-of-range bookmark on the same file marks stale without failing
        let out_of_range = engine4
            .doc_upsert_bookmark(
                open_replaced.doc_id,
                None,
                "Out of range".to_string(),
                AnchorCoordinate::TextByteRange {
                    start_byte: 4096,
                    end_byte: 4096,
                    line_hint: Some(99),
                },
            )
            .expect("upsert out of range");
        let listed = engine4
            .doc_list_bookmarks(open_replaced.doc_id)
            .expect("list out of range");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, out_of_range.id);
        assert!(listed[0].stale);
        assert!(listed[0].preview.is_none());

        let cleared = engine4
            .doc_clear_bookmarks(open_replaced.doc_id)
            .expect("clear all");
        assert_eq!(cleared, 1);
        assert!(engine4
            .doc_list_bookmarks(open_replaced.doc_id)
            .expect("after clear")
            .is_empty());
        engine4
            .doc_close(open_replaced.doc_id)
            .expect("close replaced");
    }

    let _ = fs::remove_dir_all(&root);
}

/// ADR-022: a growing log keeps its bookmarks without review; any other change flags them.
#[test]
fn appended_content_keeps_bookmarks_trusted_and_edits_flag_them() {
    use omniview_core::EngineEvent;
    // Hashed while opening, and hashed in the background.
    for size in [4_000usize, 1_400_000] {
        let root = std::env::temp_dir().join(format!("omniview_append_{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create root");
        let path = root.join("live.log");
        let uri = uri_from_local_path(&path).expect("uri");
        let sink = Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        });
        let builder = omniview_wiring::create_desktop_engine_builder(
            Arc::new(TestHost { root: root.clone() }),
            sink.clone(),
        )
        .expect("engine");
        let scheduler = builder.scheduler();
        let engine = builder.build();
        let line = b"0123456789abcdef\n";
        let mut content: Vec<u8> = line.iter().copied().cycle().take(size).collect();

        // Opens the current content and waits until its full hash is settled.
        let open = |content: &[u8]| {
            fs::write(&path, content).expect("write");
            // Pause the background workers until the first observation. The
            // large-file hash can otherwise settle before doc_list_bookmarks.
            // Dropping the senders on unwind also releases the workers.
            let mut release = Vec::new();
            if size > 1024 * 1024 {
                let workers = std::thread::available_parallelism()
                    .map(|n| n.get().clamp(2, 4))
                    .unwrap_or(2);
                let (entered, ready) = std::sync::mpsc::channel();
                for _ in 0..workers {
                    let (tx, rx) = std::sync::mpsc::channel::<()>();
                    release.push(tx);
                    let entered = entered.clone();
                    scheduler
                        .submit(omniview_core::WorkPriority::FirstPaint, move || {
                            let _ = entered.send(());
                            let _ = rx.recv();
                        })
                        .unwrap();
                }
                for _ in 0..workers {
                    ready.recv_timeout(Duration::from_secs(10)).unwrap();
                }
            }
            let doc = engine.doc_open(uri.as_str()).expect("open");
            let at_open: Vec<bool> = engine
                .doc_list_bookmarks(doc.doc_id)
                .expect("list")
                .iter()
                .map(|b| b.needs_review)
                .collect();
            drop(release);
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while !sink.events.lock().unwrap().iter().any(
                |e| matches!(e, EngineEvent::HashComputed { doc_id, .. } if *doc_id == doc.doc_id),
            ) {
                assert!(std::time::Instant::now() < deadline, "hash timeout");
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            let settled = engine.doc_list_bookmarks(doc.doc_id).expect("list");
            (doc, at_open, settled)
        };

        let (first, _, _) = open(&content);
        engine
            .doc_upsert_bookmark(
                first.doc_id,
                None,
                "m".to_string(),
                AnchorCoordinate::TextByteRange {
                    start_byte: 17,
                    end_byte: 17,
                    line_hint: Some(1),
                },
            )
            .expect("bookmark");
        engine.doc_close(first.doc_id).expect("close");

        // Two appends in a row: trusted each time, a large file only once it is hashed.
        for _ in 0..2 {
            content.extend_from_slice(line);
            let (doc, at_open, settled) = open(&content);
            assert_eq!(at_open, [size > 1024 * 1024]);
            assert_eq!(settled.len(), 1);
            assert!(!settled[0].needs_review);
            engine.doc_close(doc.doc_id).expect("close");
        }

        // One changed byte in the old part, plus an append.
        content[size / 2] = b'#';
        content.extend_from_slice(line);
        let (doc, _, settled) = open(&content);
        assert_eq!(settled.len(), 1);
        assert!(settled[0].needs_review);
        engine.doc_close(doc.doc_id).expect("close");

        drop(engine);
        let _ = fs::remove_dir_all(&root);
    }
}

#[test]
fn isolates_large_files_with_same_head_tail_and_merges_renamed_large_file() {
    let root = std::env::temp_dir().join(format!("omniview_large_id_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });

    // Build two >1 MiB files with identical head 128 KiB and tail 128 KiB, differing only in the middle.
    let size = 1_400_000usize;
    let mut bytes_a = vec![b'A'; size];
    let mut bytes_b = vec![b'A'; size];
    for (idx, b) in bytes_a.iter_mut().enumerate() {
        if idx % 64 == 63 {
            *b = b'\n';
        }
    }
    bytes_b.copy_from_slice(&bytes_a);
    bytes_b[size / 2] = b'Z';

    let path_a = root.join("large_a.log");
    let path_b = root.join("large_b.log");
    fs::write(&path_a, &bytes_a).expect("write a");
    fs::write(&path_b, &bytes_b).expect("write b");

    let uri_a = uri_from_local_path(&path_a).expect("uri a");
    let uri_b = uri_from_local_path(&path_b).expect("uri b");

    let engine = new_engine(host.clone(), sink.clone()).expect("engine");
    let open_a = engine.doc_open(uri_a.as_str()).expect("open a");
    assert!(open_a.canonical_key.is_none());

    let anchor_a = AnchorCoordinate::TextByteRange {
        start_byte: 128,
        end_byte: 128,
        line_hint: Some(2),
    };
    engine
        .doc_upsert_bookmark(
            open_a.doc_id,
            None,
            "Large A bookmark".to_string(),
            anchor_a.clone(),
        )
        .expect("bookmark a");
    engine
        .doc_save_reading_state(
            open_a.doc_id,
            first_action(&engine),
            Some(anchor_a),
            1.5,
            None,
        )
        .expect("save state a");

    // Wait for background full BLAKE3 hash of A
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let computed_a = sink.events.lock().unwrap().iter().any(|e| {
            matches!(
                e,
                omniview_core::EngineEvent::HashComputed { file_id, .. } if file_id == &open_a.file_id
            )
        });
        if computed_a || std::time::Instant::now() >= deadline {
            assert!(computed_a, "timed out waiting for hash_computed on large A");
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }

    // Open B (same head 64KB + tail 64KB + size, different middle)
    let open_b = engine.doc_open(uri_b.as_str()).expect("open b");
    assert_eq!(open_a.fast_fingerprint, open_b.fast_fingerprint);
    assert_ne!(open_a.file_id, open_b.file_id);
    assert!(open_b.last_anchor.is_none());
    assert!(engine
        .doc_list_bookmarks(open_b.doc_id)
        .expect("bms b")
        .is_empty());

    // Wait for background full BLAKE3 hash of B; verify it still remains isolated from A
    let deadline_b = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let computed_b = sink.events.lock().unwrap().iter().any(|e| {
            matches!(
                e,
                omniview_core::EngineEvent::HashComputed { file_id, .. } if file_id == &open_b.file_id
            )
        });
        if computed_b || std::time::Instant::now() >= deadline_b {
            assert!(computed_b, "timed out waiting for hash_computed on large B");
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(engine
        .doc_list_bookmarks(open_b.doc_id)
        .expect("bms b post-hash")
        .is_empty());

    engine.doc_close(open_a.doc_id).expect("close a");
    engine.doc_close(open_b.doc_id).expect("close b");

    // Rename large A -> new path -> after background full BLAKE3 finishes, it merges back to A's file_id
    let renamed_a = root.join("large_a_moved.log");
    fs::rename(&path_a, &renamed_a).expect("rename a");
    let renamed_uri = uri_from_local_path(&renamed_a).expect("renamed uri");
    let open_renamed = engine
        .doc_open(renamed_uri.as_str())
        .expect("open renamed a");
    assert_ne!(open_renamed.file_id, open_a.file_id);

    let deadline_merge = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let merged = sink.events.lock().unwrap().iter().any(|e| {
            matches!(
                e,
                omniview_core::EngineEvent::HashComputed { file_id, .. } if file_id == &open_a.file_id
            ) && engine
                .doc_list_bookmarks(open_renamed.doc_id)
                .map(|bms| bms.len() == 1 && bms[0].title == "Large A bookmark")
                .unwrap_or(false)
        });
        if merged || std::time::Instant::now() >= deadline_merge {
            assert!(
                merged,
                "renamed large file should merge back to original file_id after background hash"
            );
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn persists_full_view_state_across_restart_and_late_close_save() {
    let root = std::env::temp_dir().join(format!("omniview_full_state_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let log_path = root.join("service.log");
    fs::write(&log_path, b"line0\nline1 ERROR timeout\nline2 INFO ok\n").expect("write log");
    let uri = uri_from_local_path(&log_path).expect("uri");

    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });

    let anchor = AnchorCoordinate::TextByteRange {
        start_byte: 6,
        end_byte: 6,
        line_hint: Some(1),
    };
    let view_v1 = serde_json::json!({
        "startLine": 1,
        "wrap": true,
        "fontSize": 16,
        "searchMode": "filter",
        "selectedLevels": ["ERROR"],
        "highlightRules": [{"id": "r1", "pattern": "timeout", "slot": 1, "enabled": true}],
    });
    let view_v2 = serde_json::json!({
        "startLine": 1,
        "wrap": true,
        "fontSize": 18,
        "encodingOverride": "UTF-8",
        "searchMode": "filter",
        "selectedLevels": ["ERROR", "WARN"],
        "highlightRules": [{"id": "r1", "pattern": "timeout", "slot": 1, "enabled": true}],
        "bookmarksOpen": true,
        "histogramOpen": true
    });

    {
        let engine = new_engine(host.clone(), sink.clone()).expect("engine 1");
        let opened = engine.doc_open(uri.as_str()).expect("open 1");
        assert!(opened.view_state.is_none());

        let order = first_action(&engine);
        engine
            .doc_save_reading_state(
                opened.doc_id,
                order,
                Some(anchor.clone()),
                1.14,
                Some(view_v1),
            )
            .expect("initial save");
        engine.doc_close(opened.doc_id).expect("close doc");

        // Late unmount flush arriving right after doc_close must still succeed
        engine
            .doc_save_reading_state(
                opened.doc_id,
                omniview_core::ReadingOrder {
                    action_seq: 2,
                    ..order
                },
                Some(anchor.clone()),
                1.28,
                Some(view_v2.clone()),
            )
            .expect("late save after close");
    }

    // Simulated restart: reopen engine and verify anchor, zoom_scale, and full view_state restored
    {
        let engine2 = new_engine(host, sink).expect("engine 2");
        let reopened = engine2.doc_open(uri.as_str()).expect("reopen");
        assert_eq!(reopened.last_anchor, Some(anchor));
        assert!((reopened.zoom_scale - 1.28).abs() < 1e-6);
        assert_eq!(reopened.view_state, Some(view_v2));
        engine2.doc_close(reopened.doc_id).expect("close 2");
    }

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn reads_markdown_images_from_document_and_parent_folders_safely() {
    let root = std::env::temp_dir().join(format!(
        "omniview_engine_md_img_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    let docs_dir = root.join("docs");
    let img_dir = docs_dir.join("img");
    fs::create_dir_all(&img_dir).expect("create dirs");
    let md_path = docs_dir.join("guide.md");
    let png_path = img_dir.join("arch.png");
    let secret_path = root.join("secret.txt");
    let secret_png_path = root.join("secret.png");
    let png_bytes = b"\x89PNG\r\n\x1a\nFAKEPNGDATA";
    fs::write(&md_path, b"# Guide\n![Arch](img/arch.png)\n").expect("write md");
    fs::write(&png_path, png_bytes).expect("write png");
    fs::write(&secret_path, b"secret").expect("write secret");
    fs::write(&secret_png_path, png_bytes).expect("write secret png");

    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");
    let uri = uri_from_local_path(&md_path).expect("uri");
    let opened = engine.doc_open(uri.as_str()).expect("open md");

    // A request cancelled before it starts never renders (and caches nothing).
    engine.request_cancel(4242);
    let cancelled = engine
        .read_asset_uri(
            &format!("/text/{}/md-html", opened.doc_id),
            Some("req=4242"),
        )
        .expect("md-html route");
    assert!(cancelled.is_err());

    let html = engine
        .text_render_markdown(opened.doc_id)
        .expect("render md");
    assert!(html.contains("omniview-md-rel://img/arch.png"));
    assert!(html.contains(r#"<h1 id="ov-md-h-0" data-source-line="0""#));

    // Rendered HTML is only served as raw bytes; the JSON action is gone.
    assert!(engine
        .doc_invoke(
            opened.doc_id,
            "text.render_markdown",
            serde_json::Value::Null,
            0
        )
        .is_err());

    let (data, mime) = engine
        .text_read_markdown_image(opened.doc_id, "img/arch.png")
        .expect("read relative png");
    assert_eq!(mime, "image/png");
    assert_eq!(data, png_bytes);

    // A `..` segment in the path is refused (parent folders only come through `up=N`), and so
    // are non-image extensions.
    assert!(engine
        .text_read_markdown_image(opened.doc_id, "../secret.txt")
        .is_err());
    assert!(engine
        .text_read_markdown_image(opened.doc_id, "../secret.png")
        .is_err());
    assert!(engine
        .text_read_markdown_image(opened.doc_id, "guide.md")
        .is_err());

    // Parent folders: `?up=N` climbs from the document folder.
    let md_img = |path: &str, query: &str| {
        engine
            .read_asset_uri(&format!("/md-img/{}/{path}", opened.doc_id), Some(query))
            .expect("md-img route is recognised")
    };
    let parent = md_img("secret.png", "up=1").expect("image one folder up");
    assert_eq!(parent.mime, "image/png");
    assert_eq!(&*parent.bytes, png_bytes);
    assert!(md_img("secret.txt", "up=1").is_err(), "still images only");
    for bad in ["up=65", "up=abc", "up=-1", "up="] {
        assert!(md_img("secret.png", bad).is_err(), "query: {bad}");
    }
    // Up to the drive (or file system) root works; one more level is refused instead of being
    // clamped to the root, which would reach the same file again.
    let below_root = |uri: &str| -> Vec<String> {
        let mut segments: Vec<String> = uri
            .strip_prefix("file:///")
            .expect("local file uri")
            .split('/')
            .map(str::to_string)
            .collect();
        if segments
            .first()
            .is_some_and(|s| s.len() == 2 && s.ends_with(':'))
        {
            segments.remove(0);
        }
        segments
    };
    let doc_depth = below_root(uri.as_str()).len() - 1;
    let secret_from_root = below_root(
        uri_from_local_path(&secret_png_path)
            .expect("secret uri")
            .as_str(),
    )
    .join("/");
    let from_root =
        md_img(&secret_from_root, &format!("up={doc_depth}")).expect("climbs exactly to the root");
    assert_eq!(&*from_root.bytes, png_bytes);
    assert!(
        md_img(&secret_from_root, &format!("up={}", doc_depth + 1)).is_err(),
        "past the root"
    );

    // Streams: `a.png:x` would read stream `x` of `a.png` on NTFS.
    for colon in ["img/arch.png:x.png", "img/arch.png%3Ax.png"] {
        assert!(md_img(colon, "up=0").is_err(), "{colon}");
    }

    // Percent-encoded separators must not reach the file outside the document folder,
    // neither through the session API nor through the raw asset protocol path.
    for encoded in [
        "..%5Csecret.png",
        "..%5csecret.png",
        "img%2F..%2F..%2Fsecret.png",
        "img%2f..%2f..%2fsecret.png",
    ] {
        assert!(
            engine
                .text_read_markdown_image(opened.doc_id, encoded)
                .is_err(),
            "session read: {encoded}"
        );
        let via_protocol = engine
            .read_asset_uri(&format!("/md-img/{}/{encoded}", opened.doc_id), None)
            .expect("md-img route is recognised");
        assert!(via_protocol.is_err(), "asset protocol: {encoded}");
    }

    // Ordinary percent escapes still resolve inside the document folder.
    fs::write(img_dir.join("100% done.png"), png_bytes).expect("write percent png");
    let (data, _) = engine
        .text_read_markdown_image(opened.doc_id, "img/100%25%20done.png")
        .expect("percent-escaped name");
    assert_eq!(data, png_bytes);

    engine.doc_close(opened.doc_id).expect("close md");
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn honors_request_cancel_arriving_before_task_registration() {
    let root = std::env::temp_dir().join(format!("omniview_cancel_race_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");

    // Cancel arrives BEFORE the protocol handler registers request_id 777
    engine.request_cancel(777);
    let token = engine.register_cancellable_task(777);
    assert!(
        token.is_cancelled(),
        "late-arriving registration must observe pre-cancellation"
    );

    // Normal in-flight cancellation still works
    let active = engine.register_cancellable_task(778);
    assert!(!active.is_cancelled());
    engine.request_cancel(778);
    assert!(active.is_cancelled());

    let _ = fs::remove_dir_all(&root);
}

#[test]
fn polymorphic_session_dispatches_capabilities_text_stream_and_rejects_wrong_downcast() {
    let root = std::env::temp_dir().join(format!("omniview_poly_test_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create root");
    let txt_path = root.join("poly_sample.txt");
    fs::write(&txt_path, "alpha line\nbeta line\n").expect("write txt");
    let png_path = root.join("poly_sample.png");
    // Valid 1x1 RGB PNG fixture (zero extra dev-dependency)
    const ONE_BY_ONE_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
        0x77, 0x53, 0xDE, 0x00, 0x00, 0x00, 0x0C, 0x49, 0x44, 0x41, 0x54, 0x08, 0xD7, 0x63, 0xF8,
        0xCF, 0xC0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xDD, 0x8D, 0xB0, 0x00, 0x00, 0x00,
        0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];
    fs::write(&png_path, ONE_BY_ONE_PNG).expect("save png");

    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");

    let txt_uri = uri_from_local_path(&txt_path).expect("txt uri");
    let txt_doc = engine.doc_open(txt_uri.as_str()).expect("open txt");
    assert_eq!(txt_doc.viewer_kind, "text");
    assert!(txt_doc.capabilities.search);
    assert!(txt_doc.capabilities.text_extract);

    // Polymorphic DocumentSession access: metadata, streaming text extract & bookmark hydration
    let dyn_txt = engine.doc_session(txt_doc.doc_id).expect("dyn txt");
    assert_eq!(dyn_txt.viewer_kind(), "text");
    assert_eq!(dyn_txt.metadata().expect("meta").mime_or_ext, "txt");
    let mut extracted = String::new();
    dyn_txt
        .extract_text_stream(&mut |chunk| {
            extracted.push_str(&chunk.text);
            Ok(())
        })
        .expect("extract text");
    assert!(extracted.contains("alpha line") && extracted.contains("beta line"));

    // Cross-type downcast must fail cleanly with UnsupportedFormat
    let wrong_pdf = engine.pdf_get_info(txt_doc.doc_id).unwrap_err();
    assert_eq!(wrong_pdf.code, omniview_core::ErrorCode::UnsupportedFormat);

    let png_uri = uri_from_local_path(&png_path).expect("png uri");
    let png_doc = engine.doc_open(png_uri.as_str()).expect("open png");
    assert_eq!(png_doc.viewer_kind, "image");
    assert!(!png_doc.capabilities.search);
    let wrong_text = engine.text_get_info(png_doc.doc_id).unwrap_err();
    assert_eq!(wrong_text.code, omniview_core::ErrorCode::UnsupportedFormat);

    // Non-text viewer default bookmark hydration returns empty preview without panicking
    let bm = engine
        .doc_upsert_bookmark(
            png_doc.doc_id,
            None,
            "Img Pin".into(),
            AnchorCoordinate::PdfPageRect {
                page_index: 0,
                x: 0.0,
                y: 0.0,
                w: 1.0,
                h: 1.0,
            },
        )
        .expect("upsert image bookmark");
    assert_eq!(bm.preview, None);
    assert!(!bm.stale);

    let _ = fs::remove_dir_all(&root);
}

#[test]
#[ignore]
fn bench_office_rich_and_100k_latency() {
    let office_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root")
        .join("tests")
        .join(".generated")
        .join("offices");
    assert!(office_dir.exists(), "generate bench fixtures first");

    let root = std::env::temp_dir().join(format!("omniview_office_bench_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create bench root");
    let host = Arc::new(TestHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");

    let t0 = Instant::now();
    let docx_uri = uri_from_local_path(&office_dir.join("document_rich.docx")).expect("docx uri");
    let docx_doc = engine.doc_open(docx_uri.as_str()).expect("open rich docx");
    let docx_open_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let t1 = Instant::now();
    let _ = engine.office_get_info(docx_doc.doc_id).expect("docx info");
    let _ = engine
        .read_asset_uri(&format!("/office/{}/docx-html", docx_doc.doc_id), None)
        .expect("docx html");
    let docx_render_ms = t1.elapsed().as_secs_f64() * 1000.0;
    engine.doc_close(docx_doc.doc_id).expect("close docx");

    let t2 = Instant::now();
    let pptx_uri = uri_from_local_path(&office_dir.join("slides_rich.pptx")).expect("pptx uri");
    let pptx_doc = engine.doc_open(pptx_uri.as_str()).expect("open rich pptx");
    let pptx_open_ms = t2.elapsed().as_secs_f64() * 1000.0;
    let t3 = Instant::now();
    let _ = engine.office_get_info(pptx_doc.doc_id).expect("pptx info");
    let _ = engine
        .office_get_slide(pptx_doc.doc_id, 0)
        .expect("slide 0");
    let _ = engine
        .office_get_slide(pptx_doc.doc_id, 1)
        .expect("slide 1");
    let pptx_slides_ms = t3.elapsed().as_secs_f64() * 1000.0;
    engine.doc_close(pptx_doc.doc_id).expect("close pptx");

    let xl_uri = uri_from_local_path(&office_dir.join("large_100k.xlsx")).expect("100k uri");
    let t4 = Instant::now();
    let xl_doc = engine.doc_open(xl_uri.as_str()).expect("open 100k xlsx");
    let info = engine.office_get_info(xl_doc.doc_id).expect("100k info");
    let t5 = Instant::now();
    let first = engine
        .office_sheet_range(xl_doc.doc_id, 0, 0, 64, 0, 6)
        .expect("100k first");
    let t6 = Instant::now();
    let tail = engine
        .office_sheet_range(xl_doc.doc_id, 0, 99_936, 64, 0, 6)
        .expect("100k tail");
    let t7 = Instant::now();
    assert_eq!(
        (info.sheets[0].row_count, info.sheets[0].col_count),
        (100_000, 6)
    );
    assert_eq!(first.rows[0][0], "RowID");
    assert_eq!(first.rows[63][1], "ITEM-000064");
    assert_eq!(tail.rows[63][1], "ITEM-100000");
    engine.doc_close(xl_doc.doc_id).expect("close 100k");

    let rich_uri = uri_from_local_path(&office_dir.join("workbook_rich.xlsx")).expect("rich uri");
    let rich = engine
        .doc_open(rich_uri.as_str())
        .expect("open formula workbook");
    let _ = engine
        .office_get_info(rich.doc_id)
        .expect("formula workbook info");
    let t8 = Instant::now();
    let rich_first = engine
        .office_sheet_range(rich.doc_id, 0, 0, 64, 0, 6)
        .expect("formula window");
    let formula_window = t8.elapsed();
    assert!(rich_first
        .formulas
        .iter()
        .any(|f| f.formula == "=SUM(C3:C4)"));
    engine
        .doc_close(rich.doc_id)
        .expect("close formula workbook");
    let ms = |d: std::time::Duration| (d.as_secs_f64() * 100_000.0).round() / 100.0;

    let report = serde_json::json!({
        "docx_open_ms": (docx_open_ms * 100.0).round() / 100.0,
        "docx_render_ms": (docx_render_ms * 100.0).round() / 100.0,
        "pptx_open_ms": (pptx_open_ms * 100.0).round() / 100.0,
        "pptx_slides_ms": (pptx_slides_ms * 100.0).round() / 100.0,
        "xlsx_100k_open_ms": ms(t5 - t4),
        "xlsx_100k_first_window_ms": ms(t6 - t5),
        "xlsx_100k_open_to_first_window_ms": ms(t6 - t4),
        "xlsx_100k_tail_ms": ms(t7 - t6),
        "xlsx_rich_formula_first_window_ms": ms(formula_window),
    });
    println!("OV_OFFICE_BENCH_JSON={report}");
    let _ = fs::remove_dir_all(&root);
}

#[test]
#[ignore]
fn bench_xlsx_formula_windows() {
    // Each invocation is a fresh process; the Python runner measures peak working set.
    let case = std::env::var("OV_FORMULA_CASE").unwrap_or_else(|_| "dense".into());
    assert!(matches!(case.as_str(), "plain" | "last" | "dense"));
    let deferred = std::env::var("OV_FORMULA_MODE").as_deref() == Ok("deferred");
    let uri = uri_from_local_path(
        &require_generated_dir(Some("offices")).join(format!("formula_100k_{case}.xlsx")),
    )
    .unwrap();
    let root = std::env::temp_dir().join(format!("omniview_formula_bench_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let engine = new_engine(
        Arc::new(TestHost { root: root.clone() }),
        Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    )
    .unwrap();
    let start = Instant::now();
    let doc = engine.doc_open(uri.as_str()).unwrap();
    let _info = engine.office_get_info(doc.doc_id).unwrap();
    let read = |row, col, rows, cols, formulas: bool, id| {
        let mut payload = serde_json::json!({ "sheet_index": 0, "row_start": row, "col_start": col, "row_count": rows, "col_count": cols });
        if !formulas {
            payload["include_formulas"] = false.into();
        }
        let res = engine
            .doc_invoke(doc.doc_id, "office.sheet_range", payload, id)
            .unwrap();
        serde_json::from_value::<SheetRangeResponse>(res).unwrap()
    };
    let open = Instant::now();
    let first = read(0, 0, 64, 2, !deferred, 1);
    let ready = Instant::now();
    assert_eq!(first.rows[63], ["64", "65"]);
    assert_eq!(
        first.formulas.len(),
        if !deferred && case == "dense" { 64 } else { 0 }
    );
    let (selected, scroll, overlap) = std::thread::scope(|scope| {
        let (tx, rx) = std::sync::mpsc::channel();
        let query = scope.spawn(move || {
            let t = Instant::now();
            tx.send(()).unwrap();
            let cell = read(99_999, 1, 1, 1, true, 2);
            let elapsed = t.elapsed();
            assert_eq!(cell.rows[0][0], "100001");
            if case == "plain" {
                assert!(cell.formulas.is_empty());
            } else {
                assert_eq!(cell.formulas[0].formula, "=A100000+1");
            }
            elapsed
        });
        rx.recv().unwrap();
        std::thread::sleep(Duration::from_millis(2));
        let overlap = !query.is_finished();
        let t = Instant::now();
        let window = read(50_000, 0, 64, 2, !deferred, 3);
        let scroll = t.elapsed();
        assert_eq!(window.rows[0], ["50001", "50002"]);
        (query.join().unwrap(), scroll, overlap)
    });
    let ms = |d: Duration| d.as_secs_f64() * 1000.0;
    println!(
        "OV_OFFICE_BENCH_JSON={}",
        serde_json::json!({
            "open_ms": ms(open-start), "first_window_ms": ms(ready-open), "open_to_values_ms": ms(ready-start),
            "selected_formula_ms": ms(selected), "scroll_ms": ms(scroll), "scroll_started_during_lookup": u8::from(overlap),
        })
    );
    engine.doc_close(doc.doc_id).unwrap();
    drop(engine);
    let _ = fs::remove_dir_all(root);
}

#[test]
#[ignore]
fn bench_multiline_csv_100mib() {
    use std::io::{BufWriter, Write};
    let root = std::env::temp_dir().join(format!("omniview_csv_bench_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let file = root.join("multiline.csv");
    // Exactly 100 MiB, one 256-byte record per row, including a quoted CRLF.
    let mut row = b"1,\"first\r\n".to_vec();
    row.resize(254, b'x');
    row.extend_from_slice(b"\"\n");
    {
        let mut out = BufWriter::new(fs::File::create(&file).unwrap());
        for _ in 0..409600 {
            out.write_all(&row).unwrap();
        }
        out.flush().unwrap();
    }
    let engine = new_engine(
        Arc::new(TestHost { root: root.clone() }),
        Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    )
    .unwrap();
    let uri = uri_from_local_path(&file).unwrap();
    let begin = Instant::now();
    let doc = engine.doc_open(uri.as_str()).unwrap();
    let opened = Instant::now();
    let window = |start, req| {
        engine.doc_invoke(doc.doc_id,"text.csv_window",serde_json::json!({"start":start,"source_line":null,"count":64,"delimiter":",","filter":""}),req)
    };
    let body = |m: &serde_json::Value| {
        let asset = engine
            .read_doc_asset(
                doc.doc_id,
                &format!("csv-window/{}", m["asset_id"].as_str().unwrap()),
                None,
                0,
            )
            .unwrap();
        serde_json::from_slice::<serde_json::Value>(&asset.bytes).unwrap()
    };
    let first = window(0, 1).unwrap();
    assert_eq!(body(&first)["rows"][0]["line"], 0);
    assert!(!first["complete"].as_bool().unwrap());
    let ready = Instant::now();
    let far = 409590;
    loop {
        let m = window(far, 2).unwrap();
        if m["complete"] == true {
            assert_eq!(body(&m)["rows"][0]["line"], far * 2);
            break;
        }
    }
    let indexed = Instant::now();
    let m = window(far - 10000, 3).unwrap();
    assert_eq!(body(&m)["rows"][0]["record"], far - 10000);
    let warm = Instant::now();
    engine
        .doc_invoke(
            doc.doc_id,
            "text.csv_window",
            serde_json::json!({"start":0,"count":5,"delimiter":",","filter":"unmatched"}),
            907,
        )
        .unwrap();
    let id = 908;
    let cancel_ms = std::thread::scope(|s| {
        let job = s.spawn(|| {
            engine.doc_invoke(
                doc.doc_id,
                "text.csv_window",
                serde_json::json!({"start":0,"count":5,"delimiter":",","filter":"unmatched"}),
                id,
            )
        });
        std::thread::sleep(Duration::from_millis(1));
        let t = Instant::now();
        engine.request_cancel(id);
        let result = job.join().unwrap();
        if result.is_err() {
            Some(t.elapsed().as_secs_f64() * 1000.)
        } else {
            None
        }
    });
    let ms = |d: Duration| d.as_secs_f64() * 1000.;
    println!(
        "CSV_BENCH {}",
        serde_json::json!({"open_ms":ms(opened-begin),"first_ms":ms(ready-opened),"cold_far_ms":ms(indexed-ready),"indexed_far_ms":ms(warm-indexed),"cancel_to_return_ms":cancel_ms})
    );
    engine.doc_close(doc.doc_id).unwrap();
    drop(engine);
    fs::remove_dir_all(root).unwrap();
}

#[test]
#[ignore]
fn bench_image_png_cold_preview() {
    let file = require_generated_dir(Some("images")).join("huge_8000x8000.png");
    let uri = uri_from_local_path(&file).unwrap();
    let root = std::env::temp_dir().join(format!("omniview_png_bench_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let engine = new_engine(
        Arc::new(TestHost { root: root.clone() }),
        Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    )
    .unwrap();
    let start = Instant::now();
    let doc = engine.doc_open(uri.as_str()).unwrap();
    let info = engine.image_get_info(doc.doc_id).unwrap();
    let opened = Instant::now();
    let preview = engine
        .read_doc_asset(doc.doc_id, "preview", None, 0)
        .unwrap();
    let preview_ready = Instant::now();
    let tile = engine
        .read_doc_asset(doc.doc_id, "tile/0/0/0", None, 0)
        .unwrap();
    let tile_ready = Instant::now();
    let cached = engine
        .read_doc_asset(doc.doc_id, "preview", None, 0)
        .unwrap();
    let cached_ready = Instant::now();
    assert!(info.is_tiled && !info.is_animated);
    assert_eq!((info.width, info.height), (8000, 8000));
    for (asset, edge) in [(&preview, 1600u32), (&tile, 512)] {
        assert_eq!(asset.mime, "image/png");
        assert_eq!(&asset.bytes[..8], b"\x89PNG\r\n\x1a\n");
        assert_eq!(&asset.bytes[16..20], edge.to_be_bytes());
        assert_eq!(&asset.bytes[20..24], edge.to_be_bytes());
    }
    assert!(Arc::ptr_eq(&preview.bytes, &cached.bytes));
    let ms = |d: Duration| d.as_secs_f64() * 1e3;
    println!(
        "OV_PNG_BENCH_JSON={}",
        serde_json::json!({
            "open_ms": ms(opened-start), "preview_ms": ms(preview_ready-opened),
            "open_to_preview_ms": ms(preview_ready-start), "next_tile_ms": ms(tile_ready-preview_ready),
            "open_through_tile_ms": ms(tile_ready-start), "cached_preview_ms": ms(cached_ready-tile_ready),
        })
    );
    engine.doc_close(doc.doc_id).unwrap();
    drop(engine);
    let _ = fs::remove_dir_all(root);
}

#[test]
#[ignore]
fn bench_image_jpeg_cold_preview() {
    let file = require_generated_dir(Some("images")).join("camera_6000x4000.jpg");
    assert!(
        file.is_file(),
        "missing {} (generated by `python tests/bench/png_preview_bench.py --case jpeg`)",
        file.display()
    );
    let uri = uri_from_local_path(&file).unwrap();
    let root = std::env::temp_dir().join(format!("omniview_jpeg_bench_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let engine = new_engine(
        Arc::new(TestHost { root: root.clone() }),
        Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    )
    .unwrap();
    let start = Instant::now();
    let doc = engine.doc_open(uri.as_str()).unwrap();
    let info = engine.image_get_info(doc.doc_id).unwrap();
    let opened = Instant::now();
    let preview = engine
        .read_doc_asset(doc.doc_id, "preview", None, 0)
        .unwrap();
    let preview_ready = Instant::now();
    let tile = engine
        .read_doc_asset(doc.doc_id, "tile/0/0/0", None, 0)
        .unwrap();
    let tile_ready = Instant::now();
    let cached = engine
        .read_doc_asset(doc.doc_id, "preview", None, 0)
        .unwrap();
    let cached_ready = Instant::now();
    assert!(info.is_tiled && !info.is_animated);
    assert_eq!((info.width, info.height), (6000, 4000));
    assert_eq!(preview.mime, "image/png");
    assert_eq!(&preview.bytes[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(&preview.bytes[16..20], 1600u32.to_be_bytes());
    assert_eq!(&preview.bytes[20..24], 1067u32.to_be_bytes());
    assert_eq!(tile.mime, "image/png");
    assert_eq!(&tile.bytes[..8], b"\x89PNG\r\n\x1a\n");
    assert!(Arc::ptr_eq(&preview.bytes, &cached.bytes));
    let ms = |d: Duration| d.as_secs_f64() * 1e3;
    println!(
        "OV_JPEG_BENCH_JSON={}",
        serde_json::json!({
            "open_ms": ms(opened-start), "preview_ms": ms(preview_ready-opened),
            "open_to_preview_ms": ms(preview_ready-start), "next_tile_ms": ms(tile_ready-preview_ready),
            "open_through_tile_ms": ms(tile_ready-start), "cached_preview_ms": ms(cached_ready-tile_ready),
        })
    );
    engine.doc_close(doc.doc_id).unwrap();
    drop(engine);
    let _ = fs::remove_dir_all(root);
}

/// The private bytes and the working set of this process, in MiB, where the platform tells.
#[cfg(windows)]
fn process_memory_mib() -> Option<(f64, f64)> {
    #[repr(C)]
    struct Counters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }
    extern "system" {
        fn GetCurrentProcess() -> isize;
        fn K32GetProcessMemoryInfo(process: isize, counters: *mut Counters, cb: u32) -> i32;
    }
    let size = std::mem::size_of::<Counters>() as u32;
    let mut counters = std::mem::MaybeUninit::<Counters>::zeroed();
    // SAFETY: `counters` is a writable buffer of the size passed, and the pseudo handle of the
    // current process is always valid. The buffer is read only when the call reports success,
    // in which case the system has filled it in.
    let counters = unsafe {
        if K32GetProcessMemoryInfo(GetCurrentProcess(), counters.as_mut_ptr(), size) == 0 {
            return None;
        }
        counters.assume_init()
    };
    let mib = |bytes: usize| bytes as f64 / (1024.0 * 1024.0);
    Some((mib(counters.pagefile_usage), mib(counters.working_set_size)))
}

#[cfg(not(windows))]
fn process_memory_mib() -> Option<(f64, f64)> {
    None
}

/// Stepping through a large album: how long the first window of a directory takes, how long
/// the requests of every later step take, and what a change in the directory costs.
///
/// `OV_BENCH_ALBUM_DIR` names an album made by `tests/bench/image_sibling_bench.py`: images
/// `IMG_<n>.png`, of which the hundred on each side of the middle one can be opened. Without
/// it an album of `OV_BENCH_ALBUM_COUNT` images (2,600 when unset) is written first.
#[test]
#[ignore]
fn bench_image_sibling_windows() {
    fn round2(value: f64) -> f64 {
        (value * 100.0).round() / 100.0
    }
    /// Adds the median, the 95th percentile and the largest of `samples` to `report`.
    fn put(report: &mut serde_json::Map<String, serde_json::Value>, name: &str, samples: &[f64]) {
        let mut sorted = samples.to_vec();
        sorted.sort_by(f64::total_cmp);
        let at = |pct: f64| {
            let rank = pct / 100.0 * (sorted.len() - 1) as f64;
            let (lo, hi) = (rank.floor() as usize, rank.ceil() as usize);
            round2(sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo as f64))
        };
        for (suffix, pct) in [("p50", 50.0), ("p95", 95.0), ("max", 100.0)] {
            report.insert(format!("{name}_{suffix}_ms"), at(pct).into());
        }
    }
    let ms = |started: Instant| started.elapsed().as_secs_f64() * 1e3;

    let root = std::env::temp_dir().join(format!("omniview_sibling_bench_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create bench root");
    let album = match std::env::var("OV_BENCH_ALBUM_DIR") {
        Ok(dir) => PathBuf::from(dir),
        Err(_) => {
            let count = std::env::var("OV_BENCH_ALBUM_COUNT")
                .ok()
                .and_then(|raw| raw.parse::<usize>().ok())
                .unwrap_or(2_600);
            let sample = fs::read(require_generated_dir(Some("images")).join("sample.png"))
                .expect("read sample.png");
            let album = root.join("album");
            write_album(&album, count, |n| n.abs_diff(count / 2) <= 100, &sample);
            album
        }
    };
    let extra = album.join(format!("IMG_added_by_bench_{}.png", Uuid::new_v4()));
    let files = read_album(&album);
    let count = files.len();
    let middle = count / 2;
    let orders = [
        ImageSiblingSort::Name,
        ImageSiblingSort::MtimeDesc,
        ImageSiblingSort::SizeDesc,
    ]
    .map(|sort| (sort, album_order(&files, sort)));
    let by_name = &orders[0].1;
    assert_eq!(by_name[middle], format!("IMG_{middle}.png"));

    let engine = new_engine(
        Arc::new(TestHost { root: root.clone() }),
        Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    )
    .expect("engine");
    let uri_of = |name: &str| uri_from_local_path(&album.join(name)).expect("uri");
    // Checks a window against the whole order worked out here.
    let check = |window: &ImageSiblingWindow, expected: &[String]| {
        assert_eq!(window.total, count as u64);
        let (start, end) = (
            window.start as usize,
            (window.start + window.count) as usize,
        );
        assert_eq!(sibling_names(window), expected[start..end]);
        assert!(!window.scan_truncated);
    };

    // The first window of a directory: it is scanned and its names are put in order.
    let started = Instant::now();
    let doc = engine
        .doc_open(uri_of(&by_name[middle]).as_str())
        .expect("open the middle image");
    let open_ms = ms(started);
    let memory_before = process_memory_mib();
    let started = Instant::now();
    let first = engine
        .image_sibling_window(doc.doc_id, &sibling_args(ImageSiblingSort::Name, None))
        .expect("first window");
    let first_window_ms = ms(started);
    check(&first, by_name);
    assert_eq!(first.current, Some(middle as u64));
    assert_eq!(first.count, 401.min(count as u64));
    // What goes over IPC: a full window once, and next to nothing while it is kept.
    let json_bytes =
        |window: &ImageSiblingWindow| serde_json::to_vec(window).expect("serialize window").len();
    let window_json_bytes = json_bytes(&first);

    // Asked again with the window held, as after a step that stays inside it.
    let held = ImageSiblingWindowArgs {
        held: Some(sibling_key(&first)),
        ..sibling_args(ImageSiblingSort::Name, None)
    };
    let mut held_ms = Vec::new();
    let mut held_json_bytes = 0;
    for _ in 0..200 {
        let started = Instant::now();
        let answer = engine
            .image_sibling_window(doc.doc_id, &held)
            .expect("held window");
        held_ms.push(ms(started));
        assert!(answer.unchanged);
        held_json_bytes = json_bytes(&answer);
    }

    // Another window of the same order, as when the open image nears the edge of the one
    // held or the viewer jumps to an end: 40 positions across the whole order.
    let mut moved_ms = Vec::new();
    for step in 0..40u64 {
        let center = step * (count as u64 - 1) / 39;
        let started = Instant::now();
        let window = engine
            .image_sibling_window(
                doc.doc_id,
                &sibling_args(ImageSiblingSort::Name, Some(center)),
            )
            .expect("moved window");
        moved_ms.push(ms(started));
        check(&window, by_name);
        assert!(window.start <= center && center < window.start + window.count);
    }

    // The other orders: made the first time they are asked for, kept after that.
    let mut report = serde_json::Map::new();
    for (sort, expected) in &orders[1..] {
        let started = Instant::now();
        let window = engine
            .image_sibling_window(doc.doc_id, &sibling_args(*sort, None))
            .expect("window of another order");
        let label = match sort {
            ImageSiblingSort::MtimeDesc => "order_by_time_cold_ms",
            _ => "order_by_size_cold_ms",
        };
        report.insert(label.into(), round2(ms(started)).into());
        check(&window, expected);
        let position = expected.iter().position(|name| *name == by_name[middle]);
        assert_eq!(window.current, position.map(|p| p as u64));
        for center in [0, count as u64 - 1] {
            let window = engine
                .image_sibling_window(doc.doc_id, &sibling_args(*sort, Some(center)))
                .expect("end of another order");
            check(&window, expected);
        }
    }
    // What the listing and its three orders hold of the memory of the process.
    let memory_listed = process_memory_mib();
    let mut switch_ms = Vec::new();
    for round in 0..30 {
        let (sort, expected) = &orders[round % 3];
        let started = Instant::now();
        let window = engine
            .image_sibling_window(doc.doc_id, &sibling_args(*sort, None))
            .expect("switch order");
        switch_ms.push(ms(started));
        check(&window, expected);
    }

    // Looking at the directory again: unchanged, the listing and the held window are kept.
    let mut rescan_same_ms = Vec::new();
    for _ in 0..5 {
        let started = Instant::now();
        let answer = engine
            .image_sibling_window(
                doc.doc_id,
                &ImageSiblingWindowArgs {
                    refresh: true,
                    ..held.clone()
                },
            )
            .expect("rescan");
        rescan_same_ms.push(ms(started));
        assert!(answer.unchanged);
    }
    // Changed by one file: the listing and the order of the names are made anew.
    let mut rescan_changed_ms = Vec::new();
    for round in 0..4 {
        if round % 2 == 0 {
            fs::File::create_new(&extra).expect("add a file");
        } else {
            fs::remove_file(&extra).expect("remove the file");
        }
        let started = Instant::now();
        let answer = engine
            .image_sibling_window(
                doc.doc_id,
                &ImageSiblingWindowArgs {
                    refresh: true,
                    ..held.clone()
                },
            )
            .expect("rescan after a change");
        rescan_changed_ms.push(ms(started));
        assert!(!answer.unchanged);
        assert_eq!(answer.total, (count + (round + 1) % 2) as u64);
    }
    engine
        .doc_close(doc.doc_id)
        .expect("close the middle image");

    // Stepping: 100 images forwards, then the 90 that are timed, in which the window held
    // is replaced once; then 90 straight back.
    let mut walk = AlbumWalk::open(
        &engine,
        uri_of(&by_name[middle - 95]).as_str(),
        ImageSiblingSort::Name,
    );
    let mut position = middle - 95;
    for _ in 0..100 {
        position += 1;
        assert_eq!(walk.step(1), by_name[position]);
    }
    let (sent_before, timed_from) = (walk.windows_sent, walk.request_ms.len());
    let mut step_ms = Vec::new();
    let forward = Instant::now();
    for _ in 0..90 {
        position += 1;
        let started = Instant::now();
        assert_eq!(walk.step(1), by_name[position]);
        step_ms.push(ms(started));
    }
    let forward_ms = ms(forward);
    let windows_sent_forward = walk.windows_sent - sent_before;
    let backward = Instant::now();
    for _ in 0..90 {
        position -= 1;
        let started = Instant::now();
        assert_eq!(walk.step(-1), by_name[position]);
        step_ms.push(ms(started));
    }
    let backward_ms = ms(backward);
    let windows_sent_walk = walk.windows_sent - sent_before;
    let walk_request_ms = walk.request_ms[timed_from..].to_vec();
    // The last image document closed: the provider gives the listing up.
    walk.close();
    let memory_closed = process_memory_mib();

    if let (Some(before), Some(listed), Some(closed)) =
        (memory_before, memory_listed, memory_closed)
    {
        for (label, sample) in [("listed", listed), ("closed", closed)] {
            report.insert(
                format!("private_{label}_delta_mb"),
                round2(sample.0 - before.0).into(),
            );
            report.insert(
                format!("working_set_{label}_delta_mb"),
                round2(sample.1 - before.1).into(),
            );
        }
    }
    report.insert("images".into(), count.into());
    report.insert("open_ms".into(), round2(open_ms).into());
    report.insert("first_window_ms".into(), round2(first_window_ms).into());
    report.insert("window_json_bytes".into(), window_json_bytes.into());
    report.insert("held_answer_json_bytes".into(), held_json_bytes.into());
    put(&mut report, "held_window", &held_ms);
    put(&mut report, "moved_window", &moved_ms);
    put(&mut report, "order_switch", &switch_ms);
    put(&mut report, "rescan_same", &rescan_same_ms);
    put(&mut report, "rescan_changed", &rescan_changed_ms);
    report.insert("walk_90_forward_ms".into(), round2(forward_ms).into());
    report.insert("walk_90_backward_ms".into(), round2(backward_ms).into());
    put(&mut report, "walk_step", &step_ms);
    put(&mut report, "walk_window_request", &walk_request_ms);
    report.insert(
        "walk_windows_sent_forward".into(),
        windows_sent_forward.into(),
    );
    report.insert("walk_windows_sent".into(), windows_sent_walk.into());
    println!(
        "OV_IMAGE_SIBLING_BENCH_JSON={}",
        serde_json::Value::Object(report)
    );
    drop(engine);
    let _ = fs::remove_dir_all(root);
}

/// How long the shell's `setup` hook spends building the engine: once on an empty data directory
/// (database created and migrated) and then on that same directory, as on every later start.
#[test]
#[ignore]
fn bench_engine_startup() {
    fn percentile(sorted: &[f64], pct: f64) -> f64 {
        let rank = pct / 100.0 * (sorted.len() - 1) as f64;
        let (lo, hi) = (rank.floor() as usize, rank.ceil() as usize);
        let value = sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo as f64);
        (value * 100.0).round() / 100.0
    }
    fn summary(mut samples: Vec<f64>) -> serde_json::Value {
        samples.sort_by(f64::total_cmp);
        serde_json::json!({
            "p50": percentile(&samples, 50.0),
            "p95": percentile(&samples, 95.0),
            "min": percentile(&samples, 0.0),
            "max": percentile(&samples, 100.0),
        })
    }

    let res_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root")
        .join("apps")
        .join("desktop")
        .join("src-tauri")
        .join("resources");
    const RUNS: usize = 15;
    let mut first_start = Vec::with_capacity(RUNS);
    let mut later_start = Vec::with_capacity(RUNS);
    for _ in 0..RUNS {
        let root = std::env::temp_dir().join(format!("omniview_startup_bench_{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("create bench root");
        for samples in [&mut first_start, &mut later_start] {
            let host = Arc::new(BundledTestHost {
                root: root.clone(),
                bundled_dir: res_dir.clone(),
            });
            let sink = Arc::new(CaptureSink {
                events: Mutex::new(Vec::new()),
            });
            let start = Instant::now();
            let engine = new_engine(host, sink).expect("engine");
            samples.push(start.elapsed().as_secs_f64() * 1000.0);
            drop(engine);
        }
        let _ = fs::remove_dir_all(root);
    }
    println!(
        "ENGINE_STARTUP_BENCH {}",
        serde_json::json!({
            "runs": RUNS,
            "first_start_ms": summary(first_start),
            "later_start_ms": summary(later_start),
        })
    );
}

#[test]
#[ignore]
fn bench_reader_cross_format_suite() {
    fn round2(ms: f64) -> f64 {
        (ms * 100.0).round() / 100.0
    }

    let workspace_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root")
        .to_path_buf();
    let gen_dir = workspace_root.join("tests").join(".generated");
    assert!(
        gen_dir.is_dir(),
        "generate fixtures first with `python tests/generators/generate_all.py`"
    );

    let res_dir = workspace_root
        .join("apps")
        .join("desktop")
        .join("src-tauri")
        .join("resources");
    let root = std::env::temp_dir().join(format!("omniview_reader_bench_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create bench root");

    let host = Arc::new(BundledTestHost {
        root: root.clone(),
        bundled_dir: res_dir,
    });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink.clone()).expect("engine");

    let mut metrics = serde_json::Map::new();
    let mut fixtures = serde_json::Map::new();
    let mut skipped: Vec<String> = Vec::new();

    // 1. Text / Log: open, initial viewport, search first batch, and cancel latency
    let text_path = if gen_dir.join("large_100mb.txt").is_file() {
        gen_dir.join("large_100mb.txt")
    } else {
        gen_dir.join("utf8_sample.txt")
    };
    if text_path.is_file() {
        fixtures.insert(
            "text".into(),
            serde_json::json!(text_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("text")),
        );
        let text_uri = uri_from_local_path(&text_path).expect("text uri");
        let t0 = Instant::now();
        let text_doc = engine.doc_open(text_uri.as_str()).expect("open text");
        metrics.insert(
            "text_open_ms".into(),
            serde_json::json!(round2(t0.elapsed().as_secs_f64() * 1000.0)),
        );

        let t1 = Instant::now();
        let _ = engine
            .text_read_viewport(text_doc.doc_id, 0, 60, 0, 200)
            .expect("text viewport");
        metrics.insert(
            "text_viewport_ms".into(),
            serde_json::json!(round2(t1.elapsed().as_secs_f64() * 1000.0)),
        );

        let search_req_id = 70_001u64;
        let t2 = Instant::now();
        engine
            .doc_invoke(
                text_doc.doc_id,
                "text.search",
                serde_json::json!({ "query": "omniview", "case_sensitive": false }),
                search_req_id,
            )
            .expect("start text search");
        let got_batch = wait_until(|| {
            sink.events
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .iter()
                .any(|e| match e {
                    EngineEvent::SearchHitBatch { request_id, .. } => *request_id == search_req_id,
                    EngineEvent::ViewerEvent {
                        request_id: Some(req),
                        topic,
                        ..
                    } => *req == search_req_id && topic == "search_completed",
                    _ => false,
                })
        });
        let search_first_ms = t2.elapsed().as_secs_f64() * 1000.0;
        engine.request_cancel(search_req_id);
        if got_batch {
            metrics.insert(
                "text_search_first_batch_ms".into(),
                serde_json::json!(round2(search_first_ms)),
            );
        } else {
            skipped.push("text_search_first_batch_ms (timeout)".into());
        }

        let full_scan_req_id = 70_003u64;
        let t_full = Instant::now();
        engine
            .doc_invoke(
                text_doc.doc_id,
                "text.search",
                serde_json::json!({ "query": "__ov_never_match_full_scan_probe__", "case_sensitive": false }),
                full_scan_req_id,
            )
            .expect("start full scan search");
        let full_scan_done = wait_until(|| {
            sink.events
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .iter()
                .any(|e| {
                    matches!(
                        e,
                        EngineEvent::ViewerEvent {
                            request_id: Some(req),
                            topic,
                            payload,
                            ..
                        } if *req == full_scan_req_id
                            && topic == "search_completed"
                            && payload.get("completed").and_then(|v| v.as_bool()) == Some(true)
                    )
                })
        });
        let full_scan_ms = t_full.elapsed().as_secs_f64() * 1000.0;
        if full_scan_done {
            metrics.insert(
                "text_search_full_scan_ms".into(),
                serde_json::json!(round2(full_scan_ms)),
            );
        } else {
            engine.request_cancel(full_scan_req_id);
            skipped.push("text_search_full_scan_ms (timeout)".into());
        }

        let cancel_req_id = 70_002u64;
        engine
            .doc_invoke(
                text_doc.doc_id,
                "text.search",
                serde_json::json!({ "query": "__ov_never_match_cancel_probe__", "case_sensitive": false }),
                cancel_req_id,
            )
            .expect("start cancel probe search");
        let t3 = Instant::now();
        engine.request_cancel(cancel_req_id);
        let cancel_ack = wait_until(|| {
            sink.events
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .iter()
                .any(|e| {
                    matches!(
                        e,
                        EngineEvent::ViewerEvent {
                            request_id: Some(req),
                            topic,
                            ..
                        } if *req == cancel_req_id && topic == "search_completed"
                    )
                })
        });
        let cancel_ms = t3.elapsed().as_secs_f64() * 1000.0;
        if cancel_ack {
            metrics.insert(
                "text_cancel_latency_ms".into(),
                serde_json::json!(round2(cancel_ms)),
            );
        } else {
            skipped.push("text_cancel_latency_ms (timeout)".into());
        }

        engine.doc_close(text_doc.doc_id).expect("close text");
    } else {
        skipped.push("text (missing fixture)".into());
    }

    // 2. Image: small header open, sibling prefetch, and 8000x8000 tiled preview/tile
    let img_dir = gen_dir.join("images");
    let small_img = img_dir.join("sample.png");
    if small_img.is_file() {
        let img_uri = uri_from_local_path(&small_img).expect("img uri");
        let t0 = Instant::now();
        let img_doc = engine.doc_open(img_uri.as_str()).expect("open sample.png");
        let _ = engine.image_get_info(img_doc.doc_id).expect("image info");
        metrics.insert(
            "image_small_open_ms".into(),
            serde_json::json!(round2(t0.elapsed().as_secs_f64() * 1000.0)),
        );

        let t1 = Instant::now();
        let siblings = engine
            .image_list_siblings(img_doc.doc_id)
            .expect("siblings");
        let prefetch_uris: Vec<String> = siblings
            .iter()
            .filter(|s| s.uri != img_doc.uri)
            .take(4)
            .map(|s| s.uri.clone())
            .collect();
        if !prefetch_uris.is_empty() {
            let _ = engine
                .provider_invoke(
                    "image",
                    "image.prefetch",
                    serde_json::json!({ "uris": prefetch_uris }),
                    70_003,
                )
                .expect("image prefetch");
        }
        metrics.insert(
            "image_siblings_prefetch_ms".into(),
            serde_json::json!(round2(t1.elapsed().as_secs_f64() * 1000.0)),
        );
        engine.doc_close(img_doc.doc_id).expect("close small img");
    } else {
        skipped.push("image_small (missing sample.png)".into());
    }

    let huge_img = img_dir.join("huge_8000x8000.png");
    if huge_img.is_file() {
        fixtures.insert(
            "image_large".into(),
            serde_json::json!("huge_8000x8000.png"),
        );
        let huge_uri = uri_from_local_path(&huge_img).expect("huge img uri");
        let t0 = Instant::now();
        let huge_doc = engine.doc_open(huge_uri.as_str()).expect("open 8k png");
        let _ = engine.image_get_info(huge_doc.doc_id).expect("8k info");
        metrics.insert(
            "image_8k_open_ms".into(),
            serde_json::json!(round2(t0.elapsed().as_secs_f64() * 1000.0)),
        );

        let t1 = Instant::now();
        let _ = engine
            .image_read_asset(huge_doc.doc_id, ImageAssetKind::Preview)
            .expect("8k preview");
        metrics.insert(
            "image_8k_preview_ms".into(),
            serde_json::json!(round2(t1.elapsed().as_secs_f64() * 1000.0)),
        );

        let t2 = Instant::now();
        let _ = engine
            .image_read_asset(huge_doc.doc_id, ImageAssetKind::Tile { z: 0, x: 0, y: 0 })
            .expect("8k tile 0");
        metrics.insert(
            "image_8k_tile0_ms".into(),
            serde_json::json!(round2(t2.elapsed().as_secs_f64() * 1000.0)),
        );
        engine.doc_close(huge_doc.doc_id).expect("close 8k img");
    } else {
        skipped.push("image_8k (bench profile only)".into());
    }

    // 3. PDF: progressive initial_info, page 0 HiDPI render, and background document details
    let pdf_dir = gen_dir.join("pdfs");
    let pdf_ready = engine.plugin_status(PDFIUM_PLUGIN_ID).entry_ready;
    let pdf_path = if pdf_dir.join("large_500p.pdf").is_file() {
        pdf_dir.join("large_500p.pdf")
    } else {
        pdf_dir.join("standard_5p.pdf")
    };
    if pdf_ready && pdf_path.is_file() {
        fixtures.insert(
            "pdf".into(),
            serde_json::json!(pdf_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("pdf")),
        );
        let pdf_uri = uri_from_local_path(&pdf_path).expect("pdf uri");
        let t0 = Instant::now();
        let pdf_doc = engine.doc_open(pdf_uri.as_str()).expect("open pdf");
        metrics.insert(
            "pdf_open_ms".into(),
            serde_json::json!(round2(t0.elapsed().as_secs_f64() * 1000.0)),
        );

        let t1 = Instant::now();
        let _ = engine
            .doc_invoke(
                pdf_doc.doc_id,
                "pdf.get_initial_info",
                serde_json::Value::Null,
                0,
            )
            .expect("pdf initial info");
        metrics.insert(
            "pdf_initial_info_ms".into(),
            serde_json::json!(round2(t1.elapsed().as_secs_f64() * 1000.0)),
        );

        let t2 = Instant::now();
        let _ = engine
            .pdf_render_page(pdf_doc.doc_id, 0, 1.5, 0)
            .expect("pdf render page 0");
        metrics.insert(
            "pdf_page0_render_ms".into(),
            serde_json::json!(round2(t2.elapsed().as_secs_f64() * 1000.0)),
        );

        let t3 = Instant::now();
        let _ = engine
            .doc_invoke(
                pdf_doc.doc_id,
                "pdf.get_document_details",
                serde_json::Value::Null,
                0,
            )
            .expect("pdf details");
        metrics.insert(
            "pdf_details_ms".into(),
            serde_json::json!(round2(t3.elapsed().as_secs_f64() * 1000.0)),
        );
        engine.doc_close(pdf_doc.doc_id).expect("close pdf");
    } else {
        skipped.push(if !pdf_ready {
            "pdf (pdfium missing)".into()
        } else {
            "pdf (missing fixture)".into()
        });
    }

    // 4. EPUB: open, book info, chapter 0 read, and full-book search
    let epub_dir = gen_dir.join("epubs");
    let epub_path = if epub_dir.join("oreilly_style_rich.epub").is_file() {
        epub_dir.join("oreilly_style_rich.epub")
    } else {
        epub_dir.join("standard_multichapter.epub")
    };
    if epub_path.is_file() {
        fixtures.insert(
            "epub".into(),
            serde_json::json!(epub_path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("epub")),
        );
        let epub_uri = uri_from_local_path(&epub_path).expect("epub uri");
        let t0 = Instant::now();
        let epub_doc = engine.doc_open(epub_uri.as_str()).expect("open epub");
        let _ = engine
            .epub_get_book_info(epub_doc.doc_id)
            .expect("epub info");
        metrics.insert(
            "epub_open_ms".into(),
            serde_json::json!(round2(t0.elapsed().as_secs_f64() * 1000.0)),
        );

        let t1 = Instant::now();
        let _ = engine
            .epub_read_chapter(epub_doc.doc_id, 0)
            .expect("epub chapter 0");
        metrics.insert(
            "epub_chapter0_ms".into(),
            serde_json::json!(round2(t1.elapsed().as_secs_f64() * 1000.0)),
        );

        let t2 = Instant::now();
        let _ = engine
            .doc_invoke(
                epub_doc.doc_id,
                "epub.search",
                serde_json::json!({ "query": "Chapter", "case_sensitive": false }),
                0,
            )
            .expect("epub search");
        metrics.insert(
            "epub_search_ms".into(),
            serde_json::json!(round2(t2.elapsed().as_secs_f64() * 1000.0)),
        );
        engine.doc_close(epub_doc.doc_id).expect("close epub");
    } else {
        skipped.push("epub (missing fixture)".into());
    }

    // 5. Office: DOCX, PPTX, and XLSX (100k bench or rich smoke)
    let office_dir = gen_dir.join("offices");
    let docx_path = office_dir.join("document_rich.docx");
    if docx_path.is_file() {
        let docx_uri = uri_from_local_path(&docx_path).expect("docx uri");
        let t0 = Instant::now();
        let docx_doc = engine.doc_open(docx_uri.as_str()).expect("open docx");
        metrics.insert(
            "docx_open_ms".into(),
            serde_json::json!(round2(t0.elapsed().as_secs_f64() * 1000.0)),
        );
        let t1 = Instant::now();
        let _ = engine.office_get_info(docx_doc.doc_id).expect("docx info");
        let _ = engine
            .read_asset_uri(&format!("/office/{}/docx-html", docx_doc.doc_id), None)
            .expect("docx html route")
            .expect("docx html bytes");
        metrics.insert(
            "docx_html_ms".into(),
            serde_json::json!(round2(t1.elapsed().as_secs_f64() * 1000.0)),
        );
        engine.doc_close(docx_doc.doc_id).expect("close docx");
    } else {
        skipped.push("docx (missing fixture)".into());
    }

    let pptx_path = office_dir.join("slides_rich.pptx");
    if pptx_path.is_file() {
        let pptx_uri = uri_from_local_path(&pptx_path).expect("pptx uri");
        let t0 = Instant::now();
        let pptx_doc = engine.doc_open(pptx_uri.as_str()).expect("open pptx");
        metrics.insert(
            "pptx_open_ms".into(),
            serde_json::json!(round2(t0.elapsed().as_secs_f64() * 1000.0)),
        );
        let t1 = Instant::now();
        let _ = engine.office_get_info(pptx_doc.doc_id).expect("pptx info");
        let _ = engine
            .office_get_slide(pptx_doc.doc_id, 0)
            .expect("slide 0");
        metrics.insert(
            "pptx_slide0_ms".into(),
            serde_json::json!(round2(t1.elapsed().as_secs_f64() * 1000.0)),
        );
        engine.doc_close(pptx_doc.doc_id).expect("close pptx");
    } else {
        skipped.push("pptx (missing fixture)".into());
    }

    let xlsx_path = if office_dir.join("large_100k.xlsx").is_file() {
        office_dir.join("large_100k.xlsx")
    } else {
        office_dir.join("workbook_rich.xlsx")
    };
    if xlsx_path.is_file() {
        let is_100k = xlsx_path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == "large_100k.xlsx");
        fixtures.insert(
            "xlsx".into(),
            serde_json::json!(if is_100k {
                "large_100k.xlsx"
            } else {
                "workbook_rich.xlsx"
            }),
        );
        let xl_uri = uri_from_local_path(&xlsx_path).expect("xlsx uri");
        let t0 = Instant::now();
        let xl_doc = engine.doc_open(xl_uri.as_str()).expect("open xlsx");
        let _ = engine.office_get_info(xl_doc.doc_id).expect("xlsx info");
        metrics.insert(
            "xlsx_open_ms".into(),
            serde_json::json!(round2(t0.elapsed().as_secs_f64() * 1000.0)),
        );
        let t1 = Instant::now();
        let row_start = if is_100k { 99_936 } else { 0 };
        let _ = engine
            .office_sheet_range(xl_doc.doc_id, 0, row_start, 64, 0, 6)
            .expect("xlsx viewport");
        metrics.insert(
            "xlsx_viewport_ms".into(),
            serde_json::json!(round2(t1.elapsed().as_secs_f64() * 1000.0)),
        );
        engine.doc_close(xl_doc.doc_id).expect("close xlsx");
    } else {
        skipped.push("xlsx (missing fixture)".into());
    }

    // 6. Cross-format switch cycle: open -> read first viewport -> close across formats
    let t_cycle = Instant::now();
    let mut switched = 0usize;
    let switch_text = gen_dir.join("utf8_sample.txt");
    if switch_text.is_file() {
        let u = uri_from_local_path(&switch_text).expect("switch text uri");
        let d = engine.doc_open(u.as_str()).expect("switch open text");
        let _ = engine
            .text_read_viewport(d.doc_id, 0, 45, 0, 120)
            .expect("switch text vp");
        engine.doc_close(d.doc_id).expect("switch close text");
        switched += 1;
    }
    if small_img.is_file() {
        let u = uri_from_local_path(&small_img).expect("switch img uri");
        let d = engine.doc_open(u.as_str()).expect("switch open img");
        let _ = engine.image_get_info(d.doc_id).expect("switch img info");
        engine.doc_close(d.doc_id).expect("switch close img");
        switched += 1;
    }
    let switch_pdf = pdf_dir.join("standard_5p.pdf");
    if pdf_ready && switch_pdf.is_file() {
        let u = uri_from_local_path(&switch_pdf).expect("switch pdf uri");
        let d = engine.doc_open(u.as_str()).expect("switch open pdf");
        let _ = engine
            .doc_invoke(d.doc_id, "pdf.get_initial_info", serde_json::Value::Null, 0)
            .expect("switch pdf info");
        let _ = engine
            .pdf_render_page(d.doc_id, 0, 1.0, 0)
            .expect("switch pdf render");
        engine.doc_close(d.doc_id).expect("switch close pdf");
        switched += 1;
    }
    let switch_epub = epub_dir.join("standard_multichapter.epub");
    if switch_epub.is_file() {
        let u = uri_from_local_path(&switch_epub).expect("switch epub uri");
        let d = engine.doc_open(u.as_str()).expect("switch open epub");
        let _ = engine
            .epub_read_chapter(d.doc_id, 0)
            .expect("switch epub ch0");
        engine.doc_close(d.doc_id).expect("switch close epub");
        switched += 1;
    }
    if docx_path.is_file() {
        let u = uri_from_local_path(&docx_path).expect("switch docx uri");
        let d = engine.doc_open(u.as_str()).expect("switch open docx");
        let _ = engine.office_get_info(d.doc_id).expect("switch docx info");
        engine.doc_close(d.doc_id).expect("switch close docx");
        switched += 1;
    }
    if switched > 0 {
        metrics.insert(
            "cross_format_switch_cycle_ms".into(),
            serde_json::json!(round2(t_cycle.elapsed().as_secs_f64() * 1000.0)),
        );
    }

    let report = serde_json::json!({
        "metrics": metrics,
        "fixtures": fixtures,
        "skipped": skipped,
        "pdfium_ready": pdf_ready,
    });
    println!("OV_READER_BENCH_JSON={report}");
    let _ = fs::remove_dir_all(&root);
}

fn run_w4_text_full_scan_bench(parallel: bool) {
    use omniview_core::CancelToken;
    use omniview_vfs::LocalFsProvider;
    use omniview_viewer_text::search::{
        search_large_handle, search_large_sequential, SearchParams,
    };
    use omniview_viewer_text::FilterCombineMode;

    struct CountSink(std::sync::atomic::AtomicUsize);
    impl EventSink for CountSink {
        fn emit(&self, event: EngineEvent) {
            if let EngineEvent::SearchHitBatch { anchors, .. } = event {
                self.0
                    .fetch_add(anchors.len(), std::sync::atomic::Ordering::Relaxed);
            }
        }
    }

    let ws_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root")
        .to_path_buf();
    let path = std::env::var("OV_BENCH_TEXT_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| ws_root.join("tests/.generated/bench/w4_256mb.log"));
    let uri = uri_from_local_path(&path).expect("bench text uri");
    let vfs = LocalFsProvider::default();
    let handle = vfs.open_read(&uri).expect("open bench text");
    let size_bytes = handle.size_bytes().expect("bench text size");
    let sink = CountSink(std::sync::atomic::AtomicUsize::new(0));
    let params = SearchParams {
        encoding: "UTF-8",
        query: "OV_W4_RARE_NEEDLE_98765",
        include_terms: &[],
        exclude: "",
        exclude_terms: &[],
        include_mode: FilterCombineMode::Any,
        case_sensitive: false,
        use_regex: false,
        doc_id: 1,
        request_id: 1,
    };
    let t0 = Instant::now();
    let outcome = if parallel {
        search_large_handle(handle.as_ref(), &params, &CancelToken::new(), &sink)
    } else {
        search_large_sequential(handle.as_ref(), &params, &CancelToken::new(), &sink)
    }
    .expect("full scan search");
    let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
    let throughput_mb_s = (size_bytes as f64 / (1024.0 * 1024.0)) / (elapsed_ms / 1000.0).max(1e-6);
    assert_eq!(outcome.total_hits, 3, "expected 3 embedded rare hits");
    assert!(!outcome.truncated && !outcome.partial && !outcome.cancelled);
    assert_eq!(
        sink.0.load(std::sync::atomic::Ordering::Relaxed),
        outcome.total_hits
    );
    let report = serde_json::json!({
        "mode": if parallel { "parallel" } else { "sequential" },
        "size_mb": (size_bytes as f64 / (1024.0 * 1024.0) * 100.0).round() / 100.0,
        "elapsed_ms": (elapsed_ms * 100.0).round() / 100.0,
        "throughput_mb_s": (throughput_mb_s * 100.0).round() / 100.0,
        "scanned_lines": outcome.scanned_lines,
        "total_hits": outcome.total_hits,
    });
    println!("OV_W4_TEXT_BENCH_JSON={report}");
}

#[test]
#[ignore = "Manual W4 A/B benchmark: run via `python tests/bench/text_search_csv_bench.py`"]
fn bench_w4_text_full_scan_seq() {
    run_w4_text_full_scan_bench(false);
}

#[test]
#[ignore = "Manual W4 A/B benchmark: run via `python tests/bench/text_search_csv_bench.py`"]
fn bench_w4_text_full_scan_par() {
    run_w4_text_full_scan_bench(true);
}

#[test]
#[ignore = "Manual T1 sparse first-hit latency benchmark (100 MiB, 1 hit on line 0)"]
fn bench_t1_sparse_first_hit() {
    use omniview_core::CancelToken;
    use omniview_vfs::LocalFsProvider;
    use omniview_viewer_text::search::{
        search_large_handle, search_large_sequential, SearchParams,
    };
    use omniview_viewer_text::FilterCombineMode;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct FirstHitSink {
        start: Instant,
        first_hit_us: AtomicU64,
        first_batch_len: AtomicU64,
        total_hits: AtomicU64,
    }

    impl EventSink for FirstHitSink {
        fn emit(&self, event: EngineEvent) {
            if let EngineEvent::SearchHitBatch { anchors, .. } = event {
                if !anchors.is_empty() {
                    let elapsed = self.start.elapsed().as_micros() as u64;
                    if self
                        .first_hit_us
                        .compare_exchange(u64::MAX, elapsed, Ordering::AcqRel, Ordering::Acquire)
                        .is_ok()
                    {
                        self.first_batch_len
                            .store(anchors.len() as u64, Ordering::Release);
                    }
                    self.total_hits
                        .fetch_add(anchors.len() as u64, Ordering::AcqRel);
                }
            }
        }
    }

    let ws_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root")
        .to_path_buf();
    let fixture_path = ws_root.join("tests/.generated/bench/t1_sparse_100mb.log");
    let target_bytes: usize = 100 * 1024 * 1024;
    if !fixture_path.is_file()
        || fs::metadata(&fixture_path)
            .map(|m| m.len() as usize)
            .unwrap_or(0)
            < target_bytes
    {
        if let Some(parent) = fixture_path.parent() {
            fs::create_dir_all(parent).expect("create bench dir");
        }
        let mut buf = Vec::with_capacity(1024 * 1024);
        while buf.len() < 1024 * 1024 {
            buf.extend_from_slice(
                b"2026-12-15T12:00:00.000Z INFO worker=01 req=0x00001234 latency_ms=12 status=200 ok\n",
            );
        }
        let mut f = fs::File::create(&fixture_path).expect("create t1 sparse fixture");
        use std::io::Write;
        let first_line =
            b"2026-12-15T12:00:00.000Z ERROR order_id=OV_T1_UNIQUE_NEEDLE_0001 status=500\n";
        f.write_all(first_line).expect("write first hit line");
        let mut written = first_line.len();
        while written < target_bytes {
            f.write_all(&buf).expect("write block");
            written += buf.len();
        }
        f.flush().expect("flush");
    }

    let uri = uri_from_local_path(&fixture_path).expect("fixture uri");
    let vfs = LocalFsProvider::default();
    let handle = vfs.open_read(&uri).expect("open sparse bench text");
    let run_mode = |parallel: bool, use_regex: bool, label: &str| -> serde_json::Value {
        let mut first_ms_samples = Vec::new();
        let mut done_ms_samples = Vec::new();
        let params = SearchParams {
            encoding: "UTF-8",
            query: "OV_T1_UNIQUE_NEEDLE_0001",
            include_terms: &[],
            exclude: "",
            exclude_terms: &[],
            include_mode: FilterCombineMode::Any,
            case_sensitive: false,
            use_regex,
            doc_id: 1,
            request_id: 1,
        };
        for _ in 0..7 {
            let sink = FirstHitSink {
                start: Instant::now(),
                first_hit_us: AtomicU64::new(u64::MAX),
                first_batch_len: AtomicU64::new(0),
                total_hits: AtomicU64::new(0),
            };
            let outcome = if parallel {
                search_large_handle(handle.as_ref(), &params, &CancelToken::new(), &sink)
            } else {
                search_large_sequential(handle.as_ref(), &params, &CancelToken::new(), &sink)
            }
            .expect("sparse search");
            let done_ms = sink.start.elapsed().as_secs_f64() * 1000.0;
            let first_raw = sink.first_hit_us.load(Ordering::Acquire);
            assert_ne!(first_raw, u64::MAX, "first hit never arrived");
            assert_eq!(sink.first_batch_len.load(Ordering::Acquire), 1);
            assert_eq!(outcome.total_hits, 1);
            assert_eq!(sink.total_hits.load(Ordering::Acquire), 1);
            first_ms_samples.push(first_raw as f64 / 1000.0);
            done_ms_samples.push(done_ms);
        }
        first_ms_samples.sort_by(|a, b| a.total_cmp(b));
        done_ms_samples.sort_by(|a, b| a.total_cmp(b));
        let round3 = |v: f64| (v * 1000.0).round() / 1000.0;
        let round2 = |v: f64| (v * 100.0).round() / 100.0;
        serde_json::json!({
            "mode": label,
            "runs": first_ms_samples.len(),
            "first_hit_p50_ms": round3(first_ms_samples[first_ms_samples.len() / 2]),
            "first_hit_p95_ms": round3(first_ms_samples[first_ms_samples.len() - 1]),
            "done_p50_ms": round2(done_ms_samples[done_ms_samples.len() / 2]),
        })
    };

    let par = run_mode(true, false, "parallel_literal");
    let seq_lit = run_mode(false, false, "sequential_literal");
    let seq_re = run_mode(false, true, "sequential_regex");
    let report = serde_json::json!({
        "fixture_mb": 100,
        "parallel_literal": par,
        "sequential_literal": seq_lit,
        "sequential_regex": seq_re,
    });
    println!("OV_T1_SPARSE_BENCH_JSON={report}");
}

/// Sorting and summarizing a large CSV as the table view does it: every step is a window
/// request, and the sort and the statistics arrive on a later request. Measures how long each
/// takes to arrive and how long the window requests issued meanwhile take.
///
/// `OV_BENCH_CSV_FILE` names the table (columns `id,score,region[,name,amount]`) and
/// `OV_BENCH_CSV_ROWS` its number of data rows.
#[test]
#[ignore = "Manual CSV table benchmark: run via `python tests/bench/text_search_csv_bench.py`"]
fn bench_csv_table_analysis() {
    use serde_json::{json, Value};

    struct Settled {
        /// From the first request until the one that found the work done.
        total_ms: f64,
        /// Durations of the requests answered while the work was still running.
        waits_ms: Vec<f64>,
        meta: Value,
    }
    fn percentile(samples: &[f64], pct: f64) -> Option<f64> {
        let mut sorted = samples.to_vec();
        sorted.sort_by(f64::total_cmp);
        let rank = pct / 100.0 * (sorted.len().checked_sub(1)? as f64);
        let (lo, hi) = (rank.floor() as usize, rank.ceil() as usize);
        Some(sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo as f64))
    }
    let round2 = |v: f64| (v * 100.0).round() / 100.0;

    let ws_root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("workspace root")
        .to_path_buf();
    let path = PathBuf::from(std::env::var("OV_BENCH_CSV_FILE").expect("OV_BENCH_CSV_FILE"));
    let rows: u64 = std::env::var("OV_BENCH_CSV_ROWS")
        .expect("OV_BENCH_CSV_ROWS")
        .parse()
        .expect("row count");
    let root = std::env::temp_dir().join(format!("omniview_csv_table_bench_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).expect("create bench root");
    let host = Arc::new(BundledTestHost {
        root: root.clone(),
        bundled_dir: ws_root.join("apps/desktop/src-tauri/resources"),
    });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = new_engine(host, sink).expect("engine");
    let uri = uri_from_local_path(&path).expect("bench csv uri");

    let t_open = Instant::now();
    let doc = engine.doc_open(uri.as_str()).expect("open bench csv");
    let open_ms = t_open.elapsed().as_secs_f64() * 1000.0;

    let request = |payload: &Value| -> (Value, f64) {
        let started = Instant::now();
        let meta = engine
            .doc_invoke(doc.doc_id, "text.csv_window", payload.clone(), 0)
            .expect("csv window");
        (meta, started.elapsed().as_secs_f64() * 1000.0)
    };
    let cells_of_first_row = |meta: &Value| -> Vec<String> {
        let asset = engine
            .read_doc_asset(
                doc.doc_id,
                &format!(
                    "csv-window/{}",
                    meta["asset_id"].as_str().expect("asset id")
                ),
                None,
                0,
            )
            .expect("window asset");
        let body: Value = serde_json::from_slice(&asset.bytes).expect("window json");
        body["rows"][0]["cells"]
            .as_array()
            .expect("cells")
            .iter()
            .map(|cell| cell.as_str().expect("cell").to_string())
            .collect()
    };
    let window = |extra: Value| -> Value {
        let mut payload = json!({
            "start": 0, "source_line": null, "count": 64, "delimiter": ",", "filter": "",
            "has_header": true,
        });
        for (key, value) in extra.as_object().expect("object") {
            payload[key] = value.clone();
        }
        payload
    };
    // Repeats one request, moving through the table as a reader scrolling would, until `done`.
    let settle = |payload: Value, done: &dyn Fn(&Value) -> bool| -> Settled {
        let started = Instant::now();
        let mut payload = payload;
        let mut waits_ms = Vec::new();
        let mut step = 0u64;
        loop {
            payload["start"] = json!((step * 9973) % rows);
            let (meta, took) = request(&payload);
            if done(&meta) {
                return Settled {
                    total_ms: started.elapsed().as_secs_f64() * 1000.0,
                    waits_ms,
                    meta,
                };
            }
            waits_ms.push(took);
            step += 1;
            assert!(
                started.elapsed() < Duration::from_secs(180),
                "the work never finished"
            );
            std::thread::sleep(Duration::from_millis(2));
        }
    };
    let sort_done = |meta: &Value| meta["sort_status"] != "pending";
    let stats_done = |meta: &Value| meta["stats_status"] != "pending";
    let mut report = serde_json::Map::new();
    // For each piece of work: how long it took to arrive, and how long the window requests
    // answered meanwhile took. Those windows are in file order while a sort is on its way and
    // in sorted order, which reads scattered blocks, while statistics of a sorted table are.
    let record = |report: &mut serde_json::Map<String, Value>, name: &str, settled: &Settled| {
        report.insert(format!("{name}_ms"), json!(round2(settled.total_ms)));
        report.insert(
            format!("{name}_windows_meanwhile"),
            json!(settled.waits_ms.len()),
        );
        for (label, pct) in [("p50", 50.0), ("p95", 95.0), ("max", 100.0)] {
            report.insert(
                format!("{name}_window_meanwhile_{label}_ms"),
                json!(percentile(&settled.waits_ms, pct).map(round2)),
            );
        }
    };

    let (_, first_window_ms) = request(&window(json!({})));
    let indexed = settle(window(json!({})), &|meta| meta["complete"] == true);
    assert_eq!(indexed.meta["total_records"].as_u64(), Some(rows + 1));
    report.insert("rows".into(), json!(rows));
    report.insert("open_ms".into(), json!(round2(open_ms)));
    report.insert("first_window_ms".into(), json!(round2(first_window_ms)));
    report.insert("full_index_ms".into(), json!(round2(indexed.total_ms)));

    // Statistics of a table that is not sorted: the windows meanwhile are in file order.
    let stats = settle(window(json!({ "stats_col": 1 })), &stats_done);
    record(&mut report, "numeric_stats", &stats);
    let col_stats = &stats.meta["col_stats"];
    assert_eq!(col_stats["non_empty"].as_u64(), Some(rows));
    assert_eq!(col_stats["is_numeric"], true);
    assert_eq!(col_stats["min"].as_f64(), Some(-999999.0));
    assert_eq!(col_stats["max"].as_f64(), Some(999999.0));

    // Numbers: the smallest score is on one known row, the largest on another.
    let by_score = |dir: &str| window(json!({ "sort_col": 1, "sort_dir": dir }));
    let sorted = settle(by_score("asc"), &sort_done);
    assert_eq!(sorted.meta["sort_status"], "applied");
    record(&mut report, "numeric_sort", &sorted);
    let (top, sorted_window_ms) = request(&by_score("asc"));
    assert_eq!(cells_of_first_row(&top)[1], "-999999");
    report.insert("sorted_window_ms".into(), json!(round2(sorted_window_ms)));
    let (top, first_desc_ms) = request(&by_score("desc"));
    assert_eq!(top["sort_status"], "applied");
    assert_eq!(cells_of_first_row(&top)[1], "999999");
    report.insert(
        "first_descending_window_ms".into(),
        json!(round2(first_desc_ms)),
    );
    let (_, desc_again_ms) = request(&by_score("desc"));
    report.insert("descending_window_ms".into(), json!(round2(desc_again_ms)));

    // Statistics of another column while the table stays sorted: the windows meanwhile are
    // sorted ones.
    let stats_sorted = settle(
        window(json!({ "sort_col": 1, "sort_dir": "desc", "stats_col": 0 })),
        &stats_done,
    );
    record(&mut report, "stats_of_sorted_table", &stats_sorted);
    assert_eq!(
        stats_sorted.meta["col_stats"]["non_empty"].as_u64(),
        Some(rows)
    );

    // Text with four distinct values.
    let regions = settle(
        window(json!({ "sort_col": 2, "sort_dir": "asc" })),
        &sort_done,
    );
    assert_eq!(regions.meta["sort_status"], "applied");
    record(&mut report, "repeated_text_sort", &regions);
    let (top, _) = request(&window(json!({ "sort_col": 2, "sort_dir": "asc" })));
    assert_eq!(cells_of_first_row(&top)[2], "east");
    report.insert("collation".into(), top["collation"].clone());

    let columns = cells_of_first_row(&top).len();
    if columns >= 5 {
        // Text that differs on nearly every row: the key bytes are what the budget is about.
        let names = settle(
            window(json!({ "sort_col": 3, "sort_dir": "asc" })),
            &sort_done,
        );
        record(&mut report, "distinct_text_sort", &names);
        report.insert(
            "distinct_text_sort_status".into(),
            names.meta["sort_status"].clone(),
        );

        // Amounts written like "12,345.67": `auto` has to find the decimal point.
        let amounts = settle(window(json!({ "stats_col": 4 })), &stats_done);
        record(&mut report, "amount_stats", &amounts);
        let col_stats = &amounts.meta["col_stats"];
        assert_eq!(col_stats["non_empty"].as_u64(), Some(rows));
        assert_eq!(col_stats["is_numeric"], true);
        assert_eq!(col_stats["number_format"], "dot_decimal");
        assert_eq!(col_stats["ambiguous"].as_u64(), Some(0));
        let amount_sort = settle(
            window(json!({ "sort_col": 4, "sort_dir": "asc" })),
            &sort_done,
        );
        assert_eq!(amount_sort.meta["sort_status"], "applied");
        record(&mut report, "amount_sort", &amount_sort);
    }

    engine.doc_close(doc.doc_id).expect("close bench csv");
    let _ = fs::remove_dir_all(&root);
    println!("OV_CSV_TABLE_BENCH_JSON={}", Value::Object(report));
}

/// Resource explorer internal timing (EXP-22a): snapshot open (process warm,
/// snapshot cold, OS cache warm after the first run), first window, cached
/// window repeat and exact lookup, over a directory named by
/// `OV_EXPLORER_BENCH_DIR` (made by `tests/generators/directory_tree_gen.py`
/// via `tests/bench/explorer_bench.py`). Runs `OV_EXPLORER_BENCH_RUNS`
/// (default 30) alternating fresh-view opens; prints one JSON marker.
#[test]
#[ignore]
fn bench_explorer_snapshot() {
    use omniview_engine::{
        ExplorerLookupArgs, ExplorerSnapshotCloseArgs, ExplorerSnapshotOpenArgs,
        ExplorerSnapshotWindowArgs,
    };
    let dir = PathBuf::from(std::env::var("OV_EXPLORER_BENCH_DIR").expect("OV_EXPLORER_BENCH_DIR"));
    let runs: usize = std::env::var("OV_EXPLORER_BENCH_RUNS")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(30);
    let root = std::env::temp_dir().join(format!("omniview_explorer_bench_{}", Uuid::new_v4()));
    for sub in ["data", "cache", "plugins", "logs"] {
        fs::create_dir_all(root.join(sub)).expect("bench root");
    }
    let engine = new_engine(
        Arc::new(TestHost { root: root.clone() }),
        Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    )
    .expect("engine");
    let uri = uri_from_local_path(&dir).expect("dir uri");
    let ms = |started: Instant| started.elapsed().as_secs_f64() * 1e3;
    let mut open_samples = Vec::new();
    let mut window_samples = Vec::new();
    let mut cached_samples = Vec::new();
    let mut lookup_samples = Vec::new();
    let mut total_known = 0u64;
    let mut status = String::new();
    for run in 0..runs {
        let started = Instant::now();
        let meta = engine
            .explorer_snapshot_open_args(ExplorerSnapshotOpenArgs {
                uri: uri.as_str().to_string(),
                view_id: format!("bench-{run}"),
                generation: 1,
                request_id: 900_000 + run as u64,
                max_examined: None,
                locale: Some("en".into()),
                folders_only: None,
                sort_key: None,
                sort_desc: None,
                filter_query: None,
                filter_kind: None,
                show_hidden: None,
            })
            .expect("snapshot open");
        open_samples.push(ms(started));
        total_known = meta.total_known;
        status = format!("{:?}", meta.status).to_lowercase();
        let started = Instant::now();
        let window = engine
            .explorer_snapshot_window_args(ExplorerSnapshotWindowArgs {
                snapshot_id: meta.snapshot_id,
                offset: 0,
                limit: 100,
                sort_key: None,
                sort_desc: None,
                apply_sort: None,
                filter_query: None,
                filter_kind: None,
                show_hidden: None,
            })
            .expect("first window");
        window_samples.push(ms(started));
        assert!(!window.items.is_empty() || total_known == 0);
        let started = Instant::now();
        let _ = engine
            .explorer_snapshot_window_args(ExplorerSnapshotWindowArgs {
                snapshot_id: meta.snapshot_id,
                offset: 0,
                limit: 100,
                sort_key: None,
                sort_desc: None,
                apply_sort: None,
                filter_query: None,
                filter_kind: None,
                show_hidden: None,
            })
            .expect("cached window");
        cached_samples.push(ms(started));
        if let Some(first) = window.items.first() {
            let started = Instant::now();
            let found = engine
                .explorer_lookup_args(ExplorerLookupArgs {
                    uri: uri.as_str().to_string(),
                    name: first.name.clone(),
                })
                .expect("lookup");
            lookup_samples.push(ms(started));
            assert!(found.found);
        }
        engine
            .explorer_snapshot_close_args(ExplorerSnapshotCloseArgs {
                snapshot_id: meta.snapshot_id,
            })
            .expect("close");
    }
    let report = serde_json::json!({
        "total_known": total_known,
        "status": status,
        "runs": runs,
        "open_ms": open_samples,
        "window_ms": window_samples,
        "cached_window_ms": cached_samples,
        "lookup_ms": lookup_samples,
    });
    println!("OV_EXPLORER_BENCH_JSON={report}");
    let _ = fs::remove_dir_all(&root);
}

/// EXP-08a §7 preview first-screen trial measurement (Linux): preview
/// doc_open latency per sample file in `OV_PREVIEW_BENCH_DIR`, 10 runs
/// each, OS-cache warm after the first. Engine-side open only; the
/// WebView paint leg is Windows/manual-QA territory.
#[test]
#[ignore]
fn bench_explorer_preview_first_screen() {
    use omniview_engine::{DocOpenArgs, OpenHistory};
    let dir = PathBuf::from(std::env::var("OV_PREVIEW_BENCH_DIR").expect("OV_PREVIEW_BENCH_DIR"));
    let root = std::env::temp_dir().join(format!("omniview_preview_bench_{}", Uuid::new_v4()));
    for sub in ["data", "cache", "plugins", "logs"] {
        fs::create_dir_all(root.join(sub)).expect("bench root");
    }
    let engine = new_engine(
        Arc::new(TestHost { root: root.clone() }),
        Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    )
    .expect("engine");
    let mut report = serde_json::Map::new();
    let mut files: Vec<PathBuf> = fs::read_dir(&dir)
        .expect("bench dir")
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| path.is_file())
        .collect();
    files.sort();
    for path in files {
        let uri = uri_from_local_path(&path).expect("uri");
        let mut samples = Vec::new();
        let mut kind = String::new();
        for _ in 0..10 {
            let started = Instant::now();
            let doc = engine
                .doc_open_args(DocOpenArgs {
                    uri: uri.as_str().to_string(),
                    history: OpenHistory {
                        recent_epoch: 1,
                        restore_epoch: None,
                        preview: Some(true),
                    },
                })
                .expect("preview open");
            samples.push(started.elapsed().as_secs_f64() * 1e3);
            kind = doc.viewer_kind.clone();
            engine.doc_close(doc.doc_id).expect("preview close");
        }
        samples.sort_by(|a, b| a.partial_cmp(b).unwrap());
        report.insert(
            path.file_name().unwrap().to_string_lossy().into_owned(),
            serde_json::json!({
                "viewer_kind": kind,
                "bytes": fs::metadata(&path).map(|m| m.len()).unwrap_or(0),
                "p50_ms": samples[samples.len() / 2],
                "max_ms": samples[samples.len() - 1],
                "samples_ms": samples,
            }),
        );
    }
    println!(
        "OV_PREVIEW_BENCH_JSON={}",
        serde_json::Value::Object(report)
    );
    let _ = fs::remove_dir_all(&root);
}

/// EXP-22b/30 frozen-task internal timing: the three relative-target
/// tasks from `tests/bench/explorer_task_scripts.md`, engine-side only.
/// Samples under `OV_EXPLORER_TASK_DIR`: `big/` (10k flat), `d0..d9/`,
/// `mixed/` (5 files). Windows Explorer comparison is not measured here.
#[test]
#[ignore]
fn bench_explorer_tasks() {
    use omniview_engine::{
        DocOpenArgs, ExplorerSnapshotCloseArgs, ExplorerSnapshotLocateArgs,
        ExplorerSnapshotOpenArgs, ExplorerSnapshotWindowArgs, OpenHistory,
    };
    let base = PathBuf::from(std::env::var("OV_EXPLORER_TASK_DIR").expect("OV_EXPLORER_TASK_DIR"));
    let runs: usize = std::env::var("OV_EXPLORER_BENCH_RUNS")
        .ok()
        .and_then(|raw| raw.parse().ok())
        .unwrap_or(30);
    let root = std::env::temp_dir().join(format!("omniview_explorer_tasks_{}", Uuid::new_v4()));
    for sub in ["data", "cache", "plugins", "logs"] {
        fs::create_dir_all(root.join(sub)).expect("bench root");
    }
    let engine = new_engine(
        Arc::new(BundledTestHost {
            root: root.clone(),
            bundled_dir: Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../apps/desktop/src-tauri/resources"),
        }),
        Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    )
    .expect("engine");
    let ms = |started: Instant| started.elapsed().as_secs_f64() * 1e3;
    let open_snapshot = |dir: &Path, view: &str, req: u64| {
        engine
            .explorer_snapshot_open_args(ExplorerSnapshotOpenArgs {
                uri: uri_from_local_path(dir).expect("uri").as_str().to_string(),
                view_id: view.to_string(),
                generation: 1,
                request_id: req,
                max_examined: None,
                locale: Some("en".into()),
                folders_only: None,
                sort_key: None,
                sort_desc: None,
                filter_query: None,
                filter_kind: None,
                show_hidden: None,
            })
            .expect("snapshot open")
    };
    let window = |snapshot_id: u64, query: Option<String>| {
        engine
            .explorer_snapshot_window_args(ExplorerSnapshotWindowArgs {
                snapshot_id,
                offset: 0,
                limit: 100,
                sort_key: None,
                sort_desc: None,
                apply_sort: None,
                filter_query: query,
                filter_kind: None,
                show_hidden: None,
            })
            .expect("window")
    };
    let rss_kb = || {
        fs::read_to_string("/proc/self/status")
            .ok()
            .and_then(|s| {
                s.lines()
                    .find(|l| l.starts_with("VmRSS:"))
                    .and_then(|l| l.split_whitespace().nth(1))
                    .and_then(|v| v.parse::<u64>().ok())
            })
            .unwrap_or(0)
    };
    let rss_before = rss_kb();

    // Task 1: 10k directory, locate target by filter, return to previous.
    let big = base.join("big");
    let target = std::env::var("OV_EXPLORER_TASK_TARGET").unwrap_or_else(|_| "item-009999".into());
    let home_meta = open_snapshot(&base.join("d0"), "task-home", 910_000);
    let mut task1 = Vec::new();
    for run in 0..runs {
        let started = Instant::now();
        let meta = open_snapshot(&big, &format!("task1-{run}"), 910_100 + run as u64);
        let found = window(meta.snapshot_id, Some(target.clone()));
        assert!(found.view_total >= 1, "target not located");
        let located = engine
            .explorer_snapshot_locate_args(ExplorerSnapshotLocateArgs {
                snapshot_id: meta.snapshot_id,
                name: found.items[0].name.clone(),
                prefix: None,
                sort_key: None,
                sort_desc: None,
                filter_query: Some(target.clone()),
                filter_kind: None,
                show_hidden: None,
            })
            .expect("locate");
        assert!(located.index.is_some());
        // Return: cached previous directory window.
        let _ = window(home_meta.snapshot_id, None);
        task1.push(ms(started));
        engine
            .explorer_snapshot_close_args(ExplorerSnapshotCloseArgs {
                snapshot_id: meta.snapshot_id,
            })
            .expect("close");
    }

    // Task 2: switch through 10 visited (cached) directories and back.
    let mut snapshots = Vec::new();
    for i in 0..10 {
        snapshots.push(open_snapshot(
            &base.join(format!("d{i}")),
            &format!("task2-{i}"),
            920_000 + i as u64,
        ));
    }
    let mut task2 = Vec::new();
    let mut task2_steps = Vec::new();
    for _ in 0..runs {
        let started = Instant::now();
        for meta in snapshots.iter().skip(1).chain(snapshots.iter().take(1)) {
            let step = Instant::now();
            let w = window(meta.snapshot_id, None);
            assert!(!w.items.is_empty());
            task2_steps.push(ms(step));
        }
        task2.push(ms(started));
    }

    // Task 3: preview-check 5 mixed files, return to the list each time.
    let mixed = base.join("mixed");
    let mixed_meta = open_snapshot(&mixed, "task3", 930_000);
    let listing = window(mixed_meta.snapshot_id, None);
    let mut files: Vec<String> = listing.items.iter().map(|i| i.name.clone()).collect();
    files.sort();
    assert_eq!(files.len(), 5);
    if files.iter().any(|name| name.ends_with(".pdf")) {
        assert!(engine.plugin_status(PDFIUM_PLUGIN_ID).entry_ready);
    }
    let mut task3 = Vec::new();
    let mut failures: Vec<String> = Vec::new();
    for _ in 0..runs {
        let started = Instant::now();
        for name in &files {
            let uri = uri_from_local_path(&mixed.join(name)).expect("file uri");
            match engine.doc_open_args(DocOpenArgs {
                uri: uri.as_str().to_string(),
                history: OpenHistory {
                    recent_epoch: 1,
                    restore_epoch: None,
                    preview: Some(true),
                },
            }) {
                Ok(doc) => {
                    if name.ends_with(".pdf") {
                        assert_eq!(engine.pdf_get_info(doc.doc_id).unwrap().page_count, 5);
                    }
                    engine.doc_close(doc.doc_id).expect("close preview");
                }
                Err(err) => failures.push(format!("{name}: {err:?}")),
            }
            let _ = window(mixed_meta.snapshot_id, None);
        }
        task3.push(ms(started));
    }

    let report = serde_json::json!({
        "runs": runs,
        "task1_locate_return_ms": task1,
        "task2_switch_10_ms": task2,
        "task2_step_ms": task2_steps,
        "task3_mixed_5_ms": task3,
        "mixed_files": files,
        "failures": failures,
        "rss_before_kb": rss_before,
        "rss_after_kb": rss_kb(),
    });
    println!("OV_EXPLORER_TASKS_JSON={report}");
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}
