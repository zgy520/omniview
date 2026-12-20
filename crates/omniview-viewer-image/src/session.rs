use crate::exif_meta::{
    extract_exif, extract_exif_from_tiff, extract_icc_profile_bytes, extract_icc_profile_name,
    orientation_swaps_axes, parse_icc_desc_tag, ImageExifMetadata,
};
use crate::provider::{is_avif_header, is_supported_image_name, ThumbSemaphore};
use crate::psd_preview::{
    decode_psd_composite, decode_psd_composite_cancellable, is_psd_extension,
};
use crate::raw_preview::{extract_raw_preview, is_raw_extension};
use crate::siblings::{ImageSiblingWindow, ImageSiblingWindowArgs, Place, SiblingDirectory};
use crate::svg_sanitize::sanitize_svg;
use crate::tiff_pages::{
    scan_classic_tiff_directory, SingleIfdTiffReader, TiffDirectory, TiffIfdEntry,
};
use crate::tile_pyramid::{
    apply_exif_orientation, bounded_preview_dimensions, build_cache_stamp, build_decode_limits,
    decode_bytes_with_limits_and_icc, decode_with_limits_and_icc, encode_jpeg_preview_with_icc_arc,
    encode_png_with_icc_arc, resize_bounded_preview, resize_thumb_fast, try_extract_exif_thumbnail,
    ByteLruCache, DecodeGatePriority, DecodedImagePool, DecodedImageWithIcc, LimitedReadSeek,
    SharedPreviewCache, SharedTileCache, TilePyramid, MAX_DECODE_ALLOC_BYTES, MAX_DECODE_DIMENSION,
    MAX_DECODE_INPUT_BYTES, MAX_THUMB_CACHE_BYTES, PREVIEW_MAX_EDGE, TILE_SIZE, TILE_THRESHOLD,
};
use image::{AnimationDecoder, DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use omniview_core::{
    AppError, AssetPayload, AssetProvider, CancelToken, DocumentCapabilities, DocumentMetadata,
    DocumentSession, InvokeContext, OutlineNode, ResourceHandle, ResourceUri, TextChunk,
    VfsAccessor,
};
use serde::{Deserialize, Serialize};
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex, OnceLock};

const SMALL_IMAGE_THRESHOLD: u64 = 4 * 1024 * 1024;
const HEADER_SAMPLE_BYTES: usize = 256 * 1024;
const MAX_SVG_BYTES: u64 = 32 * 1024 * 1024;
const MAX_AVIF_BYTES: u64 = 64 * 1024 * 1024;
/// Hard cap for serving original raster bytes to the WebView.
const MAX_RAW_BYTES: u64 = 256 * 1024 * 1024;
/// Upper bound for background neighbor predecoding (`sibling-view`) so huge files never spike memory.
const MAX_SIBLING_VIEW_BYTES: u64 = 24 * 1024 * 1024;
/// AVIF/SVG thumbnails cannot be downsampled server-side (no AVIF decoder;
/// SVG is vector), so the encoded payload itself is bounded instead of
/// returning a multi-megabyte full image per filmstrip cell.
const MAX_THUMB_SOURCE_BYTES: u64 = 4 * 1024 * 1024;
/// Animated tiled images may serve original bytes so the WebView can play
/// them, up to this cap; beyond it the static preview is served.
const MAX_ANIMATED_RAW_BYTES: u64 = 32 * 1024 * 1024;
const MAX_METADATA_SCAN_BYTES: u64 = 16 * 1024 * 1024;
const MAX_EXIF_SEGMENT_BYTES: usize = 1024 * 1024;

pub(crate) type SharedThumbCache = Arc<Mutex<ByteLruCache<String>>>;

pub const GET_INFO_ACTION: &str = "image.get_info";
pub const LIST_SIBLINGS_ACTION: &str = "image.list_siblings";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ImageDocumentInfo {
    pub width: u32,
    pub height: u32,
    pub format: String,
    pub color_space: String,
    pub color_profile: Option<String>,
    pub bit_depth: Option<u8>,
    pub has_alpha: bool,
    pub file_size: u64,
    pub is_animated: bool,
    pub is_svg: bool,
    pub is_tiled: bool,
    pub tile_size: u32,
    pub tile_cols: u32,
    pub tile_rows: u32,
    pub preview_width: u32,
    pub preview_height: u32,
    #[serde(default = "default_page_count")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub page_count: u32,
    /// IMG-06: `width`/`height` describe the embedded JPEG preview, not
    /// the sensor image; `original_width`/`original_height` carry the
    /// declared sensor size when the container states it.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub is_raw_preview: bool,
    /// IMG-08: pixels are the PSD merged composite, not layer synthesis.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub is_psd_preview: bool,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub original_width: Option<u32>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub original_height: Option<u32>,
    pub exif: ImageExifMetadata,
}

