use omniview_core::{
    AppError, CancelToken, DocumentProvider, EngineEvent, EventSink, InvokeContext, OpenRequest,
    PluginResolver, ReadSeek, ResourceHandle, ResourceUri,
};
use omniview_viewer_pdf::{
    run_pdf_worker_stdio, PdfRenderCrop, PdfRenderRequest, PdfViewerProvider, PdfViewerSession,
    PdfWorkerConfig, RenderPriority,
};
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct CaptureSink {
    events: Mutex<Vec<EngineEvent>>,
}

impl EventSink for CaptureSink {
    fn emit(&self, event: EngineEvent) {
        self.events.lock().unwrap().push(event);
    }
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

struct LocalFileHandle {
    uri: ResourceUri,
    path: PathBuf,
    len: u64,
}

impl ResourceHandle for LocalFileHandle {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }
    fn try_local_path(&self) -> Option<&Path> {
        Some(&self.path)
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.len)
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        let f = std::fs::File::open(&self.path)
            .map_err(|e| AppError::file_not_found(&format!("{}: {e}", self.path.display())))?;
        Ok(Box::new(f))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        let f = std::fs::File::open(&self.path)
            .map_err(|e| AppError::file_not_found(&format!("{}: {e}", self.path.display())))?;
        Ok(Box::new(f))
    }
}

struct BundledPdfiumResolver(PathBuf);

impl PluginResolver for BundledPdfiumResolver {
    fn resolve_verified_entry(&self, plugin_id: &str) -> Result<PathBuf, AppError> {
        if plugin_id == "omniview.viewer.pdfium" {
            Ok(self.0.clone())
        } else {
            Err(AppError::plugin_not_installed(plugin_id))
        }
    }
}

fn assemble_test_pdf(objects: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::from(&b"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n"[..]);
    let mut offsets = Vec::with_capacity(objects.len());
    for (idx, body) in objects.iter().enumerate() {
        offsets.push(out.len());
        out.extend_from_slice(format!("{} 0 obj\n", idx + 1).as_bytes());
        out.extend_from_slice(body);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref_offset = out.len();
    out.extend_from_slice(
        format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).as_bytes(),
    );
    for off in offsets {
        out.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
    }
    out.extend_from_slice(
        format!(
            "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
            objects.len() + 1
        )
        .as_bytes(),
    );
    out
}

fn build_rich_pdf_bytes() -> Vec<u8> {
    let attachment_data = b"hello attachment payload";
    let mut att_stream = format!("<< /Length {} >>\nstream\n", attachment_data.len()).into_bytes();
    att_stream.extend_from_slice(attachment_data);
    att_stream.extend_from_slice(b"\nendstream");

    let page_stream = b"BT /F1 14 Tf 72 720 Td (Worker PDF Isolation Alpha Beta) Tj ET\n";
    let mut content_obj = format!("<< /Length {} >>\nstream\n", page_stream.len()).into_bytes();
    content_obj.extend_from_slice(page_stream);
    content_obj.extend_from_slice(b"\nendstream");

    assemble_test_pdf(&[
        // 1: Catalog with Names/EmbeddedFiles & Outlines
        b"<< /Type /Catalog /Pages 2 0 R /Outlines 8 0 R /Names << /EmbeddedFiles << /Names [(note.txt) 6 0 R] >> >> >>".to_vec(),
        // 2: Pages
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        // 3: Page 0
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R /Annots [10 0 R 11 0 R] >>".to_vec(),
        // 4: Font
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
        // 5: Page content
        content_obj,
        // 6: Filespec
        b"<< /Type /Filespec /F (note.txt) /EF << /F 7 0 R >> >>".to_vec(),
        // 7: Embedded stream
        att_stream,
        // 8: Outlines root
        b"<< /Type /Outlines /First 9 0 R /Last 9 0 R /Count 1 >>".to_vec(),
        // 9: Outline item
        b"<< /Title (Section One) /Parent 8 0 R /Dest [3 0 R /XYZ 0 792 0] >>".to_vec(),
        // 10: Text annotation
        b"<< /Type /Annot /Subtype /Text /Rect [100 680 124 704] /T (QA) /Contents (Check worker) >>".to_vec(),
        // 11: Link annotation
        b"<< /Type /Annot /Subtype /Link /Rect [70 715 160 735] /A << /S /URI /URI (https://example.org) >> >>".to_vec(),
    ])
}

