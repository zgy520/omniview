use crate::session::SharedThumbCache;
use crate::tile_pyramid::{
    build_cache_stamp, ByteLruCache, DecodedImagePool, SharedPreviewCache, SharedTileCache,
    MAX_GLOBAL_TILE_CACHE_BYTES, MAX_PREVIEW_CACHE_BYTES, MAX_THUMB_CACHE_BYTES,
};
use crate::{ImageSiblingItem, ImageViewerSession};
use omniview_core::{
    AppError, CancelToken, DocumentProvider, DocumentSession, OpenRequest, ProviderInvokeContext,
    ResourceHandle, ResourceUri, VfsAccessor, WorkPriority, WorkScheduler,
};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::io::Read;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const MAX_CONCURRENT_THUMB_DECODES: usize = 2;
const MAX_PREFETCH_SESSIONS: usize = 6;
const MAX_PREFETCH_URIS: usize = 4;
const PREFETCH_TTL: Duration = Duration::from_secs(120);
pub(crate) const MAX_SIBLINGS: usize = 2000;

pub(crate) struct ThumbSemaphore {
    state: Mutex<usize>,
    cv: Condvar,
    max_permits: usize,
}

impl ThumbSemaphore {
    pub(crate) fn new(max_permits: usize) -> Self {
        Self {
            state: Mutex::new(0),
            cv: Condvar::new(),
            max_permits: max_permits.max(1),
        }
    }

    pub(crate) fn acquire(
        &self,
        cancel: &omniview_core::CancelToken,
    ) -> Result<ThumbPermit<'_>, AppError> {
        let mut active = self.state.lock().unwrap_or_else(|p| p.into_inner());
        loop {
            if cancel.is_cancelled() {
                return Err(AppError::internal("thumbnail decode cancelled"));
            }
            if *active < self.max_permits {
                *active += 1;
                return Ok(ThumbPermit { sem: self });
            }
            let (guard, _) = self
                .cv
                .wait_timeout(active, Duration::from_millis(25))
                .unwrap_or_else(|p| p.into_inner());
            active = guard;
        }
    }
}

pub(crate) struct ThumbPermit<'a> {
    sem: &'a ThumbSemaphore,
}

impl Drop for ThumbPermit<'_> {
    fn drop(&mut self) {
        let mut active = self.sem.state.lock().unwrap_or_else(|p| p.into_inner());
        *active = active.saturating_sub(1);
        self.sem.cv.notify_one();
    }
}

type ImagePrefetchQueue = Arc<Mutex<VecDeque<(String, Arc<ImageViewerSession>, Instant)>>>;

#[derive(Default)]
struct PrefetchState {
    running: bool,
    pending: Option<Vec<String>>,
    cancel: Option<CancelToken>,
}

pub struct ImageViewerProvider {
    vfs: Option<Arc<dyn VfsAccessor>>,
    scheduler: Option<Arc<WorkScheduler>>,
    prefetch_cache: ImagePrefetchQueue,
    prefetch_state: Arc<Mutex<PrefetchState>>,
    thumb_cache: SharedThumbCache,
    preview_cache: SharedPreviewCache,
    tile_cache: SharedTileCache,
    decoded_pool: Arc<DecodedImagePool>,
    thumb_semaphore: Arc<ThumbSemaphore>,
}

impl ImageViewerProvider {
    pub fn new(vfs: Option<Arc<dyn VfsAccessor>>) -> Self {
        Self {
            vfs,
            scheduler: None,
            prefetch_cache: Arc::new(Mutex::new(VecDeque::with_capacity(MAX_PREFETCH_SESSIONS))),
            prefetch_state: Arc::new(Mutex::new(PrefetchState::default())),
            thumb_cache: Arc::new(Mutex::new(ByteLruCache::new(MAX_THUMB_CACHE_BYTES))),
            preview_cache: Arc::new(Mutex::new(ByteLruCache::new(MAX_PREVIEW_CACHE_BYTES))),
            tile_cache: Arc::new(Mutex::new(ByteLruCache::new(MAX_GLOBAL_TILE_CACHE_BYTES))),
            decoded_pool: Arc::new(DecodedImagePool::default()),
            thumb_semaphore: Arc::new(ThumbSemaphore::new(MAX_CONCURRENT_THUMB_DECODES)),
        }
    }

    pub fn with_scheduler(mut self, scheduler: Arc<WorkScheduler>) -> Self {
        self.scheduler = Some(scheduler);
        self
    }

