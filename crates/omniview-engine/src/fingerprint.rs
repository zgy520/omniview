use omniview_core::{AppError, CancelToken, ResourceHandle};
use std::io::{Read, SeekFrom};

const EDGE_SAMPLE_BYTES: usize = 64 * 1024;
const FULL_CHUNK_BYTES: usize = 256 * 1024;
pub const SYNC_FULL_HASH_MAX_BYTES: u64 = 1024 * 1024;

pub struct InitialFingerprints {
    pub fast: String,
    /// Full BLAKE3 and the bytes it covers, for files small enough to hash at once.
    pub full: Option<(String, Vec<u8>)>,
    pub observation: omniview_core::ResourceObservation,
}

/// Computes the initial fast fingerprint (`head 64KB + tail 64KB + size`) and, for small files
/// (`<= SYNC_FULL_HASH_MAX_BYTES`), also computes the full BLAKE3 hash synchronously in one pass.
///
/// The returned observation is taken from the same opened object as the
/// fingerprint reader, and the fingerprint is computed from that reader's
/// actual length with exact edge reads. Cached handle size is never used to
/// position the tail, and a short read is an error rather than a fingerprint
/// stitched from a second reader.
///
/// The content of a synchronously hashed file is returned too, so that a prefix
/// of it can be hashed without reading the file again.
pub fn compute_initial_fingerprints(
    handle: &dyn ResourceHandle,
) -> Result<InitialFingerprints, AppError> {
    let (mut reader, obs) = handle.open_seekable_reader_observed(&CancelToken::new())?;
    let actual_size = reader
        .seek(SeekFrom::End(0))
        .map_err(|e| AppError::internal(format!("seek end: {e}")))?;
    if obs.size_bytes.is_some_and(|size| size != actual_size) {
        return Err(AppError::resource_status_error("source_changed", true));
    }

    if actual_size <= SYNC_FULL_HASH_MAX_BYTES {
        reader
            .seek(SeekFrom::Start(0))
            .map_err(|e| AppError::internal(format!("seek start: {e}")))?;
        let mut buf = Vec::with_capacity(actual_size as usize);
        let read_len = read_to_limit(&mut reader, &mut buf, SYNC_FULL_HASH_MAX_BYTES as usize + 1)?;
        if read_len as u64 != actual_size {
            return Err(AppError::resource_status_error("source_changed", true));
        }
        let fast_fp = fast_fingerprint_from_bytes(actual_size, &buf);
        let full_hex = blake3::hash(&buf).to_hex().to_string();
        return Ok(InitialFingerprints {
            fast: fast_fp,
            full: Some((full_hex, buf)),
            observation: obs,
        });
    }

    let fast_fp = compute_fast_fingerprint_with_reader(reader.as_mut(), actual_size)?;
    Ok(InitialFingerprints {
        fast: fast_fp,
        full: None,
        observation: obs,
    })
}

fn fast_fingerprint_from_bytes(size: u64, buf: &[u8]) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(&size.to_le_bytes());
    let head_len = buf.len().min(EDGE_SAMPLE_BYTES);
    hasher.update(&buf[..head_len]);
    if buf.len() > EDGE_SAMPLE_BYTES {
        let tail_start = buf.len().saturating_sub(EDGE_SAMPLE_BYTES);
        hasher.update(&buf[tail_start..]);
    }
    hasher.finalize().to_hex().to_string()
}

