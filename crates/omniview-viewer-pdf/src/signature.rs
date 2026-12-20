//! Read-only PDF signature dictionary inspection (PDF-03, phased read-only).
//!
//! The bundled PDFium FFI surface in this crate loads no signature symbols.
//! Upstream PDFium's experimental `fpdf_signature.h` only exposes contents,
//! byte range, sub-filter, reason and time -- no signer name or location --
//! so this module performs its own bounded scan of signature dictionaries
//! instead. A signature dictionary is in practice always a plain indirect
//! object: `/ByteRange` and the `/Contents` placeholder are patched in place
//! by signing software, which precludes object-stream compression.
//!
//! This is *display only*: nothing here verifies a signature. `/Contents`
//! bytes are never decoded or retained, only their length is recorded.
//! Candidates must pass structural validation (byte-range gap exactly
//! bracketing the `/Contents` value, ranges inside the file, a `/SubFilter`
//! or `/Type /Sig` marker) so that look-alike text inside content streams
//! does not produce phantom signatures.

use omniview_core::{AppError, CancelToken, ReadSeek};
use serde::{Deserialize, Serialize};
use std::io::SeekFrom;

/// Files larger than this are scanned head+tail only and flagged truncated.
const MAX_SCAN_BYTES: u64 = 256 * 1024 * 1024;
const CHUNK_BYTES: usize = 256 * 1024;
const MAX_SIGNATURES: usize = 64;
const MAX_CANDIDATES: usize = 512;
const MAX_HITS_PER_NEEDLE: usize = 8192;
/// Context window read around a `/ByteRange` hit. Real signature
/// dictionaries (including a typical 16-64 KiB `/Contents` hex string) fit
/// comfortably; anything larger degrades to the keys that fit.
const WINDOW_BEFORE: u64 = 64 * 1024;
const WINDOW_AFTER: u64 = 2 * 1024 * 1024;
const FIELD_WINDOW_AFTER: u64 = 256 * 1024;
const MAX_STRING_CHARS: usize = 512;
const MAX_CONTENTS_GAP: u64 = 64 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfSignatureItem {
    pub index: u32,
    #[serde(default)]
    pub signer_name: Option<String>,
    /// Raw PDF date string (`D:YYYYMMDDHHmmSS...`) as stored; the frontend
    /// formats it like other PDF dates.
    #[serde(default)]
    pub signing_time: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub location: Option<String>,
    #[serde(default)]
    pub contact_info: Option<String>,
    #[serde(default)]
    pub sub_filter: Option<String>,
    #[serde(default)]
    pub byte_range: Option<Vec<u64>>,
    /// Length of the `/Contents` value in bytes; the bytes themselves are
    /// never read into the result.
    pub contents_len: u64,
    /// Whether the signed byte range reaches the current end of file.
    /// `false` means content was appended after this signature (for example
    /// a later incremental update); it says nothing about validity.
    pub covers_file_end: bool,
    /// A signature field widget with an appearance stream was found. This
    /// only reports that a visual stamp exists; it is not rendered or
    /// treated as any kind of trust mark.
    pub has_appearance: bool,
    #[serde(default)]
    pub field_name: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct PdfSignatureInfo {
    pub signatures: Vec<PdfSignatureItem>,
    /// AcroForm `/SigFlags` when present (bit 1: signatures exist,
    /// bit 2: append-only). `None` when absent or inside a compressed
    /// object stream.
    #[serde(default)]
    pub sig_flags: Option<u32>,
    /// The scan did not cover the whole file (size cap or candidate flood),
    /// so an empty list must not be read as "definitely unsigned".
    pub scan_truncated: bool,
}

struct FieldInfo {
    /// Indirect object number of the `/V` signature dictionary, if a ref.
    value_obj: Option<u32>,
    /// Absolute range of the field dictionary, for inline `/V` matching.
    dict_range: (u64, u64),
    has_appearance: bool,
    field_name: Option<String>,
}

struct RawSignature {
    item: PdfSignatureItem,
    obj_num: Option<u32>,
    dict_range: (u64, u64),
}

/// Scans `reader` for signature dictionaries. `encrypted` suppresses all
/// string values (they are ciphertext without decryption) while keeping
/// structural facts.
pub fn scan_signatures(
    reader: &mut dyn ReadSeek,
    file_len: u64,
    encrypted: bool,
    cancel: &CancelToken,
) -> Result<PdfSignatureInfo, AppError> {
    scan_signatures_capped(reader, file_len, encrypted, cancel, MAX_SCAN_BYTES)
}

fn scan_signatures_capped(
    reader: &mut dyn ReadSeek,
    file_len: u64,
    encrypted: bool,
    cancel: &CancelToken,
    max_scan: u64,
) -> Result<PdfSignatureInfo, AppError> {
    let (ranges, mut truncated) = scan_ranges(file_len, max_scan);
    let mut byte_range_hits: Vec<u64> = Vec::new();
    let mut field_hits: Vec<u64> = Vec::new();
    let mut sig_flags: Option<u32> = None;
    let mut detected_encrypted = encrypted;
    let mut buf = vec![0u8; CHUNK_BYTES];
    let mut hay = Vec::with_capacity(CHUNK_BYTES + 64);

    for (start, end) in ranges {
        let mut pos = start;
        let mut carry: Vec<u8> = Vec::new();
        reader
            .seek(SeekFrom::Start(start))
            .map_err(|e| AppError::internal(format!("seek pdf signatures: {e}")))?;
        while pos < end {
            if cancel.is_cancelled() {
                return Err(AppError::internal("pdf signature scan cancelled"));
            }
            let want = ((end - pos) as usize).min(CHUNK_BYTES);
            let read = read_up_to(reader, &mut buf[..want])?;
            if read == 0 {
                break;
            }
            hay.clear();
            hay.extend_from_slice(&carry);
            hay.extend_from_slice(&buf[..read]);
            let hay_start = pos - carry.len() as u64;
            collect_hits(
                &hay,
                hay_start,
                b"/ByteRange",
                &mut byte_range_hits,
                &mut truncated,
            );
            collect_hits(&hay, hay_start, b"/FT", &mut field_hits, &mut truncated);
            for hit in find_all(&hay, b"/SigFlags") {
                let abs = hay_start + hit as u64;
                // Only skip if the entire `/SigFlags <digits>` token was well
                // inside the previous chunk (so a value split across a chunk
                // boundary is retried once the carry brings the rest in).
                let after = hit + b"/SigFlags".len();
                if abs + b"/SigFlags".len() as u64 + 16 < pos && !carry.is_empty() {
                    continue;
                }
                if let Some(value) = parse_int_after(&hay, after) {
                    if value <= 0xFFFF {
                        sig_flags = Some(value as u32);
                    }
                }
            }
            if !detected_encrypted {
                for hit in find_all(&hay, b"/Encrypt") {
                    let after = hit + b"/Encrypt".len();
                    if hay.get(after).is_some_and(|&b| is_delimiter(b)) {
                        let v = skip_ws(&hay, after);
                        if hay.get(v) == Some(&b'<')
                            || hay.get(v).is_some_and(|b| b.is_ascii_digit())
                        {
                            detected_encrypted = true;
                            break;
                        }
                    }
                }
            }
            let keep = 48.min(hay.len());
            carry.clear();
            carry.extend_from_slice(&hay[hay.len() - keep..]);
            pos += read as u64;
        }
    }

    let mut signatures: Vec<RawSignature> = Vec::new();
    for &hit in byte_range_hits.iter().take(MAX_CANDIDATES) {
        if signatures.len() >= MAX_SIGNATURES {
            truncated = true;
            break;
        }
        if cancel.is_cancelled() {
            return Err(AppError::internal("pdf signature scan cancelled"));
        }
        if let Some(raw) = parse_signature_at(reader, hit, file_len, detected_encrypted)? {
            let duplicate = signatures.iter().any(|s: &RawSignature| {
                s.item.byte_range == raw.item.byte_range
                    && s.item.contents_len == raw.item.contents_len
            });
            if !duplicate {
                signatures.push(raw);
            }
        }
    }
    if byte_range_hits.len() > MAX_CANDIDATES {
        truncated = true;
    }

    let mut fields: Vec<FieldInfo> = Vec::new();
    for &hit in field_hits.iter().take(MAX_CANDIDATES) {
        if cancel.is_cancelled() {
            return Err(AppError::internal("pdf signature scan cancelled"));
        }
        if let Some(field) = parse_field_at(reader, hit, file_len, detected_encrypted)? {
            fields.push(field);
        }
    }
    if field_hits.len() > MAX_CANDIDATES {
        truncated = true;
    }

    let mut items: Vec<PdfSignatureItem> = Vec::with_capacity(signatures.len());
    for (i, raw) in signatures.into_iter().enumerate() {
        let mut item = raw.item;
        item.index = i as u32;
        for field in &fields {
            let matched = match (field.value_obj, raw.obj_num) {
                (Some(v), Some(o)) => v == o,
                _ => {
                    raw.dict_range.0 >= field.dict_range.0 && raw.dict_range.1 <= field.dict_range.1
                }
            };
            if matched {
                item.has_appearance |= field.has_appearance;
                if item.field_name.is_none() {
                    item.field_name = field.field_name.clone();
                }
            }
        }
        items.push(item);
    }

    Ok(PdfSignatureInfo {
        signatures: items,
        sig_flags,
        scan_truncated: truncated,
    })
}

fn scan_ranges(file_len: u64, max_scan: u64) -> (Vec<(u64, u64)>, bool) {
    if file_len <= max_scan {
        (vec![(0, file_len)], false)
    } else {
        let half = max_scan / 2;
        (vec![(0, half), (file_len - half, file_len)], true)
    }
}

fn read_up_to(reader: &mut dyn ReadSeek, buf: &mut [u8]) -> Result<usize, AppError> {
    let mut filled = 0;
    while filled < buf.len() {
        match reader.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(AppError::internal(format!("read pdf signatures: {e}"))),
        }
    }
    Ok(filled)
}

