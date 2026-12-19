use crate::link_repair::RawExtractedLink;
use crate::pdfium_ffi::{sanitize_attachment_filename, OpenPdfError, PdfiumDoc};
use crate::scheduler::{RenderPriority, MAX_CONSECUTIVE_HIGH, MAX_CONSECUTIVE_NORMAL};
use crate::session::{
    PdfAttachmentItem, PdfContentBox, PdfDocumentMetadata, PdfOutlineItem, PdfPageAnnotation,
    PdfPageMetric, PdfRenderCrop, PdfRenderedPrintPage, PdfSearchResponse, PdfTextSpan,
};
use omniview_core::{AppError, CancelToken, EngineEvent, EventSink};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, RwLock, Weak};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const PDF_WORKER_MAGIC: [u8; 4] = *b"OVPF";
/// Wire protocol version exchanged in the mandatory Hello handshake right
/// after spawn. Bump on any incompatible framing/payload change; a mismatch
/// is a hard, explicit spawn failure instead of undefined behaviour later.
const PDF_WORKER_PROTOCOL_VERSION: u32 = 1;
/// Binary payloads (rendered pages, attachments, memory-opened PDFs).
const MAX_PDF_WORKER_FRAME_BYTES: usize = 128 * 1024 * 1024;
/// JSON payloads (requests, replies, progress) never need binary-frame room.
const MAX_PDF_WORKER_JSON_FRAME_BYTES: usize = 32 * 1024 * 1024;
const PDF_WORKER_PLUGIN_ID: &str = "omniview.viewer.pdfium";
const DEFAULT_MAX_ACTIVE_PDF_WORKERS: usize = 6;
pub(crate) const DEFAULT_PDF_WORKER_IDLE_TTL: Duration = Duration::from_secs(180);
const DEFAULT_PDF_WORKER_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Absolute per-request ceiling: valid progress may extend the idle
/// deadline, but never past this total budget.
const DEFAULT_PDF_WORKER_TOTAL_REQUEST_TIMEOUT: Duration = Duration::from_secs(300);
const PDF_WORKER_POLL_INTERVAL: Duration = Duration::from_millis(25);
const PDF_WORKER_POOL_THREADS: usize = 4;
/// Bounds on every queue/map a peer can grow: parent in-flight requests,
/// worker job queue (and therefore its cancel map), and per-request
/// buffered response frames.
const MAX_PDF_WORKER_IN_FLIGHT: usize = 64;
const MAX_PDF_WORKER_QUEUED_JOBS: usize = 64;
const MAX_BUFFERED_RESPONSE_FRAMES: usize = 64;
/// Invalid progress frames tolerated per request before the worker is
/// treated as protocol-violating and shut down.
const MAX_INVALID_PROGRESS_FRAMES: usize = 16;
const MAX_ATTACHMENT_NAME_BYTES: usize = 4096;
const MAX_RENDER_MIME_BYTES: usize = 64;
/// Prefix for the worker's own stderr diagnostics; only lines carrying it
/// are ever surfaced in crash details (native library noise is drained and
/// dropped so document paths cannot leak through it).
const WORKER_STDERR_PREFIX: &str = "omniview-pdf-worker:";
#[cfg(debug_assertions)]
const TEST_HOOKS_ENV: &str = "OMNIVIEW_PDF_WORKER_TEST_HOOKS";

#[derive(Debug, Clone)]
pub struct PdfWorkerConfig {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub max_active_workers: usize,
    pub request_timeout: Duration,
    pub total_request_timeout: Duration,
    pub handshake_timeout: Option<Duration>,
    pub idle_ttl: Option<Duration>,
}

impl PdfWorkerConfig {
    pub fn for_executable(program: PathBuf) -> Self {
        Self {
            program,
            args: vec!["--pdf-worker".to_string()],
            env: Vec::new(),
            max_active_workers: DEFAULT_MAX_ACTIVE_PDF_WORKERS,
            request_timeout: DEFAULT_PDF_WORKER_REQUEST_TIMEOUT,
            total_request_timeout: DEFAULT_PDF_WORKER_TOTAL_REQUEST_TIMEOUT,
            handshake_timeout: None,
            idle_ttl: Some(DEFAULT_PDF_WORKER_IDLE_TTL),
        }
    }

    pub fn with_env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.push((key.into(), value.into()));
        self
    }

    pub fn with_max_active_workers(mut self, max_active_workers: usize) -> Self {
        self.max_active_workers = max_active_workers.max(1);
        self
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout.max(Duration::from_millis(1));
        self
    }

    pub fn with_total_request_timeout(mut self, timeout: Duration) -> Self {
        self.total_request_timeout = timeout.max(Duration::from_millis(1));
        self
    }

    pub fn with_handshake_timeout(mut self, timeout: Duration) -> Self {
        self.handshake_timeout =
            Some(timeout.clamp(Duration::from_secs(1), Duration::from_secs(30)));
        self
    }

    pub fn with_idle_ttl(mut self, idle_ttl: Option<Duration>) -> Self {
        self.idle_ttl = idle_ttl.map(|d| d.max(Duration::from_millis(1)));
        self
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum PdfFrameKind {
    RequestJson = 1,
    RequestBinary = 2,
    ResponseJson = 3,
    ResponseBinary = 4,
    ProgressEvent = 5,
    Cancel = 6,
    Shutdown = 7,
    Hello = 8,
}

impl PdfFrameKind {
    fn from_byte(b: u8) -> io::Result<Self> {
        match b {
            1 => Ok(Self::RequestJson),
            2 => Ok(Self::RequestBinary),
            3 => Ok(Self::ResponseJson),
            4 => Ok(Self::ResponseBinary),
            5 => Ok(Self::ProgressEvent),
            6 => Ok(Self::Cancel),
            7 => Ok(Self::Shutdown),
            8 => Ok(Self::Hello),
            other => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unknown pdf worker frame kind: {other}"),
            )),
        }
    }
}

fn frame_payload_cap(kind: PdfFrameKind) -> usize {
    match kind {
        PdfFrameKind::RequestBinary | PdfFrameKind::ResponseBinary => MAX_PDF_WORKER_FRAME_BYTES,
        _ => MAX_PDF_WORKER_JSON_FRAME_BYTES,
    }
}

fn write_pdf_frame<W: Write>(
    writer: &mut W,
    req_id: u64,
    kind: PdfFrameKind,
    payload: &[u8],
) -> io::Result<()> {
    if payload.len() > frame_payload_cap(kind) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "pdf worker frame exceeds cap",
        ));
    }
    let mut header = [0u8; 17];
    header[0..4].copy_from_slice(&PDF_WORKER_MAGIC);
    header[4..12].copy_from_slice(&req_id.to_le_bytes());
    header[12] = kind as u8;
    header[13..17].copy_from_slice(&(payload.len() as u32).to_le_bytes());
    writer.write_all(&header)?;
    if !payload.is_empty() {
        writer.write_all(payload)?;
    }
    writer.flush()
}

fn read_pdf_frame<R: Read>(reader: &mut R) -> io::Result<(u64, PdfFrameKind, Vec<u8>)> {
    let mut header = [0u8; 17];
    reader.read_exact(&mut header)?;
    if header[0..4] != PDF_WORKER_MAGIC {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid pdf worker frame magic",
        ));
    }
    let req_id = u64::from_le_bytes(header[4..12].try_into().expect("8-byte req_id"));
    let kind = PdfFrameKind::from_byte(header[12])?;
    let payload_len = u32::from_le_bytes(header[13..17].try_into().expect("4-byte len")) as usize;
    // Reject over-cap declarations before allocating anything sized by them,
    // then grow the buffer only as bytes actually arrive so a peer that
    // declares a large frame and stalls cannot force a huge allocation.
    if payload_len > frame_payload_cap(kind) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "pdf worker frame exceeds cap",
        ));
    }
    let mut payload = Vec::with_capacity(payload_len.min(1024 * 1024));
    if payload_len > 0 {
        let read = reader.take(payload_len as u64).read_to_end(&mut payload)?;
        if read != payload_len {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "truncated pdf worker frame payload",
            ));
        }
    }
    Ok((req_id, kind, payload))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum PdfWorkerRequest {
    OpenLocal {
        library_path: PathBuf,
        file_path: PathBuf,
        stream_threshold_bytes: u64,
        password: Option<String>,
    },
    GetSummary,
    GetInitialInfo {
        max_initial_pages: u32,
    },
    GetDocumentDetails,
    PageMetrics,
    OutlineWithMetrics {
        pages: Vec<PdfPageMetric>,
    },
    RenderPage {
        page_index: u32,
        scale: f32,
        rotation_deg: u16,
        crop: Option<PdfRenderCrop>,
        priority: RenderPriority,
        lossless: bool,
    },
    ExtractTextSpans {
        page_index: u32,
    },
    ComputeContentBox {
        page_index: u32,
    },
    ExtractLinksWithText {
        page_index: u32,
    },
    ExtractAnnotations {
        page_index: u32,
    },
    ExtractAttachment {
        index: u32,
    },
    RenderPrintBgra {
        page_index: u32,
        max_dim_px: u32,
    },
    SearchDetailed {
        query: String,
        case_sensitive: bool,
        whole_word: bool,
        doc_id: u64,
        request_id: u64,
        stream_events: bool,
    },
    SearchLegacy {
        query: String,
        case_sensitive: bool,
        doc_id: u64,
        request_id: u64,
    },
    TestCrash,
    TestSleep {
        millis: u64,
    },
}

#[derive(Debug, Serialize, Deserialize)]
struct OpenMemoryMeta {
    library_path: PathBuf,
    password: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PdfWorkerInitialSummary {
    pub page_count: u32,
    pub initial_pages: Vec<PdfPageMetric>,
    pub metadata: PdfDocumentMetadata,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct PdfWorkerSummary {
    pub pages: Vec<PdfPageMetric>,
    pub outline: Vec<PdfOutlineItem>,
    pub attachments: Vec<PdfAttachmentItem>,
    pub metadata: PdfDocumentMetadata,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum PdfWorkerJsonReply {
    Ok { data: serde_json::Value },
    Err { error: AppError },
    PasswordRequired,
}

#[derive(Debug, Serialize, Deserialize)]
struct PdfWorkerHello {
    protocol_version: u32,
}

/// The only progress events a given request may legitimately emit. Anything
/// else arriving on the request's channel is dropped without extending the
/// deadline, so a compromised/buggy worker cannot keep a request (or itself)
/// alive forever or inject events for other documents/requests.
#[derive(Debug, Clone, Copy)]
enum ExpectedProgress {
    None,
    SearchDetailed { doc_id: u64, request_id: u64 },
    SearchLegacy { doc_id: u64, request_id: u64 },
}

fn progress_is_expected(expected: ExpectedProgress, event: &EngineEvent) -> bool {
    match (expected, event) {
        (
            ExpectedProgress::SearchDetailed { doc_id, request_id },
            EngineEvent::ViewerEvent {
                doc_id: ev_doc,
                viewer_kind,
                topic,
                request_id: ev_request,
                ..
            },
        ) => {
            *ev_doc == doc_id
                && viewer_kind == "pdf"
                && topic == crate::session::PdfSearchProgress::TOPIC
                && *ev_request == Some(request_id)
        }
        (
            ExpectedProgress::SearchLegacy { doc_id, request_id },
            EngineEvent::SearchHitBatch {
                doc_id: ev_doc,
                request_id: ev_request,
                ..
            },
        ) => *ev_doc == doc_id && *ev_request == request_id,
        _ => false,
    }
}

/// Idle deadline after valid progress, clamped to the absolute total cap.
fn extended_deadline(now: Instant, idle_timeout: Duration, hard_deadline: Instant) -> Instant {
    (now + idle_timeout).min(hard_deadline)
}

fn protocol_violation(detail: &str) -> AppError {
    AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, detail.to_string())
}

fn validate_page_metrics(pages: &[PdfPageMetric]) -> Result<(), AppError> {
    for (idx, page) in pages.iter().enumerate() {
        if page.page_index != idx as u32
            || !page.width_pt.is_finite()
            || !page.height_pt.is_finite()
            || page.width_pt <= 0.0
            || page.height_pt <= 0.0
        {
            return Err(protocol_violation("invalid page metrics from pdf worker"));
        }
    }
    Ok(())
}

fn validate_and_sanitize_summary(summary: &mut PdfWorkerSummary) -> Result<(), AppError> {
    validate_page_metrics(&summary.pages)?;
    // Never trust worker-supplied attachment names in the parent process:
    // re-sanitize before they can reach any filesystem path construction.
    for item in &mut summary.attachments {
        item.name = sanitize_attachment_filename(&item.name, item.index);
    }
    Ok(())
}

/// Render payload: `[mime_len u32][mime][image bytes]`. The declared mime
/// must be a known type AND match the image magic bytes.
fn parse_render_payload(payload: &[u8]) -> Result<(Vec<u8>, &'static str), AppError> {
    if payload.len() < 4 {
        return Err(protocol_violation("truncated rendered page payload"));
    }
    let mime_len = u32::from_le_bytes(payload[0..4].try_into().expect("4 bytes")) as usize;
    if mime_len == 0 || mime_len > MAX_RENDER_MIME_BYTES {
        return Err(protocol_violation("invalid rendered page mime length"));
    }
    let body_start = 4usize.saturating_add(mime_len);
    if body_start >= payload.len() {
        return Err(protocol_violation("invalid rendered page mime length"));
    }
    let mime = std::str::from_utf8(&payload[4..body_start])
        .map_err(|_| protocol_violation("invalid rendered page mime encoding"))?;
    let body = &payload[body_start..];
    let magic_ok = match mime {
        "image/png" => body.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => body.starts_with(b"\xff\xd8\xff"),
        _ => false,
    };
    if !magic_ok {
        return Err(protocol_violation(
            "rendered page mime does not match image magic bytes",
        ));
    }
    let mime: &'static str = if mime == "image/jpeg" {
        "image/jpeg"
    } else {
        "image/png"
    };
    Ok((body.to_vec(), mime))
}

/// Attachment payload: `[name_len u32][name][bytes]`, name re-sanitized here.
fn parse_attachment_payload(payload: &[u8], index: u32) -> Result<(String, Vec<u8>), AppError> {
    if payload.len() < 4 {
        return Err(protocol_violation("truncated attachment worker payload"));
    }
    let name_len = u32::from_le_bytes(payload[0..4].try_into().expect("4 bytes")) as usize;
    if name_len > MAX_ATTACHMENT_NAME_BYTES {
        return Err(protocol_violation("invalid attachment name length"));
    }
    let body_start = 4usize.saturating_add(name_len);
    if body_start > payload.len() {
        return Err(protocol_violation("invalid attachment name length"));
    }
    let raw_name = String::from_utf8(payload[4..body_start].to_vec())
        .map_err(|_| AppError::corrupted_document("invalid utf8 attachment name"))?;
    Ok((
        sanitize_attachment_filename(&raw_name, index),
        payload[body_start..].to_vec(),
    ))
}

/// Print payload: `[width u32][height u32][width_pt f32][height_pt f32][BGRA]`.
/// Dimensions must be sane, within the requested cap, and exactly match the
/// BGRA byte length (checked arithmetic, no overflow wrap).
fn parse_print_payload(payload: &[u8], max_dim_px: u32) -> Result<PdfRenderedPrintPage, AppError> {
    if payload.len() < 16 {
        return Err(protocol_violation("truncated print bgra worker payload"));
    }
    let width = u32::from_le_bytes(payload[0..4].try_into().expect("4 bytes"));
    let height = u32::from_le_bytes(payload[4..8].try_into().expect("4 bytes"));
    let width_pt = f32::from_le_bytes(payload[8..12].try_into().expect("4 bytes"));
    let height_pt = f32::from_le_bytes(payload[12..16].try_into().expect("4 bytes"));
    // The worker clamps the requested cap into [256, 3600]; mirror that bound.
    let dim_cap = max_dim_px.clamp(256, 3600);
    let expected_bgra = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4));
    if width == 0
        || height == 0
        || width > dim_cap
        || height > dim_cap
        || !width_pt.is_finite()
        || !height_pt.is_finite()
        || width_pt <= 0.0
        || height_pt <= 0.0
        || expected_bgra != Some(payload.len() - 16)
    {
        return Err(protocol_violation(
            "print bgra dimensions do not match payload length",
        ));
    }
    Ok(PdfRenderedPrintPage {
        width,
        height,
        width_pt,
        height_pt,
        bgra: payload[16..].to_vec(),
    })
}

