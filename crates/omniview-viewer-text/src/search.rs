use crate::encoding::{
    decode_bytes, decode_bytes_cow_with_errors, resolve_encoding, stream_byte_lines,
    stream_utf16_lines, LineSegment,
};
use crate::index::{is_utf16_encoding, LargeTextStorage};
use crate::matcher::{FilterCombineMode, SearchMatcher};
use encoding_rs::Encoding;
use omniview_core::{
    AnchorCoordinate, AppError, CancelToken, EngineEvent, EventSink, ResourceHandle,
};
use std::io::{Read, SeekFrom};
use std::ops::ControlFlow;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const MAX_LINE_SCAN_BYTES: usize = 64 * 1024;
/// Regex window for over-long lines. 512 KiB keeps cancellation and quota
/// checks responsive on multi-MB single lines (LOG-13); matches crossing a
/// window beyond the overlap are reported `partial`, as before.
const MAX_REGEX_LINE_BYTES: usize = 512 * 1024;
/// Overlap between regex scan windows of an over-long line. Matches longer than
/// this (or anchored across a window boundary) can still be missed, which is why
/// windowed lines are reported as `partial` instead of silently complete.
const REGEX_WINDOW_OVERLAP_BYTES: usize = 64 * 1024;
const BATCH_SIZE: usize = 50;
const BATCH_FLUSH_INTERVAL: Duration = Duration::from_millis(16);
const MAX_SEARCH_HITS: usize = 10_000;
const PROGRESS_EVERY_LINES: u64 = 262_144;
const PARALLEL_SEARCH_MIN_BYTES: u64 = 16 * 1024 * 1024;
const PARALLEL_INITIAL_SHARD_BYTES: u64 = 256 * 1024;
const PARALLEL_SHARD_BYTES: u64 = 4 * 1024 * 1024;
const PARALLEL_MAX_WORKERS: usize = 8;
/// Serial newline-alignment budget per shard boundary (LOG-13). A line
/// longer than this makes alignment itself a serial prescan of the line;
/// the wave then degrades to sequential scanning of the remainder, which
/// emits the first hit immediately instead of after alignment + shard scan.
const PARALLEL_ALIGN_BUDGET_BYTES: u64 = 1024 * 1024;

/// Streams confirmed search anchors to `EventSink`:
/// - The very first confirmed hit flushes immediately (0-batch latency for sparse queries).
/// - Subsequent hits flush at `BATCH_SIZE` or after `BATCH_FLUSH_INTERVAL` (16 ms).
struct HitBatchEmitter<'a> {
    sink: &'a dyn EventSink,
    doc_id: u64,
    request_id: u64,
    batch: Vec<AnchorCoordinate>,
    emitted_first: bool,
    last_flush: Instant,
}

impl<'a> HitBatchEmitter<'a> {
    fn new(sink: &'a dyn EventSink, doc_id: u64, request_id: u64) -> Self {
        Self {
            sink,
            doc_id,
            request_id,
            batch: Vec::with_capacity(BATCH_SIZE),
            emitted_first: false,
            last_flush: Instant::now(),
        }
    }

    fn push(&mut self, anchor: AnchorCoordinate) {
        self.batch.push(anchor);
        if !self.emitted_first
            || self.batch.len() >= BATCH_SIZE
            || self.last_flush.elapsed() >= BATCH_FLUSH_INTERVAL
        {
            self.flush();
        }
    }

    fn flush_if_due(&mut self) {
        if !self.batch.is_empty() && self.last_flush.elapsed() >= BATCH_FLUSH_INTERVAL {
            self.flush();
        }
    }

    fn flush(&mut self) {
        if self.batch.is_empty() {
            return;
        }
        self.emitted_first = true;
        self.last_flush = Instant::now();
        self.sink.emit(EngineEvent::SearchHitBatch {
            request_id: self.request_id,
            doc_id: self.doc_id,
            anchors: std::mem::take(&mut self.batch),
        });
    }
}

/// Outcome of one streaming search, reported to the UI as a completion event so a
/// capped / windowed / cancelled scan is never presented as a complete result.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct SearchOutcome {
    pub total_hits: usize,
    pub scanned_lines: u64,
    /// The hit cap was reached; more matches may exist.
    pub truncated: bool,
    /// Some lines were scanned in windows (or contained invalid bytes), so matches
    /// may have been missed or anchors may be approximate.
    pub partial: bool,
    pub cancelled: bool,
}

/// `text` viewer event payload: search progress (`completed: false`) and the final
/// completion (`completed: true`) for one `text.search` request.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextSearchCompleted {
    pub total_hits: u64,
    pub scanned_lines: u64,
    pub truncated: bool,
    pub partial: bool,
    pub cancelled: bool,
    pub completed: bool,
    #[serde(default)]
    pub failed: bool,
}

impl TextSearchCompleted {
    pub const TOPIC: &'static str = "search_completed";
}

fn emit_search_progress(
    sink: &dyn EventSink,
    params: &SearchParams<'_>,
    outcome: &SearchOutcome,
    completed: bool,
) {
    sink.emit(EngineEvent::viewer_event(
        params.doc_id,
        "text",
        TextSearchCompleted::TOPIC,
        Some(params.request_id),
        serde_json::to_value(TextSearchCompleted {
            total_hits: outcome.total_hits as u64,
            scanned_lines: outcome.scanned_lines,
            truncated: outcome.truncated,
            partial: outcome.partial,
            cancelled: outcome.cancelled,
            completed,
            failed: false,
        })
        .expect("search progress serialization"),
    ));
}

/// Emits the terminal search event for one request; the UI keeps its scanning
/// state until this arrives, including on failure.
pub fn emit_search_outcome(
    sink: &dyn EventSink,
    doc_id: u64,
    request_id: u64,
    outcome: &SearchOutcome,
    failed: bool,
) {
    sink.emit(EngineEvent::viewer_event(
        doc_id,
        "text",
        TextSearchCompleted::TOPIC,
        Some(request_id),
        serde_json::to_value(TextSearchCompleted {
            total_hits: outcome.total_hits as u64,
            scanned_lines: outcome.scanned_lines,
            truncated: outcome.truncated,
            partial: outcome.partial,
            cancelled: outcome.cancelled,
            completed: true,
            failed,
        })
        .expect("search completion serialization"),
    ));
}

struct MatchNavigator {
    from_line: u64,
    backward: bool,
    first_hit: Option<u64>,
    after_hit: Option<u64>,
    last_before: Option<u64>,
    last_hit: Option<u64>,
}

impl MatchNavigator {
    fn new(from_line: u64, backward: bool) -> Self {
        Self {
            from_line,
            backward,
            first_hit: None,
            after_hit: None,
            last_before: None,
            last_hit: None,
        }
    }

    fn record(&mut self, line_no: u64) -> bool {
        if self.backward {
            if line_no < self.from_line {
                self.last_before = Some(line_no);
            }
            self.last_hit = Some(line_no);
            false
        } else {
            if self.first_hit.is_none() {
                self.first_hit = Some(line_no);
            }
            if line_no > self.from_line && self.after_hit.is_none() {
                self.after_hit = Some(line_no);
                return true; // early stop once next match after `from_line` is found
            }
            false
        }
    }

    fn finish(self) -> Option<u64> {
        if self.backward {
            self.last_before.or(self.last_hit)
        } else {
            self.after_hit.or(self.first_hit)
        }
    }
}

pub fn find_next_small(
    raw_bytes: &[u8],
    encoding: &str,
    query: &str,
    from_line: u64,
    backward: bool,
    case_sensitive: bool,
    cancel: &CancelToken,
) -> Result<Option<u64>, AppError> {
    if query.is_empty() {
        return Ok(None);
    }
    let compiled = SearchMatcher::compile_search(query, "", case_sensitive, false)?;
    let text = decode_bytes(raw_bytes, encoding, true);
    let mut nav = MatchNavigator::new(from_line, backward);

    for (idx, line) in text.split('\n').enumerate() {
        if idx % 4096 == 0 && cancel.is_cancelled() {
            return Err(AppError::internal("find_next cancelled"));
        }
        let clean = line.strip_suffix('\r').unwrap_or(line);
        if compiled.line_matches(clean) && nav.record(idx as u64) {
            break;
        }
    }
    Ok(nav.finish())
}

struct RangeScanSpec {
    start_offset: u64,
    end_offset: u64,
    file_size: u64,
    start_line: u64,
    want_last: bool,
    stop_before_line: Option<u64>,
}

fn scan_range_for_match(
    handle: &dyn ResourceHandle,
    encoding: &str,
    compiled: &SearchMatcher,
    spec: RangeScanSpec,
    cancel: &CancelToken,
) -> Result<Option<u64>, AppError> {
    let RangeScanSpec {
        start_offset,
        end_offset,
        file_size,
        start_line,
        want_last,
        stop_before_line,
    } = spec;
    if start_offset >= end_offset {
        return Ok(None);
    }
    let mut reader = handle.open_seekable_reader()?;
    reader
        .seek(SeekFrom::Start(start_offset))
        .map_err(|e| AppError::internal(format!("find_next seek: {e}")))?;

    let utf16 = is_utf16_encoding(encoding);
    let overlap = if utf16 {
        (compiled.max_literal_pattern_bytes() * 2).max(64)
    } else {
        compiled.max_literal_pattern_bytes().max(64)
    };
    let mut line_counter = start_line;
    let mut line_matched = false;
    let mut last_hit: Option<u64> = None;

    let mut handle_seg = |seg: LineSegment<'_>| -> Result<ControlFlow<()>, AppError> {
        if seg.is_first {
            if let Some(limit) = stop_before_line {
                if line_counter >= limit {
                    return Ok(ControlFlow::Break(()));
                }
            }
            line_matched = false;
        }
        if !line_matched && compiled.line_matches(seg.text.as_ref()) {
            line_matched = true;
            last_hit = Some(line_counter);
            if !want_last {
                return Ok(ControlFlow::Break(()));
            }
        }
        if seg.is_last {
            line_counter += 1;
            line_matched = false;
        }
        Ok(ControlFlow::Continue(()))
    };

    // The stream decoders flush an unterminated line on EOF, not on a scan budget
    // boundary. Expose EOF at the snapshot size even if a live file has grown.
    let length = end_offset - start_offset;
    let mut bounded = reader.take(length);
    let limit = (end_offset < file_size).then_some(length);
    if utf16 {
        stream_utf16_lines(
            &mut bounded,
            encoding,
            start_offset,
            limit,
            MAX_LINE_SCAN_BYTES,
            overlap,
            cancel,
            &mut handle_seg,
        )?;
    } else {
        stream_byte_lines(
            &mut bounded,
            encoding,
            start_offset,
            limit,
            end_offset >= file_size,
            MAX_LINE_SCAN_BYTES,
            overlap,
            cancel,
            &mut handle_seg,
        )?;
    }
    if cancel.is_cancelled() {
        return Err(AppError::internal("find_next cancelled"));
    }
    Ok(last_hit)
}