fn read_window(reader: &mut dyn ReadSeek, start: u64, end: u64) -> Result<Vec<u8>, AppError> {
    if end <= start {
        return Ok(Vec::new());
    }
    reader
        .seek(SeekFrom::Start(start))
        .map_err(|e| AppError::internal(format!("seek pdf signatures: {e}")))?;
    let mut buf = vec![0u8; (end - start) as usize];
    let read = read_up_to(reader, &mut buf)?;
    buf.truncate(read);
    Ok(buf)
}

fn collect_hits(
    hay: &[u8],
    hay_start: u64,
    needle: &[u8],
    hits: &mut Vec<u64>,
    truncated: &mut bool,
) {
    for hit in find_all(hay, needle) {
        let abs = hay_start + hit as u64;
        let tail = &hits[hits.len().saturating_sub(16)..];
        if tail.contains(&abs) {
            continue;
        }
        if hits.len() >= MAX_HITS_PER_NEEDLE {
            *truncated = true;
            return;
        }
        hits.push(abs);
    }
}

/// Boyer-Moore-Horspool search returning all (possibly overlapping) offsets.
fn find_all(hay: &[u8], needle: &[u8]) -> Vec<usize> {
    let mut out = Vec::new();
    if needle.is_empty() || hay.len() < needle.len() {
        return out;
    }
    let mut skip = [needle.len(); 256];
    for (i, &b) in needle[..needle.len() - 1].iter().enumerate() {
        skip[b as usize] = needle.len() - 1 - i;
    }
    let mut i = 0;
    while i + needle.len() <= hay.len() {
        if &hay[i..i + needle.len()] == needle {
            out.push(i);
            i += 1;
        } else {
            i += skip[hay[i + needle.len() - 1] as usize];
        }
    }
    out
}