fn default_page_count() -> u32 {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImageAssetKind {
    Raw,
    Preview,
    Thumb,
    Tile { z: u32, x: u32, y: u32 },
    Page { index: u32 },
}

struct TiffPagesState {
    directory: TiffDirectory,
    source: TiffPageSource,
    /// Set when page 0 failed to decode at open but later pages exist: the
    /// session still opens (placeholder first frame) and `page/0` reports
    /// this error instead of taking the whole document down.
    first_page_error: Option<String>,
}

fn tiff_pages_state(
    directory: Option<TiffDirectory>,
    small_bytes: &Option<Arc<[u8]>>,
    handle: &Arc<dyn ResourceHandle>,
    first_page_error: Option<String>,
) -> Option<TiffPagesState> {
    directory
        .filter(|d| d.pages.len() > 1)
        .map(|directory| TiffPagesState {
            directory,
            source: match small_bytes {
                Some(bytes) => TiffPageSource::Bytes(Arc::clone(bytes)),
                None => TiffPageSource::Handle(Arc::clone(handle)),
            },
            first_page_error,
        })
}

/// Read a page's ICC profile bytes from the range recorded by the directory
/// scan (already bounds- and length-validated). Used when the TIFF decoder
/// does not surface the tag (UNDEFINED-typed profiles from real writers).
fn read_tiff_icc_range<R: Read + Seek>(reader: &mut R, entry: &TiffIfdEntry) -> Option<Arc<[u8]>> {
    let (offset, len) = entry.icc_range?;
    reader.seek(SeekFrom::Start(offset)).ok()?;
    let mut bytes = vec![0u8; len as usize];
    reader.read_exact(&mut bytes).ok()?;
    Some(Arc::from(bytes.into_boxed_slice()))
}

enum TiffPageSource {
    Bytes(Arc<[u8]>),
    Handle(Arc<dyn ResourceHandle>),
}

enum ImagePayload {
    InMemory {
        bytes: Arc<[u8]>,
        mime: &'static str,
        /// True when `bytes` have already had EXIF orientation baked into pixel order
        /// (e.g. transcoded <= 4096px TIFF -> PNG), so thumbnails must not orient again.
        oriented: bool,
    },
    StreamHandle {
        handle: Arc<dyn ResourceHandle>,
        mime: &'static str,
    },
    Tiled(Box<TilePyramid>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ImageSiblingItem {
    pub uri: String,
    pub display_name: String,
    pub size_bytes: Option<u64>,
    pub modified_at: Option<i64>,
}

pub struct ImageViewerSession {
    title: String,
    cache_stamp: String,
    info: ImageDocumentInfo,
    payload: ImagePayload,
    vfs: Option<Arc<dyn VfsAccessor>>,
    /// The order of the images in the directory of this one, shared with the other image
    /// documents.
    siblings: Option<Arc<SiblingDirectory>>,
    /// Where this image is, once it has been asked for: a document does not move.
    place: OnceLock<Option<Place>>,
    icc_profile: Option<Arc<[u8]>>,
    thumb_cache: SharedThumbCache,
    thumb_semaphore: Arc<ThumbSemaphore>,
    decoded_pool: Option<Arc<DecodedImagePool>>,
    preview_cache: Option<SharedPreviewCache>,
    tiff_pages: Option<TiffPagesState>,
}

impl ImageViewerSession {
    pub(crate) fn cache_stamp(&self) -> &str {
        &self.cache_stamp
    }
    pub(crate) fn set_vfs(&mut self, vfs: Arc<dyn VfsAccessor>) {
        self.vfs = Some(vfs);
    }

    pub(crate) fn set_siblings(&mut self, siblings: Arc<SiblingDirectory>) {
        self.siblings = Some(siblings);
    }

    pub(crate) fn set_thumb_cache(&mut self, cache: SharedThumbCache) {
        self.thumb_cache = cache;
    }

    pub(crate) fn set_thumb_semaphore(&mut self, sem: Arc<ThumbSemaphore>) {
        self.thumb_semaphore = sem;
    }

    pub(crate) fn set_decoded_pool(&mut self, pool: Arc<DecodedImagePool>) {
        if let ImagePayload::Tiled(pyramid) = &mut self.payload {
            pyramid.set_decoded_pool(Arc::clone(&pool));
        }
        self.decoded_pool = Some(pool);
    }

    pub(crate) fn set_preview_cache(&mut self, cache: SharedPreviewCache) {
        if let ImagePayload::Tiled(pyramid) = &mut self.payload {
            pyramid.set_shared_preview_cache(Arc::clone(&cache));
        }
        self.preview_cache = Some(cache);
    }

    pub(crate) fn set_tile_cache(&mut self, cache: SharedTileCache) {
        if let ImagePayload::Tiled(pyramid) = &mut self.payload {
            pyramid.set_shared_tile_cache(cache);
        }
    }

    pub(crate) fn warm_preview_ephemeral_cancellable(
        &self,
        cancel: &CancelToken,
    ) -> Result<(), AppError> {
        if let ImagePayload::Tiled(pyramid) = &self.payload {
            pyramid.warm_preview_ephemeral_cancellable(cancel)?;
        }
        Ok(())
    }

    pub fn open(handle: Arc<dyn ResourceHandle>, mime_or_ext: &str) -> Result<Self, AppError> {
        let handle = omniview_core::ObservedHandle::wrap(handle);
        let ext_lower = mime_or_ext.to_ascii_lowercase();
        let title = handle
            .uri()
            .as_str()
            .rsplit('/')
            .next()
            .unwrap_or("image")
            .to_string();
        let file_size_hint = handle.size_bytes();
        let cache_stamp = build_cache_stamp(handle.as_ref());
        let thumb_cache = Arc::new(Mutex::new(ByteLruCache::new(MAX_THUMB_CACHE_BYTES)));
        let thumb_semaphore = Arc::new(ThumbSemaphore::new(2));

        if ext_lower == "svg" {
            let raw = read_all_limited(handle.as_ref(), MAX_SVG_BYTES)?;
            let actual_size = raw.len() as u64;
            let (sanitized, w, h) = sanitize_svg(&raw)?;
            let info = ImageDocumentInfo {
                width: w,
                height: h,
                format: "SVG".to_string(),
                color_space: "Vector".to_string(),
                color_profile: Some("sRGB".to_string()),
                bit_depth: None,
                has_alpha: true,
                file_size: actual_size,
                is_animated: false,
                is_svg: true,
                is_tiled: false,
                tile_size: TILE_SIZE,
                tile_cols: 0,
                tile_rows: 0,
                preview_width: w,
                preview_height: h,
                page_count: 1,
                is_raw_preview: false,
                is_psd_preview: false,
                original_width: None,
                original_height: None,
                exif: ImageExifMetadata::default(),
            };
            return Ok(Self {
                title,
                cache_stamp,
                info,
                payload: ImagePayload::InMemory {
                    bytes: Arc::from(sanitized.into_boxed_slice()),
                    mime: "image/svg+xml",
                    oriented: true,
                },
                vfs: None,
                siblings: None,
                place: OnceLock::new(),
                icc_profile: None,
                thumb_cache,
                thumb_semaphore: Arc::clone(&thumb_semaphore),
                decoded_pool: None,
                preview_cache: None,
                tiff_pages: None,
            });
        }

        let is_small = file_size_hint
            .map(|sz| sz < SMALL_IMAGE_THRESHOLD)
            .unwrap_or(false);

        // A lying/missing size hint must not pull an unbounded file into
        // memory: read capped, and fall through to the seekable path when
        // the real file is larger than the small-image threshold.
        let small_bytes: Option<Arc<[u8]>> = if is_small {
            read_all_capped(handle.as_ref(), SMALL_IMAGE_THRESHOLD)?
                .map(|v| Arc::from(v.into_boxed_slice()))
        } else {
            None
        };

        let mut large_reader = if small_bytes.is_none() {
            Some(handle.open_seekable_reader()?)
        } else {
            None
        };

        let header_sample = match &small_bytes {
            Some(bytes) => &bytes[..bytes.len().min(HEADER_SAMPLE_BYTES)],
            None => &[],
        };

        let owned_sample;
        let exif_bytes: &[u8] = if small_bytes.is_some() {
            header_sample
        } else {
            let reader = large_reader.as_mut().expect("large seekable reader");
            owned_sample = read_up_to_from_reader(reader, HEADER_SAMPLE_BYTES)?;
            reader
                .seek(SeekFrom::Start(0))
                .map_err(|e| AppError::internal(format!("rewind image reader: {e}")))?;
            &owned_sample
        };
        let actual_size = small_bytes
            .as_ref()
            .map(|b| b.len() as u64)
            .or(file_size_hint)
            .or_else(|| handle.live_stat().ok().flatten().map(|st| st.size_bytes))
            .unwrap_or(0);

        if ext_lower == "avif" || is_avif_header(exif_bytes) {
            if actual_size > MAX_AVIF_BYTES {
                return Err(AppError::corrupted_document("AVIF exceeds 64 MB limit"));
            }
            let avif_meta = parse_avif_metadata(exif_bytes)?;
            let info = ImageDocumentInfo {
                width: avif_meta.width,
                height: avif_meta.height,
                format: "AVIF".to_string(),
                color_space: if avif_meta.has_alpha {
                    "Rgba".to_string()
                } else {
                    "Rgb".to_string()
                },
                color_profile: avif_meta.color_profile.clone(),
                bit_depth: avif_meta.bit_depth,
                has_alpha: avif_meta.has_alpha,
                file_size: actual_size,
                is_animated: avif_meta.is_animated,
                is_svg: false,
                is_tiled: false,
                tile_size: TILE_SIZE,
                tile_cols: 0,
                tile_rows: 0,
                preview_width: avif_meta.width,
                preview_height: avif_meta.height,
                page_count: 1,
                is_raw_preview: false,
                is_psd_preview: false,
                original_width: None,
                original_height: None,
                exif: avif_meta.exif.clone(),
            };
            let payload = match small_bytes {
                Some(bytes) => ImagePayload::InMemory {
                    bytes,
                    mime: "image/avif",
                    oriented: false,
                },
                None => ImagePayload::StreamHandle {
                    handle,
                    mime: "image/avif",
                },
            };
            return Ok(Self {
                title,
                cache_stamp,
                info,
                payload,
                vfs: None,
                siblings: None,
                place: OnceLock::new(),
                icc_profile: None,
                thumb_cache,
                thumb_semaphore: Arc::clone(&thumb_semaphore),
                decoded_pool: None,
                preview_cache: None,
                tiff_pages: None,
            });
        }

        // IMG-08: PSD/PSB opens as its saved merged composite, never
        // layer synthesis. Unsupported compression/color/depth and a
        // missing composite degrade with explicit errors.
        if is_psd_extension(&ext_lower) || exif_bytes.starts_with(b"8BPS") {
            let composite = match &small_bytes {
                Some(bytes) => decode_psd_composite(&mut Cursor::new(bytes.as_ref()))?,
                None => match large_reader.as_mut() {
                    Some(reader) => decode_psd_composite(reader)?,
                    None => {
                        return Err(AppError::corrupted_document(
                            "PSD composite reader unavailable",
                        ))
                    }
                },
            };
            let (width, height) = composite.image.dimensions();
            let icc_profile = composite
                .icc_profile
                .as_ref()
                .map(|v| Arc::from(v.clone().into_boxed_slice()));
            let png = encode_png_with_icc_arc(
                &DynamicImage::ImageRgba8(composite.image),
                icc_profile.as_deref(),
            )?;
            let info = ImageDocumentInfo {
                width,
                height,
                format: if composite.is_psb { "PSB" } else { "PSD" }.to_string(),
                color_space: composite.color_space.to_string(),
                color_profile: icc_profile
                    .as_deref()
                    .and_then(parse_icc_desc_tag)
                    .or_else(|| Some("sRGB".to_string())),
                bit_depth: Some(composite.bit_depth),
                has_alpha: composite.has_alpha,
                file_size: actual_size,
                is_animated: false,
                is_svg: false,
                is_tiled: false,
                tile_size: TILE_SIZE,
                tile_cols: 0,
                tile_rows: 0,
                preview_width: width,
                preview_height: height,
                page_count: 1,
                is_raw_preview: false,
                is_psd_preview: true,
                original_width: Some(composite.original_width),
                original_height: Some(composite.original_height),
                exif: ImageExifMetadata::default(),
            };
            return Ok(Self {
                title,
                cache_stamp,
                info,
                payload: ImagePayload::InMemory {
                    bytes: png,
                    mime: "image/png",
                    oriented: true,
                },
                vfs: None,
                siblings: None,
                place: OnceLock::new(),
                icc_profile,
                thumb_cache,
                thumb_semaphore: Arc::clone(&thumb_semaphore),
                decoded_pool: None,
                preview_cache: None,
                tiff_pages: None,
            });
        }

        // IMG-06: camera RAW opens as its embedded JPEG preview. No
        // preview means an explicit degradation, never sensor decoding.
        if is_raw_extension(&ext_lower) {
            let preview = match &small_bytes {
                Some(bytes) => extract_raw_preview(&mut Cursor::new(bytes.as_ref())),
                None => match large_reader.as_mut() {
                    Some(reader) => extract_raw_preview(reader),
                    None => None,
                },
            };
            let Some(preview) = preview else {
                return Err(AppError::corrupted_document(format!(
                    "RAW file ({}) has no embedded JPEG preview; full RAW decoding is not built in",
                    ext_lower.to_ascii_uppercase()
                )));
            };
            if preview.width > MAX_DECODE_DIMENSION || preview.height > MAX_DECODE_DIMENSION {
                return Err(AppError::corrupted_document(format!(
                    "RAW preview dimensions ({}x{}) exceed supported limit",
                    preview.width, preview.height
                )));
            }
            let preview_exif = extract_exif(&preview.jpeg);
            let mut exif = extract_exif(exif_bytes);
            if exif.camera_make.is_none() && exif.camera_model.is_none() && exif.date_time.is_none()
            {
                exif = preview_exif.clone();
            }
            if exif.orientation == 1 && preview.orientation != 1 {
                exif.orientation = preview.orientation;
            }
            let swap = orientation_swaps_axes(exif.orientation);
            let (width, height) = if swap {
                (preview.height, preview.width)
            } else {
                (preview.width, preview.height)
            };
            let (original_width, original_height) =
                match (preview.original_width, preview.original_height) {
                    (Some(ow), Some(oh)) if swap => (Some(oh), Some(ow)),
                    other => other,
                };
            let icc_profile =
                extract_icc_profile_bytes(&preview.jpeg).map(|v| Arc::from(v.into_boxed_slice()));
            // If the container reports a different orientation than the
            // embedded JPEG's own APP1 EXIF tag, bake the orientation into
            // the served pixels so WebView2 matches `info.width`/`info.height`
            // and ruler/compare coordinates.
            let (payload_bytes, oriented) =
                if exif.orientation != 1 && preview_exif.orientation != exif.orientation {
                    let (decoded, decoder_icc) =
                        decode_bytes_with_limits_and_icc(&preview.jpeg, Some(ImageFormat::Jpeg))?;
                    let rotated = apply_exif_orientation(decoded, exif.orientation);
                    let icc_ref = icc_profile.as_deref().or(decoder_icc.as_deref());
                    (encode_jpeg_preview_with_icc_arc(&rotated, icc_ref)?, true)
                } else {
                    (Arc::from(preview.jpeg.into_boxed_slice()), false)
                };
            let info = ImageDocumentInfo {
                width,
                height,
                format: format!("{} RAW", ext_lower.to_ascii_uppercase()),
                color_space: "Rgb".to_string(),
                color_profile: icc_profile
                    .as_deref()
                    .and_then(parse_icc_desc_tag)
                    .or_else(|| extract_icc_profile_name(&payload_bytes))
                    .or_else(|| Some("sRGB".to_string())),
                bit_depth: Some(8),
                has_alpha: false,
                file_size: actual_size,
                is_animated: false,
                is_svg: false,
                is_tiled: false,
                tile_size: TILE_SIZE,
                tile_cols: 0,
                tile_rows: 0,
                preview_width: width,
                preview_height: height,
                page_count: 1,
                is_raw_preview: true,
                is_psd_preview: false,
                original_width,
                original_height,
                exif,
            };
            return Ok(Self {
                title,
                cache_stamp,
                info,
                payload: ImagePayload::InMemory {
                    bytes: payload_bytes,
                    mime: "image/jpeg",
                    oriented,
                },
                vfs: None,
                siblings: None,
                place: OnceLock::new(),
                icc_profile,
                thumb_cache,
                thumb_semaphore: Arc::clone(&thumb_semaphore),
                decoded_pool: None,
                preview_cache: None,
                tiff_pages: None,
            });
        }

        // EXIF/ICC segments can sit beyond the 256 KiB header sample (large
        // APP0/APP2 segments, PNG ancillary chunks before eXIf, ...). Walk
        // container segments with seeks, skipping payloads, up to a scan cap.
        let scanned = match &small_bytes {
            Some(bytes) => scan_metadata_segments_in_bytes(bytes),
            None => match large_reader.as_mut() {
                Some(reader) => {
                    let found = scan_metadata_segments_in_reader(reader);
                    let _ = reader.seek(SeekFrom::Start(0));
                    found
                }
                None => ScannedMetadata::default(),
            },
        };
        let exif = match &scanned.exif_tiff {
            Some(tiff) => extract_exif_from_tiff(tiff),
            None => extract_exif(exif_bytes),
        };
        let scanned_icc: Option<Arc<[u8]>> = scanned
            .icc_profile
            .clone()
            .or_else(|| extract_icc_profile_bytes(exif_bytes))
            .map(|v| Arc::from(v.into_boxed_slice()));
        let header_color_profile = scanned_icc
            .as_deref()
            .and_then(parse_icc_desc_tag)
            .or_else(|| extract_icc_profile_name(exif_bytes));

        let format_hint = format_from_ext(&ext_lower);
        let RasterMetadata {
            width: raw_w,
            height: raw_h,
            color_space,
            color_profile: decoder_color_profile,
            bit_depth,
            has_alpha,
            format: detected_fmt,
            is_animated,
        } = match small_bytes.as_deref() {
            Some(bytes) => {
                inspect_reader(Cursor::new(bytes), format_hint, Some(bytes), exif_bytes)?
            }
            None => {
                let reader = large_reader.take().expect("large seekable reader");
                inspect_reader(
                    BufReader::new(LimitedReadSeek {
                        inner: reader,
                        remaining: MAX_DECODE_INPUT_BYTES,
                    }),
                    format_hint,
                    None,
                    exif_bytes,
                )?
            }
        };
        let color_profile = header_color_profile.or(decoder_color_profile);

        let (width, height) = if orientation_swaps_axes(exif.orientation) {
            (raw_h, raw_w)
        } else {
            (raw_w, raw_h)
        };

        let is_tiled = width.max(height) > TILE_THRESHOLD;
        let (tile_cols, tile_rows, preview_width, preview_height) = if is_tiled {
            let cols = width.div_ceil(TILE_SIZE);
            let rows = height.div_ceil(TILE_SIZE);
            let scale = f64::from(PREVIEW_MAX_EDGE) / f64::from(width.max(height));
            let pw = (f64::from(width) * scale).round().max(1.0) as u32;
            let ph = (f64::from(height) * scale).round().max(1.0) as u32;
            (cols, rows, pw, ph)
        } else {
            (0, 0, width, height)
        };

        let format_label = format_display_name(detected_fmt, &ext_lower);
        let mut info = ImageDocumentInfo {
            width,
            height,
            format: format_label.to_string(),
            color_space,
            color_profile,
            bit_depth,
            has_alpha,
            file_size: actual_size,
            is_animated,
            is_svg: false,
            is_tiled,
            tile_size: TILE_SIZE,
            tile_cols,
            tile_rows,
            preview_width,
            preview_height,
            page_count: 1,
            is_raw_preview: false,
            is_psd_preview: false,
            original_width: None,
            original_height: None,
            exif: exif.clone(),
        };

        // Multi-page classic TIFFs expose page count and lazy per-page
        // decoding via `page/{index}`. Scan the (bounded) IFD chain before
        // the tiled branch so a large first page does not hide later pages;
        // the scan reads no strips, so it does not delay the first frame
        // beyond capped directory seeks/reads.
        let is_tiff =
            detected_fmt == Some(ImageFormat::Tiff) || ext_lower == "tiff" || ext_lower == "tif";
        let tiff_dir = if is_tiff {
            match &small_bytes {
                Some(bytes) => scan_classic_tiff_directory(&mut Cursor::new(bytes.as_ref())),
                None => handle
                    .open_seekable_reader()
                    .ok()
                    .and_then(|mut r| scan_classic_tiff_directory(&mut r)),
            }
        } else {
            None
        };
        let mut page0_icc_scanned: Option<Arc<[u8]>> = None;
        if let Some(dir) = &tiff_dir {
            info.page_count = (dir.pages.len() as u32).max(1);
            // The decoder only surfaces BYTE-typed ICC tags; fill the
            // profile name from the scanned range for UNDEFINED-typed ones.
            if info.color_profile.is_none() {
                if let Some(entry) = dir.pages.first() {
                    let icc = match &small_bytes {
                        Some(bytes) => read_tiff_icc_range(&mut Cursor::new(bytes.as_ref()), entry),
                        None => handle
                            .open_seekable_reader()
                            .ok()
                            .and_then(|mut r| read_tiff_icc_range(&mut r, entry)),
                    };
                    info.color_profile = icc.as_deref().and_then(parse_icc_desc_tag);
                    page0_icc_scanned = icc;
                }
            }
        }

        if is_tiled {
            let tiff_pages = tiff_pages_state(tiff_dir, &small_bytes, &handle, None);
            return Ok(Self {
                title,
                cache_stamp,
                info,
                payload: ImagePayload::Tiled(Box::new(TilePyramid::for_document(
                    handle,
                    exif.orientation,
                    detected_fmt,
                    is_animated,
                ))),
                vfs: None,
                siblings: None,
                place: OnceLock::new(),
                icc_profile: None,
                thumb_cache,
                thumb_semaphore: Arc::clone(&thumb_semaphore),
                decoded_pool: None,
                preview_cache: None,
                tiff_pages,
            });
        }

        // TIFF is not decoded natively by WebView2; convert <= 4096px TIFF to PNG bytes in memory.
        if is_tiff {
            let tiff_info = info;

            let page0_result = match &small_bytes {
                Some(bytes) => {
                    let mut r = ImageReader::new(Cursor::new(bytes.as_ref()));
                    r.set_format(ImageFormat::Tiff);
                    r.limits(build_decode_limits());
                    r.into_decoder()
                        .map_err(|e| AppError::corrupted_document(format!("decode tiff: {e}")))
                        .and_then(|mut decoder| {
                            let icc = decoder
                                .icc_profile()
                                .ok()
                                .flatten()
                                .filter(|v| !v.is_empty())
                                .map(|v| Arc::from(v.into_boxed_slice()));
                            DynamicImage::from_decoder(decoder)
                                .map(|decoded| (decoded, icc))
                                .map_err(|e| {
                                    AppError::corrupted_document(format!("decode tiff: {e}"))
                                })
                        })
                }
                None => decode_with_limits_and_icc(handle.as_ref(), Some(ImageFormat::Tiff)),
            };
            let multipage = tiff_dir.as_ref().is_some_and(|d| d.pages.len() > 1);
            let (png_bytes, icc, first_page_error) = match page0_result {
                Ok((decoded, mut icc)) => {
                    if icc.is_none() {
                        if let Some(cached) = page0_icc_scanned.take() {
                            icc = Some(cached);
                        } else if let Some(entry) = tiff_dir.as_ref().and_then(|d| d.pages.first())
                        {
                            icc = match &small_bytes {
                                Some(bytes) => {
                                    read_tiff_icc_range(&mut Cursor::new(bytes.as_ref()), entry)
                                }
                                None => handle
                                    .open_seekable_reader()
                                    .ok()
                                    .and_then(|mut r| read_tiff_icc_range(&mut r, entry)),
                            };
                        }
                    }
                    let page0_orient = tiff_dir
                        .as_ref()
                        .and_then(|d| d.pages.first())
                        .map(|p| p.orientation as u32)
                        .unwrap_or(exif.orientation);
                    let oriented = apply_exif_orientation(decoded, page0_orient);
                    (
                        encode_png_with_icc_arc(&oriented, icc.as_deref())?,
                        icc,
                        None,
                    )
                }
                // Damaged first page of a multi-page TIFF: open with a
                // placeholder so later pages stay reachable; `page/0`
                // reports the stored error. A single-page TIFF still fails.
                Err(e) if multipage => (
                    encode_png_with_icc_arc(&DynamicImage::new_rgba8(1, 1), None)?,
                    None,
                    Some(
                        e.params
                            .get("detail")
                            .and_then(|v| v.as_str())
                            .map(|d| format!("decode tiff page 0: {d}"))
                            .unwrap_or_else(|| format!("decode tiff page 0 ({:?})", e.code)),
                    ),
                ),
                Err(e) => return Err(e),
            };
            let tiff_pages = tiff_pages_state(tiff_dir, &small_bytes, &handle, first_page_error);
            return Ok(Self {
                title,
                cache_stamp,
                info: tiff_info,
                payload: ImagePayload::InMemory {
                    bytes: png_bytes,
                    mime: "image/png",
                    oriented: true,
                },
                vfs: None,
                siblings: None,
                place: OnceLock::new(),
                icc_profile: icc.or(scanned_icc),
                thumb_cache,
                thumb_semaphore: Arc::clone(&thumb_semaphore),
                decoded_pool: None,
                preview_cache: None,
                tiff_pages,
            });
        }

        let mime = mime_for_raster(detected_fmt, &ext_lower);
        let payload = match small_bytes {
            Some(bytes) => ImagePayload::InMemory {
                bytes,
                mime,
                oriented: false,
            },
            None => ImagePayload::StreamHandle { handle, mime },
        };
        Ok(Self {
            title,
            cache_stamp,
            info,
            payload,
            vfs: None,
            siblings: None,
            place: OnceLock::new(),
            icc_profile: scanned_icc,
            thumb_cache,
            thumb_semaphore,
            decoded_pool: None,
            preview_cache: None,
            tiff_pages: None,
        })
    }

    pub fn info(&self) -> ImageDocumentInfo {
        self.info.clone()
    }

    /// The open image as the only item of its list, for a document without a directory to
    /// look in.
    fn own_sibling_item(&self, doc_uri: &ResourceUri) -> ImageSiblingItem {
        ImageSiblingItem {
            uri: doc_uri.as_str().to_string(),
            display_name: self.title.clone(),
            size_bytes: Some(self.info.file_size),
            modified_at: None,
        }
    }

    /// The directory of the open image and its name there, or `None` for a document that is
    /// in no directory.
    fn sibling_place(
        &self,
        siblings: &SiblingDirectory,
        doc_uri: &ResourceUri,
    ) -> Result<Option<&Place>, AppError> {
        if self.place.get().is_none() {
            // A failure to find it is not remembered: the next request tries again.
            let place = siblings.place_of(doc_uri)?;
            let _ = self.place.set(place);
        }
        Ok(self.place.get().and_then(Option::as_ref))
    }

    /// Up to 2,000 images of the directory around the open one, in the order of their names.
    /// Kept for callers that predate [`ImageViewerSession::sibling_window`], which reaches
    /// every image of the directory in any order.
    pub fn list_siblings(&self, doc_uri: &ResourceUri) -> Result<Vec<ImageSiblingItem>, AppError> {
        let listed = match &self.siblings {
            Some(siblings) => match self.sibling_place(siblings, doc_uri)? {
                Some(place) => siblings.list(doc_uri, place)?,
                None => Vec::new(),
            },
            None => Vec::new(),
        };
        if listed.is_empty() {
            // Without a directory to look in, or an image by content and not by name in a
            // directory without images: the open file is still its own, only, sibling.
            return Ok(vec![self.own_sibling_item(doc_uri)]);
        }
        Ok(listed)
    }

    /// A window of the images of the directory in the order asked for.
    pub fn sibling_window(
        &self,
        args: ImageSiblingWindowArgs,
        ctx: &InvokeContext<'_>,
    ) -> Result<ImageSiblingWindow, AppError> {
        if let Some(siblings) = &self.siblings {
            if let Some(place) = self.sibling_place(siblings, ctx.doc_uri)? {
                return siblings.window(ctx.doc_uri, place, &args, &ctx.cancel);
            }
        }
        Ok(crate::siblings::alone(self.own_sibling_item(ctx.doc_uri)))
    }

    pub fn read_asset(&self, kind: ImageAssetKind) -> Result<(Vec<u8>, &'static str), AppError> {
        let (bytes, mime) = self.read_asset_arc(kind)?;
        Ok((bytes.to_vec(), mime))
    }

    pub(crate) fn read_asset_arc(
        &self,
        kind: ImageAssetKind,
    ) -> Result<(Arc<[u8]>, &'static str), AppError> {
        self.read_asset_arc_cancellable(kind, &CancelToken::new())
    }

    pub(crate) fn read_asset_arc_cancellable(
        &self,
        kind: ImageAssetKind,
        cancel: &CancelToken,
    ) -> Result<(Arc<[u8]>, &'static str), AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("image asset request cancelled"));
        }
        if let ImageAssetKind::Page { index } = kind {
            if index == 0 {
                if let Some(err) = self
                    .tiff_pages
                    .as_ref()
                    .and_then(|state| state.first_page_error.as_ref())
                {
                    return Err(AppError::corrupted_document(err.clone()));
                }
                return self.read_asset_arc_cancellable(ImageAssetKind::Raw, cancel);
            }
            let Some(state) = &self.tiff_pages else {
                return Err(AppError::invalid_uri(
                    "page index only valid for multi-page tiff",
                ));
            };
            let Some(entry) = state.directory.pages.get(index as usize).copied() else {
                return Err(AppError::invalid_uri(&format!(
                    "tiff page out of range: {index}"
                )));
            };
            let endian = state.directory.endian;
            // One bounded decode path for both sources: input bytes pulled
            // from the source are capped like every other decode, and
            // cancellation is honoured between decoder setup, pixel decode
            // and PNG encode (a blocking decode itself cannot be preempted;
            // its result is discarded when cancelled meanwhile).
            fn decode_page<R: Read + Seek>(
                reader: R,
                index: u32,
                cancel: &CancelToken,
            ) -> Result<DecodedImageWithIcc, AppError> {
                let bounded = BufReader::new(LimitedReadSeek {
                    inner: reader,
                    remaining: MAX_DECODE_INPUT_BYTES,
                });
                let mut r = ImageReader::new(bounded);
                r.set_format(ImageFormat::Tiff);
                r.limits(build_decode_limits());
                let mut decoder = r.into_decoder().map_err(|e| {
                    AppError::corrupted_document(format!("decode tiff page {index}: {e}"))
                })?;
                if cancel.is_cancelled() {
                    return Err(AppError::internal("image page request cancelled"));
                }
                // Per-page ICC: read from this page's IFD, never inherited
                // from page 0.
                let icc = decoder
                    .icc_profile()
                    .ok()
                    .flatten()
                    .filter(|v| !v.is_empty())
                    .map(|v| Arc::from(v.into_boxed_slice()));
                let decoded = DynamicImage::from_decoder(decoder).map_err(|e| {
                    AppError::corrupted_document(format!("decode tiff page {index}: {e}"))
                })?;
                Ok((decoded, icc))
            }
            let (decoded, mut icc) = match &state.source {
                TiffPageSource::Bytes(bytes) => decode_page(
                    SingleIfdTiffReader::new(Cursor::new(bytes.as_ref()), endian, entry),
                    index,
                    cancel,
                )?,
                TiffPageSource::Handle(handle) => decode_page(
                    SingleIfdTiffReader::new(handle.open_seekable_reader()?, endian, entry),
                    index,
                    cancel,
                )?,
            };
            if icc.is_none() {
                icc = match &state.source {
                    TiffPageSource::Bytes(bytes) => {
                        read_tiff_icc_range(&mut Cursor::new(bytes.as_ref()), &entry)
                    }
                    TiffPageSource::Handle(handle) => handle
                        .open_seekable_reader()
                        .ok()
                        .and_then(|mut r| read_tiff_icc_range(&mut r, &entry)),
                };
            }
            if cancel.is_cancelled() {
                return Err(AppError::internal("image page request cancelled"));
            }
            let oriented = apply_exif_orientation(decoded, entry.orientation as u32);
            let png = encode_png_with_icc_arc(&oriented, icc.as_deref())?;
            if cancel.is_cancelled() {
                return Err(AppError::internal("image page request cancelled"));
            }
            return Ok((png, "image/png"));
        }
        match (&self.payload, kind) {
            (
                ImagePayload::InMemory { bytes, mime, .. },
                ImageAssetKind::Raw | ImageAssetKind::Preview,
            ) => Ok((Arc::clone(bytes), *mime)),
            (
                ImagePayload::StreamHandle { handle, mime },
                ImageAssetKind::Raw | ImageAssetKind::Preview,
            ) => {
                let limit = if *mime == "image/avif" {
                    MAX_AVIF_BYTES
                } else {
                    MAX_RAW_BYTES
                };
                let bytes = read_all_limited(handle.as_ref(), limit)?;
                Ok((Arc::from(bytes.into_boxed_slice()), *mime))
            }
            (
                ImagePayload::InMemory {
                    bytes,
                    mime,
                    oriented,
                },
                ImageAssetKind::Thumb,
            ) => {
                if self.info.is_svg || *mime == "image/avif" {
                    if bytes.len() as u64 > MAX_THUMB_SOURCE_BYTES {
                        return Err(AppError::corrupted_document(
                            "thumbnail source exceeds bounded size",
                        ));
                    }
                    return Ok((Arc::clone(bytes), *mime));
                }
                let cache_key = format!("self-thumb:{}", self.cache_stamp);
                {
                    let mut cache = self.thumb_cache.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(hit) = cache.get(&cache_key) {
                        return Ok((hit, "image/png"));
                    }
                }
                let _permit = self.thumb_semaphore.acquire(cancel)?;
                if cancel.is_cancelled() {
                    return Err(AppError::internal("thumbnail decode cancelled"));
                }
                let thumb_orientation = if *oriented {
                    1
                } else {
                    self.info.exif.orientation
                };
                let (png_bytes, out_mime) = generate_thumb_from_bytes(
                    bytes,
                    thumb_orientation,
                    None,
                    self.icc_profile.as_deref(),
                )?;
                if cancel.is_cancelled() {
                    return Err(AppError::internal("thumbnail decode cancelled"));
                }
                let mut cache = self.thumb_cache.lock().unwrap_or_else(|p| p.into_inner());
                cache.insert(cache_key, Arc::clone(&png_bytes));
                Ok((png_bytes, out_mime))
            }
            (ImagePayload::StreamHandle { handle, mime }, ImageAssetKind::Thumb) => {
                let cache_key = format!("self-thumb:{}", self.cache_stamp);
                {
                    let mut cache = self.thumb_cache.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(hit) = cache.get(&cache_key) {
                        let out_mime = if *mime == "image/avif" {
                            "image/avif"
                        } else {
                            "image/png"
                        };
                        return Ok((hit, out_mime));
                    }
                }
                if *mime == "image/avif" {
                    // No AVIF decoder to downsample with: bound the encoded
                    // payload served as a thumbnail instead of the full file.
                    let raw = read_all_limited(handle.as_ref(), MAX_THUMB_SOURCE_BYTES)?;
                    let _ = parse_avif_metadata(&raw[..raw.len().min(HEADER_SAMPLE_BYTES)])?;
                    let bytes: Arc<[u8]> = Arc::from(raw.into_boxed_slice());
                    let mut cache = self.thumb_cache.lock().unwrap_or_else(|p| p.into_inner());
                    cache.insert(cache_key, Arc::clone(&bytes));
                    return Ok((bytes, *mime));
                }
                let _permit = self.thumb_semaphore.acquire(cancel)?;
                if cancel.is_cancelled() {
                    return Err(AppError::internal("thumbnail decode cancelled"));
                }
                let fast_thumb = if *mime == "image/jpeg" {
                    let header = read_up_to(handle.as_ref(), HEADER_SAMPLE_BYTES)?;
                    try_extract_exif_thumbnail(
                        &header,
                        self.info.exif.orientation,
                        Some((self.info.width, self.info.height)),
                    )
                    .map(|v| Arc::from(v.into_boxed_slice()))
                } else {
                    None
                };
                let encoded = if let Some(fast) = fast_thumb {
                    embed_icc_in_png(fast, self.icc_profile.as_deref())
                } else {
                    let is_large = self.info.width.max(self.info.height) > TILE_THRESHOLD;
                    let _heavy_permit = if is_large {
                        match &self.decoded_pool {
                            Some(pool) => Some(
                                pool.acquire_heavy_decode(DecodeGatePriority::Prefetch, cancel)?,
                            ),
                            None => None,
                        }
                    } else {
                        None
                    };
                    let (decoded, icc) = decode_with_limits_and_icc(handle.as_ref(), None)?;
                    if cancel.is_cancelled() {
                        return Err(AppError::internal("thumbnail decode cancelled"));
                    }
                    let oriented = apply_exif_orientation(decoded, self.info.exif.orientation);
                    let thumb = resize_thumb_fast(&oriented);
                    drop(oriented);
                    drop(_heavy_permit);
                    let icc = icc.or_else(|| self.icc_profile.clone());
                    encode_png_with_icc_arc(&thumb, icc.as_deref())?
                };
                let mut cache = self.thumb_cache.lock().unwrap_or_else(|p| p.into_inner());
                cache.insert(cache_key, Arc::clone(&encoded));
                Ok((encoded, "image/png"))
            }
            (ImagePayload::Tiled(pyramid), ImageAssetKind::Thumb) => {
                Ok((pyramid.thumb_png_arc_cancellable(cancel)?, "image/png"))
            }
            (ImagePayload::Tiled(pyramid), ImageAssetKind::Preview) => {
                Ok((pyramid.preview_png_arc_cancellable(cancel)?, "image/png"))
            }
            (ImagePayload::Tiled(pyramid), ImageAssetKind::Tile { z, x, y }) => Ok((
                pyramid.tile_png_arc_cancellable(z, x, y, cancel)?,
                "image/png",
            )),
            (ImagePayload::Tiled(pyramid), ImageAssetKind::Raw) => {
                // Animated tiled images: serve bounded original bytes so the
                // WebView can play them instead of a static preview frame.
                if self.info.is_animated {
                    if let Some((bytes, mime)) = pyramid.raw_original_arc(MAX_ANIMATED_RAW_BYTES)? {
                        return Ok((bytes, mime));
                    }
                }
                Ok((pyramid.preview_png_arc_cancellable(cancel)?, "image/png"))
            }
            (_, ImageAssetKind::Tile { .. }) => {
                Err(AppError::invalid_uri("tiles only valid for tiled images"))
            }
            (_, ImageAssetKind::Page { .. }) => {
                unreachable!("handled above")
            }
        }
    }

    fn read_copy_image_arc_cancellable(
        &self,
        cancel: &CancelToken,
    ) -> Result<(Arc<[u8]>, &'static str), AppError> {
        match &self.payload {
            ImagePayload::Tiled(pyramid) => Ok((
                pyramid.export_copy_png_arc_cancellable(cancel)?,
                "image/png",
            )),
            _ => self.read_asset_arc_cancellable(ImageAssetKind::Raw, cancel),
        }
    }

    #[cfg(test)]
    fn read_copy_image_arc(&self) -> Result<(Arc<[u8]>, &'static str), AppError> {
        self.read_copy_image_arc_cancellable(&CancelToken::new())
    }

    fn read_sibling_thumb_arc(
        &self,
        target_uri_raw: &str,
        doc_uri: &ResourceUri,
        cancel: &CancelToken,
    ) -> Result<(Arc<[u8]>, &'static str), AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("thumbnail decode cancelled"));
        }
        let target_uri = ResourceUri::parse(target_uri_raw)?;
        if target_uri.as_str() == doc_uri.as_str() {
            return self.read_asset_arc_cancellable(ImageAssetKind::Thumb, cancel);
        }

        // Validate sibling relationship BEFORE consulting the cache, so a
        // cached entry can never bypass the same-directory check; the cache
        // key carries size+mtime so a replaced file is not served stale.
        let vfs = self
            .vfs
            .as_ref()
            .ok_or_else(|| AppError::invalid_uri("sibling thumbnail requires VFS"))?;

        let current_entry = vfs.stat(doc_uri)?;
        let target_entry = vfs.stat(&target_uri)?;
        if current_entry.parent_uri != target_entry.parent_uri
            || current_entry.parent_uri.is_none()
            || !is_supported_image_name(&target_entry.name)
        {
            return Err(AppError::invalid_uri("target is not a sibling image"));
        }
        // Open first and key the cache by the strong stamp of the actual
        // object; size+mtime-second keys serve stale thumbs after a
        // same-size replacement. Weak stamps are unique (no reuse).
        let handle: Arc<dyn ResourceHandle> =
            omniview_core::ObservedHandle::wrap(Arc::from(vfs.open_read(&target_uri)?));
        let cache_key = format!("thumb:{}", build_cache_stamp(handle.as_ref()));
        {
            let mut cache = self.thumb_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(&cache_key) {
                let mime = if hit.lstrip_svg_like() {
                    "image/svg+xml"
                } else if is_avif_header(&hit) {
                    "image/avif"
                } else {
                    "image/png"
                };
                return Ok((hit, mime));
            }
        }

        let ext_lower = target_entry
            .name
            .rsplit_once('.')
            .map(|(_, e)| e.to_ascii_lowercase())
            .unwrap_or_default();

        let (bytes, mime): (Arc<[u8]>, &'static str) = if ext_lower == "svg" {
            let raw = read_all_limited(handle.as_ref(), MAX_THUMB_SOURCE_BYTES)?;
            let (sanitized, _, _) = sanitize_svg(&raw)?;
            (Arc::from(sanitized.into_boxed_slice()), "image/svg+xml")
        } else if is_psd_extension(&ext_lower) {
            // IMG-08: sibling thumbnails come directly from the merged composite
            // without a full-resolution PNG encode/decode round-trip.
            let _permit = self.thumb_semaphore.acquire(cancel)?;
            let mut reader = handle.open_seekable_reader()?;
            let composite = decode_psd_composite_cancellable(&mut reader, Some(cancel))?;
            if cancel.is_cancelled() {
                return Err(AppError::internal("PSD thumbnail cancelled"));
            }
            let thumb = resize_thumb_fast(&DynamicImage::ImageRgba8(composite.image));
            let png = encode_png_with_icc_arc(&thumb, composite.icc_profile.as_deref())?;
            (png, "image/png")
        } else if is_raw_extension(&ext_lower) {
            // IMG-06: sibling thumbnails come from the embedded preview,
            // never from decoding the sensor data as TIFF.
            let _permit = self.thumb_semaphore.acquire(cancel)?;
            let mut reader = handle.open_seekable_reader()?;
            let preview = extract_raw_preview(&mut reader).ok_or_else(|| {
                AppError::corrupted_document(format!(
                    "RAW file ({}) has no embedded JPEG preview; full RAW decoding is not built in",
                    ext_lower.to_ascii_uppercase()
                ))
            })?;
            let icc = extract_icc_profile_bytes(&preview.jpeg);
            let effective_orientation = if preview.orientation != 1 {
                preview.orientation
            } else {
                extract_exif(&preview.jpeg).orientation
            };
            let (png, mime) = generate_thumb_from_bytes(
                &preview.jpeg,
                effective_orientation,
                None,
                icc.as_deref(),
            )?;
            (png, mime)
        } else if ext_lower == "avif" {
            let raw = read_all_limited(handle.as_ref(), MAX_THUMB_SOURCE_BYTES)?;
            let _ = parse_avif_metadata(&raw[..raw.len().min(HEADER_SAMPLE_BYTES)])?;
            (Arc::from(raw.into_boxed_slice()), "image/avif")
        } else {
            let header = read_up_to(handle.as_ref(), HEADER_SAMPLE_BYTES)?;
            if is_avif_header(&header) {
                let raw = read_all_limited(handle.as_ref(), MAX_THUMB_SOURCE_BYTES)?;
                let _ = parse_avif_metadata(&header)?;
                (Arc::from(raw.into_boxed_slice()), "image/avif")
            } else {
                let _permit = self.thumb_semaphore.acquire(cancel)?;
                if cancel.is_cancelled() {
                    return Err(AppError::internal("thumbnail decode cancelled"));
                }
                let exif = extract_exif(&header);
                let format_hint = format_from_ext(&ext_lower);
                let primary_dims = probe_dimensions_from_header(&header, format_hint);
                let is_jpeg =
                    format_hint == Some(ImageFormat::Jpeg) || header.starts_with(&[0xFF, 0xD8]);
                let fast_thumb = if is_jpeg {
                    try_extract_exif_thumbnail(&header, exif.orientation, primary_dims)
                        .map(|v| Arc::from(v.into_boxed_slice()))
                } else {
                    None
                };
                if let Some(png_bytes) = fast_thumb {
                    let icc = extract_icc_profile_bytes(&header);
                    (embed_icc_in_png(png_bytes, icc.as_deref()), "image/png")
                } else {
                    let is_large = primary_dims.is_none_or(|(w, h)| w.max(h) > TILE_THRESHOLD);
                    let _heavy_permit = if is_large {
                        match &self.decoded_pool {
                            Some(pool) => Some(
                                pool.acquire_heavy_decode(DecodeGatePriority::Prefetch, cancel)?,
                            ),
                            None => None,
                        }
                    } else {
                        None
                    };
                    let (decoded, icc) = decode_with_limits_and_icc(handle.as_ref(), format_hint)?;
                    if cancel.is_cancelled() {
                        return Err(AppError::internal("thumbnail decode cancelled"));
                    }
                    let oriented = apply_exif_orientation(decoded, exif.orientation);
                    let thumb = resize_thumb_fast(&oriented);
                    drop(oriented);
                    drop(_heavy_permit);
                    let icc = icc.or_else(|| {
                        extract_icc_profile_bytes(&header).map(|v| Arc::from(v.into_boxed_slice()))
                    });
                    (
                        encode_png_with_icc_arc(&thumb, icc.as_deref())?,
                        "image/png",
                    )
                }
            }
        };

        {
            let mut cache = self.thumb_cache.lock().unwrap_or_else(|p| p.into_inner());
            cache.insert(cache_key, Arc::clone(&bytes));
        }
        Ok((bytes, mime))
    }

    /// Bounded preview (longest edge `PREVIEW_MAX_EDGE`, at most `max_pixels` pixels) of
    /// a non-tiled static raster, or `None` when the image already fits `max_pixels` or the
    /// engine has nothing smaller to offer: SVG is vector, an animation would lose its
    /// frames, AVIF has no decoder here, and tiled images have their own preview.
    ///
    /// EXIF orientation is applied and the ICC profile kept, like every other preview. The
    /// decode runs behind the shared heavy-decode gate at prefetch priority, so it neither
    /// overlaps another large decode nor delays a foreground open.
    fn bounded_preview_arc(
        &self,
        max_pixels: u64,
        cancel: &CancelToken,
    ) -> Result<Option<AssetPayload>, AppError> {
        if self.info.is_svg || self.info.is_animated || self.info.is_tiled {
            return Ok(None);
        }
        let (width, height) = (self.info.width, self.info.height);
        if u64::from(width) * u64::from(height) <= max_pixels {
            return Ok(None);
        }
        match &self.payload {
            ImagePayload::InMemory { mime, .. } | ImagePayload::StreamHandle { mime, .. }
                if *mime == "image/avif" =>
            {
                return Ok(None);
            }
            ImagePayload::Tiled(_) => return Ok(None),
            ImagePayload::InMemory { .. } | ImagePayload::StreamHandle { .. } => {}
        }
        if cancel.is_cancelled() {
            return Err(AppError::internal("image preview request cancelled"));
        }

        let (tw, th) = bounded_preview_dimensions(width, height, PREVIEW_MAX_EDGE, max_pixels);
        let jpeg = self.info.format == "JPEG" && !self.info.has_alpha;
        let mime = if jpeg { "image/jpeg" } else { "image/png" };
        let cache_key = format!("sibling-preview:{mime}:{tw}x{th}:{}", self.cache_stamp);
        let cached = || {
            self.preview_cache.as_ref().and_then(|cache| {
                cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .get(&cache_key)
            })
        };
        if let Some(hit) = cached() {
            return Ok(Some(AssetPayload::from_arc(hit, mime)));
        }
        let _permit = match &self.decoded_pool {
            Some(pool) => Some(pool.acquire_heavy_decode(DecodeGatePriority::Prefetch, cancel)?),
            None => None,
        };
        // Another request may have produced it while this one waited at the gate.
        if let Some(hit) = cached() {
            return Ok(Some(AssetPayload::from_arc(hit, mime)));
        }

        let ((decoded, decoder_icc), orientation) = match &self.payload {
            ImagePayload::InMemory {
                bytes, oriented, ..
            } => (
                decode_bytes_with_limits_and_icc(bytes, None)?,
                if *oriented {
                    1
                } else {
                    self.info.exif.orientation
                },
            ),
            ImagePayload::StreamHandle { handle, .. } => (
                decode_with_limits_and_icc(handle.as_ref(), None)?,
                self.info.exif.orientation,
            ),
            ImagePayload::Tiled(_) => return Ok(None),
        };
        if cancel.is_cancelled() {
            return Err(AppError::internal("image preview request cancelled"));
        }
        let upright = apply_exif_orientation(decoded, orientation);
        let preview = resize_bounded_preview(&upright, tw, th, cancel)?;
        drop(upright);
        let icc = decoder_icc.or_else(|| self.icc_profile.clone());
        let encoded = if jpeg {
            encode_jpeg_preview_with_icc_arc(&preview, icc.as_deref())?
        } else {
            encode_png_with_icc_arc(&preview, icc.as_deref())?
        };
        if cancel.is_cancelled() {
            return Err(AppError::internal("image preview request cancelled"));
        }
        if let Some(cache) = &self.preview_cache {
            cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(cache_key, Arc::clone(&encoded));
        }
        Ok(Some(AssetPayload::from_arc(encoded, mime)))
    }

    /// Reads display bytes for a verified same-directory sibling so the desktop frontend can
    /// predecode adjacent images off-thread before the user steps to them: the `preview` of a
    /// tiled image, otherwise `raw`.
    ///
    /// `max_pixels` is the largest decoded raster the caller can keep. A static non-tiled
    /// raster above it is answered with a bounded preview instead of the original, so that a
    /// 12 MP photo can still be predecoded. Without it nothing is ever downscaled.
    fn read_sibling_view_arc(
        &self,
        target_uri_raw: &str,
        max_pixels: Option<u64>,
        doc_uri: &ResourceUri,
        cancel: &CancelToken,
    ) -> Result<(Arc<[u8]>, &'static str), AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("sibling view predecode cancelled"));
        }
        let target_uri = ResourceUri::parse(target_uri_raw)?;
        if target_uri.as_str() == doc_uri.as_str() {
            let kind = if self.info.is_tiled && !self.info.is_animated {
                ImageAssetKind::Preview
            } else {
                ImageAssetKind::Raw
            };
            return self.read_asset_arc_cancellable(kind, cancel);
        }

        let vfs = self
            .vfs
            .as_ref()
            .ok_or_else(|| AppError::invalid_uri("sibling view requires VFS"))?;

        let current_entry = vfs.stat(doc_uri)?;
        let target_entry = vfs.stat(&target_uri)?;
        if current_entry.parent_uri != target_entry.parent_uri
            || current_entry.parent_uri.is_none()
            || !is_supported_image_name(&target_entry.name)
        {
            return Err(AppError::invalid_uri("target is not a sibling image"));
        }
        if target_entry.size_bytes.unwrap_or(0) > MAX_SIBLING_VIEW_BYTES {
            return Err(AppError::unsupported_format());
        }

        let ext_lower = target_entry
            .name
            .rsplit_once('.')
            .map(|(_, e)| e.to_ascii_lowercase())
            .unwrap_or_default();

        let handle = vfs.open_read(&target_uri)?;
        let mut sibling_session = ImageViewerSession::open(Arc::from(handle), &ext_lower)?;
        if let Some(pool) = &self.decoded_pool {
            sibling_session.set_decoded_pool(Arc::clone(pool));
        }
        if let Some(cache) = &self.preview_cache {
            sibling_session.set_preview_cache(Arc::clone(cache));
        }
        if let ImagePayload::Tiled(pyramid) = &sibling_session.payload {
            if !sibling_session.info().is_animated {
                return Ok((pyramid.preview_png_arc_for_prefetch(cancel)?, "image/png"));
            }
        }
        if let Some(budget) = max_pixels {
            if let Some(preview) = sibling_session.bounded_preview_arc(budget, cancel)? {
                return Ok((preview.bytes, preview.mime));
            }
        }
        sibling_session.read_asset_arc_cancellable(ImageAssetKind::Raw, cancel)
    }
}

