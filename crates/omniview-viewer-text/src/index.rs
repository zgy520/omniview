use crate::encoding::decode_bytes;
use omniview_core::{AppError, CancelToken, ResourceHandle};
use serde::{Deserialize, Serialize};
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

fn default_true() -> bool {
    true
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
}

struct ChunkLruCache {
    map: HashMap<u64, Arc<Vec<u8>>>,
    order: VecDeque<u64>,
}

impl ChunkLruCache {
    fn new() -> Self {
        Self {
            map: HashMap::new(),
            order: VecDeque::new(),
        }
    }

    fn get(&mut self, chunk_idx: u64) -> Option<Arc<Vec<u8>>> {
        if let Some(val) = self.map.get(&chunk_idx).cloned() {
            if let Some(pos) = self.order.iter().position(|&k| k == chunk_idx) {
                self.order.remove(pos);
            }
            self.order.push_back(chunk_idx);
            return Some(val);
        }
        None
    }

    fn insert(&mut self, chunk_idx: u64, data: Arc<Vec<u8>>) {
        if self.map.contains_key(&chunk_idx) {
            let _ = self.get(chunk_idx);
            return;
        }
        if self.order.len() >= MAX_CACHED_CHUNKS {
            if let Some(evict) = self.order.pop_front() {
                self.map.remove(&evict);
            }
        }
        self.map.insert(chunk_idx, data);
        self.order.push_back(chunk_idx);
    }

    fn invalidate(&mut self, chunk_idx: u64) {
        if self.map.remove(&chunk_idx).is_some() {
            if let Some(pos) = self.order.iter().position(|&k| k == chunk_idx) {
                self.order.remove(pos);
            }
        }
    }

    fn clear(&mut self) {
        self.map.clear();
        self.order.clear();
    }
}

pub struct SmallTextStorage {
    raw_bytes: Vec<u8>,
    encoding: String,
    line_offsets: Vec<u64>,
}

impl SmallTextStorage {
    pub fn from_bytes(raw_bytes: Vec<u8>, encoding: String) -> Self {
        let is_utf16 = is_utf16_encoding(&encoding);
        let line_offsets = scan_all_line_offsets(&raw_bytes, is_utf16);
        Self {
            raw_bytes,
            encoding,
            line_offsets,
        }
    }

    pub fn set_encoding(&mut self, encoding: String) {
        let was_utf16 = is_utf16_encoding(&self.encoding);
        let now_utf16 = is_utf16_encoding(&encoding);
        self.encoding = encoding;
        if was_utf16 != now_utf16 {
            self.line_offsets = scan_all_line_offsets(&self.raw_bytes, now_utf16);
        }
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
        let old_lines = self.total_lines();
        let utf16 = is_utf16_encoding(&self.encoding);
        let old_ends_with_nl = ends_with_newline(&self.raw_bytes, utf16);

        self.raw_bytes.extend_from_slice(extra);
        let new_len = self.raw_bytes.len();

        if old_len > 0 && old_ends_with_nl {
            self.line_offsets.push(old_len as u64);
        }
        for_each_newline_in_block(extra, old_len as u64, utf16, |next| {
            if (next as usize) < new_len {
                self.line_offsets.push(next);
            }
        });
        self.total_lines().saturating_sub(old_lines)
    }

    pub fn replace_bytes(&mut self, raw_bytes: Vec<u8>) {
        let utf16 = is_utf16_encoding(&self.encoding);
        self.line_offsets = scan_all_line_offsets(&raw_bytes, utf16);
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
        })
    }
}

pub struct SparseIndexState {
    /// `(line_number, byte_offset)` checkpoints, ascending; a checkpoint is taken
    /// every [`SPARSE_STRIDE`] lines or [`CHECKPOINT_MAX_BYTES`] bytes.
    pub checkpoints: Vec<(u64, u64)>,
    pub total_lines: u64,
    pub complete: bool,
    pub encoding: String,
    pub scanned_bytes: u64,
    /// Bumped whenever the index is reset (encoding change / rotation) so a
    /// stale background scan can never commit over the new state.
    pub generation: u64,
}

pub struct LargeTextStorage {
    handle: Arc<dyn ResourceHandle>,
    file_size: AtomicU64,
    cache: Mutex<ChunkLruCache>,
    index: Mutex<SparseIndexState>,
}

