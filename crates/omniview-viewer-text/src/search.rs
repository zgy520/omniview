use crate::encoding::{
    decode_bytes, decode_bytes_cow, resolve_encoding, stream_byte_lines, stream_utf16_lines,
    LineSegment,
};
use crate::index::{is_utf16_encoding, LargeTextStorage, SPARSE_STRIDE};
use crate::matcher::{FilterCombineMode, SearchMatcher};
use encoding_rs::Encoding;
use omniview_core::{
    AnchorCoordinate, AppError, CancelToken, EngineEvent, EventSink, ResourceHandle,
};
use std::io::{Read, SeekFrom};
use std::ops::ControlFlow;

const MAX_LINE_SCAN_BYTES: usize = 64 * 1024;
const MAX_REGEX_LINE_BYTES: usize = 4 * 1024 * 1024;
const BATCH_SIZE: usize = 50;
const MAX_SEARCH_HITS: usize = 10_000;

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
) -> Result<Option<u64>, AppError> {
    if query.is_empty() {
        return Ok(None);
    }
    let compiled = SearchMatcher::compile_search(query, "", case_sensitive, false)?;
    let text = decode_bytes(raw_bytes, encoding, true);
    let mut nav = MatchNavigator::new(from_line, backward);

    for (idx, line) in text.split('\n').enumerate() {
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

    let overlap = compiled.max_literal_pattern_bytes().max(64);
    let mut line_counter = start_line;
    let mut line_matched = false;
    let mut last_hit: Option<u64> = None;
    let cancel = CancelToken::new();

    stream_byte_lines(
        reader.as_mut(),
        encoding,
        start_offset,
        Some(end_offset - start_offset),
        end_offset >= file_size,
        MAX_LINE_SCAN_BYTES,
        overlap,
        &cancel,
        |seg| {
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
        },
    )?;

    Ok(last_hit)
}

fn find_next_stream(
    handle: &dyn ResourceHandle,
    encoding: &str,
    compiled: &SearchMatcher,
    from_line: u64,
    backward: bool,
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
    let cancel = CancelToken::new();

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
            &cancel,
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
            &cancel,
            &mut handle_seg,
        )?;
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
) -> Result<Option<u64>, AppError> {
    if query.is_empty() {
        return Ok(None);
    }
    let (checkpoints, total_lines, complete, encoding) = large.snapshot_checkpoints();
    let compiled = SearchMatcher::compile_search(query, "", case_sensitive, false)?;
    let handle = large.handle().as_ref();

    if is_utf16_encoding(&encoding) {
        return find_next_stream(handle, &encoding, &compiled, from_line, backward);
    }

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
            );
        }
        return find_next_large(handle, &encoding, query, from_line, false, case_sensitive);
    }

    // Backward jump: walk sparse checkpoint segments in reverse order (O(distance) I/O).
    if !checkpoints.is_empty() && from_line <= total_lines {
        if from_line > 0 {
            let max_cp =
                ((from_line.saturating_sub(1) as usize) / SPARSE_STRIDE).min(checkpoints.len() - 1);
            for cp_idx in (0..=max_cp).rev() {
                let seg_start = checkpoints[cp_idx];
                let seg_end = checkpoints.get(cp_idx + 1).copied().unwrap_or(file_size);
                let seg_start_line = (cp_idx * SPARSE_STRIDE) as u64;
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
                )? {
                    return Ok(Some(hit));
                }
            }
        }

        // Wrap around from EOF down to `from_line` when complete.
        if complete {
            let min_cp = ((from_line as usize) / SPARSE_STRIDE).min(checkpoints.len() - 1);
            for cp_idx in (min_cp..checkpoints.len()).rev() {
                let seg_start = checkpoints[cp_idx];
                let seg_end = checkpoints.get(cp_idx + 1).copied().unwrap_or(file_size);
                let seg_start_line = (cp_idx * SPARSE_STRIDE) as u64;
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
                )? {
                    if hit >= from_line {
                        return Ok(Some(hit));
                    }
                }
            }
            return Ok(None);
        }
    }

    find_next_large(handle, &encoding, query, from_line, true, case_sensitive)
}

