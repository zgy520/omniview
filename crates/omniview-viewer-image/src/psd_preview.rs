//! IMG-08: PSD/PSB merged-composite preview.
//!
//! Photoshop files carry a flattened composite image after the header,
//! color-mode data, image resources, and layer/mask sections when
//! "Maximize Compatibility" was on at save time. This module reads only
//! that composite — never layer synthesis — with strictly bounded
//! section skipping and row decoding:
//!
//! - compression: raw (0) and RLE PackBits (1); ZIP (2/3) degrades with
//!   an explicit error (zero new dependencies);
//! - color modes: grayscale, indexed (palette from color-mode data),
//!   RGB, CMYK (stored inverted), Lab; bitmap/duotone/multichannel
//!   degrade explicitly instead of misrendering;
//! - depth: 8 and 16 (Photoshop 16-bit samples span 0..=32768);
//!   1/32-bit degrade explicitly;
//! - oversized canvases are box-averaged down to a bounded preview
//!   instead of materializing the full RGBA raster.
//!
//! All lengths/offsets from the file are treated as forged until
//! validated against the file length and the budgets below.

use image::RgbaImage;
use omniview_core::{AppError, CancelToken};
use std::io::{BufReader, Read, Seek, SeekFrom};

/// Output preview bounds. Full resolution is kept while the canvas is
/// modest; beyond that the composite is box-averaged down so peak
/// memory stays bounded regardless of the declared canvas size.
const MAX_FULL_EDGE: u32 = 8192;
const MAX_FULL_PIXELS: u64 = 40_000_000;
const MAX_PREVIEW_EDGE: u32 = 4096;
const MAX_PREVIEW_PIXELS: u64 = 16_777_216;
/// Declared canvas edge cap (PSB allows 300_000; PSD 30_000).
const MAX_CANVAS_EDGE: u32 = 300_000;
/// RLE row-count table entries (channels * height) we will materialize.
const MAX_RLE_ENTRIES: u64 = 8_000_000;
/// ICC profile extracted from image resources (resource 0x040F).
const MAX_ICC_BYTES: u64 = 4 * 1024 * 1024;
const MAX_RESOURCE_BLOCKS: usize = 4096;

pub fn is_psd_extension(ext: &str) -> bool {
    matches!(ext, "psd" | "psb")
}

#[derive(Debug, Clone)]
pub struct PsdComposite {
    /// Decoded RGBA preview (box-averaged down when the canvas is huge).
    pub image: RgbaImage,
    pub original_width: u32,
    pub original_height: u32,
    pub color_space: &'static str,
    pub bit_depth: u8,
    pub has_alpha: bool,
    pub icc_profile: Option<Vec<u8>>,
    pub is_psb: bool,
}

fn corrupted(detail: impl Into<String>) -> AppError {
    AppError::corrupted_document(detail)
}

struct Reader<'a, R: Read + Seek> {
    inner: &'a mut R,
    file_len: u64,
}

impl<R: Read + Seek> Reader<'_, R> {
    fn pos(&mut self) -> Result<u64, AppError> {
        self.inner
            .stream_position()
            .map_err(|e| corrupted(format!("PSD seek failed: {e}")))
    }
    fn read_exact(&mut self, buf: &mut [u8]) -> Result<(), AppError> {
        self.inner
            .read_exact(buf)
            .map_err(|_| corrupted("PSD file is truncated"))
    }
    fn u16(&mut self) -> Result<u16, AppError> {
        let mut b = [0u8; 2];
        self.read_exact(&mut b)?;
        Ok(u16::from_be_bytes(b))
    }
    fn u32(&mut self) -> Result<u32, AppError> {
        let mut b = [0u8; 4];
        self.read_exact(&mut b)?;
        Ok(u32::from_be_bytes(b))
    }
    fn u64(&mut self) -> Result<u64, AppError> {
        let mut b = [0u8; 8];
        self.read_exact(&mut b)?;
        Ok(u64::from_be_bytes(b))
    }
    fn seek_to(&mut self, offset: u64) -> Result<(), AppError> {
        if offset > self.file_len {
            return Err(corrupted("PSD section offset exceeds file size"));
        }
        self.inner
            .seek(SeekFrom::Start(offset))
            .map_err(|e| corrupted(format!("PSD seek failed: {e}")))?;
        Ok(())
    }
    /// Validate `len` bytes remain and return the section end offset.
    fn section_end(&mut self, len: u64, what: &str) -> Result<u64, AppError> {
        let start = self.pos()?;
        let end = start
            .checked_add(len)
            .filter(|end| *end <= self.file_len)
            .ok_or_else(|| {
                corrupted(format!(
                    "PSD {what} section length exceeds file size; the file may have no saved composite (enable Maximize Compatibility in Photoshop)"
                ))
            })?;
        Ok(end)
    }
}

