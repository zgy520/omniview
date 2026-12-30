use super::*;
use crate::engine::kernel_tests_support::*;
use omniview_core::{
    DirChild, DirScan, EventSink, FormFactor, PlatformHost, PlatformKind, PluginPolicy,
    ResourceHandle, ResourceKind, VfsEntry, VfsProvider,
};
use omniview_vfs::uri_from_local_path;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use uuid::Uuid;

struct ExplorerHost {
    root: PathBuf,
    slow: Option<Arc<SlowDir>>,
    big: Option<usize>,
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
        let mut providers: Vec<Box<dyn VfsProvider>> = Vec::new();
        if let Some(slow) = &self.slow {
            providers.push(Box::new(SlowDirProvider(Arc::clone(slow))));
        }
        if let Some(count) = self.big {
            providers.push(Box::new(BigDirProvider(count)));
        }
        providers
    }
    fn is_remote_location(&self, uri: &ResourceUri) -> bool {
        uri.scheme() == "slowdir"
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
    fn volumes(&self) -> Vec<omniview_core::VolumeInfo> {
        vec![omniview_core::VolumeInfo {
            uri: uri_from_local_path(&self.root.join("data")).unwrap().into(),
            label: Some("Storage".into()),
            total_bytes: Some(4096),
            free_bytes: Some(1024),
        }]
    }
}

/// A directory source whose scan blocks until released or cancelled: the
/// controlled slow-disk stand-in for the bulkhead test.
#[derive(Default)]
struct SlowDir {
    entered: AtomicBool,
    release: AtomicBool,
    /// Scans that have reached the provider.
    scans: AtomicUsize,
    /// Also hold `stat`, like a share that no longer answers at all.
    hang_stat: AtomicBool,
    stats: AtomicUsize,
}

struct SlowDirProvider(Arc<SlowDir>);