fn find_next_stream(
    handle: &dyn ResourceHandle,
    encoding: &str,
    compiled: &SearchMatcher,
    from_line: u64,
    backward: bool,
    cancel: &CancelToken,
) -> Result<Option<u64>, AppError> {
    let utf16 = is_utf16_encoding(encoding);
    let pat_bytes = compiled.max_literal_pattern_bytes();
    let overlap = if utf16 {
        (pat_bytes * 2).max(64)
    } else {
        pat_bytes.max(64)
    };
    let mut reader = handle.open_reader()?;
    let mut line_counter = 0u64;
    let mut line_matched = false;
    let mut nav = MatchNavigator::new(from_line, backward);

    let mut handle_seg = |seg: LineSegment<'_>| -> Result<ControlFlow<()>, AppError> {
        if seg.is_first {
            line_matched = false;
        }
        if !line_matched && compiled.line_matches(seg.text.as_ref()) {
            line_matched = true;
            if nav.record(line_counter) {
                return Ok(ControlFlow::Break(()));
            }
        }
        if seg.is_last {
            line_counter += 1;
            line_matched = false;
        }
        Ok(ControlFlow::Continue(()))
    };

    if utf16 {
        stream_utf16_lines(
            reader.as_mut(),
            encoding,
            0,
            None,
            MAX_LINE_SCAN_BYTES,
            overlap,
            cancel,
            &mut handle_seg,
        )?;
    } else {
        stream_byte_lines(
            reader.as_mut(),
            encoding,
            0,
            None,
            true,
            MAX_LINE_SCAN_BYTES,
            overlap,
            cancel,
            &mut handle_seg,
        )?;
    }

    if cancel.is_cancelled() {
        return Err(AppError::internal("find_next cancelled"));
    }
    Ok(nav.finish())
}

/// Sparse-indexed, zero-alloc next/previous occurrence jump for large files.
/// Avoids re-scanning from byte 0 on forward/backward jumps whenever checkpoints cover `from_line`.
pub fn find_next_large_indexed(
    large: &Arc<LargeTextStorage>,
    query: &str,
    from_line: u64,
    backward: bool,
    case_sensitive: bool,
    cancel: &CancelToken,
) -> Result<Option<u64>, AppError> {
    if query.is_empty() {
        return Ok(None);
    }
    let (checkpoints, total_lines, complete, encoding) = large.snapshot_checkpoints();
    let compiled = SearchMatcher::compile_search(query, "", case_sensitive, false)?;
    let verified = large.verified_handle();
    let handle = verified.as_ref();

    // UTF-16 uses the same sparse checkpoints: checkpoint offsets are line starts,
    // hence even, so range scans stay unit-aligned instead of streaming from 0.
    let file_size = large.file_size();
    if file_size == 0 || total_lines == 0 {
        return Ok(None);
    }

    if !backward {
        let start_line = from_line.saturating_add(1);
        if start_line < total_lines {
            let start_offset = large.line_start_offset(start_line)?;
            if let Some(hit) = scan_range_for_match(
                handle,
                &encoding,
                &compiled,
                RangeScanSpec {
                    start_offset,
                    end_offset: file_size,
                    file_size,
                    start_line,
                    want_last: false,
                    stop_before_line: None,
                },
                cancel,
            )? {
                return Ok(Some(hit));
            }
            return scan_range_for_match(
                handle,
                &encoding,
                &compiled,
                RangeScanSpec {
                    start_offset: 0,
                    end_offset: start_offset,
                    file_size,
                    start_line: 0,
                    want_last: false,
                    stop_before_line: Some(start_line),
                },
                cancel,
            );
        }
        if complete {
            return scan_range_for_match(
                handle,
                &encoding,
                &compiled,
                RangeScanSpec {
                    start_offset: 0,
                    end_offset: file_size,
                    file_size,
                    start_line: 0,
                    want_last: false,
                    stop_before_line: None,
                },
                cancel,
            );
        }
        return find_next_large(
            handle,
            &encoding,
            query,
            from_line,
            false,
            case_sensitive,
            cancel,
        );
    }

    // Backward jump: walk sparse checkpoint segments in reverse order (O(distance) I/O).
    if !checkpoints.is_empty() && from_line <= total_lines {
        if from_line > 0 {
            let max_cp = checkpoints
                .partition_point(|&(line, _)| line < from_line)
                .saturating_sub(1);
            for cp_idx in (0..=max_cp).rev() {
                let (seg_start_line, seg_start) = checkpoints[cp_idx];
                let seg_end = checkpoints
                    .get(cp_idx + 1)
                    .map(|&(_, off)| off)
                    .unwrap_or(file_size);
                if let Some(hit) = scan_range_for_match(
                    handle,
                    &encoding,
                    &compiled,
                    RangeScanSpec {
                        start_offset: seg_start,
                        end_offset: seg_end,
                        file_size,
                        start_line: seg_start_line,
                        want_last: true,
                        stop_before_line: Some(from_line),
                    },
                    cancel,
                )? {
                    return Ok(Some(hit));
                }
            }
        }

        // Wrap around from EOF down to `from_line` when complete.
        if complete {
            let min_cp = checkpoints
                .partition_point(|&(line, _)| line <= from_line)
                .saturating_sub(1);
            for cp_idx in (min_cp..checkpoints.len()).rev() {
                let (seg_start_line, seg_start) = checkpoints[cp_idx];
                let seg_end = checkpoints
                    .get(cp_idx + 1)
                    .map(|&(_, off)| off)
                    .unwrap_or(file_size);
                if let Some(hit) = scan_range_for_match(
                    handle,
                    &encoding,
                    &compiled,
                    RangeScanSpec {
                        start_offset: seg_start,
                        end_offset: seg_end,
                        file_size,
                        start_line: seg_start_line,
                        want_last: true,
                        stop_before_line: None,
                    },
                    cancel,
                )? {
                    if hit >= from_line {
                        return Ok(Some(hit));
                    }
                }
            }
            return Ok(None);
        }
    }

    find_next_large(
        handle,
        &encoding,
        query,
        from_line,
        true,
        case_sensitive,
        cancel,
    )
}

pub fn find_next_large(
    handle: &dyn ResourceHandle,
    encoding: &str,
    query: &str,
    from_line: u64,
    backward: bool,
    case_sensitive: bool,
    cancel: &CancelToken,
) -> Result<Option<u64>, AppError> {
    if query.is_empty() {
        return Ok(None);
    }
    let compiled = SearchMatcher::compile_search(query, "", case_sensitive, false)?;
    find_next_stream(handle, encoding, &compiled, from_line, backward, cancel)
}

pub struct SearchParams<'a> {
    pub encoding: &'a str,
    pub query: &'a str,
    pub include_terms: &'a [String],
    pub exclude: &'a str,
    pub exclude_terms: &'a [String],
    pub include_mode: FilterCombineMode,
    pub case_sensitive: bool,
    pub use_regex: bool,
    pub doc_id: u64,
    pub request_id: u64,
}

fn leading_bom_bytes(head: &[u8], enc: &'static Encoding) -> usize {
    if enc == encoding_rs::UTF_8 && head.starts_with(&[0xEF, 0xBB, 0xBF]) {
        3
    } else if (enc == encoding_rs::UTF_16LE && head.starts_with(&[0xFF, 0xFE]))
        || (enc == encoding_rs::UTF_16BE && head.starts_with(&[0xFE, 0xFF]))
    {
        2
    } else {
        0
    }
}

/// Maps decoded-text byte offsets back to raw byte offsets in one incremental
/// decode pass over `raw`. Re-encoding a decoded prefix is not a valid inverse:
/// invalid sequences become U+FFFD and some legacy mappings do not round-trip, so
/// anchors computed that way drift. `targets` must be ascending.
fn map_utf8_offsets_to_raw(
    raw: &[u8],
    enc: &'static Encoding,
    had_decode_errors: bool,
    at_file_start: bool,
    targets: &[usize],
) -> Vec<usize> {
    if targets.is_empty() {
        return Vec::new();
    }
    let bom = if at_file_start {
        leading_bom_bytes(raw, enc)
    } else {
        0
    };
    if enc == encoding_rs::UTF_8 && !had_decode_errors {
        return targets.iter().map(|t| t + bom).collect();
    }
    let raw = &raw[bom.min(raw.len())..];
    let mut out = Vec::with_capacity(targets.len());
    let mut next = 0usize;
    let mut decoder = enc.new_decoder_without_bom_handling();
    // Lagging twin kept at the current batch start (Decoder is not Clone):
    // batches are decoded twice in bulk, still far cheaper than per-byte
    // calls, and only the batch containing a target is replayed
    // byte-by-byte on the twin to pinpoint its raw offset (LOG-14).
    let mut lag = enc.new_decoder_without_bom_handling();
    let mut decoded = String::new();
    let mut cumulative = 0usize;
    let mut i = 0usize;
    while i < raw.len() {
        while next < targets.len() && targets[next] <= cumulative {
            out.push(i + bom);
            next += 1;
        }
        if next >= targets.len() {
            return out;
        }
        let chunk_end = (i + 4096).min(raw.len());
        decoded.clear();
        // decode_to_string only writes into spare capacity.
        if let Some(max) = decoder.max_utf8_buffer_length(chunk_end - i) {
            decoded.reserve(max);
        }
        let _ = decoder.decode_to_string(&raw[i..chunk_end], &mut decoded, false);
        if cumulative + decoded.len() < targets[next] {
            cumulative += decoded.len();
            decoded.clear();
            let _ = lag.decode_to_string(&raw[i..chunk_end], &mut decoded, false);
            i = chunk_end;
            continue;
        }
        for j in i..chunk_end {
            while next < targets.len() && targets[next] <= cumulative {
                out.push(j + bom);
                next += 1;
            }
            if next >= targets.len() {
                return out;
            }
            decoded.clear();
            decoded.reserve(8);
            let _ = lag.decode_to_string(&raw[j..j + 1], &mut decoded, false);
            cumulative += decoded.len();
        }
        i = chunk_end;
    }
    while next < targets.len() {
        out.push(raw.len() + bom);
        next += 1;
    }
    out
}

fn anchors_for_hits(
    raw: &[u8],
    hits: &[(usize, usize)],
    enc: &'static Encoding,
    had_decode_errors: bool,
    at_file_start: bool,
    base_offset: u64,
    line_number: u64,
) -> Vec<AnchorCoordinate> {
    let targets: Vec<usize> = hits.iter().flat_map(|&(a, b)| [a, b]).collect();
    let mapped = map_utf8_offsets_to_raw(raw, enc, had_decode_errors, at_file_start, &targets);
    hits.iter()
        .enumerate()
        .map(|(i, _)| AnchorCoordinate::TextByteRange {
            start_byte: base_offset + mapped[2 * i] as u64,
            end_byte: base_offset + mapped[2 * i + 1] as u64,
            line_hint: Some(line_number),
        })
        .collect()
}

