use omniview_core::{
    AppError, AssetPayload, AssetProvider, CancelToken, DocumentCapabilities, DocumentMetadata,
    DocumentProvider, DocumentSession, InvokeContext, OpenRequest, OutlineNode, TextChunk,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

pub const WORKER_FRAME_MAGIC: [u8; 4] = *b"OVWK";
pub const MAX_WORKER_FRAME_BYTES: usize = 64 * 1024 * 1024;
const DEFAULT_WORKER_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const WORKER_POLL_INTERVAL: Duration = Duration::from_millis(25);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    JsonRpc = 1,
    BinaryAsset = 2,
}

impl FrameKind {
    fn from_byte(byte: u8) -> Result<Self, AppError> {
        match byte {
            1 => Ok(Self::JsonRpc),
            2 => Ok(Self::BinaryAsset),
            other => Err(AppError::corrupted_document(format!(
                "unknown worker frame kind: {other}"
            ))),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerRequest {
    pub id: u64,
    pub method: String,
    pub params: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerResponse {
    pub id: u64,
    pub ok: bool,
    pub result: Option<serde_json::Value>,
    pub error: Option<AppError>,
}

/// Writes a framed packet (`"OVWK" + u32_le len + u8 kind + payload`) to a stream.
pub fn write_frame<W: Write>(
    writer: &mut W,
    kind: FrameKind,
    payload: &[u8],
) -> Result<(), io::Error> {
    if payload.len() > MAX_WORKER_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "worker frame exceeds cap",
        ));
    }
    let len_bytes = (payload.len() as u32).to_le_bytes();
    writer.write_all(&WORKER_FRAME_MAGIC)?;
    writer.write_all(&len_bytes)?;
    writer.write_all(&[kind as u8])?;
    writer.write_all(payload)?;
    writer.flush()
}

/// Reads a single framed packet from a stream, enforcing magic header and maximum frame size.
pub fn read_frame<R: Read>(reader: &mut R) -> Result<(FrameKind, Vec<u8>), io::Error> {
    let mut header = [0u8; 9];
    reader.read_exact(&mut header)?;
    if header[0..4] != WORKER_FRAME_MAGIC {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid worker frame magic",
        ));
    }
    let payload_len = u32::from_le_bytes([header[4], header[5], header[6], header[7]]) as usize;
    if payload_len > MAX_WORKER_FRAME_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "worker frame payload exceeds cap",
        ));
    }
    let kind = FrameKind::from_byte(header[8])
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "invalid worker frame kind"))?;
    let mut buf = vec![0u8; payload_len];
    reader.read_exact(&mut buf)?;
    Ok((kind, buf))
}

