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
    fs::write(dir.join(".hidden.txt"), b"x").unwrap();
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
    let engine = make_engine(&root, None);
    let dir_uri = uri_from_local_path(&dir).unwrap();
    let meta = engine
        .explorer_snapshot_open_args(open_args(dir_uri.as_str(), "view-thumb", 1313, None))
        .unwrap();
    let window = engine
        .explorer_snapshot_window_args(window_args(meta.snapshot_id, 0, 10))
        .unwrap();
    let index_of = |name: &str| window.items.iter().position(|i| i.name == name).unwrap();
    let png = engine
        .read_explorer_thumbnail(meta.snapshot_id, index_of("a.png"))
        .unwrap();
    assert_eq!(png.mime, "image/png");
    let jpg = engine
        .read_explorer_thumbnail(meta.snapshot_id, index_of("d.jpg"))
        .unwrap();
    assert_eq!(jpg.bytes.as_ref(), thumb, "EXIF embedded thumb preferred");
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
    let engine = make_engine(&root, None);
    let root_uri = uri_from_local_path(&docs).unwrap();
    let started = engine
        .explorer_search_start_args(ExplorerSearchStartArgs {
            root_uri: root_uri.as_str().to_string(),
            query: "report".into(),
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
    });
    let engine = Arc::new(make_engine(&root, Some(Arc::clone(&slow))));
    let started = engine
        .explorer_search_start_args(ExplorerSearchStartArgs {
            root_uri: "slowdir://disk/".into(),
            query: "a".into(),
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
fn exp20_date_condition_and_unknown_pending() {
    // Date grammar + unknown values are pending, never zero/epoch.
    let item = |modified_at: Option<i64>, size_bytes: Option<u64>| ExplorerItem {
        name: "a.txt".into(),
        uri: None,
        kind: ResourceKind::File,
        is_link: false,
        size_bytes,
        modified_at,
        attrs: Default::default(),
    };
    // 2026-01-15T12:00:00Z
    let jan15_noon = 1_768_478_400_000i64;
    assert_eq!(
        condition_matches("modified:>2026-01-01", &item(Some(jan15_noon), None)),
        Some(true)
    );
    assert_eq!(
        condition_matches("modified:<2026-01-01", &item(Some(jan15_noon), None)),
        Some(false)
    );
    assert_eq!(
        condition_matches("modified:=2026-01-15", &item(Some(jan15_noon), None)),
        Some(true)
    );
    assert_eq!(
        condition_matches("date:>=2026-01-15", &item(Some(jan15_noon), None)),
        Some(true)
    );
    // Unknown modified/size: pending (None), not epoch/zero matches.
    assert_eq!(
        condition_matches("modified:<2026-01-01", &item(None, None)),
        None
    );
    assert_eq!(condition_matches("size:=0", &item(None, None)), None);
    assert_eq!(
        condition_matches("size:=0", &item(None, Some(0))),
        Some(true)
    );
    // Invalid dates stay literal tokens.
    assert_eq!(
        condition_matches("modified:>2026-13-40", &item(Some(jan15_noon), None)),
        None
    );
}
