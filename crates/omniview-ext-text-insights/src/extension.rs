use crate::analysis::{
    apply_matched_lines_iter, apply_matched_offsets, binary_search_timestamp,
    compute_minimap_large, compute_minimap_small, compute_scoped_time_histogram,
    compute_time_histogram_large_with_options, compute_time_histogram_small_with_options,
    sanitize_log_text, ExcerptBookmarkMeta, TextExcerptFormat, TextExcerptOptions,
    TextExcerptSource, TextExportExcerptResponse, TextMinimapResponse, TextTimeHistogramResponse,
    TextTimestampJumpResponse, TimeHistogramOptions,
};
use crate::filter::{
    is_potential_stack_continuation_line, scan_filter_large_chunked, scan_filter_large_with_state,
    scan_filter_small, scan_filter_small_with_state, CompiledFilter, FilterScanBudget,
    FilterScanOutput, FilterScanRequest, LogLevel, LogLevelCounts, PendingLineState,
    StackFollowState, TextFilterQuery, TextFilterSummary, TextFilteredViewportResponse,
    BG_STAGE_BATCH_BYTES, FIRST_STAGE_MAX_BYTES, FIRST_STAGE_TARGET_MATCHES, MAX_FILTER_MATCHES,
    MAX_STACK_FOLLOW_LINES,
};
use crate::json_tree::{
    inspect_json_children_encoded, inspect_json_children_large_resumed,
    inspect_json_children_small, is_utf8_encoding, read_json_node_encoded, read_json_node_large,
    read_json_node_small, search_json_encoded, search_json_large, search_json_small,
    JsonInspectResume, JsonLazyKind, TextJsonChildrenResponse, TextJsonNodeSliceResponse,
    TextJsonSearchResponse, MAX_NON_UTF8_JSON_DECODE_BYTES,
};
use omniview_core::{
    verify_observation_matches_baseline, AppError, CancelToken, InvokeContext, ResourceObservation,
    WorkPriority, WorkScheduler,
};
use omniview_viewer_text::encoding::decode_bytes;
use omniview_viewer_text::{TextInsightsFactory, TextInsightsPort, TextSessionBridge};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};

const MAX_VIEWPORT_LINES: usize = 500;
/// Hard cap on exported excerpt content bytes, regardless of line/column caps.
const MAX_EXCERPT_BYTES: usize = 4 * 1024 * 1024;

struct ActiveFilterState {
    generation: u64,
    query: TextFilterQuery,
    /// LOG-21: content identity this result was computed against; the
    /// one-round result cache only serves/snapshots on an exact match.
    content_key: FilterContentKey,
    compiled: CompiledFilter,
    matched_lines: Vec<u64>,
    matched_offsets: Vec<u64>,
    trace_times: crate::filter::TraceTimes,
    scanned_lines: u64,
    level_counts: LogLevelCounts,
    truncated: bool,
    partial: bool,
    attached_stack_lines: u64,
    pre_last_stack_state: StackFollowState,
    last_line_attached_stack: bool,
    last_counted_level: Option<LogLevel>,
    // During a Tail rebuild the verified suffix is visible before the prefix catches up.
    preview: Option<Box<FilterScanOutput>>,
    scanning: bool,
    cancel: CancelToken,
    // Reverse scans walk from the newest chunk toward the start; only that
    // first chunk has the state needed to replay an append at the old EOF.
    reverse_tail: Option<ReverseTail>,
}

struct ReverseTail {
    total_lines: u64,
    file_size: u64,
    pre_last_stack_state: StackFollowState,
    last_counted_level: Option<LogLevel>,
    last_line_attached_stack: bool,
    // The quota includes primary records, not stack continuations. Keep
    // their counted levels alongside the retained newest-first row ids.
    levels: Vec<Option<LogLevel>>,
    attached: Vec<bool>,
}

impl ReverseTail {
    fn from_scan(window: &ReverseWindow, out: &FilterScanOutput) -> Option<Self> {
        let (total_lines, file_size) = window.source?;
        if total_lines == 0
            || out.next_line_number != total_lines
            || out.next_byte_offset != file_size
            || out.partial
            || out.truncated
        {
            return None;
        }
        Some(Self {
            total_lines,
            file_size,
            pre_last_stack_state: out.pre_last_stack_state,
            last_counted_level: out.last_counted_level,
            last_line_attached_stack: out.last_line_attached_stack,
            attached: if window.remaining_matches.is_some() {
                out.matched_is_attached.clone()
            } else {
                Vec::new()
            },
            levels: if window.remaining_matches.is_some() {
                out.matched_levels.clone()
            } else {
                Vec::new()
            },
        })
    }
}

/// LOG-21: identity of the content a filter result was computed
/// against. Any append/rotation/encoding change moves at least one
/// field (revision is bumped by `invalidate_content`), so a cached
/// round can never serve stale rows.
#[derive(Clone, PartialEq, Eq)]
struct FilterContentKey {
    revision: u64,
    file_size: u64,
    total_lines: u64,
    encoding: String,
    indexing_complete: bool,
}

/// LOG-21: the previous completed filter round, kept so toggling away
/// and back (trace round trip, bookmark jump, level toggle) restores
/// instead of rescanning. One entry only; bounded by
/// MAX_FILTER_MATCHES line/offset pairs.
struct CachedFilterResult {
    key: FilterContentKey,
    query: TextFilterQuery,
    resolved_recent_range: Option<[i64; 2]>,
    matched_lines: Vec<u64>,
    matched_offsets: Vec<u64>,
    trace_times: crate::filter::TraceTimes,
    scanned_lines: u64,
    level_counts: LogLevelCounts,
    truncated: bool,
    partial: bool,
    attached_stack_lines: u64,
    pre_last_stack_state: StackFollowState,
    last_line_attached_stack: bool,
    last_counted_level: Option<LogLevel>,
}

impl ActiveFilterState {
    // Cancellation and scan errors also clear `scanning`. Neither the
    // active fast path nor the previous-round cache may freeze that prefix.
    fn reusable_for(&self, key: &FilterContentKey) -> bool {
        !self.scanning
            && !self.partial
            && !self.truncated
            && self.preview.is_none()
            && !self.cancel.is_cancelled()
            && &self.content_key == key
    }

    fn visible_total(&self) -> usize {
        self.matched_lines.len() + self.preview.as_ref().map_or(0, |p| p.matched_lines.len())
    }

    fn visible_lines(&self) -> impl Iterator<Item = u64> + '_ {
        self.matched_lines
            .iter()
            .chain(self.preview.iter().flat_map(|p| &p.matched_lines))
            .copied()
    }

    fn visible_slice(&self, start: usize, end: usize) -> Vec<(u64, u64)> {
        let mut rows = Vec::with_capacity(end - start);
        let split = self.matched_lines.len();
        for i in start..end {
            if i < split {
                rows.push((self.matched_lines[i], self.matched_offsets[i]));
            } else if let Some(p) = &self.preview {
                rows.push((p.matched_lines[i - split], p.matched_offsets[i - split]));
            }
        }
        rows
    }
}

// End is exclusive. None means that the verified sparse index is still growing.
struct ReverseWindow {
    // A small session materializes its snapshot at handle creation. Keep one
    // verified handle per generation and share it across reverse chunks.
    handle: Option<Arc<dyn omniview_core::ResourceHandle>>,
    end: Option<u64>,
    floor: u64,
    line_limit: Option<u64>,
    duration: Option<u64>,
    remaining_matches: Option<u64>,
    explicit_time_window: bool,
    saw_timestamp: bool,
    source: Option<(u64, u64)>,
}

impl ReverseWindow {
    fn scan(
        &mut self,
        bridge: &dyn TextSessionBridge,
        compiled: &mut CompiledFilter,
        cancel: &CancelToken,
    ) -> Result<FilterScanOutput, AppError> {
        if self.end.is_none() && !bridge.info().indexing_complete {
            // LOG-14: bounded cancellable advance instead of a synchronous
            // 32 MiB ensure with no cancel channel.
            bridge.ensure_total_lines_cancellable(cancel, BG_STAGE_BATCH_BYTES)?;
            if !bridge.info().indexing_complete {
                return Ok(FilterScanOutput::default());
            }
        }
        let info = bridge.info();
        let end = *self.end.get_or_insert_with(|| {
            self.source = Some((info.total_lines, info.file_size));
            self.floor = info
                .total_lines
                .saturating_sub(self.line_limit.unwrap_or(u64::MAX));
            info.total_lines
        });
        if end <= self.floor {
            return Ok(FilterScanOutput {
                reached_eof: true,
                partial: self.duration.is_some()
                    || (self.explicit_time_window && !self.saw_timestamp),
                ..Default::default()
            });
        }
        let end_byte = if let Some((_, file_size)) = self.source.filter(|(lines, _)| *lines == end)
        {
            file_size
        } else {
            bridge.line_start_offset(end)?
        };
        // LOG-14: byte-budget chunk sizing from average line length
        // (was fixed 4096 lines regardless of line size).
        let avg_line_bytes = (info.file_size / info.total_lines.max(1)).max(1);
        let chunk_lines = (BG_STAGE_BATCH_BYTES / avg_line_bytes).clamp(4096, 65_536);
        let mut start = end.saturating_sub(chunk_lines).max(self.floor);
        let mut byte = bridge.line_start_offset(start)?;
        while end - start > 1
            && end_byte.saturating_sub(byte) > BG_STAGE_BATCH_BYTES
            && !cancel.is_cancelled()
        {
            start += (end - start) / 2;
            byte = bridge.line_start_offset(start)?;
        }
        // LOG-21: reverse chunks attach stacks like the forward scan.
        // Keep the chunk boundary out of a stack group: if the first
        // line of this (newer) chunk could be a continuation, move the
        // boundary above the group so the head line is scanned in the
        // same chunk as its stack. Bounded by the follow cap — a group
        // longer than that would not attach across the boundary in a
        // forward scan either.
        if compiled.include_stack_traces_enabled() && start > self.floor {
            let probe_from = start.saturating_sub(MAX_STACK_FOLLOW_LINES as u64 + 1);
            let numbers: Vec<u64> = (probe_from..=start).collect();
            if let Ok(slices) = bridge.read_lines_by_numbers(&numbers, 0, 512) {
                let text_of = |line: u64| {
                    slices
                        .iter()
                        .find(|slice| slice.line_number == line)
                        .map(|slice| slice.text.as_str())
                };
                let mut moved = 0usize;
                while start > self.floor
                    && moved <= MAX_STACK_FOLLOW_LINES
                    && text_of(start).is_some_and(is_potential_stack_continuation_line)
                {
                    start -= 1;
                    moved += 1;
                }
                if moved > 0 {
                    byte = bridge.line_start_offset(start)?;
                }
            }
        }
        self.end = Some(start);
        let handle = self.handle.get_or_insert_with(|| bridge.handle());
        let scan_chunk = |compiled: &CompiledFilter| {
            scan_filter_large_chunked(
                handle.as_ref(),
                &info.encoding,
                compiled,
                FilterScanRequest {
                    start_byte: byte,
                    start_line_number: start,
                    initial_stack_state: StackFollowState::default(),
                    initial_pending: None,
                    budget: FilterScanBudget {
                        max_matches: None,
                        max_bytes: Some(end_byte.saturating_sub(byte)),
                        stop_mid_line: false,
                    },
                },
                cancel,
            )
        };
        let mut out = if let Some(ms) = self.duration {
            // LOG-14: reuse the chunk scan itself as the timestamp anchor
            // probe instead of reading the whole file back through
            // 128-line viewports when no timestamp exists.
            compiled.set_collect_timestamps(true);
            let probe = scan_chunk(compiled)?;
            compiled.set_collect_timestamps(false);
            match probe.timestamp_last {
                Some((latest, has_date)) => {
                    compiled.limit_recent(latest, ms, has_date);
                    self.duration = None;
                    let mut result = scan_chunk(compiled)?;
                    result.partial |= probe.partial || !has_date || probe.saw_time_only;
                    result
                }
                None => {
                    return Ok(FilterScanOutput {
                        scanned_lines: end - start,
                        reached_eof: start == self.floor,
                        partial: probe.partial || start == self.floor,
                        ..Default::default()
                    });
                }
            }
        } else if compiled.resolved_recent_range().is_some() {
            // Detect undated entries in a date-anchored interval too. They
            // cannot be placed on an absolute day, even in an older chunk.
            compiled.set_collect_timestamps(true);
            let result = scan_chunk(compiled);
            compiled.set_collect_timestamps(false);
            let mut result = result?;
            result.partial |= compiled.recent_clock_only() || result.saw_time_only;
            result
        } else if self.explicit_time_window {
            compiled.set_collect_timestamps(true);
            let out = scan_chunk(compiled);
            compiled.set_collect_timestamps(false);
            let mut out = out?;
            self.saw_timestamp |= out.timestamp_last.is_some_and(|(_, has_date)| has_date);
            out.partial |= out.saw_time_only;
            out
        } else {
            scan_chunk(compiled)?
        };
        out.matched_lines.reverse();
        out.matched_offsets.reverse();
        out.matched_is_attached.reverse();
        out.matched_levels.reverse();
        // Even a completely ordered suffix says nothing about timestamps
        // in the unread prefix. Only a physical bound can finish the window.
        out.reached_eof = start == self.floor;
        if out.reached_eof && self.explicit_time_window && !self.saw_timestamp {
            out.partial = true;
        }
        if let Some(remaining) = &mut self.remaining_matches {
            // Reverse primary matches are counted across chunks. Attached stack
            // rows appear before their head and do not consume the quota.
            let mut keep = out.matched_lines.len();
            for (idx, attached) in out.matched_is_attached.iter().enumerate() {
                if !attached {
                    *remaining = remaining.saturating_sub(1);
                    if *remaining == 0 {
                        keep = idx + 1;
                        out.reached_eof = true;
                        break;
                    }
                }
            }
            out.matched_lines.truncate(keep);
            out.matched_offsets.truncate(keep);
            out.matched_is_attached.truncate(keep);
            out.matched_levels.truncate(keep);
            out.attached_stack_lines =
                out.matched_is_attached.iter().filter(|&&a| a).count() as u64;
            out.level_counts = LogLevelCounts::default();
            for level in out.matched_levels.iter().flatten() {
                out.level_counts.record(*level);
            }
        }
        Ok(out)
    }
}

