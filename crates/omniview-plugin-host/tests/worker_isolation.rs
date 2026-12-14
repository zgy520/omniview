use omniview_core::{
    AppError, CancelToken, DocumentCapabilities, DocumentMetadata, DocumentProvider, EngineEvent,
    ErrorCode, EventSink, InvokeContext, OpenRequest, ReadSeek, ResourceHandle, ResourceUri,
};
use omniview_plugin_host::{
    encode_binary_asset_frame, read_frame, write_frame, FrameKind, WorkerDocumentProvider,
    WorkerLaunchSpec, WorkerProcessSupervisor, WorkerRequest, WorkerResponse,
};
use serde_json::json;
use std::io::{self, Cursor};
use std::sync::Arc;
use std::time::{Duration, Instant};

const WORKER_ENV_FLAG: &str = "OMNIVIEW_MOCK_WORKER_MODE";

struct NoopSink;
impl EventSink for NoopSink {
    fn emit(&self, _event: EngineEvent) {}
}

struct MemoryHandle {
    uri: ResourceUri,
    data: Vec<u8>,
}

impl ResourceHandle for MemoryHandle {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.data.len() as u64)
    }
    fn try_local_path(&self) -> Option<&std::path::Path> {
        None
    }
    fn open_reader(&self) -> Result<Box<dyn io::Read + Send>, AppError> {
        Ok(Box::new(Cursor::new(self.data.clone())))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        Ok(Box::new(Cursor::new(self.data.clone())))
    }
}

fn run_mock_worker_loop() {
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let mut next_session = 100u64;

    while let Ok((kind, payload)) = read_frame(&mut stdin) {
        if kind != FrameKind::JsonRpc {
            break;
        }
        let req: WorkerRequest = match serde_json::from_slice(&payload) {
            Ok(r) => r,
            Err(_) => break,
        };

        match req.method.as_str() {
            "shutdown" => break,
            "doc.open" => {
                next_session += 1;
                let resp = WorkerResponse {
                    id: req.id,
                    ok: true,
                    result: Some(json!({
                        "session_id": next_session,
                        "capabilities": DocumentCapabilities::default(),
                        "metadata": DocumentMetadata {
                            title: req.params["display_name"].as_str().unwrap_or("doc").to_string(),
                            mime_or_ext: "ofd".to_string(),
                            size_bytes: req.params["size_bytes"].as_u64(),
                        }
                    })),
                    error: None,
                };
                let bytes = serde_json::to_vec(&resp).expect("serialize open");
                write_frame(&mut stdout, FrameKind::JsonRpc, &bytes).expect("write open");
            }
            "doc.invoke" => {
                let action = req.params["action"].as_str().unwrap_or("");
                if action == "simulate_crash" {
                    // Immediately abort child process without sending a response.
                    std::process::exit(137);
                }
                if action == "simulate_stall" {
                    let sleep_ms = req.params["payload"]["sleep_ms"].as_u64().unwrap_or(5000);
                    std::thread::sleep(Duration::from_millis(sleep_ms));
                }
                if action == "simulate_bad_id" {
                    let resp = WorkerResponse {
                        id: req.id.saturating_add(999),
                        ok: true,
                        result: Some(json!({ "bad": true })),
                        error: None,
                    };
                    let bytes = serde_json::to_vec(&resp).expect("serialize bad id");
                    write_frame(&mut stdout, FrameKind::JsonRpc, &bytes).expect("write bad id");
                    continue;
                }
                if action == "simulate_corrupt_json" {
                    write_frame(&mut stdout, FrameKind::JsonRpc, b"{not valid json")
                        .expect("write corrupt");
                    continue;
                }
                let resp = WorkerResponse {
                    id: req.id,
                    ok: true,
                    result: Some(json!({
                        "echo_action": action,
                        "session_id": req.params["session_id"],
                        "payload": req.params["payload"],
                    })),
                    error: None,
                };
                let bytes = serde_json::to_vec(&resp).expect("serialize invoke");
                write_frame(&mut stdout, FrameKind::JsonRpc, &bytes).expect("write invoke");
            }
            "doc.read_asset" => {
                let raw_png_stub: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
                let frame = encode_binary_asset_frame(req.id, "image/png", &raw_png_stub);
                write_frame(&mut stdout, FrameKind::BinaryAsset, &frame).expect("write asset");
            }
            "doc.outline" => {
                let resp = WorkerResponse {
                    id: req.id,
                    ok: true,
                    result: Some(json!([])),
                    error: None,
                };
                let bytes = serde_json::to_vec(&resp).expect("serialize outline");
                write_frame(&mut stdout, FrameKind::JsonRpc, &bytes).expect("write outline");
            }
            "doc.close" => {
                let resp = WorkerResponse {
                    id: req.id,
                    ok: true,
                    result: Some(json!(true)),
                    error: None,
                };
                let bytes = serde_json::to_vec(&resp).expect("serialize close");
                let _ = write_frame(&mut stdout, FrameKind::JsonRpc, &bytes);
            }
            other => {
                let resp = WorkerResponse {
                    id: req.id,
                    ok: false,
                    result: None,
                    error: Some(AppError::unsupported_action("ofd", other)),
                };
                let bytes = serde_json::to_vec(&resp).expect("serialize err");
                write_frame(&mut stdout, FrameKind::JsonRpc, &bytes).expect("write err");
            }
        }
    }
}

