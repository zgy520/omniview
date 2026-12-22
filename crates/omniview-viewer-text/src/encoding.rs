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

/// BOM-less UTF-16 heuristic: ASCII-heavy UTF-16 has a NUL in almost every second byte.
/// Returns the encoding when one parity is overwhelmingly NUL and the other mostly printable.
fn detect_bomless_utf16(sample: &[u8]) -> Option<&'static str> {
    let pairs = sample.len() / 2;
    if pairs < 16 {
        return None;
    }
    let (mut even_nul, mut odd_nul, mut even_print, mut odd_print) = (0usize, 0, 0, 0);
    for i in 0..pairs {
        let (a, b) = (sample[2 * i], sample[2 * i + 1]);
        even_nul += usize::from(a == 0);
        odd_nul += usize::from(b == 0);
        even_print += usize::from(
            a.is_ascii_graphic() || a == b' ' || a == b'\n' || a == b'\r' || a == b'\t',
        );
        odd_print += usize::from(
            b.is_ascii_graphic() || b == b' ' || b == b'\n' || b == b'\r' || b == b'\t',
        );
    }
    // LE: low byte printable, high byte NUL. BE: the reverse.
    if odd_nul * 10 >= pairs * 9 && even_print * 10 >= pairs * 7 {
        return Some("UTF-16LE");
    }
    if even_nul * 10 >= pairs * 9 && odd_print * 10 >= pairs * 7 {
        return Some("UTF-16BE");
    }
    None
}

/// Multi-point encoding detection. Beyond the 64 KiB head sample, quarter / half /
/// three-quarter / tail windows (16 KiB each) are inspected whenever the file is larger
/// than the head, so logs with an ASCII (or UTF-8) header followed by a GBK/Shift_JIS
/// payload — or the reverse — are classified from the whole file, not just its head.
pub fn detect_encoding_from_handle(
    handle: &dyn ResourceHandle,
    head_sample: &[u8],
    file_size: Option<u64>,
) -> &'static str {
    if head_sample.is_empty() {
        return "UTF-8";
    }
    if Encoding::for_bom(head_sample).is_some() {
        return detect_encoding(head_sample);
    }
    if let Some(utf16) = detect_bomless_utf16(head_sample) {
        return utf16;
    }
    let total_size = file_size.or_else(|| handle.size_bytes()).unwrap_or(0);
    if total_size <= head_sample.len() as u64 {
        return detect_encoding(head_sample);
    }
    let Ok(mut reader) = handle.open_seekable_reader() else {
        return detect_encoding(head_sample);
    };

    const EXTRA_WINDOW_BYTES: usize = 16 * 1024;
    let head_len = head_sample.len() as u64;
    let mut positions: Vec<u64> = [total_size / 4, total_size / 2, total_size * 3 / 4]
        .into_iter()
        .filter(|&pos| pos >= head_len)
        .collect();
    let tail_pos = total_size.saturating_sub(EXTRA_WINDOW_BYTES as u64);
    if tail_pos >= head_len {
        positions.push(tail_pos);
    }
    positions.sort_unstable();
    positions.dedup();

    let mut windows: Vec<Vec<u8>> = Vec::new();
    for pos in positions {
        let len = (total_size - pos).min(EXTRA_WINDOW_BYTES as u64) as usize;
        if let Some(buf) = read_window_at(reader.as_mut(), pos, len) {
            if buf.iter().any(|&b| b >= 0x80) {
                windows.push(buf);
            }
        }
    }

    let head_has_high = head_sample.iter().any(|&b| b >= 0x80);
    if windows.is_empty() {
        return detect_encoding(head_sample);
    }
    let head_utf8 = !head_has_high || is_valid_utf8_prefix(head_sample);
    if head_utf8
        && windows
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
    decode_bytes_cow_with_errors(bytes, enc, at_file_start).0
}

