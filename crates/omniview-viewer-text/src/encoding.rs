use chardetng::EncodingDetector;
use encoding_rs::Encoding;
use omniview_core::{AppError, CancelToken, ResourceHandle};
use std::borrow::Cow;
use std::io::{Read, SeekFrom};
use std::ops::ControlFlow;

pub const SUPPORTED_ENCODINGS: &[&str] = &[
    // Unicode
    "UTF-8",
    "UTF-16LE",
    "UTF-16BE",
    // East Asian (CJK)
    "GB18030",
    "GBK",
    "Big5",
    "Shift_JIS",
    "EUC-JP",
    "ISO-2022-JP",
    "EUC-KR",
    // Western European
    "windows-1252",
    "ISO-8859-15",
    "macintosh",
    // Central European & Baltic
    "windows-1250",
    "ISO-8859-2",
    "windows-1257",
    "ISO-8859-13",
    // Cyrillic
    "windows-1251",
    "KOI8-R",
    "KOI8-U",
    "ISO-8859-5",
    "IBM866",
    // Greek & Turkish
    "windows-1253",
    "ISO-8859-7",
    "windows-1254",
    // Middle East
    "windows-1256",
    "ISO-8859-6",
    "windows-1255",
    "ISO-8859-8",
    // Southeast Asian
    "windows-874",
    "windows-1258",
];

/// Detects the most likely character encoding from an initial sample (<= 64 KB).
pub fn detect_encoding(sample: &[u8]) -> &'static str {
    if sample.is_empty() {
        return "UTF-8";
    }

    if let Some((enc, _)) = Encoding::for_bom(sample) {
        return canonical_name(enc);
    }

    if is_valid_utf8_prefix(sample) {
        return "UTF-8";
    }

    let mut detector = EncodingDetector::new();
    detector.feed(sample, sample.len() < 64 * 1024);
    let enc = detector.guess(None, true);
    canonical_name(enc)
}

/// Multi-point encoding detection: when the initial 64 KiB head sample is pure ASCII
/// and the file is larger, inspects middle (32 KiB) and tail (32 KiB) windows so logs
/// with an ASCII header followed by GBK/Shift_JIS/UTF-8 payloads are classified accurately.
pub fn detect_encoding_from_handle(
    handle: &dyn ResourceHandle,
    head_sample: &[u8],
    file_size: Option<u64>,
) -> &'static str {
    if head_sample.is_empty() {
        return "UTF-8";
    }
    if Encoding::for_bom(head_sample).is_some() || head_sample.iter().any(|&b| b >= 0x80) {
        return detect_encoding(head_sample);
    }
    let total_size = file_size.or_else(|| handle.size_bytes()).unwrap_or(0);
    if total_size <= head_sample.len() as u64 {
        return "UTF-8";
    }
    let Ok(mut reader) = handle.open_seekable_reader() else {
        return "UTF-8";
    };

    const EXTRA_WINDOW_BYTES: usize = 32 * 1024;
    let head_len = head_sample.len() as u64;
    let tail_pos = total_size
        .saturating_sub(EXTRA_WINDOW_BYTES as u64)
        .max(head_len);
    let mid_pos = (total_size / 2).max(head_len);

    let mut windows: Vec<Vec<u8>> = Vec::with_capacity(2);
    if mid_pos < tail_pos {
        let len = (tail_pos - mid_pos).min(EXTRA_WINDOW_BYTES as u64) as usize;
        if let Some(buf) = read_window_at(reader.as_mut(), mid_pos, len) {
            if buf.iter().any(|&b| b >= 0x80) {
                windows.push(buf);
            }
        }
    }
    if tail_pos < total_size {
        let len = (total_size - tail_pos).min(EXTRA_WINDOW_BYTES as u64) as usize;
        if let Some(buf) = read_window_at(reader.as_mut(), tail_pos, len) {
            if buf.iter().any(|&b| b >= 0x80) {
                windows.push(buf);
            }
        }
    }

    if windows.is_empty() {
        return "UTF-8";
    }
    if windows
        .iter()
        .all(|w| is_valid_utf8_prefix(trim_utf8_leading_continuations(w)))
    {
        return "UTF-8";
    }

    let mut detector = EncodingDetector::new();
    detector.feed(head_sample, false);
    for (idx, win) in windows.iter().enumerate() {
        let is_last = idx + 1 == windows.len();
        detector.feed(win, is_last);
    }
    canonical_name(detector.guess(None, true))
}

