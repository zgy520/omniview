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
const INITIAL_SCAN_LINES: usize = 2000;
const MAX_COL_BYTES_PER_LINE: usize = 32 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct TextLineSlice {
    pub line_number: u64,
    pub byte_offset: u64,
    pub text: String,
    pub truncated: bool,
    pub total_line_bytes: u64,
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
        let mut out = Vec::with_capacity(line_numbers.len());
        for &line_num in line_numbers {
            let idx = line_num as usize;
            if idx >= total {
                continue;
            }
            let start_byte = self.line_offsets[idx] as usize;
            let raw_end = if idx + 1 < total {
                self.line_offsets[idx + 1] as usize
            } else {
                self.raw_bytes.len()
            };
            let trimmed_end = trim_line_end(&self.raw_bytes, start_byte, raw_end, &self.encoding);
            let raw_len = (trimmed_end - start_byte) as u64;
            let capped_end = start_byte + (trimmed_end - start_byte).min(MAX_COL_BYTES_PER_LINE);
            let mut slice = slice_line_columns(
                line_num,
                start_byte as u64,
                &self.raw_bytes[start_byte..capped_end],
                &self.encoding,
                idx == 0,
                col_start,
                max_cols,
                raw_len,
            );
            if capped_end < trimmed_end {
                slice.truncated = true;
            }
            out.push(slice);
        }
        out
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
        let mut out = Vec::with_capacity(end_idx.saturating_sub(start_idx));

        for idx in start_idx..end_idx {
            let start_byte = self.line_offsets[idx] as usize;
            let raw_end = if idx + 1 < total {
                self.line_offsets[idx + 1] as usize
            } else {
                self.raw_bytes.len()
            };
            let trimmed_end = trim_line_end(&self.raw_bytes, start_byte, raw_end, &self.encoding);
            let raw_len = (trimmed_end - start_byte) as u64;
            let capped_end = start_byte + (trimmed_end - start_byte).min(MAX_COL_BYTES_PER_LINE);
            let mut slice = slice_line_columns(
                idx as u64,
                start_byte as u64,
                &self.raw_bytes[start_byte..capped_end],
                &self.encoding,
                idx == 0,
                col_start,
                max_cols,
                raw_len,
            );
            if capped_end < trimmed_end {
                slice.truncated = true;
            }
            out.push(slice);
        }
        out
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
        })
    }
}

