use image::codecs::png::{CompressionType, FilterType as PngFilterType, PngEncoder};
use image::imageops::FilterType;
use image::{
    DynamicImage, GrayAlphaImage, GrayImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader,
    Limits, RgbImage, RgbaImage,
};
use omniview_core::{AppError, CancelToken, ResourceHandle};
use std::collections::{HashMap, VecDeque};
use std::hash::Hash;
use std::io::{self, BufRead, BufReader, Cursor, Read, Seek, SeekFrom};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};
use std::time::{Duration, Instant};

pub const TILE_THRESHOLD: u32 = 4096;
pub const PREVIEW_MAX_EDGE: u32 = 1600;
pub const MAX_COPY_EDGE: u32 = 4096;
pub const THUMB_MAX_EDGE: u32 = 180;
pub const TILE_SIZE: u32 = 512;
pub const MAX_TILE_LEVEL: u32 = 3;
pub const MAX_TILE_CACHE_BYTES: usize = 32 * 1024 * 1024;
/// Global hard ceiling shared across all open tiled image sessions in one provider.
pub const MAX_GLOBAL_TILE_CACHE_BYTES: usize = 48 * 1024 * 1024;
pub const MAX_THUMB_CACHE_BYTES: usize = 12 * 1024 * 1024;
pub const MAX_PREVIEW_CACHE_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_DECODED_POOL_BYTES: usize = 160 * 1024 * 1024;
pub const DEFAULT_TRANSIENT_OVERSIZED_TTL: Duration = Duration::from_millis(1500);
pub const MAX_DECODE_DIMENSION: u32 = 24_000;
pub const MAX_DECODE_ALLOC_BYTES: u64 = 512 * 1024 * 1024;
/// Hard resident budget for one pyramid's retained decoded layers. A single
/// layer larger than this is decoded transiently per request and never kept.
pub const MAX_RESIDENT_DECODED_BYTES: usize = MAX_DECODED_POOL_BYTES;
/// Compressed-input ceiling for a single decode (guards lying size hints /
/// endless streams feeding the decoder).
pub const MAX_DECODE_INPUT_BYTES: u64 = 256 * 1024 * 1024;

pub type SharedPreviewCache = Arc<Mutex<ByteLruCache<String>>>;
pub type SharedTileCache = Arc<Mutex<ByteLruCache<(String, u32, u32, u32)>>>;

pub fn build_cache_stamp(handle: &dyn ResourceHandle) -> String {
    let obs = handle
        .observe_status(&CancelToken::new())
        .ok()
        .filter(omniview_core::observation_is_live);
    let stat = obs
        .as_ref()
        .map(|o| (o.size_bytes, o.modified_unix_nanos))
        .or_else(|| {
            handle
                .live_stat()
                .ok()
                .flatten()
                .map(|s| (Some(s.size_bytes), s.modified_unix_nanos))
        });
    let sz = stat
        .and_then(|(s, _)| s)
        .or_else(|| handle.size_bytes())
        .unwrap_or(0);
    let mtime = stat.and_then(|(_, m)| m).unwrap_or(0);
    let ctime = obs.as_ref().and_then(|o| o.created_unix_nanos).unwrap_or(0);
    let identity = obs
        .as_ref()
        .and_then(|o| o.object_identity.as_ref())
        .map(|id| {
            let mut hex = String::with_capacity(id.key.len() * 2);
            for b in &id.key {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            format!("{}:{hex}", id.scope)
        })
        .unwrap_or_default();
    let revision = obs
        .as_ref()
        .and_then(|o| o.source_revision.as_ref())
        .filter(|r| r.proves_bytes_unchanged)
        .map(|rev| {
            let mut hex = String::with_capacity(rev.token.len() * 2);
            for b in &rev.token {
                use std::fmt::Write;
                let _ = write!(&mut hex, "{b:02x}");
            }
            format!("{}:{hex}", rev.scope)
        })
        .unwrap_or_default();
    if identity.is_empty() && revision.is_empty() {
        // Weak evidence (size/mtime only) must never key shared caches or
        // prefetch reuse: a same-size same-mtime replacement would hit the
        // old document's tiles. A unique stamp keeps caches session-local.
        static NEXT_WEAK_STAMP: AtomicU64 = AtomicU64::new(1);
        let unique = NEXT_WEAK_STAMP.fetch_add(1, Ordering::Relaxed);
        format!("{}|weak|{unique}", handle.uri().as_str())
    } else {
        format!(
            "{}|{sz}|{mtime}|{ctime}|{identity}|{revision}",
            handle.uri().as_str()
        )
    }
}

static NEXT_PYRAMID_ID: AtomicU64 = AtomicU64::new(1);

pub fn build_decode_limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DECODE_DIMENSION);
    limits.max_image_height = Some(MAX_DECODE_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);
    limits
}

/// Applies EXIF orientation transform (1..=8) to a decoded `DynamicImage`.
pub fn apply_exif_orientation(img: DynamicImage, orientation: u32) -> DynamicImage {
    match orientation {
        2 => img.fliph(),
        3 => img.rotate180(),
        4 => img.flipv(),
        5 => img.rotate90().fliph(),
        6 => img.rotate90(),
        7 => img.rotate270().fliph(),
        8 => img.rotate270(),
        _ => img,
    }
}

pub fn encode_png(img: &DynamicImage) -> Result<Vec<u8>, AppError> {
    encode_png_with_icc(img, None)
}

pub fn encode_png_with_icc(
    img: &DynamicImage,
    icc_profile: Option<&[u8]>,
) -> Result<Vec<u8>, AppError> {
    let mut out = Cursor::new(Vec::new());
    let mut encoder =
        PngEncoder::new_with_quality(&mut out, CompressionType::Fast, PngFilterType::NoFilter);
    if let Some(icc) = icc_profile {
        if !icc.is_empty() {
            let _ = encoder.set_icc_profile(icc.to_vec());
        }
    }
    img.write_with_encoder(encoder)
        .map_err(|e| AppError::internal(format!("encode png: {e}")))?;
    Ok(out.into_inner())
}

pub fn encode_png_arc(img: &DynamicImage) -> Result<Arc<[u8]>, AppError> {
    encode_png(img).map(|v| Arc::from(v.into_boxed_slice()))
}

pub fn encode_png_with_icc_arc(
    img: &DynamicImage,
    icc_profile: Option<&[u8]>,
) -> Result<Arc<[u8]>, AppError> {
    encode_png_with_icc(img, icc_profile).map(|v| Arc::from(v.into_boxed_slice()))
}

/// Opaque photographic previews: preserve their colour profile without shipping a multi-MB
/// lossless raster. Other formats (including alpha and deep pixels) keep the PNG path.
pub(crate) fn encode_jpeg_preview_with_icc_arc(
    img: &DynamicImage,
    icc_profile: Option<&[u8]>,
) -> Result<Arc<[u8]>, AppError> {
    let mut out = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, 90);
    if let Some(icc) = icc_profile.filter(|p| !p.is_empty()) {
        encoder
            .set_icc_profile(icc.to_vec())
            .map_err(|e| AppError::internal(format!("preview jpeg profile: {e}")))?;
    }
    img.write_with_encoder(encoder)
        .map_err(|e| AppError::internal(format!("encode jpeg preview: {e}")))?;
    Ok(Arc::from(out))
}

/// Attempts to extract and orient an embedded EXIF IFD1 JPEG thumbnail from container header bytes.
/// Falls back (`None`) when absent, too small (< 120px), or mismatched in aspect ratio.
pub fn try_extract_exif_thumbnail(
    header_bytes: &[u8],
    orientation: u32,
    primary_raw_dims: Option<(u32, u32)>,
) -> Option<Vec<u8>> {
    let mut cursor = Cursor::new(header_bytes);
    let parsed = exif::Reader::new().read_from_container(&mut cursor).ok()?;
    let offset = parsed
        .get_field(exif::Tag::JPEGInterchangeFormat, exif::In::THUMBNAIL)?
        .value
        .get_uint(0)? as usize;
    let len = parsed
        .get_field(exif::Tag::JPEGInterchangeFormatLength, exif::In::THUMBNAIL)?
        .value
        .get_uint(0)? as usize;
    if len < 64 {
        return None;
    }
    let tiff_buf = parsed.buf();
    let end = offset.checked_add(len)?;
    let thumb_bytes = tiff_buf.get(offset..end)?;
    if !thumb_bytes.starts_with(&[0xFF, 0xD8]) {
        return None;
    }

    let mut reader = ImageReader::new(Cursor::new(thumb_bytes));
    reader.set_format(ImageFormat::Jpeg);
    reader.limits(build_decode_limits());
    let decoded = reader.decode().ok()?;
    let (tw, th) = (decoded.width(), decoded.height());
    if tw.max(th) < 120 {
        return None;
    }
    if let Some((pw, ph)) = primary_raw_dims {
        if pw > 0 && ph > 0 && tw > 0 && th > 0 {
            let primary_ratio = f64::from(pw) / f64::from(ph);
            let thumb_ratio = f64::from(tw) / f64::from(th);
            let rel_diff = (primary_ratio - thumb_ratio).abs() / primary_ratio.max(0.01);
            if rel_diff > 0.18 {
                return None;
            }
        }
    }
    let oriented = apply_exif_orientation(decoded, orientation);
    let resized = resize_max_edge(&oriented, THUMB_MAX_EDGE);
    encode_png(&resized).ok()
}

pub type DecodedImageWithIcc = (DynamicImage, Option<Arc<[u8]>>);
pub type CachedPyramidLayers = (
    Arc<DynamicImage>,
    Option<Arc<DynamicImage>>,
    Option<Arc<[u8]>>,
);

pub(crate) struct LimitedReadSeek<R> {
    pub(crate) inner: R,
    pub(crate) remaining: u64,
}
impl<R: Read> Read for LimitedReadSeek<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.remaining == 0 {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "image input exceeds decode input limit",
            ));
        }
        let cap = (self.remaining.min(buf.len() as u64)) as usize;
        let n = self.inner.read(&mut buf[..cap])?;
        self.remaining -= n as u64;
        Ok(n)
    }
}
impl<R: Seek> Seek for LimitedReadSeek<R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        // Seeking does not refund the read budget: total bytes pulled from the
        // source stay capped even for seek-heavy decoders.
        self.inner.seek(pos)
    }
}

pub fn decode_with_limits_and_icc(
    handle: &dyn ResourceHandle,
    format_hint: Option<ImageFormat>,
) -> Result<DecodedImageWithIcc, AppError> {
    if handle
        .size_bytes()
        .is_some_and(|sz| sz > MAX_DECODE_INPUT_BYTES)
    {
        return Err(AppError::corrupted_document(
            "image file exceeds decode input limit",
        ));
    }
    let reader = BufReader::new(LimitedReadSeek {
        inner: handle.open_seekable_reader()?,
        remaining: MAX_DECODE_INPUT_BYTES,
    });
    decode_reader_with_limits_and_icc(reader, format_hint)
}

/// [`decode_with_limits_and_icc`] for an image that is already held in memory.
pub(crate) fn decode_bytes_with_limits_and_icc(
    bytes: &[u8],
    format_hint: Option<ImageFormat>,
) -> Result<DecodedImageWithIcc, AppError> {
    if bytes.len() as u64 > MAX_DECODE_INPUT_BYTES {
        return Err(AppError::corrupted_document(
            "image file exceeds decode input limit",
        ));
    }
    decode_reader_with_limits_and_icc(Cursor::new(bytes), format_hint)
}

fn decode_reader_with_limits_and_icc<R: BufRead + Seek>(
    reader: R,
    format_hint: Option<ImageFormat>,
) -> Result<DecodedImageWithIcc, AppError> {
    let mut img_reader = ImageReader::new(reader);
    if let Some(fmt) = format_hint {
        img_reader.set_format(fmt);
    } else {
        img_reader = img_reader
            .with_guessed_format()
            .map_err(|e| AppError::corrupted_document(format!("guess image format: {e}")))?;
    }
    img_reader.limits(build_decode_limits());
    let mut decoder = img_reader
        .into_decoder()
        .map_err(|e| AppError::corrupted_document(format!("image decoder: {e}")))?;
    let (w, h) = decoder.dimensions();
    let bpp = u64::from(decoder.color_type().bytes_per_pixel().max(1));
    let estimated_bytes = u64::from(w) * u64::from(h) * bpp;
    if w == 0
        || h == 0
        || w > MAX_DECODE_DIMENSION
        || h > MAX_DECODE_DIMENSION
        || estimated_bytes > MAX_DECODE_ALLOC_BYTES
    {
        return Err(AppError::corrupted_document(format!(
            "image dimensions {w}x{h} exceed safety limits"
        )));
    }
    let icc = decoder
        .icc_profile()
        .ok()
        .flatten()
        .filter(|v| !v.is_empty())
        .map(|v| Arc::from(v.into_boxed_slice()));
    let img = DynamicImage::from_decoder(decoder)
        .map_err(|e| AppError::corrupted_document(format!("decode image: {e}")))?;
    Ok((img, icc))
}

pub fn decode_with_limits(
    handle: &dyn ResourceHandle,
    format_hint: Option<ImageFormat>,
) -> Result<DynamicImage, AppError> {
    decode_with_limits_and_icc(handle, format_hint).map(|(img, _)| img)
}

pub struct ByteLruCache<K> {
    map: HashMap<K, Arc<[u8]>>,
    order: VecDeque<K>,
    total_bytes: usize,
    max_bytes: usize,
}

