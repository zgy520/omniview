//! Explorer thumbnail route and bounded EXIF extraction (EXP-13).

use super::super::OmniViewEngine;
use super::filter::extension_of;
use super::ExplorerIoGate;
use omniview_core::{AppError, AssetPayload, CancelToken, ResourceKind};
use std::io::Read;

const THUMB_MAX_ORIGINAL_BYTES: u64 = 4 * 1024 * 1024;
const THUMB_EXIF_INITIAL_BYTES: usize = 64 * 1024;
const THUMB_EXIF_MAX_BYTES: usize = 1024 * 1024;

/// EXP-13 thumbnail route: `/explorer-thumb/{snapshot_id}/{item_index}`.
/// Opaque and snapshot-constrained — no doc_id, no file URI in the URL,
/// so a thumbnail can only ever name an item of a live directory snapshot.
pub fn parse_explorer_thumb_route(path: &str) -> Option<(u64, usize)> {
    let parts: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    if parts.len() != 3 || parts[0] != "explorer-thumb" {
        return None;
    }
    Some((parts[1].parse().ok()?, parts[2].parse().ok()?))
}

fn thumb_mime(ext: &str) -> Option<&'static str> {
    match ext {
        "jpg" | "jpeg" => Some("image/jpeg"),
        "png" => Some("image/png"),
        "gif" => Some("image/gif"),
        "webp" => Some("image/webp"),
        "bmp" => Some("image/bmp"),
        "ico" => Some("image/x-icon"),
        _ => None,
    }
}

