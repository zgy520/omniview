//! IMG-06: embedded-JPEG preview extraction for camera RAW files.
//!
//! Most TIFF-IFD based RAW containers (CR2, NEF, ARW, DNG, ORF, RW2, PEF,
//! SRW, ERF, KDC, IIQ, 3FR, FFF, MOS) embed one or more JPEG previews
//! reachable through classic TIFF directory tags: `JPEGInterchangeFormat`
//! (513/514), or a single JPEG-compressed strip/tile (Compression 6/7) in a
//! reduced-resolution IFD. Fujifilm RAF stores the JPEG offset/length in its
//! fixed header; Canon CR3 (ISO-BMFF) carries preview JPEGs in `PRVW`/`THMB`
//! boxes. This module extracts the largest such preview with strictly
//! bounded directory scanning; it never attempts sensor-data decoding.
//!
//! All offsets/counts from the file are treated as forged until validated
//! against the file length and the budgets below.

use std::collections::HashSet;
use std::io::{Read, Seek, SeekFrom};

/// Largest embedded preview we will materialize. Full-size camera previews
/// are a few MiB; this only rejects forged lengths.
pub const MAX_RAW_PREVIEW_BYTES: u64 = 32 * 1024 * 1024;
/// IFDs visited across the chain + SubIFD/EXIF recursion.
const MAX_RAW_IFDS: usize = 64;
/// Total directory entries read while scanning (same order as TIFF pages).
const MAX_RAW_DIRECTORY_ENTRIES: u64 = 256 * 1024;
/// Values read for one tag array (strip offsets etc.). A JPEG preview is a
/// single strip/tile; longer arrays are not preview candidates.
const MAX_TAG_VALUES: u32 = 64;
/// BMFF boxes visited while looking for CR3 preview boxes.
const MAX_BMFF_BOXES: usize = 256;

/// RAW extensions with an embedded-preview extractor, used for OS file
/// associations and Explorer quick preview (QA-06).
pub const SUPPORTED_RAW_EXTENSIONS: &[&str] = &[
    "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "dng", "orf", "rw2", "pef", "srw", "raf",
    "erf", "kdc", "dcs", "iiq", "3fr", "fff", "mos",
];

/// Extensions treated as camera RAW. TIFF-IFD family plus RAF/CR3/X3F/MRW;
/// X3F/MRW have no extractor yet and degrade with an explicit error.
pub const RAW_EXTENSIONS: &[&str] = &[
    "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "dng", "orf", "rw2", "pef", "srw", "raf",
    "erf", "kdc", "dcs", "iiq", "3fr", "fff", "mos", "x3f", "mrw",
];

pub fn is_raw_extension(ext: &str) -> bool {
    RAW_EXTENSIONS.contains(&ext)
}

