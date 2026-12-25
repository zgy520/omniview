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
/// LOG-16: sub-windows per minimap bucket. One 4 KiB window at each bucket
/// start phase-locks with periodic fixed-length logs (e.g. an ERROR every
/// 1000 lines of 81 B is systematically missed by every window, so the
/// scaled estimate stays 0). Splitting the same byte budget into jittered
/// sub-windows breaks that alignment without reading more bytes.
const SAMPLE_SUBWINDOWS: u64 = 4;
const BOUNDARY_PROBE_BYTES: usize = 64 * 1024;
pub(crate) const DAY_MS: i64 = 86_400_000;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub first_error_line: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub first_warn_line: Option<u64>,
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

fn parse_unix_epoch_token(token: &str) -> Option<i64> {
    let trimmed = token.trim();
    if trimmed.len() == 10 && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let secs = parse_ascii_uint(trimmed.as_bytes())?;
        if (1_000_000_000..=9_999_999_999).contains(&secs) {
            return Some(secs * 1000);
        }
    } else if trimmed.len() == 13 && trimmed.bytes().all(|b| b.is_ascii_digit()) {
        let ms = parse_ascii_uint(trimmed.as_bytes())?;
        if (1_000_000_000_000..=9_999_999_999_999).contains(&ms) {
            return Some(ms);
        }
    }
    None
}