fn color_mode_name(mode: u16) -> &'static str {
    match mode {
        0 => "Bitmap",
        1 => "Grayscale",
        2 => "Indexed",
        3 => "RGB",
        4 => "CMYK",
        7 => "Multichannel",
        8 => "Duotone",
        9 => "Lab",
        _ => "Unknown",
    }
}

/// Extract the ICC profile (resource 0x040F) from the image-resources
/// section. Best-effort: malformed blocks stop the scan, never fail the
/// composite decode.
fn scan_icc<R: Read + Seek>(reader: &mut Reader<'_, R>, section_end: u64) -> Option<Vec<u8>> {
    let mut blocks = 0usize;
    while blocks < MAX_RESOURCE_BLOCKS {
        blocks += 1;
        let start = reader.pos().ok()?;
        if start + 12 > section_end {
            return None;
        }
        let mut sig = [0u8; 4];
        reader.read_exact(&mut sig).ok()?;
        if &sig != b"8BIM" && &sig != b"PSIR" && &sig != b"PHUT" && &sig != b"AgHg" {
            return None;
        }
        let id = reader.u16().ok()?;
        // Pascal-string name, padded to even (a zero-length name is one
        // zero byte, already even).
        let mut name_len = [0u8; 1];
        reader.read_exact(&mut name_len).ok()?;
        let name_total = usize::from(name_len[0]) + 1;
        let name_padded = name_total + (name_total % 2);
        let after_name = reader.pos().ok()? + (name_padded - 1) as u64;
        if after_name + 4 > section_end {
            return None;
        }
        reader.seek_to(after_name).ok()?;
        let size = u64::from(reader.u32().ok()?);
        let data_start = reader.pos().ok()?;
        let data_end = data_start.checked_add(size)?;
        if data_end > section_end {
            return None;
        }
        if id == 0x040F && size > 0 && size <= MAX_ICC_BYTES {
            let mut icc = vec![0u8; size as usize];
            reader.read_exact(&mut icc).ok()?;
            return Some(icc);
        }
        let next = data_end + (size % 2);
        if next > section_end {
            return None;
        }
        reader.seek_to(next).ok()?;
    }
    None
}

fn packbits_decode(input: &[u8], out: &mut [u8]) -> Result<(), AppError> {
    let mut i = 0usize;
    let mut o = 0usize;
    while i < input.len() {
        let header = input[i] as i8;
        i += 1;
        match header {
            -128 => {}
            -127..=-1 => {
                let count = (1 - i32::from(header)) as usize;
                let byte = *input
                    .get(i)
                    .ok_or_else(|| corrupted("PSD RLE row is truncated"))?;
                i += 1;
                if o + count > out.len() {
                    return Err(corrupted("PSD RLE row overflows the declared width"));
                }
                out[o..o + count].fill(byte);
                o += count;
            }
            _ => {
                let count = header as usize + 1;
                if i + count > input.len() || o + count > out.len() {
                    return Err(corrupted("PSD RLE row overflows the declared width"));
                }
                out[o..o + count].copy_from_slice(&input[i..i + count]);
                i += count;
                o += count;
            }
        }
    }
    if o != out.len() {
        return Err(corrupted("PSD RLE row does not fill the declared width"));
    }
    Ok(())
}

struct CompositeLayout {
    width: u32,
    height: u32,
    channels: u16,
    depth: u16,
    mode: u16,
    base_channels: usize,
    has_alpha: bool,
    palette: Option<Vec<[u8; 3]>>,
    icc_profile: Option<Vec<u8>>,
    compression: u16,
    data_start: u64,
    is_psb: bool,
}

