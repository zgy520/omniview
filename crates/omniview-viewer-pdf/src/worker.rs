use crate::link_repair::RawExtractedLink;
use crate::pdfium_ffi::{OpenPdfError, PdfiumDoc};
use crate::scheduler::RenderPriority;
use crate::session::{
    PdfAttachmentItem, PdfContentBox, PdfDocumentMetadata, PdfOutlineItem, PdfPageAnnotation,
    PdfPageMetric, PdfRenderCrop, PdfRenderedPrintPage, PdfSearchResponse, PdfTextSpan,
};
use omniview_core::{AppError, CancelToken, EngineEvent, EventSink};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::fs::File;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex, RwLock, Weak};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const PDF_WORKER_MAGIC: [u8; 4] = *b"OVPF";
const MAX_PDF_WORKER_FRAME_BYTES: usize = 128 * 1024 * 1024;
const PDF_WORKER_PLUGIN_ID: &str = "omniview.viewer.pdfium";
const DEFAULT_MAX_ACTIVE_PDF_WORKERS: usize = 6;
pub(crate) const DEFAULT_PDF_WORKER_IDLE_TTL: Duration = Duration::from_secs(180);
const DEFAULT_PDF_WORKER_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const PDF_WORKER_POLL_INTERVAL: Duration = Duration::from_millis(25);
const PDF_WORKER_POOL_THREADS: usize = 4;
const TEST_HOOKS_ENV: &str = "OMNIVIEW_PDF_WORKER_TEST_HOOKS";

#[derive(Debug, Clone)]
pub struct PdfWorkerConfig {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub max_active_workers: usize,
    pub request_timeout: Duration,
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
            other => Err(io::Error::new(
                io::ErrorKind::InvalidData,
                format!("unknown pdf worker frame kind: {other}"),
            )),
        }
    }
}

fn write_pdf_frame<W: Write>(
    writer: &mut W,
    req_id: u64,
    kind: PdfFrameKind,
    payload: &[u8],
) -> io::Result<()> {
    if payload.len() > MAX_PDF_WORKER_FRAME_BYTES {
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
    if payload_len > MAX_PDF_WORKER_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "pdf worker frame exceeds cap",
        ));
    }
    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader.read_exact(&mut payload)?;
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

pub(crate) enum WorkerOpenOutcome {
    Ready,
    PasswordRequired,
}

enum IncomingFrame {
    Json(PdfWorkerJsonReply),
    Binary(Vec<u8>),
    Progress(EngineEvent),
    Disconnected(String),
}

struct HighPriorityGuard<'a>(&'a AtomicUsize);

impl Drop for HighPriorityGuard<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

pub struct PdfWorkerClient {
    request_timeout: Duration,
    alive: Arc<AtomicBool>,
    is_streaming: AtomicBool,
    high_priority_in_flight: AtomicUsize,
    next_req_id: AtomicU64,
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
    in_flight: Arc<Mutex<HashMap<u64, mpsc::Sender<IncomingFrame>>>>,
    reader_thread: Mutex<Option<JoinHandle<()>>>,
}