/// Encodes a binary asset frame body: `[u64_le req_id][u32_le mime_len][mime][raw bytes]`.
pub fn encode_binary_asset_frame(req_id: u64, mime: &str, bytes: &[u8]) -> Vec<u8> {
    let mime_bytes = mime.as_bytes();
    let mut out = Vec::with_capacity(8 + 4 + mime_bytes.len() + bytes.len());
    out.extend_from_slice(&req_id.to_le_bytes());
    out.extend_from_slice(&(mime_bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(mime_bytes);
    out.extend_from_slice(bytes);
    out
}

fn canonical_asset_mime(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "image/png" => "image/png",
        "image/jpeg" | "image/jpg" => "image/jpeg",
        "image/webp" => "image/webp",
        "image/svg+xml" => "image/svg+xml",
        "image/gif" => "image/gif",
        "image/bmp" => "image/bmp",
        "image/tiff" => "image/tiff",
        "application/pdf" => "application/pdf",
        "application/json" => "application/json",
        "text/html" | "text/html; charset=utf-8" => "text/html; charset=utf-8",
        "text/css" | "text/css; charset=utf-8" => "text/css; charset=utf-8",
        "text/plain" | "text/plain; charset=utf-8" => "text/plain; charset=utf-8",
        "font/woff2" => "font/woff2",
        "font/woff" => "font/woff",
        "font/ttf" => "font/ttf",
        "font/otf" => "font/otf",
        _ => "application/octet-stream",
    }
}

/// Decodes a binary asset frame body into `(req_id, AssetPayload)`.
pub fn decode_binary_asset_frame(payload: &[u8]) -> Result<(u64, AssetPayload), AppError> {
    if payload.len() < 12 {
        return Err(AppError::corrupted_document("truncated binary asset frame"));
    }
    let req_id = u64::from_le_bytes([
        payload[0], payload[1], payload[2], payload[3], payload[4], payload[5], payload[6],
        payload[7],
    ]);
    let mime_len = u32::from_le_bytes([payload[8], payload[9], payload[10], payload[11]]) as usize;
    let body_offset = 12usize.saturating_add(mime_len);
    if body_offset > payload.len() {
        return Err(AppError::corrupted_document(
            "invalid mime length in binary asset frame",
        ));
    }
    let mime_raw = std::str::from_utf8(&payload[12..body_offset])
        .map_err(|_| AppError::corrupted_document("non-utf8 mime in binary asset frame"))?;
    let mime = canonical_asset_mime(mime_raw);
    let bytes: Arc<[u8]> = Arc::from(&payload[body_offset..]);
    Ok((req_id, AssetPayload { bytes, mime }))
}

#[derive(Debug, Clone)]
pub struct WorkerLaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
    /// Working directory for the worker; defaults to the program's directory.
    pub cwd: Option<PathBuf>,
}

impl WorkerLaunchSpec {
    pub fn new(program: PathBuf) -> Self {
        Self {
            program,
            args: Vec::new(),
            env: HashMap::new(),
            cwd: None,
        }
    }

    pub fn with_arg(mut self, arg: impl Into<String>) -> Self {
        self.args.push(arg.into());
        self
    }

    pub fn with_env(mut self, key: impl Into<String>, value: impl Into<String>) -> Self {
        self.env.insert(key.into(), value.into());
        self
    }

    pub fn with_cwd(mut self, cwd: PathBuf) -> Self {
        self.cwd = Some(cwd);
        self
    }
}

/// Environment variables passed through to workers (the rest of the parent
/// environment — which may hold credentials — is cleared). Explicit
/// `WorkerLaunchSpec::env` entries are added on top.
const WORKER_ENV_ALLOWLIST: &[&str] = &[
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "PATH",
    "LANG",
    "LC_ALL",
    "TZ",
];

struct WriteRequest {
    kind: FrameKind,
    payload: Vec<u8>,
    ack: mpsc::Sender<io::Result<()>>,
}

type FrameRx = mpsc::Receiver<Result<(FrameKind, Vec<u8>), String>>;

struct RunningWorker {
    child: Arc<Mutex<Option<Child>>>,
    writer_tx: Option<mpsc::Sender<WriteRequest>>,
    writer_thread: Option<JoinHandle<()>>,
    rx: Option<FrameRx>,
    reader_thread: Option<JoinHandle<()>>,
}

impl RunningWorker {
    fn is_dead(&self) -> bool {
        let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
        match guard.as_mut() {
            None => true,
            Some(ch) => matches!(ch.try_wait(), Ok(Some(_)) | Err(_)),
        }
    }