/// Stage 1 fingerprint (`head 64KB + tail 64KB + file_size`) completing in < 1 ms even on huge files.
pub fn compute_fast_fingerprint(handle: &dyn ResourceHandle) -> Result<String, AppError> {
    let (mut reader, obs) = handle.open_seekable_reader_observed(&CancelToken::new())?;
    let actual_size = reader
        .seek(SeekFrom::End(0))
        .map_err(|e| AppError::internal(format!("seek end: {e}")))?;
    if obs.size_bytes.is_some_and(|size| size != actual_size) {
        return Err(AppError::resource_status_error("source_changed", true));
    }
    compute_fast_fingerprint_with_reader(reader.as_mut(), actual_size)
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
    let head_len = size.min(EDGE_SAMPLE_BYTES as u64) as usize;
    let mut buf = vec![0u8; EDGE_SAMPLE_BYTES];
    let head_read = read_up_to(reader, &mut buf[..head_len])?;
    if head_read != head_len {
        return Err(AppError::resource_status_error("source_changed", true));
    }
    hasher.update(&buf[..head_read]);

    if size > EDGE_SAMPLE_BYTES as u64 {
        let tail_offset = size.saturating_sub(EDGE_SAMPLE_BYTES as u64);
        reader
            .seek(SeekFrom::Start(tail_offset))
            .map_err(|e| AppError::internal(format!("seek tail: {e}")))?;
        let tail_read = read_up_to(reader, &mut buf)?;
        if tail_read != EDGE_SAMPLE_BYTES {
            return Err(AppError::resource_status_error("source_changed", true));
        }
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

/// Snapshot of the identity-relevant stat fields captured when a document is
/// opened, used to detect replacement/modification during background hashing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IdentityStat {
    pub size_bytes: Option<u64>,
    pub modified_unix_nanos: Option<u128>,
    pub created_unix_nanos: Option<u128>,
    pub object_identity: Option<omniview_core::ObjectIdentity>,
    pub source_revision: Option<omniview_core::SourceRevision>,
}

impl IdentityStat {
    pub fn capture(handle: &dyn ResourceHandle) -> Self {
        let obs = handle.observe_status(&CancelToken::new()).ok();
        let live = handle.live_stat().ok().flatten();
        Self {
            size_bytes: obs
                .as_ref()
                .and_then(|o| o.size_bytes)
                .or_else(|| live.map(|stat| stat.size_bytes))
                .or_else(|| handle.size_bytes()),
            modified_unix_nanos: obs
                .as_ref()
                .and_then(|o| o.modified_unix_nanos)
                .or_else(|| live.and_then(|stat| stat.modified_unix_nanos)),
            created_unix_nanos: obs
                .as_ref()
                .and_then(|o| o.created_unix_nanos)
                .or_else(|| live.and_then(|stat| stat.created_unix_nanos)),
            object_identity: obs.as_ref().and_then(|o| o.object_identity.clone()),
            source_revision: obs.as_ref().and_then(|o| o.source_revision.clone()),
        }
    }

    pub fn from_observation(obs: &omniview_core::ResourceObservation) -> Self {
        Self {
            size_bytes: obs.size_bytes,
            modified_unix_nanos: obs.modified_unix_nanos,
            created_unix_nanos: obs.created_unix_nanos,
            object_identity: obs.object_identity.clone(),
            source_revision: obs.source_revision.clone(),
        }
    }

    /// Strict match for binding a background hash to the opened identity:
    /// missing evidence does not count as agreement. Size must be known and
    /// equal; timestamps must agree in presence and value; identity/revision,
    /// when present on either side, must be comparable and equal.
    pub fn matches(&self, other: &Self) -> bool {
        if !matches!((self.size_bytes, other.size_bytes), (Some(a), Some(b)) if a == b) {
            return false;
        }
        if self.modified_unix_nanos != other.modified_unix_nanos
            || self.created_unix_nanos != other.created_unix_nanos
        {
            return false;
        }
        match (&self.object_identity, &other.object_identity) {
            (Some(a), Some(b)) if a.same_object(b) == Some(true) => {}
            (None, None) => {}
            _ => return false,
        }
        match (&self.source_revision, &other.source_revision) {
            (Some(a), Some(b)) if a.same_content(b) == Some(true) => {}
            (None, None) => {}
            _ => return false,
        }
        true
    }
}

/// Background full hash with TOCTOU re-verification: the fast fingerprint and
/// stat snapshot must still match before hashing, the byte count hashed must
/// equal the expected size (when known), and both must still match after.
/// Any drift discards the result (`Ok(None)`) instead of binding a hash of
/// different content to the opened identity.
///
/// With `prefix_len`, the hash of that many leading bytes is taken in the same
/// pass and returned second; it is `None` when the content is shorter.
pub fn compute_full_blake3_verified(
    handle: &dyn ResourceHandle,
    cancel: &CancelToken,
    expected_fast_fingerprint: &str,
    expected_stat: IdentityStat,
    prefix_len: Option<u64>,
) -> Result<Option<(String, Option<String>)>, AppError> {
    if !IdentityStat::capture(handle).matches(&expected_stat) {
        return Ok(None);
    }
    if compute_fast_fingerprint(handle)? != expected_fast_fingerprint {
        return Ok(None);
    }
    let (mut reader, reader_obs) = handle.open_seekable_reader_observed(cancel)?;
    if !IdentityStat::from_observation(&reader_obs).matches(&expected_stat)
        && reader_obs.scope != omniview_core::ObservationScope::Cached
    {
        return Ok(None);
    }
    let mut hasher = blake3::Hasher::new();
    let mut buf = vec![0u8; FULL_CHUNK_BYTES];
    let mut total: u64 = 0;
    let mut prefix = None;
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
        // Stop at the prefix boundary once, wherever it falls inside the chunk.
        let split = prefix_len
            .and_then(|len| len.checked_sub(total))
            .filter(|&rest| rest > 0 && rest <= n as u64)
            .map_or(0, |rest| rest as usize);
        if split > 0 {
            hasher.update(&buf[..split]);
            prefix = Some(hasher.finalize().to_hex().to_string());
        }
        hasher.update(&buf[split..n]);
        total += n as u64;
    }
    if let Some(expected_size) = expected_stat.size_bytes {
        if total != expected_size {
            return Ok(None);
        }
    }
    if !IdentityStat::capture(handle).matches(&expected_stat) {
        return Ok(None);
    }
    if compute_fast_fingerprint(handle)? != expected_fast_fingerprint {
        return Ok(None);
    }
    Ok(Some((hasher.finalize().to_hex().to_string(), prefix)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::{LiveResourceStat, ReadSeek, ResourceUri};
    use std::io::Cursor;
    use std::path::Path;
    use std::sync::Mutex;

    struct MemHandle {
        uri: ResourceUri,
        data: Mutex<Vec<u8>>,
        mtime: Mutex<Option<u128>>,
    }

    impl ResourceHandle for MemHandle {
        fn uri(&self) -> &ResourceUri {
            &self.uri
        }
        fn try_local_path(&self) -> Option<&Path> {
            None
        }
        fn size_bytes(&self) -> Option<u64> {
            Some(self.data.lock().unwrap().len() as u64)
        }
        fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.data.lock().unwrap().clone())))
        }
        fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
            Ok(Box::new(Cursor::new(self.data.lock().unwrap().clone())))
        }
        fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
            Ok(Some(LiveResourceStat {
                size_bytes: self.data.lock().unwrap().len() as u64,
                modified_unix_nanos: *self.mtime.lock().unwrap(),
                created_unix_nanos: None,
            }))
        }
    }

    #[test]
    fn verified_hash_discards_result_when_content_or_mtime_drifts() {
        let handle = MemHandle {
            uri: ResourceUri::parse("file:///tmp/big.log").unwrap(),
            data: Mutex::new(vec![b'a'; 2 * 1024 * 1024]),
            mtime: Mutex::new(Some(100)),
        };
        let fast = compute_fast_fingerprint(&handle).unwrap();
        let stat = IdentityStat::capture(&handle);
        let cancel = CancelToken::new();
        let content = vec![b'a'; 2 * 1024 * 1024];
        let hex = |len: usize| blake3::hash(&content[..len]).to_hex().to_string();
        let run =
            |len| compute_full_blake3_verified(&handle, &cancel, &fast, stat.clone(), len).unwrap();
        assert_eq!(run(None), Some((hex(content.len()), None)));
        // The prefix may end inside a chunk, on a chunk edge or at the very end.
        for len in [
            1,
            FULL_CHUNK_BYTES,
            FULL_CHUNK_BYTES + 1,
            1_500_000,
            content.len(),
        ] {
            assert_eq!(
                run(Some(len as u64)),
                Some((hex(content.len()), Some(hex(len))))
            );
        }
        assert_eq!(
            run(Some(content.len() as u64 + 1)),
            Some((hex(content.len()), None))
        );

        // Middle bytes change (fast fingerprint unchanged): mtime drift discards.
        handle.data.lock().unwrap()[1024 * 1024] = b'b';
        *handle.mtime.lock().unwrap() = Some(200);
        assert_eq!(
            compute_full_blake3_verified(&handle, &cancel, &fast, stat.clone(), None).unwrap(),
            None
        );

        // Head bytes change: fast fingerprint mismatch discards even with
        // the original mtime restored.
        *handle.mtime.lock().unwrap() = Some(100);
        handle.data.lock().unwrap()[0] = b'z';
        assert_eq!(
            compute_full_blake3_verified(&handle, &cancel, &fast, stat.clone(), None).unwrap(),
            None
        );
    }
}