pub(crate) enum WorkerOpenOutcome {
    Ready,
    PasswordRequired,
}

enum IncomingFrame {
    Json(PdfWorkerJsonReply),
    Binary(Vec<u8>),
    Progress(EngineEvent),
    ProtocolError(String),
    Disconnected(String),
}

#[derive(Default)]
struct MailboxState {
    progress: VecDeque<EngineEvent>,
    terminal: Option<IncomingFrame>,
    closed: bool,
}

/// Non-blocking per-request mailbox: the shared stdout reader thread only
/// takes the short mutex and never blocks on a slow or closed consumer.
struct RequestMailbox {
    state: Mutex<MailboxState>,
    cv: Condvar,
}

impl RequestMailbox {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(MailboxState::default()),
            cv: Condvar::new(),
        })
    }

    fn push_progress(&self, ev: EngineEvent) {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.terminal.is_some() || guard.closed {
            return;
        }
        if guard.progress.len() < MAX_BUFFERED_RESPONSE_FRAMES {
            guard.progress.push_back(ev);
            drop(guard);
            self.cv.notify_one();
        }
    }

    fn set_terminal(&self, frame: IncomingFrame) {
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.terminal.is_none() {
            guard.terminal = Some(frame);
        }
        drop(guard);
        self.cv.notify_all();
    }

    fn recv_timeout(&self, timeout: Duration) -> Result<IncomingFrame, ()> {
        let deadline = Instant::now() + timeout;
        let mut guard = self.state.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            if let Some(ev) = guard.progress.pop_front() {
                return Ok(IncomingFrame::Progress(ev));
            }
            if let Some(term) = guard.terminal.take() {
                guard.closed = true;
                return Ok(term);
            }
            if guard.closed {
                return Ok(IncomingFrame::Disconnected(
                    "pdf worker channel closed".to_string(),
                ));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(());
            }
            let (next_guard, _) = self
                .cv
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(|p| p.into_inner());
            guard = next_guard;
        }
    }
}

struct HighPriorityGuard<'a>(&'a AtomicUsize);

impl Drop for HighPriorityGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