    /// Sends one frame through the writer thread and waits for the write to
    /// complete, bounded by `timeout` and the cancel token. A worker that
    /// stops reading stdin therefore cannot block the caller forever.
    fn send_frame(
        &self,
        kind: FrameKind,
        payload: Vec<u8>,
        timeout: Duration,
        cancel: &CancelToken,
    ) -> io::Result<()> {
        let Some(tx) = &self.writer_tx else {
            return Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "worker stdin closed",
            ));
        };
        let (ack_tx, ack_rx) = mpsc::channel();
        tx.send(WriteRequest {
            kind,
            payload,
            ack: ack_tx,
        })
        .map_err(|_| io::Error::new(io::ErrorKind::BrokenPipe, "worker writer gone"))?;
        let deadline = Instant::now() + timeout;
        loop {
            if cancel.is_cancelled() {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "cancelled"));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    "worker write timed out",
                ));
            }
            match ack_rx.recv_timeout((deadline - now).min(WORKER_POLL_INTERVAL)) {
                Ok(result) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "worker writer gone",
                    ))
                }
            }
        }
    }

    fn wait_exit(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            {
                let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
                match guard.as_mut() {
                    None => return true,
                    Some(ch) => match ch.try_wait() {
                        Ok(Some(_)) => {
                            *guard = None;
                            return true;
                        }
                        Ok(None) => {}
                        Err(_) => return true,
                    },
                }
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn join_threads(&mut self) {
        if let Some(handle) = self.reader_thread.take() {
            let _ = handle.join();
        }
        if let Some(handle) = self.writer_thread.take() {
            let _ = handle.join();
        }
    }

    /// Hard termination: kill first so blocked reader/writer threads unblock,
    /// then reap and join. Used after crashes/timeouts, not for graceful
    /// shutdown (see `WorkerProcessSupervisor::shutdown`).
    fn terminate(mut self) {
        {
            let mut guard = self.child.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(mut ch) = guard.take() {
                let _ = ch.kill();
                let _ = ch.wait();
            }
        }
        drop(self.writer_tx.take());
        drop(self.rx.take());
        self.join_threads();
    }
}

enum WorkerWaitAbort {
    Cancelled,
    TimedOut,
}

/// Crash-isolated supervisor managing a `worker_process` child via framed stdin/stdout IPC.
pub struct WorkerProcessSupervisor {
    plugin_id: String,
    launch: WorkerLaunchSpec,
    request_timeout: Duration,
    next_req_id: AtomicU64,
    spawn_count: AtomicU64,
    active_child: Mutex<Option<Arc<Mutex<Option<Child>>>>>,
    state: Mutex<Option<RunningWorker>>,
}

impl WorkerProcessSupervisor {
    pub fn new(plugin_id: impl Into<String>, launch: WorkerLaunchSpec) -> Self {
        Self {
            plugin_id: plugin_id.into(),
            launch,
            request_timeout: DEFAULT_WORKER_REQUEST_TIMEOUT,
            next_req_id: AtomicU64::new(1),
            spawn_count: AtomicU64::new(0),
            active_child: Mutex::new(None),
            state: Mutex::new(None),
        }
    }

    pub fn with_request_timeout(mut self, timeout: Duration) -> Self {
        self.request_timeout = timeout.max(Duration::from_millis(1));
        self
    }

    pub fn plugin_id(&self) -> &str {
        &self.plugin_id
    }

    pub fn restart_count(&self) -> u64 {
        self.spawn_count.load(Ordering::Relaxed).saturating_sub(1)
    }

    fn spawn_worker(&self) -> Result<RunningWorker, AppError> {
        let mut cmd = Command::new(&self.launch.program);
        cmd.args(&self.launch.args)
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        for key in WORKER_ENV_ALLOWLIST {
            if let Ok(value) = std::env::var(key) {
                cmd.env(key, value);
            }
        }
        cmd.envs(&self.launch.env);
        let cwd = self
            .launch
            .cwd
            .clone()
            .or_else(|| {
                self.launch
                    .program
                    .parent()
                    .filter(|parent| !parent.as_os_str().is_empty())
                    .map(|parent| parent.to_path_buf())
            })
            .unwrap_or_else(std::env::temp_dir);
        cmd.current_dir(cwd);
        let mut child = cmd.spawn().map_err(|e| {
            AppError::plugin_crashed(&self.plugin_id, format!("spawn worker failed: {e}"))
        })?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| AppError::plugin_crashed(&self.plugin_id, "missing worker stdin"))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| AppError::plugin_crashed(&self.plugin_id, "missing worker stdout"))?;

        // Bounded reader channel: a flooding worker gets pipe backpressure
        // instead of unbounded host memory growth.
        let (tx, rx) = mpsc::sync_channel(4);
        let reader_thread = std::thread::spawn(move || loop {
            match read_frame(&mut stdout) {
                Ok(frame) => {
                    if tx.send(Ok(frame)).is_err() {
                        break;
                    }
                }
                Err(err) => {
                    let _ = tx.send(Err(err.to_string()));
                    break;
                }
            }
        });

        let (writer_tx, writer_rx) = mpsc::channel::<WriteRequest>();
        let writer_thread = std::thread::spawn(move || {
            while let Ok(request) = writer_rx.recv() {
                let result = write_frame(&mut stdin, request.kind, &request.payload);
                let failed = result.is_err();
                let _ = request.ack.send(result);
                if failed {
                    break;
                }
            }
            // Dropping stdin here signals EOF to the worker.
        });

        let child_arc = Arc::new(Mutex::new(Some(child)));
        *self
            .active_child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(Arc::clone(&child_arc));

        Ok(RunningWorker {
            child: child_arc,
            writer_tx: Some(writer_tx),
            writer_thread: Some(writer_thread),
            rx: Some(rx),
            reader_thread: Some(reader_thread),
        })
    }

    fn terminate_worker_locked(&self, guard: &mut Option<RunningWorker>) {
        *self
            .active_child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        if let Some(dead) = guard.take() {
            dead.terminate();
        }
    }

    fn ensure_running<'a>(
        &self,
        guard: &'a mut Option<RunningWorker>,
    ) -> Result<&'a mut RunningWorker, AppError> {
        let need_spawn = match guard.as_ref() {
            None => true,
            Some(running) => running.is_dead(),
        };
        if need_spawn {
            self.terminate_worker_locked(guard);
            *guard = Some(self.spawn_worker()?);
            self.spawn_count.fetch_add(1, Ordering::Relaxed);
        }
        guard
            .as_mut()
            .ok_or_else(|| AppError::plugin_crashed(&self.plugin_id, "worker unavailable"))
    }

    fn recv_frame_with_timeout(
        &self,
        running: &RunningWorker,
        cancel: &CancelToken,
    ) -> Result<Result<(FrameKind, Vec<u8>), String>, WorkerWaitAbort> {
        let Some(rx) = running.rx.as_ref() else {
            return Ok(Err("worker stdout closed".to_string()));
        };
        let deadline = Instant::now() + self.request_timeout;
        loop {
            if cancel.is_cancelled() {
                return Err(WorkerWaitAbort::Cancelled);
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(WorkerWaitAbort::TimedOut);
            }
            let wait_slice = (deadline - now).min(WORKER_POLL_INTERVAL);
            match rx.recv_timeout(wait_slice) {
                Ok(frame_res) => return Ok(frame_res),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Ok(Err("worker stdout closed".to_string()));
                }
            }
        }
    }

    /// Sends a JSON-RPC request and awaits a JSON-RPC response; isolates worker crashes cleanly.
    pub fn call_json(
        &self,
        method: &str,
        params: serde_json::Value,
        cancel: &CancelToken,
    ) -> Result<serde_json::Value, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("cancelled"));
        }
        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let req = WorkerRequest {
            id: req_id,
            method: method.to_string(),
            params,
        };
        let encoded = serde_json::to_vec(&req)
            .map_err(|e| AppError::internal(format!("serialize worker request: {e}")))?;

        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let running = self.ensure_running(&mut guard)?;

        let write_res =
            running.send_frame(FrameKind::JsonRpc, encoded, self.request_timeout, cancel);
        if let Err(err) = write_res {
            self.terminate_worker_locked(&mut guard);
            return Err(AppError::plugin_crashed(
                &self.plugin_id,
                format!("worker write failed: {err}"),
            ));
        }

        let wait_res = {
            let running_ref = guard
                .as_ref()
                .ok_or_else(|| AppError::plugin_crashed(&self.plugin_id, "worker unavailable"))?;
            self.recv_frame_with_timeout(running_ref, cancel)
        };

        match wait_res {
            Ok(Ok((FrameKind::JsonRpc, payload))) => {
                let resp: WorkerResponse = match serde_json::from_slice(&payload) {
                    Ok(r) => r,
                    Err(e) => {
                        self.terminate_worker_locked(&mut guard);
                        return Err(AppError::plugin_crashed(
                            &self.plugin_id,
                            format!("invalid worker json response: {e}"),
                        ));
                    }
                };
                if resp.id != req_id {
                    self.terminate_worker_locked(&mut guard);
                    return Err(AppError::plugin_crashed(
                        &self.plugin_id,
                        format!("mismatched worker response id {}", resp.id),
                    ));
                }
                if resp.ok {
                    Ok(resp.result.unwrap_or(serde_json::Value::Null))
                } else {
                    Err(resp.error.map(|e| e.sanitized()).unwrap_or_else(|| {
                        AppError::plugin_crashed(&self.plugin_id, "worker returned error")
                    }))
                }
            }
            Ok(Ok((FrameKind::BinaryAsset, _))) => {
                self.terminate_worker_locked(&mut guard);
                Err(AppError::plugin_crashed(
                    &self.plugin_id,
                    "unexpected binary asset frame for json rpc",
                ))
            }
            Ok(Err(err)) => {
                self.terminate_worker_locked(&mut guard);
                Err(AppError::plugin_crashed(
                    &self.plugin_id,
                    format!("worker exited unexpectedly: {err}"),
                ))
            }
            Err(WorkerWaitAbort::Cancelled) => {
                self.terminate_worker_locked(&mut guard);
                Err(AppError::internal("cancelled"))
            }
            Err(WorkerWaitAbort::TimedOut) => {
                self.terminate_worker_locked(&mut guard);
                Err(AppError::plugin_crashed(
                    &self.plugin_id,
                    format!(
                        "worker request timed out after {}ms",
                        self.request_timeout.as_millis()
                    ),
                ))
            }
        }
    }

    /// Sends a JSON-RPC request expecting a zero-Base64 `FrameKind::BinaryAsset` frame in response.
    pub fn call_binary_asset(
        &self,
        method: &str,
        params: serde_json::Value,
        cancel: &CancelToken,
    ) -> Result<AssetPayload, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("cancelled"));
        }
        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let req = WorkerRequest {
            id: req_id,
            method: method.to_string(),
            params,
        };
        let encoded = serde_json::to_vec(&req)
            .map_err(|e| AppError::internal(format!("serialize worker asset request: {e}")))?;

        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let running = self.ensure_running(&mut guard)?;

        let write_res =
            running.send_frame(FrameKind::JsonRpc, encoded, self.request_timeout, cancel);
        if let Err(err) = write_res {
            self.terminate_worker_locked(&mut guard);
            return Err(AppError::plugin_crashed(
                &self.plugin_id,
                format!("worker asset write failed: {err}"),
            ));
        }

        let wait_res = {
            let running_ref = guard
                .as_ref()
                .ok_or_else(|| AppError::plugin_crashed(&self.plugin_id, "worker unavailable"))?;
            self.recv_frame_with_timeout(running_ref, cancel)
        };

        match wait_res {
            Ok(Ok((FrameKind::BinaryAsset, payload))) => {
                let (resp_id, asset) = match decode_binary_asset_frame(&payload) {
                    Ok(decoded) => decoded,
                    Err(e) => {
                        self.terminate_worker_locked(&mut guard);
                        return Err(e);
                    }
                };
                if resp_id != req_id {
                    self.terminate_worker_locked(&mut guard);
                    return Err(AppError::plugin_crashed(
                        &self.plugin_id,
                        format!("mismatched binary asset response id {resp_id}"),
                    ));
                }
                Ok(asset)
            }
            Ok(Ok((FrameKind::JsonRpc, payload))) => {
                let resp: WorkerResponse = match serde_json::from_slice(&payload) {
                    Ok(r) => r,
                    Err(e) => {
                        self.terminate_worker_locked(&mut guard);
                        return Err(AppError::plugin_crashed(
                            &self.plugin_id,
                            format!("invalid worker error response: {e}"),
                        ));
                    }
                };
                if resp.id != req_id {
                    self.terminate_worker_locked(&mut guard);
                    return Err(AppError::plugin_crashed(
                        &self.plugin_id,
                        format!("mismatched worker error response id {}", resp.id),
                    ));
                }
                Err(resp.error.map(|e| e.sanitized()).unwrap_or_else(|| {
                    AppError::plugin_crashed(&self.plugin_id, "worker asset call failed")
                }))
            }
            Ok(Err(err)) => {
                self.terminate_worker_locked(&mut guard);
                Err(AppError::plugin_crashed(
                    &self.plugin_id,
                    format!("worker crashed during asset transfer: {err}"),
                ))
            }
            Err(WorkerWaitAbort::Cancelled) => {
                self.terminate_worker_locked(&mut guard);
                Err(AppError::internal("cancelled"))
            }
            Err(WorkerWaitAbort::TimedOut) => {
                self.terminate_worker_locked(&mut guard);
                Err(AppError::plugin_crashed(
                    &self.plugin_id,
                    format!(
                        "worker asset request timed out after {}ms",
                        self.request_timeout.as_millis()
                    ),
                ))
            }
        }
    }

    /// Best-effort session close for `Drop`: never respawns a dead worker,
    /// never blocks on a busy supervisor, and bounds the whole exchange.
    /// Returns false when the close could not be delivered/confirmed.
    pub fn close_session_best_effort(&self, remote_session_id: u64) -> bool {
        let Ok(mut guard) = self.state.try_lock() else {
            return false;
        };
        let Some(running) = guard.as_ref() else {
            return false;
        };
        if running.is_dead() {
            self.terminate_worker_locked(&mut guard);
            return false;
        }
        let req_id = self.next_req_id.fetch_add(1, Ordering::Relaxed);
        let req = WorkerRequest {
            id: req_id,
            method: "doc.close".to_string(),
            params: json!({ "session_id": remote_session_id }),
        };
        let Ok(encoded) = serde_json::to_vec(&req) else {
            return false;
        };
        let budget = Duration::from_millis(250);
        let cancel = CancelToken::new();
        let sent = guard
            .as_ref()
            .map(|running| running.send_frame(FrameKind::JsonRpc, encoded, budget, &cancel))
            .transpose();
        if !matches!(sent, Ok(Some(()))) {
            self.terminate_worker_locked(&mut guard);
            return false;
        }
        // Consume the response so the next call does not read it as its own.
        let confirmed = guard.as_ref().is_some_and(|running| {
            let Some(rx) = running.rx.as_ref() else {
                return false;
            };
            matches!(
                rx.recv_timeout(budget),
                Ok(Ok((FrameKind::JsonRpc, payload)))
                    if serde_json::from_slice::<WorkerResponse>(&payload)
                        .map(|resp| resp.id == req_id)
                        .unwrap_or(false)
            )
        });
        if !confirmed {
            self.terminate_worker_locked(&mut guard);
        }
        confirmed
    }

    /// Graceful, bounded shutdown: send the shutdown frame first, close
    /// stdin, give the worker a short grace period to exit, then kill.
    /// If a request is in flight, the child is killed to unblock it first.
    pub fn shutdown(&self) {
        // Acquire state, waiting briefly for an in-flight call; if it does
        // not finish, kill the child so the call fails and releases the lock.
        let mut guard = loop {
            match self.state.try_lock() {
                Ok(guard) => break guard,
                Err(std::sync::TryLockError::Poisoned(poisoned)) => break poisoned.into_inner(),
                Err(std::sync::TryLockError::WouldBlock) => {
                    let active_child = self
                        .active_child
                        .lock()
                        .unwrap_or_else(|poisoned| poisoned.into_inner())
                        .clone();
                    if let Some(child_arc) = active_child {
                        let mut ch_guard = child_arc.lock().unwrap_or_else(|p| p.into_inner());
                        if let Some(ch) = ch_guard.as_mut() {
                            let _ = ch.kill();
                        }
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
            }
        };
        *self
            .active_child
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
        if let Some(mut running) = guard.take() {
            drop(guard);
            let req = WorkerRequest {
                id: 0,
                method: "shutdown".to_string(),
                params: serde_json::Value::Null,
            };
            if let Ok(bytes) = serde_json::to_vec(&req) {
                let _ = running.send_frame(
                    FrameKind::JsonRpc,
                    bytes,
                    Duration::from_millis(250),
                    &CancelToken::new(),
                );
            }
            // Closing stdin (writer channel drop) signals EOF, and dropping
            // rx unblocks a reader thread stalled on a full sync_channel.
            drop(running.writer_tx.take());
            if !running.wait_exit(Duration::from_millis(500)) {
                let mut ch_guard = running.child.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(mut ch) = ch_guard.take() {
                    let _ = ch.kill();
                    let _ = ch.wait();
                }
            }
            drop(running.rx.take());
            running.join_threads();
        }
    }
}

impl Drop for WorkerProcessSupervisor {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Microkernel `DocumentProvider` backed by a crash-isolated `worker_process` child.
pub struct WorkerDocumentProvider {
    provider_id: &'static str,
    viewer_kind: &'static str,
    extensions: Vec<String>,
    supervisor: Arc<WorkerProcessSupervisor>,
}

impl WorkerDocumentProvider {
    pub fn new(
        provider_id: &'static str,
        viewer_kind: &'static str,
        extensions: Vec<String>,
        supervisor: Arc<WorkerProcessSupervisor>,
    ) -> Self {
        Self {
            provider_id,
            viewer_kind,
            extensions,
            supervisor,
        }
    }

    pub fn supervisor(&self) -> &Arc<WorkerProcessSupervisor> {
        &self.supervisor
    }
}

impl DocumentProvider for WorkerDocumentProvider {
    fn id(&self) -> &'static str {
        self.provider_id
    }

    fn viewer_kind(&self) -> &'static str {
        self.viewer_kind
    }

    fn match_extension(&self, ext: &str) -> Option<String> {
        let lower = ext.to_ascii_lowercase();
        if self.extensions.iter().any(|e| e == &lower) {
            Some(lower)
        } else {
            None
        }
    }

    fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
        let cancel = CancelToken::new();
        let opened = self.supervisor.call_json(
            "doc.open",
            json!({
                "uri": req.uri.as_str(),
                "display_name": req.display_name,
                "mime_or_ext": req.mime_or_ext,
                "size_bytes": req.handle.size_bytes(),
            }),
            &cancel,
        )?;

        let remote_session_id = opened
            .get("session_id")
            .and_then(|v| v.as_u64())
            .ok_or_else(|| {
                AppError::plugin_crashed(
                    self.supervisor.plugin_id(),
                    "missing session_id in worker doc.open response",
                )
            })?;
        let capabilities = opened
            .get("capabilities")
            .cloned()
            .and_then(|v| serde_json::from_value::<DocumentCapabilities>(v).ok())
            .unwrap_or_default();
        let metadata = opened
            .get("metadata")
            .cloned()
            .and_then(|v| serde_json::from_value::<DocumentMetadata>(v).ok())
            .unwrap_or(DocumentMetadata {
                title: req.display_name.to_string(),
                mime_or_ext: req.mime_or_ext.to_string(),
                size_bytes: req.handle.size_bytes(),
            });

        Ok(Arc::new(WorkerDocumentSession {
            viewer_kind: self.viewer_kind,
            remote_session_id,
            capabilities,
            metadata,
            supervisor: Arc::clone(&self.supervisor),
        }))
    }
}