fn worker_cfg(exe: &Path, max_active: usize) -> PdfWorkerConfig {
    PdfWorkerConfig::for_executable(exe.to_path_buf())
        .with_env("OMNIVIEW_PDF_WORKER_TEST_HOOKS", "1")
        .with_max_active_workers(max_active)
        .with_request_timeout(Duration::from_secs(10))
}

fn main() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--pdf-worker")
    {
        std::process::exit(run_pdf_worker_stdio());
    }

    let dll = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../apps/desktop/src-tauri/resources/pdfium.dll");
    if !dll.exists() {
        eprintln!("skipping pdf_worker_isolation: pdfium.dll not found");
        return;
    }

    let exe = std::env::current_exe().expect("current test exe");
    let rich_pdf = build_rich_pdf_bytes();

    // 1. Full functional parity over out-of-process worker (local file OpenLocal + MemHandle OpenMemory)
    let temp_dir = std::env::temp_dir().join(format!("omniview_pdf_worker_{}", std::process::id()));
    std::fs::create_dir_all(&temp_dir).expect("mkdir temp");
    let local_pdf_path = temp_dir.join("local_sample.pdf");
    std::fs::write(&local_pdf_path, &rich_pdf).expect("write local pdf");

    let local_handle: Arc<dyn ResourceHandle> = Arc::new(LocalFileHandle {
        uri: ResourceUri::parse(&format!(
            "file:///{}",
            local_pdf_path.to_string_lossy().replace('\\', "/")
        ))
        .expect("uri"),
        path: local_pdf_path.clone(),
        len: rich_pdf.len() as u64,
    });

    let tab_a = PdfViewerSession::open_isolated(
        Arc::clone(&local_handle),
        "local_sample.pdf".into(),
        Some(&dll),
        worker_cfg(&exe, 4),
    )
    .expect("open tab_a in isolated worker");

    let info_a = tab_a.info().expect("info_a");
    assert!(info_a.plugin_installed);
    assert!(!info_a.password_required);
    assert_eq!(info_a.page_count, 1);
    assert_eq!(info_a.outline.len(), 1);
    assert_eq!(info_a.outline[0].title, "Section One");
    assert_eq!(info_a.attachments.len(), 1);
    assert_eq!(info_a.attachments[0].name, "note.txt");

    // Render PNG (normal, lossless, and cropped)
    let (png_bytes, mime) = tab_a
        .render_page(0, 1.0, &CancelToken::new())
        .expect("render page 0");
    assert_eq!(mime, "image/png");
    assert!(png_bytes.starts_with(b"\x89PNG"));

    let (crop_bytes, crop_mime) = tab_a
        .render_page_with_options(
            PdfRenderRequest {
                page_index: 0,
                scale: 2.0,
                rotation_deg: 0,
                crop: Some(PdfRenderCrop {
                    x: 0.0,
                    y: 0.0,
                    w: 0.5,
                    h: 0.5,
                }),
                priority: RenderPriority::High,
                lossless: true,
            },
            &CancelToken::new(),
        )
        .expect("render cropped tile");
    assert_eq!(crop_mime, "image/png");
    assert!(crop_bytes.starts_with(b"\x89PNG"));

    // Text spans, content box, links, annotations, attachment, print BGRA
    let spans = tab_a.get_page_text(0).expect("page text");
    assert!(spans.iter().any(|s| s.text.contains("Isolation")));
    let content_box = tab_a.get_page_content_box(0).expect("content box");
    assert!(content_box.w > 0.0 && content_box.h > 0.0);
    let links = tab_a.get_page_links(0).expect("links");
    assert_eq!(links.len(), 1);
    let annots = tab_a.get_page_annotations(0).expect("annotations");
    assert_eq!(annots.len(), 1);
    assert_eq!(annots[0].contents, "Check worker");
    let (att_name, att_data) = tab_a.extract_attachment(0).expect("extract attachment");
    assert_eq!(att_name, "note.txt");
    assert_eq!(att_data, b"hello attachment payload");
    let print_page = tab_a
        .render_page_for_print(0, 400, &CancelToken::new())
        .expect("print bgra");
    assert!(print_page.width > 0 && print_page.height > 0);
    assert_eq!(
        print_page.bgra.len(),
        (print_page.width as usize) * (print_page.height as usize) * 4
    );

    // Streaming detailed search + CancelToken
    let sink = CaptureSink {
        events: Mutex::new(Vec::new()),
    };
    let search_res = tab_a
        .search_detailed_streaming("Isolation", false, true, 1, 77, &CancelToken::new(), &sink)
        .expect("streaming search");
    assert_eq!(search_res.total_matches, 1);
    assert!(!sink.events.lock().unwrap().is_empty());

    let pre_cancel = CancelToken::new();
    pre_cancel.cancel();
    assert!(tab_a
        .search_detailed_streaming("Alpha", false, false, 1, 78, &pre_cancel, &sink)
        .is_err());

    // 2. Open Tab B concurrently (in-memory OpenMemory path)
    let mem_handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
        uri: ResourceUri::parse("file:///D:/pdfs/tab_b.pdf").expect("uri"),
        bytes: rich_pdf.clone(),
    });
    let tab_b = PdfViewerSession::open_isolated(
        Arc::clone(&mem_handle),
        "tab_b.pdf".into(),
        Some(&dll),
        worker_cfg(&exe, 4),
    )
    .expect("open tab_b in isolated worker");

    // 3. Cross-tab concurrency: stall Tab A for 1500ms while Tab B renders immediately and drops cleanly
    let tab_a_arc = Arc::new(tab_a);
    let stall_a = Arc::clone(&tab_a_arc);
    let stall_thread =
        std::thread::spawn(move || stall_a.test_sleep_worker(1500, &CancelToken::new()));
    std::thread::sleep(Duration::from_millis(50));
    let concurrent_start = Instant::now();
    let (b_png, _) = tab_b
        .render_page(0, 1.0, &CancelToken::new())
        .expect("tab_b must render without waiting for stalled tab_a");
    assert!(b_png.starts_with(b"\x89PNG"));
    drop(tab_b);
    assert!(
        concurrent_start.elapsed() < Duration::from_millis(900),
        "cross-tab render + close took {:?} (expected < 900ms while Tab A slept 1500ms)",
        concurrent_start.elapsed()
    );
    stall_thread
        .join()
        .expect("stall join")
        .expect("stall completed");

    // 4. Crash isolation & transparent recovery:
    // Re-open Tab C; crash Tab A's worker and verify Tab C stays healthy and Tab A recovers.
    let tab_c = PdfViewerSession::open_isolated(
        Arc::clone(&mem_handle),
        "tab_c.pdf".into(),
        Some(&dll),
        worker_cfg(&exe, 4),
    )
    .expect("open tab_c");
    assert!(tab_c.render_page(0, 1.0, &CancelToken::new()).is_ok());

    let crash_err = tab_a_arc
        .test_crash_worker()
        .expect_err("worker crash must return recoverable AppError");
    assert!(crash_err.recoverable);
    assert_eq!(
        crash_err.params["reason"],
        serde_json::json!("plugin_worker_crashed")
    );

    // Tab C is completely unaffected by Tab A's worker process crash.
    assert!(tab_c.render_page(0, 1.25, &CancelToken::new()).is_ok());

    // Tab A transparently respawns a fresh worker on its next request.
    let recovered_png = tab_a_arc
        .render_page(0, 1.25, &CancelToken::new())
        .expect("tab_a must recover transparently on next request");
    assert!(recovered_png.0.starts_with(b"\x89PNG"));
    drop(tab_c);
    drop(tab_a_arc);

    // 5. Provider LRU cap (max_active_workers = 2) and trim_memory() hibernation
    let provider = PdfViewerProvider::new(Some(Arc::new(BundledPdfiumResolver(dll.clone()))))
        .with_worker_config(worker_cfg(&exe, 2));
    let mut sessions: Vec<Arc<dyn omniview_core::DocumentSession>> = Vec::new();
    for idx in 0..3 {
        let uri = ResourceUri::parse(&format!("file:///D:/pdfs/lru_{idx}.pdf")).expect("uri");
        let h: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: uri.clone(),
            bytes: rich_pdf.clone(),
        });
        let doc = provider
            .open(&OpenRequest {
                uri: &uri,
                display_name: &format!("lru_{idx}.pdf"),
                mime_or_ext: "pdf",
                handle: h,
            })
            .expect("open provider session");
        assert!(doc.outline().expect("outline").len() == 1);
        sessions.push(doc);
    }
    assert!(
        provider.active_worker_count() <= 2,
        "LRU cap must keep active workers <= 2, got {}",
        provider.active_worker_count()
    );

    // Waking the evicted oldest session 0 via rendering works transparently without error.
    let wake_uri = ResourceUri::parse("file:///D:/pdfs/lru_0.pdf").expect("uri");
    let wake_ctx = InvokeContext {
        doc_id: 99,
        doc_uri: &wake_uri,
        request_id: 1,
        cancel: CancelToken::new(),
        sink: Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    };
    let evicted_render = sessions[0]
        .as_asset_provider()
        .expect("asset")
        .read_asset("page/0", Some("scale=1.0"), &wake_ctx)
        .expect("wake evicted session render");
    assert!(evicted_render.bytes.starts_with(b"\x89PNG"));
    assert_eq!(
        sessions[0].outline().expect("wake evicted session").len(),
        1
    );
    assert!(provider.active_worker_count() <= 2);

    // Provider trim_memory hibernates all idle non-encrypted workers and frees render cache.
    provider.trim_memory();
    assert_eq!(provider.active_worker_count(), 0);
    let wake_ctx_after_trim = InvokeContext {
        doc_id: 99,
        doc_uri: &wake_uri,
        request_id: 2,
        cancel: CancelToken::new(),
        sink: Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    };
    let trimmed_render = sessions[0]
        .as_asset_provider()
        .expect("asset")
        .read_asset("page/0", Some("scale=1.25"), &wake_ctx_after_trim)
        .expect("wake after trim");
    assert!(trimmed_render.bytes.starts_with(b"\x89PNG"));
    assert_eq!(provider.active_worker_count(), 1);

    drop(sessions);

    // 6. Idle TTL auto-hibernation & transparent wake on subsequent render
    let ttl_provider = PdfViewerProvider::new(Some(Arc::new(BundledPdfiumResolver(dll))))
        .with_worker_config(worker_cfg(&exe, 2).with_idle_ttl(Some(Duration::from_millis(120))));
    let ttl_uri = ResourceUri::parse("file:///D:/pdfs/idle_ttl.pdf").expect("uri");
    let ttl_handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
        uri: ttl_uri.clone(),
        bytes: rich_pdf,
    });
    let ttl_doc = ttl_provider
        .open(&OpenRequest {
            uri: &ttl_uri,
            display_name: "idle_ttl.pdf",
            mime_or_ext: "pdf",
            handle: ttl_handle,
        })
        .expect("open ttl pdf");
    assert_eq!(ttl_doc.outline().expect("ttl outline").len(), 1);
    assert_eq!(ttl_provider.active_worker_count(), 1);

    let deadline = Instant::now() + Duration::from_secs(2);
    while ttl_provider.active_worker_count() > 0 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    assert_eq!(
        ttl_provider.active_worker_count(),
        0,
        "idle worker should auto-hibernate after idle_ttl expires"
    );

    let ttl_ctx = InvokeContext {
        doc_id: 100,
        doc_uri: &ttl_uri,
        request_id: 3,
        cancel: CancelToken::new(),
        sink: Arc::new(CaptureSink {
            events: Mutex::new(Vec::new()),
        }),
    };
    let woken = ttl_doc
        .as_asset_provider()
        .expect("asset")
        .read_asset("page/0", Some("scale=1.5"), &ttl_ctx)
        .expect("render after idle ttl");
    assert!(woken.bytes.starts_with(b"\x89PNG"));
    assert_eq!(ttl_provider.active_worker_count(), 1);

    drop(ttl_doc);
    let _ = std::fs::remove_dir_all(&temp_dir);
    println!("pdf_worker_isolation integration suite passed.");
}