trait BytesSvgHint {
    fn lstrip_svg_like(&self) -> bool;
}

impl BytesSvgHint for [u8] {
    fn lstrip_svg_like(&self) -> bool {
        let head = &self[..self.len().min(64)];
        let text = String::from_utf8_lossy(head);
        let trimmed = text.trim_start();
        trimmed.starts_with("<svg") || trimmed.starts_with("<?xml")
    }
}

fn embed_icc_in_png(png: Arc<[u8]>, icc: Option<&[u8]>) -> Arc<[u8]> {
    let Some(icc) = icc.filter(|v| !v.is_empty()) else {
        return png;
    };
    match image::load_from_memory_with_format(&png, ImageFormat::Png) {
        Ok(img) => encode_png_with_icc_arc(&img, Some(icc)).unwrap_or(png),
        Err(_) => png,
    }
}

fn generate_thumb_from_bytes(
    bytes: &[u8],
    orientation: u32,
    format_hint: Option<ImageFormat>,
    icc_profile: Option<&[u8]>,
) -> Result<(Arc<[u8]>, &'static str), AppError> {
    let mut r = ImageReader::new(Cursor::new(bytes));
    if let Some(fmt) = format_hint {
        r.set_format(fmt);
    } else {
        r = r
            .with_guessed_format()
            .map_err(|e| AppError::corrupted_document(format!("guess thumb format: {e}")))?;
    }
    r.limits(build_decode_limits());
    let mut decoder = r
        .into_decoder()
        .map_err(|e| AppError::corrupted_document(format!("decode thumb: {e}")))?;
    let decoder_icc = decoder
        .icc_profile()
        .ok()
        .flatten()
        .filter(|v| !v.is_empty());
    let decoded = DynamicImage::from_decoder(decoder)
        .map_err(|e| AppError::corrupted_document(format!("decode thumb: {e}")))?;
    let oriented = apply_exif_orientation(decoded, orientation);
    let thumb = resize_thumb_fast(&oriented);
    let icc = decoder_icc.as_deref().or(icc_profile);
    Ok((encode_png_with_icc_arc(&thumb, icc)?, "image/png"))
}