pub fn find_next_large(
    handle: &dyn ResourceHandle,
    encoding: &str,
    query: &str,
    from_line: u64,
    backward: bool,
    case_sensitive: bool,
) -> Result<Option<u64>, AppError> {
    if query.is_empty() {
        return Ok(None);
    }
    let compiled = SearchMatcher::compile_search(query, "", case_sensitive, false)?;
    find_next_stream(handle, encoding, &compiled, from_line, backward)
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

fn raw_byte_offset_in_line(clean: &str, utf8_offset: usize, enc: &'static Encoding) -> usize {
    let clamped = utf8_offset.min(clean.len());
    if clamped == 0 {
        return 0;
    }
    if enc == encoding_rs::UTF_8 {
        return clamped;
    }
    let prefix = &clean[..clamped];
    if enc == encoding_rs::UTF_16LE || enc == encoding_rs::UTF_16BE {
        return prefix.encode_utf16().count() * 2;
    }
    if prefix.is_ascii() {
        return clamped;
    }
    enc.encode(prefix).0.len()
}

/// Runs streaming substring/regex search across raw bytes/decoded text, emitting batches via `EventSink`.
pub fn search_small_buffer(
    raw_bytes: &[u8],
    params: &SearchParams<'_>,
    cancel: &CancelToken,
    sink: &dyn EventSink,
) -> Result<usize, AppError> {
    if params.query.is_empty() && params.include_terms.iter().all(|s| s.trim().is_empty()) {
        return Ok(0);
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
    let mut total_hits = 0usize;

    if enc == encoding_rs::UTF_16LE || enc == encoding_rs::UTF_16BE {
        let is_be = enc == encoding_rs::UTF_16BE;
        let mut line_start = bom;
        let mut line_idx = 0u64;
        let mut pos = bom;
        while pos <= raw_bytes.len() {
            if cancel.is_cancelled() || total_hits >= MAX_SEARCH_HITS {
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
                let clean = decode_bytes_cow(line_slice, enc, false);
                for (start, end) in compiled.find_line_hits(clean.as_ref()) {
                    let raw_start = raw_byte_offset_in_line(clean.as_ref(), start, enc);
                    let raw_end = raw_byte_offset_in_line(clean.as_ref(), end, enc);
                    batch.push(AnchorCoordinate::TextByteRange {
                        start_byte: (line_start + raw_start) as u64,
                        end_byte: (line_start + raw_end) as u64,
                        line_hint: Some(line_idx),
                    });
                    total_hits += 1;
                    if batch.len() >= BATCH_SIZE {
                        sink.emit(EngineEvent::SearchHitBatch {
                            request_id: params.request_id,
                            doc_id: params.doc_id,
                            anchors: std::mem::take(&mut batch),
                        });
                    }
                    if total_hits >= MAX_SEARCH_HITS {
                        break;
                    }
                }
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
            if cancel.is_cancelled() || total_hits >= MAX_SEARCH_HITS {
                break;
            }
            let nl_pos =
                memchr::memchr(b'\n', &raw_bytes[line_start..]).map(|rel| line_start + rel);
            let line_end = nl_pos.unwrap_or(raw_bytes.len());
            let raw_line = &raw_bytes[line_start..line_end];
            let trimmed_line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
            let clean = decode_bytes_cow(trimmed_line, enc, false);
            for (start, end) in compiled.find_line_hits(clean.as_ref()) {
                let raw_start = raw_byte_offset_in_line(clean.as_ref(), start, enc);
                let raw_end = raw_byte_offset_in_line(clean.as_ref(), end, enc);
                batch.push(AnchorCoordinate::TextByteRange {
                    start_byte: (line_start + raw_start) as u64,
                    end_byte: (line_start + raw_end) as u64,
                    line_hint: Some(line_idx),
                });
                total_hits += 1;
                if batch.len() >= BATCH_SIZE {
                    sink.emit(EngineEvent::SearchHitBatch {
                        request_id: params.request_id,
                        doc_id: params.doc_id,
                        anchors: std::mem::take(&mut batch),
                    });
                }
                if total_hits >= MAX_SEARCH_HITS {
                    break;
                }
            }
            let Some(nl) = nl_pos else {
                break;
            };
            line_start = nl + 1;
            line_idx += 1;
        }
    }

    if !batch.is_empty() && !cancel.is_cancelled() {
        sink.emit(EngineEvent::SearchHitBatch {
            request_id: params.request_id,
            doc_id: params.doc_id,
            anchors: batch,
        });
    }
    Ok(total_hits)
}

/// Line-aligned streaming search for large files (UTF-8, legacy encodings, and UTF-16)
/// so matches straddling chunk or 64 KiB window boundaries are never missed.
pub fn search_large_handle(
    handle: &dyn ResourceHandle,
    params: &SearchParams<'_>,
    cancel: &CancelToken,
    sink: &dyn EventSink,
) -> Result<usize, AppError> {
    if params.query.is_empty() && params.include_terms.iter().all(|s| s.trim().is_empty()) {
        return Ok(0);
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
    let bom_len = {
        let mut head = [0u8; 3];
        let mut r = handle.open_reader()?;
        let n = r.read(&mut head).unwrap_or(0);
        leading_bom_bytes(&head[..n], enc) as u64
    };
    let utf16 = is_utf16_encoding(params.encoding);
    let literal_only = compiled.is_literal_only();
    let max_line_bytes = if literal_only {
        MAX_LINE_SCAN_BYTES
    } else {
        MAX_REGEX_LINE_BYTES
    };
    let overlap_bytes = if literal_only {
        let pat = compiled.max_literal_pattern_bytes();
        if utf16 {
            (pat * 2).max(64)
        } else {
            pat.max(64)
        }
    } else {
        0
    };

    let mut reader = handle.open_reader()?;
    let mut batch = Vec::with_capacity(BATCH_SIZE);
    let mut total_hits = 0usize;
    let mut line_counter = 0u64;

    let immediate_emit =
        compiled.include_mode() == FilterCombineMode::Any && !compiled.has_excludes();
    let mut seen_includes = vec![false; compiled.include_count()];
    let mut seen_exclude = false;
    let mut pending_line_hits: Vec<AnchorCoordinate> = Vec::new();
    let mut last_emitted_line_end = 0usize;

    let mut handle_seg = |seg: LineSegment<'_>| -> Result<ControlFlow<()>, AppError> {
        if cancel.is_cancelled() || total_hits >= MAX_SEARCH_HITS {
            return Ok(ControlFlow::Break(()));
        }
        if seg.is_first {
            seen_includes.fill(false);
            seen_exclude = false;
            pending_line_hits.clear();
            last_emitted_line_end = 0;
        }

        if immediate_emit || !seen_exclude {
            let seg_hits =
                compiled.eval_segment(seg.text.as_ref(), &mut seen_includes, &mut seen_exclude);
            if !seen_exclude || immediate_emit {
                for (start, end) in seg_hits {
                    let abs_line_start = seg.line_utf8_offset + start;
                    let abs_line_end = seg.line_utf8_offset + end;
                    if abs_line_start < last_emitted_line_end {
                        continue;
                    }
                    last_emitted_line_end = abs_line_end;
                    let base_offset = if seg.segment_start_offset == 0 {
                        bom_len
                    } else {
                        seg.segment_start_offset
                    };
                    let raw_start = raw_byte_offset_in_line(seg.text.as_ref(), start, enc) as u64;
                    let raw_end = raw_byte_offset_in_line(seg.text.as_ref(), end, enc) as u64;
                    let anchor = AnchorCoordinate::TextByteRange {
                        start_byte: base_offset + raw_start,
                        end_byte: base_offset + raw_end,
                        line_hint: Some(line_counter),
                    };
                    if immediate_emit {
                        batch.push(anchor);
                        total_hits += 1;
                        if batch.len() >= BATCH_SIZE {
                            sink.emit(EngineEvent::SearchHitBatch {
                                request_id: params.request_id,
                                doc_id: params.doc_id,
                                anchors: std::mem::take(&mut batch),
                            });
                        }
                        if total_hits >= MAX_SEARCH_HITS {
                            break;
                        }
                    } else if total_hits + pending_line_hits.len() < MAX_SEARCH_HITS {
                        pending_line_hits.push(anchor);
                    }
                }
            } else {
                pending_line_hits.clear();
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
                        if total_hits >= MAX_SEARCH_HITS {
                            break;
                        }
                        batch.push(anchor);
                        total_hits += 1;
                        if batch.len() >= BATCH_SIZE {
                            sink.emit(EngineEvent::SearchHitBatch {
                                request_id: params.request_id,
                                doc_id: params.doc_id,
                                anchors: std::mem::take(&mut batch),
                            });
                        }
                    }
                } else {
                    pending_line_hits.clear();
                }
            }
            line_counter += 1;
            if total_hits >= MAX_SEARCH_HITS {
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

    if !batch.is_empty() && !cancel.is_cancelled() {
        sink.emit(EngineEvent::SearchHitBatch {
            request_id: params.request_id,
            doc_id: params.doc_id,
            anchors: batch,
        });
    }

    Ok(total_hits)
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
        assert_eq!(hits_tail, 1);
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
        assert_eq!(hits_straddle, 1);
        assert_eq!(
            find_next_large(&handle, "UTF-8", "NEEDLE_AT_120K", 0, false, true).unwrap(),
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
        assert_eq!(u16_hits, 1);
        assert_eq!(
            find_next_large(&u16_handle, "UTF-16LE", "UTF16_DEEP_NEEDLE", 0, false, true).unwrap(),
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
        assert_eq!(hits, 1);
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
        assert_eq!(large_hits, 1);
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
        assert_eq!(u16_hits, 1);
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
}