#[derive(Debug, Clone)]
pub struct RawPreview {
    /// Complete embedded JPEG bytes (SOI..EOI).
    pub jpeg: Vec<u8>,
    /// Preview pixel dimensions from the JPEG SOF marker.
    pub width: u32,
    pub height: u32,
    /// Sensor/original dimensions when the container declares them
    /// (largest CFA/LinearRaw IFD), before orientation is applied.
    pub original_width: Option<u32>,
    pub original_height: Option<u32>,
    /// EXIF orientation 1..=8 declared by the container (default 1).
    pub orientation: u32,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Endian {
    Little,
    Big,
}

impl Endian {
    fn u16(self, b: [u8; 2]) -> u16 {
        match self {
            Self::Little => u16::from_le_bytes(b),
            Self::Big => u16::from_be_bytes(b),
        }
    }
    fn u32(self, b: [u8; 4]) -> u32 {
        match self {
            Self::Little => u32::from_le_bytes(b),
            Self::Big => u32::from_be_bytes(b),
        }
    }
}

fn type_size(field_type: u16) -> Option<u64> {
    Some(match field_type {
        1 | 2 | 6 | 7 => 1,
        3 | 8 => 2,
        4 | 9 | 11 => 4,
        5 | 10 | 12 => 8,
        _ => return None,
    })
}

#[derive(Default, Clone)]
struct IfdTags {
    width: Option<u32>,
    height: Option<u32>,
    compression: Option<u32>,
    photometric: Option<u32>,
    new_subfile_type: Option<u32>,
    orientation: Option<u32>,
    strip_offsets: Vec<u32>,
    strip_byte_counts: Vec<u32>,
    tile_offsets: Vec<u32>,
    tile_byte_counts: Vec<u32>,
    jpeg_offset: Option<u32>,
    jpeg_length: Option<u32>,
    rw2_jpg_from_raw: Option<u32>,
    sub_ifds: Vec<u32>,
    exif_ifd: Option<u32>,
}

struct Candidate {
    offset: u64,
    len: u64,
    /// Declared IFD dimensions, used only to rank candidates before the
    /// JPEG header is read.
    declared_area: u64,
}

struct Scanner {
    endian: Endian,
    file_len: u64,
    visited: HashSet<u32>,
    entries_budget: u64,
    candidates: Vec<Candidate>,
    original: Option<(u32, u32)>,
    largest_ifd: Option<(u32, u32)>,
    orientation: Option<u32>,
}

impl Scanner {
    fn read_at<R: Read + Seek>(&self, reader: &mut R, offset: u64, buf: &mut [u8]) -> Option<()> {
        if offset.checked_add(buf.len() as u64)? > self.file_len {
            return None;
        }
        reader.seek(SeekFrom::Start(offset)).ok()?;
        reader.read_exact(buf).ok()
    }

    /// Numeric tag values (SHORT/LONG, inline or via offset), bounded.
    fn tag_values<R: Read + Seek>(
        &self,
        reader: &mut R,
        field_type: u16,
        count: u32,
        value_field: [u8; 4],
    ) -> Vec<u32> {
        if count == 0 || count > MAX_TAG_VALUES {
            return Vec::new();
        }
        let Some(unit) = type_size(field_type) else {
            return Vec::new();
        };
        if unit > 4 {
            return Vec::new();
        }
        let total = unit * u64::from(count);
        let mut raw = vec![0u8; total as usize];
        if total <= 4 {
            raw.copy_from_slice(&value_field[..total as usize]);
        } else {
            let offset = u64::from(self.endian.u32(value_field));
            if self.read_at(reader, offset, &mut raw).is_none() {
                return Vec::new();
            }
        }
        let mut out = Vec::with_capacity(count as usize);
        for i in 0..count as usize {
            let v = match unit {
                1 => u32::from(raw[i]),
                2 => u32::from(self.endian.u16([raw[i * 2], raw[i * 2 + 1]])),
                4 => self
                    .endian
                    .u32([raw[i * 4], raw[i * 4 + 1], raw[i * 4 + 2], raw[i * 4 + 3]]),
                _ => return Vec::new(),
            };
            out.push(v);
        }
        out
    }