    pub fn prefetch(&self, uris: Vec<String>) {
        let Some(vfs) = self.vfs.as_ref().map(Arc::clone) else {
            return;
        };
        // Global single-flight: at most one prefetch worker thread exists.
        // A new request cancels the in-flight batch and replaces any queued
        // batch (latest navigation wins); it never spawns another thread.
        let should_spawn = {
            let mut state = self
                .prefetch_state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(prev) = state.cancel.take() {
                prev.cancel();
            }
            state.pending = Some(uris);
            if state.running {
                false
            } else {
                state.running = true;
                true
            }
        };
        if !should_spawn {
            return;
        }
        let state = Arc::clone(&self.prefetch_state);
        let state_on_err = Arc::clone(&self.prefetch_state);
        let cache = Arc::clone(&self.prefetch_cache);
        let thumb_cache = Arc::clone(&self.thumb_cache);
        let preview_cache = Arc::clone(&self.preview_cache);
        let tile_cache = Arc::clone(&self.tile_cache);
        let decoded_pool = Arc::clone(&self.decoded_pool);
        let thumb_semaphore = Arc::clone(&self.thumb_semaphore);
        let worker_job = move || loop {
            let (uris, cancel) = {
                let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
                match guard.pending.take() {
                    Some(uris) => {
                        let cancel = CancelToken::new();
                        guard.cancel = Some(cancel.clone());
                        (uris, cancel)
                    }
                    None => {
                        guard.running = false;
                        guard.cancel = None;
                        return;
                    }
                }
            };
            // Expire stale prefetched sessions (TTL) before adding more.
            {
                let mut guard = cache.lock().unwrap_or_else(|p| p.into_inner());
                guard.retain(|(_, _, at)| at.elapsed() < PREFETCH_TTL);
            }
            let mut warm_targets: Vec<Arc<ImageViewerSession>> = Vec::new();
            let mut seen: Vec<String> = Vec::new();
            for raw in uris.into_iter().take(MAX_PREFETCH_URIS) {
                if cancel.is_cancelled() {
                    break;
                }
                let Ok(uri) = ResourceUri::parse(&raw) else {
                    continue;
                };
                if seen.iter().any(|u| u == uri.as_str()) {
                    continue;
                }
                seen.push(uri.as_str().to_string());
                let existing = {
                    let guard = cache.lock().unwrap_or_else(|p| p.into_inner());
                    guard
                        .iter()
                        .find(|(u, _, at)| u == uri.as_str() && at.elapsed() < PREFETCH_TTL)
                        .map(|(_, s, _)| Arc::clone(s))
                };
                if let Some(session) = existing {
                    if warm_targets.is_empty() && session.info().is_tiled {
                        warm_targets.push(session);
                    }
                    continue;
                }
                let Ok(handle) = vfs.open_read(&uri) else {
                    continue;
                };
                let Some(mime_or_ext) = sniff_image_handle(handle.as_ref()) else {
                    continue;
                };
                if cancel.is_cancelled() {
                    break;
                }
                let handle_arc: Arc<dyn ResourceHandle> = Arc::from(handle);
                if let Ok(mut session) = ImageViewerSession::open(handle_arc, &mime_or_ext) {
                    session.set_vfs(Arc::clone(&vfs));
                    session.set_thumb_cache(Arc::clone(&thumb_cache));
                    session.set_preview_cache(Arc::clone(&preview_cache));
                    session.set_tile_cache(Arc::clone(&tile_cache));
                    session.set_decoded_pool(Arc::clone(&decoded_pool));
                    session.set_thumb_semaphore(Arc::clone(&thumb_semaphore));
                    let session_arc = Arc::new(session);
                    {
                        let mut guard = cache.lock().unwrap_or_else(|p| p.into_inner());
                        guard.retain(|(u, _, at)| u != uri.as_str() && at.elapsed() < PREFETCH_TTL);
                        while guard.len() >= MAX_PREFETCH_SESSIONS {
                            guard.pop_front();
                        }
                        guard.push_back((
                            uri.as_str().to_string(),
                            Arc::clone(&session_arc),
                            Instant::now(),
                        ));
                    }
                    if warm_targets.is_empty() && session_arc.info().is_tiled {
                        warm_targets.push(session_arc);
                    }
                }
            }
            for session in warm_targets {
                if cancel.is_cancelled() {
                    break;
                }
                let _ = session.warm_preview_ephemeral_cancellable(&cancel);
            }
        };
        if let Some(scheduler) = &self.scheduler {
            if scheduler
                .submit(WorkPriority::Prefetch, worker_job)
                .is_err()
            {
                let mut guard = state_on_err.lock().unwrap_or_else(|p| p.into_inner());
                guard.running = false;
                guard.pending = None;
                guard.cancel = None;
            }
        } else {
            std::thread::spawn(worker_job);
        }
    }
    pub fn prefetch_args(&self, args: ImagePrefetchArgs) -> Result<(), AppError> {
        self.prefetch(args.uris);
        Ok(())
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ImagePrefetchArgs {
    pub uris: Vec<String>,
}

impl ImagePrefetchArgs {
    pub const ACTION: &'static str = "image.prefetch";
}

impl DocumentProvider for ImageViewerProvider {
    fn id(&self) -> &'static str {
        "omniview.viewer.image"
    }

    fn viewer_kind(&self) -> &'static str {
        "image"
    }