/// Like [`decode_bytes_cow`], also reporting whether decoding replaced any invalid
/// byte sequences (callers mapping decoded offsets back to raw bytes need this:
/// re-encoding a replacement character does not reproduce the original bytes).
pub fn decode_bytes_cow_with_errors<'a>(
    bytes: &'a [u8],
    enc: &'static Encoding,
    at_file_start: bool,
) -> (std::borrow::Cow<'a, str>, bool) {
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
            return (std::borrow::Cow::Borrowed(utf8), false);
        }
    }
    // Pure-ASCII lines in ASCII-compatible encodings decode to themselves;
    // borrow instead of allocating per line (LOG-14). UTF-16 and the
    // stateful ISO-2022-JP are excluded.
    if enc != encoding_rs::UTF_16LE
        && enc != encoding_rs::UTF_16BE
        && enc != encoding_rs::ISO_2022_JP
        && sliced.is_ascii()
    {
        // ASCII is valid UTF-8.
        return (
            std::borrow::Cow::Borrowed(std::str::from_utf8(sliced).unwrap_or("")),
            false,
        );
    }

    let (decoded, had_errors) = enc.decode_without_bom_handling(sliced);
    (decoded, had_errors)
}

/// Decodes raw bytes into UTF-8 using the selected encoding, optionally stripping a leading BOM.
pub fn decode_bytes(bytes: &[u8], encoding_name: &str, at_file_start: bool) -> String {
    let enc = resolve_encoding(encoding_name);
    decode_bytes_cow(bytes, enc, at_file_start).into_owned()
}

pub(crate) fn is_gb_multibyte(enc: &'static Encoding) -> bool {
    enc == encoding_rs::GBK || enc == encoding_rs::GB18030
}

/// Starting at a known boundary, consume an independently decodable group. Both labels
/// use the GB18030 decoder. Keep malformed lookahead/replayed ASCII together: decoding
/// [lead, digit] as EOF is different from decoding it before '!'. Supply three bytes of
/// lookahead beyond an artificial cut; a short final slice ends at the actual line end.
pub(crate) fn gb_restart_len(bytes: &[u8]) -> usize {
    match bytes {
        [0x81..=0xfe, b'0'..=b'9', 0x81..=0xfe, ..] => bytes.len().min(4),
        [0x81..=0xfe, b'0'..=b'9', ..] => bytes.len().min(3),
        [0x81..=0xfe, ..] => bytes.len().min(2),
        _ => 1,
    }
}

pub(crate) fn gb_floor(bytes: &[u8], limit: usize) -> usize {
    let limit = limit.min(bytes.len());
    // The next restart point from any byte is at most three bytes ahead. If all four
    // possible starts in a short suffix converge on the same cut, that cut is proven
    // without walking the rest of the block. Runs of ambiguous high bytes fall back to
    // the known boundary at offset zero; valid-looking output alone is never evidence.
    if limit >= 128 {
        let base = limit - 48;
        let floor_from = |start| start + gb_floor_sequential(&bytes[start..], limit - start);
        let candidate = floor_from(base);
        if (1..4).all(|i| floor_from(base + i) == candidate) {
            return candidate;
        }
    }
    gb_floor_sequential(bytes, limit)
}

fn gb_floor_sequential(bytes: &[u8], limit: usize) -> usize {
    let mut pos = 0;
    while pos < limit {
        let next = pos + gb_restart_len(&bytes[pos..]);
        if next > limit {
            break;
        }
        pos = next;
    }
    pos
}

/// Bytes belonging to the next emitted scalar (including a genuine replacement). On
/// malformed four-byte sequences the decoder reprocesses the digit and subsequent bytes.
/// The Unicode value and its UTF-16 length come from encoding_rs, not a second mapping table.
fn gb_scalar_len(bytes: &[u8]) -> usize {
    match bytes {
        [0x81..=0xfe, b'0'..=b'9', third, ..] if !(0x81..=0xfe).contains(third) => 1,
        [0x81..=0xfe, b'0'..=b'9', _, fourth, ..] if !fourth.is_ascii_digit() => 1,
        [0x81..=0xfe, 0..=0x2f | 0x3a..=0x3f | 0x7f, ..] => 1,
        _ => gb_restart_len(bytes),
    }
}