    fn scan_ifd<R: Read + Seek>(&mut self, reader: &mut R, offset: u32, depth: usize) {
        if offset < 8 || depth > 4 || self.visited.len() >= MAX_RAW_IFDS {
            return;
        }
        if !self.visited.insert(offset) {
            return;
        }
        let off = u64::from(offset);
        let mut count_buf = [0u8; 2];
        if self.read_at(reader, off, &mut count_buf).is_none() {
            return;
        }
        let entry_count = u64::from(self.endian.u16(count_buf));
        let entries_start = off + 2;
        let next_ptr = entries_start.saturating_add(entry_count.saturating_mul(12));
        if next_ptr
            .checked_add(4)
            .is_none_or(|end| end > self.file_len)
        {
            return;
        }
        let readable = entry_count.min(self.entries_budget);
        self.entries_budget -= readable;

        let mut tags = IfdTags::default();
        let mut batch = [0u8; 12 * 128];
        let mut done = 0u64;
        while done < readable {
            let n = (readable - done).min(128);
            let data = &mut batch[..n as usize * 12];
            if self
                .read_at(reader, entries_start + done * 12, data)
                .is_none()
            {
                return;
            }
            done += n;
            for e in data.as_chunks::<12>().0 {
                let tag = self.endian.u16([e[0], e[1]]);
                let field_type = self.endian.u16([e[2], e[3]]);
                let count = self.endian.u32([e[4], e[5], e[6], e[7]]);
                let value_field = [e[8], e[9], e[10], e[11]];
                let first = |s: &Self, r: &mut R| {
                    s.tag_values(r, field_type, count, value_field)
                        .into_iter()
                        .next()
                };
                match tag {
                    254 => tags.new_subfile_type = first(self, reader),
                    256 => tags.width = first(self, reader),
                    257 => tags.height = first(self, reader),
                    259 => tags.compression = first(self, reader),
                    262 => tags.photometric = first(self, reader),
                    273 => {
                        tags.strip_offsets = self.tag_values(reader, field_type, count, value_field)
                    }
                    274 => tags.orientation = first(self, reader),
                    279 => {
                        tags.strip_byte_counts =
                            self.tag_values(reader, field_type, count, value_field)
                    }
                    324 => {
                        tags.tile_offsets = self.tag_values(reader, field_type, count, value_field)
                    }
                    325 => {
                        tags.tile_byte_counts =
                            self.tag_values(reader, field_type, count, value_field)
                    }
                    330 => tags.sub_ifds = self.tag_values(reader, field_type, count, value_field),
                    34665 => tags.exif_ifd = first(self, reader),
                    513 => tags.jpeg_offset = first(self, reader),
                    514 => tags.jpeg_length = first(self, reader),
                    // Panasonic RW2 stores embedded JPEG offset in tag 0x002E (46).
                    0x002E => tags.rw2_jpg_from_raw = first(self, reader),
                    _ => {}
                }
            }
        }

        if self.orientation.is_none() {
            self.orientation = tags.orientation.filter(|v| (1..=8).contains(v));
        }
        if let (Some(w), Some(h)) = (tags.width, tags.height) {
            if w > 0 && h > 0 {
                let area = u64::from(w) * u64::from(h);
                let better = |cur: &Option<(u32, u32)>| {
                    cur.is_none_or(|(cw, ch)| area > u64::from(cw) * u64::from(ch))
                };
                // CFA (32803) / LinearRaw (34892) photometric marks the
                // sensor IFD: that is the original size, not a preview.
                if matches!(tags.photometric, Some(32803) | Some(34892)) && better(&self.original) {
                    self.original = Some((w, h));
                }
                if better(&self.largest_ifd) {
                    self.largest_ifd = Some((w, h));
                }
            }
        }

        let declared_area = match (tags.width, tags.height) {
            (Some(w), Some(h)) => u64::from(w) * u64::from(h),
            _ => 0,
        };
        let mut push = |offset: u32, len: u32| {
            let (offset, len) = (u64::from(offset), u64::from(len));
            if (64..=MAX_RAW_PREVIEW_BYTES).contains(&len)
                && offset
                    .checked_add(len)
                    .is_some_and(|end| end <= self.file_len)
            {
                self.candidates.push(Candidate {
                    offset,
                    len,
                    declared_area,
                });
            }
        };
        if let (Some(o), Some(l)) = (tags.jpeg_offset, tags.jpeg_length) {
            push(o, l);
        }
        // Single-strip / single-tile JPEG-compressed reduced-resolution
        // IFDs are how NEF/ARW/DNG carry their main preview.
        if matches!(tags.compression, Some(6) | Some(7)) {
            if tags.strip_offsets.len() == 1 && tags.strip_byte_counts.len() == 1 {
                push(tags.strip_offsets[0], tags.strip_byte_counts[0]);
            }
            if tags.tile_offsets.len() == 1 && tags.tile_byte_counts.len() == 1 {
                push(tags.tile_offsets[0], tags.tile_byte_counts[0]);
            }
        }
        if let Some(o) = tags.rw2_jpg_from_raw {
            let max_len = self
                .file_len
                .saturating_sub(u64::from(o))
                .min(MAX_RAW_PREVIEW_BYTES);
            if max_len >= 64 {
                self.candidates.push(Candidate {
                    offset: u64::from(o),
                    len: max_len,
                    declared_area,
                });
            }
        }

        for sub in tags.sub_ifds.clone() {
            self.scan_ifd(reader, sub, depth + 1);
        }
        if let Some(exif) = tags.exif_ifd {
            self.scan_ifd(reader, exif, depth + 1);
        }
        let mut next_buf = [0u8; 4];
        if self.read_at(reader, next_ptr, &mut next_buf).is_some() {
            let next = self.endian.u32(next_buf);
            if next != 0 {
                self.scan_ifd(reader, next, depth);
            }
        }
    }
}

/// JPEG pixel dimensions from the first SOF marker, without decoding.
pub fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if !bytes.starts_with(&[0xFF, 0xD8]) {
        return None;
    }
    let mut pos = 2usize;
    while pos + 4 <= bytes.len() {
        if bytes[pos] != 0xFF {
            return None;
        }
        // Skip ITU-T T.81 0xFF fill bytes before the marker code.
        while pos + 1 < bytes.len() && bytes[pos + 1] == 0xFF {
            pos += 1;
        }
        if pos + 2 > bytes.len() {
            return None;
        }
        let marker = bytes[pos + 1];
        // Standalone markers carry no length.
        if marker == 0xD8 || marker == 0x01 || (0xD0..=0xD9).contains(&marker) {
            pos += 2;
            continue;
        }
        if pos + 4 > bytes.len() {
            return None;
        }
        let seg_len = usize::from(u16::from_be_bytes([bytes[pos + 2], bytes[pos + 3]]));
        if seg_len < 2 || pos + 2 + seg_len > bytes.len() {
            return None;
        }
        // SOF0..SOF15 except DHT/JPG/DAC.
        if (0xC0..=0xCF).contains(&marker) && !matches!(marker, 0xC4 | 0xC8 | 0xCC) {
            if seg_len < 7 {
                return None;
            }
            let h = u32::from(u16::from_be_bytes([bytes[pos + 5], bytes[pos + 6]]));
            let w = u32::from(u16::from_be_bytes([bytes[pos + 7], bytes[pos + 8]]));
            return (w > 0 && h > 0).then_some((w, h));
        }
        if marker == 0xDA {
            return None; // SOS before SOF: malformed
        }
        pos += 2 + seg_len;
    }
    None
}

