use omniview_core::{AppError, CancelToken, ResourceHandle};
use std::io::{Read, SeekFrom};

const EDGE_SAMPLE_BYTES: usize = 64 * 1024;
const FULL_CHUNK_BYTES: usize = 256 * 1024;
pub const SYNC_FULL_HASH_MAX_BYTES: u64 = 1024 * 1024;

/// Computes the initial fast fingerprint (`head 64KB + tail 64KB + size`) and, for small files
/// (`<= SYNC_FULL_HASH_MAX_BYTES`), also computes the full BLAKE3 hash synchronously in one pass.
pub fn compute_initial_fingerprints(
    handle: &dyn ResourceHandle,
) -> Result<(String, Option<String>), AppError> {
    let mut reader = handle.open_seekable_reader()?;
    let size = handle
        .size_bytes()
        .unwrap_or_else(|| reader.seek(SeekFrom::End(0)).unwrap_or(0));

    if size <= SYNC_FULL_HASH_MAX_BYTES {
        reader
            .seek(SeekFrom::Start(0))
            .map_err(|e| AppError::internal(format!("seek start: {e}")))?;
        let mut buf = Vec::with_capacity(size as usize);
        let read_len = read_to_limit(&mut reader, &mut buf, SYNC_FULL_HASH_MAX_BYTES as usize + 1)?;
        let actual_size = read_len as u64;

        let mut fast_hasher = blake3::Hasher::new();
        fast_hasher.update(&actual_size.to_le_bytes());
        let head_len = buf.len().min(EDGE_SAMPLE_BYTES);
        fast_hasher.update(&buf[..head_len]);
        if buf.len() > EDGE_SAMPLE_BYTES {
            let tail_start = buf.len().saturating_sub(EDGE_SAMPLE_BYTES);
            fast_hasher.update(&buf[tail_start..]);
        }
        let fast_fp = fast_hasher.finalize().to_hex().to_string();

        if actual_size <= SYNC_FULL_HASH_MAX_BYTES {
            let full_hex = blake3::hash(&buf).to_hex().to_string();
            return Ok((fast_fp, Some(full_hex)));
        }
        // Stream exceeded SYNC_FULL_HASH_MAX_BYTES despite missing/stale size_bytes; fall back to tail seek.
        let mut tail_reader = handle.open_seekable_reader()?;
        let real_size = tail_reader.seek(SeekFrom::End(0)).unwrap_or(actual_size);
        let mut fallback_hasher = blake3::Hasher::new();
        fallback_hasher.update(&real_size.to_le_bytes());
        fallback_hasher.update(&buf[..buf.len().min(EDGE_SAMPLE_BYTES)]);
        if real_size > EDGE_SAMPLE_BYTES as u64 {
            let tail_offset = real_size.saturating_sub(EDGE_SAMPLE_BYTES as u64);
            tail_reader
                .seek(SeekFrom::Start(tail_offset))
                .map_err(|e| AppError::internal(format!("seek tail: {e}")))?;
            let mut tail_buf = vec![0u8; EDGE_SAMPLE_BYTES];
            let tail_read = read_up_to(&mut tail_reader, &mut tail_buf)?;
            fallback_hasher.update(&tail_buf[..tail_read]);
        }
        return Ok((fallback_hasher.finalize().to_hex().to_string(), None));
    }

    let fast_fp = compute_fast_fingerprint_with_reader(reader.as_mut(), size)?;
    Ok((fast_fp, None))
}

/// Stage 1 fingerprint (`head 64KB + tail 64KB + file_size`) completing in < 1 ms even on huge files.
pub fn compute_fast_fingerprint(handle: &dyn ResourceHandle) -> Result<String, AppError> {
    let mut reader = handle.open_seekable_reader()?;
    let size = handle
        .size_bytes()
        .unwrap_or_else(|| reader.seek(SeekFrom::End(0)).unwrap_or(0));
    compute_fast_fingerprint_with_reader(reader.as_mut(), size)
}

fn compute_fast_fingerprint_with_reader(
    reader: &mut dyn omniview_core::ReadSeek,
    size: u64,
) -> Result<String, AppError> {
    let mut hasher = blake3::Hasher::new();
    hasher.update(&size.to_le_bytes());

    reader
        .seek(SeekFrom::Start(0))
        .map_err(|e| AppError::internal(format!("seek start: {e}")))?;

    let mut buf = vec![0u8; EDGE_SAMPLE_BYTES];
    let head_read = read_up_to(reader, &mut buf)?;
    hasher.update(&buf[..head_read]);

    if size > EDGE_SAMPLE_BYTES as u64 {
        let tail_offset = size.saturating_sub(EDGE_SAMPLE_BYTES as u64);
        reader
            .seek(SeekFrom::Start(tail_offset))
            .map_err(|e| AppError::internal(format!("seek tail: {e}")))?;
        let tail_read = read_up_to(reader, &mut buf)?;
        hasher.update(&buf[..tail_read]);
    }

    Ok(hasher.finalize().to_hex().to_string())
}

/// Stage 2 background full-content BLAKE3 hash with cooperative `CancelToken`.
pub fn compute_full_blake3(
    handle: &dyn ResourceHandle,
    cancel: &CancelToken,
) -> Result<Option<String>, AppError> {
    let mut reader = handle.open_reader()?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; FULL_CHUNK_BYTES];

    loop {
        if cancel.is_cancelled() {
            return Ok(None);
        }
        let n = reader
            .read(&mut buf)
            .map_err(|e| AppError::internal(format!("hash read: {e}")))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }

    Ok(Some(hasher.finalize().to_hex().to_string()))
}

fn read_up_to(reader: &mut dyn Read, buf: &mut [u8]) -> Result<usize, AppError> {
    let mut total = 0usize;
    while total < buf.len() {
        let n = reader
            .read(&mut buf[total..])
            .map_err(|e| AppError::internal(format!("sample read: {e}")))?;
        if n == 0 {
            break;
        }
        total += n;
    }
    Ok(total)
}

fn read_to_limit(
    reader: &mut dyn Read,
    out: &mut Vec<u8>,
    limit: usize,
) -> Result<usize, AppError> {
    let mut chunk = [0u8; 64 * 1024];
    while out.len() < limit {
        let max_read = (limit - out.len()).min(chunk.len());
        let n = reader
            .read(&mut chunk[..max_read])
            .map_err(|e| AppError::internal(format!("sample read: {e}")))?;
        if n == 0 {
            break;
        }
        out.extend_from_slice(&chunk[..n]);
    }
    Ok(out.len())
}