pub(crate) fn gb_highlight(raw: &[u8], text: &str, start: usize, end: usize) -> Option<[usize; 2]> {
    if start >= end {
        return None;
    }
    let (mut byte, mut utf16, mut from) = (0, 0, None);
    for ch in text.chars() {
        let next = byte + gb_scalar_len(&raw[byte..]);
        if next > start && from.is_none() {
            from = Some(utf16);
        }
        utf16 += ch.len_utf16();
        if next >= end {
            return from.map(|s| [s, utf16]);
        }
        byte = next;
    }
    None
}

pub struct LineSegment<'a> {
    pub line_start_offset: u64,
    pub segment_start_offset: u64,
    pub line_utf8_offset: usize,
    pub next_offset: u64,
    pub text: Cow<'a, str>,
    /// Raw bytes `text` was decoded from (may include a BOM on the first segment and
    /// a trailing CR; empty for the synthetic end-of-capped-line segment).
    pub raw: &'a [u8],
    pub is_first: bool,
    pub is_last: bool,
    /// The line exceeded the scan window: this segment is one window of a longer line
    /// (or the empty terminator of a capped line), so per-segment matching is partial
    /// and must never be reported as a complete scan of the line.
    pub partial: bool,
    /// Decoding replaced invalid byte sequences in this segment.
    pub had_decode_errors: bool,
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
fn align_utf8_end(buf: &[u8], start: usize, end: usize) -> usize {
    if end <= start + 1 || end >= buf.len() {
        return end;
    }
    let mut lead = end - 1;
    let floor = start.max(end.saturating_sub(4));
    while lead > floor && (buf[lead] & 0xC0) == 0x80 {
        lead -= 1;
    }
    let first = buf[lead];
    let expected = if first < 0x80 {
        1
    } else if (0xC2..=0xDF).contains(&first) {
        2
    } else if (0xE0..=0xEF).contains(&first) {
        3
    } else if (0xF0..=0xF4).contains(&first) {
        4
    } else {
        1
    };
    if end - lead < expected && lead > start {
        lead
    } else {
        end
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
    let mut line_windowed = false;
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
                let (decoded, had_errors) =
                    decode_bytes_cow_with_errors(slice, resolved_enc, at_file_start);
                let _ = on_segment(LineSegment {
                    line_start_offset,
                    segment_start_offset,
                    line_utf8_offset,
                    next_offset: file_offset,
                    text: decoded,
                    raw: slice,
                    is_first: line_is_first,
                    is_last: true,
                    partial: line_windowed || line_capped,
                    had_decode_errors: had_errors,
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
                    raw: &[],
                    is_first: false,
                    is_last: true,
                    partial: true,
                    had_decode_errors: false,
                })?;
                carry.clear();
                line_is_first = true;
                line_capped = false;
                line_windowed = false;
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

            if carry.len() + (nl_pos - cursor) > max_line {
                // Whole line is in hand but exceeds the window cap: emit it in
                // overlapping windows (or first window + terminator when overlap
                // is 0) instead of one oversized segment.
                let mut combined = std::mem::take(&mut carry);
                combined.extend_from_slice(&chunk[cursor..nl_pos]);
                let combined = strip_ascii_cr(&combined).to_vec();
                let mut start = 0usize;
                let mut first = line_is_first;
                let mut utf8_off = line_utf8_offset;
                let mut seg_start_off = segment_start_offset;
                let mut flow;
                loop {
                    let raw_end = (start + max_line).min(combined.len());
                    let end = if resolved_enc == encoding_rs::UTF_8 {
                        align_utf8_end(&combined, start, raw_end)
                    } else {
                        raw_end
                    };
                    let is_last = end >= combined.len() || overlap == 0;
                    let strip_bom = at_file_start && start == 0 && line_is_first;
                    let (decoded, had_errors) = decode_bytes_cow_with_errors(
                        &combined[start..end],
                        resolved_enc,
                        strip_bom,
                    );
                    flow = on_segment(LineSegment {
                        line_start_offset,
                        segment_start_offset: seg_start_off,
                        line_utf8_offset: utf8_off,
                        next_offset: next_off,
                        text: decoded,
                        raw: &combined[start..end],
                        is_first: first,
                        is_last,
                        partial: true,
                        had_decode_errors: had_errors,
                    })?;
                    first = false;
                    if is_last || matches!(flow, ControlFlow::Break(())) {
                        break;
                    }
                    let split =
                        align_overlap_start(&combined, end.saturating_sub(overlap), resolved_enc)
                            .max(start + 1);
                    utf8_off +=
                        decode_bytes_cow(&combined[start..split], resolved_enc, strip_bom).len();
                    seg_start_off += (split - start) as u64;
                    start = split;
                }
                line_is_first = true;
                line_capped = false;
                line_windowed = false;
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

            let mut seg_partial = line_windowed;
            let from_carry = !carry.is_empty();
            let (seg_text, seg_raw, seg_errors): (Cow<'_, str>, &[u8], bool) = if !from_carry {
                let slice = strip_ascii_cr(&chunk[cursor..nl_pos]);
                let (text, errors) =
                    decode_bytes_cow_with_errors(slice, resolved_enc, at_file_start);
                (text, slice, errors)
            } else {
                let take = (nl_pos - cursor).min(max_line.saturating_sub(carry.len()));
                if take < nl_pos - cursor {
                    seg_partial = true;
                }
                carry.extend_from_slice(&chunk[cursor..cursor + take]);
                let slice = strip_ascii_cr(&carry);
                let (text, errors) =
                    decode_bytes_cow_with_errors(slice, resolved_enc, at_file_start);
                (Cow::Owned(text.into_owned()), &[], errors)
            };
            let seg_raw = if from_carry {
                strip_ascii_cr(&carry)
            } else {
                seg_raw
            };
            let flow = on_segment(LineSegment {
                line_start_offset,
                segment_start_offset,
                line_utf8_offset,
                next_offset: next_off,
                text: seg_text,
                raw: seg_raw,
                is_first: line_is_first,
                is_last: true,
                partial: seg_partial,
                had_decode_errors: seg_errors,
            })?;
            carry.clear();
            line_is_first = true;
            line_capped = false;
            line_windowed = false;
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
                        // Emit the first window before capping: a capped line must
                        // never be silently reported as having no matches. The rest
                        // of the line is skipped; the terminator carries partial.
                        let (decoded, had_errors) =
                            decode_bytes_cow_with_errors(&carry, resolved_enc, at_file_start);
                        let decoded_len = decoded.len();
                        let cur_off = file_offset + rem_start as u64;
                        let flow = on_segment(LineSegment {
                            line_start_offset,
                            segment_start_offset,
                            line_utf8_offset,
                            next_offset: cur_off,
                            text: decoded,
                            raw: &carry,
                            is_first: line_is_first,
                            is_last: false,
                            partial: true,
                            had_decode_errors: had_errors,
                        })?;
                        line_is_first = false;
                        line_capped = true;
                        line_windowed = true;
                        at_file_start = false;
                        line_utf8_offset += decoded_len;
                        segment_start_offset = cur_off;
                        carry.clear();
                        if matches!(flow, ControlFlow::Break(())) {
                            stopped = true;
                            file_offset = cur_off;
                        }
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
                    let (decoded, had_errors) = decode_bytes_cow_with_errors(
                        &carry[..emit_end],
                        resolved_enc,
                        at_file_start,
                    );
                    let advance_utf8 =
                        decode_bytes_cow(&carry[..split_at], resolved_enc, at_file_start).len();
                    let cur_off = file_offset + rem_start as u64;
                    let flow = on_segment(LineSegment {
                        line_start_offset,
                        segment_start_offset,
                        line_utf8_offset,
                        next_offset: cur_off,
                        text: decoded,
                        raw: &carry[..emit_end],
                        is_first: line_is_first,
                        is_last: false,
                        partial: true,
                        had_decode_errors: had_errors,
                    })?;
                    line_is_first = false;
                    line_windowed = true;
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
    let mut line_windowed = false;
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
                let (decoded, had_errors) =
                    decode_bytes_cow_with_errors(&carry, resolved_enc, at_file_start);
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
                    raw: &carry,
                    is_first: line_is_first,
                    is_last: true,
                    partial: line_windowed || line_capped,
                    had_decode_errors: had_errors,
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

        while let Some(nl_unit) = find_utf16_newline(chunk, is_be, i, 0) {
            i = nl_unit;
            {
                let next_off = file_offset + (i + 2 - start_idx) as u64;
                if line_capped {
                    let flow = on_segment(LineSegment {
                        line_start_offset,
                        segment_start_offset: next_off,
                        line_utf8_offset,
                        next_offset: next_off,
                        text: Cow::Borrowed(""),
                        raw: &[],
                        is_first: false,
                        is_last: true,
                        partial: true,
                        had_decode_errors: false,
                    })?;
                    carry.clear();
                    line_is_first = true;
                    line_capped = false;
                    line_windowed = false;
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
                if carry.len() + (slice_end - cursor) > max_line {
                    // Same windowed emission as the byte stream for a whole
                    // over-long line that fits in one chunk.
                    let mut combined = std::mem::take(&mut carry);
                    combined.extend_from_slice(&chunk[cursor..slice_end]);
                    let combined = strip_utf16_cr(&combined, is_be).to_vec();
                    let mut start = 0usize;
                    let mut first = line_is_first;
                    let mut utf8_off = line_utf8_offset;
                    let mut seg_start_off = segment_start_offset;
                    let mut flow;
                    loop {
                        let end = ((start + max_line).min(combined.len())) & !1;
                        let end = if end <= start { combined.len() } else { end };
                        let is_last = end >= combined.len() || overlap == 0;
                        let strip_bom = at_file_start && start == 0 && line_is_first;
                        let (decoded, had_errors) = decode_bytes_cow_with_errors(
                            &combined[start..end],
                            resolved_enc,
                            strip_bom,
                        );
                        flow = on_segment(LineSegment {
                            line_start_offset,
                            segment_start_offset: seg_start_off,
                            line_utf8_offset: utf8_off,
                            next_offset: next_off,
                            text: decoded,
                            raw: &combined[start..end],
                            is_first: first,
                            is_last,
                            partial: true,
                            had_decode_errors: had_errors,
                        })?;
                        first = false;
                        if is_last || matches!(flow, ControlFlow::Break(())) {
                            break;
                        }
                        let split = (end.saturating_sub(overlap) & !1).max(start + 2);
                        utf8_off +=
                            decode_bytes_cow(&combined[start..split], resolved_enc, strip_bom)
                                .len();
                        seg_start_off += (split - start) as u64;
                        start = split;
                    }
                    line_is_first = true;
                    line_capped = false;
                    line_windowed = false;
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
                let mut seg_partial = line_windowed;
                let from_carry = !carry.is_empty();
                let (seg_text, seg_raw, seg_errors): (Cow<'_, str>, &[u8], bool) = if !from_carry {
                    let raw = strip_utf16_cr(&chunk[cursor..slice_end], is_be);
                    let (text, errors) =
                        decode_bytes_cow_with_errors(raw, resolved_enc, at_file_start);
                    (text, raw, errors)
                } else {
                    let take = (slice_end - cursor).min(max_line.saturating_sub(carry.len()));
                    if take < slice_end - cursor {
                        seg_partial = true;
                    }
                    carry.extend_from_slice(&chunk[cursor..cursor + take]);
                    let raw = strip_utf16_cr(&carry, is_be);
                    let (text, errors) =
                        decode_bytes_cow_with_errors(raw, resolved_enc, at_file_start);
                    (Cow::Owned(text.into_owned()), &[], errors)
                };
                let seg_raw = if from_carry {
                    strip_utf16_cr(&carry, is_be)
                } else {
                    seg_raw
                };
                let flow = on_segment(LineSegment {
                    line_start_offset,
                    segment_start_offset,
                    line_utf8_offset,
                    next_offset: next_off,
                    text: seg_text,
                    raw: seg_raw,
                    is_first: line_is_first,
                    is_last: true,
                    partial: seg_partial,
                    had_decode_errors: seg_errors,
                })?;
                carry.clear();
                line_is_first = true;
                line_capped = false;
                line_windowed = false;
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
                        let (decoded, had_errors) =
                            decode_bytes_cow_with_errors(&carry, resolved_enc, at_file_start);
                        let decoded_len = decoded.len();
                        let cur_off =
                            (file_offset + rem_start as u64).saturating_sub(start_idx as u64);
                        let flow = on_segment(LineSegment {
                            line_start_offset,
                            segment_start_offset,
                            line_utf8_offset,
                            next_offset: cur_off,
                            text: decoded,
                            raw: &carry,
                            is_first: line_is_first,
                            is_last: false,
                            partial: true,
                            had_decode_errors: had_errors,
                        })?;
                        line_is_first = false;
                        line_capped = true;
                        line_windowed = true;
                        at_file_start = false;
                        line_utf8_offset += decoded_len;
                        segment_start_offset = cur_off;
                        carry.clear();
                        if matches!(flow, ControlFlow::Break(())) {
                            stopped = true;
                            file_offset = cur_off;
                        }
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
                    let (decoded, had_errors) = decode_bytes_cow_with_errors(
                        &carry[..emit_end],
                        resolved_enc,
                        at_file_start,
                    );
                    let advance_utf8 =
                        decode_bytes_cow(&carry[..split_at], resolved_enc, at_file_start).len();
                    let cur_off = (file_offset + rem_start as u64).saturating_sub(start_idx as u64);
                    let flow = on_segment(LineSegment {
                        line_start_offset,
                        segment_start_offset,
                        line_utf8_offset,
                        next_offset: cur_off,
                        text: decoded,
                        raw: &carry[..emit_end],
                        is_first: line_is_first,
                        is_last: false,
                        partial: true,
                        had_decode_errors: had_errors,
                    })?;
                    line_is_first = false;
                    line_windowed = true;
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

/// First UTF-16 newline unit at or after `start` (unit-aligned), found via
/// memchr on the 0x0A byte with parity + pair validation (LOG-14) instead
/// of stepping every unit. A 0x0A byte inside another unit (wrong parity
/// or non-zero partner) is not a newline.
pub(crate) fn find_utf16_newline(
    bytes: &[u8],
    is_be: bool,
    start: usize,
    align: usize,
) -> Option<usize> {
    let mut pos = start;
    while pos + 1 < bytes.len() {
        let rel = memchr::memchr(b'\n', &bytes[pos..])?;
        let at = pos + rel;
        // Unit start holding this 0x0A: LE low byte at even offset, BE high
        // byte at odd offset (relative to the aligned buffer start).
        let unit = if is_be {
            if at % 2 == (align + 1) % 2 && at >= 1 {
                at - 1
            } else {
                usize::MAX
            }
        } else if at % 2 == align % 2 {
            at
        } else {
            usize::MAX
        };
        if unit != usize::MAX
            && unit >= start
            && unit + 1 < bytes.len()
            && bytes[unit + usize::from(is_be)] == b'\n'
            && bytes[unit + usize::from(!is_be)] == 0
        {
            return Some(unit);
        }
        pos = at + 1;
    }
    None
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

    #[test]
    fn gb_restart_edges_and_utf16_offsets_follow_the_reference_decoder() {
        let enc = encoding_rs::GB18030;
        // Every possible cut through representative single/two/four-byte and malformed
        // groups, including lookahead replay, truncated EOF, unmapped pointers and astral text.
        let decode = |raw: &[u8]| enc.decode_without_bom_handling(raw).0.into_owned();
        let cases: &[&[u8]] = &[
            b"a\x80\xfe\xfe!",
            b"\x81\x30\x81\x30!",
            b"\x90\x30\x81\x30!",
            b"\xff!",
            b"\x81\xff!",
            b"\x81\x7f!",
            b"\x81\x30!",
            b"\x81\x30\x81!!",
            b"\x81\x30\x81\xff!",
            b"\xfe\x39\xfe\x39!",
            b"x\x81",
            b"x\x81\x30",
            b"x\x81\x30\xfe",
        ];
        for &raw in cases {
            let whole = decode(raw);
            for cut in 0..=raw.len() {
                let split = gb_floor(raw, cut);
                assert!(split <= cut && cut - split < 4);
                assert_eq!(
                    format!("{}{}", decode(&raw[..split]), decode(&raw[split..])),
                    whole,
                    "{raw:x?} cut={cut}"
                );
            }
            if raw.ends_with(b"!") {
                let n = whole.encode_utf16().count();
                assert_eq!(
                    gb_highlight(raw, &whole, raw.len() - 1, raw.len()),
                    Some([n - 1, n]),
                    "{raw:x?}"
                );
            }
        }
        for &raw in &[
            &b"\x81\x30\x81\x30"[..],
            &b"\x90\x30\x81\x30"[..],
            &b"\xfe\xfe"[..],
        ] {
            for i in 0..raw.len() {
                assert_eq!(
                    gb_highlight(raw, &decode(raw), i, i + 1),
                    Some([0, decode(raw).encode_utf16().count()])
                );
            }
        }
    }

    #[test]
    fn gb_suffix_shortcut_agrees_with_scanning_from_a_known_boundary() {
        for pattern in [
            b"\x81\x82".as_slice(),
            b"\xd6\xd0\x90\x30\x81\x30",
            b"x\x81\x30\x81!\xff\x81\x30\xff",
        ] {
            let data = pattern.repeat(300);
            for cut in 120..data.len() {
                assert_eq!(gb_floor(&data, cut), gb_floor_sequential(&data, cut));
            }
        }
    }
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

    #[test]
    fn multipoint_detection_catches_gbk_tail_after_utf8_head() {
        let mut raw = Vec::new();
        for _ in 0..4000 {
            raw.extend_from_slice("日志开头是正常UTF8文本\n".as_bytes());
        }
        let (gbk_bytes, _, _) =
            encoding_rs::GB18030.encode("日志结尾出现中文错误信息：数据库连接超时\n");
        for _ in 0..200 {
            raw.extend_from_slice(&gbk_bytes);
        }
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/logs/utf8_head_gbk_tail.log").unwrap(),
            bytes: raw.clone(),
        };
        let head = &raw[..64 * 1024];
        assert_eq!(
            detect_encoding_from_handle(&handle, head, Some(raw.len() as u64)),
            "GB18030"
        );
    }

    #[test]
    fn detects_bomless_utf16_ascii_logs() {
        for (label, be) in [("UTF-16LE", false), ("UTF-16BE", true)] {
            let mut raw = Vec::new();
            for i in 0..200 {
                for unit in format!("2026-12-13 INFO line {i} ok\n").encode_utf16() {
                    raw.extend_from_slice(&if be {
                        unit.to_be_bytes()
                    } else {
                        unit.to_le_bytes()
                    });
                }
            }
            let handle = MemHandle {
                uri: ResourceUri::parse("file:///D:/logs/bomless.log").unwrap(),
                bytes: raw.clone(),
            };
            let head = &raw[..(64 * 1024).min(raw.len())];
            assert_eq!(
                detect_encoding_from_handle(&handle, head, Some(raw.len() as u64)),
                label
            );
        }
    }

    #[test]
    fn long_line_windowing_emits_single_is_last_and_aligns_utf8_boundaries() {
        let mut line = "a".repeat(127);
        line.push('中'); // 3-byte char spanning bytes 127..130 across max_line = 128
        line.push_str(&"b".repeat(128));
        line.push('\n');
        let mut cursor = std::io::Cursor::new(line.as_bytes());
        let mut last_count = 0usize;
        let mut saw_decode_err = false;
        let mut prev_seg_off = None;
        stream_byte_lines(
            &mut cursor,
            "UTF-8",
            0,
            None,
            false,
            128,
            16,
            &CancelToken::new(),
            &mut |seg: LineSegment<'_>| {
                if seg.is_last {
                    last_count += 1;
                }
                if seg.had_decode_errors {
                    saw_decode_err = true;
                }
                if let Some(prev) = prev_seg_off {
                    assert!(seg.segment_start_offset >= prev);
                }
                prev_seg_off = Some(seg.segment_start_offset);
                Ok(std::ops::ControlFlow::Continue(()))
            },
        )
        .unwrap();
        assert_eq!(last_count, 1);
        assert!(!saw_decode_err);

        let mut cursor0 = std::io::Cursor::new(line.as_bytes());
        let mut last_count0 = 0usize;
        stream_byte_lines(
            &mut cursor0,
            "UTF-8",
            0,
            None,
            false,
            128,
            0,
            &CancelToken::new(),
            &mut |seg: LineSegment<'_>| {
                if seg.is_last {
                    last_count0 += 1;
                }
                Ok(std::ops::ControlFlow::Continue(()))
            },
        )
        .unwrap();
        assert_eq!(last_count0, 1);
    }

    #[test]
    fn utf16_stream_survives_odd_short_reads() {
        // LOG-14: a reader returning 1 or 3 bytes at a time must not
        // misalign UTF-16 units (pending-byte carry + parity check).
        struct ShortReader<'a> {
            data: &'a [u8],
            pos: usize,
            step: usize,
        }
        impl Read for ShortReader<'_> {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let n = self.step.min(buf.len()).min(self.data.len() - self.pos);
                buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
                self.pos += n;
                Ok(n)
            }
        }
        for (label, be) in [("UTF-16LE", false), ("UTF-16BE", true)] {
            let text = "第一行 ERROR\nsecond \u{10a} line\r\n末行";
            let mut raw = Vec::new();
            for unit in text.encode_utf16() {
                raw.extend_from_slice(&if be {
                    unit.to_be_bytes()
                } else {
                    unit.to_le_bytes()
                });
            }
            for step in [1usize, 3, 7] {
                let mut reader = ShortReader {
                    data: &raw,
                    pos: 0,
                    step,
                };
                let mut lines = Vec::new();
                stream_utf16_lines(
                    &mut reader,
                    label,
                    0,
                    None,
                    64 * 1024,
                    0,
                    &CancelToken::new(),
                    &mut |seg: LineSegment<'_>| {
                        if seg.is_last {
                            lines.push(seg.text.into_owned());
                        }
                        Ok(std::ops::ControlFlow::Continue(()))
                    },
                )
                .unwrap();
                assert_eq!(
                    lines,
                    vec!["第一行 ERROR", "second \u{10a} line", "末行"],
                    "{label} step {step}"
                );
            }
        }
        // 0x0A inside another unit is not a newline.
        assert_eq!(
            find_utf16_newline(&[0x0a, 0x01, 0x0a, 0x00], false, 0, 0),
            Some(2)
        );
        assert_eq!(
            find_utf16_newline(&[0x01, 0x0a, 0x00, 0x0a], true, 0, 0),
            Some(2)
        );
        assert_eq!(find_utf16_newline(&[0x0a, 0x01], false, 0, 0), None);
    }
}