impl<K: Eq + Hash + Clone> ByteLruCache<K> {
    pub fn new(max_bytes: usize) -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            max_bytes,
        }
    }

    pub fn get(&mut self, key: &K) -> Option<Arc<[u8]>> {
        if let Some(val) = self.map.get(key).map(Arc::clone) {
            if let Some(pos) = self.order.iter().position(|k| k == key) {
                self.order.remove(pos);
            }
            self.order.push_back(key.clone());
            return Some(val);
        }
        None
    }

    pub fn insert(&mut self, key: K, bytes: Arc<[u8]>) {
        if bytes.len() > self.max_bytes {
            return;
        }
        if let Some(old) = self.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.len());
            if let Some(pos) = self.order.iter().position(|k| k == &key) {
                self.order.remove(pos);
            }
        }
        while self.total_bytes + bytes.len() > self.max_bytes {
            let Some(evict_key) = self.order.pop_front() else {
                break;
            };
            if let Some(evicted) = self.map.remove(&evict_key) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted.len());
            }
        }
        self.total_bytes += bytes.len();
        self.map.insert(key.clone(), bytes);
        self.order.push_back(key);
    }

    pub fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
        self.total_bytes = 0;
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    pub fn total_bytes(&self) -> usize {
        self.total_bytes
    }

    pub fn remove(&mut self, key: &K) {
        if let Some(old) = self.map.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.len());
            if let Some(pos) = self.order.iter().position(|k| k == key) {
                self.order.remove(pos);
            }
        }
    }

    pub fn retain_keys<F>(&mut self, mut keep: F)
    where
        F: FnMut(&K) -> bool,
    {
        self.map.retain(|k, v| {
            let kept = keep(k);
            if !kept {
                self.total_bytes = self.total_bytes.saturating_sub(v.len());
            }
            kept
        });
        self.order.retain(|k| self.map.contains_key(k));
    }
}

fn downsample_2x2_raw(src: &[u8], w: u32, h: u32, channels: usize) -> Vec<u8> {
    let hw = w.div_ceil(2).max(1) as usize;
    let hh = h.div_ceil(2).max(1) as usize;
    let src_w = w as usize;
    let src_h = h as usize;
    let row_stride = src_w * channels;
    let mut dst = vec![0u8; hw * hh * channels];

    for oy in 0..hh {
        let sy0 = oy * 2;
        let sy1 = (sy0 + 1).min(src_h - 1);
        let row0 = &src[sy0 * row_stride..(sy0 + 1) * row_stride];
        let row1 = &src[sy1 * row_stride..(sy1 + 1) * row_stride];
        let dst_row = &mut dst[oy * hw * channels..(oy + 1) * hw * channels];

        for ox in 0..hw {
            let sx0 = ox * 2;
            let sx1 = (sx0 + 1).min(src_w - 1);
            let i0 = sx0 * channels;
            let i1 = sx1 * channels;
            let d = ox * channels;
            for c in 0..channels {
                let sum = u16::from(row0[i0 + c])
                    + u16::from(row0[i1 + c])
                    + u16::from(row1[i0 + c])
                    + u16::from(row1[i1 + c]);
                dst_row[d + c] = ((sum + 2) >> 2) as u8;
            }
        }
    }
    dst
}

/// Fast 2x2 box-filter half-resolution downsample for 8-bit raster buffers,
/// avoiding expensive separable Triangle convolution on 64MP+ images.
pub fn downsample_half_fast(img: &DynamicImage) -> DynamicImage {
    let (w, h) = (img.width(), img.height());
    let hw = w.div_ceil(2).max(1);
    let hh = h.div_ceil(2).max(1);
    match img {
        DynamicImage::ImageRgb8(buf) => {
            let raw = downsample_2x2_raw(buf.as_raw(), w, h, 3);
            if let Some(out) = RgbImage::from_raw(hw, hh, raw) {
                return DynamicImage::ImageRgb8(out);
            }
        }
        DynamicImage::ImageRgba8(buf) => {
            let raw = downsample_2x2_raw(buf.as_raw(), w, h, 4);
            if let Some(out) = RgbaImage::from_raw(hw, hh, raw) {
                return DynamicImage::ImageRgba8(out);
            }
        }
        DynamicImage::ImageLuma8(buf) => {
            let raw = downsample_2x2_raw(buf.as_raw(), w, h, 1);
            if let Some(out) = GrayImage::from_raw(hw, hh, raw) {
                return DynamicImage::ImageLuma8(out);
            }
        }
        DynamicImage::ImageLumaA8(buf) => {
            let raw = downsample_2x2_raw(buf.as_raw(), w, h, 2);
            if let Some(out) = GrayAlphaImage::from_raw(hw, hh, raw) {
                return DynamicImage::ImageLumaA8(out);
            }
        }
        _ => {}
    }
    img.resize_exact(hw, hh, FilterType::Triangle)
}

fn fit_dimensions(w: u32, h: u32, max_edge: u32) -> (u32, u32) {
    let scale = f64::from(max_edge) / f64::from(w.max(h));
    (
        (f64::from(w) * scale).round().max(1.0) as u32,
        (f64::from(h) * scale).round().max(1.0) as u32,
    )
}

fn intermediate_dimensions(w: u32, h: u32, tw: u32, th: u32, max_edge: u32) -> Option<(u32, u32)> {
    let (mw, mh) = (tw.saturating_mul(2).min(w), th.saturating_mul(2).min(h));
    (w.max(h) >= max_edge.saturating_mul(3) && mw > tw && mh > th).then_some((mw, mh))
}

pub fn resize_max_edge(img: &DynamicImage, max_edge: u32) -> DynamicImage {
    let (w, h) = (img.width(), img.height());
    if w.max(h) <= max_edge {
        return img.clone();
    }
    let (tw, th) = fit_dimensions(w, h, max_edge);
    if let Some((mw, mh)) = intermediate_dimensions(w, h, tw, th, max_edge) {
        return img.resize_exact(mw, mh, FilterType::Nearest).resize_exact(
            tw,
            th,
            FilterType::Triangle,
        );
    }
    img.resize(tw, th, FilterType::Triangle)
}

// image 0.25 implements Nearest as two separable float passes. At 8000 -> 3200
// the first pass alone allocates 8000 × 3200 RGBA32F pixels. A nearest sample
// needs just one source pixel. Use the same f32 pixel centres as imageops so
// that even an odd dimension near a rounding boundary samples the same column.
fn nearest_preview_stage<P, const N: usize>(
    src: &image::ImageBuffer<P, Vec<u8>>,
    w: u32,
    h: u32,
    cancel: &CancelToken,
) -> Result<image::ImageBuffer<P, Vec<u8>>, AppError>
where
    P: image::Pixel<Subpixel = u8>,
{
    let (sw, sh) = src.dimensions();
    let x_ratio = sw as f32 / w as f32;
    let y_ratio = sh as f32 / h as f32;
    let xs: Vec<usize> = (0..w)
        .map(|x| (((x as f32 + 0.5) * x_ratio) as u32).min(sw - 1) as usize)
        .collect();
    let mut dst = image::ImageBuffer::new(w, h);
    dst.set_color_space(src.color_space())
        .map_err(|e| AppError::internal(format!("preview color space: {e}")))?;
    let src_pixels = src.as_raw().as_chunks::<N>().0;
    for (y, row) in dst.as_mut().chunks_exact_mut(w as usize * N).enumerate() {
        check_preview_cancel(cancel)?;
        let sy = (((y as f32 + 0.5) * y_ratio) as u32).min(sh - 1) as usize;
        let source = &src_pixels[sy * sw as usize..(sy + 1) * sw as usize];
        for (pixel, &x) in row.as_chunks_mut::<N>().0.iter_mut().zip(&xs) {
            *pixel = source[x];
        }
    }
    Ok(dst)
}

fn check_preview_cancel(cancel: &CancelToken) -> Result<(), AppError> {
    if cancel.is_cancelled() {
        Err(AppError::internal("image preview request cancelled"))
    } else {
        Ok(())
    }
}

fn resize_fast_preview(
    img: &DynamicImage,
    max_edge: u32,
    cancel: &CancelToken,
) -> Result<DynamicImage, AppError> {
    check_preview_cancel(cancel)?;
    let (w, h) = (img.width(), img.height());
    let (tw, th) = fit_dimensions(w, h, max_edge);
    let Some((mw, mh)) = intermediate_dimensions(w, h, tw, th, max_edge) else {
        return Ok(resize_max_edge(img, max_edge));
    };
    let mid = match img {
        DynamicImage::ImageRgb8(src) => {
            DynamicImage::ImageRgb8(nearest_preview_stage::<_, 3>(src, mw, mh, cancel)?)
        }
        DynamicImage::ImageRgba8(src) => {
            DynamicImage::ImageRgba8(nearest_preview_stage::<_, 4>(src, mw, mh, cancel)?)
        }
        DynamicImage::ImageLuma8(src) => {
            DynamicImage::ImageLuma8(nearest_preview_stage::<_, 1>(src, mw, mh, cancel)?)
        }
        DynamicImage::ImageLumaA8(src) => {
            DynamicImage::ImageLumaA8(nearest_preview_stage::<_, 2>(src, mw, mh, cancel)?)
        }
        _ => return Ok(resize_max_edge(img, max_edge)),
    };
    check_preview_cancel(cancel)?;
    Ok(mid.resize_exact(tw, th, FilterType::Triangle))
}

const AREA_WEIGHT_BITS: u32 = 8;
const AREA_WEIGHT_ONE: usize = 1 << AREA_WEIGHT_BITS;

/// Per-axis coverage weights of an area-average (box filter) downscale.
///
/// Destination index `i` covers the source span `[i * src / dst, (i + 1) * src / dst)`. Each
/// source pixel under it is weighted by the length it covers, in 8-bit fixed point, and the
/// weights of one destination pixel add up to exactly `AREA_WEIGHT_ONE`, so a flat colour
/// stays flat.
struct AreaTaps {
    max_taps: usize,
    starts: Vec<u32>,
    counts: Vec<u32>,
    weights: Vec<u16>,
}

impl AreaTaps {
    fn new(src_len: usize, dst_len: usize) -> Self {
        let max_taps = src_len.div_ceil(dst_len) + 1;
        let mut starts = Vec::with_capacity(dst_len);
        let mut counts = Vec::with_capacity(dst_len);
        let mut weights = vec![0u16; dst_len * max_taps];
        for (i, slot) in weights.chunks_exact_mut(max_taps).enumerate() {
            // Positions in units of 1 / dst_len of a source pixel keep the arithmetic exact.
            let lo = i * src_len;
            let hi = lo + src_len;
            let first = lo / dst_len;
            let last = (hi - 1) / dst_len;
            debug_assert!(last - first < max_taps);
            let mut covered = 0usize;
            let mut emitted = 0usize;
            for (weight, j) in slot.iter_mut().zip(first..=last) {
                covered += hi.min((j + 1) * dst_len) - lo.max(j * dst_len);
                // Rounding the running total instead of each weight makes them add up.
                let total = (covered * AREA_WEIGHT_ONE + src_len / 2) / src_len;
                *weight = (total - emitted) as u16;
                emitted = total;
            }
            starts.push(first as u32);
            counts.push((last - first + 1) as u32);
        }
        Self {
            max_taps,
            starts,
            counts,
            weights,
        }
    }

    fn taps(&self, i: usize) -> (usize, &[u16]) {
        let at = i * self.max_taps;
        (
            self.starts[i] as usize,
            &self.weights[at..at + self.counts[i] as usize],
        )
    }
}

/// Area-average downscale of an 8-bit interleaved buffer to `tw` x `th`: one pass over the
/// source and no float intermediates. The `image` crate's `Triangle` resize goes through an
/// RGBA32F image and takes several times longer at the ratio a 12 MP photo needs (4032 px to
/// 1600 px).
fn area_downscale<P, const N: usize>(
    src: &image::ImageBuffer<P, Vec<u8>>,
    tw: u32,
    th: u32,
    cancel: &CancelToken,
) -> Result<image::ImageBuffer<P, Vec<u8>>, AppError>
where
    P: image::Pixel<Subpixel = u8>,
{
    let (sw, sh) = (src.width() as usize, src.height() as usize);
    let (dw, dh) = (tw as usize, th as usize);
    let x_taps = AreaTaps::new(sw, dw);
    let y_taps = AreaTaps::new(sh, dh);
    let mut dst = image::ImageBuffer::new(tw, th);
    dst.set_color_space(src.color_space())
        .map_err(|e| AppError::internal(format!("preview color space: {e}")))?;
    let src_rows = src.as_raw();
    let stride = sw * N;
    // Rows first. With 8-bit weights the running sums fit 16 bits (255 * 256), so this is a
    // plain multiply-add over whole source rows that vectorises even on baseline SSE2. The
    // gathering column pass then runs once per destination row only.
    let mut column_sums = vec![0u16; stride];
    let half = 1u32 << (2 * AREA_WEIGHT_BITS - 1);
    for (y, out_row) in dst.as_mut().chunks_exact_mut(dw * N).enumerate() {
        check_preview_cancel(cancel)?;
        column_sums.fill(0);
        let (y0, y_weights) = y_taps.taps(y);
        for (sy, &wy) in (y0..).zip(y_weights) {
            let row = &src_rows[sy * stride..(sy + 1) * stride];
            for (sum, &v) in column_sums.iter_mut().zip(row) {
                *sum += u16::from(v) * wy;
            }
        }
        for (x, out) in out_row.as_chunks_mut::<N>().0.iter_mut().enumerate() {
            let (x0, x_weights) = x_taps.taps(x);
            let mut sums = [0u32; N];
            let columns = column_sums[x0 * N..].as_chunks::<N>().0;
            for (px, &wx) in columns.iter().zip(x_weights) {
                for (sum, &v) in sums.iter_mut().zip(px) {
                    *sum += u32::from(v) * u32::from(wx);
                }
            }
            for (value, sum) in out.iter_mut().zip(sums) {
                *value = ((sum + half) >> (2 * AREA_WEIGHT_BITS)) as u8;
            }
        }
    }
    Ok(dst)
}

