use crate::filter::{
    detect_log_level, is_stack_continuation_line, CompiledFilter, LogLevel, LogLevelCounts,
};
use omniview_core::{AppError, CancelToken, ResourceHandle};
use omniview_viewer_text::encoding::{
    decode_bytes, stream_byte_lines, stream_utf16_lines, LineSegment,
};
use omniview_viewer_text::index::is_utf16_encoding;
use regex::{Captures, Regex};
use serde::{Deserialize, Serialize};
use std::io::{Read, Seek, SeekFrom};
use std::ops::ControlFlow;
use std::sync::OnceLock;

const FULL_MINIMAP_MAX_BYTES: u64 = 16 * 1024 * 1024;
const STREAM_CHUNK_BYTES: usize = 256 * 1024;
const SAMPLE_WINDOW_BYTES: usize = 4 * 1024;
const BOUNDARY_PROBE_BYTES: usize = 64 * 1024;
const ZOOM_BINARY_THRESHOLD_BYTES: u64 = 2 * 1024 * 1024;
const ZOOM_MARGIN_BYTES: u64 = 512 * 1024;
const DAY_MS: i64 = 86_400_000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextTimestampJumpResponse {
    pub found: bool,
    pub line_number: u64,
    pub matched_timestamp: Option<String>,
    pub exact: bool,
    /// The line index was incomplete, so the search covered only the indexed prefix.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub partial: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MinimapBucket {
    pub start_line: u64,
    pub error_count: u32,
    pub warn_count: u32,
    pub match_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextMinimapResponse {
    pub total_lines: u64,
    pub buckets: Vec<MinimapBucket>,
    pub sampled: bool,
    /// Sampled, cancelled, or windowed: bucket counts are not exhaustive.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub partial: bool,
    #[serde(default)]
    pub level_counts: LogLevelCounts,
    #[serde(default)]
    pub has_timestamps: bool,
    #[serde(default)]
    pub has_stack_traces: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TimeHistogramBucket {
    pub start_ms: i64,
    pub end_ms: i64,
    pub label: String,
    pub start_line: u64,
    pub total_count: u32,
    pub error_count: u32,
    pub warn_count: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextTimeHistogramResponse {
    pub has_timestamps: bool,
    pub min_ms: Option<i64>,
    pub max_ms: Option<i64>,
    pub buckets: Vec<TimeHistogramBucket>,
    pub sampled: bool,
    /// Windowed/cancelled scan: some lines may not have been counted.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub partial: bool,
    #[serde(default)]
    pub total_matched: u64,
    #[serde(default)]
    pub total_errors: u64,
    #[serde(default)]
    pub total_warns: u64,
    #[serde(default)]
    pub filtered: bool,
    #[serde(default)]
    pub peak_error_bucket_idx: Option<usize>,
    #[serde(default)]
    pub peak_total_bucket_idx: Option<usize>,
    #[serde(default)]
    pub largest_gap_start_idx: Option<usize>,
    #[serde(default)]
    pub largest_gap_end_idx: Option<usize>,
}

#[derive(Default)]
pub struct TimeHistogramOptions<'a> {
    pub bucket_count: usize,
    pub zoom_start_ms: Option<i64>,
    pub zoom_end_ms: Option<i64>,
    pub filter: Option<&'a CompiledFilter>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TextExcerptSource {
    Filtered,
    Bookmarks,
    BookmarkSpan,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TextExcerptFormat {
    #[default]
    Plain,
    Markdown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ExcerptBookmarkMeta {
    pub line_number: u64,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub note: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub delta_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(default)]
pub struct TextExcerptOptions {
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub context_radius: u32,
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub include_line_numbers: bool,
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub format: TextExcerptFormat,
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub title: Option<String>,
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub bookmark_meta: Vec<ExcerptBookmarkMeta>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextExportExcerptResponse {
    pub content: String,
    pub line_count: usize,
    pub redacted_count: usize,
    pub truncated: bool,
    /// Lines whose text was cut by the per-line column cap.
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub partial_lines: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedTimestamp {
    pub ts_ms: i64,
    pub has_date: bool,
    pub matched: String,
}

/// Converts a Gregorian civil date `(year, month, day)` to days since `1970-01-01`
/// using integer arithmetic.
fn days_from_civil(year: i64, month: i64, day: i64) -> Option<i64> {
    if !(1970..=2100).contains(&year) || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = year - if month <= 2 { 1 } else { 0 };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe - 719_468)
}

fn parse_ascii_uint(bytes: &[u8]) -> Option<i64> {
    if bytes.is_empty() || !bytes.iter().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let mut acc: i64 = 0;
    for &b in bytes {
        acc = acc.checked_mul(10)?.checked_add((b - b'0') as i64)?;
    }
    Some(acc)
}

fn parse_fraction_ms(bytes: &[u8], start: usize) -> (i64, usize) {
    if start >= bytes.len() || (bytes[start] != b'.' && bytes[start] != b',') {
        return (0, start);
    }
    let mut idx = start + 1;
    let mut digits = [b'0'; 3];
    let mut count = 0usize;
    while idx < bytes.len() && bytes[idx].is_ascii_digit() {
        if count < 3 {
            digits[count] = bytes[idx];
            count += 1;
        }
        idx += 1;
    }
    if idx == start + 1 {
        return (0, start);
    }
    let ms = ((digits[0] - b'0') as i64) * 100
        + ((digits[1] - b'0') as i64) * 10
        + ((digits[2] - b'0') as i64);
    (ms, idx)
}

fn parse_time_at(bytes: &[u8], start: usize, allow_no_seconds: bool) -> Option<(i64, usize)> {
    if start + 5 > bytes.len() {
        return None;
    }
    let hh = parse_ascii_uint(&bytes[start..start + 2])?;
    if bytes[start + 2] != b':' {
        return None;
    }
    let mm = parse_ascii_uint(&bytes[start + 3..start + 5])?;
    if !(0..=23).contains(&hh) || !(0..=59).contains(&mm) {
        return None;
    }
    let (ss, mut end) = if start + 8 <= bytes.len() && bytes[start + 5] == b':' {
        let sec = parse_ascii_uint(&bytes[start + 6..start + 8])?;
        if !(0..=59).contains(&sec) {
            return None;
        }
        (sec, start + 8)
    } else if allow_no_seconds {
        (0, start + 5)
    } else {
        return None;
    };

    let (ms, next_end) = parse_fraction_ms(bytes, end);
    end = next_end;

    let mut total_ms = ((hh * 3600 + mm * 60 + ss) * 1000) + ms;

    // Normalize trailing timezone offset when present (`Z` or `+HH:MM` / `-HHMM`) so cross-zone logs sort cleanly.
    if end < bytes.len() && (bytes[end] == b'Z' || bytes[end] == b'z') {
        end += 1;
    } else if end + 5 <= bytes.len()
        && (bytes[end] == b'+' || bytes[end] == b'-')
        && bytes[end + 1].is_ascii_digit()
        && bytes[end + 2].is_ascii_digit()
    {
        let sign = if bytes[end] == b'+' { 1i64 } else { -1i64 };
        if let Some(oh) = parse_ascii_uint(&bytes[end + 1..end + 3]) {
            let (om_opt, tz_end) = if end + 6 <= bytes.len() && bytes[end + 3] == b':' {
                (parse_ascii_uint(&bytes[end + 4..end + 6]), end + 6)
            } else {
                (parse_ascii_uint(&bytes[end + 3..end + 5]), end + 5)
            };
            if let Some(om) = om_opt {
                if oh <= 23 && om <= 59 {
                    total_ms -= sign * (oh * 3600 + om * 60) * 1000;
                    end = tz_end;
                }
            }
        }
    }

    Some((total_ms, end))
}

fn parse_iso_datetime_at(
    bytes: &[u8],
    start: usize,
    allow_no_seconds: bool,
) -> Option<(i64, usize)> {
    if start + 16 > bytes.len() {
        return None;
    }
    let sep = bytes[start + 4];
    if (sep != b'-' && sep != b'/') || bytes[start + 7] != sep {
        return None;
    }
    let year = parse_ascii_uint(&bytes[start..start + 4])?;
    let month = parse_ascii_uint(&bytes[start + 5..start + 7])?;
    let day = parse_ascii_uint(&bytes[start + 8..start + 10])?;
    let days = days_from_civil(year, month, day)?;
    let mid = bytes[start + 10];
    if mid != b'T' && mid != b't' && mid != b' ' {
        return None;
    }
    let (time_ms, end) = parse_time_at(bytes, start + 11, allow_no_seconds)?;
    Some((days * DAY_MS + time_ms, end))
}

fn parse_unix_epoch_token(token: &str) -> Option<(i64, String)> {
    let trimmed = token.trim();
    if trimmed.len() == 10 && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let secs = parse_ascii_uint(trimmed.as_bytes())?;
        if (1_000_000_000..=9_999_999_999).contains(&secs) {
            return Some((secs * 1000, trimmed.to_string()));
        }
    } else if trimmed.len() == 13 && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let ms = parse_ascii_uint(trimmed.as_bytes())?;
        if (1_000_000_000_000..=9_999_999_999_999).contains(&ms) {
            return Some((ms, trimmed.to_string()));
        }
    }
    None
}

/// Core of [`extract_line_timestamp`]: `(ts_ms, has_date, matched_start, matched_end)`
/// with the matched range relative to `line`. Allocation-free so per-line
/// filter scans can use [`extract_line_timestamp_ms`] without building the
/// matched substring for every line (LOG-01).
fn extract_timestamp_core(line: &str) -> Option<(i64, bool, usize, usize)> {
    let prefix_len = line
        .char_indices()
        .nth(180)
        .map(|(idx, _)| idx)
        .unwrap_or(line.len());
    let head = &line[..prefix_len];
    let bytes = head.as_bytes();

    // Fast path: scan first 160 bytes for ISO-like date+time (`YYYY-MM-DD[T ]HH:MM:SS`).
    for i in 0..bytes.len().saturating_sub(18) {
        if let Some((ts_ms, end)) = parse_iso_datetime_at(bytes, i, false) {
            return Some((ts_ms, true, i, end));
        }
    }

    // Embedded JSON numeric epoch for common keys (`"ts":1733...` / `"timestamp":...` / `"time":...`).
    for key in ["\"timestamp\":", "\"ts\":", "\"time\":"] {
        if let Some(pos) = head.find(key) {
            let rest = &head[pos + key.len()..];
            let after = rest.trim_start();
            let digit_len = after.bytes().take_while(|b| b.is_ascii_digit()).count();
            if let Some((ms, _)) = parse_unix_epoch_token(&after[..digit_len]) {
                let start = pos + key.len() + (rest.len() - after.len());
                return Some((ms, true, start, start + digit_len));
            }
        }
    }

    // Time-only logs (`HH:MM:SS(.mmm)`).
    for i in 0..bytes.len().saturating_sub(7) {
        if i > 0 && bytes[i - 1].is_ascii_digit() {
            continue;
        }
        if let Some((time_ms, end)) = parse_time_at(bytes, i, false) {
            return Some((time_ms, false, i, end));
        }
    }

    None
}

/// Extracts a sortable millisecond timestamp from the leading prefix of a log line.
pub fn extract_line_timestamp(line: &str) -> Option<ExtractedTimestamp> {
    let (ts_ms, has_date, start, end) = extract_timestamp_core(line)?;
    Some(ExtractedTimestamp {
        ts_ms,
        has_date,
        matched: line[start..end].to_string(),
    })
}

/// Allocation-free [`extract_line_timestamp`] for hot per-line filter scans.
pub fn extract_line_timestamp_ms(line: &str) -> Option<i64> {
    extract_timestamp_core(line).map(|(ts_ms, _, _, _)| ts_ms)
}

/// Parses a user `Ctrl+G` timestamp query, combining with `reference_day_ms` when time-only.
pub fn parse_query_timestamp(query: &str, reference_day_ms: Option<i64>) -> Option<i64> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if let Some((ts_ms, _)) = parse_iso_datetime_at(bytes, 0, true) {
        return Some(ts_ms);
    }
    if let Some((epoch_ms, _)) = parse_unix_epoch_token(trimmed) {
        return Some(epoch_ms);
    }
    if let Some((time_ms, _)) = parse_time_at(bytes, 0, true) {
        return Some(match reference_day_ms {
            Some(day_start) => day_start + time_ms,
            None => time_ms,
        });
    }
    None
}

fn line_comparable_ts(line: &str, reference_day_ms: Option<i64>) -> Option<(i64, String)> {
    let ext = extract_line_timestamp(line)?;
    let comparable = if ext.has_date {
        ext.ts_ms
    } else if let Some(day_ms) = reference_day_ms {
        day_ms + ext.ts_ms
    } else {
        ext.ts_ms
    };
    Some((comparable, ext.matched))
}

/// Binary searches for the earliest line whose timestamp is `>= target`, skipping non-timestamped
/// continuation/stack lines around probe points.
pub fn binary_search_timestamp<F>(
    total_lines: u64,
    query: &str,
    read_line: F,
) -> Result<TextTimestampJumpResponse, AppError>
where
    F: Fn(u64) -> Result<Option<String>, AppError>,
{
    if total_lines == 0 {
        return Ok(TextTimestampJumpResponse {
            found: false,
            line_number: 0,
            matched_timestamp: None,
            exact: false,
            partial: false,
        });
    }

    let mut reference_day_ms: Option<i64> = None;
    let probe_limit = total_lines.min(24);
    for idx in 0..probe_limit {
        if let Some(line) = read_line(idx)? {
            if let Some(ext) = extract_line_timestamp(&line) {
                if ext.has_date {
                    reference_day_ms = Some(ext.ts_ms.div_euclid(DAY_MS) * DAY_MS);
                }
                break;
            }
        }
    }

    let Some(target_ms) = parse_query_timestamp(query, reference_day_ms) else {
        return Ok(TextTimestampJumpResponse {
            found: false,
            line_number: 0,
            matched_timestamp: None,
            exact: false,
            partial: false,
        });
    };

    let mut lo: u64 = 0;
    let mut hi: u64 = total_lines.saturating_sub(1);
    let mut best_ge: Option<(u64, i64, String)> = None;
    let mut last_seen: Option<(u64, i64, String)> = None;

    while lo <= hi {
        let mid = lo + (hi - lo) / 2;

        // Locate nearest timestamped line around `mid` within [lo, hi].
        let mut probed: Option<(u64, i64, String)> = None;
        for delta in 0..=16u64 {
            let candidates = if delta == 0 {
                vec![mid]
            } else {
                let mut list = Vec::with_capacity(2);
                if mid >= delta && mid - delta >= lo {
                    list.push(mid - delta);
                }
                if mid + delta <= hi {
                    list.push(mid + delta);
                }
                list
            };
            for cand in candidates {
                if let Some(text) = read_line(cand)? {
                    if let Some((ts, matched)) = line_comparable_ts(&text, reference_day_ms) {
                        probed = Some((cand, ts, matched));
                        break;
                    }
                }
            }
            if probed.is_some() {
                break;
            }
        }

        let Some((probe_line, probe_ts, probe_matched)) = probed else {
            break;
        };
        last_seen = Some((probe_line, probe_ts, probe_matched.clone()));

        if probe_ts >= target_ms {
            best_ge = Some((probe_line, probe_ts, probe_matched));
            if probe_line == lo {
                break;
            }
            hi = probe_line - 1;
        } else {
            lo = probe_line + 1;
        }
    }

    if let Some((line_number, ts, matched)) = best_ge {
        return Ok(TextTimestampJumpResponse {
            found: true,
            line_number,
            matched_timestamp: Some(matched),
            exact: (ts - target_ms).abs() < 1000,
            partial: false,
        });
    }

    if let Some((line_number, ts, matched)) = last_seen {
        return Ok(TextTimestampJumpResponse {
            found: true,
            line_number,
            matched_timestamp: Some(matched),
            exact: (ts - target_ms).abs() < 1000,
            partial: false,
        });
    }

    Ok(TextTimestampJumpResponse {
        found: false,
        line_number: 0,
        matched_timestamp: None,
        exact: false,
        partial: false,
    })
}

fn init_buckets(total_lines: u64, bucket_count: usize) -> Vec<MinimapBucket> {
    let effective_total = total_lines.max(1);
    (0..bucket_count)
        .map(|i| MinimapBucket {
            start_line: (i as u64 * effective_total) / (bucket_count as u64),
            error_count: 0,
            warn_count: 0,
            match_count: 0,
        })
        .collect()
}

fn apply_matched_lines(
    buckets: &mut [MinimapBucket],
    total_lines: u64,
    matched_lines: Option<&[u64]>,
) {
    let Some(lines) = matched_lines else {
        return;
    };
    if buckets.is_empty() || total_lines == 0 {
        return;
    }
    let count = buckets.len() as u64;
    for &ln in lines {
        let idx = ((ln.min(total_lines - 1) * count) / total_lines) as usize;
        if let Some(bucket) = buckets.get_mut(idx) {
            bucket.match_count = bucket.match_count.saturating_add(1);
        }
    }
}

pub fn compute_minimap_small(
    bytes: &[u8],
    encoding: &str,
    total_lines: u64,
    bucket_count: usize,
    matched_lines: Option<&[u64]>,
    cancel: &CancelToken,
) -> TextMinimapResponse {
    let clamped_buckets = bucket_count.clamp(16, 240);
    let mut buckets = init_buckets(total_lines, clamped_buckets);
    let utf16 = is_utf16_encoding(encoding);
    let effective_total = total_lines.max(1);

    let mut level_counts = LogLevelCounts::default();
    let mut has_timestamps = false;
    let mut has_stack_traces = false;
    let mut ts_probes = 0usize;
    let mut pos = 0usize;
    let mut line_no = 0u64;
    while pos < bytes.len() {
        if cancel.is_cancelled() {
            break;
        }
        let end = find_line_end(bytes, pos, utf16);
        let content_end = trim_raw_line_end(bytes, pos, end, utf16);
        let decoded = decode_bytes(&bytes[pos..content_end], encoding, pos == 0);
        let lvl = detect_log_level(&decoded);
        level_counts.record(lvl);
        if !has_timestamps && (ts_probes < 256 || lvl != LogLevel::Other) {
            ts_probes += 1;
            if extract_line_timestamp(&decoded).is_some() {
                has_timestamps = true;
            }
        }
        if !has_stack_traces && is_stack_continuation_line(&decoded) {
            has_stack_traces = true;
        }
        let b_idx = ((line_no.min(effective_total - 1) * (clamped_buckets as u64))
            / effective_total) as usize;
        if let Some(bucket) = buckets.get_mut(b_idx) {
            match lvl {
                LogLevel::Error => bucket.error_count = bucket.error_count.saturating_add(1),
                LogLevel::Warn => bucket.warn_count = bucket.warn_count.saturating_add(1),
                _ => {}
            }
        }
        pos = end;
        line_no += 1;
    }

    apply_matched_lines(&mut buckets, total_lines, matched_lines);
    TextMinimapResponse {
        total_lines,
        buckets,
        sampled: false,
        partial: cancel.is_cancelled(),
        level_counts,
        has_timestamps,
        has_stack_traces,
    }
}

pub fn compute_minimap_large(
    handle: &dyn ResourceHandle,
    encoding: &str,
    file_size: u64,
    total_lines: u64,
    bucket_count: usize,
    matched_lines: Option<&[u64]>,
    cancel: &CancelToken,
) -> Result<TextMinimapResponse, AppError> {
    let clamped_buckets = bucket_count.clamp(16, 240);
    let mut buckets = init_buckets(total_lines, clamped_buckets);
    let utf16 = is_utf16_encoding(encoding);

    let mut level_counts = LogLevelCounts::default();
    let mut has_timestamps = false;
    let mut has_stack_traces = false;
    let mut ts_probes = 0usize;

    if file_size <= FULL_MINIMAP_MAX_BYTES && !utf16 {
        let effective_total = total_lines.max(1);
        let mut reader = handle.open_seekable_reader()?;
        let mut pending = Vec::new();
        let mut buf = vec![0u8; STREAM_CHUNK_BYTES];
        let mut line_no = 0u64;
        let mut is_first = true;
        let mut minimap_partial = false;
        let mut skipping_huge_line = false;

        loop {
            if cancel.is_cancelled() {
                break;
            }
            let n = reader
                .read(&mut buf)
                .map_err(|e| AppError::internal(format!("minimap stream read: {e}")))?;
            if n == 0 {
                if !pending.is_empty() {
                    let trimmed = trim_raw_line_end(&pending, 0, pending.len(), false);
                    let decoded = decode_bytes(&pending[..trimmed], encoding, is_first);
                    let lvl = detect_log_level(&decoded);
                    level_counts.record(lvl);
                    if !has_timestamps
                        && (ts_probes < 256 || lvl != LogLevel::Other)
                        && extract_line_timestamp(&decoded).is_some()
                    {
                        has_timestamps = true;
                    }
                    if !has_stack_traces && is_stack_continuation_line(&decoded) {
                        has_stack_traces = true;
                    }
                    let b_idx = ((line_no.min(effective_total - 1) * (clamped_buckets as u64))
                        / effective_total) as usize;
                    if let Some(bucket) = buckets.get_mut(b_idx) {
                        match lvl {
                            LogLevel::Error => {
                                bucket.error_count = bucket.error_count.saturating_add(1)
                            }
                            LogLevel::Warn => {
                                bucket.warn_count = bucket.warn_count.saturating_add(1)
                            }
                            _ => {}
                        }
                    }
                }
                break;
            }

            if skipping_huge_line {
                match memchr::memchr(b'\n', &buf[..n]) {
                    Some(nl) => {
                        skipping_huge_line = false;
                        pending.extend_from_slice(&buf[nl + 1..n]);
                    }
                    None => continue,
                }
            } else {
                pending.extend_from_slice(&buf[..n]);
            }
            if !pending.contains(&b'\n') && pending.len() > 1024 * 1024 {
                // One huge line: classify from its head window and skip the rest
                // instead of accumulating the whole line.
                minimap_partial = true;
                let head = pending[..64 * 1024].to_vec();
                pending.clear();
                skipping_huge_line = true;
                let decoded = decode_bytes(&head, encoding, is_first);
                is_first = false;
                let lvl = detect_log_level(&decoded);
                level_counts.record(lvl);
                if !has_timestamps
                    && (ts_probes < 256 || lvl != LogLevel::Other)
                    && extract_line_timestamp(&decoded).is_some()
                {
                    has_timestamps = true;
                }
                if !has_stack_traces && is_stack_continuation_line(&decoded) {
                    has_stack_traces = true;
                }
                let b_idx = ((line_no.min(effective_total - 1) * (clamped_buckets as u64))
                    / effective_total) as usize;
                if let Some(bucket) = buckets.get_mut(b_idx) {
                    match lvl {
                        LogLevel::Error => {
                            bucket.error_count = bucket.error_count.saturating_add(1)
                        }
                        LogLevel::Warn => bucket.warn_count = bucket.warn_count.saturating_add(1),
                        _ => {}
                    }
                }
                line_no += 1;
                continue;
            }
            let mut cursor = 0usize;
            for nl in memchr::memchr_iter(b'\n', &pending) {
                let trimmed = trim_raw_line_end(&pending, cursor, nl, false);
                let decoded = decode_bytes(&pending[cursor..trimmed], encoding, is_first);
                is_first = false;
                let lvl = detect_log_level(&decoded);
                level_counts.record(lvl);
                if !has_timestamps && (ts_probes < 256 || lvl != LogLevel::Other) {
                    ts_probes += 1;
                    if extract_line_timestamp(&decoded).is_some() {
                        has_timestamps = true;
                    }
                }
                if !has_stack_traces && is_stack_continuation_line(&decoded) {
                    has_stack_traces = true;
                }
                let b_idx = ((line_no.min(effective_total - 1) * (clamped_buckets as u64))
                    / effective_total) as usize;
                if let Some(bucket) = buckets.get_mut(b_idx) {
                    match lvl {
                        LogLevel::Error => {
                            bucket.error_count = bucket.error_count.saturating_add(1)
                        }
                        LogLevel::Warn => bucket.warn_count = bucket.warn_count.saturating_add(1),
                        _ => {}
                    }
                }
                cursor = nl + 1;
                line_no += 1;
            }
            if cursor > 0 {
                pending.drain(..cursor);
            }
        }

        if cancel.is_cancelled() {
            minimap_partial = true;
        }
        apply_matched_lines(&mut buckets, total_lines, matched_lines);
        return Ok(TextMinimapResponse {
            total_lines,
            buckets,
            sampled: false,
            partial: minimap_partial,
            level_counts,
            has_timestamps,
            has_stack_traces,
        });
    }

    // For files > 16 MiB (or UTF-16 large files), sample evenly spaced 4 KiB windows in O(B).
    if file_size > 0 {
        let mut reader = handle.open_seekable_reader()?;
        let mut window = vec![0u8; SAMPLE_WINDOW_BYTES];
        for (idx, bucket) in buckets.iter_mut().enumerate() {
            if cancel.is_cancelled() {
                break;
            }
            let raw_offset = (idx as u64 * file_size) / (clamped_buckets as u64);
            let offset = if utf16 { raw_offset & !1 } else { raw_offset };
            if reader.seek(SeekFrom::Start(offset)).is_err() {
                continue;
            }
            let n = match reader.read(&mut window) {
                Ok(n) if n > 0 => n,
                _ => continue,
            };
            let decoded = decode_bytes(&window[..n], encoding, offset == 0);
            for line in decoded.lines() {
                let lvl = detect_log_level(line);
                level_counts.record(lvl);
                if !has_timestamps && extract_line_timestamp(line).is_some() {
                    has_timestamps = true;
                }
                if !has_stack_traces && is_stack_continuation_line(line) {
                    has_stack_traces = true;
                }
                match lvl {
                    LogLevel::Error => bucket.error_count = bucket.error_count.saturating_add(1),
                    LogLevel::Warn => bucket.warn_count = bucket.warn_count.saturating_add(1),
                    _ => {}
                }
            }
        }
    }

    apply_matched_lines(&mut buckets, total_lines, matched_lines);
    Ok(TextMinimapResponse {
        total_lines,
        buckets,
        sampled: true,
        partial: true,
        level_counts,
        has_timestamps,
        has_stack_traces,
    })
}

fn find_line_end(bytes: &[u8], pos: usize, utf16: bool) -> usize {
    if !utf16 {
        memchr::memchr(b'\n', &bytes[pos..])
            .map(|rel| pos + rel + 1)
            .unwrap_or(bytes.len())
    } else {
        let mut i = pos;
        while i + 1 < bytes.len() {
            if (bytes[i] == b'\n' && bytes[i + 1] == 0) || (bytes[i] == 0 && bytes[i + 1] == b'\n')
            {
                return i + 2;
            }
            i += 2;
        }
        bytes.len()
    }
}

fn trim_raw_line_end(bytes: &[u8], start: usize, mut end: usize, utf16: bool) -> usize {
    if utf16 {
        if end >= start + 2
            && ((bytes[end - 2] == b'\n' && bytes[end - 1] == 0)
                || (bytes[end - 2] == 0 && bytes[end - 1] == b'\n'))
        {
            end -= 2;
        }
        if end >= start + 2
            && ((bytes[end - 2] == b'\r' && bytes[end - 1] == 0)
                || (bytes[end - 2] == 0 && bytes[end - 1] == b'\r'))
        {
            end -= 2;
        }
        return end;
    }
    if end > start && bytes[end - 1] == b'\n' {
        end -= 1;
    }
    if end > start && bytes[end - 1] == b'\r' {
        end -= 1;
    }
    end
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

pub fn format_timestamp_label(ts_ms: i64, span_ms: i64) -> String {
    let day = ts_ms.div_euclid(DAY_MS);
    let mod_ms = ts_ms.rem_euclid(DAY_MS);
    let total_secs = mod_ms / 1000;
    let hh = (total_secs / 3600) % 24;
    let mm = (total_secs % 3600) / 60;
    let ss = total_secs % 60;
    if span_ms > DAY_MS && day > 0 {
        let (_, month, dom) = civil_from_days(day);
        format!("{month:02}-{dom:02} {hh:02}:{mm:02}")
    } else {
        format!("{hh:02}:{mm:02}:{ss:02}")
    }
}

struct HistogramSample {
    line_number: u64,
    ts_ms: i64,
    has_date: bool,
    level: LogLevel,
}

fn empty_histogram(sampled: bool, filtered: bool) -> TextTimeHistogramResponse {
    TextTimeHistogramResponse {
        has_timestamps: false,
        min_ms: None,
        max_ms: None,
        buckets: Vec::new(),
        sampled,
        partial: false,
        total_matched: 0,
        total_errors: 0,
        total_warns: 0,
        filtered,
        peak_error_bucket_idx: None,
        peak_total_bucket_idx: None,
        largest_gap_start_idx: None,
        largest_gap_end_idx: None,
    }
}

fn build_time_buckets(
    min_ms: i64,
    max_ms: i64,
    b_count: usize,
    total_lines: u64,
) -> Vec<TimeHistogramBucket> {
    let span_ms = (max_ms - min_ms).max(0);
    (0..b_count)
        .map(|idx| {
            let start_ms = if span_ms == 0 {
                min_ms
            } else {
                min_ms + ((span_ms as i128 * idx as i128) / b_count as i128) as i64
            };
            let end_ms = if span_ms == 0 || idx + 1 == b_count {
                max_ms
            } else {
                min_ms + ((span_ms as i128 * (idx as i128 + 1)) / b_count as i128) as i64
            };
            TimeHistogramBucket {
                start_ms,
                end_ms,
                label: format_timestamp_label(start_ms, span_ms),
                start_line: (idx as u64 * total_lines.max(1)) / (b_count as u64),
                total_count: 0,
                error_count: 0,
                warn_count: 0,
            }
        })
        .collect()
}

fn enrich_histogram_anomalies(
    buckets: Vec<TimeHistogramBucket>,
    min_ms: i64,
    max_ms: i64,
    sampled: bool,
    filtered: bool,
) -> TextTimeHistogramResponse {
    let mut total_matched = 0u64;
    let mut total_errors = 0u64;
    let mut total_warns = 0u64;
    let mut peak_error_bucket_idx: Option<usize> = None;
    let mut peak_error_val = 0u32;
    let mut peak_total_bucket_idx: Option<usize> = None;
    let mut peak_total_val = 0u32;

    for (idx, b) in buckets.iter().enumerate() {
        total_matched = total_matched.saturating_add(b.total_count as u64);
        total_errors = total_errors.saturating_add(b.error_count as u64);
        total_warns = total_warns.saturating_add(b.warn_count as u64);
        if b.error_count > peak_error_val {
            peak_error_val = b.error_count;
            peak_error_bucket_idx = Some(idx);
        }
        if b.total_count > peak_total_val {
            peak_total_val = b.total_count;
            peak_total_bucket_idx = Some(idx);
        }
    }

    let mut largest_gap_start_idx: Option<usize> = None;
    let mut largest_gap_end_idx: Option<usize> = None;
    if let (Some(first_nz), Some(last_nz)) = (
        buckets.iter().position(|b| b.total_count > 0),
        buckets.iter().rposition(|b| b.total_count > 0),
    ) {
        let mut best_len = 0usize;
        let mut cur_start: Option<usize> = None;
        for (idx, b) in buckets.iter().enumerate().take(last_nz + 1).skip(first_nz) {
            if b.total_count == 0 {
                if cur_start.is_none() {
                    cur_start = Some(idx);
                }
            } else if let Some(s) = cur_start.take() {
                let len = idx - s;
                if len > best_len {
                    best_len = len;
                    largest_gap_start_idx = Some(s);
                    largest_gap_end_idx = Some(idx - 1);
                }
            }
        }
    }

    TextTimeHistogramResponse {
        has_timestamps: true,
        min_ms: Some(min_ms),
        max_ms: Some(max_ms),
        buckets,
        sampled,
        partial: false,
        total_matched,
        total_errors,
        total_warns,
        filtered,
        peak_error_bucket_idx,
        peak_total_bucket_idx,
        largest_gap_start_idx,
        largest_gap_end_idx,
    }
}

#[inline]
fn record_bucket_hit(
    buckets: &mut [TimeHistogramBucket],
    bucket_has_line: &mut [bool],
    min_ms: i64,
    span_ms: i64,
    ts_ms: i64,
    line_number: u64,
    level: LogLevel,
) {
    let b_count = buckets.len();
    if b_count == 0 {
        return;
    }
    let idx = if span_ms == 0 {
        0usize
    } else {
        let numer = (ts_ms - min_ms).max(0) as i128 * (b_count as i128);
        let denom = (span_ms as i128) + 1;
        ((numer / denom) as usize).min(b_count - 1)
    };
    let b = &mut buckets[idx];
    if !bucket_has_line[idx] {
        b.start_line = line_number;
        bucket_has_line[idx] = true;
    }
    b.total_count = b.total_count.saturating_add(1);
    match level {
        LogLevel::Error => b.error_count = b.error_count.saturating_add(1),
        LogLevel::Warn => b.warn_count = b.warn_count.saturating_add(1),
        _ => {}
    }
}

fn finalize_histogram(
    samples: Vec<HistogramSample>,
    opts: &TimeHistogramOptions<'_>,
    total_lines: u64,
    sampled: bool,
) -> TextTimeHistogramResponse {
    let filtered = opts.filter.is_some();
    if samples.is_empty() {
        return empty_histogram(sampled, filtered);
    }

    let ref_day_ms = samples
        .iter()
        .find(|s| s.has_date)
        .map(|s| s.ts_ms.div_euclid(DAY_MS) * DAY_MS);

    let normalized: Vec<(u64, i64, LogLevel)> = samples
        .into_iter()
        .map(|s| {
            let ts = if s.has_date {
                s.ts_ms
            } else if let Some(day_ms) = ref_day_ms {
                day_ms + s.ts_ms
            } else {
                s.ts_ms
            };
            (s.line_number, ts, s.level)
        })
        .collect();

    let natural_min = normalized.iter().map(|s| s.1).min().unwrap_or(0);
    let natural_max = normalized.iter().map(|s| s.1).max().unwrap_or(natural_min);
    let (min_ms, max_ms) = match (opts.zoom_start_ms, opts.zoom_end_ms) {
        (Some(zs), Some(ze)) => (zs.min(ze), zs.max(ze)),
        (Some(zs), None) => (zs.min(natural_max), natural_max),
        (None, Some(ze)) => (natural_min, natural_min.max(ze)),
        (None, None) => (natural_min, natural_max),
    };
    let span_ms = (max_ms - min_ms).max(0);
    let b_count = opts.bucket_count.clamp(12, 72);

    let mut buckets = build_time_buckets(min_ms, max_ms, b_count, total_lines);
    let mut bucket_has_line = vec![false; b_count];

    for (line_number, ts_ms, level) in normalized {
        if ts_ms < min_ms || ts_ms > max_ms {
            continue;
        }
        record_bucket_hit(
            &mut buckets,
            &mut bucket_has_line,
            min_ms,
            span_ms,
            ts_ms,
            line_number,
            level,
        );
    }

    enrich_histogram_anomalies(buckets, min_ms, max_ms, sampled, filtered)
}

pub fn compute_time_histogram_small(
    bytes: &[u8],
    encoding: &str,
    total_lines: u64,
    bucket_count: usize,
    cancel: &CancelToken,
) -> TextTimeHistogramResponse {
    compute_time_histogram_small_with_options(
        bytes,
        encoding,
        total_lines,
        &TimeHistogramOptions {
            bucket_count,
            ..Default::default()
        },
        cancel,
    )
}

pub fn compute_time_histogram_small_with_options(
    bytes: &[u8],
    encoding: &str,
    total_lines: u64,
    opts: &TimeHistogramOptions<'_>,
    cancel: &CancelToken,
) -> TextTimeHistogramResponse {
    let utf16 = is_utf16_encoding(encoding);
    let mut samples = Vec::new();
    let mut pos = 0usize;
    let mut line_no = 0u64;
    let mut last_ts: Option<(i64, bool)> = None;
    let mut any_file_ts = false;

    while pos < bytes.len() {
        if cancel.is_cancelled() {
            break;
        }
        let end = find_line_end(bytes, pos, utf16);
        let content_end = trim_raw_line_end(bytes, pos, end, utf16);
        let decoded = decode_bytes(&bytes[pos..content_end], encoding, pos == 0);
        let ext_opt = extract_line_timestamp(&decoded);
        if let Some(ext) = &ext_opt {
            any_file_ts = true;
            last_ts = Some((ext.ts_ms, ext.has_date));
        }

        let (include_line, level) = if let Some(filter) = opts.filter {
            filter.matches_without_time_range(&decoded)
        } else {
            (true, detect_log_level(&decoded))
        };

        if include_line {
            if let Some(ext) = ext_opt {
                samples.push(HistogramSample {
                    line_number: line_no,
                    ts_ms: ext.ts_ms,
                    has_date: ext.has_date,
                    level,
                });
            } else if opts.filter.is_none() {
                if let Some((ts_ms, has_date)) = last_ts {
                    samples.push(HistogramSample {
                        line_number: line_no,
                        ts_ms,
                        has_date,
                        level,
                    });
                }
            }
        }
        pos = end;
        line_no += 1;
    }

    if samples.is_empty() && any_file_ts && opts.filter.is_some() {
        // File has timestamps, but current filter matched zero lines: keep timeline boundary
        let min_probe = opts
            .zoom_start_ms
            .unwrap_or_else(|| last_ts.map(|t| t.0).unwrap_or(0));
        let max_probe = opts.zoom_end_ms.unwrap_or(min_probe);
        let buckets = build_time_buckets(
            min_probe.min(max_probe),
            min_probe.max(max_probe),
            opts.bucket_count.clamp(12, 72),
            total_lines,
        );
        return enrich_histogram_anomalies(
            buckets,
            min_probe.min(max_probe),
            min_probe.max(max_probe),
            false,
            true,
        );
    }

    let mut resp = finalize_histogram(samples, opts, total_lines, false);
    resp.partial = cancel.is_cancelled() && pos < bytes.len();
    resp
}

fn read_probe_timestamps<R: Read + Seek>(
    reader: &mut R,
    offset: u64,
    len: usize,
    encoding: &str,
) -> Vec<(i64, bool)> {
    let utf16 = is_utf16_encoding(encoding);
    let aligned_off = if utf16 { offset & !1 } else { offset };
    let aligned_len = if utf16 { len & !1 } else { len };
    if aligned_len == 0 || reader.seek(SeekFrom::Start(aligned_off)).is_err() {
        return Vec::new();
    }
    let mut buf = vec![0u8; aligned_len];
    let n = match reader.read(&mut buf) {
        Ok(n) if n > 0 => {
            if utf16 {
                n & !1
            } else {
                n
            }
        }
        _ => return Vec::new(),
    };
    if n == 0 {
        return Vec::new();
    }
    let text = decode_bytes(&buf[..n], encoding, aligned_off == 0);
    let mut lines = text.lines();
    // Skip potential leading partial line when probing mid/tail offset
    if aligned_off > 0 {
        let _ = lines.next();
    }
    let mut out = Vec::new();
    for line in lines {
        if let Some(ext) = extract_line_timestamp(line) {
            out.push((ext.ts_ms, ext.has_date));
        }
    }
    out
}

fn probe_first_ts_after_offset<R: Read + Seek>(
    reader: &mut R,
    offset: u64,
    file_size: u64,
    encoding: &str,
    ref_day_ms: Option<i64>,
) -> Option<i64> {
    let utf16 = is_utf16_encoding(encoding);
    let aligned_off = if utf16 { offset & !1 } else { offset };
    if aligned_off >= file_size {
        return None;
    }
    if reader.seek(SeekFrom::Start(aligned_off)).is_err() {
        return None;
    }
    let mut buf = vec![0u8; 16 * 1024];
    let n = match reader.read(&mut buf) {
        Ok(n) if n > 0 => {
            if utf16 {
                n & !1
            } else {
                n
            }
        }
        _ => return None,
    };
    if n == 0 {
        return None;
    }
    let text = decode_bytes(&buf[..n], encoding, aligned_off == 0);
    let mut lines = text.lines();
    if aligned_off > 0 {
        let _ = lines.next();
    }
    for line in lines {
        if let Some((ts, _)) = line_comparable_ts(line, ref_day_ms) {
            return Some(ts);
        }
    }
    None
}

fn binary_search_ts_byte_offset<R: Read + Seek>(
    reader: &mut R,
    file_size: u64,
    target_ms: i64,
    encoding: &str,
    ref_day_ms: Option<i64>,
    upper_bound: bool,
) -> u64 {
    let mut lo = 0u64;
    let mut hi = file_size;
    for _ in 0..24 {
        if hi.saturating_sub(lo) <= BOUNDARY_PROBE_BYTES as u64 {
            break;
        }
        let mid = lo + (hi - lo) / 2;
        let Some(ts) = probe_first_ts_after_offset(reader, mid, file_size, encoding, ref_day_ms)
        else {
            hi = mid;
            continue;
        };
        if upper_bound {
            if ts <= target_ms {
                lo = mid;
            } else {
                hi = mid;
            }
        } else if ts < target_ms {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    if upper_bound {
        hi
    } else {
        lo
    }
}

pub fn compute_time_histogram_large(
    handle: &dyn ResourceHandle,
    encoding: &str,
    file_size: u64,
    total_lines: u64,
    bucket_count: usize,
    cancel: &CancelToken,
) -> Result<TextTimeHistogramResponse, AppError> {
    compute_time_histogram_large_with_options(
        handle,
        encoding,
        file_size,
        total_lines,
        &TimeHistogramOptions {
            bucket_count,
            ..Default::default()
        },
        cancel,
    )
}

pub fn compute_time_histogram_large_with_options(
    handle: &dyn ResourceHandle,
    encoding: &str,
    file_size: u64,
    total_lines: u64,
    opts: &TimeHistogramOptions<'_>,
    cancel: &CancelToken,
) -> Result<TextTimeHistogramResponse, AppError> {
    let utf16 = is_utf16_encoding(encoding);
    let filtered = opts.filter.is_some();

    if file_size == 0 {
        return Ok(empty_histogram(false, filtered));
    }

    let mut reader = handle.open_seekable_reader()?;

    // 1. Fast <1ms probe of head/tail timestamps to establish range and reference day
    let head_len = (file_size as usize).min(BOUNDARY_PROBE_BYTES);
    let mut probe_pts = read_probe_timestamps(&mut reader, 0, head_len, encoding);
    if file_size > BOUNDARY_PROBE_BYTES as u64 {
        let mut tail_off = file_size.saturating_sub(BOUNDARY_PROBE_BYTES as u64);
        if utf16 {
            tail_off &= !1;
        }
        let tail_len = (file_size - tail_off) as usize;
        probe_pts.extend(read_probe_timestamps(
            &mut reader,
            tail_off,
            tail_len,
            encoding,
        ));
    }
    if probe_pts.is_empty() {
        for idx in 1..8u64 {
            let mut off = (idx * file_size) / 8;
            if utf16 {
                off &= !1;
            }
            probe_pts.extend(read_probe_timestamps(
                &mut reader,
                off,
                SAMPLE_WINDOW_BYTES * 4,
                encoding,
            ));
            if !probe_pts.is_empty() {
                break;
            }
        }
    }
    if probe_pts.is_empty() {
        return Ok(empty_histogram(false, filtered));
    }

    let ref_day_ms = probe_pts
        .iter()
        .find(|s| s.1)
        .map(|s| s.0.div_euclid(DAY_MS) * DAY_MS);
    let normalize_ts = |(ts, has_date): (i64, bool)| -> i64 {
        if has_date {
            ts
        } else if let Some(day_ms) = ref_day_ms {
            day_ms + ts
        } else {
            ts
        }
    };

    let head_first_ts = normalize_ts(probe_pts[0]);
    let mut file_min_ms = i64::MAX;
    let mut file_max_ms = i64::MIN;
    let mut tail_last_ts = head_first_ts;
    for pt in probe_pts {
        let ts = normalize_ts(pt);
        file_min_ms = file_min_ms.min(ts);
        file_max_ms = file_max_ms.max(ts);
        tail_last_ts = ts;
    }

    let (min_ms, max_ms) = match (opts.zoom_start_ms, opts.zoom_end_ms) {
        (Some(zs), Some(ze)) => (zs.min(ze), zs.max(ze)),
        (Some(zs), None) => (zs.min(file_max_ms), file_max_ms),
        (None, Some(ze)) => (file_min_ms, file_min_ms.max(ze)),
        (None, None) => (file_min_ms, file_max_ms),
    };
    let span_ms = (max_ms - min_ms).max(0);
    let b_count = opts.bucket_count.clamp(12, 72);
    let mut buckets = build_time_buckets(min_ms, max_ms, b_count, total_lines);
    let mut bucket_has_line = vec![false; b_count];

    // 2. Narrow byte scan range via binary search when zoomed into a slice of a large monotonic log
    let mut scan_start = 0u64;
    let mut scan_end = file_size;
    if file_size > ZOOM_BINARY_THRESHOLD_BYTES
        && head_first_ts <= tail_last_ts
        && (min_ms > file_min_ms || max_ms < file_max_ms)
    {
        if min_ms > file_min_ms {
            let found_lo = binary_search_ts_byte_offset(
                &mut reader,
                file_size,
                min_ms,
                encoding,
                ref_day_ms,
                false,
            );
            scan_start = found_lo.saturating_sub(ZOOM_MARGIN_BYTES);
        }
        if max_ms < file_max_ms {
            let found_hi = binary_search_ts_byte_offset(
                &mut reader,
                file_size,
                max_ms,
                encoding,
                ref_day_ms,
                true,
            );
            scan_end = found_hi.saturating_add(ZOOM_MARGIN_BYTES).min(file_size);
        }
        if scan_end <= scan_start {
            scan_start = 0;
            scan_end = file_size;
        }
    }
    if utf16 {
        scan_start &= !1;
        scan_end &= !1;
    }
    if scan_end <= scan_start {
        return Ok(enrich_histogram_anomalies(
            buckets, min_ms, max_ms, false, filtered,
        ));
    }

    if reader.seek(SeekFrom::Start(scan_start)).is_err() {
        return Ok(enrich_histogram_anomalies(
            buckets, min_ms, max_ms, false, filtered,
        ));
    }

    let mut line_no = if scan_start == 0 {
        0u64
    } else {
        ((scan_start as u128 * total_lines.max(1) as u128) / file_size.max(1) as u128) as u64
    };
    let mut last_ts: Option<i64> = None;

    // If starting mid-file on non-zero offset, discard partial first line cleanly
    let mut skip_first_partial = scan_start > 0;
    let max_bytes = scan_end.saturating_sub(scan_start);
    let mut partial_scan = false;
    let overlap_bytes = match opts.filter {
        Some(f) if f.is_literal_only() => {
            let pat = f.max_literal_pattern_bytes();
            if pat > 32 * 1024 {
                partial_scan = true;
            }
            if utf16 {
                (pat * 2).max(64)
            } else {
                pat.max(64)
            }
        }
        // Regex / unfiltered: stream over-long lines in overlapping windows
        // instead of dropping everything past the first 64 KiB.
        _ => {
            if utf16 {
                64 * 1024
            } else {
                32 * 1024
            }
        }
    };

    let mut line_head = String::new();
    let mut head_lvl = LogLevel::Other;
    let mut seen_includes: Vec<bool> = Vec::new();
    let mut seen_exclude = false;

    let mut handle_seg = |seg: LineSegment<'_>| -> Result<ControlFlow<()>, AppError> {
        if cancel.is_cancelled() {
            partial_scan = true;
            return Ok(ControlFlow::Break(()));
        }
        if seg.partial || seg.had_decode_errors {
            partial_scan = true;
        }
        if skip_first_partial {
            if seg.is_last {
                skip_first_partial = false;
            }
            return Ok(ControlFlow::Continue(()));
        }

        if seg.is_first && seg.is_last {
            let (ok, lvl) = if let Some(f) = opts.filter {
                f.matches_without_time_range(seg.text.as_ref())
            } else {
                (true, detect_log_level(seg.text.as_ref()))
            };
            if ok {
                let ts_opt = line_comparable_ts(seg.text.as_ref(), ref_day_ms).map(|p| p.0);
                if let Some(ts) = ts_opt {
                    last_ts = Some(ts);
                }
                let chosen_ts = if opts.filter.is_some() {
                    ts_opt
                } else {
                    ts_opt.or(last_ts)
                };
                if let Some(ts) = chosen_ts {
                    if ts >= min_ms && ts <= max_ms {
                        record_bucket_hit(
                            &mut buckets,
                            &mut bucket_has_line,
                            min_ms,
                            span_ms,
                            ts,
                            line_no,
                            lvl,
                        );
                    }
                }
            }
            line_no += 1;
        } else {
            if seg.is_first {
                line_head.clear();
                let mut end = seg.text.len().min(4096);
                while end > 0 && !seg.text.is_char_boundary(end) {
                    end -= 1;
                }
                line_head.push_str(&seg.text[..end]);
                head_lvl = detect_log_level(&line_head);
                if let Some(f) = opts.filter {
                    seen_includes.resize(f.include_count(), false);
                    seen_includes.fill(false);
                    seen_exclude = false;
                }
            }
            if let Some(f) = opts.filter {
                f.eval_segment_flags(seg.text.as_ref(), &mut seen_includes, &mut seen_exclude);
            }
            if seg.is_last {
                let (ok, lvl) = if let Some(f) = opts.filter {
                    let matched = !seen_exclude
                        && f.includes_satisfied(&seen_includes)
                        && f.allows_level(head_lvl);
                    (matched, head_lvl)
                } else {
                    (true, head_lvl)
                };
                if ok {
                    let ts_opt = line_comparable_ts(&line_head, ref_day_ms).map(|p| p.0);
                    if let Some(ts) = ts_opt {
                        last_ts = Some(ts);
                    }
                    let chosen_ts = if opts.filter.is_some() {
                        ts_opt
                    } else {
                        ts_opt.or(last_ts)
                    };
                    if let Some(ts) = chosen_ts {
                        if ts >= min_ms && ts <= max_ms {
                            record_bucket_hit(
                                &mut buckets,
                                &mut bucket_has_line,
                                min_ms,
                                span_ms,
                                ts,
                                line_no,
                                lvl,
                            );
                        }
                    }
                }
                line_no += 1;
            }
        }
        Ok(ControlFlow::Continue(()))
    };

    if utf16 {
        stream_utf16_lines(
            reader.as_mut(),
            encoding,
            scan_start,
            Some(max_bytes),
            64 * 1024,
            overlap_bytes,
            cancel,
            &mut handle_seg,
        )?;
    } else {
        stream_byte_lines(
            reader.as_mut(),
            encoding,
            scan_start,
            Some(max_bytes),
            scan_end >= file_size,
            64 * 1024,
            overlap_bytes,
            cancel,
            &mut handle_seg,
        )?;
    }

    let mut resp = enrich_histogram_anomalies(buckets, min_ms, max_ms, false, filtered);
    resp.partial = partial_scan;
    Ok(resp)
}

struct SanitizerRegexes {
    pem_private_key: Regex,
    jwt: Regex,
    bearer: Regex,
    header_secret: Regex,
    url_password: Regex,
    github_token: Regex,
    aws_access_key: Regex,
    secret_kv: Regex,
    email: Regex,
    ipv4: Regex,
}

fn sanitizer_regexes() -> &'static SanitizerRegexes {
    static REGEXES: OnceLock<SanitizerRegexes> = OnceLock::new();
    REGEXES.get_or_init(|| SanitizerRegexes {
        pem_private_key: Regex::new(
            r"(?s)-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
        )
        .expect("valid pem regex"),
        jwt: Regex::new(r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+")
            .expect("valid jwt regex"),
        bearer: Regex::new(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}")
            .expect("valid bearer regex"),
        header_secret: Regex::new(
            r"(?im)^([ \t]*(?:x-api-key|api-key|cookie|set-cookie|authorization)[ \t]*:[ \t]*)([^\r\n]+)$",
        )
        .expect("valid header secret regex"),
        url_password: Regex::new(r"([a-zA-Z][a-zA-Z0-9+.-]*://[^\s/@:]+:)([^\s/@]+)(@)")
            .expect("valid url password regex"),
        github_token: Regex::new(r"\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b")
            .expect("valid github token regex"),
        aws_access_key: Regex::new(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")
            .expect("valid aws access key regex"),
        secret_kv: Regex::new(
            r#"(?i)("?(?:password|passwd|secret|api_?key|x-api-key|access_?token|refresh_?token|private_?key|client_secret|aws_secret_access_key)"?\s*[:=]\s*"?)([^\s",;}{]{4,})("?)"#,
        )
        .expect("valid secret_kv regex"),
        email: Regex::new(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
            .expect("valid email regex"),
        ipv4: Regex::new(
            r"\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b",
        )
        .expect("valid ipv4 regex"),
    })
}

/// Redacts common credentials, JWTs, emails, and non-loopback IPv4 addresses for safe sharing.
pub fn sanitize_log_text(input: &str) -> (String, usize) {
    let re = sanitizer_regexes();
    let mut redactions = 0usize;

    let step0 = re
        .pem_private_key
        .replace_all(input, |_: &Captures| {
            redactions += 1;
            "[REDACTED_PRIVATE_KEY]"
        })
        .into_owned();

    let step1 = re
        .jwt
        .replace_all(&step0, |_: &Captures| {
            redactions += 1;
            "[REDACTED_JWT]"
        })
        .into_owned();

    let step2 = re
        .bearer
        .replace_all(&step1, |caps: &Captures| {
            redactions += 1;
            format!("{} [REDACTED_TOKEN]", &caps[1])
        })
        .into_owned();

    let step2b = re
        .header_secret
        .replace_all(&step2, |caps: &Captures| {
            if caps[2].contains("[REDACTED") {
                return caps[0].to_string();
            }
            redactions += 1;
            format!("{}[REDACTED]", &caps[1])
        })
        .into_owned();

    let step2c = re
        .url_password
        .replace_all(&step2b, |caps: &Captures| {
            redactions += 1;
            format!("{}[REDACTED]{}", &caps[1], &caps[3])
        })
        .into_owned();

    let step2d = re
        .github_token
        .replace_all(&step2c, |_: &Captures| {
            redactions += 1;
            "[REDACTED_TOKEN]"
        })
        .into_owned();

    let step2e = re
        .aws_access_key
        .replace_all(&step2d, |_: &Captures| {
            redactions += 1;
            "[REDACTED_TOKEN]"
        })
        .into_owned();

    let step3 = re
        .secret_kv
        .replace_all(&step2e, |caps: &Captures| {
            if caps[2].starts_with("[REDACTED") {
                return caps[0].to_string();
            }
            redactions += 1;
            format!("{}[REDACTED]{}", &caps[1], &caps[3])
        })
        .into_owned();

    let step4 = re
        .email
        .replace_all(&step3, |_: &Captures| {
            redactions += 1;
            "[REDACTED_EMAIL]"
        })
        .into_owned();

    let step5 = re
        .ipv4
        .replace_all(&step4, |caps: &Captures| {
            let ip = &caps[0];
            if ip == "127.0.0.1" || ip == "0.0.0.0" {
                ip.to_string()
            } else {
                redactions += 1;
                "[REDACTED_IP]".to_string()
            }
        })
        .into_owned();

    (step5, redactions)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_searches_iso_and_time_only_timestamps_skipping_stack_lines() {
        let lines = [
            "2026-12-04T10:00:00Z INFO startup ok",
            "2026-12-04T10:00:05Z ERROR panic in worker",
            "    at worker.rs:42",
            "    at runtime.rs:108",
            "2026-12-04T10:01:00Z WARN retrying request",
            "2026-12-04T10:05:30Z INFO recovered",
        ];

        let res_iso = binary_search_timestamp(lines.len() as u64, "2026-12-04T10:00:50", |n| {
            Ok(lines.get(n as usize).map(|s| (*s).to_string()))
        })
        .expect("iso jump");
        assert!(res_iso.found);
        assert_eq!(res_iso.line_number, 4);

        let res_time = binary_search_timestamp(lines.len() as u64, "10:05:30", |n| {
            Ok(lines.get(n as usize).map(|s| (*s).to_string()))
        })
        .expect("time-only jump");
        assert!(res_time.found);
        assert_eq!(res_time.line_number, 5);
        assert!(res_time.exact);
    }

    #[test]
    fn computes_minimap_error_warn_and_match_buckets() {
        let raw = concat!(
            "2026-12-04T10:00:00Z INFO boot\n",
            "2026-12-04T10:00:01Z WARN slow query\n",
            "2026-12-04T10:00:02Z ERROR timeout\n",
            "2026-12-04T10:00:03Z INFO ok\n",
        );
        let matched = [2u64];
        let res = compute_minimap_small(
            raw.as_bytes(),
            "UTF-8",
            4,
            16,
            Some(&matched),
            &CancelToken::new(),
        );
        assert!(!res.sampled);
        assert_eq!(res.buckets.len(), 16);
        let total_errors: u32 = res.buckets.iter().map(|b| b.error_count).sum();
        let total_warns: u32 = res.buckets.iter().map(|b| b.warn_count).sum();
        let total_matches: u32 = res.buckets.iter().map(|b| b.match_count).sum();
        assert_eq!(total_errors, 1);
        assert_eq!(total_warns, 1);
        assert_eq!(total_matches, 1);
        assert_eq!(res.level_counts.error, 1);
        assert_eq!(res.level_counts.warn, 1);
        assert_eq!(res.level_counts.info, 2);
        assert_eq!(res.level_counts.debug, 0);
        assert!(res.has_timestamps);
        assert!(!res.has_stack_traces);

        let plain = "Chapter 1\nOnce upon a time in a quiet village.\n";
        let plain_res =
            compute_minimap_small(plain.as_bytes(), "UTF-8", 2, 16, None, &CancelToken::new());
        assert_eq!(plain_res.level_counts.error, 0);
        assert_eq!(plain_res.level_counts.warn, 0);
        assert_eq!(plain_res.level_counts.info, 0);
        assert_eq!(plain_res.level_counts.debug, 0);
        assert!(!plain_res.has_timestamps);
        assert!(!plain_res.has_stack_traces);

        let with_stack =
            "2026-12-04T10:00:02Z ERROR boom\n    at com.example.App.main(App.java:10)\n";
        let stack_res = compute_minimap_small(
            with_stack.as_bytes(),
            "UTF-8",
            2,
            16,
            None,
            &CancelToken::new(),
        );
        assert!(stack_res.has_stack_traces);
        assert!(stack_res.has_timestamps);
        assert_eq!(stack_res.level_counts.error, 1);
    }

    #[test]
    fn computes_time_histogram_buckets_and_error_spikes() {
        let raw = concat!(
            "2026-12-04T10:00:00Z INFO start\n",
            "2026-12-04T10:00:10Z ERROR burst-1\n",
            "2026-12-04T10:00:15Z WARN burst-2\n",
            "2026-12-04T10:05:00Z INFO end\n",
        );
        let hist =
            compute_time_histogram_small(raw.as_bytes(), "UTF-8", 4, 12, &CancelToken::new());
        assert!(hist.has_timestamps);
        assert!(!hist.sampled);
        assert_eq!(hist.buckets.len(), 12);
        assert_eq!(hist.total_matched, 4);
        assert_eq!(hist.total_errors, 1);
        assert_eq!(hist.total_warns, 1);
        assert_eq!(hist.peak_error_bucket_idx, Some(0));
        assert!(hist.largest_gap_start_idx.is_some());
        assert!(hist.largest_gap_end_idx.is_some());

        // Filter linkage + ignore time_range test
        let compiled = CompiledFilter::compile(&crate::filter::TextFilterQuery {
            levels: vec!["error".to_string()],
            start_ts_ms: Some(1_764_842_700_000), // far after 10:00:10Z, ignored by timeline!
            ..Default::default()
        })
        .unwrap();
        let filtered_hist = compute_time_histogram_small_with_options(
            raw.as_bytes(),
            "UTF-8",
            4,
            &TimeHistogramOptions {
                bucket_count: 12,
                zoom_start_ms: None,
                zoom_end_ms: None,
                filter: Some(&compiled),
            },
            &CancelToken::new(),
        );
        assert!(filtered_hist.filtered);
        assert_eq!(filtered_hist.total_matched, 1);
        assert_eq!(filtered_hist.total_errors, 1);
        assert_eq!(filtered_hist.peak_error_bucket_idx, Some(0));
    }

    #[test]
    fn sanitizes_sensitive_tokens_jwt_email_and_ip_in_excerpts() {
        let line = "Authorization: Bearer secret_abc12345 user=ops@example.com api_key=\"k-999999\" src=10.20.30.40 local=127.0.0.1 jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.sigxyz";
        let (clean, count) = sanitize_log_text(line);
        assert!(clean.contains("Bearer [REDACTED_TOKEN]"));
        assert!(clean.contains("user=[REDACTED_EMAIL]"));
        assert!(clean.contains("api_key=\"[REDACTED]\""));
        assert!(clean.contains("src=[REDACTED_IP]"));
        assert!(clean.contains("local=127.0.0.1"));
        assert!(clean.contains("jwt=[REDACTED_JWT]"));
        assert_eq!(count, 5);
    }

    #[test]
    fn large_utf16_histogram_streams_without_read_to_end() {
        use omniview_core::ResourceUri;
        use std::io::Cursor;

        struct MemHandle {
            uri: ResourceUri,
            bytes: Vec<u8>,
        }
        impl ResourceHandle for MemHandle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.bytes.len() as u64)
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn open_reader(&self) -> Result<Box<dyn std::io::Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.bytes.clone())))
            }
            fn open_seekable_reader(
                &self,
            ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.bytes.clone())))
            }
        }

        let mut u16_bytes = vec![0xFF, 0xFE];
        let mut push_u16 = |s: &str| {
            for u in s.encode_utf16() {
                u16_bytes.extend_from_slice(&u.to_le_bytes());
            }
        };
        push_u16("2026-12-05T10:00:00Z INFO start\n");
        push_u16("2026-12-05T10:05:00Z ERROR boom\n");
        push_u16("2026-12-05T10:10:00Z WARN end\n");
        let len = u16_bytes.len() as u64;
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/hist_u16.log").unwrap(),
            bytes: u16_bytes,
        };
        let res = compute_time_histogram_large_with_options(
            &handle,
            "UTF-16LE",
            len,
            3,
            &TimeHistogramOptions::default(),
            &CancelToken::new(),
        )
        .unwrap();
        assert!(res.has_timestamps);
        assert_eq!(res.total_matched, 3);
        assert_eq!(res.total_errors, 1);
        assert_eq!(res.total_warns, 1);
    }

    #[test]
    fn sanitizes_headers_url_passwords_private_keys_and_cloud_tokens() {
        let input = concat!(
            "x-api-key: sk-live-1234567890\n",
            "Cookie: session=abc123; theme=dark\n",
            "GET https://deploy:s3cret-pass@example.com/path HTTP/1.1\n",
            "aws AKIAIOSFODNN7EXAMPLE gh ghp_1234567890abcdefghij1234567890abcd\n",
            "-----BEGIN RSA PRIVATE KEY-----\nMIIsecretmaterial\n-----END RSA PRIVATE KEY-----\n",
            "Authorization: Token abcdefghijklmnop\n",
        );
        let (clean, count) = sanitize_log_text(input);
        for secret in [
            "sk-live-1234567890",
            "session=abc123",
            "s3cret-pass",
            "AKIAIOSFODNN7EXAMPLE",
            "ghp_1234567890abcdefghij1234567890abcd",
            "MIIsecretmaterial",
            "abcdefghijklmnop",
        ] {
            assert!(!clean.contains(secret), "{secret} leaked in {clean}");
        }
        assert!(clean.contains("[REDACTED_PRIVATE_KEY]"));
        assert!(clean.contains("https://deploy:[REDACTED]@example.com/path"));
        assert_eq!(count, 7, "{clean}");
    }

    #[test]
    fn large_histogram_regex_filter_scans_long_line_windows_and_marks_partial() {
        use omniview_core::ResourceUri;
        use std::io::Cursor;

        struct MemHandle {
            uri: ResourceUri,
            bytes: Vec<u8>,
        }
        impl ResourceHandle for MemHandle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.bytes.len() as u64)
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn open_reader(&self) -> Result<Box<dyn std::io::Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.bytes.clone())))
            }
            fn open_seekable_reader(
                &self,
            ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.bytes.clone())))
            }
        }

        let mut raw = Vec::new();
        raw.extend_from_slice(b"2026-12-05T10:00:00Z INFO start\n");
        raw.extend_from_slice(b"2026-12-05T10:05:00Z ERROR ");
        raw.extend(std::iter::repeat_n(b'x', 200 * 1024));
        raw.extend_from_slice(b" DEEP_NEEDLE_42\n");
        raw.extend_from_slice(b"2026-12-05T10:10:00Z INFO end\n");
        let len = raw.len() as u64;
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/hist_long.log").unwrap(),
            bytes: raw,
        };
        let compiled = CompiledFilter::compile(&crate::filter::TextFilterQuery {
            include: "DEEP_NEEDLE_[0-9]+".to_string(),
            case_sensitive: true,
            use_regex: true,
            ..Default::default()
        })
        .unwrap();
        let res = compute_time_histogram_large_with_options(
            &handle,
            "UTF-8",
            len,
            3,
            &TimeHistogramOptions {
                bucket_count: 12,
                filter: Some(&compiled),
                ..Default::default()
            },
            &CancelToken::new(),
        )
        .unwrap();
        assert_eq!(res.total_matched, 1, "{res:?}");
        assert!(res.partial, "windowed long line must be marked partial");
    }

    /// LOG-01: the allocation-free ms extractor must agree with the
    /// allocating one on every timestamp shape, including matched text.
    #[test]
    fn timestamp_ms_extractor_matches_allocating_extractor() {
        let lines = [
            "2026-12-20T08:00:00.123 ERROR iso with millis",
            "2026-12-20 08:00:00+08:00 INFO iso with zone",
            "[2026/12/20 08:00:00] WARN slash date",
            "{\"ts\": 1797724800123, \"level\": \"error\"}",
            "{\"timestamp\":1797724800}",
            "{\"time\": 1797724800123}",
            "08:00:00.500 DEBUG time only",
            "no timestamp at all ERROR",
            "req=1234567890123 not an epoch key",
        ];
        for line in lines {
            let full = extract_line_timestamp(line);
            assert_eq!(
                extract_line_timestamp_ms(line),
                full.as_ref().map(|e| e.ts_ms),
                "{line}"
            );
            if let Some(ext) = full {
                assert!(
                    line.contains(&ext.matched),
                    "{line} matched {:?}",
                    ext.matched
                );
            }
        }
    }
}