fn finish_candidate(jpeg: Vec<u8>) -> Option<(Vec<u8>, u32, u32)> {
    let (w, h) = jpeg_dimensions(&jpeg)?;
    // Trim any padding after the final EOI.
    let eoi = jpeg
        .windows(2)
        .rposition(|p| p == [0xFF, 0xD9])
        .map(|i| i + 2)?;
    let mut jpeg = jpeg;
    jpeg.truncate(eoi);
    Some((jpeg, w, h))
}

fn extract_tiff_preview<R: Read + Seek>(reader: &mut R, file_len: u64) -> Option<RawPreview> {
    let mut header = [0u8; 8];
    reader.seek(SeekFrom::Start(0)).ok()?;
    reader.read_exact(&mut header).ok()?;
    let endian = match &header[0..2] {
        b"II" => Endian::Little,
        b"MM" => Endian::Big,
        _ => return None,
    };
    let magic = endian.u16([header[2], header[3]]);
    // Classic TIFF (42), Olympus ORF (`0x4F52` / `0x5352`), Panasonic RW2 (`0x0055`).
    if !matches!(magic, 42 | 0x4F52 | 0x5352 | 0x0055) {
        return None;
    }
    let first_ifd = endian.u32([header[4], header[5], header[6], header[7]]);
    let mut scanner = Scanner {
        endian,
        file_len,
        visited: HashSet::new(),
        entries_budget: MAX_RAW_DIRECTORY_ENTRIES,
        candidates: Vec::new(),
        original: None,
        largest_ifd: None,
        orientation: None,
    };
    scanner.scan_ifd(reader, first_ifd, 0);

    // Rank by declared area, then byte length; verify each candidate's
    // JPEG header before materializing the winner. A forged candidate
    // pointing at sensor data fails the SOI/SOF check and is skipped.
    let mut candidates = std::mem::take(&mut scanner.candidates);
    candidates.sort_by_key(|c| (std::cmp::Reverse(c.declared_area), std::cmp::Reverse(c.len)));
    for cand in candidates {
        // Peek 2-byte JPEG SOI before allocating up to 32 MiB so forged
        // candidates pointing at sensor data do not amplify memory or I/O.
        let mut soi = [0u8; 2];
        if scanner.read_at(reader, cand.offset, &mut soi).is_none() || soi != [0xFF, 0xD8] {
            continue;
        }
        let mut bytes = vec![0u8; cand.len as usize];
        if scanner.read_at(reader, cand.offset, &mut bytes).is_none() {
            continue;
        }
        if let Some((jpeg, w, h)) = finish_candidate(bytes) {
            let original = scanner.original.or_else(|| {
                // No CFA IFD declared: the largest IFD is the original
                // only when it is bigger than the preview itself.
                scanner.largest_ifd.filter(|(ow, oh)| {
                    u64::from(*ow) * u64::from(*oh) > u64::from(w) * u64::from(h)
                })
            });
            return Some(RawPreview {
                jpeg,
                width: w,
                height: h,
                original_width: original.map(|(ow, _)| ow),
                original_height: original.map(|(_, oh)| oh),
                orientation: scanner.orientation.unwrap_or(1),
            });
        }
    }
    None
}