pub struct ProgressiveFilterJob {
    reverse: Option<ReverseWindow>,
    generation: u64,
    compiled: CompiledFilter,
    encoding: String,
    next_byte: u64,
    next_line: u64,
    stack_state: StackFollowState,
    /// Over-long line interrupted by the chunk byte budget (LOG-13).
    pending_line: Option<PendingLineState>,
    /// Incremental tail job: on first merge, existing results from this line
    /// onward (the possibly-incomplete old last line) are replaced by the
    /// rescanned segment instead of appended to.
    replace_from_line: Option<u64>,
}

/// Histogram cache key: content version (revision/size/encoding),
/// filter generation and zoom. LOG-19: total_lines/indexed_bytes are
/// deliberately absent — indexing progress must not punch through the
/// cache; appends/rotation/encoding bump `revision` (and size), which
/// still invalidates. Cleared on encoding change, rotation and append.
#[derive(Clone, PartialEq, Eq)]
struct HistogramKey {
    revision: u64,
    file_size: u64,
    encoding: String,
    bucket_count: usize,
    zoom_start_ms: Option<i64>,
    zoom_end_ms: Option<i64>,
    filter_generation: u64,
    use_active_filter: bool,
}

/// LOG-19: a few entries, not one — full-file and filtered histograms
/// (and a zoom or two) coexist instead of evicting each other on every
/// toggle. LRU by insertion order, capped small: each entry is just
/// bucket aggregates.
const HISTOGRAM_CACHE_ENTRIES: usize = 4;

#[derive(Default)]
struct HistogramCacheState {
    cached: Vec<(HistogramKey, TextTimeHistogramResponse)>,
    inflight: Option<HistogramKey>,
}

impl HistogramCacheState {
    fn get(&mut self, key: &HistogramKey) -> Option<TextTimeHistogramResponse> {
        let pos = self.cached.iter().position(|(k, _)| k == key)?;
        let entry = self.cached.remove(pos);
        let resp = entry.1.clone();
        self.cached.push(entry);
        Some(resp)
    }

    fn put(&mut self, key: HistogramKey, resp: TextTimeHistogramResponse) {
        self.cached.retain(|(k, _)| k != &key);
        self.cached.push((key, resp));
        while self.cached.len() > HISTOGRAM_CACHE_ENTRIES {
            self.cached.remove(0);
        }
    }
}

struct CachedDecodedJson {
    encoding: String,
    file_size: u64,
    utf8_bytes: Arc<Vec<u8>>,
}

struct CachedJsonInspect {
    revision: u64,
    file_size: u64,
    start: u64,
    end: u64,
    observation: ResourceObservation,
    resume: JsonInspectResume,
}

impl CachedJsonInspect {
    fn matches_source(&self, current: &ResourceObservation) -> bool {
        verify_observation_matches_baseline(&self.observation, current).is_ok()
    }
}

/// Pluggable per-session state for log filtering, histograms, minimap, JSON lazy tree, and excerpts.
pub struct TextInsightsSession {
    active_filter: Mutex<Option<ActiveFilterState>>,
    reverse_refresh: Mutex<()>,
    /// Progressive re-apply job (encoding switch / rotation / huge append) that
    /// has no background thread yet; `filter_status` steps it one chunk at a time.
    pending_filter_job: Mutex<Option<(ProgressiveFilterJob, CancelToken)>>,
    /// Weak self + bridge registered by the factory/invoke path so tail
    /// refreshes (which only receive `&self`) can spawn background filter
    /// jobs on the scheduler instead of relying on status polling.
    self_weak: Mutex<Option<Weak<TextInsightsSession>>>,
    // The viewer owns this extension. Only active work may retain the viewer.
    bridge_ref: Mutex<Option<Weak<dyn TextSessionBridge>>>,
    doc_id: Mutex<Option<u64>>,
    /// Generation with a background filter runner currently active.
    runner_active: Mutex<Option<u64>>,
    filter_generation: AtomicU64,
    // Published before the append callback takes active_filter. EOF commits
    // under that lock either see the revision or precede a suffix rescan.
    content_revision: AtomicU64,
    scheduler: Option<Arc<WorkScheduler>>,
    decoded_json_cache: Mutex<Option<CachedDecodedJson>>,
    json_inspect_cache: Mutex<Vec<CachedJsonInspect>>,
    histogram_cache: Mutex<HistogramCacheState>,
    histogram_done: Condvar,
    /// LOG-21: previous completed filter round (see CachedFilterResult).
    filter_cache: Mutex<Option<CachedFilterResult>>,
}

impl Default for TextInsightsSession {
    fn default() -> Self {
        Self::new(None)
    }
}

impl TextInsightsSession {
    pub fn new(scheduler: Option<Arc<WorkScheduler>>) -> Self {
        Self {
            active_filter: Mutex::new(None),
            reverse_refresh: Mutex::new(()),
            pending_filter_job: Mutex::new(None),
            self_weak: Mutex::new(None),
            bridge_ref: Mutex::new(None),
            doc_id: Mutex::new(None),
            runner_active: Mutex::new(None),
            filter_generation: AtomicU64::new(0),
            content_revision: AtomicU64::new(0),
            scheduler,
            decoded_json_cache: Mutex::new(None),
            json_inspect_cache: Mutex::new(Vec::new()),
            histogram_cache: Mutex::new(HistogramCacheState::default()),
            histogram_done: Condvar::new(),
            filter_cache: Mutex::new(None),
        }
    }