fn read_window_at(
    reader: &mut dyn omniview_core::ReadSeek,
    offset: u64,
    len: usize,
) -> Option<Vec<u8>> {
    if len == 0 {
        return None;
    }
    reader.seek(SeekFrom::Start(offset)).ok()?;
    let mut buf = vec![0u8; len];
    let mut total = 0usize;
    while total < len {
        let n = reader.read(&mut buf[total..]).ok()?;
        if n == 0 {
            break;
        }
        total += n;
    }
    buf.truncate(total);
    if buf.is_empty() {
        None
    } else {
        Some(buf)
    }
}

fn trim_utf8_leading_continuations(sample: &[u8]) -> &[u8] {
    let mut skip = 0usize;
    let limit = sample.len().min(3);
    while skip < limit && (sample[skip] & 0xC0) == 0x80 {
        skip += 1;
    }
    &sample[skip..]
}

fn is_valid_utf8_prefix(sample: &[u8]) -> bool {
    match std::str::from_utf8(sample) {
        Ok(_) => true,
        Err(err) => err.error_len().is_none() && err.valid_up_to() + 4 >= sample.len(),
    }
}

pub fn normalize_encoding_name(name: &str) -> Option<&'static Encoding> {
    Encoding::for_label(name.trim().as_bytes())
}

/// Resolves an encoding name chosen by the user (preserving explicit entries such as "GBK"
/// vs "GB18030" from `SUPPORTED_ENCODINGS`) or falls back to the canonical WHATWG name.
pub fn canonical_selected_name(requested: &str, enc: &'static Encoding) -> String {
    let trimmed = requested.trim();
    if let Some(&listed) = SUPPORTED_ENCODINGS
        .iter()
        .find(|&&item| item.eq_ignore_ascii_case(trimmed))
    {
        return listed.to_string();
    }
    canonical_name(enc).to_string()
}

fn canonical_name(enc: &'static Encoding) -> &'static str {
    match enc.name() {
        "UTF-8" => "UTF-8",
        "UTF-16LE" => "UTF-16LE",
        "UTF-16BE" => "UTF-16BE",
        "GBK" | "gb18030" => "GB18030",
        "Shift_JIS" => "Shift_JIS",
        "EUC-KR" => "EUC-KR",
        _ => enc.name(),
    }
}

pub fn resolve_encoding(encoding_name: &str) -> &'static Encoding {
    normalize_encoding_name(encoding_name).unwrap_or(encoding_rs::UTF_8)
}

/// Decodes raw bytes into UTF-8 using the pre-resolved encoding, borrowing directly for valid UTF-8.
pub fn decode_bytes_cow<'a>(
    bytes: &'a [u8],
    enc: &'static Encoding,
    at_file_start: bool,
) -> std::borrow::Cow<'a, str> {
    let sliced = if at_file_start {
        if enc == encoding_rs::UTF_8 && bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
            &bytes[3..]
        } else if (enc == encoding_rs::UTF_16LE && bytes.starts_with(&[0xFF, 0xFE]))
            || (enc == encoding_rs::UTF_16BE && bytes.starts_with(&[0xFE, 0xFF]))
        {
            &bytes[2..]
        } else {
            bytes
        }
    } else {
        bytes
    };

    if enc == encoding_rs::UTF_8 {
        if let Ok(utf8) = std::str::from_utf8(sliced) {
            return std::borrow::Cow::Borrowed(utf8);
        }
    }

    let (decoded, _) = enc.decode_without_bom_handling(sliced);
    decoded
}

/// Decodes raw bytes into UTF-8 using the selected encoding, optionally stripping a leading BOM.
pub fn decode_bytes(bytes: &[u8], encoding_name: &str, at_file_start: bool) -> String {
    let enc = resolve_encoding(encoding_name);
    decode_bytes_cow(bytes, enc, at_file_start).into_owned()
}

pub struct LineSegment<'a> {
    pub line_start_offset: u64,
    pub segment_start_offset: u64,
    pub line_utf8_offset: usize,
    pub next_offset: u64,
    pub text: Cow<'a, str>,
    pub is_first: bool,
    pub is_last: bool,
}

#[inline]
fn strip_ascii_cr(slice: &[u8]) -> &[u8] {
    if slice.last() == Some(&b'\r') {
        &slice[..slice.len() - 1]
    } else {
        slice
    }
}