fn parse_layout<R: Read + Seek>(reader: &mut Reader<'_, R>) -> Result<CompositeLayout, AppError> {
    let mut header = [0u8; 26];
    reader
        .inner
        .read_exact(&mut header)
        .map_err(|_| corrupted("PSD file is truncated"))?;
    if &header[0..4] != b"8BPS" {
        return Err(corrupted("not a PSD file (bad signature)"));
    }
    let version = u16::from_be_bytes([header[4], header[5]]);
    if version != 1 && version != 2 {
        return Err(corrupted(format!("unsupported PSD version {version}")));
    }
    let is_psb = version == 2;
    let channels = u16::from_be_bytes([header[12], header[13]]);
    let height = u32::from_be_bytes([header[14], header[15], header[16], header[17]]);
    let width = u32::from_be_bytes([header[18], header[19], header[20], header[21]]);
    let depth = u16::from_be_bytes([header[22], header[23]]);
    let mode = u16::from_be_bytes([header[24], header[25]]);
    if channels == 0 || channels > 56 {
        return Err(corrupted(format!(
            "PSD declares an implausible channel count ({channels})"
        )));
    }
    if width == 0 || height == 0 || width > MAX_CANVAS_EDGE || height > MAX_CANVAS_EDGE {
        return Err(corrupted(format!(
            "PSD declares an unsupported canvas size ({width}x{height})"
        )));
    }
    let base_channels = match mode {
        1 | 2 => 1,
        3 | 9 => 3,
        4 => 4,
        _ => {
            return Err(corrupted(format!(
                "PSD {} color mode is not supported for composite preview",
                color_mode_name(mode)
            )))
        }
    };
    if depth != 8 && depth != 16 {
        return Err(corrupted(format!(
            "PSD {depth}-bit depth is not supported for composite preview"
        )));
    }
    if usize::from(channels) < base_channels {
        return Err(corrupted(
            "PSD channel count is below its color mode requirement",
        ));
    }
    let has_alpha = usize::from(channels) == base_channels + 1;

    // Color mode data (indexed palette lives here).
    let cm_len = u64::from(reader.u32()?);
    let cm_end = reader.section_end(cm_len, "color mode data")?;
    let palette = if mode == 2 {
        if cm_len < 768 {
            return Err(corrupted("indexed PSD is missing its color palette"));
        }
        let mut raw = vec![0u8; 768];
        reader.read_exact(&mut raw)?;
        // Adobe PSD stores indexed palettes non-interleaved: 256 R, 256 G, 256 B.
        Some(
            (0..256)
                .map(|i| [raw[i], raw[256 + i], raw[512 + i]])
                .collect(),
        )
    } else {
        None
    };
    reader.seek_to(cm_end)?;

    // Image resources (ICC profile).
    let res_len = u64::from(reader.u32()?);
    let res_end = reader.section_end(res_len, "image resources")?;
    let icc_profile = scan_icc(reader, res_end);
    reader.seek_to(res_end)?;

    // Layer and mask information (8-byte length in PSB).
    let layer_len = if is_psb {
        reader.u64()?
    } else {
        u64::from(reader.u32()?)
    };
    let layer_end = reader.section_end(layer_len, "layer and mask")?;
    reader.seek_to(layer_end)?;

    // Merged composite image data.
    if reader.pos()? + 2 > reader.file_len {
        return Err(corrupted(
            "PSD has no saved composite image; re-save with Maximize Compatibility enabled in Photoshop",
        ));
    }
    let compression = reader.u16()?;
    match compression {
        0 | 1 => {}
        2 | 3 => {
            return Err(corrupted(
                "PSD composite uses ZIP compression, which is not supported; re-save with RLE compression",
            ))
        }
        other => {
            return Err(corrupted(format!(
                "PSD declares unknown composite compression ({other})"
            )))
        }
    }
    let data_start = reader.pos()?;
    Ok(CompositeLayout {
        width,
        height,
        channels,
        depth,
        mode,
        base_channels,
        has_alpha,
        palette,
        icc_profile,
        compression,
        data_start,
        is_psb,
    })
}

/// Downscale step: 1 keeps full resolution for modest canvases.
fn preview_step(width: u32, height: u32) -> u32 {
    let pixels = u64::from(width) * u64::from(height);
    if width.max(height) <= MAX_FULL_EDGE && pixels <= MAX_FULL_PIXELS {
        return 1;
    }
    let mut step = (width.max(height)).div_ceil(MAX_PREVIEW_EDGE).max(1);
    while u64::from(width.div_ceil(step)) * u64::from(height.div_ceil(step)) > MAX_PREVIEW_PIXELS {
        step += 1;
    }
    step
}

fn sample_to_u8(bytes: &[u8], depth: u16) -> u8 {
    if depth == 8 {
        bytes[0]
    } else {
        // On-disk PSD/PSB 16-bit samples are unsigned big-endian 0..=65535.
        let v = u32::from(u16::from_be_bytes([bytes[0], bytes[1]]));
        ((v * 255 + 32768) / 65535) as u8
    }
}