    fn sniff_magic(&self, header: &[u8], _ext: Option<&str>) -> Option<String> {
        sniff_image_magic(header)
    }

    fn match_extension(&self, ext: &str) -> Option<String> {
        match_image_ext(ext)
    }

    fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
        let current_stamp = build_cache_stamp(req.handle.as_ref());
        let cached = {
            let mut cache = self
                .prefetch_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            cache.retain(|(_, _, at)| at.elapsed() < PREFETCH_TTL);
            cache
                .iter()
                .position(|(u, _, _)| u == req.uri.as_str())
                .and_then(|pos| {
                    let entry = cache.remove(pos)?;
                    if entry.1.cache_stamp() == current_stamp {
                        cache.push_back((entry.0, Arc::clone(&entry.1), Instant::now()));
                        Some(entry.1)
                    } else {
                        None
                    }
                })
        };
        let session = match cached {
            Some(s) => s,
            None => {
                let mut opened =
                    ImageViewerSession::open(Arc::clone(&req.handle), req.mime_or_ext)?;
                if let Some(vfs) = &self.vfs {
                    opened.set_vfs(Arc::clone(vfs));
                }
                opened.set_thumb_cache(Arc::clone(&self.thumb_cache));
                opened.set_preview_cache(Arc::clone(&self.preview_cache));
                opened.set_tile_cache(Arc::clone(&self.tile_cache));
                opened.set_decoded_pool(Arc::clone(&self.decoded_pool));
                opened.set_thumb_semaphore(Arc::clone(&self.thumb_semaphore));
                Arc::new(opened)
            }
        };
        Ok(session)
    }

    fn invoke_provider(
        &self,
        action: &str,
        payload: serde_json::Value,
        _ctx: &ProviderInvokeContext,
    ) -> Result<serde_json::Value, AppError> {
        match action {
            ImagePrefetchArgs::ACTION => {
                let args: ImagePrefetchArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid image.prefetch: {e}")))?;
                self.prefetch_args(args)?;
                Ok(serde_json::Value::Null)
            }
            _ => Err(AppError::unsupported_action("image", action)),
        }
    }

    fn trim_memory(&self) {
        {
            let mut state = self
                .prefetch_state
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(cancel) = state.cancel.take() {
                cancel.cancel();
            }
            state.pending = None;
        }
        self.prefetch_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.thumb_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.preview_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.tile_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.decoded_pool.clear();
    }
}

pub(crate) fn sniff_image_magic(header: &[u8]) -> Option<String> {
    if header.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return Some("png".into());
    }
    if header.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("jpeg".into());
    }
    if header.starts_with(b"GIF87a") || header.starts_with(b"GIF89a") {
        return Some("gif".into());
    }
    if header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP" {
        return Some("webp".into());
    }
    if header.starts_with(b"BM") && header.len() >= 14 {
        return Some("bmp".into());
    }
    if header.starts_with(&[0x49, 0x49, 0x2A, 0x00])
        || header.starts_with(&[0x4D, 0x4D, 0x00, 0x2A])
    {
        return Some("tiff".into());
    }
    if header.starts_with(&[0x00, 0x00, 0x01, 0x00]) && header.len() >= 6 {
        return Some("ico".into());
    }
    if is_avif_header(header) {
        return Some("avif".into());
    }
    None
}