/// Core of [`extract_line_timestamp`]: `(ts_ms, has_date, matched_start, matched_end)`
/// with the matched range relative to `line`. Allocation-free so per-line
/// filter scans can use [`extract_line_timestamp_ms`] without building the
/// matched substring for every line (LOG-01).
fn extract_timestamp_core(line: &str) -> Option<(i64, bool, usize, usize)> {
    // A leading ISO timestamp is ASCII. Parse it before walking 180 Unicode
    // scalars on every record. Bound even unusually long fractional seconds.
    const PREFIX_CHARS: usize = 180;
    let prefix = &line.as_bytes()[..line.len().min(PREFIX_CHARS)];
    if let Some((ts_ms, end)) = parse_iso_datetime_at(prefix, 0, false) {
        return Some((ts_ms, true, 0, end));
    }
    let head = if line.len() <= PREFIX_CHARS {
        line
    } else {
        &line[..line
            .char_indices()
            .nth(PREFIX_CHARS)
            .map_or(line.len(), |(idx, _)| idx)]
    };
    let bytes = head.as_bytes();

    // Scan the bounded prefix for an embedded ISO-like date and time.
    for i in 1..bytes.len().saturating_sub(18) {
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
            if let Some(ms) = parse_unix_epoch_token(&after[..digit_len]) {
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
            return Some((time_ms.rem_euclid(DAY_MS), false, i, end));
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

/// Keep the date-presence bit alongside the allocation-free millisecond clock.
pub(crate) fn extract_timestamp_kind(line: &str) -> Option<(i64, bool)> {
    extract_timestamp_core(line).map(|(ts_ms, has_date, _, _)| (ts_ms, has_date))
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
    if let Some(epoch_ms) = parse_unix_epoch_token(trimmed) {
        return Some(epoch_ms);
    }
    if let Some((time_ms, _)) = parse_time_at(bytes, 0, true) {
        return Some(match reference_day_ms {
            Some(day_start) => day_start + time_ms,
            None => time_ms.rem_euclid(DAY_MS),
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

/// Match buckets by byte offset, matching the sampled minimap's byte
/// coordinate (exact paths bucket both errors and matches by line).
pub(crate) fn apply_matched_offsets(
    buckets: &mut [MinimapBucket],
    file_size: u64,
    matched_offsets: impl Iterator<Item = u64>,
) {
    if buckets.is_empty() || file_size == 0 {
        return;
    }
    let count = buckets.len() as u64;
    for off in matched_offsets {
        let idx = ((off.min(file_size - 1) * count) / file_size) as usize;
        if let Some(bucket) = buckets.get_mut(idx) {
            bucket.match_count = bucket.match_count.saturating_add(1);
        }
    }
}

pub(crate) fn apply_matched_lines_iter(
    buckets: &mut [MinimapBucket],
    total_lines: u64,
    matched_lines: impl Iterator<Item = u64>,
) {
    if buckets.is_empty() || total_lines == 0 {
        return;
    }
    let count = buckets.len() as u64;
    for ln in matched_lines {
        let idx = ((ln.min(total_lines - 1) * count) / total_lines) as usize;
        if let Some(bucket) = buckets.get_mut(idx) {
            bucket.match_count = bucket.match_count.saturating_add(1);
        }
    }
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

/// LOG-18: turn raw sampled hits per bucket into bucket estimates.
///
/// Scaling each bucket by span/counted-bytes is unbiased for the total
/// but useless as a distribution when hits are sparse: a bucket with
/// one sampled hit reports the full scale factor (e.g. 91) and its
/// neighbours report 0, so uniform errors look like fake bursts. The
/// sampled data cannot localize sparse hits to one bucket, so the
/// estimate spreads each hit over a neighbourhood whose width adapts
/// to the number of sampled hits (few hits → wide, honest blur; many
/// hits → narrow, near-exact), shrinks toward the file-wide mean with
/// a weight that likewise fades as hits accumulate, and renormalizes
/// to the scaled total so bucket sums and level totals agree exactly.
/// High coverage (small UTF-16 files on the sampled path) fades both
/// effects out, leaving the exact scaled counts. Buckets that were
/// never sampled (cancellation, read failure) stay 0 rather than
/// inheriting a fabricated distribution.
fn estimate_sampled_buckets(
    raw_hits: &[u32],
    counted_bytes: &[u64],
    bucket_spans: &[u64],
) -> (Vec<u32>, u64) {
    let bucket_count = raw_hits.len();
    let mut estimates = vec![0u32; bucket_count];
    let active: Vec<usize> = (0..bucket_count)
        .filter(|&i| counted_bytes[i] > 0 && bucket_spans[i] > 0)
        .collect();
    if active.is_empty() {
        return (estimates, 0);
    }
    // Unbiased per-bucket scaled counts and their total.
    let scaled: Vec<f64> = active
        .iter()
        .map(|&i| raw_hits[i] as f64 * bucket_spans[i] as f64 / counted_bytes[i] as f64)
        .collect();
    let total = scaled.iter().sum::<f64>().round() as u64;
    if total == 0 {
        return (estimates, 0);
    }
    let sampled_hits: u64 = active.iter().map(|&i| raw_hits[i] as u64).sum();
    let coverage = {
        let counted: u64 = active.iter().map(|&i| counted_bytes[i]).sum();
        let span: u64 = active.iter().map(|&i| bucket_spans[i]).sum();
        (counted as f64 / span.max(1) as f64).clamp(0.0, 1.0)
    };
    let trust = 1.0 - coverage;
    let mean = total as f64 / active.len() as f64;
    // Neighbourhood width in buckets: with K sampled hits over B
    // buckets the hits are ~B/K buckets apart, so a kernel narrower
    // than that mostly interpolates zeros between spikes.
    let sigma = ((active.len() as f64 / sampled_hits.max(1) as f64)
        .clamp(1.0, (active.len() as f64 / 6.0).max(1.0)))
        * trust;
    let prior_weight = (8.0 / (8.0 + sampled_hits as f64)) * trust;
    let mut smoothed = vec![0f64; active.len()];
    if sigma < 0.5 {
        smoothed.copy_from_slice(&scaled);
    } else {
        let radius = (3.0 * sigma).ceil() as i64;
        for (pos, &idx) in active.iter().enumerate() {
            let mut weight_sum = 0.0;
            let mut value_sum = 0.0;
            for (other_pos, &other_idx) in active.iter().enumerate() {
                let distance = idx as i64 - other_idx as i64;
                if distance.abs() > radius {
                    continue;
                }
                let weight = (-(distance as f64 * distance as f64) / (2.0 * sigma * sigma)).exp();
                weight_sum += weight;
                value_sum += weight * scaled[other_pos];
            }
            // Edge buckets renormalize over the available neighbours
            // instead of treating outside-the-file as zero density.
            smoothed[pos] = if weight_sum > 0.0 {
                value_sum / weight_sum
            } else {
                scaled[pos]
            };
        }
    }
    let mut values: Vec<f64> = smoothed
        .iter()
        .map(|value| (1.0 - prior_weight) * value + prior_weight * mean)
        .collect();
    // Renormalize to the scaled total, then round by largest remainder
    // so the integer bucket sum equals the total exactly.
    let value_sum: f64 = values.iter().sum();
    if value_sum > 0.0 {
        let factor = total as f64 / value_sum;
        for value in &mut values {
            *value *= factor;
        }
    }
    let mut assigned = 0u64;
    let mut remainders: Vec<(usize, f64)> = Vec::with_capacity(active.len());
    for (pos, &idx) in active.iter().enumerate() {
        let floor = values[pos].floor().max(0.0);
        let count = (floor as u64).min(u32::MAX as u64);
        estimates[idx] = count as u32;
        assigned += count;
        remainders.push((idx, values[pos] - floor));
    }
    remainders.sort_by(|a, b| {
        b.1.partial_cmp(&a.1)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(a.0.cmp(&b.0))
    });
    let mut leftover = total.saturating_sub(assigned);
    for (idx, _) in remainders {
        if leftover == 0 {
            break;
        }
        if estimates[idx] < u32::MAX {
            estimates[idx] += 1;
            leftover -= 1;
        }
    }
    (estimates, total)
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

    // For files > 16 MiB (or UTF-16 large files), sample each bucket with
    // jittered sub-windows totalling 4 KiB in O(B) bytes.
    // LOG-14: sampled counts are scaled to estimated bucket/file totals so
    // they share semantics with exact counts (`sampled`/`partial` still
    // mark them as estimates).
    // LOG-16: a single window at the bucket start phase-locks with
    // periodic fixed-length logs — an ERROR every 1000 lines of 81 B was
    // missed by every window, so scaling still produced error=0. Four
    // sub-windows at deterministic golden-ratio-jittered positions inside
    // the bucket break the alignment; only complete lines are counted
    // (edge fragments would misclassify), and scaling uses the counted
    // complete-line bytes so the density estimate stays unbiased.
    // LOG-18: per-bucket scaling alone projects the sampling windows
    // onto the distribution — with sparse errors a bucket either
    // samples zero hits (scaled 0) or one hit (scaled by the full
    // span/coverage ratio, e.g. 91), so uniform errors rendered as a
    // few fake bursts. Bucket estimates therefore go through
    // `estimate_sampled_buckets` (spatial smoothing + shrinkage to the
    // file-wide mean, both fading out as sampled hits/coverage grow),
    // renormalized so bucket sums and `level_counts` share one total.
    // The sampled byte budget is unchanged.
    let mut sampled_bytes = 0u64;
    let mut raw_errors = vec![0u32; clamped_buckets];
    let mut raw_warns = vec![0u32; clamped_buckets];
    let mut counted_per_bucket = vec![0u64; clamped_buckets];
    let mut span_per_bucket = vec![0u64; clamped_buckets];
    if file_size > 0 {
        let mut reader = handle.open_seekable_reader()?;
        let mut window = vec![0u8; SAMPLE_WINDOW_BYTES];
        for idx in 0..clamped_buckets {
            if cancel.is_cancelled() {
                break;
            }
            let span_start = (idx as u64 * file_size) / (clamped_buckets as u64);
            let span_end = ((idx as u64 + 1) * file_size) / (clamped_buckets as u64);
            let bucket_span = span_end - span_start;
            if bucket_span == 0 {
                continue;
            }
            // Tiny spans (small UTF-16 files on this path) keep one window;
            // splitting would only re-read overlapping bytes.
            let subwindows = if bucket_span > SAMPLE_WINDOW_BYTES as u64 {
                SAMPLE_SUBWINDOWS
            } else {
                1
            };
            let sub_bytes = (SAMPLE_WINDOW_BYTES as u64 / subwindows) as usize;
            let mut win_error = 0u32;
            let mut win_warn = 0u32;
            let mut counted_bytes = 0u64;
            for j in 0..subwindows {
                if cancel.is_cancelled() {
                    break;
                }
                let seg_start = span_start + bucket_span * j / subwindows;
                let seg_end = span_start + bucket_span * (j + 1) / subwindows;
                let max_pos = seg_end.saturating_sub(sub_bytes as u64);
                // Deterministic golden-ratio jitter: equidistributed
                // positions that do not repeat with any line period.
                let frac = ((idx as u64 * SAMPLE_SUBWINDOWS + j + 1) as f64
                    * 0.618_033_988_749_894_9)
                    .fract();
                let raw_offset = if max_pos > seg_start {
                    seg_start + (frac * (max_pos - seg_start) as f64) as u64
                } else {
                    seg_start
                };
                let offset = if utf16 { raw_offset & !1 } else { raw_offset };
                if reader.seek(SeekFrom::Start(offset)).is_err() {
                    continue;
                }
                let mut n = 0usize;
                while n < sub_bytes {
                    match reader.read(&mut window[n..sub_bytes]) {
                        Ok(0) => break,
                        Ok(read) => n += read,
                        Err(_) => break,
                    }
                }
                if n == 0 {
                    continue;
                }
                // Count complete lines only (non-UTF-16): drop the head
                // fragment unless the window starts at the file start, and
                // the tail fragment unless it ends at EOF. Files without
                // LF in the window (CR-only, huge lines) fall back to
                // fragment counting as before.
                let (count_start, count_end) = if utf16 {
                    (0, n)
                } else {
                    let head = if offset == 0 {
                        0
                    } else {
                        memchr::memchr(b'\n', &window[..n])
                            .map(|p| p + 1)
                            .unwrap_or(n)
                    };
                    let tail = if offset + n as u64 >= file_size {
                        n
                    } else {
                        memchr::memrchr(b'\n', &window[..n])
                            .map(|p| p + 1)
                            .unwrap_or(0)
                    };
                    if head < tail {
                        (head, tail)
                    } else {
                        (0, n)
                    }
                };
                counted_bytes += (count_end - count_start) as u64;
                let decoded = decode_bytes(&window[count_start..count_end], encoding, offset == 0);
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
                        LogLevel::Error => win_error += 1,
                        LogLevel::Warn => win_warn += 1,
                        _ => {}
                    }
                }
            }
            if counted_bytes > 0 {
                sampled_bytes += counted_bytes;
                raw_errors[idx] = win_error;
                raw_warns[idx] = win_warn;
                counted_per_bucket[idx] = counted_bytes;
                span_per_bucket[idx] = bucket_span;
            }
        }
    }
    if sampled_bytes > 0 {
        let (error_buckets, error_total) =
            estimate_sampled_buckets(&raw_errors, &counted_per_bucket, &span_per_bucket);
        let (warn_buckets, warn_total) =
            estimate_sampled_buckets(&raw_warns, &counted_per_bucket, &span_per_bucket);
        for (bucket, (error_count, warn_count)) in buckets
            .iter_mut()
            .zip(error_buckets.into_iter().zip(warn_buckets))
        {
            bucket.error_count = error_count;
            bucket.warn_count = warn_count;
        }
        // One source for both views: the level totals are exactly the
        // bucket sums (LOG-18), not a separately scaled estimate.
        level_counts.error = error_total;
        level_counts.warn = warn_total;
    }
    if sampled_bytes > 0 && file_size > sampled_bytes {
        let scale_total = |count: u64| count * file_size / sampled_bytes;
        level_counts.info = scale_total(level_counts.info);
        level_counts.debug = scale_total(level_counts.debug);
        level_counts.other = scale_total(level_counts.other);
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

pub(crate) fn empty_histogram(sampled: bool, filtered: bool) -> TextTimeHistogramResponse {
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
    let span_ms = max_ms.saturating_sub(min_ms);
    // Invert record_bucket_hit exactly. The filter accepts inclusive endpoints,
    // so adjacent buckets must not share their boundary millisecond.
    let width = i128::from(span_ms) + 1;
    let b_count = width.min(b_count as i128) as usize;
    let boundary =
        |i: usize| min_ms as i128 + (width * i as i128 + b_count as i128 - 1) / b_count as i128;
    (0..b_count)
        .map(|idx| {
            let start_ms = boundary(idx) as i64;
            let end_ms = (boundary(idx + 1) - 1) as i64;
            TimeHistogramBucket {
                start_ms,
                end_ms,
                label: format_timestamp_label(start_ms, span_ms),
                start_line: (idx as u64 * total_lines.max(1)) / (b_count as u64),
                first_error_line: None,
                first_warn_line: None,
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
        let numer = (ts_ms as i128 - min_ms as i128).max(0) * b_count as i128;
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
        LogLevel::Error => {
            b.first_error_line.get_or_insert(line_number);
            b.error_count = b.error_count.saturating_add(1);
        }
        LogLevel::Warn => {
            b.first_warn_line.get_or_insert(line_number);
            b.warn_count = b.warn_count.saturating_add(1);
        }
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

    // Absolute dates and day-relative clocks inhabit different coordinate
    // spaces. No calendar day may be inferred for an undated entry.
    let first_kind = samples[0].has_date;
    if samples.iter().any(|sample| sample.has_date != first_kind) {
        let mut response = empty_histogram(sampled, filtered);
        response.partial = true;
        return response;
    }
    let normalized: Vec<(u64, i64, LogLevel)> = samples
        .into_iter()
        .map(|s| (s.line_number, s.ts_ms, s.level))
        .collect();

    let natural_min = normalized.iter().map(|s| s.1).min().unwrap_or(0);
    let natural_max = normalized.iter().map(|s| s.1).max().unwrap_or(natural_min);
    let (min_ms, max_ms) = match (opts.zoom_start_ms, opts.zoom_end_ms) {
        (Some(zs), Some(ze)) => (zs.min(ze), zs.max(ze)),
        (Some(zs), None) => (zs.min(natural_max), natural_max),
        (None, Some(ze)) => (natural_min, natural_min.max(ze)),
        (None, None) => (natural_min, natural_max),
    };
    let span_ms = max_ms.saturating_sub(min_ms);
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

/// Aggregate only the exact materialized source rows of an active reverse
/// query. Using offsets avoids reparsing the entire prefix for a small suffix
/// or last-N selection. Row buffers are bounded and cancellations checked
/// between batches; the aggregate sample count is bounded by MAX_FILTER_MATCHES.
pub(crate) fn compute_scoped_time_histogram(
    bridge: &dyn omniview_viewer_text::TextSessionBridge,
    mut rows: Vec<(u64, u64)>,
    offsets_valid: bool,
    total_lines: u64,
    opts: &TimeHistogramOptions<'_>,
    cancel: &CancelToken,
    mut partial: bool,
) -> Result<TextTimeHistogramResponse, AppError> {
    // Ascending order is required for the first-error/warn anchor semantics.
    rows.sort_unstable_by_key(|row| row.0);
    rows.dedup_by_key(|row| row.0);
    let mut samples = Vec::new();
    for batch in rows.chunks(128) {
        if cancel.is_cancelled() {
            partial = true;
            break;
        }
        let lines = if offsets_valid {
            bridge.read_lines_at_offsets(batch, 0, 16_384)?
        } else {
            let nums: Vec<u64> = batch.iter().map(|row| row.0).collect();
            bridge.read_lines_by_numbers(&nums, 0, 16_384)?
        };
        partial |= lines.len() != batch.len();
        for line in lines {
            // Like the existing filtered histogram, do not assign an
            // invented timestamp to stack/continuation lines.
            partial |= line.truncated;
            if let Some((ts_ms, has_date, _, _)) = extract_timestamp_core(&line.text) {
                samples.push(HistogramSample {
                    line_number: line.line_number,
                    ts_ms,
                    has_date,
                    level: detect_log_level(&line.text),
                });
            }
        }
    }
    let mut response = finalize_histogram(samples, opts, total_lines, false);
    response.filtered = true;
    response.partial |= partial || cancel.is_cancelled();
    Ok(response)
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
    resp.partial |= cancel.is_cancelled() && pos < bytes.len();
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

    // Probe the edges to seed the range.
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
    // Never stretch a dated axis back to midnight of the Unix epoch because
    // of an unrelated clock-only row. The scan can correct this initial guess.
    let probe_has_date = probe_pts.iter().any(|&(_, dated)| dated);
    let mut file_min_ms = i64::MAX;
    let mut file_max_ms = i64::MIN;
    for (ts, dated) in probe_pts {
        if dated != probe_has_date {
            continue;
        }
        file_min_ms = file_min_ms.min(ts);
        file_max_ms = file_max_ms.max(ts);
    }
    if file_min_ms > file_max_ms {
        file_min_ms = 0;
        file_max_ms = 0;
    }
    let mut retried = false;
    loop {
        let (min_ms, max_ms) = match (opts.zoom_start_ms, opts.zoom_end_ms) {
            (Some(zs), Some(ze)) => (zs.min(ze), zs.max(ze)),
            (Some(zs), None) => (zs.min(file_max_ms), file_max_ms),
            (None, Some(ze)) => (file_min_ms, file_min_ms.max(ze)),
            (None, None) => (file_min_ms, file_max_ms),
        };
        let span_ms = max_ms.saturating_sub(min_ms);
        let b_count = opts.bucket_count.clamp(12, 72);
        let mut buckets = build_time_buckets(min_ms, max_ms, b_count, total_lines);
        let mut bucket_has_line = vec![false; buckets.len()];
        reader
            .seek(SeekFrom::Start(0))
            .map_err(|err| AppError::internal(err.to_string()))?;
        let mut line_no = 0u64;
        let mut last_ts = None;
        let mut observed_min = i64::MAX;
        let mut observed_max = i64::MIN;
        let mut partial_scan = false;
        let mut saw_clock = false;
        let mut saw_date = false;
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
            if seg.is_first {
                line_head.clear();
                if !seg.is_last {
                    let mut end = seg.text.len().min(4096);
                    while !seg.text.is_char_boundary(end) {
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
            }
            if !(seg.is_first && seg.is_last) {
                if let Some(f) = opts.filter {
                    f.eval_segment_flags(&seg.text, &mut seen_includes, &mut seen_exclude);
                }
            }
            if !seg.is_last {
                return Ok(ControlFlow::Continue(()));
            }
            let line = if seg.is_first {
                seg.text.as_ref()
            } else {
                line_head.as_str()
            };
            let timestamp = extract_timestamp_kind(line);
            if let Some((t, _)) = timestamp {
                last_ts = Some(t);
            }
            let chosen = if filtered {
                timestamp.map(|(t, _)| t)
            } else {
                last_ts
            };
            let in_range = chosen.filter(|t| (min_ms..=max_ms).contains(t));
            // Only matching timestamps can establish or invalidate the axis.
            // With fixed zoom bounds, skip off-screen rows of an already known kind.
            let need_observed = opts.zoom_start_ms.is_none() || opts.zoom_end_ms.is_none();
            let check_kind =
                timestamp.is_some_and(|(_, dated)| if dated { !saw_date } else { !saw_clock });
            if in_range.is_some() || check_kind || (need_observed && timestamp.is_some()) {
                let (ok, level) = match opts.filter {
                    Some(f) if seg.is_first => f.matches_without_time_range(line),
                    Some(f) => (
                        !seen_exclude
                            && f.includes_satisfied(&seen_includes)
                            && f.allows_level(head_lvl),
                        head_lvl,
                    ),
                    None => (true, detect_log_level(line)),
                };
                if ok {
                    if let Some((t, dated)) = timestamp {
                        saw_date |= dated;
                        saw_clock |= !dated;
                        if saw_date && saw_clock {
                            return Ok(ControlFlow::Break(()));
                        }
                        observed_min = observed_min.min(t);
                        observed_max = observed_max.max(t);
                    }
                    if let Some(t) = in_range {
                        record_bucket_hit(
                            &mut buckets,
                            &mut bucket_has_line,
                            min_ms,
                            span_ms,
                            t,
                            line_no,
                            level,
                        );
                    }
                }
            }
            line_no += 1;
            Ok(ControlFlow::Continue(()))
        };

        if utf16 {
            stream_utf16_lines(
                reader.as_mut(),
                encoding,
                0,
                Some(file_size),
                64 * 1024,
                overlap_bytes,
                cancel,
                &mut handle_seg,
            )?;
        } else {
            stream_byte_lines(
                reader.as_mut(),
                encoding,
                0,
                Some(file_size),
                true,
                64 * 1024,
                overlap_bytes,
                cancel,
                &mut handle_seg,
            )?;
        }

        if saw_date && saw_clock {
            let mut response = empty_histogram(false, filtered);
            response.partial = true;
            return Ok(response);
        }
        if observed_min > observed_max {
            // Filter matched nothing timestamped: keep the timeline
            // boundary as zero buckets (same as the small path).
            if filtered && (file_min_ms <= file_max_ms) && max_ms >= min_ms {
                let mut resp = enrich_histogram_anomalies(buckets, min_ms, max_ms, false, filtered);
                resp.has_timestamps = file_max_ms > file_min_ms || opts.zoom_start_ms.is_some();
                resp.partial = partial_scan || cancel.is_cancelled();
                return Ok(resp);
            }
            let mut empty = empty_histogram(false, filtered);
            empty.partial = partial_scan || cancel.is_cancelled();
            return Ok(empty);
        }
        // A delayed event outside the probes requires rebucketing. The full pass
        // gives exact bounds. Never loop on a changing or non-snapshot source.
        // LOG-50: the edge probes are unfiltered, so a dense filter whose
        // hits cluster in a minute can inherit a decade-wide axis from two
        // outlier INFO rows and collapse into one bucket. When the matched
        // span is less than half the axis, rebucket on the matched range —
        // the same axis the small-file and scoped paths already produce.
        // Zoom bounds are the user's axis and are never narrowed.
        let filtered_narrower = filtered
            && ((opts.zoom_start_ms.is_none() && observed_min > min_ms)
                || (opts.zoom_end_ms.is_none() && observed_max < max_ms))
            && observed_max.saturating_sub(observed_min).saturating_mul(2) < span_ms;
        if !retried
            && !cancel.is_cancelled()
            && ((saw_date != probe_has_date
                && (opts.zoom_start_ms.is_none() || opts.zoom_end_ms.is_none()))
                || (opts.zoom_start_ms.is_none() && observed_min < file_min_ms)
                || (opts.zoom_end_ms.is_none() && observed_max > file_max_ms)
                || filtered_narrower)
        {
            file_min_ms = observed_min;
            file_max_ms = observed_max;
            retried = true;
            continue;
        }
        let mut resp = enrich_histogram_anomalies(buckets, min_ms, max_ms, false, filtered);
        resp.partial = partial_scan
            || cancel.is_cancelled()
            || (opts.zoom_start_ms.is_none() && observed_min < min_ms)
            || (opts.zoom_end_ms.is_none() && observed_max > max_ms);
        return Ok(resp);
    }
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
        assert_eq!(hist.buckets[0].start_line, 0);
        assert_eq!(hist.buckets[0].first_error_line, Some(1));
        assert_eq!(hist.buckets[0].first_warn_line, Some(2));
        assert!(hist
            .buckets
            .iter()
            .skip(1)
            .all(|b| b.first_error_line.is_none() && b.first_warn_line.is_none()));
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
    fn large_filtered_histogram_axis_follows_matched_span_not_edge_outliers() {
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
        // LOG-50: 300k ERRORs inside 60s, bracketed by INFO a decade apart.
        let mut raw = String::from("2020-01-01T00:00:00Z INFO first\n");
        for i in 0..300_000u32 {
            raw.push_str(&format!(
                "2026-12-04T10:00:{:02}.{:03}Z ERROR burst-{i}\n",
                i / 5000,
                i % 1000
            ));
        }
        raw.push_str("2030-01-01T00:00:00Z INFO last\n");
        let len = raw.len() as u64;
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/dense.log").unwrap(),
            bytes: raw.into_bytes(),
        };
        let compiled = CompiledFilter::compile(&crate::filter::TextFilterQuery {
            levels: vec!["error".to_string()],
            ..Default::default()
        })
        .unwrap();
        let res = compute_time_histogram_large_with_options(
            &handle,
            "UTF-8",
            len,
            300_002,
            &TimeHistogramOptions {
                bucket_count: 48,
                zoom_start_ms: None,
                zoom_end_ms: None,
                filter: Some(&compiled),
            },
            &CancelToken::new(),
        )
        .unwrap();
        assert_eq!(res.total_matched, 300_000);
        assert_eq!(res.total_errors, 300_000);
        let span = res.max_ms.unwrap() - res.min_ms.unwrap();
        assert!(
            span <= 60_000,
            "axis span {span}ms must follow the matched minute"
        );
        assert!(res.buckets.iter().filter(|b| b.total_count > 0).count() > 1);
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

    #[test]
    fn sampled_minimap_scales_counts_to_estimated_totals() {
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
        // >16 MiB, every 10th line ERROR: sampled estimate must be in
        // the right ballpark, not the raw window count (LOG-14).
        let mut raw = Vec::new();
        let mut lines = 0u64;
        let mut errors = 0u64;
        while raw.len() <= 17 * 1024 * 1024 {
            if lines.is_multiple_of(10) {
                raw.extend_from_slice(b"2026-12-04T10:00:00Z ERROR boom padding padding\n");
                errors += 1;
            } else {
                raw.extend_from_slice(b"2026-12-04T10:00:00Z INFO ok padding padding pad\n");
            }
            lines += 1;
        }
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/big.log").unwrap(),
            bytes: raw.clone(),
        };
        let resp = compute_minimap_large(
            &handle,
            "UTF-8",
            raw.len() as u64,
            lines,
            120,
            None,
            &CancelToken::new(),
        )
        .unwrap();
        assert!(resp.sampled);
        let est = resp.level_counts.error;
        assert!(
            est > errors / 2 && est < errors * 2,
            "estimated {est} vs actual {errors}"
        );
        let bucket_errors: u64 = resp.buckets.iter().map(|b| b.error_count as u64).sum();
        assert!(bucket_errors > errors / 2, "bucket sum {bucket_errors}");
    }

    #[test]
    fn sampled_minimap_jitter_breaks_fixed_length_phase_lock() {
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
        // LOG-16 regression: fixed 81-byte lines, one ERROR every 1000
        // lines, 200 buckets over >16 MiB. A single 4 KiB window at each
        // bucket start (span = 1100 lines) phase-locks between ERRORs and
        // reports error=0; jittered sub-windows must estimate non-zero.
        let total_lines = 220_000u64;
        let mut raw = Vec::with_capacity((total_lines * 81) as usize);
        let mut errors = 0u64;
        for n in 0..total_lines {
            let level = if n % 1000 == 999 {
                errors += 1;
                "ERROR"
            } else {
                "INFO"
            };
            let mut line = format!("2026-12-04T10:00:00Z {level} line-{n}");
            while line.len() < 80 {
                line.push(' ');
            }
            line.push('\n');
            assert_eq!(line.len(), 81);
            raw.extend_from_slice(line.as_bytes());
        }
        assert!(raw.len() as u64 > FULL_MINIMAP_MAX_BYTES);
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/fixed.log").unwrap(),
            bytes: raw.clone(),
        };
        let resp = compute_minimap_large(
            &handle,
            "UTF-8",
            raw.len() as u64,
            total_lines,
            200,
            None,
            &CancelToken::new(),
        )
        .unwrap();
        assert!(resp.sampled && resp.partial);
        let est = resp.level_counts.error;
        assert!(
            est > errors / 4 && est < errors * 4,
            "estimated {est} vs actual {errors}"
        );
        let bucket_errors: u64 = resp.buckets.iter().map(|b| b.error_count as u64).sum();
        assert!(
            bucket_errors > errors / 4 && bucket_errors < errors * 4,
            "bucket sum {bucket_errors} vs actual {errors}"
        );
    }

    struct MinimapMemHandle {
        uri: omniview_core::ResourceUri,
        bytes: Vec<u8>,
    }
    impl ResourceHandle for MinimapMemHandle {
        fn uri(&self) -> &omniview_core::ResourceUri {
            &self.uri
        }
        fn size_bytes(&self) -> Option<u64> {
            Some(self.bytes.len() as u64)
        }
        fn try_local_path(&self) -> Option<&std::path::Path> {
            None
        }
        fn open_reader(&self) -> Result<Box<dyn std::io::Read + Send>, AppError> {
            Ok(Box::new(std::io::Cursor::new(self.bytes.clone())))
        }
        fn open_seekable_reader(
            &self,
        ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
            Ok(Box::new(std::io::Cursor::new(self.bytes.clone())))
        }
    }

    fn fixed_line_log(
        total_lines: u64,
        line_len: usize,
        is_error: impl Fn(u64) -> bool,
    ) -> Vec<u8> {
        let mut raw = Vec::with_capacity((total_lines as usize) * line_len);
        for n in 0..total_lines {
            let level = if is_error(n) { "ERROR" } else { "INFO" };
            let mut line = format!("2026-12-04T10:00:00Z {level} line-{n}");
            while line.len() < line_len - 1 {
                line.push(' ');
            }
            line.push('\n');
            assert_eq!(line.len(), line_len);
            raw.extend_from_slice(line.as_bytes());
        }
        raw
    }

    #[test]
    fn sampled_minimap_uniform_errors_do_not_form_fake_peaks() {
        // LOG-18 regression: ~80 MiB / 700,700 lines, one ERROR every
        // 1000 lines (700 total, truth ~2.9 per bucket over 240
        // buckets). Per-bucket scaling of the 4 KiB sample turned the
        // handful of sampled hits into 67-93-count fake bursts with
        // only 7-9 non-zero buckets.
        let total_lines = 700_700u64;
        let raw = fixed_line_log(total_lines, 114, |n| n % 1000 == 999);
        let errors = 700u64;
        let handle = MinimapMemHandle {
            uri: omniview_core::ResourceUri::parse("file:///D:/uniform.log").unwrap(),
            bytes: raw.clone(),
        };
        let started = std::time::Instant::now();
        let resp = compute_minimap_large(
            &handle,
            "UTF-8",
            raw.len() as u64,
            total_lines,
            240,
            None,
            &CancelToken::new(),
        )
        .unwrap();
        let nonzero = resp.buckets.iter().filter(|b| b.error_count > 0).count();
        let max_bucket = resp.buckets.iter().map(|b| b.error_count).max().unwrap();
        let bucket_sum: u64 = resp.buckets.iter().map(|b| b.error_count as u64).sum();
        eprintln!(
            "LOG-18 uniform: nonzero={nonzero}/240 max={max_bucket} bucket_sum={bucket_sum} \
             level_error={} truth={errors} elapsed={:?}",
            resp.level_counts.error,
            started.elapsed()
        );
        assert!(resp.sampled && resp.partial);
        assert!(nonzero >= 216, "nonzero buckets {nonzero}/240");
        assert!(max_bucket <= 12, "fake peak bucket {max_bucket}");
        assert_eq!(bucket_sum, resp.level_counts.error);
        // Total estimate is bounded by the handful of sampled hits;
        // LOG-18 preserves it exactly rather than improving it.
        assert!(
            resp.level_counts.error > errors / 2 && resp.level_counts.error < errors * 2,
            "estimated {} vs actual {errors}",
            resp.level_counts.error
        );
    }

    #[test]
    fn sampled_minimap_real_burst_stays_localized() {
        // LOG-18 guard: smoothing must not flatten a genuine burst.
        // 1000 ERRORs inside the first 10k of 220k lines (~first 11 of
        // 240 buckets); the peak and most of the mass must stay there.
        let total_lines = 220_000u64;
        let raw = fixed_line_log(total_lines, 81, |n| n < 10_000 && n % 10 == 9);
        let handle = MinimapMemHandle {
            uri: omniview_core::ResourceUri::parse("file:///D:/burst.log").unwrap(),
            bytes: raw.clone(),
        };
        let resp = compute_minimap_large(
            &handle,
            "UTF-8",
            raw.len() as u64,
            total_lines,
            240,
            None,
            &CancelToken::new(),
        )
        .unwrap();
        let bucket_sum: u64 = resp.buckets.iter().map(|b| b.error_count as u64).sum();
        let (peak_idx, peak) = resp
            .buckets
            .iter()
            .enumerate()
            .map(|(i, b)| (i, b.error_count))
            .max_by_key(|(_, c)| *c)
            .unwrap();
        let head_mass: u64 = resp.buckets[..24]
            .iter()
            .map(|b| b.error_count as u64)
            .sum();
        eprintln!(
            "LOG-18 burst: peak_idx={peak_idx} peak={peak} head24={head_mass} \
             bucket_sum={bucket_sum} level_error={}",
            resp.level_counts.error
        );
        assert_eq!(bucket_sum, resp.level_counts.error);
        assert!(peak_idx < 24, "peak bucket {peak_idx}");
        assert!(
            head_mass * 2 >= bucket_sum,
            "head mass {head_mass} of {bucket_sum}"
        );
        assert!(
            (peak as u64) * 240 >= bucket_sum * 4,
            "peak {peak} vs mean {}",
            bucket_sum / 240
        );
    }
}