pub struct PdfWorkerClient {
    request_timeout: Duration,
    total_request_timeout: Duration,
    alive: Arc<AtomicBool>,
    is_streaming: AtomicBool,
    high_priority_in_flight: AtomicUsize,
    next_req_id: AtomicU64,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
    in_flight: Arc<Mutex<HashMap<u64, Arc<RequestMailbox>>>>,
    reader_thread: Mutex<Option<JoinHandle<()>>>,
    /// Last own-prefix stderr lines from the worker, for crash diagnostics.
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

impl PdfWorkerClient {
    fn spawn(config: &PdfWorkerConfig) -> Result<Arc<Self>, AppError> {
        let mut cmd = Command::new(&config.program);
        cmd.args(&config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // Sandbox-lite: the worker parses untrusted documents, so it gets a
        // cleared environment (only the system variables the OS loader and
        // pdfium need) and a neutral working directory instead of inheriting
        // the user's shell environment and current folder. A full Windows
        // Job Object / restricted token is intentionally not hand-rolled
        // here: crates must not depend on the `windows` crate, and unverified
        // raw Win32 FFI would be worse than this documented residual risk.
        cmd.env_clear();
        for key in [
            "SystemRoot",
            "SystemDrive",
            "WINDIR",
            "ProgramData",
            "NUMBER_OF_PROCESSORS",
            "TEMP",
            "TMP",
            "LANG",
            "LC_ALL",
            "TZ",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        for (key, value) in &config.env {
            // Test hooks are a debug-build-only facility; never let a
            // release worker be armed through configuration either.
            #[cfg(not(debug_assertions))]
            if key == "OMNIVIEW_PDF_WORKER_TEST_HOOKS" {
                continue;
            }
            cmd.env(key, value);
        }
        let temp_dir = std::env::temp_dir();
        if temp_dir.is_dir() {
            cmd.current_dir(&temp_dir);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, format!("spawn pdf worker: {e}"))
        })?;
        let mut stdin = child.stdin.take().ok_or_else(|| {
            AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, "missing pdf worker stdin")
        })?;
        let mut stdout = child.stdout.take().ok_or_else(|| {
            AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, "missing pdf worker stdout")
        })?;
        let stderr_tail: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::new()));
        if let Some(stderr) = child.stderr.take() {
            let tail = Arc::clone(&stderr_tail);
            let _ = std::thread::Builder::new()
                .name("omniview-pdf-worker-stderr".to_string())
                .spawn(move || {
                    // Always drain so a chatty native library cannot block
                    // the worker on a full stderr pipe. Only our own
                    // prefixed lines are retained/surfaced.
                    for line in BufReader::new(stderr).lines() {
                        let Ok(line) = line else { break };
                        if line.starts_with(WORKER_STDERR_PREFIX) {
                            #[cfg(debug_assertions)]
                            eprintln!("[pdf-worker] {line}");
                            let mut guard = tail.lock().unwrap_or_else(|p| p.into_inner());
                            guard.push_back(line.chars().take(256).collect());
                            while guard.len() > 16 {
                                guard.pop_front();
                            }
                        }
                    }
                });
        }

        let alive = Arc::new(AtomicBool::new(true));
        let in_flight: Arc<Mutex<HashMap<u64, Arc<RequestMailbox>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let reader_alive = Arc::clone(&alive);
        let reader_map = Arc::clone(&in_flight);
        let (hello_tx, hello_rx) = mpsc::sync_channel::<Result<(), String>>(1);

        let reader_handle = std::thread::spawn(move || {
            // Mandatory version handshake before any request is dispatched.
            let hello_result = (|| -> Result<(), String> {
                let (req_id, kind, payload) = read_pdf_frame(&mut stdout)
                    .map_err(|e| format!("pdf worker handshake read failed: {e}"))?;
                if req_id != 0 || kind != PdfFrameKind::Hello {
                    return Err(format!(
                        "pdf worker handshake expected hello frame, got req_id={req_id} kind={kind:?}"
                    ));
                }
                let hello: PdfWorkerHello = serde_json::from_slice(&payload)
                    .map_err(|e| format!("pdf worker handshake malformed: {e}"))?;
                if hello.protocol_version != PDF_WORKER_PROTOCOL_VERSION {
                    return Err(format!(
                        "pdf worker protocol version mismatch: expected {}, worker reported {}",
                        PDF_WORKER_PROTOCOL_VERSION, hello.protocol_version
                    ));
                }
                Ok(())
            })();
            let handshake_ok = hello_result.is_ok();
            let _ = hello_tx.send(hello_result);
            if !handshake_ok {
                reader_alive.store(false, Ordering::Release);
                return;
            }
            let abort_protocol = |reason: String| {
                reader_alive.store(false, Ordering::Release);
                let mut map = reader_map.lock().unwrap_or_else(|p| p.into_inner());
                for (_, mb) in map.drain() {
                    mb.set_terminal(IncomingFrame::ProtocolError(reason.clone()));
                }
            };
            loop {
                match read_pdf_frame(&mut stdout) {
                    Ok((req_id, kind, payload)) => match kind {
                        PdfFrameKind::ProgressEvent => match serde_json::from_slice(&payload) {
                            Ok(ev) => {
                                let mb_opt = {
                                    let map = reader_map.lock().unwrap_or_else(|p| p.into_inner());
                                    map.get(&req_id).cloned()
                                };
                                if let Some(mb) = mb_opt {
                                    mb.push_progress(ev);
                                }
                            }
                            Err(err) => {
                                abort_protocol(format!("invalid worker progress event: {err}"));
                                break;
                            }
                        },
                        PdfFrameKind::ResponseJson => match serde_json::from_slice(&payload) {
                            Ok(reply) => {
                                let mb_opt = {
                                    let mut map =
                                        reader_map.lock().unwrap_or_else(|p| p.into_inner());
                                    map.remove(&req_id)
                                };
                                if let Some(mb) = mb_opt {
                                    mb.set_terminal(IncomingFrame::Json(reply));
                                }
                            }
                            Err(err) => {
                                abort_protocol(format!("invalid worker json reply: {err}"));
                                break;
                            }
                        },
                        PdfFrameKind::ResponseBinary => {
                            let mb_opt = {
                                let mut map = reader_map.lock().unwrap_or_else(|p| p.into_inner());
                                map.remove(&req_id)
                            };
                            if let Some(mb) = mb_opt {
                                mb.set_terminal(IncomingFrame::Binary(payload));
                            }
                        }
                        _ => {
                            abort_protocol(format!("unexpected frame kind from worker: {kind:?}"));
                            break;
                        }
                    },
                    Err(err) => {
                        reader_alive.store(false, Ordering::Release);
                        let mut map = reader_map.lock().unwrap_or_else(|p| p.into_inner());
                        let msg = format!("pdf worker pipe closed: {err}");
                        for (_, mb) in map.drain() {
                            mb.set_terminal(IncomingFrame::Disconnected(msg.clone()));
                        }
                        break;
                    }
                }
            }
        });

        let hello_payload = serde_json::to_vec(&PdfWorkerHello {
            protocol_version: PDF_WORKER_PROTOCOL_VERSION,
        })
        .expect("serialize hello");
        let handshake_timeout = config.handshake_timeout.unwrap_or_else(|| {
            config
                .request_timeout
                .clamp(Duration::from_secs(1), Duration::from_secs(10))
        });
        let handshake = write_pdf_frame(&mut stdin, 0, PdfFrameKind::Hello, &hello_payload)
            .map_err(|e| format!("pdf worker handshake write failed: {e}"))
            .and_then(|()| {
                hello_rx
                    .recv_timeout(handshake_timeout)
                    .map_err(|_| {
                        format!(
                            "pdf worker handshake timed out after {}ms",
                            handshake_timeout.as_millis()
                        )
                    })
                    .and_then(|r| r)
            });
        if let Err(detail) = handshake {
            alive.store(false, Ordering::Release);
            drop(stdin);
            let _ = child.kill();
            let _ = child.wait();
            let _ = reader_handle.join();
            let tail = stderr_tail
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .back()
                .cloned();
            return Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                match tail {
                    Some(line) => format!("{detail}; worker stderr: {line}"),
                    None => detail,
                },
            ));
        }

        Ok(Arc::new(Self {
            request_timeout: config.request_timeout,
            total_request_timeout: config.total_request_timeout.max(config.request_timeout),
            alive,
            is_streaming: AtomicBool::new(false),
            high_priority_in_flight: AtomicUsize::new(0),
            next_req_id: AtomicU64::new(1),
            stdin: Mutex::new(Some(stdin)),
            child: Mutex::new(Some(child)),
            in_flight,
            reader_thread: Mutex::new(Some(reader_handle)),
            stderr_tail,
        }))
    }

    pub(crate) fn spawn_and_open_local(
        config: &PdfWorkerConfig,
        library_path: &Path,
        file_path: &Path,
        stream_threshold_bytes: u64,
        password: Option<&str>,
    ) -> Result<(Arc<Self>, WorkerOpenOutcome), AppError> {
        let client = Self::spawn(config)?;
        let outcome =
            client.open_local(library_path, file_path, stream_threshold_bytes, password)?;
        Ok((client, outcome))
    }

    pub(crate) fn spawn_and_open_memory(
        config: &PdfWorkerConfig,
        library_path: &Path,
        bytes: &[u8],
        password: Option<&str>,
    ) -> Result<(Arc<Self>, WorkerOpenOutcome), AppError> {
        let client = Self::spawn(config)?;
        let outcome = client.open_memory(library_path, bytes, password)?;
        Ok((client, outcome))
    }

    pub fn is_alive(&self) -> bool {
        if !self.alive.load(Ordering::Acquire) {
            return false;
        }
        let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
        match guard.as_mut() {
            None => false,
            Some(ch) => !matches!(ch.try_wait(), Ok(Some(_)) | Err(_)),
        }
    }

    pub fn is_streaming(&self) -> bool {
        self.is_streaming.load(Ordering::Acquire)
    }

    pub fn has_high_priority_in_flight(&self) -> bool {
        self.high_priority_in_flight.load(Ordering::Acquire) > 0
    }

    pub fn shutdown(&self) {
        self.alive.store(false, Ordering::Release);
        {
            let mut stdin_guard = self.stdin.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(mut stdin) = stdin_guard.take() {
                let _ = write_pdf_frame(&mut stdin, 0, PdfFrameKind::Shutdown, &[]);
            }
        }
        {
            let mut child_guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(mut child) = child_guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        {
            let mut map = self.in_flight.lock().unwrap_or_else(|p| p.into_inner());
            for (_, mb) in map.drain() {
                mb.set_terminal(IncomingFrame::Disconnected(
                    "pdf worker shut down".to_string(),
                ));
            }
        }
        if let Some(handle) = self
            .reader_thread
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take()
        {
            let _ = handle.join();
        }
    }

    fn send_frame(&self, req_id: u64, kind: PdfFrameKind, payload: &[u8]) -> Result<(), AppError> {
        let mut stdin_guard = self.stdin.lock().unwrap_or_else(|p| p.into_inner());
        let Some(stdin) = stdin_guard.as_mut() else {
            return Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                "pdf worker stdin closed",
            ));
        };
        if let Err(err) = write_pdf_frame(stdin, req_id, kind, payload) {
            drop(stdin_guard);
            self.shutdown();
            return Err(self.crash_error(format!("pdf worker write failed: {err}"), true));
        }
        Ok(())
    }

    /// `worker_died` marks failures where the process is gone (pipe closed,
    /// write failed) as opposed to timeouts/protocol violations; only the
    /// former are safe to retry once on a fresh worker.
    fn crash_error(&self, detail: String, worker_died: bool) -> AppError {
        let tail = self
            .stderr_tail
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .back()
            .cloned();
        let mut error = AppError::plugin_crashed(
            PDF_WORKER_PLUGIN_ID,
            match tail {
                Some(line) => format!("{detail}; worker stderr: {line}"),
                None => detail,
            },
        );
        if worker_died {
            if let Some(obj) = error.params.as_object_mut() {
                obj.insert("worker_died".to_string(), serde_json::Value::Bool(true));
            }
        }
        error
    }

    fn call_raw(
        &self,
        kind: PdfFrameKind,
        payload: &[u8],
        cancel: Option<&CancelToken>,
        sink: Option<&dyn EventSink>,
        expected_progress: ExpectedProgress,
    ) -> Result<IncomingFrame, AppError> {
        if cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(AppError::internal("cancelled"));
        }
        if !self.is_alive() {
            return Err(self.crash_error("pdf worker not running".to_string(), true));
        }

        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let mailbox = RequestMailbox::new();
        {
            let mut map = self.in_flight.lock().unwrap_or_else(|p| p.into_inner());
            if map.len() >= MAX_PDF_WORKER_IN_FLIGHT {
                return Err(AppError::internal(format!(
                    "pdf worker request queue full ({MAX_PDF_WORKER_IN_FLIGHT} in flight)"
                )));
            }
            map.insert(req_id, Arc::clone(&mailbox));
        }
        let remove_in_flight = |client: &Self| {
            client
                .in_flight
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&req_id);
        };

        if let Err(err) = self.send_frame(req_id, kind, payload) {
            remove_in_flight(self);
            return Err(err);
        }

        let started = Instant::now();
        let hard_deadline = started + self.total_request_timeout;
        let mut deadline = extended_deadline(started, self.request_timeout, hard_deadline);
        let mut invalid_progress = 0usize;
        loop {
            if cancel.is_some_and(CancelToken::is_cancelled) {
                let _ = self.send_frame(req_id, PdfFrameKind::Cancel, &[]);
                remove_in_flight(self);
                return Err(AppError::internal("cancelled"));
            }
            let now = Instant::now();
            if now >= deadline {
                remove_in_flight(self);
                drop(mailbox);
                self.shutdown();
                return Err(self.crash_error(
                    format!(
                        "pdf worker timed out after {}ms (idle {}ms, total cap {}ms)",
                        now.duration_since(started).as_millis(),
                        self.request_timeout.as_millis(),
                        self.total_request_timeout.as_millis()
                    ),
                    false,
                ));
            }
            let slice = (deadline - now).min(PDF_WORKER_POLL_INTERVAL);
            match mailbox.recv_timeout(slice) {
                Ok(IncomingFrame::Progress(ev)) => {
                    if progress_is_expected(expected_progress, &ev) {
                        if let Some(event_sink) = sink {
                            event_sink.emit(ev);
                        }
                        // Valid progress extends the idle deadline, but
                        // never past the absolute total cap.
                        deadline =
                            extended_deadline(Instant::now(), self.request_timeout, hard_deadline);
                    } else {
                        invalid_progress += 1;
                        if invalid_progress > MAX_INVALID_PROGRESS_FRAMES {
                            remove_in_flight(self);
                            drop(mailbox);
                            self.shutdown();
                            return Err(self.crash_error(
                                "pdf worker sent unexpected progress events".to_string(),
                                false,
                            ));
                        }
                    }
                }
                Ok(IncomingFrame::ProtocolError(reason)) => {
                    remove_in_flight(self);
                    drop(mailbox);
                    self.shutdown();
                    return Err(self.crash_error(reason, false));
                }
                Ok(IncomingFrame::Disconnected(reason)) => {
                    remove_in_flight(self);
                    return Err(self.crash_error(reason, true));
                }
                Ok(final_frame) => {
                    remove_in_flight(self);
                    return Ok(final_frame);
                }
                Err(()) => continue,
            }
        }
    }

    fn call_json_reply(
        &self,
        req: &PdfWorkerRequest,
        cancel: Option<&CancelToken>,
        sink: Option<&dyn EventSink>,
    ) -> Result<PdfWorkerJsonReply, AppError> {
        let encoded = serde_json::to_vec(req)
            .map_err(|e| AppError::internal(format!("serialize pdf worker request: {e}")))?;
        let expected_progress = match req {
            PdfWorkerRequest::SearchDetailed {
                doc_id,
                request_id,
                stream_events: true,
                ..
            } => ExpectedProgress::SearchDetailed {
                doc_id: *doc_id,
                request_id: *request_id,
            },
            PdfWorkerRequest::SearchLegacy {
                doc_id, request_id, ..
            } => ExpectedProgress::SearchLegacy {
                doc_id: *doc_id,
                request_id: *request_id,
            },
            _ => ExpectedProgress::None,
        };
        match self.call_raw(
            PdfFrameKind::RequestJson,
            &encoded,
            cancel,
            sink,
            expected_progress,
        )? {
            IncomingFrame::Json(reply) => Ok(reply),
            IncomingFrame::Binary(_) => {
                self.shutdown();
                Err(AppError::plugin_crashed(
                    PDF_WORKER_PLUGIN_ID,
                    "unexpected binary reply for json request",
                ))
            }
            IncomingFrame::Progress(_)
            | IncomingFrame::ProtocolError(_)
            | IncomingFrame::Disconnected(_) => Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                "unexpected terminal frame",
            )),
        }
    }

    fn call_json<T: serde::de::DeserializeOwned>(
        &self,
        req: &PdfWorkerRequest,
        cancel: Option<&CancelToken>,
        sink: Option<&dyn EventSink>,
    ) -> Result<T, AppError> {
        match self.call_json_reply(req, cancel, sink)? {
            PdfWorkerJsonReply::Ok { data } => serde_json::from_value(data)
                .map_err(|e| AppError::internal(format!("decode pdf worker reply: {e}"))),
            PdfWorkerJsonReply::Err { error } => Err(error),
            PdfWorkerJsonReply::PasswordRequired => {
                Err(AppError::permission_denied("pdf_password_required"))
            }
        }
    }

    fn call_binary(
        &self,
        req: &PdfWorkerRequest,
        cancel: Option<&CancelToken>,
    ) -> Result<Vec<u8>, AppError> {
        let encoded = serde_json::to_vec(req)
            .map_err(|e| AppError::internal(format!("serialize pdf worker binary request: {e}")))?;
        match self.call_raw(
            PdfFrameKind::RequestJson,
            &encoded,
            cancel,
            None,
            ExpectedProgress::None,
        )? {
            IncomingFrame::Binary(bytes) => Ok(bytes),
            IncomingFrame::Json(PdfWorkerJsonReply::Err { error }) => Err(error),
            IncomingFrame::Json(PdfWorkerJsonReply::PasswordRequired) => {
                Err(AppError::permission_denied("pdf_password_required"))
            }
            IncomingFrame::Json(PdfWorkerJsonReply::Ok { .. }) => {
                self.shutdown();
                Err(AppError::plugin_crashed(
                    PDF_WORKER_PLUGIN_ID,
                    "unexpected json reply for binary request",
                ))
            }
            IncomingFrame::Progress(_)
            | IncomingFrame::ProtocolError(_)
            | IncomingFrame::Disconnected(_) => Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                "unexpected terminal frame",
            )),
        }
    }

    pub(crate) fn open_local(
        &self,
        library_path: &Path,
        file_path: &Path,
        stream_threshold_bytes: u64,
        password: Option<&str>,
    ) -> Result<WorkerOpenOutcome, AppError> {
        let req = PdfWorkerRequest::OpenLocal {
            library_path: library_path.to_path_buf(),
            file_path: file_path.to_path_buf(),
            stream_threshold_bytes,
            password: password.map(ToString::to_string),
        };
        match self.call_json_reply(&req, None, None)? {
            PdfWorkerJsonReply::Ok { data } => {
                let streaming = data
                    .get("is_streaming")
                    .and_then(|v| v.as_bool())
                    .ok_or_else(|| {
                        protocol_violation("pdf worker open reply missing is_streaming")
                    })?;
                self.is_streaming.store(streaming, Ordering::Release);
                Ok(WorkerOpenOutcome::Ready)
            }
            PdfWorkerJsonReply::PasswordRequired => Ok(WorkerOpenOutcome::PasswordRequired),
            PdfWorkerJsonReply::Err { error } => Err(error),
        }
    }

    pub(crate) fn open_memory(
        &self,
        library_path: &Path,
        bytes: &[u8],
        password: Option<&str>,
    ) -> Result<WorkerOpenOutcome, AppError> {
        let meta = OpenMemoryMeta {
            library_path: library_path.to_path_buf(),
            password: password.map(ToString::to_string),
        };
        let meta_bytes = serde_json::to_vec(&meta)
            .map_err(|e| AppError::internal(format!("serialize open memory meta: {e}")))?;
        let mut frame_body = Vec::with_capacity(4 + meta_bytes.len() + bytes.len());
        frame_body.extend_from_slice(&(meta_bytes.len() as u32).to_le_bytes());
        frame_body.extend_from_slice(&meta_bytes);
        frame_body.extend_from_slice(bytes);

        match self.call_raw(
            PdfFrameKind::RequestBinary,
            &frame_body,
            None,
            None,
            ExpectedProgress::None,
        )? {
            IncomingFrame::Json(PdfWorkerJsonReply::Ok { data }) => {
                let streaming = data
                    .get("is_streaming")
                    .and_then(|v| v.as_bool())
                    .ok_or_else(|| {
                        protocol_violation("pdf worker open reply missing is_streaming")
                    })?;
                self.is_streaming.store(streaming, Ordering::Release);
                Ok(WorkerOpenOutcome::Ready)
            }
            IncomingFrame::Json(PdfWorkerJsonReply::PasswordRequired) => {
                Ok(WorkerOpenOutcome::PasswordRequired)
            }
            IncomingFrame::Json(PdfWorkerJsonReply::Err { error }) => Err(error),
            _ => {
                self.shutdown();
                Err(AppError::plugin_crashed(
                    PDF_WORKER_PLUGIN_ID,
                    "unexpected response opening memory pdf in worker",
                ))
            }
        }
    }

    pub(crate) fn get_summary(&self) -> Result<PdfWorkerSummary, AppError> {
        let mut summary: PdfWorkerSummary =
            self.call_json(&PdfWorkerRequest::GetSummary, None, None)?;
        validate_and_sanitize_summary(&mut summary).inspect_err(|_| self.shutdown())?;
        Ok(summary)
    }

    pub(crate) fn get_initial_info(
        &self,
        max_initial_pages: u32,
    ) -> Result<PdfWorkerInitialSummary, AppError> {
        let summary: PdfWorkerInitialSummary = self.call_json(
            &PdfWorkerRequest::GetInitialInfo { max_initial_pages },
            None,
            None,
        )?;
        validate_page_metrics(&summary.initial_pages).inspect_err(|_| self.shutdown())?;
        if summary.initial_pages.len() > max_initial_pages as usize
            || summary.initial_pages.len() > summary.page_count as usize
        {
            return Err(protocol_violation(
                "initial page metrics exceed declared page count",
            ));
        }
        Ok(summary)
    }

    pub(crate) fn get_document_details(
        &self,
        cancel: &CancelToken,
    ) -> Result<PdfWorkerSummary, AppError> {
        let mut summary: PdfWorkerSummary =
            self.call_json(&PdfWorkerRequest::GetDocumentDetails, Some(cancel), None)?;
        validate_and_sanitize_summary(&mut summary).inspect_err(|_| self.shutdown())?;
        Ok(summary)
    }

    pub(crate) fn page_metrics(&self) -> Result<Vec<PdfPageMetric>, AppError> {
        let pages: Vec<PdfPageMetric> =
            self.call_json(&PdfWorkerRequest::PageMetrics, None, None)?;
        validate_page_metrics(&pages).inspect_err(|_| self.shutdown())?;
        Ok(pages)
    }

    pub(crate) fn outline_with_metrics(
        &self,
        pages: &[PdfPageMetric],
    ) -> Result<Vec<PdfOutlineItem>, AppError> {
        self.call_json(
            &PdfWorkerRequest::OutlineWithMetrics {
                pages: pages.to_vec(),
            },
            None,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_page_encoded(
        &self,
        page_index: u32,
        scale: f32,
        rotation_deg: u16,
        crop: Option<PdfRenderCrop>,
        priority: RenderPriority,
        lossless: bool,
        cancel: &CancelToken,
    ) -> Result<(Vec<u8>, &'static str), AppError> {
        let _hi_guard = if matches!(priority, RenderPriority::High) {
            self.high_priority_in_flight.fetch_add(1, Ordering::AcqRel);
            Some(HighPriorityGuard(&self.high_priority_in_flight))
        } else {
            None
        };
        let payload = self.call_binary(
            &PdfWorkerRequest::RenderPage {
                page_index,
                scale,
                rotation_deg,
                crop,
                priority,
                lossless,
            },
            Some(cancel),
        )?;
        parse_render_payload(&payload).inspect_err(|_| self.shutdown())
    }

    pub(crate) fn extract_page_text_spans(
        &self,
        page_index: u32,
    ) -> Result<Vec<PdfTextSpan>, AppError> {
        self.call_json(
            &PdfWorkerRequest::ExtractTextSpans { page_index },
            None,
            None,
        )
    }

    pub(crate) fn compute_page_content_box(
        &self,
        page_index: u32,
    ) -> Result<PdfContentBox, AppError> {
        self.call_json(
            &PdfWorkerRequest::ComputeContentBox { page_index },
            None,
            None,
        )
    }

    pub(crate) fn extract_page_links_with_text(
        &self,
        page_index: u32,
    ) -> Result<Vec<RawExtractedLink>, AppError> {
        self.call_json(
            &PdfWorkerRequest::ExtractLinksWithText { page_index },
            None,
            None,
        )
    }

    pub(crate) fn extract_page_annotations(
        &self,
        page_index: u32,
    ) -> Result<Vec<PdfPageAnnotation>, AppError> {
        self.call_json(
            &PdfWorkerRequest::ExtractAnnotations { page_index },
            None,
            None,
        )
    }

    pub(crate) fn extract_attachment(&self, index: u32) -> Result<(String, Vec<u8>), AppError> {
        let payload = self.call_binary(&PdfWorkerRequest::ExtractAttachment { index }, None)?;
        parse_attachment_payload(&payload, index).inspect_err(|_| self.shutdown())
    }

    pub(crate) fn render_page_bgra_for_print(
        &self,
        page_index: u32,
        max_dim_px: u32,
        cancel: &CancelToken,
    ) -> Result<PdfRenderedPrintPage, AppError> {
        let payload = self.call_binary(
            &PdfWorkerRequest::RenderPrintBgra {
                page_index,
                max_dim_px,
            },
            Some(cancel),
        )?;
        parse_print_payload(&payload, max_dim_px).inspect_err(|_| self.shutdown())
    }

    pub(crate) fn search_document_detailed_streaming(
        &self,
        query: &str,
        case_sensitive: bool,
        whole_word: bool,
        cancel: &CancelToken,
        stream_ctx: Option<(u64, u64, &dyn EventSink)>,
    ) -> Result<PdfSearchResponse, AppError> {
        let (doc_id, request_id, sink, stream_events) = match stream_ctx {
            Some((d, r, s)) => (d, r, Some(s), true),
            None => (0, 0, None, false),
        };
        let response: PdfSearchResponse = self.call_json(
            &PdfWorkerRequest::SearchDetailed {
                query: query.to_string(),
                case_sensitive,
                whole_word,
                doc_id,
                request_id,
                stream_events,
            },
            Some(cancel),
            sink,
        )?;
        if response.total_matches < response.matches.len() {
            return Err(protocol_violation(
                "search response total_matches smaller than matches",
            ));
        }
        Ok(response)
    }

    pub(crate) fn search_document(
        &self,
        query: &str,
        case_sensitive: bool,
        doc_id: u64,
        request_id: u64,
        cancel: &CancelToken,
        sink: &dyn EventSink,
    ) -> Result<usize, AppError> {
        self.call_json(
            &PdfWorkerRequest::SearchLegacy {
                query: query.to_string(),
                case_sensitive,
                doc_id,
                request_id,
            },
            Some(cancel),
            Some(sink),
        )
    }

    pub fn invoke_test_crash(&self) -> Result<(), AppError> {
        let _: serde_json::Value = self.call_json(&PdfWorkerRequest::TestCrash, None, None)?;
        Ok(())
    }

    pub fn invoke_test_sleep(&self, millis: u64, cancel: &CancelToken) -> Result<(), AppError> {
        let _: serde_json::Value =
            self.call_json(&PdfWorkerRequest::TestSleep { millis }, Some(cancel), None)?;
        Ok(())
    }
}

impl Drop for PdfWorkerClient {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Why a worker is being asked to hibernate. Idle-TTL expiry is gentle
/// (password-unlocked workers are kept so reading is not interrupted by a
/// password prompt); capacity pressure and explicit memory trim may reclaim
/// any idle worker, including unlocked encrypted ones (they return to the
/// locked state and ask for the password again on next use).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HibernateReason {
    IdleTtl,
    Capacity,
    Trim,
}

pub(crate) trait PdfWorkerLifecycle: Send + Sync {
    /// Requests currently executing against this worker. A worker with any
    /// in-flight request must never be hibernated.
    fn in_flight_requests(&self) -> usize;
    /// Whether idle-TTL expiry may reclaim this worker at all.
    fn idle_ttl_eligible(&self) -> bool;
    /// Atomically re-check (in-flight == 0, not used since `not_used_since`
    /// when given, reason eligibility) and hibernate. Returns true only if
    /// the worker was actually hibernated. This re-check after the registry
    /// lock is released is what closes the collect-then-kill race: a request
    /// that started (or finished) after victim collection wins.
    fn try_hibernate(&self, reason: HibernateReason, not_used_since: Option<Instant>) -> bool;
}

struct RegistryEntry {
    session_id: u64,
    hook: Weak<dyn PdfWorkerLifecycle>,
    last_used: Instant,
}

struct RegistryInner {
    lru: VecDeque<RegistryEntry>,
    shutdown: bool,
    reaper_spawned: bool,
}

struct RegistryState {
    max_active: usize,
    idle_ttl: Option<Duration>,
    inner: Mutex<RegistryInner>,
    cv: Condvar,
}

/// Tracks live out-of-process PDF workers for idle-TTL hibernation and the
/// `max_active` capacity cap.
///
/// Capacity semantics: the cap is hard for idle workers — whenever more
/// than `max_active` workers are registered and enough of them are idle,
/// least-recently-used idle workers are hibernated until the cap holds
/// (including password-unlocked encrypted workers, which re-lock). Busy
/// workers are never killed to satisfy the cap, so the count may exceed it
/// transiently by the number of busy workers; every request start/finish
/// re-runs the trim, so the cap is restored as soon as workers go idle.
pub(crate) struct PdfWorkerRegistry {
    state: Arc<RegistryState>,
}

impl PdfWorkerRegistry {
    pub(crate) fn new(max_active: usize, idle_ttl: Option<Duration>) -> Self {
        Self {
            state: Arc::new(RegistryState {
                max_active: max_active.max(1),
                idle_ttl: idle_ttl.map(|d| d.max(Duration::from_millis(1))),
                inner: Mutex::new(RegistryInner {
                    lru: VecDeque::new(),
                    shutdown: false,
                    reaper_spawned: false,
                }),
                cv: Condvar::new(),
            }),
        }
    }

    fn ensure_reaper_locked(&self, guard: &mut RegistryInner) {
        if self.state.idle_ttl.is_some() && !guard.reaper_spawned && !guard.shutdown {
            guard.reaper_spawned = true;
            let weak_state = Arc::downgrade(&self.state);
            let _ = std::thread::Builder::new()
                .name("omniview-pdf-reaper".to_string())
                .spawn(move || run_idle_reaper(weak_state));
        }
    }

    /// Remove entries whose hibernation succeeded, but only if the entry is
    /// still the exact snapshot that was collected (a worker that woke and
    /// re-registered in the meantime keeps its fresh entry).
    fn remove_hibernated(&self, done: &[(u64, Instant)]) {
        if done.is_empty() {
            return;
        }
        let mut guard = self.state.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.lru.retain(|e| {
            e.hook.strong_count() > 0
                && !done
                    .iter()
                    .any(|(id, seen)| *id == e.session_id && *seen == e.last_used)
        });
        self.state.cv.notify_one();
    }

    /// Snapshot candidate victims in LRU order without removing them; each
    /// candidate is re-validated by `try_hibernate` after the lock drops.
    fn collect_candidates(
        &self,
        exclude_session: Option<u64>,
        mut accept: impl FnMut(&RegistryEntry, &Arc<dyn PdfWorkerLifecycle>) -> bool,
    ) -> Vec<(u64, Instant, Arc<dyn PdfWorkerLifecycle>)> {
        let mut guard = self.state.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.lru.retain(|e| e.hook.strong_count() > 0);
        let mut out = Vec::new();
        for entry in guard.lru.iter() {
            if Some(entry.session_id) == exclude_session {
                continue;
            }
            if let Some(strong) = entry.hook.upgrade() {
                if accept(entry, &strong) {
                    out.push((entry.session_id, entry.last_used, strong));
                }
            }
        }
        out
    }

    fn hibernate_candidates(
        &self,
        candidates: Vec<(u64, Instant, Arc<dyn PdfWorkerLifecycle>)>,
        reason: HibernateReason,
        not_used_since: impl Fn(Instant) -> Option<Instant>,
        max_successes: usize,
    ) -> usize {
        let mut done: Vec<(u64, Instant)> = Vec::new();
        for (session_id, seen_last_used, hook) in candidates {
            if done.len() >= max_successes {
                break;
            }
            if hook.try_hibernate(reason, not_used_since(seen_last_used)) {
                done.push((session_id, seen_last_used));
            }
        }
        let count = done.len();
        self.remove_hibernated(&done);
        count
    }

    pub(crate) fn touch(&self, session_id: u64, hook: &Arc<dyn PdfWorkerLifecycle>) {
        {
            let now = Instant::now();
            let mut guard = self.state.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard
                .lru
                .retain(|e| e.session_id != session_id && e.hook.strong_count() > 0);
            guard.lru.push_back(RegistryEntry {
                session_id,
                hook: Arc::downgrade(hook),
                last_used: now,
            });
            self.ensure_reaper_locked(&mut guard);
            self.state.cv.notify_one();
        }
        self.trim_after_touch(session_id);
    }

    fn trim_after_touch(&self, session_id: u64) {
        // 1) Idle-TTL expiry for other workers.
        if let Some(ttl) = self.state.idle_ttl {
            if let Some(cutoff) = Instant::now().checked_sub(ttl) {
                let candidates = self.collect_candidates(Some(session_id), |entry, hook| {
                    entry.last_used <= cutoff && hook.idle_ttl_eligible()
                });
                self.hibernate_candidates(
                    candidates,
                    HibernateReason::IdleTtl,
                    |_| Some(cutoff),
                    usize::MAX,
                );
            }
        }
        // 2) Capacity cap: hibernate LRU idle workers until within budget.
        //    Busy candidates refuse via try_hibernate and we move on to the
        //    next idle one; if not enough are idle the cap is exceeded only
        //    transiently (see type-level semantics).
        let excess = self.active_count().saturating_sub(self.state.max_active);
        if excess > 0 {
            let candidates = self.collect_candidates(Some(session_id), |_, _| true);
            self.hibernate_candidates(candidates, HibernateReason::Capacity, Some, excess);
        }
    }

    pub(crate) fn hibernate_all_idle(&self) {
        let candidates = self.collect_candidates(None, |_, _| true);
        self.hibernate_candidates(candidates, HibernateReason::Trim, Some, usize::MAX);
    }

    #[allow(dead_code)]
    pub(crate) fn reap_expired_idle(&self) -> usize {
        let Some(ttl) = self.state.idle_ttl else {
            return 0;
        };
        reap_expired_from_state(&self.state, ttl)
    }

    pub(crate) fn remove(&self, session_id: u64) {
        let mut guard = self.state.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .lru
            .retain(|e| e.session_id != session_id && e.hook.strong_count() > 0);
        self.state.cv.notify_one();
    }

    pub(crate) fn active_count(&self) -> usize {
        let mut guard = self.state.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.lru.retain(|e| e.hook.strong_count() > 0);
        guard.lru.len()
    }
}

impl Drop for PdfWorkerRegistry {
    fn drop(&mut self) {
        {
            let mut guard = self.state.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.shutdown = true;
        }
        self.state.cv.notify_all();
    }
}

fn reap_expired_from_state(state: &RegistryState, ttl: Duration) -> usize {
    let Some(cutoff) = Instant::now().checked_sub(ttl) else {
        return 0;
    };
    let candidates: Vec<(u64, Instant, Arc<dyn PdfWorkerLifecycle>)> = {
        let mut guard = state.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.lru.retain(|e| e.hook.strong_count() > 0);
        guard
            .lru
            .iter()
            .filter(|e| e.last_used <= cutoff)
            .filter_map(|e| {
                e.hook
                    .upgrade()
                    .filter(|hook| hook.idle_ttl_eligible())
                    .map(|hook| (e.session_id, e.last_used, hook))
            })
            .collect()
    };
    let mut done: Vec<(u64, Instant)> = Vec::new();
    for (session_id, seen, hook) in candidates {
        if hook.try_hibernate(HibernateReason::IdleTtl, Some(cutoff)) {
            done.push((session_id, seen));
        }
    }
    if !done.is_empty() {
        let mut guard = state.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.lru.retain(|e| {
            e.hook.strong_count() > 0
                && !done
                    .iter()
                    .any(|(id, seen)| *id == e.session_id && *seen == e.last_used)
        });
        state.cv.notify_one();
    }
    done.len()
}

fn run_idle_reaper(weak_state: Weak<RegistryState>) {
    loop {
        let Some(state) = weak_state.upgrade() else {
            return;
        };
        let Some(ttl) = state.idle_ttl else {
            return;
        };

        {
            let mut guard = state.inner.lock().unwrap_or_else(|p| p.into_inner());
            loop {
                if guard.shutdown {
                    return;
                }
                guard.lru.retain(|e| e.hook.strong_count() > 0);
                let now = Instant::now();
                let mut next_wait: Option<Duration> = None;
                let mut any_expired = false;
                for entry in guard.lru.iter() {
                    if let Some(hook) = entry.hook.upgrade() {
                        if !hook.idle_ttl_eligible() {
                            continue;
                        }
                        let elapsed = now.duration_since(entry.last_used);
                        if elapsed >= ttl {
                            // Busy workers are re-checked in try_hibernate;
                            // if still busy then, request completion touches
                            // the registry and wakes us via the condvar.
                            if hook.in_flight_requests() == 0 {
                                any_expired = true;
                            }
                        } else {
                            let remaining = ttl - elapsed;
                            next_wait = Some(match next_wait {
                                Some(cur) => cur.min(remaining),
                                None => remaining,
                            });
                        }
                    }
                }
                if any_expired {
                    break;
                }
                match next_wait {
                    Some(wait_dur) => {
                        let (next_guard, _) = state
                            .cv
                            .wait_timeout(guard, wait_dur)
                            .unwrap_or_else(|p| p.into_inner());
                        guard = next_guard;
                    }
                    None => {
                        guard = state.cv.wait(guard).unwrap_or_else(|p| p.into_inner());
                    }
                }
            }
        }

        reap_expired_from_state(&state, ttl);
    }
}

struct WorkerEventSink {
    req_id: u64,
    stdout: Arc<Mutex<io::Stdout>>,
}

impl EventSink for WorkerEventSink {
    fn emit(&self, event: EngineEvent) {
        if let Ok(bytes) = serde_json::to_vec(&event) {
            let mut guard = self.stdout.lock().unwrap_or_else(|p| p.into_inner());
            let _ = write_pdf_frame(
                &mut *guard,
                self.req_id,
                PdfFrameKind::ProgressEvent,
                &bytes,
            );
        }
    }
}

fn send_json_reply(stdout: &Arc<Mutex<io::Stdout>>, req_id: u64, reply: &PdfWorkerJsonReply) {
    if let Ok(bytes) = serde_json::to_vec(reply) {
        let mut guard = stdout.lock().unwrap_or_else(|p| p.into_inner());
        let _ = write_pdf_frame(&mut *guard, req_id, PdfFrameKind::ResponseJson, &bytes);
    }
}

fn send_binary_reply(stdout: &Arc<Mutex<io::Stdout>>, req_id: u64, bytes: &[u8]) {
    let mut guard = stdout.lock().unwrap_or_else(|p| p.into_inner());
    let _ = write_pdf_frame(&mut *guard, req_id, PdfFrameKind::ResponseBinary, bytes);
}

struct WorkerJob {
    priority: RenderPriority,
    cancel: Option<CancelToken>,
    task: Box<dyn FnOnce() + Send>,
    /// Always run exactly once: after `task`, or instead of it when the job
    /// is purged from the queue as cancelled (frees the cancel-map entry).
    cleanup: Box<dyn FnOnce() + Send>,
}

impl WorkerJob {
    fn is_cancelled(&self) -> bool {
        self.cancel.as_ref().is_some_and(CancelToken::is_cancelled)
    }
}

#[derive(Default)]
struct WorkerPoolState {
    queue: VecDeque<WorkerJob>,
    consecutive_high: u32,
    consecutive_normal: u32,
}

impl WorkerPoolState {
    /// Remove cancelled jobs, returning their cleanups to run outside the lock.
    fn purge_cancelled(&mut self) -> Vec<Box<dyn FnOnce() + Send>> {
        let mut cleanups = Vec::new();
        let mut kept = VecDeque::with_capacity(self.queue.len());
        for job in self.queue.drain(..) {
            if job.is_cancelled() {
                cleanups.push(job.cleanup);
            } else {
                kept.push_back(job);
            }
        }
        self.queue = kept;
        cleanups
    }

    /// Mirror the FFI scheduler's ordering at the pool layer (PDF-04):
    /// High LIFO, then Normal FIFO, then Low FIFO, with the same bounded
    /// aging caps. Without this, Normal and Low were indistinguishable in
    /// the pool queue and stale High viewports ran FIFO.
    fn select_index(&self, high_only: bool) -> Option<usize> {
        let high_last = self
            .queue
            .iter()
            .rposition(|j| j.priority == RenderPriority::High);
        if high_only {
            return high_last;
        }
        let normal_first = self
            .queue
            .iter()
            .position(|j| j.priority == RenderPriority::Normal);
        let low_first = self
            .queue
            .iter()
            .position(|j| j.priority == RenderPriority::Low);
        if high_last.is_some()
            && (self.consecutive_high < MAX_CONSECUTIVE_HIGH
                || (normal_first.is_none() && low_first.is_none()))
        {
            return high_last;
        }
        if low_first.is_some() && self.consecutive_normal >= MAX_CONSECUTIVE_NORMAL {
            return low_first;
        }
        normal_first.or(low_first).or(high_last)
    }

    fn note_picked(&mut self, priority: RenderPriority) {
        match priority {
            RenderPriority::High => self.consecutive_high = self.consecutive_high.saturating_add(1),
            RenderPriority::Normal => {
                self.consecutive_high = 0;
                self.consecutive_normal = self.consecutive_normal.saturating_add(1);
            }
            RenderPriority::Low => {
                self.consecutive_high = 0;
                self.consecutive_normal = 0;
            }
        }
    }
}

struct WorkerPool {
    state: Arc<(Mutex<WorkerPoolState>, Condvar)>,
}

impl WorkerPool {
    fn new(threads: usize) -> Self {
        let state = Arc::new((Mutex::new(WorkerPoolState::default()), Condvar::new()));
        for idx in 0..threads.max(1) {
            // PDF-04: reserve one thread for High work when the pool has
            // more than one. FFI execution is serialized by the scheduler
            // permit, so non-High jobs picked by every pool thread block on
            // the permit and a later High job cannot even enter the
            // scheduler queue until they drain (pool-layer priority
            // inversion). The reserved thread lets High reach the scheduler
            // and preempt queued lower tiers immediately.
            let high_only = idx == 0 && threads > 1;
            let st = Arc::clone(&state);
            std::thread::spawn(move || loop {
                let job = {
                    let (lock, cv) = &*st;
                    let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                    loop {
                        let cleanups = guard.purge_cancelled();
                        if !cleanups.is_empty() {
                            drop(guard);
                            for cleanup in cleanups {
                                cleanup();
                            }
                            guard = lock.lock().unwrap_or_else(|p| p.into_inner());
                            continue;
                        }
                        if let Some(pos) = guard.select_index(high_only) {
                            let job = guard.queue.remove(pos).expect("selected index");
                            guard.note_picked(job.priority);
                            break job;
                        }
                        guard = cv.wait(guard).unwrap_or_else(|p| p.into_inner());
                    }
                };
                (job.task)();
                (job.cleanup)();
            });
        }
        Self { state }
    }

    /// Returns false when the bounded queue is full; the caller must reply
    /// with an explicit error instead of queueing without limit. Cancelled
    /// queued jobs are purged first so they never hold queue slots (or a
    /// pool thread) hostage.
    fn spawn(
        &self,
        priority: RenderPriority,
        cancel: Option<CancelToken>,
        task: impl FnOnce() + Send + 'static,
        cleanup: impl FnOnce() + Send + 'static,
    ) -> bool {
        let (lock, cv) = &*self.state;
        let mut guard = lock.lock().unwrap_or_else(|p| p.into_inner());
        let cleanups = guard.purge_cancelled();
        let accepted = if guard.queue.len() >= MAX_PDF_WORKER_QUEUED_JOBS {
            false
        } else {
            guard.queue.push_back(WorkerJob {
                priority,
                cancel,
                task: Box::new(task),
                cleanup: Box::new(cleanup),
            });
            true
        };
        drop(guard);
        for cleanup in cleanups {
            cleanup();
        }
        if accepted {
            // notify_all: the reserved High-only thread must not consume
            // the sole wakeup for a non-High job.
            cv.notify_all();
        }
        accepted
    }
}

fn map_local_open_error(err: &io::Error) -> AppError {
    #[cfg(windows)]
    if matches!(err.raw_os_error(), Some(32 | 33)) {
        return AppError::resource_status_error("sharing_violation", true);
    }
    match err.kind() {
        io::ErrorKind::PermissionDenied => AppError::resource_status_error("access_denied", true),
        io::ErrorKind::NotFound => AppError::resource_status_error("missing", true),
        _ => AppError::resource_status_error("io_error", true),
    }
}

fn open_doc_from_local(
    library_path: &Path,
    file_path: &Path,
    stream_threshold_bytes: u64,
    password: Option<&str>,
) -> Result<(PdfiumDoc, bool), OpenPdfError> {
    let mut file =
        File::open(file_path).map_err(|e| OpenPdfError::App(map_local_open_error(&e)))?;
    let total_len = file
        .metadata()
        .map_err(|e| OpenPdfError::App(map_local_open_error(&e)))?
        .len();
    if total_len > stream_threshold_bytes {
        let doc = PdfiumDoc::open_stream(library_path, Box::new(file), total_len, password)?;
        Ok((doc, true))
    } else {
        let mut bytes = Vec::with_capacity(total_len as usize);
        Read::by_ref(&mut file)
            .take(total_len + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| OpenPdfError::App(map_local_open_error(&e)))?;
        if bytes.len() as u64 != total_len {
            return Err(OpenPdfError::App(AppError::resource_status_error(
                "source_changed",
                true,
            )));
        }
        let doc = PdfiumDoc::open_memory(library_path, bytes, password)?;
        Ok((doc, false))
    }
}

/// Test hooks exist only in debug/test builds. In release builds this is a
/// compile-time `false`, so no environment variable can arm crash/sleep
/// hooks in a shipped worker.
#[cfg(debug_assertions)]
fn test_hooks_enabled() -> bool {
    std::env::var(TEST_HOOKS_ENV).ok().as_deref() == Some("1")
}

#[cfg(not(debug_assertions))]
fn test_hooks_enabled() -> bool {
    false
}

fn handle_worker_request(
    req_id: u64,
    req: PdfWorkerRequest,
    doc: Option<Arc<PdfiumDoc>>,
    cancel: &CancelToken,
    stdout: &Arc<Mutex<io::Stdout>>,
) {
    if cancel.is_cancelled() {
        send_json_reply(
            stdout,
            req_id,
            &PdfWorkerJsonReply::Err {
                error: AppError::internal("cancelled"),
            },
        );
        return;
    }
    let Some(doc) = doc else {
        send_json_reply(
            stdout,
            req_id,
            &PdfWorkerJsonReply::Err {
                error: AppError::internal("pdf worker document not opened"),
            },
        );
        return;
    };

    let serialize_ok = |res: serde_json::Result<serde_json::Value>| match res {
        Ok(data) => PdfWorkerJsonReply::Ok { data },
        Err(e) => PdfWorkerJsonReply::Err {
            error: AppError::internal(format!("serialize pdf worker reply: {e}")),
        },
    };

    match req {
        PdfWorkerRequest::GetSummary => {
            let reply = (|| -> Result<PdfWorkerSummary, AppError> {
                let pages = doc.page_metrics()?;
                let outline = doc.outline_with_metrics(&pages)?;
                let attachments = doc.list_attachments().unwrap_or_default();
                let metadata = doc.metadata()?;
                Ok(PdfWorkerSummary {
                    pages,
                    outline,
                    attachments,
                    metadata,
                })
            })();
            match reply {
                Ok(summary) => {
                    send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(summary)))
                }
                Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
            }
        }
        PdfWorkerRequest::GetInitialInfo { max_initial_pages } => {
            let reply = (|| -> Result<PdfWorkerInitialSummary, AppError> {
                let (page_count, initial_pages) = doc.initial_page_metrics(max_initial_pages)?;
                let metadata = doc.metadata()?;
                Ok(PdfWorkerInitialSummary {
                    page_count,
                    initial_pages,
                    metadata,
                })
            })();
            match reply {
                Ok(summary) => {
                    send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(summary)))
                }
                Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
            }
        }
        PdfWorkerRequest::GetDocumentDetails => {
            let reply = (|| -> Result<PdfWorkerSummary, AppError> {
                let pages = doc.page_metrics_cancellable(cancel)?;
                if cancel.is_cancelled() {
                    return Err(AppError::internal("pdf details cancelled"));
                }
                let outline = doc.outline_with_metrics_cancellable(&pages, cancel)?;
                if cancel.is_cancelled() {
                    return Err(AppError::internal("pdf details cancelled"));
                }
                let attachments = doc.list_attachments().unwrap_or_default();
                let metadata = doc.metadata()?;
                Ok(PdfWorkerSummary {
                    pages,
                    outline,
                    attachments,
                    metadata,
                })
            })();
            match reply {
                Ok(summary) => {
                    send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(summary)))
                }
                Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
            }
        }
        PdfWorkerRequest::PageMetrics => match doc.page_metrics() {
            Ok(v) => send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(v))),
            Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
        },
        PdfWorkerRequest::OutlineWithMetrics { pages } => match doc.outline_with_metrics(&pages) {
            Ok(v) => send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(v))),
            Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
        },
        PdfWorkerRequest::RenderPage {
            page_index,
            scale,
            rotation_deg,
            crop,
            priority,
            lossless,
        } => match doc.render_page_encoded(
            page_index,
            scale,
            rotation_deg,
            crop,
            priority,
            lossless,
            cancel,
        ) {
            Ok((img_bytes, mime)) => {
                let mime_bytes = mime.as_bytes();
                let mut out = Vec::with_capacity(4 + mime_bytes.len() + img_bytes.len());
                out.extend_from_slice(&(mime_bytes.len() as u32).to_le_bytes());
                out.extend_from_slice(mime_bytes);
                out.extend_from_slice(&img_bytes);
                send_binary_reply(stdout, req_id, &out);
            }
            Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
        },
        PdfWorkerRequest::ExtractTextSpans { page_index } => {
            match doc.extract_page_text_spans(page_index) {
                Ok(v) => send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(v))),
                Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
            }
        }
        PdfWorkerRequest::ComputeContentBox { page_index } => {
            match doc.compute_page_content_box(page_index) {
                Ok(v) => send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(v))),
                Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
            }
        }
        PdfWorkerRequest::ExtractLinksWithText { page_index } => {
            match doc.extract_page_links_with_text(page_index) {
                Ok(v) => send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(v))),
                Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
            }
        }
        PdfWorkerRequest::ExtractAnnotations { page_index } => {
            match doc.extract_page_annotations(page_index) {
                Ok(v) => send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(v))),
                Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
            }
        }
        PdfWorkerRequest::ExtractAttachment { index } => match doc.extract_attachment(index) {
            Ok((name, bytes)) => {
                let name_bytes = name.as_bytes();
                let mut out = Vec::with_capacity(4 + name_bytes.len() + bytes.len());
                out.extend_from_slice(&(name_bytes.len() as u32).to_le_bytes());
                out.extend_from_slice(name_bytes);
                out.extend_from_slice(&bytes);
                send_binary_reply(stdout, req_id, &out);
            }
            Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
        },
        PdfWorkerRequest::RenderPrintBgra {
            page_index,
            max_dim_px,
        } => match doc.render_page_bgra_for_print(page_index, max_dim_px, cancel) {
            Ok(page) => {
                let mut out = Vec::with_capacity(16 + page.bgra.len());
                out.extend_from_slice(&page.width.to_le_bytes());
                out.extend_from_slice(&page.height.to_le_bytes());
                out.extend_from_slice(&page.width_pt.to_le_bytes());
                out.extend_from_slice(&page.height_pt.to_le_bytes());
                out.extend_from_slice(&page.bgra);
                send_binary_reply(stdout, req_id, &out);
            }
            Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
        },
        PdfWorkerRequest::SearchDetailed {
            query,
            case_sensitive,
            whole_word,
            doc_id,
            request_id,
            stream_events,
        } => {
            let sink = WorkerEventSink {
                req_id,
                stdout: Arc::clone(stdout),
            };
            let stream_ctx = if stream_events {
                Some((doc_id, request_id, &sink as &dyn EventSink))
            } else {
                None
            };
            match doc.search_document_detailed_streaming(
                &query,
                case_sensitive,
                whole_word,
                cancel,
                stream_ctx,
            ) {
                Ok(v) => send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(v))),
                Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
            }
        }
        PdfWorkerRequest::SearchLegacy {
            query,
            case_sensitive,
            doc_id,
            request_id,
        } => {
            let sink = WorkerEventSink {
                req_id,
                stdout: Arc::clone(stdout),
            };
            match doc.search_document(&query, case_sensitive, doc_id, request_id, cancel, &sink) {
                Ok(v) => send_json_reply(stdout, req_id, &serialize_ok(serde_json::to_value(v))),
                Err(error) => send_json_reply(stdout, req_id, &PdfWorkerJsonReply::Err { error }),
            }
        }
        PdfWorkerRequest::TestCrash => {
            if test_hooks_enabled() {
                std::process::exit(139);
            }
            send_json_reply(
                stdout,
                req_id,
                &PdfWorkerJsonReply::Err {
                    error: AppError::unsupported_action("pdf", "test_crash"),
                },
            );
        }
        PdfWorkerRequest::TestSleep { millis } => {
            if test_hooks_enabled() {
                let deadline = Instant::now() + Duration::from_millis(millis);
                while Instant::now() < deadline {
                    if cancel.is_cancelled() {
                        send_json_reply(
                            stdout,
                            req_id,
                            &PdfWorkerJsonReply::Err {
                                error: AppError::internal("cancelled"),
                            },
                        );
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
                send_json_reply(
                    stdout,
                    req_id,
                    &PdfWorkerJsonReply::Ok {
                        data: serde_json::json!({ "slept": true }),
                    },
                );
            } else {
                send_json_reply(
                    stdout,
                    req_id,
                    &PdfWorkerJsonReply::Err {
                        error: AppError::unsupported_action("pdf", "test_sleep"),
                    },
                );
            }
        }
        PdfWorkerRequest::OpenLocal { .. } => {
            send_json_reply(
                stdout,
                req_id,
                &PdfWorkerJsonReply::Err {
                    error: AppError::internal("unexpected open request"),
                },
            );
        }
    }
}