struct RasterMetadata {
    width: u32,
    height: u32,
    color_space: String,
    color_profile: Option<String>,
    bit_depth: Option<u8>,
    has_alpha: bool,
    format: Option<ImageFormat>,
    is_animated: bool,
}

impl AssetProvider for ImageViewerSession {
    fn read_asset(
        &self,
        sub_path: &str,
        query: Option<&str>,
        ctx: &InvokeContext<'_>,
    ) -> Result<AssetPayload, AppError> {
        let parts: Vec<&str> = sub_path
            .trim_start_matches('/')
            .split('/')
            .filter(|s| !s.is_empty())
            .collect();
        match parts.as_slice() {
            ["raw"] => {
                let (bytes, mime) =
                    self.read_asset_arc_cancellable(ImageAssetKind::Raw, &ctx.cancel)?;
                Ok(AssetPayload::from_arc(bytes, mime))
            }
            ["preview"] => {
                let (bytes, mime) =
                    self.read_asset_arc_cancellable(ImageAssetKind::Preview, &ctx.cancel)?;
                Ok(AssetPayload::from_arc(bytes, mime))
            }
            ["copy-image"] => {
                let (bytes, mime) = self.read_copy_image_arc_cancellable(&ctx.cancel)?;
                Ok(AssetPayload::from_arc(bytes, mime))
            }
            ["thumb"] => {
                let (bytes, mime) =
                    self.read_asset_arc_cancellable(ImageAssetKind::Thumb, &ctx.cancel)?;
                Ok(AssetPayload::from_arc(bytes, mime))
            }
            ["sibling-thumb"] => {
                let raw_uri = extract_query_param(query, "uri")
                    .ok_or_else(|| AppError::invalid_uri("missing sibling-thumb uri"))?;
                let (bytes, mime) =
                    self.read_sibling_thumb_arc(&raw_uri, ctx.doc_uri, &ctx.cancel)?;
                Ok(AssetPayload::from_arc(bytes, mime))
            }
            ["sibling-view"] => {
                let raw_uri = extract_query_param(query, "uri")
                    .ok_or_else(|| AppError::invalid_uri("missing sibling-view uri"))?;
                // Optional: the largest decoded raster, in pixels, the caller can keep.
                let max_pixels = match extract_query_param(query, "max_px") {
                    Some(raw) => Some(
                        raw.parse::<u64>()
                            .ok()
                            .filter(|px| *px > 0)
                            .ok_or_else(|| AppError::invalid_uri("invalid sibling-view max_px"))?,
                    ),
                    None => None,
                };
                let (bytes, mime) =
                    self.read_sibling_view_arc(&raw_uri, max_pixels, ctx.doc_uri, &ctx.cancel)?;
                Ok(AssetPayload::from_arc(bytes, mime))
            }
            ["tile", z, x, y] => {
                let z = z
                    .parse::<u32>()
                    .map_err(|_| AppError::invalid_uri(sub_path))?;
                let x = x
                    .parse::<u32>()
                    .map_err(|_| AppError::invalid_uri(sub_path))?;
                let y = y
                    .parse::<u32>()
                    .map_err(|_| AppError::invalid_uri(sub_path))?;
                let (bytes, mime) =
                    self.read_asset_arc_cancellable(ImageAssetKind::Tile { z, x, y }, &ctx.cancel)?;
                Ok(AssetPayload::from_arc(bytes, mime))
            }
            ["page", idx] => {
                let index = idx
                    .parse::<u32>()
                    .map_err(|_| AppError::invalid_uri(sub_path))?;
                let (bytes, mime) =
                    self.read_asset_arc_cancellable(ImageAssetKind::Page { index }, &ctx.cancel)?;
                Ok(AssetPayload::from_arc(bytes, mime))
            }
            _ => Err(AppError::invalid_uri(sub_path)),
        }
    }
}

impl DocumentSession for ImageViewerSession {
    fn viewer_kind(&self) -> &'static str {
        "image"
    }

    fn capabilities(&self) -> DocumentCapabilities {
        DocumentCapabilities {
            read: true,
            search: false,
            outline: false,
            text_extract: false,
            edit: false,
            export: false,
        }
    }

    fn metadata(&self) -> Result<DocumentMetadata, AppError> {
        Ok(DocumentMetadata {
            title: self.title.clone(),
            mime_or_ext: self.info.format.to_ascii_lowercase(),
            size_bytes: Some(self.info.file_size),
        })
    }

    fn outline(&self) -> Result<Vec<OutlineNode>, AppError> {
        Ok(Vec::new())
    }

    fn extract_text_stream(
        &self,
        _sink: &mut dyn FnMut(TextChunk) -> Result<(), AppError>,
    ) -> Result<(), AppError> {
        Ok(())
    }

    fn invoke(
        self: Arc<Self>,
        action: &str,
        payload: serde_json::Value,
        ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        let to_json = |val: Result<serde_json::Value, serde_json::Error>| {
            val.map_err(|e| AppError::internal(format!("serialize image response: {e}")))
        };
        match action {
            GET_INFO_ACTION => to_json(serde_json::to_value(self.info())),
            LIST_SIBLINGS_ACTION => to_json(serde_json::to_value(self.list_siblings(ctx.doc_uri)?)),
            ImageSiblingWindowArgs::ACTION => {
                let args: ImageSiblingWindowArgs =
                    serde_json::from_value(payload).map_err(|e| {
                        AppError::internal(format!("invalid image.sibling_window: {e}"))
                    })?;
                to_json(serde_json::to_value(self.sibling_window(args, ctx)?))
            }
            _ => Err(AppError::unsupported_action("image", action)),
        }
    }

    fn as_asset_provider(&self) -> Option<&dyn AssetProvider> {
        Some(self)
    }

    fn trim_memory(&self) {
        self.thumb_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        if let ImagePayload::Tiled(pyramid) = &self.payload {
            pyramid.trim_caches();
        }
    }
}

fn inspect_reader<R: std::io::BufRead + std::io::Seek>(
    reader: R,
    format_hint: Option<ImageFormat>,
    small_bytes: Option<&[u8]>,
    header_sample: &[u8],
) -> Result<RasterMetadata, AppError> {
    let mut configured = ImageReader::new(reader)
        .with_guessed_format()
        .map_err(|e| AppError::corrupted_document(format!("guess image format: {e}")))?;
    if configured.format().is_none() {
        if let Some(fmt) = format_hint {
            configured.set_format(fmt);
        }
    }
    let detected = configured.format();
    configured.limits(build_decode_limits());
    let mut decoder = configured
        .into_decoder()
        .map_err(|e| AppError::corrupted_document(format!("corrupted image header: {e}")))?;
    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 || w > 24_000 || h > 24_000 {
        return Err(AppError::corrupted_document(format!(
            "invalid image dimensions {w}x{h}"
        )));
    }
    let color_type = decoder.color_type();
    let color = format!("{color_type:?}");
    let bit_depth = color_type_bit_depth(color_type);
    let color_profile = decoder
        .icc_profile()
        .ok()
        .flatten()
        .filter(|v| !v.is_empty())
        .and_then(|icc| parse_icc_desc_tag(&icc));
    let mut has_alpha = color_type.has_alpha();
    if !has_alpha
        && detected == Some(ImageFormat::Png)
        && header_sample.windows(4).any(|w| w == b"tRNS")
    {
        has_alpha = true;
    }
    if !has_alpha && detected == Some(ImageFormat::Gif) {
        // GIF89a graphic control extension often marks a transparent color index.
        if header_sample
            .windows(4)
            .any(|w| w[0] == 0x21 && w[1] == 0xF9 && (w[3] & 0x01) != 0)
        {
            has_alpha = true;
        }
    }
    let is_animated = detect_animated(detected, small_bytes, header_sample);
    Ok(RasterMetadata {
        width: w,
        height: h,
        color_space: color,
        color_profile,
        bit_depth,
        has_alpha,
        format: detected,
        is_animated,
    })
}

fn color_type_bit_depth(ct: image::ColorType) -> Option<u8> {
    use image::ColorType;
    match ct {
        ColorType::L8 | ColorType::La8 | ColorType::Rgb8 | ColorType::Rgba8 => Some(8),
        ColorType::L16 | ColorType::La16 | ColorType::Rgb16 | ColorType::Rgba16 => Some(16),
        ColorType::Rgb32F | ColorType::Rgba32F => Some(32),
        _ => None,
    }
}

fn detect_animated(
    detected: Option<ImageFormat>,
    small_bytes: Option<&[u8]>,
    header_sample: &[u8],
) -> bool {
    match detected {
        Some(ImageFormat::Gif) => {
            if let Some(bytes) = small_bytes {
                if image::codecs::gif::GifDecoder::new(Cursor::new(bytes))
                    .map(|gd| gd.into_frames().take(2).count() > 1)
                    .unwrap_or(false)
                {
                    return true;
                }
            }
            if header_sample
                .windows(11)
                .any(|w| w == b"NETSCAPE2.0" || w == b"ANIMEXTS1.0")
            {
                return true;
            }
            let gce_count = header_sample
                .windows(3)
                .filter(|w| w[0] == 0x21 && w[1] == 0xF9 && w[2] == 0x04)
                .count();
            gce_count > 1
        }
        Some(ImageFormat::WebP) => has_animated_webp(header_sample),
        Some(ImageFormat::Png) => has_apng_actl(header_sample),
        _ => false,
    }
}

fn has_animated_webp(bytes: &[u8]) -> bool {
    if bytes.len() < 12 || &bytes[..4] != b"RIFF" || &bytes[8..12] != b"WEBP" {
        return false;
    }
    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let fourcc = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes([
            bytes[pos + 4],
            bytes[pos + 5],
            bytes[pos + 6],
            bytes[pos + 7],
        ]) as usize;
        let data_start = pos + 8;
        if fourcc == b"ANIM" {
            return true;
        }
        if fourcc == b"VP8X" && data_start < bytes.len() && (bytes[data_start] & 0x02) != 0 {
            return true;
        }
        let Some(next) = data_start
            .checked_add(size)
            .map(|end| end.saturating_add(size & 1))
        else {
            break;
        };
        pos = next;
    }
    false
}

fn has_apng_actl(bytes: &[u8]) -> bool {
    if !bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return false;
    }
    let mut pos = 8usize;
    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes([bytes[pos], bytes[pos + 1], bytes[pos + 2], bytes[pos + 3]])
            as usize;
        let kind = &bytes[pos + 4..pos + 8];
        if kind == b"acTL" {
            return true;
        }
        if kind == b"IDAT" || kind == b"IEND" {
            break;
        }
        let Some(next) = pos.checked_add(12).and_then(|v| v.checked_add(len)) else {
            break;
        };
        pos = next;
    }
    false
}

struct AvifMetadata {
    width: u32,
    height: u32,
    bit_depth: Option<u8>,
    has_alpha: bool,
    is_animated: bool,
    color_profile: Option<String>,
    exif: ImageExifMetadata,
}

fn parse_avif_metadata(header: &[u8]) -> Result<AvifMetadata, AppError> {
    if !is_avif_header(header) {
        return Err(AppError::corrupted_document("invalid AVIF header"));
    }
    let is_animated = header.len() >= 12 && &header[8..12] == b"avis";
    let mut width = 0u32;
    let mut height = 0u32;
    let mut bit_depth: Option<u8> = None;
    let mut has_alpha = false;
    let mut color_profile: Option<String> = None;
    let mut exif = ImageExifMetadata::default();

    scan_isobmff_boxes(
        header,
        0,
        header.len(),
        &mut width,
        &mut height,
        &mut bit_depth,
        &mut has_alpha,
        &mut color_profile,
        &mut exif,
    );

    if width == 0 || height == 0 {
        return Err(AppError::corrupted_document("AVIF missing ispe dimensions"));
    }
    if width > MAX_DECODE_DIMENSION
        || height > MAX_DECODE_DIMENSION
        || u64::from(width) * u64::from(height) * 4 > MAX_DECODE_ALLOC_BYTES
    {
        return Err(AppError::corrupted_document(format!(
            "invalid image dimensions {width}x{height}"
        )));
    }
    // irot/EXIF orientation transposes the displayed dimensions.
    if orientation_swaps_axes(exif.orientation) {
        std::mem::swap(&mut width, &mut height);
    }
    Ok(AvifMetadata {
        width,
        height,
        bit_depth,
        has_alpha,
        is_animated,
        color_profile,
        exif,
    })
}

#[allow(clippy::too_many_arguments)]
fn scan_isobmff_boxes(
    data: &[u8],
    start: usize,
    end: usize,
    width: &mut u32,
    height: &mut u32,
    bit_depth: &mut Option<u8>,
    has_alpha: &mut bool,
    color_profile: &mut Option<String>,
    exif: &mut ImageExifMetadata,
) {
    let mut pos = start;
    while pos + 8 <= end {
        let raw_size = u32::from_be_bytes([data[pos], data[pos + 1], data[pos + 2], data[pos + 3]]);
        let kind = &data[pos + 4..pos + 8];
        let (hdr_size, box_end) = if raw_size == 1 {
            if pos + 16 > end {
                break;
            }
            let sz64 = u64::from_be_bytes([
                data[pos + 8],
                data[pos + 9],
                data[pos + 10],
                data[pos + 11],
                data[pos + 12],
                data[pos + 13],
                data[pos + 14],
                data[pos + 15],
            ]);
            let end_u = pos
                .saturating_add(sz64.min(usize::MAX as u64) as usize)
                .min(end);
            (16usize, end_u)
        } else if raw_size == 0 {
            (8usize, end)
        } else {
            let sz = raw_size as usize;
            if sz < 8 {
                break;
            }
            (8usize, pos.saturating_add(sz).min(end))
        };
        let payload_start = pos + hdr_size;
        if payload_start > box_end {
            break;
        }
        let payload = &data[payload_start..box_end];
        if kind == b"ispe" && payload.len() >= 12 && *width == 0 {
            let w = u32::from_be_bytes([payload[4], payload[5], payload[6], payload[7]]);
            let h = u32::from_be_bytes([payload[8], payload[9], payload[10], payload[11]]);
            if w > 0 && h > 0 {
                *width = w;
                *height = h;
            }
        } else if kind == b"pixi" && payload.len() >= 6 && bit_depth.is_none() {
            let num_ch = payload[4] as usize;
            if num_ch > 0 && payload.len() >= 5 + num_ch {
                *bit_depth = Some(payload[5]);
                if num_ch >= 4 {
                    *has_alpha = true;
                }
            }
        } else if kind == b"auxC"
            && payload
                .windows(b"auxiliary:alpha".len())
                .any(|w| w == b"auxiliary:alpha")
        {
            *has_alpha = true;
        } else if kind == b"colr" && payload.len() > 4 && color_profile.is_none() {
            // 'prof' / 'rICC' colour type followed by the ICC profile.
            if &payload[..4] == b"prof" || &payload[..4] == b"rICC" {
                *color_profile = parse_icc_desc_tag(&payload[4..]);
            } else if &payload[..4] == b"nclx" {
                *color_profile = Some("nclx".to_string());
            }
        } else if kind == b"irot" && !payload.is_empty() && exif.orientation == 1 {
            // angle is in 90-degree counter-clockwise steps to apply.
            exif.orientation = match payload[0] & 0x03 {
                1 => 8,
                2 => 3,
                3 => 6,
                _ => 1,
            };
        } else if kind == b"Exif" && payload.len() > 4 {
            // Exif item data: 4-byte offset to the TIFF header, then TIFF.
            let tiff_offset =
                u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]) as usize;
            if let Some(tiff) = payload.get(4 + tiff_offset..) {
                let parsed = extract_exif_from_tiff(tiff);
                if parsed != ImageExifMetadata::default() {
                    *exif = parsed;
                }
            }
        } else if kind == b"meta" && payload.len() > 4 {
            // `meta` is a FullBox (4 bytes version+flags before child boxes).
            scan_isobmff_boxes(
                data,
                payload_start + 4,
                box_end,
                width,
                height,
                bit_depth,
                has_alpha,
                color_profile,
                exif,
            );
        } else if matches!(kind, b"iprp" | b"ipco" | b"moov" | b"trak") {
            scan_isobmff_boxes(
                data,
                payload_start,
                box_end,
                width,
                height,
                bit_depth,
                has_alpha,
                color_profile,
                exif,
            );
        }
        pos = box_end;
    }
}

fn extract_query_param(query: Option<&str>, key: &str) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == key {
                return percent_decode(v);
            }
        }
    }
    None
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).ok()?;
                let val = u8::from_str_radix(hex, 16).ok()?;
                out.push(val);
                i += 3;
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

/// Read at most `limit + 1` bytes and reject anything larger, regardless of
/// whether the size hint was missing or lied.
fn read_all_limited(handle: &dyn ResourceHandle, limit: u64) -> Result<Vec<u8>, AppError> {
    if handle.size_bytes().is_some_and(|sz| sz > limit) {
        return Err(AppError::corrupted_document(
            "image file exceeds size limit for its format",
        ));
    }
    let mut reader = handle.open_reader()?;
    let mut buf = Vec::with_capacity(limit.min(4 * 1024 * 1024) as usize);
    reader
        .by_ref()
        .take(limit.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| AppError::internal(format!("read image bytes: {e}")))?;
    if buf.len() as u64 > limit {
        return Err(AppError::corrupted_document(
            "image file exceeds size limit for its format",
        ));
    }
    Ok(buf)
}

/// Read up to `limit` bytes; `None` when the source is larger (caller falls
/// back to the streaming/large-file path instead of failing).
fn read_all_capped(handle: &dyn ResourceHandle, limit: u64) -> Result<Option<Vec<u8>>, AppError> {
    let mut reader = handle.open_reader()?;
    let mut buf = Vec::with_capacity(limit.min(4 * 1024 * 1024) as usize);
    reader
        .by_ref()
        .take(limit.saturating_add(1))
        .read_to_end(&mut buf)
        .map_err(|e| AppError::internal(format!("read image bytes: {e}")))?;
    if buf.len() as u64 > limit {
        return Ok(None);
    }
    Ok(Some(buf))
}

fn read_up_to_from_reader(reader: &mut dyn Read, limit: usize) -> Result<Vec<u8>, AppError> {
    let mut buf = vec![0u8; limit];
    let mut total = 0usize;
    while total < limit {
        let n = reader
            .read(&mut buf[total..])
            .map_err(|e| AppError::internal(format!("read header bytes: {e}")))?;
        if n == 0 {
            break;
        }
        total += n;
    }
    buf.truncate(total);
    Ok(buf)
}