pub struct SparseIndexState {
    /// Byte offset of line `i * SPARSE_STRIDE` (0-indexed).
    pub checkpoints: Vec<u64>,
    pub total_lines: u64,
    pub complete: bool,
    pub encoding: String,
    pub scanned_bytes: u64,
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
        let mut storage = Self {
            handle,
            file_size: AtomicU64::new(file_size),
            cache: Mutex::new(ChunkLruCache::new()),
            index: Mutex::new(SparseIndexState {
                checkpoints: vec![0],
                total_lines: 1,
                complete: false,
                encoding,
                scanned_bytes: 0,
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

    fn read_range(&self, start_byte: u64, len: usize) -> Result<Vec<u8>, AppError> {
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

    fn scan_initial_window(&mut self) -> Result<(), AppError> {
        let mut reader = self.handle.open_seekable_reader()?;
        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut line_count = 1u64;
        let mut pos = 0u64;
        let encoding = {
            self.index
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .encoding
                .clone()
        };
        let utf16 = is_utf16_encoding(&encoding);
        let mut checkpoints = vec![0u64];

        let current_size = self.file_size();
        let mut eof = false;
        while !eof {
            let n = reader
                .read(&mut buf)
                .map_err(|e| AppError::internal(format!("initial scan: {e}")))?;
            if n == 0 {
                eof = true;
                break;
            }
            for_each_newline_in_block(&buf[..n], pos, utf16, |next_line_start| {
                if next_line_start < current_size {
                    line_count += 1;
                    if ((line_count - 1) as usize).is_multiple_of(SPARSE_STRIDE) {
                        checkpoints.push(next_line_start);
                    }
                }
            });
            pos += n as u64;
            if line_count as usize >= INITIAL_SCAN_LINES {
                break;
            }
        }

        let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        guard.checkpoints = checkpoints;
        guard.total_lines = line_count;
        guard.scanned_bytes = pos;
        guard.complete = eof || pos >= current_size;
        Ok(())
    }

    pub fn complete_background_index(&self, cancel: &CancelToken) -> Result<u64, AppError> {
        let (mut pos, mut line_count, mut checkpoints, encoding, complete) = {
            let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            (
                guard.scanned_bytes,
                guard.total_lines,
                guard.checkpoints.clone(),
                guard.encoding.clone(),
                guard.complete,
            )
        };
        if complete {
            return Ok(line_count);
        }

        let utf16 = is_utf16_encoding(&encoding);
        let mut reader = self.handle.open_seekable_reader()?;
        reader
            .seek(SeekFrom::Start(pos))
            .map_err(|e| AppError::internal(format!("bg scan seek: {e}")))?;

        let mut buf = vec![0u8; 256 * 1024];
        loop {
            if cancel.is_cancelled() {
                return Ok(line_count);
            }
            let n = reader
                .read(&mut buf)
                .map_err(|e| AppError::internal(format!("bg scan read: {e}")))?;
            if n == 0 {
                break;
            }
            let block_start = pos;
            pos += n as u64;
            let known_size = self.file_size().max(pos);
            self.file_size.store(known_size, Ordering::Release);
            for_each_newline_in_block(&buf[..n], block_start, utf16, |next_line_start| {
                if next_line_start < known_size {
                    line_count += 1;
                    if ((line_count - 1) as usize).is_multiple_of(SPARSE_STRIDE) {
                        checkpoints.push(next_line_start);
                    }
                }
            });
        }

        let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        guard.checkpoints = checkpoints;
        guard.total_lines = line_count;
        guard.scanned_bytes = pos;
        guard.complete = true;
        Ok(line_count)
    }

    pub fn sync_appended(&self, new_size: u64) -> Result<u64, AppError> {
        let old_size = self.file_size();
        if new_size <= old_size {
            return Ok(0);
        }
        {
            let mut cache_guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            cache_guard.invalidate(old_size / (CHUNK_SIZE as u64));
        }

        let (complete, encoding, old_total, mut checkpoints, mut line_count) = {
            let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            (
                guard.complete,
                guard.encoding.clone(),
                guard.total_lines,
                guard.checkpoints.clone(),
                guard.total_lines,
            )
        };

        if !complete {
            self.file_size.store(new_size, Ordering::Release);
            return Ok(0);
        }

        let utf16 = is_utf16_encoding(&encoding);
        let old_ends_with_nl = if utf16 && old_size >= 2 {
            let tail = self.read_range(old_size - 2, 2)?;
            ends_with_newline(&tail, true)
        } else if !utf16 && old_size >= 1 {
            let tail = self.read_range(old_size - 1, 1)?;
            ends_with_newline(&tail, false)
        } else {
            false
        };

        self.file_size.store(new_size, Ordering::Release);

        if old_size > 0 && old_ends_with_nl {
            line_count += 1;
            if ((line_count - 1) as usize).is_multiple_of(SPARSE_STRIDE) {
                checkpoints.push(old_size);
            }
        }

        let mut reader = self.handle.open_seekable_reader()?;
        reader
            .seek(SeekFrom::Start(old_size))
            .map_err(|e| AppError::internal(format!("tail seek: {e}")))?;

        let mut pos = old_size;
        let mut buf = vec![0u8; 256 * 1024];
        while pos < new_size {
            let max_read = ((new_size - pos) as usize).min(buf.len());
            let n = reader
                .read(&mut buf[..max_read])
                .map_err(|e| AppError::internal(format!("tail read: {e}")))?;
            if n == 0 {
                break;
            }
            for_each_newline_in_block(&buf[..n], pos, utf16, |next_line_start| {
                if next_line_start < new_size {
                    line_count += 1;
                    if ((line_count - 1) as usize).is_multiple_of(SPARSE_STRIDE) {
                        checkpoints.push(next_line_start);
                    }
                }
            });
            pos += n as u64;
        }

        let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        guard.checkpoints = checkpoints;
        guard.total_lines = line_count;
        guard.scanned_bytes = pos;
        guard.complete = true;
        Ok(line_count.saturating_sub(old_total))
    }

    pub fn reset_for_new_size(&self, new_size: u64) -> Result<u64, AppError> {
        {
            let mut cache_guard = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            cache_guard.clear();
        }
        self.file_size.store(new_size, Ordering::Release);
        {
            let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            guard.checkpoints = vec![0];
            guard.total_lines = 1;
            guard.scanned_bytes = 0;
            guard.complete = false;
        }
        let cancel = CancelToken::new();
        self.complete_background_index(&cancel)
    }

    pub fn line_start_offset(&self, target_line: u64) -> Result<u64, AppError> {
        let (checkpoints, total_lines, encoding) = {
            let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            (
                guard.checkpoints.clone(),
                guard.total_lines,
                guard.encoding.clone(),
            )
        };
        if total_lines == 0 || target_line == 0 {
            return Ok(0);
        }
        let clamped = target_line.min(total_lines.saturating_sub(1));
        let cp_idx = ((clamped as usize) / SPARSE_STRIDE).min(checkpoints.len().saturating_sub(1));
        let mut cur_line = (cp_idx * SPARSE_STRIDE) as u64;
        let mut cur_offset = checkpoints[cp_idx];
        let utf16 = is_utf16_encoding(&encoding);
        let current_size = self.file_size();
        while cur_line < clamped && cur_offset < current_size {
            cur_offset = self.find_next_line_offset(cur_offset, utf16)?;
            cur_line += 1;
        }
        Ok(cur_offset)
    }

    pub fn set_encoding(&self, encoding: String) -> Result<(u64, bool), AppError> {
        {
            let mut guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            guard.encoding = encoding;
            guard.checkpoints = vec![0];
            guard.total_lines = 1;
            guard.scanned_bytes = 0;
            guard.complete = false;
        }
        let cancel = CancelToken::new();
        let total = self.complete_background_index(&cancel)?;
        Ok((total, true))
    }

    pub fn snapshot_stats(&self) -> (u64, bool, String) {
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        (guard.total_lines, guard.complete, guard.encoding.clone())
    }

    pub fn snapshot_checkpoints(&self) -> (Vec<u64>, u64, bool, String) {
        let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
        (
            guard.checkpoints.clone(),
            guard.total_lines,
            guard.complete,
            guard.encoding.clone(),
        )
    }

    pub fn read_full_line(
        &self,
        line_number: u64,
        max_bytes: usize,
    ) -> Result<Option<TextLineSlice>, AppError> {
        let (total_lines, _, encoding) = self.snapshot_stats();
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
        let next_offset = self.find_next_line_offset(cur_offset, utf16)?;
        let raw_span = next_offset.saturating_sub(cur_offset);
        let read_len = raw_span.min(budget as u64) as usize;
        let bytes = self.read_range(cur_offset, read_len)?;
        let trimmed_end = if raw_span <= budget as u64 {
            trim_line_end(&bytes, 0, bytes.len(), &encoding)
        } else {
            bytes.len()
        };
        let text = decode_bytes(&bytes[..trimmed_end], &encoding, line_number == 0);
        Ok(Some(TextLineSlice {
            line_number,
            byte_offset: cur_offset,
            text,
            truncated: raw_span > budget as u64,
            total_line_bytes: raw_span,
        }))
    }

    pub fn read_viewport(
        &self,
        start_line: u64,
        line_count: usize,
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        let (checkpoints, total_lines, encoding) = {
            let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            (
                guard.checkpoints.clone(),
                guard.total_lines,
                guard.encoding.clone(),
            )
        };
        if total_lines == 0 || line_count == 0 {
            return Ok(Vec::new());
        }

        let target_start = start_line.min(total_lines.saturating_sub(1));
        let cp_idx =
            ((target_start as usize) / SPARSE_STRIDE).min(checkpoints.len().saturating_sub(1));
        let mut cur_line = (cp_idx * SPARSE_STRIDE) as u64;
        let mut cur_offset = checkpoints[cp_idx];
        let utf16 = is_utf16_encoding(&encoding);

        let current_size = self.file_size();
        // Advance sequentially from nearest sparse checkpoint to `target_start`.
        while cur_line < target_start && cur_offset < current_size {
            let next_offset = self.find_next_line_offset(cur_offset, utf16)?;
            cur_offset = next_offset;
            cur_line += 1;
        }

        let mut out = Vec::with_capacity(line_count);
        for _ in 0..line_count {
            if cur_offset >= current_size || cur_line >= total_lines {
                break;
            }
            let next_offset = self.find_next_line_offset(cur_offset, utf16)?;
            let raw_len = next_offset.saturating_sub(cur_offset);
            let read_len = raw_len.min(MAX_COL_BYTES_PER_LINE as u64) as usize;
            let bytes = self.read_range(cur_offset, read_len)?;
            let trimmed_end = trim_line_end(&bytes, 0, bytes.len(), &encoding);
            let mut slice = slice_line_columns(
                cur_line,
                cur_offset,
                &bytes[..trimmed_end],
                &encoding,
                cur_line == 0,
                col_start,
                max_cols,
                raw_len,
            );
            if raw_len > MAX_COL_BYTES_PER_LINE as u64 {
                slice.truncated = true;
            }
            out.push(slice);
            cur_offset = next_offset;
            cur_line += 1;
        }
        Ok(out)
    }

    pub fn read_lines_by_numbers(
        &self,
        line_numbers: &[u64],
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        let (checkpoints, total_lines, encoding) = {
            let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            (
                guard.checkpoints.clone(),
                guard.total_lines,
                guard.encoding.clone(),
            )
        };
        if total_lines == 0 || line_numbers.is_empty() {
            return Ok(Vec::new());
        }

        let current_size = self.file_size();
        let utf16 = is_utf16_encoding(&encoding);
        let mut out = Vec::with_capacity(line_numbers.len());
        let mut cur_line = 0u64;
        let mut cur_offset = checkpoints[0];

        for &target_line in line_numbers {
            if target_line >= total_lines {
                continue;
            }
            let cp_idx =
                ((target_line as usize) / SPARSE_STRIDE).min(checkpoints.len().saturating_sub(1));
            let cp_line = (cp_idx * SPARSE_STRIDE) as u64;
            if target_line < cur_line || cp_line > cur_line {
                cur_line = cp_line;
                cur_offset = checkpoints[cp_idx];
            }
            while cur_line < target_line && cur_offset < current_size {
                cur_offset = self.find_next_line_offset(cur_offset, utf16)?;
                cur_line += 1;
            }
            if cur_offset >= current_size {
                break;
            }
            let next_offset = self.find_next_line_offset(cur_offset, utf16)?;
            let raw_len = next_offset.saturating_sub(cur_offset);
            let read_len = raw_len.min(MAX_COL_BYTES_PER_LINE as u64) as usize;
            let bytes = self.read_range(cur_offset, read_len)?;
            let trimmed_end = trim_line_end(&bytes, 0, bytes.len(), &encoding);
            let mut slice = slice_line_columns(
                cur_line,
                cur_offset,
                &bytes[..trimmed_end],
                &encoding,
                cur_line == 0,
                col_start,
                max_cols,
                raw_len,
            );
            if raw_len > MAX_COL_BYTES_PER_LINE as u64 {
                slice.truncated = true;
            }
            out.push(slice);
            cur_offset = next_offset;
            cur_line += 1;
        }
        Ok(out)
    }

    /// Reads lines directly by `(line_number, byte_offset)` pairs in O(1) without waiting for sparse index completion.
    pub fn read_lines_at_offsets(
        &self,
        items: &[(u64, u64)],
        col_start: usize,
        max_cols: usize,
    ) -> Result<Vec<TextLineSlice>, AppError> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let encoding = {
            let guard = self.index.lock().unwrap_or_else(|p| p.into_inner());
            guard.encoding.clone()
        };
        let current_size = self.file_size();
        let utf16 = is_utf16_encoding(&encoding);
        let mut out = Vec::with_capacity(items.len());
        for &(line_number, byte_offset) in items {
            if byte_offset >= current_size {
                continue;
            }
            let next_offset = self.find_next_line_offset(byte_offset, utf16)?;
            let raw_len = next_offset.saturating_sub(byte_offset);
            let read_len = raw_len.min(MAX_COL_BYTES_PER_LINE as u64) as usize;
            let bytes = self.read_range(byte_offset, read_len)?;
            let trimmed_end = trim_line_end(&bytes, 0, bytes.len(), &encoding);
            let mut slice = slice_line_columns(
                line_number,
                byte_offset,
                &bytes[..trimmed_end],
                &encoding,
                line_number == 0,
                col_start,
                max_cols,
                raw_len,
            );
            if raw_len > MAX_COL_BYTES_PER_LINE as u64 {
                slice.truncated = true;
            }
            out.push(slice);
        }
        Ok(out)
    }

    fn find_next_line_offset(&self, from: u64, utf16: bool) -> Result<u64, AppError> {
        let current_size = self.file_size();
        let mut pos = from;
        while pos < current_size {
            let chunk_idx = pos / (CHUNK_SIZE as u64);
            let in_chunk = (pos % (CHUNK_SIZE as u64)) as usize;
            let chunk = self.read_chunk(chunk_idx)?;
            if in_chunk >= chunk.len() {
                break;
            }
            if !utf16 {
                if let Some(rel) = memchr::memchr(b'\n', &chunk[in_chunk..]) {
                    return Ok(pos + rel as u64 + 1);
                }
                pos += (chunk.len() - in_chunk) as u64;
            } else {
                let slice = &chunk[in_chunk..];
                let mut i = 0;
                while i + 1 < slice.len() {
                    if slice[i] == b'\n' && slice[i + 1] == 0
                        || slice[i] == 0 && slice[i + 1] == b'\n'
                    {
                        return Ok(pos + i as u64 + 2);
                    }
                    i += 2;
                }
                pos += (chunk.len() - in_chunk) as u64;
            }
        }
        Ok(current_size)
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
    // Cap byte slice passed to decoder when col_start is near start to protect ultra-long single lines.
    let decoded = decode_bytes(line_bytes, encoding, at_file_start);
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
    let mut has_more = false;
    for (taken, ch) in chars.enumerate() {
        if taken >= safe_max_cols {
            has_more = true;
            break;
        }
        text.push(ch);
    }

    TextLineSlice {
        line_number,
        byte_offset,
        text,
        truncated: has_more,
        total_line_bytes,
    }
}