/// Entrypoint for `--pdf-worker` child process reading framed requests from stdin and replying on stdout.
pub fn run_pdf_worker_stdio() -> i32 {
    let mut stdin = io::stdin().lock();
    let stdout = Arc::new(Mutex::new(io::stdout()));
    let doc_slot: Arc<RwLock<Option<Arc<PdfiumDoc>>>> = Arc::new(RwLock::new(None));
    let cancels: Arc<Mutex<HashMap<u64, CancelToken>>> = Arc::new(Mutex::new(HashMap::new()));
    let pool = WorkerPool::new(PDF_WORKER_POOL_THREADS);

    // Mandatory version handshake: the first frame must be Hello. Reply with
    // our version either way so the parent can report an explicit mismatch;
    // refuse to serve requests on a mismatched/absent handshake.
    match read_pdf_frame(&mut stdin) {
        Ok((0, PdfFrameKind::Hello, payload)) => {
            let peer_version = serde_json::from_slice::<PdfWorkerHello>(&payload)
                .map(|h| h.protocol_version)
                .unwrap_or(0);
            let reply = serde_json::to_vec(&PdfWorkerHello {
                protocol_version: PDF_WORKER_PROTOCOL_VERSION,
            })
            .expect("serialize hello");
            {
                let mut guard = stdout.lock().unwrap_or_else(|p| p.into_inner());
                let _ = write_pdf_frame(&mut *guard, 0, PdfFrameKind::Hello, &reply);
            }
            if peer_version != PDF_WORKER_PROTOCOL_VERSION {
                eprintln!(
                    "{WORKER_STDERR_PREFIX} protocol version mismatch: parent={peer_version} worker={PDF_WORKER_PROTOCOL_VERSION}"
                );
                return 2;
            }
        }
        Ok((req_id, kind, _)) => {
            eprintln!(
                "{WORKER_STDERR_PREFIX} expected hello handshake, got req_id={req_id} kind={kind:?}"
            );
            return 2;
        }
        Err(_) => return 0,
    }

    loop {
        let Ok((req_id, kind, payload)) = read_pdf_frame(&mut stdin) else {
            // Parent exited or pipe closed: terminate cleanly so no orphan process lingers.
            std::process::exit(0);
        };
        match kind {
            PdfFrameKind::Shutdown => {
                std::process::exit(0);
            }
            PdfFrameKind::Cancel => {
                let tok = cancels
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .get(&req_id)
                    .cloned();
                if let Some(cancel) = tok {
                    cancel.cancel();
                }
            }
            PdfFrameKind::RequestBinary => {
                if payload.len() < 4 {
                    send_json_reply(
                        &stdout,
                        req_id,
                        &PdfWorkerJsonReply::Err {
                            error: AppError::corrupted_document("truncated memory open frame"),
                        },
                    );
                    continue;
                }
                let meta_len =
                    u32::from_le_bytes(payload[0..4].try_into().expect("4 bytes")) as usize;
                let data_start = 4usize.saturating_add(meta_len);
                if data_start > payload.len() {
                    send_json_reply(
                        &stdout,
                        req_id,
                        &PdfWorkerJsonReply::Err {
                            error: AppError::corrupted_document("invalid open memory meta length"),
                        },
                    );
                    continue;
                }
                let Ok(meta) = serde_json::from_slice::<OpenMemoryMeta>(&payload[4..data_start])
                else {
                    send_json_reply(
                        &stdout,
                        req_id,
                        &PdfWorkerJsonReply::Err {
                            error: AppError::corrupted_document("malformed open memory meta"),
                        },
                    );
                    continue;
                };
                match PdfiumDoc::open_memory(
                    &meta.library_path,
                    payload[data_start..].to_vec(),
                    meta.password.as_deref(),
                ) {
                    Ok(opened) => {
                        *doc_slot.write().unwrap_or_else(|p| p.into_inner()) =
                            Some(Arc::new(opened));
                        send_json_reply(
                            &stdout,
                            req_id,
                            &PdfWorkerJsonReply::Ok {
                                data: serde_json::json!({ "is_streaming": false }),
                            },
                        );
                    }
                    Err(
                        OpenPdfError::PasswordRequiredMemory(_)
                        | OpenPdfError::PasswordRequiredStream,
                    ) => {
                        send_json_reply(&stdout, req_id, &PdfWorkerJsonReply::PasswordRequired);
                    }
                    Err(OpenPdfError::App(error)) => {
                        send_json_reply(&stdout, req_id, &PdfWorkerJsonReply::Err { error });
                    }
                }
            }
            PdfFrameKind::RequestJson => {
                let req: PdfWorkerRequest = match serde_json::from_slice(&payload) {
                    Ok(r) => r,
                    Err(e) => {
                        send_json_reply(
                            &stdout,
                            req_id,
                            &PdfWorkerJsonReply::Err {
                                error: AppError::internal(format!(
                                    "decode pdf worker request: {e}"
                                )),
                            },
                        );
                        continue;
                    }
                };
                if let PdfWorkerRequest::OpenLocal {
                    library_path,
                    file_path,
                    stream_threshold_bytes,
                    password,
                } = req
                {
                    match open_doc_from_local(
                        &library_path,
                        &file_path,
                        stream_threshold_bytes,
                        password.as_deref(),
                    ) {
                        Ok((opened, is_streaming)) => {
                            *doc_slot.write().unwrap_or_else(|p| p.into_inner()) =
                                Some(Arc::new(opened));
                            send_json_reply(
                                &stdout,
                                req_id,
                                &PdfWorkerJsonReply::Ok {
                                    data: serde_json::json!({ "is_streaming": is_streaming }),
                                },
                            );
                        }
                        Err(
                            OpenPdfError::PasswordRequiredMemory(_)
                            | OpenPdfError::PasswordRequiredStream,
                        ) => {
                            send_json_reply(&stdout, req_id, &PdfWorkerJsonReply::PasswordRequired);
                        }
                        Err(OpenPdfError::App(error)) => {
                            send_json_reply(&stdout, req_id, &PdfWorkerJsonReply::Err { error });
                        }
                    }
                    continue;
                }

                // Pool priority mirrors the FFI priority each request uses
                // inside the worker (PDF-04): renders keep their tier,
                // first-paint metadata and print are High, search is Low,
                // everything else Normal.
                let pool_priority = match &req {
                    PdfWorkerRequest::RenderPage { priority, .. } => *priority,
                    PdfWorkerRequest::GetSummary
                    | PdfWorkerRequest::GetInitialInfo { .. }
                    | PdfWorkerRequest::PageMetrics
                    | PdfWorkerRequest::OutlineWithMetrics { .. }
                    | PdfWorkerRequest::RenderPrintBgra { .. } => RenderPriority::High,
                    PdfWorkerRequest::SearchDetailed { .. }
                    | PdfWorkerRequest::SearchLegacy { .. } => RenderPriority::Low,
                    _ => RenderPriority::Normal,
                };
                let cancel = CancelToken::new();
                {
                    let mut map = cancels.lock().unwrap_or_else(|p| p.into_inner());
                    if map.contains_key(&req_id)
                        || map.len() >= MAX_PDF_WORKER_QUEUED_JOBS + PDF_WORKER_POOL_THREADS
                    {
                        drop(map);
                        send_json_reply(
                            &stdout,
                            req_id,
                            &PdfWorkerJsonReply::Err {
                                error: AppError::internal("pdf worker request queue full"),
                            },
                        );
                        continue;
                    }
                    map.insert(req_id, cancel.clone());
                }
                let doc = doc_slot
                    .read()
                    .unwrap_or_else(|p| p.into_inner())
                    .as_ref()
                    .map(Arc::clone);
                let stdout_clone = Arc::clone(&stdout);
                let cancels_clone = Arc::clone(&cancels);
                let job_cancel = cancel.clone();
                let accepted = pool.spawn(
                    pool_priority,
                    Some(cancel.clone()),
                    move || {
                        handle_worker_request(req_id, req, doc, &job_cancel, &stdout_clone);
                    },
                    move || {
                        cancels_clone
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .remove(&req_id);
                    },
                );
                if !accepted {
                    cancels
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .remove(&req_id);
                    send_json_reply(
                        &stdout,
                        req_id,
                        &PdfWorkerJsonReply::Err {
                            error: AppError::internal("pdf worker request queue full"),
                        },
                    );
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Mock mirroring SessionWorkerController semantics: busy or freshly
    /// used workers refuse hibernation; TTL refuses encrypted workers while
    /// capacity/trim may reclaim them.
    struct MockWorker {
        encrypted: bool,
        in_flight: AtomicUsize,
        last_used: Mutex<Instant>,
        hibernated: AtomicBool,
    }

    impl MockWorker {
        fn new(encrypted: bool) -> Arc<Self> {
            Arc::new(Self {
                encrypted,
                in_flight: AtomicUsize::new(0),
                last_used: Mutex::new(Instant::now()),
                hibernated: AtomicBool::new(false),
            })
        }
        fn hook(self: &Arc<Self>) -> Arc<dyn PdfWorkerLifecycle> {
            Arc::clone(self) as _
        }
        fn is_hibernated(&self) -> bool {
            self.hibernated.load(Ordering::SeqCst)
        }
    }

    impl PdfWorkerLifecycle for MockWorker {
        fn in_flight_requests(&self) -> usize {
            self.in_flight.load(Ordering::SeqCst)
        }
        fn idle_ttl_eligible(&self) -> bool {
            !self.encrypted
        }
        fn try_hibernate(&self, reason: HibernateReason, not_used_since: Option<Instant>) -> bool {
            if reason == HibernateReason::IdleTtl && self.encrypted {
                return false;
            }
            if self.in_flight.load(Ordering::SeqCst) > 0 {
                return false;
            }
            if let Some(cutoff) = not_used_since {
                if *self.last_used.lock().unwrap() > cutoff {
                    return false;
                }
            }
            !self.hibernated.swap(true, Ordering::SeqCst)
        }
    }

    #[test]
    fn registry_idle_ttl_auto_hibernates_eligible_and_skips_encrypted_workers() {
        let registry = PdfWorkerRegistry::new(4, Some(Duration::from_millis(60)));
        let normal = MockWorker::new(false);
        let encrypted = MockWorker::new(true);
        registry.touch(1, &normal.hook());
        registry.touch(2, &encrypted.hook());
        assert_eq!(registry.active_count(), 2);

        let deadline = Instant::now() + Duration::from_secs(2);
        while !normal.is_hibernated() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(15));
        }
        assert!(
            normal.is_hibernated(),
            "eligible idle worker must hibernate after TTL"
        );
        assert!(
            !encrypted.is_hibernated(),
            "encrypted worker must not be hibernated by gentle idle TTL"
        );
        // The reaper hibernates a worker outside the registry lock and drops its entry
        // right after, so the count settles a moment later than the hibernation itself.
        let deadline = Instant::now() + Duration::from_secs(2);
        while registry.active_count() != 1 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(registry.active_count(), 1);
    }

    #[test]
    fn registry_idle_ttl_never_hibernates_busy_worker() {
        let registry = PdfWorkerRegistry::new(4, Some(Duration::from_millis(50)));
        let busy = MockWorker::new(false);
        busy.in_flight.store(1, Ordering::SeqCst);
        registry.touch(1, &busy.hook());

        std::thread::sleep(Duration::from_millis(220));
        assert!(
            !busy.is_hibernated(),
            "worker with an in-flight request past the TTL must not be killed"
        );
        assert_eq!(registry.active_count(), 1);

        // Request finishes: completion touch refreshes last_used, so the
        // worker survives another TTL window before being reaped.
        busy.in_flight.store(0, Ordering::SeqCst);
        *busy.last_used.lock().unwrap() = Instant::now();
        registry.touch(1, &busy.hook());
        std::thread::sleep(Duration::from_millis(20));
        assert!(!busy.is_hibernated());
        let deadline = Instant::now() + Duration::from_secs(2);
        while !busy.is_hibernated() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(15));
        }
        assert!(
            busy.is_hibernated(),
            "idle worker reaped after completion + TTL"
        );
    }

    #[test]
    fn registry_lru_capacity_skips_busy_and_reclaims_encrypted_idle() {
        // Cap 2: busy LRU + encrypted idle + new tab. The encrypted idle
        // worker is reclaimed (re-locked) instead of killing the busy one.
        let registry = PdfWorkerRegistry::new(2, None);
        let busy = MockWorker::new(false);
        busy.in_flight.store(1, Ordering::SeqCst);
        let encrypted = MockWorker::new(true);
        let newcomer = MockWorker::new(false);
        registry.touch(1, &busy.hook());
        registry.touch(2, &encrypted.hook());
        registry.touch(3, &newcomer.hook());
        assert!(
            !busy.is_hibernated(),
            "busy worker must survive LRU pressure"
        );
        assert!(
            encrypted.is_hibernated(),
            "idle encrypted worker is reclaimable under capacity pressure"
        );
        assert!(!newcomer.is_hibernated());
        assert_eq!(registry.active_count(), 2);
    }

    #[test]
    fn registry_capacity_exceeds_only_transiently_while_all_busy_then_trims() {
        let registry = PdfWorkerRegistry::new(1, None);
        let busy = MockWorker::new(false);
        busy.in_flight.store(1, Ordering::SeqCst);
        let newcomer = MockWorker::new(false);
        registry.touch(1, &busy.hook());
        registry.touch(2, &newcomer.hook());
        // Busy workers are never killed for the cap: transient exceed.
        assert!(!busy.is_hibernated());
        assert_eq!(registry.active_count(), 2);
        // Busy request completes and touches: trim restores the hard cap by
        // hibernating the now-idle LRU worker.
        busy.in_flight.store(0, Ordering::SeqCst);
        registry.touch(1, &busy.hook());
        assert_eq!(registry.active_count(), 1);
        assert!(newcomer.is_hibernated() || busy.is_hibernated());
    }

    #[test]
    fn registry_trim_never_hibernates_busy_worker() {
        let registry = PdfWorkerRegistry::new(4, None);
        let busy = MockWorker::new(true);
        busy.in_flight.store(2, Ordering::SeqCst);
        let idle = MockWorker::new(true);
        registry.touch(1, &busy.hook());
        registry.touch(2, &idle.hook());
        registry.hibernate_all_idle();
        assert!(!busy.is_hibernated(), "trim must skip busy workers");
        assert!(idle.is_hibernated(), "trim reclaims idle encrypted workers");
        assert_eq!(registry.active_count(), 1);
    }

    #[test]
    fn progress_validation_only_accepts_expected_topic_doc_request() {
        let detailed = ExpectedProgress::SearchDetailed {
            doc_id: 7,
            request_id: 9,
        };
        let good = EngineEvent::viewer_event(
            7,
            "pdf",
            crate::session::PdfSearchProgress::TOPIC,
            Some(9),
            serde_json::json!({}),
        );
        assert!(progress_is_expected(detailed, &good));
        for bad in [
            EngineEvent::viewer_event(
                8,
                "pdf",
                crate::session::PdfSearchProgress::TOPIC,
                Some(9),
                serde_json::json!({}),
            ),
            EngineEvent::viewer_event(7, "pdf", "other_topic", Some(9), serde_json::json!({})),
            EngineEvent::viewer_event(
                7,
                "pdf",
                crate::session::PdfSearchProgress::TOPIC,
                Some(10),
                serde_json::json!({}),
            ),
            EngineEvent::viewer_event(
                7,
                "epub",
                crate::session::PdfSearchProgress::TOPIC,
                Some(9),
                serde_json::json!({}),
            ),
            EngineEvent::SearchHitBatch {
                doc_id: 7,
                request_id: 9,
                anchors: Vec::new(),
            },
        ] {
            assert!(!progress_is_expected(detailed, &bad));
        }
        assert!(!progress_is_expected(ExpectedProgress::None, &good));
        let legacy = ExpectedProgress::SearchLegacy {
            doc_id: 7,
            request_id: 9,
        };
        assert!(progress_is_expected(
            legacy,
            &EngineEvent::SearchHitBatch {
                doc_id: 7,
                request_id: 9,
                anchors: Vec::new(),
            }
        ));
    }

    #[test]
    fn progress_extension_is_clamped_to_total_cap() {
        let start = Instant::now();
        let hard = start + Duration::from_secs(300);
        assert_eq!(
            extended_deadline(start, Duration::from_secs(30), hard),
            start + Duration::from_secs(30)
        );
        let near_end = start + Duration::from_secs(290);
        assert_eq!(
            extended_deadline(near_end, Duration::from_secs(30), hard),
            hard,
            "progress must not extend past the total cap"
        );
    }

    #[test]
    fn local_open_errors_keep_blocked_source_reasons() {
        let missing = io::Error::from(io::ErrorKind::NotFound);
        assert_eq!(map_local_open_error(&missing).params["reason"], "missing");
        let denied = io::Error::from(io::ErrorKind::PermissionDenied);
        assert_eq!(
            map_local_open_error(&denied).params["reason"],
            "access_denied"
        );
        #[cfg(windows)]
        {
            let sharing = io::Error::from_raw_os_error(32);
            assert_eq!(
                map_local_open_error(&sharing).params["reason"],
                "sharing_violation"
            );
        }
    }

    #[test]
    fn frame_reader_rejects_over_cap_declaration_before_allocating() {
        // Header declares a JSON frame above the JSON cap with no payload:
        // must fail with InvalidData (cap), not UnexpectedEof/allocation.
        let mut header = [0u8; 17];
        header[0..4].copy_from_slice(&PDF_WORKER_MAGIC);
        header[12] = PdfFrameKind::ResponseJson as u8;
        header[13..17]
            .copy_from_slice(&((MAX_PDF_WORKER_JSON_FRAME_BYTES as u32) + 1).to_le_bytes());
        let err = read_pdf_frame(&mut &header[..]).expect_err("over-cap frame rejected");
        assert_eq!(err.kind(), io::ErrorKind::InvalidData);
        // Truncated declared payload is an EOF error, not a huge zero-fill.
        header[13..17].copy_from_slice(&1024u32.to_le_bytes());
        let err = read_pdf_frame(&mut &header[..]).expect_err("truncated frame rejected");
        assert_eq!(err.kind(), io::ErrorKind::UnexpectedEof);
    }

    #[test]
    fn render_payload_requires_mime_magic_match() {
        let mut png = Vec::new();
        png.extend_from_slice(&9u32.to_le_bytes());
        png.extend_from_slice(b"image/png");
        png.extend_from_slice(b"\x89PNG\r\n\x1a\nrest");
        let (bytes, mime) = parse_render_payload(&png).expect("valid png");
        assert_eq!(mime, "image/png");
        assert!(bytes.starts_with(b"\x89PNG"));

        let mut lying = Vec::new();
        lying.extend_from_slice(&9u32.to_le_bytes());
        lying.extend_from_slice(b"image/png");
        lying.extend_from_slice(b"\xff\xd8\xffjpeg-bytes");
        assert!(
            parse_render_payload(&lying).is_err(),
            "mime/magic mismatch rejected"
        );

        let mut unknown = Vec::new();
        unknown.extend_from_slice(&9u32.to_le_bytes());
        unknown.extend_from_slice(b"image/gif");
        unknown.extend_from_slice(b"GIF89a....");
        assert!(
            parse_render_payload(&unknown).is_err(),
            "unknown mime rejected"
        );
    }

    #[test]
    fn print_payload_requires_dimensions_matching_bgra_length() {
        let mut payload = Vec::new();
        payload.extend_from_slice(&2u32.to_le_bytes());
        payload.extend_from_slice(&1u32.to_le_bytes());
        payload.extend_from_slice(&100.0f32.to_le_bytes());
        payload.extend_from_slice(&50.0f32.to_le_bytes());
        payload.extend_from_slice(&[0u8; 8]);
        let page = parse_print_payload(&payload, 400).expect("valid print page");
        assert_eq!(page.bgra.len(), 8);

        let mut short = payload.clone();
        short.truncate(16 + 4);
        assert!(
            parse_print_payload(&short, 400).is_err(),
            "short BGRA rejected"
        );

        let mut huge = Vec::new();
        huge.extend_from_slice(&u32::MAX.to_le_bytes());
        huge.extend_from_slice(&u32::MAX.to_le_bytes());
        huge.extend_from_slice(&100.0f32.to_le_bytes());
        huge.extend_from_slice(&50.0f32.to_le_bytes());
        assert!(
            parse_print_payload(&huge, 400).is_err(),
            "overflow dims rejected"
        );
    }

    #[test]
    fn attachment_payload_name_is_resanitized_in_parent() {
        let name = "../../evil\\CON.txt";
        let mut payload = Vec::new();
        payload.extend_from_slice(&(name.len() as u32).to_le_bytes());
        payload.extend_from_slice(name.as_bytes());
        payload.extend_from_slice(b"data");
        let (safe, bytes) = parse_attachment_payload(&payload, 0).expect("attachment");
        assert!(!safe.contains('/') && !safe.contains('\\'));
        assert_eq!(bytes, b"data");

        let mut oversized_name = Vec::new();
        oversized_name.extend_from_slice(&((MAX_ATTACHMENT_NAME_BYTES as u32) + 1).to_le_bytes());
        assert!(parse_attachment_payload(&oversized_name, 0).is_err());
    }

    #[test]
    fn worker_pool_queue_is_bounded() {
        let pool = WorkerPool::new(1);
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        // Occupy the single thread.
        let rx = Arc::clone(&release_rx);
        let (started_tx, started_rx) = mpsc::channel::<()>();
        assert!(pool.spawn(
            RenderPriority::Normal,
            None,
            move || {
                let _ = started_tx.send(());
                let _ = rx.lock().unwrap().recv();
            },
            || {},
        ));
        started_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("pool thread started");
        let mut accepted = 0;
        for _ in 0..(MAX_PDF_WORKER_QUEUED_JOBS + 8) {
            if pool.spawn(RenderPriority::Normal, None, || {}, || {}) {
                accepted += 1;
            }
        }
        assert_eq!(accepted, MAX_PDF_WORKER_QUEUED_JOBS);
        let _ = release_tx.send(());
    }
    #[test]
    fn pool_high_not_blocked_by_low_jobs_occupying_threads() {
        // PDF-04 synthetic pool+scheduler measurement (no pdfium.dll):
        // 20 ms FFI sections. Four Low jobs arrive first, then one High
        // viewport job. Before the reserved High thread, every pool thread
        // blocked on the FFI permit behind Low work and High waited for all
        // four Low sections (~80 ms); now High must run right after the
        // already-running section.
        use crate::scheduler::PdfiumScheduler;
        let pool = WorkerPool::new(PDF_WORKER_POOL_THREADS);
        let sched = Arc::new(PdfiumScheduler::new());
        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        for _ in 0..4 {
            let (sc, o) = (Arc::clone(&sched), Arc::clone(&order));
            assert!(pool.spawn(
                RenderPriority::Low,
                None,
                move || {
                    let _permit = sc.acquire(RenderPriority::Low, None).unwrap();
                    std::thread::sleep(Duration::from_millis(20));
                    o.lock().unwrap().push("low");
                },
                || {},
            ));
        }
        // Wait until the three general threads hold/wait on the permit and
        // the fourth Low is still queued in the pool.
        let deadline = Instant::now() + Duration::from_secs(2);
        while pool.state.0.lock().unwrap().queue.len() != 1 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(pool.state.0.lock().unwrap().queue.len(), 1);
        let (sc, o) = (Arc::clone(&sched), Arc::clone(&order));
        let started = Instant::now();
        let (done_tx, done_rx) = mpsc::channel::<Duration>();
        assert!(pool.spawn(
            RenderPriority::High,
            None,
            move || {
                let _permit = sc.acquire(RenderPriority::High, None).unwrap();
                o.lock().unwrap().push("high");
                let _ = done_tx.send(started.elapsed());
            },
            || {},
        ));
        let high_wait = done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("high job completes");
        eprintln!(
            "PDF-04 synthetic pool: high wait behind 4 low jobs (20 ms sections) = {high_wait:?}"
        );
        assert!(
            high_wait < Duration::from_millis(60),
            "high waited {high_wait:?}; pool-layer priority inversion not fixed"
        );
        // Drain remaining Low jobs before asserting final order shape.
        let deadline = Instant::now() + Duration::from_secs(2);
        while order.lock().unwrap().len() < 5 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(2));
        }
        let recorded = order.lock().unwrap().clone();
        let high_pos = recorded.iter().position(|&k| k == "high").unwrap();
        assert!(
            high_pos <= 1,
            "high should run after at most the running low section, got {recorded:?}"
        );
    }

    #[test]
    fn pool_purges_cancelled_queued_jobs_and_runs_cleanup() {
        let pool = WorkerPool::new(1);
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let rx = Arc::clone(&release_rx);
        assert!(pool.spawn(
            RenderPriority::Normal,
            None,
            move || {
                let _ = started_tx.send(());
                let _ = rx.lock().unwrap().recv();
            },
            || {},
        ));
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let cancel = CancelToken::new();
        let ran = Arc::new(AtomicBool::new(false));
        let cleaned = Arc::new(AtomicBool::new(false));
        let (r, c) = (Arc::clone(&ran), Arc::clone(&cleaned));
        assert!(pool.spawn(
            RenderPriority::Low,
            Some(cancel.clone()),
            move || r.store(true, Ordering::SeqCst),
            move || c.store(true, Ordering::SeqCst),
        ));
        cancel.cancel();
        // Next spawn purges the cancelled job: cleanup runs, task does not,
        // and its queue slot is freed before the capacity check.
        let (done_tx, done_rx) = mpsc::channel::<()>();
        assert!(pool.spawn(
            RenderPriority::Normal,
            None,
            move || {
                let _ = done_tx.send(());
            },
            || {},
        ));
        assert!(cleaned.load(Ordering::SeqCst), "cleanup must run on purge");
        assert!(!ran.load(Ordering::SeqCst), "cancelled task must not run");
        let _ = release_tx.send(());
        done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn pool_orders_high_lifo_then_normal_then_low() {
        let pool = WorkerPool::new(1);
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let release_rx = Arc::new(Mutex::new(release_rx));
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let rx = Arc::clone(&release_rx);
        assert!(pool.spawn(
            RenderPriority::Normal,
            None,
            move || {
                let _ = started_tx.send(());
                let _ = rx.lock().unwrap().recv();
            },
            || {},
        ));
        started_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        for (prio, label) in [
            (RenderPriority::Low, "low"),
            (RenderPriority::Normal, "normal"),
            (RenderPriority::High, "high1"),
            (RenderPriority::High, "high2"),
        ] {
            let o = Arc::clone(&order);
            assert!(pool.spawn(prio, None, move || o.lock().unwrap().push(label), || {},));
        }
        let _ = release_tx.send(());
        let deadline = Instant::now() + Duration::from_secs(2);
        while order.lock().unwrap().len() < 4 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(2));
        }
        assert_eq!(
            *order.lock().unwrap(),
            vec!["high2", "high1", "normal", "low"]
        );
    }

    pub(crate) fn find_python_for_tests() -> PathBuf {
        let names: &[&str] = if cfg!(windows) {
            &["python.exe", "python3.exe", "python", "python3"]
        } else {
            &["python3", "python"]
        };
        if let Some(paths) = std::env::var_os("PATH") {
            for dir in std::env::split_paths(&paths) {
                for name in names {
                    let cand = dir.join(name);
                    if cand.is_file()
                        && Command::new(&cand)
                            .arg("--version")
                            .stdin(Stdio::null())
                            .stdout(Stdio::null())
                            .stderr(Stdio::null())
                            .status()
                            .is_ok_and(|s| s.success())
                    {
                        return cand;
                    }
                }
            }
        }
        panic!("working Python interpreter not found on PATH for fake worker tests");
    }

    struct TempScriptGuard(std::path::PathBuf);
    impl Drop for TempScriptGuard {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    fn fake_worker_config(mode: &str) -> (PdfWorkerConfig, TempScriptGuard) {
        let script = r#"
import json, struct, sys, time
mode = sys.argv[1]
inp = sys.stdin.buffer
out = sys.stdout.buffer
def read_frame():
    header = inp.read(17)
    if len(header) < 17:
        return None
    req_id = struct.unpack('<Q', header[4:12])[0]
    kind = header[12]
    length = struct.unpack('<I', header[13:17])[0]
    payload = inp.read(length) if length else b''
    return req_id, kind, payload
def write_frame(req_id, kind, payload):
    out.write(b'OVPF' + struct.pack('<Q', req_id) + bytes([kind]) + struct.pack('<I', len(payload)) + payload)
    out.flush()
hello = read_frame()
version = 999 if mode == 'bad_version' else 1
write_frame(0, 8, json.dumps({"protocol_version": version}).encode())
if mode == 'bad_version':
    time.sleep(2)
    sys.exit(0)
while True:
    frame = read_frame()
    if frame is None:
        break
    req_id, kind, payload = frame
    if kind == 7:
        break
    if mode == 'invalid_progress':
        ev = {"event": "viewer_event", "doc_id": 999, "viewer_kind": "pdf",
               "topic": "search_progress", "request_id": 9, "payload": {}}
        for _ in range(40):
            write_frame(req_id, 5, json.dumps(ev).encode())
        time.sleep(5)
    elif mode == 'valid_progress_forever':
        ev = {"event": "viewer_event", "doc_id": 7, "viewer_kind": "pdf",
               "topic": "search_progress", "request_id": 9, "payload": {}}
        for _ in range(200):
            write_frame(req_id, 5, json.dumps(ev).encode())
            time.sleep(0.05)
    elif mode == 'flood_then_malformed':
        ev = {"event": "viewer_event", "doc_id": 7, "viewer_kind": "pdf",
               "topic": "search_progress", "request_id": 9, "payload": {}}
        for _ in range(80):
            write_frame(req_id, 5, json.dumps(ev).encode())
        write_frame(req_id, 3, b'not-json')
        time.sleep(5)
    else:
        time.sleep(5)
"#
        .to_string();
        let path = std::env::temp_dir().join(format!(
            "omniview-fake-pdf-worker-{}-{mode}.py",
            std::process::id()
        ));
        std::fs::write(&path, script).expect("write fake worker script");
        let python = find_python_for_tests();
        let mut config = PdfWorkerConfig::for_executable(python);
        config.args = vec![
            "-u".to_string(),
            path.to_string_lossy().into_owned(),
            mode.to_string(),
        ];
        // Decouple cold Python spawn handshake from short per-request timeout assertions (QA-03).
        config.handshake_timeout = Some(Duration::from_secs(10));
        (config, TempScriptGuard(path))
    }

    #[test]
    fn handshake_version_mismatch_is_explicit_spawn_error() {
        let (config, _script_guard) = fake_worker_config("bad_version");
        let err = match PdfWorkerClient::spawn(&config) {
            Ok(_) => panic!("mismatch must fail spawn"),
            Err(err) => err,
        };
        let detail = err.params["detail"].as_str().unwrap_or_default();
        assert!(
            detail.contains("protocol version mismatch"),
            "detail: {detail}"
        );
    }

    #[test]
    fn invalid_progress_flood_shuts_worker_down_without_extending_deadline() {
        let (config, _script_guard) = fake_worker_config("invalid_progress");
        let config = config
            .with_request_timeout(Duration::from_secs(5))
            .with_total_request_timeout(Duration::from_secs(5));
        let client = PdfWorkerClient::spawn(&config).expect("spawn fake worker");
        let started = Instant::now();
        let err = client
            .get_summary()
            .expect_err("invalid progress must fail");
        assert!(started.elapsed() < Duration::from_secs(2));
        let detail = err.params["detail"].as_str().unwrap_or_default();
        assert!(detail.contains("unexpected progress"), "detail: {detail}");
        assert!(!client.is_alive());
    }

    #[test]
    fn valid_progress_cannot_extend_past_total_timeout() {
        struct NullSink;
        impl EventSink for NullSink {
            fn emit(&self, _event: EngineEvent) {}
        }
        let (config, _script_guard) = fake_worker_config("valid_progress_forever");
        let config = config
            .with_request_timeout(Duration::from_millis(250))
            .with_total_request_timeout(Duration::from_millis(700));
        let client = PdfWorkerClient::spawn(&config).expect("spawn fake worker");
        let started = Instant::now();
        let err = client
            .search_document_detailed_streaming(
                "x",
                false,
                false,
                &CancelToken::new(),
                Some((7, 9, &NullSink)),
            )
            .expect_err("total cap must fire despite valid progress");
        let elapsed = started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(600) && elapsed < Duration::from_secs(3),
            "elapsed: {elapsed:?}"
        );
        let detail = err.params["detail"].as_str().unwrap_or_default();
        assert!(detail.contains("timed out"), "detail: {detail}");
        assert!(!client.is_alive());
    }

    #[test]
    fn parent_in_flight_map_is_bounded_with_explicit_error() {
        let (config, _script_guard) = fake_worker_config("idle");
        let client = PdfWorkerClient::spawn(&config).expect("spawn fake worker");
        {
            let mut map = client.in_flight.lock().unwrap();
            for i in 0..MAX_PDF_WORKER_IN_FLIGHT {
                map.insert(10_000 + i as u64, RequestMailbox::new());
            }
        }
        let err = client.get_summary().expect_err("queue full must error");
        let detail = err.params["detail"].as_str().unwrap_or_default();
        assert!(detail.contains("queue full"), "detail: {detail}");
        client.shutdown();
    }

    #[test]
    fn oversized_idle_ttl_does_not_panic_on_low_uptime() {
        let registry = PdfWorkerRegistry::new(2, Some(Duration::from_secs(365 * 86_400 * 100)));
        let worker = MockWorker::new(false);
        registry.touch(1, &worker.hook());
        assert_eq!(registry.reap_expired_idle(), 0);
        assert_eq!(registry.active_count(), 1);
    }

    #[test]
    fn progress_flood_followed_by_malformed_frame_shuts_down_without_deadlock() {
        let (config, _script_guard) = fake_worker_config("flood_then_malformed");
        let config = config
            .with_request_timeout(Duration::from_secs(3))
            .with_total_request_timeout(Duration::from_secs(3));
        let client = PdfWorkerClient::spawn(&config).expect("spawn fake worker");
        let started = Instant::now();
        let err = client
            .get_summary()
            .expect_err("malformed json after progress flood must fail");
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(err.params.get("worker_died").is_none());
        assert!(!client.is_alive());
    }
}
