use crate::psd_preview::is_psd_extension;
use crate::raw_preview::is_raw_extension;
use crate::session::SharedThumbCache;
use crate::siblings::SiblingDirectory;
use crate::tile_pyramid::{
    build_cache_stamp, ByteLruCache, DecodedImagePool, SharedPreviewCache, SharedTileCache,
    MAX_GLOBAL_TILE_CACHE_BYTES, MAX_PREVIEW_CACHE_BYTES, MAX_THUMB_CACHE_BYTES,
};
use crate::ImageViewerSession;
use omniview_core::{
    AppError, AssetPayload, CancelToken, CollationService, DocumentProvider, DocumentSession,
    OpenRequest, ProviderInvokeContext, ResourceHandle, ResourceUri, VfsAccessor, WorkPriority,
    WorkScheduler,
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
    /// The order of the images in the directory looked at last; needs a VFS to list it.
    siblings: Option<Arc<SiblingDirectory>>,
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
        let siblings = vfs.as_ref().map(|vfs| {
            Arc::new(SiblingDirectory::new(
                Arc::clone(vfs),
                Arc::new(CollationService::fallback_only()),
            ))
        });
        Self {
            vfs,
            scheduler: None,
            siblings,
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

    /// Orders image names by the rules of a language where the platform knows them.
    pub fn with_collation(mut self, collation: Arc<CollationService>) -> Self {
        self.siblings = self
            .vfs
            .as_ref()
            .map(|vfs| Arc::new(SiblingDirectory::new(Arc::clone(vfs), collation)));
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
        let siblings = self.siblings.clone();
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
                    if let Some(siblings) = &siblings {
                        session.set_siblings(Arc::clone(siblings));
                    }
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

    fn sniff_magic(&self, header: &[u8], ext: Option<&str>) -> Option<String> {
        // TIFF-IFD RAW containers share the TIFF magic; the extension
        // decides whether the embedded-preview path (IMG-06) applies.
        if let Some(ext) = ext.map(|e| e.to_ascii_lowercase()) {
            if is_raw_extension(&ext)
                && (sniff_image_magic(header).as_deref() == Some("tiff")
                    || header.starts_with(b"FUJIFILMCCD-RAW")
                    || (header.len() >= 12 && &header[4..8] == b"ftyp"))
            {
                return Some(ext);
            }
        }
        sniff_image_magic(header)
    }

    fn match_extension(&self, ext: &str) -> Option<String> {
        match_image_ext(ext)
    }

    fn thumbnail(&self, bytes: &[u8], cancel: &CancelToken) -> Result<AssetPayload, AppError> {
        use crate::tile_pyramid::{build_decode_limits, encode_png, resize_thumb_fast};
        use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};

        const MAX_PIXELS: u64 = 8 * 1024 * 1024;
        const MAX_BYTES: u64 = 32 * 1024 * 1024;
        if bytes.len() > 4 * 1024 * 1024 || cancel.is_cancelled() {
            return Err(AppError::unsupported_format());
        }
        let _permit = self.thumb_semaphore.acquire(cancel)?;
        let mut reader = ImageReader::new(std::io::Cursor::new(bytes))
            .with_guessed_format()
            .map_err(|_| AppError::unsupported_format())?;
        use ImageFormat::{Bmp, Gif, Ico, Jpeg, Png, WebP};
        if !matches!(reader.format(), Some(Bmp | Gif | Ico | Jpeg | Png | WebP)) {
            return Err(AppError::unsupported_format());
        }
        let mut limits = build_decode_limits();
        limits.max_alloc = Some(MAX_BYTES);
        reader.limits(limits);
        let mut decoder = reader
            .into_decoder()
            .map_err(|_| AppError::unsupported_format())?;
        let (w, h) = decoder.dimensions();
        if w == 0
            || h == 0
            || u64::from(w) * u64::from(h) > MAX_PIXELS
            || decoder.total_bytes() > MAX_BYTES
            || cancel.is_cancelled()
        {
            return Err(AppError::unsupported_format());
        }
        let orientation = decoder.orientation().ok();
        let decoded =
            DynamicImage::from_decoder(decoder).map_err(|_| AppError::unsupported_format())?;
        if cancel.is_cancelled() {
            return Err(AppError::unsupported_format());
        }
        let mut thumb = resize_thumb_fast(&decoded);
        drop(decoded);
        if let Some(orientation) = orientation {
            thumb.apply_orientation(orientation);
        }
        if cancel.is_cancelled() {
            return Err(AppError::unsupported_format());
        }
        Ok(AssetPayload::from_vec(encode_png(&thumb)?, "image/png"))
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
                if let Some(siblings) = &self.siblings {
                    opened.set_siblings(Arc::clone(siblings));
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
        if let Some(siblings) = &self.siblings {
            siblings.clear();
        }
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
    if header.starts_with(b"8BPS") {
        return Some("psd".into());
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
        ext if is_raw_extension(ext) || is_psd_extension(ext) => Some(ext.to_string()),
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
    let path_part = handle.uri().as_str().split(['?', '#']).next()?;
    let last_seg = path_part.rsplit('/').next()?;
    let ext = last_seg
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase());
    // RAW extensions win over the shared TIFF magic (see sniff_magic).
    if let Some(ext) = &ext {
        if is_raw_extension(ext) {
            return Some(ext.clone());
        }
    }
    if let Some(m) = sniff_image_magic(&buf[..n]) {
        return Some(m);
    }
    match_image_ext(ext.as_deref()?)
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
        fn observe_status(
            &self,
            _cancel: &CancelToken,
        ) -> Result<omniview_core::ResourceObservation, AppError> {
            let checksum = self.bytes.iter().fold(0xcbf29ce484222325u64, |acc, b| {
                (acc ^ u64::from(*b)).wrapping_mul(0x100000001b3)
            });
            Ok(omniview_core::ResourceObservation {
                scope: omniview_core::ObservationScope::ImmutableSnapshot,
                availability: omniview_core::ResourceAvailability::Available,
                read_access: omniview_core::ResourceAvailability::Available,
                size_bytes: Some(self.bytes.len() as u64),
                modified_unix_nanos: None,
                created_unix_nanos: None,
                object_identity: None,
                source_revision: Some(omniview_core::SourceRevision {
                    scope: "test_snapshot".to_string(),
                    token: checksum.to_le_bytes().to_vec(),
                    proves_bytes_unchanged: true,
                }),
                capabilities: omniview_core::ResourceStatusCapabilities {
                    immutable_snapshot: true,
                    source_revision: true,
                    ..Default::default()
                },
            })
        }
    }

    #[test]
    fn stateless_grid_thumbnail_bounds_pixels_output_and_cancellation() {
        let provider = ImageViewerProvider::new(None);
        let cancel = CancelToken::new();
        let png = crate::tile_pyramid::encode_png(&DynamicImage::new_rgba8(1024, 512)).unwrap();
        let payload = provider.thumbnail(&png, &cancel).unwrap();
        assert_eq!(payload.mime, "image/png");
        let image = image::load_from_memory(&payload.bytes).unwrap();
        assert_eq!((image.width(), image.height()), (180, 90));
        let large = crate::tile_pyramid::encode_png(&DynamicImage::new_luma8(4096, 2100)).unwrap();
        assert!(large.len() < 4 * 1024 * 1024);
        assert!(provider.thumbnail(&large, &cancel).is_err());
        assert!(provider.thumbnail(b"corrupt", &cancel).is_err());
        cancel.cancel();
        assert!(provider.thumbnail(&png, &cancel).is_err());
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