fn is_ws(b: u8) -> bool {
    matches!(b, 0 | b'\t' | b'\n' | 0x0C | b'\r' | b' ')
}

fn is_delimiter(b: u8) -> bool {
    is_ws(b)
        || matches!(
            b,
            b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
        )
}

fn skip_ws(data: &[u8], mut i: usize) -> usize {
    while i < data.len() {
        if is_ws(data[i]) {
            i += 1;
        } else if data[i] == b'%' {
            while i < data.len() && data[i] != b'\n' && data[i] != b'\r' {
                i += 1;
            }
        } else {
            break;
        }
    }
    i
}

/// Parses a non-negative integer token at/after `i` (whitespace skipped).
fn parse_uint_at(data: &[u8], i: usize) -> Option<(u64, usize)> {
    let start = skip_ws(data, i);
    let mut j = start;
    let mut value: u64 = 0;
    while j < data.len() && data[j].is_ascii_digit() {
        value = value
            .checked_mul(10)?
            .checked_add((data[j] - b'0') as u64)?;
        j += 1;
    }
    if j == start || (j < data.len() && !is_delimiter(data[j])) {
        return None;
    }
    Some((value, j))
}

fn parse_int_after(data: &[u8], i: usize) -> Option<u64> {
    parse_uint_at(data, i).map(|(v, _)| v)
}

/// Parses a `/Name` token at/after `i`, decoding `#xx` escapes.
fn parse_name_at(data: &[u8], i: usize) -> Option<(String, usize)> {
    let start = skip_ws(data, i);
    if data.get(start) != Some(&b'/') {
        return None;
    }
    let mut j = start + 1;
    let mut out: Vec<u8> = Vec::new();
    while j < data.len() && !is_delimiter(data[j]) {
        if data[j] == b'#' && j + 2 < data.len() {
            if let (Some(hi), Some(lo)) = (hex_val(data[j + 1]), hex_val(data[j + 2])) {
                out.push(hi * 16 + lo);
                j += 3;
                continue;
            }
        }
        out.push(data[j]);
        j += 1;
        if out.len() > 256 {
            return None;
        }
    }
    if out.is_empty() {
        return None;
    }
    Some((String::from_utf8_lossy(&out).into_owned(), j))
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Parses a literal `(...)` or hex `<...>` string at/after `i`.
/// Returns raw bytes and the offset just past the closing delimiter.
fn parse_string_at(data: &[u8], i: usize) -> Option<(Vec<u8>, usize)> {
    let start = skip_ws(data, i);
    match data.get(start) {
        Some(b'(') => {
            let mut out = Vec::new();
            let mut depth = 1usize;
            let mut j = start + 1;
            while j < data.len() {
                match data[j] {
                    b'\\' => {
                        j += 1;
                        if j >= data.len() {
                            return None;
                        }
                        match data[j] {
                            b'n' => out.push(b'\n'),
                            b'r' => out.push(b'\r'),
                            b't' => out.push(b'\t'),
                            b'b' => out.push(8),
                            b'f' => out.push(12),
                            b'(' => out.push(b'('),
                            b')' => out.push(b')'),
                            b'\\' => out.push(b'\\'),
                            b'\n' => {}
                            b'\r' => {
                                if data.get(j + 1) == Some(&b'\n') {
                                    j += 1;
                                }
                            }
                            c @ b'0'..=b'7' => {
                                let mut value = (c - b'0') as u32;
                                for _ in 0..2 {
                                    match data.get(j + 1) {
                                        Some(&d @ b'0'..=b'7') => {
                                            value = value * 8 + (d - b'0') as u32;
                                            j += 1;
                                        }
                                        _ => break,
                                    }
                                }
                                out.push((value & 0xFF) as u8);
                            }
                            other => out.push(other),
                        }
                        j += 1;
                    }
                    b'(' => {
                        depth += 1;
                        out.push(b'(');
                        j += 1;
                    }
                    b')' => {
                        depth -= 1;
                        j += 1;
                        if depth == 0 {
                            return Some((out, j));
                        }
                        out.push(b')');
                    }
                    c => {
                        out.push(c);
                        j += 1;
                    }
                }
                if out.len() > 64 * 1024 {
                    return None;
                }
            }
            None
        }
        Some(b'<') if data.get(start + 1) != Some(&b'<') => {
            let mut out = Vec::new();
            let mut hi: Option<u8> = None;
            let mut j = start + 1;
            while j < data.len() && data[j] != b'>' {
                if let Some(v) = hex_val(data[j]) {
                    match hi {
                        None => hi = Some(v),
                        Some(h) => {
                            out.push(h * 16 + v);
                            hi = None;
                        }
                    }
                } else if !is_ws(data[j]) {
                    return None;
                }
                j += 1;
                if out.len() > 64 * 1024 {
                    return None;
                }
            }
            if j >= data.len() {
                return None;
            }
            if let Some(h) = hi {
                out.push(h * 16);
            }
            Some((out, j + 1))
        }
        _ => None,
    }
}

/// Decodes PDF text string bytes: UTF-16BE/LE with BOM, otherwise a
/// PDFDocEncoding approximation via Latin-1 for the high range.
fn decode_pdf_text(bytes: &[u8]) -> Option<String> {
    let text = if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_be_bytes(*c))
            .collect();
        String::from_utf16_lossy(&units)
    } else if bytes.starts_with(&[0xFF, 0xFE]) {
        let units: Vec<u16> = bytes[2..]
            .as_chunks::<2>()
            .0
            .iter()
            .map(|c| u16::from_le_bytes(*c))
            .collect();
        String::from_utf16_lossy(&units)
    } else {
        bytes.iter().map(|&b| b as char).collect()
    };
    let cleaned: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(MAX_STRING_CHARS).collect())
    }
}