/// Runs streaming substring/regex search across raw bytes/decoded text, emitting batches via `EventSink`.
pub fn search_small_buffer(
    raw_bytes: &[u8],
    params: &SearchParams<'_>,
    cancel: &CancelToken,
    sink: &dyn EventSink,
) -> Result<SearchOutcome, AppError> {
    let mut outcome = SearchOutcome::default();
    if params.query.is_empty() && params.include_terms.iter().all(|s| s.trim().is_empty()) {
        return Ok(outcome);
    }
    let compiled = SearchMatcher::compile_search_multi(
        params.query,
        params.include_terms,
        params.exclude,
        params.exclude_terms,
        params.include_mode,
        params.case_sensitive,
        params.use_regex,
    )?;

    let enc = resolve_encoding(params.encoding);
    let bom = leading_bom_bytes(raw_bytes, enc);
    let mut emitter = HitBatchEmitter::new(sink, params.doc_id, params.request_id);

    // One decoded line: collect its anchors (capped), update the outcome.
    // LOG-14 raw pre-screen: non-UTF-8 lines that provably cannot match
    // skip decoding entirely (ISO-2022-JP is stateful, excluded).
    let prescreen_utf16_be = if enc == encoding_rs::UTF_16LE {
        Some(Some(false))
    } else if enc == encoding_rs::UTF_16BE {
        Some(Some(true))
    } else if enc == encoding_rs::UTF_8 || enc == encoding_rs::ISO_2022_JP {
        None
    } else {
        Some(None)
    };
    macro_rules! scan_line {
        ($raw_line:expr, $line_start:expr, $line_idx:expr) => {{
            if prescreen_utf16_be.is_some_and(|be| !compiled.raw_may_match($raw_line, be)) {
                outcome.scanned_lines += 1;
                if outcome.scanned_lines.is_multiple_of(PROGRESS_EVERY_LINES) {
                    emit_search_progress(sink, params, &outcome, false);
                }
            } else {
                let (clean, had_errors) = decode_bytes_cow_with_errors($raw_line, enc, false);
                if had_errors {
                    outcome.partial = true;
                }
                let remaining = MAX_SEARCH_HITS.saturating_sub(outcome.total_hits);
                let (hits, hits_overflow) =
                    compiled.find_line_hits_limited(clean.as_ref(), remaining.saturating_add(1));
                if hits_overflow {
                    outcome.truncated = true;
                }
                let anchors = anchors_for_hits(
                    $raw_line,
                    &hits,
                    enc,
                    had_errors,
                    false,
                    $line_start as u64,
                    $line_idx,
                );
                for anchor in anchors {
                    if outcome.total_hits >= MAX_SEARCH_HITS {
                        outcome.truncated = true;
                        break;
                    }
                    outcome.total_hits += 1;
                    emitter.push(anchor);
                }
                if outcome.total_hits >= MAX_SEARCH_HITS {
                    outcome.truncated = true;
                }
                outcome.scanned_lines += 1;
                if outcome.scanned_lines.is_multiple_of(PROGRESS_EVERY_LINES) {
                    emit_search_progress(sink, params, &outcome, false);
                }
            }
        }};
    }

    if enc == encoding_rs::UTF_16LE || enc == encoding_rs::UTF_16BE {
        let is_be = enc == encoding_rs::UTF_16BE;
        let mut line_start = bom;
        let mut line_idx = 0u64;
        let mut pos = bom;
        while pos <= raw_bytes.len() {
            if cancel.is_cancelled() || outcome.truncated {
                break;
            }
            let is_eol = if pos + 1 < raw_bytes.len() {
                if is_be {
                    raw_bytes[pos] == 0 && raw_bytes[pos + 1] == b'\n'
                } else {
                    raw_bytes[pos] == b'\n' && raw_bytes[pos + 1] == 0
                }
            } else {
                true
            };
            if is_eol {
                let raw_end = if pos + 1 < raw_bytes.len() {
                    pos
                } else {
                    raw_bytes.len()
                };
                let mut line_slice = &raw_bytes[line_start..raw_end];
                if line_slice.len() >= 2 {
                    let tail = &line_slice[line_slice.len() - 2..];
                    let has_cr = if is_be {
                        tail == [0, b'\r']
                    } else {
                        tail == [b'\r', 0]
                    };
                    if has_cr {
                        line_slice = &line_slice[..line_slice.len() - 2];
                    }
                }
                scan_line!(line_slice, line_start, line_idx);
                if pos + 1 >= raw_bytes.len() {
                    break;
                }
                line_start = pos + 2;
                pos = line_start;
                line_idx += 1;
            } else {
                pos += 2;
            }
        }
    } else {
        let mut line_start = bom;
        let mut line_idx = 0u64;
        loop {
            if cancel.is_cancelled() || outcome.truncated {
                break;
            }
            let nl_pos =
                memchr::memchr(b'\n', &raw_bytes[line_start..]).map(|rel| line_start + rel);
            let line_end = nl_pos.unwrap_or(raw_bytes.len());
            let raw_line = &raw_bytes[line_start..line_end];
            let trimmed_line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
            scan_line!(trimmed_line, line_start, line_idx);
            let Some(nl) = nl_pos else {
                break;
            };
            line_start = nl + 1;
            line_idx += 1;
        }
    }

    outcome.cancelled = cancel.is_cancelled();
    if !outcome.cancelled {
        emitter.flush();
    }
    Ok(outcome)
}

/// Line-aligned streaming search for large files (UTF-8, legacy encodings, and UTF-16).
/// Literal searches on large seekable files (>= 16 MiB) fan out across newline-aligned
/// waves via `std::thread::scope`, preserving exact document order, line numbers,
/// byte offsets, truncation, partial flags, and `CancelToken` responsiveness.
pub fn search_large_handle(
    handle: &dyn ResourceHandle,
    params: &SearchParams<'_>,
    cancel: &CancelToken,
    sink: &dyn EventSink,
) -> Result<SearchOutcome, AppError> {
    if params.query.is_empty() && params.include_terms.iter().all(|s| s.trim().is_empty()) {
        return Ok(SearchOutcome::default());
    }
    let compiled = SearchMatcher::compile_search_multi(
        params.query,
        params.include_terms,
        params.exclude,
        params.exclude_terms,
        params.include_mode,
        params.case_sensitive,
        params.use_regex,
    )?;

    if compiled.is_literal_only() {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(PARALLEL_MAX_WORKERS);
        if workers >= 2 {
            if let Some(file_size) = handle.size_bytes() {
                if file_size >= PARALLEL_SEARCH_MIN_BYTES {
                    if let Ok(mut probe) = handle.open_seekable_reader() {
                        return search_large_parallel_with_config(
                            handle,
                            &mut *probe,
                            file_size,
                            params,
                            &compiled,
                            cancel,
                            sink,
                            PARALLEL_SHARD_BYTES,
                            workers,
                        );
                    }
                }
            }
        }
    }

    search_large_sequential_compiled(handle, params, &compiled, cancel, sink)
}

/// Sequential baseline implementation of large-file streaming search (also used for
/// regex queries, small/non-seekable streams, equivalence tests, and A/B benchmarks).
pub fn search_large_sequential(
    handle: &dyn ResourceHandle,
    params: &SearchParams<'_>,
    cancel: &CancelToken,
    sink: &dyn EventSink,
) -> Result<SearchOutcome, AppError> {
    if params.query.is_empty() && params.include_terms.iter().all(|s| s.trim().is_empty()) {
        return Ok(SearchOutcome::default());
    }
    let compiled = SearchMatcher::compile_search_multi(
        params.query,
        params.include_terms,
        params.exclude,
        params.exclude_terms,
        params.include_mode,
        params.case_sensitive,
        params.use_regex,
    )?;
    search_large_sequential_compiled(handle, params, &compiled, cancel, sink)
}

#[derive(Default)]
struct ShardResult {
    hits: Vec<(u64, AnchorCoordinate)>,
    scanned_lines: u64,
    partial: bool,
    truncated: bool,
    /// Offset just past the last completed line (streaming delegation
    /// resume point for the UTF-8 fast path, LOG-13).
    resume_offset: u64,
}

/// Aligns to the next line start, scanning at most `budget_bytes`.
/// `Ok(None)` means the line crossing `start` is longer than the budget.
fn align_offset_to_next_newline_bounded(
    reader: &mut dyn omniview_core::ReadSeek,
    start: u64,
    file_size: u64,
    utf16_be: Option<bool>,
    cancel: &CancelToken,
    budget_bytes: u64,
) -> Result<Option<u64>, AppError> {
    if start >= file_size {
        return Ok(Some(file_size));
    }
    let mut pos = if utf16_be.is_some() {
        start & !1
    } else {
        start
    };
    reader
        .seek(SeekFrom::Start(pos))
        .map_err(|e| AppError::internal(format!("parallel search align seek: {e}")))?;
    let mut buf = [0u8; 64 * 1024];
    while pos < file_size {
        if cancel.is_cancelled() {
            return Ok(Some(pos));
        }
        if pos.saturating_sub(start) >= budget_bytes {
            return Ok(None);
        }
        let to_read = ((file_size - pos) as usize).min(buf.len());
        let to_read = if utf16_be.is_some() {
            (to_read & !1).max(2.min((file_size - pos) as usize))
        } else {
            to_read
        };
        let n = reader
            .read(&mut buf[..to_read])
            .map_err(|e| AppError::internal(format!("parallel search align read: {e}")))?;
        if n == 0 {
            return Ok(Some(file_size));
        }
        if let Some(is_be) = utf16_be {
            let even = n & !1;
            let mut i = 0;
            while i + 1 < even {
                let is_nl = if is_be {
                    buf[i] == 0 && buf[i + 1] == b'\n'
                } else {
                    buf[i] == b'\n' && buf[i + 1] == 0
                };
                if is_nl {
                    return Ok(Some(pos + i as u64 + 2));
                }
                i += 2;
            }
            pos += even as u64;
            if even == 0 {
                return Ok(Some(file_size));
            }
        } else {
            if let Some(rel) = memchr::memchr(b'\n', &buf[..n]) {
                return Ok(Some(pos + rel as u64 + 1));
            }
            pos += n as u64;
        }
    }
    Ok(Some(file_size))
}

