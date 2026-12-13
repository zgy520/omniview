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
use std::io::SeekFrom;
use std::ops::ControlFlow;

const MAX_LINE_SCAN_BYTES: usize = 64 * 1024;
const MAX_REGEX_LINE_BYTES: usize = 4 * 1024 * 1024;
/// Overlap between regex scan windows of an over-long line. Matches longer than
/// this (or anchored across a window boundary) can still be missed, which is why
/// windowed lines are reported as `partial` instead of silently complete.
const REGEX_WINDOW_OVERLAP_BYTES: usize = 64 * 1024;
const BATCH_SIZE: usize = 50;
const MAX_SEARCH_HITS: usize = 10_000;
const PROGRESS_EVERY_LINES: u64 = 262_144;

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

    if utf16 {
        stream_utf16_lines(
            reader.as_mut(),
            encoding,
            start_offset,
            Some(end_offset - start_offset),
            MAX_LINE_SCAN_BYTES,
            overlap,
            cancel,
            &mut handle_seg,
        )?;
    } else {
        stream_byte_lines(
            reader.as_mut(),
            encoding,
            start_offset,
            Some(end_offset - start_offset),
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
    large: &LargeTextStorage,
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
    let handle = large.handle().as_ref();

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
    let mut decoded = String::new();
    let mut cumulative = 0usize;
    for i in 0..raw.len() {
        while next < targets.len() && targets[next] <= cumulative {
            out.push(i + bom);
            next += 1;
        }
        if next >= targets.len() {
            return out;
        }
        decoded.clear();
        decoded.reserve(8);
        let _ = decoder.decode_to_string(&raw[i..i + 1], &mut decoded, false);
        cumulative += decoded.len();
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
    let mut batch = Vec::with_capacity(BATCH_SIZE);

    // One decoded line: collect its anchors (capped), update the outcome.
    macro_rules! scan_line {
        ($raw_line:expr, $line_start:expr, $line_idx:expr) => {{
            let (clean, had_errors) = decode_bytes_cow_with_errors($raw_line, enc, false);
            if had_errors {
                outcome.partial = true;
            }
            let hits = compiled.find_line_hits(clean.as_ref());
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
                batch.push(anchor);
                outcome.total_hits += 1;
                if batch.len() >= BATCH_SIZE {
                    sink.emit(EngineEvent::SearchHitBatch {
                        request_id: params.request_id,
                        doc_id: params.doc_id,
                        anchors: std::mem::take(&mut batch),
                    });
                }
            }
            if outcome.total_hits >= MAX_SEARCH_HITS {
                outcome.truncated = true;
            }
            outcome.scanned_lines += 1;
            if outcome.scanned_lines.is_multiple_of(PROGRESS_EVERY_LINES) {
                emit_search_progress(sink, params, &outcome, false);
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
    if !batch.is_empty() && !outcome.cancelled {
        sink.emit(EngineEvent::SearchHitBatch {
            request_id: params.request_id,
            doc_id: params.doc_id,
            anchors: batch,
        });
    }
    Ok(outcome)
}

/// Line-aligned streaming search for large files (UTF-8, legacy encodings, and UTF-16).
/// Literal matches straddling window boundaries are covered by pattern-sized overlap;
/// regex scans use overlapping 4 MiB windows and report windowed lines as partial.
pub fn search_large_handle(
    handle: &dyn ResourceHandle,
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

    let mut reader = handle.open_reader()?;
    let mut batch = Vec::with_capacity(BATCH_SIZE);
    let mut line_counter = 0u64;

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
            let seg_hits =
                compiled.eval_segment(seg.text.as_ref(), &mut seen_includes, &mut seen_exclude);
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
                        batch.push(anchor);
                        outcome.total_hits += 1;
                        if batch.len() >= BATCH_SIZE {
                            sink.emit(EngineEvent::SearchHitBatch {
                                request_id: params.request_id,
                                doc_id: params.doc_id,
                                anchors: std::mem::take(&mut batch),
                            });
                        }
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
                        batch.push(anchor);
                        outcome.total_hits += 1;
                        if batch.len() >= BATCH_SIZE {
                            sink.emit(EngineEvent::SearchHitBatch {
                                request_id: params.request_id,
                                doc_id: params.doc_id,
                                anchors: std::mem::take(&mut batch),
                            });
                        }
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
            0,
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
            0,
            None,
            true,
            max_line_bytes,
            overlap_bytes,
            cancel,
            &mut handle_seg,
        )?;
    }

    outcome.cancelled = cancel.is_cancelled();
    if !batch.is_empty() && !outcome.cancelled {
        sink.emit(EngineEvent::SearchHitBatch {
            request_id: params.request_id,
            doc_id: params.doc_id,
            anchors: batch,
        });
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
}