/// Finds the dictionary region containing `hit` inside `window`:
/// the last `<<` at or before the hit, and its matching `>>` (nesting and
/// strings accounted for). Falls back to the whole window when unbalanced.
fn dict_region(window: &[u8], hit: usize) -> (usize, usize) {
    // Walk backward from `hit` to locate the enclosing unmatched `<<`.
    // Tracking `>>` depth skips closed inner sub-dictionaries (e.g.
    // `/Prop_Build << ... >>` or `/AP << /N 7 0 R >>`) before `hit`, and
    // stopping at `endobj`/`endstream` avoids stray bytes in preceding
    // compressed streams.
    let mut start = 0usize;
    let mut back_depth = 0usize;
    let mut i = hit.min(window.len());
    while i >= 2 {
        if i >= 9 && &window[i - 9..i] == b"endstream" {
            start = i;
            break;
        }
        if i >= 6 && &window[i - 6..i] == b"endobj" {
            start = i;
            break;
        }
        match (window[i - 2], window[i - 1]) {
            (b'>', b'>') => {
                back_depth += 1;
                i -= 2;
            }
            (b'<', b'<') => {
                if back_depth == 0 {
                    start = i - 2;
                    break;
                }
                back_depth -= 1;
                i -= 2;
            }
            _ => i -= 1,
        }
    }
    let mut depth = 0usize;
    let mut j = start;
    while j + 1 < window.len() {
        match (window[j], window[j + 1]) {
            (b'<', b'<') => {
                depth += 1;
                j += 2;
            }
            (b'>', b'>') => {
                depth = depth.saturating_sub(1);
                j += 2;
                if depth == 0 {
                    return (start, j);
                }
            }
            (b'(', _) => match parse_string_at(window, j) {
                Some((_, next)) => j = next,
                None => j += 1,
            },
            (b'<', _) => match skip_hex_string(window, j) {
                Some(next) => j = next,
                None => j += 1,
            },
            _ => j += 1,
        }
    }
    (start, window.len())
}

/// If a hex string starts at `i`, returns the offset just past `>`.
/// Only counts hex digits and whitespace, bounded by the slice.
fn skip_hex_string(data: &[u8], i: usize) -> Option<usize> {
    if data.get(i) != Some(&b'<') || data.get(i + 1) == Some(&b'<') {
        return None;
    }
    let mut j = i + 1;
    let mut digits = 0usize;
    while j < data.len() {
        match data[j] {
            b'>' => return if digits > 0 { Some(j + 1) } else { None },
            b if hex_val(b).is_some() => digits += 1,
            b if is_ws(b) => {}
            _ => return None,
        }
        j += 1;
    }
    None
}

/// Finds `key` (e.g. `/Name`) as a top-level dictionary key inside `region`
/// and returns the offset just past it. Nested sub-dictionaries and strings
/// are skipped so keys like `/Prop_Build << /Filter << /Name /... >> >>` do
/// not shadow the enclosing dictionary's `/Name`.
fn find_key(region: &[u8], key: &[u8]) -> Option<usize> {
    let mut i = 0usize;
    let mut depth = 0usize;
    let started_with_dict = region.starts_with(b"<<");
    if started_with_dict {
        i = 2;
        depth = 1;
    }
    let target_depth = if started_with_dict { 1 } else { 0 };
    while i < region.len() {
        match region[i] {
            b'(' => match parse_string_at(region, i) {
                Some((_, next)) => i = next,
                None => i += 1,
            },
            b'<' if region.get(i + 1) == Some(&b'<') => {
                depth += 1;
                i += 2;
            }
            b'>' if region.get(i + 1) == Some(&b'>') => {
                depth = depth.saturating_sub(1);
                i += 2;
                if started_with_dict && depth == 0 {
                    return None;
                }
            }
            b'<' => match skip_hex_string(region, i) {
                Some(next) => i = next,
                None => i += 1,
            },
            b'/' if depth == target_depth => {
                if region[i..].starts_with(key)
                    && region.get(i + key.len()).is_none_or(|&b| is_delimiter(b))
                {
                    return Some(i + key.len());
                }
                i += 1;
            }
            _ => i += 1,
        }
    }
    None
}

fn key_string(region: &[u8], key: &[u8], encrypted: bool) -> Option<String> {
    if encrypted {
        return None;
    }
    let after = find_key(region, key)?;
    let (bytes, _) = parse_string_at(region, after)?;
    decode_pdf_text(&bytes)
}