/// Largest size in the source aspect ratio whose longest edge is at most `max_edge` and whose
/// pixel count is at most `max_pixels`. Never larger than the source.
pub(crate) fn bounded_preview_dimensions(
    w: u32,
    h: u32,
    max_edge: u32,
    max_pixels: u64,
) -> (u32, u32) {
    let (wf, hf) = (f64::from(w), f64::from(h));
    let edge_scale = f64::from(max_edge) / wf.max(hf);
    let pixel_scale = (max_pixels as f64 / (wf * hf)).sqrt();
    let scale = edge_scale.min(pixel_scale).min(1.0);
    let mut tw = ((wf * scale).round().max(1.0) as u32).min(w);
    let mut th = ((hf * scale).round().max(1.0) as u32).min(h);
    // Rounding both edges up can land one row or column over the pixel budget.
    while u64::from(tw) * u64::from(th) > max_pixels && (tw > 1 || th > 1) {
        if tw >= th {
            tw -= 1;
        } else {
            th -= 1;
        }
    }
    (tw, th)
}

/// Downscales `img` to `tw` x `th` (neither larger than the source) for the bounded preview
/// of a neighbor image. 8-bit buffers take the single-pass area average; other pixel layouts
/// fall back to the generic resize.
pub(crate) fn resize_bounded_preview(
    img: &DynamicImage,
    tw: u32,
    th: u32,
    cancel: &CancelToken,
) -> Result<DynamicImage, AppError> {
    check_preview_cancel(cancel)?;
    if tw >= img.width() && th >= img.height() {
        return Ok(img.clone());
    }
    Ok(match img {
        DynamicImage::ImageRgb8(src) => {
            DynamicImage::ImageRgb8(area_downscale::<_, 3>(src, tw, th, cancel)?)
        }
        DynamicImage::ImageRgba8(src) => {
            DynamicImage::ImageRgba8(area_downscale::<_, 4>(src, tw, th, cancel)?)
        }
        DynamicImage::ImageLuma8(src) => {
            DynamicImage::ImageLuma8(area_downscale::<_, 1>(src, tw, th, cancel)?)
        }
        DynamicImage::ImageLumaA8(src) => {
            DynamicImage::ImageLumaA8(area_downscale::<_, 2>(src, tw, th, cancel)?)
        }
        _ => img.resize_exact(tw, th, FilterType::Triangle),
    })
}

/// Downscale to thumbnail size by repeated 2x2 halving (cheap box filter)
/// instead of running a separable convolution over the full-resolution image.
pub fn resize_thumb_fast(img: &DynamicImage) -> DynamicImage {
    let mut cur: Option<DynamicImage> = None;
    loop {
        let src = cur.as_ref().unwrap_or(img);
        if src.width().max(src.height()) <= THUMB_MAX_EDGE.saturating_mul(2) {
            return resize_max_edge(src, THUMB_MAX_EDGE);
        }
        cur = Some(downsample_half_fast(src));
    }
}

type DecodedSlot = Arc<Mutex<Option<Arc<DynamicImage>>>>;

struct DecodedPoolEntry {
    id: u64,
    cache_key: Option<String>,
    bytes: usize,
    cached_full: Option<Arc<DynamicImage>>,
    cached_half: Option<Arc<DynamicImage>>,
    cached_icc: Option<Arc<[u8]>>,
    slots: [Weak<Mutex<Option<Arc<DynamicImage>>>>; 4],
}

struct TransientOversizedEntry {
    pyramid_id: u64,
    image: Arc<DynamicImage>,
    bytes: usize,
    expires_at: Instant,
}

#[derive(Default)]
struct TransientOversizedState {
    entry: Option<TransientOversizedEntry>,
    reaper_running: bool,
}

/// Global single-slot transient cache for oversized images (`> max_bytes`).
/// Shares one decoded bitmap across concurrent/sequential visible-tile bursts
/// and drops it automatically after a short idle TTL without keeping idle threads.
struct TransientOversizedSlot {
    ttl: Duration,
    state: Mutex<TransientOversizedState>,
    cv: Condvar,
}

impl TransientOversizedSlot {
    fn new(ttl: Duration) -> Self {
        Self {
            ttl,
            state: Mutex::new(TransientOversizedState::default()),
            cv: Condvar::new(),
        }
    }

    fn get(&self, pyramid_id: u64) -> Option<Arc<DynamicImage>> {
        let now = Instant::now();
        let mut expired: Option<TransientOversizedEntry> = None;
        let hit = {
            let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(entry) = st.entry.as_mut() {
                if now >= entry.expires_at {
                    expired = st.entry.take();
                    self.cv.notify_all();
                    None
                } else if entry.pyramid_id == pyramid_id {
                    entry.expires_at = now + self.ttl;
                    self.cv.notify_all();
                    Some(Arc::clone(&entry.image))
                } else {
                    None
                }
            } else {
                None
            }
        };
        drop(expired);
        hit
    }

    fn store(self: &Arc<Self>, pyramid_id: u64, image: Arc<DynamicImage>) {
        if self.ttl.is_zero() {
            return;
        }
        let bytes = estimate_image_bytes(&image);
        let now = Instant::now();
        let old = {
            let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            let old = st.entry.take();
            st.entry = Some(TransientOversizedEntry {
                pyramid_id,
                image,
                bytes,
                expires_at: now + self.ttl,
            });
            if !st.reaper_running {
                st.reaper_running = true;
                let weak = Arc::downgrade(self);
                if std::thread::Builder::new()
                    .name("ov-img-transient-reaper".to_string())
                    .spawn(move || Self::reaper_loop(weak))
                    .is_err()
                {
                    // Never retain an un-reapable oversized buffer if thread creation fails.
                    let fail_drop = st.entry.take();
                    st.reaper_running = false;
                    drop(st);
                    drop(fail_drop);
                    drop(old);
                    return;
                }
            }
            self.cv.notify_all();
            old
        };
        drop(old);
    }

    fn reaper_loop(weak: Weak<Self>) {
        let Some(slot) = weak.upgrade() else {
            return;
        };
        let to_drop = {
            let mut st = slot.state.lock().unwrap_or_else(|p| p.into_inner());
            loop {
                let Some(entry) = st.entry.as_ref() else {
                    st.reaper_running = false;
                    return;
                };
                let now = Instant::now();
                if now >= entry.expires_at {
                    let expired = st.entry.take();
                    st.reaper_running = false;
                    break expired;
                }
                let wait_dur = entry.expires_at.saturating_duration_since(now);
                let (next_st, _) = slot
                    .cv
                    .wait_timeout(st, wait_dur)
                    .unwrap_or_else(|p| p.into_inner());
                st = next_st;
            }
        };
        drop(to_drop);
    }

    fn clear_all(&self) {
        let old = {
            let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            let old = st.entry.take();
            self.cv.notify_all();
            old
        };
        drop(old);
    }

    fn clear_for(&self, pyramid_id: u64) {
        let old = {
            let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
            if st
                .entry
                .as_ref()
                .is_some_and(|e| e.pyramid_id == pyramid_id)
            {
                let old = st.entry.take();
                self.cv.notify_all();
                old
            } else {
                None
            }
        };
        drop(old);
    }

    fn current_bytes(&self) -> usize {
        let now = Instant::now();
        let st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        st.entry
            .as_ref()
            .filter(|e| now < e.expires_at)
            .map_or(0, |e| e.bytes)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DecodeGatePriority {
    Foreground,
    Prefetch,
}

#[derive(Default)]
struct HeavyDecodeGateState {
    locked: bool,
    waiting_foreground: usize,
}

struct HeavyDecodeGate {
    state: Mutex<HeavyDecodeGateState>,
    cv: Condvar,
}

pub(crate) struct HeavyDecodePermit<'a> {
    gate: &'a HeavyDecodeGate,
}

impl Drop for HeavyDecodePermit<'_> {
    fn drop(&mut self) {
        let mut st = self.gate.state.lock().unwrap_or_else(|p| p.into_inner());
        st.locked = false;
        self.gate.cv.notify_all();
    }
}

impl HeavyDecodeGate {
    fn new() -> Self {
        Self {
            state: Mutex::new(HeavyDecodeGateState::default()),
            cv: Condvar::new(),
        }
    }

    fn acquire(
        &self,
        priority: DecodeGatePriority,
        cancel: &CancelToken,
    ) -> Result<HeavyDecodePermit<'_>, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("image decode request cancelled"));
        }
        let mut st = self.state.lock().unwrap_or_else(|p| p.into_inner());
        let is_fg = priority == DecodeGatePriority::Foreground;
        if is_fg {
            st.waiting_foreground += 1;
        }
        while st.locked || (!is_fg && st.waiting_foreground > 0) {
            if cancel.is_cancelled() {
                if is_fg {
                    st.waiting_foreground = st.waiting_foreground.saturating_sub(1);
                    self.cv.notify_all();
                }
                return Err(AppError::internal("image decode request cancelled"));
            }
            let (next_st, _) = self
                .cv
                .wait_timeout(st, Duration::from_millis(10))
                .unwrap_or_else(|p| p.into_inner());
            st = next_st;
        }
        if is_fg {
            st.waiting_foreground = st.waiting_foreground.saturating_sub(1);
        }
        if cancel.is_cancelled() {
            self.cv.notify_all();
            return Err(AppError::internal("image decode request cancelled"));
        }
        st.locked = true;
        Ok(HeavyDecodePermit { gate: self })
    }
}

pub struct DecodedImagePool {
    max_bytes: usize,
    entries: Mutex<VecDeque<DecodedPoolEntry>>,
    transient: Arc<TransientOversizedSlot>,
    /// Serializes heavy tiled-image decodes (`> TILE_THRESHOLD`) across sessions with
    /// foreground priority and cancellation so speculative prefetch neither overlaps 2x
    /// peak decode RSS nor stalls foreground opens/tiles.
    heavy_decode_gate: HeavyDecodeGate,
}

impl Default for DecodedImagePool {
    fn default() -> Self {
        Self::new(MAX_DECODED_POOL_BYTES)
    }
}

impl Drop for DecodedImagePool {
    fn drop(&mut self) {
        self.transient.clear_all();
    }
}

impl DecodedImagePool {
    pub fn new(max_bytes: usize) -> Self {
        Self::with_transient_ttl(max_bytes, DEFAULT_TRANSIENT_OVERSIZED_TTL)
    }

    pub fn with_transient_ttl(max_bytes: usize, ttl: Duration) -> Self {
        Self {
            max_bytes,
            entries: Mutex::new(VecDeque::new()),
            transient: Arc::new(TransientOversizedSlot::new(ttl)),
            heavy_decode_gate: HeavyDecodeGate::new(),
        }
    }