impl LargeTextStorage {
    pub fn open(
        handle: Arc<dyn ResourceHandle>,
        file_size: u64,
        encoding: String,
    ) -> Result<Self, AppError> {
        let storage = Self {
            handle,
            file_size: AtomicU64::new(file_size),
            cache: Mutex::new(ChunkLruCache::new()),
            index: Mutex::new(SparseIndexState {
                checkpoints: vec![(0, 0)],
                total_lines: 1,
                complete: false,
                encoding,
                scanned_bytes: 0,
                generation: 0,
            }),
        };
        storage.scan_initial_window()?;
        Ok(storage)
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

        let mut reader = self.handle.open_seekable_reader()?;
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
        buf.truncate(total);
        let arc = Arc::new(buf);

        let mut guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        guard.insert(chunk_idx, Arc::clone(&arc));
        Ok(arc)
    }

    pub fn trim_caches(&self) {
        self.cache.lock().unwrap_or_else(|p| p.into_inner()).clear();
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
        let mut reader = self.handle.open_seekable_reader()?;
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
            let read_pos = pos;
            reader
                .seek(SeekFrom::Start(read_pos))
                .map_err(|e| AppError::internal(format!("index scan seek: {e}")))?;
            let want = ((file_size - read_pos) as usize)
                .min(buf.len())
                .min(budget_left.unwrap_or(u64::MAX) as usize);
            let n = reader
                .read(&mut buf[..want])
                .map_err(|e| AppError::internal(format!("index scan read: {e}")))?;
            if n == 0 {
                // File shrank under us; treat the scanned prefix as complete for
                // the size we know (rotation handling resets the index).
                let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
                if guard.generation == generation {
                    guard.complete = true;
                }
                return Ok((guard.total_lines, guard.complete));
            }
            let utf16 = is_utf16_encoding(&encoding);
            let known_size = file_size.max(read_pos + n as u64);
            let mut trailing_nl_at_end = false;
            for_each_newline_in_block(&buf[..n], read_pos, utf16, |next_line_start| {
                if next_line_start < known_size {
                    line_count += 1;
                    let line_index = line_count - 1;
                    let (last_line, last_off) = *checkpoints.last().unwrap_or(&(0, 0));
                    if line_index - last_line >= SPARSE_STRIDE as u64
                        || next_line_start - last_off >= CHECKPOINT_MAX_BYTES
                    {
                        checkpoints.push((line_index, next_line_start));
                    }
                } else if next_line_start == read_pos + n as u64 {
                    trailing_nl_at_end = true;
                }
            });
            let new_pos = read_pos + n as u64;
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
                    checkpoints.push((line_index, new_pos));
                }
            }
            let now_complete = new_pos >= latest_file_size;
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
        {
            let mut cache_guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            cache_guard.invalidate(old_size / (CHUNK_SIZE as u64));
        }
        let (complete, encoding, old_total, mut checkpoints, mut line_count, generation) = {
            let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            (
                guard.complete,
                guard.encoding.clone(),
                guard.total_lines,
                guard.checkpoints.clone(),
                guard.total_lines,
                guard.generation,
            )
        };
        if !complete {
            self.file_size.store(new_size, Ordering::Release);
            let (total, complete) = self.advance_index_bounded(max_bytes, None)?;
            return Ok((total.saturating_sub(old_total), complete));
        }

        let utf16 = is_utf16_encoding(&encoding);
        let old_ends_with_nl = if utf16 && old_size >= 2 {
            ends_with_newline(&self.read_range(old_size - 2, 2)?, true)
        } else if !utf16 && old_size >= 1 {
            ends_with_newline(&self.read_range(old_size - 1, 1)?, false)
        } else {
            false
        };
        self.file_size.store(new_size, Ordering::Release);

        if old_size > 0 && old_ends_with_nl {
            line_count += 1;
            let line_index = line_count - 1;
            let (last_line, last_off) = *checkpoints.last().unwrap_or(&(0, 0));
            if line_index - last_line >= SPARSE_STRIDE as u64
                || old_size - last_off >= CHECKPOINT_MAX_BYTES
            {
                checkpoints.push((line_index, old_size));
            }
        }
        // Commit the append start before scanning so a cancel/budget stop leaves
        // a resumable incomplete index instead of a stale "complete" one.
        {
            let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            if guard.generation == generation {
                guard.checkpoints = checkpoints.clone();
                guard.total_lines = line_count;
                guard.scanned_bytes = old_size;
                guard.complete = false;
            }
        }
        let (total, complete) = self.advance_index_bounded(max_bytes, None)?;
        Ok((total.saturating_sub(old_total), complete))
    }

    /// Resets the index for rotated/truncated content and scans only the bounded
    /// initial window; the rest is background work. Returns known total lines.
    pub fn reset_for_new_size(&self, new_size: u64) -> Result<u64, AppError> {
        {
            let mut cache_guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            cache_guard.clear();
        }
        self.file_size.store(new_size, Ordering::Release);
        {
            let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            guard.checkpoints = vec![(0, 0)];
            guard.total_lines = 1;
            guard.scanned_bytes = 0;
            guard.complete = false;
            guard.generation += 1;
        }
        self.scan_initial_window()?;
        Ok(self.snapshot_stats().0)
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

    pub fn line_start_offset(&self, target_line: u64) -> Result<u64, AppError> {
        let (checkpoints, total_lines, _, encoding) = self.snapshot_checkpoints();
        if total_lines == 0 || target_line == 0 {
            return Ok(0);
        }
        let clamped = target_line.min(total_lines.saturating_sub(1));
        let (mut cur_line, mut cur_offset) = Self::checkpoint_for_line(&checkpoints, clamped);
        let utf16 = is_utf16_encoding(&encoding);
        let mut budget = CALL_SCAN_BUDGET;
        while cur_line < clamped {
            match self.find_line_end(cur_offset, utf16, &mut budget)? {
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
        Ok(cur_offset)
    }

    /// Switches encoding and rescans only the bounded initial window; returns
    /// `(known_total_lines, indexing_complete)`.
    pub fn set_encoding(&self, encoding: String) -> Result<(u64, bool), AppError> {
        {
            let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            guard.encoding = encoding;
            guard.checkpoints = vec![(0, 0)];
            guard.total_lines = 1;
            guard.scanned_bytes = 0;
            guard.complete = false;
            guard.generation += 1;
        }
        self.scan_initial_window()?;
        let (total, complete, _) = self.snapshot_stats();
        Ok((total, complete))
    }

    pub fn snapshot_stats(&self) -> (u64, bool, String) {
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        (guard.total_lines, guard.complete, guard.encoding.clone())
    }

    /// `(total_lines_known, complete, scanned_bytes)` for progress reporting.
    pub fn snapshot_progress(&self) -> (u64, bool, u64) {
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        (guard.total_lines, guard.complete, guard.scanned_bytes)
    }

    pub fn snapshot_checkpoints(&self) -> (Vec<(u64, u64)>, u64, bool, String) {
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.checkpoints.clone(),
            guard.total_lines,
            guard.complete,
            guard.encoding.clone(),
        )
    }

    /// Scans from `from` for the next line start, spending at most `budget` bytes
    /// (decremented by what was scanned). `None` when the budget runs out first.
    fn find_line_end(
        &self,
        from: u64,
        utf16: bool,
        budget: &mut u64,
    ) -> Result<Option<u64>, AppError> {
        let current_size = self.file_size();
        let mut pos = from;
        while pos < current_size {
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
            let found = if !utf16 {
                memchr::memchr(b'\n', slice).map(|rel| rel + 1)
            } else {
                let mut i = if pos % 2 == 1 { 1 } else { 0 };
                let mut hit = None;
                while i + 1 < slice.len() {
                    if (slice[i] == b'\n' && slice[i + 1] == 0)
                        || (slice[i] == 0 && slice[i + 1] == b'\n')
                    {
                        hit = Some(i + 2);
                        break;
                    }
                    i += 2;
                }
                hit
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
        let utf16 = is_utf16_encoding(encoding);
        let file_size = self.file_size();
        let window_len = col_window_bytes(col_start, max_cols);
        let bytes = self.read_range(offset, window_len)?;
        let window_end = offset + bytes.len() as u64;

        // Locate the line end inside the window first.
        let nl_in_window = find_newline_in(&bytes, utf16);
        let (next_offset, exact_total, content_len) = if let Some((nl_pos, nl_len)) = nl_in_window {
            let next = offset + (nl_pos + nl_len) as u64;
            (Some(next), Some(next - offset), nl_pos)
        } else if window_end >= file_size {
            (Some(file_size), Some(file_size - offset), bytes.len())
        } else if let Some(cp_next) = Self::checkpoint_offset(checkpoints, line_number + 1) {
            (Some(cp_next), Some(cp_next - offset), bytes.len())
        } else {
            let mut line_budget = (*scan_budget).min(LINE_END_SCAN_BUDGET);
            let before = line_budget;
            let found = self.find_line_end(window_end, utf16, &mut line_budget)?;
            *scan_budget -= before - line_budget;
            match found {
                Some(next) => (Some(next), Some(next - offset), bytes.len()),
                None => (None, None, bytes.len()),
            }
        };

        let content = trim_line_end(&bytes, 0, content_len, encoding);
        let total_line_bytes = exact_total.unwrap_or(window_end - offset + LINE_END_SCAN_BUDGET);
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
        let utf16 = is_utf16_encoding(&encoding);
        let bytes = self.read_range(cur_offset, budget)?;
        let window_end = cur_offset + bytes.len() as u64;
        let (next_offset, exact) = if let Some((nl_pos, nl_len)) = find_newline_in(&bytes, utf16) {
            (Some(cur_offset + (nl_pos + nl_len) as u64), true)
        } else if window_end >= current_size {
            (Some(current_size), true)
        } else if let Some(cp_next) = Self::checkpoint_offset(&checkpoints, line_number + 1) {
            (Some(cp_next), true)
        } else {
            let mut scan_budget = LINE_END_SCAN_BUDGET;
            match self.find_line_end(window_end, utf16, &mut scan_budget)? {
                Some(next) => (Some(next), true),
                None => (None, false),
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
            .unwrap_or(window_end - cur_offset + LINE_END_SCAN_BUDGET);
        Ok(Some(TextLineSlice {
            line_number,
            byte_offset: cur_offset,
            text,
            truncated: next_offset.is_none_or(|next| next > window_end),
            total_line_bytes,
            line_bytes_exact: exact,
        }))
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
        let (mut cur_line, mut cur_offset) = Self::checkpoint_for_line(&checkpoints, target_start);
        let utf16 = is_utf16_encoding(&encoding);
        let current_size = self.file_size();
        let mut scan_budget = CALL_SCAN_BUDGET;
        while cur_line < target_start && cur_offset < current_size {
            match self.find_line_end(cur_offset, utf16, &mut scan_budget)? {
                Some(next) => {
                    cur_offset = next;
                    cur_line += 1;
                }
                None => return Ok(Vec::new()),
            }
        }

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
        let utf16 = is_utf16_encoding(&encoding);
        let mut scan_budget = CALL_SCAN_BUDGET;
        let mut out = Vec::with_capacity(line_numbers.len());
        let mut cur_line = 0u64;
        let mut cur_offset = 0u64;

        for &target_line in line_numbers {
            if target_line >= total_lines {
                continue;
            }
            let (cp_line, cp_offset) = Self::checkpoint_for_line(&checkpoints, target_line);
            if target_line < cur_line || cp_line > cur_line {
                cur_line = cp_line;
                cur_offset = cp_offset;
            }
            let mut reachable = true;
            while cur_line < target_line && cur_offset < current_size {
                match self.find_line_end(cur_offset, utf16, &mut scan_budget)? {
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

    pub fn read_cached_tail(&self, start: u64, len: usize) -> Result<Vec<u8>, AppError> {
        self.read_range(start, len)
    }

    pub fn handle(&self) -> &Arc<dyn ResourceHandle> {
        &self.handle
    }
}

pub fn is_utf16_encoding(encoding: &str) -> bool {
    encoding.eq_ignore_ascii_case("UTF-16LE") || encoding.eq_ignore_ascii_case("UTF-16BE")
}

fn ends_with_newline(bytes: &[u8], utf16: bool) -> bool {
    if !utf16 {
        bytes.last() == Some(&b'\n')
    } else if bytes.len() >= 2 {
        let a = bytes[bytes.len() - 2];
        let b = bytes[bytes.len() - 1];
        (a == b'\n' && b == 0) || (a == 0 && b == b'\n')
    } else {
        false
    }
}

fn scan_all_line_offsets(bytes: &[u8], utf16: bool) -> Vec<u64> {
    let mut offsets = vec![0u64];
    for_each_newline_in_block(bytes, 0, utf16, |next| {
        if (next as usize) < bytes.len() {
            offsets.push(next);
        }
    });
    offsets
}

fn for_each_newline_in_block(
    block: &[u8],
    base_offset: u64,
    utf16: bool,
    mut on_next_line: impl FnMut(u64),
) {
    if !utf16 {
        for i in memchr::memchr_iter(b'\n', block) {
            on_next_line(base_offset + i as u64 + 1);
        }
    } else {
        let mut i = 0;
        while i + 1 < block.len() {
            if (block[i] == b'\n' && block[i + 1] == 0) || (block[i] == 0 && block[i + 1] == b'\n')
            {
                on_next_line(base_offset + i as u64 + 2);
            }
            i += 2;
        }
    }
}

/// `(newline_pos, newline_len)` of the first newline in `bytes`, if any. For
/// UTF-16 the slice is assumed unit-aligned (line starts always are).
fn find_newline_in(bytes: &[u8], utf16: bool) -> Option<(usize, usize)> {
    if !utf16 {
        memchr::memchr(b'\n', bytes).map(|pos| (pos, 1))
    } else {
        let mut i = 0;
        while i + 1 < bytes.len() {
            if (bytes[i] == b'\n' && bytes[i + 1] == 0) || (bytes[i] == 0 && bytes[i + 1] == b'\n')
            {
                return Some((i, 2));
            }
            i += 2;
        }
        None
    }
}

fn trim_line_end(bytes: &[u8], start: usize, mut end: usize, encoding: &str) -> usize {
    if is_utf16_encoding(encoding) {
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
}