    fn invalidate_content(&self) {
        {
            let mut state = self
                .histogram_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            self.content_revision.fetch_add(1, Ordering::AcqRel);
            *state = HistogramCacheState::default();
            self.histogram_done.notify_all();
        }
        *self
            .decoded_json_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
        self.json_inspect_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        *self.filter_cache.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    fn content_key(&self, bridge: &dyn TextSessionBridge) -> FilterContentKey {
        let info = bridge.info();
        FilterContentKey {
            revision: self.content_revision.load(Ordering::Acquire),
            file_size: info.file_size,
            total_lines: info.total_lines,
            encoding: info.encoding,
            indexing_complete: info.indexing_complete,
        }
    }

    /// LOG-21: before a filter switch, (a) serve an identical re-apply
    /// from the active result, (b) restore the cached previous round
    /// on an exact query+content match (swapping the outgoing round
    /// into the cache), or (c) snapshot the outgoing completed round
    /// into the cache and let the caller scan. Returns a summary when
    /// no scan is needed.
    fn prepare_filter_switch(
        &self,
        bridge: &dyn TextSessionBridge,
        query: &TextFilterQuery,
        cancel: &CancelToken,
    ) -> Option<TextFilterSummary> {
        if query.is_empty() {
            // Clearing still snapshots the outgoing round so a later
            // "return to filter" can restore it without rescanning.
            self.snapshot_outgoing_filter(bridge);
            return None;
        }
        let key = self.content_key(bridge);
        {
            let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(state) = guard.as_ref() {
                if &state.query == query && state.reusable_for(&key) {
                    drop(guard);
                    return Some(self.filter_status(bridge));
                }
            }
        }
        let cached = {
            let mut cache = self.filter_cache.lock().unwrap_or_else(|p| p.into_inner());
            match cache.as_ref() {
                Some(entry) if &entry.query == query && entry.key == key => cache.take(),
                _ => None,
            }
        };
        let Some(cached) = cached else {
            self.snapshot_outgoing_filter(bridge);
            return None;
        };
        // Swap: outgoing completed round becomes the cached round.
        self.snapshot_outgoing_filter(bridge);
        *self
            .pending_filter_job
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
        let mut compiled = CompiledFilter::compile(query).ok()?;
        if let (Some([_, end]), Some(duration)) = (cached.resolved_recent_range, query.recent_ms) {
            // Only non-partial completed filters enter the cache. A clock-only
            // relative window is always partial and must resolve again.
            debug_assert!(!cached.partial);
            compiled.limit_recent(end, duration, true);
        }
        let gen = self.filter_generation.fetch_add(1, Ordering::AcqRel) + 1;
        let summary = TextFilterSummary {
            resolved_recent_range: cached.resolved_recent_range,
            active: true,
            matched_lines: cached.matched_lines.len() as u64,
            trace_elapsed_ms: cached.trace_times.elapsed(),
            scanned_lines: cached.scanned_lines,
            level_counts: cached.level_counts.clone(),
            truncated: cached.truncated,
            attached_stack_lines: cached.attached_stack_lines,
            scanning: false,
            partial: cached.partial,
        };
        let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(prev) = guard.as_ref() {
            prev.cancel.cancel();
        }
        *guard = Some(ActiveFilterState {
            generation: gen,
            query: cached.query,
            content_key: cached.key,
            compiled,
            matched_lines: cached.matched_lines,
            matched_offsets: cached.matched_offsets,
            trace_times: cached.trace_times,
            scanned_lines: cached.scanned_lines,
            level_counts: cached.level_counts,
            truncated: cached.truncated,
            partial: cached.partial,
            attached_stack_lines: cached.attached_stack_lines,
            pre_last_stack_state: cached.pre_last_stack_state,
            last_line_attached_stack: cached.last_line_attached_stack,
            last_counted_level: cached.last_counted_level,
            preview: None,
            scanning: false,
            cancel: cancel.clone(),
            reverse_tail: None,
        });
        Some(summary)
    }

    fn snapshot_outgoing_filter(&self, bridge: &dyn TextSessionBridge) {
        let key = self.content_key(bridge);
        let snapshot = {
            let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            guard
                .as_ref()
                .filter(|state| state.reusable_for(&key))
                .map(|state| CachedFilterResult {
                    key,
                    query: state.query.clone(),
                    resolved_recent_range: state.compiled.resolved_recent_range(),
                    matched_lines: state.matched_lines.clone(),
                    matched_offsets: state.matched_offsets.clone(),
                    trace_times: state.trace_times,
                    scanned_lines: state.scanned_lines,
                    level_counts: state.level_counts.clone(),
                    truncated: state.truncated,
                    partial: state.partial,
                    attached_stack_lines: state.attached_stack_lines,
                    pre_last_stack_state: state.pre_last_stack_state,
                    last_line_attached_stack: state.last_line_attached_stack,
                    last_counted_level: state.last_counted_level,
                })
        };
        if let Some(snapshot) = snapshot {
            *self.filter_cache.lock().unwrap_or_else(|p| p.into_inner()) = Some(snapshot);
        }
    }

    fn load_decoded_large_json(
        &self,
        bridge: &dyn TextSessionBridge,
        encoding: &str,
        file_size: u64,
    ) -> Result<Option<Arc<Vec<u8>>>, AppError> {
        if file_size > MAX_NON_UTF8_JSON_DECODE_BYTES {
            return Ok(None);
        }
        {
            let guard = self
                .decoded_json_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if let Some(cached) = guard.as_ref() {
                if cached.encoding == encoding && cached.file_size == file_size {
                    return Ok(Some(Arc::clone(&cached.utf8_bytes)));
                }
            }
        }
        let handle = bridge.handle();
        let reader = handle.open_reader()?;
        let cap = usize::try_from(file_size).unwrap_or(0);
        let mut raw = Vec::with_capacity(cap);
        reader
            .take(MAX_NON_UTF8_JSON_DECODE_BYTES + 1)
            .read_to_end(&mut raw)
            .map_err(|e| AppError::internal(format!("read non-utf8 json: {e}")))?;
        if (raw.len() as u64) > MAX_NON_UTF8_JSON_DECODE_BYTES {
            return Ok(None);
        }
        let utf8 = Arc::new(decode_bytes(&raw, encoding, true).into_bytes());
        *self
            .decoded_json_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(CachedDecodedJson {
            encoding: encoding.to_string(),
            file_size,
            utf8_bytes: Arc::clone(&utf8),
        });
        Ok(Some(utf8))
    }

    pub fn apply_filter(
        &self,
        bridge: &dyn TextSessionBridge,
        query: TextFilterQuery,
        cancel: &CancelToken,
    ) -> Result<TextFilterSummary, AppError> {
        if query.reverse() {
            let (summary, job) = self.start_filter_progressive(bridge, query, cancel)?;
            if let Some(job) = job {
                self.run_progressive_filter_job(bridge, job, cancel)?;
                return Ok(self.filter_status(bridge));
            }
            return Ok(summary);
        }
        if let Some(summary) = self.prepare_filter_switch(bridge, &query, cancel) {
            return Ok(summary);
        }
        let content_key = self.content_key(bridge);
        let gen = self.filter_generation.fetch_add(1, Ordering::AcqRel) + 1;
        {
            let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(prev) = guard.as_ref() {
                prev.cancel.cancel();
            }
            if query.is_empty() {
                *guard = None;
                drop(guard);
                let info = bridge.info();
                return Ok(TextFilterSummary {
                    resolved_recent_range: None,
                    active: false,
                    matched_lines: info.total_lines,
                    trace_elapsed_ms: None,
                    scanned_lines: info.total_lines,
                    level_counts: LogLevelCounts::default(),
                    truncated: false,
                    attached_stack_lines: 0,
                    scanning: false,
                    partial: false,
                });
            }
        }

        let compiled = CompiledFilter::compile(&query)?;
        let mut small_out: Option<FilterScanOutput> = None;
        let is_small = bridge.with_small_bytes(&mut |bytes, enc, _| {
            small_out = Some(scan_filter_small(bytes, enc, &compiled, cancel));
        });
        let scan_out = if is_small {
            small_out.expect("small filter scan")
        } else {
            let info = bridge.info();
            scan_filter_large_with_state(
                bridge.handle().as_ref(),
                &info.encoding,
                &compiled,
                0,
                0,
                StackFollowState::default(),
                cancel,
            )?
        };

        if cancel.is_cancelled() || self.filter_generation.load(Ordering::Acquire) != gen {
            let info = bridge.info();
            return Ok(TextFilterSummary {
                resolved_recent_range: None,
                active: false,
                matched_lines: info.total_lines,
                trace_elapsed_ms: None,
                scanned_lines: scan_out.scanned_lines,
                level_counts: scan_out.level_counts,
                truncated: scan_out.truncated,
                attached_stack_lines: 0,
                scanning: false,
                partial: scan_out.partial,
            });
        }

        let summary = TextFilterSummary {
            resolved_recent_range: compiled.resolved_recent_range(),
            active: true,
            matched_lines: scan_out.matched_lines.len() as u64,
            trace_elapsed_ms: scan_out.trace_times.elapsed(),
            scanned_lines: scan_out.scanned_lines,
            level_counts: scan_out.level_counts.clone(),
            truncated: scan_out.truncated,
            attached_stack_lines: scan_out.attached_stack_lines,
            scanning: false,
            partial: scan_out.partial,
        };

        let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
        *guard = Some(ActiveFilterState {
            generation: gen,
            query,
            content_key,
            compiled,
            matched_lines: scan_out.matched_lines,
            matched_offsets: scan_out.matched_offsets,
            trace_times: scan_out.trace_times,
            scanned_lines: scan_out.scanned_lines,
            level_counts: scan_out.level_counts,
            truncated: scan_out.truncated,
            partial: scan_out.partial,
            attached_stack_lines: scan_out.attached_stack_lines,
            pre_last_stack_state: scan_out.pre_last_stack_state,
            last_line_attached_stack: scan_out.last_line_attached_stack,
            last_counted_level: scan_out.last_counted_level,
            preview: None,
            scanning: false,
            cancel: cancel.clone(),
            reverse_tail: None,
        });

        Ok(summary)
    }

    pub fn start_filter_progressive(
        &self,
        bridge: &dyn TextSessionBridge,
        query: TextFilterQuery,
        cancel: &CancelToken,
    ) -> Result<(TextFilterSummary, Option<ProgressiveFilterJob>), AppError> {
        if let Some(summary) = self.prepare_filter_switch(bridge, &query, cancel) {
            return Ok((summary, None));
        }
        let content_key = self.content_key(bridge);
        // LOG-21: reverse windows keep the caller's include_stack_traces
        // instead of silently dropping attached stacks.
        let mut reverse = query.reverse().then(|| ReverseWindow {
            handle: None,
            end: None,
            floor: 0,
            line_limit: query.recent_lines,
            duration: query.recent_ms,
            remaining_matches: query.last_matches.or(query.last_only.then_some(1)),
            explicit_time_window: query.window_start_ts_ms.is_some()
                || query.window_end_ts_ms.is_some(),
            saw_timestamp: false,
            source: None,
        });
        let gen = self.filter_generation.fetch_add(1, Ordering::AcqRel) + 1;
        {
            let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(prev) = guard.as_ref() {
                prev.cancel.cancel();
            }
            if query.is_empty() {
                *guard = None;
                drop(guard);
                let info = bridge.info();
                return Ok((
                    TextFilterSummary {
                        resolved_recent_range: None,
                        active: false,
                        matched_lines: info.total_lines,
                        trace_elapsed_ms: None,
                        scanned_lines: info.total_lines,
                        level_counts: LogLevelCounts::default(),
                        truncated: false,
                        attached_stack_lines: 0,
                        scanning: false,
                        partial: false,
                    },
                    None,
                ));
            }
        }

        let mut compiled = CompiledFilter::compile(&query)?;
        let revision = self.content_revision.load(Ordering::Acquire);
        let mut small_out: Option<FilterScanOutput> = None;
        let is_small = reverse.is_none()
            && bridge.with_small_bytes(&mut |bytes, enc, _| {
                small_out = Some(scan_filter_small(bytes, enc, &compiled, cancel));
            });
        if is_small {
            let scan_out = small_out.expect("small filter scan");
            if cancel.is_cancelled() || self.filter_generation.load(Ordering::Acquire) != gen {
                let info = bridge.info();
                return Ok((
                    TextFilterSummary {
                        resolved_recent_range: None,
                        active: false,
                        matched_lines: info.total_lines,
                        trace_elapsed_ms: None,
                        scanned_lines: scan_out.scanned_lines,
                        level_counts: scan_out.level_counts,
                        truncated: scan_out.truncated,
                        attached_stack_lines: 0,
                        scanning: false,
                        partial: scan_out.partial,
                    },
                    None,
                ));
            }
            let summary = TextFilterSummary {
                resolved_recent_range: None,
                active: true,
                matched_lines: scan_out.matched_lines.len() as u64,
                trace_elapsed_ms: scan_out.trace_times.elapsed(),
                scanned_lines: scan_out.scanned_lines,
                level_counts: scan_out.level_counts.clone(),
                truncated: scan_out.truncated,
                attached_stack_lines: scan_out.attached_stack_lines,
                scanning: false,
                partial: scan_out.partial,
            };
            let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            if self.filter_generation.load(Ordering::Acquire) != gen || cancel.is_cancelled() {
                return Ok((summary, None));
            }
            *guard = Some(ActiveFilterState {
                generation: gen,
                query,
                content_key,
                compiled,
                matched_lines: scan_out.matched_lines,
                matched_offsets: scan_out.matched_offsets,
                trace_times: scan_out.trace_times,
                scanned_lines: scan_out.scanned_lines,
                level_counts: scan_out.level_counts,
                truncated: scan_out.truncated,
                partial: scan_out.partial,
                attached_stack_lines: scan_out.attached_stack_lines,
                pre_last_stack_state: scan_out.pre_last_stack_state,
                last_line_attached_stack: scan_out.last_line_attached_stack,
                last_counted_level: scan_out.last_counted_level,
                preview: None,
                scanning: false,
                cancel: cancel.clone(),
                reverse_tail: None,
            });
            return Ok((summary, None));
        }

        let encoding = bridge.info().encoding;
        let budget = FilterScanBudget {
            max_matches: Some(FIRST_STAGE_TARGET_MATCHES),
            max_bytes: Some(FIRST_STAGE_MAX_BYTES),
            stop_mid_line: true,
        };

        let scan_out = if let Some(window) = &mut reverse {
            window.scan(bridge, &mut compiled, cancel)?
        } else {
            scan_filter_large_chunked(
                bridge.handle().as_ref(),
                &encoding,
                &compiled,
                FilterScanRequest {
                    start_byte: 0,
                    start_line_number: 0,
                    initial_stack_state: StackFollowState::default(),
                    initial_pending: None,
                    budget,
                },
                cancel,
            )?
        };

        if cancel.is_cancelled() || self.filter_generation.load(Ordering::Acquire) != gen {
            let info = bridge.info();
            return Ok((
                TextFilterSummary {
                    resolved_recent_range: None,
                    active: false,
                    matched_lines: info.total_lines,
                    trace_elapsed_ms: None,
                    scanned_lines: scan_out.scanned_lines,
                    level_counts: scan_out.level_counts,
                    truncated: scan_out.truncated,
                    attached_stack_lines: 0,
                    scanning: false,
                    partial: scan_out.partial,
                },
                None,
            ));
        }

        let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
        // An append can also land before the first bounded chunk is published.
        // Retry from its original boundary, including a possibly split last line.
        let scan_out = if reverse.is_none()
            && scan_out.reached_eof
            && revision != self.content_revision.load(Ordering::Acquire)
        {
            FilterScanOutput::default()
        } else {
            scan_out
        };
        let scanning = !scan_out.reached_eof && !scan_out.truncated;
        let summary = TextFilterSummary {
            resolved_recent_range: compiled.resolved_recent_range(),
            active: true,
            matched_lines: scan_out.matched_lines.len() as u64,
            trace_elapsed_ms: scan_out.trace_times.elapsed(),
            scanned_lines: scan_out.scanned_lines,
            level_counts: scan_out.level_counts.clone(),
            truncated: scan_out.truncated,
            attached_stack_lines: scan_out.attached_stack_lines,
            scanning,
            partial: scan_out.partial,
        };

        let reverse_tail = reverse
            .as_ref()
            .and_then(|window| ReverseTail::from_scan(window, &scan_out));
        let job = if scanning {
            Some(ProgressiveFilterJob {
                reverse,
                generation: gen,
                compiled: compiled.clone(),
                encoding,
                next_byte: scan_out.next_byte_offset,
                next_line: scan_out.next_line_number,
                stack_state: scan_out.end_stack_state,
                pending_line: scan_out.pending_line.clone(),
                replace_from_line: None,
            })
        } else {
            None
        };

        if self.filter_generation.load(Ordering::Acquire) != gen || cancel.is_cancelled() {
            return Ok((summary, None));
        }
        *guard = Some(ActiveFilterState {
            generation: gen,
            query,
            content_key,
            compiled,
            matched_lines: scan_out.matched_lines,
            matched_offsets: scan_out.matched_offsets,
            trace_times: scan_out.trace_times,
            scanned_lines: scan_out.scanned_lines,
            level_counts: scan_out.level_counts,
            truncated: scan_out.truncated,
            partial: scan_out.partial,
            attached_stack_lines: scan_out.attached_stack_lines,
            pre_last_stack_state: scan_out.pre_last_stack_state,
            last_line_attached_stack: scan_out.last_line_attached_stack,
            last_counted_level: scan_out.last_counted_level,
            preview: None,
            scanning,
            cancel: cancel.clone(),
            reverse_tail,
        });

        Ok((summary, job))
    }

    fn active_matched_len(&self, generation: u64) -> usize {
        let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
        guard
            .as_ref()
            .filter(|s| s.generation == generation)
            .map_or(0, |s| s.matched_lines.len())
    }

    /// Runs one bounded chunk of a progressive filter job; returns the job
    /// back when more chunks remain.
    pub fn step_progressive_filter_job(
        &self,
        bridge: &dyn TextSessionBridge,
        mut job: ProgressiveFilterJob,
        cancel: &CancelToken,
    ) -> Result<Option<ProgressiveFilterJob>, AppError> {
        {
            if cancel.is_cancelled()
                || self.filter_generation.load(Ordering::Acquire) != job.generation
            {
                self.finish_filter_scanning(job.generation);
                return Ok(None);
            }

            let revision = self.content_revision.load(Ordering::Acquire);
            let first_reverse_chunk = job.reverse.as_ref().is_some_and(|w| w.source.is_none());
            let result = if let Some(window) = &mut job.reverse {
                window.scan(bridge, &mut job.compiled, cancel)
            } else {
                scan_filter_large_chunked(
                    bridge.handle().as_ref(),
                    &job.encoding,
                    &job.compiled,
                    FilterScanRequest {
                        start_byte: job.next_byte,
                        start_line_number: job.next_line,
                        initial_stack_state: job.stack_state,
                        initial_pending: job.pending_line.clone(),
                        budget: FilterScanBudget {
                            // Remaining global quota + 1 overflow probe, so
                            // a chunk stops at the cap instead of collecting
                            // matches the merge would discard (LOG-13).
                            max_matches: Some(
                                MAX_FILTER_MATCHES
                                    .saturating_sub(self.active_matched_len(job.generation))
                                    .saturating_add(1),
                            ),
                            max_bytes: Some(BG_STAGE_BATCH_BYTES),
                            stop_mid_line: true,
                        },
                    },
                    cancel,
                )
            };
            let out = match result {
                Ok(out) => out,
                Err(err) => {
                    let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(state) = guard.as_mut() {
                        if state.generation == job.generation {
                            state.scanning = false;
                            state.partial = true;
                        }
                    }
                    return Err(err);
                }
            };

            if cancel.is_cancelled()
                || self.filter_generation.load(Ordering::Acquire) != job.generation
            {
                self.finish_filter_scanning(job.generation);
                return Ok(None);
            }

            let mut done = false;
            let mut reconcile_reverse = false;
            {
                let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
                let Some(state) = guard.as_mut() else {
                    return Ok(None);
                };
                if state.generation != job.generation {
                    return Ok(None);
                }
                if job.reverse.is_none()
                    && out.reached_eof
                    && revision != self.content_revision.load(Ordering::Acquire)
                {
                    // The old EOF may be mid-line. Replay only this bounded
                    // chunk, preserving the pending decoder and stack state.
                    return Ok(Some(job));
                }

                if let Some(start_line) = job.replace_from_line.take() {
                    // Replace the old last line's contribution; the segment
                    // being merged rescans it (it may have been incomplete).
                    let mut removed_attached = false;
                    while state.matched_lines.last().copied() >= Some(start_line) {
                        let popped = state.matched_lines.pop();
                        if state.matched_offsets.len() > state.matched_lines.len() {
                            let _ = state.matched_offsets.pop();
                        }
                        if popped == Some(start_line) && state.last_line_attached_stack {
                            removed_attached = true;
                        }
                    }
                    if removed_attached {
                        state.attached_stack_lines = state.attached_stack_lines.saturating_sub(1);
                    }
                    if let Some(level) = state.last_counted_level {
                        let counts = &mut state.level_counts;
                        let slot = match level {
                            LogLevel::Error => &mut counts.error,
                            LogLevel::Warn => &mut counts.warn,
                            LogLevel::Info => &mut counts.info,
                            LogLevel::Debug => &mut counts.debug,
                            LogLevel::Other => &mut counts.other,
                        };
                        *slot = slot.saturating_sub(1);
                    }
                    state.scanned_lines = state.scanned_lines.saturating_sub(1);
                }
                if let Some(window) = &job.reverse {
                    if first_reverse_chunk {
                        state.reverse_tail = ReverseTail::from_scan(window, &out);
                    } else if let Some(tail) = &mut state.reverse_tail {
                        if window.remaining_matches.is_some() {
                            tail.levels.extend_from_slice(&out.matched_levels);
                            tail.attached.extend_from_slice(&out.matched_is_attached);
                        }
                    }
                }
                let track_offsets = state.matched_offsets.len() == state.matched_lines.len()
                    && out.matched_offsets.len() == out.matched_lines.len();
                for (i, ln) in out.matched_lines.into_iter().enumerate() {
                    if state.matched_lines.len() < MAX_FILTER_MATCHES {
                        state.matched_lines.push(ln);
                        if track_offsets {
                            state.matched_offsets.push(out.matched_offsets[i]);
                        }
                        if out.matched_is_attached.get(i).copied().unwrap_or(false) {
                            state.attached_stack_lines += 1;
                        }
                    } else {
                        state.truncated = true;
                        break;
                    }
                }
                // Retire the preview by overlap, not wholesale: drop only
                // the part the forward scan has now covered, keeping the
                // still-uncovered suffix visible so matches never hole or
                // duplicate during catch-up.
                if let Some(preview) = state.preview.as_mut() {
                    let covered = out.next_line_number;
                    if covered >= preview.next_line_number {
                        // Forward scan now covers the whole preview range;
                        // its matches are in the main result set.
                        state.preview = None;
                    } else {
                        if covered
                            > preview
                                .next_line_number
                                .saturating_sub(preview.scanned_lines)
                        {
                            let keep_from = preview
                                .matched_lines
                                .partition_point(|&line| line < covered);
                            preview.matched_lines.drain(..keep_from);
                            if preview.matched_offsets.len() >= keep_from {
                                preview.matched_offsets.drain(..keep_from);
                            }
                            if preview.matched_is_attached.len() >= keep_from {
                                preview.matched_is_attached.drain(..keep_from);
                            }
                            if preview.matched_levels.len() >= keep_from {
                                for level in preview.matched_levels.drain(..keep_from).flatten() {
                                    preview.level_counts.unrecord(level);
                                }
                            }
                            preview.attached_stack_lines =
                                preview.matched_is_attached.iter().filter(|&&a| a).count() as u64;
                            preview.scanned_lines =
                                preview.next_line_number.saturating_sub(covered);
                        }
                        // Cap by trimming the preview suffix, never by
                        // dropping it wholesale: visible matches must not
                        // hole or regress while catching up (LOG-13). The
                        // trimmed matches are real matches past the cap, so
                        // truncated is honest.
                        let allowed = MAX_FILTER_MATCHES.saturating_sub(state.matched_lines.len());
                        if preview.matched_lines.len() > allowed {
                            preview.matched_lines.truncate(allowed);
                            preview.matched_offsets.truncate(allowed);
                            preview.matched_is_attached.truncate(allowed);
                            preview.matched_levels.truncate(allowed);
                            preview.attached_stack_lines =
                                preview.matched_is_attached.iter().filter(|&&a| a).count() as u64;
                            preview.level_counts = LogLevelCounts::default();
                            for level in preview.matched_levels.iter().flatten() {
                                preview.level_counts.record(*level);
                            }
                            state.truncated = true;
                        }
                        if preview.matched_lines.is_empty() && state.truncated {
                            state.preview = None;
                        }
                    }
                }
                if state.compiled.resolved_recent_range().is_none()
                    && job.compiled.resolved_recent_range().is_some()
                {
                    state.compiled = job.compiled.clone();
                }
                state.trace_times.merge(out.trace_times);
                state.scanned_lines += out.scanned_lines;
                state.level_counts.error += out.level_counts.error;
                state.level_counts.warn += out.level_counts.warn;
                state.level_counts.info += out.level_counts.info;
                state.level_counts.debug += out.level_counts.debug;
                state.level_counts.other += out.level_counts.other;
                state.truncated = state.truncated || out.truncated;
                state.partial = state.partial || out.partial;
                state.pre_last_stack_state = out.pre_last_stack_state;
                state.last_line_attached_stack = out.last_line_attached_stack;
                state.last_counted_level = out.last_counted_level;

                if out.reached_eof || state.truncated {
                    state.scanning = false;
                    // LOG-21: the completed scan covers current content
                    // even if appends landed while it ran.
                    if let Some(window) = &job.reverse {
                        let current = self.content_key(bridge);
                        reconcile_reverse = window.source.is_some_and(|(lines, bytes)| {
                            lines != current.total_lines || bytes != current.file_size
                        });
                        if !reconcile_reverse {
                            state.content_key = current;
                        }
                    } else {
                        state.content_key = self.content_key(bridge);
                    }
                    done = true;
                }
            }

            if done {
                if reconcile_reverse {
                    self.refresh_reverse_after_append(bridge, job.generation)?;
                }
                return Ok(None);
            }

            job.pending_line = out.pending_line.clone();
            job.next_byte = out.next_byte_offset;
            job.next_line = out.next_line_number;
            job.stack_state = out.end_stack_state;
            Ok(Some(job))
        }
    }

    fn finish_filter_scanning(&self, generation: u64) {
        let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(state) = guard.as_mut() {
            if state.generation == generation {
                state.scanning = false;
                state.partial = true;
            }
        }
    }

    pub fn run_progressive_filter_job(
        &self,
        bridge: &dyn TextSessionBridge,
        mut job: ProgressiveFilterJob,
        cancel: &CancelToken,
    ) -> Result<(), AppError> {
        while let Some(next) = self.step_progressive_filter_job(bridge, job, cancel)? {
            job = next;
        }
        Ok(())
    }

    /// Run a progressive job in the background on the scheduler (or a
    /// thread when no scheduler is configured). Falls back to the pending
    /// slot, stepped by status/viewport calls, only when no Arc self/bridge
    /// has been registered (direct unit-test paths). Returns false when the
    /// scheduler rejected the work and scanning was marked partial.
    fn spawn_filter_job(&self, job: ProgressiveFilterJob, cancel: CancelToken) -> bool {
        let generation = job.generation;
        let ext = self
            .self_weak
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
            .and_then(Weak::upgrade);
        let bridge = self
            .bridge_ref
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        let (Some(ext), Some(bridge)) = (ext, bridge) else {
            *self
                .pending_filter_job
                .lock()
                .unwrap_or_else(|p| p.into_inner()) = Some((job, cancel));
            return true;
        };
        *self.runner_active.lock().unwrap_or_else(|p| p.into_inner()) = Some(generation);
        let finish = {
            let ext = Arc::clone(&ext);
            move || {
                let mut active = ext.runner_active.lock().unwrap_or_else(|p| p.into_inner());
                if *active == Some(generation) {
                    *active = None;
                }
            }
        };
        if let Some(sched) = &self.scheduler {
            let doc_id = *self.doc_id.lock().unwrap_or_else(|p| p.into_inner());
            let cancel_for_sched = cancel.clone();
            let submitted = sched.submit_for_doc(
                doc_id,
                WorkPriority::Viewport,
                Some(cancel_for_sched),
                move || {
                    if let Some(bridge) = bridge.upgrade() {
                        let _ = ext.run_progressive_filter_job(bridge.as_ref(), job, &cancel);
                    }
                    finish();
                },
            );
            if submitted.is_err() {
                let mut active = self.runner_active.lock().unwrap_or_else(|p| p.into_inner());
                if *active == Some(generation) {
                    *active = None;
                }
                drop(active);
                self.finish_filter_scanning(generation);
                return false;
            }
        } else {
            std::thread::spawn(move || {
                if let Some(bridge) = bridge.upgrade() {
                    let _ = ext.run_progressive_filter_job(bridge.as_ref(), job, &cancel);
                }
                finish();
            });
        }
        true
    }

    /// Continuous appends during a scan only extend the target EOF: the
    /// running/pending job already scans to the actual EOF, so just make
    /// sure a runner is active instead of restarting the generation.
    fn ensure_filter_runner(&self, generation: u64) {
        if *self.runner_active.lock().unwrap_or_else(|p| p.into_inner()) == Some(generation) {
            return;
        }
        let pending = self
            .pending_filter_job
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        match pending {
            Some((job, cancel)) if job.generation == generation => {
                self.spawn_filter_job(job, cancel);
            }
            other => {
                *self
                    .pending_filter_job
                    .lock()
                    .unwrap_or_else(|p| p.into_inner()) = other;
            }
        }
    }

    pub fn filter_status(&self, bridge: &dyn TextSessionBridge) -> TextFilterSummary {
        self.step_pending_filter_job(bridge);
        let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(state) = guard.as_ref() {
            let mut counts = state.level_counts.clone();
            let mut scanned = state.scanned_lines;
            let mut attached = state.attached_stack_lines;
            let mut trace = state.trace_times;
            let mut truncated = state.truncated;
            // A reverse generation may have finished scanning its old
            // snapshot while an append reconciliation is pending. Never
            // describe that old population as a complete current result.
            let mut partial = state.partial
                || (state.query.reverse()
                    && !state.scanning
                    && state.content_key != self.content_key(bridge));
            if let Some(p) = &state.preview {
                counts.error += p.level_counts.error;
                counts.warn += p.level_counts.warn;
                counts.info += p.level_counts.info;
                counts.debug += p.level_counts.debug;
                counts.other += p.level_counts.other;
                scanned += p.scanned_lines;
                attached += p.attached_stack_lines;
                trace.merge(p.trace_times);
                truncated = truncated || p.truncated;
                partial = partial || p.partial;
            }
            return TextFilterSummary {
                resolved_recent_range: state.compiled.resolved_recent_range(),
                active: true,
                matched_lines: state.visible_total() as u64,
                trace_elapsed_ms: trace.elapsed(),
                scanned_lines: scanned,
                level_counts: counts,
                truncated,
                attached_stack_lines: attached,
                scanning: state.scanning,
                partial,
            };
        }
        drop(guard);
        let info = bridge.info();
        TextFilterSummary {
            resolved_recent_range: None,
            active: false,
            matched_lines: info.total_lines,
            trace_elapsed_ms: None,
            scanned_lines: info.total_lines,
            level_counts: LogLevelCounts::default(),
            truncated: false,
            attached_stack_lines: 0,
            scanning: false,
            partial: false,
        }
    }

    // Never carry old matches across an unverified prefix. Use the *new* sparse
    // index to address a bounded suffix, then retire it as the forward scan arrives.
    fn preview_tail(
        bridge: &dyn TextSessionBridge,
        job: &ProgressiveFilterJob,
        cancel: &CancelToken,
    ) -> Result<Option<FilterScanOutput>, AppError> {
        let info = bridge.info();
        if job.reverse.is_some() || !info.indexing_complete || job.next_line >= info.total_lines {
            return Ok(None);
        }
        let mut count = (info.total_lines - job.next_line).min(4096);
        while count > 0 && !cancel.is_cancelled() {
            let start = info.total_lines - count;
            let byte = bridge.line_start_offset(start)?;
            if info.file_size.saturating_sub(byte) <= BG_STAGE_BATCH_BYTES {
                let out = scan_filter_large_with_state(
                    bridge.handle().as_ref(),
                    &job.encoding,
                    &job.compiled,
                    byte,
                    start,
                    StackFollowState::default(),
                    cancel,
                )?;
                return Ok(
                    (out.reached_eof && out.next_line_number == info.total_lines).then_some(out),
                );
            }
            count /= 2;
        }
        Ok(None)
    }

    /// Advances a pending progressive re-apply by one bounded chunk.
    fn step_pending_filter_job(&self, bridge: &dyn TextSessionBridge) {
        let pending = self
            .pending_filter_job
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .take();
        if let Some((job, cancel)) = pending {
            if let Ok(Some(job)) = self.step_progressive_filter_job(bridge, job, &cancel) {
                let needs_preview = self
                    .active_filter
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .as_ref()
                    .is_some_and(|s| s.generation == job.generation && s.preview.is_none());
                if needs_preview {
                    if let Ok(Some(preview)) = Self::preview_tail(bridge, &job, &cancel) {
                        let mut guard =
                            self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
                        if let Some(state) = guard.as_mut().filter(|s| {
                            s.generation == job.generation
                                && s.matched_lines.len() + preview.matched_lines.len()
                                    <= MAX_FILTER_MATCHES
                        }) {
                            state.preview = Some(Box::new(preview));
                        }
                    }
                }
                let mut pending = self
                    .pending_filter_job
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                if self.filter_generation.load(Ordering::Acquire) == job.generation {
                    *pending = Some((job, cancel));
                }
            }
        }
    }

    pub fn read_filtered_viewport(
        &self,
        bridge: &dyn TextSessionBridge,
        start_index: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<TextFilteredViewportResponse, AppError> {
        let clamped_count = line_count.clamp(1, MAX_VIEWPORT_LINES);
        let max_cols = omniview_viewer_text::index::viewport_max_cols(clamped_count, max_cols);
        self.step_pending_filter_job(bridge);
        let (slice_nums, slice_pairs, total_matched, scanning, partial) = {
            let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            let Some(state) = guard.as_ref() else {
                drop(guard);
                let vp = bridge.read_viewport(start_index, clamped_count, col_start, max_cols)?;
                return Ok(TextFilteredViewportResponse {
                    start_index,
                    total_matched: vp.total_lines,
                    total_lines: vp.total_lines,
                    lines: vp.lines,
                    scanning: !vp.indexing_complete,
                    partial: !vp.indexing_complete,
                });
            };
            let total = state.visible_total();
            let s = (start_index as usize).min(total);
            let e = (s.saturating_add(clamped_count)).min(total);
            let (nums, pairs) = if state.matched_offsets.len() == state.matched_lines.len() {
                (Vec::new(), Some(state.visible_slice(s, e)))
            } else {
                (state.matched_lines[s..e].to_vec(), None)
            };
            (nums, pairs, total as u64, state.scanning, state.partial)
        };

        let lines = if let Some(pairs) = slice_pairs {
            bridge.read_lines_at_offsets(&pairs, col_start, max_cols)?
        } else {
            let max_needed = slice_nums.iter().copied().max();
            let _ = bridge.ensure_total_lines(max_needed)?;
            bridge.read_lines_by_numbers(&slice_nums, col_start, max_cols)?
        };
        let total_lines = bridge.info().total_lines;

        Ok(TextFilteredViewportResponse {
            start_index,
            total_matched,
            total_lines,
            lines,
            scanning,
            partial,
        })
    }

    pub fn inspect_json_children(
        &self,
        bridge: &dyn TextSessionBridge,
        start_byte: u64,
        end_byte: u64,
        offset: u64,
        limit: usize,
        preview_chars: Option<usize>,
    ) -> Result<TextJsonChildrenResponse, AppError> {
        let mut small_res: Option<Result<TextJsonChildrenResponse, AppError>> = None;
        let is_small = bridge.with_small_bytes(&mut |bytes, enc, _| {
            small_res = Some(inspect_json_children_encoded(
                bytes,
                enc,
                start_byte,
                end_byte,
                offset,
                limit,
                preview_chars,
            ));
        });
        if is_small {
            return small_res.expect("small json inspect");
        }
        let info = bridge.info();
        if !is_utf8_encoding(&info.encoding) {
            if let Some(utf8) =
                self.load_decoded_large_json(bridge, &info.encoding, info.file_size)?
            {
                return inspect_json_children_small(
                    &utf8,
                    start_byte,
                    end_byte,
                    offset,
                    limit,
                    preview_chars,
                );
            }
            return Ok(TextJsonChildrenResponse {
                container_kind: JsonLazyKind::Object,
                start_byte: 0,
                end_byte: 0,
                offset: 0,
                children: Vec::new(),
                has_more: false,
                is_jsonl: false,
                error: Some("non_utf8_large_json_unsupported".to_string()),
            });
        }
        // Bind checkpoints to the actual opened file object, not just the
        // session's last polled revision. This closes the same-size rotation
        // window before an external-change callback can invalidate caches.
        let revision = self.content_revision.load(Ordering::Acquire);
        let handle = bridge.handle();
        let cancel = CancelToken::new();
        let (reader, observation) = handle.open_seekable_reader_observed(&cancel)?;
        let cacheable = observation.size_bytes == Some(info.file_size)
            && verify_observation_matches_baseline(&observation, &observation).is_ok();
        let same_container = |entry: &CachedJsonInspect| {
            entry.revision == revision
                && entry.file_size == info.file_size
                && entry.start == start_byte
                && entry.end == end_byte
        };
        let mut resume = if cacheable {
            self.json_inspect_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .iter()
                .find(|entry| same_container(entry) && entry.matches_source(&observation))
                .map(|entry| entry.resume.clone())
                .unwrap_or_default()
        } else {
            JsonInspectResume::default()
        };
        let result = inspect_json_children_large_resumed(
            reader,
            info.file_size,
            start_byte,
            end_byte,
            offset,
            limit,
            preview_chars,
            &mut resume,
        );
        // A mutable file may change during a scan. Never publish a checkpoint
        // derived from it if the after-read observation no longer matches.
        if cacheable && result.as_ref().is_ok_and(|page| page.error.is_none()) {
            // A successful page is also a content-bound result. Fail closed
            // for a newly observed replacement rather than exposing its bytes
            // under a previously verified path/offset.
            let after = handle.observe_status(&cancel)?;
            verify_observation_matches_baseline(&observation, &after)?;
            if revision != self.content_revision.load(Ordering::Acquire) {
                return Err(AppError::resource_status_error("source_changed", true));
            }
            let mut cache = self
                .json_inspect_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            if revision == self.content_revision.load(Ordering::Acquire) {
                // At most eight containers of sparse checkpoints per document.
                cache.retain(|entry| entry.revision == revision && !same_container(entry));
                if cache.len() >= 8 {
                    cache.remove(0);
                }
                cache.push(CachedJsonInspect {
                    revision,
                    file_size: info.file_size,
                    start: start_byte,
                    end: end_byte,
                    observation,
                    resume,
                });
            }
        }
        result
    }

    pub fn read_json_node(
        &self,
        bridge: &dyn TextSessionBridge,
        start_byte: u64,
        end_byte: u64,
        max_bytes: usize,
    ) -> Result<TextJsonNodeSliceResponse, AppError> {
        let mut small_res: Option<TextJsonNodeSliceResponse> = None;
        let is_small = bridge.with_small_bytes(&mut |bytes, enc, _| {
            small_res = Some(read_json_node_encoded(
                bytes, enc, start_byte, end_byte, max_bytes,
            ));
        });
        if is_small {
            return Ok(small_res.expect("small json node"));
        }
        let info = bridge.info();
        if !is_utf8_encoding(&info.encoding) {
            if let Some(utf8) =
                self.load_decoded_large_json(bridge, &info.encoding, info.file_size)?
            {
                return Ok(read_json_node_small(&utf8, start_byte, end_byte, max_bytes));
            }
            return Err(AppError::internal("non_utf8_large_json_unsupported"));
        }
        read_json_node_large(
            bridge.handle().as_ref(),
            info.file_size,
            start_byte,
            end_byte,
            max_bytes,
        )
    }

    pub fn search_json(
        &self,
        bridge: &dyn TextSessionBridge,
        query: &str,
        case_sensitive: bool,
        limit: usize,
        cancel: &CancelToken,
    ) -> Result<TextJsonSearchResponse, AppError> {
        let mut small_res: Option<Result<TextJsonSearchResponse, AppError>> = None;
        let is_small = bridge.with_small_bytes(&mut |bytes, enc, _| {
            small_res = Some(search_json_encoded(
                bytes,
                enc,
                query,
                case_sensitive,
                limit,
                cancel,
            ));
        });
        if is_small {
            return small_res.expect("small json search");
        }
        let info = bridge.info();
        if !is_utf8_encoding(&info.encoding) {
            if let Some(utf8) =
                self.load_decoded_large_json(bridge, &info.encoding, info.file_size)?
            {
                return search_json_small(&utf8, query, case_sensitive, limit, cancel);
            }
            return Ok(TextJsonSearchResponse {
                query: query.to_string(),
                matches: Vec::new(),
                truncated: false,
                cancelled: false,
                error: Some("non_utf8_large_json_unsupported".to_string()),
            });
        }
        search_json_large(
            bridge.handle().as_ref(),
            info.file_size,
            query,
            case_sensitive,
            limit,
            cancel,
        )
    }

    pub fn jump_to_timestamp(
        &self,
        bridge: &dyn TextSessionBridge,
        query: &str,
    ) -> Result<TextTimestampJumpResponse, AppError> {
        let total_lines = bridge.ensure_total_lines(None)?;
        let mut resp = binary_search_timestamp(total_lines, query, |line_no| {
            let slices = bridge.read_lines_by_numbers(&[line_no], 0, 256)?;
            Ok(slices.into_iter().next().map(|s| s.text))
        })?;
        resp.partial = !bridge.info().indexing_complete;
        Ok(resp)
    }

    pub fn compute_minimap(
        &self,
        bridge: &dyn TextSessionBridge,
        bucket_count: usize,
        cancel: &CancelToken,
    ) -> Result<TextMinimapResponse, AppError> {
        // LOG-14: matched lines are applied under the lock after the
        // scan instead of cloning up to 1M line numbers up front.
        let mut small_res: Option<TextMinimapResponse> = None;
        let is_small = bridge.with_small_bytes(&mut |bytes, enc, total_lines| {
            small_res = Some(compute_minimap_small(
                bytes,
                enc,
                total_lines,
                bucket_count,
                None,
                cancel,
            ));
        });
        let (mut resp, total_lines, file_size) = if is_small {
            let resp = small_res.expect("small minimap");
            let total = resp.total_lines;
            (resp, total, bridge.info().file_size)
        } else {
            let info = bridge.info();
            let total_lines = if !info.indexing_complete && info.file_size <= 16 * 1024 * 1024 {
                bridge.ensure_total_lines(None)?
            } else {
                info.total_lines
            };
            let mut resp = compute_minimap_large(
                bridge.handle().as_ref(),
                &info.encoding,
                info.file_size,
                total_lines,
                bucket_count,
                None,
                cancel,
            )?;
            resp.partial = resp.partial || !bridge.info().indexing_complete;
            (resp, total_lines, info.file_size)
        };
        {
            let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(filter) = guard.as_ref() {
                if resp.sampled {
                    // Sampled error buckets use byte coordinates; matches
                    // must too, or uneven line lengths misalign them.
                    let offsets = filter.matched_offsets.iter().copied().chain(
                        filter
                            .preview
                            .iter()
                            .flat_map(|p| p.matched_offsets.iter().copied()),
                    );
                    apply_matched_offsets(&mut resp.buckets, file_size, offsets);
                } else {
                    apply_matched_lines_iter(
                        &mut resp.buckets,
                        total_lines,
                        filter.visible_lines(),
                    );
                }
            }
        }
        Ok(resp)
    }

    pub fn compute_time_histogram_with_options(
        &self,
        bridge: &dyn TextSessionBridge,
        bucket_count: usize,
        start_ts_ms: Option<i64>,
        end_ts_ms: Option<i64>,
        use_active_filter: bool,
        cancel: &CancelToken,
    ) -> Result<TextTimeHistogramResponse, AppError> {
        let revision = self.content_revision.load(Ordering::Acquire);
        let (compiled_filter, filter_generation, scoped): (Option<CompiledFilter>, u64, bool) =
            if use_active_filter {
                let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
                match guard.as_ref() {
                    Some(state) if state.query.reverse() => (None, state.generation, true),
                    Some(state) if state.query.has_non_time_criteria() => {
                        (Some(state.compiled.clone()), state.generation, false)
                    }
                    _ => (None, 0, false),
                }
            } else {
                (None, 0, false)
            };
        let info = bridge.info();
        let key = HistogramKey {
            revision,
            file_size: info.file_size,
            encoding: info.encoding.clone(),
            bucket_count,
            zoom_start_ms: start_ts_ms,
            zoom_end_ms: end_ts_ms,
            filter_generation,
            use_active_filter,
        };
        // LOG-14/19: multi-entry cache + in-flight merge. Identical
        // concurrent requests wait for the leader instead of each
        // full-scanning; partial/cancelled results are never cached.
        let interrupted = || {
            let mut response =
                crate::analysis::empty_histogram(false, scoped || compiled_filter.is_some());
            response.partial = true;
            Ok(response)
        };
        let leader = {
            let mut state = self
                .histogram_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            loop {
                if cancel.is_cancelled()
                    || revision != self.content_revision.load(Ordering::Acquire)
                {
                    return interrupted();
                }
                if let Some(resp) = state.get(&key) {
                    return Ok(resp);
                }
                match &state.inflight {
                    Some(inflight) if *inflight == key => {
                        state = self
                            .histogram_done
                            .wait_timeout(state, std::time::Duration::from_millis(25))
                            .unwrap_or_else(|p| p.into_inner())
                            .0;
                    }
                    Some(_) => {
                        // Different request in flight: compute uncached
                        // rather than queue behind an unrelated scan.
                        break false;
                    }
                    None => {
                        state.inflight = Some(key.clone());
                        break true;
                    }
                }
            }
        };
        let opts = TimeHistogramOptions {
            bucket_count,
            zoom_start_ms: start_ts_ms,
            zoom_end_ms: end_ts_ms,
            filter: compiled_filter.as_ref(),
        };
        let result = (|| -> Result<TextTimeHistogramResponse, AppError> {
            if scoped {
                let (rows, offsets_valid, partial) = {
                    let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
                    let Some(active) = guard.as_ref().filter(|s| s.generation == filter_generation)
                    else {
                        return interrupted();
                    };
                    // Don't populate cache with a moving set of matches.
                    if active.scanning || active.content_key != self.content_key(bridge) {
                        return interrupted();
                    }
                    let offsets_valid = active.matched_offsets.len() == active.matched_lines.len();
                    let rows = if offsets_valid {
                        active.visible_slice(0, active.visible_total())
                    } else {
                        active.visible_lines().map(|line| (line, 0)).collect()
                    };
                    (
                        rows,
                        offsets_valid,
                        active.partial || active.truncated || active.cancel.is_cancelled(),
                    )
                };
                let response = compute_scoped_time_histogram(
                    bridge,
                    rows,
                    offsets_valid,
                    info.total_lines,
                    &opts,
                    cancel,
                    partial,
                )?;
                if self.filter_generation.load(Ordering::Acquire) != filter_generation {
                    return interrupted();
                }
                return Ok(response);
            }
            if compiled_filter.is_some() && info.indexing_complete {
                let current_content_key = self.content_key(bridge);
                let rows = {
                    let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
                    guard
                        .as_ref()
                        .filter(|active| {
                            active.generation == filter_generation
                            && active.reusable_for(&current_content_key)
                            // Brushing intentionally preserves non-time context;
                            // materialized rows with a time constraint cannot.
                            && active.query.start_ts_ms.is_none()
                            && active.query.end_ts_ms.is_none()
                            // Existing non-time histograms do not attach stacks.
                            && active.attached_stack_lines == 0
                            && !active.matched_lines.is_empty()
                            && active.matched_offsets.len() == active.matched_lines.len()
                            // The cost of individual offsets exceeds sequential
                            // reads on dense results. Keep their streaming path.
                            && active.matched_lines.len() as u64 <= info.total_lines / 8
                        })
                        .map(|active| active.visible_slice(0, active.visible_total()))
                };
                if let Some(rows) = rows {
                    let response = compute_scoped_time_histogram(
                        bridge,
                        rows,
                        true,
                        info.total_lines,
                        &opts,
                        cancel,
                        false,
                    )?;
                    if self.filter_generation.load(Ordering::Acquire) != filter_generation {
                        return interrupted();
                    }
                    // A truncated preview may conceal a level field and an
                    // empty timestamped population uses the full-file bounds.
                    if (!response.partial && response.has_timestamps) || cancel.is_cancelled() {
                        return Ok(response);
                    }
                }
            }
            let mut small_res: Option<TextTimeHistogramResponse> = None;
            let is_small = bridge.with_small_bytes(&mut |bytes, enc, total_lines| {
                small_res = Some(compute_time_histogram_small_with_options(
                    bytes,
                    enc,
                    total_lines,
                    &opts,
                    cancel,
                ));
            });
            if is_small {
                return Ok(small_res.expect("small histogram"));
            }
            let mut resp = compute_time_histogram_large_with_options(
                bridge.handle().as_ref(),
                &info.encoding,
                info.file_size,
                info.total_lines,
                &opts,
                cancel,
            )?;
            resp.partial = resp.partial || !info.indexing_complete;
            Ok(resp)
        })();
        let mut state = self
            .histogram_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if revision != self.content_revision.load(Ordering::Acquire) {
            return interrupted();
        }
        if leader && state.inflight.as_ref() == Some(&key) {
            state.inflight = None;
            self.histogram_done.notify_all();
        }
        // LOG-19: non-leader computations (a different histogram was in
        // flight) also populate the cache, so toggling back hits it.
        if let Ok(resp) = &result {
            if !resp.partial && !cancel.is_cancelled() {
                state.put(key, resp.clone());
            }
        }
        result
    }

    pub fn build_excerpt_with_options(
        &self,
        bridge: &dyn TextSessionBridge,
        source: TextExcerptSource,
        bookmark_lines: &[u64],
        sanitize: bool,
        max_lines: usize,
        opts: &TextExcerptOptions,
    ) -> Result<TextExportExcerptResponse, AppError> {
        let cap = max_lines.clamp(1, 50_000);
        let mut sorted_bookmarks = bookmark_lines.to_vec();
        sorted_bookmarks.sort_unstable();
        sorted_bookmarks.dedup();

        let (target_lines, mut truncated) = match source {
            TextExcerptSource::Bookmarks => {
                if sorted_bookmarks.is_empty() {
                    (Vec::new(), false)
                } else if opts.context_radius == 0 {
                    let trunc = sorted_bookmarks.len() > cap;
                    sorted_bookmarks.truncate(cap);
                    (sorted_bookmarks.clone(), trunc)
                } else {
                    let max_bm = *sorted_bookmarks.last().unwrap_or(&0);
                    let r = opts.context_radius as u64;
                    let total = bridge.ensure_total_lines(Some(max_bm.saturating_add(r)))?;
                    if total == 0 {
                        (Vec::new(), false)
                    } else {
                        let max_line = total - 1;
                        let mut intervals: Vec<(u64, u64)> = Vec::new();
                        for &ln in &sorted_bookmarks {
                            let lo = ln.saturating_sub(r).min(max_line);
                            let hi = ln.saturating_add(r).min(max_line);
                            if let Some(last) = intervals.last_mut() {
                                if lo <= last.1.saturating_add(1) {
                                    last.1 = last.1.max(hi);
                                    continue;
                                }
                            }
                            intervals.push((lo, hi));
                        }
                        let mut out = Vec::new();
                        let mut trunc = false;
                        for (lo, hi) in intervals {
                            for ln in lo..=hi {
                                if out.len() >= cap {
                                    trunc = true;
                                    break;
                                }
                                out.push(ln);
                            }
                            if trunc {
                                break;
                            }
                        }
                        (out, trunc)
                    }
                }
            }
            TextExcerptSource::BookmarkSpan => {
                if sorted_bookmarks.is_empty() {
                    (Vec::new(), false)
                } else {
                    let first = sorted_bookmarks[0];
                    let last = *sorted_bookmarks.last().unwrap_or(&first);
                    let total = bridge.ensure_total_lines(Some(last))?;
                    if total == 0 {
                        (Vec::new(), false)
                    } else {
                        let end = last.min(total - 1);
                        let start = first.min(end);
                        let span_len = end - start + 1;
                        let take = (span_len as usize).min(cap) as u64;
                        ((start..start + take).collect(), span_len > cap as u64)
                    }
                }
            }
            TextExcerptSource::Filtered => {
                let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(state) = guard.as_ref() {
                    let trunc = state.visible_total() > cap
                        || state.scanning
                        || state.partial
                        || state.truncated;
                    (state.visible_lines().take(cap).collect(), trunc)
                } else {
                    drop(guard);
                    let total = bridge.ensure_total_lines(None)?;
                    let take = total.min(cap as u64);
                    ((0..take).collect(), total > cap as u64)
                }
            }
        };

        if target_lines.is_empty() {
            return Ok(TextExportExcerptResponse {
                content: String::new(),
                line_count: 0,
                redacted_count: 0,
                truncated,
                partial_lines: 0,
            });
        }

        let max_needed = target_lines.iter().copied().max();
        let _ = bridge.ensure_total_lines(max_needed)?;
        let info = bridge.info();
        if !info.indexing_complete && max_needed.is_some_and(|m| m >= info.total_lines) {
            // Targets beyond the indexed prefix cannot be served yet.
            truncated = true;
        }

        let bookmark_set: std::collections::HashSet<u64> = sorted_bookmarks
            .iter()
            .copied()
            .chain(opts.bookmark_meta.iter().map(|m| m.line_number))
            .collect();
        let width = target_lines
            .last()
            .map(|n| (n + 1).to_string().len())
            .unwrap_or(1);
        let insert_gap_markers = matches!(source, TextExcerptSource::Bookmarks)
            && (opts.context_radius > 0
                || opts.include_line_numbers
                || matches!(opts.format, TextExcerptFormat::Markdown));
        let body_budget = match opts.format {
            TextExcerptFormat::Plain => MAX_EXCERPT_BYTES,
            // Reserve room for the Markdown header/timeline inside the same cap.
            TextExcerptFormat::Markdown => MAX_EXCERPT_BYTES - 64 * 1024,
        };

        // Single-pass chunked build: never materialize all slices at once and
        // never exceed the byte budget (line prefixes/gaps count against it).
        use std::fmt::Write as _;
        let mut body = String::new();
        let mut line_count = 0usize;
        let mut partial_lines = 0usize;
        let mut prev_ln: Option<u64> = None;
        let mut previews: std::collections::HashMap<u64, String> = std::collections::HashMap::new();
        let mut meta_lines: std::collections::HashSet<u64> =
            opts.bookmark_meta.iter().map(|m| m.line_number).collect();
        if meta_lines.is_empty() && matches!(opts.format, TextExcerptFormat::Markdown) {
            meta_lines.extend(sorted_bookmarks.iter().copied());
        }
        let mut budget_exhausted = false;
        for chunk in target_lines.chunks(128) {
            if budget_exhausted {
                break;
            }
            let slices = bridge.read_lines_by_numbers(chunk, 0, 16_384)?;
            if slices.len() < chunk.len() {
                truncated = true;
            }
            for slice in &slices {
                if meta_lines.contains(&slice.line_number) {
                    previews.insert(slice.line_number, slice.text.chars().take(96).collect());
                }
                let mut prefix = String::new();
                if insert_gap_markers {
                    if let Some(prev) = prev_ln {
                        if slice.line_number > prev + 1 {
                            let gap = slice.line_number - prev - 1;
                            let _ = writeln!(prefix, "--- ... omitted {gap} lines ... ---");
                        }
                    }
                }
                if opts.include_line_numbers {
                    let star = if bookmark_set.contains(&slice.line_number) {
                        '★'
                    } else {
                        ' '
                    };
                    let _ = write!(prefix, "L{:>width$} {star} | ", slice.line_number + 1);
                }
                let separator = if body.is_empty() { 0 } else { 1 };
                let needed = separator + prefix.len() + slice.text.len();
                if body.len() + needed > body_budget {
                    // Fill the remaining budget with a char-boundary prefix of
                    // this line, then stop: the cap is hard.
                    truncated = true;
                    partial_lines += 1;
                    let room = body_budget.saturating_sub(body.len() + separator);
                    if room > prefix.len() {
                        if separator == 1 {
                            body.push('\n');
                        }
                        body.push_str(&prefix);
                        let mut take = room - prefix.len();
                        while take > 0 && !slice.text.is_char_boundary(take.min(slice.text.len())) {
                            take -= 1;
                        }
                        body.push_str(&slice.text[..take.min(slice.text.len())]);
                        line_count += 1;
                    }
                    budget_exhausted = true;
                    break;
                }
                if separator == 1 {
                    body.push('\n');
                }
                body.push_str(&prefix);
                body.push_str(&slice.text);
                if slice.truncated {
                    partial_lines += 1;
                }
                line_count += 1;
                prev_ln = Some(slice.line_number);
            }
        }
        if budget_exhausted && line_count < target_lines.len() {
            truncated = true;
        }

        let (sanitized_body, mut redacted_count) = if sanitize {
            sanitize_log_text(&body)
        } else {
            (body, 0)
        };

        let mut final_content = match opts.format {
            TextExcerptFormat::Plain => sanitized_body,
            TextExcerptFormat::Markdown => {
                let title_str = opts
                    .title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("OmniView Log");
                let mut md = String::new();
                md.push_str(&format!("# Log Excerpt: {title_str}\n\n"));
                let trunc_note = if truncated { " (truncated)" } else { "" };
                md.push_str(&format!("- Exported lines: {line_count}{trunc_note}\n"));

                let mut metas: Vec<ExcerptBookmarkMeta> = if !opts.bookmark_meta.is_empty() {
                    opts.bookmark_meta.clone()
                } else {
                    sorted_bookmarks
                        .iter()
                        .map(|&ln| ExcerptBookmarkMeta {
                            line_number: ln,
                            note: None,
                            delta_label: None,
                        })
                        .collect()
                };
                metas.sort_by_key(|m| m.line_number);
                if metas.len() > 500 {
                    metas.truncate(500);
                    truncated = true;
                }

                if !metas.is_empty() {
                    md.push_str("\n## Bookmarks Timeline\n");
                    md.push_str("| Line | Delta | Note | Preview |\n");
                    md.push_str("| :--- | :--- | :--- | :--- |\n");
                    for meta in metas {
                        let delta = meta
                            .delta_label
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("-");
                        let note = meta
                            .note
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .unwrap_or("-");
                        let raw_prev = previews.get(&meta.line_number).cloned().unwrap_or_default();
                        let clean_prev = if sanitize && !raw_prev.is_empty() {
                            let (clean, r_cnt) = sanitize_log_text(&raw_prev);
                            redacted_count += r_cnt;
                            clean
                        } else {
                            raw_prev
                        };
                        let esc = |s: &str| s.replace('\n', " ").replace('|', "\\|");
                        md.push_str(&format!(
                            "| #{} | {} | {} | `{}` |\n",
                            meta.line_number + 1,
                            esc(delta),
                            esc(note),
                            esc(&clean_prev).replace('`', "'")
                        ));
                    }
                }

                md.push_str("\n## Log Excerpt\n```log\n");
                md.push_str(&sanitized_body);
                if !sanitized_body.ends_with('\n') {
                    md.push('\n');
                }
                md.push_str("```\n");
                md
            }
        };
        if final_content.len() > MAX_EXCERPT_BYTES {
            let mut cut = MAX_EXCERPT_BYTES;
            while cut > 0 && !final_content.is_char_boundary(cut) {
                cut -= 1;
            }
            final_content.truncate(cut);
            truncated = true;
        }

        Ok(TextExportExcerptResponse {
            content: final_content,
            line_count,
            redacted_count,
            truncated,
            partial_lines,
        })
    }

    fn reapply_active_filter(&self, bridge: &dyn TextSessionBridge) -> Result<(), AppError> {
        let existing_query = {
            let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            guard.as_ref().map(|f| f.query.clone())
        };
        if let Some(q) = existing_query {
            // Bounded first stage; remaining chunks run in the background
            // instead of a synchronous full rescan on encoding switch or
            // rotation. The verified suffix preview is visible meanwhile.
            let cancel = CancelToken::new();
            let (_summary, job) = self.start_filter_progressive(bridge, q, &cancel)?;
            if let Some(job) = job {
                if let Ok(Some(preview)) = Self::preview_tail(bridge, &job, &cancel) {
                    let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
                    if let Some(state) = guard.as_mut().filter(|s| {
                        s.generation == job.generation
                            && s.matched_lines.len() + preview.matched_lines.len()
                                <= MAX_FILTER_MATCHES
                    }) {
                        state.preview = Some(Box::new(preview));
                    }
                }
                self.spawn_filter_job(job, cancel);
            }
        }
        Ok(())
    }

    /// Replay only the old final row and the newly appended rows. The
    /// reverse job keeps its already-verified older chunks; no full rescan
    /// is needed when the quota or fixed time interval can be maintained.
    fn refresh_reverse_after_append(
        &self,
        bridge: &dyn TextSessionBridge,
        generation: u64,
    ) -> Result<(), AppError> {
        let _refresh = self
            .reverse_refresh
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let current = self.content_key(bridge);
        let snapshot = {
            let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            let Some(state) = guard.as_ref().filter(|s| s.generation == generation) else {
                return Ok(());
            };
            if state.scanning || state.cancel.is_cancelled() || state.content_key == current {
                return Ok(());
            }
            state.reverse_tail.as_ref().and_then(|tail| {
                (!state.partial
                    && !state.truncated
                    && state.query.correlation.is_none()
                    && state.query.recent_lines.is_none()
                    && state.matched_offsets.len() == state.matched_lines.len()
                    && current.indexing_complete
                    && current.encoding == state.content_key.encoding
                    && tail.file_size < current.file_size
                    && tail.total_lines <= current.total_lines)
                    .then(|| {
                        (
                            tail.total_lines,
                            tail.file_size,
                            tail.pre_last_stack_state,
                            state.compiled.clone(),
                            state.query.clone(),
                            state.cancel.clone(),
                        )
                    })
            })
        };
        let Some((old_lines, old_size, pre_last, mut compiled, query, cancel)) = snapshot else {
            return self.reapply_active_filter(bridge);
        };
        let start_line = old_lines - 1;
        let Ok(byte) = bridge.line_start_offset(start_line) else {
            return self.reapply_active_filter(bridge);
        };
        // Typical poll: a tiny delta. Do not put a huge append or giant old
        // final row on the Tail poll's synchronous path.
        if current.file_size.saturating_sub(byte) > FIRST_STAGE_MAX_BYTES || byte >= old_size {
            return self.reapply_active_filter(bridge);
        }
        let fixed_interval = query.window_start_ts_ms.is_some();
        if query.recent_ms.is_some() || fixed_interval {
            compiled.set_collect_timestamps(true);
        }
        let out = scan_filter_large_chunked(
            bridge.handle().as_ref(),
            &current.encoding,
            &compiled,
            FilterScanRequest {
                start_byte: byte,
                start_line_number: start_line,
                initial_stack_state: pre_last,
                initial_pending: None,
                budget: FilterScanBudget {
                    max_matches: None,
                    max_bytes: Some(current.file_size.saturating_sub(byte)),
                    stop_mid_line: false,
                },
            },
            &cancel,
        )?;
        if cancel.is_cancelled() || self.filter_generation.load(Ordering::Acquire) != generation {
            return Ok(());
        }
        // The old time anchor can only be retained when the replayed suffix
        // proves it still ends at that parseable timestamp. A changed or
        // unknown anchor can bring previously excluded rows into scope.
        let anchor_changed = query.recent_ms.is_some()
            && (compiled.recent_clock_only()
                || out.saw_time_only
                || out
                    .timestamp_last
                    .and_then(|(ts, has_date)| has_date.then_some(ts))
                    != compiled.resolved_recent_range().map(|[_, end]| end)
                || out.timestamp_last.is_none());
        if anchor_changed
            || out.partial
            || out.truncated
            || out.next_line_number != current.total_lines
            || out.next_byte_offset != current.file_size
            || self.content_key(bridge) != current
        {
            return self.reapply_active_filter(bridge);
        }
        let quota = query.last_matches.or(query.last_only.then_some(1));
        let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
        let Some(state) = guard
            .as_mut()
            .filter(|s| s.generation == generation && !s.scanning && !s.cancel.is_cancelled())
        else {
            return Ok(());
        };
        let Some(tail) = state.reverse_tail.as_mut() else {
            return Ok(());
        };
        let removed = usize::from(state.matched_lines.first() == Some(&start_line));
        let old_primary = state.matched_lines.len() as u64 - state.attached_stack_lines;
        let primary_after_replay = old_primary
            .saturating_sub(u64::from(removed != 0 && !tail.last_line_attached_stack))
            + out
                .matched_is_attached
                .iter()
                .filter(|&&attached| !attached)
                .count() as u64;
        if quota.is_some_and(|n| {
            primary_after_replay < n && (old_primary >= n || state.scanned_lines < old_lines)
        }) || (quota.is_some()
            && (tail.levels.len() != state.matched_lines.len()
                || tail.attached.len() != state.matched_lines.len()))
            || state.matched_lines.len().saturating_sub(removed) + out.matched_lines.len()
                > MAX_FILTER_MATCHES
        {
            drop(guard);
            return self.reapply_active_filter(bridge);
        }
        if removed != 0 {
            state.matched_lines.remove(0);
            state.matched_offsets.remove(0);
            if tail.last_line_attached_stack {
                state.attached_stack_lines = state.attached_stack_lines.saturating_sub(1);
            }
            if quota.is_some() {
                tail.levels.remove(0);
                tail.attached.remove(0);
            }
        }
        state
            .matched_lines
            .splice(..0, out.matched_lines.iter().rev().copied());
        state
            .matched_offsets
            .splice(..0, out.matched_offsets.iter().rev().copied());
        state.attached_stack_lines += out.attached_stack_lines;
        if let Some(n) = quota {
            tail.levels
                .splice(..0, out.matched_levels.iter().rev().copied());
            tail.attached
                .splice(..0, out.matched_is_attached.iter().rev().copied());
            let mut seen = 0u64;
            let keep = tail
                .attached
                .iter()
                .position(|attached| {
                    if !*attached {
                        seen += 1;
                    }
                    seen == n
                })
                .map_or(tail.attached.len(), |i| i + 1);
            state.matched_lines.truncate(keep);
            state.matched_offsets.truncate(keep);
            tail.levels.truncate(keep);
            tail.attached.truncate(keep);
            state.attached_stack_lines =
                tail.attached.iter().filter(|&&attached| attached).count() as u64;
            state.level_counts = LogLevelCounts::default();
            for level in tail.levels.iter().flatten() {
                state.level_counts.record(*level);
            }
        } else {
            if let Some(level) = tail.last_counted_level {
                state.level_counts.unrecord(level);
            }
            state.level_counts.error += out.level_counts.error;
            state.level_counts.warn += out.level_counts.warn;
            state.level_counts.info += out.level_counts.info;
            state.level_counts.debug += out.level_counts.debug;
            state.level_counts.other += out.level_counts.other;
        }
        // A clock without a date cannot be placed in an absolute interval.
        // Keep the same uncertainty as a fresh ReverseWindow scan.
        state.partial |= fixed_interval && out.saw_time_only;
        state.scanned_lines = state.scanned_lines.saturating_sub(1) + out.scanned_lines;
        tail.total_lines = current.total_lines;
        tail.file_size = current.file_size;
        tail.pre_last_stack_state = out.pre_last_stack_state;
        tail.last_counted_level = out.last_counted_level;
        tail.last_line_attached_stack = out.last_line_attached_stack;
        state.content_key = current;
        Ok(())
    }

    fn refresh_filter_after_append(
        &self,
        bridge: &dyn TextSessionBridge,
        old_total_lines: u64,
    ) -> Result<(), AppError> {
        let snapshot = {
            let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            guard.as_ref().map(|f| {
                (
                    f.generation,
                    f.compiled.clone(),
                    f.pre_last_stack_state,
                    f.cancel.clone(),
                    f.query.correlation.is_some(),
                    f.query.reverse(),
                    f.scanning,
                    f.truncated,
                    f.scanned_lines,
                )
            })
        };
        let Some((
            generation,
            compiled,
            initial_stack_state,
            cancel,
            correlation,
            reverse,
            scanning,
            truncated,
            scanned_lines,
        )) = snapshot
        else {
            return Ok(());
        };
        // Correlation/reverse windows and truncated result sets cannot be
        // extended incrementally; they restart (background, with preview).
        if reverse {
            if scanning {
                self.ensure_filter_runner(generation);
                return Ok(());
            }
            return self.refresh_reverse_after_append(bridge, generation);
        }
        if correlation || truncated {
            return self.reapply_active_filter(bridge);
        }
        if scanning {
            // The in-flight job scans to the actual EOF, so appends only
            // extend its target; never restart the generation per append.
            self.ensure_filter_runner(generation);
            return Ok(());
        }
        // Anchor on what the filter itself has scanned, not the index total
        // (which may lag behind the filter on a still-indexing large file).
        let anchor_lines = if scanned_lines > 0 {
            scanned_lines
        } else {
            old_total_lines
        };
        if anchor_lines == 0 {
            return self.reapply_active_filter(bridge);
        }
        let start_line = anchor_lines - 1;
        let encoding = bridge.info().encoding;
        let utf16 = omniview_viewer_text::index::is_utf16_encoding(&encoding);

        // Small files keep the in-memory suffix rescan.
        let byte = match bridge.line_start_offset(start_line) {
            Ok(byte) => byte,
            Err(_) => return self.reapply_active_filter(bridge),
        };
        let mut small_output = None;
        let is_small = bridge.with_small_bytes(&mut |bytes, enc, _| {
            if !utf16 {
                if let Some(suffix) = bytes.get(byte as usize..) {
                    small_output = Some(scan_filter_small_with_state(
                        suffix,
                        enc,
                        &compiled,
                        initial_stack_state,
                        &cancel,
                    ));
                }
            }
        });
        if is_small {
            let Some(mut tail_out) = small_output else {
                return self.reapply_active_filter(bridge);
            };
            for line in &mut tail_out.matched_lines {
                *line += start_line;
            }
            for offset in &mut tail_out.matched_offsets {
                *offset += byte;
            }
            let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(state) = guard
                .as_mut()
                .filter(|s| s.generation == generation && !cancel.is_cancelled())
            {
                let mut removed_attached = false;
                let track_offsets = state.matched_offsets.len() == state.matched_lines.len()
                    && tail_out.matched_offsets.len() == tail_out.matched_lines.len();
                while state.matched_lines.last().copied() >= Some(start_line) {
                    let popped = state.matched_lines.pop();
                    if state.matched_offsets.len() > state.matched_lines.len() {
                        let _ = state.matched_offsets.pop();
                    }
                    if popped == Some(start_line) && state.last_line_attached_stack {
                        removed_attached = true;
                    }
                }
                if removed_attached {
                    state.attached_stack_lines = state.attached_stack_lines.saturating_sub(1);
                }
                for (i, ln) in tail_out.matched_lines.into_iter().enumerate() {
                    if state.matched_lines.len() < MAX_FILTER_MATCHES {
                        state.matched_lines.push(ln);
                        if track_offsets {
                            state.matched_offsets.push(tail_out.matched_offsets[i]);
                        }
                        if tail_out
                            .matched_is_attached
                            .get(i)
                            .copied()
                            .unwrap_or(false)
                        {
                            state.attached_stack_lines += 1;
                        }
                    } else {
                        state.truncated = true;
                        break;
                    }
                }
                state.pre_last_stack_state = tail_out.pre_last_stack_state;
                state.last_line_attached_stack = tail_out.last_line_attached_stack;
                if let Some(level) = state.last_counted_level {
                    let counts = &mut state.level_counts;
                    let slot = match level {
                        LogLevel::Error => &mut counts.error,
                        LogLevel::Warn => &mut counts.warn,
                        LogLevel::Info => &mut counts.info,
                        LogLevel::Debug => &mut counts.debug,
                        LogLevel::Other => &mut counts.other,
                    };
                    *slot = slot.saturating_sub(1);
                }
                state.last_counted_level = tail_out.last_counted_level;
                state.scanned_lines = state.scanned_lines.saturating_sub(1);
                state.level_counts.error += tail_out.level_counts.error;
                state.level_counts.warn += tail_out.level_counts.warn;
                state.level_counts.info += tail_out.level_counts.info;
                state.level_counts.debug += tail_out.level_counts.debug;
                state.level_counts.other += tail_out.level_counts.other;
                state.scanned_lines += tail_out.scanned_lines;
                state.truncated = state.truncated || tail_out.truncated;
                state.partial = state.partial || tail_out.partial;
            }
            return Ok(());
        }

        // Large files: incremental job from the old last line. One bounded
        // chunk runs synchronously so a typical small append is visible in
        // this poll's filtered total; the rest continues in the background.
        {
            let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            match guard.as_mut().filter(|s| s.generation == generation) {
                Some(state) => state.scanning = true,
                None => return Ok(()),
            }
        }
        let job = ProgressiveFilterJob {
            reverse: None,
            generation,
            compiled,
            encoding,
            next_byte: byte,
            next_line: start_line,
            stack_state: initial_stack_state,
            pending_line: None,
            replace_from_line: Some(start_line),
        };
        match self.step_progressive_filter_job(bridge, job, &cancel) {
            Ok(Some(job)) => {
                self.spawn_filter_job(job, cancel);
                Ok(())
            }
            Ok(None) => Ok(()),
            Err(err) => Err(err),
        }
    }
}

fn default_max_cols() -> usize {
    4096
}

fn default_max_bytes() -> usize {
    512 * 1024
}

fn default_json_limit() -> usize {
    200
}

pub const FILTER_STATUS_ACTION: &str = "text.filter_status";

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct FilterApplyArgs {
    pub query: TextFilterQuery,
}
impl FilterApplyArgs {
    pub const ACTION: &'static str = "text.filter_apply";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ReadFilteredViewportArgs {
    pub start_index: u64,
    pub line_count: usize,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub col_start: usize,
    #[serde(default = "default_max_cols")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub max_cols: usize,
}
impl ReadFilteredViewportArgs {
    pub const ACTION: &'static str = "text.read_filtered_viewport";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct JsonInspectChildrenArgs {
    pub start_byte: u64,
    pub end_byte: u64,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub offset: u64,
    #[serde(default = "default_json_limit")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub limit: usize,
    /// Optional per-child preview budget in characters. Omitted = legacy previews
    /// (200-byte strings, `{…}` / `[…]` containers).
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub preview_chars: Option<usize>,
}
impl JsonInspectChildrenArgs {
    pub const ACTION: &'static str = "text.json_inspect_children";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct JsonReadNodeArgs {
    pub start_byte: u64,
    pub end_byte: u64,
    #[serde(default = "default_max_bytes")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub max_bytes: usize,
}
impl JsonReadNodeArgs {
    pub const ACTION: &'static str = "text.json_read_node";
}

fn default_json_search_limit() -> usize {
    500
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct JsonSearchArgs {
    pub query: String,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub case_sensitive: bool,
    #[serde(default = "default_json_search_limit")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub limit: usize,
}
impl JsonSearchArgs {
    pub const ACTION: &'static str = "text.json_search";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct JumpTimestampArgs {
    pub query: String,
}
impl JumpTimestampArgs {
    pub const ACTION: &'static str = "text.jump_timestamp";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct MinimapArgs {
    pub bucket_count: usize,
}
impl MinimapArgs {
    pub const ACTION: &'static str = "text.get_minimap";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TimeHistogramArgs {
    pub bucket_count: usize,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub start_ts_ms: Option<i64>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(optional = nullable))]
    pub end_ts_ms: Option<i64>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub use_active_filter: bool,
}
impl TimeHistogramArgs {
    pub const ACTION: &'static str = "text.get_time_histogram";
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct BuildExcerptArgs {
    pub source: TextExcerptSource,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub bookmark_lines: Vec<u64>,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub sanitize: bool,
    pub max_lines: usize,
    #[serde(default)]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub options: TextExcerptOptions,
}
impl BuildExcerptArgs {
    pub const ACTION: &'static str = "text.build_excerpt";
}

impl TextInsightsPort for TextInsightsSession {
    fn on_encoding_changed(&self, bridge: &dyn TextSessionBridge) -> Result<(), AppError> {
        self.invalidate_content();
        self.reapply_active_filter(bridge)
    }

