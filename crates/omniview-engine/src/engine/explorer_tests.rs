use super::*;
use crate::engine::kernel_tests_support::*;
use omniview_core::{
    DirScan, EventSink, FormFactor, PlatformHost, PlatformKind, PluginPolicy, ResourceHandle,
    VfsEntry, VfsProvider,
};
use omniview_vfs::uri_from_local_path;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use uuid::Uuid;

struct ExplorerHost {
    root: PathBuf,
    slow: Option<Arc<SlowDir>>,
}

impl PlatformHost for ExplorerHost {
    fn platform_kind(&self) -> PlatformKind {
        PlatformKind::Linux
    }
    fn form_factor(&self) -> FormFactor {
        FormFactor::Desktop
    }
    fn plugin_policy(&self) -> PluginPolicy {
        PluginPolicy::DynamicDownload
    }
    fn device_id(&self) -> &str {
        "explorer-test-device"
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
        match &self.slow {
            Some(slow) => vec![Box::new(SlowDirProvider(Arc::clone(slow)))],
            None => Vec::new(),
        }
    }
    fn known_locations(&self) -> Vec<omniview_core::KnownLocation> {
        vec![omniview_core::KnownLocation {
            kind: omniview_core::KnownLocationKind::Home,
            uri: uri_from_local_path(&self.root)
                .unwrap()
                .as_str()
                .to_string(),
        }]
    }
}

/// A directory source whose scan blocks until released or cancelled: the
/// controlled slow-disk stand-in for the bulkhead test.
struct SlowDir {
    entered: AtomicBool,
    release: AtomicBool,
}

struct SlowDirProvider(Arc<SlowDir>);