fn key_name(region: &[u8], key: &[u8]) -> Option<String> {
    let after = find_key(region, key)?;
    parse_name_at(region, after).map(|(name, _)| name)
}

/// Indirect object number from a `N G obj` header ending just before
/// `dict_start` in the window, when present.
fn preceding_obj_num(window: &[u8], dict_start: usize) -> Option<u32> {
    let from = dict_start.saturating_sub(64);
    let text = &window[from..dict_start];
    let obj_pos = find_all(text, b"obj").last().copied()?;
    // Tokens before "obj": generation then object number, reading backwards.
    let mut nums: Vec<u64> = Vec::new();
    let mut end = obj_pos;
    while nums.len() < 2 {
        while end > 0 && is_ws(text[end - 1]) {
            end -= 1;
        }
        let mut begin = end;
        while begin > 0 && text[begin - 1].is_ascii_digit() {
            begin -= 1;
        }
        if begin == end {
            return None;
        }
        nums.push(std::str::from_utf8(&text[begin..end]).ok()?.parse().ok()?);
        end = begin;
    }
    u32::try_from(nums[1]).ok()
}

fn parse_signature_at(
    reader: &mut dyn ReadSeek,
    hit: u64,
    file_len: u64,
    encrypted: bool,
) -> Result<Option<RawSignature>, AppError> {
    // Peek a small slice first so look-alike `/ByteRange` hits inside content
    // streams never trigger a full 2 MiB window read.
    let peek_end = hit.saturating_add(192).min(file_len);
    let peek = read_window(reader, hit, peek_end)?;
    if !peek.starts_with(b"/ByteRange") {
        return Ok(None);
    }
    let mut pi = skip_ws(&peek, b"/ByteRange".len());
    if peek.get(pi) != Some(&b'[') {
        return Ok(None);
    }
    pi += 1;
    let mut peek_range = [0u64; 4];
    for slot in &mut peek_range {
        let (value, next) = match parse_uint_at(&peek, pi) {
            Some(v) => v,
            None => return Ok(None),
        };
        *slot = value;
        pi = next;
    }

    let win_start = hit.saturating_sub(WINDOW_BEFORE);
    let win_end = hit.saturating_add(WINDOW_AFTER).min(file_len);
    let window = read_window(reader, win_start, win_end)?;
    let rel_hit = (hit - win_start) as usize;
    if !window
        .get(rel_hit..)
        .is_some_and(|tail| tail.starts_with(b"/ByteRange"))
    {
        return Ok(None);
    }
    // Parse the four-element byte range array.
    let mut i = skip_ws(&window, rel_hit + b"/ByteRange".len());
    if window.get(i) != Some(&b'[') {
        return Ok(None);
    }
    i += 1;
    let mut range = [0u64; 4];
    for slot in &mut range {
        let (value, next) = match parse_uint_at(&window, i) {
            Some(v) => v,
            None => return Ok(None),
        };
        *slot = value;
        i = next;
    }
    let [a, b, c, d] = range;
    let gap_start = match a.checked_add(b) {
        Some(v) => v,
        None => return Ok(None),
    };
    let gap_end = c;
    let signed_end = match c.checked_add(d) {
        Some(v) => v,
        None => return Ok(None),
    };
    if b == 0
        || d == 0
        || gap_start >= gap_end
        || gap_end - gap_start > MAX_CONTENTS_GAP
        || signed_end > file_len
    {
        return Ok(None);
    }

    let (dict_start, dict_end) = dict_region(&window, rel_hit);
    let region = &window[dict_start..dict_end];

    let sub_filter = key_name(region, b"/SubFilter");
    let is_sig_type = key_name(region, b"/Type").as_deref() == Some("Sig");
    if sub_filter.is_none() && !is_sig_type {
        return Ok(None);
    }

    // /Contents must sit exactly in the byte-range gap. This is the strong
    // structural check that separates real signature dictionaries from
    // look-alike text.
    let contents_after = match find_key(region, b"/Contents") {
        Some(v) => v,
        None => return Ok(None),
    };
    let contents_start = skip_ws(region, contents_after);
    let abs_contents_start = win_start + (dict_start + contents_start) as u64;
    if abs_contents_start.abs_diff(gap_start) > 2 {
        return Ok(None);
    }
    let contents_len = match region.get(contents_start) {
        Some(b'<') if region.get(contents_start + 1) != Some(&b'<') => {
            match skip_hex_string(region, contents_start) {
                Some(next) => {
                    let abs_end = win_start + (dict_start + next) as u64;
                    if abs_end.abs_diff(gap_end) > 2 {
                        return Ok(None);
                    }
                    let digits = region[contents_start + 1..next - 1]
                        .iter()
                        .filter(|&&ch| hex_val(ch).is_some())
                        .count();
                    (digits / 2) as u64
                }
                None => {
                    // Hex string runs past the window; the gap length is
                    // still a bounded, honest measure of its size.
                    (gap_end - gap_start).saturating_sub(2) / 2
                }
            }
        }
        Some(b'(') => match parse_string_at(region, contents_start) {
            Some((bytes, next)) => {
                let abs_end = win_start + (dict_start + next) as u64;
                if abs_end.abs_diff(gap_end) > 2 {
                    return Ok(None);
                }
                bytes.len() as u64
            }
            None => return Ok(None),
        },
        _ => return Ok(None),
    };
    if contents_len == 0 {
        return Ok(None);
    }

    let covers_file_end = file_len - signed_end <= 8;
    Ok(Some(RawSignature {
        item: PdfSignatureItem {
            index: 0,
            signer_name: key_string(region, b"/Name", encrypted),
            signing_time: key_string(region, b"/M", encrypted),
            reason: key_string(region, b"/Reason", encrypted),
            location: key_string(region, b"/Location", encrypted),
            contact_info: key_string(region, b"/ContactInfo", encrypted),
            sub_filter,
            byte_range: Some(range.to_vec()),
            contents_len,
            covers_file_end,
            has_appearance: false,
            field_name: None,
        },
        obj_num: preceding_obj_num(&window, dict_start),
        dict_range: (win_start + dict_start as u64, win_start + dict_end as u64),
    }))
}