fn lab_to_rgb(l: u8, a: u8, b: u8) -> [u8; 3] {
    let l = f64::from(l) * 100.0 / 255.0;
    let a = f64::from(a) - 128.0;
    let b = f64::from(b) - 128.0;
    let fy = (l + 16.0) / 116.0;
    let fx = fy + a / 500.0;
    let fz = fy - b / 200.0;
    let inv = |t: f64| {
        if t > 6.0 / 29.0 {
            t * t * t
        } else {
            3.0 * (6.0 / 29.0) * (6.0 / 29.0) * (t - 4.0 / 29.0)
        }
    };
    // Photoshop Lab is D50-referenced; XYZ(D50) -> linear sRGB matrix.
    let x = inv(fx) * 0.9642;
    let y = if l > 7.9996 { fy * fy * fy } else { l / 903.3 };
    let z = inv(fz) * 0.8249;
    let linear = [
        3.133_856_1 * x - 1.616_866_7 * y - 0.490_614_6 * z,
        -0.978_768_4 * x + 1.916_141_5 * y + 0.033_454_0 * z,
        0.071_945_3 * x - 0.228_991_4 * y + 1.405_242_7 * z,
    ];
    linear.map(|c| {
        let c = c.clamp(0.0, 1.0);
        let srgb = if c <= 0.003_130_8 {
            12.92 * c
        } else {
            1.055 * c.powf(1.0 / 2.4) - 0.055
        };
        (srgb * 255.0).round() as u8
    })
}

pub fn decode_psd_composite<R: Read + Seek>(inner: &mut R) -> Result<PsdComposite, AppError> {
    decode_psd_composite_cancellable(inner, None)
}