fn extract_raf_preview<R: Read + Seek>(reader: &mut R, file_len: u64) -> Option<RawPreview> {
    // Fujifilm RAF fixed header: JPEG offset/length are big-endian u32 at
    // bytes 84/88.
    let mut header = [0u8; 92];
    reader.seek(SeekFrom::Start(0)).ok()?;
    reader.read_exact(&mut header).ok()?;
    if !header.starts_with(b"FUJIFILMCCD-RAW") {
        return None;
    }
    let offset = u64::from(u32::from_be_bytes([
        header[84], header[85], header[86], header[87],
    ]));
    let len = u64::from(u32::from_be_bytes([
        header[88], header[89], header[90], header[91],
    ]));
    if !(64..=MAX_RAW_PREVIEW_BYTES).contains(&len) || offset.checked_add(len)? > file_len {
        return None;
    }
    let mut bytes = vec![0u8; len as usize];
    reader.seek(SeekFrom::Start(offset)).ok()?;
    reader.read_exact(&mut bytes).ok()?;
    let (jpeg, w, h) = finish_candidate(bytes)?;
    Some(RawPreview {
        jpeg,
        width: w,
        height: h,
        original_width: None,
        original_height: None,
        orientation: 1,
    })
}

fn extract_cr3_preview<R: Read + Seek>(reader: &mut R, file_len: u64) -> Option<RawPreview> {
    // ISO-BMFF box walk: top level, recursing into `moov`. Canon stores
    // the preview JPEG inside `PRVW` (and a thumbnail in `THMB`) after a
    // small box-specific header, so the JPEG is located by its SOI marker
    // within the bounded box payload and validated by its SOF.
    let mut best: Option<(Vec<u8>, u32, u32)> = None;
    let mut boxes_seen = 0usize;
    let mut stack: Vec<(u64, u64)> = vec![(0, file_len)]; // (start, end)
    while let Some((mut pos, end)) = stack.pop() {
        while pos + 8 <= end && boxes_seen < MAX_BMFF_BOXES {
            boxes_seen += 1;
            let mut head = [0u8; 8];
            if reader.seek(SeekFrom::Start(pos)).is_err() || reader.read_exact(&mut head).is_err() {
                break;
            }
            let size32 = u32::from_be_bytes([head[0], head[1], head[2], head[3]]);
            let kind = [head[4], head[5], head[6], head[7]];
            let (box_len, header_len) = match size32 {
                1 => {
                    let mut ext = [0u8; 8];
                    if reader.read_exact(&mut ext).is_err() {
                        break;
                    }
                    (u64::from_be_bytes(ext), 16u64)
                }
                0 => (end - pos, 8u64),
                n => (u64::from(n), 8u64),
            };
            if box_len < header_len || pos.checked_add(box_len).is_none_or(|e| e > end) {
                break;
            }
            let payload_start = pos + header_len;
            let payload_len = box_len - header_len;
            if &kind == b"moov" {
                stack.push((payload_start, pos + box_len));
            } else if &kind == b"uuid" && payload_len > 24 {
                // Canon CR3 nests `PRVW` / `THMB` inside a `uuid` container box
                // (16-byte UUID prefix followed by child ISO-BMFF boxes).
                stack.push((payload_start + 16, pos + box_len));
            } else if (&kind == b"PRVW" || &kind == b"THMB")
                && (64..=MAX_RAW_PREVIEW_BYTES + 4096).contains(&payload_len)
            {
                let mut payload = vec![0u8; payload_len as usize];
                if reader.seek(SeekFrom::Start(payload_start)).is_ok()
                    && reader.read_exact(&mut payload).is_ok()
                {
                    if let Some(soi) = payload.windows(3).position(|p| p == [0xFF, 0xD8, 0xFF]) {
                        payload.drain(..soi);
                        if let Some(found) = finish_candidate(payload) {
                            let better = best.as_ref().is_none_or(|(_, bw, bh)| {
                                u64::from(found.1) * u64::from(found.2)
                                    > u64::from(*bw) * u64::from(*bh)
                            });
                            if better {
                                best = Some(found);
                            }
                        }
                    }
                }
            }
            pos += box_len;
        }
    }
    let (jpeg, w, h) = best?;
    Some(RawPreview {
        jpeg,
        width: w,
        height: h,
        original_width: None,
        original_height: None,
        orientation: 1,
    })
}