pub(crate) fn is_avif_header(header: &[u8]) -> bool {
    if header.len() < 12 || &header[4..8] != b"ftyp" {
        return false;
    }
    let box_size = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
    let scan_end = box_size.max(12).min(header.len());
    let major = &header[8..12];
    if major == b"avif" || major == b"avis" {
        return true;
    }
    let mut pos = 16usize;
    while pos + 4 <= scan_end {
        let brand = &header[pos..pos + 4];
        if brand == b"avif" || brand == b"avis" {
            return true;
        }
        pos += 4;
    }
    false
}

pub(crate) fn match_image_ext(ext: &str) -> Option<String> {
    match ext {
        "svg" => Some("svg".into()),
        "png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "tiff" | "tif" | "ico" | "avif" => {
            Some(ext.to_string())
        }
        _ => None,
    }
}

pub(crate) fn is_supported_image_name(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else {
        return false;
    };
    match_image_ext(&ext.to_ascii_lowercase()).is_some()
}

fn sniff_image_handle(handle: &dyn ResourceHandle) -> Option<String> {
    let mut reader = handle.open_reader().ok()?;
    let mut buf = [0u8; 32];
    let n = reader.read(&mut buf).ok()?;
    if let Some(m) = sniff_image_magic(&buf[..n]) {
        return Some(m);
    }
    let path_part = handle.uri().as_str().split(['?', '#']).next()?;
    let last_seg = path_part.rsplit('/').next()?;
    let (_, ext) = last_seg.rsplit_once('.')?;
    match_image_ext(&ext.to_ascii_lowercase())
}

pub(crate) fn list_siblings_via_vfs(
    vfs: &dyn VfsAccessor,
    uri: &ResourceUri,
) -> Result<Vec<ImageSiblingItem>, AppError> {
    let entry = vfs.stat(uri)?;
    let Some(parent_uri) = entry.parent_uri else {
        return Ok(vec![ImageSiblingItem {
            uri: uri.as_str().to_string(),
            display_name: entry.name,
            size_bytes: entry.size_bytes,
            modified_at: entry.modified_at,
        }]);
    };
    let entries = vfs.list_dir(&parent_uri)?;
    let mut siblings: Vec<ImageSiblingItem> = entries
        .into_iter()
        .filter(|e| e.kind == omniview_core::ResourceKind::File && is_supported_image_name(&e.name))
        .map(|e| ImageSiblingItem {
            uri: e.uri.as_str().to_string(),
            display_name: e.name,
            size_bytes: e.size_bytes,
            modified_at: e.modified_at,
        })
        .collect();
    // Directory listings are bounded, so in a very large folder the open image can sort
    // past the cut. Keep it listed at its sorted position: an image must always find
    // itself among its siblings, otherwise stepping from it silently stops working.
    if is_supported_image_name(&entry.name) && !siblings.iter().any(|s| s.uri == uri.as_str()) {
        let pos = siblings.partition_point(|s| s.display_name.as_str() < entry.name.as_str());
        siblings.insert(
            pos,
            ImageSiblingItem {
                uri: uri.as_str().to_string(),
                display_name: entry.name.clone(),
                size_bytes: entry.size_bytes,
                modified_at: entry.modified_at,
            },
        );
    }
    siblings = cap_siblings(siblings, uri.as_str());
    if siblings.is_empty() {
        siblings.push(ImageSiblingItem {
            uri: uri.as_str().to_string(),
            display_name: entry.name,
            size_bytes: entry.size_bytes,
            modified_at: entry.modified_at,
        });
    }
    Ok(siblings)
}