fn read_up_to(handle: &dyn ResourceHandle, limit: usize) -> Result<Vec<u8>, AppError> {
    let mut reader = handle.open_reader()?;
    read_up_to_from_reader(&mut reader, limit)
}

#[derive(Default)]
struct ScannedMetadata {
    exif_tiff: Option<Vec<u8>>,
    icc_profile: Option<Vec<u8>>,
}

fn scan_metadata_segments_in_bytes(bytes: &[u8]) -> ScannedMetadata {
    let mut cursor = Cursor::new(bytes.to_vec());
    scan_metadata_segments_in_reader(&mut cursor)
}

/// Walk JPEG APPn / PNG chunk / WebP chunk headers, capturing only EXIF and
/// ICC payloads and seeking over everything else, so metadata beyond the
/// 256 KiB header sample is still found without reading the whole file.
fn scan_metadata_segments_in_reader<R: Read + Seek>(reader: &mut R) -> ScannedMetadata {
    let mut out = ScannedMetadata::default();
    let mut magic = [0u8; 12];
    if reader.seek(SeekFrom::Start(0)).is_err() || read_exact_or_eof(reader, &mut magic).is_err() {
        return out;
    }
    if magic.starts_with(&[0xFF, 0xD8]) {
        scan_jpeg_segments(reader, &mut out);
    } else if magic.starts_with(&[0x89, b'P', b'N', b'G']) {
        scan_png_chunks(reader, &mut out);
    } else if &magic[..4] == b"RIFF" && &magic[8..12] == b"WEBP" {
        scan_webp_chunks(reader, &mut out);
    }
    out
}

fn read_exact_or_eof<R: Read>(reader: &mut R, buf: &mut [u8]) -> std::io::Result<()> {
    let mut filled = 0;
    while filled < buf.len() {
        let n = reader.read(&mut buf[filled..])?;
        if n == 0 {
            return Err(std::io::Error::from(std::io::ErrorKind::UnexpectedEof));
        }
        filled += n;
    }
    Ok(())
}

fn read_capped<R: Read>(reader: &mut R, len: usize, cap: usize) -> Option<Vec<u8>> {
    if len > cap {
        return None;
    }
    let mut buf = vec![0u8; len];
    read_exact_or_eof(reader, &mut buf).ok()?;
    Some(buf)
}

fn scan_jpeg_segments<R: Read + Seek>(reader: &mut R, out: &mut ScannedMetadata) {
    let mut icc_chunks: Vec<(u8, Vec<u8>)> = Vec::new();
    let mut pos: u64 = 2;
    loop {
        if pos > MAX_METADATA_SCAN_BYTES || reader.seek(SeekFrom::Start(pos)).is_err() {
            break;
        }
        let mut marker = [0u8; 2];
        if read_exact_or_eof(reader, &mut marker).is_err() || marker[0] != 0xFF {
            break;
        }
        let code = marker[1];
        if code == 0xD9 || code == 0xDA || code == 0x00 {
            break;
        }
        if (0xD0..=0xD8).contains(&code) {
            pos += 2;
            continue;
        }
        let mut len_buf = [0u8; 2];
        if read_exact_or_eof(reader, &mut len_buf).is_err() {
            break;
        }
        let seg_len = u16::from_be_bytes(len_buf) as u64;
        if seg_len < 2 {
            break;
        }
        let payload_len = (seg_len - 2) as usize;
        let capture = (code == 0xE1 && out.exif_tiff.is_none()) || code == 0xE2;
        if capture {
            if let Some(payload) = read_capped(reader, payload_len, MAX_EXIF_SEGMENT_BYTES) {
                if code == 0xE1 && payload.starts_with(b"Exif\0\0") {
                    out.exif_tiff = Some(payload[6..].to_vec());
                } else if code == 0xE2
                    && payload.len() > 14
                    && payload.starts_with(b"ICC_PROFILE\0")
                {
                    icc_chunks.push((payload[12], payload[14..].to_vec()));
                }
            }
        }
        pos += 2 + seg_len;
        if out.exif_tiff.is_some() && !icc_chunks.is_empty() {
            // Keep scanning a little for remaining ICC chunks is handled by
            // the loop; stop only at SOS/EOI or the scan cap.
        }
    }
    if !icc_chunks.is_empty() {
        icc_chunks.sort_by_key(|(seq, _)| *seq);
        let mut icc = Vec::new();
        for (_, chunk) in icc_chunks {
            if icc.len().saturating_add(chunk.len()) > MAX_EXIF_SEGMENT_BYTES {
                return;
            }
            icc.extend_from_slice(&chunk);
        }
        out.icc_profile = Some(icc);
    }
}

fn scan_png_chunks<R: Read + Seek>(reader: &mut R, out: &mut ScannedMetadata) {
    let mut pos: u64 = 8;
    loop {
        if pos > MAX_METADATA_SCAN_BYTES || reader.seek(SeekFrom::Start(pos)).is_err() {
            break;
        }
        let mut head = [0u8; 8];
        if read_exact_or_eof(reader, &mut head).is_err() {
            break;
        }
        let len = u32::from_be_bytes(head[..4].try_into().unwrap()) as u64;
        let kind = &head[4..8];
        if kind == b"IDAT" || kind == b"IEND" {
            break;
        }
        if kind == b"eXIf" && out.exif_tiff.is_none() {
            if let Some(payload) = read_capped(reader, len as usize, MAX_EXIF_SEGMENT_BYTES) {
                out.exif_tiff = Some(payload);
            }
        }
        pos += 12 + len;
    }
}

fn scan_webp_chunks<R: Read + Seek>(reader: &mut R, out: &mut ScannedMetadata) {
    let mut pos: u64 = 12;
    loop {
        if pos > MAX_METADATA_SCAN_BYTES || reader.seek(SeekFrom::Start(pos)).is_err() {
            break;
        }
        let mut head = [0u8; 8];
        if read_exact_or_eof(reader, &mut head).is_err() {
            break;
        }
        let size = u32::from_le_bytes(head[4..8].try_into().unwrap()) as u64;
        let kind = &head[..4];
        if (kind == b"EXIF" && out.exif_tiff.is_none())
            || (kind == b"ICCP" && out.icc_profile.is_none())
        {
            if let Some(payload) = read_capped(reader, size as usize, MAX_EXIF_SEGMENT_BYTES) {
                if kind == b"EXIF" {
                    out.exif_tiff = Some(payload);
                } else {
                    out.icc_profile = Some(payload);
                }
            }
        }
        if out.exif_tiff.is_some() && out.icc_profile.is_some() {
            break;
        }
        pos += 8 + size + (size & 1);
    }
}

fn probe_dimensions_from_header(
    header: &[u8],
    format_hint: Option<ImageFormat>,
) -> Option<(u32, u32)> {
    let mut reader = ImageReader::new(Cursor::new(header));
    if let Some(fmt) = format_hint {
        reader.set_format(fmt);
    } else {
        reader = reader.with_guessed_format().ok()?;
    }
    reader.limits(build_decode_limits());
    let decoder = reader.into_decoder().ok()?;
    Some(decoder.dimensions())
}

fn format_from_ext(ext: &str) -> Option<ImageFormat> {
    match ext {
        "png" => Some(ImageFormat::Png),
        "jpg" | "jpeg" => Some(ImageFormat::Jpeg),
        "webp" => Some(ImageFormat::WebP),
        "gif" => Some(ImageFormat::Gif),
        "bmp" => Some(ImageFormat::Bmp),
        "ico" => Some(ImageFormat::Ico),
        "tif" | "tiff" => Some(ImageFormat::Tiff),
        _ => None,
    }
}

fn format_display_name(fmt: Option<ImageFormat>, ext: &str) -> &'static str {
    match fmt {
        Some(ImageFormat::Png) => "PNG",
        Some(ImageFormat::Jpeg) => "JPEG",
        Some(ImageFormat::WebP) => "WebP",
        Some(ImageFormat::Gif) => "GIF",
        Some(ImageFormat::Bmp) => "BMP",
        Some(ImageFormat::Ico) => "ICO",
        Some(ImageFormat::Tiff) => "TIFF",
        _ => match ext {
            "jpg" | "jpeg" => "JPEG",
            "webp" => "WebP",
            "gif" => "GIF",
            "bmp" => "BMP",
            "ico" => "ICO",
            "tif" | "tiff" => "TIFF",
            _ => "PNG",
        },
    }
}

