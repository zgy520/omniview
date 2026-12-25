use crate::encoding::{
    decode_bytes, decode_bytes_cow_with_errors, find_utf16_newline, gb_floor, gb_highlight,
    is_gb_multibyte, resolve_encoding,
};
use omniview_core::{
    observation_is_live, observation_is_unsupported_snapshot, verify_observation_matches_baseline,
    AppError, CancelToken, ReadSeek, ResourceHandle, ResourceObservation,
};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, SeekFrom};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub const SMALL_FILE_THRESHOLD: u64 = 4 * 1024 * 1024;
const CHUNK_SIZE: usize = 64 * 1024;
const MAX_CACHED_CHUNKS: usize = 128; // 8 MB LRU budget
pub const SPARSE_STRIDE: usize = 4096;
const INITIAL_SCAN_LINES: u64 = 2000;
/// Opening a large file never scans more than this, even for a single huge line.
const INITIAL_SCAN_MAX_BYTES: u64 = 4 * 1024 * 1024;
/// A checkpoint is also recorded when this many bytes passed since the last one,
/// so locating a line after a huge line never rescans the huge line.
const CHECKPOINT_MAX_BYTES: u64 = 4 * 1024 * 1024;
/// Per-line budget for scanning to the line end just to report its exact length.
const LINE_END_SCAN_BUDGET: u64 = 8 * 1024 * 1024;
/// Shared per-call budget for line-end scans across a viewport / line batch.
const CALL_SCAN_BUDGET: u64 = 32 * 1024 * 1024;
/// Horizontal continuation cap: `col_start` beyond this returns an empty,
/// truncated slice instead of decoding an unbounded prefix on every request.
pub const MAX_COL_START: usize = 262_144;
/// Hard cap on the raw bytes one hit-centred `read_line_around_byte` window covers.
/// The window grows past the requested budget to keep a hit visible end to end, but
/// never past this: a multi-megabyte match (a greedy regex on a huge single line) is
/// clipped and flagged `truncated` instead of travelling over JSON IPC in one piece.
pub const MAX_AROUND_WINDOW_BYTES: u64 = 64 * 1024;

/// Total decoded-column budget for one viewport response (LOG-10): a tall
/// window of very long lines must not serialize unbounded text over IPC.
/// Per-line columns shrink only when line_count x max_cols would exceed it.
pub const VIEWPORT_COL_BUDGET: usize = 2 * 1024 * 1024;

pub fn viewport_max_cols(line_count: usize, max_cols: usize) -> usize {
    let count = line_count.max(1);
    max_cols.min((VIEWPORT_COL_BUDGET / count).max(512))
}

/// Bytes of one line window: borrowed from the chunk LRU when the line
/// ends (or the window fills) inside a single cached chunk — the common
/// short-line case copies nothing. Only lines spanning chunks copy, and
/// then only up to the newline or the requested window, never the full
/// 32 KiB column window for a short line.
enum LineWindow {
    Borrowed {
        chunk: Arc<Vec<u8>>,
        start: usize,
        end: usize,
    },
    Owned(Vec<u8>),
}

impl std::ops::Deref for LineWindow {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            LineWindow::Borrowed { chunk, start, end } => &chunk[*start..*end],
            LineWindow::Owned(bytes) => bytes,
        }
    }
}

/// Offsets only, for the selected encoding and current contents. Never locked during I/O.
#[derive(Default)]
struct GbBoundaries {
    epoch: u64,
    points: VecDeque<(u64, u64)>, // (physical line start, decoder restart offset)
}

impl GbBoundaries {
    fn invalidate(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.points.clear();
    }

    fn remember(&mut self, line: u64, offset: u64) {
        if offset == line || self.points.back() == Some(&(line, offset)) {
            return;
        }
        self.points.retain(|&p| p != (line, offset));
        if self.points.len() == 64 {
            self.points.pop_front();
        }
        self.points.push_back((line, offset));
    }
}

fn check_reveal_cancel(cancel: &CancelToken) -> Result<(), AppError> {
    if cancel.is_cancelled() {
        Err(AppError::internal("text_reveal_cancelled"))
    } else {
        Ok(())
    }
}

struct GbReveal<'a> {
    line: u64,
    line_start: u64,
    limit: u64, // known trimmed line end for small storage; file end otherwise
    exact_line_end: bool,
    budget: u64,
    hit: [u64; 2],
    encoding: &'a str,
    epoch: u64,
}