#[inline]
fn utf8_complete_prefix_len(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(err) if err.error_len().is_none() => err.valid_up_to(),
        Err(_) => bytes.len(),
    }
}

#[inline]
fn align_overlap_start(buf: &[u8], target: usize, enc: &'static Encoding) -> usize {
    if target >= buf.len() {
        return buf.len();
    }
    if enc == encoding_rs::UTF_8 {
        let mut idx = target;
        let limit = (target + 3).min(buf.len());
        while idx < limit && (buf[idx] & 0xC0) == 0x80 {
            idx += 1;
        }
        return idx;
    }
    target
}

/// Streams a byte-oriented (UTF-8 / single-byte / legacy multi-byte) reader in bounded 256 KiB chunks.
/// Lines exceeding `max_line_bytes` are streamed in overlapping windows when `overlap_bytes > 0`,
/// or capped at `max_line_bytes` when `overlap_bytes == 0`.
#[allow(clippy::too_many_arguments)]
pub fn stream_byte_lines<F>(
    reader: &mut dyn Read,
    encoding: &str,
    start_offset: u64,
    max_bytes: Option<u64>,
    emit_trailing_eof: bool,
    max_line_bytes: usize,
    overlap_bytes: usize,
    cancel: &CancelToken,
    mut on_segment: F,
) -> Result<(u64, bool), AppError>
where
    F: FnMut(LineSegment<'_>) -> Result<ControlFlow<()>, AppError>,
{
    const CHUNK_BYTES: usize = 256 * 1024;
    let resolved_enc = resolve_encoding(encoding);
    let max_line = max_line_bytes.max(128);
    let overlap = overlap_bytes.min(max_line / 2);

    let mut buf = vec![0u8; CHUNK_BYTES];
    let mut carry: Vec<u8> = Vec::new();
    let mut bytes_read_total = 0u64;
    let mut file_offset = start_offset;
    let mut line_start_offset = start_offset;
    let mut segment_start_offset = start_offset;
    let mut line_utf8_offset = 0usize;
    let mut line_is_first = true;
    let mut line_capped = false;
    let mut at_file_start = start_offset == 0;
    let mut reached_eof = false;

    loop {
        if cancel.is_cancelled() {
            break;
        }
        let max_read = match max_bytes {
            Some(limit) => {
                if bytes_read_total >= limit {
                    break;
                }
                ((limit - bytes_read_total) as usize).min(buf.len())
            }
            None => buf.len(),
        };
        if max_read == 0 {
            break;
        }
        let n = reader
            .read(&mut buf[..max_read])
            .map_err(|e| AppError::internal(format!("byte stream read: {e}")))?;
        bytes_read_total += n as u64;
        if n == 0 {
            reached_eof = true;
            if emit_trailing_eof && (!carry.is_empty() || !line_is_first) {
                let slice = strip_ascii_cr(&carry);
                let decoded = decode_bytes_cow(slice, resolved_enc, at_file_start);
                let _ = on_segment(LineSegment {
                    line_start_offset,
                    segment_start_offset,
                    line_utf8_offset,
                    next_offset: file_offset,
                    text: decoded,
                    is_first: line_is_first,
                    is_last: true,
                })?;
            }
            break;
        }

        let chunk = &buf[..n];
        let mut cursor = 0usize;
        let mut stopped = false;

        while let Some(rel) = memchr::memchr(b'\n', &chunk[cursor..]) {
            let nl_pos = cursor + rel;
            let next_off = file_offset + (nl_pos + 1) as u64;
            if line_capped {
                let flow = on_segment(LineSegment {
                    line_start_offset,
                    segment_start_offset: next_off,
                    line_utf8_offset,
                    next_offset: next_off,
                    text: Cow::Borrowed(""),
                    is_first: false,
                    is_last: true,
                })?;
                carry.clear();
                line_is_first = true;
                line_capped = false;
                at_file_start = false;
                line_start_offset = next_off;
                segment_start_offset = next_off;
                line_utf8_offset = 0;
                cursor = nl_pos + 1;
                if matches!(flow, ControlFlow::Break(())) {
                    stopped = true;
                    file_offset = next_off;
                    break;
                }
                continue;
            }

            let seg_text = if carry.is_empty() {
                let slice = strip_ascii_cr(&chunk[cursor..nl_pos]);
                decode_bytes_cow(slice, resolved_enc, at_file_start)
            } else {
                let take = (nl_pos - cursor).min(max_line.saturating_sub(carry.len()));
                carry.extend_from_slice(&chunk[cursor..cursor + take]);
                let slice = strip_ascii_cr(&carry);
                let owned = decode_bytes_cow(slice, resolved_enc, at_file_start).into_owned();
                carry.clear();
                Cow::Owned(owned)
            };

            let flow = on_segment(LineSegment {
                line_start_offset,
                segment_start_offset,
                line_utf8_offset,
                next_offset: next_off,
                text: seg_text,
                is_first: line_is_first,
                is_last: true,
            })?;
            line_is_first = true;
            line_capped = false;
            at_file_start = false;
            line_start_offset = next_off;
            segment_start_offset = next_off;
            line_utf8_offset = 0;
            cursor = nl_pos + 1;
            if matches!(flow, ControlFlow::Break(())) {
                stopped = true;
                file_offset = next_off;
                break;
            }
        }
        if stopped {
            break;
        }

        if cursor < chunk.len() && !line_capped {
            let mut rem_start = cursor;
            while rem_start < chunk.len() {
                let space_left = max_line.saturating_sub(carry.len());
                let take = (chunk.len() - rem_start).min(space_left);
                carry.extend_from_slice(&chunk[rem_start..rem_start + take]);
                rem_start += take;

                if carry.len() >= max_line {
                    if overlap == 0 {
                        line_capped = true;
                        break;
                    }
                    let emit_end = if resolved_enc == encoding_rs::UTF_8 {
                        utf8_complete_prefix_len(&carry)
                    } else {
                        carry.len()
                    };
                    let split_target = emit_end.saturating_sub(overlap);
                    let split_at =
                        align_overlap_start(&carry, split_target, resolved_enc).min(emit_end);
                    let decoded = decode_bytes_cow(&carry[..emit_end], resolved_enc, at_file_start);
                    let advance_utf8 =
                        decode_bytes_cow(&carry[..split_at], resolved_enc, at_file_start).len();
                    let cur_off = file_offset + rem_start as u64;
                    let flow = on_segment(LineSegment {
                        line_start_offset,
                        segment_start_offset,
                        line_utf8_offset,
                        next_offset: cur_off,
                        text: decoded,
                        is_first: line_is_first,
                        is_last: false,
                    })?;
                    line_is_first = false;
                    at_file_start = false;
                    line_utf8_offset += advance_utf8;
                    let retained = carry[split_at..].to_vec();
                    segment_start_offset = cur_off.saturating_sub(retained.len() as u64);
                    carry = retained;
                    if matches!(flow, ControlFlow::Break(())) {
                        stopped = true;
                        file_offset = cur_off;
                        break;
                    }
                }
            }
            if stopped {
                break;
            }
        }
        file_offset += n as u64;
    }

    Ok((file_offset, reached_eof))
}

/// Streams a UTF-16LE or UTF-16BE reader in bounded 256 KiB chunks without `read_to_end`.
/// Lines exceeding `max_line_bytes` are emitted as overlapping segments (`is_first` / `is_last`)
/// when `overlap_bytes > 0`, or truncated at `max_line_bytes` when `overlap_bytes == 0`.
#[allow(clippy::too_many_arguments)]
pub fn stream_utf16_lines<F>(
    reader: &mut dyn Read,
    encoding: &str,
    start_offset: u64,
    max_bytes: Option<u64>,
    max_line_bytes: usize,
    overlap_bytes: usize,
    cancel: &CancelToken,
    mut on_segment: F,
) -> Result<(u64, bool), AppError>
where
    F: FnMut(LineSegment<'_>) -> Result<ControlFlow<()>, AppError>,
{
    const CHUNK_BYTES: usize = 256 * 1024;
    let resolved_enc = resolve_encoding(encoding);
    let is_be = encoding.eq_ignore_ascii_case("UTF-16BE");
    let max_line = (max_line_bytes.max(64)) & !1;
    let overlap = (overlap_bytes.min(max_line / 2)) & !1;

    let mut buf = vec![0u8; CHUNK_BYTES];
    let mut carry: Vec<u8> = Vec::new();
    let mut pending_byte: Option<u8> = None;
    let mut bytes_read_total = 0u64;
    let mut file_offset = start_offset;
    let mut line_start_offset = start_offset;
    let mut segment_start_offset = start_offset;
    let mut line_utf8_offset = 0usize;
    let mut line_is_first = true;
    let mut line_capped = false;
    let mut at_file_start = start_offset == 0;
    let mut reached_eof = false;

    loop {
        if cancel.is_cancelled() {
            break;
        }
        let allowed = match max_bytes {
            Some(limit) => {
                if bytes_read_total >= limit {
                    break;
                }
                (limit - bytes_read_total) as usize
            }
            None => usize::MAX,
        };
        let start_idx = if let Some(b) = pending_byte.take() {
            buf[0] = b;
            1
        } else {
            0
        };
        let max_read = (buf.len() - start_idx).min(allowed);
        if max_read == 0 {
            break;
        }
        let n = reader
            .read(&mut buf[start_idx..start_idx + max_read])
            .map_err(|e| AppError::internal(format!("utf16 stream read: {e}")))?;
        bytes_read_total += n as u64;
        let total = start_idx + n;
        if n == 0 {
            reached_eof = true;
            if total > 0 && !line_capped {
                let take = total.min(max_line.saturating_sub(carry.len()));
                carry.extend_from_slice(&buf[..take]);
            }
            if !carry.is_empty() || !line_is_first {
                let decoded = decode_bytes_cow(&carry, resolved_enc, at_file_start);
                let clean = Cow::Owned(
                    decoded
                        .as_ref()
                        .strip_suffix('\r')
                        .unwrap_or(decoded.as_ref())
                        .to_string(),
                );
                let end_off = file_offset + total as u64;
                let _ = on_segment(LineSegment {
                    line_start_offset,
                    segment_start_offset,
                    line_utf8_offset,
                    next_offset: end_off,
                    text: clean,
                    is_first: line_is_first,
                    is_last: true,
                })?;
                file_offset = end_off;
            }
            break;
        }

        let even_len = total & !1;
        if total > even_len {
            pending_byte = Some(buf[even_len]);
        }
        let chunk = &buf[..even_len];
        let mut cursor = 0usize;
        let mut i = 0usize;
        let mut stopped = false;

        while i + 1 < chunk.len() {
            let is_nl = if is_be {
                chunk[i] == 0 && chunk[i + 1] == b'\n'
            } else {
                chunk[i] == b'\n' && chunk[i + 1] == 0
            };
            if is_nl {
                let next_off = file_offset + (i + 2 - start_idx) as u64;
                if line_capped {
                    let flow = on_segment(LineSegment {
                        line_start_offset,
                        segment_start_offset: next_off,
                        line_utf8_offset,
                        next_offset: next_off,
                        text: Cow::Borrowed(""),
                        is_first: false,
                        is_last: true,
                    })?;
                    carry.clear();
                    line_is_first = true;
                    line_capped = false;
                    at_file_start = false;
                    line_start_offset = next_off;
                    segment_start_offset = next_off;
                    line_utf8_offset = 0;
                    cursor = i + 2;
                    i += 2;
                    if matches!(flow, ControlFlow::Break(())) {
                        stopped = true;
                        file_offset = next_off;
                        break;
                    }
                    continue;
                }

                let slice_end = i;
                let seg_text = if carry.is_empty() {
                    let raw = strip_utf16_cr(&chunk[cursor..slice_end], is_be);
                    decode_bytes_cow(raw, resolved_enc, at_file_start)
                } else {
                    let take = (slice_end - cursor).min(max_line.saturating_sub(carry.len()));
                    carry.extend_from_slice(&chunk[cursor..cursor + take]);
                    let raw = strip_utf16_cr(&carry, is_be);
                    let owned = decode_bytes_cow(raw, resolved_enc, at_file_start).into_owned();
                    carry.clear();
                    Cow::Owned(owned)
                };
                let flow = on_segment(LineSegment {
                    line_start_offset,
                    segment_start_offset,
                    line_utf8_offset,
                    next_offset: next_off,
                    text: seg_text,
                    is_first: line_is_first,
                    is_last: true,
                })?;
                line_is_first = true;
                line_capped = false;
                at_file_start = false;
                line_start_offset = next_off;
                segment_start_offset = next_off;
                line_utf8_offset = 0;
                cursor = i + 2;
                i += 2;
                if matches!(flow, ControlFlow::Break(())) {
                    stopped = true;
                    file_offset = next_off;
                    break;
                }
                continue;
            }
            i += 2;
        }
        if stopped {
            break;
        }

        if cursor < chunk.len() && !line_capped {
            let mut rem_start = cursor;
            while rem_start < chunk.len() {
                let space_left = max_line.saturating_sub(carry.len());
                let take = (chunk.len() - rem_start).min(space_left);
                carry.extend_from_slice(&chunk[rem_start..rem_start + take]);
                rem_start += take;

                if carry.len() >= max_line {
                    if overlap == 0 {
                        line_capped = true;
                        break;
                    }
                    // Emit current window and retain aligned overlap tail for long-line streaming.
                    let mut split_at = carry.len().saturating_sub(overlap) & !1;
                    if split_at + 1 < carry.len()
                        && is_utf16_low_surrogate(&carry[split_at..split_at + 2], is_be)
                    {
                        split_at = split_at.saturating_sub(2);
                    }
                    let emit_end = carry.len();
                    let decoded = decode_bytes_cow(&carry[..emit_end], resolved_enc, at_file_start);
                    let advance_utf8 =
                        decode_bytes_cow(&carry[..split_at], resolved_enc, at_file_start).len();
                    let cur_off = (file_offset + rem_start as u64).saturating_sub(start_idx as u64);
                    let flow = on_segment(LineSegment {
                        line_start_offset,
                        segment_start_offset,
                        line_utf8_offset,
                        next_offset: cur_off,
                        text: decoded,
                        is_first: line_is_first,
                        is_last: false,
                    })?;
                    line_is_first = false;
                    at_file_start = false;
                    line_utf8_offset += advance_utf8;
                    let retained = carry[split_at..].to_vec();
                    segment_start_offset = cur_off.saturating_sub(retained.len() as u64);
                    carry = retained;
                    if matches!(flow, ControlFlow::Break(())) {
                        stopped = true;
                        file_offset = cur_off;
                        break;
                    }
                }
            }
            if stopped {
                break;
            }
        }
        file_offset += (even_len - start_idx) as u64;
    }

    Ok((file_offset, reached_eof))
}

#[inline]
fn strip_utf16_cr(slice: &[u8], is_be: bool) -> &[u8] {
    if slice.len() >= 2 {
        let last = &slice[slice.len() - 2..];
        let is_cr = if is_be {
            last == [0, b'\r']
        } else {
            last == [b'\r', 0]
        };
        if is_cr {
            return &slice[..slice.len() - 2];
        }
    }
    slice
}

#[inline]
fn is_utf16_low_surrogate(pair: &[u8], is_be: bool) -> bool {
    if pair.len() < 2 {
        return false;
    }
    let unit = if is_be {
        u16::from_be_bytes([pair[0], pair[1]])
    } else {
        u16::from_le_bytes([pair[0], pair[1]])
    };
    (0xDC00..=0xDFFF).contains(&unit)
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ReadSeek, ResourceUri};
    use std::io::Cursor;
    use std::path::Path;

    struct MemHandle {
        uri: ResourceUri,
        bytes: Vec<u8>,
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
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.bytes.clone())))
        }
    }

    #[test]
    fn multipoint_detection_catches_trailing_gbk_after_80kib_ascii_prefix() {
        let mut raw = vec![b'A'; 80 * 1024];
        let (gbk_bytes, _, _) =
            encoding_rs::GB18030.encode("日志结尾出现中文错误信息：数据库连接超时\n日志结束\n");
        for _ in 0..20 {
            raw.extend_from_slice(&gbk_bytes);
        }
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/logs/ascii_head_gbk_tail.log").unwrap(),
            bytes: raw.clone(),
        };
        let head = &raw[..64 * 1024];
        assert_eq!(detect_encoding(head), "UTF-8");
        assert_eq!(
            detect_encoding_from_handle(&handle, head, Some(raw.len() as u64)),
            "GB18030"
        );
    }

    #[test]
    fn multipoint_detection_preserves_utf8_with_trailing_multibyte_chars() {
        let mut raw = vec![b'B'; 80 * 1024];
        for _ in 0..20 {
            raw.extend_from_slice("日志结尾正常UTF8文本\n".as_bytes());
        }
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/logs/ascii_head_utf8_tail.log").unwrap(),
            bytes: raw.clone(),
        };
        let head = &raw[..64 * 1024];
        assert_eq!(
            detect_encoding_from_handle(&handle, head, Some(raw.len() as u64)),
            "UTF-8"
        );
    }
}
