use super::*;
use omniview_core::{
    AssetPayload, AssetProvider, FormFactor, PlatformKind, PluginPolicy, TextChunk, VfsProvider,
};
use omniview_vfs::uri_from_local_path;
use std::fs;
use std::path::PathBuf;
use std::time::Duration;
use uuid::Uuid;

#[path = "history_tests.rs"]
mod history_tests;

struct MockHost {
    root: PathBuf,
}

impl PlatformHost for MockHost {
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
        "kernel-test-device"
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

pub(crate) struct NullSink;
impl EventSink for NullSink {
    fn emit(&self, _event: EngineEvent) {}
}

struct CaptureSink {
    events: Mutex<Vec<EngineEvent>>,
}

impl EventSink for CaptureSink {
    fn emit(&self, event: EngineEvent) {
        self.events.lock().unwrap().push(event);
    }
}

struct MockSession {
    title: String,
    handle: Arc<dyn ResourceHandle>,
    adopted: Mutex<Option<omniview_core::ResourceObservation>>,
}

impl AssetProvider for MockSession {
    fn read_asset(
        &self,
        sub_path: &str,
        _query: Option<&str>,
        _ctx: &InvokeContext<'_>,
    ) -> Result<AssetPayload, AppError> {
        Ok(AssetPayload::from_vec(
            format!("asset:{sub_path}").into_bytes(),
            "text/plain",
        ))
    }
}

impl DocumentSession for MockSession {
    fn viewer_kind(&self) -> &'static str {
        "mock"
    }
    fn capabilities(&self) -> DocumentCapabilities {
        DocumentCapabilities {
            read: true,
            ..Default::default()
        }
    }
    fn metadata(&self) -> Result<DocumentMetadata, AppError> {
        Ok(DocumentMetadata {
            title: self.title.clone(),
            mime_or_ext: "mock".into(),
            size_bytes: None,
        })
    }
    fn outline(&self) -> Result<Vec<omniview_core::OutlineNode>, AppError> {
        Ok(Vec::new())
    }
    fn extract_text_stream(
        &self,
        _sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        Ok(())
    }
    fn take_adopted_observation(&self) -> Option<omniview_core::ResourceObservation> {
        self.adopted.lock().unwrap().take()
    }
    fn invoke(
        self: Arc<Self>,
        action: &str,
        payload: serde_json::Value,
        ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        match action {
            "mock.adopt_current" | "mock.adopt_then_fail" => {
                let obs = self.handle.observe_status(&CancelToken::new())?;
                *self.adopted.lock().unwrap() = Some(obs);
                if action == "mock.adopt_then_fail" {
                    Err(AppError::internal("post_adoption_failure"))
                } else {
                    Ok(serde_json::Value::Null)
                }
            }
            "mock.echo" => Ok(serde_json::json!({
                "title": self.title,
                "doc_id": ctx.doc_id,
                "echo": payload,
            })),
            "mock.async_wait" => {
                let cancel = ctx.cancel.clone();
                let sink = Arc::clone(&ctx.sink);
                let doc_id = ctx.doc_id;
                let req_id = ctx.request_id;
                std::thread::spawn(move || {
                    for _ in 0..40 {
                        if cancel.is_cancelled() {
                            sink.emit(EngineEvent::viewer_event(
                                doc_id,
                                "mock",
                                "cancelled",
                                Some(req_id),
                                serde_json::json!({}),
                            ));
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                });
                Ok(serde_json::Value::Null)
            }
            "mock.wait_for_cancel" => {
                // Runs until cancelled; bounded so a failing test cannot leak the thread forever.
                let cancel = ctx.cancel.clone();
                let sink = Arc::clone(&ctx.sink);
                let doc_id = ctx.doc_id;
                let req_id = ctx.request_id;
                std::thread::spawn(move || {
                    let deadline = std::time::Instant::now() + Duration::from_secs(30);
                    while std::time::Instant::now() < deadline {
                        if cancel.is_cancelled() {
                            sink.emit(EngineEvent::viewer_event(
                                doc_id,
                                "mock",
                                "cancelled",
                                Some(req_id),
                                serde_json::json!({}),
                            ));
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    sink.emit(EngineEvent::viewer_event(
                        doc_id,
                        "mock",
                        "timed_out",
                        Some(req_id),
                        serde_json::json!({}),
                    ));
                });
                Ok(serde_json::Value::Null)
            }
            _ => Err(AppError::unsupported_action("mock", action)),
        }
    }
    fn as_asset_provider(&self) -> Option<&dyn AssetProvider> {
        Some(self)
    }
}

pub(crate) struct MockProvider;

impl DocumentProvider for MockProvider {
    fn id(&self) -> &'static str {
        "omniview.viewer.mock"
    }
    fn viewer_kind(&self) -> &'static str {
        "mock"
    }
    fn match_extension(&self, ext: &str) -> Option<String> {
        (ext == "mock").then(|| "mock".into())
    }
    fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
        Ok(Arc::new(MockSession {
            title: req.display_name.to_string(),
            handle: Arc::clone(&req.handle),
            adopted: Mutex::new(None),
        }))
    }
    fn invoke_provider(
        &self,
        action: &str,
        payload: serde_json::Value,
        _ctx: &ProviderInvokeContext,
    ) -> Result<serde_json::Value, AppError> {
        if action == "mock.ping" {
            Ok(serde_json::json!({ "pong": payload }))
        } else {
            Err(AppError::unsupported_action("mock", action))
        }
    }
}

#[test]
fn pure_microkernel_runs_with_mock_provider_and_auto_cleans_tasks() {
    let root = std::env::temp_dir().join(format!("omniview_kernel_pure_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let sample = root.join("hello.mock");
    fs::write(&sample, b"mock content").unwrap();
    let uri = uri_from_local_path(&sample).unwrap();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = OmniViewEngine::builder(host, Arc::clone(&sink) as Arc<dyn EventSink>)
        .unwrap()
        .register_provider(Arc::new(MockProvider))
        .build();

    let opened = engine.doc_open(uri.as_str()).expect("open mock doc");
    assert_eq!(opened.viewer_kind, "mock");
    assert_eq!(engine.active_cancellable_task_count(), 0);

    // Sync doc_invoke registers and immediately RAII-cleans request_id on return (0 leak)
    let echoed = engine
        .doc_invoke(opened.doc_id, "mock.echo", serde_json::json!({"k": 1}), 501)
        .expect("echo");
    assert_eq!(echoed["title"], "hello.mock");
    assert_eq!(echoed["echo"]["k"], 1);
    assert_eq!(
        engine.active_cancellable_task_count(),
        0,
        "sync task must be automatically cleaned up from TaskCancelRegistry"
    );

    // Provider-level invoke
    let pong = engine
        .provider_invoke("mock", "mock.ping", serde_json::json!("ok"), 502)
        .expect("provider ping");
    assert_eq!(pong["pong"], "ok");
    assert_eq!(engine.active_cancellable_task_count(), 0);

    // Unified asset routing
    let asset = engine
        .read_asset_uri(
            &format!("/mock/{}/hello/world", opened.doc_id),
            Some("req=503"),
        )
        .expect("route matched")
        .expect("asset ok");
    assert_eq!(&*asset.bytes, b"asset:hello/world");
    assert_eq!(asset.mime, "text/plain");
    assert_eq!(engine.active_cancellable_task_count(), 0);

    // Async background task stays registered while running, cancels cleanly, and auto-cleans
    engine
        .doc_invoke(
            opened.doc_id,
            "mock.async_wait",
            serde_json::Value::Null,
            504,
        )
        .expect("spawn async");
    assert_eq!(engine.active_cancellable_task_count(), 1);
    engine.request_cancel(504);
    assert_eq!(engine.active_cancellable_task_count(), 0);

    let mut saw_cancel = false;
    // Bounded by a deadline: the background thread is slower on a busy machine.
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while std::time::Instant::now() < deadline {
        if sink.events.lock().unwrap().iter().any(|e| {
            matches!(
                e,
                EngineEvent::ViewerEvent {
                    viewer_kind,
                    topic,
                    request_id: Some(504),
                    ..
                } if viewer_kind == "mock" && topic == "cancelled"
            )
        }) {
            saw_cancel = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        saw_cancel,
        "async task must observe cancel token and emit ViewerEvent"
    );

    engine.doc_close(opened.doc_id).unwrap();
    let _ = fs::remove_dir_all(&root);
}

struct CaptureDomainSub {
    events: Mutex<Vec<DomainEvent>>,
}

impl DomainEventSubscriber for CaptureDomainSub {
    fn on_event(&self, event: &DomainEvent) {
        self.events.lock().unwrap().push(event.clone());
    }
}

#[test]
fn domain_event_bus_emits_lifecycle_and_bookmark_events() {
    let root = std::env::temp_dir().join(format!("omniview_domain_bus_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let sample = root.join("bus.mock");
    fs::write(&sample, b"domain bus payload").unwrap();
    let uri = uri_from_local_path(&sample).unwrap();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let sub = Arc::new(CaptureDomainSub {
        events: Mutex::new(Vec::new()),
    });

    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .subscribe_domain_events(Arc::clone(&sub) as Arc<dyn DomainEventSubscriber>)
        .register_provider(Arc::new(MockProvider))
        .build();

    let opened = engine.doc_open(uri.as_str()).unwrap();
    engine
        .doc_upsert_bookmark(
            opened.doc_id,
            None,
            "Pin".into(),
            AnchorCoordinate::Custom {
                format: "mock".into(),
                payload: serde_json::json!({ "pos": 1 }),
            },
        )
        .unwrap();
    engine.doc_close(opened.doc_id).unwrap();

    let events = sub.events.lock().unwrap();
    assert!(events.iter().any(
        |e| matches!(e, DomainEvent::DocumentOpened { viewer_kind, .. } if viewer_kind == "mock")
    ));
    assert!(events
        .iter()
        .any(|e| matches!(e, DomainEvent::BookmarkMutated { action, .. } if action == "upsert")));
    assert!(events
        .iter()
        .any(|e| matches!(e, DomainEvent::DocumentClosed { .. })));
    // Release the subscriber's lock before the engine goes away. Dropping the engine joins the
    // worker pool, and the background hash task started by `doc_open` may still be publishing
    // `DocumentHashComputed` to this very subscriber: holding the guard across that join
    // deadlocks (the worker waits for the lock, this thread waits for the worker).
    drop(events);

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[derive(Default)]
pub(crate) struct InMemoryStorage {
    prefs: Mutex<HashMap<String, (String, serde_json::Value)>>,
    bookmarks: Mutex<Vec<omniview_core::BookmarkRecord>>,
    files: Mutex<Vec<RecentFileSummary>>,
    pub(crate) refuse_relocation: std::sync::atomic::AtomicBool,
}

impl InMemoryStorage {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn seed_recent(&self, _device_id: &str, uri: &ResourceUri, display_name: &str) {
        self.files.lock().unwrap().push(RecentFileSummary {
            file_id: format!("mem-{}", display_name),
            display_name: display_name.to_string(),
            local_uri: uri.as_str().to_string(),
            mime_or_ext: "txt".to_string(),
            file_size: Some(1),
            last_opened_at: 1,
        });
    }

    pub(crate) fn recent_uris(&self) -> Vec<String> {
        self.files
            .lock()
            .unwrap()
            .iter()
            .map(|f| f.local_uri.clone())
            .collect()
    }
}

impl StoragePort for InMemoryStorage {
    fn upsert_opened_file(
        &self,
        _device_id: &str,
        allow_binding: bool,
        uri: &ResourceUri,
        _fast_fingerprint: &str,
        full_blake3_hex: Option<&str>,
        _prefix_hash: &dyn Fn(u64) -> Option<String>,
        file_size: Option<u64>,
        mime_or_ext: &str,
        display_name: &str,
        _hlc_ts: &str,
    ) -> Result<omniview_core::OpenedFileRecord, AppError> {
        let file_id = "mem-file-1".to_string();
        if allow_binding {
            self.files.lock().unwrap().push(RecentFileSummary {
                file_id: file_id.clone(),
                display_name: display_name.to_string(),
                local_uri: uri.as_str().to_string(),
                mime_or_ext: mime_or_ext.to_string(),
                file_size,
                last_opened_at: 1,
            });
        }
        Ok(omniview_core::OpenedFileRecord {
            file_id,
            canonical_key: full_blake3_hex.map(|hex| format!("blake3:{hex}")),
            last_anchor: None,
            zoom_scale: 1.0,
            view_state: None,
            replaced: None,
        })
    }

    fn update_full_hash(
        &self,
        file_id: &str,
        blake3_hex: &str,
        _hlc_ts: &str,
    ) -> Result<(String, String), AppError> {
        Ok((file_id.to_string(), format!("blake3:{blake3_hex}")))
    }

    fn reconcile_opened_file_hash(
        &self,
        _device_id: &str,
        _owns_binding: bool,
        _uri: &ResourceUri,
        file_id: &str,
        _fast_fingerprint: &str,
        _file_size: Option<u64>,
        _mime_or_ext: &str,
        _display_name: &str,
        blake3_hex: &str,
        _appended_after: Option<u64>,
        _hlc_ts: &str,
    ) -> Result<(String, String), AppError> {
        Ok((file_id.to_string(), format!("blake3:{blake3_hex}")))
    }

    fn begin_reading_epoch(&self, _device_id: &str) -> Result<u64, AppError> {
        Ok(1)
    }

    fn save_reading_state(
        &self,
        file_id: &str,
        _device_id: &str,
        _order: omniview_core::ReadingOrder,
        _anchor: Option<&AnchorCoordinate>,
        _zoom_scale: f64,
        _view_state: Option<&serde_json::Value>,
        _hlc_ts: &str,
    ) -> Result<Option<String>, AppError> {
        Ok(Some(file_id.to_owned()))
    }

    fn get_reading_state(
        &self,
        _file_id: &str,
        _device_id: &str,
    ) -> Result<Option<(AnchorCoordinate, f64)>, AppError> {
        Ok(None)
    }

    fn get_reading_view_state(
        &self,
        _file_id: &str,
        _device_id: &str,
    ) -> Result<Option<serde_json::Value>, AppError> {
        Ok(None)
    }

    fn list_recent_files(
        &self,
        _device_id: &str,
        limit: usize,
    ) -> Result<Vec<RecentFileSummary>, AppError> {
        Ok(self
            .files
            .lock()
            .unwrap()
            .iter()
            .take(limit)
            .cloned()
            .collect())
    }

    fn remove_recent_file(&self, _device_id: &str, uri: &str) -> Result<(), AppError> {
        self.files.lock().unwrap().retain(|f| f.local_uri != uri);
        Ok(())
    }

    fn clear_recent_files(&self, _device_id: &str) -> Result<(), AppError> {
        self.files.lock().unwrap().clear();
        Ok(())
    }

    fn apply_history_change(
        &self,
        _: &str,
        _: omniview_core::HistoryChange,
        _: &str,
    ) -> Result<(), AppError> {
        Err(AppError::internal("unsupported_test_operation"))
    }

    fn save_workspace(&self, _: &str, _: &serde_json::Value, _: &str) -> Result<bool, AppError> {
        Err(AppError::internal("unsupported_test_operation"))
    }

    fn apply_bookmark_intent(
        &self,
        _: &str,
        _: &str,
        _: &omniview_core::BookmarkIntent,
        _: &str,
    ) -> Result<omniview_core::BookmarkOutcome, AppError> {
        Err(AppError::internal("unsupported_test_operation"))
    }

    fn list_bookmarks(
        &self,
        file_id: &str,
    ) -> Result<Vec<omniview_core::BookmarkRecord>, AppError> {
        Ok(self
            .bookmarks
            .lock()
            .unwrap()
            .iter()
            .filter(|b| b.file_id == file_id)
            .cloned()
            .collect())
    }

    fn upsert_bookmark(
        &self,
        file_id: &str,
        device_id: &str,
        bookmark_id: Option<&str>,
        title: &str,
        anchor: &AnchorCoordinate,
        hlc_ts: &str,
    ) -> Result<omniview_core::BookmarkRecord, AppError> {
        let rec = omniview_core::BookmarkRecord {
            id: bookmark_id.unwrap_or("mem-bm-1").to_string(),
            file_id: file_id.to_string(),
            device_id: device_id.to_string(),
            title: title.to_string(),
            anchor: anchor.clone(),
            hlc_ts: hlc_ts.to_string(),
            created_at: 1,
            needs_review: false,
        };
        self.bookmarks.lock().unwrap().push(rec.clone());
        Ok(rec)
    }

    fn soft_delete_bookmark(
        &self,
        _file_id: &str,
        _bookmark_id: &str,
        _hlc_ts: &str,
    ) -> Result<bool, AppError> {
        Ok(true)
    }

    fn soft_delete_all_bookmarks(&self, _file_id: &str, _hlc_ts: &str) -> Result<usize, AppError> {
        Ok(0)
    }

    fn set_preference(
        &self,
        key: &str,
        scope: PreferenceScope,
        _device_id: &str,
        value: &serde_json::Value,
        _hlc_ts: &str,
    ) -> Result<(), AppError> {
        self.prefs
            .lock()
            .unwrap()
            .insert(key.to_string(), (scope.as_str().to_string(), value.clone()));
        Ok(())
    }

    fn get_preference(
        &self,
        key: &str,
        _device_id: &str,
    ) -> Result<Option<(String, serde_json::Value)>, AppError> {
        Ok(self.prefs.lock().unwrap().get(key).cloned())
    }

    fn relocate_device_bindings(
        &self,
        _device_id: &str,
        from_uri: &ResourceUri,
        to_uri: &ResourceUri,
        is_dir: bool,
        _hlc_ts: &str,
    ) -> Result<usize, AppError> {
        if self
            .refuse_relocation
            .load(std::sync::atomic::Ordering::SeqCst)
        {
            return Err(AppError::internal("database is locked"));
        }
        let mut files = self.files.lock().unwrap();
        let mut count = 0usize;
        if !is_dir {
            for f in files.iter_mut() {
                if f.local_uri == from_uri.as_str() {
                    f.local_uri = to_uri.as_str().to_string();
                    f.display_name = omniview_core::error::display_name_for_uri(to_uri.as_str());
                    count += 1;
                }
            }
        } else {
            let from_prefix = if from_uri.as_str().ends_with('/') {
                from_uri.as_str().to_string()
            } else {
                format!("{}/", from_uri.as_str())
            };
            let to_prefix = if to_uri.as_str().ends_with('/') {
                to_uri.as_str().to_string()
            } else {
                format!("{}/", to_uri.as_str())
            };
            for f in files.iter_mut() {
                if let Some(rest) = f.local_uri.strip_prefix(&from_prefix) {
                    f.local_uri = format!("{to_prefix}{rest}");
                    count += 1;
                }
            }
        }
        Ok(count)
    }
}

#[test]
fn microkernel_runs_with_in_memory_storage_port_without_sqlite() {
    let root = std::env::temp_dir().join(format!("omniview_mem_storage_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let sample = root.join("inmem.mock");
    fs::write(&sample, b"hexagonal storage test").unwrap();
    let uri = uri_from_local_path(&sample).unwrap();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let mem_storage = Arc::new(InMemoryStorage::default());

    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .with_storage(mem_storage)
        .register_provider(Arc::new(MockProvider))
        .build();

    engine
        .prefs_set("locale", serde_json::json!("ja"))
        .expect("set pref in memory");
    assert_eq!(
        engine.prefs_get("locale").expect("get pref"),
        Some(serde_json::json!("ja"))
    );

    let opened = engine
        .doc_open(uri.as_str())
        .expect("open with mem storage");
    assert_eq!(opened.file_id, "mem-file-1");
    assert_eq!(engine.doc_list_recent(5).expect("recent").len(), 1);
    engine.doc_close(opened.doc_id).unwrap();

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn engine_trim_memory_notifies_open_sessions_and_registered_providers() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TrimSession {
        session_trims: Arc<AtomicUsize>,
    }
    impl DocumentSession for TrimSession {
        fn viewer_kind(&self) -> &'static str {
            "trim"
        }
        fn capabilities(&self) -> DocumentCapabilities {
            DocumentCapabilities {
                read: true,
                ..Default::default()
            }
        }
        fn metadata(&self) -> Result<DocumentMetadata, AppError> {
            Ok(DocumentMetadata {
                title: "trim.mock".into(),
                mime_or_ext: "mock".into(),
                size_bytes: None,
            })
        }
        fn outline(&self) -> Result<Vec<omniview_core::OutlineNode>, AppError> {
            Ok(Vec::new())
        }
        fn extract_text_stream(
            &self,
            _sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
        ) -> Result<(), AppError> {
            Ok(())
        }
        fn trim_memory(&self) {
            self.session_trims.fetch_add(1, Ordering::SeqCst);
        }
    }

    struct TrimProvider {
        provider_trims: Arc<AtomicUsize>,
        session_trims: Arc<AtomicUsize>,
    }
    impl DocumentProvider for TrimProvider {
        fn id(&self) -> &'static str {
            "omniview.viewer.trim"
        }
        fn viewer_kind(&self) -> &'static str {
            "trim"
        }
        fn match_extension(&self, ext: &str) -> Option<String> {
            (ext == "trim").then(|| "trim".into())
        }
        fn open(&self, _req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
            Ok(Arc::new(TrimSession {
                session_trims: Arc::clone(&self.session_trims),
            }))
        }
        fn trim_memory(&self) {
            self.provider_trims.fetch_add(1, Ordering::SeqCst);
        }
    }

    let root = std::env::temp_dir().join(format!("omniview_trim_mem_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let sample = root.join("doc.trim");
    fs::write(&sample, b"trim").unwrap();
    let uri = uri_from_local_path(&sample).unwrap();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let provider_trims = Arc::new(AtomicUsize::new(0));
    let session_trims = Arc::new(AtomicUsize::new(0));

    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(Arc::new(TrimProvider {
            provider_trims: Arc::clone(&provider_trims),
            session_trims: Arc::clone(&session_trims),
        }))
        .build();

    let opened = engine.doc_open(uri.as_str()).expect("open trim doc");
    engine.trim_memory();
    assert_eq!(session_trims.load(Ordering::SeqCst), 1);
    assert_eq!(provider_trims.load(Ordering::SeqCst), 1);

    engine.doc_close(opened.doc_id).unwrap();
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn recent_remove_clear_and_opt_out_work() {
    let root = std::env::temp_dir().join(format!("omniview_recent_eng_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let f1 = root.join("one.mock");
    let f2 = root.join("two.mock");
    let f3 = root.join("three.mock");
    fs::write(&f1, b"1").unwrap();
    fs::write(&f2, b"2").unwrap();
    fs::write(&f3, b"3").unwrap();
    let u1 = uri_from_local_path(&f1).unwrap();
    let u2 = uri_from_local_path(&f2).unwrap();
    let u3 = uri_from_local_path(&f3).unwrap();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(Arc::new(MockProvider))
        .build();

    let d1 = engine.doc_open(u1.as_str()).unwrap();
    let d2 = engine.doc_open(u2.as_str()).unwrap();
    assert_eq!(engine.doc_list_recent(10).unwrap().len(), 2);

    engine.doc_remove_recent(u1.as_str()).unwrap();
    let after_rm = engine.doc_list_recent(10).unwrap();
    assert_eq!(after_rm.len(), 1);
    assert_eq!(after_rm[0].local_uri, u2.as_str());

    engine.doc_clear_recent().unwrap();
    assert!(engine.doc_list_recent(10).unwrap().is_empty());

    let state = engine.history_get().unwrap();
    engine
        .history_apply(ipc::HistoryApplyArgs {
            expected_recent_epoch: state.recent_epoch,
            expected_restore_epoch: state.restore_epoch,
            change: omniview_core::HistoryChange::SetRecording { enabled: false },
        })
        .unwrap();
    let d3 = engine.doc_open(u3.as_str()).unwrap();
    assert!(engine.doc_list_recent(10).unwrap().is_empty());

    engine.doc_close(d1.doc_id).unwrap();
    engine.doc_close(d2.doc_id).unwrap();
    engine.doc_close(d3.doc_id).unwrap();
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn doc_close_last_session_trims_providers_while_non_empty_close_does_not() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingTrimProvider {
        provider_trims: Arc<AtomicUsize>,
    }

    impl DocumentProvider for CountingTrimProvider {
        fn id(&self) -> &'static str {
            "omniview.viewer.counting-trim"
        }
        fn viewer_kind(&self) -> &'static str {
            "mock"
        }
        fn match_extension(&self, ext: &str) -> Option<String> {
            (ext == "mock").then(|| "mock".into())
        }
        fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
            Ok(Arc::new(MockSession {
                title: req.display_name.to_string(),
                handle: Arc::clone(&req.handle),
                adopted: Mutex::new(None),
            }))
        }
        fn trim_memory(&self) {
            self.provider_trims.fetch_add(1, Ordering::SeqCst);
        }
    }

    let root = std::env::temp_dir().join(format!("omniview_close_trim_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let f1 = root.join("one.mock");
    let f2 = root.join("two.mock");
    fs::write(&f1, b"1").unwrap();
    fs::write(&f2, b"2").unwrap();
    let u1 = uri_from_local_path(&f1).unwrap();
    let u2 = uri_from_local_path(&f2).unwrap();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let provider_trims = Arc::new(AtomicUsize::new(0));
    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(Arc::new(CountingTrimProvider {
            provider_trims: Arc::clone(&provider_trims),
        }))
        .build();

    let d1 = engine.doc_open(u1.as_str()).unwrap();
    let d2 = engine.doc_open(u2.as_str()).unwrap();
    assert_eq!(provider_trims.load(Ordering::SeqCst), 0);

    // Closing one of two sessions must leave shared provider pools intact.
    engine.doc_close(d1.doc_id).unwrap();
    assert_eq!(provider_trims.load(Ordering::SeqCst), 0);

    // Closing the final open session must reclaim shared provider pools immediately.
    engine.doc_close(d2.doc_id).unwrap();
    assert_eq!(provider_trims.load(Ordering::SeqCst), 1);

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

/// Mock engine over a temp root holding one `.mock` file per name; returns the opened doc IDs.
fn open_mock_docs(
    label: &str,
    names: &[&str],
) -> (OmniViewEngine, Arc<CaptureSink>, Vec<u64>, PathBuf) {
    let root = std::env::temp_dir().join(format!("omniview_{label}_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = OmniViewEngine::builder(host, Arc::clone(&sink) as Arc<dyn EventSink>)
        .unwrap()
        .register_provider(Arc::new(MockProvider))
        .build();
    let doc_ids = names
        .iter()
        .map(|name| {
            let path = root.join(format!("{name}.mock"));
            fs::write(&path, name.as_bytes()).unwrap();
            let uri = uri_from_local_path(&path).unwrap();
            engine.doc_open(uri.as_str()).unwrap().doc_id
        })
        .collect();
    (engine, sink, doc_ids, root)
}

fn saw_viewer_topic(sink: &CaptureSink, doc: u64, request: u64, wanted: &str) -> bool {
    sink.events.lock().unwrap().iter().any(|e| {
        matches!(
            e,
            EngineEvent::ViewerEvent { doc_id, request_id: Some(r), topic, .. }
                if *doc_id == doc && *r == request && topic == wanted
        )
    })
}

fn wait_for_viewer_topic(sink: &CaptureSink, doc: u64, request: u64, wanted: &str) -> bool {
    // Bounded by a deadline: background threads are slower on a busy machine.
    let deadline = std::time::Instant::now() + Duration::from_secs(30);
    while std::time::Instant::now() < deadline {
        if saw_viewer_topic(sink, doc, request, wanted) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    false
}

#[test]
fn doc_close_cancels_tasks_still_running_for_that_document_only() {
    let (engine, sink, docs, root) = open_mock_docs("close_cancels", &["a", "b"]);
    let (a, b) = (docs[0], docs[1]);

    engine
        .doc_invoke(a, "mock.wait_for_cancel", serde_json::Value::Null, 701)
        .unwrap();
    engine
        .doc_invoke(a, "mock.wait_for_cancel", serde_json::Value::Null, 0)
        .unwrap();
    engine
        .doc_invoke(b, "mock.wait_for_cancel", serde_json::Value::Null, 702)
        .unwrap();
    assert_eq!(engine.active_cancellable_task_count(), 2);
    assert_eq!(TaskCancelRegistry::doc_task_count(&engine.tasks, a), 2);

    engine.doc_close(a).unwrap();
    assert_eq!(
        engine.active_cancellable_task_count(),
        1,
        "only the open document's request stays registered"
    );
    assert!(
        wait_for_viewer_topic(&sink, a, 701, "cancelled"),
        "a request-scoped task of the closed document is cancelled"
    );
    assert!(
        wait_for_viewer_topic(&sink, a, 0, "cancelled"),
        "a task started without a request id is cancelled too"
    );
    assert!(
        !saw_viewer_topic(&sink, b, 702, "cancelled"),
        "another document's task keeps running"
    );

    engine.request_cancel(702);
    assert!(wait_for_viewer_topic(&sink, b, 702, "cancelled"));
    engine.doc_close(b).unwrap();
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn call_admitted_before_doc_close_is_cancelled_and_later_calls_are_rejected() {
    let (engine, _sink, docs, root) = open_mock_docs("close_race", &["race"]);
    let doc = docs[0];

    // A call looked up just before the close (its invoke has not started yet).
    let call = engine.begin_doc_call(doc, 0, None).unwrap();
    assert!(!call.cancel.is_cancelled());
    engine.doc_close(doc).unwrap();
    assert!(call.cancel.is_cancelled());
    assert!(
        engine.begin_doc_call(doc, 0, None).is_err(),
        "a call arriving after the close is rejected"
    );
    drop(call);
    assert_eq!(TaskCancelRegistry::doc_task_count(&engine.tasks, doc), 0);

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn finished_calls_and_asset_reads_leave_no_document_bookkeeping() {
    let (engine, _sink, docs, root) = open_mock_docs("close_bookkeeping", &["doc"]);
    let doc = docs[0];

    engine
        .doc_invoke(doc, "mock.echo", serde_json::json!({}), 0)
        .unwrap();
    engine
        .doc_invoke(doc, "mock.echo", serde_json::json!({}), 801)
        .unwrap();
    engine.read_doc_asset(doc, "x", None, 0).unwrap();
    engine
        .read_asset_uri(&format!("/mock/{doc}/y"), Some("req=802"))
        .expect("route matched")
        .unwrap();
    engine
        .read_asset_uri(&format!("/pdf/{doc}/page/0"), Some("req=803"))
        .expect("route matched")
        .expect_err("a document of another viewer kind is rejected");
    assert_eq!(TaskCancelRegistry::doc_task_count(&engine.tasks, doc), 0);
    assert_eq!(engine.active_cancellable_task_count(), 0);

    engine.doc_close(doc).unwrap();
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn dropping_the_engine_cancels_tasks_of_open_documents() {
    let (engine, sink, docs, root) = open_mock_docs("drop_cancels", &["open"]);
    let doc = docs[0];

    engine
        .doc_invoke(doc, "mock.wait_for_cancel", serde_json::Value::Null, 0)
        .unwrap();
    drop(engine);
    assert!(wait_for_viewer_topic(&sink, doc, 0, "cancelled"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn doc_set_active_trims_cold_sessions_beyond_warm_budget_and_preserves_provider_pools() {
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct LevelTrackingSession {
        title: String,
        trims: Arc<Mutex<Vec<(String, MemoryPressure)>>>,
    }

    impl DocumentSession for LevelTrackingSession {
        fn viewer_kind(&self) -> &'static str {
            "mock"
        }
        fn capabilities(&self) -> DocumentCapabilities {
            DocumentCapabilities {
                read: true,
                ..Default::default()
            }
        }
        fn metadata(&self) -> Result<DocumentMetadata, AppError> {
            Ok(DocumentMetadata {
                title: self.title.clone(),
                mime_or_ext: "mock".into(),
                size_bytes: Some(1),
            })
        }
        fn outline(&self) -> Result<Vec<omniview_core::OutlineNode>, AppError> {
            Ok(vec![])
        }
        fn extract_text_stream(
            &self,
            _sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
        ) -> Result<(), AppError> {
            Ok(())
        }
        fn trim_memory_level(&self, level: MemoryPressure) {
            self.trims.lock().unwrap().push((self.title.clone(), level));
        }
    }

    struct LevelTrackingProvider {
        session_trims: Arc<Mutex<Vec<(String, MemoryPressure)>>>,
        provider_critical_trims: Arc<AtomicUsize>,
    }

    impl DocumentProvider for LevelTrackingProvider {
        fn id(&self) -> &'static str {
            "omniview.viewer.level-track"
        }
        fn viewer_kind(&self) -> &'static str {
            "mock"
        }
        fn match_extension(&self, ext: &str) -> Option<String> {
            (ext == "mock").then(|| "mock".into())
        }
        fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
            Ok(Arc::new(LevelTrackingSession {
                title: req.display_name.to_string(),
                trims: Arc::clone(&self.session_trims),
            }))
        }
        fn trim_memory(&self) {
            self.provider_critical_trims.fetch_add(1, Ordering::SeqCst);
        }
    }

    let root = std::env::temp_dir().join(format!("omniview_warm_budget_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let files: Vec<_> = ["a.mock", "b.mock", "c.mock"]
        .iter()
        .map(|name| {
            let p = root.join(name);
            fs::write(&p, b"x").unwrap();
            uri_from_local_path(&p).unwrap()
        })
        .collect();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let session_trims = Arc::new(Mutex::new(Vec::new()));
    let provider_critical_trims = Arc::new(AtomicUsize::new(0));
    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(Arc::new(LevelTrackingProvider {
            session_trims: Arc::clone(&session_trims),
            provider_critical_trims: Arc::clone(&provider_critical_trims),
        }))
        .build();

    let da = engine.doc_open(files[0].as_str()).unwrap();
    let db = engine.doc_open(files[1].as_str()).unwrap();
    let dc = engine.doc_open(files[2].as_str()).unwrap();

    // Opening A, B, C leaves MRU [C, B, A]. Activating A shifts MRU to [A, C, B] -> trims B.
    engine.doc_set_active(Some(da.doc_id));
    assert_eq!(
        *session_trims.lock().unwrap(),
        vec![("b.mock".to_string(), MemoryPressure::BackgroundDoc)]
    );

    // Activating B shifts MRU to [B, A, C] -> trims only C while A and B stay hot.
    session_trims.lock().unwrap().clear();
    engine.doc_set_active(Some(db.doc_id));
    assert_eq!(engine.active_doc_id(), Some(db.doc_id));
    assert_eq!(provider_critical_trims.load(Ordering::SeqCst), 0);

    let recorded = session_trims.lock().unwrap().clone();
    assert_eq!(
        recorded,
        vec![("c.mock".to_string(), MemoryPressure::BackgroundDoc)],
        "only cold session c.mock should receive BackgroundDoc trim: {recorded:?}"
    );

    // Moderate trims non-active sessions (A and C) while keeping active B and global provider pools.
    session_trims.lock().unwrap().clear();
    engine.trim_memory_level(MemoryPressure::Moderate);
    let mod_trims = session_trims.lock().unwrap().clone();
    assert_eq!(provider_critical_trims.load(Ordering::SeqCst), 0);
    assert!(!mod_trims.iter().any(|(name, _)| name == "b.mock"));
    assert_eq!(mod_trims.len(), 2);

    // Critical trims all sessions and global provider pools.
    engine.trim_memory_level(MemoryPressure::Critical);
    assert_eq!(provider_critical_trims.load(Ordering::SeqCst), 1);

    let _ = engine.doc_close(dc.doc_id);
    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn doc_set_active_preserves_background_hash_and_indexing_while_purging_prefetch() {
    use std::sync::Barrier;

    struct BgSession {
        title: String,
    }

    impl DocumentSession for BgSession {
        fn viewer_kind(&self) -> &'static str {
            "mock"
        }
        fn capabilities(&self) -> DocumentCapabilities {
            DocumentCapabilities {
                read: true,
                ..Default::default()
            }
        }
        fn metadata(&self) -> Result<DocumentMetadata, AppError> {
            Ok(DocumentMetadata {
                title: self.title.clone(),
                mime_or_ext: "mock".into(),
                size_bytes: Some(12),
            })
        }
        fn outline(&self) -> Result<Vec<omniview_core::OutlineNode>, AppError> {
            Ok(vec![])
        }
        fn extract_text_stream(
            &self,
            _sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
        ) -> Result<(), AppError> {
            Ok(())
        }
    }

    struct BgProvider;
    impl DocumentProvider for BgProvider {
        fn id(&self) -> &'static str {
            "omniview.viewer.bg-test"
        }
        fn viewer_kind(&self) -> &'static str {
            "mock"
        }
        fn match_extension(&self, ext: &str) -> Option<String> {
            (ext == "mock").then(|| "mock".into())
        }
        fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
            Ok(Arc::new(BgSession {
                title: req.display_name.to_string(),
            }))
        }
    }

    let root = std::env::temp_dir().join(format!("omniview_bg_preserve_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let p_a = root.join("a.mock");
    let p_b = root.join("b.mock");
    fs::write(&p_a, b"alpha-content").unwrap();
    fs::write(&p_b, b"beta-content").unwrap();
    let uri_a = uri_from_local_path(&p_a).unwrap();
    let uri_b = uri_from_local_path(&p_b).unwrap();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = OmniViewEngine::builder(host, Arc::clone(&sink) as Arc<dyn EventSink>)
        .unwrap()
        .register_provider(Arc::new(BgProvider))
        .build();

    // Hold every scheduler worker briefly so doc_open's Background BLAKE3 job stays queued
    // until after we switch active tabs.
    let worker_count = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 4))
        .unwrap_or(2);
    let gate = Arc::new(Barrier::new(worker_count + 1));
    let entered = Arc::new(Barrier::new(worker_count + 1));
    for _ in 0..worker_count {
        let g = Arc::clone(&gate);
        let e = Arc::clone(&entered);
        engine
            .scheduler
            .submit(WorkPriority::FirstPaint, move || {
                e.wait();
                g.wait();
            })
            .expect("submit blocker");
    }
    entered.wait();

    let da = engine.doc_open(uri_a.as_str()).unwrap();
    let db = engine.doc_open(uri_b.as_str()).unwrap();

    let prefetch_ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let bg_ran = Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let flag = Arc::clone(&prefetch_ran);
        engine
            .scheduler
            .submit_for_doc(Some(da.doc_id), WorkPriority::Prefetch, None, move || {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
            })
            .expect("submit prefetch");
    }
    {
        let flag = Arc::clone(&bg_ran);
        engine
            .scheduler
            .submit_for_doc(Some(da.doc_id), WorkPriority::Background, None, move || {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
            })
            .expect("submit background");
    }

    // Activate A then switch away to B while A's Background hash & indexing are still queued.
    engine.doc_set_active(Some(da.doc_id));
    engine.doc_set_active(Some(db.doc_id));

    // Release workers and wait for queued background work to drain.
    gate.wait();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let hashed_a = sink.events.lock().unwrap().iter().any(
            |ev| matches!(ev, EngineEvent::HashComputed { doc_id, .. } if *doc_id == da.doc_id),
        );
        if hashed_a && bg_ran.load(std::sync::atomic::Ordering::SeqCst) {
            break;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "Background hash/job for switched-away doc_id={} never ran",
            da.doc_id
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }

    assert!(
        !prefetch_ran.load(std::sync::atomic::Ordering::SeqCst),
        "speculative Prefetch job for switched-away doc should have been purged"
    );

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn session_demand_protects_all_visible_docs_under_moderate_pressure_and_cancels_hidden_prefetch() {
    struct TrimSession {
        name: String,
        trims: Arc<Mutex<Vec<(String, MemoryPressure)>>>,
    }
    impl DocumentSession for TrimSession {
        fn viewer_kind(&self) -> &'static str {
            "mock"
        }
        fn metadata(&self) -> Result<DocumentMetadata, AppError> {
            Ok(DocumentMetadata {
                title: self.name.clone(),
                mime_or_ext: "mock".to_string(),
                size_bytes: Some(1),
            })
        }
        fn capabilities(&self) -> DocumentCapabilities {
            DocumentCapabilities {
                read: true,
                ..Default::default()
            }
        }
        fn outline(&self) -> Result<Vec<omniview_core::OutlineNode>, AppError> {
            Ok(vec![])
        }
        fn extract_text_stream(
            &self,
            _sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
        ) -> Result<(), AppError> {
            Ok(())
        }
        fn trim_memory_level(&self, level: MemoryPressure) {
            self.trims.lock().unwrap().push((self.name.clone(), level));
        }
    }
    struct TrimProvider {
        trims: Arc<Mutex<Vec<(String, MemoryPressure)>>>,
    }
    impl DocumentProvider for TrimProvider {
        fn id(&self) -> &'static str {
            "mock.trim"
        }
        fn viewer_kind(&self) -> &'static str {
            "mock"
        }
        fn match_extension(&self, ext: &str) -> Option<String> {
            (ext == "mock").then(|| "mock".into())
        }
        fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
            Ok(Arc::new(TrimSession {
                name: req.display_name.to_string(),
                trims: Arc::clone(&self.trims),
            }))
        }
    }

    let root = std::env::temp_dir().join(format!("omniview_session_demand_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let files: Vec<_> = ["a.mock", "b.mock", "c.mock"]
        .iter()
        .map(|name| {
            let p = root.join(name);
            fs::write(&p, b"x").unwrap();
            uri_from_local_path(&p).unwrap()
        })
        .collect();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let trims = Arc::new(Mutex::new(Vec::new()));
    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(Arc::new(TrimProvider {
            trims: Arc::clone(&trims),
        }))
        .build();

    let da = engine.doc_open(files[0].as_str()).unwrap();
    let db = engine.doc_open(files[1].as_str()).unwrap();
    let _dc = engine.doc_open(files[2].as_str()).unwrap();

    // Two visible docs (A focused, B visible in second pane), C hidden.
    engine.apply_session_demand(SessionDemand {
        focused_doc_id: Some(da.doc_id),
        visible_doc_ids: vec![da.doc_id, db.doc_id],
        preview_doc_ids: None,
    });
    assert_eq!(engine.active_doc_id(), Some(da.doc_id));
    assert_eq!(engine.visible_doc_ids(), vec![da.doc_id, db.doc_id]);

    // Moderate pressure must trim only hidden C, protecting BOTH visible A and B.
    trims.lock().unwrap().clear();
    engine.trim_memory_level(MemoryPressure::Moderate);
    let trimmed = trims.lock().unwrap().clone();
    assert_eq!(
        trimmed,
        vec![("c.mock".to_string(), MemoryPressure::Moderate)]
    );

    // Removing B from visible_doc_ids cancels B's queued Prefetch, while A stays protected.
    let worker_count = std::thread::available_parallelism()
        .map(|n| n.get().clamp(2, 4))
        .unwrap_or(2);
    let gate = Arc::new((Mutex::new(false), std::sync::Condvar::new()));
    let entered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    for _ in 0..worker_count {
        let g = Arc::clone(&gate);
        let e = Arc::clone(&entered);
        let _ = engine.scheduler.submit(WorkPriority::FirstPaint, move || {
            e.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let (lock, cv) = &*g;
            let mut open = lock.lock().unwrap();
            while !*open {
                open = cv.wait(open).unwrap();
            }
        });
    }
    let ready_deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while entered.load(std::sync::atomic::Ordering::SeqCst) < worker_count {
        assert!(std::time::Instant::now() < ready_deadline);
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let a_prefetch = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let b_prefetch = Arc::new(std::sync::atomic::AtomicBool::new(false));
    {
        let flag = Arc::clone(&a_prefetch);
        engine
            .scheduler
            .submit_for_doc(Some(da.doc_id), WorkPriority::Prefetch, None, move || {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
            })
            .unwrap();
    }
    {
        let flag = Arc::clone(&b_prefetch);
        engine
            .scheduler
            .submit_for_doc(Some(db.doc_id), WorkPriority::Prefetch, None, move || {
                flag.store(true, std::sync::atomic::Ordering::SeqCst);
            })
            .unwrap();
    }

    // A focus change alone must not purge either pane's queued work.
    let queued = engine.scheduler.queued_len();
    engine.apply_session_demand(SessionDemand {
        focused_doc_id: Some(db.doc_id),
        visible_doc_ids: vec![da.doc_id, da.doc_id, u64::MAX],
        preview_doc_ids: None,
    });
    assert_eq!(engine.visible_doc_ids(), vec![db.doc_id, da.doc_id]);
    assert_eq!(engine.scheduler.queued_len(), queued);
    trims.lock().unwrap().clear();
    engine.trim_memory_level(MemoryPressure::Moderate);
    assert_eq!(
        *trims.lock().unwrap(),
        vec![("c.mock".to_string(), MemoryPressure::Moderate)]
    );
    engine.apply_session_demand(SessionDemand {
        focused_doc_id: Some(da.doc_id),
        visible_doc_ids: vec![da.doc_id],
        preview_doc_ids: None,
    });
    assert_eq!(engine.scheduler.queued_len(), queued - 1);
    {
        let (lock, cv) = &*gate;
        *lock.lock().unwrap() = true;
        cv.notify_all();
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while !a_prefetch.load(std::sync::atomic::Ordering::SeqCst) {
        assert!(
            std::time::Instant::now() < deadline,
            "visible doc A prefetch never ran"
        );
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(!b_prefetch.load(std::sync::atomic::Ordering::SeqCst));

    // Closing A clears it from visible_doc_ids.
    engine.doc_close(da.doc_id).unwrap();
    engine.apply_session_demand(SessionDemand {
        focused_doc_id: Some(da.doc_id),
        visible_doc_ids: vec![da.doc_id, db.doc_id],
        preview_doc_ids: None,
    });
    assert_eq!(engine.active_doc_id(), None);
    assert_eq!(engine.visible_doc_ids(), vec![db.doc_id]);
    assert!(!engine.visible_doc_ids().contains(&da.doc_id));

    // EXP-08 preview demand tier: a visible preview is shielded from
    // Moderate trims, leaving preview demand trims it, and formal
    // demand/MRU is never disturbed by the preview.
    let preview = engine
        .doc_open_args(crate::engine::DocOpenArgs {
            uri: files[0].as_str().to_string(),
            history: crate::engine::ipc::OpenHistory {
                recent_epoch: 1,
                restore_epoch: None,
                preview: Some(true),
            },
        })
        .unwrap();
    engine.apply_session_demand(SessionDemand {
        focused_doc_id: Some(db.doc_id),
        visible_doc_ids: vec![db.doc_id],
        preview_doc_ids: Some(vec![preview.doc_id]),
    });
    assert_eq!(engine.preview_doc_ids(), vec![preview.doc_id]);
    assert_eq!(engine.visible_doc_ids(), vec![db.doc_id]);
    // Formal-only demand report keeps preview demand (None semantics).
    engine.apply_session_demand(SessionDemand {
        focused_doc_id: Some(db.doc_id),
        visible_doc_ids: vec![db.doc_id],
        preview_doc_ids: None,
    });
    assert_eq!(engine.preview_doc_ids(), vec![preview.doc_id]);
    trims.lock().unwrap().clear();
    engine.trim_memory_level(MemoryPressure::Moderate);
    assert!(
        !trims
            .lock()
            .unwrap()
            .contains(&("a.mock".to_string(), MemoryPressure::Moderate)),
        "visible preview must be shielded from Moderate trim"
    );
    trims.lock().unwrap().clear();
    engine.apply_session_demand(SessionDemand {
        focused_doc_id: Some(db.doc_id),
        visible_doc_ids: vec![db.doc_id],
        preview_doc_ids: Some(vec![]),
    });
    assert!(engine.preview_doc_ids().is_empty());
    assert!(
        trims
            .lock()
            .unwrap()
            .contains(&("a.mock".to_string(), MemoryPressure::BackgroundDoc)),
        "preview leaving demand must be trimmed"
    );
    engine.doc_close(preview.doc_id).unwrap();

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn ephemeral_memory_resource_is_isolated_from_history_and_released_on_close() {
    let root = std::env::temp_dir().join(format!("omniview_ephemeral_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(Arc::new(MockProvider))
        .build();

    let payload = b"hello ephemeral memory".to_vec();
    let resp = engine
        .doc_open_ephemeral("clipboard.mock", payload.clone(), false)
        .expect("open ephemeral mock");
    assert!(resp.uri.starts_with("memory://ephemeral/"));
    assert!(resp.file_id.starts_with("mem-"));
    assert_eq!(engine.memory_entry_count(), 1);
    assert_eq!(engine.memory_total_bytes(), payload.len());
    assert!(engine.doc_list_recent(20).unwrap().is_empty());

    // Saving reading state on an ephemeral doc is a safe no-op (zero SQLite rows).
    engine
        .doc_save_reading_state(
            resp.doc_id,
            omniview_core::ReadingOrder {
                write_epoch: 1,
                action_seq: 1,
            },
            None,
            1.0,
            None,
        )
        .expect("ephemeral reading state save is no-op");

    // Resource status reports immutable snapshot without timestamps.
    let status = engine
        .doc_get_resource_status(resp.doc_id, 1)
        .expect("ephemeral resource status");
    assert!(status.capabilities.immutable_snapshot);
    assert!(status.modified_at.is_none());
    assert!(status.created_at.is_none());

    // Closing releases memory immediately.
    engine.doc_close(resp.doc_id).expect("close ephemeral");
    assert_eq!(engine.memory_entry_count(), 0);
    assert_eq!(engine.memory_total_bytes(), 0);

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn resource_status_observes_original_file_through_modify_delete_recreate() {
    let root = std::env::temp_dir().join(format!("omniview_status_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    // Gzip-magic original: the engine baseline observes this original file
    // handle, not any decompressed snapshot a viewer may hold.
    let sample = root.join("history.mock");
    let mut original = vec![0x1f, 0x8b, 0x08];
    original.resize(2048, b'a');
    fs::write(&sample, &original).unwrap();
    let uri = uri_from_local_path(&sample).unwrap();

    let host = Arc::new(MockHost { root: root.clone() });
    let sink = Arc::new(CaptureSink {
        events: Mutex::new(Vec::new()),
    });
    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(Arc::new(MockProvider))
        .build();
    let opened = engine.doc_open(uri.as_str()).expect("open mock doc");

    let status = engine
        .doc_get_resource_status(opened.doc_id, 101)
        .expect("unchanged status");
    assert_eq!(
        status.availability,
        omniview_core::ResourceAvailability::Available
    );
    assert_eq!(status.size_bytes, Some(2048));

    // Modify the original (growth): reported Modified, baseline unchanged on
    // a second query.
    let mut grown = original.clone();
    grown.resize(4096, b'b');
    fs::write(&sample, &grown).unwrap();
    for request_id in [102, 103] {
        let status = engine
            .doc_get_resource_status(opened.doc_id, request_id)
            .expect("modified status");
        assert_eq!(status.change, omniview_core::ResourceChange::Modified);
        assert_eq!(status.size_bytes, Some(4096));
    }

    // In-place adoption (Tail/Markdown) advances baseline+generation once:
    // the same grown file is no longer reported modified against V1.
    engine
        .doc_invoke(
            opened.doc_id,
            "mock.adopt_current",
            serde_json::Value::Null,
            150,
        )
        .expect("adopt grown version");
    let status = engine
        .doc_get_resource_status(opened.doc_id, 151)
        .expect("adopted status");
    assert_eq!(status.content_generation, 2);
    assert_ne!(status.change, omniview_core::ResourceChange::Modified);
    // A plain invoke without adoption does not advance again.
    engine
        .doc_invoke(opened.doc_id, "mock.echo", serde_json::Value::Null, 152)
        .expect("echo");
    let status = engine
        .doc_get_resource_status(opened.doc_id, 153)
        .expect("still generation 2");
    assert_eq!(status.content_generation, 2);
    // Adoption committed before a post-adoption error still advances.
    grown.resize(8192, b'c');
    fs::write(&sample, &grown).unwrap();
    assert!(engine
        .doc_invoke(
            opened.doc_id,
            "mock.adopt_then_fail",
            serde_json::Value::Null,
            154
        )
        .is_err());
    let status = engine
        .doc_get_resource_status(opened.doc_id, 155)
        .expect("adopted despite post error");
    assert_eq!(status.content_generation, 3);
    assert_ne!(status.change, omniview_core::ResourceChange::Modified);

    // Delete: Missing availability, indeterminate change, no stale size.
    fs::remove_file(&sample).unwrap();
    let status = engine
        .doc_get_resource_status(opened.doc_id, 104)
        .expect("missing status");
    assert_eq!(
        status.availability,
        omniview_core::ResourceAvailability::Missing
    );
    assert_eq!(status.change, omniview_core::ResourceChange::Indeterminate);
    assert_eq!(status.size_bytes, None);

    // Recreate different content at the same path: never NoChangeObserved.
    fs::write(&sample, vec![b'z'; 512]).unwrap();
    let status = engine
        .doc_get_resource_status(opened.doc_id, 105)
        .expect("recreated status");
    assert_eq!(
        status.availability,
        omniview_core::ResourceAvailability::Available
    );
    assert_ne!(
        status.change,
        omniview_core::ResourceChange::NoChangeObserved
    );

    // IPC boundary errors: invalid request id and unknown doc are structured.
    let err = engine
        .doc_get_resource_status(opened.doc_id, 0)
        .unwrap_err();
    assert_eq!(err.params["reason"], "invalid_request_id");
    let err = engine.doc_get_resource_status(999_999, 106).unwrap_err();
    assert_eq!(err.params["reason"], "unknown_doc_id");

    // Delivery fence: an observation older than the last delivered sequence
    // is rejected instead of overwriting newer state.
    {
        let mut sessions = engine.sessions.lock().unwrap();
        sessions
            .get_mut(&opened.doc_id)
            .unwrap()
            .baseline
            .last_obs_seq = u64::MAX;
    }
    let err = engine
        .doc_get_resource_status(opened.doc_id, 107)
        .unwrap_err();
    assert_eq!(err.params["reason"], "stale_observation");

    engine.doc_close(opened.doc_id).expect("close");
    // Closed document rejects status queries.
    let err = engine
        .doc_get_resource_status(opened.doc_id, 108)
        .unwrap_err();
    assert_eq!(err.params["reason"], "unknown_doc_id");

    drop(engine);
    let _ = fs::remove_dir_all(&root);
}