/// Extract the largest embedded JPEG preview from a RAW container.
/// Returns `None` when the container carries no usable preview (the
/// caller degrades explicitly; sensor decoding is never attempted).
pub fn extract_raw_preview<R: Read + Seek>(reader: &mut R) -> Option<RawPreview> {
    let file_len = reader.seek(SeekFrom::End(0)).ok()?;
    if file_len < 16 {
        return None;
    }
    let mut magic = [0u8; 16];
    reader.seek(SeekFrom::Start(0)).ok()?;
    reader.read_exact(&mut magic).ok()?;
    if magic.starts_with(b"FUJIFILMCCD-RAW") {
        return extract_raf_preview(reader, file_len);
    }
    if &magic[4..8] == b"ftyp" {
        return extract_cr3_preview(reader, file_len);
    }
    extract_tiff_preview(reader, file_len)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use image::{DynamicImage, ImageFormat};
    use std::io::Cursor;

    fn jpeg_bytes(w: u32, h: u32) -> Vec<u8> {
        let img = DynamicImage::new_rgb8(w, h);
        let mut out = Vec::new();
        img.write_to(&mut Cursor::new(&mut out), ImageFormat::Jpeg)
            .expect("jpeg");
        out
    }

    /// Little-endian TIFF builder: entries are (tag, type, count, value).
    struct TiffBuilder {
        bytes: Vec<u8>,
    }

    impl TiffBuilder {
        fn new() -> Self {
            let mut bytes = b"II*\0".to_vec();
            bytes.extend_from_slice(&8u32.to_le_bytes());
            Self { bytes }
        }
        fn pad_to(&mut self, offset: usize) {
            if self.bytes.len() < offset {
                self.bytes.resize(offset, 0);
            }
        }
        fn put(&mut self, offset: usize, data: &[u8]) {
            self.pad_to(offset);
            if self.bytes.len() < offset + data.len() {
                self.bytes.resize(offset + data.len(), 0);
            }
            self.bytes[offset..offset + data.len()].copy_from_slice(data);
        }
        fn ifd(&mut self, offset: usize, entries: &[(u16, u16, u32, u32)], next: u32) {
            let mut data = Vec::new();
            data.extend_from_slice(&(entries.len() as u16).to_le_bytes());
            for (tag, ty, count, value) in entries {
                data.extend_from_slice(&tag.to_le_bytes());
                data.extend_from_slice(&ty.to_le_bytes());
                data.extend_from_slice(&count.to_le_bytes());
                data.extend_from_slice(&value.to_le_bytes());
            }
            data.extend_from_slice(&next.to_le_bytes());
            self.put(offset, &data);
        }
    }

    /// IFD0: small EXIF thumbnail (513/514) + orientation + SubIFD pointer.
    /// SubIFD: CFA sensor IFD 6000x4000. IFD1: 1600x1067 JPEG strip preview.
    pub(crate) fn synthetic_nef() -> Vec<u8> {
        let thumb = jpeg_bytes(160, 107);
        let preview = jpeg_bytes(1600, 1067);
        let mut b = TiffBuilder::new();
        let thumb_off = 4096usize;
        let preview_off = 8192usize;
        b.put(thumb_off, &thumb);
        b.put(preview_off, &preview);
        // SubIFD at 1024, IFD1 at 512, IFD0 at 8.
        b.ifd(
            1024,
            &[
                (256, 4, 1, 6000),
                (257, 4, 1, 4000),
                (259, 3, 1, 34713), // Nikon compression
                (262, 3, 1, 32803), // CFA
                (273, 4, 1, 20000),
                (279, 4, 1, 1000),
            ],
            0,
        );
        b.ifd(
            512,
            &[
                (254, 4, 1, 1), // reduced resolution
                (256, 4, 1, 1600),
                (257, 4, 1, 1067),
                (259, 3, 1, 7), // JPEG
                (262, 3, 1, 6),
                (273, 4, 1, preview_off as u32),
                (279, 4, 1, preview.len() as u32),
            ],
            0,
        );
        b.ifd(
            8,
            &[
                (256, 4, 1, 160),
                (257, 4, 1, 107),
                (259, 3, 1, 6),
                (274, 3, 1, 6), // orientation rotate 90 CW
                (330, 4, 1, 1024),
                (513, 4, 1, thumb_off as u32),
                (514, 4, 1, thumb.len() as u32),
            ],
            512,
        );
        b.bytes
    }

    #[test]
    fn picks_largest_preview_and_reports_original_and_orientation() {
        let bytes = synthetic_nef();
        let preview = extract_raw_preview(&mut Cursor::new(bytes)).expect("preview");
        assert_eq!((preview.width, preview.height), (1600, 1067));
        assert_eq!(preview.original_width, Some(6000));
        assert_eq!(preview.original_height, Some(4000));
        assert_eq!(preview.orientation, 6);
        assert!(preview.jpeg.starts_with(&[0xFF, 0xD8]));
    }

    #[test]
    fn forged_offsets_and_no_preview_degrade_to_none() {
        let mut b = TiffBuilder::new();
        b.ifd(
            8,
            &[
                (256, 4, 1, 6000),
                (257, 4, 1, 4000),
                (262, 3, 1, 32803),
                (513, 4, 1, u32::MAX - 10),
                (514, 4, 1, 1_000_000),
                (330, 4, 1, 8), // self-referential SubIFD
            ],
            8, // self-referential next chain
        );
        assert!(extract_raw_preview(&mut Cursor::new(b.bytes)).is_none());
    }

    #[test]
    fn candidate_pointing_at_non_jpeg_is_skipped() {
        let thumb = jpeg_bytes(320, 213);
        let mut b = TiffBuilder::new();
        b.put(4096, &thumb);
        b.put(8192, &[0xAB; 2048]);
        b.ifd(
            512,
            &[
                (256, 4, 1, 4000),
                (257, 4, 1, 3000),
                (259, 3, 1, 7),
                (273, 4, 1, 8192),
                (279, 4, 1, 2048),
            ],
            0,
        );
        b.ifd(
            8,
            &[(513, 4, 1, 4096), (514, 4, 1, thumb.len() as u32)],
            512,
        );
        let preview = extract_raw_preview(&mut Cursor::new(b.bytes)).expect("thumb fallback");
        assert_eq!((preview.width, preview.height), (320, 213));
    }

    #[test]
    fn raf_header_preview() {
        let jpeg = jpeg_bytes(800, 533);
        let mut bytes = vec![0u8; 1024 + jpeg.len()];
        bytes[..15].copy_from_slice(b"FUJIFILMCCD-RAW");
        bytes[84..88].copy_from_slice(&1024u32.to_be_bytes());
        bytes[88..92].copy_from_slice(&(jpeg.len() as u32).to_be_bytes());
        bytes[1024..1024 + jpeg.len()].copy_from_slice(&jpeg);
        let preview = extract_raw_preview(&mut Cursor::new(bytes)).expect("raf preview");
        assert_eq!((preview.width, preview.height), (800, 533));
    }

    #[test]
    fn cr3_prvw_box_preview() {
        let jpeg = jpeg_bytes(1024, 683);
        fn bx(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut out = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
            out.extend_from_slice(kind);
            out.extend_from_slice(payload);
            out
        }
        let mut prvw_payload = vec![0u8; 16]; // box-specific header
        prvw_payload.extend_from_slice(&jpeg);
        let moov = bx(b"moov", &bx(b"PRVW", &prvw_payload));
        let mut bytes = bx(b"ftyp", b"crx \0\0\0\0crx ");
        bytes.extend_from_slice(&moov);
        let preview = extract_raw_preview(&mut Cursor::new(bytes)).expect("cr3 preview");
        assert_eq!((preview.width, preview.height), (1024, 683));
    }

    #[test]
    fn cr3_nested_uuid_box_and_truncated_trailing_box() {
        let jpeg = jpeg_bytes(1280, 853);
        fn bx(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
            let mut out = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
            out.extend_from_slice(kind);
            out.extend_from_slice(payload);
            out
        }
        let mut prvw_payload = vec![0u8; 16];
        prvw_payload.extend_from_slice(&jpeg);
        let mut uuid_payload = vec![0x11u8; 16];
        uuid_payload.extend_from_slice(&bx(b"PRVW", &prvw_payload));
        let mut bytes = bx(b"ftyp", b"crx \0\0\0\0crx ");
        bytes.extend_from_slice(&bx(b"uuid", &uuid_payload));
        // Truncated trailing box must not discard the already-found preview.
        bytes.extend_from_slice(&[0, 0, 0, 32, b'j', b'u', b'n', b'k']);
        let preview = extract_raw_preview(&mut Cursor::new(bytes)).expect("cr3 uuid preview");
        assert_eq!((preview.width, preview.height), (1280, 853));
    }

    #[test]
    fn orf_and_rw2_magic_and_jpeg_fill_bytes() {
        let jpeg = jpeg_bytes(640, 480);
        // ORF magic 0x4F52 with 513/514 preview.
        let mut b = TiffBuilder::new();
        b.bytes[2..4].copy_from_slice(&0x4F52u16.to_le_bytes());
        b.put(4096, &jpeg);
        b.ifd(8, &[(513, 4, 1, 4096), (514, 4, 1, jpeg.len() as u32)], 0);
        let preview = extract_raw_preview(&mut Cursor::new(b.bytes)).expect("orf preview");
        assert_eq!((preview.width, preview.height), (640, 480));

        // RW2 magic 0x0055 with tag 0x002E JpgFromRaw.
        let mut rw = TiffBuilder::new();
        rw.bytes[2..4].copy_from_slice(&0x0055u16.to_le_bytes());
        rw.put(4096, &jpeg);
        rw.ifd(8, &[(0x002E, 4, 1, 4096)], 0);
        let preview = extract_raw_preview(&mut Cursor::new(rw.bytes)).expect("rw2 preview");
        assert_eq!((preview.width, preview.height), (640, 480));

        // ITU-T T.81 0xFF fill byte before SOF0.
        let mut filled = vec![0xFF, 0xD8, 0xFF];
        filled.extend_from_slice(&jpeg[2..]);
        assert_eq!(jpeg_dimensions(&filled), Some((640, 480)));
    }

    #[test]
    fn jpeg_dimensions_rejects_garbage() {
        assert_eq!(jpeg_dimensions(&[0xFF, 0xD8, 0xFF, 0xDA]), None);
        assert_eq!(jpeg_dimensions(b"not a jpeg at all"), None);
        let jpeg = jpeg_bytes(64, 48);
        assert_eq!(jpeg_dimensions(&jpeg), Some((64, 48)));
    }
}