pub fn decode_psd_composite_cancellable<R: Read + Seek>(
    inner: &mut R,
    cancel: Option<&CancelToken>,
) -> Result<PsdComposite, AppError> {
    let mut buffered = BufReader::with_capacity(64 * 1024, inner);
    let file_len = buffered
        .seek(SeekFrom::End(0))
        .map_err(|e| corrupted(format!("PSD seek failed: {e}")))?;
    buffered
        .seek(SeekFrom::Start(0))
        .map_err(|e| corrupted(format!("PSD seek failed: {e}")))?;
    let mut reader = Reader {
        inner: &mut buffered,
        file_len,
    };
    let layout = parse_layout(&mut reader)?;

    let (width, height) = (layout.width, layout.height);
    let bytes_per_sample = usize::from(layout.depth / 8);
    let row_bytes = width as usize * bytes_per_sample;
    let used_channels = layout.base_channels + usize::from(layout.has_alpha);
    let step = preview_step(width, height);
    let out_w = width.div_ceil(step);
    let out_h = height.div_ceil(step);
    let out_pixels = out_w as usize * out_h as usize;

    // Row source: offsets of every used channel row, validated up front
    // so forged counts fail before any large allocation.
    let mut row_offsets: Vec<Vec<u64>> = Vec::with_capacity(used_channels);
    let mut row_counts: Vec<Vec<u32>> = Vec::with_capacity(used_channels);
    if layout.compression == 0 {
        let plane_bytes = (row_bytes as u64)
            .checked_mul(u64::from(height))
            .ok_or_else(|| corrupted("PSD composite size overflow"))?;
        for channel in 0..used_channels {
            let base = layout
                .data_start
                .checked_add(plane_bytes * channel as u64)
                .filter(|end| *end <= file_len)
                .ok_or_else(|| {
                    corrupted(
                        "PSD composite data is truncated; the file may have no saved composite (enable Maximize Compatibility in Photoshop)",
                    )
                })?;
            // Only the last used channel needs its full plane present;
            // earlier planes are covered by the next channel's base.
            if channel + 1 == used_channels && base + plane_bytes > file_len {
                return Err(corrupted(
                    "PSD composite data is truncated; the file may have no saved composite (enable Maximize Compatibility in Photoshop)",
                ));
            }
            row_offsets.push(
                (0..height)
                    .map(|y| base + u64::from(y) * row_bytes as u64)
                    .collect(),
            );
            row_counts.push(vec![row_bytes as u32; height as usize]);
        }
    } else {
        let entries = u64::from(layout.channels) * u64::from(height);
        if entries > MAX_RLE_ENTRIES {
            return Err(corrupted("PSD RLE row table exceeds the supported budget"));
        }
        let entry_bytes = if layout.is_psb { 4 } else { 2 };
        let table_bytes = entries * entry_bytes;
        let mut offset = layout
            .data_start
            .checked_add(table_bytes)
            .filter(|end| *end <= file_len)
            .ok_or_else(|| corrupted("PSD RLE row table is truncated"))?;
        reader.seek_to(layout.data_start)?;
        let max_row_count = (row_bytes as u64) * 2 + 1024;
        for channel in 0..usize::from(layout.channels) {
            let mut offsets = Vec::new();
            let mut counts = Vec::new();
            for _ in 0..height {
                let count = if layout.is_psb {
                    u64::from(reader.u32()?)
                } else {
                    u64::from(reader.u16()?)
                };
                if count > max_row_count || offset + count > file_len {
                    return Err(corrupted(
                        "PSD RLE row length exceeds the file; the composite is truncated or forged",
                    ));
                }
                if channel < used_channels {
                    offsets.push(offset);
                    counts.push(count as u32);
                }
                offset += count;
            }
            if channel < used_channels {
                row_offsets.push(offsets);
                row_counts.push(counts);
            }
        }
    }

    let mut rgba = vec![0u8; out_pixels * 4];
    for px in rgba.as_chunks_mut::<4>().0 {
        px[3] = 255;
    }
    // CMYK/Lab need every component before conversion; other modes
    // write straight into RGBA channel by channel.
    let needs_planes = matches!(layout.mode, 4 | 9);
    let mut planes: Vec<Vec<u8>> = if needs_planes {
        vec![vec![0u8; out_pixels]; layout.base_channels]
    } else {
        Vec::new()
    };

    let mut row_buf = vec![0u8; row_bytes];
    let mut encoded_buf: Vec<u8> = Vec::new();
    let mut sums: Vec<u32> = if step > 1 && layout.mode != 2 {
        vec![0; out_pixels]
    } else {
        Vec::new()
    };
    let mut indexed_sums: Vec<[u32; 3]> = if step > 1 && layout.mode == 2 {
        vec![[0; 3]; out_pixels]
    } else {
        Vec::new()
    };

    for channel in 0..used_channels {
        if cancel.is_some_and(|c| c.is_cancelled()) {
            return Err(AppError::internal("PSD decode cancelled"));
        }
        if step > 1 {
            if layout.mode == 2 && channel == 0 {
                indexed_sums.iter_mut().for_each(|s| *s = [0; 3]);
            } else {
                sums.iter_mut().for_each(|s| *s = 0);
            }
        }
        for y in 0..height {
            if (y & 63) == 0 && cancel.is_some_and(|c| c.is_cancelled()) {
                return Err(AppError::internal("PSD decode cancelled"));
            }
            reader.seek_to(row_offsets[channel][y as usize])?;
            if layout.compression == 0 {
                reader.read_exact(&mut row_buf)?;
            } else {
                let count = row_counts[channel][y as usize] as usize;
                encoded_buf.clear();
                encoded_buf.resize(count, 0);
                reader.read_exact(&mut encoded_buf)?;
                packbits_decode(&encoded_buf, &mut row_buf)?;
            }
            if step == 1 {
                write_row_full(&layout, channel, y, &row_buf, &mut rgba, &mut planes);
            } else if layout.mode == 2 && channel == 0 {
                // Resolve indexed palette colors before box-averaging so indices
                // are never numerically averaged.
                let out_y = (y / step) as usize;
                let sums_row =
                    &mut indexed_sums[out_y * out_w as usize..(out_y + 1) * out_w as usize];
                for (x, sample) in row_buf.chunks_exact(bytes_per_sample).enumerate() {
                    let v = sample_to_u8(sample, layout.depth);
                    let [r, g, b] = layout
                        .palette
                        .as_ref()
                        .map(|p| p[usize::from(v)])
                        .unwrap_or([v, v, v]);
                    let slot = &mut sums_row[x / step as usize];
                    slot[0] += u32::from(r);
                    slot[1] += u32::from(g);
                    slot[2] += u32::from(b);
                }
            } else {
                let out_y = (y / step) as usize;
                let sums_row = &mut sums[out_y * out_w as usize..(out_y + 1) * out_w as usize];
                for (x, sample) in row_buf.chunks_exact(bytes_per_sample).enumerate() {
                    sums_row[x / step as usize] += u32::from(sample_to_u8(sample, layout.depth));
                }
            }
        }
        if step > 1 {
            if layout.mode == 2 && channel == 0 {
                for out_y in 0..out_h {
                    let block_h = step.min(height - out_y * step);
                    for out_x in 0..out_w {
                        let block_w = step.min(width - out_x * step);
                        let idx = out_y as usize * out_w as usize + out_x as usize;
                        let count = block_h * block_w;
                        let px = &mut rgba[idx * 4..idx * 4 + 4];
                        px[0] = ((indexed_sums[idx][0] + count / 2) / count) as u8;
                        px[1] = ((indexed_sums[idx][1] + count / 2) / count) as u8;
                        px[2] = ((indexed_sums[idx][2] + count / 2) / count) as u8;
                    }
                }
            } else {
                for out_y in 0..out_h {
                    let block_h = step.min(height - out_y * step);
                    for out_x in 0..out_w {
                        let block_w = step.min(width - out_x * step);
                        let idx = out_y as usize * out_w as usize + out_x as usize;
                        let count = block_h * block_w;
                        let v = ((sums[idx] + count / 2) / count) as u8;
                        write_sample(&layout, channel, v, idx, &mut rgba, &mut planes);
                    }
                }
            }
        }
    }

    if layout.mode == 4 {
        for (i, px) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            // Photoshop stores CMYK inverted (255 - ink), so multiplicative
            // CMYK->RGB is `(255 - c) * (255 - k) / 255` directly on stored values.
            let k = u16::from(planes[3][i]);
            px[0] = ((u16::from(planes[0][i]) * k + 127) / 255) as u8;
            px[1] = ((u16::from(planes[1][i]) * k + 127) / 255) as u8;
            px[2] = ((u16::from(planes[2][i]) * k + 127) / 255) as u8;
        }
    } else if layout.mode == 9 {
        for (i, px) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let [r, g, b] = lab_to_rgb(planes[0][i], planes[1][i], planes[2][i]);
            px[0] = r;
            px[1] = g;
            px[2] = b;
        }
    }

    let image = RgbaImage::from_raw(out_w, out_h, rgba)
        .ok_or_else(|| corrupted("PSD composite buffer size mismatch"))?;
    Ok(PsdComposite {
        image,
        original_width: width,
        original_height: height,
        color_space: color_mode_name(layout.mode),
        bit_depth: layout.depth as u8,
        has_alpha: layout.has_alpha,
        icc_profile: layout.icc_profile,
        is_psb: layout.is_psb,
    })
}