fn main() {
    if std::env::var(WORKER_ENV_FLAG).ok().as_deref() == Some("1") {
        run_mock_worker_loop();
        return;
    }

    let exe = std::env::current_exe().expect("current test exe");
    let spec = WorkerLaunchSpec::new(exe.clone()).with_env(WORKER_ENV_FLAG, "1");
    let supervisor = Arc::new(WorkerProcessSupervisor::new("omniview.worker.ofd", spec));
    let provider = WorkerDocumentProvider::new(
        "worker.ofd",
        "ofd",
        vec!["ofd".to_string()],
        Arc::clone(&supervisor),
    );

    assert_eq!(provider.match_extension("OFD").as_deref(), Some("ofd"));

    let uri = ResourceUri::parse("file:///D:/invoice.ofd").expect("uri");
    let handle: Arc<dyn ResourceHandle> = Arc::new(MemoryHandle {
        uri: uri.clone(),
        data: b"PK\x03\x04mock-ofd".to_vec(),
    });
    let open_req = OpenRequest {
        uri: &uri,
        display_name: "invoice.ofd",
        mime_or_ext: "ofd",
        handle,
    };

    let session = provider.open(&open_req).expect("open via worker_process");
    assert_eq!(session.viewer_kind(), "ofd");
    assert_eq!(
        session.metadata().expect("meta").title,
        "invoice.ofd".to_string()
    );

    let sink: Arc<dyn EventSink> = Arc::new(NoopSink);
    let ctx = InvokeContext {
        doc_id: 1,
        doc_uri: &uri,
        request_id: 42,
        cancel: CancelToken::new(),
        sink: Arc::clone(&sink),
    };

    // 1. Track B invoke over JSON-RPC frame
    let invoke_res = Arc::clone(&session)
        .invoke("page.info", json!({ "page": 1 }), &ctx)
        .expect("worker invoke");
    assert_eq!(invoke_res["echo_action"], json!("page.info"));
    assert_eq!(invoke_res["payload"]["page"], json!(1));

    // 2. Zero-Base64 binary asset over FrameKind::BinaryAsset
    let asset = session
        .as_asset_provider()
        .expect("worker supports assets")
        .read_asset("page/1", Some("dpi=144"), &ctx)
        .expect("worker binary asset");
    assert_eq!(asset.mime, "image/png");
    assert_eq!(
        asset.bytes.as_ref(),
        &[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]
    );

    // 3. Simulate fatal worker crash; host must isolate it cleanly and return recoverable error.
    let crash_err = Arc::clone(&session)
        .invoke("simulate_crash", json!({}), &ctx)
        .expect_err("simulated crash must return AppError");
    assert!(crash_err.recoverable);
    assert_eq!(crash_err.params["plugin_id"], json!("omniview.worker.ofd"));
    assert_eq!(crash_err.params["reason"], json!("plugin_worker_crashed"));

    // 4. Subsequent request transparently respawns a fresh isolated worker process.
    let recovered = Arc::clone(&session)
        .invoke("ping_after_crash", json!({ "ok": true }), &ctx)
        .expect("worker must auto-restart after crash");
    assert_eq!(recovered["echo_action"], json!("ping_after_crash"));
    assert_eq!(supervisor.restart_count(), 1);

    drop(session);
    supervisor.shutdown();

    // 5. Timeout & CancelToken & Protocol Mismatch hardening tests
    let spec_hardened = WorkerLaunchSpec::new(exe.clone()).with_env(WORKER_ENV_FLAG, "1");
    let timed_sup = Arc::new(
        WorkerProcessSupervisor::new("omniview.worker.ofd", spec_hardened)
            .with_request_timeout(Duration::from_millis(120)),
    );
    let timed_provider = WorkerDocumentProvider::new(
        "worker.ofd",
        "ofd",
        vec!["ofd".to_string()],
        Arc::clone(&timed_sup),
    );
    let h_req = OpenRequest {
        uri: &uri,
        display_name: "hardened.ofd",
        mime_or_ext: "ofd",
        handle: Arc::new(MemoryHandle {
            uri: uri.clone(),
            data: b"PK\x03\x04mock-ofd".to_vec(),
        }),
    };
    let s2 = timed_provider.open(&h_req).expect("open hardened");

    // 5a) Request timeout kills stalled worker and respawns cleanly on next call
    let timeout_start = Instant::now();
    let timeout_err = Arc::clone(&s2)
        .invoke("simulate_stall", json!({ "sleep_ms": 2000 }), &ctx)
        .expect_err("stalled worker must time out");
    assert_eq!(timeout_err.code, ErrorCode::InternalError);
    assert_eq!(timeout_err.params["reason"], json!("plugin_worker_crashed"));
    assert!(timeout_start.elapsed() < Duration::from_secs(1));

    let after_timeout = Arc::clone(&s2)
        .invoke("ping_after_timeout", json!({}), &ctx)
        .expect("fresh worker respawns after timeout");
    assert_eq!(after_timeout["echo_action"], json!("ping_after_timeout"));
    assert_eq!(timed_sup.restart_count(), 1);

    // 5b) CancelToken aborts an in-flight worker call promptly and kills the worker before respawn.
    // Spawning and opening the worker can take hundreds of milliseconds on Windows, so the cancel
    // timer starts only after the document is open, right before the stalled call; otherwise the
    // token is already cancelled when the call begins and the early-return path runs instead.
    const CANCEL_AFTER: Duration = Duration::from_millis(150);
    let slow_cancel = CancelToken::new();
    let cancel_ctx = InvokeContext {
        doc_id: 2,
        doc_uri: &uri,
        request_id: 43,
        cancel: slow_cancel.clone(),
        sink: Arc::clone(&sink),
    };
    let cancel_sup = Arc::new(
        WorkerProcessSupervisor::new(
            "omniview.worker.ofd",
            WorkerLaunchSpec::new(exe.clone()).with_env(WORKER_ENV_FLAG, "1"),
        )
        .with_request_timeout(Duration::from_secs(10)),
    );
    let cancel_provider = WorkerDocumentProvider::new(
        "worker.ofd",
        "ofd",
        vec!["ofd".to_string()],
        Arc::clone(&cancel_sup),
    );
    let s_cancel = cancel_provider
        .open(&OpenRequest {
            uri: &uri,
            display_name: "cancel.ofd",
            mime_or_ext: "ofd",
            handle: Arc::new(MemoryHandle {
                uri: uri.clone(),
                data: b"PK\x03\x04mock-ofd".to_vec(),
            }),
        })
        .expect("open cancel doc");
    assert_eq!(cancel_sup.restart_count(), 0);
    let cancel_start = Instant::now();
    let trigger_cancel = slow_cancel.clone();
    std::thread::spawn(move || {
        std::thread::sleep(CANCEL_AFTER);
        trigger_cancel.cancel();
    });
    let cancelled_err = Arc::clone(&s_cancel)
        .invoke("simulate_stall", json!({ "sleep_ms": 3000 }), &cancel_ctx)
        .expect_err("cancelled call must abort promptly");
    let cancel_elapsed = cancel_start.elapsed();
    assert_eq!(cancelled_err.code, ErrorCode::InternalError);
    assert_eq!(cancelled_err.params["detail"], json!("cancelled"));
    assert!(
        cancel_elapsed >= CANCEL_AFTER,
        "the call must have been in flight when cancelled, returned after {cancel_elapsed:?}"
    );
    assert!(cancel_elapsed < Duration::from_secs(1));
    let after_cancel = Arc::clone(&s_cancel)
        .invoke("ping_after_cancel", json!({}), &ctx)
        .expect("fresh worker respawns cleanly after cancel");
    assert_eq!(after_cancel["echo_action"], json!("ping_after_cancel"));
    assert_eq!(cancel_sup.restart_count(), 1);

    // A call whose token is already cancelled returns at once and leaves the live worker alone.
    let pre_cancelled = CancelToken::new();
    pre_cancelled.cancel();
    let pre_ctx = InvokeContext {
        doc_id: 2,
        doc_uri: &uri,
        request_id: 44,
        cancel: pre_cancelled,
        sink: Arc::clone(&sink),
    };
    let pre_start = Instant::now();
    let pre_err = Arc::clone(&s_cancel)
        .invoke("simulate_stall", json!({ "sleep_ms": 3000 }), &pre_ctx)
        .expect_err("pre-cancelled call must not run");
    assert_eq!(pre_err.params["detail"], json!("cancelled"));
    assert!(pre_start.elapsed() < Duration::from_secs(1));
    assert_eq!(
        Arc::clone(&s_cancel)
            .invoke("ping_after_pre_cancel", json!({}), &ctx)
            .expect("worker still serves after a pre-cancelled call")["echo_action"],
        json!("ping_after_pre_cancel")
    );
    assert_eq!(
        cancel_sup.restart_count(),
        1,
        "a pre-cancelled call must not kill the worker"
    );
    cancel_sup.shutdown();

    // 5c) Protocol mismatches (wrong id & corrupt json) kill worker and cleanly respawn
    let bad_id_err = Arc::clone(&s2)
        .invoke("simulate_bad_id", json!({}), &ctx)
        .expect_err("mismatched response id must kill worker");
    assert_eq!(bad_id_err.code, ErrorCode::InternalError);
    assert_eq!(bad_id_err.params["reason"], json!("plugin_worker_crashed"));
    assert_eq!(
        Arc::clone(&s2)
            .invoke("ping_after_bad_id", json!({}), &ctx)
            .expect("respawn after bad id")["echo_action"],
        json!("ping_after_bad_id")
    );
    assert_eq!(timed_sup.restart_count(), 2);

    let corrupt_err = Arc::clone(&s2)
        .invoke("simulate_corrupt_json", json!({}), &ctx)
        .expect_err("corrupt response must kill worker");
    assert_eq!(corrupt_err.code, ErrorCode::InternalError);
    assert_eq!(corrupt_err.params["reason"], json!("plugin_worker_crashed"));
    assert_eq!(
        Arc::clone(&s2)
            .invoke("ping_after_corrupt", json!({}), &ctx)
            .expect("respawn after corrupt json")["echo_action"],
        json!("ping_after_corrupt")
    );
    assert_eq!(timed_sup.restart_count(), 3);

    drop(s2);
    timed_sup.shutdown();
}