#[allow(clippy::too_many_arguments)]
fn scan_shard_streaming(
    reader: &mut dyn omniview_core::ReadSeek,
    start_offset: u64,
    end_offset: u64,
    is_last_shard: bool,
    encoding: &str,
    enc: &'static Encoding,
    utf16: bool,
    compiled: &SearchMatcher,
    max_line_bytes: usize,
    overlap_bytes: usize,
    max_hits: usize,
    cancel: &CancelToken,
    stop_from: Option<(&AtomicUsize, usize)>,
    stop_after_first_line: bool,
    out: &mut ShardResult,
) -> Result<(), AppError> {
    if start_offset >= end_offset && !is_last_shard {
        return Ok(());
    }
    reader
        .seek(SeekFrom::Start(start_offset))
        .map_err(|e| AppError::internal(format!("parallel search shard seek: {e}")))?;
    let max_bytes = if is_last_shard {
        None
    } else {
        Some(end_offset - start_offset)
    };
    let immediate_emit =
        compiled.include_mode() == FilterCombineMode::Any && !compiled.has_excludes();
    let mut seen_includes = vec![false; compiled.include_count()];
    let mut seen_exclude = false;
    let mut pending_line_hits: Vec<AnchorCoordinate> = Vec::new();
    let mut pending_overflowed = false;
    let mut last_emitted_line_end = 0usize;
    let mut line_counter = out.scanned_lines;

    let mut handle_seg = |seg: LineSegment<'_>| -> Result<ControlFlow<()>, AppError> {
        if cancel.is_cancelled() || out.truncated {
            return Ok(ControlFlow::Break(()));
        }
        if let Some((stop, idx)) = stop_from {
            if stop.load(Ordering::Relaxed) < idx {
                // An earlier shard already filled the remaining quota; the
                // merge caps inside that shard, so this work is discard.
                out.truncated = true;
                return Ok(ControlFlow::Break(()));
            }
        }
        if seg.partial || seg.had_decode_errors {
            out.partial = true;
        }
        if seg.is_first {
            seen_includes.fill(false);
            seen_exclude = false;
            pending_line_hits.clear();
            pending_overflowed = false;
            last_emitted_line_end = 0;
        }

        if immediate_emit || !seen_exclude {
            let quota = if immediate_emit {
                max_hits.saturating_sub(out.hits.len())
            } else {
                max_hits.saturating_sub(out.hits.len() + pending_line_hits.len())
            };
            let dup_span = last_emitted_line_end.saturating_sub(seg.line_utf8_offset);
            let (seg_hits, seg_overflow) = compiled.eval_segment_limited(
                seg.text.as_ref(),
                &mut seen_includes,
                &mut seen_exclude,
                quota.saturating_add(1).saturating_add(dup_span),
            );
            if seg_overflow {
                pending_overflowed = true;
                if immediate_emit {
                    out.truncated = true;
                }
            }
            if !seen_exclude || immediate_emit {
                let mut fresh: Vec<(usize, usize)> = Vec::new();
                for (start, end) in seg_hits {
                    let abs_line_start = seg.line_utf8_offset + start;
                    if abs_line_start < last_emitted_line_end {
                        continue;
                    }
                    last_emitted_line_end = seg.line_utf8_offset + end;
                    fresh.push((start, end));
                }
                let at_file_start = seg.segment_start_offset == 0;
                let anchors = anchors_for_hits(
                    seg.raw,
                    &fresh,
                    enc,
                    seg.had_decode_errors,
                    at_file_start,
                    seg.segment_start_offset,
                    line_counter,
                );
                for anchor in anchors {
                    if immediate_emit {
                        if out.hits.len() >= max_hits {
                            out.truncated = true;
                            break;
                        }
                        out.hits.push((line_counter, anchor));
                    } else if out.hits.len() + pending_line_hits.len() < max_hits {
                        pending_line_hits.push(anchor);
                    } else {
                        pending_overflowed = true;
                        break;
                    }
                }
            } else {
                pending_line_hits.clear();
                pending_overflowed = false;
            }
        }

        if !seg.is_last && pending_overflowed && !compiled.has_excludes() {
            // Quota already overflowed inside this line and every include
            // term has been seen (All) / at least one has (Any), with no
            // exclude that could still invalidate the line: the outcome is
            // decided, so stop instead of scanning the rest of a huge line.
            let inc_ok = match compiled.include_mode() {
                FilterCombineMode::All => seen_includes.iter().all(|&x| x),
                FilterCombineMode::Any => seen_includes.iter().any(|&x| x),
            };
            if inc_ok {
                for anchor in pending_line_hits.drain(..) {
                    if out.hits.len() >= max_hits {
                        break;
                    }
                    out.hits.push((line_counter, anchor));
                }
                out.truncated = true;
                return Ok(ControlFlow::Break(()));
            }
        }
        if seg.is_last {
            if !immediate_emit && !seen_exclude {
                let inc_ok = if compiled.include_count() == 0 {
                    true
                } else {
                    match compiled.include_mode() {
                        FilterCombineMode::All => seen_includes.iter().all(|&x| x),
                        FilterCombineMode::Any => seen_includes.iter().any(|&x| x),
                    }
                };
                if inc_ok {
                    for anchor in pending_line_hits.drain(..) {
                        if out.hits.len() >= max_hits {
                            out.truncated = true;
                            break;
                        }
                        out.hits.push((line_counter, anchor));
                    }
                    if pending_overflowed {
                        out.truncated = true;
                    }
                } else {
                    pending_line_hits.clear();
                }
            }
            line_counter += 1;
            out.scanned_lines = line_counter;
            out.resume_offset = seg.next_offset;
            if out.truncated || stop_after_first_line {
                return Ok(ControlFlow::Break(()));
            }
        }
        Ok(ControlFlow::Continue(()))
    };

    if utf16 {
        stream_utf16_lines(
            reader,
            encoding,
            start_offset,
            max_bytes,
            max_line_bytes,
            overlap_bytes,
            cancel,
            &mut handle_seg,
        )?;
    } else {
        stream_byte_lines(
            reader,
            encoding,
            start_offset,
            max_bytes,
            is_last_shard,
            max_line_bytes,
            overlap_bytes,
            cancel,
            &mut handle_seg,
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn scan_shard_utf8_fast(
    reader: &mut dyn omniview_core::ReadSeek,
    start_offset: u64,
    end_offset: u64,
    is_last_shard: bool,
    compiled: &SearchMatcher,
    overlap_bytes: usize,
    max_hits: usize,
    cancel: &CancelToken,
    stop_from: Option<(&AtomicUsize, usize)>,
) -> Result<ShardResult, AppError> {
    const READ_BUF_BYTES: usize = 256 * 1024;
    let mut out = ShardResult::default();
    if start_offset >= end_offset && !is_last_shard {
        return Ok(out);
    }
    reader
        .seek(SeekFrom::Start(start_offset))
        .map_err(|e| AppError::internal(format!("parallel utf8 shard seek: {e}")))?;

    let mut buf = vec![0u8; READ_BUF_BYTES];
    let mut carry: Vec<u8> = Vec::new();
    let mut line_start_offset = start_offset;
    let mut bytes_read_total = 0u64;
    let limit = if is_last_shard {
        None
    } else {
        Some(end_offset - start_offset)
    };

    let scan_complete_line = |raw_line: &[u8],
                              line_off: u64,
                              out: &mut ShardResult|
     -> bool /* stop */ {
        let trimmed = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
        let at_file_start = line_off == 0;
        let (clean, had_errors) =
            decode_bytes_cow_with_errors(trimmed, encoding_rs::UTF_8, at_file_start);
        if had_errors {
            out.partial = true;
        }
        let remaining = max_hits.saturating_sub(out.hits.len());
        let (hits, hits_overflow) =
            compiled.find_line_hits_limited(clean.as_ref(), remaining.saturating_add(1));
        if hits_overflow {
            out.truncated = true;
        }
        if !hits.is_empty() {
            let anchors = anchors_for_hits(
                trimmed,
                &hits,
                encoding_rs::UTF_8,
                had_errors,
                at_file_start,
                line_off,
                out.scanned_lines,
            );
            for anchor in anchors {
                if out.hits.len() >= max_hits {
                    out.truncated = true;
                    break;
                }
                out.hits.push((out.scanned_lines, anchor));
            }
        }
        out.scanned_lines += 1;
        out.truncated
    };

    // Delegate exactly one over-long line to the streaming scanner, then
    // resume the ASCII fast path at the next line instead of degrading the
    // rest of the shard to per-line decoding (LOG-13).
    macro_rules! delegate_long_line {
        ($label:lifetime) => {{
            scan_shard_streaming(
                reader,
                line_start_offset,
                end_offset,
                is_last_shard,
                "UTF-8",
                encoding_rs::UTF_8,
                false,
                compiled,
                MAX_LINE_SCAN_BYTES,
                overlap_bytes,
                max_hits,
                cancel,
                stop_from,
                true,
                &mut out,
            )?;
            if out.truncated || cancel.is_cancelled() || out.resume_offset == 0 {
                return Ok(out);
            }
            line_start_offset = out.resume_offset;
            carry.clear();
            bytes_read_total = line_start_offset.saturating_sub(start_offset);
            reader
                .seek(SeekFrom::Start(line_start_offset))
                .map_err(|e| AppError::internal(format!("parallel utf8 resume seek: {e}")))?;
            continue $label;
        }};
    }

    'outer: loop {
        if cancel.is_cancelled() || out.truncated {
            break;
        }
        if let Some((stop, idx)) = stop_from {
            if stop.load(Ordering::Relaxed) < idx {
                out.truncated = true;
                break;
            }
        }
        let to_read = match limit {
            Some(lim) => {
                if bytes_read_total >= lim {
                    break;
                }
                ((lim - bytes_read_total) as usize).min(buf.len())
            }
            None => buf.len(),
        };
        let n = reader
            .read(&mut buf[..to_read])
            .map_err(|e| AppError::internal(format!("parallel utf8 shard read: {e}")))?;
        bytes_read_total += n as u64;
        if n == 0 {
            if is_last_shard && !carry.is_empty() {
                if carry.len() > MAX_LINE_SCAN_BYTES {
                    delegate_long_line!('outer);
                }
                let _ = scan_complete_line(&carry, line_start_offset, &mut out);
                carry.clear();
            }
            break;
        }

        let chunk = &buf[..n];
        let mut cursor = 0usize;

        // Finish any carried line prefix from the previous read buffer.
        if !carry.is_empty() {
            match memchr::memchr(b'\n', chunk) {
                Some(nl) => {
                    if carry.len() + nl > MAX_LINE_SCAN_BYTES {
                        delegate_long_line!('outer);
                    }
                    carry.extend_from_slice(&chunk[..nl]);
                    let stop = scan_complete_line(&carry, line_start_offset, &mut out);
                    line_start_offset += (carry.len() + 1) as u64;
                    carry.clear();
                    cursor = nl + 1;
                    if stop {
                        break;
                    }
                }
                None => {
                    if carry.len() + chunk.len() > MAX_LINE_SCAN_BYTES {
                        delegate_long_line!('outer);
                    }
                    carry.extend_from_slice(chunk);
                    continue;
                }
            }
        }

        // Process newline-aligned <= 64 KiB windows so each line inside a window
        // is guaranteed <= MAX_LINE_SCAN_BYTES (no windowing / partial flag risk).
        while cursor < n {
            if cancel.is_cancelled() || out.truncated {
                break;
            }
            let win_end = (cursor + MAX_LINE_SCAN_BYTES).min(n);
            if let Some(rel_nl) = memchr::memrchr(b'\n', &chunk[cursor..win_end]) {
                let slice_end = cursor + rel_nl + 1;
                let slice = &chunk[cursor..slice_end];
                if slice.is_ascii() && !compiled.ascii_block_may_match(slice) {
                    out.scanned_lines += memchr::memchr_iter(b'\n', slice).count() as u64;
                    line_start_offset += slice.len() as u64;
                    cursor = slice_end;
                    continue;
                }
                let mut pos = cursor;
                while pos < slice_end {
                    let nl = memchr::memchr(b'\n', &chunk[pos..slice_end])
                        .map(|r| pos + r)
                        .expect("slice ends with newline");
                    let raw_line = &chunk[pos..nl];
                    let stop = scan_complete_line(raw_line, line_start_offset, &mut out);
                    line_start_offset += (nl - pos + 1) as u64;
                    pos = nl + 1;
                    if stop {
                        break;
                    }
                }
                cursor = slice_end;
            } else {
                let remaining = n - cursor;
                if remaining >= MAX_LINE_SCAN_BYTES {
                    // Single line exceeds MAX_LINE_SCAN_BYTES: delegate exact windowed
                    // scan from `line_start_offset` to `scan_shard_streaming`.
                    delegate_long_line!('outer);
                }
                carry.extend_from_slice(&chunk[cursor..n]);
                break;
            }
        }
    }

    Ok(out)
}

#[allow(clippy::too_many_arguments)]
fn search_large_parallel_with_config(
    handle: &dyn ResourceHandle,
    align_reader: &mut dyn omniview_core::ReadSeek,
    file_size: u64,
    params: &SearchParams<'_>,
    compiled: &SearchMatcher,
    cancel: &CancelToken,
    sink: &dyn EventSink,
    shard_bytes: u64,
    workers: usize,
) -> Result<SearchOutcome, AppError> {
    let mut outcome = SearchOutcome::default();
    if file_size == 0 {
        return Ok(outcome);
    }

    let enc = resolve_encoding(params.encoding);
    let utf16 = is_utf16_encoding(params.encoding);
    let utf16_be = if enc == encoding_rs::UTF_16BE {
        Some(true)
    } else if enc == encoding_rs::UTF_16LE {
        Some(false)
    } else {
        None
    };
    let pat = compiled.max_literal_pattern_bytes();
    if pat > MAX_LINE_SCAN_BYTES / 2 {
        outcome.partial = true;
    }
    let overlap_bytes = if utf16 {
        (pat * 2).max(64)
    } else {
        pat.max(64)
    };
    let use_utf8_fast = enc == encoding_rs::UTF_8 && pat <= MAX_LINE_SCAN_BYTES / 2;

    let workers = workers.max(1);
    let shard_bytes = shard_bytes.max(1);
    let mut emitter = HitBatchEmitter::new(sink, params.doc_id, params.request_id);
    let mut wave_start = 0u64;
    let mut wave_index = 0usize;
    let mut next_progress_at = PROGRESS_EVERY_LINES;

    while wave_start < file_size && !cancel.is_cancelled() && !outcome.truncated {
        // Wave 0 uses a compact probe shard (256 KiB per worker) so sparse matches near
        // the start of a huge file flush in milliseconds; subsequent waves ramp to full
        // `shard_bytes` (4 MiB) for multi-GB/s throughput.
        let cur_shard_bytes = if wave_index == 0 {
            shard_bytes.min(PARALLEL_INITIAL_SHARD_BYTES)
        } else {
            shard_bytes
        };
        wave_index += 1;

        // Compute up to `workers` newline-aligned shards for this wave.
        let mut bounds = Vec::with_capacity(workers + 1);
        bounds.push(wave_start);
        for k in 1..=workers {
            let prev = *bounds.last().unwrap();
            if prev >= file_size {
                break;
            }
            let raw_target = wave_start
                .saturating_add(cur_shard_bytes.saturating_mul(k as u64))
                .min(file_size);
            if raw_target <= prev {
                continue;
            }
            let aligned = if raw_target >= file_size {
                Some(file_size)
            } else {
                align_offset_to_next_newline_bounded(
                    align_reader,
                    raw_target,
                    file_size,
                    utf16_be,
                    cancel,
                    PARALLEL_ALIGN_BUDGET_BYTES,
                )?
            };
            let Some(aligned) = aligned else {
                // Line longer than the alignment budget: do not serially
                // prescan it. Run this wave's already-aligned shards (if
                // any); the next wave starts at the huge line and degrades
                // to sequential scanning of the remainder.
                if bounds.len() == 1 {
                    return search_large_sequential_from(
                        handle,
                        params,
                        compiled,
                        cancel,
                        sink,
                        &mut emitter,
                        wave_start,
                        outcome,
                    );
                }
                break;
            };
            if aligned > prev {
                bounds.push(aligned);
            }
            if aligned >= file_size {
                break;
            }
        }
        if cancel.is_cancelled() {
            break;
        }
        let shard_count = bounds.len().saturating_sub(1);
        if shard_count == 0 {
            break;
        }

        let remaining_hits = MAX_SEARCH_HITS.saturating_sub(outcome.total_hits);
        // Lowest shard index that filled the remaining quota. Later shards
        // stop early (merge caps inside the filling shard); earlier shards
        // keep going so the first hits stay exact and in order.
        let stop_from = AtomicUsize::new(usize::MAX);
        let stop_ref = &stop_from;
        let shard_results: Vec<Result<ShardResult, AppError>> = std::thread::scope(|scope| {
            let mut handles = Vec::with_capacity(shard_count);
            for i in 0..shard_count {
                let s_start = bounds[i];
                let s_end = bounds[i + 1];
                let is_last = s_end >= file_size;
                handles.push(scope.spawn(move || {
                    let mut reader = handle.open_seekable_reader()?;
                    let shard = if use_utf8_fast {
                        scan_shard_utf8_fast(
                            reader.as_mut(),
                            s_start,
                            s_end,
                            is_last,
                            compiled,
                            overlap_bytes,
                            remaining_hits,
                            cancel,
                            Some((stop_ref, i)),
                        )?
                    } else {
                        let mut shard = ShardResult::default();
                        scan_shard_streaming(
                            reader.as_mut(),
                            s_start,
                            s_end,
                            is_last,
                            params.encoding,
                            enc,
                            utf16,
                            compiled,
                            MAX_LINE_SCAN_BYTES,
                            overlap_bytes,
                            remaining_hits,
                            cancel,
                            Some((stop_ref, i)),
                            false,
                            &mut shard,
                        )?;
                        shard
                    };
                    if shard.truncated && shard.hits.len() >= remaining_hits {
                        stop_ref.fetch_min(i, Ordering::Relaxed);
                    }
                    Ok(shard)
                }));
            }
            handles
                .into_iter()
                .map(|h| {
                    h.join()
                        .unwrap_or_else(|_| Err(AppError::internal("parallel search worker panic")))
                })
                .collect()
        });

        for res in shard_results {
            let shard = res?;
            if cancel.is_cancelled() {
                break;
            }
            let base_line = outcome.scanned_lines;
            if shard.partial {
                outcome.partial = true;
            }
            let mut hit_cap_line: Option<u64> = None;
            for (local_line, mut anchor) in shard.hits {
                if outcome.total_hits >= MAX_SEARCH_HITS {
                    outcome.truncated = true;
                    hit_cap_line = Some(local_line);
                    break;
                }
                if let AnchorCoordinate::TextByteRange { line_hint, .. } = &mut anchor {
                    *line_hint = Some(base_line + local_line);
                }
                outcome.total_hits += 1;
                emitter.push(anchor);
                if outcome.total_hits >= MAX_SEARCH_HITS {
                    // Only mark truncated if this shard had more hits beyond the cap
                    // or a subsequent hit triggers it; check after loop.
                    hit_cap_line = Some(local_line);
                }
            }
            if outcome.truncated || (outcome.total_hits >= MAX_SEARCH_HITS && shard.truncated) {
                outcome.truncated = true;
                if let Some(cap_line) = hit_cap_line {
                    outcome.scanned_lines = base_line + cap_line + 1;
                } else {
                    outcome.scanned_lines = base_line + shard.scanned_lines;
                }
                break;
            }
            outcome.scanned_lines = base_line + shard.scanned_lines;
            emitter.flush_if_due();
            while outcome.scanned_lines >= next_progress_at {
                emit_search_progress(sink, params, &outcome, false);
                next_progress_at += PROGRESS_EVERY_LINES;
            }
        }

        wave_start = *bounds.last().unwrap();
    }

    outcome.cancelled = cancel.is_cancelled();
    if !outcome.cancelled {
        emitter.flush();
    }

    Ok(outcome)
}

fn search_large_sequential_compiled(
    handle: &dyn ResourceHandle,
    params: &SearchParams<'_>,
    compiled: &SearchMatcher,
    cancel: &CancelToken,
    sink: &dyn EventSink,
) -> Result<SearchOutcome, AppError> {
    let mut emitter = HitBatchEmitter::new(sink, params.doc_id, params.request_id);
    search_large_sequential_from(
        handle,
        params,
        compiled,
        cancel,
        sink,
        &mut emitter,
        0,
        SearchOutcome::default(),
    )
}

/// Sequential scan from a line boundary, carrying an existing outcome and
/// emitter. Used as the parallel fallback when a line is too long to align
/// shard boundaries within budget (LOG-13).
#[allow(clippy::too_many_arguments)]
fn search_large_sequential_from(
    handle: &dyn ResourceHandle,
    params: &SearchParams<'_>,
    compiled: &SearchMatcher,
    cancel: &CancelToken,
    sink: &dyn EventSink,
    emitter: &mut HitBatchEmitter<'_>,
    start_offset: u64,
    mut outcome: SearchOutcome,
) -> Result<SearchOutcome, AppError> {
    let enc = resolve_encoding(params.encoding);
    let utf16 = is_utf16_encoding(params.encoding);
    let literal_only = compiled.is_literal_only();
    let max_line_bytes = if literal_only {
        MAX_LINE_SCAN_BYTES
    } else {
        MAX_REGEX_LINE_BYTES
    };
    let overlap_bytes = if literal_only {
        let pat = compiled.max_literal_pattern_bytes();
        if pat > MAX_LINE_SCAN_BYTES / 2 {
            // The window overlap cannot cover a pattern this long across windows.
            outcome.partial = true;
        }
        if utf16 {
            (pat * 2).max(64)
        } else {
            pat.max(64)
        }
    } else if utf16 {
        REGEX_WINDOW_OVERLAP_BYTES * 2
    } else {
        REGEX_WINDOW_OVERLAP_BYTES
    };

    let mut reader: Box<dyn Read + Send> = if start_offset > 0 {
        let mut seekable = handle.open_seekable_reader()?;
        seekable
            .seek(SeekFrom::Start(start_offset))
            .map_err(|e| AppError::internal(format!("sequential search seek: {e}")))?;
        seekable
    } else {
        handle.open_reader()?
    };
    let mut line_counter = outcome.scanned_lines;

    let immediate_emit =
        compiled.include_mode() == FilterCombineMode::Any && !compiled.has_excludes();
    let mut seen_includes = vec![false; compiled.include_count()];
    let mut seen_exclude = false;
    let mut pending_line_hits: Vec<AnchorCoordinate> = Vec::new();
    let mut pending_overflowed = false;
    let mut last_emitted_line_end = 0usize;

    let mut handle_seg = |seg: LineSegment<'_>| -> Result<ControlFlow<()>, AppError> {
        if cancel.is_cancelled() || outcome.truncated {
            return Ok(ControlFlow::Break(()));
        }
        if seg.partial || seg.had_decode_errors {
            outcome.partial = true;
        }
        if seg.is_first {
            seen_includes.fill(false);
            seen_exclude = false;
            pending_line_hits.clear();
            pending_overflowed = false;
            last_emitted_line_end = 0;
        }

        if immediate_emit || !seen_exclude {
            let quota = if immediate_emit {
                MAX_SEARCH_HITS.saturating_sub(outcome.total_hits)
            } else {
                MAX_SEARCH_HITS.saturating_sub(outcome.total_hits + pending_line_hits.len())
            };
            let dup_span = last_emitted_line_end.saturating_sub(seg.line_utf8_offset);
            let (seg_hits, seg_overflow) = compiled.eval_segment_limited(
                seg.text.as_ref(),
                &mut seen_includes,
                &mut seen_exclude,
                quota.saturating_add(1).saturating_add(dup_span),
            );
            if seg_overflow {
                pending_overflowed = true;
                if immediate_emit {
                    outcome.truncated = true;
                }
            }
            if !seen_exclude || immediate_emit {
                let mut fresh: Vec<(usize, usize)> = Vec::new();
                for (start, end) in seg_hits {
                    let abs_line_start = seg.line_utf8_offset + start;
                    if abs_line_start < last_emitted_line_end {
                        continue;
                    }
                    last_emitted_line_end = seg.line_utf8_offset + end;
                    fresh.push((start, end));
                }
                let at_file_start = seg.segment_start_offset == 0;
                let anchors = anchors_for_hits(
                    seg.raw,
                    &fresh,
                    enc,
                    seg.had_decode_errors,
                    at_file_start,
                    seg.segment_start_offset,
                    line_counter,
                );
                for anchor in anchors {
                    if immediate_emit {
                        if outcome.total_hits >= MAX_SEARCH_HITS {
                            outcome.truncated = true;
                            break;
                        }
                        outcome.total_hits += 1;
                        emitter.push(anchor);
                    } else if outcome.total_hits + pending_line_hits.len() < MAX_SEARCH_HITS {
                        pending_line_hits.push(anchor);
                    } else {
                        pending_overflowed = true;
                        break;
                    }
                }
            } else {
                pending_line_hits.clear();
                pending_overflowed = false;
            }
        }

        if !seg.is_last && pending_overflowed && !compiled.has_excludes() {
            // See shard path: quota overflow + all includes seen + no
            // exclude that could invalidate => stop mid-line (LOG-13).
            let inc_ok = match compiled.include_mode() {
                FilterCombineMode::All => seen_includes.iter().all(|&x| x),
                FilterCombineMode::Any => seen_includes.iter().any(|&x| x),
            };
            if inc_ok {
                for anchor in pending_line_hits.drain(..) {
                    if outcome.total_hits >= MAX_SEARCH_HITS {
                        break;
                    }
                    outcome.total_hits += 1;
                    emitter.push(anchor);
                }
                outcome.truncated = true;
                return Ok(ControlFlow::Break(()));
            }
        }
        if seg.is_last {
            if !immediate_emit && !seen_exclude {
                let inc_ok = if compiled.include_count() == 0 {
                    true
                } else {
                    match compiled.include_mode() {
                        FilterCombineMode::All => seen_includes.iter().all(|&x| x),
                        FilterCombineMode::Any => seen_includes.iter().any(|&x| x),
                    }
                };
                if inc_ok {
                    for anchor in pending_line_hits.drain(..) {
                        if outcome.total_hits >= MAX_SEARCH_HITS {
                            outcome.truncated = true;
                            break;
                        }
                        outcome.total_hits += 1;
                        emitter.push(anchor);
                    }
                    if pending_overflowed {
                        outcome.truncated = true;
                    }
                } else {
                    pending_line_hits.clear();
                }
            }
            line_counter += 1;
            outcome.scanned_lines = line_counter;
            if line_counter.is_multiple_of(4096) {
                emitter.flush_if_due();
            }
            if line_counter.is_multiple_of(PROGRESS_EVERY_LINES) {
                emit_search_progress(sink, params, &outcome, false);
            }
            if outcome.truncated {
                return Ok(ControlFlow::Break(()));
            }
        }

        Ok(ControlFlow::Continue(()))
    };

    if utf16 {
        stream_utf16_lines(
            reader.as_mut(),
            params.encoding,
            start_offset,
            None,
            max_line_bytes,
            overlap_bytes,
            cancel,
            &mut handle_seg,
        )?;
    } else {
        stream_byte_lines(
            reader.as_mut(),
            params.encoding,
            start_offset,
            None,
            true,
            max_line_bytes,
            overlap_bytes,
            cancel,
            &mut handle_seg,
        )?;
    }

    outcome.cancelled = cancel.is_cancelled();
    if !outcome.cancelled {
        emitter.flush();
    }

    Ok(outcome)
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::ResourceUri;
    use std::io::Cursor;
    use std::sync::Mutex;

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

    struct CaptureSink(Mutex<Vec<AnchorCoordinate>>);
    impl EventSink for CaptureSink {
        fn emit(&self, event: EngineEvent) {
            if let EngineEvent::SearchHitBatch { anchors, .. } = event {
                self.0.lock().unwrap().extend(anchors);
            }
        }
    }

    #[test]
    fn streams_lines_exceeding_64kib_and_utf16_without_silent_misses() {
        // 1. Line > 150 KiB with match at ~120 KiB and another match straddling 64 KiB boundary.
        let mut raw = Vec::new();
        raw.extend_from_slice(b"first normal line\n");
        let long_line_start = raw.len();
        let mut long_line = vec![b'x'; 160 * 1024];
        let straddle_needle = b"STRADDLE_64K";
        long_line[65530..65530 + straddle_needle.len()].copy_from_slice(straddle_needle);
        let tail_needle = b"NEEDLE_AT_120K";
        long_line[120 * 1024..120 * 1024 + tail_needle.len()].copy_from_slice(tail_needle);
        raw.extend_from_slice(&long_line);
        raw.push(b'\n');

        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/long_line.log").unwrap(),
            bytes: raw,
        };
        let sink = CaptureSink(Mutex::new(Vec::new()));
        let hits_tail = search_large_handle(
            &handle,
            &SearchParams {
                encoding: "UTF-8",
                query: "NEEDLE_AT_120K",
                include_terms: &[],
                exclude: "",
                exclude_terms: &[],
                include_mode: FilterCombineMode::All,
                case_sensitive: true,
                use_regex: false,
                doc_id: 1,
                request_id: 1,
            },
            &CancelToken::new(),
            &sink,
        )
        .expect("search tail");
        assert_eq!(hits_tail.total_hits, 1);
        assert_eq!(
            sink.0.lock().unwrap()[0],
            AnchorCoordinate::TextByteRange {
                start_byte: (long_line_start + 120 * 1024) as u64,
                end_byte: (long_line_start + 120 * 1024 + tail_needle.len()) as u64,
                line_hint: Some(1),
            }
        );

        let sink_straddle = CaptureSink(Mutex::new(Vec::new()));
        let hits_straddle = search_large_handle(
            &handle,
            &SearchParams {
                encoding: "UTF-8",
                query: "STRADDLE_64K",
                include_terms: &[],
                exclude: "",
                exclude_terms: &[],
                include_mode: FilterCombineMode::All,
                case_sensitive: true,
                use_regex: false,
                doc_id: 1,
                request_id: 2,
            },
            &CancelToken::new(),
            &sink_straddle,
        )
        .expect("search straddle");
        assert_eq!(hits_straddle.total_hits, 1);
        assert_eq!(
            find_next_large(
                &handle,
                "UTF-8",
                "NEEDLE_AT_120K",
                0,
                false,
                true,
                &CancelToken::new()
            )
            .unwrap(),
            Some(1)
        );

        // 2. UTF-16LE > 512 KiB streaming search (with BOM + 150 KiB line)
        let mut utf16 = vec![0xFF, 0xFE];
        let mut push_u16 = |s: &str| {
            for unit in s.encode_utf16() {
                utf16.extend_from_slice(&unit.to_le_bytes());
            }
        };
        push_u16("header line\n");
        let pad = "a".repeat(80 * 1024);
        push_u16(&pad);
        push_u16("UTF16_DEEP_NEEDLE");
        push_u16("\nfooter\n");
        let u16_handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/huge_u16.log").unwrap(),
            bytes: utf16,
        };
        let u16_sink = CaptureSink(Mutex::new(Vec::new()));
        let u16_hits = search_large_handle(
            &u16_handle,
            &SearchParams {
                encoding: "UTF-16LE",
                query: "UTF16_DEEP_NEEDLE",
                include_terms: &[],
                exclude: "",
                exclude_terms: &[],
                include_mode: FilterCombineMode::All,
                case_sensitive: true,
                use_regex: false,
                doc_id: 2,
                request_id: 3,
            },
            &CancelToken::new(),
            &u16_sink,
        )
        .expect("utf16 search");
        assert_eq!(u16_hits.total_hits, 1);
        assert_eq!(
            find_next_large(
                &u16_handle,
                "UTF-16LE",
                "UTF16_DEEP_NEEDLE",
                0,
                false,
                true,
                &CancelToken::new()
            )
            .unwrap(),
            Some(1)
        );
        let u16_anchors = u16_sink.0.lock().unwrap();
        let expected_u16_start = 2 + ("header line\n".encode_utf16().count() * 2) + (80 * 1024 * 2);
        let expected_u16_end =
            expected_u16_start + ("UTF16_DEEP_NEEDLE".encode_utf16().count() * 2);
        assert_eq!(
            u16_anchors[0],
            AnchorCoordinate::TextByteRange {
                start_byte: expected_u16_start as u64,
                end_byte: expected_u16_end as u64,
                line_hint: Some(1),
            }
        );
    }

    #[test]
    fn non_utf8_search_anchors_match_exact_raw_file_byte_offsets() {
        // GB18030: 2 bytes per Chinese char (vs 3 bytes in UTF-8)
        let prefix_cn = "中文日志前缀：";
        let needle_cn = "关键错误";
        let line0 = "HEADER\n";
        let line1 = format!("{prefix_cn}{needle_cn} tail\n");
        let (raw_line0, _, _) = encoding_rs::GB18030.encode(line0);
        let (raw_line1, _, _) = encoding_rs::GB18030.encode(&line1);
        let mut raw_gbk = Vec::new();
        raw_gbk.extend_from_slice(&raw_line0);
        raw_gbk.extend_from_slice(&raw_line1);

        let expected_start = raw_line0.len() + encoding_rs::GB18030.encode(prefix_cn).0.len();
        let expected_end = expected_start + encoding_rs::GB18030.encode(needle_cn).0.len();
        assert_eq!(
            &raw_gbk[expected_start..expected_end],
            encoding_rs::GB18030.encode(needle_cn).0.as_ref()
        );

        let small_sink = CaptureSink(Mutex::new(Vec::new()));
        let hits = search_small_buffer(
            &raw_gbk,
            &SearchParams {
                encoding: "GB18030",
                query: needle_cn,
                include_terms: &[],
                exclude: "",
                exclude_terms: &[],
                include_mode: FilterCombineMode::All,
                case_sensitive: true,
                use_regex: false,
                doc_id: 1,
                request_id: 1,
            },
            &CancelToken::new(),
            &small_sink,
        )
        .expect("gbk small search");
        assert_eq!(hits.total_hits, 1);
        assert_eq!(
            small_sink.0.lock().unwrap()[0],
            AnchorCoordinate::TextByteRange {
                start_byte: expected_start as u64,
                end_byte: expected_end as u64,
                line_hint: Some(1),
            }
        );

        let gbk_handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/gbk.log").unwrap(),
            bytes: raw_gbk,
        };
        let large_sink = CaptureSink(Mutex::new(Vec::new()));
        let large_hits = search_large_handle(
            &gbk_handle,
            &SearchParams {
                encoding: "GB18030",
                query: needle_cn,
                include_terms: &[],
                exclude: "",
                exclude_terms: &[],
                include_mode: FilterCombineMode::All,
                case_sensitive: true,
                use_regex: false,
                doc_id: 1,
                request_id: 2,
            },
            &CancelToken::new(),
            &large_sink,
        )
        .expect("gbk large search");
        assert_eq!(large_hits.total_hits, 1);
        assert_eq!(
            large_sink.0.lock().unwrap()[0],
            AnchorCoordinate::TextByteRange {
                start_byte: expected_start as u64,
                end_byte: expected_end as u64,
                line_hint: Some(1),
            }
        );

        // UTF-16LE small buffer with BOM
        let mut u16 = vec![0xFF, 0xFE];
        for unit in "alpha\n中文TARGET".encode_utf16() {
            u16.extend_from_slice(&unit.to_le_bytes());
        }
        let u16_sink = CaptureSink(Mutex::new(Vec::new()));
        let u16_hits = search_small_buffer(
            &u16,
            &SearchParams {
                encoding: "UTF-16LE",
                query: "TARGET",
                include_terms: &[],
                exclude: "",
                exclude_terms: &[],
                include_mode: FilterCombineMode::All,
                case_sensitive: true,
                use_regex: false,
                doc_id: 2,
                request_id: 3,
            },
            &CancelToken::new(),
            &u16_sink,
        )
        .expect("utf16 small search");
        assert_eq!(u16_hits.total_hits, 1);
        let u16_start = 2 + ("alpha\n中文".encode_utf16().count() * 2);
        let u16_end = u16_start + ("TARGET".encode_utf16().count() * 2);
        assert_eq!(
            u16_sink.0.lock().unwrap()[0],
            AnchorCoordinate::TextByteRange {
                start_byte: u16_start as u64,
                end_byte: u16_end as u64,
                line_hint: Some(1),
            }
        );
    }

    fn params<'a>(query: &'a str, use_regex: bool) -> SearchParams<'a> {
        SearchParams {
            encoding: "UTF-8",
            query,
            include_terms: &[],
            exclude: "",
            exclude_terms: &[],
            include_mode: FilterCombineMode::All,
            case_sensitive: true,
            use_regex,
            doc_id: 1,
            request_id: 1,
        }
    }

    #[test]
    fn overlap_does_not_hide_later_hits_or_truncate_below_quota() {
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///overlap.log").unwrap(),
            bytes: ("a".repeat(12000) + "\naa").into_bytes(),
        };
        for regex in [false, true] {
            let p = SearchParams {
                include_terms: &["aa".into()],
                include_mode: FilterCombineMode::Any,
                ..params("a", regex)
            };
            let cancel = CancelToken::new();
            let sink = CaptureSink(Mutex::new(Vec::new()));
            for result in [
                search_small_buffer(&handle.bytes, &p, &cancel, &sink),
                search_large_handle(&handle, &p, &cancel, &sink),
            ] {
                let out = result.unwrap();
                assert_eq!(out.total_hits, 6001);
                assert!(!out.truncated);
                assert_eq!(out.scanned_lines, 2);
            }
        }
    }

    #[test]
    fn raw_prescreen_preserves_all_ascii_ligature_outputs() {
        for (query, text) in [("l", "ﬂ"), ("t", "ﬆ"), ("le", "ﬄe"), ("to", "ﬅo")] {
            for encoding in ["UTF-16LE", "UTF-16BE"] {
                let bytes: Vec<_> = text
                    .encode_utf16()
                    .flat_map(|c| {
                        if encoding == "UTF-16LE" {
                            c.to_le_bytes()
                        } else {
                            c.to_be_bytes()
                        }
                    })
                    .collect();
                let p = SearchParams {
                    encoding,
                    case_sensitive: false,
                    ..params(query, false)
                };
                let sink = CaptureSink(Mutex::new(Vec::new()));
                assert_eq!(
                    search_small_buffer(&bytes, &p, &CancelToken::new(), &sink)
                        .unwrap()
                        .total_hits,
                    1
                );
            }
        }
    }

    #[test]
    fn regex_search_scans_past_4mib_line_cap_and_marks_partial() {
        let mut raw = vec![b'x'; 5 * 1024 * 1024];
        raw[100..112].copy_from_slice(b"HEAD_NEEDLE_");
        let tail = raw.len() - 100;
        raw[tail..tail + 12].copy_from_slice(b"TAIL_NEEDLE_");
        raw.extend_from_slice(b"\nshort\n");
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/long_regex.log").unwrap(),
            bytes: raw,
        };
        let sink = CaptureSink(Mutex::new(Vec::new()));
        let outcome = search_large_handle(
            &handle,
            &params("(HEAD|TAIL)_NEEDLE_[0-9]*", true),
            &CancelToken::new(),
            &sink,
        )
        .expect("regex search");
        assert_eq!(outcome.total_hits, 2, "{outcome:?}");
        assert!(outcome.partial, "windowed line must be marked partial");
        assert!(!outcome.truncated);
    }

    #[test]
    fn dense_huge_line_stops_mid_line_once_quota_overflows() {
        // LOG-13: pending quota overflow inside one huge line used to scan
        // to the line end before reporting truncated.
        let mut raw = vec![b'a'; 8 * 1024 * 1024];
        raw.push(b'\n');
        raw.extend_from_slice(b"tail\n");
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/dense_huge.log").unwrap(),
            bytes: raw,
        };
        let sink = CaptureSink(Mutex::new(Vec::new()));
        let outcome =
            search_large_sequential(&handle, &params("a", false), &CancelToken::new(), &sink)
                .unwrap();
        assert_eq!(outcome.total_hits, MAX_SEARCH_HITS);
        assert!(outcome.truncated);
        // Stopped inside line 0: it was never completed/counted as scanned.
        assert_eq!(outcome.scanned_lines, 0);

        // An exclude later in the line can still invalidate pending hits,
        // so overflow must not stop early there.
        let mut raw = vec![b'a'; 200 * 1024];
        raw.extend_from_slice(b"EXCLUDE_ME\n");
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/dense_exclude.log").unwrap(),
            bytes: raw,
        };
        let sink = CaptureSink(Mutex::new(Vec::new()));
        let mut p = params("a", false);
        p.exclude = "EXCLUDE_ME";
        let outcome = search_large_sequential(&handle, &p, &CancelToken::new(), &sink).unwrap();
        assert_eq!(outcome.total_hits, 0);
        assert!(!outcome.truncated);
        assert_eq!(outcome.scanned_lines, 1);
    }

    #[test]
    fn search_hit_cap_reports_truncated_and_scanned_lines() {
        let mut raw = Vec::new();
        for _ in 0..10_050 {
            raw.extend_from_slice(b"needle line\n");
        }
        let sink = CaptureSink(Mutex::new(Vec::new()));
        let outcome =
            search_small_buffer(&raw, &params("needle", false), &CancelToken::new(), &sink)
                .expect("capped search");
        assert_eq!(outcome.total_hits, MAX_SEARCH_HITS);
        assert!(outcome.truncated);
        assert!(outcome.scanned_lines >= MAX_SEARCH_HITS as u64);
        assert_eq!(sink.0.lock().unwrap().len(), MAX_SEARCH_HITS);
    }

    #[test]
    fn find_next_honours_precancelled_token() {
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/cancel.log").unwrap(),
            bytes: b"alpha\nbeta\n".to_vec(),
        };
        let cancel = CancelToken::new();
        cancel.cancel();
        let err = find_next_large(&handle, "UTF-8", "alpha", 0, false, true, &cancel)
            .expect_err("cancelled find_next must error");
        assert!(format!("{err:?}").contains("cancelled"), "{err:?}");
    }

    #[test]
    fn large_search_bom_offsets_and_literal_feff_line_are_exact() {
        let mut utf8_bom = vec![0xEF, 0xBB, 0xBF];
        utf8_bom.extend_from_slice(b"needle zero\n");
        utf8_bom.extend_from_slice("\u{FEFF}needle one\n".as_bytes());
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/bom8.log").unwrap(),
            bytes: utf8_bom.clone(),
        };
        let sink = CaptureSink(Mutex::new(Vec::new()));
        let out = search_large_handle(
            &handle,
            &params("needle", false),
            &CancelToken::new(),
            &sink,
        )
        .expect("utf8 bom search");
        assert_eq!(out.total_hits, 2);
        let hits = sink.0.lock().unwrap();
        match (&hits[0], &hits[1]) {
            (
                AnchorCoordinate::TextByteRange {
                    start_byte: s0,
                    end_byte: e0,
                    ..
                },
                AnchorCoordinate::TextByteRange {
                    start_byte: s1,
                    end_byte: e1,
                    ..
                },
            ) => {
                assert_eq!(&utf8_bom[*s0 as usize..*e0 as usize], b"needle");
                assert_eq!(&utf8_bom[*s1 as usize..*e1 as usize], b"needle");
            }
            other => panic!("unexpected anchors: {other:?}"),
        }
    }

    #[test]
    fn large_search_with_exclude_does_not_truncate_on_excluded_line() {
        let mut raw = Vec::new();
        for _ in 0..(MAX_SEARCH_HITS + 50) {
            raw.extend_from_slice(b"needle ");
        }
        raw.extend_from_slice(b"EXCLUDE\nneedle keep\n");
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/excl.log").unwrap(),
            bytes: raw,
        };
        let sink = CaptureSink(Mutex::new(Vec::new()));
        let p = SearchParams {
            doc_id: 1,
            request_id: 1,
            encoding: "UTF-8",
            query: "needle",
            include_terms: &[],
            exclude: "EXCLUDE",
            exclude_terms: &[],
            include_mode: FilterCombineMode::Any,
            case_sensitive: false,
            use_regex: false,
        };
        let out = search_large_handle(&handle, &p, &CancelToken::new(), &sink).expect("search");
        assert_eq!(out.total_hits, 1);
        assert!(!out.truncated);
    }

    #[test]
    fn parallel_alignment_budget_degrades_huge_line_to_sequential() {
        // LOG-13: one 20 MiB line used to be serially prescanned by shard
        // alignment before any worker started.
        let mut raw = Vec::new();
        raw.extend_from_slice(b"NEEDLE_HEAD ");
        raw.extend(std::iter::repeat_n(b'x', 20 * 1024 * 1024));
        raw.extend_from_slice(b" NEEDLE_TAIL\nshort NEEDLE_HEAD\n");
        assert_parallel_matches_sequential(raw, &params("NEEDLE_", false), 256 * 1024);
    }

    #[test]
    fn shard_stops_when_earlier_shard_filled_quota() {
        let raw = b"needle\n".repeat(10_000);
        let compiled = SearchMatcher::compile_search("needle", "", true, false).unwrap();
        let stop = AtomicUsize::new(0);
        let mut reader = Cursor::new(raw.clone());
        let out = scan_shard_utf8_fast(
            &mut reader,
            0,
            raw.len() as u64,
            true,
            &compiled,
            64,
            MAX_SEARCH_HITS,
            &CancelToken::new(),
            Some((&stop, 1)),
        )
        .unwrap();
        assert!(out.truncated);
        assert!(out.hits.len() < 10_000, "later shard must stop early");
    }

    #[test]
    fn utf8_fast_path_resumes_after_long_line() {
        // LOG-13: one >64 KiB line used to degrade the whole shard to
        // streaming; hits and line numbers after it must stay exact either
        // way, and the fast path resumes at the next line.
        let mut raw = Vec::new();
        raw.extend_from_slice(b"head needle\n");
        raw.extend(std::iter::repeat_n(b'x', 300 * 1024));
        raw.extend_from_slice(b" needle\n");
        for i in 0..5000 {
            raw.extend_from_slice(format!("line {i} needle\n").as_bytes());
        }
        let compiled = SearchMatcher::compile_search("needle", "", true, false).unwrap();
        let mut reader = Cursor::new(raw.clone());
        let out = scan_shard_utf8_fast(
            &mut reader,
            0,
            raw.len() as u64,
            true,
            &compiled,
            64,
            MAX_SEARCH_HITS,
            &CancelToken::new(),
            None,
        )
        .unwrap();
        assert_eq!(out.scanned_lines, 5002);
        assert_eq!(out.hits.len(), 5002);
        assert_eq!(out.hits[1].0, 1);
        assert_eq!(out.hits[5001].0, 5001);
        assert_parallel_matches_sequential(raw, &params("needle", false), 256 * 1024);
    }

    fn assert_parallel_matches_sequential(raw: Vec<u8>, p: &SearchParams<'_>, shard_bytes: u64) {
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/par_eq.log").unwrap(),
            bytes: raw,
        };
        let seq_sink = CaptureSink(Mutex::new(Vec::new()));
        let seq = search_large_sequential(&handle, p, &CancelToken::new(), &seq_sink)
            .expect("sequential search");

        let compiled = SearchMatcher::compile_search_multi(
            p.query,
            p.include_terms,
            p.exclude,
            p.exclude_terms,
            p.include_mode,
            p.case_sensitive,
            p.use_regex,
        )
        .expect("compile");
        let par_sink = CaptureSink(Mutex::new(Vec::new()));
        let mut align_reader = handle.open_seekable_reader().expect("seekable");
        let par = search_large_parallel_with_config(
            &handle,
            align_reader.as_mut(),
            handle.bytes.len() as u64,
            p,
            &compiled,
            &CancelToken::new(),
            &par_sink,
            shard_bytes,
            4,
        )
        .expect("parallel search");

        assert_eq!(par.total_hits, seq.total_hits, "total_hits mismatch");
        assert_eq!(par.truncated, seq.truncated, "truncated mismatch");
        assert_eq!(par.partial, seq.partial, "partial mismatch");
        assert_eq!(par.cancelled, seq.cancelled, "cancelled mismatch");
        if !seq.truncated {
            assert_eq!(
                par.scanned_lines, seq.scanned_lines,
                "scanned_lines mismatch"
            );
        }
        assert_eq!(
            *par_sink.0.lock().unwrap(),
            *seq_sink.0.lock().unwrap(),
            "anchor sequence mismatch"
        );
    }

    #[test]
    fn parallel_search_matches_sequential_across_encodings_bom_unicode_long_lines_and_truncation() {
        // 1. UTF-8 with BOM, CRLF, Unicode ß->ss folding, CJK, invalid UTF-8, and no trailing newline.
        let mut utf8 = vec![0xEF, 0xBB, 0xBF];
        for i in 0..400 {
            if i == 0 {
                utf8.extend_from_slice(b"NEEDLE zero line\r\n");
            } else if i == 120 {
                utf8.extend_from_slice("straße Straße match\n".as_bytes());
            } else if i == 220 {
                utf8.extend_from_slice(b"bad utf8 \xFF\xFE needle here\n");
            } else if i == 310 {
                utf8.extend_from_slice(b"needle keep INCLUDE_TWO\r\n");
            } else if i == 311 {
                utf8.extend_from_slice(b"needle DROP_ME INCLUDE_TWO\r\n");
            } else {
                utf8.extend_from_slice(format!("ordinary ascii log line {i}\n").as_bytes());
            }
        }
        utf8.extend_from_slice(b"trailing_no_lf needle");

        // Case-insensitive ASCII query across 1 KiB shards
        let p_ci = SearchParams {
            encoding: "UTF-8",
            query: "needle",
            include_terms: &[],
            exclude: "",
            exclude_terms: &[],
            include_mode: FilterCombineMode::Any,
            case_sensitive: false,
            use_regex: false,
            doc_id: 1,
            request_id: 10,
        };
        assert_parallel_matches_sequential(utf8.clone(), &p_ci, 1024);

        // Unicode case-folding: "ss" matches "straße" and "Straße", "ß" matches "ss"
        let p_fold = SearchParams {
            query: "ss",
            ..p_ci
        };
        assert_parallel_matches_sequential(utf8.clone(), &p_fold, 1024);
        let p_sharp_s = SearchParams {
            query: "ß", ..p_ci
        };
        assert_parallel_matches_sequential(utf8.clone(), &p_sharp_s, 1024);

        // Multi-term All + Exclude
        let extra = vec!["INCLUDE_TWO".to_string()];
        let p_multi = SearchParams {
            query: "needle",
            include_terms: &extra,
            exclude: "DROP_ME",
            include_mode: FilterCombineMode::All,
            ..p_ci
        };
        assert_parallel_matches_sequential(utf8, &p_multi, 1024);

        // 2. Oversized > 64 KiB single line with match straddling 64 KiB boundary
        let mut long_raw = b"alpha\n".repeat(40);
        let mut giant = vec![b'a'; 150 * 1024];
        giant[65530..65542].copy_from_slice(b"STRADDLE_64K");
        long_raw.extend_from_slice(&giant);
        long_raw.extend_from_slice(b"\ntail STRADDLE_64K\n");
        let p_long = SearchParams {
            query: "STRADDLE_64K",
            case_sensitive: true,
            ..p_ci
        };
        assert_parallel_matches_sequential(long_raw, &p_long, 32 * 1024);

        // 3. UTF-16LE with BOM across multiple shards
        let mut u16_raw = vec![0xFF, 0xFE];
        for i in 0..300 {
            let line = if i % 37 == 0 {
                format!("行{i} UTF16_MATCH\r\n")
            } else {
                format!("normal utf16 line {i}\n")
            };
            for unit in line.encode_utf16() {
                u16_raw.extend_from_slice(&unit.to_le_bytes());
            }
        }
        let p_u16 = SearchParams {
            encoding: "UTF-16LE",
            query: "utf16_match",
            case_sensitive: false,
            ..p_ci
        };
        assert_parallel_matches_sequential(u16_raw, &p_u16, 1024);

        // 4. GB18030 across multiple shards
        let mut gbk_raw = Vec::new();
        for i in 0..300 {
            let line = if i % 41 == 0 {
                format!("第{i}行 关键错误 发生\n")
            } else {
                format!("普通日志行 {i}\n")
            };
            gbk_raw.extend_from_slice(encoding_rs::GB18030.encode(&line).0.as_ref());
        }
        let p_gbk = SearchParams {
            encoding: "GB18030",
            query: "关键错误",
            case_sensitive: true,
            ..p_ci
        };
        assert_parallel_matches_sequential(gbk_raw, &p_gbk, 1024);

        // 5. MAX_SEARCH_HITS truncation across parallel shards
        let mut trunc_raw = Vec::new();
        for i in 0..(MAX_SEARCH_HITS + 300) {
            trunc_raw.extend_from_slice(format!("hit {i} needle\n").as_bytes());
        }
        assert_parallel_matches_sequential(trunc_raw, &p_ci, 8 * 1024);
    }

    #[test]
    fn parallel_search_honours_precancelled_token() {
        let raw = b"needle line\n".repeat(1000);
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/par_cancel.log").unwrap(),
            bytes: raw,
        };
        let p = params("needle", false);
        let compiled = SearchMatcher::compile_search_multi(
            p.query,
            p.include_terms,
            p.exclude,
            p.exclude_terms,
            p.include_mode,
            p.case_sensitive,
            p.use_regex,
        )
        .unwrap();
        let cancel = CancelToken::new();
        cancel.cancel();
        let sink = CaptureSink(Mutex::new(Vec::new()));
        let mut align_reader = handle.open_seekable_reader().unwrap();
        let out = search_large_parallel_with_config(
            &handle,
            align_reader.as_mut(),
            handle.bytes.len() as u64,
            &p,
            &compiled,
            &cancel,
            &sink,
            1024,
            4,
        )
        .unwrap();
        assert!(out.cancelled);
        assert_eq!(out.total_hits, 0);
        assert!(sink.0.lock().unwrap().is_empty());
    }

    #[test]
    fn sparse_first_hit_flushes_immediately_without_waiting_for_batch_of_50() {
        struct BatchSizeSink(Mutex<Vec<usize>>);
        impl EventSink for BatchSizeSink {
            fn emit(&self, event: EngineEvent) {
                if let EngineEvent::SearchHitBatch { anchors, .. } = event {
                    self.0.lock().unwrap().push(anchors.len());
                }
            }
        }

        // Only 3 hits at the very start of a 20,000-line file: hit #1 must arrive as its
        // own immediate batch of size 1, NOT bundled with hits #2..#3 at EOF.
        let mut raw = b"first SPARSE_NEEDLE\nsecond SPARSE_NEEDLE\nthird SPARSE_NEEDLE\n".to_vec();
        for i in 0..20_000 {
            raw.extend_from_slice(format!("ordinary non-matching line {i}\n").as_bytes());
        }
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///D:/sparse_first.log").unwrap(),
            bytes: raw.clone(),
        };
        let p = params("SPARSE_NEEDLE", false);

        // 1. Small buffer path
        let small_batches = BatchSizeSink(Mutex::new(Vec::new()));
        let out_small = search_small_buffer(&raw, &p, &CancelToken::new(), &small_batches).unwrap();
        assert_eq!(out_small.total_hits, 3);
        assert_eq!(small_batches.0.lock().unwrap()[0], 1);

        // 2. Large sequential path
        let seq_batches = BatchSizeSink(Mutex::new(Vec::new()));
        let out_seq =
            search_large_sequential(&handle, &p, &CancelToken::new(), &seq_batches).unwrap();
        assert_eq!(out_seq.total_hits, 3);
        assert_eq!(seq_batches.0.lock().unwrap()[0], 1);

        // 3. Large parallel path
        let compiled = SearchMatcher::compile_search_multi(
            p.query,
            p.include_terms,
            p.exclude,
            p.exclude_terms,
            p.include_mode,
            p.case_sensitive,
            p.use_regex,
        )
        .unwrap();
        let par_batches = BatchSizeSink(Mutex::new(Vec::new()));
        let mut align_reader = handle.open_seekable_reader().unwrap();
        let out_par = search_large_parallel_with_config(
            &handle,
            align_reader.as_mut(),
            handle.bytes.len() as u64,
            &p,
            &compiled,
            &CancelToken::new(),
            &par_batches,
            64 * 1024,
            4,
        )
        .unwrap();
        assert_eq!(out_par.total_hits, 3);
        assert_eq!(par_batches.0.lock().unwrap()[0], 1);
    }
}