impl VfsProvider for SlowDirProvider {
    fn scheme(&self) -> &'static str {
        "slowdir"
    }
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        self.0.stats.fetch_add(1, Ordering::SeqCst);
        while self.0.hang_stat.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(5));
        }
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
        self.0.scans.fetch_add(1, Ordering::SeqCst);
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
        big: None,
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
        folders_only: None,
        sort_key: None,
        sort_desc: None,
        filter_query: None,
        filter_kind: None,
        show_hidden: None,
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
            sort_key: None,
            sort_desc: None,
            apply_sort: None,
            filter_query: None,
            filter_kind: None,
            show_hidden: None,
        })
        .unwrap();
    assert_eq!(window.items.len(), 5);
    assert_eq!(window.items[0].name, "sub");
    assert_eq!(window.items[0].kind, ResourceKind::Directory);
    assert_eq!(window.items[1].name, "item00.txt");
    // URIs are lazy (EXP-03): windows carry none, resolve gives one.
    assert!(window.items.iter().all(|item| item.uri.is_none()));
    let resolved = engine
        .explorer_snapshot_resolve_args(ExplorerSnapshotResolveArgs {
            snapshot_id: meta.snapshot_id,
            name: "item00.txt".into(),
        })
        .unwrap();
    assert!(resolved
        .item
        .and_then(|item| item.uri)
        .is_some_and(|u| u.starts_with("file://")));
    let tail = engine
        .explorer_snapshot_window_args(ExplorerSnapshotWindowArgs {
            snapshot_id: meta.snapshot_id,
            offset: 50,
            limit: 5000,
            sort_key: None,
            sort_desc: None,
            apply_sort: None,
            filter_query: None,
            filter_kind: None,
            show_hidden: None,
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
            sort_key: None,
            sort_desc: None,
            apply_sort: None,
            filter_query: None,
            filter_kind: None,
            show_hidden: None,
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
        ..Default::default()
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
    let cancelled_at = Instant::now();
    let result = scan.join().unwrap();
    assert!(result.is_err(), "cancelled scan must fail, got {result:?}");
    // The scan never visited a child, so only the token itself can stop it.
    assert!(cancelled_at.elapsed() < Duration::from_secs(5));
    assert_eq!(engine.explorer_io.counts(), (0, 0));
    let _ = fs::remove_dir_all(&root);
}

/// EXP-65: opens `count` folders of the hung source, one view each.
fn open_slow(
    engine: &Arc<OmniViewEngine>,
    first_request: u64,
    count: u64,
) -> Vec<std::thread::JoinHandle<Result<ExplorerSnapshotMeta, AppError>>> {
    (0..count)
        .map(|n| {
            let engine = Arc::clone(engine);
            std::thread::spawn(move || {
                let view = format!("slow-{}", first_request + n);
                engine.explorer_snapshot_open_args(open_args(
                    "slowdir://disk/",
                    &view,
                    first_request + n,
                    None,
                ))
            })
        })
        .collect()
}

fn wait_until(what: &str, ready: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready() {
        assert!(Instant::now() < deadline, "timed out waiting for {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn exp65_hung_remote_scans_leave_a_slot_and_the_queue_to_local_folders() {
    let root = std::env::temp_dir().join(format!("omniview_exp65_{}", Uuid::new_v4()));
    let local = root.join("local");
    fs::create_dir_all(&local).unwrap();
    fs::write(local.join("a.txt"), b"x").unwrap();
    let slow = Arc::new(SlowDir::default());
    let engine = Arc::new(make_engine(&root, Some(Arc::clone(&slow))));
    let local_uri = uri_from_local_path(&local).unwrap();
    let open_local = |request: u64| {
        engine.explorer_snapshot_open_args(open_args(local_uri.as_str(), "local", request, None))
    };

    // One runs, four wait; the sixth is refused at once.
    let mut scans = open_slow(&engine, 9500, 5);
    wait_until("the remote queue to fill", || {
        engine.explorer_io.counts() == (1, 4)
    });
    assert_eq!(slow.scans.load(Ordering::SeqCst), 1);
    let refused = open_slow(&engine, 9510, 1).pop().unwrap().join().unwrap();
    assert!(refused.is_err());
    let started = Instant::now();
    for request in 9600..9604 {
        assert_eq!(open_local(request).unwrap().total_known, 1);
    }
    assert!(started.elapsed() < Duration::from_secs(5));

    // Leaving a waiting folder frees its place without disturbing the rest.
    engine.request_cancel(9504);
    assert!(scans.pop().unwrap().join().unwrap().is_err());
    wait_until("the cancelled wait to end", || {
        engine.explorer_io.counts() == (1, 3)
    });

    // Once the share answers, the others proceed one after another.
    slow.release.store(true, Ordering::SeqCst);
    for scan in scans {
        assert!(scan.join().unwrap().is_ok());
    }
    assert_eq!(engine.explorer_io.counts(), (0, 0));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp65_a_share_that_hangs_on_stat_is_bounded_too() {
    let root = std::env::temp_dir().join(format!("omniview_exp65_stat_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let slow = Arc::new(SlowDir::default());
    slow.hang_stat.store(true, Ordering::SeqCst);
    slow.release.store(true, Ordering::SeqCst);
    let engine = Arc::new(make_engine(&root, Some(Arc::clone(&slow))));

    let scans = open_slow(&engine, 9700, 3);
    wait_until("one probe and two waiters", || {
        engine.explorer_io.counts() == (1, 2)
    });
    assert_eq!(slow.stats.load(Ordering::SeqCst), 1);
    slow.hang_stat.store(false, Ordering::SeqCst);
    for scan in scans {
        assert!(scan.join().unwrap().is_ok());
    }
    assert_eq!(engine.explorer_io.counts(), (0, 0));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp65_a_request_cancelled_before_its_turn_takes_no_slot() {
    let gate = ExplorerIoGate::with_capacity(2, 4);
    let cancel = CancelToken::new();
    cancel.cancel();
    for remote in [false, true] {
        assert!(ExplorerIoGate::acquire(&gate, remote, &cancel).is_err());
    }
    assert_eq!(gate.counts(), (0, 0));
}

/// Synthetic huge directory (EXP-03): enumerates in reverse name order so
/// temporary vs stable order is observable, without touching the disk.
struct BigDirProvider(usize);

impl VfsProvider for BigDirProvider {
    fn scheme(&self) -> &'static str {
        "bigdir"
    }
    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        Ok(VfsEntry {
            uri: uri.clone(),
            parent_uri: None,
            name: "big".into(),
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
        max_children: usize,
        cancel: &CancelToken,
        visit: &mut dyn FnMut(DirChild<'_>),
    ) -> Result<DirScan, AppError> {
        let total = self.0.min(max_children);
        for i in (0..total).rev() {
            if cancel.is_cancelled() {
                return Err(AppError::internal("directory scan cancelled"));
            }
            let name = format!("file{i:06}.txt");
            visit(DirChild {
                name: &name,
                kind: ResourceKind::File,
                is_link: false,
                size_bytes: Some(i as u64),
                modified_at: Some(i as i64),
                attrs: Default::default(),
            });
        }
        Ok(DirScan {
            truncated: self.0 > max_children,
            skipped: 0,
            examined: total as u64,
        })
    }
    fn child_uris(
        &self,
        dir_uri: &ResourceUri,
        children: &[DirChild<'_>],
    ) -> Result<Vec<Option<ResourceUri>>, AppError> {
        Ok(children
            .iter()
            .map(|child| ResourceUri::parse(&format!("{}{}", dir_uri.as_str(), child.name)).ok())
            .collect())
    }
    fn lookup_child(
        &self,
        dir_uri: &ResourceUri,
        name: &str,
    ) -> Result<Option<VfsEntry>, AppError> {
        let index = name
            .strip_prefix("file")
            .and_then(|rest| rest.strip_suffix(".txt"))
            .and_then(|digits| digits.parse::<usize>().ok());
        Ok(match index {
            Some(i) if i < self.0 => Some(VfsEntry {
                uri: ResourceUri::parse(&format!("{}{name}", dir_uri.as_str()))?,
                parent_uri: Some(dir_uri.clone()),
                name: name.to_string(),
                kind: ResourceKind::File,
                size_bytes: Some(i as u64),
                modified_at: Some(i as i64),
                attrs: Default::default(),
                is_link: false,
            }),
            _ => None,
        })
    }
    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        Err(AppError::unsupported_scheme(uri.scheme()))
    }
}

fn make_big_engine(root: &Path, count: usize) -> OmniViewEngine {
    for sub in ["data", "cache", "plugins", "logs"] {
        fs::create_dir_all(root.join(sub)).unwrap();
    }
    let host = Arc::new(ExplorerHost {
        root: root.to_path_buf(),
        slow: None,
        big: Some(count),
    });
    let sink: Arc<dyn EventSink> = Arc::new(NullSink);
    OmniViewEngine::builder(host, sink)
        .unwrap()
        .register_provider(Arc::new(MockProvider))
        .build()
}

fn window_args(id: u64, offset: usize, limit: usize) -> ExplorerSnapshotWindowArgs {
    ExplorerSnapshotWindowArgs {
        snapshot_id: id,
        offset,
        limit,
        sort_key: None,
        sort_desc: None,
        apply_sort: None,
        filter_query: None,
        filter_kind: None,
        show_hidden: None,
    }
}

fn wait_for_scan(slow: &SlowDir) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !slow.entered.load(Ordering::SeqCst) {
        assert!(Instant::now() < deadline, "scan never entered provider");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn exp42_late_open_cannot_replace_a_newer_view() {
    let root = std::env::temp_dir().join(format!("omniview_exp42_{}", Uuid::new_v4()));
    let slow = Arc::new(SlowDir {
        entered: AtomicBool::new(false),
        release: AtomicBool::new(false),
        ..Default::default()
    });
    let engine = Arc::new(make_engine(&root, Some(slow.clone())));
    let worker = engine.clone();
    let old = std::thread::spawn(move || {
        worker.explorer_snapshot_open_args(open_args("slowdir://disk/", "view", 101, None))
    });
    wait_for_scan(&slow);
    let uri = uri_from_local_path(&root).unwrap();
    let mut newer = open_args(uri.as_str(), "view", 102, None);
    newer.generation = 2;
    let id = engine
        .explorer_snapshot_open_args(newer)
        .unwrap()
        .snapshot_id;
    slow.release.store(true, Ordering::SeqCst);
    let late = old.join().unwrap();
    let page = engine
        .explorer_snapshot_window_args(window_args(id, 0, 1))
        .unwrap();
    assert!(late.is_err());
    assert!(engine
        .explorer_snapshot_open_args(open_args(uri.as_str(), "view", 103, None))
        .is_err());
    let located = engine
        .explorer_snapshot_locate_args(ExplorerSnapshotLocateArgs {
            snapshot_id: id,
            name: page.items[0].name.clone(),
            prefix: None,
            sort_key: None,
            sort_desc: None,
            filter_query: None,
            filter_kind: None,
            show_hidden: None,
        })
        .unwrap();
    assert_eq!(located.index, Some(0));
    assert_eq!(engine.explorer.lock().unwrap().view_ids.len(), 1);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp42_close_during_continue_does_not_resurrect_snapshot() {
    let root = std::env::temp_dir().join(format!("omniview_exp42_{}", Uuid::new_v4()));
    let slow = Arc::new(SlowDir {
        entered: AtomicBool::new(false),
        release: AtomicBool::new(true),
        ..Default::default()
    });
    let engine = Arc::new(make_engine(&root, Some(slow.clone())));
    let meta = engine
        .explorer_snapshot_open_args(open_args("slowdir://disk/", "view", 104, Some(10)))
        .unwrap();
    slow.entered.store(false, Ordering::SeqCst);
    slow.release.store(false, Ordering::SeqCst);
    let worker = engine.clone();
    let scan = std::thread::spawn(move || {
        worker.explorer_snapshot_continue_args(ExplorerSnapshotContinueArgs {
            snapshot_id: meta.snapshot_id,
            request_id: 105,
            max_examined: Some(20),
        })
    });
    wait_for_scan(&slow);
    for _ in 0..2 {
        engine
            .explorer_snapshot_close_args(ExplorerSnapshotCloseArgs {
                snapshot_id: meta.snapshot_id,
            })
            .unwrap();
    }
    slow.release.store(true, Ordering::SeqCst);
    assert!(scan.join().unwrap().is_err());
    assert!(engine.explorer.lock().unwrap().view_ids.is_empty());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp45_late_temporary_page_never_relabels_a_stable_view() {
    let root = std::env::temp_dir().join(format!("omniview_exp45_{}", Uuid::new_v4()));
    let engine = make_big_engine(&root, 9000);
    let meta = engine
        .explorer_snapshot_open_args(open_args("bigdir://disk/", "orders", 4501, Some(6000)))
        .unwrap();
    let mut early = window_args(meta.snapshot_id, 0, 5);
    early.apply_sort = Some(false);
    early.filter_query = Some("file0001".into());
    early.sort_desc = Some(true);
    let mut latest = window_args(meta.snapshot_id, 0, 5);
    latest.filter_query = Some("file0002".into());
    latest.sort_desc = Some(false);
    let expected = engine.explorer_snapshot_window_args(latest).unwrap();
    assert_eq!(expected.items[0].name, "file000200.txt");
    let late = engine.explorer_snapshot_window_args(early).unwrap();
    assert_eq!(late.items[0].name, "file000199.txt");
    assert_eq!(late.sort_state, ExplorerSortState::Temporary);
    assert_eq!(
        engine
            .explorer_snapshot_window_args(window_args(meta.snapshot_id, 0, 5))
            .unwrap(),
        expected
    );
    let more = engine
        .explorer_snapshot_continue_args(ExplorerSnapshotContinueArgs {
            snapshot_id: meta.snapshot_id,
            request_id: 4502,
            max_examined: Some(9000),
        })
        .unwrap();
    let page = engine
        .explorer_snapshot_window_args(window_args(more.snapshot_id, 0, 5))
        .unwrap();
    assert_eq!(page.items[0].name, "file000200.txt");
    assert_eq!(page.view_total, 100);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp45_concurrent_explicit_queries_keep_their_own_order_and_count() {
    let root = std::env::temp_dir().join(format!("omniview_exp45_{}", Uuid::new_v4()));
    let engine = make_big_engine(&root, 3000);
    let id = engine
        .explorer_snapshot_open_args(open_args("bigdir://disk/", "queries", 4503, None))
        .unwrap()
        .snapshot_id;
    std::thread::scope(|scope| {
        for (query, desc, first, count) in [
            ("file000", true, "file000999.txt", 1000),
            ("file0012", false, "file001200.txt", 100),
        ] {
            let engine = &engine;
            scope.spawn(move || {
                let mut args = window_args(id, 0, 7);
                args.sort_desc = Some(desc);
                args.filter_query = Some(query.into());
                for _ in 0..4 {
                    let page = engine.explorer_snapshot_window_args(args.clone()).unwrap();
                    assert_eq!(page.items[0].name, first);
                    assert_eq!(page.view_total, count);
                    let located = engine
                        .explorer_snapshot_locate_args(ExplorerSnapshotLocateArgs {
                            snapshot_id: id,
                            name: first.into(),
                            prefix: None,
                            filter_query: Some(query.into()),
                            sort_desc: Some(desc),
                            sort_key: None,
                            filter_kind: None,
                            show_hidden: None,
                        })
                        .unwrap();
                    assert_eq!((located.index, located.view_total), (Some(0), count));
                }
            });
        }
    });
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp44_prefix_uses_visible_order_without_altering_filter_or_continuation() {
    let root = std::env::temp_dir().join(format!("omniview_exp44_{}", Uuid::new_v4()));
    let engine = make_big_engine(&root, 8000);
    let mut args = open_args("bigdir://disk/", "prefix", 4401, Some(6000));
    args.sort_desc = Some(true);
    args.filter_query = Some("file00".into());
    let meta = engine.explorer_snapshot_open_args(args).unwrap();
    let id = meta.snapshot_id;
    let locate = |prefix: &str, name: &str| ExplorerSnapshotLocateArgs {
        snapshot_id: id,
        name: name.into(),
        prefix: Some(prefix.into()),
        sort_key: None,
        sort_desc: Some(true),
        filter_query: Some("file00".into()),
        filter_kind: None,
        show_hidden: None,
    };
    let found = engine
        .explorer_snapshot_locate_args(locate("FILE004", ""))
        .unwrap();
    assert_eq!(found.sort_state, ExplorerSortState::Temporary);
    assert_eq!((found.index, found.view_total), (Some(1000), 6000));
    let before = engine
        .explorer_snapshot_window_args(window_args(id, 0, 20))
        .unwrap();
    assert_eq!(before.items[0].name, "file005999.txt");
    for (prefix, anchor, index) in [
        ("File00", "file004999.txt", Some(1001)),
        ("file004", "file004000.txt", Some(1000)),
        ("file003", "file005999.txt", Some(2000)),
        ("file*", "", None),
        ("", "", None),
        ("absent", "", None),
    ] {
        let hit = engine
            .explorer_snapshot_locate_args(locate(prefix, anchor))
            .unwrap();
        assert_eq!(hit.index, index);
        assert_eq!(hit.view_total, before.view_total);
    }
    let mut stale = locate("file", "");
    stale.sort_desc = Some(false);
    stale.filter_query = Some("absent".into());
    assert!(engine.explorer_snapshot_locate_args(stale).is_err());
    assert_eq!(
        engine
            .explorer_snapshot_window_args(window_args(id, 0, 20))
            .unwrap(),
        before
    );
    let more = engine
        .explorer_snapshot_continue_args(ExplorerSnapshotContinueArgs {
            snapshot_id: id,
            request_id: 4402,
            max_examined: Some(8000),
        })
        .unwrap();
    assert_eq!(more.view_total, 8000);
    assert!(more.sort_desc);
    assert!(engine
        .explorer_snapshot_locate_args(locate("file", ""))
        .is_err());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp44_prefix_is_literal_and_excludes_filtered_rows() {
    let root = std::env::temp_dir().join(format!("omniview_exp44_{}", Uuid::new_v4()));
    let engine = make_engine(&root, None);
    let dir = root.join("names");
    fs::create_dir_all(&dir).unwrap();
    for name in ["Été 1.txt", "Été 2.txt", "Été 3.pdf", "ÉtéX4.txt"] {
        fs::write(dir.join(name), b"x").unwrap();
    }
    let mut args = open_args(
        uri_from_local_path(&dir).unwrap().as_str(),
        "names",
        4403,
        None,
    );
    args.filter_query = Some("ext:txt".into());
    let id = engine
        .explorer_snapshot_open_args(args)
        .unwrap()
        .snapshot_id;
    let page = engine
        .explorer_snapshot_window_args(window_args(id, 0, 10))
        .unwrap();
    let legacy: ExplorerSnapshotLocateArgs = serde_json::from_value(serde_json::json!({
        "snapshotId": id, "name": "Été 1.txt"
    }))
    .unwrap();
    assert_eq!(legacy.prefix, None);
    let exact = engine
        .explorer_snapshot_locate_args(legacy.clone())
        .unwrap();
    assert_eq!(page.items[exact.index.unwrap() as usize].name, legacy.name);
    for (prefix, expected) in [("été ", Some("Été 2.txt")), ("été 3", None), ("été?", None)]
    {
        let result = engine
            .explorer_snapshot_locate_args(ExplorerSnapshotLocateArgs {
                prefix: Some(prefix.into()),
                ..legacy.clone()
            })
            .unwrap();
        assert_eq!(
            result.index.map(|i| page.items[i as usize].name.as_str()),
            expected
        );
        assert_eq!(result.view_total, 3);
    }
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn hundred_k_window_pull_temporary_then_stable_within_budget() {
    let root = std::env::temp_dir().join(format!("omniview_exp03_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let engine = make_big_engine(&root, 100_000);
    let started = Instant::now();
    let meta = engine
        .explorer_snapshot_open_args(open_args("bigdir://disk/", "view-big", 9201, None))
        .unwrap();
    let open_ms = started.elapsed().as_millis();
    assert_eq!(meta.total_known, 100_000);
    assert_eq!(meta.sort_state, ExplorerSortState::Temporary);
    assert!(
        meta.bytes_estimate <= EXPLORER_SNAPSHOT_PER_DIR_BYTES,
        "bytes {} over per-dir budget",
        meta.bytes_estimate
    );
    // First frame: temporary enumeration order, bounded window only.
    let mut args = window_args(meta.snapshot_id, 0, 100_000);
    args.apply_sort = Some(false);
    let first = engine.explorer_snapshot_window_args(args).unwrap();
    assert_eq!(first.items.len(), EXPLORER_MAX_WINDOW);
    assert_eq!(first.sort_state, ExplorerSortState::Temporary);
    assert_eq!(first.items[0].name, "file099999.txt");
    assert!(first.items.iter().all(|item| item.uri.is_none()));
    // Stabilize: natural name order; selection restores by position key.
    let stable = engine
        .explorer_snapshot_window_args(window_args(meta.snapshot_id, 0, 3))
        .unwrap();
    assert_eq!(stable.sort_state, ExplorerSortState::Stable);
    assert_eq!(stable.items[0].name, "file000000.txt");
    let located = engine
        .explorer_snapshot_locate_args(ExplorerSnapshotLocateArgs {
            snapshot_id: meta.snapshot_id,
            name: "file099999.txt".into(),
            prefix: None,
            sort_key: None,
            sort_desc: None,
            filter_query: None,
            filter_kind: None,
            show_hidden: None,
        })
        .unwrap();
    assert_eq!(located.index, Some(99_999));
    // Re-sort by size descending: folders-first n/a, largest first, and
    // the same position key locates to its new index (no mis-selection).
    let mut desc = window_args(meta.snapshot_id, 0, 3);
    desc.sort_key = Some(ExplorerSortKey::Size);
    desc.sort_desc = Some(true);
    let desc = engine.explorer_snapshot_window_args(desc).unwrap();
    assert_eq!(desc.items[0].name, "file099999.txt");
    let located = engine
        .explorer_snapshot_locate_args(ExplorerSnapshotLocateArgs {
            snapshot_id: meta.snapshot_id,
            name: "file000000.txt".into(),
            prefix: None,
            sort_key: Some(ExplorerSortKey::Size),
            sort_desc: Some(true),
            filter_query: None,
            filter_kind: None,
            show_hidden: None,
        })
        .unwrap();
    assert_eq!(located.index, Some(99_999));
    // Lazy resolve of one item.
    let resolved = engine
        .explorer_snapshot_resolve_args(ExplorerSnapshotResolveArgs {
            snapshot_id: meta.snapshot_id,
            name: "file000042.txt".into(),
        })
        .unwrap();
    assert_eq!(
        resolved.item.and_then(|item| item.uri).as_deref(),
        Some("bigdir://disk/file000042.txt")
    );
    eprintln!(
        "EXP-03 100k open {open_ms} ms, bytes_estimate {}",
        meta.bytes_estimate
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn snapshot_budget_evicts_lru_across_views_and_pressure_reclaims() {
    let root = std::env::temp_dir().join(format!("omniview_exp03b_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let engine = make_big_engine(&root, 100_000);
    // Each 100k snapshot estimates ~11-13 MiB; opening several views
    // (windows) must stay inside the shared 48 MiB pool via LRU eviction.
    let mut ids = Vec::new();
    for view in 0..6 {
        let meta = engine
            .explorer_snapshot_open_args(open_args(
                "bigdir://disk/",
                &format!("view-{view}"),
                9300 + view,
                None,
            ))
            .unwrap();
        ids.push(meta.snapshot_id);
        let (count, bytes) = engine.explorer_snapshot_bytes();
        assert!(
            bytes <= EXPLORER_SNAPSHOT_BUDGET_BYTES,
            "shared budget exceeded: {bytes} across {count} snapshots"
        );
    }
    // The oldest snapshot was evicted; the newest still serves windows.
    assert!(engine
        .explorer_snapshot_window_args(window_args(ids[0], 0, 1))
        .is_err());
    assert!(engine
        .explorer_snapshot_window_args(window_args(*ids.last().unwrap(), 0, 1))
        .is_ok());
    // Moderate pressure reclaims to half budget; critical drops all.
    engine.explorer_trim(false);
    let (_, bytes) = engine.explorer_snapshot_bytes();
    assert!(bytes <= EXPLORER_SNAPSHOT_BUDGET_BYTES / 2);
    engine.explorer_trim(true);
    assert_eq!(engine.explorer_snapshot_bytes(), (0, 0));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn sort_orders_folders_first_natural_and_position_key_tiebreak() {
    let root = std::env::temp_dir().join(format!("omniview_exp03c_{}", Uuid::new_v4()));
    let dir = root.join("album");
    fs::create_dir_all(dir.join("zeta")).unwrap();
    fs::create_dir_all(dir.join("Alpha")).unwrap();
    for name in ["item10.txt", "item2.txt", "Item2.md", "a.pdf"] {
        fs::write(dir.join(name), b"xx").unwrap();
    }
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-sort", 9401, None))
        .unwrap();
    assert_eq!(meta.sort_state, ExplorerSortState::Stable);
    let window = engine
        .explorer_snapshot_window_args(window_args(meta.snapshot_id, 0, 10))
        .unwrap();
    let names: Vec<&str> = window.items.iter().map(|i| i.name.as_str()).collect();
    assert_eq!(names[0], "Alpha");
    assert_eq!(names[1], "zeta");
    // Natural order: item2 before item10; case-equal keys tie-break by
    // position key so the order is deterministic across re-sorts.
    let pos = |name: &str| names.iter().position(|n| *n == name).unwrap();
    assert!(pos("item2.txt") < pos("item10.txt"));
    // Kind sort groups by extension after folders.
    let mut kind = window_args(meta.snapshot_id, 0, 10);
    kind.sort_key = Some(ExplorerSortKey::Kind);
    let window = engine.explorer_snapshot_window_args(kind).unwrap();
    let names: Vec<&str> = window.items.iter().map(|i| i.name.as_str()).collect();
    assert_eq!(&names[..2], ["Alpha", "zeta"]);
    assert!(pos_kind(&names, "Item2.md") < pos_kind(&names, "a.pdf"));
    let _ = fs::remove_dir_all(&root);
}

fn pos_kind(names: &[&str], name: &str) -> usize {
    names.iter().position(|n| *n == name).unwrap()
}

#[test]
fn filter_tokens_intersection_extension_glob_and_kind() {
    let root = std::env::temp_dir().join(format!("omniview_exp07_{}", Uuid::new_v4()));
    let dir = root.join("docs");
    fs::create_dir_all(dir.join("budget-2026")).unwrap();
    for name in [
        "budget-summary.xlsx",
        "budget-notes.pdf",
        "Budget Scan.png",
        "invoice.pdf",
        "readme.txt",
    ] {
        fs::write(dir.join(name), b"x").unwrap();
    }
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-filter", 9501, None))
        .unwrap();
    let filtered = |query: &str, kind: ExplorerFilterKind| {
        let mut args = window_args(meta.snapshot_id, 0, 50);
        args.filter_query = Some(query.to_string());
        args.filter_kind = Some(kind);
        let window = engine.explorer_snapshot_window_args(args).unwrap();
        window
            .items
            .iter()
            .map(|item| item.name.clone())
            .collect::<Vec<_>>()
    };
    // Space-separated intersection, case-insensitive.
    assert_eq!(
        filtered("budget pdf", ExplorerFilterKind::All),
        ["budget-notes.pdf"]
    );
    // Extension forms.
    assert_eq!(filtered("*.pdf", ExplorerFilterKind::All).len(), 2);
    assert_eq!(
        filtered(".xlsx", ExplorerFilterKind::All),
        ["budget-summary.xlsx"]
    );
    // Glob.
    assert_eq!(filtered("budget-*", ExplorerFilterKind::All).len(), 3);
    // Type buttons.
    assert_eq!(
        filtered("", ExplorerFilterKind::Images),
        ["Budget Scan.png"]
    );
    assert_eq!(filtered("", ExplorerFilterKind::Folders), ["budget-2026"]);
    assert_eq!(
        filtered("budget", ExplorerFilterKind::Pdf),
        ["budget-notes.pdf"]
    );
    // Locate respects the filter: filtered-out key is None, never a neighbour.
    let located = engine
        .explorer_snapshot_locate_args(ExplorerSnapshotLocateArgs {
            snapshot_id: meta.snapshot_id,
            name: "invoice.pdf".into(),
            prefix: None,
            sort_key: None,
            sort_desc: None,
            filter_query: Some("budget".into()),
            filter_kind: Some(ExplorerFilterKind::All),
            show_hidden: None,
        })
        .unwrap();
    assert_eq!(located.index, None);
    assert_eq!(located.view_total, 4);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn filter_10k_engine_side_within_30ms_and_applies_to_continued_batches() {
    let root = std::env::temp_dir().join(format!("omniview_exp07b_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let engine = make_big_engine(&root, 10_000);
    let meta = engine
        .explorer_snapshot_open_args(open_args("bigdir://disk/", "view-f10k", 9502, Some(2_000)))
        .unwrap();
    assert_eq!(meta.status, ExplorerSnapshotStatus::Truncated);
    let mut args = window_args(meta.snapshot_id, 0, 10);
    args.filter_query = Some("file0009".into());
    let started = Instant::now();
    let window = engine.explorer_snapshot_window_args(args).unwrap();
    let elapsed = started.elapsed();
    eprintln!(
        "EXP-07a filter 10k engine-side {elapsed:?}, view_total {}",
        window.view_total
    );
    assert!(elapsed.as_millis() <= 30, "filter took {elapsed:?}");
    // Continued scan keeps the filter for later batches.
    let meta = engine
        .explorer_snapshot_continue_args(ExplorerSnapshotContinueArgs {
            snapshot_id: meta.snapshot_id,
            request_id: 9503,
            max_examined: Some(20_000),
        })
        .unwrap();
    assert_eq!(meta.total_known, 10_000);
    let window = engine
        .explorer_snapshot_window_args(window_args(meta.snapshot_id, 0, 5))
        .unwrap();
    assert!(window
        .items
        .iter()
        .all(|item| item.name.contains("file0009")));
    assert_eq!(window.view_total, 100);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn this_pc_lists_only_host_volumes_and_opens_their_real_directory() {
    let root = std::env::temp_dir().join(format!("ov_volumes_{}", Uuid::new_v4()));
    let engine = make_engine(&root, None);
    fs::write(root.join("data/probe.txt"), b"ok").unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args("disk://volumes/", "pc", 9780, None))
        .unwrap();
    let mut args = window_args(meta.snapshot_id, 0, 10);
    args.filter_kind = Some(ExplorerFilterKind::Folders);
    let window = engine.explorer_snapshot_window_args(args).unwrap();
    assert_eq!(window.view_total, 1);
    let item = &window.items[0];
    assert_eq!(item.kind, ResourceKind::Volume);
    assert!(item.name.contains("Storage"));
    let resolved = engine
        .explorer_snapshot_resolve_args(ExplorerSnapshotResolveArgs {
            snapshot_id: meta.snapshot_id,
            name: item.name.clone(),
        })
        .unwrap();
    assert_eq!(resolved.item.unwrap().uri, item.uri);
    let dir = engine
        .explorer_snapshot_open_args(open_args(item.uri.as_ref().unwrap(), "vol", 9781, None))
        .unwrap();
    assert!(engine
        .explorer_snapshot_window_args(window_args(dir.snapshot_id, 0, 10))
        .unwrap()
        .items
        .iter()
        .any(|entry| entry.name == "probe.txt"));
    assert!(engine
        .explorer_snapshot_open_args(open_args("disk://volumes/other/", "bad", 9782, None))
        .is_err());
    drop(engine);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn revalidate_uses_resolved_target_without_changing_navigation_uri() {
    let root = std::env::temp_dir().join(format!("ov_alias_{}", Uuid::new_v4()));
    fs::create_dir_all(root.join("R&D")).unwrap();
    let base = uri_from_local_path(&root).unwrap();
    let engine = make_engine(&root, None);
    let open = |name: &str| {
        let uri = format!("{}{name}/", base.as_str());
        let meta = engine
            .explorer_snapshot_open_args(open_args(&uri, name, 9860, None))
            .unwrap();
        assert_eq!(meta.uri, uri);
        meta.snapshot_id
    };
    let valid = |snapshot_id| {
        engine
            .explorer_snapshot_revalidate_args(ExplorerSnapshotRevalidateArgs { snapshot_id })
            .unwrap()
            .valid
    };
    assert!(valid(open("R%26D")));
    #[cfg(windows)]
    assert!(valid(open("r%26d")));

    #[cfg(any(windows, unix))]
    {
        let alias = root.join("alias");
        let link = |target: &Path| {
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, &alias).unwrap();
            #[cfg(windows)]
            assert!(std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&alias)
                .arg(target)
                .output()
                .unwrap()
                .status
                .success());
        };
        link(&root.join("data"));
        let id = open("alias");
        assert!(valid(id));
        #[cfg(unix)]
        fs::remove_file(&alias).unwrap();
        #[cfg(windows)]
        fs::remove_dir(&alias).unwrap();
        link(&root.join("cache"));
        assert!(!valid(id));
    }
    drop(engine);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn revalidate_detects_removed_directory() {
    let root = std::env::temp_dir().join(format!("omniview_exp06_{}", Uuid::new_v4()));
    let dir = root.join("gone");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("a.txt"), b"x").unwrap();
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-reval", 9601, None))
        .unwrap();
    let ok = engine
        .explorer_snapshot_revalidate_args(ExplorerSnapshotRevalidateArgs {
            snapshot_id: meta.snapshot_id,
        })
        .unwrap();
    assert!(ok.valid);
    // External removal (volume/ACL stand-in) is discovered on revalidate.
    fs::remove_dir_all(&dir).unwrap();
    let gone = engine
        .explorer_snapshot_revalidate_args(ExplorerSnapshotRevalidateArgs {
            snapshot_id: meta.snapshot_id,
        })
        .unwrap();
    assert!(!gone.valid);
    assert!(!gone.changed);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn revalidate_reports_changed_directory() {
    // EXP-06: mtime granularity is seconds in the VFS, so wait past it.
    let root = std::env::temp_dir().join(format!("omniview_exp06c_{}", Uuid::new_v4()));
    let dir = root.join("changing");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("a.txt"), b"x").unwrap();
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-changed", 9602, None))
        .unwrap();
    let fresh = engine
        .explorer_snapshot_revalidate_args(ExplorerSnapshotRevalidateArgs {
            snapshot_id: meta.snapshot_id,
        })
        .unwrap();
    assert!(fresh.valid && !fresh.changed);
    std::thread::sleep(Duration::from_millis(1100));
    fs::write(dir.join("b.txt"), b"y").unwrap();
    let changed = engine
        .explorer_snapshot_revalidate_args(ExplorerSnapshotRevalidateArgs {
            snapshot_id: meta.snapshot_id,
        })
        .unwrap();
    assert!(changed.valid && changed.changed);
    let _ = fs::remove_dir_all(&root);
}

struct CaptureDomainSub {
    events: Mutex<Vec<omniview_core::DomainEvent>>,
}

impl omniview_core::DomainEventSubscriber for CaptureDomainSub {
    fn on_event(&self, event: &omniview_core::DomainEvent) {
        self.events
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(event.clone());
    }
}

#[test]
fn preview_reselection_100x_isolated_from_events_mru_and_history() {
    let root = std::env::temp_dir().join(format!("omniview_exp08_{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    for sub in ["data", "cache", "plugins", "logs"] {
        fs::create_dir_all(root.join(sub)).unwrap();
    }
    let sample = root.join("hello.mock");
    fs::write(&sample, b"mock content").unwrap();
    let host = Arc::new(ExplorerHost {
        root: root.clone(),
        slow: None,
        big: None,
    });
    let sink: Arc<dyn EventSink> = Arc::new(NullSink);
    let sub = Arc::new(CaptureDomainSub {
        events: Mutex::new(Vec::new()),
    });
    let engine = OmniViewEngine::builder(host, sink)
        .unwrap()
        .subscribe_domain_events(Arc::clone(&sub) as Arc<dyn omniview_core::DomainEventSubscriber>)
        .register_provider(Arc::new(MockProvider))
        .build();
    let uri = uri_from_local_path(&sample).unwrap();
    // Two formal documents warm; previews must not disturb them.
    let formal_a = engine.doc_open(uri.as_str()).unwrap();
    let formal_b = engine.doc_open(uri.as_str()).unwrap();
    engine.doc_set_active(Some(formal_b.doc_id));
    let events_before = sub.events.lock().unwrap().len();
    for _ in 0..100 {
        let preview = engine
            .doc_open_args(crate::engine::DocOpenArgs {
                uri: uri.as_str().to_string(),
                history: crate::engine::ipc::OpenHistory {
                    recent_epoch: 1,
                    restore_epoch: None,
                    preview: Some(true),
                },
            })
            .unwrap();
        // Demand reporting a preview must not promote it either.
        engine.apply_session_demand(crate::SessionDemand {
            focused_doc_id: Some(preview.doc_id),
            visible_doc_ids: vec![preview.doc_id],
            preview_doc_ids: None,
        });
        engine.doc_close(preview.doc_id).unwrap();
    }
    let events = sub.events.lock().unwrap();
    assert_eq!(
        events.len(),
        events_before,
        "preview open/close leaked ordinary lifecycle events"
    );
    drop(events);
    assert_eq!(engine.active_doc_id(), Some(formal_b.doc_id));
    assert!(engine
        .doc_list_recent(10)
        .unwrap()
        .iter()
        .all(|recent| recent.display_name == "hello.mock"));
    engine.doc_close(formal_a.doc_id).unwrap();
    engine.doc_close(formal_b.doc_id).unwrap();
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn filter_advanced_conditions_and_hidden_visibility() {
    // EXP-07: type:/size:/ext:/hidden: conditions, invalid condition
    // treated literally, hidden visibility by real attributes.
    let root = std::env::temp_dir().join(format!("omniview_exp07_{}", Uuid::new_v4()));
    let dir = root.join("docs");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("big-report.pdf"), vec![0u8; 2 * 1024 * 1024]).unwrap();
    fs::write(dir.join("small.pdf"), b"x").unwrap();
    fs::write(dir.join("photo.png"), vec![0u8; 3 * 1024 * 1024]).unwrap();
    let hidden_path = dir.join(".hidden.txt");
    fs::write(&hidden_path, b"x").unwrap();
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn SetFileAttributesW(name: *const u16, attrs: u32) -> i32;
        }
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0000_0002;
        let wide: Vec<u16> = hidden_path.as_os_str().encode_wide().chain([0]).collect();
        let ok = unsafe { SetFileAttributesW(wide.as_ptr(), FILE_ATTRIBUTE_HIDDEN) };
        assert_ne!(ok, 0, "failed to set Windows hidden attribute");
    }
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-f07", 9701, None))
        .unwrap();
    let names = |query: &str, show_hidden: Option<bool>| {
        let mut args = window_args(meta.snapshot_id, 0, 50);
        args.filter_query = Some(query.to_string());
        args.show_hidden = show_hidden;
        engine
            .explorer_snapshot_window_args(args)
            .unwrap()
            .items
            .iter()
            .map(|i| i.name.clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(names("type:pdf", None), vec!["big-report.pdf", "small.pdf"]);
    assert_eq!(names("type:image size:>1mb", None), vec!["photo.png"]);
    assert_eq!(
        names("size:>1mb", None),
        vec!["big-report.pdf", "photo.png"]
    );
    assert_eq!(names("ext:png", None), vec!["photo.png"]);
    // Invalid condition: literal token, matches nothing, never widens.
    assert!(names("type:bogus", None).is_empty());
    assert!(names("size:>lots", None).is_empty());
    // Quoted literal with colon still searches the name.
    assert!(names("\"type:pdf\"", None).is_empty());
    // Hidden visibility: dotfile has the real hidden attribute on Unix.
    assert!(names("", Some(true)).contains(&".hidden.txt".to_string()));
    assert!(!names("", Some(false)).contains(&".hidden.txt".to_string()));
    assert_eq!(names("hidden:only", Some(true)), vec![".hidden.txt"]);
    let recursive = |query: &str, filter_kind, show_hidden| {
        let search = engine
            .explorer_search_start_args(ExplorerSearchStartArgs {
                root_uri: dir_uri.as_str().into(),
                query: query.into(),
                filter_kind,
                show_hidden,
            })
            .unwrap();
        let result = engine
            .explorer_search_step_args(ExplorerSearchStepArgs {
                search_id: search.search_id,
            })
            .unwrap();
        assert!(result.complete);
        result.matched
    };
    assert_eq!(recursive("*.txt", None, Some(false)), 0);
    assert_eq!(recursive("*.txt", None, None), 1);
    fs::create_dir(dir.join("sub")).unwrap();
    fs::write(dir.join("sub/new report.pdf"), b"ok").unwrap();
    assert_eq!(recursive("*.pdf size:>1b", None, None), 2);
    assert_eq!(recursive("\"new report\" ext:pdf", None, None), 1);
    assert_eq!(
        recursive("*.pdf", Some(ExplorerFilterKind::Images), None),
        0
    );
    assert_eq!(recursive("", Some(ExplorerFilterKind::Pdf), None), 3);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn natural_sort_orders_numeric_runs() {
    // EXP-07 localized natural sort: file2 before file10.
    let root = std::env::temp_dir().join(format!("omniview_exp07n_{}", Uuid::new_v4()));
    let dir = root.join("nums");
    fs::create_dir_all(&dir).unwrap();
    for name in ["file10.txt", "file2.txt", "file1.txt"] {
        fs::write(dir.join(name), b"x").unwrap();
    }
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-nat", 9702, None))
        .unwrap();
    let window = engine
        .explorer_snapshot_window_args(window_args(meta.snapshot_id, 0, 10))
        .unwrap();
    let names: Vec<_> = window.items.iter().map(|i| i.name.as_str()).collect();
    assert_eq!(names, vec!["file1.txt", "file2.txt", "file10.txt"]);
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp13_thumbnail_route_snapshot_constrained_and_exif_first() {
    // The kernel test inspects exactly what the image provider receives. Real
    // decoding and dimension bounds are covered by viewer-image and the E2E grid.
    struct ThumbProbe;
    impl omniview_core::DocumentProvider for ThumbProbe {
        fn id(&self) -> &'static str {
            "test.thumb"
        }
        fn viewer_kind(&self) -> &'static str {
            "image"
        }
        fn open(
            &self,
            _: &omniview_core::OpenRequest<'_>,
        ) -> Result<Arc<dyn omniview_core::DocumentSession>, AppError> {
            panic!("a thumbnail must not open a document")
        }
        fn thumbnail(
            &self,
            bytes: &[u8],
            cancel: &CancelToken,
        ) -> Result<omniview_core::AssetPayload, AppError> {
            assert!(!cancel.is_cancelled());
            let mime = if bytes.starts_with(b"\xff\xd8") {
                "image/jpeg"
            } else {
                "image/png"
            };
            Ok(omniview_core::AssetPayload::from_vec(bytes.to_vec(), mime))
        }
    }
    // Route is opaque: snapshot id + view index, never a file URI/doc_id.
    assert_eq!(
        parse_explorer_thumb_route("/explorer-thumb/7/3"),
        Some((7, 3))
    );
    assert_eq!(
        parse_explorer_thumb_route("/explorer-thumb/file:///a.png"),
        None
    );
    assert_eq!(parse_explorer_thumb_route("/image/7/raw"), None);

    // Crafted JPEG: APP1 Exif, IFD0 empty -> IFD1 with embedded thumb.
    let thumb: &[u8] = b"\xff\xd8\xff\xd9";
    let mut exif: Vec<u8> = Vec::new();
    exif.extend_from_slice(b"II*\0\x08\0\0\0"); // header, IFD0 at 8
    exif.extend_from_slice(&0u16.to_le_bytes()); // IFD0: 0 entries
    let ifd1_off = 8 + 2 + 4;
    exif.extend_from_slice(&(ifd1_off as u32).to_le_bytes());
    exif.extend_from_slice(&2u16.to_le_bytes()); // IFD1: 2 entries
    let thumb_off = ifd1_off + 2 + 24 + 4;
    for (tag, value) in [(0x0201u16, thumb_off as u32), (0x0202, thumb.len() as u32)] {
        exif.extend_from_slice(&tag.to_le_bytes());
        exif.extend_from_slice(&4u16.to_le_bytes()); // LONG
        exif.extend_from_slice(&1u32.to_le_bytes());
        exif.extend_from_slice(&value.to_le_bytes());
    }
    exif.extend_from_slice(&0u32.to_le_bytes()); // no next IFD
    assert_eq!(exif.len(), thumb_off);
    exif.extend_from_slice(thumb);
    let mut jpeg: Vec<u8> = vec![0xFF, 0xD8, 0xFF, 0xE1];
    let seg_len = (exif.len() + 6 + 2) as u16;
    jpeg.extend_from_slice(&seg_len.to_be_bytes());
    jpeg.extend_from_slice(b"Exif\0\0");
    jpeg.extend_from_slice(&exif);
    jpeg.extend_from_slice(b"\xff\xda");
    assert_eq!(extract_exif_thumbnail(&jpeg).as_deref(), Some(thumb));
    assert_eq!(extract_exif_thumbnail(b"not a jpeg"), None);

    let root = std::env::temp_dir().join(format!("omniview_exp13_{}", Uuid::new_v4()));
    let dir = root.join("pics");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("a.png"), b"\x89PNG\r\n\x1a\nfake").unwrap();
    fs::write(dir.join("b.txt"), b"text").unwrap();
    fs::write(dir.join("c.pdf"), b"%PDF-fake").unwrap();
    fs::write(dir.join("d.jpg"), &jpeg).unwrap();
    let host = Arc::new(ExplorerHost {
        root: root.clone(),
        slow: None,
        big: None,
    });
    let engine = OmniViewEngine::builder(host, Arc::new(NullSink))
        .unwrap()
        .register_provider(Arc::new(ThumbProbe))
        .build();
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-thumb", 1313, None))
        .unwrap();
    let window = engine
        .explorer_snapshot_window_args(window_args(meta.snapshot_id, 0, 10))
        .unwrap();
    let index_of = |name: &str| {
        window
            .items
            .iter()
            .find(|i| i.name == name)
            .unwrap()
            .item_index
            .unwrap() as usize
    };
    let jpg_idx = index_of("d.jpg");
    let png = engine
        .read_explorer_thumbnail(meta.snapshot_id, index_of("a.png"))
        .unwrap();
    assert_eq!(png.mime, "image/png");
    let jpg = engine
        .read_explorer_thumbnail(meta.snapshot_id, jpg_idx)
        .unwrap();
    assert_eq!(jpg.bytes.as_ref(), thumb, "EXIF embedded thumb preferred");
    // Re-sorting the snapshot never shifts item_index thumbnail resolution.
    let mut desc_args = window_args(meta.snapshot_id, 0, 10);
    desc_args.sort_desc = Some(true);
    let desc_window = engine.explorer_snapshot_window_args(desc_args).unwrap();
    assert_eq!(desc_window.items[0].name, "d.jpg");
    let jpg_after_sort = engine
        .read_explorer_thumbnail(meta.snapshot_id, jpg_idx)
        .unwrap();
    assert_eq!(jpg_after_sort.bytes.as_ref(), thumb);
    assert_eq!(engine.explorer_io.counts(), (0, 0));
    // Text and PDF (no pdfium port in engine) fall back to format icon.
    assert!(engine
        .read_explorer_thumbnail(meta.snapshot_id, index_of("b.txt"))
        .is_err());
    assert!(engine
        .read_explorer_thumbnail(meta.snapshot_id, index_of("c.pdf"))
        .is_err());
    // Out of range / expired snapshot never resolves arbitrary files.
    assert!(engine
        .read_explorer_thumbnail(meta.snapshot_id, 999)
        .is_err());
    assert!(engine.read_explorer_thumbnail(999_999, 0).is_err());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp17_recursive_search_bounded_incremental_skips_links() {
    let root = std::env::temp_dir().join(format!("omniview-exp17-{}", Uuid::new_v4()));
    let docs = root.join("docs");
    fs::create_dir_all(docs.join("sub/deep")).unwrap();
    fs::create_dir_all(docs.join("other")).unwrap();
    fs::write(docs.join("report-top.txt"), b"x").unwrap();
    fs::write(docs.join("sub/report-mid.txt"), b"x").unwrap();
    fs::write(docs.join("sub/deep/report-deep.txt"), b"x").unwrap();
    fs::write(docs.join("other/unrelated.txt"), b"x").unwrap();
    // Directory link back to the root: must not be followed (cycle).
    #[cfg(unix)]
    std::os::unix::fs::symlink(&docs, docs.join("loop")).unwrap();
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(docs.join("loop"))
            .arg(&docs)
            .output()
            .expect("mklink junction");
        assert!(status.status.success(), "mklink /J failed: {status:?}");
    }
    let engine = make_engine(&root, None);
    let root_uri = uri_from_local_path(&docs).unwrap();
    let started = engine
        .explorer_search_start_args(ExplorerSearchStartArgs {
            root_uri: root_uri.as_str().to_string(),
            query: "report".into(),
            filter_kind: None,
            show_hidden: None,
        })
        .unwrap();
    let mut names: Vec<String> = Vec::new();
    let mut last = None;
    for _ in 0..20 {
        let step = engine
            .explorer_search_step_args(ExplorerSearchStepArgs {
                search_id: started.search_id,
            })
            .unwrap();
        names.extend(step.hits.iter().map(|hit| hit.item.name.clone()));
        let done = step.done;
        last = Some(step);
        if done {
            break;
        }
    }
    let last = last.unwrap();
    assert!(last.done && last.complete, "complete scope: {last:?}");
    assert_eq!(last.matched, 3);
    assert!(last.skipped >= 1, "link dir counted as skipped");
    names.sort();
    assert_eq!(
        names,
        vec!["report-deep.txt", "report-mid.txt", "report-top.txt"]
    );

    // Cancellation: a cancelled job reports cancelled, never complete.
    let started = engine
        .explorer_search_start_args(ExplorerSearchStartArgs {
            root_uri: root_uri.as_str().to_string(),
            query: "report".into(),
            filter_kind: None,
            show_hidden: None,
        })
        .unwrap();
    engine
        .explorer_search_cancel_args(ExplorerSearchCancelArgs {
            search_id: started.search_id,
        })
        .unwrap();
    let step = engine
        .explorer_search_step_args(ExplorerSearchStepArgs {
            search_id: started.search_id,
        })
        .unwrap();
    assert!(step.done && step.cancelled && !step.complete);
    #[cfg(windows)]
    let _ = fs::remove_dir(docs.join("loop"));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp18_hundred_k_p95_cross_batch_memory_and_hung_isolation() {
    let root = std::env::temp_dir().join(format!("omniview-exp18-{}", Uuid::new_v4()));
    fs::create_dir_all(&root).unwrap();
    let engine = make_big_engine(&root, 100_000);

    // Complete enumeration + stable sort, 20 runs, P95 <= 2 s (Linux).
    let mut samples_ms: Vec<u128> = Vec::new();
    for run in 0..20 {
        let started = Instant::now();
        let meta = engine
            .explorer_snapshot_open_args(open_args(
                "bigdir://disk/",
                &format!("view-p95-{run}"),
                9400 + run,
                None,
            ))
            .unwrap();
        assert_eq!(meta.total_known, 100_000);
        assert_eq!(meta.status, ExplorerSnapshotStatus::Complete);
        assert!(meta.bytes_estimate <= EXPLORER_SNAPSHOT_PER_DIR_BYTES);
        let stable = engine
            .explorer_snapshot_window_args(window_args(meta.snapshot_id, 0, 3))
            .unwrap();
        assert_eq!(stable.sort_state, ExplorerSortState::Stable);
        assert_eq!(stable.items[0].name, "file000000.txt");
        samples_ms.push(started.elapsed().as_millis());
        engine
            .explorer_snapshot_close_args(ExplorerSnapshotCloseArgs {
                snapshot_id: meta.snapshot_id,
            })
            .unwrap();
    }
    samples_ms.sort_unstable();
    let p95 = samples_ms[(samples_ms.len() * 95).div_ceil(100) - 1];
    eprintln!("EXP-18 100k enumeration+stable sort samples_ms={samples_ms:?} p95={p95}ms");
    assert!(p95 <= 2_000, "P95 {p95}ms over 2s budget");
    let (_, bytes) = engine.explorer_snapshot_bytes();
    assert!(bytes <= EXPLORER_SNAPSHOT_BUDGET_BYTES);

    // Cross-batch: truncated first batch, continue completes, and the
    // stable order is correct across the batch boundary.
    let meta = engine
        .explorer_snapshot_open_args(open_args(
            "bigdir://disk/",
            "view-batch",
            9501,
            Some(30_000),
        ))
        .unwrap();
    assert_eq!(meta.status, ExplorerSnapshotStatus::Truncated);
    assert!(meta.can_continue);
    // Over-limit continue-search path: exact lookup beyond the batch.
    let hit = engine
        .explorer_lookup_args(ExplorerLookupArgs {
            uri: "bigdir://disk/".into(),
            name: "file000001.txt".into(),
        })
        .unwrap();
    assert!(hit.found);
    let meta = engine
        .explorer_snapshot_continue_args(ExplorerSnapshotContinueArgs {
            snapshot_id: meta.snapshot_id,
            request_id: 9502,
            max_examined: Some(200_000),
        })
        .unwrap();
    assert_eq!(meta.status, ExplorerSnapshotStatus::Complete);
    assert_eq!(meta.total_known, 100_000);
    for (offset, expected) in [
        (0usize, "file000000.txt"),
        (29_999, "file029999.txt"),
        (30_000, "file030000.txt"),
        (99_999, "file099999.txt"),
    ] {
        let window = engine
            .explorer_snapshot_window_args(window_args(meta.snapshot_id, offset, 1))
            .unwrap();
        assert_eq!(window.items[0].name, expected, "offset {offset}");
    }
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp18_hung_search_occupies_only_search_bulkhead() {
    let root = std::env::temp_dir().join(format!("omniview-exp18-hung-{}", Uuid::new_v4()));
    let docs = root.join("docs");
    fs::create_dir_all(&docs).unwrap();
    fs::write(docs.join("a.txt"), b"x").unwrap();
    let slow = Arc::new(SlowDir {
        entered: AtomicBool::new(false),
        release: AtomicBool::new(false),
        ..Default::default()
    });
    let engine = Arc::new(make_engine(&root, Some(Arc::clone(&slow))));
    let started = engine
        .explorer_search_start_args(ExplorerSearchStartArgs {
            root_uri: "slowdir://disk/".into(),
            query: "a".into(),
            filter_kind: None,
            show_hidden: None,
        })
        .unwrap();
    let search_engine = Arc::clone(&engine);
    let search = std::thread::spawn(move || {
        search_engine.explorer_search_step_args(ExplorerSearchStepArgs {
            search_id: started.search_id,
        })
    });
    let deadline = Instant::now() + Duration::from_secs(10);
    while !slow.entered.load(Ordering::SeqCst) {
        assert!(Instant::now() < deadline, "search never entered provider");
        std::thread::sleep(Duration::from_millis(5));
    }
    // Hung search holds only its own bulkhead; directory scans and
    // document work proceed.
    assert_eq!(engine.explorer_search_io.counts().0, 1);
    assert_eq!(engine.explorer_io.counts().0, 0);
    let docs_uri = uri_from_local_path(&docs).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(docs_uri.as_str(), "view-docs", 9601, None))
        .unwrap();
    assert_eq!(meta.total_known, 1);
    // Release: occupancy returns to zero afterwards.
    slow.release.store(true, Ordering::SeqCst);
    let step = search.join().unwrap().unwrap();
    assert!(step.done);
    assert_eq!(engine.explorer_search_io.counts(), (0, 0));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn hung_remote_searches_leave_a_slot_to_local_ones() {
    let root = std::env::temp_dir().join(format!("omniview-search-lanes-{}", Uuid::new_v4()));
    let docs = root.join("docs");
    fs::create_dir_all(&docs).unwrap();
    fs::write(docs.join("a.txt"), b"x").unwrap();
    let slow = Arc::new(SlowDir::default());
    let engine = Arc::new(make_engine(&root, Some(Arc::clone(&slow))));
    let search = |uri: &str| {
        let search_id = engine
            .explorer_search_start_args(ExplorerSearchStartArgs {
                root_uri: uri.into(),
                query: "a".into(),
                filter_kind: None,
                show_hidden: None,
            })
            .unwrap()
            .search_id;
        let engine = Arc::clone(&engine);
        std::thread::spawn(move || {
            engine.explorer_search_step_args(ExplorerSearchStepArgs { search_id })
        })
    };
    let remote = [search("slowdir://disk/"), search("slowdir://disk/")];
    wait_until("one remote search to run and one to wait", || {
        engine.explorer_search_io.counts() == (1, 1) && slow.scans.load(Ordering::SeqCst) == 1
    });

    let local = search(uri_from_local_path(&docs).unwrap().as_str());
    let deadline = Instant::now() + Duration::from_secs(5);
    while !local.is_finished() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    let ran_alongside = local.is_finished();
    slow.release.store(true, Ordering::SeqCst);
    assert_eq!(local.join().unwrap().unwrap().hits.len(), 1);
    for step in remote {
        assert!(step.join().unwrap().unwrap().done);
    }
    assert!(ran_alongside, "a local search waited for a hung share");
    assert_eq!(engine.explorer_search_io.counts(), (0, 0));
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn a_folder_stopped_by_its_memory_budget_offers_no_continuation() {
    let root = std::env::temp_dir().join(format!("omniview-byte-cap-{}", Uuid::new_v4()));
    let engine = make_big_engine(&root, 300_000);
    let counted = engine
        .explorer_snapshot_open_args(open_args("bigdir://disk/", "count", 9701, Some(1_000)))
        .unwrap();
    assert_eq!(counted.status, ExplorerSnapshotStatus::Truncated);
    assert!(counted.can_continue);

    let full = engine
        .explorer_snapshot_continue_args(ExplorerSnapshotContinueArgs {
            snapshot_id: counted.snapshot_id,
            request_id: 9702,
            max_examined: Some(400_000),
        })
        .unwrap();
    assert_eq!(full.status, ExplorerSnapshotStatus::Truncated);
    assert!(full.total_known < 300_000);
    assert!(
        !full.can_continue,
        "scanning again would list the same items"
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn exp20_date_condition_and_unknown_pending() {
    // Date grammar (Unix seconds, matching VfsEntry.modified_at) + unknown
    // values never match and never fall back to literal filename search.
    let item = |name: &str, modified_at: Option<i64>, size_bytes: Option<u64>| ExplorerItem {
        name: name.into(),
        uri: None,
        kind: ResourceKind::File,
        is_link: false,
        size_bytes,
        modified_at,
        attrs: Default::default(),
        item_index: None,
    };
    // 2026-01-15T12:00:00Z in Unix seconds
    let jan15_noon = 1_768_478_400i64;
    assert_eq!(
        condition_matches(
            "modified:>2026-01-01",
            &item("a.txt", Some(jan15_noon), None)
        ),
        Some(true)
    );
    assert_eq!(
        condition_matches(
            "modified:<2026-01-01",
            &item("a.txt", Some(jan15_noon), None)
        ),
        Some(false)
    );
    assert_eq!(
        condition_matches(
            "modified:=2026-01-15",
            &item("a.txt", Some(jan15_noon), None)
        ),
        Some(true)
    );
    assert_eq!(
        condition_matches(
            "modified:>2026-01-15",
            &item("a.txt", Some(jan15_noon), None)
        ),
        Some(false)
    );
    assert_eq!(
        condition_matches("date:>=2026-01-15", &item("a.txt", Some(jan15_noon), None)),
        Some(true)
    );
    // Unknown modified/size: Some(false), never falling back to literal match.
    assert_eq!(
        condition_matches("modified:<2026-01-01", &item("a.txt", None, None)),
        Some(false)
    );
    assert_eq!(
        condition_matches("size:=0", &item("size:=0", None, None)),
        Some(false)
    );
    assert!(!filter_matches(
        "size:=0",
        ExplorerFilterKind::All,
        true,
        &item("size:=0", None, None)
    ));
    assert!(!filter_matches(
        "modified:<2026-01-01",
        ExplorerFilterKind::All,
        true,
        &item("modified:<2026-01-01", None, None)
    ));
    assert_eq!(
        condition_matches("size:=0", &item("a.txt", None, Some(0))),
        Some(true)
    );
    // A day sent as explicit bounds is the user's local day (EXP-33): in UTC+8,
    // 2026-01-15 runs from 14T16:00Z to 15T16:00Z.
    let (start, end) = (jan15_noon - 20 * 3_600, jan15_noon + 4 * 3_600);
    let day = |op: &str| format!("modified:{op}@{start},{end}");
    let early = item("a.txt", Some(start + 60), None);
    assert_eq!(condition_matches(&day("="), &early), Some(true));
    assert_eq!(
        condition_matches("modified:=2026-01-15", &early),
        Some(false)
    );
    assert_eq!(condition_matches(&day("<"), &early), Some(false));
    assert_eq!(
        condition_matches(&day(">"), &item("a.txt", Some(end), None)),
        Some(true)
    );
    assert_eq!(condition_matches("modified:@5,5", &early), None);
    // Invalid dates stay literal tokens (return None).
    assert_eq!(
        condition_matches(
            "modified:>2026-13-40",
            &item("a.txt", Some(jan15_noon), None)
        ),
        None
    );
    // A day missing from the calendar never becomes the next month's first day.
    for day in ["2026-02-29", "2026-04-31", "2100-02-29", "2026-01-00"] {
        let token = format!("modified:{day}");
        assert_eq!(
            condition_matches(&token, &item("a.txt", Some(jan15_noon), None)),
            None,
            "{day}"
        );
        assert!(filter_matches(
            &token,
            ExplorerFilterKind::All,
            true,
            &item(&format!("{token}.txt"), None, None)
        ));
    }
    for day in ["2024-02-29", "2000-02-29", "2026-04-30"] {
        let token = format!("modified:<{day}");
        assert!(
            condition_matches(&token, &item("a.txt", Some(0), None)).is_some(),
            "{day}"
        );
    }

    // Real local filesystem file uses Unix seconds from LocalFsProvider.
    let root = std::env::temp_dir().join(format!("omniview_exp20_real_{}", Uuid::new_v4()));
    let dir = root.join("real");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("now.txt"), b"hello").unwrap();
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-exp20-real", 2001, None))
        .unwrap();
    let query_names = |query: &str| {
        let mut args = window_args(meta.snapshot_id, 0, 10);
        args.filter_query = Some(query.to_string());
        engine
            .explorer_snapshot_window_args(args)
            .unwrap()
            .items
            .into_iter()
            .map(|i| i.name)
            .collect::<Vec<_>>()
    };
    assert_eq!(query_names("modified:>=2020-01-01"), vec!["now.txt"]);
    assert!(query_names("modified:<2000-01-01").is_empty());
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn slice3_compiled_filter_and_filter_only_fast_path() {
    let item = |name: &str, size_bytes: Option<u64>, modified_at: Option<i64>| ExplorerItem {
        name: name.into(),
        uri: None,
        kind: ResourceKind::File,
        is_link: false,
        size_bytes,
        modified_at,
        attrs: Default::default(),
        item_index: None,
    };

    let cases = [
        (
            "ext:rs",
            ExplorerFilterKind::All,
            true,
            item("main.RS", Some(10), None),
            true,
        ),
        (
            "ext:png,jpg",
            ExplorerFilterKind::All,
            true,
            item("photo.JPEG", Some(10), None),
            false,
        ),
        (
            "*.md",
            ExplorerFilterKind::All,
            true,
            item("README.md", Some(10), None),
            true,
        ),
        (
            "\"size:=0\"",
            ExplorerFilterKind::All,
            true,
            item("size:=0", None, None),
            true,
        ),
        (
            "size:=0",
            ExplorerFilterKind::All,
            true,
            item("size:=0", None, None),
            false,
        ),
        (
            "modified:<2026-01-01",
            ExplorerFilterKind::All,
            true,
            item("a.txt", Some(10), None),
            false,
        ),
    ];
    for (query, kind, show_hidden, it, expected) in cases {
        let compiled = CompiledFilter::compile(query, kind, show_hidden);
        assert_eq!(
            compiled.matches(&it),
            expected,
            "compiled mismatch for {query}"
        );
        assert_eq!(
            filter_matches(query, kind, show_hidden, &it),
            expected,
            "filter_matches mismatch for {query}"
        );
    }

    // Filter-only fast path on Stable snapshot preserves sort order and restores on clear.
    let root = std::env::temp_dir().join(format!("omniview_slice3_fast_{}", Uuid::new_v4()));
    let dir = root.join("d");
    fs::create_dir_all(&dir).unwrap();
    for name in ["alpha.txt", "beta.rs", "gamma.txt", "delta.md"] {
        fs::write(dir.join(name), name.as_bytes()).unwrap();
    }
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-s3-fast", 3001, None))
        .unwrap();
    let mut sort_args = window_args(meta.snapshot_id, 0, 10);
    sort_args.apply_sort = Some(true);
    sort_args.sort_key = Some(ExplorerSortKey::Name);
    sort_args.sort_desc = Some(true);
    let initial = engine.explorer_snapshot_window_args(sort_args).unwrap();
    assert_eq!(initial.sort_state, ExplorerSortState::Stable);
    let all_names: Vec<_> = initial.items.iter().map(|i| i.name.as_str()).collect();
    assert_eq!(
        all_names,
        vec!["gamma.txt", "delta.md", "beta.rs", "alpha.txt"]
    );

    let mut filtered_args = window_args(meta.snapshot_id, 0, 10);
    filtered_args.filter_query = Some("ext:txt".into());
    let filtered = engine.explorer_snapshot_window_args(filtered_args).unwrap();
    assert_eq!(filtered.view_total, 2);
    assert_eq!(
        filtered
            .items
            .iter()
            .map(|i| i.name.as_str())
            .collect::<Vec<_>>(),
        vec!["gamma.txt", "alpha.txt"]
    );

    let mut cleared_args = window_args(meta.snapshot_id, 0, 10);
    cleared_args.filter_query = Some(String::new());
    let cleared = engine.explorer_snapshot_window_args(cleared_args).unwrap();
    assert_eq!(cleared.view_total, 4);
    assert_eq!(
        cleared
            .items
            .iter()
            .map(|i| i.name.as_str())
            .collect::<Vec<_>>(),
        all_names
    );
    let _ = fs::remove_dir_all(&root);
}

#[test]
fn slice3_folders_only_and_budget_early_stop() {
    let root = std::env::temp_dir().join(format!("omniview_slice3_fo_{}", Uuid::new_v4()));
    let dir = root.join("mixed");
    fs::create_dir_all(dir.join("dir_a")).unwrap();
    fs::create_dir_all(dir.join("dir_b")).unwrap();
    fs::write(dir.join("file1.txt"), b"1").unwrap();
    fs::write(dir.join("file2.txt"), b"2").unwrap();
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let mut args = open_args(dir_uri.as_str(), "view-s3-fo", 3002, None);
    args.folders_only = Some(true);
    let meta = engine.explorer_snapshot_open_args(args).unwrap();
    assert_eq!(meta.total_known, 2);
    let win = engine
        .explorer_snapshot_window_args(window_args(meta.snapshot_id, 0, 10))
        .unwrap();
    let mut names: Vec<_> = win.items.iter().map(|i| i.name.as_str()).collect();
    names.sort();
    assert_eq!(names, vec!["dir_a", "dir_b"]);
    let _ = fs::remove_dir_all(&root);

    // Budget early stop: provider counts how many times callback is invoked.
    struct CountingBigProvider {
        calls: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl VfsProvider for CountingBigProvider {
        fn scheme(&self) -> &'static str {
            "countbig"
        }
        fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
            Ok(VfsEntry {
                uri: uri.clone(),
                parent_uri: None,
                name: "big".into(),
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
            max_children: usize,
            cancel: &CancelToken,
            visit: &mut dyn FnMut(DirChild<'_>),
        ) -> Result<DirScan, AppError> {
            let limit = max_children.min(200_000);
            let long_suffix = "x".repeat(120);
            for i in 0..limit {
                if cancel.is_cancelled() {
                    return Err(AppError::internal("cancelled"));
                }
                self.calls.fetch_add(1, Ordering::SeqCst);
                let name = format!("item_{i:06}_{long_suffix}.txt");
                visit(DirChild {
                    name: &name,
                    kind: ResourceKind::File,
                    is_link: false,
                    size_bytes: Some(1),
                    modified_at: None,
                    attrs: Default::default(),
                });
            }
            Ok(DirScan {
                truncated: false,
                skipped: 0,
                examined: limit as u64,
            })
        }
        fn open_read(&self, _uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
            Err(AppError::internal("unsupported countbig"))
        }
    }
    struct CountHost {
        root: PathBuf,
        calls: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl PlatformHost for CountHost {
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
            "count-device"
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
            vec![Box::new(CountingBigProvider {
                calls: Arc::clone(&self.calls),
            })]
        }
    }
    let root2 = std::env::temp_dir().join(format!("omniview_slice3_bgt_{}", Uuid::new_v4()));
    let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let host: Arc<dyn PlatformHost> = Arc::new(CountHost {
        root: root2.clone(),
        calls: Arc::clone(&calls),
    });
    let engine2 = OmniViewEngine::builder(host, Arc::new(NullSink))
        .unwrap()
        .register_provider(Arc::new(MockProvider))
        .build();
    let meta = engine2
        .explorer_snapshot_open_args(open_args(
            "countbig://root/",
            "view-s3-bgt",
            3003,
            Some(200_000),
        ))
        .unwrap();
    assert_eq!(meta.status, ExplorerSnapshotStatus::Truncated);
    let visited = calls.load(Ordering::SeqCst);
    assert!(
        visited < 200_000,
        "expected early stop before 200k, got {visited}"
    );
    let _ = fs::remove_dir_all(&root2);
}

#[test]
fn slice3_exif_thumbnail_ff_fill_and_big_endian_short() {
    // Minimal JPEG with 0xFF fill bytes, standalone 0x01 marker (TEM), then APP1 EXIF
    // using big-endian TIFF ("MM") with SHORT (type 3) thumbnail offset & length.
    let thumb = vec![0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x02, 0xFF, 0xD9];
    let mut tiff = Vec::new();
    tiff.extend_from_slice(b"MM");
    tiff.extend_from_slice(&42u16.to_be_bytes());
    tiff.extend_from_slice(&8u32.to_be_bytes()); // IFD0 offset
                                                 // IFD0: 0 entries, next IFD = 14
    tiff.extend_from_slice(&0u16.to_be_bytes());
    tiff.extend_from_slice(&14u32.to_be_bytes());
    // IFD1 at offset 14: 2 entries (0x0201 offset SHORT, 0x0202 length SHORT)
    let thumb_offset = (14 + 2 + 24 + 4) as u16;
    let thumb_len = thumb.len() as u16;
    tiff.extend_from_slice(&2u16.to_be_bytes());
    // Tag 0x0201, type SHORT (3), count 1, value in upper 2 bytes of BE 4-byte field
    tiff.extend_from_slice(&0x0201u16.to_be_bytes());
    tiff.extend_from_slice(&3u16.to_be_bytes());
    tiff.extend_from_slice(&1u32.to_be_bytes());
    tiff.extend_from_slice(&thumb_offset.to_be_bytes());
    tiff.extend_from_slice(&0u16.to_be_bytes());
    // Tag 0x0202, type SHORT (3), count 1, value in upper 2 bytes
    tiff.extend_from_slice(&0x0202u16.to_be_bytes());
    tiff.extend_from_slice(&3u16.to_be_bytes());
    tiff.extend_from_slice(&1u32.to_be_bytes());
    tiff.extend_from_slice(&thumb_len.to_be_bytes());
    tiff.extend_from_slice(&0u16.to_be_bytes());
    tiff.extend_from_slice(&0u32.to_be_bytes()); // next IFD
    assert_eq!(tiff.len(), thumb_offset as usize);
    tiff.extend_from_slice(&thumb);

    let mut app1 = Vec::new();
    app1.extend_from_slice(b"Exif\0\0");
    app1.extend_from_slice(&tiff);
    let app1_len = (app1.len() + 2) as u16;

    let mut jpeg = Vec::new();
    jpeg.extend_from_slice(&[0xFF, 0xD8]); // SOI
    jpeg.extend_from_slice(&[0xFF, 0xFF, 0x01]); // fill + standalone TEM
    jpeg.extend_from_slice(&[0xFF, 0xFF, 0xE1]); // fill + APP1
    jpeg.extend_from_slice(&app1_len.to_be_bytes());
    jpeg.extend_from_slice(&app1);
    jpeg.extend_from_slice(&[0xFF, 0xDA, 0x00, 0x02]); // SOS

    assert_eq!(extract_exif_thumbnail(&jpeg), Some(thumb));
}

#[test]
fn slice3_search_cancel_stops_in_scan_and_cleans_up() {
    let root = std::env::temp_dir().join(format!("omniview_slice3_sc_{}", Uuid::new_v4()));
    let entered = Arc::new(AtomicBool::new(false));
    let cancelled_seen = Arc::new(AtomicBool::new(false));

    struct SlowSearchProvider {
        entered: Arc<AtomicBool>,
        cancelled_seen: Arc<AtomicBool>,
    }
    impl VfsProvider for SlowSearchProvider {
        fn scheme(&self) -> &'static str {
            "slowsrch"
        }
        fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
            Ok(VfsEntry {
                uri: uri.clone(),
                parent_uri: None,
                name: "s".into(),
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
            self.entered.store(true, Ordering::SeqCst);
            let deadline = Instant::now() + Duration::from_secs(10);
            while Instant::now() < deadline {
                if cancel.is_cancelled() {
                    self.cancelled_seen.store(true, Ordering::SeqCst);
                    return Err(AppError::internal("cancelled"));
                }
                std::thread::sleep(Duration::from_millis(5));
            }
            Ok(DirScan {
                truncated: false,
                skipped: 0,
                examined: 0,
            })
        }
        fn open_read(&self, _uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
            Err(AppError::internal("unsupported slowsrch"))
        }
    }
    struct SrchHost {
        root: PathBuf,
        entered: Arc<AtomicBool>,
        cancelled_seen: Arc<AtomicBool>,
    }
    impl PlatformHost for SrchHost {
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
            "srch-device"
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
            vec![Box::new(SlowSearchProvider {
                entered: Arc::clone(&self.entered),
                cancelled_seen: Arc::clone(&self.cancelled_seen),
            })]
        }
    }

    let host: Arc<dyn PlatformHost> = Arc::new(SrchHost {
        root: root.clone(),
        entered: Arc::clone(&entered),
        cancelled_seen: Arc::clone(&cancelled_seen),
    });
    let engine = Arc::new(
        OmniViewEngine::builder(host, Arc::new(NullSink))
            .unwrap()
            .register_provider(Arc::new(MockProvider))
            .build(),
    );
    let started = engine
        .explorer_search_start_args(ExplorerSearchStartArgs {
            root_uri: "slowsrch://root/".into(),
            query: "foo".into(),
            filter_kind: None,
            show_hidden: None,
        })
        .unwrap();
    let e2 = Arc::clone(&engine);
    let sid = started.search_id;
    let handle = std::thread::spawn(move || {
        e2.explorer_search_step_args(ExplorerSearchStepArgs { search_id: sid })
    });
    let wait_deadline = Instant::now() + Duration::from_secs(5);
    while !entered.load(Ordering::SeqCst) && Instant::now() < wait_deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(entered.load(Ordering::SeqCst));
    engine
        .explorer_search_cancel_args(ExplorerSearchCancelArgs { search_id: sid })
        .unwrap();
    let step_res = handle.join().unwrap();
    assert!(
        step_res.is_err() || {
            let r = step_res.unwrap();
            r.cancelled && r.done
        }
    );
    assert!(cancelled_seen.load(Ordering::SeqCst));
    let state = engine.explorer.lock().unwrap_or_else(|p| p.into_inner());
    assert!(!state.search_cancels.contains_key(&sid));
    assert!(!state.cancelled_searches.contains(&sid));
    drop(state);
    let _ = fs::remove_dir_all(&root);
}