fn parse_field_at(
    reader: &mut dyn ReadSeek,
    hit: u64,
    file_len: u64,
    encrypted: bool,
) -> Result<Option<FieldInfo>, AppError> {
    let win_start = hit.saturating_sub(WINDOW_BEFORE);
    let win_end = hit.saturating_add(FIELD_WINDOW_AFTER).min(file_len);
    let window = read_window(reader, win_start, win_end)?;
    let rel_hit = (hit - win_start) as usize;
    if !window
        .get(rel_hit..)
        .is_some_and(|tail| tail.starts_with(b"/FT"))
    {
        return Ok(None);
    }
    // The value must be the name /Sig (not e.g. /FT /Tx).
    match parse_name_at(&window, rel_hit + 3) {
        Some((name, _)) if name == "Sig" => {}
        _ => return Ok(None),
    }
    let (dict_start, dict_end) = dict_region(&window, rel_hit);
    let region = &window[dict_start..dict_end];

    let mut value_obj = None;
    if let Some(after) = find_key(region, b"/V") {
        if let Some((obj, next)) = parse_uint_at(region, after) {
            if let Some((_, after_gen)) = parse_uint_at(region, next) {
                let r = skip_ws(region, after_gen);
                if region.get(r) == Some(&b'R')
                    && region.get(r + 1).is_none_or(|&ch| is_delimiter(ch))
                {
                    value_obj = u32::try_from(obj).ok();
                }
            }
        }
    }
    let has_appearance = find_key(region, b"/AP").is_some();
    Ok(Some(FieldInfo {
        value_obj,
        dict_range: (win_start + dict_start as u64, win_start + dict_end as u64),
        has_appearance,
        field_name: key_string(region, b"/T", encrypted),
    }))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::io::Cursor;

    /// Builds a synthetic signed PDF: signature dictionary object `sig_obj`
    /// with a `/Contents` hex placeholder, a signature field widget with an
    /// appearance, and a correctly patched `/ByteRange`. `tail` is appended
    /// after the signed region to emulate an incremental update.
    pub(crate) fn signed_pdf(signer: &[u8], contents_hex_len: usize, tail: &[u8]) -> Vec<u8> {
        let contents = "AB".repeat(contents_hex_len / 2);
        let mut doc = Vec::new();
        doc.extend_from_slice(b"%PDF-1.7\n");
        doc.extend_from_slice(b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [6 0 R] /SigFlags 3 >> >>\nendobj\n");
        doc.extend_from_slice(b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n");
        doc.extend_from_slice(b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Annots [6 0 R] >>\nendobj\n");
        // Signature dictionary with placeholder byte range, patched below.
        let sig_start = doc.len();
        doc.extend_from_slice(b"5 0 obj\n<< /Type /Sig /Filter /Adobe.PPKLite /SubFilter /adbe.pkcs7.detached /ByteRange [0 0000000000 0000000000 0000000000] /Contents <");
        let contents_start = doc.len() - 1; // position of '<'
        doc.extend_from_slice(contents.as_bytes());
        doc.extend_from_slice(b"> /Name (");
        doc.extend_from_slice(signer);
        doc.extend_from_slice(b") /M (D:20261220120000+08'00') /Reason (Approved) /Location (Shanghai) /ContactInfo (a@example.com) >>\nendobj\n");
        let _ = sig_start;
        doc.extend_from_slice(b"6 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Sig /T (Signature1) /V 5 0 R /Rect [10 10 210 60] /AP << /N 7 0 R >> /P 3 0 R >>\nendobj\n");
        doc.extend_from_slice(b"7 0 obj\n<< /Length 4 >>\nstream\nxxxx\nendstream\nendobj\n");
        doc.extend_from_slice(b"trailer\n<< /Root 1 0 R >>\n%%EOF\n");
        let signed_len = doc.len();
        // Patch /ByteRange in place with fixed-width numbers.
        let gap_start = contents_start as u64;
        let gap_end = gap_start + 2 + contents_hex_len as u64;
        let patched = format!(
            "/ByteRange [0 {:010} {:010} {:010}]",
            gap_start,
            gap_end,
            signed_len as u64 - gap_end
        );
        let br_pos = find_all(&doc, b"/ByteRange")[0];
        doc[br_pos..br_pos + patched.len()].copy_from_slice(patched.as_bytes());
        doc.extend_from_slice(tail);
        doc
    }

    fn scan(bytes: &[u8]) -> PdfSignatureInfo {
        scan_encrypted(bytes, false)
    }

    fn scan_encrypted(bytes: &[u8], encrypted: bool) -> PdfSignatureInfo {
        let mut cursor = Cursor::new(bytes.to_vec());
        scan_signatures(
            &mut cursor,
            bytes.len() as u64,
            encrypted,
            &CancelToken::new(),
        )
        .expect("scan")
    }

    #[test]
    fn extracts_signature_metadata_and_appearance() {
        let doc = signed_pdf(b"Zhang San", 8192, b"");
        let info = scan(&doc);
        assert_eq!(info.sig_flags, Some(3));
        assert!(!info.scan_truncated);
        assert_eq!(info.signatures.len(), 1);
        let sig = &info.signatures[0];
        assert_eq!(sig.signer_name.as_deref(), Some("Zhang San"));
        assert_eq!(sig.signing_time.as_deref(), Some("D:20261220120000+08'00'"));
        assert_eq!(sig.reason.as_deref(), Some("Approved"));
        assert_eq!(sig.location.as_deref(), Some("Shanghai"));
        assert_eq!(sig.contact_info.as_deref(), Some("a@example.com"));
        assert_eq!(sig.sub_filter.as_deref(), Some("adbe.pkcs7.detached"));
        assert_eq!(sig.contents_len, 4096);
        assert!(sig.covers_file_end);
        assert!(sig.has_appearance);
        assert_eq!(sig.field_name.as_deref(), Some("Signature1"));
        let range = sig.byte_range.as_ref().unwrap();
        assert_eq!(range[0], 0);
        assert_eq!(range[2] + range[3], doc.len() as u64);
    }

    #[test]
    fn appended_incremental_update_marks_not_covering_file_end() {
        let doc = signed_pdf(b"Zhang San", 4096, b"8 0 obj\n<< /X 1 >>\nendobj\n%%EOF\n");
        let info = scan(&doc);
        assert_eq!(info.signatures.len(), 1);
        assert!(!info.signatures[0].covers_file_end);
    }

    #[test]
    fn unsigned_pdf_reports_none() {
        let doc = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";
        let info = scan(doc);
        assert!(info.signatures.is_empty());
        assert_eq!(info.sig_flags, None);
        assert!(!info.scan_truncated);
    }

    #[test]
    fn lookalike_text_in_content_stream_is_rejected() {
        // Uncompressed content mentioning a byte range, but no /Contents
        // value sitting in the claimed gap.
        let mut doc = Vec::new();
        doc.extend_from_slice(b"%PDF-1.7\n4 0 obj\n<< /Length 120 >>\nstream\nBT (/Type /Sig /SubFilter /adbe.pkcs7.detached /ByteRange [0 10 5000 10] /Contents <ABCD>) Tj ET\nendstream\nendobj\n%%EOF\n");
        let info = scan(&doc);
        assert!(info.signatures.is_empty(), "{info:?}");
    }

    #[test]
    fn forged_byte_range_outside_file_is_rejected() {
        let mut doc = signed_pdf(b"Zhang San", 4096, b"");
        let br_pos = find_all(&doc, b"/ByteRange")[0];
        let forged = b"/ByteRange [0 0000000100 0000004200 9999999999]";
        doc[br_pos..br_pos + forged.len()].copy_from_slice(forged);
        let info = scan(&doc);
        assert!(info.signatures.is_empty(), "{info:?}");
    }

    #[test]
    fn encrypted_suppresses_strings_but_keeps_structure() {
        let doc = signed_pdf(b"Zhang San", 4096, b"");
        let info = scan_encrypted(&doc, true);
        assert_eq!(info.signatures.len(), 1);
        let sig = &info.signatures[0];
        assert_eq!(sig.signer_name, None);
        assert_eq!(sig.signing_time, None);
        assert_eq!(sig.reason, None);
        assert_eq!(sig.field_name, None);
        assert_eq!(sig.sub_filter.as_deref(), Some("adbe.pkcs7.detached"));
        assert_eq!(sig.contents_len, 2048);
    }

    #[test]
    fn utf16be_signer_name_decodes() {
        // "张三" as UTF-16BE with BOM inside a literal string; bytes are
        // written raw (no parens/backslash among them).
        let signer: &[u8] = &[0xFE, 0xFF, 0x5F, 0x20, 0x4E, 0x09];
        let doc = signed_pdf(signer, 4096, b"");
        let info = scan(&doc);
        assert_eq!(info.signatures.len(), 1);
        assert_eq!(info.signatures[0].signer_name.as_deref(), Some("张三"));
    }

    #[test]
    fn two_signatures_from_incremental_revisions_are_both_listed() {
        let first = signed_pdf(b"First", 4096, b"");
        // Second revision appended after the first, signing the whole file.
        let second = signed_pdf(b"Second", 4096, b"");
        // Rebase the second document's byte range onto the combined file.
        let mut combined = first.clone();
        let offset = combined.len() as u64;
        combined.extend_from_slice(&second);
        let br_positions = find_all(&combined, b"/ByteRange");
        assert_eq!(br_positions.len(), 2);
        let br_pos = br_positions[1];
        let contents_rel = find_all(&second, b"/Contents <")[0] + b"/Contents ".len();
        let gap_start = offset + contents_rel as u64;
        let gap_end = gap_start + 2 + 4096;
        let patched = format!(
            "/ByteRange [0 {:010} {:010} {:010}]",
            gap_start,
            gap_end,
            combined.len() as u64 - gap_end
        );
        combined[br_pos..br_pos + patched.len()].copy_from_slice(patched.as_bytes());
        let info = scan(&combined);
        assert_eq!(info.signatures.len(), 2, "{info:?}");
        assert_eq!(info.signatures[0].signer_name.as_deref(), Some("First"));
        assert!(!info.signatures[0].covers_file_end);
        assert_eq!(info.signatures[1].signer_name.as_deref(), Some("Second"));
        assert!(info.signatures[1].covers_file_end);
    }

    #[test]
    fn oversized_file_scan_is_truncated_head_and_tail() {
        let mut doc = signed_pdf(b"Zhang San", 4096, b"");
        // Pad the middle so head+tail windows at a small cap still see the
        // signature (it sits near the head) but the scan is flagged.
        let pad = vec![b' '; 200_000];
        doc.splice(20..20, pad);
        let mut cursor = Cursor::new(doc.clone());
        let info = scan_signatures_capped(
            &mut cursor,
            doc.len() as u64,
            false,
            &CancelToken::new(),
            64 * 1024,
        )
        .expect("scan");
        assert!(info.scan_truncated);
    }

    #[test]
    fn binary_stream_with_unclosed_parens_before_signature_does_not_drop_it() {
        let mut doc = signed_pdf(b"Alice", 4096, b"");
        let mut junk = b"4 0 obj\n<< /Length 2048 >>\nstream\n".to_vec();
        junk.extend(std::iter::repeat_n(b'(', 128));
        junk.extend(std::iter::repeat_n(0xABu8, 1900));
        junk.extend_from_slice(b"\nendstream\nendobj\n");
        let sig_pos = find_all(&doc, b"5 0 obj")[0];
        let mut patched = Vec::with_capacity(doc.len() + junk.len());
        patched.extend_from_slice(&doc[..sig_pos]);
        patched.extend_from_slice(&junk);
        patched.extend_from_slice(&doc[sig_pos..]);
        let delta = junk.len() as u64;
        let br_pos = find_all(&patched, b"/ByteRange")[0];
        let contents_pos = find_all(&patched, b"/Contents <")[0] + b"/Contents ".len();
        let gap_start = contents_pos as u64;
        let gap_end = gap_start + 2 + 4096;
        let br = format!(
            "/ByteRange [0 {:010} {:010} {:010}]",
            gap_start,
            gap_end,
            patched.len() as u64 - gap_end
        );
        patched[br_pos..br_pos + br.len()].copy_from_slice(br.as_bytes());
        let _ = delta;
        let info = scan(&patched);
        assert_eq!(info.signatures.len(), 1, "{info:?}");
        assert_eq!(info.signatures[0].signer_name.as_deref(), Some("Alice"));
        let _ = &mut doc;
    }

    #[test]
    fn nested_dict_before_byterange_and_ft_still_resolves_enclosing_dict() {
        let mut doc = Vec::new();
        doc.extend_from_slice(b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog /AcroForm 2 0 R >>\nendobj\n");
        doc.extend_from_slice(b"2 0 obj\n<< /SigFlags 3 /Fields [3 0 R] >>\nendobj\n");
        doc.extend_from_slice(
            b"3 0 obj\n<< /Type /Annot /AP << /N 9 0 R >> /FT /Sig /T (SigNested) /V 5 0 R >>\nendobj\n",
        );
        doc.extend_from_slice(
            b"5 0 obj\n<< /Type /Sig /Prop_Build << /Filter << /Name /Adobe.PPKLite >> >> /SubFilter /adbe.pkcs7.detached /ByteRange [0 ",
        );
        let br_patch = doc.len();
        doc.extend_from_slice(b"0000000000 0000000000 0000000000] /Name (Bob) /Contents <");
        let gap_start = (doc.len() - 1) as u64;
        doc.extend(std::iter::repeat_n(b'0', 2048));
        doc.push(b'>');
        let gap_end = doc.len() as u64;
        doc.extend_from_slice(b" >>\nendobj\n%%EOF\n");
        let nums = format!(
            "{:010} {:010} {:010}",
            gap_start,
            gap_end,
            doc.len() as u64 - gap_end
        );
        doc[br_patch..br_patch + nums.len()].copy_from_slice(nums.as_bytes());
        let info = scan(&doc);
        assert_eq!(info.signatures.len(), 1, "{info:?}");
        assert_eq!(info.signatures[0].signer_name.as_deref(), Some("Bob"));
        assert_eq!(info.signatures[0].field_name.as_deref(), Some("SigNested"));
        assert!(info.signatures[0].has_appearance);
    }

    #[test]
    fn encrypt_dict_suppresses_signature_strings_even_when_flag_is_false() {
        let mut doc = signed_pdf(b"SecretSigner", 4096, b"");
        let insert_at = find_all(&doc, b"5 0 obj")[0];
        let enc_obj = b"8 0 obj\n<< /Filter /Standard /V 2 >>\nendobj\n/Encrypt 8 0 R\n";
        doc.splice(insert_at..insert_at, enc_obj.iter().copied());
        let br_pos = find_all(&doc, b"/ByteRange")[0];
        let gap_start = (find_all(&doc, b"/Contents <")[0] + b"/Contents ".len()) as u64;
        let gap_end = gap_start + 2 + 4096;
        let br = format!(
            "/ByteRange [0 {:010} {:010} {:010}]",
            gap_start,
            gap_end,
            doc.len() as u64 - gap_end
        );
        doc[br_pos..br_pos + br.len()].copy_from_slice(br.as_bytes());
        let info = scan(&doc);
        assert_eq!(info.signatures.len(), 1, "{info:?}");
        assert_eq!(info.signatures[0].signer_name, None);
    }

    #[test]
    fn cancelled_scan_errors() {
        let doc = signed_pdf(b"Zhang San", 4096, b"");
        let cancel = CancelToken::new();
        cancel.cancel();
        let mut cursor = Cursor::new(doc.clone());
        let err =
            scan_signatures(&mut cursor, doc.len() as u64, false, &cancel).expect_err("cancelled");
        assert!(format!("{err:?}").contains("cancelled"));
    }
}