    pub(crate) fn acquire_heavy_decode(
        &self,
        priority: DecodeGatePriority,
        cancel: &CancelToken,
    ) -> Result<HeavyDecodePermit<'_>, AppError> {
        self.heavy_decode_gate.acquire(priority, cancel)
    }

    pub fn transient_bytes(&self) -> usize {
        self.transient.current_bytes()
    }

    pub(crate) fn get_transient(&self, pyramid_id: u64) -> Option<Arc<DynamicImage>> {
        self.transient.get(pyramid_id)
    }

    pub(crate) fn store_transient(&self, pyramid_id: u64, image: Arc<DynamicImage>) {
        self.transient.store(pyramid_id, image);
    }

    pub(crate) fn clear_transient_for(&self, pyramid_id: u64) {
        self.transient.clear_for(pyramid_id);
    }

    pub fn get_cached(&self, cache_key: &str) -> Option<CachedPyramidLayers> {
        let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
        let pos = entries
            .iter()
            .position(|e| e.cache_key.as_deref() == Some(cache_key) && e.cached_full.is_some())?;
        if entries[pos].bytes > self.max_bytes {
            entries.remove(pos);
            return None;
        }
        let entry = entries.remove(pos)?;
        let full = entry.cached_full.as_ref().map(Arc::clone)?;
        let half = entry.cached_half.as_ref().map(Arc::clone);
        let icc = entry.cached_icc.as_ref().map(Arc::clone);
        entries.push_back(entry);
        Some((full, half, icc))
    }

    pub fn max_bytes(&self) -> usize {
        self.max_bytes
    }

    pub fn total_bytes(&self) -> usize {
        self.entries
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .map(|e| e.bytes)
            .sum()
    }

    pub fn entry_count(&self) -> usize {
        self.entries.lock().unwrap_or_else(|p| p.into_inner()).len()
    }

    pub fn clear(&self) {
        self.transient.clear_all();
        let mut to_clear: Vec<Weak<Mutex<Option<Arc<DynamicImage>>>>> = Vec::new();
        let mut dropped_cached: Vec<Arc<DynamicImage>> = Vec::new();
        {
            let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
            for entry in entries.drain(..) {
                to_clear.extend(entry.slots);
                if let Some(f) = entry.cached_full {
                    dropped_cached.push(f);
                }
                if let Some(h) = entry.cached_half {
                    dropped_cached.push(h);
                }
            }
        }
        drop(dropped_cached);
        for weak in to_clear {
            if let Some(slot) = weak.upgrade() {
                let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
                *guard = None;
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn touch_and_evict(
        &self,
        id: u64,
        cache_key: Option<&str>,
        extra_bytes: usize,
        full_img: Option<&Arc<DynamicImage>>,
        half_img: Option<&Arc<DynamicImage>>,
        icc_profile: Option<&Arc<[u8]>>,
        slots: [&DecodedSlot; 4],
    ) {
        let mut to_clear: Vec<Weak<Mutex<Option<Arc<DynamicImage>>>>> = Vec::new();
        let mut dropped_cached: Vec<Arc<DynamicImage>> = Vec::new();
        {
            let mut entries = self.entries.lock().unwrap_or_else(|p| p.into_inner());
            entries.retain(|e| {
                e.cached_full.is_some() || e.slots.iter().any(|s| s.strong_count() > 0)
            });
            let mut prev_full = None;
            let mut prev_half = None;
            let mut prev_icc = None;
            if let Some(pos) = entries.iter().position(|e| {
                e.id == id || (cache_key.is_some() && e.cache_key.as_deref() == cache_key)
            }) {
                if let Some(old) = entries.remove(pos) {
                    prev_full = old.cached_full;
                    prev_half = old.cached_half;
                    prev_icc = old.cached_icc;
                    if old.id != id {
                        to_clear.extend(old.slots);
                    }
                }
            }
            // Do not resurrect previously cached layers the pyramid has
            // deliberately released to meet its resident budget; the slots
            // passed in are the current truth. ICC is tiny and preserved.
            let _ = (prev_full, prev_half);
            let cached_full = full_img.map(Arc::clone);
            let cached_half = half_img.map(Arc::clone);
            let cached_icc = icc_profile.map(Arc::clone).or(prev_icc);
            let accounted_bytes = cached_full
                .as_deref()
                .map_or(0, estimate_image_bytes)
                .saturating_add(cached_half.as_deref().map_or(0, estimate_image_bytes))
                .saturating_add(cached_icc.as_deref().map_or(0, |v| v.len()))
                .saturating_add(extra_bytes);
            entries.push_back(DecodedPoolEntry {
                id,
                cache_key: cache_key.map(ToString::to_string),
                bytes: accounted_bytes,
                cached_full,
                cached_half,
                cached_icc,
                slots: slots.map(Arc::downgrade),
            });
            // Hard ceiling: accounted bytes never stay above max_bytes, even
            // when the only entry is the current pyramid and its full layer
            // alone exceeds the pool (callers keep a transient Arc for the
            // in-flight request; nothing remains resident afterwards).
            let mut total: usize = entries.iter().map(|e| e.bytes).sum();
            while total > self.max_bytes {
                let Some(evict) = entries.pop_front() else {
                    break;
                };
                total = total.saturating_sub(evict.bytes);
                to_clear.extend(evict.slots);
                if let Some(f) = evict.cached_full {
                    dropped_cached.push(f);
                }
                if let Some(h) = evict.cached_half {
                    dropped_cached.push(h);
                }
            }
        }
        drop(dropped_cached);
        for weak in to_clear {
            if let Some(slot) = weak.upgrade() {
                let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
                *guard = None;
            }
        }
    }
}

fn estimate_image_bytes(img: &DynamicImage) -> usize {
    let bpp = usize::from(img.color().bytes_per_pixel().max(1));
    (img.width() as usize)
        .saturating_mul(img.height() as usize)
        .saturating_mul(bpp)
}

pub struct TilePyramid {
    pyramid_id: u64,
    cache_key: String,
    handle: Arc<dyn ResourceHandle>,
    orientation: u32,
    format_hint: Option<ImageFormat>,
    static_image: bool,
    decoded: DecodedSlot,
    half_decoded: DecodedSlot,
    quarter_decoded: DecodedSlot,
    eighth_decoded: DecodedSlot,
    icc_profile: Mutex<Option<Arc<[u8]>>>,
    decode_gate: Mutex<()>,
    half_gate: Mutex<()>,
    quarter_gate: Mutex<()>,
    eighth_gate: Mutex<()>,
    preview_gate: Mutex<()>,
    decoded_pool: Option<Arc<DecodedImagePool>>,
    shared_preview_cache: Option<SharedPreviewCache>,
    shared_tile_cache: Option<SharedTileCache>,
    preview_cache: Mutex<Option<Arc<[u8]>>>,
    tile_cache: Mutex<ByteLruCache<(u32, u32, u32)>>,
    transient_decoded: Mutex<Weak<DynamicImage>>,
}

impl Drop for TilePyramid {
    fn drop(&mut self) {
        if let Some(pool) = &self.decoded_pool {
            pool.clear_transient_for(self.pyramid_id);
        }
    }
}

impl TilePyramid {
    pub fn new(
        handle: Arc<dyn ResourceHandle>,
        orientation: u32,
        format_hint: Option<ImageFormat>,
    ) -> Self {
        let cache_key = build_cache_stamp(handle.as_ref());
        Self {
            pyramid_id: NEXT_PYRAMID_ID.fetch_add(1, Ordering::Relaxed),
            cache_key,
            handle,
            orientation,
            format_hint,
            static_image: true,
            decoded: Arc::new(Mutex::new(None)),
            half_decoded: Arc::new(Mutex::new(None)),
            quarter_decoded: Arc::new(Mutex::new(None)),
            eighth_decoded: Arc::new(Mutex::new(None)),
            icc_profile: Mutex::new(None),
            decode_gate: Mutex::new(()),
            half_gate: Mutex::new(()),
            quarter_gate: Mutex::new(()),
            eighth_gate: Mutex::new(()),
            preview_gate: Mutex::new(()),
            decoded_pool: None,
            shared_preview_cache: None,
            shared_tile_cache: None,
            preview_cache: Mutex::new(None),
            tile_cache: Mutex::new(ByteLruCache::new(MAX_TILE_CACHE_BYTES)),
            transient_decoded: Mutex::new(Weak::new()),
        }
    }

    pub(crate) fn for_document(
        handle: Arc<dyn ResourceHandle>,
        orientation: u32,
        format: Option<ImageFormat>,
        is_animated: bool,
    ) -> Self {
        let mut pyramid = Self::new(handle, orientation, format);
        pyramid.static_image = !is_animated;
        pyramid
    }

    pub fn set_decoded_pool(&mut self, pool: Arc<DecodedImagePool>) {
        self.decoded_pool = Some(pool);
    }

    pub fn set_shared_preview_cache(&mut self, cache: SharedPreviewCache) {
        self.shared_preview_cache = Some(cache);
    }

    pub fn set_shared_tile_cache(&mut self, cache: SharedTileCache) {
        self.shared_tile_cache = Some(cache);
    }

    fn persist_key(&self) -> Option<&str> {
        if self.shared_preview_cache.is_some() {
            Some(self.cache_key.as_str())
        } else {
            None
        }
    }

    fn current_icc(&self) -> Option<Arc<[u8]>> {
        self.icc_profile
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(Arc::clone)
    }

    fn resident_budget(&self) -> usize {
        self.decoded_pool
            .as_ref()
            .map_or(MAX_RESIDENT_DECODED_BYTES, |pool| pool.max_bytes())
    }

    fn read_slot(slot: &DecodedSlot) -> Option<Arc<DynamicImage>> {
        slot.lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map(Arc::clone)
    }

    fn read_transient_decoded(&self) -> Option<Arc<DynamicImage>> {
        if let Some(pool) = &self.decoded_pool {
            if let Some(img) = pool.get_transient(self.pyramid_id) {
                return Some(img);
            }
        }
        self.transient_decoded
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .upgrade()
    }

    fn store_transient_decoded(&self, img: &Arc<DynamicImage>) {
        *self
            .transient_decoded
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Arc::downgrade(img);
        if let Some(pool) = &self.decoded_pool {
            pool.store_transient(self.pyramid_id, Arc::clone(img));
        }
    }

    fn slot_bytes(slot: &DecodedSlot) -> usize {
        slot.lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_deref()
            .map_or(0, estimate_image_bytes)
    }

    fn clear_slot(slot: &DecodedSlot) {
        *slot.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// Enforce the hard resident budget after a layer/cache insert: release
    /// ancestor layers first (full -> half -> quarter), then encoded tile /
    /// preview caches, and finally the kept layer itself if it alone (with
    /// the ICC profile) exceeds the budget. The caller still holds a
    /// transient Arc, so the in-flight request completes; nothing oversized
    /// stays resident.
    fn enforce_resident_budget(&self, keep_level: usize) {
        let budget = self.resident_budget();
        let slots = [
            &self.decoded,
            &self.half_decoded,
            &self.quarter_decoded,
            &self.eighth_decoded,
        ];
        let total = |this: &Self| -> usize {
            slots
                .iter()
                .map(|slot| Self::slot_bytes(slot))
                .sum::<usize>()
                + this.current_icc().map_or(0, |v| v.len())
                + this
                    .tile_cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .total_bytes()
                + this
                    .preview_cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .as_ref()
                    .map_or(0, |v| v.len())
        };
        if total(self) <= budget {
            return;
        }
        for (level, slot) in slots.iter().enumerate() {
            if level != keep_level && total(self) > budget {
                Self::clear_slot(slot);
            }
        }
        if total(self) > budget {
            self.tile_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clear();
        }
        if total(self) > budget {
            *self.preview_cache.lock().unwrap_or_else(|p| p.into_inner()) = None;
        }
        if total(self) > budget {
            Self::clear_slot(slots[keep_level]);
        }
    }

    fn touch_pool(&self) {
        let Some(pool) = &self.decoded_pool else {
            return;
        };
        let full_opt = Self::read_slot(&self.decoded);
        let half_opt = Self::read_slot(&self.half_decoded);
        let quarter_bytes = self
            .quarter_decoded
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_deref()
            .map_or(0, estimate_image_bytes);
        let eighth_bytes = self
            .eighth_decoded
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_deref()
            .map_or(0, estimate_image_bytes);
        // Preview-only state is accounted by the (separately bounded) shared
        // preview cache; the local preview Arc is the same allocation, so do
        // not create a decoded-pool entry until a decoded layer or tile exists.
        let any_decoded =
            full_opt.is_some() || half_opt.is_some() || quarter_bytes > 0 || eighth_bytes > 0;
        let tile_bytes = self
            .tile_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .total_bytes();
        let preview_bytes = self
            .preview_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .map_or(0, |v| v.len());
        if !any_decoded && tile_bytes == 0 {
            return;
        }
        let icc = self.current_icc();
        pool.touch_and_evict(
            self.pyramid_id,
            self.persist_key(),
            quarter_bytes
                .saturating_add(eighth_bytes)
                .saturating_add(tile_bytes)
                .saturating_add(preview_bytes),
            full_opt.as_ref(),
            half_opt.as_ref(),
            icc.as_ref(),
            [
                &self.decoded,
                &self.half_decoded,
                &self.quarter_decoded,
                &self.eighth_decoded,
            ],
        );
    }

    fn ensure_decoded(&self) -> Result<Arc<DynamicImage>, AppError> {
        if let Some(img) = Self::read_slot(&self.decoded) {
            self.touch_pool();
            return Ok(img);
        }
        if let Some(img) = self.read_transient_decoded() {
            return Ok(img);
        }

        let gate = self.decode_gate.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(img) = Self::read_slot(&self.decoded) {
            drop(gate);
            self.touch_pool();
            return Ok(img);
        }
        if let Some(img) = self.read_transient_decoded() {
            drop(gate);
            return Ok(img);
        }

        if let (Some(key), Some(pool)) = (self.persist_key(), &self.decoded_pool) {
            if let Some((cached_full, cached_half, cached_icc)) = pool.get_cached(key) {
                {
                    let mut guard = self.decoded.lock().unwrap_or_else(|p| p.into_inner());
                    *guard = Some(Arc::clone(&cached_full));
                }
                if let Some(half) = &cached_half {
                    let mut hguard = self.half_decoded.lock().unwrap_or_else(|p| p.into_inner());
                    *hguard = Some(Arc::clone(half));
                }
                if let Some(icc) = &cached_icc {
                    let mut ig = self.icc_profile.lock().unwrap_or_else(|p| p.into_inner());
                    *ig = Some(Arc::clone(icc));
                }
                drop(gate);
                self.touch_pool();
                return Ok(cached_full);
            }
        }

        let _pool_decode_gate = match &self.decoded_pool {
            Some(p) => {
                Some(p.acquire_heavy_decode(DecodeGatePriority::Foreground, &CancelToken::new())?)
            }
            None => None,
        };
        if let (Some(key), Some(pool)) = (self.persist_key(), &self.decoded_pool) {
            if let Some((cached_full, cached_half, cached_icc)) = pool.get_cached(key) {
                {
                    let mut guard = self.decoded.lock().unwrap_or_else(|p| p.into_inner());
                    *guard = Some(Arc::clone(&cached_full));
                }
                if let Some(half) = cached_half {
                    let mut hg = self.half_decoded.lock().unwrap_or_else(|p| p.into_inner());
                    *hg = Some(half);
                }
                if let Some(icc) = cached_icc {
                    let mut ig = self.icc_profile.lock().unwrap_or_else(|p| p.into_inner());
                    *ig = Some(icc);
                }
                drop(_pool_decode_gate);
                drop(gate);
                self.touch_pool();
                return Ok(cached_full);
            }
        }

        let (raw, icc) = decode_with_limits_and_icc(self.handle.as_ref(), self.format_hint)?;
        if let Some(icc_bytes) = icc {
            let mut ig = self.icc_profile.lock().unwrap_or_else(|p| p.into_inner());
            *ig = Some(icc_bytes);
        }
        let oriented = Arc::new(apply_exif_orientation(raw, self.orientation));
        drop(_pool_decode_gate);
        if estimate_image_bytes(&oriented) > self.resident_budget() {
            // Oversized single image: share across the active tile burst via the
            // bounded single-slot transient cache, never retaining permanently.
            self.store_transient_decoded(&oriented);
            drop(gate);
            self.touch_pool();
            return Ok(oriented);
        }
        let arc = {
            let mut guard = self.decoded.lock().unwrap_or_else(|p| p.into_inner());
            Arc::clone(guard.get_or_insert_with(|| Arc::clone(&oriented)))
        };
        self.enforce_resident_budget(0);
        drop(gate);
        self.touch_pool();
        Ok(arc)
    }

    fn ensure_downsampled_level<F>(
        &self,
        slot: &DecodedSlot,
        gate: &Mutex<()>,
        parent_fn: F,
    ) -> Result<Arc<DynamicImage>, AppError>
    where
        F: FnOnce() -> Result<Arc<DynamicImage>, AppError>,
    {
        if let Some(img) = Self::read_slot(slot) {
            return Ok(img);
        }
        let _gate = gate.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(img) = Self::read_slot(slot) {
            return Ok(img);
        }
        let parent = parent_fn()?;
        if let Some(img) = Self::read_slot(slot) {
            return Ok(img);
        }
        let downsampled = Arc::new(downsample_half_fast(&parent));
        let mut guard = slot.lock().unwrap_or_else(|p| p.into_inner());
        Ok(Arc::clone(
            guard.get_or_insert_with(|| Arc::clone(&downsampled)),
        ))
    }

    fn ensure_half_decoded(&self) -> Result<Arc<DynamicImage>, AppError> {
        let half = self.ensure_downsampled_level(&self.half_decoded, &self.half_gate, || {
            self.ensure_decoded()
        })?;
        self.enforce_resident_budget(1);
        self.touch_pool();
        Ok(half)
    }

    fn ensure_quarter_decoded(&self) -> Result<Arc<DynamicImage>, AppError> {
        let quarter =
            self.ensure_downsampled_level(&self.quarter_decoded, &self.quarter_gate, || {
                self.ensure_half_decoded()
            })?;
        self.enforce_resident_budget(2);
        self.touch_pool();
        Ok(quarter)
    }

    fn ensure_eighth_decoded(&self) -> Result<Arc<DynamicImage>, AppError> {
        let eighth =
            self.ensure_downsampled_level(&self.eighth_decoded, &self.eighth_gate, || {
                self.ensure_quarter_decoded()
            })?;
        self.enforce_resident_budget(3);
        self.touch_pool();
        Ok(eighth)
    }

    fn lookup_preview_cache(&self) -> Option<Arc<[u8]>> {
        {
            let guard = self.preview_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(bytes) = guard.as_ref() {
                return Some(Arc::clone(bytes));
            }
        }
        if let Some(shared) = &self.shared_preview_cache {
            let mut cache = shared.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(&self.cache_key) {
                let mut guard = self.preview_cache.lock().unwrap_or_else(|p| p.into_inner());
                *guard = Some(Arc::clone(&hit));
                return Some(hit);
            }
        }
        None
    }

    pub fn preview_png_arc(&self) -> Result<Arc<[u8]>, AppError> {
        self.preview_png_arc_cancellable(&CancelToken::new())
    }

    fn resize_preview(
        &self,
        image: &DynamicImage,
        cancel: &CancelToken,
    ) -> Result<DynamicImage, AppError> {
        check_preview_cancel(cancel)?;
        if self.static_image {
            resize_fast_preview(image, PREVIEW_MAX_EDGE, cancel)
        } else {
            Ok(resize_max_edge(image, PREVIEW_MAX_EDGE))
        }
    }

    pub fn preview_png_arc_cancellable(&self, cancel: &CancelToken) -> Result<Arc<[u8]>, AppError> {
        self.preview_png_arc_with_priority(DecodeGatePriority::Foreground, cancel)
    }

    pub(crate) fn preview_png_arc_for_prefetch(
        &self,
        cancel: &CancelToken,
    ) -> Result<Arc<[u8]>, AppError> {
        self.preview_png_arc_with_priority(DecodeGatePriority::Prefetch, cancel)
    }

    fn preview_png_arc_with_priority(
        &self,
        priority: DecodeGatePriority,
        cancel: &CancelToken,
    ) -> Result<Arc<[u8]>, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("image preview request cancelled"));
        }
        if let Some(hit) = self.lookup_preview_cache() {
            return Ok(hit);
        }
        let _gate = self.preview_gate.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(hit) = self.lookup_preview_cache() {
            return Ok(hit);
        }
        let already_decoded = Self::read_slot(&self.decoded);
        let encoded = if let Some(img) = already_decoded {
            let preview = self.resize_preview(&img, cancel)?;
            check_preview_cancel(cancel)?;
            let icc = self.current_icc();
            encode_png_with_icc_arc(&preview, icc.as_deref())?
        } else {
            let _pool_decode_gate = match &self.decoded_pool {
                Some(p) => Some(p.acquire_heavy_decode(priority, cancel)?),
                None => None,
            };
            if cancel.is_cancelled() {
                return Err(AppError::internal("image preview request cancelled"));
            }
            if let Some(hit) = self.lookup_preview_cache() {
                return Ok(hit);
            }
            let (raw, icc) = decode_with_limits_and_icc(self.handle.as_ref(), self.format_hint)?;
            check_preview_cancel(cancel)?;
            let oriented = apply_exif_orientation(raw, self.orientation);
            let preview = self.resize_preview(&oriented, cancel)?;
            drop(oriented);
            check_preview_cancel(cancel)?;
            if let Some(icc_bytes) = &icc {
                let mut ig = self.icc_profile.lock().unwrap_or_else(|p| p.into_inner());
                if ig.is_none() {
                    *ig = Some(Arc::clone(icc_bytes));
                }
            }
            let encoded = encode_png_with_icc_arc(&preview, icc.as_deref())?;
            if cancel.is_cancelled() {
                return Err(AppError::internal("image preview request cancelled"));
            }
            {
                let mut guard = self.preview_cache.lock().unwrap_or_else(|p| p.into_inner());
                *guard = Some(Arc::clone(&encoded));
            }
            if let Some(shared) = &self.shared_preview_cache {
                let mut cache = shared.lock().unwrap_or_else(|p| p.into_inner());
                cache.insert(self.cache_key.clone(), Arc::clone(&encoded));
            }
            drop(_pool_decode_gate);
            self.enforce_resident_budget(0);
            self.touch_pool();
            return Ok(encoded);
        };
        if cancel.is_cancelled() {
            return Err(AppError::internal("image preview request cancelled"));
        }
        {
            let mut guard = self.preview_cache.lock().unwrap_or_else(|p| p.into_inner());
            *guard = Some(Arc::clone(&encoded));
        }
        if let Some(shared) = &self.shared_preview_cache {
            let mut cache = shared.lock().unwrap_or_else(|p| p.into_inner());
            cache.insert(self.cache_key.clone(), Arc::clone(&encoded));
        }
        self.enforce_resident_budget(0);
        self.touch_pool();
        Ok(encoded)
    }

    pub fn preview_png(&self) -> Result<Vec<u8>, AppError> {
        Ok(self.preview_png_arc()?.to_vec())
    }

    /// Generates and caches the preview PNG without pinning the full decoded bitmap in `DecodedImagePool`.
    pub fn warm_preview_ephemeral(&self) -> Result<(), AppError> {
        self.preview_png_arc_for_prefetch(&CancelToken::new())
            .map(|_| ())
    }

    pub fn warm_preview_ephemeral_cancellable(&self, cancel: &CancelToken) -> Result<(), AppError> {
        self.preview_png_arc_for_prefetch(cancel).map(|_| ())
    }

    /// Original encoded bytes (for animated tiled images, so the WebView can
    /// play the animation), bounded by `limit`; `None` when over the limit.
    #[allow(clippy::type_complexity)]
    pub fn raw_original_arc(
        &self,
        limit: u64,
    ) -> Result<Option<(Arc<[u8]>, &'static str)>, AppError> {
        if self.handle.size_bytes().is_some_and(|sz| sz > limit) {
            return Ok(None);
        }
        let mut reader = self.handle.open_reader()?;
        let mut buf = Vec::new();
        reader
            .by_ref()
            .take(limit.saturating_add(1))
            .read_to_end(&mut buf)
            .map_err(|e| AppError::internal(format!("read image bytes: {e}")))?;
        if buf.len() as u64 > limit {
            return Ok(None);
        }
        let mime = match self.format_hint {
            Some(ImageFormat::Gif) => "image/gif",
            Some(ImageFormat::WebP) => "image/webp",
            Some(ImageFormat::Png) => "image/png",
            Some(ImageFormat::Jpeg) => "image/jpeg",
            _ => "image/png",
        };
        Ok(Some((Arc::from(buf.into_boxed_slice()), mime)))
    }

    pub fn trim_caches(&self) {
        *self.decoded.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self.half_decoded.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self
            .quarter_decoded
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
        *self
            .eighth_decoded
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
        *self.preview_cache.lock().unwrap_or_else(|p| p.into_inner()) = None;
        *self
            .transient_decoded
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Weak::new();
        if let Some(pool) = &self.decoded_pool {
            pool.clear_transient_for(self.pyramid_id);
        }
        if let Some(shared_tiles) = &self.shared_tile_cache {
            shared_tiles
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .retain_keys(|(k, _, _, _)| k != &self.cache_key);
        }
        self.tile_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
    }

    pub fn thumb_png_arc(&self) -> Result<Arc<[u8]>, AppError> {
        self.thumb_png_arc_cancellable(&CancelToken::new())
    }

    pub fn thumb_png_arc_cancellable(&self, cancel: &CancelToken) -> Result<Arc<[u8]>, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("thumbnail decode cancelled"));
        }
        if let Some(img) = Self::read_slot(&self.decoded) {
            let thumb = resize_thumb_fast(&img);
            let icc = self.current_icc();
            return encode_png_with_icc_arc(&thumb, icc.as_deref());
        }
        let preview_bytes = self.preview_png_arc_cancellable(cancel)?;
        if cancel.is_cancelled() {
            return Err(AppError::internal("thumbnail decode cancelled"));
        }
        let preview_img = image::load_from_memory_with_format(&preview_bytes, ImageFormat::Png)
            .map_err(|e| AppError::internal(format!("decode preview thumb: {e}")))?;
        let thumb = resize_thumb_fast(&preview_img);
        let icc = self.current_icc();
        encode_png_with_icc_arc(&thumb, icc.as_deref())
    }

    pub fn thumb_png(&self) -> Result<Vec<u8>, AppError> {
        Ok(self.thumb_png_arc()?.to_vec())
    }

    pub fn export_copy_png_arc(&self) -> Result<Arc<[u8]>, AppError> {
        self.export_copy_png_arc_cancellable(&CancelToken::new())
    }

    pub fn export_copy_png_arc_cancellable(
        &self,
        cancel: &CancelToken,
    ) -> Result<Arc<[u8]>, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("image copy request cancelled"));
        }
        let img = self.ensure_decoded()?;
        if cancel.is_cancelled() {
            return Err(AppError::internal("image copy request cancelled"));
        }
        let resized = resize_max_edge(&img, MAX_COPY_EDGE);
        let icc = self.current_icc();
        encode_png_with_icc_arc(&resized, icc.as_deref())
    }

    pub fn tile_png_arc(&self, z: u32, x: u32, y: u32) -> Result<Arc<[u8]>, AppError> {
        self.tile_png_arc_cancellable(z, x, y, &CancelToken::new())
    }

    pub fn tile_png_arc_cancellable(
        &self,
        z: u32,
        x: u32,
        y: u32,
        cancel: &CancelToken,
    ) -> Result<Arc<[u8]>, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::internal("image tile request cancelled"));
        }
        if z > MAX_TILE_LEVEL {
            return Err(AppError::invalid_uri(&format!("tile z={z}")));
        }
        if let Some(shared_tiles) = &self.shared_tile_cache {
            let mut cache = shared_tiles.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(&(self.cache_key.clone(), z, x, y)) {
                return Ok(hit);
            }
        } else {
            let mut cache = self.tile_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(&(z, x, y)) {
                return Ok(hit);
            }
        }

        let img = match z {
            0 => self.ensure_decoded()?,
            1 => self.ensure_half_decoded()?,
            2 => self.ensure_quarter_decoded()?,
            3 => self.ensure_eighth_decoded()?,
            _ => return Err(AppError::invalid_uri(&format!("tile z={z}"))),
        };
        let px_x = x.saturating_mul(TILE_SIZE);
        let px_y = y.saturating_mul(TILE_SIZE);
        if px_x >= img.width() || px_y >= img.height() {
            return Err(AppError::invalid_uri(&format!(
                "tile out of bounds ({x},{y})"
            )));
        }
        let tw = (img.width() - px_x).min(TILE_SIZE);
        let th = (img.height() - px_y).min(TILE_SIZE);
        if cancel.is_cancelled() {
            return Err(AppError::internal("image tile request cancelled"));
        }
        let cropped = img.crop_imm(px_x, px_y, tw, th);
        let icc = self.current_icc();
        let encoded = encode_png_with_icc_arc(&cropped, icc.as_deref())?;
        if cancel.is_cancelled() {
            return Err(AppError::internal("image tile request cancelled"));
        }
        if let Some(shared_tiles) = &self.shared_tile_cache {
            let mut cache = shared_tiles.lock().unwrap_or_else(|p| p.into_inner());
            cache.insert((self.cache_key.clone(), z, x, y), Arc::clone(&encoded));
        } else {
            let mut cache = self.tile_cache.lock().unwrap_or_else(|p| p.into_inner());
            cache.insert((z, x, y), Arc::clone(&encoded));
        }
        self.enforce_resident_budget(z as usize);
        self.touch_pool();
        Ok(encoded)
    }

    pub fn tile_png(&self, z: u32, x: u32, y: u32) -> Result<Vec<u8>, AppError> {
        Ok(self.tile_png_arc(z, x, y)?.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ReadSeek, ResourceUri};
    use std::io::Read;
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

    fn make_png_handle(name: &str, w: u32, h: u32) -> Arc<dyn ResourceHandle> {
        let img = DynamicImage::new_rgba8(w, h);
        let mut raw = Vec::new();
        img.write_to(&mut Cursor::new(&mut raw), ImageFormat::Png)
            .expect("png");
        Arc::new(MemHandle {
            uri: ResourceUri::parse(&format!("file:///D:/{name}")).unwrap(),
            bytes: Arc::new(raw),
        })
    }

    #[test]
    fn decoded_image_pool_evicts_oldest_pyramid_when_budget_exceeded() {
        // Each 600x600 RGBA image is ~1.44 MB; budget of 2_000_000 bytes retains only the latest one.
        let pool = Arc::new(DecodedImagePool::new(2_000_000));
        let mut p1 = TilePyramid::new(
            make_png_handle("one.png", 600, 600),
            1,
            Some(ImageFormat::Png),
        );
        p1.set_decoded_pool(Arc::clone(&pool));
        let mut p2 = TilePyramid::new(
            make_png_handle("two.png", 600, 600),
            1,
            Some(ImageFormat::Png),
        );
        p2.set_decoded_pool(Arc::clone(&pool));

        assert!(p1.tile_png(0, 0, 0).is_ok());
        assert!(p1.decoded.lock().unwrap().is_some());

        assert!(p2.tile_png(0, 0, 0).is_ok());
        assert!(p2.decoded.lock().unwrap().is_some());
        assert!(
            p1.decoded.lock().unwrap().is_none(),
            "oldest pyramid decoded buffer should be evicted when pool budget exceeded"
        );

        // Transparently re-decodes p1 on demand when accessed again, evicting p2.
        assert!(p1.tile_png(0, 0, 1).is_ok());
        assert!(p1.decoded.lock().unwrap().is_some());
        assert!(p2.decoded.lock().unwrap().is_none());
    }

    #[test]
    fn shared_preview_and_decoded_pool_survive_session_drop_without_redecode() {
        use std::sync::atomic::AtomicUsize;

        struct CountingHandle {
            uri: ResourceUri,
            bytes: Arc<Vec<u8>>,
            reads: Arc<AtomicUsize>,
        }

        impl ResourceHandle for CountingHandle {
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

        let img = DynamicImage::new_rgba8(600, 600);
        let mut raw = Vec::new();
        img.write_to(&mut Cursor::new(&mut raw), ImageFormat::Png)
            .expect("png");
        let raw = Arc::new(raw);

        let pool = Arc::new(DecodedImagePool::new(16 * 1024 * 1024));
        let preview_cache: SharedPreviewCache =
            Arc::new(Mutex::new(ByteLruCache::new(4 * 1024 * 1024)));

        let reads_first = Arc::new(AtomicUsize::new(0));
        let h1: Arc<dyn ResourceHandle> = Arc::new(CountingHandle {
            uri: ResourceUri::parse("file:///D:/huge.png").unwrap(),
            bytes: Arc::clone(&raw),
            reads: Arc::clone(&reads_first),
        });
        let mut p1 = TilePyramid::new(h1, 1, Some(ImageFormat::Png));
        p1.set_decoded_pool(Arc::clone(&pool));
        p1.set_shared_preview_cache(Arc::clone(&preview_cache));

        let first_preview = p1.preview_png().expect("first preview");
        assert!(first_preview.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert_eq!(
            pool.total_bytes(),
            0,
            "preview must not pin full decoded bitmap in pool"
        );
        assert!(p1.tile_png(0, 0, 0).is_ok());
        assert!(pool.total_bytes() > 0);
        assert_eq!(reads_first.load(Ordering::SeqCst), 2);

        // Simulate docClose dropping the first TilePyramid completely.
        drop(p1);

        // Simulate reopening the same file in a new session: zero disk/stream reads!
        let reads_second = Arc::new(AtomicUsize::new(0));
        let h2: Arc<dyn ResourceHandle> = Arc::new(CountingHandle {
            uri: ResourceUri::parse("file:///D:/huge.png").unwrap(),
            bytes: raw,
            reads: Arc::clone(&reads_second),
        });
        let mut p2 = TilePyramid::new(h2, 1, Some(ImageFormat::Png));
        p2.set_decoded_pool(Arc::clone(&pool));
        p2.set_shared_preview_cache(Arc::clone(&preview_cache));

        let second_preview = p2.preview_png().expect("cached preview");
        assert_eq!(second_preview, first_preview);
        assert!(p2.tile_png(0, 0, 0).is_ok());
        assert_eq!(
            reads_second.load(Ordering::SeqCst),
            0,
            "reopening must reuse shared preview and decoded pool without re-decoding"
        );
    }

    #[test]
    fn downsample_half_fast_averages_2x2_blocks_and_handles_odd_edges() {
        let mut rgb = RgbImage::new(5, 3);
        for y in 0..3 {
            for x in 0..5 {
                let v = if x < 2 && y < 2 { 100 } else { 200 };
                rgb.put_pixel(x, y, image::Rgb([v, 40, 80]));
            }
        }
        let half = downsample_half_fast(&DynamicImage::ImageRgb8(rgb));
        assert_eq!((half.width(), half.height()), (3, 2));
        let out = half.to_rgb8();
        assert_eq!(out.get_pixel(0, 0).0, [100, 40, 80]);
        assert_eq!(out.get_pixel(2, 1).0, [200, 40, 80]);
    }

    #[test]
    #[ignore = "requires bench-profile 8K PNG; run in release mode with --nocapture"]
    fn bench_static_png_preview_stages() {
        let bytes = std::fs::read(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../../tests/.generated/images/huge_8000x8000.png"),
        )
        .unwrap();
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///bench.png").unwrap(),
            bytes: Arc::new(bytes),
        };
        let start = Instant::now();
        let (img, icc) = decode_with_limits_and_icc(&handle, Some(ImageFormat::Png)).unwrap();
        let decoded = Instant::now();
        let preview = resize_fast_preview(&img, PREVIEW_MAX_EDGE, &CancelToken::new()).unwrap();
        let resized = Instant::now();
        drop(img);
        let bytes = encode_png_with_icc_arc(&preview, icc.as_deref()).unwrap();
        let encoded = Instant::now();
        assert!(!bytes.is_empty());
        println!(
            "decode={:?} resize={:?} release_and_encode={:?}",
            decoded - start,
            resized - decoded,
            encoded - resized
        );
    }

    /// Photo-like pixels: smooth gradients, mid-frequency waves and per-pixel noise, so the
    /// encoded JPEG carries real entropy. A flat image decodes several times faster than a
    /// camera photo and would flatter every stage.
    fn synthetic_photo(width: u32, height: u32) -> DynamicImage {
        let mut seed = 0x2545_F491u32;
        let img = RgbImage::from_fn(width, height, |x, y| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            let noise = ((seed >> 16) & 0x0F) as f32 - 8.0;
            let fx = x as f32 / width as f32;
            let fy = y as f32 / height as f32;
            let wave = ((fx * 37.0).sin() + (fy * 23.0).cos()) * 28.0;
            let r = 40.0 + 180.0 * fx + wave + noise;
            let g = 60.0 + 150.0 * fy - wave * 0.5 + noise;
            let b = 200.0 - 140.0 * fx * fy + wave * 0.3 + noise;
            image::Rgb([
                r.clamp(0.0, 255.0) as u8,
                g.clamp(0.0, 255.0) as u8,
                b.clamp(0.0, 255.0) as u8,
            ])
        });
        DynamicImage::ImageRgb8(img)
    }

    #[test]
    #[ignore = "timing probe; run in release mode with --nocapture"]
    fn bench_bounded_preview_stages_12mp() {
        use image::codecs::jpeg::JpegEncoder;
        let photo = synthetic_photo(4032, 3024);
        let mut jpeg = Vec::new();
        photo
            .write_with_encoder(JpegEncoder::new_with_quality(&mut jpeg, 90))
            .unwrap();
        drop(photo);
        println!("source: 4032x3024 jpeg, {} bytes", jpeg.len());
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///bench_12mp.jpg").unwrap(),
            bytes: Arc::new(jpeg),
        };
        let ms = |d: Duration| (d.as_secs_f64() * 1e4).round() / 10.0;
        let (tw, th) = bounded_preview_dimensions(4032, 3024, PREVIEW_MAX_EDGE, 6_291_456);
        assert_eq!((tw, th), (1600, 1200));
        for round in 0..7 {
            let t = Instant::now();
            let (img, icc) = decode_with_limits_and_icc(&handle, Some(ImageFormat::Jpeg)).unwrap();
            let decode = t.elapsed();

            let t = Instant::now();
            let preview = resize_bounded_preview(&img, tw, th, &CancelToken::new()).unwrap();
            let resize = t.elapsed();
            drop(img);

            let t = Instant::now();
            let png = encode_png_with_icc_arc(&preview, icc.as_deref()).unwrap();
            let encode = t.elapsed();
            let t = Instant::now();
            let jpeg = encode_jpeg_preview_with_icc_arc(&preview, icc.as_deref()).unwrap();
            let jpeg_encode = t.elapsed();

            println!(
                "OV_BOUNDED_PREVIEW_BENCH_JSON={{\"round\":{round},\"decode_ms\":{},\"resize_ms\":{},\"encode_ms\":{},\"total_ms\":{},\"png_bytes\":{},\"jpeg_encode_ms\":{},\"jpeg_total_ms\":{},\"jpeg_bytes\":{}}}",
                ms(decode),
                ms(resize),
                ms(encode),
                ms(decode + resize + encode),
                png.len(),
                ms(jpeg_encode),
                ms(decode + resize + jpeg_encode),
                jpeg.len(),
            );
        }
    }

    #[test]
    fn area_downscale_is_an_exact_box_average_that_keeps_flat_colour_and_colour_space() {
        let noise = |w: u32, h: u32| {
            let mut seed = 0x1234_5678u32;
            RgbaImage::from_fn(w, h, |_, _| {
                seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
                image::Rgba([
                    (seed >> 8) as u8,
                    (seed >> 14) as u8,
                    (seed >> 20) as u8,
                    (seed >> 24) as u8,
                ])
            })
        };
        let cancel = CancelToken::new();

        // Halving even dimensions is the 2x2 mean, bit for bit the existing box downsample.
        let even = DynamicImage::ImageRgba8(noise(64, 40));
        for img in [
            DynamicImage::ImageRgb8(even.to_rgb8()),
            DynamicImage::ImageLuma8(even.to_luma8()),
            DynamicImage::ImageLumaA8(even.to_luma_alpha8()),
            even,
        ] {
            let got = resize_bounded_preview(&img, 32, 20, &cancel).unwrap();
            let expected = downsample_half_fast(&img);
            assert_eq!(got.color(), img.color());
            assert_eq!((got.width(), got.height()), (32, 20));
            assert_eq!(got.as_bytes(), expected.as_bytes(), "{:?}", img.color());
        }

        // A 3x3 block of a linear ramp averages to the value at its centre.
        let ramp = image::GrayImage::from_fn(9, 6, |x, y| image::Luma([(x * 10 + y * 30) as u8]));
        let third = area_downscale::<_, 1>(&ramp, 3, 2, &cancel).unwrap();
        for (x, y, px) in third.enumerate_pixels() {
            assert_eq!(
                px.0[0],
                ramp.get_pixel(x * 3 + 1, y * 3 + 1).0[0],
                "block {x},{y}"
            );
        }

        // The photo ratio (4032 -> 1600 is 2.52) has fractional coverage on every edge.
        for (w, h, tw, th) in [
            (63, 47, 25, 19),
            (101, 67, 40, 27),
            (7, 300, 3, 119),
            (5, 5, 1, 1),
        ] {
            // Weights add up exactly, so a flat colour comes out unchanged.
            let flat = RgbImage::from_pixel(w, h, image::Rgb([201, 17, 94]));
            let out = area_downscale::<_, 3>(&flat, tw, th, &cancel).unwrap();
            assert_eq!((out.width(), out.height()), (tw, th));
            assert!(out.pixels().all(|p| p.0 == [201, 17, 94]), "{w}x{h}");

            // Area averaging preserves the mean of every channel.
            let src = noise(w, h);
            let out = area_downscale::<_, 4>(&src, tw, th, &cancel).unwrap();
            for c in 0..4 {
                let mean = |raw: &[u8]| {
                    raw.iter()
                        .skip(c)
                        .step_by(4)
                        .map(|&v| f64::from(v))
                        .sum::<f64>()
                        / (raw.len() / 4) as f64
                };
                let (before, after) = (mean(src.as_raw()), mean(out.as_raw()));
                assert!(
                    (before - after).abs() < 1.0,
                    "{w}x{h} c{c}: {before} vs {after}"
                );
            }

            // A ramp stays a ramp: no column is weighted out of order.
            let ramp = image::GrayImage::from_fn(w, h, |x, _| image::Luma([(x * 255 / w) as u8]));
            let out = area_downscale::<_, 1>(&ramp, tw, th, &cancel).unwrap();
            for row in out.rows() {
                let values: Vec<u8> = row.map(|p| p.0[0]).collect();
                assert!(
                    values.windows(2).all(|pair| pair[0] <= pair[1]),
                    "{values:?}"
                );
            }
        }

        // Colour space metadata travels with the pixels of the 8-bit layouts.
        let mut tagged =
            DynamicImage::ImageRgb8(RgbImage::from_pixel(50, 30, image::Rgb([9, 9, 9])));
        tagged.set_transfer_function(image::metadata::CicpTransferCharacteristics::Linear);
        let out = resize_bounded_preview(&tagged, 20, 12, &cancel).unwrap();
        assert_eq!(
            (out.width(), out.height(), out.color()),
            (20, 12, tagged.color())
        );
        assert_eq!(out.color_space(), tagged.color_space());

        // Deeper pixels take the generic resize and keep their layout.
        let deep = DynamicImage::ImageRgba16(image::ImageBuffer::from_pixel(
            50,
            30,
            image::Rgba([900u16, 900, 900, 65_535]),
        ));
        let out = resize_bounded_preview(&deep, 20, 12, &cancel).unwrap();
        assert_eq!(
            (out.width(), out.height(), out.color()),
            (20, 12, deep.color())
        );

        // Already within bounds: untouched. Cancelled: no work, no partial image.
        let small = DynamicImage::ImageRgb8(RgbImage::from_pixel(8, 8, image::Rgb([1, 2, 3])));
        let same = resize_bounded_preview(&small, 8, 8, &cancel).unwrap();
        assert_eq!(same.as_bytes(), small.as_bytes());
        let cancelled = CancelToken::new();
        cancelled.cancel();
        assert!(resize_bounded_preview(&small, 4, 4, &cancelled).is_err());
    }

    #[test]
    fn bounded_preview_dimensions_respect_both_the_edge_and_the_pixel_budget() {
        // The edge cap decides for photos under the desktop predecode budget.
        assert_eq!(
            bounded_preview_dimensions(4032, 3024, PREVIEW_MAX_EDGE, 6_291_456),
            (1600, 1200)
        );
        assert_eq!(
            bounded_preview_dimensions(3024, 4032, PREVIEW_MAX_EDGE, 6_291_456),
            (1200, 1600)
        );
        assert_eq!(
            bounded_preview_dimensions(3840, 2160, PREVIEW_MAX_EDGE, 6_291_456),
            (1600, 900)
        );
        // A small pixel budget decides instead, and rounding never overshoots it.
        for (w, h, budget) in [
            (200u32, 120u32, 2_000u64),
            (4096, 4096, 1_000_000),
            (97, 3, 100),
            (3, 97, 7),
        ] {
            let (tw, th) = bounded_preview_dimensions(w, h, PREVIEW_MAX_EDGE, budget);
            assert!(tw >= 1 && th >= 1 && tw <= w && th <= h, "{w}x{h}");
            assert!(
                u64::from(tw) * u64::from(th) <= budget,
                "{w}x{h} -> {tw}x{th}"
            );
            // One more row and column would not have fitted.
            assert!(
                u64::from(tw + 1) * u64::from(th + 1) > budget || tw == w || th == h,
                "{w}x{h} -> {tw}x{th} leaves room"
            );
        }
        // Never larger than the source, even with room to spare.
        assert_eq!(
            bounded_preview_dimensions(640, 480, PREVIEW_MAX_EDGE, u64::MAX),
            (640, 480)
        );
        assert_eq!(
            bounded_preview_dimensions(1, 1, PREVIEW_MAX_EDGE, 1),
            (1, 1)
        );
    }

    #[test]
    fn static_png_preview_matches_reference_pixels_and_color_space() {
        for (w, h) in [(157, 93), (33, 128), (160, 160), (1, 157), (7, 9)] {
            let pattern = RgbaImage::from_fn(w, h, |x, y| {
                image::Rgba([
                    ((x ^ y) * 41) as u8,
                    (x * 23) as u8,
                    (y * 19) as u8,
                    ((x + y) * 127) as u8,
                ])
            });
            let rgba = DynamicImage::ImageRgba8(pattern);
            for mut img in [
                DynamicImage::ImageRgb8(rgba.to_rgb8()),
                DynamicImage::ImageLuma8(rgba.to_luma8()),
                DynamicImage::ImageLumaA8(rgba.to_luma_alpha8()),
                DynamicImage::ImageRgba16(rgba.to_rgba16()),
                rgba,
            ] {
                img.set_transfer_function(image::metadata::CicpTransferCharacteristics::Linear);
                let reference = resize_max_edge(&img, 32);
                let result = resize_fast_preview(&img, 32, &CancelToken::new()).unwrap();
                assert_eq!(
                    (
                        result.width(),
                        result.height(),
                        result.color(),
                        result.color_space()
                    ),
                    (
                        reference.width(),
                        reference.height(),
                        reference.color(),
                        reference.color_space()
                    )
                );
                assert_eq!(result.as_bytes(), reference.as_bytes());
            }
        }
    }

    #[test]
    fn rotated_static_png_preview_preserves_pixels_and_does_not_cache_cancelled_requests() {
        let img = DynamicImage::ImageRgba8(RgbaImage::from_fn(4811, 91, |x, y| {
            image::Rgba([
                (x * 29) as u8,
                (y * 11) as u8,
                (x ^ y) as u8,
                ((x + y) % 3 * 127) as u8,
            ])
        }));
        let handle = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///rotated.png").unwrap(),
            bytes: Arc::new(encode_png(&img).unwrap()),
        });
        let p = TilePyramid::for_document(handle, 6, Some(ImageFormat::Png), false);
        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(p.preview_png_arc_cancellable(&cancel).is_err());
        assert!(p.lookup_preview_cache().is_none());
        let expected = resize_max_edge(&apply_exif_orientation(img, 6), PREVIEW_MAX_EDGE);
        let bytes = p.preview_png_arc().unwrap();
        let got = image::load_from_memory(&bytes).unwrap();
        assert_eq!(got.height(), PREVIEW_MAX_EDGE);
        assert_eq!(got.as_bytes(), expected.as_bytes());
        assert!(Arc::ptr_eq(&bytes, &p.preview_png_arc().unwrap()));
    }

    #[test]
    fn decoded_image_pool_accounts_all_pyramid_levels_clears_and_warms_ephemerally() {
        assert_eq!(MAX_DECODED_POOL_BYTES, 160 * 1024 * 1024);

        let pool = Arc::new(DecodedImagePool::new(160 * 1024 * 1024));
        let preview_cache: SharedPreviewCache =
            Arc::new(Mutex::new(ByteLruCache::new(4 * 1024 * 1024)));

        // 1) quarter/eighth levels update pool accounted bytes & preserve cached_half across full touch
        let mut p1 = TilePyramid::new(
            make_png_handle("pyramid_levels.png", 400, 400),
            1,
            Some(ImageFormat::Png),
        );
        p1.set_decoded_pool(Arc::clone(&pool));
        assert!(p1.tile_png(0, 0, 0).is_ok());
        let bytes_full_only = pool.total_bytes();
        assert!(p1.tile_png(1, 0, 0).is_ok());
        let bytes_with_half = pool.total_bytes();
        assert!(bytes_with_half > bytes_full_only);

        assert!(p1.tile_png(2, 0, 0).is_ok());
        assert!(p1.tile_png(3, 0, 0).is_ok());
        let bytes_all_levels = pool.total_bytes();
        assert!(bytes_all_levels > bytes_with_half);

        // Re-touching full (level 0) preserves half/quarter/eighth byte accounting instead of overwriting it.
        assert!(p1.tile_png(0, 0, 0).is_ok());
        assert_eq!(pool.total_bytes(), bytes_all_levels);

        pool.clear();
        assert_eq!(pool.entry_count(), 0);
        assert_eq!(pool.total_bytes(), 0);
        assert!(p1.decoded.lock().unwrap().is_none());

        // 2) Ephemeral warmup caches preview PNG without pinning decoded bitmap in DecodedImagePool.
        let mut p2 = TilePyramid::new(
            make_png_handle("ephemeral.png", 400, 400),
            1,
            Some(ImageFormat::Png),
        );
        p2.set_decoded_pool(Arc::clone(&pool));
        p2.set_shared_preview_cache(Arc::clone(&preview_cache));
        p2.warm_preview_ephemeral().expect("ephemeral warmup");
        assert_eq!(pool.entry_count(), 0);
        assert_eq!(pool.total_bytes(), 0);
        assert!(p2.decoded.lock().unwrap().is_none());
        assert!(p2
            .preview_png()
            .expect("cached ephemeral preview")
            .starts_with(b"\x89PNG"));
        assert_eq!(pool.entry_count(), 0);
    }

    #[test]
    fn preview_and_thumb_do_not_pin_full_bitmap_in_decoded_pool() {
        let pool = Arc::new(DecodedImagePool::new(160 * 1024 * 1024));
        let preview_cache: SharedPreviewCache =
            Arc::new(Mutex::new(ByteLruCache::new(4 * 1024 * 1024)));

        let mut pyramid = TilePyramid::new(
            make_png_handle("fit_view.png", 600, 600),
            1,
            Some(ImageFormat::Png),
        );
        pyramid.set_decoded_pool(Arc::clone(&pool));
        pyramid.set_shared_preview_cache(Arc::clone(&preview_cache));

        assert!(pyramid
            .preview_png()
            .expect("preview")
            .starts_with(b"\x89PNG"));
        assert!(pyramid.thumb_png().expect("thumb").starts_with(b"\x89PNG"));
        assert_eq!(pool.entry_count(), 0);
        assert_eq!(pool.total_bytes(), 0);
        assert!(pyramid.decoded.lock().unwrap().is_none());

        assert!(pyramid.tile_png(0, 0, 0).is_ok());
        assert_eq!(pool.entry_count(), 1);
        assert!(pool.total_bytes() > 0);
    }
    #[test]
    fn oversized_single_layer_is_not_retained_and_pool_stays_under_hard_cap() {
        // 800x800 RGBA full layer = 2.56 MB > 1 MB pool budget.
        let pool = Arc::new(DecodedImagePool::new(1_000_000));
        let mut pyramid = TilePyramid::new(
            make_png_handle("oversized.png", 800, 800),
            1,
            Some(ImageFormat::Png),
        );
        pyramid.set_decoded_pool(Arc::clone(&pool));
        assert!(
            pyramid.tile_png(0, 0, 0).is_ok(),
            "tile still served transiently"
        );
        assert!(
            pyramid.decoded.lock().unwrap().is_none(),
            "oversized full layer must not stay resident"
        );
        assert!(
            pool.total_bytes() <= pool.max_bytes(),
            "pool accounted {} exceeds hard cap {}",
            pool.total_bytes(),
            pool.max_bytes()
        );
    }

    #[test]
    fn downsampled_level_releases_ancestor_layers_over_budget() {
        // Full 2.56 MB + half 0.64 MB = 3.2 MB > 3 MB budget: half is kept,
        // the full ancestor layer is released.
        let pool = Arc::new(DecodedImagePool::new(3_000_000));
        let mut pyramid = TilePyramid::new(
            make_png_handle("layers.png", 800, 800),
            1,
            Some(ImageFormat::Png),
        );
        pyramid.set_decoded_pool(Arc::clone(&pool));
        assert!(pyramid.tile_png(1, 0, 0).is_ok());
        assert!(pyramid.half_decoded.lock().unwrap().is_some());
        assert!(
            pyramid.decoded.lock().unwrap().is_none(),
            "ancestor full layer released when cumulative layers exceed budget"
        );
        assert!(pool.total_bytes() <= pool.max_bytes());
    }

    #[test]
    fn concurrent_first_tile_requests_with_decoded_pool_do_not_deadlock_or_redecode() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::{mpsc, Barrier};
        use std::time::Duration;

        struct CountingHandle {
            uri: ResourceUri,
            bytes: Arc<Vec<u8>>,
            reads: Arc<AtomicUsize>,
        }

        impl ResourceHandle for CountingHandle {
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

        let img = DynamicImage::new_rgb8(1200, 1200);
        let mut raw = Vec::new();
        img.write_to(&mut Cursor::new(&mut raw), ImageFormat::Png)
            .expect("png");
        let reads = Arc::new(AtomicUsize::new(0));
        let handle: Arc<dyn ResourceHandle> = Arc::new(CountingHandle {
            uri: ResourceUri::parse("file:///D:/concurrent_tiles.png").unwrap(),
            bytes: Arc::new(raw),
            reads: Arc::clone(&reads),
        });

        let pool = Arc::new(DecodedImagePool::new(MAX_DECODED_POOL_BYTES));
        let preview_cache: SharedPreviewCache =
            Arc::new(Mutex::new(ByteLruCache::new(MAX_PREVIEW_CACHE_BYTES)));
        let mut pyramid = TilePyramid::new(handle, 1, Some(ImageFormat::Png));
        pyramid.set_decoded_pool(Arc::clone(&pool));
        pyramid.set_shared_preview_cache(preview_cache);
        let pyramid = Arc::new(pyramid);

        let preview = pyramid.preview_png_arc().expect("preview");
        assert!(preview.starts_with(b"\x89PNG\r\n\x1a\n"));
        reads.store(0, Ordering::SeqCst);

        let coords = [(0, 0, 0), (0, 1, 0), (0, 0, 1), (0, 1, 1)];
        let barrier = Arc::new(Barrier::new(coords.len()));
        let (tx, rx) = mpsc::channel();
        let mut handles = Vec::with_capacity(coords.len());

        for (z, x, y) in coords {
            let pyramid = Arc::clone(&pyramid);
            let barrier = Arc::clone(&barrier);
            let tx = tx.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                let res = pyramid.tile_png_arc(z, x, y);
                let _ = tx.send(res);
            }));
        }
        drop(tx);

        for idx in 0..coords.len() {
            let res = rx
                .recv_timeout(Duration::from_secs(10))
                .unwrap_or_else(|e| {
                    panic!("tile request {idx} timed out (possible deadlock): {e}")
                });
            let bytes = res.expect("tile decode");
            assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
        }
        for handle in handles {
            handle.join().expect("thread join");
        }

        assert_eq!(reads.load(Ordering::SeqCst), 1);
        assert_eq!(pool.entry_count(), 1);
        assert!(pool.total_bytes() > 0);

        pyramid.trim_caches();
        pool.clear();
        assert_eq!(pool.entry_count(), 0);
        assert_eq!(pool.total_bytes(), 0);
    }

    #[test]
    fn oversized_tiles_share_single_decode_across_burst_and_release_on_ttl_replace_and_drop() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::{mpsc, Barrier};

        struct CountingHandle {
            uri: ResourceUri,
            bytes: Arc<Vec<u8>>,
            reads: Arc<AtomicUsize>,
        }

        impl ResourceHandle for CountingHandle {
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

        let img = DynamicImage::new_rgba8(800, 800);
        let mut raw = Vec::new();
        img.write_to(&mut Cursor::new(&mut raw), ImageFormat::Png)
            .expect("png");
        let raw = Arc::new(raw);

        // 800x800 RGBA = 2.56 MB > 1 MB pool budget -> oversized transient path.
        let pool = Arc::new(DecodedImagePool::with_transient_ttl(
            1_000_000,
            Duration::from_millis(80),
        ));
        let preview_cache: SharedPreviewCache =
            Arc::new(Mutex::new(ByteLruCache::new(MAX_PREVIEW_CACHE_BYTES)));

        let reads1 = Arc::new(AtomicUsize::new(0));
        let h1: Arc<dyn ResourceHandle> = Arc::new(CountingHandle {
            uri: ResourceUri::parse("file:///D:/oversized_1.png").unwrap(),
            bytes: Arc::clone(&raw),
            reads: Arc::clone(&reads1),
        });
        let mut p1 = TilePyramid::new(h1, 1, Some(ImageFormat::Png));
        p1.set_decoded_pool(Arc::clone(&pool));
        p1.set_shared_preview_cache(Arc::clone(&preview_cache));
        let p1 = Arc::new(p1);

        assert!(p1.preview_png_arc().is_ok());
        reads1.store(0, Ordering::SeqCst);

        // Sequential burst of distinct z=0 tiles reuses the single transient decode.
        for (z, x, y) in [(0, 0, 0), (0, 1, 0), (0, 0, 1), (0, 0, 0)] {
            let bytes = p1.tile_png_arc(z, x, y).expect("tile");
            assert!(bytes.starts_with(b"\x89PNG\r\n\x1a\n"));
        }
        assert_eq!(reads1.load(Ordering::SeqCst), 1);
        assert!(p1.decoded.lock().unwrap().is_none());
        assert!(pool.total_bytes() <= pool.max_bytes());
        let single_transient_bytes = pool.transient_bytes();
        assert_eq!(single_transient_bytes, 800 * 800 * 4);

        // Wait for short idle TTL to release transient buffer automatically.
        let deadline = Instant::now() + Duration::from_secs(2);
        while pool.transient_bytes() > 0 && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(
            pool.transient_bytes(),
            0,
            "transient oversized slot must auto-release after idle TTL"
        );

        // Concurrent burst after TTL expiry decodes once across all 4 threads.
        p1.trim_caches();
        reads1.store(0, Ordering::SeqCst);
        let coords = [(0, 0, 0), (0, 1, 0), (0, 0, 1), (0, 1, 1)];
        let barrier = Arc::new(Barrier::new(coords.len()));
        let (tx, rx) = mpsc::channel();
        let mut handles = Vec::with_capacity(coords.len());
        for (z, x, y) in coords {
            let p1 = Arc::clone(&p1);
            let barrier = Arc::clone(&barrier);
            let tx = tx.clone();
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                let _ = tx.send(p1.tile_png_arc(z, x, y));
            }));
        }
        drop(tx);
        for _ in 0..coords.len() {
            let res = rx
                .recv_timeout(Duration::from_secs(10))
                .expect("concurrent oversized tile timeout");
            assert!(res.expect("tile").starts_with(b"\x89PNG\r\n\x1a\n"));
        }
        for h in handles {
            h.join().expect("join");
        }
        assert_eq!(reads1.load(Ordering::SeqCst), 1);
        assert_eq!(pool.transient_bytes(), single_transient_bytes);

        // Global 1-slot cap: second oversized pyramid replaces slot without doubling transient peak.
        let reads2 = Arc::new(AtomicUsize::new(0));
        let h2: Arc<dyn ResourceHandle> = Arc::new(CountingHandle {
            uri: ResourceUri::parse("file:///D:/oversized_2.png").unwrap(),
            bytes: raw,
            reads: Arc::clone(&reads2),
        });
        let mut p2 = TilePyramid::new(h2, 1, Some(ImageFormat::Png));
        p2.set_decoded_pool(Arc::clone(&pool));
        p2.set_shared_preview_cache(preview_cache);
        assert!(p2.tile_png_arc(0, 0, 0).is_ok());
        assert_eq!(reads2.load(Ordering::SeqCst), 1);
        assert_eq!(pool.transient_bytes(), single_transient_bytes);

        // Immediate synchronous release when document closes (Drop).
        drop(p2);
        assert_eq!(pool.transient_bytes(), 0);
    }

    #[test]
    fn shared_tile_cache_enforces_global_budget_and_per_pyramid_trim() {
        let mut img = RgbImage::new(600, 600);
        for y in 0..600 {
            for x in 0..600 {
                img.put_pixel(
                    x,
                    y,
                    image::Rgb([(x % 251) as u8, (y % 251) as u8, ((x + y) % 251) as u8]),
                );
            }
        }
        let raw = Arc::new(encode_png(&DynamicImage::ImageRgb8(img)).expect("encode test png"));

        let h1: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/shared_tile_a.png").unwrap(),
            bytes: Arc::clone(&raw),
        });
        let h2: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/shared_tile_b.png").unwrap(),
            bytes: raw,
        });

        let mut p1 = TilePyramid::new(h1, 1, Some(ImageFormat::Png));
        let mut p2 = TilePyramid::new(h2, 1, Some(ImageFormat::Png));
        let first_tile = p1.tile_png_arc(0, 0, 0).expect("measure single tile");
        let cap = first_tile.len() + 64;
        let shared_tiles: SharedTileCache = Arc::new(Mutex::new(ByteLruCache::new(cap)));
        p1.set_shared_tile_cache(Arc::clone(&shared_tiles));
        p2.set_shared_tile_cache(Arc::clone(&shared_tiles));

        let t1 = p1.tile_png_arc(0, 0, 0).expect("p1 tile");
        assert!(t1.starts_with(b"\x89PNG\r\n\x1a\n"));
        let bytes_after_p1 = shared_tiles.lock().unwrap().total_bytes();
        assert!(bytes_after_p1 > 0 && bytes_after_p1 <= cap);

        // Second pyramid's tile must evict the first rather than exceeding the global cap.
        let t2 = p2.tile_png_arc(0, 0, 0).expect("p2 tile");
        assert!(t2.starts_with(b"\x89PNG\r\n\x1a\n"));
        assert!(shared_tiles.lock().unwrap().total_bytes() <= cap);

        // Trimming p1 must NOT clear p2's cached tile; trimming p2 clears its own.
        p1.trim_caches();
        assert!(shared_tiles.lock().unwrap().total_bytes() > 0);
        p2.trim_caches();
        assert_eq!(shared_tiles.lock().unwrap().total_bytes(), 0);
    }

    #[test]
    fn fast_preview_enabled_for_static_jpeg_bmp_and_tiff_while_matching_reference() {
        let mut rgb = RgbImage::new(96, 64);
        for y in 0..64 {
            for x in 0..96 {
                rgb.put_pixel(
                    x,
                    y,
                    image::Rgb([(x * 2) as u8, (y * 3) as u8, ((x + y) % 255) as u8]),
                );
            }
        }
        let dyn_rgb = DynamicImage::ImageRgb8(rgb);

        for (ext, fmt) in [
            ("jpg", ImageFormat::Jpeg),
            ("bmp", ImageFormat::Bmp),
            ("tif", ImageFormat::Tiff),
        ] {
            let mut buf = Vec::new();
            dyn_rgb
                .write_to(&mut std::io::Cursor::new(&mut buf), fmt)
                .expect("encode format");
            let handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
                uri: ResourceUri::parse(&format!("file:///D:/fast_prev.{ext}")).unwrap(),
                bytes: Arc::new(buf),
            });
            let pyramid = TilePyramid::for_document(handle, 1, Some(fmt), false);
            assert!(
                pyramid.static_image,
                "static {ext} must enable fast preview path"
            );
            let fast = resize_fast_preview(&dyn_rgb, 32, &CancelToken::new()).unwrap();
            let reference = resize_max_edge(&dyn_rgb, 32);
            assert_eq!(
                (fast.width(), fast.height()),
                (reference.width(), reference.height())
            );
            assert_eq!(fast.to_rgb8().as_raw(), reference.to_rgb8().as_raw());
        }

        let anim_handle: Arc<dyn ResourceHandle> = Arc::new(MemHandle {
            uri: ResourceUri::parse("file:///D:/anim.webp").unwrap(),
            bytes: Arc::new(Vec::new()),
        });
        let anim_pyramid = TilePyramid::for_document(anim_handle, 1, Some(ImageFormat::WebP), true);
        assert!(
            !anim_pyramid.static_image,
            "animated images must not claim static_image"
        );
    }

    #[test]
    fn heavy_decode_gate_prioritizes_foreground_over_prefetch_and_honors_cancel() {
        let pool = Arc::new(DecodedImagePool::new(MAX_DECODED_POOL_BYTES));
        let order = Arc::new(Mutex::new(Vec::<&'static str>::new()));

        let hold = pool
            .acquire_heavy_decode(DecodeGatePriority::Foreground, &CancelToken::new())
            .expect("initial hold");

        let cancelled_prefetch_token = CancelToken::new();
        let pool_cancel = Arc::clone(&pool);
        let tok_clone = cancelled_prefetch_token.clone();
        let cancel_handle = std::thread::spawn(move || {
            pool_cancel
                .acquire_heavy_decode(DecodeGatePriority::Prefetch, &tok_clone)
                .map(|_| ())
        });

        let pool_pf = Arc::clone(&pool);
        let order_pf = Arc::clone(&order);
        let pf_handle = std::thread::spawn(move || {
            let _permit = pool_pf
                .acquire_heavy_decode(DecodeGatePriority::Prefetch, &CancelToken::new())
                .expect("prefetch permit");
            order_pf.lock().unwrap().push("prefetch");
        });

        // Give prefetch waiters time to block on the gate before queuing foreground.
        std::thread::sleep(Duration::from_millis(25));

        let pool_fg = Arc::clone(&pool);
        let order_fg = Arc::clone(&order);
        let fg_handle = std::thread::spawn(move || {
            let _permit = pool_fg
                .acquire_heavy_decode(DecodeGatePriority::Foreground, &CancelToken::new())
                .expect("foreground permit");
            order_fg.lock().unwrap().push("foreground");
        });

        // Wait until foreground waiter is registered, then cancel the cancelled prefetch waiter
        // while the gate is still held.
        let deadline = Instant::now() + Duration::from_secs(2);
        while pool
            .heavy_decode_gate
            .state
            .lock()
            .unwrap()
            .waiting_foreground
            == 0
        {
            assert!(Instant::now() < deadline, "foreground waiter did not queue");
            std::thread::sleep(Duration::from_millis(2));
        }

        cancelled_prefetch_token.cancel();
        let cancel_res = cancel_handle.join().unwrap();
        assert!(
            cancel_res.is_err(),
            "cancelled prefetch waiter must exit immediately without acquiring the gate"
        );

        // Release initial hold -> foreground must beat waiting prefetch.
        drop(hold);
        fg_handle.join().unwrap();
        pf_handle.join().unwrap();
        assert_eq!(*order.lock().unwrap(), vec!["foreground", "prefetch"]);
    }

    #[test]
    fn cache_stamp_distinguishes_same_size_same_mtime_object_identity() {
        use omniview_core::{
            ObjectIdentity, ObservationScope, ResourceAvailability, ResourceObservation,
            ResourceStatusCapabilities, ResourceUri,
        };
        use std::path::Path;

        struct StampHandle {
            uri: ResourceUri,
            key: Vec<u8>,
        }

        impl ResourceHandle for StampHandle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(4096)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Err(AppError::internal("unused"))
            }
            fn open_seekable_reader(
                &self,
            ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
                Err(AppError::internal("unused"))
            }
            fn observe_status(
                &self,
                _cancel: &CancelToken,
            ) -> Result<ResourceObservation, AppError> {
                Ok(ResourceObservation {
                    scope: ObservationScope::OpenedObject,
                    availability: ResourceAvailability::Available,
                    read_access: ResourceAvailability::Unknown,
                    size_bytes: Some(4096),
                    modified_unix_nanos: Some(1_000_000),
                    created_unix_nanos: Some(900_000),
                    object_identity: Some(ObjectIdentity {
                        scope: "win32_file_id".into(),
                        key: self.key.clone(),
                    }),
                    source_revision: None,
                    capabilities: ResourceStatusCapabilities {
                        live_stat: true,
                        object_identity: true,
                        ..Default::default()
                    },
                })
            }
        }

        let uri = ResourceUri::parse("file:///virtual/photo.png").unwrap();
        let a = StampHandle {
            uri: uri.clone(),
            key: vec![1, 2, 3, 4],
        };
        let b = StampHandle {
            uri,
            key: vec![5, 6, 7, 8],
        };
        assert_ne!(build_cache_stamp(&a), build_cache_stamp(&b));
        assert_eq!(build_cache_stamp(&a), build_cache_stamp(&a));

        // Weak evidence (no identity/revision) never produces a reusable
        // shared-cache key, even for the same handle.
        struct WeakHandle(ResourceUri);
        impl ResourceHandle for WeakHandle {
            fn uri(&self) -> &ResourceUri {
                &self.0
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(4096)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Err(AppError::internal("unused"))
            }
            fn open_seekable_reader(
                &self,
            ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
                Err(AppError::internal("unused"))
            }
        }
        let weak = WeakHandle(ResourceUri::parse("file:///virtual/weak.png").unwrap());
        assert_ne!(build_cache_stamp(&weak), build_cache_stamp(&weak));
    }
}