impl VfsProvider for SlowDirProvider {
    fn scheme(&self) -> &'static str {
        "slowdir"
    }
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        Ok(VfsEntry {
            uri: uri.clone(),
            parent_uri: None,
            name: "slow".into(),
            kind: ResourceKind::Directory,
            size_bytes: None,
            modified_at: None,
            attrs: Default::default(),
            is_link: false,
        })
    }
    fn list_dir(&self, _dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
        Ok(Vec::new())
    }
    fn scan_dir(
        &self,
        _dir_uri: &ResourceUri,
        _max_children: usize,
        cancel: &CancelToken,
        _visit: &mut dyn FnMut(DirChild<'_>),
    ) -> Result<DirScan, AppError> {
        self.0.entered.store(true, Ordering::SeqCst);
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline {
            if cancel.is_cancelled() {
                return Err(AppError::internal("directory scan cancelled"));
            }
            if self.0.release.load(Ordering::SeqCst) {
                return Ok(DirScan {
                    truncated: false,
                    skipped: 0,
                    examined: 0,
                });
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        Err(AppError::internal("slow scan deadline"))
    }
    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        Err(AppError::unsupported_scheme(uri.scheme()))
    }
}

fn make_engine(root: &Path, slow: Option<Arc<SlowDir>>) -> OmniViewEngine {
    for sub in ["data", "cache", "plugins", "logs"] {
        fs::create_dir_all(root.join(sub)).unwrap();
    }
    let host = Arc::new(ExplorerHost {
        root: root.to_path_buf(),
        slow,
    });
    let sink: Arc<dyn EventSink> = Arc::new(NullSink);
    OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(Arc::new(MockProvider))
        .build()
}

fn open_args(
    uri: &str,
    view: &str,
    request_id: u64,
    max: Option<usize>,
) -> ExplorerSnapshotOpenArgs {
    ExplorerSnapshotOpenArgs {
        uri: uri.to_string(),
        view_id: view.to_string(),
        generation: 1,
        request_id,
        max_examined: max,
        locale: Some("en".into()),
    }
}

#[test]
fn snapshot_windows_truncation_continue_and_exact_lookup() {
    let root = std::env::temp_dir().join(format!("omniview_exp01_{}", Uuid::new_v4()));
    let dir = root.join("album");
    fs::create_dir_all(dir.join("sub")).unwrap();
    for i in 0..50 {
        fs::write(dir.join(format!("item{i:02}.txt")), b"x").unwrap();
    }
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();

    // Truncated scan: status says so, never a complete/empty claim.
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-a", 9001, Some(10)))
        .unwrap();
    assert_eq!(meta.status, ExplorerSnapshotStatus::Truncated);
    assert!(meta.can_continue);
    assert_eq!(meta.examined, 10);
    assert!(meta.total_known <= 10);

    // Exact lookup reaches beyond the truncated budget.
    let hit = engine
        .explorer_lookup_args(ExplorerLookupArgs {
            uri: dir_uri.as_str().to_string(),
            name: "item49.txt".into(),
        })
        .unwrap();
    assert!(hit.found);
    assert!(engine
        .explorer_lookup_args(ExplorerLookupArgs {
            uri: dir_uri.as_str().to_string(),
            name: "../item49.txt".into(),
        })
        .is_err());

    // Continue with a larger budget completes and windows are bounded,
    // folders first, natural name order.
    let meta = engine
        .explorer_snapshot_continue_args(ExplorerSnapshotContinueArgs {
            snapshot_id: meta.snapshot_id,
            request_id: 9002,
            max_examined: Some(10_000),
        })
        .unwrap();
    assert_eq!(meta.status, ExplorerSnapshotStatus::Complete);
    assert_eq!(meta.total_known, 51);
    let window = engine
        .explorer_snapshot_window_args(ExplorerSnapshotWindowArgs {
            snapshot_id: meta.snapshot_id,
            offset: 0,
            limit: 5,
        })
        .unwrap();
    assert_eq!(window.items.len(), 5);
    assert_eq!(window.items[0].name, "sub");
    assert_eq!(window.items[0].kind, ResourceKind::Directory);
    assert_eq!(window.items[1].name, "item00.txt");
    assert!(window.items[1]
        .uri
        .as_deref()
        .is_some_and(|u| u.starts_with("file://")));
    let tail = engine
        .explorer_snapshot_window_args(ExplorerSnapshotWindowArgs {
            snapshot_id: meta.snapshot_id,
            offset: 50,
            limit: 5000,
        })
        .unwrap();
    assert_eq!(tail.items.len(), 1);

    // Locations come from the host port.
    let locations = engine.explorer_locations().unwrap();
    assert_eq!(locations.locations.len(), 1);

    // Close releases the snapshot; window afterwards is an explicit expiry.
    engine
        .explorer_snapshot_close_args(ExplorerSnapshotCloseArgs {
            snapshot_id: meta.snapshot_id,
        })
        .unwrap();
    assert!(engine
        .explorer_snapshot_window_args(ExplorerSnapshotWindowArgs {
            snapshot_id: meta.snapshot_id,
            offset: 0,
            limit: 1,
        })
        .is_err());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn slow_directory_scan_does_not_block_document_open_and_cancels() {
    let root = std::env::temp_dir().join(format!("omniview_exp01_slow_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let sample = root.join("hello.mock");
    fs::write(&sample, b"mock content").unwrap();
    let slow = Arc::new(SlowDir {
        entered: AtomicBool::new(false),
        release: AtomicBool::new(false),
    });
    let engine = Arc::new(make_engine(&root, Some(Arc::clone(&slow))));

    let scan_engine = Arc::clone(&engine);
    let scan = std::thread::spawn(move || {
        scan_engine.explorer_snapshot_open_args(open_args(
            "slowdir://disk/",
            "view-slow",
            9101,
            None,
        ))
    });
    // Wait until the scan is actually blocked inside the provider.
    let deadline = Instant::now() + Duration::from_secs(10);
    while !slow.entered.load(Ordering::SeqCst) {
        assert!(Instant::now() < deadline, "scan never entered provider");
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(engine.explorer_io.counts().0, 1);

    // Document open proceeds while the directory scan is hung.
    let uri = uri_from_local_path(&sample).unwrap();
    let opened = engine.doc_open(uri.as_str()).expect("open while scan hung");
    assert_eq!(opened.viewer_kind, "mock");

    // Cancellation releases the bulkhead slot.
    engine.request_cancel(9101);
    let result = scan.join().unwrap();
    assert!(result.is_err(), "cancelled scan must fail, got {result:?}");
    assert_eq!(engine.explorer_io.counts(), (0, 0));
    let _ = fs::remove_dir_all(&root);
}