/// Full-resolution row write (step == 1), specialized per mode so the
/// common 8-bit RGB path is a straight planar-to-interleaved copy.
fn write_row_full(
    layout: &CompositeLayout,
    channel: usize,
    y: u32,
    row: &[u8],
    rgba: &mut [u8],
    planes: &mut [Vec<u8>],
) {
    let width = layout.width as usize;
    let row_start = y as usize * width;
    let values: std::borrow::Cow<'_, [u8]> = if layout.depth == 8 {
        std::borrow::Cow::Borrowed(row)
    } else {
        std::borrow::Cow::Owned(
            row.as_chunks::<2>()
                .0
                .iter()
                .map(|s| sample_to_u8(s, 16))
                .collect(),
        )
    };
    if channel >= layout.base_channels {
        for (px, v) in rgba[row_start * 4..(row_start + width) * 4]
            .as_chunks_mut::<4>()
            .0
            .iter_mut()
            .zip(values.iter().copied())
        {
            px[3] = v;
        }
        return;
    }
    match layout.mode {
        1 => {
            for (px, v) in rgba[row_start * 4..(row_start + width) * 4]
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(values.iter().copied())
            {
                px[0] = v;
                px[1] = v;
                px[2] = v;
            }
        }
        2 => {
            for (px, v) in rgba[row_start * 4..(row_start + width) * 4]
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(values.iter().copied())
            {
                let [r, g, b] = layout
                    .palette
                    .as_ref()
                    .map(|p| p[usize::from(v)])
                    .unwrap_or([v, v, v]);
                px[0] = r;
                px[1] = g;
                px[2] = b;
            }
        }
        3 => {
            for (px, v) in rgba[row_start * 4..(row_start + width) * 4]
                .as_chunks_mut::<4>()
                .0
                .iter_mut()
                .zip(values.iter().copied())
            {
                px[channel] = v;
            }
        }
        _ => {
            planes[channel][row_start..row_start + width].copy_from_slice(&values);
        }
    }
}