impl GbReveal<'_> {
    fn read<'a>(
        &self,
        cache: &Mutex<GbBoundaries>,
        cancel: &CancelToken,
        mut read: impl FnMut(u64, usize) -> Result<Cow<'a, [u8]>, AppError>,
    ) -> Result<Option<TextLineSlice>, AppError> {
        check_reveal_cancel(cancel)?;
        let checked = || {
            let guard = cache.lock().unwrap_or_else(|p| p.into_inner());
            if guard.epoch != self.epoch {
                Err(AppError::internal("text_reveal_stale"))
            } else {
                Ok(guard)
            }
        };
        let [hit, end] = self.hit;
        let desired = hit.saturating_sub(self.budget / 2).max(self.line_start);
        let mut pos = checked()?
            .points
            .iter()
            .filter_map(|&(line, off)| (line == self.line_start && off <= desired).then_some(off))
            .max()
            .unwrap_or(self.line_start);
        let mut last_saved = pos;

        // Three extra input bytes disambiguate a cut inside a four-byte sequence. The
        // lookahead never enlarges the returned span. Stop at the requested physical line.
        let content_end = |pos: u64, bytes: &[u8]| {
            if self.exact_line_end {
                return Some(self.limit);
            }
            let end = memchr::memchr(b'\n', bytes)
                .or_else(|| (pos + bytes.len() as u64 == self.limit).then_some(bytes.len()))?;
            Some(
                pos + bytes[..end]
                    .strip_suffix(b"\r")
                    .unwrap_or(&bytes[..end])
                    .len() as u64,
            )
        };
        while pos < desired {
            check_reveal_cancel(cancel)?;
            let remaining = desired - pos;
            let target = remaining.min(CHUNK_SIZE as u64) as usize;
            let len = ((target + 3) as u64).min(self.limit - pos) as usize;
            let block = read(pos, len)?;
            let available = content_end(pos, &block).unwrap_or(self.limit);
            if desired > available {
                // Stale anchor: do not continue into another physical line.
                return Ok(None);
            }
            let n = (available - pos).min(block.len() as u64) as usize;
            pos += gb_floor(&block[..n], target) as u64;
            // Sparse intermediate checkpoints leave room for recent exact reveal starts.
            if remaining <= CHUNK_SIZE as u64 || pos - last_saved >= 256 * 1024 {
                checked()?.remember(self.line_start, pos);
                last_saved = pos;
            }
            if remaining <= CHUNK_SIZE as u64 {
                break;
            }
        }
        check_reveal_cancel(cancel)?;
        let wanted_end = around_window_end(pos, self.budget, end).min(self.limit);
        let read_len = (wanted_end.saturating_add(3).min(self.limit) - pos) as usize;
        let bytes = read(pos, read_len)?;
        let known_end = content_end(pos, &bytes);
        let n = (known_end.unwrap_or(self.limit) - pos).min(bytes.len() as u64) as usize;
        let mut keep = gb_floor(&bytes[..n], (wanted_end - pos) as usize);
        // A hit ending in a malformed recovery group can require up to three bytes of
        // lookahead to decode faithfully. Include the group if it fits the *hard* cap.
        let wanted = (wanted_end - pos) as usize;
        if keep < wanted.min(n) && pos + (keep as u64) < end {
            let next = keep + crate::encoding::gb_restart_len(&bytes[keep..n]);
            if next <= MAX_AROUND_WINDOW_BYTES as usize {
                keep = next;
            }
        }
        let raw = &bytes[..keep];
        let text = decode_bytes(raw, self.encoding, false);
        let offset = |p: u64| p.saturating_sub(pos).min(keep as u64) as usize;
        let highlight_range = gb_highlight(raw, &text, offset(hit), offset(end));
        check_reveal_cancel(cancel)?;
        drop(checked()?);
        Ok(Some(TextLineSlice {
            line_number: self.line,
            byte_offset: pos,
            text,
            highlight_range,
            clipped_start: pos > self.line_start,
            truncated: pos > self.line_start || known_end.is_none_or(|e| pos + (keep as u64) < e),
            total_line_bytes: known_end.unwrap_or(pos + keep as u64) - self.line_start,
            line_bytes_exact: known_end.is_some(),
        }))
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TextLineEnding {
    #[default]
    None,
    Cr,
    Lf,
    Crlf,
    Mixed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextLineSlice {
    pub line_number: u64,
    pub byte_offset: u64,
    pub text: String,
    pub truncated: bool,
    pub total_line_bytes: u64,
    /// False when `total_line_bytes` is only a lower bound (the line end was
    /// beyond the bounded scan budget and was not scanned to).
    #[serde(default = "default_true")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub line_bytes_exact: bool,
    /// True when `text` starts mid-line (centered around an `around_byte` hit).
    #[serde(default, skip_serializing_if = "is_false")]
    #[cfg_attr(feature = "ipc-contract", ts(as = "Option<_>", optional))]
    pub clipped_start: bool,
    /// Optional `[start_u16, end_u16]` UTF-16 code-unit range inside `text`
    /// locating the requested `around_byte..around_end_byte` match precisely.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ipc-contract", ts(optional))]
    pub highlight_range: Option<[usize; 2]>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

struct ChunkLruCache {
    map: HashMap<u64, (Arc<Vec<u8>>, u64)>,
    tick: u64,
}

impl ChunkLruCache {
    fn new() -> Self {
        Self {
            map: HashMap::new(),
            tick: 0,
        }
    }

    fn get(&mut self, chunk_idx: u64) -> Option<Arc<Vec<u8>>> {
        self.tick += 1;
        let tick = self.tick;
        self.map.get_mut(&chunk_idx).map(|(val, stamp)| {
            *stamp = tick;
            Arc::clone(val)
        })
    }

    fn insert(&mut self, chunk_idx: u64, data: Arc<Vec<u8>>) {
        if self.map.contains_key(&chunk_idx) {
            let _ = self.get(chunk_idx);
            return;
        }
        if self.map.len() >= MAX_CACHED_CHUNKS {
            if let Some((&evict, _)) = self.map.iter().min_by_key(|(_, (_, stamp))| *stamp) {
                self.map.remove(&evict);
            }
        }
        self.tick += 1;
        let tick = self.tick;
        self.map.insert(chunk_idx, (data, tick));
    }

    fn clear(&mut self) {
        self.map.clear();
    }

    fn remove(&mut self, chunk_idx: u64) {
        self.map.remove(&chunk_idx);
    }
}

pub struct SmallTextStorage {
    gb_boundaries: Mutex<GbBoundaries>,
    raw_bytes: Vec<u8>,
    encoding: String,
    line_offsets: Vec<u64>,
}

impl SmallTextStorage {
    pub fn from_bytes(raw_bytes: Vec<u8>, encoding: String) -> Self {
        let mode = NewlineMode::from_encoding(&encoding);
        let line_offsets = scan_all_line_offsets(&raw_bytes, mode);
        Self {
            raw_bytes,
            gb_boundaries: Mutex::default(),
            encoding,
            line_offsets,
        }
    }

    pub fn set_encoding(&mut self, encoding: String) {
        self.gb_boundaries
            .get_mut()
            .unwrap_or_else(|p| p.into_inner())
            .invalidate();
        let prev_mode = NewlineMode::from_encoding(&self.encoding);
        let next_mode = NewlineMode::from_encoding(&encoding);
        self.encoding = encoding;
        if prev_mode != next_mode {
            self.line_offsets = scan_all_line_offsets(&self.raw_bytes, next_mode);
        }
    }

    pub fn line_ending(&self) -> TextLineEnding {
        let sample_len = self.raw_bytes.len().min(CHUNK_SIZE);
        detect_line_ending(&self.raw_bytes[..sample_len], &self.encoding)
    }

    pub fn total_lines(&self) -> u64 {
        self.line_offsets.len().max(1) as u64
    }

    pub fn encoding(&self) -> &str {
        &self.encoding
    }

    pub fn raw_bytes(&self) -> &[u8] {
        &self.raw_bytes
    }

    pub fn byte_len(&self) -> u64 {
        self.raw_bytes.len() as u64
    }

    pub fn append_bytes(&mut self, extra: &[u8]) -> u64 {
        if extra.is_empty() {
            return 0;
        }
        let old_len = self.raw_bytes.len();
        self.gb_boundaries
            .get_mut()
            .unwrap_or_else(|p| p.into_inner())
            .invalidate();
        let old_lines = self.total_lines();
        let mode = NewlineMode::from_encoding(&self.encoding);
        let old_ends_with_nl = ends_with_newline(&self.raw_bytes, mode);

        self.raw_bytes.extend_from_slice(extra);
        let new_len = self.raw_bytes.len();

        if old_len > 0 && old_ends_with_nl {
            self.line_offsets.push(old_len as u64);
        }
        for_each_newline_in_block(extra, old_len as u64, mode, |next| {
            if (next as usize) < new_len {
                self.line_offsets.push(next);
            }
        });
        self.total_lines().saturating_sub(old_lines)
    }

    pub fn replace_bytes(&mut self, raw_bytes: Vec<u8>) {
        self.gb_boundaries
            .get_mut()
            .unwrap_or_else(|p| p.into_inner())
            .invalidate();
        let mode = NewlineMode::from_encoding(&self.encoding);
        self.line_offsets = scan_all_line_offsets(&raw_bytes, mode);
        self.raw_bytes = raw_bytes;
    }

    fn slice_at(&self, idx: usize, col_start: usize, max_cols: usize) -> TextLineSlice {
        let total = self.line_offsets.len();
        let start_byte = self.line_offsets[idx] as usize;
        let raw_end = if idx + 1 < total {
            self.line_offsets[idx + 1] as usize
        } else {
            self.raw_bytes.len()
        };
        let trimmed_end = trim_line_end(&self.raw_bytes, start_byte, raw_end, &self.encoding);
        slice_line_columns(
            idx as u64,
            start_byte as u64,
            &self.raw_bytes[start_byte..trimmed_end],
            &self.encoding,
            idx == 0,
            col_start,
            max_cols,
            (trimmed_end - start_byte) as u64,
        )
    }

    pub fn read_lines_by_numbers(
        &self,
        line_numbers: &[u64],
        col_start: usize,
        max_cols: usize,
    ) -> Vec<TextLineSlice> {
        let total = self.line_offsets.len();
        if total == 0 || line_numbers.is_empty() {
            return Vec::new();
        }
        line_numbers
            .iter()
            .filter(|&&n| (n as usize) < total)
            .map(|&n| self.slice_at(n as usize, col_start, max_cols))
            .collect()
    }

    pub fn read_viewport(
        &self,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Vec<TextLineSlice> {
        let total = self.line_offsets.len();
        if total == 0 {
            return Vec::new();
        }
        let start_idx = (start_line as usize).min(total.saturating_sub(1));
        let end_idx = (start_idx.saturating_add(line_count)).min(total);
        (start_idx..end_idx)
            .map(|idx| self.slice_at(idx, col_start, max_cols))
            .collect()
    }

    pub fn full_decoded_text(&self) -> String {
        decode_bytes(&self.raw_bytes, &self.encoding, true)
    }

    pub fn read_full_line(&self, line_number: u64, max_bytes: usize) -> Option<TextLineSlice> {
        let idx = line_number as usize;
        let total = self.line_offsets.len();
        if idx >= total {
            return None;
        }
        let budget = max_bytes.clamp(4 * 1024, 4 * 1024 * 1024);
        let start_byte = self.line_offsets[idx] as usize;
        let raw_end = if idx + 1 < total {
            self.line_offsets[idx + 1] as usize
        } else {
            self.raw_bytes.len()
        };
        let trimmed_end = trim_line_end(&self.raw_bytes, start_byte, raw_end, &self.encoding);
        let raw_len = (trimmed_end - start_byte) as u64;
        let capped_end = start_byte + (trimmed_end - start_byte).min(budget);
        let text = decode_bytes(
            &self.raw_bytes[start_byte..capped_end],
            &self.encoding,
            idx == 0,
        );
        Some(TextLineSlice {
            line_number,
            byte_offset: start_byte as u64,
            text,
            truncated: capped_end < trimmed_end,
            total_line_bytes: raw_len,
            line_bytes_exact: true,
            clipped_start: false,
            highlight_range: None,
        })
    }

    pub fn read_line_around_byte(
        &self,
        line_number: u64,
        max_bytes: usize,
        around_byte: u64,
        around_end_byte: Option<u64>,
    ) -> Option<TextLineSlice> {
        self.reveal_cancellable(
            line_number,
            max_bytes,
            around_byte,
            around_end_byte,
            &CancelToken::new(),
        )
        .ok()
        .flatten()
    }

    pub(crate) fn reveal_cancellable(
        &self,
        line_number: u64,
        max_bytes: usize,
        around_byte: u64,
        around_end_byte: Option<u64>,
        cancel: &CancelToken,
    ) -> Result<Option<TextLineSlice>, AppError> {
        check_reveal_cancel(cancel)?;
        let idx = line_number as usize;
        let total = self.line_offsets.len();
        if idx >= total {
            return Ok(None);
        }
        let line_start = self.line_offsets[idx];
        let raw_end = if idx + 1 < total {
            self.line_offsets[idx + 1] as usize
        } else {
            self.raw_bytes.len()
        };
        let trimmed_end = trim_line_end(
            &self.raw_bytes,
            line_start as usize,
            raw_end,
            &self.encoding,
        ) as u64;
        let total_line_bytes = trimmed_end.saturating_sub(line_start);
        let budget = max_bytes.clamp(4 * 1024, MAX_AROUND_WINDOW_BYTES as usize) as u64;
        let mode = NewlineMode::from_encoding(&self.encoding);
        let hit_start = around_byte.clamp(line_start, trimmed_end);
        let hit_end = around_end_byte
            .unwrap_or(hit_start)
            .clamp(hit_start, trimmed_end);
        if is_gb_multibyte(resolve_encoding(&self.encoding)) {
            let epoch = self
                .gb_boundaries
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .epoch;
            return GbReveal {
                line: line_number,
                line_start,
                limit: trimmed_end,
                exact_line_end: true,
                budget,
                hit: [hit_start, hit_end],
                encoding: &self.encoding,
                epoch,
            }
            .read(&self.gb_boundaries, cancel, |pos, n| {
                Ok(Cow::Borrowed(
                    &self.raw_bytes[pos as usize..pos as usize + n],
                ))
            });
        }
        let raw_win_start = align_window_start(
            hit_start.saturating_sub(budget / 2).max(line_start),
            line_start,
            mode,
        );
        let raw_win_end = align_window_end(
            around_window_end(raw_win_start, budget, hit_end).min(trimmed_end),
            raw_win_start,
            mode,
        );
        let raw_slice = &self.raw_bytes[raw_win_start as usize..raw_win_end as usize];
        Ok(Some(build_around_byte_slice(
            line_number,
            line_start,
            raw_win_start,
            raw_slice,
            &self.encoding,
            raw_win_start == 0 && idx == 0,
            raw_win_end < trimmed_end,
            total_line_bytes,
            true,
            hit_start,
            hit_end,
        )))
    }
}

/// Shared sparse checkpoints; snapshots clone the Arc, not the vector.
pub type Checkpoints = Arc<Vec<(u64, u64)>>;

pub struct SparseIndexState {
    /// `(line_number, byte_offset)` checkpoints, ascending; a checkpoint is taken
    /// every [`SPARSE_STRIDE`] lines or [`CHECKPOINT_MAX_BYTES`] bytes.
    pub checkpoints: Checkpoints,
    pub total_lines: u64,
    pub complete: bool,
    pub encoding: String,
    pub scanned_bytes: u64,
    /// Bumped whenever the index is reset (encoding change / rotation) so a
    /// stale background scan can never commit over the new state.
    pub generation: u64,
}

const TAIL_SNAPSHOT_BYTES: usize = 64;

fn read_tail_from_reader(reader: &mut dyn ReadSeek, size: u64) -> Option<(u64, Vec<u8>)> {
    let take = size.min(TAIL_SNAPSHOT_BYTES as u64) as usize;
    if take == 0 {
        return Some((0, Vec::new()));
    }
    let start = size - take as u64;
    reader.seek(SeekFrom::Start(start)).ok()?;
    let mut buf = vec![0u8; take];
    let mut total = 0usize;
    while total < take {
        match reader.read(&mut buf[total..]) {
            Ok(0) => return None,
            Ok(n) => total += n,
            Err(_) => return None,
        }
    }
    Some((size, buf))
}

enum SourceBaseline {
    /// Handle makes no live-source claim; readers are independent snapshots.
    Snapshot,
    Guarded(ResourceObservation),
    /// Baseline capture failed or was not live; continuous reads fail closed.
    Unverified,
}

/// LOG-22: sampled line-count estimate while the sparse index is still
/// catching up. `confident` is false when sampled line density varies too
/// much across the file to show approximate rows honestly.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LineEstimate {
    pub estimated_total_lines: u64,
    pub confident: bool,
}

pub struct LargeTextStorage {
    gb_boundaries: Mutex<GbBoundaries>,
    handle: Arc<dyn ResourceHandle>,
    file_size: AtomicU64,
    cache: Mutex<ChunkLruCache>,
    index: Mutex<SparseIndexState>,
    baseline: Mutex<SourceBaseline>,
    tail_snapshot: Mutex<Option<(u64, Vec<u8>)>>,
    /// Bounded samples of the adopted prefix (head/quarters/tail). An append
    /// candidate must reproduce every sample at the same offset before the
    /// existing checkpoints and chunk cache may be reused; a rewrite that
    /// touches any sampled window falls back to a full reset.
    prefix_samples: Mutex<Vec<(u64, Vec<u8>)>>,
    /// Last (size, mtime) observation whose sampled prefix was verified as
    /// pure growth, so per-chunk verification does not re-read samples.
    growth_verified: Mutex<Option<(u64, Option<u128>)>>,
    content_epoch: AtomicU64,
    /// Negative line-end cache (LOG-10): line offset -> (lower-bound total
    /// bytes, content epoch) for lines whose end was beyond the scan
    /// budget. Repeat renders report the same inexact total without
    /// rescanning up to 8 MiB or evicting the chunk LRU. A checkpoint for
    /// the next line, once indexed, takes precedence over this cache.
    line_end_unknown: Mutex<HashMap<u64, (u64, u64)>>,
    /// Recent resolved (generation, content epoch, line, offset) scroll
    /// cursors (LOG-10): sequential scrolling continues from the last
    /// viewport instead of re-walking up to SPARSE_STRIDE lines from the
    /// nearest checkpoint every frame. Pure appends keep prefix offsets
    /// valid; rotation/encoding bump generation+epoch and stale cursors
    /// are ignored.
    scroll_cursors: Mutex<Vec<(u64, u64, u64, u64)>>,
    /// LOG-22: density-sample estimate cache, keyed by (generation, content
    /// epoch, file size). Separate from the formal sparse index; dropped
    /// implicitly when generation/epoch/size moves on.
    estimate_cache: Mutex<Option<(u64, u64, u64, LineEstimate)>>,
    /// LOG-22: temporary estimated checkpoint (generation, epoch, line,
    /// offset) for a deep jump into the unindexed region. Never merged
    /// into formal checkpoints; discarded once indexing completes.
    temp_checkpoint: Mutex<Option<(u64, u64, u64, u64)>>,
}

impl LargeTextStorage {
    pub fn open(
        handle: Arc<dyn ResourceHandle>,
        file_size: u64,
        encoding: String,
    ) -> Result<Self, AppError> {
        let storage = Self {
            gb_boundaries: Mutex::default(),
            handle,
            file_size: AtomicU64::new(file_size),
            cache: Mutex::new(ChunkLruCache::new()),
            index: Mutex::new(SparseIndexState {
                checkpoints: Arc::new(vec![(0, 0)]),
                total_lines: 1,
                complete: false,
                encoding,
                scanned_bytes: 0,
                generation: 0,
            }),
            baseline: Mutex::new(SourceBaseline::Unverified),
            tail_snapshot: Mutex::new(None),
            prefix_samples: Mutex::new(Vec::new()),
            growth_verified: Mutex::new(None),
            content_epoch: AtomicU64::new(0),
            line_end_unknown: Mutex::new(HashMap::new()),
            scroll_cursors: Mutex::new(Vec::new()),
            estimate_cache: Mutex::new(None),
            temp_checkpoint: Mutex::new(None),
        };
        storage.capture_source_baseline(file_size);
        storage.scan_initial_window()?;
        Ok(storage)
    }

    fn capture_source_baseline(&self, size: u64) {
        let cancel = CancelToken::new();
        match self.handle.open_seekable_reader_observed(&cancel) {
            Ok((mut reader, obs)) => {
                let tail = read_tail_from_reader(reader.as_mut(), size);
                let samples = Self::capture_prefix_samples(reader.as_mut(), size);
                let size_mismatch = obs.object_identity.is_some()
                    && obs.size_bytes.is_some_and(|observed| observed != size);
                let baseline = if observation_is_unsupported_snapshot(&obs) {
                    SourceBaseline::Snapshot
                } else if observation_is_live(&obs) && !size_mismatch {
                    SourceBaseline::Guarded(obs)
                } else {
                    SourceBaseline::Unverified
                };
                let verified = !matches!(baseline, SourceBaseline::Unverified);
                *self.baseline.lock().unwrap_or_else(|p| p.into_inner()) = baseline;
                *self.tail_snapshot.lock().unwrap_or_else(|p| p.into_inner()) =
                    if verified { tail } else { None };
                *self
                    .prefix_samples
                    .lock()
                    .unwrap_or_else(|p| p.into_inner()) =
                    if verified { samples } else { Vec::new() };
            }
            Err(_) => {
                // Never leave a previous (or empty) baseline authorizing
                // continuous reads after a failed recapture.
                *self.baseline.lock().unwrap_or_else(|p| p.into_inner()) =
                    SourceBaseline::Unverified;
                *self.tail_snapshot.lock().unwrap_or_else(|p| p.into_inner()) = None;
                self.prefix_samples
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .clear();
            }
        }
    }

    fn bump_content_epoch(&self) {
        self.content_epoch.fetch_add(1, Ordering::AcqRel);
    }

    /// Re-observe the current address and verify it still matches the adopted
    /// baseline. Used before committing bytes/index progress read over time,
    /// so an in-place rewrite during the read is discarded instead of cached.
    pub(crate) fn verify_current_baseline(&self) -> Result<(), AppError> {
        let baseline = {
            let guard = self.baseline.lock().unwrap_or_else(|p| p.into_inner());
            match &*guard {
                SourceBaseline::Snapshot => return Ok(()),
                SourceBaseline::Guarded(obs) => obs.clone(),
                SourceBaseline::Unverified => {
                    return Err(AppError::resource_status_error("source_changed", true));
                }
            }
        };
        let (mut reader, current) = self
            .handle
            .open_seekable_reader_observed(&CancelToken::new())?;
        if verify_observation_matches_baseline(&baseline, &current).is_ok() {
            return Ok(());
        }
        self.verify_pure_growth(&baseline, &current, reader.as_mut())
    }

    /// Pure-growth allowance for reads/scans racing an active writer: the
    /// same object, unchanged creation time, size only grew, and every
    /// sampled prefix window still matches. Anything else (replacement,
    /// truncation, sampled rewrite, weak evidence) fails closed exactly
    /// like the exact-baseline check.
    fn verify_pure_growth(
        &self,
        base: &omniview_core::ResourceObservation,
        current: &omniview_core::ResourceObservation,
        reader: &mut dyn ReadSeek,
    ) -> Result<(), AppError> {
        let identity_same = match (&base.object_identity, &current.object_identity) {
            (Some(a), Some(b)) => a.same_object(b) == Some(true),
            _ => false,
        };
        let created_same = match (base.created_unix_nanos, current.created_unix_nanos) {
            (Some(a), Some(b)) => a == b,
            (None, None) => true,
            _ => false,
        };
        let grew = match (base.size_bytes, current.size_bytes) {
            (Some(a), Some(b)) => b > a,
            _ => false,
        };
        if !observation_is_live(current) || !identity_same || !created_same || !grew {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        let stamp = (
            current.size_bytes.unwrap_or_default(),
            current.modified_unix_nanos,
        );
        if *self
            .growth_verified
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            == Some(stamp)
        {
            return Ok(());
        }
        self.verify_prefix_samples(reader)?;
        *self
            .growth_verified
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some(stamp);
        Ok(())
    }

    /// Bounded prefix samples: head, quarter points and the old tail window.
    /// Total read is at most 5 x 4 KiB regardless of file size.
    fn capture_prefix_samples(reader: &mut dyn ReadSeek, size: u64) -> Vec<(u64, Vec<u8>)> {
        const SAMPLE_BYTES: u64 = 4096;
        if size == 0 {
            return Vec::new();
        }
        let mut offsets = vec![
            0,
            size / 4,
            size / 2,
            size.saturating_mul(3) / 4,
            size.saturating_sub(SAMPLE_BYTES),
        ];
        offsets.sort_unstable();
        offsets.dedup();
        let mut samples = Vec::new();
        for offset in offsets {
            let len = SAMPLE_BYTES.min(size - offset) as usize;
            if len == 0 {
                continue;
            }
            let mut buf = vec![0u8; len];
            if reader.seek(SeekFrom::Start(offset)).is_err() || reader.read_exact(&mut buf).is_err()
            {
                return Vec::new();
            }
            samples.push((offset, buf));
        }
        samples
    }

    fn verify_prefix_samples(&self, reader: &mut dyn ReadSeek) -> Result<(), AppError> {
        let samples = self
            .prefix_samples
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone();
        if samples.is_empty() && self.file_size() > 0 {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        for (offset, expected) in &samples {
            let mut actual = vec![0u8; expected.len()];
            reader
                .seek(SeekFrom::Start(*offset))
                .map_err(|e| AppError::internal(format!("append sample seek: {e}")))?;
            reader
                .read_exact(&mut actual)
                .map_err(|_| AppError::resource_status_error("source_changed", true))?;
            if actual != *expected {
                return Err(AppError::resource_status_error("source_changed", true));
            }
        }
        Ok(())
    }

    pub(crate) fn index_generation(&self) -> u64 {
        self.index
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .generation
    }

    /// Adopt a pure append in place: verify the candidate is the same object
    /// with an unchanged sampled prefix, then extend the adopted size while
    /// keeping checkpoints, cached chunks and index progress. Any doubt
    /// (identity/created change, sampled prefix rewrite, weak evidence)
    /// fails closed; the caller falls back to a full reset. The index is
    /// marked incomplete until background/bounded advancement reaches the
    /// new EOF, so callers keep serving the old snapshot meanwhile.
    /// Return the complete observation used to adopt growth. Its size can
    /// exceed the earlier stat; mixing their mtimes would invent a rotation.
    pub(crate) fn adopt_append(
        &self,
        new_size: u64,
    ) -> Result<Option<ResourceObservation>, AppError> {
        let old_size = self.file_size();
        if new_size <= old_size {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        let ended_with_newline = self.old_eof_ended_with_newline(old_size);
        let baseline = {
            let guard = self.baseline.lock().unwrap_or_else(|p| p.into_inner());
            match &*guard {
                SourceBaseline::Snapshot => None,
                SourceBaseline::Guarded(obs) => Some(obs.clone()),
                SourceBaseline::Unverified => {
                    return Err(AppError::resource_status_error("source_changed", true));
                }
            }
        };
        let Some(base) = baseline else {
            // Snapshot handles serve independent bytes; still verify the
            // sampled prefix before extending, then recapture.
            let (mut reader, _obs) = self
                .handle
                .open_seekable_reader_observed(&CancelToken::new())?;
            self.verify_prefix_samples(reader.as_mut())?;
            drop(reader);
            self.capture_source_baseline(new_size);
            self.finish_adopt_append(old_size, new_size, ended_with_newline);
            return Ok(None);
        };
        let (mut reader, obs) = self
            .handle
            .open_seekable_reader_observed(&CancelToken::new())?;
        let identity_same = match (&base.object_identity, &obs.object_identity) {
            (Some(a), Some(b)) => a.same_object(b) == Some(true),
            _ => false,
        };
        let revision_same = match (&base.source_revision, &obs.source_revision) {
            (Some(a), Some(b)) => a.same_content(b) == Some(true),
            _ => false,
        };
        let created_same = match (base.created_unix_nanos, obs.created_unix_nanos) {
            (Some(a), Some(b)) => a == b,
            (None, None) => true,
            _ => false,
        };
        if !observation_is_live(&obs)
            || !(identity_same || revision_same)
            || !created_same
            || obs.size_bytes.is_some_and(|size| size < new_size)
        {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        // Growth plus a rewritten sampled prefix is rotation, not append.
        self.verify_prefix_samples(reader.as_mut())?;
        let adopted_size = obs.size_bytes.unwrap_or(new_size).max(new_size);
        let tail = read_tail_from_reader(reader.as_mut(), adopted_size);
        let samples = Self::capture_prefix_samples(reader.as_mut(), adopted_size);
        if samples.is_empty() {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        *self.baseline.lock().unwrap_or_else(|p| p.into_inner()) =
            SourceBaseline::Guarded(obs.clone());
        *self.tail_snapshot.lock().unwrap_or_else(|p| p.into_inner()) = tail;
        *self
            .prefix_samples
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = samples;
        self.finish_adopt_append(old_size, adopted_size, ended_with_newline);
        Ok(Some(obs))
    }

    fn old_eof_ended_with_newline(&self, old_size: u64) -> bool {
        if old_size == 0 {
            return false;
        }
        let encoding = self
            .index
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .encoding
            .clone();
        let want = old_size.min(2) as usize;
        let Ok(Some(tail)) = self.read_cached_tail(old_size - want as u64, want) else {
            return false;
        };
        // CR-only files are already normalized by CrSource. A trailing CR
        // in ordinary logs can be the first half of a split CRLF.
        let mode = NewlineMode::from_encoding(&encoding);
        (!mode.is_utf16() || old_size.is_multiple_of(2)) && ends_with_newline(&tail, mode)
    }

    fn finish_adopt_append(&self, old_size: u64, new_size: u64, ended_with_newline: bool) {
        // The chunk holding the old EOF may be cached truncated at the old
        // size; drop it so reads past the old EOF see the appended bytes.
        // All earlier chunks are prefix-stable and stay cached.
        if !old_size.is_multiple_of(CHUNK_SIZE as u64) {
            self.cache
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .remove(old_size / (CHUNK_SIZE as u64));
        }
        self.file_size.store(new_size, Ordering::Release);
        // Decoder boundary points are prefix-derived; keep the existing
        // conservative invalidation on any content change.
        self.gb_boundaries
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .invalidate();
        let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        // total_lines counts a line when its start is known; the newline at
        // the old EOF was terminal and uncounted. Once bytes exist past it,
        // it starts a new line. (When scanned_bytes < old_size the advance
        // scan crosses that newline itself and counts it there.)
        if ended_with_newline && guard.scanned_bytes == old_size && old_size > 0 {
            guard.total_lines += 1;
            let line_index = guard.total_lines - 1;
            let (last_line, last_off) = *guard.checkpoints.last().unwrap_or(&(0, 0));
            if line_index - last_line >= SPARSE_STRIDE as u64
                || old_size - last_off >= CHECKPOINT_MAX_BYTES
            {
                Arc::make_mut(&mut guard.checkpoints).push((line_index, old_size));
            }
        }
        guard.complete = guard.scanned_bytes >= new_size;
    }

    /// Opens a seekable reader and verifies its source observation matches the adopted baseline.
    /// Prevents uncached reads and continuation scans from mixing bytes after a replacement.
    fn open_observed_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        let cancel = CancelToken::new();
        let baseline = {
            let guard = self.baseline.lock().unwrap_or_else(|p| p.into_inner());
            match &*guard {
                SourceBaseline::Snapshot => None,
                SourceBaseline::Guarded(obs) => Some(obs.clone()),
                SourceBaseline::Unverified => {
                    return Err(AppError::resource_status_error("source_changed", true));
                }
            }
        };
        let (mut reader, obs) = self.handle.open_seekable_reader_observed(&cancel)?;
        if let Some(base) = baseline {
            if verify_observation_matches_baseline(&base, &obs).is_err() {
                self.verify_pure_growth(&base, &obs, reader.as_mut())?;
            }
        }
        Ok(reader)
    }

    fn read_chunk(&self, chunk_idx: u64) -> Result<Arc<Vec<u8>>, AppError> {
        {
            let mut guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = guard.get(chunk_idx) {
                return Ok(hit);
            }
        }

        let current_size = self.file_size();
        let offset = chunk_idx.saturating_mul(CHUNK_SIZE as u64);
        if offset >= current_size {
            return Ok(Arc::new(Vec::new()));
        }

        let epoch = self.content_epoch.load(Ordering::Acquire);
        let mut reader = self.open_observed_reader()?;
        reader
            .seek(SeekFrom::Start(offset))
            .map_err(|e| AppError::internal(format!("chunk seek: {e}")))?;
        let to_read = ((current_size - offset) as usize).min(CHUNK_SIZE);
        let mut buf = vec![0u8; to_read];
        let mut total = 0usize;
        while total < to_read {
            let n = reader
                .read(&mut buf[total..])
                .map_err(|e| AppError::internal(format!("chunk read: {e}")))?;
            if n == 0 {
                break;
            }
            total += n;
        }
        if total < to_read {
            // Short read inside the adopted size: the source shrank or was
            // rewritten during the read. Never cache a torn chunk.
            return Err(AppError::resource_status_error("source_changed", true));
        }
        buf.truncate(total);
        self.verify_current_baseline()?;
        if self.content_epoch.load(Ordering::Acquire) != epoch {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        let arc = Arc::new(buf);

        let mut guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        if self.content_epoch.load(Ordering::Acquire) == epoch {
            guard.insert(chunk_idx, Arc::clone(&arc));
        }
        Ok(arc)
    }

    pub fn trim_caches(&self) {
        self.gb_boundaries
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .invalidate();
        self.cache.lock().unwrap_or_else(|p| p.into_inner()).clear();
        self.line_end_unknown
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        self.scroll_cursors
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
    }

    pub(crate) fn read_range(&self, start_byte: u64, len: usize) -> Result<Vec<u8>, AppError> {
        let current_size = self.file_size();
        if start_byte >= current_size || len == 0 {
            return Ok(Vec::new());
        }
        let capped = len.min((current_size - start_byte) as usize);
        let mut out = Vec::with_capacity(capped);
        let mut cursor = start_byte;
        let mut remaining = capped;

        while remaining > 0 {
            let chunk_idx = cursor / (CHUNK_SIZE as u64);
            let in_chunk = (cursor % (CHUNK_SIZE as u64)) as usize;
            let chunk = self.read_chunk(chunk_idx)?;
            if in_chunk >= chunk.len() {
                break;
            }
            let take = remaining.min(chunk.len() - in_chunk);
            out.extend_from_slice(&chunk[in_chunk..in_chunk + take]);
            cursor += take as u64;
            remaining -= take;
        }
        Ok(out)
    }

    fn scan_initial_window(&self) -> Result<(), AppError> {
        self.advance_index_inner(None, Some(INITIAL_SCAN_MAX_BYTES), Some(INITIAL_SCAN_LINES))?;
        Ok(())
    }

    /// Advances the sparse index by at most `max_bytes` (unbounded when `None`),
    /// committing progress after every chunk so cancellation or a budget stop
    /// keeps the work done. Returns `(total_lines_known, complete)`.
    pub fn advance_index(
        &self,
        cancel: &CancelToken,
        max_bytes: Option<u64>,
        stop_at_line: Option<u64>,
    ) -> Result<(u64, bool), AppError> {
        self.advance_index_inner(Some(cancel), max_bytes, stop_at_line)
    }

    fn advance_index_inner(
        &self,
        cancel: Option<&CancelToken>,
        max_bytes: Option<u64>,
        stop_at_line: Option<u64>,
    ) -> Result<(u64, bool), AppError> {
        let (start_pos, generation) = {
            let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            if guard.complete {
                return Ok((guard.total_lines, true));
            }
            (guard.scanned_bytes, guard.generation)
        };
        let mut reader = self.open_observed_reader()?;
        reader
            .seek(SeekFrom::Start(start_pos))
            .map_err(|e| AppError::internal(format!("index scan seek: {e}")))?;
        let mut buf = vec![0u8; 256 * 1024];

        loop {
            if cancel.is_some_and(CancelToken::is_cancelled) {
                break;
            }
            // Snapshot the state this chunk builds on; abort if it moved on.
            let (pos, mut line_count, mut checkpoints, encoding, complete) = {
                let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
                if guard.generation != generation || guard.scanned_bytes < start_pos {
                    return Ok((guard.total_lines, guard.complete));
                }
                (
                    guard.scanned_bytes,
                    guard.total_lines,
                    guard.checkpoints.clone(),
                    guard.encoding.clone(),
                    guard.complete,
                )
            };
            if complete {
                return Ok((line_count, true));
            }
            if stop_at_line.is_some_and(|stop| line_count >= stop) {
                return Ok((line_count, false));
            }
            let file_size = self.file_size();
            if pos >= file_size {
                let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
                if guard.generation == generation && guard.scanned_bytes <= pos {
                    guard.complete = true;
                    return Ok((guard.total_lines, true));
                }
                return Ok((guard.total_lines, guard.complete));
            }
            let budget_left = max_bytes.map(|max| max.saturating_sub(pos - start_pos));
            if budget_left == Some(0) {
                return Ok((line_count, false));
            }
            // The reader is sequential from `start_pos`; if another scan committed
            // further than our read position, resync instead of rereading wrongly.
            let mode = NewlineMode::from_encoding(&encoding);
            // Re-read the pending half unit on an odd short read / append.
            let read_pos = if mode.is_utf16() { pos & !1 } else { pos };
            reader
                .seek(SeekFrom::Start(read_pos))
                .map_err(|e| AppError::internal(format!("index scan seek: {e}")))?;
            let want = ((file_size - read_pos) as usize).min(buf.len()).min(
                budget_left
                    .unwrap_or(u64::MAX)
                    .saturating_add(pos - read_pos) as usize,
            );
            let mut n = reader
                .read(&mut buf[..want])
                .map_err(|e| AppError::internal(format!("index scan read: {e}")))?;
            if n == 1 && read_pos < pos {
                reader
                    .read_exact(&mut buf[1..2])
                    .map_err(|_| AppError::resource_status_error("source_changed", true))?;
                n = 2;
            }
            if n == 0 {
                return Err(AppError::resource_status_error("source_changed", true));
            }
            let known_size = file_size.max(read_pos + n as u64);
            let mut trailing_nl_at_end = false;
            for_each_newline_in_block(&buf[..n], read_pos, mode, |next_line_start| {
                if next_line_start < known_size {
                    line_count += 1;
                    let line_index = line_count - 1;
                    let (last_line, last_off) = *checkpoints.last().unwrap_or(&(0, 0));
                    if line_index - last_line >= SPARSE_STRIDE as u64
                        || next_line_start - last_off >= CHECKPOINT_MAX_BYTES
                    {
                        Arc::make_mut(&mut checkpoints).push((line_index, next_line_start));
                    }
                } else if next_line_start == read_pos + n as u64 {
                    trailing_nl_at_end = true;
                }
            });
            let new_pos = read_pos + n as u64;
            // In-place rewrite during a long scan: discard this chunk's
            // progress instead of committing new bytes into the old index.
            self.verify_current_baseline()?;
            let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            if guard.generation != generation || guard.scanned_bytes > new_pos {
                return Ok((guard.total_lines, guard.complete));
            }
            let latest_file_size = self.file_size();
            if trailing_nl_at_end && new_pos < latest_file_size {
                line_count += 1;
                let line_index = line_count - 1;
                let (last_line, last_off) = *checkpoints.last().unwrap_or(&(0, 0));
                if line_index - last_line >= SPARSE_STRIDE as u64
                    || new_pos - last_off >= CHECKPOINT_MAX_BYTES
                {
                    Arc::make_mut(&mut checkpoints).push((line_index, new_pos));
                }
            }
            let now_complete = new_pos >= latest_file_size;
            // The initial scan already read and verified the first chunk.
            // Seed the viewport cache so line-ending detection and first paint
            // do not each need a new reader for the same bytes.
            if read_pos == 0 && n >= CHUNK_SIZE {
                self.cache
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .insert(0, Arc::new(buf[..CHUNK_SIZE].to_vec()));
            }
            guard.checkpoints = checkpoints;
            guard.total_lines = line_count;
            guard.scanned_bytes = new_pos;
            guard.complete = now_complete;
            if now_complete {
                return Ok((line_count, true));
            }
        }
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        Ok((guard.total_lines, guard.complete))
    }

    /// Bounded synchronous index segment for viewport-style callers that have no
    /// cancellation channel; the byte budget is the bound.
    pub fn advance_index_bounded(
        &self,
        max_bytes: u64,
        stop_at_line: Option<u64>,
    ) -> Result<(u64, bool), AppError> {
        self.advance_index_inner(None, Some(max_bytes), stop_at_line)
    }

    pub fn complete_background_index(&self, cancel: &CancelToken) -> Result<u64, AppError> {
        Ok(self.advance_index(cancel, None, None)?.0)
    }

    /// Indexes appended bytes, bounded by `max_bytes` / `cancel`; progress is
    /// committed per chunk and `complete` reports whether the new EOF was reached.
    pub fn sync_appended_bounded(
        &self,
        new_size: u64,
        max_bytes: u64,
    ) -> Result<(u64, bool), AppError> {
        let old_size = self.file_size();
        if new_size <= old_size {
            let (old_total, complete, _) = self.snapshot_stats();
            if !complete {
                let (total, complete) = self.advance_index_bounded(max_bytes, None)?;
                return Ok((total.saturating_sub(old_total), complete));
            }
            return Ok((0, complete));
        }
        let old_total = self.snapshot_stats().0;
        // Pure append keeps checkpoints/cache; a sampled-prefix rewrite or
        // identity change fails closed for the caller to reset.
        let _adopted = self.adopt_append(new_size)?;
        let (total, complete) = self.advance_index_bounded(max_bytes, None)?;
        Ok((total.saturating_sub(old_total), complete))
    }

    /// Resets the index for rotated/truncated content and scans only the bounded
    /// initial window; the rest is background work. Returns known total lines.
    pub fn reset_for_new_size(&self, new_size: u64) -> Result<u64, AppError> {
        self.capture_source_baseline(new_size);
        self.restart_index(new_size);
        self.scan_initial_window()?;
        Ok(self.snapshot_stats().0)
    }

    fn restart_index(&self, new_size: u64) {
        self.bump_content_epoch();
        {
            let mut cache_guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            cache_guard.clear();
        }
        self.file_size.store(new_size, Ordering::Release);
        {
            let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            guard.checkpoints = Arc::new(vec![(0, 0)]);
            guard.total_lines = 1;
            guard.scanned_bytes = 0;
            guard.complete = false;
            guard.generation += 1;
            self.gb_boundaries
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .invalidate();
        }
    }

    fn checkpoint_for_line(checkpoints: &[(u64, u64)], target_line: u64) -> (u64, u64) {
        let idx = checkpoints.partition_point(|&(line, _)| line <= target_line);
        if idx == 0 {
            (0, 0)
        } else {
            checkpoints[idx - 1]
        }
    }

    fn checkpoint_offset(checkpoints: &[(u64, u64)], line: u64) -> Option<u64> {
        checkpoints
            .binary_search_by_key(&line, |&(l, _)| l)
            .ok()
            .map(|i| checkpoints[i].1)
    }

    /// Best known start at or before `target_line`: nearest checkpoint or
    /// a recent scroll cursor, whichever is closer.
    fn best_start_for_line(&self, checkpoints: &[(u64, u64)], target_line: u64) -> (u64, u64) {
        let (mut best_line, mut best_offset) = Self::checkpoint_for_line(checkpoints, target_line);
        let generation = self.index_generation();
        let epoch = self.content_epoch.load(Ordering::Acquire);
        let guard = self
            .scroll_cursors
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        for &(gen, ep, line, offset) in guard.iter() {
            if gen == generation && ep == epoch && line <= target_line && line > best_line {
                best_line = line;
                best_offset = offset;
            }
        }
        (best_line, best_offset)
    }

    fn remember_scroll_cursor(&self, line: u64, offset: u64) {
        let generation = self.index_generation();
        let epoch = self.content_epoch.load(Ordering::Acquire);
        let mut guard = self
            .scroll_cursors
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard.retain(|&(gen, ep, l, _)| gen == generation && ep == epoch && l != line);
        guard.push((generation, epoch, line, offset));
        if guard.len() > 8 {
            guard.remove(0);
        }
    }

    pub fn line_start_offset(&self, target_line: u64) -> Result<u64, AppError> {
        self.line_start_offset_inner(target_line, None)
    }

    fn line_start_offset_inner(
        &self,
        target_line: u64,
        cancel: Option<&CancelToken>,
    ) -> Result<u64, AppError> {
        let (checkpoints, total_lines, _, encoding) = self.snapshot_checkpoints();
        if total_lines == 0 || target_line == 0 {
            return Ok(0);
        }
        let clamped = target_line.min(total_lines.saturating_sub(1));
        let (mut cur_line, mut cur_offset) = self.best_start_for_line(&checkpoints, clamped);
        let mode = NewlineMode::from_encoding(&encoding);
        let mut budget = CALL_SCAN_BUDGET;
        while cur_line < clamped {
            match self.find_line_end_inner(cur_offset, mode, &mut budget, cancel)? {
                Some(next) => {
                    cur_offset = next;
                    cur_line += 1;
                }
                None => {
                    return Err(AppError::internal(
                        "line offset beyond bounded scan budget; indexing incomplete",
                    ));
                }
            }
        }
        self.remember_scroll_cursor(clamped, cur_offset);
        Ok(cur_offset)
    }

    /// Switches encoding and rescans only the bounded initial window; returns
    /// `(known_total_lines, indexing_complete)`.
    pub fn set_encoding(&self, encoding: String) -> Result<(u64, bool), AppError> {
        self.bump_content_epoch();
        {
            let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            guard.encoding = encoding;
            guard.checkpoints = Arc::new(vec![(0, 0)]);
            guard.total_lines = 1;
            guard.scanned_bytes = 0;
            guard.complete = false;
            guard.generation += 1;
            self.gb_boundaries
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .invalidate();
        }
        self.scan_initial_window()?;
        let (total, complete, _) = self.snapshot_stats();
        Ok((total, complete))
    }

    pub fn snapshot_stats(&self) -> (u64, bool, String) {
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        (guard.total_lines, guard.complete, guard.encoding.clone())
    }

    pub fn line_ending(&self) -> TextLineEnding {
        let (_, _, encoding) = self.snapshot_stats();
        match self.read_chunk(0) {
            Ok(chunk) => detect_line_ending(&chunk, &encoding),
            Err(_) => TextLineEnding::None,
        }
    }

    /// `(total_lines_known, complete, scanned_bytes)` for progress reporting.
    pub fn snapshot_progress(&self) -> (u64, bool, u64) {
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        (guard.total_lines, guard.complete, guard.scanned_bytes)
    }

    pub fn snapshot_checkpoints(&self) -> (Checkpoints, u64, bool, String) {
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.checkpoints.clone(),
            guard.total_lines,
            guard.complete,
            guard.encoding.clone(),
        )
    }

    /// LOG-22: estimated total lines from line-density samples spread
    /// across the whole file (not just the indexed prefix, whose density
    /// may not represent the tail). `None` when indexing is complete
    /// (the exact total is authoritative) or the file is too small to
    /// sample. One observed reader samples all four quarters without
    /// evicting the visible lines from the chunk cache.
    pub fn estimated_total_lines(&self) -> Option<LineEstimate> {
        let (total_lines, complete, encoding) = self.snapshot_stats();
        if complete {
            return None;
        }
        let file_size = self.file_size();
        if file_size < 256 * 1024 {
            return None;
        }
        let generation = self.index_generation();
        let epoch = self.content_epoch.load(Ordering::Acquire);
        if let Some((gen, ep, size, estimate)) = *self
            .estimate_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
        {
            if gen == generation && ep == epoch && size == file_size {
                return Some(estimate);
            }
        }
        let mode = NewlineMode::from_encoding(&encoding);
        let window = (1024 * 1024u64).min(file_size / 4) as usize;
        let mut reader = self.open_observed_reader().ok()?;
        let mut bytes = vec![0; window];
        let mut densities = [0.0; 4];
        for quarter in 0..4u64 {
            let start = (file_size / 4).saturating_mul(quarter);
            let start = if mode.is_utf16() { start & !1 } else { start };
            reader.seek(SeekFrom::Start(start)).ok()?;
            reader.read_exact(&mut bytes).ok()?;
            let newlines = if mode.is_utf16() {
                let mut count = 0;
                for_each_newline_in_block(&bytes, start, mode, |_| count += 1);
                count
            } else {
                memchr::memchr_iter(b'\n', &bytes).count()
            };
            if newlines == 0 {
                break;
            }
            densities[quarter as usize] = newlines as f64 / window as f64;
        }
        self.verify_current_baseline().ok()?;
        if self.content_epoch.load(Ordering::Acquire) != epoch
            || self.index_generation() != generation
            || self.file_size() != file_size
        {
            return None;
        }
        if densities.contains(&0.0) {
            // CR-only or huge-line region: fall back to locating without a preview.
            let estimate = LineEstimate {
                estimated_total_lines: total_lines,
                confident: false,
            };
            *self
                .estimate_cache
                .lock()
                .unwrap_or_else(|p| p.into_inner()) =
                Some((generation, epoch, file_size, estimate));
            return Some(estimate);
        }
        let mean = densities.iter().sum::<f64>() / densities.len() as f64;
        if mean <= 0.0 {
            return None;
        }
        let variance = densities
            .iter()
            .map(|d| (d - mean) * (d - mean))
            .sum::<f64>()
            / densities.len() as f64;
        let cv = variance.sqrt() / mean;
        let estimated = ((file_size as f64 * mean).round() as u64).max(total_lines);
        let estimate = LineEstimate {
            estimated_total_lines: estimated,
            // Density varying more than ~35% across quarters means an
            // approximate row could be far from the requested line;
            // show locating instead of misleading rows.
            confident: cv <= 0.35,
        };
        *self
            .estimate_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some((generation, epoch, file_size, estimate));
        Some(estimate)
    }

    /// LOG-22: approximate viewport for a deep jump beyond the indexed
    /// prefix. The byte offset is estimated proportionally from the
    /// sampled total, aligned forward to a line start, and rows are
    /// numbered from the requested line (estimated numbering; the caller
    /// flags the response approximate + locating until the formal index
    /// catches up and an exact read replaces it). Returns `None` when
    /// the estimate is not confident or the target is past the estimate.
    pub fn read_viewport_estimated(
        &self,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<Option<(Vec<TextLineSlice>, u64)>, AppError> {
        let (checkpoints, total_lines, complete, encoding) = self.snapshot_checkpoints();
        if complete || start_line < total_lines || line_count == 0 {
            return Ok(None);
        }
        let Some(estimate) = self.estimated_total_lines() else {
            return Ok(None);
        };
        if !estimate.confident || start_line >= estimate.estimated_total_lines {
            return Ok(None);
        }
        let file_size = self.file_size();
        let approx_offset = ((file_size as u128 * start_line as u128)
            / estimate.estimated_total_lines.max(1) as u128) as u64;
        let mode = NewlineMode::from_encoding(&encoding);
        // Align forward to the next line start (bounded; a huge line
        // spanning the whole budget falls back to locating-only).
        let mut budget = 1024 * 1024u64;
        let aligned = if approx_offset == 0 {
            Some(0)
        } else {
            match self.find_line_end(approx_offset, mode, &mut budget)? {
                Some(next) if next < file_size => Some(next),
                _ => None,
            }
        };
        let Some(mut cur_offset) = aligned else {
            return Ok(None);
        };
        // Temporary checkpoint, kept apart from the formal index.
        *self
            .temp_checkpoint
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = Some((
            self.index_generation(),
            self.content_epoch.load(Ordering::Acquire),
            start_line,
            cur_offset,
        ));
        let mut scan_budget = CALL_SCAN_BUDGET;
        let mut out = Vec::with_capacity(line_count);
        let mut cur_line = start_line;
        for _ in 0..line_count {
            if cur_offset >= file_size {
                break;
            }
            let (slice, next_offset) = self.read_line_slice(
                cur_offset,
                cur_line,
                col_start,
                max_cols,
                &encoding,
                &checkpoints,
                &mut scan_budget,
            )?;
            out.push(slice);
            match next_offset {
                Some(next) => {
                    cur_offset = next;
                    cur_line += 1;
                }
                None => break,
            }
        }
        if out.is_empty() {
            return Ok(None);
        }
        Ok(Some((out, estimate.estimated_total_lines)))
    }

    /// Drops LOG-22 temporary estimate state once the formal index is
    /// complete; called by session paths that observe completion.
    pub fn discard_estimate_state(&self) {
        *self
            .estimate_cache
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
        *self
            .temp_checkpoint
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
    }

    /// Scans from `from` for the next line start, spending at most `budget` bytes
    /// (decremented by what was scanned). `None` when the budget runs out first.
    fn find_line_end(
        &self,
        from: u64,
        mode: NewlineMode,
        budget: &mut u64,
    ) -> Result<Option<u64>, AppError> {
        self.find_line_end_inner(from, mode, budget, None)
    }

    fn find_line_end_inner(
        &self,
        from: u64,
        mode: NewlineMode,
        budget: &mut u64,
        cancel: Option<&CancelToken>,
    ) -> Result<Option<u64>, AppError> {
        let current_size = self.file_size();
        let mut pos = from;
        while pos < current_size {
            if let Some(token) = cancel {
                check_reveal_cancel(token)?;
            }
            if *budget == 0 {
                return Ok(None);
            }
            let chunk_idx = pos / (CHUNK_SIZE as u64);
            let in_chunk = (pos % (CHUNK_SIZE as u64)) as usize;
            let chunk = self.read_chunk(chunk_idx)?;
            if in_chunk >= chunk.len() {
                break;
            }
            let avail = chunk.len() - in_chunk;
            let scan_len = avail.min(*budget as usize);
            let slice = &chunk[in_chunk..in_chunk + scan_len];
            let found = if !mode.is_utf16() {
                memchr::memchr(b'\n', slice).map(|rel| rel + 1)
            } else {
                let align = (pos % 2) as usize;
                find_utf16_newline(slice, mode == NewlineMode::Utf16Be, align, align).map(|i| i + 2)
            };
            if let Some(rel_end) = found {
                *budget -= rel_end as u64;
                return Ok(Some(pos + rel_end as u64));
            }
            *budget -= scan_len as u64;
            pos += scan_len as u64;
            if scan_len < avail {
                return Ok(None);
            }
        }
        Ok(Some(current_size))
    }

    fn line_end_unknown_lower_bound(&self, offset: u64) -> Option<u64> {
        let epoch = self.content_epoch.load(Ordering::Acquire);
        let guard = self
            .line_end_unknown
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        guard
            .get(&offset)
            .and_then(|&(lower, cached_epoch)| (cached_epoch == epoch).then_some(lower))
    }

    fn remember_line_end_unknown(&self, offset: u64, lower_bound_total: u64) {
        let epoch = self.content_epoch.load(Ordering::Acquire);
        let mut guard = self
            .line_end_unknown
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.len() >= 128 && !guard.contains_key(&offset) {
            guard.clear();
        }
        guard.insert(offset, (lower_bound_total, epoch));
    }

    /// Reads one line slice at a known byte offset without scanning to the end of
    /// a huge line: the text window is bounded by the requested columns and the
    /// exact line length is only resolved within the shared scan budget (or from
    /// a checkpoint for the next line). Returns the slice and the next line's
    /// offset when known.
    #[allow(clippy::too_many_arguments)]
    fn read_line_slice(
        &self,
        offset: u64,
        line_number: u64,
        col_start: usize,
        max_cols: usize,
        encoding: &str,
        checkpoints: &[(u64, u64)],
        scan_budget: &mut u64,
    ) -> Result<(TextLineSlice, Option<u64>), AppError> {
        let mode = NewlineMode::from_encoding(encoding);
        let file_size = self.file_size();
        let window_len = col_window_bytes(col_start, max_cols);
        let bytes = self.read_line_window(offset, window_len, mode, file_size)?;
        let window_end = offset + bytes.len() as u64;

        // Locate the line end inside the window first.
        let nl_in_window = find_newline_in(&bytes, mode);
        let (next_offset, exact_total, content_len) = if let Some((nl_pos, nl_len)) = nl_in_window {
            let next = offset + (nl_pos + nl_len) as u64;
            (Some(next), Some(next - offset), nl_pos)
        } else if window_end >= file_size {
            (Some(file_size), Some(file_size - offset), bytes.len())
        } else if let Some(cp_next) = Self::checkpoint_offset(checkpoints, line_number + 1) {
            (Some(cp_next), Some(cp_next - offset), bytes.len())
        } else if self.line_end_unknown_lower_bound(offset).is_some() {
            // Known-unknown: do not rescan the huge line every frame.
            (None, None, bytes.len())
        } else {
            let mut line_budget = (*scan_budget).min(LINE_END_SCAN_BUDGET);
            let before = line_budget;
            let found = self.find_line_end(window_end, mode, &mut line_budget)?;
            *scan_budget -= before - line_budget;
            match found {
                Some(next) => (Some(next), Some(next - offset), bytes.len()),
                None => {
                    let lower = (window_end - offset) + (before - line_budget);
                    self.remember_line_end_unknown(offset, lower);
                    (None, None, bytes.len())
                }
            }
        };

        let content = trim_line_end(&bytes, 0, content_len, encoding);
        let total_line_bytes = exact_total.unwrap_or_else(|| {
            self.line_end_unknown_lower_bound(offset)
                .unwrap_or(window_end - offset + LINE_END_SCAN_BUDGET)
        });
        let mut slice = slice_line_columns(
            line_number,
            offset,
            &bytes[..content],
            encoding,
            line_number == 0,
            col_start,
            max_cols,
            total_line_bytes,
        );
        slice.line_bytes_exact = exact_total.is_some();
        if exact_total.is_none()
            || next_offset.is_some_and(|next| next > window_end && col_start <= MAX_COL_START)
        {
            // The line continues past the decoded window.
            slice.truncated = true;
        }
        Ok((slice, next_offset))
    }

    /// Zero-copy line window (LOG-10 slice 3): probe the cached chunk
    /// holding `offset` first. Short lines borrow that chunk slice; only
    /// a line crossing the chunk boundary copies, bounded by the newline
    /// position or the requested window length.
    fn read_line_window(
        &self,
        offset: u64,
        window_len: usize,
        mode: NewlineMode,
        file_size: u64,
    ) -> Result<LineWindow, AppError> {
        if offset >= file_size || window_len == 0 {
            return Ok(LineWindow::Owned(Vec::new()));
        }
        let chunk_idx = offset / (CHUNK_SIZE as u64);
        let in_chunk = (offset % (CHUNK_SIZE as u64)) as usize;
        let chunk = self.read_chunk(chunk_idx)?;
        if in_chunk >= chunk.len() {
            return Ok(LineWindow::Owned(Vec::new()));
        }
        let avail = (chunk.len() - in_chunk).min(window_len);
        let probe = &chunk[in_chunk..in_chunk + avail];
        if find_newline_in(probe, mode).is_some()
            || avail == window_len
            || offset + avail as u64 >= file_size
        {
            return Ok(LineWindow::Borrowed {
                chunk,
                start: in_chunk,
                end: in_chunk + avail,
            });
        }
        // The line continues past this chunk. Search following chunks for
        // the newline within the window before copying anything.
        let window_end = offset + window_len as u64;
        let mut pos = offset + avail as u64;
        while pos < window_end.min(file_size) {
            let next_idx = pos / (CHUNK_SIZE as u64);
            let next_in = (pos % (CHUNK_SIZE as u64)) as usize;
            let next_chunk = self.read_chunk(next_idx)?;
            if next_in >= next_chunk.len() {
                break;
            }
            let take = (next_chunk.len() - next_in).min((window_end - pos) as usize);
            if let Some((nl_pos, nl_len)) =
                find_newline_in(&next_chunk[next_in..next_in + take], mode)
            {
                let line_len = (pos - offset) as usize + nl_pos + nl_len;
                return Ok(LineWindow::Owned(self.read_range(offset, line_len)?));
            }
            pos += take as u64;
        }
        Ok(LineWindow::Owned(self.read_range(offset, window_len)?))
    }

    pub fn read_full_line(
        &self,
        line_number: u64,
        max_bytes: usize,
    ) -> Result<Option<TextLineSlice>, AppError> {
        let (checkpoints, total_lines, _, encoding) = self.snapshot_checkpoints();
        if line_number >= total_lines {
            return Ok(None);
        }
        let budget = max_bytes.clamp(4 * 1024, 4 * 1024 * 1024);
        let cur_offset = self.line_start_offset(line_number)?;
        let current_size = self.file_size();
        if cur_offset >= current_size {
            return Ok(None);
        }
        let mode = NewlineMode::from_encoding(&encoding);
        let bytes = self.read_range(cur_offset, budget)?;
        let window_end = cur_offset + bytes.len() as u64;
        let (next_offset, exact) = if let Some((nl_pos, nl_len)) = find_newline_in(&bytes, mode) {
            (Some(cur_offset + (nl_pos + nl_len) as u64), true)
        } else if window_end >= current_size {
            (Some(current_size), true)
        } else if let Some(cp_next) = Self::checkpoint_offset(&checkpoints, line_number + 1) {
            (Some(cp_next), true)
        } else if self.line_end_unknown_lower_bound(cur_offset).is_some() {
            (None, false)
        } else {
            let mut scan_budget = LINE_END_SCAN_BUDGET;
            let before = scan_budget;
            match self.find_line_end(window_end, mode, &mut scan_budget)? {
                Some(next) => (Some(next), true),
                None => {
                    let lower = (window_end - cur_offset) + (before - scan_budget);
                    self.remember_line_end_unknown(cur_offset, lower);
                    (None, false)
                }
            }
        };
        let content_end = match next_offset {
            Some(next) if next <= window_end => {
                let raw_end = (next - cur_offset) as usize;
                trim_line_end(&bytes, 0, raw_end, &encoding)
            }
            _ => bytes.len(),
        };
        let text = decode_bytes(&bytes[..content_end], &encoding, line_number == 0);
        let total_line_bytes = next_offset
            .map(|next| next - cur_offset)
            .unwrap_or_else(|| {
                self.line_end_unknown_lower_bound(cur_offset)
                    .unwrap_or(window_end - cur_offset + LINE_END_SCAN_BUDGET)
            });
        Ok(Some(TextLineSlice {
            line_number,
            byte_offset: cur_offset,
            text,
            truncated: next_offset.is_none_or(|next| next > window_end),
            total_line_bytes,
            line_bytes_exact: exact,
            clipped_start: false,
            highlight_range: None,
        }))
    }

    pub fn read_line_around_byte(
        &self,
        line_number: u64,
        max_bytes: usize,
        around_byte: u64,
        around_end_byte: Option<u64>,
    ) -> Result<Option<TextLineSlice>, AppError> {
        self.reveal_cancellable(
            line_number,
            max_bytes,
            around_byte,
            around_end_byte,
            &CancelToken::new(),
        )
    }

    pub(crate) fn reveal_cancellable(
        &self,
        line_number: u64,
        max_bytes: usize,
        around_byte: u64,
        around_end_byte: Option<u64>,
        cancel: &CancelToken,
    ) -> Result<Option<TextLineSlice>, AppError> {
        check_reveal_cancel(cancel)?;
        let epoch = self
            .gb_boundaries
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .epoch;
        let (total_lines, _, encoding) = self.snapshot_stats();
        if line_number >= total_lines {
            return Ok(None);
        }
        let current_size = self.file_size();
        let line_start = self.line_start_offset_inner(line_number, Some(cancel))?;
        if line_start >= current_size {
            return Ok(None);
        }
        let mode = NewlineMode::from_encoding(&encoding);
        let budget = max_bytes.clamp(4 * 1024, MAX_AROUND_WINDOW_BYTES as usize) as u64;
        let hit_start = around_byte.clamp(line_start, current_size);
        let hit_end = around_end_byte
            .unwrap_or(hit_start)
            .clamp(hit_start, current_size);
        if is_gb_multibyte(resolve_encoding(&encoding)) {
            // One seekable reader per call, no displacement of the viewport's chunk LRU.
            let mut reader = self.open_observed_reader()?;
            return GbReveal {
                line: line_number,
                line_start,
                limit: current_size,
                exact_line_end: false,
                budget,
                hit: [hit_start, hit_end],
                encoding: &encoding,
                epoch,
            }
            .read(&self.gb_boundaries, cancel, |pos, n| {
                reader
                    .seek(SeekFrom::Start(pos))
                    .map_err(|e| AppError::internal(format!("reveal seek: {e}")))?;
                let mut bytes = vec![0; n];
                reader
                    .read_exact(&mut bytes)
                    .map_err(|e| AppError::internal(format!("reveal read: {e}")))?;
                Ok(Cow::Owned(bytes))
            });
        }
        let raw_win_start = align_window_start(
            hit_start.saturating_sub(budget / 2).max(line_start),
            line_start,
            mode,
        );
        let read_len = around_window_end(raw_win_start, budget, hit_end)
            .min(current_size)
            .saturating_sub(raw_win_start) as usize;
        let bytes = self.read_range(raw_win_start, read_len)?;
        let hit_rel = hit_start.saturating_sub(raw_win_start) as usize;
        // Clamp left boundary after any newline preceding hit_start (defensive against stale offsets).
        let left_trim = find_last_newline_before(&bytes, hit_rel.min(bytes.len()), mode);
        let adj_win_start = raw_win_start + left_trim as u64;
        let after_left = &bytes[left_trim..];
        let (content_len, clipped_end) = match find_newline_in(after_left, mode) {
            Some((nl_pos, _)) => (trim_line_end(after_left, 0, nl_pos, &encoding), false),
            None => {
                let reached_eof = adj_win_start + after_left.len() as u64 >= current_size;
                let trimmed = if reached_eof {
                    trim_line_end(after_left, 0, after_left.len(), &encoding)
                } else {
                    after_left.len()
                };
                (trimmed, !reached_eof)
            }
        };
        let total_line_bytes = adj_win_start
            .saturating_add(content_len as u64)
            .saturating_sub(line_start);
        Ok(Some(build_around_byte_slice(
            line_number,
            line_start,
            adj_win_start,
            &after_left[..content_len],
            &encoding,
            adj_win_start == 0 && line_number == 0,
            clipped_end,
            total_line_bytes,
            !clipped_end,
            hit_start,
            hit_end,
        )))
    }

    pub fn read_viewport(
        &self,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        let (checkpoints, total_lines, complete, encoding) = self.snapshot_checkpoints();
        if total_lines == 0 || line_count == 0 {
            return Ok(Vec::new());
        }
        if start_line >= total_lines && !complete {
            // Beyond the indexed prefix: the caller reports scanning state
            // instead of blocking on a full index build.
            return Ok(Vec::new());
        }
        let target_start = if complete {
            start_line.min(total_lines.saturating_sub(1))
        } else {
            start_line
        };
        let (mut cur_line, mut cur_offset) = self.best_start_for_line(&checkpoints, target_start);
        let mode = NewlineMode::from_encoding(&encoding);
        let current_size = self.file_size();
        let mut scan_budget = CALL_SCAN_BUDGET;
        while cur_line < target_start && cur_offset < current_size {
            match self.find_line_end(cur_offset, mode, &mut scan_budget)? {
                Some(next) => {
                    cur_offset = next;
                    cur_line += 1;
                }
                None => return Ok(Vec::new()),
            }
        }

        self.remember_scroll_cursor(target_start, cur_offset);
        let mut out = Vec::with_capacity(line_count);
        for _ in 0..line_count {
            if cur_offset >= current_size || cur_line >= total_lines {
                break;
            }
            let (slice, next_offset) = self.read_line_slice(
                cur_offset,
                cur_line,
                col_start,
                max_cols,
                &encoding,
                &checkpoints,
                &mut scan_budget,
            )?;
            out.push(slice);
            match next_offset.or_else(|| Self::checkpoint_offset(&checkpoints, cur_line + 1)) {
                Some(next) => {
                    cur_offset = next;
                    cur_line += 1;
                }
                None => break,
            }
        }
        self.remember_scroll_cursor(cur_line, cur_offset);
        Ok(out)
    }

    pub fn read_lines_by_numbers(
        &self,
        line_numbers: &[u64],
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        let (checkpoints, total_lines, _, encoding) = self.snapshot_checkpoints();
        if total_lines == 0 || line_numbers.is_empty() {
            return Ok(Vec::new());
        }
        let current_size = self.file_size();
        let mode = NewlineMode::from_encoding(&encoding);
        let mut scan_budget = CALL_SCAN_BUDGET;
        let mut out = Vec::with_capacity(line_numbers.len());
        let mut cur_line = 0u64;
        let mut cur_offset = 0u64;

        for &target_line in line_numbers {
            if target_line >= total_lines {
                continue;
            }
            let (cp_line, cp_offset) = self.best_start_for_line(&checkpoints, target_line);
            if target_line < cur_line || cp_line > cur_line {
                cur_line = cp_line;
                cur_offset = cp_offset;
            }
            let mut reachable = true;
            while cur_line < target_line && cur_offset < current_size {
                match self.find_line_end(cur_offset, mode, &mut scan_budget)? {
                    Some(next) => {
                        cur_offset = next;
                        cur_line += 1;
                    }
                    None => {
                        reachable = false;
                        break;
                    }
                }
            }
            if !reachable || cur_offset >= current_size {
                continue;
            }
            let (slice, next_offset) = self.read_line_slice(
                cur_offset,
                cur_line,
                col_start,
                max_cols,
                &encoding,
                &checkpoints,
                &mut scan_budget,
            )?;
            out.push(slice);
            match next_offset.or_else(|| Self::checkpoint_offset(&checkpoints, cur_line + 1)) {
                Some(next) => {
                    cur_offset = next;
                    cur_line += 1;
                }
                None => {
                    // Force the next target to re-seek from its checkpoint.
                    cur_line = u64::MAX;
                }
            }
        }
        Ok(out)
    }

    /// Reads lines directly by `(line_number, byte_offset)` pairs without waiting
    /// for sparse index completion; each line read is window-bounded.
    pub fn read_lines_at_offsets(
        &self,
        items: &[(u64, u64)],
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let (checkpoints, _, _, encoding) = self.snapshot_checkpoints();
        let current_size = self.file_size();
        let mut scan_budget = CALL_SCAN_BUDGET;
        let mut out = Vec::with_capacity(items.len());
        for &(line_number, byte_offset) in items {
            if byte_offset >= current_size {
                continue;
            }
            let (slice, _) = self.read_line_slice(
                byte_offset,
                line_number,
                col_start,
                max_cols,
                &encoding,
                &checkpoints,
                &mut scan_budget,
            )?;
            out.push(slice);
        }
        Ok(out)
    }

    pub fn file_size(&self) -> u64 {
        self.file_size.load(Ordering::Acquire)
    }

    /// Reads tail bytes strictly from in-memory state (`tail_snapshot` or cached LRU chunks).
    /// Returns `Ok(None)` on cache miss instead of reopening the file by address, preventing
    /// a rotated/replaced file from being compared against itself.
    pub fn read_cached_tail(&self, start: u64, len: usize) -> Result<Option<Vec<u8>>, AppError> {
        if len == 0 {
            return Ok(Some(Vec::new()));
        }
        let end = start.saturating_add(len as u64);
        {
            let snap = self.tail_snapshot.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((snap_end, ref bytes)) = *snap {
                let snap_start = snap_end.saturating_sub(bytes.len() as u64);
                if start >= snap_start && end <= snap_end {
                    let s = (start - snap_start) as usize;
                    let e = (end - snap_start) as usize;
                    return Ok(Some(bytes[s..e].to_vec()));
                }
            }
        }
        let mut out = Vec::with_capacity(len);
        let mut cursor = start;
        let mut remaining = len;
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        while remaining > 0 {
            let chunk_idx = cursor / (CHUNK_SIZE as u64);
            let in_chunk = (cursor % (CHUNK_SIZE as u64)) as usize;
            let Some(chunk) = cache.get(chunk_idx) else {
                return Ok(None);
            };
            if in_chunk >= chunk.len() {
                break;
            }
            let take = remaining.min(chunk.len() - in_chunk);
            out.extend_from_slice(&chunk[in_chunk..in_chunk + take]);
            cursor += take as u64;
            remaining -= take;
        }
        if out.len() != len {
            return Ok(None);
        }
        Ok(Some(out))
    }

    pub fn handle(&self) -> &Arc<dyn ResourceHandle> {
        &self.handle
    }

    /// A handle whose every reopen is verified against the adopted baseline.
    /// Search/find/insights must use this instead of the raw handle, or a
    /// same-size replacement would be searched as if it were the old document.
    pub fn verified_handle(self: &Arc<Self>) -> Arc<dyn ResourceHandle> {
        Arc::new(VerifiedTextHandle {
            storage: Arc::clone(self),
        })
    }
}

struct VerifiedTextHandle {
    storage: Arc<LargeTextStorage>,
}

impl ResourceHandle for VerifiedTextHandle {
    fn uri(&self) -> &omniview_core::ResourceUri {
        self.storage.handle.uri()
    }
    fn try_local_path(&self) -> Option<&std::path::Path> {
        None
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.storage.file_size())
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        Ok(self.storage.open_observed_reader()?)
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        self.storage.open_observed_reader()
    }
    fn observe_status(&self, cancel: &CancelToken) -> Result<ResourceObservation, AppError> {
        self.storage.handle.observe_status(cancel)
    }
    fn open_seekable_reader_observed(
        &self,
        cancel: &CancelToken,
    ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
        let reader = self.storage.open_observed_reader()?;
        let obs = self.storage.handle.observe_status(cancel)?;
        Ok((reader, obs))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum NewlineMode {
    Byte,
    Utf16Le,
    Utf16Be,
}

impl NewlineMode {
    pub fn from_encoding(encoding: &str) -> Self {
        if encoding.eq_ignore_ascii_case("UTF-16LE") {
            Self::Utf16Le
        } else if encoding.eq_ignore_ascii_case("UTF-16BE") {
            Self::Utf16Be
        } else {
            Self::Byte
        }
    }

    #[inline]
    pub fn is_utf16(self) -> bool {
        !matches!(self, Self::Byte)
    }

    #[inline]
    pub fn lf_pair(self) -> [u8; 2] {
        match self {
            Self::Utf16Be => [0, b'\n'],
            Self::Utf16Le | Self::Byte => [b'\n', 0],
        }
    }

    #[inline]
    pub fn cr_pair(self) -> [u8; 2] {
        match self {
            Self::Utf16Be => [0, b'\r'],
            Self::Utf16Le | Self::Byte => [b'\r', 0],
        }
    }
}

pub fn is_utf16_encoding(encoding: &str) -> bool {
    NewlineMode::from_encoding(encoding).is_utf16()
}

pub fn detect_line_ending(sample: &[u8], encoding: &str) -> TextLineEnding {
    let mode = NewlineMode::from_encoding(encoding);
    let mut lf_only = 0u64;
    let mut crlf = 0u64;
    if !mode.is_utf16() {
        for pos in memchr::memchr_iter(b'\n', sample) {
            if pos > 0 && sample[pos - 1] == b'\r' {
                crlf += 1;
            } else {
                lf_only += 1;
            }
        }
    } else {
        let cr = mode.cr_pair();
        let mut i = 0usize;
        while let Some(nl) = find_utf16_newline(sample, mode == NewlineMode::Utf16Be, i, 0) {
            if nl >= 2 && sample[nl - 2] == cr[0] && sample[nl - 1] == cr[1] {
                crlf += 1;
            } else {
                lf_only += 1;
            }
            i = nl + 2;
        }
    }
    match (lf_only > 0, crlf > 0) {
        (true, true) => TextLineEnding::Mixed,
        (false, true) => TextLineEnding::Crlf,
        (true, false) => TextLineEnding::Lf,
        (false, false)
            if mode.is_utf16() && sample.as_chunks::<2>().0.contains(&mode.cr_pair()) =>
        {
            TextLineEnding::Cr
        }
        (false, false) if !mode.is_utf16() && sample.contains(&b'\r') => TextLineEnding::Cr,
        (false, false) => TextLineEnding::None,
    }
}

fn ends_with_newline(bytes: &[u8], mode: NewlineMode) -> bool {
    if !mode.is_utf16() {
        bytes.last() == Some(&b'\n')
    } else if bytes.len() >= 2 {
        let lf = mode.lf_pair();
        bytes[bytes.len() - 2] == lf[0] && bytes[bytes.len() - 1] == lf[1]
    } else {
        false
    }
}

fn scan_all_line_offsets(bytes: &[u8], mode: NewlineMode) -> Vec<u64> {
    let mut offsets = vec![0u64];
    for_each_newline_in_block(bytes, 0, mode, |next| {
        if (next as usize) < bytes.len() {
            offsets.push(next);
        }
    });
    offsets
}

fn for_each_newline_in_block(
    block: &[u8],
    base_offset: u64,
    mode: NewlineMode,
    mut on_next_line: impl FnMut(u64),
) {
    if !mode.is_utf16() {
        for i in memchr::memchr_iter(b'\n', block) {
            on_next_line(base_offset + i as u64 + 1);
        }
    } else {
        let mut i = 0;
        while let Some(nl) = find_utf16_newline(block, mode == NewlineMode::Utf16Be, i, 0) {
            on_next_line(base_offset + nl as u64 + 2);
            i = nl + 2;
        }
    }
}

/// `(newline_pos, newline_len)` of the first newline in `bytes`, if any. For
/// UTF-16 the slice is assumed unit-aligned (line starts always are).
fn find_newline_in(bytes: &[u8], mode: NewlineMode) -> Option<(usize, usize)> {
    if !mode.is_utf16() {
        memchr::memchr(b'\n', bytes).map(|pos| (pos, 1))
    } else {
        find_utf16_newline(bytes, mode == NewlineMode::Utf16Be, 0, 0).map(|i| (i, 2))
    }
}

fn find_last_newline_before(bytes: &[u8], limit: usize, mode: NewlineMode) -> usize {
    let slice = &bytes[..limit.min(bytes.len())];
    if !mode.is_utf16() {
        memchr::memrchr(b'\n', slice).map(|p| p + 1).unwrap_or(0)
    } else {
        let mut last = 0usize;
        let mut i = 0usize;
        while let Some(nl) = find_utf16_newline(slice, mode == NewlineMode::Utf16Be, i, 0) {
            last = nl + 2;
            i = nl + 2;
        }
        last
    }
}

fn align_window_start(pos: u64, line_start: u64, mode: NewlineMode) -> u64 {
    let clamped = pos.max(line_start);
    if mode.is_utf16() {
        line_start + ((clamped - line_start) & !1)
    } else {
        clamped
    }
}

fn align_window_end(end: u64, start: u64, mode: NewlineMode) -> u64 {
    let clamped = end.max(start);
    if mode.is_utf16() {
        start + ((clamped - start) & !1)
    } else {
        clamped
    }
}

/// Exclusive end of a hit-centred window that starts at `win_start`: the requested
/// `budget`, extended to `hit_end` so the hit stays visible end to end, but never
/// beyond `MAX_AROUND_WINDOW_BYTES` from the start. Callers still clamp to the line
/// (or file) end.
fn around_window_end(win_start: u64, budget: u64, hit_end: u64) -> u64 {
    win_start
        .saturating_add(budget)
        .max(hit_end)
        .min(win_start.saturating_add(MAX_AROUND_WINDOW_BYTES))
}

#[allow(clippy::too_many_arguments)]
fn build_around_byte_slice(
    line_number: u64,
    line_start: u64,
    raw_win_start: u64,
    raw_slice: &[u8],
    encoding: &str,
    at_file_start: bool,
    clipped_end: bool,
    total_line_bytes: u64,
    line_bytes_exact: bool,
    hit_start: u64,
    hit_end: u64,
) -> TextLineSlice {
    let enc = resolve_encoding(encoding);
    let mode = NewlineMode::from_encoding(encoding);
    let mut trim_lead = 0usize;
    if raw_win_start > line_start {
        if enc == encoding_rs::UTF_8 {
            while trim_lead < raw_slice.len().min(3) && (raw_slice[trim_lead] & 0xC0) == 0x80 {
                trim_lead += 1;
            }
        } else if mode.is_utf16() && raw_slice.len() >= 2 {
            let unit = match mode {
                NewlineMode::Utf16Be => u16::from_be_bytes([raw_slice[0], raw_slice[1]]),
                NewlineMode::Utf16Le | NewlineMode::Byte => {
                    u16::from_le_bytes([raw_slice[0], raw_slice[1]])
                }
            };
            if (0xDC00..=0xDFFF).contains(&unit) {
                trim_lead = 2;
            }
        }
    }
    let effective_start = raw_win_start + trim_lead as u64;
    let mut trimmed = &raw_slice[trim_lead..];
    if clipped_end && enc == encoding_rs::UTF_8 {
        // Avoid trailing incomplete multi-byte UTF-8 sequence when clipped mid-line.
        let mut keep = trimmed.len();
        while keep > 0 && trimmed.len() - keep < 4 {
            if std::str::from_utf8(&trimmed[..keep]).is_ok() {
                break;
            }
            keep -= 1;
        }
        if keep > 0 && std::str::from_utf8(&trimmed[..keep]).is_ok() {
            trimmed = &trimmed[..keep];
        }
    }
    let (decoded, had_errors) = decode_bytes_cow_with_errors(trimmed, enc, at_file_start);
    let text = decoded.into_owned();
    let rel_start = hit_start
        .saturating_sub(effective_start)
        .min(trimmed.len() as u64) as usize;
    let rel_end = hit_end
        .saturating_sub(effective_start)
        .min(trimmed.len() as u64) as usize;
    let highlight_range = if rel_end > rel_start {
        raw_bytes_to_utf16_range(trimmed, enc, had_errors, at_file_start, rel_start, rel_end)
    } else {
        None
    };
    let clipped_start = effective_start > line_start;
    TextLineSlice {
        line_number,
        byte_offset: effective_start,
        text,
        truncated: clipped_start || clipped_end,
        total_line_bytes,
        line_bytes_exact,
        clipped_start,
        highlight_range,
    }
}

fn raw_bytes_to_utf16_range(
    raw: &[u8],
    enc: &'static encoding_rs::Encoding,
    had_errors: bool,
    at_file_start: bool,
    target_start: usize,
    target_end: usize,
) -> Option<[usize; 2]> {
    let bom = if at_file_start {
        if enc == encoding_rs::UTF_8 && raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
            3
        } else if (enc == encoding_rs::UTF_16LE && raw.starts_with(&[0xFF, 0xFE]))
            || (enc == encoding_rs::UTF_16BE && raw.starts_with(&[0xFE, 0xFF]))
        {
            2
        } else {
            0
        }
    } else {
        0
    };
    if enc == encoding_rs::UTF_8 && !had_errors {
        let s = std::str::from_utf8(&raw[bom.min(raw.len())..]).ok()?;
        let adj_start = target_start.saturating_sub(bom).min(s.len());
        let adj_end = target_end.saturating_sub(bom).min(s.len());
        if s.is_char_boundary(adj_start) && s.is_char_boundary(adj_end) {
            let u16_start = s[..adj_start].encode_utf16().count();
            let u16_end = u16_start + s[adj_start..adj_end].encode_utf16().count();
            return Some([u16_start, u16_end]);
        }
    }
    let slice = &raw[bom.min(raw.len())..];
    let adj_start = target_start.saturating_sub(bom).min(slice.len());
    let adj_end = target_end.saturating_sub(bom).min(slice.len());
    // LOG-14: two batch decodes (prefix, then hit span) instead of one
    // decode call per raw byte. Incremental decoding is chunking-invariant;
    // a split sequence at adj_start stays buffered in the decoder exactly
    // as in the per-byte pass, and `last` flushes only at the true end.
    let mut decoder = enc.new_decoder_without_bom_handling();
    let mut buf = String::new();
    if let Some(max) = decoder.max_utf8_buffer_length(adj_end) {
        buf.reserve(max);
    }
    let _ = decoder.decode_to_string(&slice[..adj_start], &mut buf, adj_start == slice.len());
    let start_u16 = buf.encode_utf16().count();
    buf.clear();
    let _ = decoder.decode_to_string(&slice[adj_start..adj_end], &mut buf, adj_end == slice.len());
    let end_u16 = start_u16 + buf.encode_utf16().count();
    if end_u16 > start_u16 {
        Some([start_u16, end_u16])
    } else {
        None
    }
}

fn trim_line_end(bytes: &[u8], start: usize, mut end: usize, encoding: &str) -> usize {
    let mode = NewlineMode::from_encoding(encoding);
    if mode.is_utf16() {
        let lf = mode.lf_pair();
        let cr = mode.cr_pair();
        if end >= start + 2 && bytes[end - 2] == lf[0] && bytes[end - 1] == lf[1] {
            end -= 2;
        }
        if end >= start + 2 && bytes[end - 2] == cr[0] && bytes[end - 1] == cr[1] {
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

/// Raw bytes needed to decode `col_start + max_cols` characters (at most 4 raw
/// bytes per character in every supported encoding), plus slack.
fn col_window_bytes(col_start: usize, max_cols: usize) -> usize {
    let cols = col_start.min(MAX_COL_START) + max_cols.clamp(16, 16_384) + 2;
    cols.saturating_mul(4) + 8
}

#[allow(clippy::too_many_arguments)]
fn slice_line_columns(
    line_number: u64,
    byte_offset: u64,
    line_bytes: &[u8],
    encoding: &str,
    at_file_start: bool,
    col_start: usize,
    max_cols: usize,
    total_line_bytes: u64,
) -> TextLineSlice {
    if col_start > MAX_COL_START {
        return TextLineSlice {
            line_number,
            byte_offset,
            text: String::new(),
            truncated: true,
            total_line_bytes,
            line_bytes_exact: true,
            clipped_start: false,
            highlight_range: None,
        };
    }
    // Decode only the window covering the requested columns, even when the
    // caller handed over the whole line: continuation past 32 KiB is real, but
    // the decode work stays proportional to the request.
    let window_len = col_window_bytes(col_start, max_cols).min(line_bytes.len());
    let decoded = decode_bytes(&line_bytes[..window_len], encoding, at_file_start);
    let safe_max_cols = max_cols.clamp(16, 16_384);
    let mut chars = decoded.chars();
    let mut skipped = 0usize;
    while skipped < col_start {
        if chars.next().is_none() {
            break;
        }
        skipped += 1;
    }

    let mut text = String::new();
    for ch in chars.by_ref().take(safe_max_cols) {
        text.push(ch);
    }
    let has_more_decoded = chars.next().is_some();
    let window_cut = window_len < line_bytes.len();
    let truncated = has_more_decoded || window_cut;
    if truncated && !has_more_decoded && window_cut && text.ends_with('\u{FFFD}') {
        // The window cut a multi-byte character; drop the replacement so the
        // next continuation chunk re-reads that character whole.
        text.pop();
    }

    TextLineSlice {
        line_number,
        byte_offset,
        text,
        truncated,
        total_line_bytes,
        line_bytes_exact: true,
        clipped_start: false,
        highlight_range: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{ReadSeek, ResourceUri};
    use std::io::Cursor;
    use std::path::Path;

    struct MemHandle {
        uri: ResourceUri,
        bytes: Arc<Vec<u8>>,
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
            Ok(Box::new(Cursor::new((*self.bytes).clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new((*self.bytes).clone())))
        }
    }

    fn large_storage(bytes: Vec<u8>) -> LargeTextStorage {
        let size = bytes.len() as u64;
        LargeTextStorage::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///D:/huge.log").unwrap(),
                bytes: Arc::new(bytes),
            }),
            size,
            "UTF-8".to_string(),
        )
        .expect("open large")
    }

    #[test]
    fn incremental_split_crlf_matches_reopen_even_between_utf16_bytes() {
        for encoding in ["UTF-8", "UTF-16LE", "UTF-16BE"] {
            let encode = |text: &str| -> Vec<u8> {
                match encoding {
                    "UTF-16LE" => text.encode_utf16().flat_map(u16::to_le_bytes).collect(),
                    "UTF-16BE" => text.encode_utf16().flat_map(u16::to_be_bytes).collect(),
                    _ => text.as_bytes().to_vec(),
                }
            };
            let bytes = encode("first\r\nlast\r\nnext\r\n");
            let old = encode("first\r\nlast\r").len() as u64;
            let size = bytes.len() as u64;
            let handle = Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///split.log").unwrap(),
                bytes: Arc::new(bytes),
            });
            let storage = LargeTextStorage::open(handle.clone(), old, encoding.into()).unwrap();
            assert_eq!(storage.snapshot_stats().0, 2);
            for end in old + 1..=size {
                storage.adopt_append(end).unwrap();
                storage.advance_index_bounded(1, None).unwrap();
            }
            let fresh = LargeTextStorage::open(handle, size, encoding.into()).unwrap();
            assert_eq!(storage.snapshot_progress(), fresh.snapshot_progress());
            assert_eq!(storage.snapshot_stats().0, 3);
            assert_eq!(
                storage.line_start_offset(2).unwrap(),
                fresh.line_start_offset(2).unwrap()
            );
        }
    }

    #[test]
    fn initial_scan_is_byte_bounded_for_a_single_huge_line() {
        // One 32 MiB line: opening must not scan to EOF.
        let mut bytes = vec![b'x'; 32 * 1024 * 1024];
        bytes.push(b'\n');
        bytes.extend_from_slice(b"tail\n");
        let storage = large_storage(bytes);
        let (total, complete, scanned) = storage.snapshot_progress();
        assert_eq!(total, 1);
        assert!(!complete);
        assert!(scanned <= INITIAL_SCAN_MAX_BYTES, "scanned {scanned}");

        // The viewport serves the huge line truncated without scanning its end.
        let lines = storage.read_viewport(0, 10, 0, 240).expect("viewport");
        assert_eq!(lines.len(), 1);
        assert!(lines[0].truncated);
        assert!(!lines[0].line_bytes_exact);

        // Cancelling mid-index keeps committed progress; resuming completes.
        let cancel = CancelToken::new();
        let (total, complete) = storage
            .advance_index(&cancel, Some(1024 * 1024), None)
            .expect("advance");
        assert_eq!(total, 1);
        assert!(!complete);
        let (_, _, scanned) = storage.snapshot_progress();
        assert!(scanned > INITIAL_SCAN_MAX_BYTES);
        cancel.cancel();
        let (_, complete) = storage
            .advance_index(&cancel, None, None)
            .expect("cancelled");
        assert!(!complete);
        let total = storage
            .complete_background_index(&CancelToken::new())
            .expect("complete");
        assert_eq!(total, 2);
        // The line after the huge line is checkpointed: locating it is O(1).
        assert_eq!(storage.line_start_offset(1).unwrap(), 32 * 1024 * 1024 + 1);
        let lines = storage.read_viewport(1, 10, 0, 240).expect("tail viewport");
        assert_eq!(lines[0].text, "tail");
    }

    #[test]
    fn viewport_window_borrows_chunk_and_crosses_boundary_exactly() {
        // LOG-10: short lines borrow the cached chunk; a line straddling
        // the 64 KiB chunk boundary still reads exactly, and the column
        // budget only shrinks per-line cols for tall windows.
        assert_eq!(viewport_max_cols(60, 8192), 8192);
        assert_eq!(viewport_max_cols(500, 8192), VIEWPORT_COL_BUDGET / 500);
        assert_eq!(viewport_max_cols(500, 100), 100);

        let mut bytes = Vec::new();
        // Fill to just before the chunk boundary, then one straddling line.
        while bytes.len() < CHUNK_SIZE - 10 {
            bytes.extend_from_slice(b"filler line\n");
        }
        let straddle_start = bytes.len();
        bytes.extend_from_slice(b"straddle-");
        bytes.extend_from_slice(&[b's'; 64]);
        bytes.push(b'\n');
        bytes.extend_from_slice(b"after\n");
        while bytes.len() < 5 * 1024 * 1024 {
            bytes.extend_from_slice(b"filler line\n");
        }
        let storage = large_storage(bytes);
        storage
            .complete_background_index(&CancelToken::new())
            .expect("index");
        let straddle_line = (straddle_start / 12) as u64;
        let lines = storage
            .read_viewport(straddle_line, 3, 0, 8192)
            .expect("viewport");
        assert_eq!(lines.len(), 3);
        assert!(lines[0].text.starts_with("straddle-"), "{}", lines[0].text);
        assert_eq!(lines[0].text.len(), 73);
        assert!(!lines[0].truncated);
        assert!(lines[0].line_bytes_exact);
        assert_eq!(lines[0].total_line_bytes, 74);
        assert_eq!(lines[1].text, "after");
    }

    #[test]
    fn huge_line_end_unknown_is_cached_not_rescanned() {
        // LOG-10: first render scans the bounded budget and records the
        // negative result; later renders reuse it with identical
        // truncated/inexact semantics.
        let mut bytes = vec![b'x'; 16 * 1024 * 1024];
        bytes.push(b'\n');
        bytes.extend_from_slice(b"tail\n");
        while bytes.len() < 20 * 1024 * 1024 {
            bytes.extend_from_slice(b"filler line\n");
        }
        let storage = large_storage(bytes);
        let first = storage.read_viewport(0, 5, 0, 240).expect("first");
        assert!(first[0].truncated);
        assert!(!first[0].line_bytes_exact);
        assert_eq!(
            storage
                .line_end_unknown
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .len(),
            1
        );
        // Evict every chunk: a rescan would have to refill the LRU from
        // disk, the cached path only needs the window chunk.
        storage
            .cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
        let second = storage.read_viewport(0, 5, 0, 240).expect("second");
        assert_eq!(second[0].total_line_bytes, first[0].total_line_bytes);
        assert!(second[0].truncated);
        assert!(!second[0].line_bytes_exact);
        let cached_chunks = storage
            .cache
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .map
            .len();
        assert!(
            cached_chunks <= 2,
            "negative cache must not rescan the line tail, cached {cached_chunks} chunks"
        );
    }

    #[test]
    fn scroll_cursor_continues_sequentially_and_invalidates_on_encoding() {
        // LOG-10: sequential viewports resolve from the remembered cursor
        // with exact offsets; an encoding switch bumps generation/epoch
        // so stale cursors are ignored.
        let mut bytes = Vec::new();
        for i in 0..20_000u32 {
            bytes.extend_from_slice(format!("line-{i:05} payload\n").as_bytes());
        }
        while bytes.len() < 5 * 1024 * 1024 {
            bytes.extend_from_slice(b"filler line\n");
        }
        let storage = large_storage(bytes);
        storage
            .complete_background_index(&CancelToken::new())
            .expect("index");
        for start in [5_000u64, 5_001, 5_002, 9_999, 10_000] {
            let lines = storage.read_viewport(start, 10, 0, 240).expect("viewport");
            assert_eq!(lines[0].line_number, start);
            assert_eq!(lines[0].text, format!("line-{start:05} payload"));
            assert_eq!(lines[0].byte_offset, start * 19);
        }
        assert!(!storage
            .scroll_cursors
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_empty());
        storage
            .set_encoding("GB18030".to_string())
            .expect("encoding");
        let (best_line, _) = storage.best_start_for_line(&[(0, 0)], 5_002);
        assert_eq!(
            best_line, 0,
            "stale cursor must not survive encoding switch"
        );
    }

    #[test]
    fn col_continuation_reads_past_32k_and_caps() {
        let mut line = vec![b'a'; 100_000];
        line[90_000..90_006].copy_from_slice(b"NEEDLE");
        line.push(b'\n');
        line.extend_from_slice(b"next\n");
        // Pad past the small-file threshold with filler lines.
        let mut bytes = line;
        while bytes.len() < 5 * 1024 * 1024 {
            bytes.extend_from_slice(b"filler line\n");
        }
        let storage = large_storage(bytes);
        storage
            .complete_background_index(&CancelToken::new())
            .expect("index");
        let slice = storage
            .read_lines_by_numbers(&[0], 89_990, 100)
            .expect("continuation");
        assert_eq!(slice.len(), 1);
        assert!(slice[0].text.contains("NEEDLE"), "{}", &slice[0].text[..40]);
        assert!(slice[0].truncated);
        assert!(slice[0].line_bytes_exact);
        assert_eq!(slice[0].total_line_bytes, 100_001);

        let capped = storage
            .read_lines_by_numbers(&[0], MAX_COL_START + 1, 100)
            .expect("capped");
        assert!(capped[0].text.is_empty());
        assert!(capped[0].truncated);
    }

    #[test]
    fn utf16_newline_strictly_respects_endianness_and_rebuilds_on_le_be_switch() {
        let text = "A\u{0A00}B\nC";
        let le_bytes: Vec<u8> = [0xFFu8, 0xFE]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_le_bytes))
            .collect();
        let be_bytes: Vec<u8> = [0xFEu8, 0xFF]
            .into_iter()
            .chain(text.encode_utf16().flat_map(u16::to_be_bytes))
            .collect();

        let mut small_le = SmallTextStorage::from_bytes(le_bytes.clone(), "UTF-16LE".into());
        assert_eq!(small_le.total_lines(), 2);
        assert_eq!(small_le.line_ending(), TextLineEnding::Lf);
        let vp_le = small_le.read_viewport(0, 10, 0, 128);
        assert_eq!(vp_le.len(), 2);
        assert_eq!(vp_le[0].text, "A\u{0A00}B");
        assert_eq!(vp_le[1].text, "C");

        let small_be = SmallTextStorage::from_bytes(be_bytes.clone(), "UTF-16BE".into());
        assert_eq!(small_be.total_lines(), 2);
        let vp_be = small_be.read_viewport(0, 10, 0, 128);
        assert_eq!(vp_be[0].text, "A\u{0A00}B");
        assert_eq!(vp_be[1].text, "C");

        small_le.set_encoding("UTF-16BE".into());
        let vp_swapped = small_le.read_viewport(0, 10, 0, 128);
        assert_ne!(vp_swapped[0].text, "A\u{0A00}B");

        for (enc, raw) in [("UTF-16LE", le_bytes), ("UTF-16BE", be_bytes)] {
            let large = LargeTextStorage::open(
                Arc::new(MemHandle {
                    uri: ResourceUri::parse("file:///D:/u16_strict.txt").unwrap(),
                    bytes: Arc::new(raw.clone()),
                }),
                raw.len() as u64,
                enc.into(),
            )
            .expect("open large utf16");
            large
                .complete_background_index(&CancelToken::new())
                .expect("index utf16");
            let (total, complete, _) = large.snapshot_stats();
            assert!(complete);
            assert_eq!(total, 2, "{enc} must report exactly 2 lines");
            let rows = large.read_viewport(0, 10, 0, 128).expect("vp");
            assert_eq!(rows.len(), 2);
            assert_eq!(rows[0].text, "A\u{0A00}B");
            assert_eq!(rows[1].text, "C");
        }
    }

    #[test]
    fn detects_lf_crlf_mixed_and_none_line_endings() {
        assert_eq!(detect_line_ending(b"hello", "UTF-8"), TextLineEnding::None);
        assert_eq!(
            detect_line_ending(b"a\nb\nc\n", "UTF-8"),
            TextLineEnding::Lf
        );
        assert_eq!(
            detect_line_ending(b"a\r\nb\r\n", "UTF-8"),
            TextLineEnding::Crlf
        );
        assert_eq!(
            detect_line_ending(b"a\r\nb\n", "UTF-8"),
            TextLineEnding::Mixed
        );
    }

    #[test]
    fn around_byte_window_reveals_deep_hit_in_10mib_single_line_and_non_utf8() {
        let mut huge = vec![b'x'; 10 * 1024 * 1024];
        let needle = b"\"target\":\"DEEP_TAIL_OK\"";
        let hit_pos = huge.len() - 500;
        huge[hit_pos..hit_pos + needle.len()].copy_from_slice(needle);
        let large = LargeTextStorage::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///D:/huge_one_line.json").unwrap(),
                bytes: Arc::new(huge.clone()),
            }),
            huge.len() as u64,
            "UTF-8".into(),
        )
        .expect("open huge");
        let slice = large
            .read_line_around_byte(
                0,
                8192,
                hit_pos as u64,
                Some((hit_pos + needle.len()) as u64),
            )
            .expect("read around")
            .expect("slice");
        assert!(slice.clipped_start);
        assert!(slice.truncated);
        let [s, e] = slice.highlight_range.expect("highlight range");
        let u16s: Vec<u16> = slice.text.encode_utf16().collect();
        assert_eq!(
            String::from_utf16(&u16s[s..e]).unwrap(),
            "\"target\":\"DEEP_TAIL_OK\""
        );

        let mut gbk_line = "普通中文前缀".repeat(2000);
        let marker = "深层目标XYZ";
        gbk_line.push_str(marker);
        gbk_line.push_str(&"后缀内容".repeat(200));
        let (encoded, _, _) = encoding_rs::GB18030.encode(&gbk_line);
        let (marker_bytes, _, _) = encoding_rs::GB18030.encode(marker);
        let gbk_hit = encoded
            .windows(marker_bytes.len())
            .position(|w| w == marker_bytes.as_ref())
            .expect("marker bytes");
        let small = SmallTextStorage::from_bytes(encoded.into_owned(), "GB18030".into());
        let gbk_slice = small
            .read_line_around_byte(
                0,
                4096,
                gbk_hit as u64,
                Some((gbk_hit + marker_bytes.len()) as u64),
            )
            .expect("gbk around");
        assert!(gbk_slice.clipped_start);
        let [gs, ge] = gbk_slice.highlight_range.expect("gbk highlight range");
        let gu16: Vec<u16> = gbk_slice.text.encode_utf16().collect();
        assert_eq!(String::from_utf16(&gu16[gs..ge]).unwrap(), marker);
    }

    #[test]
    fn gb_reveal_cache_is_bounded_cancellable_and_generation_scoped() {
        let bytes = [0xd6, 0xd0].repeat(6 * 1024 * 1024);
        let cache = Mutex::new(GbBoundaries::default());
        let token = CancelToken::new();
        let target = bytes.len() - 5000;
        let query = GbReveal {
            line: 0,
            line_start: 0,
            limit: bytes.len() as u64,
            exact_line_end: false,
            budget: 4097,
            hit: [target as u64, (target + 2) as u64],
            encoding: "GBK",
            epoch: 0,
        };
        let mut read_bytes = 0;
        let mut run = || {
            read_bytes = 0;
            let slice = query
                .read(&cache, &token, |pos, n| {
                    assert!(n <= CHUNK_SIZE + 3);
                    read_bytes += n;
                    Ok(Cow::Borrowed(&bytes[pos as usize..pos as usize + n]))
                })
                .unwrap()
                .unwrap();
            assert!(slice.text.chars().all(|c| c == '中'));
            read_bytes
        };
        let cold = run();
        let warm = run();
        assert!(cold >= target && warm <= 4104, "cold={cold}, warm={warm}");
        assert!(cache.lock().unwrap().points.len() <= 64);
        cache.lock().unwrap().invalidate();
        assert!(query.read(&cache, &token, |_, _| unreachable!()).is_err());

        let query = GbReveal { epoch: 1, ..query };
        let mut calls = 0;
        let cancelled = query.read(&cache, &token, |pos, n| {
            calls += 1;
            if calls == 2 {
                token.cancel();
            }
            Ok(Cow::Borrowed(&bytes[pos as usize..pos as usize + n]))
        });
        assert!(cancelled.is_err());
        assert_eq!(calls, 2);
        // A content/encoding change during I/O cannot publish checkpoints in the new epoch.
        assert!(query
            .read(&cache, &CancelToken::new(), |pos, n| {
                cache.lock().unwrap().invalidate();
                Ok(Cow::Borrowed(&bytes[pos as usize..pos as usize + n]))
            })
            .is_err());
        assert!(cache.lock().unwrap().points.is_empty());
    }

    #[test]
    fn gb_window_tiers_agree_across_chunk_edges_and_keep_real_invalid_bytes() {
        let enc = encoding_rs::GB18030;
        let prefix = enc.encode("𠮷中文").0.repeat(8191);
        let mut raw = b"first\r\n".to_vec();
        raw.extend_from_slice(&prefix);
        let marker = raw.len();
        raw.extend_from_slice(b"\x81\x30\x81!x"); // malformed group before an ASCII hit
        raw.extend_from_slice(&prefix);
        raw.extend_from_slice(b"\x81\x30\r\nlast"); // genuinely incomplete at physical line end
        let small = SmallTextStorage::from_bytes(raw.clone(), "GB18030".into());
        let large = LargeTextStorage::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///edges.txt").unwrap(),
                bytes: Arc::new(raw.clone()),
            }),
            raw.len() as u64,
            "GB18030".into(),
        )
        .unwrap();
        let line_end = raw.len() - 6;
        for at in [7, marker + 3, marker + 4, line_end - 2] {
            for budget in [4096, 4097, 65535, 65536] {
                let a = small
                    .read_line_around_byte(1, budget, at as u64, Some((at + 1) as u64))
                    .unwrap();
                let b = large
                    .read_line_around_byte(1, budget, at as u64, Some((at + 1) as u64))
                    .unwrap()
                    .unwrap();
                assert_eq!(
                    (&a.text, a.byte_offset, a.highlight_range),
                    (&b.text, b.byte_offset, b.highlight_range)
                );
                let prefix_text = enc
                    .decode_without_bom_handling(&raw[7..a.byte_offset as usize])
                    .0;
                assert!(
                    enc.decode_without_bom_handling(&raw[7..line_end]).0[prefix_text.len()..]
                        .starts_with(&a.text)
                );
                if at == marker + 3 || at == marker + 4 || at == line_end - 2 {
                    let [s, e] = a.highlight_range.unwrap();
                    let units: Vec<_> = a.text.encode_utf16().collect();
                    assert_eq!(
                        String::from_utf16(&units[s..e]).unwrap(),
                        if at == marker + 3 {
                            "!"
                        } else if at == marker + 4 {
                            "x"
                        } else {
                            "�"
                        }
                    );
                }
            }
        }
    }

    #[test]
    fn gb_boundary_cache_invalidates_on_encoding_and_content_changes_in_both_tiers() {
        let old = [0xd6, 0xd0].repeat(8192);
        let mut shifted = vec![b'x'];
        shifted.extend_from_slice(&old[..old.len() - 2]);
        shifted.push(b'y');
        let mut small = SmallTextStorage::from_bytes(old.clone(), "GBK".into());
        let reveal =
            |s: &SmallTextStorage| s.read_line_around_byte(0, 4096, 9001, Some(9003)).unwrap();
        assert_eq!(reveal(&small).byte_offset % 2, 0);
        small.replace_bytes(shifted);
        assert_eq!(reveal(&small).byte_offset % 2, 1);
        small.set_encoding("GB18030".into());
        assert!(small.gb_boundaries.lock().unwrap().points.is_empty());
        reveal(&small);
        small.append_bytes(b"z");
        assert!(small.gb_boundaries.lock().unwrap().points.is_empty());

        let large = LargeTextStorage::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///epoch.txt").unwrap(),
                bytes: Arc::new(old.clone()),
            }),
            old.len() as u64 - 1,
            "GBK".into(),
        )
        .unwrap();
        let fill = || {
            assert!(large
                .read_line_around_byte(0, 4096, 9001, Some(9003))
                .unwrap()
                .is_some());
            assert!(!large.gb_boundaries.lock().unwrap().points.is_empty());
        };
        fill();
        large
            .sync_appended_bounded(old.len() as u64, CHUNK_SIZE as u64)
            .unwrap();
        assert!(large.gb_boundaries.lock().unwrap().points.is_empty());
        fill();
        large.set_encoding("GB18030".into()).unwrap();
        assert!(large.gb_boundaries.lock().unwrap().points.is_empty());
        fill();
        large.reset_for_new_size(old.len() as u64 - 20).unwrap();
        assert!(large.gb_boundaries.lock().unwrap().points.is_empty());
    }

    #[test]
    fn gb_deep_reveal_read_volume_is_bounded_on_repeated_jumps() {
        // Same layout and positions as text_gen.generate_gb_reveal(large=True).
        let unit = encoding_rs::GB18030.encode("中文𠮷").0.into_owned();
        let mut raw = Vec::new();
        let mut hits = Vec::new();
        for _ in 0..2 {
            raw.extend_from_slice(&unit.repeat(655360));
            raw.push(b'x');
            raw.extend_from_slice(&unit.repeat(100));
            hits.push(raw.len() as u64);
            raw.extend_from_slice(&encoding_rs::GB18030.encode("关键错误").0);
        }
        raw.extend_from_slice(&unit.repeat(1100));
        raw.extend_from_slice(b"\r\n");
        for hit in hits {
            let query = GbReveal {
                line: 0,
                line_start: 0,
                limit: raw.len() as u64,
                exact_line_end: false,
                budget: 16384,
                hit: [hit, hit + 8],
                encoding: "GB18030",
                epoch: 0,
            };
            let cache = Mutex::default();
            for cold in [true, false] {
                let mut read_bytes = 0;
                let slice = query
                    .read(&cache, &CancelToken::new(), |pos, n| {
                        read_bytes += n;
                        Ok(Cow::Borrowed(&raw[pos as usize..pos as usize + n]))
                    })
                    .unwrap()
                    .unwrap();
                assert!(slice.highlight_range.is_some());
                if cold {
                    assert!(read_bytes >= hit as usize);
                } else {
                    assert!(read_bytes <= 16394);
                }
                println!("hit={hit} cold={cold} reveal_input_bytes={read_bytes}");
            }
        }
    }

    #[test]
    fn gb_megabyte_hit_stops_at_a_decodable_edge_inside_the_hard_cap() {
        let raw = encoding_rs::GB18030.encode("中文𠮷").0.repeat(200_000);
        let doc = SmallTextStorage::from_bytes(raw, "GB18030".into());
        let slice = doc
            .read_line_around_byte(0, 4097, 123_456, Some(u64::MAX))
            .unwrap();
        let utf16: Vec<_> = slice.text.encode_utf16().collect();
        let [start, end] = slice.highlight_range.unwrap();
        assert_eq!(end, utf16.len());
        assert!(!slice.text.contains('�') && slice.clipped_start && slice.truncated);
        let covered = encoding_rs::GB18030.encode(&slice.text).0.len();
        assert!((65_533..=65_536).contains(&covered));
        assert_eq!(
            encoding_rs::GB18030
                .encode(&String::from_utf16(&utf16[..start]).unwrap())
                .0
                .len() as u64
                + slice.byte_offset,
            123_456
        );
    }

    #[test]
    fn gb_hit_window_matches_entire_original_fragment_for_both_storage_tiers() {
        for (label, unit) in [("GBK", "中文测试"), ("GB18030", "中文𠮷")] {
            let enc = resolve_encoding(label);
            let marker = "关键错误";
            let prefix = format!("{}x{}", unit.repeat(3000), unit.repeat(100));
            let text = format!("{prefix}{marker}{}", unit.repeat(12000));
            let raw = enc.encode(&text).0.into_owned();
            let hit = enc.encode(&prefix).0.len() as u64;
            let end = hit + enc.encode(marker).0.len() as u64;
            let small = SmallTextStorage::from_bytes(raw.clone(), label.into());
            let large = LargeTextStorage::open(
                Arc::new(MemHandle {
                    uri: ResourceUri::parse("file:///gb.txt").unwrap(),
                    bytes: Arc::new(raw.clone()),
                }),
                raw.len() as u64,
                label.into(),
            )
            .unwrap();
            for budget in [4096, 4097, 16384, 65535, 65536] {
                for slice in [
                    small
                        .read_line_around_byte(0, budget, hit, Some(end))
                        .unwrap(),
                    large
                        .read_line_around_byte(0, budget, hit, Some(end))
                        .unwrap()
                        .unwrap(),
                ] {
                    let start = slice.byte_offset as usize;
                    let (prefix, _, prefix_error) = enc.decode(&raw[..start]);
                    assert!(!prefix_error && text.starts_with(prefix.as_ref()));
                    assert!(
                        text[prefix.len()..].starts_with(&slice.text),
                        "{label}, budget={budget}: not the original context"
                    );
                    let [s, e] = slice.highlight_range.unwrap();
                    let units: Vec<_> = slice.text.encode_utf16().collect();
                    assert_eq!(String::from_utf16(&units[s..e]).unwrap(), marker);
                    assert!(enc.encode(&slice.text).0.len() <= MAX_AROUND_WINDOW_BYTES as usize);
                }
            }
        }
    }

    #[test]
    fn around_byte_window_stays_bounded_when_the_hit_is_megabytes_wide() {
        let cap = MAX_AROUND_WINDOW_BYTES as usize;
        // One 3 MiB line for the in-memory storage, one 10 MiB line for the chunked one.
        let small = SmallTextStorage::from_bytes(vec![b'x'; 3 * 1024 * 1024], "UTF-8".into());
        let large_bytes = vec![b'y'; 10 * 1024 * 1024];
        let large = LargeTextStorage::open(
            Arc::new(MemHandle {
                uri: ResourceUri::parse("file:///D:/wide_hit.json").unwrap(),
                bytes: Arc::new(large_bytes.clone()),
            }),
            large_bytes.len() as u64,
            "UTF-8".into(),
        )
        .expect("open large");
        let read = |max_bytes: usize, start: u64, end: u64| -> [TextLineSlice; 2] {
            [
                small
                    .read_line_around_byte(0, max_bytes, start, Some(end))
                    .expect("small slice"),
                large
                    .read_line_around_byte(0, max_bytes, start, Some(end))
                    .expect("large read")
                    .expect("large slice"),
            ]
        };

        // A 2 MiB match (greedy regex on a single-line file) and a nonsensical end offset:
        // the window is clipped at the hard cap instead of returning megabytes of text.
        for end in [2_100_000u64, u64::MAX] {
            for slice in read(16 * 1024, 100_000, end) {
                assert_eq!(slice.text.len(), cap, "end={end}");
                assert!(slice.clipped_start && slice.truncated);
                assert_eq!(slice.byte_offset, 100_000 - 8 * 1024);
                // The highlight starts at the hit and runs to the clipped window end.
                assert_eq!(slice.highlight_range, Some([8 * 1024, cap]));
            }
        }

        // A hit longer than the requested budget but inside the cap is still shown whole.
        for slice in read(8 * 1024, 500_000, 540_000) {
            assert_eq!(slice.byte_offset, 500_000 - 4 * 1024);
            assert_eq!(slice.text.len(), 4 * 1024 + 40_000);
            assert_eq!(slice.highlight_range, Some([4 * 1024, 4 * 1024 + 40_000]));
            assert!(slice.truncated);
        }

        // Ordinary hits keep the requested budget exactly.
        for slice in read(8 * 1024, 500_000, 500_010) {
            assert_eq!(slice.text.len(), 8 * 1024);
            assert_eq!(slice.highlight_range, Some([4 * 1024, 4 * 1024 + 10]));
        }
    }

    #[test]
    fn large_storage_guards_uncached_reads_index_continuation_and_tail_snapshot() {
        use omniview_core::{
            ObjectIdentity, ObservationScope, ResourceAvailability, ResourceStatusCapabilities,
            ResourceUri,
        };
        use std::io::Cursor;
        use std::path::Path;

        struct ObservedState {
            data: Vec<u8>,
            identity: Vec<u8>,
            mtime: u128,
        }

        struct ObservedHandle {
            uri: ResourceUri,
            inner: Mutex<ObservedState>,
        }

        impl ResourceHandle for ObservedHandle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.inner.lock().unwrap().data.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(
                    self.inner.lock().unwrap().data.clone(),
                )))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(
                    self.inner.lock().unwrap().data.clone(),
                )))
            }
            fn status_capabilities(&self) -> ResourceStatusCapabilities {
                ResourceStatusCapabilities {
                    live_stat: true,
                    immutable_snapshot: false,
                    bounded_sampling: true,
                    object_identity: true,
                    source_revision: false,
                }
            }
            fn open_seekable_reader_observed(
                &self,
                _cancel: &CancelToken,
            ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
                let st = self.inner.lock().unwrap();
                let obs = ResourceObservation {
                    scope: ObservationScope::OpenedObject,
                    availability: ResourceAvailability::Available,
                    read_access: ResourceAvailability::Unknown,
                    size_bytes: Some(st.data.len() as u64),
                    modified_unix_nanos: Some(st.mtime),
                    created_unix_nanos: Some(100),
                    object_identity: Some(ObjectIdentity {
                        scope: "win32_file_id".to_string(),
                        key: st.identity.clone(),
                    }),
                    source_revision: None,
                    capabilities: self.status_capabilities(),
                };
                Ok((Box::new(Cursor::new(st.data.clone())), obs))
            }
        }

        let mut original = vec![b'A'; 6 * 1024 * 1024];
        for (i, b) in original.iter_mut().enumerate() {
            if i % 1024 == 1023 {
                *b = b'\n';
            }
        }
        let expected_tail = original[original.len() - 64..].to_vec();
        let size = original.len() as u64;
        let handle = Arc::new(ObservedHandle {
            uri: ResourceUri::parse("file:///virtual/big.log").unwrap(),
            inner: Mutex::new(ObservedState {
                data: original,
                identity: vec![1, 2, 3],
                mtime: 5000,
            }),
        });

        let storage = LargeTextStorage::open(handle.clone(), size, "UTF-8".to_string()).unwrap();

        // Unchanged large file: continuous deep read and bounded index advance succeed.
        let deep = storage.read_range(5 * 1024 * 1024, 128).unwrap();
        assert!(deep.iter().all(|&b| b == b'A'));
        let (lines_before, _, _) = storage.snapshot_stats();
        let (scanned_lines, _) = storage
            .advance_index(&CancelToken::new(), Some(512 * 1024), None)
            .unwrap();
        assert!(scanned_lines >= lines_before);

        // Tail snapshot survives LRU cache eviction without reopening disk.
        storage.trim_caches();
        let tail = storage.read_cached_tail(size - 64, 64).unwrap();
        assert_eq!(tail, Some(expected_tail));
        // An uncached range outside the 64-byte snapshot must return None (never reopen disk).
        assert_eq!(storage.read_cached_tail(1024 * 1024, 64).unwrap(), None);

        // Same-size, same-mtime atomic replacement (different object_identity).
        {
            let mut st = handle.inner.lock().unwrap();
            st.data.fill(b'B');
            st.identity = vec![9, 9, 9];
            // Keep size and mtime identical!
        }

        // Uncached chunk read must reject the replaced source and leave LRU cache unpolluted.
        storage.trim_caches();
        let err = storage.read_range(4 * 1024 * 1024, 64).unwrap_err();
        assert_eq!(err.params["reason"], "source_changed");

        // Index continuation scan must also reject the replaced source without advancing.
        let before_index = storage.snapshot_stats();
        let err = storage
            .advance_index(&CancelToken::new(), Some(512 * 1024), None)
            .unwrap_err();
        assert_eq!(err.params["reason"], "source_changed");
        assert_eq!(storage.snapshot_stats(), before_index);
    }
    #[test]
    fn tail_append_with_incomplete_index_rebinds_and_rejects_rename_over_growth() {
        use omniview_core::{
            ObjectIdentity, ObservationScope, ResourceAvailability, ResourceStatusCapabilities,
            ResourceUri,
        };
        use std::io::Cursor;
        use std::path::Path;

        struct State {
            data: Vec<u8>,
            identity: Vec<u8>,
            mtime: u128,
        }
        struct Handle {
            uri: ResourceUri,
            inner: Mutex<State>,
        }
        impl ResourceHandle for Handle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn try_local_path(&self) -> Option<&Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.inner.lock().unwrap().data.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(
                    self.inner.lock().unwrap().data.clone(),
                )))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(
                    self.inner.lock().unwrap().data.clone(),
                )))
            }
            fn open_seekable_reader_observed(
                &self,
                _cancel: &CancelToken,
            ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
                let st = self.inner.lock().unwrap();
                Ok((
                    Box::new(Cursor::new(st.data.clone())),
                    ResourceObservation {
                        scope: ObservationScope::OpenedObject,
                        availability: ResourceAvailability::Available,
                        read_access: ResourceAvailability::Unknown,
                        size_bytes: Some(st.data.len() as u64),
                        modified_unix_nanos: Some(st.mtime),
                        created_unix_nanos: Some(100),
                        object_identity: Some(ObjectIdentity {
                            scope: "win32_file_id".to_string(),
                            key: st.identity.clone(),
                        }),
                        source_revision: None,
                        capabilities: ResourceStatusCapabilities {
                            live_stat: true,
                            object_identity: true,
                            ..Default::default()
                        },
                    },
                ))
            }
        }

        let mut data = vec![b'A'; 6 * 1024 * 1024];
        for (i, b) in data.iter_mut().enumerate() {
            if i % 1024 == 1023 {
                *b = b'\n';
            }
        }
        let handle = Arc::new(Handle {
            uri: ResourceUri::parse("file:///virtual/tail.log").unwrap(),
            inner: Mutex::new(State {
                data,
                identity: vec![1],
                mtime: 5000,
            }),
        });
        let storage = Arc::new(
            LargeTextStorage::open(handle.clone(), 6 * 1024 * 1024, "UTF-8".to_string()).unwrap(),
        );
        assert!(!storage.snapshot_stats().1, "index starts incomplete");

        // Append while the index is incomplete: must rebind and succeed,
        // not wedge on the old size/mtime baseline.
        let new_size = {
            let mut st = handle.inner.lock().unwrap();
            st.data.extend_from_slice(b"appended line\n");
            st.mtime = 6000;
            st.data.len() as u64
        };
        let (added, _) = storage
            .sync_appended_bounded(new_size, 8 * 1024 * 1024)
            .unwrap();
        assert!(added >= 1);
        let deep = storage.read_range(new_size - 14, 14).unwrap();
        assert_eq!(&deep, b"appended line\n");

        // Verified handle (search/insights path) rejects a same-size,
        // same-mtime rename-over instead of searching the new file.
        {
            let mut st = handle.inner.lock().unwrap();
            st.data.fill(b'B');
            st.identity = vec![2];
        }
        let verified = storage.verified_handle();
        let err = verified.open_seekable_reader().err().unwrap();
        assert_eq!(err.params["reason"], "source_changed");

        // Growth via rename-over (matching tail) is not adopted as append.
        let grown = {
            let mut st = handle.inner.lock().unwrap();
            st.data.extend_from_slice(b"more\n");
            st.mtime = 7000;
            st.data.len() as u64
        };
        let err = storage.sync_appended_bounded(grown, 1024).unwrap_err();
        assert_eq!(err.params["reason"], "source_changed");
    }

    #[test]
    fn density_sampling_preserves_visible_chunk_cache() {
        let storage = large_storage(b"sample row\n".repeat(600_000));
        let before = storage.cache.lock().unwrap().map.len();
        let estimate = storage.estimated_total_lines().unwrap();
        assert!(estimate.confident);
        assert!(estimate.estimated_total_lines.abs_diff(600_000) <= 10);
        assert_eq!(storage.cache.lock().unwrap().map.len(), before);
    }

    #[test]
    fn log22_deep_jump_estimated_viewport_and_locating_fallback() {
        // Uniform density: deep jump past the indexed prefix returns
        // approximate rows near the target instead of 0 lines (P1-5).
        let mut bytes = Vec::new();
        for i in 0..300_000u32 {
            bytes.extend_from_slice(
                format!("2026-12-22T20:00:00 INFO line-{i:06} payload-padding\n").as_bytes(),
            );
        }
        let storage = large_storage(bytes);
        assert!(!storage.snapshot_stats().1);
        assert!(storage
            .read_viewport(270_000, 10, 0, 240)
            .unwrap()
            .is_empty());
        let formal_before = storage.snapshot_checkpoints().0.len();
        let (lines, estimated_total) = storage
            .read_viewport_estimated(270_000, 10, 0, 240)
            .unwrap()
            .expect("confident estimate");
        assert_eq!(lines.len(), 10);
        assert_eq!(lines[0].line_number, 270_000);
        let shown: u32 = lines[0].text[30..36].parse().unwrap();
        assert!(
            shown.abs_diff(270_000) <= 300,
            "approximate first row {shown} too far from 270000"
        );
        assert!(
            estimated_total.abs_diff(300_000) <= 3_000,
            "estimated total {estimated_total}"
        );
        // Temporary checkpoint is separate from the formal index and is
        // discarded on completion.
        assert_eq!(storage.snapshot_checkpoints().0.len(), formal_before);
        assert!(storage
            .temp_checkpoint
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_some());
        storage
            .complete_background_index(&CancelToken::new())
            .unwrap();
        storage.discard_estimate_state();
        assert!(storage
            .temp_checkpoint
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .is_none());
        let exact = storage.read_viewport(270_000, 1, 0, 240).unwrap();
        assert!(exact[0].text.contains("line-270000"));

        // Extreme density change (short head, huge-line tail): estimate
        // is not confident, so no approximate rows are shown.
        let mut mixed = Vec::new();
        for i in 0..100_000u32 {
            mixed.extend_from_slice(format!("h{i}\n").as_bytes());
        }
        for _ in 0..2_000 {
            mixed.extend_from_slice(&[b'x'; 4096]);
            mixed.push(b'\n');
        }
        let storage = large_storage(mixed);
        let estimate = storage.estimated_total_lines().expect("estimate");
        assert!(!estimate.confident, "mixed density must not be confident");
        assert!(storage
            .read_viewport_estimated(90_000, 10, 0, 240)
            .unwrap()
            .is_none());
    }
}