fn mime_for_raster(fmt: Option<ImageFormat>, ext: &str) -> &'static str {
    match fmt {
        Some(ImageFormat::Png) => "image/png",
        Some(ImageFormat::Jpeg) => "image/jpeg",
        Some(ImageFormat::WebP) => "image/webp",
        Some(ImageFormat::Gif) => "image/gif",
        Some(ImageFormat::Bmp) => "image/bmp",
        Some(ImageFormat::Ico) => "image/x-icon",
        Some(ImageFormat::Tiff) => "image/png",
        _ => match ext {
            "jpg" | "jpeg" => "image/jpeg",
            "webp" => "image/webp",
            "gif" => "image/gif",
            "bmp" => "image/bmp",
            "ico" => "image/x-icon",
            _ => "image/png",
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ErrorCode, ReadSeek, ResourceKind, ResourceUri, VfsEntry};
    use std::path::Path;

    struct MemImageHandle {
        uri: ResourceUri,
        bytes: Arc<Vec<u8>>,
    }

    impl ResourceHandle for MemImageHandle {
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

    fn handle_for(name: &str, bytes: Vec<u8>) -> Arc<dyn ResourceHandle> {
        Arc::new(MemImageHandle {
            uri: ResourceUri::parse(&format!("file:///D:/{name}")).unwrap(),
            bytes: Arc::new(bytes),
        })
    }

    #[test]
    fn raw_opens_as_embedded_preview_with_original_size() {
        let bytes = crate::raw_preview::tests::synthetic_nef();
        let session = ImageViewerSession::open(handle_for("photo.nef", bytes), "nef")
            .expect("raw preview opens");
        let info = session.info();
        assert!(info.is_raw_preview);
        assert_eq!(info.format, "NEF RAW");
        // Orientation 6 swaps axes: preview 1600x1067 shown as 1067x1600,
        // original 6000x4000 shown as 4000x6000.
        assert_eq!((info.width, info.height), (1067, 1600));
        assert_eq!(info.original_width, Some(4000));
        assert_eq!(info.original_height, Some(6000));
        let (raw, mime) = session.read_asset(ImageAssetKind::Raw).expect("raw asset");
        assert_eq!(mime, "image/jpeg");
        assert!(raw.starts_with(&[0xFF, 0xD8]));
        let (thumb, thumb_mime) = session.read_asset(ImageAssetKind::Thumb).expect("thumb");
        assert_eq!(thumb_mime, "image/png");
        assert!(thumb.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn psd_opens_as_merged_composite_with_badge_fields() {
        let planes = vec![vec![255, 0], vec![0, 255], vec![0, 0]];
        let bytes = crate::psd_preview::tests::build_psd(2, 1, 8, 3, 1, &planes, None, false);
        let session =
            ImageViewerSession::open(handle_for("art.psd", bytes), "psd").expect("psd opens");
        let info = session.info();
        assert!(info.is_psd_preview);
        assert!(!info.is_raw_preview);
        assert_eq!(info.format, "PSD");
        assert_eq!((info.width, info.height), (2, 1));
        assert_eq!(info.original_width, Some(2));
        let (raw, mime) = session.read_asset(ImageAssetKind::Raw).expect("psd asset");
        assert_eq!(mime, "image/png");
        let decoded = image::load_from_memory(&raw).expect("png").to_rgba8();
        assert_eq!(decoded.get_pixel(0, 0).0, [255, 0, 0, 255]);
        assert_eq!(decoded.get_pixel(1, 0).0, [0, 255, 0, 255]);
    }

    #[test]
    fn raw_without_preview_degrades_explicitly() {
        let mut bytes = b"II*\0".to_vec();
        bytes.extend_from_slice(&8u32.to_le_bytes());
        bytes.extend_from_slice(&0u16.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        let err = ImageViewerSession::open(handle_for("photo.dng", bytes), "dng")
            .err()
            .expect("no preview must fail");
        let detail = format!("{:?}", err.params);
        assert!(detail.contains("no embedded JPEG preview"), "{detail}");
    }

    struct TiffPageSpec {
        width: u32,
        height: u32,
        rgb: [u8; 3],
        orientation: u16,
        icc: Option<Vec<u8>>,
        corrupt_strip: bool,
    }

    fn build_multipage_tiff(pages: &[TiffPageSpec]) -> Vec<u8> {
        let mut buf = b"II".to_vec();
        buf.extend_from_slice(&42u16.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        let mut first_ifd = 0u32;
        let mut prev_patch: Option<usize> = None;
        for page in pages {
            let strip_offset = buf.len() as u32;
            for _ in 0..(page.width * page.height) {
                buf.extend_from_slice(&page.rgb);
            }
            let strip_bytes = page.width * page.height * 3;
            let bps_offset = buf.len() as u32;
            for _ in 0..3 {
                buf.extend_from_slice(&8u16.to_le_bytes());
            }
            let icc_offset = buf.len() as u32;
            if let Some(icc) = &page.icc {
                buf.extend_from_slice(icc);
            }
            let ifd_offset = buf.len() as u32;
            if first_ifd == 0 {
                first_ifd = ifd_offset;
            }
            if let Some(patch) = prev_patch {
                buf[patch..patch + 4].copy_from_slice(&ifd_offset.to_le_bytes());
            }
            let strip_value = if page.corrupt_strip {
                0xFFFF_F000
            } else {
                strip_offset
            };
            let mut entries: Vec<(u16, u16, u32, u32)> = vec![
                (256, 4, 1, page.width),
                (257, 4, 1, page.height),
                (258, 3, 3, bps_offset),
                (259, 3, 1, 1),
                (262, 3, 1, 2),
                (273, 4, 1, strip_value),
                (274, 3, 1, u32::from(page.orientation)),
                (277, 3, 1, 3),
                (278, 4, 1, page.height),
                (279, 4, 1, strip_bytes),
            ];
            if let Some(icc) = &page.icc {
                entries.push((34675, 7, icc.len() as u32, icc_offset));
            }
            buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            for (tag, ty, count, value) in entries {
                buf.extend_from_slice(&tag.to_le_bytes());
                buf.extend_from_slice(&ty.to_le_bytes());
                buf.extend_from_slice(&count.to_le_bytes());
                // SHORT values sit in the low bytes of the 4-byte field.
                buf.extend_from_slice(&value.to_le_bytes());
            }
            prev_patch = Some(buf.len());
            buf.extend_from_slice(&0u32.to_le_bytes());
        }
        buf[4..8].copy_from_slice(&first_ifd.to_le_bytes());
        buf
    }

    fn tiff_page(width: u32, height: u32, rgb: [u8; 3], orientation: u16) -> TiffPageSpec {
        TiffPageSpec {
            width,
            height,
            rgb,
            orientation,
            icc: None,
            corrupt_strip: false,
        }
    }

    fn test_icc_profile(name: &str) -> Vec<u8> {
        // Structurally valid ICC v4 profile with an mluc desc tag.
        let mut icc = vec![0u8; 256];
        icc[36..40].copy_from_slice(b"acsp");
        icc[128..132].copy_from_slice(&1u32.to_be_bytes());
        icc[132..136].copy_from_slice(b"desc");
        icc[136..140].copy_from_slice(&144u32.to_be_bytes());
        icc[140..144].copy_from_slice(&48u32.to_be_bytes());
        let tag = &mut icc[144..192];
        tag[0..4].copy_from_slice(b"mluc");
        tag[8..12].copy_from_slice(&1u32.to_be_bytes());
        tag[12..16].copy_from_slice(&12u32.to_be_bytes());
        let utf16: Vec<u8> = name.encode_utf16().flat_map(|u| u.to_be_bytes()).collect();
        tag[20..24].copy_from_slice(&(utf16.len() as u32).to_be_bytes());
        tag[24..28].copy_from_slice(&28u32.to_be_bytes());
        tag[28..28 + utf16.len()].copy_from_slice(&utf16);
        icc
    }

    #[test]
    fn multipage_tiff_isolates_damaged_page_and_routes_pages() {
        use omniview_core::{EngineEvent, EventSink};
        struct NullSink;
        impl EventSink for NullSink {
            fn emit(&self, _: EngineEvent) {}
        }
        let page_icc = test_icc_profile("Page Two");
        let mut damaged = tiff_page(4, 2, [0, 255, 0], 1);
        damaged.corrupt_strip = true;
        let mut last = tiff_page(4, 2, [0, 0, 255], 6);
        last.icc = Some(page_icc.clone());
        let mut first = tiff_page(4, 2, [255, 0, 0], 1);
        first.icc = Some(test_icc_profile("Page Zero"));
        let bytes = build_multipage_tiff(&[first, damaged, last]);
        let session =
            ImageViewerSession::open(handle_for("scan.tiff", bytes), "tiff").expect("open");
        assert_eq!(session.info().page_count, 3);
        // UNDEFINED-typed ICC tag on page 0 names the profile in info...
        assert_eq!(session.info().color_profile.as_deref(), Some("Page Zero"));

        let (page0, _) = session
            .read_asset(ImageAssetKind::Page { index: 0 })
            .expect("page 0");
        assert_eq!(
            image::load_from_memory(&page0)
                .expect("png0")
                .to_rgb8()
                .get_pixel(0, 0)
                .0,
            [255, 0, 0]
        );
        // Damaged middle page: distinguishable corruption error, neighbours fine.
        let err = session
            .read_asset(ImageAssetKind::Page { index: 1 })
            .expect_err("damaged page must fail");
        assert_eq!(err.code, ErrorCode::CorruptedDocument);
        let (page2, mime) = session
            .read_asset(ImageAssetKind::Page { index: 2 })
            .expect("page 2");
        assert_eq!(mime, "image/png");
        let decoded = image::load_from_memory(&page2).expect("png2");
        // Orientation 6 swaps axes; per-page ICC survives into the PNG.
        assert_eq!((decoded.width(), decoded.height()), (2, 4));
        assert_eq!(decoded.to_rgb8().get_pixel(0, 0).0, [0, 0, 255]);
        let mut png_dec = image::codecs::png::PngDecoder::new(Cursor::new(&page2)).expect("png");
        assert_eq!(
            png_dec.icc_profile().expect("icc").expect("icc present"),
            page_icc
        );

        // Out-of-range is a routing error, not corruption.
        let err = session
            .read_asset(ImageAssetKind::Page { index: 3 })
            .expect_err("out of range");
        assert_eq!(err.code, ErrorCode::InvalidResourceUri);

        // Asset-route parsing: negative / non-numeric / overflowing /
        // missing / extra-segment indexes are all invalid URIs.
        let doc_uri = ResourceUri::parse("file:///D:/scan.tiff").unwrap();
        let ctx = InvokeContext {
            doc_id: 1,
            doc_uri: &doc_uri,
            request_id: 0,
            cancel: CancelToken::new(),
            sink: Arc::new(NullSink),
        };
        for bad in [
            "page/-1",
            "page/abc",
            "page/99999999999999999999",
            "page",
            "page/1/extra",
        ] {
            let err = AssetProvider::read_asset(&session, bad, None, &ctx)
                .expect_err("bad page route must fail");
            assert_eq!(err.code, ErrorCode::InvalidResourceUri, "{bad}");
        }
        let routed = AssetProvider::read_asset(&session, "page/2", None, &ctx).expect("routed");
        assert_eq!(routed.mime, "image/png");

        // Pre-cancelled page request fails as cancellation, not corruption.
        let cancel = CancelToken::new();
        cancel.cancel();
        let err = session
            .read_asset_arc_cancellable(ImageAssetKind::Page { index: 2 }, &cancel)
            .expect_err("cancelled");
        assert_eq!(err.code, ErrorCode::InternalError);
    }

    #[test]
    fn damaged_first_page_of_multipage_tiff_still_opens_later_pages() {
        let mut damaged = tiff_page(4, 2, [255, 0, 0], 1);
        damaged.corrupt_strip = true;
        let bytes = build_multipage_tiff(&[damaged, tiff_page(4, 2, [0, 255, 0], 1)]);
        let session =
            ImageViewerSession::open(handle_for("scan.tiff", bytes), "tiff").expect("open");
        assert_eq!(session.info().page_count, 2);
        let err = session
            .read_asset(ImageAssetKind::Page { index: 0 })
            .expect_err("page 0 damaged");
        assert_eq!(err.code, ErrorCode::CorruptedDocument);
        let (page1, _) = session
            .read_asset(ImageAssetKind::Page { index: 1 })
            .expect("page 1");
        assert_eq!(
            image::load_from_memory(&page1)
                .expect("png1")
                .to_rgb8()
                .get_pixel(0, 0)
                .0,
            [0, 255, 0]
        );
        // First frame is a placeholder, not an open failure.
        let (raw, _) = session
            .read_asset(ImageAssetKind::Raw)
            .expect("raw placeholder");
        let placeholder = image::load_from_memory(&raw).expect("placeholder png");
        assert_eq!((placeholder.width(), placeholder.height()), (1, 1));
    }

    #[test]
    fn tiled_multipage_tiff_keeps_page_count_and_later_pages() {
        let bytes = build_multipage_tiff(&[
            tiff_page(4200, 8, [255, 0, 0], 1),
            tiff_page(4, 2, [0, 0, 255], 1),
        ]);
        let session =
            ImageViewerSession::open(handle_for("big-scan.tiff", bytes), "tiff").expect("open");
        assert!(session.info().is_tiled);
        assert_eq!(session.info().page_count, 2);
        let (page1, _) = session
            .read_asset(ImageAssetKind::Page { index: 1 })
            .expect("page 1");
        assert_eq!(
            image::load_from_memory(&page1)
                .expect("png1")
                .to_rgb8()
                .get_pixel(0, 0)
                .0,
            [0, 0, 255]
        );
    }

    #[test]
    fn rejects_corrupted_png_with_corrupted_document_error() {
        let h = handle_for("corrupted.png", b"\x89PNG\r\n\x1a\nbad".to_vec());
        let err = match ImageViewerSession::open(h, "png") {
            Ok(_) => panic!("corrupted png must fail"),
            Err(e) => e,
        };
        assert_eq!(err.code, ErrorCode::CorruptedDocument);
    }

    #[test]
    fn opens_synthetic_tiled_image_and_serves_preview_and_tiles() {
        let img = image::DynamicImage::new_rgb8(4200, 4100);
        let mut raw = Vec::new();
        img.write_to(&mut Cursor::new(&mut raw), ImageFormat::Png)
            .expect("encode 4200x4100 png");

        let session =
            ImageViewerSession::open(handle_for("large.png", raw), "png").expect("open tiled");
        let info = session.info();
        assert!(info.is_tiled);
        assert_eq!((info.width, info.height), (4200, 4100));
        assert_eq!(info.tile_size, TILE_SIZE);
        assert_eq!(info.tile_cols, 4200u32.div_ceil(TILE_SIZE));
        assert_eq!(info.tile_rows, 4100u32.div_ceil(TILE_SIZE));

        let (preview, mime_p) = session
            .read_asset(ImageAssetKind::Preview)
            .expect("preview");
        assert_eq!(mime_p, "image/png");
        assert!(preview.starts_with(b"\x89PNG\r\n\x1a\n"));

        let (tile, mime_t) = session
            .read_asset(ImageAssetKind::Tile { z: 0, x: 1, y: 1 })
            .expect("tile z=0");
        assert_eq!(mime_t, "image/png");
        assert!(tile.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(!info.has_alpha);

        let (half_tile, mime_h) = session
            .read_asset(ImageAssetKind::Tile { z: 1, x: 1, y: 1 })
            .expect("tile z=1");
        assert_eq!(mime_h, "image/png");
        assert!(half_tile.starts_with(b"\x89PNG\r\n\x1a\n"));
        let half_decoded = image::load_from_memory(&half_tile).expect("decode z=1 tile");
        assert_eq!((half_decoded.width(), half_decoded.height()), (512, 512));

        let (q_tile, mime_q) = session
            .read_asset(ImageAssetKind::Tile { z: 2, x: 0, y: 0 })
            .expect("tile z=2");
        assert_eq!(mime_q, "image/png");
        let q_decoded = image::load_from_memory(&q_tile).expect("decode z=2 tile");
        assert_eq!((q_decoded.width(), q_decoded.height()), (512, 512));

        let (e_tile, mime_e) = session
            .read_asset(ImageAssetKind::Tile { z: 3, x: 0, y: 0 })
            .expect("tile z=3");
        assert_eq!(mime_e, "image/png");
        let e_decoded = image::load_from_memory(&e_tile).expect("decode z=3 tile");
        assert_eq!((e_decoded.width(), e_decoded.height()), (512, 512));

        assert!(session
            .read_asset(ImageAssetKind::Tile { z: 4, x: 0, y: 0 })
            .is_err());

        let (copy_png, copy_mime) = session.read_copy_image_arc().expect("copy-image");
        assert_eq!(copy_mime, "image/png");
        let copy_decoded = image::load_from_memory(&copy_png).expect("decode copy-image");
        assert_eq!(copy_decoded.width().max(copy_decoded.height()), 4096);

        let (thumb, mime_thumb) = session.read_asset(ImageAssetKind::Thumb).expect("thumb");
        assert_eq!(mime_thumb, "image/png");
        assert!(thumb.starts_with(b"\x89PNG\r\n\x1a\n"));
    }

    #[test]
    fn extracts_embedded_exif_thumbnail_when_present_and_aspect_matches() {
        let thumb_img = image::DynamicImage::new_rgb8(160, 120);
        let mut thumb_jpeg = Vec::new();
        thumb_img
            .write_to(&mut Cursor::new(&mut thumb_jpeg), ImageFormat::Jpeg)
            .expect("encode embedded thumb jpeg");

        // Build minimal little-endian TIFF container inside APP1 Exif header:
        // IFD0: 1 entry (Orientation = 6, SHORT, count=1, value=6), next_ifd -> IFD1
        // IFD1: 2 entries (JPEGInterchangeFormat, JPEGInterchangeFormatLength), next_ifd=0
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II\x2a\x00");
        tiff.extend_from_slice(&8u32.to_le_bytes()); // offset to IFD0

        // IFD0 starts at 8: 2 + 12*1 + 4 = 18 bytes -> ends at 26
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes()); // Orientation
        tiff.extend_from_slice(&3u16.to_le_bytes()); // SHORT
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&6u16.to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&26u32.to_le_bytes()); // next IFD = IFD1 at offset 26

        // IFD1 starts at 26: 2 + 12*2 + 4 = 30 bytes -> thumb_jpeg starts at 56
        let thumb_offset = 56u32;
        let thumb_len = thumb_jpeg.len() as u32;
        tiff.extend_from_slice(&2u16.to_le_bytes());
        // Tag 0x0201 JPEGInterchangeFormat
        tiff.extend_from_slice(&0x0201u16.to_le_bytes());
        tiff.extend_from_slice(&4u16.to_le_bytes()); // LONG
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&thumb_offset.to_le_bytes());
        // Tag 0x0202 JPEGInterchangeFormatLength
        tiff.extend_from_slice(&0x0202u16.to_le_bytes());
        tiff.extend_from_slice(&4u16.to_le_bytes()); // LONG
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&thumb_len.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes()); // next IFD = 0
        tiff.extend_from_slice(&thumb_jpeg);

        // Wrap in minimal JPEG SOI + APP1(Exif)
        let mut jpeg = Vec::new();
        jpeg.extend_from_slice(&[0xFF, 0xD8, 0xFF, 0xE1]);
        let app1_len = (2 + 6 + tiff.len()) as u16;
        jpeg.extend_from_slice(&app1_len.to_be_bytes());
        jpeg.extend_from_slice(b"Exif\x00\x00");
        jpeg.extend_from_slice(&tiff);
        jpeg.extend_from_slice(&[0xFF, 0xD9]);

        // Matching 4:3 raw primary dims -> fast thumbnail succeeds and applies orientation=6 (120x160)
        let png =
            try_extract_exif_thumbnail(&jpeg, 6, Some((1600, 1200))).expect("exif thumb extracted");
        let decoded = image::load_from_memory(&png).expect("valid png");
        assert_eq!((decoded.width(), decoded.height()), (120, 160));

        // Mismatched 16:9 primary dims -> rejected cleanly so caller falls back to full decode
        assert!(try_extract_exif_thumbnail(&jpeg, 1, Some((1920, 1080))).is_none());
    }

    #[test]
    fn detects_alpha_channel_for_rgba_png_and_svg() {
        let rgba = image::DynamicImage::new_rgba8(64, 48);
        let mut raw = Vec::new();
        rgba.write_to(&mut Cursor::new(&mut raw), ImageFormat::Png)
            .expect("encode rgba png");
        let rgba_session =
            ImageViewerSession::open(handle_for("alpha.png", raw), "png").expect("open rgba");
        assert!(rgba_session.info().has_alpha);

        let svg = br#"<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80"></svg>"#;
        let svg_session = ImageViewerSession::open(handle_for("icon.svg", svg.to_vec()), "svg")
            .expect("open svg");
        assert!(svg_session.info().has_alpha);
        assert!(svg_session.info().is_svg);
    }

    #[test]
    fn detects_apng_animated_webp_and_parses_avif_ispe_metadata() {
        // 1. APNG acTL detection
        let mut apng = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        apng.extend_from_slice(&8u32.to_be_bytes());
        apng.extend_from_slice(b"acTL");
        apng.extend_from_slice(&[0u8; 8]);
        apng.extend_from_slice(&[0u8; 4]);
        assert!(has_apng_actl(&apng));

        // 2. Animated WebP VP8X flag & ANIM detection
        let mut webp = b"RIFF\x24\x00\x00\x00WEBPVP8X\x0a\x00\x00\x00".to_vec();
        webp.push(0x02); // animation flag
        webp.extend_from_slice(&[0u8; 9]);
        assert!(has_animated_webp(&webp));

        // 3. AVIF ftyp + meta/iprp/ipco/ispe/pixi box parsing
        let mut ispe = Vec::new();
        ispe.extend_from_slice(&20u32.to_be_bytes());
        ispe.extend_from_slice(b"ispe");
        ispe.extend_from_slice(&[0u8; 4]); // fullbox version+flags
        ispe.extend_from_slice(&1920u32.to_be_bytes());
        ispe.extend_from_slice(&1080u32.to_be_bytes());

        let mut pixi = Vec::new();
        pixi.extend_from_slice(&17u32.to_be_bytes());
        pixi.extend_from_slice(b"pixi");
        pixi.extend_from_slice(&[0u8; 4]); // fullbox
        pixi.push(4); // 4 channels -> alpha
        pixi.extend_from_slice(&[10, 10, 10, 10]); // 10-bit

        let mut ipco = Vec::new();
        let ipco_len = (8 + ispe.len() + pixi.len()) as u32;
        ipco.extend_from_slice(&ipco_len.to_be_bytes());
        ipco.extend_from_slice(b"ipco");
        ipco.extend_from_slice(&ispe);
        ipco.extend_from_slice(&pixi);

        let mut iprp = Vec::new();
        iprp.extend_from_slice(&((8 + ipco.len()) as u32).to_be_bytes());
        iprp.extend_from_slice(b"iprp");
        iprp.extend_from_slice(&ipco);

        let mut meta = Vec::new();
        meta.extend_from_slice(&((12 + iprp.len()) as u32).to_be_bytes());
        meta.extend_from_slice(b"meta");
        meta.extend_from_slice(&[0u8; 4]);
        meta.extend_from_slice(&iprp);

        let mut avif = Vec::new();
        avif.extend_from_slice(&20u32.to_be_bytes());
        avif.extend_from_slice(b"ftypavif");
        avif.extend_from_slice(&0u32.to_be_bytes());
        avif.extend_from_slice(b"mif1");
        avif.extend_from_slice(&meta);

        let session =
            ImageViewerSession::open(handle_for("photo.avif", avif), "avif").expect("open avif");
        let info = session.info();
        assert_eq!(info.format, "AVIF");
        assert_eq!((info.width, info.height), (1920, 1080));
        assert_eq!(info.bit_depth, Some(10));
        assert!(info.has_alpha);
        assert!(!info.is_tiled);
        let (_, mime) = session.read_asset(ImageAssetKind::Raw).expect("avif raw");
        assert_eq!(mime, "image/avif");
    }

    #[test]
    fn stream_handle_thumb_caches_and_reuses_arc_payload_without_redecode() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingStreamHandle {
            uri: ResourceUri,
            bytes: Arc<Vec<u8>>,
            reads: Arc<AtomicUsize>,
        }

        impl ResourceHandle for CountingStreamHandle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                // Exceeds SMALL_IMAGE_THRESHOLD so session uses StreamHandle
                Some(5 * 1024 * 1024)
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

        let img = image::DynamicImage::new_rgb8(240, 180);
        let mut raw = Vec::new();
        img.write_to(&mut Cursor::new(&mut raw), ImageFormat::Png)
            .expect("encode png");
        let reads = Arc::new(AtomicUsize::new(0));
        let h: Arc<dyn ResourceHandle> = Arc::new(CountingStreamHandle {
            uri: ResourceUri::parse("file:///D:/large_stream.png").unwrap(),
            bytes: Arc::new(raw),
            reads: Arc::clone(&reads),
        });
        let session = ImageViewerSession::open(h, "png").expect("open stream session");
        // open() reads once via single seekable reader
        assert_eq!(reads.load(Ordering::SeqCst), 1);

        let (t1, m1) = session
            .read_asset_arc(ImageAssetKind::Thumb)
            .expect("thumb 1");
        assert_eq!(m1, "image/png");
        let reads_after_first = reads.load(Ordering::SeqCst);
        let (t2, m2) = session
            .read_asset_arc(ImageAssetKind::Thumb)
            .expect("thumb 2");
        assert_eq!(m2, "image/png");
        assert!(Arc::ptr_eq(&t1, &t2));
        assert_eq!(reads.load(Ordering::SeqCst), reads_after_first);
    }

    #[test]
    fn preserves_wide_gamut_icc_profile_across_tiled_outputs_and_tiff_conversion() {
        use image::ImageEncoder;

        // Build minimal ICC v4 mluc profile describing "Display P3"
        let mut icc = vec![0u8; 256];
        icc[36..40].copy_from_slice(b"acsp");
        icc[128..132].copy_from_slice(&1u32.to_be_bytes());
        icc[132..136].copy_from_slice(b"desc");
        icc[136..140].copy_from_slice(&144u32.to_be_bytes());
        icc[140..144].copy_from_slice(&48u32.to_be_bytes());
        let tag = &mut icc[144..192];
        tag[0..4].copy_from_slice(b"mluc");
        tag[8..12].copy_from_slice(&1u32.to_be_bytes());
        tag[12..16].copy_from_slice(&12u32.to_be_bytes());
        let utf16: Vec<u8> = "Display P3"
            .encode_utf16()
            .flat_map(|u| u.to_be_bytes())
            .collect();
        tag[20..24].copy_from_slice(&(utf16.len() as u32).to_be_bytes());
        tag[24..28].copy_from_slice(&28u32.to_be_bytes());
        tag[28..28 + utf16.len()].copy_from_slice(&utf16);

        // Cross the 3x preview reduction threshold; also exercise the tile and copy paths.
        let huge = image::DynamicImage::new_rgb8(4900, 4100);
        let huge_png = crate::tile_pyramid::encode_png_with_icc(&huge, Some(&icc))
            .expect("encode wide-gamut png");
        let tiled_session =
            ImageViewerSession::open(handle_for("p3_huge.png", huge_png), "png").expect("open");
        for bytes in [
            tiled_session
                .read_asset(ImageAssetKind::Preview)
                .expect("preview")
                .0,
            tiled_session
                .read_asset(ImageAssetKind::Tile { z: 0, x: 0, y: 0 })
                .expect("tile")
                .0,
            tiled_session
                .read_copy_image_arc()
                .expect("copy-image")
                .0
                .to_vec(),
        ] {
            let mut dec = image::codecs::png::PngDecoder::new(Cursor::new(&bytes)).expect("png");
            let out_icc = dec.icc_profile().expect("icc").expect("icc present");
            assert_eq!(out_icc, icc);
            assert_eq!(parse_icc_desc_tag(&out_icc).as_deref(), Some("Display P3"));
        }

        // 2. TIFF <= 4096px exposes color_profile and preserves ICC in converted PNG
        let small = image::DynamicImage::new_rgb8(120, 80);
        let mut tiff_bytes = Vec::new();
        let mut tiff_enc = image::codecs::tiff::TiffEncoder::new(Cursor::new(&mut tiff_bytes));
        tiff_enc.set_icc_profile(icc.clone()).expect("set tiff icc");
        small
            .write_with_encoder(tiff_enc)
            .expect("encode tiff with icc");

        let tiff_session =
            ImageViewerSession::open(handle_for("p3_photo.tiff", tiff_bytes), "tiff")
                .expect("open tiff");
        assert_eq!(
            tiff_session.info().color_profile.as_deref(),
            Some("Display P3")
        );
        let (converted_png, mime) = tiff_session
            .read_asset(ImageAssetKind::Raw)
            .expect("tiff raw");
        assert_eq!(mime, "image/png");
        let mut dec =
            image::codecs::png::PngDecoder::new(Cursor::new(&converted_png)).expect("png");
        let tiff_out_icc = dec.icc_profile().expect("icc").expect("icc present");
        assert_eq!(tiff_out_icc, icc);
    }

    #[test]
    fn rejects_oversized_avif_dimensions_and_allocation_bombs() {
        // Minimal AVIF ftyp + meta -> iprp -> ipco -> ispe claiming 16000x16000 (16000*16000*4 > 512 MiB)
        let mut ispe = Vec::new();
        ispe.extend_from_slice(&20u32.to_be_bytes());
        ispe.extend_from_slice(b"ispe");
        ispe.extend_from_slice(&0u32.to_be_bytes());
        ispe.extend_from_slice(&16_000u32.to_be_bytes());
        ispe.extend_from_slice(&16_000u32.to_be_bytes());

        let mut ipco = Vec::new();
        ipco.extend_from_slice(&(8 + ispe.len() as u32).to_be_bytes());
        ipco.extend_from_slice(b"ipco");
        ipco.extend_from_slice(&ispe);

        let mut iprp = Vec::new();
        iprp.extend_from_slice(&(8 + ipco.len() as u32).to_be_bytes());
        iprp.extend_from_slice(b"iprp");
        iprp.extend_from_slice(&ipco);

        let mut meta = Vec::new();
        meta.extend_from_slice(&(12 + iprp.len() as u32).to_be_bytes());
        meta.extend_from_slice(b"meta");
        meta.extend_from_slice(&0u32.to_be_bytes());
        meta.extend_from_slice(&iprp);

        let mut avif = Vec::new();
        avif.extend_from_slice(&16u32.to_be_bytes());
        avif.extend_from_slice(b"ftyp");
        avif.extend_from_slice(b"avif");
        avif.extend_from_slice(&0u32.to_be_bytes());
        avif.extend_from_slice(&meta);

        let err = ImageViewerSession::open(handle_for("bomb.avif", avif), "avif")
            .err()
            .expect("must reject oversized avif allocation");
        assert_eq!(err.code, omniview_core::ErrorCode::CorruptedDocument);
    }

    #[test]
    fn cancelled_thumbnail_request_aborts_before_decoding() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        struct CountingStreamHandle {
            uri: ResourceUri,
            bytes: Arc<Vec<u8>>,
            reads: Arc<AtomicUsize>,
        }
        impl ResourceHandle for CountingStreamHandle {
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

        let img = image::DynamicImage::new_rgb8(320, 240);
        let mut png = Vec::new();
        img.write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
            .expect("encode png");
        let reads = Arc::new(AtomicUsize::new(0));
        let uri = ResourceUri::parse("file:///D:/photos/cancel_thumb.png").unwrap();
        let handle: Arc<dyn ResourceHandle> = Arc::new(CountingStreamHandle {
            uri,
            bytes: Arc::new(png),
            reads: Arc::clone(&reads),
        });
        let session = ImageViewerSession::open(handle, "png").expect("open");
        let reads_before = reads.load(Ordering::SeqCst);

        let cancel = CancelToken::new();
        cancel.cancel();
        let res = session.read_asset_arc_cancellable(ImageAssetKind::Thumb, &cancel);
        assert!(res.is_err());
        assert_eq!(reads.load(Ordering::SeqCst), reads_before);
    }
    struct LyingHandle {
        uri: ResourceUri,
        bytes: Arc<Vec<u8>>,
    }
    impl ResourceHandle for LyingHandle {
        fn uri(&self) -> &ResourceUri {
            &self.uri
        }
        fn try_local_path(&self) -> Option<&Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            None // missing/lying hint
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.as_ref().clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.as_ref().clone())))
        }
    }

    #[test]
    fn limited_read_rejects_oversized_input_without_size_hint() {
        let handle = LyingHandle {
            uri: ResourceUri::parse("file:///D:/big.svg").unwrap(),
            bytes: Arc::new(vec![b'x'; 4096]),
        };
        assert!(read_all_limited(&handle, 1024).is_err());
        assert_eq!(read_all_limited(&handle, 8192).unwrap().len(), 4096);
        assert!(read_all_capped(&handle, 1024).unwrap().is_none());
    }

    struct FakeVfs {
        files: std::collections::HashMap<String, (Vec<u8>, i64)>,
    }
    impl VfsAccessor for FakeVfs {
        fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
            let (bytes, mtime) = self
                .files
                .get(uri.as_str())
                .ok_or_else(|| AppError::invalid_uri(uri.as_str()))?;
            let parent = uri
                .as_str()
                .rsplit_once('/')
                .map(|(p, _)| ResourceUri::parse(&format!("{p}/")).unwrap());
            Ok(VfsEntry {
                uri: uri.clone(),
                parent_uri: parent,
                name: uri.as_str().rsplit('/').next().unwrap().to_string(),
                kind: ResourceKind::File,
                size_bytes: Some(bytes.len() as u64),
                modified_at: Some(*mtime),
                attrs: Default::default(),
                is_link: false,
            })
        }
        fn list_dir(&self, _uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
            Ok(Vec::new())
        }
        fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
            let (bytes, _) = self
                .files
                .get(uri.as_str())
                .ok_or_else(|| AppError::invalid_uri(uri.as_str()))?;
            Ok(Box::new(MemImageHandle {
                uri: uri.clone(),
                bytes: Arc::new(bytes.clone()),
            }))
        }
    }

    fn png_bytes(w: u32, h: u32, rgba: [u8; 4]) -> Vec<u8> {
        let img =
            image::DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(w, h, image::Rgba(rgba)));
        let mut raw = Vec::new();
        img.write_to(&mut Cursor::new(&mut raw), ImageFormat::Png)
            .expect("png");
        raw
    }

    #[test]
    fn sibling_thumb_validates_before_cache_and_key_includes_mtime() {
        let doc_uri = ResourceUri::parse("file:///D:/album/a.png").unwrap();
        let sibling_uri = "file:///D:/album/b.png";
        let other_uri = "file:///D:/elsewhere/c.png";
        let mut files = std::collections::HashMap::new();
        files.insert(
            doc_uri.as_str().to_string(),
            (png_bytes(64, 64, [255, 0, 0, 255]), 100),
        );
        files.insert(
            sibling_uri.to_string(),
            (png_bytes(64, 64, [0, 255, 0, 255]), 100),
        );
        files.insert(
            other_uri.to_string(),
            (png_bytes(64, 64, [0, 0, 255, 255]), 100),
        );
        let vfs = Arc::new(FakeVfs { files });
        let mut session = ImageViewerSession::open(
            handle_for("album/a.png", png_bytes(64, 64, [255, 0, 0, 255])),
            "png",
        )
        .expect("open");
        // handle_for builds file:///D:/album/a.png
        session.set_vfs(vfs.clone() as Arc<dyn VfsAccessor>);
        // Poison the cache under both the legacy uri-only key and a
        // same-size/mtime key for the other-directory target.
        {
            let mut cache = session.thumb_cache.lock().unwrap();
            cache.insert(
                format!("thumb:{other_uri}"),
                Arc::from(png_bytes(8, 8, [9, 9, 9, 255]).into_boxed_slice()),
            );
        }
        let err = session.read_sibling_thumb_arc(other_uri, &doc_uri, &CancelToken::new());
        assert!(err.is_err(), "cache must not bypass sibling validation");

        let (first, _) = session
            .read_sibling_thumb_arc(sibling_uri, &doc_uri, &CancelToken::new())
            .expect("sibling thumb");
        // Replace sibling content + mtime: stale cached thumb must not serve.
        let mut files2 = std::collections::HashMap::new();
        files2.insert(
            doc_uri.as_str().to_string(),
            (png_bytes(64, 64, [255, 0, 0, 255]), 100),
        );
        files2.insert(
            sibling_uri.to_string(),
            (png_bytes(64, 64, [0, 0, 255, 255]), 200),
        );
        session.set_vfs(Arc::new(FakeVfs { files: files2 }) as Arc<dyn VfsAccessor>);
        let (second, _) = session
            .read_sibling_thumb_arc(sibling_uri, &doc_uri, &CancelToken::new())
            .expect("sibling thumb after replace");
        assert_ne!(
            first.as_ref(),
            second.as_ref(),
            "mtime change busts thumb cache"
        );
    }

    #[test]
    fn exif_orientation_found_beyond_header_sample() {
        // JPEG: SOI + huge APP0 (300 KiB, chained segments) + APP1 Exif
        // orientation=6 + minimal SOS-less tail. inspect_reader needs a real
        // image, so build from a real JPEG and splice segments after SOI.
        let base = {
            let img = image::DynamicImage::new_rgb8(120, 80);
            let mut raw = Vec::new();
            img.write_to(&mut Cursor::new(&mut raw), ImageFormat::Jpeg)
                .expect("jpeg");
            raw
        };
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II\x2a\x00");
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&6u16.to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());

        let mut jpeg = vec![0xFF, 0xD8];
        // Five 60 KiB APP0 segments push EXIF past the 256 KiB sample.
        for _ in 0..5 {
            jpeg.extend_from_slice(&[0xFF, 0xE0]);
            jpeg.extend_from_slice(&((60_000u32 + 2) as u16).to_be_bytes());
            jpeg.extend(std::iter::repeat_n(0u8, 60_000));
        }
        jpeg.extend_from_slice(&[0xFF, 0xE1]);
        jpeg.extend_from_slice(&((2 + 6 + tiff.len()) as u16).to_be_bytes());
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(&tiff);
        jpeg.extend_from_slice(&base[2..]);

        let session =
            ImageViewerSession::open(handle_for("rotated.jpg", jpeg), "jpg").expect("open jpeg");
        assert_eq!(session.info().exif.orientation, 6);
        assert_eq!(
            (session.info().width, session.info().height),
            (80, 120),
            "orientation beyond header sample still swaps axes"
        );
    }

    #[test]
    fn sibling_view_serves_same_directory_image_and_rejects_other_directories() {
        let doc_uri = ResourceUri::parse("file:///D:/photos/a.png").expect("doc uri");
        let sibling_uri = "file:///D:/photos/b.png";
        let outside_uri = "file:///D:/other/secret.png";
        let non_image_uri = "file:///D:/photos/notes.txt";
        let expected_b = png_bytes(48, 32, [10, 200, 40, 255]);

        let mut files = std::collections::HashMap::new();
        files.insert(
            doc_uri.as_str().to_string(),
            (png_bytes(32, 32, [255, 0, 0, 255]), 100),
        );
        files.insert(sibling_uri.to_string(), (expected_b.clone(), 100));
        files.insert(
            outside_uri.to_string(),
            (png_bytes(32, 32, [0, 0, 255, 255]), 100),
        );
        files.insert(non_image_uri.to_string(), (b"secret".to_vec(), 100));

        let mut session = ImageViewerSession::open(
            handle_for("a.png", png_bytes(32, 32, [255, 0, 0, 255])),
            "png",
        )
        .expect("open a");
        session.set_vfs(Arc::new(FakeVfs { files }) as Arc<dyn VfsAccessor>);

        let (bytes, mime) = session
            .read_sibling_view_arc(sibling_uri, None, &doc_uri, &CancelToken::new())
            .expect("sibling view");
        assert_eq!(mime, "image/png");
        assert_eq!(bytes.as_ref(), expected_b.as_slice());

        let err_outside = session
            .read_sibling_view_arc(outside_uri, None, &doc_uri, &CancelToken::new())
            .expect_err("cross-directory sibling view must be rejected");
        assert_eq!(
            err_outside.code,
            omniview_core::ErrorCode::InvalidResourceUri
        );

        let err_non_img = session
            .read_sibling_view_arc(non_image_uri, None, &doc_uri, &CancelToken::new())
            .expect_err("non-image sibling view must be rejected");
        assert_eq!(
            err_non_img.code,
            omniview_core::ErrorCode::InvalidResourceUri
        );
    }

    fn build_corner_tiff(width: u32, height: u32, orientation: u16) -> (Vec<u8>, image::RgbaImage) {
        // Non-square image with 4 distinct corner quadrants so rotations, 180 deg, and mirrors
        // are all distinguishable: TL=Red, TR=Green, BL=Blue, BR=Yellow.
        let mut img = image::RgbaImage::new(width, height);
        let half_w = width / 2;
        let half_h = height / 2;
        for y in 0..height {
            for x in 0..width {
                let px = match (x < half_w, y < half_h) {
                    (true, true) => image::Rgba([240, 20, 20, 255]),
                    (false, true) => image::Rgba([20, 220, 40, 255]),
                    (true, false) => image::Rgba([30, 60, 240, 255]),
                    (false, false) => image::Rgba([240, 220, 20, 255]),
                };
                img.put_pixel(x, y, px);
            }
        }
        let pixel_bytes = img.as_raw();
        let mut tiff = Vec::new();
        // Little-endian TIFF header: II, 42, IFD offset = 8
        tiff.extend_from_slice(b"II");
        tiff.extend_from_slice(&42u16.to_le_bytes());
        tiff.extend_from_slice(&8u32.to_le_bytes());

        // 11 tags in ascending order.
        let num_entries: u16 = 11;
        let ifd_size = 2 + usize::from(num_entries) * 12 + 4;
        let bps_offset = (8 + ifd_size) as u32; // 4 * u16 = 8 bytes
        let pixel_offset = bps_offset + 8;

        tiff.extend_from_slice(&num_entries.to_le_bytes());
        let push_entry = |buf: &mut Vec<u8>, tag: u16, ty: u16, count: u32, val: u32| {
            buf.extend_from_slice(&tag.to_le_bytes());
            buf.extend_from_slice(&ty.to_le_bytes());
            buf.extend_from_slice(&count.to_le_bytes());
            buf.extend_from_slice(&val.to_le_bytes());
        };
        push_entry(&mut tiff, 256, 4, 1, width); // ImageWidth
        push_entry(&mut tiff, 257, 4, 1, height); // ImageLength
        push_entry(&mut tiff, 258, 3, 4, bps_offset); // BitsPerSample = [8,8,8,8]
        push_entry(&mut tiff, 259, 3, 1, 1); // Compression = None
        push_entry(&mut tiff, 262, 3, 1, 2); // PhotometricInterpretation = RGB
        push_entry(&mut tiff, 273, 4, 1, pixel_offset); // StripOffsets
        push_entry(&mut tiff, 274, 3, 1, u32::from(orientation)); // Orientation
        push_entry(&mut tiff, 277, 3, 1, 4); // SamplesPerPixel = 4
        push_entry(&mut tiff, 278, 4, 1, height); // RowsPerStrip
        push_entry(&mut tiff, 279, 4, 1, pixel_bytes.len() as u32); // StripByteCounts
        push_entry(&mut tiff, 338, 3, 1, 2); // ExtraSamples = Unassociated Alpha
        tiff.extend_from_slice(&0u32.to_le_bytes()); // next IFD = 0

        for _ in 0..4 {
            tiff.extend_from_slice(&8u16.to_le_bytes());
        }
        tiff.extend_from_slice(pixel_bytes);
        (tiff, img)
    }

    fn corner_colors(img: &image::RgbaImage) -> [[u8; 4]; 4] {
        let (w, h) = img.dimensions();
        // Sample well inside each quadrant to tolerate downscaling filters.
        let pts = [
            (w / 4, h / 4),
            (w * 3 / 4, h / 4),
            (w / 4, h * 3 / 4),
            (w * 3 / 4, h * 3 / 4),
        ];
        pts.map(|(x, y)| img.get_pixel(x, y).0)
    }

    #[test]
    fn non_tiled_tiff_orientations_1_to_8_align_main_self_thumb_and_sibling_thumb_corners() {
        for (w, h, orientations) in [
            (80u32, 48u32, vec![1u16, 2, 3, 4, 5, 6, 7, 8]),
            (240u32, 144u32, vec![6u16, 8]),
        ] {
            for ori in orientations {
                let (tiff_bytes, raw_img) = build_corner_tiff(w, h, ori);
                let expected =
                    apply_exif_orientation(DynamicImage::ImageRgba8(raw_img), u32::from(ori))
                        .to_rgba8();
                let expected_corners = corner_colors(&expected);

                let tiff_uri =
                    ResourceUri::parse(&format!("file:///D:/tiffs/ori_{ori}_{w}.tif")).unwrap();
                let anchor_uri = ResourceUri::parse("file:///D:/tiffs/other.png").unwrap();

                let mut files = std::collections::HashMap::new();
                files.insert(tiff_uri.as_str().to_string(), (tiff_bytes.clone(), 100));
                files.insert(
                    anchor_uri.as_str().to_string(),
                    (png_bytes(32, 32, [10, 10, 10, 255]), 100),
                );
                let vfs = Arc::new(FakeVfs { files }) as Arc<dyn VfsAccessor>;

                let session = ImageViewerSession::open(
                    handle_for(&format!("ori_{ori}_{w}.tif"), tiff_bytes),
                    "tif",
                )
                .expect("open tiff");
                assert_eq!(
                    session.info().exif.orientation,
                    u32::from(ori),
                    "info must keep original EXIF orientation {ori}"
                );
                assert_eq!(
                    (session.info().width, session.info().height),
                    expected.dimensions(),
                    "info dimensions mismatch for orientation {ori}"
                );

                // Main image
                let (raw_png, raw_mime) = session.read_asset(ImageAssetKind::Raw).expect("raw");
                assert_eq!(raw_mime, "image/png");
                let main_decoded = image::load_from_memory(&raw_png).unwrap().to_rgba8();
                assert_eq!(main_decoded.dimensions(), expected.dimensions());
                assert_eq!(
                    corner_colors(&main_decoded),
                    expected_corners,
                    "main image corners wrong for ori={ori}"
                );

                // Current document thumbnail (first read + cached second read)
                for attempt in 0..2 {
                    let (thumb_png, thumb_mime) = session
                        .read_asset(ImageAssetKind::Thumb)
                        .expect("self thumb");
                    assert_eq!(thumb_mime, "image/png");
                    let thumb_decoded = image::load_from_memory(&thumb_png).unwrap().to_rgba8();
                    assert_eq!(
                        thumb_decoded.width() > thumb_decoded.height(),
                        expected.width() > expected.height(),
                        "self thumb aspect wrong for ori={ori} attempt={attempt}"
                    );
                    assert_eq!(
                        corner_colors(&thumb_decoded),
                        expected_corners,
                        "self thumb corners wrong for ori={ori} attempt={attempt}"
                    );
                }

                // Sibling thumbnail requested from another image in the same folder
                let mut other = ImageViewerSession::open(
                    handle_for("other.png", png_bytes(32, 32, [10, 10, 10, 255])),
                    "png",
                )
                .expect("open other");
                other.set_vfs(Arc::clone(&vfs));
                let (sib_thumb_png, sib_mime) = other
                    .read_sibling_thumb_arc(tiff_uri.as_str(), &anchor_uri, &CancelToken::new())
                    .expect("sibling thumb");
                assert_eq!(sib_mime, "image/png");
                let sib_decoded = image::load_from_memory(&sib_thumb_png).unwrap().to_rgba8();
                assert_eq!(
                    corner_colors(&sib_decoded),
                    expected_corners,
                    "sibling thumb corners wrong for ori={ori}"
                );
            }
        }
    }

    #[test]
    fn sibling_view_tiled_image_uses_shared_decoded_pool_gate_and_honors_cancel() {
        let doc_uri = ResourceUri::parse("file:///D:/tiled/current.png").unwrap();
        let big_uri = "file:///D:/tiled/big_neighbor.png";
        // 4200x16 exceeds TILE_THRESHOLD (4096) so sibling_session takes the Tiled preview path.
        let big_png = png_bytes(4200, 16, [80, 120, 200, 255]);
        let cur_png = png_bytes(32, 32, [200, 80, 80, 255]);

        let mut files = std::collections::HashMap::new();
        files.insert(doc_uri.as_str().to_string(), (cur_png.clone(), 100));
        files.insert(big_uri.to_string(), (big_png, 100));

        let pool = Arc::new(DecodedImagePool::default());
        let mut session =
            ImageViewerSession::open(handle_for("current.png", cur_png), "png").expect("open cur");
        session.set_vfs(Arc::new(FakeVfs { files }) as Arc<dyn VfsAccessor>);
        session.set_decoded_pool(Arc::clone(&pool));

        // Hold foreground decode gate; tiled sibling-view prefetch must block on it and abort on cancel.
        let hold = pool
            .acquire_heavy_decode(DecodeGatePriority::Foreground, &CancelToken::new())
            .expect("hold gate");

        let cancel = CancelToken::new();
        let cancel_worker = cancel.clone();
        let doc_uri_worker = doc_uri.clone();
        let session = Arc::new(session);
        let session_worker = Arc::clone(&session);
        let worker = std::thread::spawn(move || {
            session_worker.read_sibling_view_arc(big_uri, None, &doc_uri_worker, &cancel_worker)
        });

        std::thread::sleep(std::time::Duration::from_millis(30));
        assert!(
            !worker.is_finished(),
            "tiled sibling-view must wait on the shared heavy_decode_gate"
        );

        cancel.cancel();
        let err = worker
            .join()
            .unwrap()
            .expect_err("cancelled tiled sibling-view must return cancelled error");
        assert_eq!(err.code, omniview_core::ErrorCode::InternalError);

        drop(hold);
        // Once the gate is free, sibling-view succeeds and returns the resized preview PNG.
        let (preview, mime) = session
            .read_sibling_view_arc(big_uri, None, &doc_uri, &CancelToken::new())
            .expect("tiled sibling-view after gate release");
        assert_eq!(mime, "image/png");
        let decoded = image::load_from_memory(&preview).unwrap();
        assert!(decoded.width() > 0 && decoded.width() <= 1600);
        assert!(decoded.height() > 0 && decoded.height() <= 1600);
    }

    fn quadrant_png(width: u32, height: u32) -> (Vec<u8>, image::RgbaImage) {
        let (_, quadrants) = build_corner_tiff(width, height, 1);
        let mut png = Vec::new();
        DynamicImage::ImageRgba8(quadrants.clone())
            .write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
            .expect("png");
        (png, quadrants)
    }

    /// A JPEG of `img` carrying only an EXIF orientation tag, so its pixels are stored unrotated.
    fn jpeg_with_orientation(img: &image::RgbaImage, orientation: u16) -> Vec<u8> {
        let mut base = Vec::new();
        DynamicImage::ImageRgb8(DynamicImage::ImageRgba8(img.clone()).to_rgb8())
            .write_to(&mut Cursor::new(&mut base), ImageFormat::Jpeg)
            .expect("jpeg");
        let mut tiff = Vec::new();
        tiff.extend_from_slice(b"II\x2a\x00");
        tiff.extend_from_slice(&8u32.to_le_bytes());
        tiff.extend_from_slice(&1u16.to_le_bytes());
        tiff.extend_from_slice(&0x0112u16.to_le_bytes());
        tiff.extend_from_slice(&3u16.to_le_bytes());
        tiff.extend_from_slice(&1u32.to_le_bytes());
        tiff.extend_from_slice(&orientation.to_le_bytes());
        tiff.extend_from_slice(&0u16.to_le_bytes());
        tiff.extend_from_slice(&0u32.to_le_bytes());
        let mut jpeg = vec![0xFF, 0xD8, 0xFF, 0xE1];
        jpeg.extend_from_slice(&((2 + 6 + tiff.len()) as u16).to_be_bytes());
        jpeg.extend_from_slice(b"Exif\0\0");
        jpeg.extend_from_slice(&tiff);
        jpeg.extend_from_slice(&base[2..]);
        jpeg
    }

    /// Smallest AVIF the session accepts: `ftyp` plus a `meta` box that declares the size.
    fn minimal_avif(width: u32, height: u32) -> Vec<u8> {
        let boxed = |kind: &[u8; 4], body: &[u8]| {
            let mut out = ((8 + body.len()) as u32).to_be_bytes().to_vec();
            out.extend_from_slice(kind);
            out.extend_from_slice(body);
            out
        };
        let mut ispe = vec![0u8; 4];
        ispe.extend_from_slice(&width.to_be_bytes());
        ispe.extend_from_slice(&height.to_be_bytes());
        let ipco = boxed(b"ipco", &boxed(b"ispe", &ispe));
        let iprp = boxed(b"iprp", &ipco);
        let mut meta = vec![0u8; 4];
        meta.extend_from_slice(&iprp);
        let mut avif = boxed(b"ftyp", b"avif\0\0\0\0mif1");
        avif.extend_from_slice(&boxed(b"meta", &meta));
        avif
    }

    fn corners_within(got: [[u8; 4]; 4], want: [[u8; 4]; 4], tolerance: i32) -> bool {
        got.iter().zip(&want).all(|(a, b)| {
            a.iter()
                .zip(b)
                .all(|(x, y)| (i32::from(*x) - i32::from(*y)).abs() <= tolerance)
        })
    }

    #[test]
    fn sibling_view_pixel_budget_yields_a_bounded_preview_only_for_oversized_static_rasters() {
        use omniview_core::{EngineEvent, EventSink};
        struct NullSink;
        impl EventSink for NullSink {
            fn emit(&self, _: EngineEvent) {}
        }

        let doc_uri = ResourceUri::parse("file:///D:/album/current.png").unwrap();
        let cur_png = png_bytes(32, 32, [200, 80, 80, 255]);
        let big_uri = "file:///D:/album/big.png";
        let (big_png, quadrants) = quadrant_png(200, 120);
        let small_uri = "file:///D:/album/small.png";
        let small_png = png_bytes(40, 30, [5, 6, 7, 255]);
        let svg_uri = "file:///D:/album/vector.svg";
        let svg = br##"<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#123456"/></svg>"##.to_vec();
        let gif_uri = "file:///D:/album/anim.gif";
        let gif = {
            let mut out = Vec::new();
            {
                let mut encoder = image::codecs::gif::GifEncoder::new(&mut out);
                let frame = |rgba: [u8; 4]| {
                    image::Frame::new(image::RgbaImage::from_pixel(120, 90, image::Rgba(rgba)))
                };
                encoder
                    .encode_frames(vec![frame([255, 0, 0, 255]), frame([0, 0, 255, 255])])
                    .expect("gif");
            }
            out
        };
        let avif_uri = "file:///D:/album/photo.avif";
        let avif = minimal_avif(1920, 1080);

        let mut files = std::collections::HashMap::new();
        files.insert(doc_uri.as_str().to_string(), (cur_png.clone(), 100));
        files.insert(big_uri.to_string(), (big_png.clone(), 100));
        files.insert(small_uri.to_string(), (small_png.clone(), 100));
        files.insert(svg_uri.to_string(), (svg, 100));
        files.insert(gif_uri.to_string(), (gif.clone(), 100));
        files.insert(avif_uri.to_string(), (avif.clone(), 100));

        let mut session =
            ImageViewerSession::open(handle_for("current.png", cur_png), "png").expect("open");
        session.set_vfs(Arc::new(FakeVfs { files }) as Arc<dyn VfsAccessor>);
        session.set_decoded_pool(Arc::new(DecodedImagePool::default()));
        session.set_preview_cache(Arc::new(Mutex::new(ByteLruCache::new(4 * 1024 * 1024))));
        let view = |uri: &str, budget: Option<u64>| {
            session
                .read_sibling_view_arc(uri, budget, &doc_uri, &CancelToken::new())
                .unwrap_or_else(|e| panic!("{uri} {budget:?}: {e}"))
        };

        // No budget, or one the image fits: the original bytes, untouched.
        for budget in [None, Some(200 * 120), Some(u64::MAX)] {
            let (bytes, mime) = view(big_uri, budget);
            assert_eq!(mime, "image/png");
            assert_eq!(bytes.as_ref(), big_png.as_slice(), "{budget:?}");
        }
        let (bytes, _) = view(small_uri, Some(2_000));
        assert_eq!(bytes.as_ref(), small_png.as_slice());

        // Over budget: a PNG inside both bounds that shows the same picture.
        let budget = 2_000u64;
        let (preview, mime) = view(big_uri, Some(budget));
        assert_eq!(mime, "image/png");
        let decoded = image::load_from_memory(&preview).unwrap().to_rgba8();
        let (pw, ph) = decoded.dimensions();
        assert_eq!(
            (pw, ph),
            bounded_preview_dimensions(200, 120, PREVIEW_MAX_EDGE, budget)
        );
        assert!(u64::from(pw) * u64::from(ph) <= budget && pw > ph);
        assert_eq!(corner_colors(&decoded), corner_colors(&quadrants));

        // The second request comes from the shared preview cache; another budget does not.
        let (again, _) = view(big_uri, Some(budget));
        assert!(Arc::ptr_eq(&preview, &again));
        let (larger, _) = view(big_uri, Some(6_000));
        assert!(!Arc::ptr_eq(&preview, &larger));
        let larger_px = image::load_from_memory(&larger).unwrap();
        assert!(u64::from(larger_px.width()) * u64::from(larger_px.height()) <= 6_000);
        assert!(larger_px.width() > pw);

        // Nothing smaller to offer: vector art, animations and AVIF keep their own bytes.
        let (bytes, mime) = view(svg_uri, Some(100));
        assert_eq!(mime, "image/svg+xml");
        assert!(String::from_utf8_lossy(&bytes).contains("<svg"));
        let (bytes, mime) = view(gif_uri, Some(100));
        assert_eq!(mime, "image/gif");
        assert_eq!(bytes.as_ref(), gif.as_slice());
        let (bytes, mime) = view(avif_uri, Some(100));
        assert_eq!(mime, "image/avif");
        assert_eq!(bytes.as_ref(), avif.as_slice());

        // The asset route carries the budget as `max_px` and rejects values that are not one.
        let ctx = InvokeContext {
            doc_id: 1,
            doc_uri: &doc_uri,
            request_id: 0,
            cancel: CancelToken::new(),
            sink: Arc::new(NullSink),
        };
        let route =
            |query: &str| AssetProvider::read_asset(&session, "sibling-view", Some(query), &ctx);
        let routed = route(&format!("uri={big_uri}&max_px={budget}")).expect("routed preview");
        assert_eq!(routed.mime, "image/png");
        assert!(Arc::ptr_eq(&routed.bytes, &preview));
        let plain = route(&format!("uri={big_uri}")).expect("routed raw");
        assert_eq!(plain.bytes.as_ref(), big_png.as_slice());
        for bad in ["0", "abc", "-5", "1.5", ""] {
            let err = route(&format!("uri={big_uri}&max_px={bad}"))
                .expect_err("max_px must be a positive integer");
            assert_eq!(err.code, ErrorCode::InvalidResourceUri, "max_px={bad:?}");
        }
    }

    #[test]
    fn sibling_bounded_preview_is_upright_once_and_keeps_the_colour_profile() {
        let anchor_uri = ResourceUri::parse("file:///D:/shots/anchor.png").unwrap();
        let anchor_png = png_bytes(32, 32, [10, 10, 10, 255]);
        let budget = 3_000u64;

        for ori in 1u16..=8 {
            let (tiff_bytes, stored) = build_corner_tiff(160, 96, ori);
            let upright =
                apply_exif_orientation(DynamicImage::ImageRgba8(stored.clone()), u32::from(ori))
                    .to_rgba8();
            // A TIFF is converted (and turned upright) when it is opened; a JPEG keeps its
            // stored pixels and the preview has to turn them. Both must turn exactly once.
            for (name, bytes, tolerance) in [
                (format!("ori_{ori}.tif"), tiff_bytes, 0),
                (
                    format!("ori_{ori}.jpg"),
                    jpeg_with_orientation(&stored, ori),
                    14,
                ),
            ] {
                let uri = format!("file:///D:/shots/{name}");
                let mut files = std::collections::HashMap::new();
                files.insert(anchor_uri.as_str().to_string(), (anchor_png.clone(), 100));
                files.insert(uri.clone(), (bytes, 100));
                let mut anchor =
                    ImageViewerSession::open(handle_for("anchor.png", anchor_png.clone()), "png")
                        .expect("open anchor");
                anchor.set_vfs(Arc::new(FakeVfs { files }) as Arc<dyn VfsAccessor>);

                let (preview, mime) = anchor
                    .read_sibling_view_arc(&uri, Some(budget), &anchor_uri, &CancelToken::new())
                    .unwrap_or_else(|e| panic!("{name}: {e}"));
                assert_eq!(
                    mime,
                    if name.ends_with(".jpg") {
                        "image/jpeg"
                    } else {
                        "image/png"
                    },
                    "{name}"
                );
                let decoded = image::load_from_memory(&preview).unwrap().to_rgba8();
                assert_eq!(
                    decoded.dimensions(),
                    bounded_preview_dimensions(
                        upright.width(),
                        upright.height(),
                        PREVIEW_MAX_EDGE,
                        budget
                    ),
                    "{name}"
                );
                assert!(
                    corners_within(corner_colors(&decoded), corner_colors(&upright), tolerance),
                    "{name}: {:?} vs {:?}",
                    corner_colors(&decoded),
                    corner_colors(&upright)
                );
            }
        }

        // A wide-gamut source keeps its profile, or the preview would shift colour when the
        // original replaces it.
        let mut icc = vec![0u8; 256];
        icc[36..40].copy_from_slice(b"acsp");
        icc[128..132].copy_from_slice(&1u32.to_be_bytes());
        icc[132..136].copy_from_slice(b"desc");
        icc[136..140].copy_from_slice(&144u32.to_be_bytes());
        icc[140..144].copy_from_slice(&48u32.to_be_bytes());
        let tag = &mut icc[144..192];
        tag[0..4].copy_from_slice(b"mluc");
        tag[8..12].copy_from_slice(&1u32.to_be_bytes());
        tag[12..16].copy_from_slice(&12u32.to_be_bytes());
        let name: Vec<u8> = "Display P3"
            .encode_utf16()
            .flat_map(|u| u.to_be_bytes())
            .collect();
        tag[20..24].copy_from_slice(&(name.len() as u32).to_be_bytes());
        tag[24..28].copy_from_slice(&28u32.to_be_bytes());
        tag[28..28 + name.len()].copy_from_slice(&name);
        let wide_png =
            crate::tile_pyramid::encode_png_with_icc(&DynamicImage::new_rgb8(300, 200), Some(&icc))
                .expect("png with icc");
        let wide_uri = "file:///D:/shots/wide.png";
        let mut files = std::collections::HashMap::new();
        files.insert(anchor_uri.as_str().to_string(), (anchor_png.clone(), 100));
        files.insert(wide_uri.to_string(), (wide_png, 100));
        let mut anchor = ImageViewerSession::open(handle_for("anchor.png", anchor_png), "png")
            .expect("open anchor");
        anchor.set_vfs(Arc::new(FakeVfs { files }) as Arc<dyn VfsAccessor>);
        let (preview, _) = anchor
            .read_sibling_view_arc(wide_uri, Some(budget), &anchor_uri, &CancelToken::new())
            .expect("wide preview");
        let mut decoder = image::codecs::png::PngDecoder::new(Cursor::new(&preview)).expect("png");
        assert!((decoder.dimensions().0 as u64) * (decoder.dimensions().1 as u64) <= budget);
        assert_eq!(decoder.icc_profile().expect("icc"), Some(icc.clone()));

        // The approved JPEG branch is limited to opaque JPEG photos. The small preview
        // remains colour-tagged and is cached with its actual MIME, not assumed to be PNG.
        use image::ImageEncoder;
        let mut photo_bytes = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut photo_bytes, 90);
        encoder.set_icc_profile(icc.clone()).expect("jpeg profile");
        DynamicImage::new_rgb8(300, 200)
            .write_with_encoder(encoder)
            .unwrap();
        let mut photo = ImageViewerSession::open(handle_for("p3.jpg", photo_bytes), "jpg").unwrap();
        photo.set_preview_cache(Arc::new(Mutex::new(ByteLruCache::new(1024 * 1024))));
        let preview = photo
            .bounded_preview_arc(budget, &CancelToken::new())
            .unwrap()
            .unwrap();
        assert_eq!(preview.mime, "image/jpeg");
        let mut decoder =
            image::codecs::jpeg::JpegDecoder::new(Cursor::new(&preview.bytes)).unwrap();
        assert!(u64::from(decoder.dimensions().0) * u64::from(decoder.dimensions().1) <= budget);
        assert_eq!(decoder.icc_profile().unwrap(), Some(icc));
        let cached = photo
            .bounded_preview_arc(budget, &CancelToken::new())
            .unwrap()
            .unwrap();
        assert_eq!(cached.mime, preview.mime);
        assert!(Arc::ptr_eq(&cached.bytes, &preview.bytes));
    }

    #[test]
    fn bounded_preview_reads_large_files_from_the_stream_and_declines_when_unneeded() {
        struct LargeFileHandle {
            uri: ResourceUri,
            bytes: Arc<Vec<u8>>,
        }
        impl ResourceHandle for LargeFileHandle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                // Above SMALL_IMAGE_THRESHOLD, so the session keeps a stream handle.
                Some(5 * 1024 * 1024)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.bytes.as_ref().clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.bytes.as_ref().clone())))
            }
        }

        let (_, stored) = build_corner_tiff(160, 96, 1);
        let handle: Arc<dyn ResourceHandle> = Arc::new(LargeFileHandle {
            uri: ResourceUri::parse("file:///D:/camera/large.jpg").unwrap(),
            bytes: Arc::new(jpeg_with_orientation(&stored, 6)),
        });
        let session = ImageViewerSession::open(handle, "jpg").expect("open stream session");
        assert!(matches!(session.payload, ImagePayload::StreamHandle { .. }));
        assert_eq!((session.info().width, session.info().height), (96, 160));
        let upright = apply_exif_orientation(DynamicImage::ImageRgba8(stored), 6).to_rgba8();

        let preview = session
            .bounded_preview_arc(3_000, &CancelToken::new())
            .expect("preview")
            .expect("over budget");
        assert_eq!(preview.mime, "image/jpeg");
        let decoded = image::load_from_memory(&preview.bytes).unwrap().to_rgba8();
        assert_eq!(
            decoded.dimensions(),
            bounded_preview_dimensions(96, 160, PREVIEW_MAX_EDGE, 3_000)
        );
        assert!(corners_within(
            corner_colors(&decoded),
            corner_colors(&upright),
            14
        ));

        // Fits the budget: the caller keeps the original.
        assert!(session
            .bounded_preview_arc(96 * 160, &CancelToken::new())
            .expect("no preview needed")
            .is_none());
    }

    #[test]
    fn sibling_bounded_preview_waits_at_the_decode_gate_and_stops_when_cancelled() {
        let doc_uri = ResourceUri::parse("file:///D:/gate/current.png").unwrap();
        let big_uri = "file:///D:/gate/neighbor.png";
        let (big_png, _) = quadrant_png(200, 120);
        let cur_png = png_bytes(32, 32, [200, 80, 80, 255]);
        let mut files = std::collections::HashMap::new();
        files.insert(doc_uri.as_str().to_string(), (cur_png.clone(), 100));
        files.insert(big_uri.to_string(), (big_png, 100));

        let pool = Arc::new(DecodedImagePool::default());
        let mut session =
            ImageViewerSession::open(handle_for("current.png", cur_png), "png").expect("open cur");
        session.set_vfs(Arc::new(FakeVfs { files }) as Arc<dyn VfsAccessor>);
        session.set_decoded_pool(Arc::clone(&pool));
        session.set_preview_cache(Arc::new(Mutex::new(ByteLruCache::new(1024 * 1024))));
        let session = Arc::new(session);

        // A request that is already cancelled does no work at all.
        let dead = CancelToken::new();
        dead.cancel();
        assert!(session
            .read_sibling_view_arc(big_uri, Some(2_000), &doc_uri, &dead)
            .is_err());

        // A foreground decode holds the gate: the prefetch waits behind it, and gives up
        // as soon as it is cancelled.
        let hold = pool
            .acquire_heavy_decode(DecodeGatePriority::Foreground, &CancelToken::new())
            .expect("hold gate");
        let cancel = CancelToken::new();
        let (worker_session, worker_uri, worker_cancel) =
            (Arc::clone(&session), doc_uri.clone(), cancel.clone());
        let worker = std::thread::spawn(move || {
            worker_session.read_sibling_view_arc(big_uri, Some(2_000), &worker_uri, &worker_cancel)
        });
        std::thread::sleep(std::time::Duration::from_millis(30));
        assert!(
            !worker.is_finished(),
            "a bounded preview must wait for the shared heavy-decode gate"
        );
        cancel.cancel();
        let err = worker
            .join()
            .unwrap()
            .expect_err("a cancelled preview returns an error");
        assert_eq!(err.code, ErrorCode::InternalError);
        // Nothing half-made was cached.
        drop(hold);
        let (first, mime) = session
            .read_sibling_view_arc(big_uri, Some(2_000), &doc_uri, &CancelToken::new())
            .expect("preview once the gate is free");
        assert_eq!(mime, "image/png");
        assert!(image::load_from_memory(&first).is_ok());
    }
}