fn write_sample(
    layout: &CompositeLayout,
    channel: usize,
    v: u8,
    idx: usize,
    rgba: &mut [u8],
    planes: &mut [Vec<u8>],
) {
    if channel >= layout.base_channels {
        rgba[idx * 4 + 3] = v;
        return;
    }
    match layout.mode {
        1 => {
            rgba[idx * 4] = v;
            rgba[idx * 4 + 1] = v;
            rgba[idx * 4 + 2] = v;
        }
        2 => {
            let [r, g, b] = layout
                .palette
                .as_ref()
                .map(|p| p[usize::from(v)])
                .unwrap_or([v, v, v]);
            rgba[idx * 4] = r;
            rgba[idx * 4 + 1] = g;
            rgba[idx * 4 + 2] = b;
        }
        3 => {
            rgba[idx * 4 + channel] = v;
        }
        _ => {
            planes[channel][idx] = v;
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Cursor;

    /// Deterministic synthetic PSD builder: planar sample bytes per
    /// channel (already depth-encoded), zero-length sections unless a
    /// palette is supplied.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn build_psd(
        width: u32,
        height: u32,
        depth: u16,
        mode: u16,
        compression: u16,
        planes: &[Vec<u8>],
        palette: Option<&[u8]>,
        psb: bool,
    ) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(b"8BPS");
        out.extend_from_slice(&(if psb { 2u16 } else { 1 }).to_be_bytes());
        out.extend_from_slice(&[0u8; 6]);
        out.extend_from_slice(&(planes.len() as u16).to_be_bytes());
        out.extend_from_slice(&height.to_be_bytes());
        out.extend_from_slice(&width.to_be_bytes());
        out.extend_from_slice(&depth.to_be_bytes());
        out.extend_from_slice(&mode.to_be_bytes());
        // Color mode data.
        match palette {
            Some(p) => {
                out.extend_from_slice(&(p.len() as u32).to_be_bytes());
                out.extend_from_slice(p);
            }
            None => out.extend_from_slice(&0u32.to_be_bytes()),
        }
        // Image resources + layer/mask sections: empty.
        out.extend_from_slice(&0u32.to_be_bytes());
        if psb {
            out.extend_from_slice(&0u64.to_be_bytes());
        } else {
            out.extend_from_slice(&0u32.to_be_bytes());
        }
        out.extend_from_slice(&compression.to_be_bytes());
        let row_bytes = width as usize * usize::from(depth / 8);
        if compression == 0 {
            for plane in planes {
                out.extend_from_slice(plane);
            }
        } else {
            // RLE: literal PackBits runs of <=128 bytes per row.
            let mut encoded_rows: Vec<Vec<u8>> = Vec::new();
            for plane in planes {
                for row in plane.chunks_exact(row_bytes) {
                    let mut enc = Vec::new();
                    for chunk in row.chunks(128) {
                        enc.push((chunk.len() - 1) as u8);
                        enc.extend_from_slice(chunk);
                    }
                    encoded_rows.push(enc);
                }
            }
            for enc in &encoded_rows {
                if psb {
                    out.extend_from_slice(&(enc.len() as u32).to_be_bytes());
                } else {
                    out.extend_from_slice(&(enc.len() as u16).to_be_bytes());
                }
            }
            for enc in &encoded_rows {
                out.extend_from_slice(enc);
            }
        }
        out
    }

    fn decode(bytes: &[u8]) -> Result<PsdComposite, AppError> {
        decode_psd_composite(&mut Cursor::new(bytes.to_vec()))
    }

    #[test]
    fn rgb_rle_with_alpha_decodes_planar_channels() {
        // 2x1 RGB+alpha: red, green pixels at 50% / full alpha.
        let planes = vec![vec![255, 0], vec![0, 255], vec![0, 0], vec![128, 255]];
        let bytes = build_psd(2, 1, 8, 3, 1, &planes, None, false);
        let out = decode(&bytes).expect("rgb rle");
        assert!(out.has_alpha);
        assert_eq!(out.image.get_pixel(0, 0).0, [255, 0, 0, 128]);
        assert_eq!(out.image.get_pixel(1, 0).0, [0, 255, 0, 255]);
    }

    #[test]
    fn cmyk_raw_is_inverted_and_converted() {
        // Stored 0 = full ink: C full, others none -> cyan.
        let planes = vec![vec![0], vec![255], vec![255], vec![255]];
        let bytes = build_psd(1, 1, 8, 4, 0, &planes, None, false);
        let out = decode(&bytes).expect("cmyk");
        assert_eq!(out.image.get_pixel(0, 0).0, [0, 255, 255, 255]);

        // Multiplicative: 50% C (128) + 50% K (128) -> ~64 red, ~128 green/blue.
        let planes = vec![vec![128], vec![255], vec![255], vec![128]];
        let bytes = build_psd(1, 1, 8, 4, 0, &planes, None, false);
        let out = decode(&bytes).expect("cmyk midtone");
        let px = out.image.get_pixel(0, 0).0;
        assert!((63..=65).contains(&px[0]), "{px:?}");
        assert_eq!(px[1], 128);
        assert_eq!(px[2], 128);
    }

    #[test]
    fn lab_white_and_indexed_palette() {
        let planes = vec![vec![255], vec![128], vec![128]];
        let bytes = build_psd(1, 1, 8, 9, 0, &planes, None, false);
        let out = decode(&bytes).expect("lab");
        let px = out.image.get_pixel(0, 0).0;
        assert!(px[0] > 250 && px[1] > 250 && px[2] > 250, "{px:?}");

        // Non-interleaved palette: 256 R, 256 G, 256 B.
        let mut palette = vec![0u8; 768];
        palette[1] = 10;
        palette[256 + 1] = 20;
        palette[512 + 1] = 30;
        let bytes = build_psd(1, 1, 8, 2, 0, &[vec![1]], Some(&palette), false);
        let out = decode(&bytes).expect("indexed");
        assert_eq!(out.image.get_pixel(0, 0).0, [10, 20, 30, 255]);

        // Downscaled indexed PSD averages resolved RGB, never raw indices.
        palette[0] = 200;
        palette[256] = 0;
        palette[512] = 0;
        palette[10] = 0;
        palette[256 + 10] = 100;
        palette[512 + 10] = 200;
        let mut plane = vec![0u8; 9000];
        for (i, slot) in plane.iter_mut().enumerate() {
            if i % 3 == 0 {
                *slot = 10;
            }
        }
        let bytes = build_psd(9000, 1, 8, 2, 1, &[plane], Some(&palette), false);
        let out = decode(&bytes).expect("indexed downscale");
        let px = out.image.get_pixel(0, 0).0;
        // Average of (0,100,200), (200,0,0), (200,0,0) = (133, 33, 67).
        assert_eq!(px, [133, 33, 67, 255]);
    }

    #[test]
    fn gray_16bit_scales_from_65535_range() {
        // On-disk PSD 16-bit samples are unsigned 0..=65535.
        let plane = vec![0xFF, 0xFF, 0x80, 0x00, 0x00, 0x00];
        let bytes = build_psd(3, 1, 16, 1, 0, &[plane], None, false);
        let out = decode(&bytes).expect("gray16");
        assert_eq!(out.image.get_pixel(0, 0).0[0], 255);
        assert!((127..=128).contains(&out.image.get_pixel(1, 0).0[0]));
        assert_eq!(out.image.get_pixel(2, 0).0[0], 0);
    }

    #[test]
    fn psb_rle_uses_u32_row_counts() {
        let planes = vec![vec![9, 9], vec![8, 8], vec![7, 7]];
        let bytes = build_psd(2, 1, 8, 3, 1, &planes, None, true);
        let out = decode(&bytes).expect("psb");
        assert!(out.is_psb);
        assert_eq!(out.image.get_pixel(0, 0).0, [9, 8, 7, 255]);
    }

    #[test]
    fn cancelled_psd_decode_errors() {
        let planes = vec![vec![1, 2], vec![3, 4], vec![5, 6]];
        let bytes = build_psd(2, 1, 8, 3, 0, &planes, None, false);
        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(decode_psd_composite_cancellable(&mut Cursor::new(bytes), Some(&cancel)).is_err());
    }

    #[test]
    fn zip_and_unsupported_modes_degrade_explicitly() {
        let planes = vec![vec![0], vec![0], vec![0]];
        let bytes = build_psd(1, 1, 8, 3, 2, &planes, None, false);
        let err = decode(&bytes).expect_err("zip unsupported");
        assert!(format!("{err:?}").contains("ZIP"), "{err:?}");

        let bytes = build_psd(1, 1, 8, 8, 0, &[vec![0]], None, false);
        let err = decode(&bytes).expect_err("duotone unsupported");
        assert!(format!("{err:?}").contains("Duotone"), "{err:?}");
    }

    #[test]
    fn missing_composite_and_forged_sections_are_rejected() {
        // Header + empty sections, then EOF: no composite data.
        let mut bytes = build_psd(1, 1, 8, 3, 0, &[vec![0], vec![0], vec![0]], None, false);
        bytes.truncate(26 + 4 + 4 + 4);
        let err = decode(&bytes).expect_err("no composite");
        assert!(
            format!("{err:?}").contains("Maximize Compatibility"),
            "{err:?}"
        );

        // Forged color-mode length beyond EOF.
        let mut bytes = build_psd(1, 1, 8, 3, 0, &[vec![0], vec![0], vec![0]], None, false);
        bytes[26..30].copy_from_slice(&u32::MAX.to_be_bytes());
        assert!(decode(&bytes).is_err());

        // Forged RLE row count.
        let mut bytes = build_psd(
            2,
            1,
            8,
            3,
            1,
            &[vec![0, 0], vec![0, 0], vec![0, 0]],
            None,
            false,
        );
        let table_at = 26 + 4 + 4 + 4 + 2;
        bytes[table_at..table_at + 2].copy_from_slice(&u16::MAX.to_be_bytes());
        assert!(decode(&bytes).is_err());
    }

    #[test]
    fn huge_canvas_is_box_averaged_to_bounded_preview() {
        // 9000x2 gray: step 3 -> 3000x1, values average per block.
        let plane = vec![90u8; 9000 * 2];
        let bytes = build_psd(9000, 2, 8, 1, 1, &[plane], None, false);
        let out = decode(&bytes).expect("downscale");
        assert_eq!((out.original_width, out.original_height), (9000, 2));
        assert_eq!(out.image.dimensions(), (3000, 1));
        assert_eq!(out.image.get_pixel(0, 0).0[0], 90);
    }
}