    fn on_tail_reset(&self, bridge: &dyn TextSessionBridge) -> Result<(), AppError> {
        self.invalidate_content();
        self.reapply_active_filter(bridge)
    }

    fn on_tail_appended(
        &self,
        bridge: &dyn TextSessionBridge,
        old_total_lines: u64,
    ) -> Result<(), AppError> {
        self.invalidate_content();
        self.refresh_filter_after_append(bridge, old_total_lines)?;
        // LOG-21: a completed incremental refresh covers current
        // content; keep its cache identity current.
        {
            let mut guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(state) = guard.as_mut() {
                if !state.scanning && !state.query.reverse() {
                    state.content_key = self.content_key(bridge);
                }
            }
        }
        Ok(())
    }

    fn current_filtered_total(&self) -> Option<u64> {
        let guard = self.active_filter.lock().unwrap_or_else(|p| p.into_inner());
        guard.as_ref().map(|f| f.visible_total() as u64)
    }

    fn invoke(
        self: Arc<Self>,
        bridge: Arc<dyn TextSessionBridge>,
        action: &str,
        payload: serde_json::Value,
        ctx: &InvokeContext<'_>,
    ) -> Result<serde_json::Value, AppError> {
        // Register Arc self/bridge so tail refreshes can spawn background
        // filter jobs on the scheduler.
        *self.self_weak.lock().unwrap_or_else(|p| p.into_inner()) = Some(Arc::downgrade(&self));
        *self.bridge_ref.lock().unwrap_or_else(|p| p.into_inner()) = Some(Arc::downgrade(&bridge));
        *self.doc_id.lock().unwrap_or_else(|p| p.into_inner()) = Some(ctx.doc_id);
        let to_json = |val: Result<serde_json::Value, serde_json::Error>| {
            val.map_err(|e| AppError::internal(format!("serialize insights response: {e}")))
        };
        match action {
            FilterApplyArgs::ACTION => {
                let args: FilterApplyArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.filter_apply: {e}")))?;
                let cancel = ctx.cancel.clone();
                let (mut summary, job_opt) =
                    self.start_filter_progressive(bridge.as_ref(), args.query, &cancel)?;
                if let Some(job) = job_opt {
                    if !self.spawn_filter_job(job, cancel) {
                        summary.scanning = false;
                        summary.partial = true;
                    }
                }
                to_json(serde_json::to_value(summary))
            }
            FILTER_STATUS_ACTION => {
                to_json(serde_json::to_value(self.filter_status(bridge.as_ref())))
            }
            ReadFilteredViewportArgs::ACTION => {
                let args: ReadFilteredViewportArgs =
                    serde_json::from_value(payload).map_err(|e| {
                        AppError::internal(format!("invalid text.read_filtered_viewport: {e}"))
                    })?;
                to_json(serde_json::to_value(self.read_filtered_viewport(
                    bridge.as_ref(),
                    args.start_index,
                    args.line_count,
                    args.col_start,
                    args.max_cols,
                )?))
            }
            JsonInspectChildrenArgs::ACTION => {
                let args: JsonInspectChildrenArgs =
                    serde_json::from_value(payload).map_err(|e| {
                        AppError::internal(format!("invalid text.json_inspect_children: {e}"))
                    })?;
                to_json(serde_json::to_value(self.inspect_json_children(
                    bridge.as_ref(),
                    args.start_byte,
                    args.end_byte,
                    args.offset,
                    args.limit,
                    args.preview_chars,
                )?))
            }
            JsonReadNodeArgs::ACTION => {
                let args: JsonReadNodeArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.json_read_node: {e}")))?;
                to_json(serde_json::to_value(self.read_json_node(
                    bridge.as_ref(),
                    args.start_byte,
                    args.end_byte,
                    args.max_bytes,
                )?))
            }
            JsonSearchArgs::ACTION => {
                let args: JsonSearchArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.json_search: {e}")))?;
                to_json(serde_json::to_value(self.search_json(
                    bridge.as_ref(),
                    &args.query,
                    args.case_sensitive,
                    args.limit,
                    &ctx.cancel,
                )?))
            }
            JumpTimestampArgs::ACTION => {
                let args: JumpTimestampArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.jump_timestamp: {e}")))?;
                to_json(serde_json::to_value(
                    self.jump_to_timestamp(bridge.as_ref(), &args.query)?,
                ))
            }
            MinimapArgs::ACTION => {
                let args: MinimapArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.get_minimap: {e}")))?;
                to_json(serde_json::to_value(self.compute_minimap(
                    bridge.as_ref(),
                    args.bucket_count,
                    &ctx.cancel,
                )?))
            }
            TimeHistogramArgs::ACTION => {
                let args: TimeHistogramArgs = serde_json::from_value(payload).map_err(|e| {
                    AppError::internal(format!("invalid text.get_time_histogram: {e}"))
                })?;
                to_json(serde_json::to_value(
                    self.compute_time_histogram_with_options(
                        bridge.as_ref(),
                        args.bucket_count,
                        args.start_ts_ms,
                        args.end_ts_ms,
                        args.use_active_filter,
                        &ctx.cancel,
                    )?,
                ))
            }
            BuildExcerptArgs::ACTION => {
                let args: BuildExcerptArgs = serde_json::from_value(payload)
                    .map_err(|e| AppError::internal(format!("invalid text.build_excerpt: {e}")))?;
                to_json(serde_json::to_value(self.build_excerpt_with_options(
                    bridge.as_ref(),
                    args.source,
                    &args.bookmark_lines,
                    args.sanitize,
                    args.max_lines,
                    &args.options,
                )?))
            }
            _ => Err(AppError::unsupported_action("text", action)),
        }
    }
}

/// Factory injected into `TextViewerProvider` by composition roots (e.g. `omniview-wiring`).
pub struct TextInsightsExtensionFactory {
    scheduler: Option<Arc<WorkScheduler>>,
}

impl Default for TextInsightsExtensionFactory {
    fn default() -> Self {
        Self::new(None)
    }
}

impl TextInsightsExtensionFactory {
    pub fn new(scheduler: Option<Arc<WorkScheduler>>) -> Self {
        Self { scheduler }
    }
}

impl TextInsightsFactory for TextInsightsExtensionFactory {
    fn create(&self) -> Arc<dyn TextInsightsPort> {
        let session = Arc::new(TextInsightsSession::new(
            self.scheduler.as_ref().map(Arc::clone),
        ));
        *session.self_weak.lock().unwrap_or_else(|p| p.into_inner()) =
            Some(Arc::downgrade(&session));
        session
    }
}

impl Drop for TextInsightsSession {
    fn drop(&mut self) {
        // Closing the document cancels any in-flight filter scan.
        if let Some(state) = self
            .active_filter
            .get_mut()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
        {
            state.cancel.cancel();
        }
        if let Some((_, cancel)) = self
            .pending_filter_job
            .get_mut()
            .unwrap_or_else(|p| p.into_inner())
            .as_ref()
        {
            cancel.cancel();
        }
    }
}

#[cfg(test)]
mod json_inspect_cache_tests {
    use super::*;
    use omniview_core::{
        ObjectIdentity, ObservationScope, ResourceAvailability, ResourceStatusCapabilities,
    };

    fn observed(identity: u8, modified: u128) -> ResourceObservation {
        ResourceObservation {
            scope: ObservationScope::OpenedObject,
            availability: ResourceAvailability::Available,
            read_access: ResourceAvailability::Available,
            size_bytes: Some(4096),
            modified_unix_nanos: Some(modified),
            created_unix_nanos: Some(1),
            object_identity: Some(ObjectIdentity {
                scope: "test".into(),
                key: vec![identity],
            }),
            source_revision: None,
            capabilities: ResourceStatusCapabilities {
                live_stat: true,
                object_identity: true,
                ..Default::default()
            },
        }
    }

    #[test]
    fn json_cache_rejects_same_size_replacement_or_modification_before_tail_callback() {
        let cache = CachedJsonInspect {
            revision: 0,
            file_size: 4096,
            start: 0,
            end: 0,
            observation: observed(1, 1),
            resume: JsonInspectResume::default(),
        };
        assert!(cache.matches_source(&observed(1, 1)));
        assert!(!cache.matches_source(&observed(2, 1)));
        assert!(!cache.matches_source(&observed(1, 2)));
        assert!(!cache.matches_source(&ResourceObservation::cached_only(Some(4096))));
    }
}