impl PdfWorkerClient {
    fn spawn(config: &PdfWorkerConfig) -> Result<Arc<Self>, AppError> {
        let mut cmd = Command::new(&config.program);
        cmd.args(&config.args)
            .envs(config.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, format!("spawn pdf worker: {e}"))
        })?;
        let stdin = child.stdin.take().ok_or_else(|| {
            AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, "missing pdf worker stdin")
        })?;
        let mut stdout = child.stdout.take().ok_or_else(|| {
            AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, "missing pdf worker stdout")
        })?;

        let alive = Arc::new(AtomicBool::new(true));
        let in_flight: Arc<Mutex<HashMap<u64, mpsc::Sender<IncomingFrame>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let reader_alive = Arc::clone(&alive);
        let reader_map = Arc::clone(&in_flight);

        let reader_handle = std::thread::spawn(move || loop {
            match read_pdf_frame(&mut stdout) {
                Ok((req_id, kind, payload)) => {
                    let frame = match kind {
                        PdfFrameKind::ResponseJson => match serde_json::from_slice(&payload) {
                            Ok(reply) => IncomingFrame::Json(reply),
                            Err(err) => IncomingFrame::Disconnected(format!(
                                "invalid worker json reply: {err}"
                            )),
                        },
                        PdfFrameKind::ResponseBinary => IncomingFrame::Binary(payload),
                        PdfFrameKind::ProgressEvent => match serde_json::from_slice(&payload) {
                            Ok(ev) => IncomingFrame::Progress(ev),
                            Err(err) => IncomingFrame::Disconnected(format!(
                                "invalid worker progress event: {err}"
                            )),
                        },
                        _ => IncomingFrame::Disconnected(format!(
                            "unexpected frame kind from worker: {kind:?}"
                        )),
                    };
                    let sender_opt = {
                        let map = reader_map.lock().unwrap_or_else(|p| p.into_inner());
                        map.get(&req_id).cloned()
                    };
                    if let Some(tx) = sender_opt {
                        let _ = tx.send(frame);
                    }
                }
                Err(err) => {
                    reader_alive.store(false, Ordering::Release);
                    let mut map = reader_map.lock().unwrap_or_else(|p| p.into_inner());
                    let msg = format!("pdf worker pipe closed: {err}");
                    for (_, tx) in map.drain() {
                        let _ = tx.send(IncomingFrame::Disconnected(msg.clone()));
                    }
                    break;
                }
            }
        });

        Ok(Arc::new(Self {
            request_timeout: config.request_timeout,
            alive,
            is_streaming: AtomicBool::new(false),
            high_priority_in_flight: AtomicUsize::new(0),
            next_req_id: AtomicU64::new(1),
            stdin: Mutex::new(Some(stdin)),
            child: Mutex::new(Some(child)),
            in_flight,
            reader_thread: Mutex::new(Some(reader_handle)),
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
            for (_, tx) in map.drain() {
                let _ = tx.send(IncomingFrame::Disconnected(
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
            return Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                format!("pdf worker write failed: {err}"),
            ));
        }
        Ok(())
    }

    fn call_raw(
        &self,
        kind: PdfFrameKind,
        payload: &[u8],
        cancel: Option<&CancelToken>,
        sink: Option<&dyn EventSink>,
    ) -> Result<IncomingFrame, AppError> {
        if cancel.is_some_and(CancelToken::is_cancelled) {
            return Err(AppError::internal("cancelled"));
        }
        if !self.is_alive() {
            return Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                "pdf worker not running",
            ));
        }

        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        {
            let mut map = self.in_flight.lock().unwrap_or_else(|p| p.into_inner());
            map.insert(req_id, tx);
        }

        if let Err(err) = self.send_frame(req_id, kind, payload) {
            self.in_flight
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(&req_id);
            return Err(err);
        }

        let mut deadline = Instant::now() + self.request_timeout;
        loop {
            if cancel.is_some_and(CancelToken::is_cancelled) {
                let _ = self.send_frame(req_id, PdfFrameKind::Cancel, &[]);
                self.in_flight
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&req_id);
                return Err(AppError::internal("cancelled"));
            }
            let now = Instant::now();
            if now >= deadline {
                self.in_flight
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .remove(&req_id);
                self.shutdown();
                return Err(AppError::plugin_crashed(
                    PDF_WORKER_PLUGIN_ID,
                    format!(
                        "pdf worker timed out after {}ms",
                        self.request_timeout.as_millis()
                    ),
                ));
            }
            let slice = (deadline - now).min(PDF_WORKER_POLL_INTERVAL);
            match rx.recv_timeout(slice) {
                Ok(IncomingFrame::Progress(ev)) => {
                    if let Some(event_sink) = sink {
                        event_sink.emit(ev);
                    }
                    // Active progress extends deadline for large searches.
                    deadline = Instant::now() + self.request_timeout;
                }
                Ok(IncomingFrame::Disconnected(reason)) => {
                    self.in_flight
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .remove(&req_id);
                    return Err(AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, reason));
                }
                Ok(final_frame) => {
                    self.in_flight
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .remove(&req_id);
                    return Ok(final_frame);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    self.in_flight
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .remove(&req_id);
                    return Err(AppError::plugin_crashed(
                        PDF_WORKER_PLUGIN_ID,
                        "pdf worker channel closed",
                    ));
                }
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
        match self.call_raw(PdfFrameKind::RequestJson, &encoded, cancel, sink)? {
            IncomingFrame::Json(reply) => Ok(reply),
            IncomingFrame::Binary(_) => {
                self.shutdown();
                Err(AppError::plugin_crashed(
                    PDF_WORKER_PLUGIN_ID,
                    "unexpected binary reply for json request",
                ))
            }
            IncomingFrame::Progress(_) | IncomingFrame::Disconnected(_) => Err(
                AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, "unexpected terminal frame"),
            ),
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
        match self.call_raw(PdfFrameKind::RequestJson, &encoded, cancel, None)? {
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
            IncomingFrame::Progress(_) | IncomingFrame::Disconnected(_) => Err(
                AppError::plugin_crashed(PDF_WORKER_PLUGIN_ID, "unexpected terminal frame"),
            ),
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
                    .unwrap_or(false);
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

        match self.call_raw(PdfFrameKind::RequestBinary, &frame_body, None, None)? {
            IncomingFrame::Json(PdfWorkerJsonReply::Ok { data }) => {
                let streaming = data
                    .get("is_streaming")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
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
        self.call_json(&PdfWorkerRequest::GetSummary, None, None)
    }

    pub(crate) fn get_initial_info(
        &self,
        max_initial_pages: u32,
    ) -> Result<PdfWorkerInitialSummary, AppError> {
        self.call_json(
            &PdfWorkerRequest::GetInitialInfo { max_initial_pages },
            None,
            None,
        )
    }

    pub(crate) fn get_document_details(
        &self,
        cancel: &CancelToken,
    ) -> Result<PdfWorkerSummary, AppError> {
        self.call_json(&PdfWorkerRequest::GetDocumentDetails, Some(cancel), None)
    }

    pub(crate) fn page_metrics(&self) -> Result<Vec<PdfPageMetric>, AppError> {
        self.call_json(&PdfWorkerRequest::PageMetrics, None, None)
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
        if payload.len() < 4 {
            return Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                "truncated rendered page payload",
            ));
        }
        let mime_len = u32::from_le_bytes(payload[0..4].try_into().expect("4 bytes")) as usize;
        let body_start = 4usize.saturating_add(mime_len);
        if body_start > payload.len() {
            return Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                "invalid rendered page mime length",
            ));
        }
        let mime = match std::str::from_utf8(&payload[4..body_start]) {
            Ok("image/jpeg") => "image/jpeg",
            _ => "image/png",
        };
        Ok((payload[body_start..].to_vec(), mime))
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
        if payload.len() < 4 {
            return Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                "truncated attachment worker payload",
            ));
        }
        let name_len = u32::from_le_bytes(payload[0..4].try_into().expect("4 bytes")) as usize;
        let body_start = 4usize.saturating_add(name_len);
        if body_start > payload.len() {
            return Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                "invalid attachment name length",
            ));
        }
        let name = String::from_utf8(payload[4..body_start].to_vec())
            .map_err(|_| AppError::corrupted_document("invalid utf8 attachment name"))?;
        Ok((name, payload[body_start..].to_vec()))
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
        if payload.len() < 16 {
            return Err(AppError::plugin_crashed(
                PDF_WORKER_PLUGIN_ID,
                "truncated print bgra worker payload",
            ));
        }
        let width = u32::from_le_bytes(payload[0..4].try_into().expect("4 bytes"));
        let height = u32::from_le_bytes(payload[4..8].try_into().expect("4 bytes"));
        let width_pt = f32::from_le_bytes(payload[8..12].try_into().expect("4 bytes"));
        let height_pt = f32::from_le_bytes(payload[12..16].try_into().expect("4 bytes"));
        Ok(PdfRenderedPrintPage {
            width,
            height,
            width_pt,
            height_pt,
            bgra: payload[16..].to_vec(),
        })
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
        self.call_json(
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
        )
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