/// Bounded EXIF embedded-thumbnail extraction (JPEG APP1 -> TIFF IFD1
/// tags 0x0201/0x0202). Handles 0xFF marker fill bytes, standalone markers,
/// and both SHORT (type 3) and LONG (type 4) values on LE/BE TIFF headers.
pub fn extract_exif_thumbnail(jpeg: &[u8]) -> Option<Vec<u8>> {
    if jpeg.len() < 4 || jpeg[0] != 0xFF || jpeg[1] != 0xD8 {
        return None;
    }
    let mut pos = 2usize;
    let exif: &[u8] = loop {
        // Skip JPEG 0xFF fill bytes before each marker.
        while pos < jpeg.len() && jpeg[pos] == 0xFF {
            pos += 1;
        }
        if pos >= jpeg.len() {
            return None;
        }
        let marker = jpeg[pos];
        pos += 1;
        if marker == 0x00 || marker == 0xDA || marker == 0xD9 {
            return None;
        }
        // Standalone markers (TEM, RST0..RST7, SOI) carry no length field.
        if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if pos + 2 > jpeg.len() {
            return None;
        }
        let seg_len = u16::from_be_bytes([jpeg[pos], jpeg[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > jpeg.len() {
            return None;
        }
        let seg = &jpeg[pos + 2..pos + seg_len];
        if marker == 0xE1 && seg.starts_with(b"Exif\0\0") {
            break &seg[6..];
        }
        pos += seg_len;
    };
    if exif.len() < 8 {
        return None;
    }
    let little = match &exif[0..2] {
        b"II" => true,
        b"MM" => false,
        _ => return None,
    };
    let u16_at = |off: usize| -> Option<u16> {
        let b = exif.get(off..off + 2)?;
        Some(if little {
            u16::from_le_bytes([b[0], b[1]])
        } else {
            u16::from_be_bytes([b[0], b[1]])
        })
    };
    let u32_at = |off: usize| -> Option<u32> {
        let b = exif.get(off..off + 4)?;
        Some(if little {
            u32::from_le_bytes([b[0], b[1], b[2], b[3]])
        } else {
            u32::from_be_bytes([b[0], b[1], b[2], b[3]])
        })
    };
    let entry_scalar = |entry_off: usize| -> Option<usize> {
        let field_type = u16_at(entry_off + 2)?;
        let count = u32_at(entry_off + 4)?;
        if count != 1 {
            return None;
        }
        match field_type {
            // SHORT (3): left-justified in the 4-byte value slot on BE TIFFs.
            3 => Some(u16_at(entry_off + 8)? as usize),
            // LONG (4)
            4 => Some(u32_at(entry_off + 8)? as usize),
            _ => None,
        }
    };
    if u16_at(2)? != 42 {
        return None;
    }
    // Walk IFD0 -> IFD1 (thumbnail directory).
    let mut ifd = u32_at(4)? as usize;
    for _ in 0..2 {
        let count = u16_at(ifd)? as usize;
        let entries = ifd + 2;
        let mut thumb_off: Option<usize> = None;
        let mut thumb_len: Option<usize> = None;
        for i in 0..count {
            let e = entries + i * 12;
            let tag = u16_at(e)?;
            match tag {
                0x0201 => thumb_off = entry_scalar(e),
                0x0202 => thumb_len = entry_scalar(e),
                _ => {}
            }
        }
        if let (Some(off), Some(len)) = (thumb_off, thumb_len) {
            if len == 0 || len > THUMB_MAX_ORIGINAL_BYTES as usize {
                return None;
            }
            let bytes = exif.get(off..off + len)?;
            if bytes.len() >= 2 && bytes[0] == 0xFF && bytes[1] == 0xD8 {
                return Some(bytes.to_vec());
            }
            return None;
        }
        ifd = u32_at(entries + count * 12)? as usize;
        if ifd == 0 {
            return None;
        }
    }
    None
}

/// True when the JPEG stream begins with headers that haven't reached SOS/EOI
/// yet and could still hold an APP1 Exif segment beyond `head`.
fn jpeg_needs_more_exif_bytes(head: &[u8]) -> bool {
    if head.len() < 4 || head[0] != 0xFF || head[1] != 0xD8 {
        return false;
    }
    let mut pos = 2usize;
    loop {
        while pos < head.len() && head[pos] == 0xFF {
            pos += 1;
        }
        if pos >= head.len() {
            return true;
        }
        let marker = head[pos];
        pos += 1;
        if marker == 0x00 || marker == 0xDA || marker == 0xD9 {
            return false;
        }
        if marker == 0x01 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if pos + 2 > head.len() {
            return true;
        }
        let seg_len = u16::from_be_bytes([head[pos], head[pos + 1]]) as usize;
        if seg_len < 2 {
            return false;
        }
        if pos + seg_len > head.len() {
            return true;
        }
        if marker == 0xE1 && head[pos + 2..pos + seg_len].starts_with(b"Exif\0\0") {
            return false;
        }
        pos += seg_len;
    }
}

fn read_up_to(reader: &mut impl Read, buf: &mut Vec<u8>, target: usize) -> Result<usize, AppError> {
    let start = buf.len();
    if start >= target {
        return Ok(0);
    }
    buf.resize(target, 0);
    let mut read = start;
    while read < target {
        match reader.read(&mut buf[read..target]) {
            Ok(0) => break,
            Ok(n) => read += n,
            Err(_) => return Err(AppError::unsupported_format()),
        }
    }
    buf.truncate(read);
    Ok(read - start)
}

impl OmniViewEngine {
    /// EXP-13: thumbnail bytes for one snapshot item by its stable
    /// `item_index` (invariant across re-sorts and filters). See
    /// [`parse_explorer_thumb_route`] for the route contract.
    pub fn read_explorer_thumbnail(
        &self,
        snapshot_id: u64,
        item_index: usize,
    ) -> Result<AssetPayload, AppError> {
        let (dir_uri, item) = {
            let snap_arc = {
                let state = self.explorer.lock().unwrap_or_else(|p| p.into_inner());
                state
                    .snapshots
                    .get(&snapshot_id)
                    .cloned()
                    .ok_or_else(|| AppError::internal("explorer snapshot expired"))?
            };
            let snap = snap_arc.lock().unwrap_or_else(|p| p.into_inner());
            let item = snap
                .items
                .get(item_index)
                .ok_or_else(|| AppError::internal("explorer thumbnail out of range"))?;
            (snap.uri.clone(), item.clone())
        };
        if item.kind != ResourceKind::File
            || item.attrs.cloud_placeholder
            || item.attrs.offline
            || item.attrs.unknown
        {
            return Err(AppError::unsupported_format());
        }
        let ext = extension_of(&item.name).to_ascii_lowercase();
        let mime = thumb_mime(&ext).ok_or_else(AppError::unsupported_format)?;
        let entry = self
            .vfs
            .lookup_child(&dir_uri, &item.name)?
            .ok_or_else(AppError::unsupported_format)?;
        if entry.attrs.cloud_placeholder || entry.attrs.offline || entry.attrs.unknown {
            return Err(AppError::unsupported_format());
        }
        // Dedicated thumbnail bulkhead so grid image bursts never starve
        // directory scans or document workers.
        let cancel = CancelToken::new();
        let _permit = ExplorerIoGate::acquire(&self.explorer_thumb_io, &cancel)?;
        let handle = self.vfs.open_read(&entry.uri)?;
        let size = handle.size_bytes().or(item.size_bytes);
        let mut reader = handle.open_reader()?;
        if ext == "jpg" || ext == "jpeg" {
            // Read only 64 KiB first; extend up to 1 MiB only if APP1 spans further.
            let mut head = Vec::with_capacity(THUMB_EXIF_INITIAL_BYTES);
            read_up_to(&mut reader, &mut head, THUMB_EXIF_INITIAL_BYTES)?;
            if head.len() == THUMB_EXIF_INITIAL_BYTES && jpeg_needs_more_exif_bytes(&head) {
                read_up_to(&mut reader, &mut head, THUMB_EXIF_MAX_BYTES)?;
            }
            if let Some(thumb) = extract_exif_thumbnail(&head) {
                return Ok(AssetPayload::from_vec(thumb, "image/jpeg"));
            }
            if size.is_some_and(|s| s <= THUMB_MAX_ORIGINAL_BYTES) {
                let mut bytes = head;
                reader
                    .take((THUMB_MAX_ORIGINAL_BYTES + 1).saturating_sub(bytes.len() as u64))
                    .read_to_end(&mut bytes)
                    .map_err(|_| AppError::unsupported_format())?;
                if bytes.len() as u64 <= THUMB_MAX_ORIGINAL_BYTES {
                    return Ok(AssetPayload::from_vec(bytes, mime));
                }
            }
            return Err(AppError::unsupported_format());
        }
        if size.is_some_and(|s| s > THUMB_MAX_ORIGINAL_BYTES) {
            return Err(AppError::unsupported_format());
        }
        let mut bytes = Vec::new();
        reader
            .take(THUMB_MAX_ORIGINAL_BYTES + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| AppError::unsupported_format())?;
        if bytes.is_empty() || bytes.len() as u64 > THUMB_MAX_ORIGINAL_BYTES {
            return Err(AppError::unsupported_format());
        }
        Ok(AssetPayload::from_vec(bytes, mime))
    }
}