pub struct WorkerDocumentSession {
    viewer_kind: &'static str,
    remote_session_id: u64,
    capabilities: DocumentCapabilities,
    metadata: DocumentMetadata,
    supervisor: Arc<WorkerProcessSupervisor>,
}

impl AssetProvider for WorkerDocumentSession {
    fn read_asset(
        &self,
        sub_path: &str,
        query: Option<&str>,
        ctx: &InvokeContext<'_>,
    ) -> Result<AssetPayload, AppError> {
        self.supervisor.call_binary_asset(
            "doc.read_asset",
            json!({
                "session_id": self.remote_session_id,
                "sub_path": sub_path,
                "query": query,
                "request_id": ctx.request_id,
            }),
            &ctx.cancel,
        )
    }
}

impl DocumentSession for WorkerDocumentSession {
    fn viewer_kind(&self) -> &'static str {
        self.viewer_kind
    }

    fn capabilities(&self) -> DocumentCapabilities {
        self.capabilities
    }

    fn metadata(&self) -> Result<DocumentMetadata, AppError> {
        Ok(self.metadata.clone())
    }

    fn outline(&self) -> Result<Vec<OutlineNode>, AppError> {
        let val = self.supervisor.call_json(
            "doc.outline",
            json!({ "session_id": self.remote_session_id }),
            &CancelToken::new(),
        )?;
        serde_json::from_value(val).map_err(|e| {
            AppError::plugin_crashed(self.supervisor.plugin_id(), format!("bad outline: {e}"))
        })
    }

    fn extract_text_stream(
        &self,
        sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        if !self.capabilities.text_extract {
            return Err(AppError::unsupported_action(
                self.viewer_kind,
                "extract_text",
            ));
        }
        let val = self.supervisor.call_json(
            "doc.extract_text",
            json!({ "session_id": self.remote_session_id }),
            &CancelToken::new(),
        )?;
        let chunks = val
            .get("chunks")
            .and_then(|c| c.as_array())
            .ok_or_else(|| {
                AppError::plugin_crashed(
                    self.supervisor.plugin_id(),
                    "missing chunks in worker extract_text response",
                )
            })?;
        if chunks.len() > 10_000 {
            return Err(AppError::plugin_crashed(
                self.supervisor.plugin_id(),
                "worker extract_text chunk count exceeds cap",
            ));
        }
        let mut total_bytes: usize = 0;
        for chunk in chunks {
            let text = chunk.get("text").and_then(|t| t.as_str()).ok_or_else(|| {
                AppError::plugin_crashed(
                    self.supervisor.plugin_id(),
                    "bad chunk in worker extract_text response",
                )
            })?;
            total_bytes += text.len();
            if total_bytes > 16 * 1024 * 1024 {
                return Err(AppError::plugin_crashed(
                    self.supervisor.plugin_id(),
                    "worker extract_text total exceeds cap",
                ));
            }
            sink(TextChunk {
                text: text.to_string(),
                byte_offset: chunk
                    .get("byte_offset")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0),
            })?;
        }
        Ok(())
    }

    fn invoke(
        self: Arc<Self>,
        action: &str,
        payload: serde_json::Value,
        ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        self.supervisor.call_json(
            "doc.invoke",
            json!({
                "session_id": self.remote_session_id,
                "action": action,
                "payload": payload,
                "request_id": ctx.request_id,
            }),
            &ctx.cancel,
        )
    }

    fn as_asset_provider(&self) -> Option<&dyn AssetProvider> {
        Some(self)
    }
}

impl Drop for WorkerDocumentSession {
    fn drop(&mut self) {
        // Bounded and non-respawning: dropping a session must never block
        // teardown for the request timeout or relaunch a dead worker.
        let _ = self
            .supervisor
            .close_session_best_effort(self.remote_session_id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn terminate_and_shutdown_do_not_deadlock_when_sync_channel_is_full() {
        let (tx, rx) = mpsc::sync_channel::<Result<(FrameKind, Vec<u8>), String>>(4);
        let reader_thread = std::thread::spawn(move || {
            for i in 0..8 {
                if tx.send(Ok((FrameKind::JsonRpc, vec![i]))).is_err() {
                    break;
                }
            }
        });
        // Let the reader thread fill the bounded channel and block on send #5.
        std::thread::sleep(Duration::from_millis(30));
        let running = RunningWorker {
            child: Arc::new(Mutex::new(None)),
            writer_tx: None,
            writer_thread: None,
            rx: Some(rx),
            reader_thread: Some(reader_thread),
        };
        let (done_tx, done_rx) = mpsc::channel();
        std::thread::spawn(move || {
            running.terminate();
            let _ = done_tx.send(());
        });
        done_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("terminate must drop rx before joining reader_thread");
    }
}