pub(crate) trait PdfWorkerLifecycle: Send + Sync {
    fn is_hibernate_eligible(&self) -> bool;
    fn hibernate_worker(&self);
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

    pub(crate) fn touch(&self, session_id: u64, hook: &Arc<dyn PdfWorkerLifecycle>) {
        let mut to_hibernate: Vec<Arc<dyn PdfWorkerLifecycle>> = Vec::new();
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

            if let Some(ttl) = self.state.idle_ttl {
                let mut keep = VecDeque::with_capacity(guard.lru.len());
                while let Some(entry) = guard.lru.pop_front() {
                    if entry.session_id != session_id && now.duration_since(entry.last_used) >= ttl
                    {
                        if let Some(strong) = entry.hook.upgrade() {
                            if strong.is_hibernate_eligible() {
                                to_hibernate.push(strong);
                                continue;
                            }
                            keep.push_back(entry);
                        }
                    } else {
                        keep.push_back(entry);
                    }
                }
                guard.lru = keep;
            }

            let mut pinned = VecDeque::new();
            while guard.lru.len() + pinned.len() > self.state.max_active {
                let Some(entry) = guard.lru.pop_front() else {
                    break;
                };
                if entry.session_id == session_id {
                    pinned.push_back(entry);
                    break;
                }
                if let Some(strong) = entry.hook.upgrade() {
                    if strong.is_hibernate_eligible() {
                        to_hibernate.push(strong);
                    } else {
                        pinned.push_back(entry);
                    }
                }
            }
            while let Some(item) = pinned.pop_back() {
                guard.lru.push_front(item);
            }

            if self.state.idle_ttl.is_some() && !guard.reaper_spawned && !guard.shutdown {
                guard.reaper_spawned = true;
                let weak_state = Arc::downgrade(&self.state);
                let _ = std::thread::Builder::new()
                    .name("omniview-pdf-reaper".to_string())
                    .spawn(move || run_idle_reaper(weak_state));
            }
            self.state.cv.notify_one();
        }
        for victim in to_hibernate {
            victim.hibernate_worker();
        }
    }

    pub(crate) fn hibernate_all_idle(&self) {
        let mut to_hibernate: Vec<Arc<dyn PdfWorkerLifecycle>> = Vec::new();
        {
            let mut guard = self.state.inner.lock().unwrap_or_else(|p| p.into_inner());
            let mut keep = VecDeque::new();
            while let Some(entry) = guard.lru.pop_front() {
                if let Some(strong) = entry.hook.upgrade() {
                    if strong.is_hibernate_eligible() {
                        to_hibernate.push(strong);
                    } else {
                        keep.push_back(entry);
                    }
                }
            }
            guard.lru = keep;
            self.state.cv.notify_one();
        }
        for victim in to_hibernate {
            victim.hibernate_worker();
        }
    }

    #[allow(dead_code)]
    pub(crate) fn reap_expired_idle(&self) -> usize {
        let Some(ttl) = self.state.idle_ttl else {
            return 0;
        };
        let to_hibernate = collect_expired_from_state(&self.state, ttl);
        let count = to_hibernate.len();
        for victim in to_hibernate {
            victim.hibernate_worker();
        }
        count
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

fn collect_expired_from_state(
    state: &RegistryState,
    ttl: Duration,
) -> Vec<Arc<dyn PdfWorkerLifecycle>> {
    let now = Instant::now();
    let mut to_hibernate = Vec::new();
    let mut guard = state.inner.lock().unwrap_or_else(|p| p.into_inner());
    let mut keep = VecDeque::with_capacity(guard.lru.len());
    while let Some(entry) = guard.lru.pop_front() {
        if let Some(strong) = entry.hook.upgrade() {
            if now.duration_since(entry.last_used) >= ttl && strong.is_hibernate_eligible() {
                to_hibernate.push(strong);
            } else {
                keep.push_back(entry);
            }
        }
    }
    guard.lru = keep;
    to_hibernate
}

fn run_idle_reaper(weak_state: Weak<RegistryState>) {
    loop {
        let Some(state) = weak_state.upgrade() else {
            return;
        };
        let Some(ttl) = state.idle_ttl else {
            return;
        };

        let mut to_hibernate: Vec<Arc<dyn PdfWorkerLifecycle>> = Vec::new();
        {
            let mut guard = state.inner.lock().unwrap_or_else(|p| p.into_inner());
            loop {
                if guard.shutdown {
                    return;
                }
                guard.lru.retain(|e| e.hook.strong_count() > 0);
                let now = Instant::now();
                let mut next_wait: Option<Duration> = None;
                let mut keep = VecDeque::with_capacity(guard.lru.len());

                while let Some(entry) = guard.lru.pop_front() {
                    if let Some(strong) = entry.hook.upgrade() {
                        let elapsed = now.duration_since(entry.last_used);
                        let eligible = strong.is_hibernate_eligible();
                        if elapsed >= ttl && eligible {
                            to_hibernate.push(strong);
                        } else {
                            if eligible {
                                let remaining = ttl.saturating_sub(elapsed);
                                next_wait = Some(match next_wait {
                                    Some(cur) => cur.min(remaining),
                                    None => remaining,
                                });
                            }
                            keep.push_back(entry);
                        }
                    }
                }
                guard.lru = keep;

                if !to_hibernate.is_empty() {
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

        for victim in to_hibernate {
            victim.hibernate_worker();
        }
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
    high_priority: bool,
    task: Box<dyn FnOnce() + Send>,
}

struct WorkerPool {
    state: Arc<(Mutex<VecDeque<WorkerJob>>, Condvar)>,
}

impl WorkerPool {
    fn new(threads: usize) -> Self {
        let state = Arc::new((Mutex::new(VecDeque::<WorkerJob>::new()), Condvar::new()));
        for _ in 0..threads.max(1) {
            let st = Arc::clone(&state);
            std::thread::spawn(move || loop {
                let job = {
                    let (lock, cv) = &*st;
                    let mut queue = lock.lock().unwrap_or_else(|p| p.into_inner());
                    loop {
                        if let Some(j) = queue.pop_front() {
                            break j;
                        }
                        queue = cv.wait(queue).unwrap_or_else(|p| p.into_inner());
                    }
                };
                (job.task)();
            });
        }
        Self { state }
    }

    fn spawn(&self, high_priority: bool, task: impl FnOnce() + Send + 'static) {
        let (lock, cv) = &*self.state;
        let mut queue = lock.lock().unwrap_or_else(|p| p.into_inner());
        let job = WorkerJob {
            high_priority,
            task: Box::new(task),
        };
        if high_priority {
            let insert_pos = queue
                .iter()
                .position(|j| !j.high_priority)
                .unwrap_or(queue.len());
            queue.insert(insert_pos, job);
        } else {
            queue.push_back(job);
        }
        cv.notify_one();
    }
}

fn open_doc_from_local(
    library_path: &Path,
    file_path: &Path,
    stream_threshold_bytes: u64,
    password: Option<&str>,
) -> Result<(PdfiumDoc, bool), OpenPdfError> {
    let meta = std::fs::metadata(file_path).map_err(|e| {
        OpenPdfError::App(AppError::file_not_found(&format!(
            "{}: {e}",
            file_path.display()
        )))
    })?;
    let total_len = meta.len();
    if total_len > stream_threshold_bytes {
        let file = File::open(file_path).map_err(|e| {
            OpenPdfError::App(AppError::file_not_found(&format!(
                "{}: {e}",
                file_path.display()
            )))
        })?;
        let doc = PdfiumDoc::open_stream(library_path, Box::new(file), total_len, password)?;
        Ok((doc, true))
    } else {
        let bytes = std::fs::read(file_path).map_err(|e| {
            OpenPdfError::App(AppError::file_not_found(&format!(
                "{}: {e}",
                file_path.display()
            )))
        })?;
        let doc = PdfiumDoc::open_memory(library_path, bytes, password)?;
        Ok((doc, false))
    }
}

fn handle_worker_request(
    req_id: u64,
    req: PdfWorkerRequest,
    doc: Option<Arc<PdfiumDoc>>,
    cancel: &CancelToken,
    stdout: &Arc<Mutex<io::Stdout>>,
) {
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
            if std::env::var(TEST_HOOKS_ENV).ok().as_deref() == Some("1") {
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
            if std::env::var(TEST_HOOKS_ENV).ok().as_deref() == Some("1") {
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

                let high_priority = matches!(
                    &req,
                    PdfWorkerRequest::RenderPage {
                        priority: RenderPriority::High,
                        ..
                    } | PdfWorkerRequest::GetSummary
                        | PdfWorkerRequest::GetInitialInfo { .. }
                        | PdfWorkerRequest::PageMetrics
                        | PdfWorkerRequest::OutlineWithMetrics { .. }
                );
                let cancel = CancelToken::new();
                cancels
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .insert(req_id, cancel.clone());
                let doc = doc_slot
                    .read()
                    .unwrap_or_else(|p| p.into_inner())
                    .as_ref()
                    .map(Arc::clone);
                let stdout_clone = Arc::clone(&stdout);
                let cancels_clone = Arc::clone(&cancels);
                pool.spawn(high_priority, move || {
                    handle_worker_request(req_id, req, doc, &cancel, &stdout_clone);
                    cancels_clone
                        .lock()
                        .unwrap_or_else(|p| p.into_inner())
                        .remove(&req_id);
                });
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct MockWorker {
        eligible: bool,
        hibernated: AtomicBool,
    }

    impl PdfWorkerLifecycle for MockWorker {
        fn is_hibernate_eligible(&self) -> bool {
            self.eligible && !self.hibernated.load(Ordering::SeqCst)
        }

        fn hibernate_worker(&self) {
            self.hibernated.store(true, Ordering::SeqCst);
        }
    }

    #[test]
    fn registry_idle_ttl_auto_hibernates_eligible_and_skips_encrypted_workers() {
        let registry = PdfWorkerRegistry::new(4, Some(Duration::from_millis(60)));
        let normal = Arc::new(MockWorker {
            eligible: true,
            hibernated: AtomicBool::new(false),
        });
        let encrypted = Arc::new(MockWorker {
            eligible: false,
            hibernated: AtomicBool::new(false),
        });
        let normal_hook: Arc<dyn PdfWorkerLifecycle> = normal.clone();
        let enc_hook: Arc<dyn PdfWorkerLifecycle> = encrypted.clone();

        registry.touch(1, &normal_hook);
        registry.touch(2, &enc_hook);
        assert_eq!(registry.active_count(), 2);

        let deadline = Instant::now() + Duration::from_secs(2);
        while !normal.hibernated.load(Ordering::SeqCst) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(15));
        }

        assert!(
            normal.hibernated.load(Ordering::SeqCst),
            "eligible idle worker must hibernate after TTL"
        );
        assert!(
            !encrypted.hibernated.load(Ordering::SeqCst),
            "encrypted non-eligible worker must never be hibernated by TTL"
        );
        assert_eq!(registry.active_count(), 1);
    }
}