/// Bound the sibling list returned over IPC: keep a window of at most
/// MAX_SIBLINGS entries centred on the current image.
pub(crate) fn cap_siblings(
    siblings: Vec<ImageSiblingItem>,
    current_uri: &str,
) -> Vec<ImageSiblingItem> {
    if siblings.len() <= MAX_SIBLINGS {
        return siblings;
    }
    let idx = siblings
        .iter()
        .position(|s| s.uri == current_uri)
        .unwrap_or(0);
    let half = MAX_SIBLINGS / 2;
    let start = idx.saturating_sub(half).min(siblings.len() - MAX_SIBLINGS);
    siblings[start..start + MAX_SIBLINGS].to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat};
    use omniview_core::ReadSeek;
    use std::io::Cursor;
    use std::path::Path;

    struct MemHandle {
        uri: ResourceUri,
        bytes: Arc<Vec<u8>>,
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
            Ok(Box::new(Cursor::new(self.bytes.as_ref().clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.as_ref().clone())))
        }
    }

    #[test]
    fn open_retains_prefetched_session_in_cache_for_back_navigation() {
        let img = DynamicImage::new_rgb8(64, 64);
        let mut png = Vec::new();
        img.write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
            .expect("png");
        let uri = ResourceUri::parse("file:///D:/photos/a.png").unwrap();
        let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: uri.clone(),
            bytes: Arc::new(png),
        });
        let provider = ImageViewerProvider::new(None);
        let mut session = ImageViewerSession::open(Arc::clone(&handle), "png").expect("open");
        session.set_thumb_cache(Arc::clone(&provider.thumb_cache));
        let session_arc = Arc::new(session);
        {
            let mut guard = provider.prefetch_cache.lock().unwrap();
            guard.push_back((
                uri.as_str().to_string(),
                Arc::clone(&session_arc),
                Instant::now(),
            ));
        }

        let req = OpenRequest {
            uri: &uri,
            display_name: "a.png",
            mime_or_ext: "png",
            handle,
        };
        let first = provider.open(&req).expect("first open");
        let second = provider.open(&req).expect("second open");
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(provider.prefetch_cache.lock().unwrap().len(), 1);
    }
    #[test]
    fn cap_siblings_keeps_window_centred_on_current() {
        let items: Vec<ImageSiblingItem> = (0..5000)
            .map(|i| ImageSiblingItem {
                uri: format!("file:///D:/album/{i:04}.jpg"),
                display_name: format!("{i:04}.jpg"),
                size_bytes: Some(1),
                modified_at: None,
            })
            .collect();
        let capped = cap_siblings(items, "file:///D:/album/4000.jpg");
        assert_eq!(capped.len(), MAX_SIBLINGS);
        assert!(capped.iter().any(|s| s.uri == "file:///D:/album/4000.jpg"));
    }

    /// A directory whose bounded listing stops after `listed` names.
    struct TruncatedDirVfs {
        dir: ResourceUri,
        listed: Vec<&'static str>,
    }

    impl TruncatedDirVfs {
        fn entry(&self, name: &str) -> omniview_core::VfsEntry {
            omniview_core::VfsEntry {
                uri: ResourceUri::parse(&format!("{}{name}", self.dir.as_str())).unwrap(),
                parent_uri: Some(self.dir.clone()),
                name: name.to_string(),
                kind: omniview_core::ResourceKind::File,
                size_bytes: Some(name.len() as u64),
                modified_at: Some(7),
            }
        }
    }

    impl VfsAccessor for TruncatedDirVfs {
        fn stat(&self, uri: &ResourceUri) -> Result<omniview_core::VfsEntry, AppError> {
            let name = uri.as_str().rsplit('/').next().unwrap_or_default();
            Ok(self.entry(name))
        }
        fn list_dir(&self, _dir: &ResourceUri) -> Result<Vec<omniview_core::VfsEntry>, AppError> {
            Ok(self.listed.iter().map(|name| self.entry(name)).collect())
        }
        fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
            Err(AppError::invalid_uri(uri.as_str()))
        }
    }

    #[test]
    fn open_image_stays_among_its_siblings_when_the_directory_listing_is_cut_short() {
        let vfs = TruncatedDirVfs {
            dir: ResourceUri::parse("file:///D:/album/").unwrap(),
            listed: vec!["a.png", "c.png", "notes.txt", "e.png"],
        };
        let names = |uri: &str| -> Vec<String> {
            list_siblings_via_vfs(&vfs, &ResourceUri::parse(uri).unwrap())
                .unwrap()
                .into_iter()
                .map(|s| s.display_name)
                .collect()
        };

        // Listed image: unchanged, non-images filtered out, no duplicate of the open file.
        assert_eq!(names("file:///D:/album/c.png"), ["a.png", "c.png", "e.png"]);
        // Images the bounded listing dropped are put back at their sorted position.
        assert_eq!(
            names("file:///D:/album/z.png"),
            ["a.png", "c.png", "e.png", "z.png"]
        );
        assert_eq!(
            names("file:///D:/album/d.png"),
            ["a.png", "c.png", "d.png", "e.png"]
        );
        assert_eq!(
            names("file:///D:/album/0.png"),
            ["0.png", "a.png", "c.png", "e.png"]
        );
        // A document that is an image only by content (not by name) is not added to a
        // list that is defined by file names.
        assert_eq!(
            names("file:///D:/album/photo.dat"),
            ["a.png", "c.png", "e.png"]
        );

        let reinserted =
            list_siblings_via_vfs(&vfs, &ResourceUri::parse("file:///D:/album/z.png").unwrap())
                .unwrap();
        let z = reinserted.last().unwrap();
        assert_eq!(z.uri, "file:///D:/album/z.png");
        assert_eq!((z.size_bytes, z.modified_at), (Some(5), Some(7)));
    }

    #[test]
    fn provider_concurrent_first_tiles_after_preview_complete_and_trim_cleanly() {
        use omniview_core::{EngineEvent, EventSink, InvokeContext};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::{mpsc, Barrier};

        struct DummySink;
        impl EventSink for DummySink {
            fn emit(&self, _: EngineEvent) {}
        }

        struct CountingMemHandle {
            uri: ResourceUri,
            bytes: Arc<Vec<u8>>,
            reads: Arc<AtomicUsize>,
        }

        impl ResourceHandle for CountingMemHandle {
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
                self.reads.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(Cursor::new(self.bytes.as_ref().clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                self.reads.fetch_add(1, Ordering::SeqCst);
                Ok(Box::new(Cursor::new(self.bytes.as_ref().clone())))
            }
        }

        let img = DynamicImage::new_rgb8(4200, 4100);
        let mut png = Vec::new();
        img.write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
            .expect("png");
        let uri = ResourceUri::parse("file:///D:/photos/tiled_concurrent.png").unwrap();
        let reads = Arc::new(AtomicUsize::new(0));
        let handle: Arc<dyn ResourceHandle> = Arc::new(CountingMemHandle {
            uri: uri.clone(),
            bytes: Arc::new(png),
            reads: Arc::clone(&reads),
        });

        let provider = ImageViewerProvider::new(None);
        let req = OpenRequest {
            uri: &uri,
            display_name: "tiled_concurrent.png",
            mime_or_ext: "png",
            handle,
        };
        let session = provider.open(&req).expect("open tiled image");
        let sink: Arc<dyn EventSink> = Arc::new(DummySink);

        let preview_ctx = InvokeContext {
            doc_id: 1,
            doc_uri: &uri,
            request_id: 1,
            cancel: CancelToken::new(),
            sink: Arc::clone(&sink),
        };
        let preview = session
            .as_asset_provider()
            .expect("asset provider")
            .read_asset("preview", None, &preview_ctx)
            .expect("preview");
        assert_eq!(preview.mime, "image/png");
        assert!(preview.bytes.starts_with(b"\x89PNG\r\n\x1a\n"));

        reads.store(0, Ordering::SeqCst);

        let paths = ["tile/0/0/0", "tile/0/1/0", "tile/1/0/0"];
        let barrier = Arc::new(Barrier::new(paths.len()));
        let (tx, rx) = mpsc::channel();
        let mut handles = Vec::with_capacity(paths.len());

        for (idx, sub_path) in paths.into_iter().enumerate() {
            let session = Arc::clone(&session);
            let uri = uri.clone();
            let sink = Arc::clone(&sink);
            let barrier = Arc::clone(&barrier);
            let tx = tx.clone();
            handles.push(std::thread::spawn(move || {
                let ctx = InvokeContext {
                    doc_id: 1,
                    doc_uri: &uri,
                    request_id: (idx as u64) + 2,
                    cancel: CancelToken::new(),
                    sink,
                };
                barrier.wait();
                let res = session
                    .as_asset_provider()
                    .expect("asset provider")
                    .read_asset(sub_path, None, &ctx);
                let _ = tx.send((sub_path, res));
            }));
        }
        drop(tx);

        for idx in 0..3 {
            let (sub_path, res) = rx
                .recv_timeout(Duration::from_secs(15))
                .unwrap_or_else(|e| {
                    panic!("provider tile request {idx} timed out (possible deadlock): {e}")
                });
            let payload = res.unwrap_or_else(|e| panic!("{sub_path} failed: {e}"));
            assert_eq!(payload.mime, "image/png");
            assert!(payload.bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
        }
        for handle in handles {
            handle.join().expect("thread join");
        }

        assert_eq!(reads.load(Ordering::SeqCst), 1);

        drop(session);
        provider.trim_memory();
        assert_eq!(provider.decoded_pool.total_bytes(), 0);
        assert_eq!(provider.decoded_pool.entry_count(), 0);
    }
}
