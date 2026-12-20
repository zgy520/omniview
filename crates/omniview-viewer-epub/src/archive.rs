use chardetng::EncodingDetector;
use encoding_rs::Encoding;
use omniview_core::{AppError, ByteRangeSpec, CancelToken, ReadSeek, ResourceHandle};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufReader, Cursor, Read, Seek};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use zip::ZipArchive;

const SMALL_EPUB_THRESHOLD: u64 = 4 * 1024 * 1024;
const MAX_TEXT_ENTRY_BYTES: u64 = 64 * 1024 * 1024;
const MAX_RESOURCE_ENTRY_BYTES: u64 = 512 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 4 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES: usize = 50_000;
const ENTRY_CACHE_CAP_BYTES: usize = 16 * 1024 * 1024;

struct EntryInfo {
    index: usize,
    size: u64,
}

pub struct EpubArchive {
    inner: Mutex<ArchiveKind>,
    /// Retained so a contended read can open its own archive instead of
    /// queueing behind an in-progress inflate holding `inner`.
    handle: Arc<dyn ResourceHandle>,
    memory_bytes: Option<Arc<[u8]>>,
    /// Exact normalized path -> first archive entry name with that path.
    index_exact: HashMap<String, String>,
    /// First central-directory index for each retained entry name so exact
    /// duplicate ZIP entries still resolve deterministically to the first one.
    first_index: HashMap<String, EntryInfo>,
    /// Lowercased normalized path -> entry name, only when unambiguous:
    /// two distinct paths differing only by case remove the ci entry, so a
    /// case-insensitive lookup can never silently pick a shadow entry.
    index_ci: HashMap<String, String>,
    /// Normalized paths claimed by more than one entry (exact duplicates,
    /// `a/./b` vs `a/b`, `%61/b` vs `a/b`, case variants). First entry in
    /// central-directory order wins deterministically; later entries are
    /// unreachable and the collision is recorded here.
    ambiguous_paths: HashSet<String>,
    /// Uncompressed bytes of the distinct entries inflated so far (zip-bomb guard).
    cumulative_unpacked: AtomicU64,
    /// Entries already counted in `cumulative_unpacked`; re-reading an evicted or uncacheable
    /// entry (e.g. every Range request of a large video) must not count again.
    counted_entries: Mutex<HashSet<String>>,
    /// Per-entry in-flight gate so concurrent uncached reads of the same
    /// entry serialize their cap reservation, inflation, and reconciliation.
    in_flight_entries: Mutex<HashMap<String, EntryFlightGate>>,
    total_unpacked_cap: u64,
    cache: Mutex<EntryLruCache>,
}

type EntryFlightGate = Arc<(Mutex<bool>, Condvar)>;

enum ArchiveRef<'a> {
    Memory(&'a mut ZipArchive<Cursor<Arc<[u8]>>>),
    Stream(&'a mut ZipArchive<BufReader<Box<dyn ReadSeek + Send>>>),
}

enum ArchiveKind {
    Memory(ZipArchive<Cursor<Arc<[u8]>>>),
    /// Large EPUBs retain no reader: every entry read reopens through the
    /// observed handle, so an in-place rewrite cannot be read through a
    /// resident handle against the old central directory.
    Stream,
}

struct EntryLruCache {
    total_bytes: usize,
    order: VecDeque<String>,
    map: HashMap<String, Arc<[u8]>>,
}

impl EntryLruCache {
    fn new() -> Self {
        Self {
            total_bytes: 0,
            order: VecDeque::new(),
            map: HashMap::new(),
        }
    }

    fn get(&mut self, key: &str) -> Option<Arc<[u8]>> {
        let val = self.map.get(key).cloned()?;
        self.order.retain(|k| k != key);
        self.order.push_back(key.to_string());
        Some(val)
    }

    fn insert(&mut self, key: String, bytes: Arc<[u8]>) {
        if bytes.len() > ENTRY_CACHE_CAP_BYTES / 2 {
            return;
        }
        if let Some(prev) = self.map.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(prev.len());
            self.order.retain(|k| k != &key);
        }
        while self.total_bytes + bytes.len() > ENTRY_CACHE_CAP_BYTES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.map.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.len());
            }
        }
        self.total_bytes += bytes.len();
        self.order.push_back(key.clone());
        self.map.insert(key, bytes);
    }
}

impl EpubArchive {
    pub fn open(handle: Arc<dyn ResourceHandle>) -> Result<Self, AppError> {
        let handle = omniview_core::ObservedHandle::wrap(handle);
        let size_hint = handle.size_bytes();
        let is_small = size_hint
            .map(|sz| sz < SMALL_EPUB_THRESHOLD)
            .unwrap_or(false);

        let mut memory_bytes: Option<Arc<[u8]>> = None;
        let small_bytes = if is_small {
            let mut reader = handle.open_reader()?;
            let mut bytes = Vec::with_capacity(size_hint.unwrap_or(4096) as usize);
            // Cap the snapshot read: a file that grew past the threshold
            // between stat and read falls through to the stream path.
            reader
                .by_ref()
                .take(SMALL_EPUB_THRESHOLD + 1)
                .read_to_end(&mut bytes)
                .map_err(|e| AppError::internal(format!("read epub bytes: {e}")))?;
            if (bytes.len() as u64) <= SMALL_EPUB_THRESHOLD {
                Some(bytes)
            } else {
                None
            }
        } else {
            None
        };
        let mut kind = if let Some(bytes) = small_bytes {
            // File handle dropped immediately here -> zero Windows file lock!
            let shared: Arc<[u8]> = Arc::from(bytes.into_boxed_slice());
            memory_bytes = Some(Arc::clone(&shared));
            let archive = ZipArchive::new(Cursor::new(shared))
                .map_err(|e| AppError::corrupted_document(format!("invalid epub zip: {e}")))?;
            ArchiveKind::Memory(archive)
        } else {
            ArchiveKind::Stream
        };

        let entries = match &mut kind {
            ArchiveKind::Memory(z) => validate_and_collect_names(z)?,
            ArchiveKind::Stream => {
                let seeker = handle.open_seekable_reader()?;
                let mut archive = ZipArchive::new(BufReader::with_capacity(64 * 1024, seeker))
                    .map_err(|e| AppError::corrupted_document(format!("invalid epub zip: {e}")))?;
                validate_and_collect_names(&mut archive)?
            }
        };
        let mut index_exact: HashMap<String, String> = HashMap::with_capacity(entries.len());
        let mut first_index: HashMap<String, EntryInfo> = HashMap::with_capacity(entries.len());
        let mut index_ci: HashMap<String, String> = HashMap::with_capacity(entries.len());
        let mut ambiguous_paths: HashSet<String> = HashSet::new();
        for (name, info) in entries {
            let Some(norm) = normalize_archive_path(&name) else {
                continue;
            };
            let lower = norm.to_ascii_lowercase();
            if index_exact.contains_key(&norm) {
                // Exact-normalized collision (exact duplicate, `a/./b`, `%61/b`):
                // first entry wins, later ones are shadowed and marked.
                ambiguous_paths.insert(lower);
                continue;
            }
            index_exact.insert(norm.clone(), name.clone());
            first_index.insert(name.clone(), info);
            match index_ci.get(&lower) {
                None => {
                    if !ambiguous_paths.contains(&lower) {
                        index_ci.insert(lower, name);
                    }
                }
                Some(existing) if *existing != name => {
                    // Case-only collision: exact-case lookup still works for
                    // both, but the ci fallback must not guess.
                    index_ci.remove(&lower);
                    ambiguous_paths.insert(lower);
                }
                _ => {}
            }
        }

        Ok(Self {
            inner: Mutex::new(kind),
            handle,
            memory_bytes,
            index_exact,
            first_index,
            index_ci,
            ambiguous_paths,
            cumulative_unpacked: AtomicU64::new(0),
            counted_entries: Mutex::new(HashSet::new()),
            in_flight_entries: Mutex::new(HashMap::new()),
            total_unpacked_cap: MAX_TOTAL_UNCOMPRESSED_BYTES,
            cache: Mutex::new(EntryLruCache::new()),
        })
    }

    /// Resolves a request path to the actual entry name: exact normalized
    /// match first, then the unambiguous case-insensitive index. Returns
    /// `None` for unknown paths and for ci-ambiguous ones (case variants),
    /// never a guessed shadow entry.
    fn resolve_entry_name(&self, normalized: &str) -> Option<String> {
        if let Some(name) = self.index_exact.get(normalized) {
            return Some(name.clone());
        }
        self.index_ci.get(&normalized.to_ascii_lowercase()).cloned()
    }

    /// Whether `path` collides with another entry after normalization
    /// (duplicate / `a/./b` / `%61/b` / case variant). First entry wins.
    pub fn is_ambiguous_path(&self, path: &str) -> bool {
        normalize_archive_path(path)
            .map(|n| self.ambiguous_paths.contains(&n.to_ascii_lowercase()))
            .unwrap_or(false)
    }

    pub fn ambiguous_path_count(&self) -> usize {
        self.ambiguous_paths.len()
    }

    /// Runs `f` against the shared archive when free; when another read is
    /// inflating, opens a private archive over the same bytes/handle so
    /// reads do not queue behind one long inflate holding the whole lock.
    fn with_archive<T>(
        &self,
        f: impl FnOnce(ArchiveRef<'_>) -> Result<T, AppError>,
    ) -> Result<T, AppError> {
        // Stream archives are never retained: reopen through the observed
        // handle for every read so replacement/in-place rewrite is checked
        // against the adopted baseline instead of read via a resident file.
        if self.memory_bytes.is_none() {
            let seeker = self.handle.open_seekable_reader()?;
            let mut archive = ZipArchive::new(BufReader::with_capacity(64 * 1024, seeker))
                .map_err(|e| AppError::corrupted_document(format!("invalid epub zip: {e}")))?;
            return f(ArchiveRef::Stream(&mut archive));
        }
        match self.inner.try_lock() {
            Ok(mut guard) => match &mut *guard {
                ArchiveKind::Memory(z) => f(ArchiveRef::Memory(z)),
                ArchiveKind::Stream => unreachable!("stream archives are not retained"),
            },
            Err(std::sync::TryLockError::Poisoned(poisoned)) => match &mut *poisoned.into_inner() {
                ArchiveKind::Memory(z) => f(ArchiveRef::Memory(z)),
                ArchiveKind::Stream => unreachable!("stream archives are not retained"),
            },
            Err(std::sync::TryLockError::WouldBlock) => {
                let bytes = self.memory_bytes.as_ref().expect("memory archive");
                let mut fresh = ZipArchive::new(Cursor::new(Arc::clone(bytes)))
                    .map_err(|e| AppError::corrupted_document(format!("invalid epub zip: {e}")))?;
                f(ArchiveRef::Memory(&mut fresh))
            }
        }
    }

    pub fn entry_size(&self, normalized_path: &str) -> u64 {
        let Some(actual_name) = self.resolve_entry_name(normalized_path) else {
            return 0;
        };
        self.first_index
            .get(&actual_name)
            .map_or(0, |entry| entry.size)
    }

    pub fn has_entry(&self, normalized_path: &str) -> bool {
        self.resolve_entry_name(normalized_path).is_some()
    }

    /// Drops cached entry bytes (memory trim); indexes and the cumulative
    /// uncompressed accounting stay, so the zip-bomb cap cannot be reset.
    pub fn clear_cache(&self) {
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        cache.map.clear();
        cache.order.clear();
        cache.total_bytes = 0;
    }

    pub fn read_entry(&self, raw_path: &str) -> Result<Vec<u8>, AppError> {
        Ok(self.read_entry_arc(raw_path)?.to_vec())
    }

    pub fn read_entry_arc(&self, raw_path: &str) -> Result<Arc<[u8]>, AppError> {
        self.read_entry_arc_with_limit(raw_path, MAX_TEXT_ENTRY_BYTES)
    }

    pub fn read_resource_arc(&self, raw_path: &str) -> Result<Arc<[u8]>, AppError> {
        self.read_entry_arc_with_limit(raw_path, MAX_RESOURCE_ENTRY_BYTES)
    }

    /// Bounded byte-range read of a resource entry (EPUB-09): a large media
    /// entry is inflated only up to the end of the requested slice and only
    /// the slice is retained, instead of materializing the whole entry for
    /// every Range request. Entries small enough for the entry cache take
    /// the full-read path so later ranges hit the cache.
    pub fn read_resource_range(
        &self,
        raw_path: &str,
        spec: ByteRangeSpec,
        cancel: Option<&CancelToken>,
    ) -> Result<EntryRangeOutcome, AppError> {
        let normalized = normalize_archive_path(raw_path)
            .ok_or_else(|| AppError::invalid_uri(&format!("epub path: {raw_path}")))?;
        let actual_name = self
            .resolve_entry_name(&normalized)
            .ok_or_else(|| AppError::file_not_found(&normalized))?;
        let entry = self
            .first_index
            .get(&actual_name)
            .ok_or_else(|| AppError::file_not_found(&normalized))?;
        let total = entry.size;
        if total > MAX_RESOURCE_ENTRY_BYTES {
            return Err(AppError::corrupted_document(format!(
                "epub entry {actual_name} exceeds size cap"
            )));
        }
        let Some((start, mut end)) = resolve_range_bounds(spec, total) else {
            return Ok(EntryRangeOutcome::Unsatisfiable { total });
        };
        let is_large = total > (ENTRY_CACHE_CAP_BYTES / 2) as u64;
        if is_large && matches!(spec, ByteRangeSpec::From { end: None, .. }) {
            end = end.min(start.saturating_add(MAX_OPEN_RANGE_CHUNK_BYTES - 1));
        }
        let slice = |bytes: &[u8]| {
            let actual_total = bytes.len() as u64;
            let Some((s, mut e)) = resolve_range_bounds(spec, actual_total) else {
                return EntryRangeOutcome::Unsatisfiable {
                    total: actual_total,
                };
            };
            if actual_total > (ENTRY_CACHE_CAP_BYTES / 2) as u64
                && matches!(spec, ByteRangeSpec::From { end: None, .. })
            {
                e = e.min(s.saturating_add(MAX_OPEN_RANGE_CHUNK_BYTES - 1));
            }
            EntryRangeOutcome::Satisfied(EntryRange {
                bytes: bytes[s as usize..=e as usize].to_vec(),
                total: actual_total,
                start: s,
                end: e,
            })
        };
        {
            let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(&actual_name) {
                if (hit.len() as u64) == total {
                    return Ok(slice(&hit));
                }
            }
        }
        if !is_large {
            let bytes = self.read_entry_arc_with_limit(raw_path, MAX_RESOURCE_ENTRY_BYTES)?;
            return Ok(slice(&bytes));
        }
        if cancel.is_some_and(|c| c.is_cancelled()) {
            return Err(AppError::internal("epub entry range read cancelled"));
        }
        let _flight = self.acquire_entry_flight(&actual_name);
        {
            let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(&actual_name) {
                if (hit.len() as u64) == total {
                    return Ok(slice(&hit));
                }
            }
        }
        let reserved = self.reserve_counted(&actual_name, total)?;
        let result = self.with_archive(|kind| match kind {
            ArchiveRef::Memory(z) => {
                read_zip_entry_range(z, entry.index, &actual_name, start, end, cancel)
            }
            ArchiveRef::Stream(z) => {
                read_zip_entry_range(z, entry.index, &actual_name, start, end, cancel)
            }
        });
        match result {
            Ok(bytes) => Ok(EntryRangeOutcome::Satisfied(EntryRange {
                bytes,
                total,
                start,
                end,
            })),
            Err(err) => {
                self.rollback_counted(&actual_name, reserved);
                Err(err)
            }
        }
    }

    /// Reserves `declared` against the cumulative uncompressed cap before
    /// inflating, so a zip bomb is rejected without the work. Re-reads of an
    /// already-counted entry reserve nothing (`Ok(None)`).
    fn reserve_counted(&self, actual_name: &str, declared: u64) -> Result<Option<u64>, AppError> {
        let mut counted = self
            .counted_entries
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if counted.contains(actual_name) {
            return Ok(None);
        }
        let next_total = self
            .cumulative_unpacked
            .load(Ordering::Relaxed)
            .saturating_add(declared);
        if next_total > self.total_unpacked_cap {
            return Err(AppError::corrupted_document(
                "epub total uncompressed size exceeds cap",
            ));
        }
        self.cumulative_unpacked
            .store(next_total, Ordering::Relaxed);
        counted.insert(actual_name.to_string());
        Ok(Some(declared))
    }

    fn rollback_counted(&self, actual_name: &str, reserved: Option<u64>) {
        if let Some(declared) = reserved {
            let mut counted = self
                .counted_entries
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            counted.remove(actual_name);
            self.cumulative_unpacked.store(
                self.cumulative_unpacked
                    .load(Ordering::Relaxed)
                    .saturating_sub(declared),
                Ordering::Relaxed,
            );
        }
    }

    /// Reads at most `limit` bytes from the start of an entry without inflating the rest, e.g. to
    /// sniff a document's `<html>` / `<body>` attributes. Served from the entry cache when present.
    pub fn read_entry_prefix(&self, raw_path: &str, limit: usize) -> Result<Vec<u8>, AppError> {
        let normalized = normalize_archive_path(raw_path)
            .ok_or_else(|| AppError::invalid_uri(&format!("epub path: {raw_path}")))?;
        let actual_name = self
            .resolve_entry_name(&normalized)
            .ok_or_else(|| AppError::file_not_found(&normalized))?;
        let entry = self
            .first_index
            .get(&actual_name)
            .ok_or_else(|| AppError::file_not_found(&normalized))?;
        {
            let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(&actual_name) {
                return Ok(hit[..hit.len().min(limit)].to_vec());
            }
        }
        self.with_archive(|kind| match kind {
            ArchiveRef::Memory(z) => read_zip_entry_prefix(z, entry.index, &actual_name, limit),
            ArchiveRef::Stream(z) => read_zip_entry_prefix(z, entry.index, &actual_name, limit),
        })
    }

    fn acquire_entry_flight(&self, actual_name: &str) -> EntryFlightGuard<'_> {
        loop {
            let waiter = {
                let mut map = self
                    .in_flight_entries
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                if let Some(existing) = map.get(actual_name) {
                    Some(Arc::clone(existing))
                } else {
                    let gate = Arc::new((Mutex::new(false), Condvar::new()));
                    map.insert(actual_name.to_string(), Arc::clone(&gate));
                    return EntryFlightGuard {
                        archive: self,
                        key: actual_name.to_string(),
                        gate,
                    };
                }
            };
            if let Some(gate) = waiter {
                let (lock, cv) = &*gate;
                let mut done = lock.lock().unwrap_or_else(|p| p.into_inner());
                while !*done {
                    done = cv.wait(done).unwrap_or_else(|p| p.into_inner());
                }
            }
        }
    }

    fn read_entry_arc_with_limit(
        &self,
        raw_path: &str,
        max_bytes: u64,
    ) -> Result<Arc<[u8]>, AppError> {
        let normalized = normalize_archive_path(raw_path)
            .ok_or_else(|| AppError::invalid_uri(&format!("epub path: {raw_path}")))?;
        let actual_name = self
            .resolve_entry_name(&normalized)
            .ok_or_else(|| AppError::file_not_found(&normalized))?;
        let entry = self
            .first_index
            .get(&actual_name)
            .ok_or_else(|| AppError::file_not_found(&normalized))?;
        {
            let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(&actual_name) {
                return Ok(hit);
            }
        }

        // Serialize uncached reads of the same entry so concurrent callers
        // never skip cap reconciliation while another thread is inflating it.
        let _flight = self.acquire_entry_flight(&actual_name);
        {
            let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(hit) = cache.get(&actual_name) {
                return Ok(hit);
            }
        }

        // Opening already validated this entry. Do not reopen and parse
        // the central directory just to rediscover its declared size.
        let declared = entry.size;
        let reserved = self.reserve_counted(&actual_name, declared)?;

        let bytes = match self.with_archive(|kind| match kind {
            ArchiveRef::Memory(z) => read_zip_entry(z, entry.index, &actual_name, max_bytes),
            ArchiveRef::Stream(z) => read_zip_entry(z, entry.index, &actual_name, max_bytes),
        }) {
            Ok(bytes) => bytes,
            Err(err) => {
                self.rollback_counted(&actual_name, reserved);
                return Err(err);
            }
        };
        if let Some(declared) = reserved {
            // Declared size lied: reconcile, and reject if the true size
            // pushes the cumulative total over the cap.
            let actual = bytes.len() as u64;
            if actual != declared {
                let mut counted = self
                    .counted_entries
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                let base = self
                    .cumulative_unpacked
                    .load(Ordering::Relaxed)
                    .saturating_sub(declared);
                if base.saturating_add(actual) > self.total_unpacked_cap {
                    counted.remove(&actual_name);
                    self.cumulative_unpacked.store(base, Ordering::Relaxed);
                    return Err(AppError::corrupted_document(
                        "epub total uncompressed size exceeds cap",
                    ));
                }
                self.cumulative_unpacked
                    .store(base + actual, Ordering::Relaxed);
            }
        }
        let arc: Arc<[u8]> = Arc::from(bytes.into_boxed_slice());
        let mut cache = self.cache.lock().unwrap_or_else(|p| p.into_inner());
        cache.insert(actual_name, Arc::clone(&arc));
        Ok(arc)
    }
}

struct EntryFlightGuard<'a> {
    archive: &'a EpubArchive,
    key: String,
    gate: Arc<(Mutex<bool>, Condvar)>,
}

impl Drop for EntryFlightGuard<'_> {
    fn drop(&mut self) {
        {
            let mut map = self
                .archive
                .in_flight_entries
                .lock()
                .unwrap_or_else(|p| p.into_inner());
            map.remove(&self.key);
        }
        let (lock, cv) = &*self.gate;
        *lock.lock().unwrap_or_else(|p| p.into_inner()) = true;
        cv.notify_all();
    }
}

fn validate_and_collect_names<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
) -> Result<Vec<(String, EntryInfo)>, AppError> {
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(AppError::corrupted_document(
            "epub entry count exceeds safety limit",
        ));
    }
    let mut out = Vec::with_capacity(archive.len());
    for idx in 0..archive.len() {
        let entry = archive
            .by_index_raw(idx)
            .map_err(|e| AppError::corrupted_document(format!("invalid epub entry: {e}")))?;
        out.push((
            entry.name().to_string(),
            EntryInfo {
                index: idx,
                size: entry.size(),
            },
        ));
    }
    Ok(out)
}

fn read_zip_entry<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    index: usize,
    name: &str,
    max_bytes: u64,
) -> Result<Vec<u8>, AppError> {
    let entry = archive
        .by_index(index)
        .map_err(|_| AppError::file_not_found(name))?;
    if entry.name() != name {
        // Central directory no longer matches the adopted index.
        return Err(AppError::resource_status_error("source_changed", true));
    }
    if entry.size() > max_bytes {
        return Err(AppError::corrupted_document(format!(
            "epub entry {name} exceeds size cap"
        )));
    }
    // Stream in bounded chunks and abort as soon as the limit is crossed,
    // instead of inflating the whole entry and judging afterwards.
    let mut out = Vec::with_capacity((entry.size() as usize).min(4 * 1024 * 1024));
    let mut limited = entry.take(max_bytes + 1);
    let mut buf = [0u8; 64 * 1024];
    loop {
        let n = limited
            .read(&mut buf)
            .map_err(|e| AppError::corrupted_document(format!("read zip entry {name}: {e}")))?;
        if n == 0 {
            break;
        }
        if out.len() as u64 + n as u64 > max_bytes {
            return Err(AppError::corrupted_document(format!(
                "epub entry {name} exceeds uncompressed limit"
            )));
        }
        out.extend_from_slice(&buf[..n]);
    }
    Ok(out)
}

fn read_zip_entry_prefix<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    index: usize,
    name: &str,
    limit: usize,
) -> Result<Vec<u8>, AppError> {
    let entry = archive
        .by_index(index)
        .map_err(|_| AppError::file_not_found(name))?;
    if entry.name() != name {
        return Err(AppError::resource_status_error("source_changed", true));
    }
    let mut out = Vec::with_capacity(limit.min(entry.size() as usize));
    entry
        .take(limit as u64)
        .read_to_end(&mut out)
        .map_err(|e| AppError::corrupted_document(format!("read zip entry {name}: {e}")))?;
    Ok(out)
}

/// One satisfied entry byte range (inclusive bounds).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EntryRange {
    pub bytes: Vec<u8>,
    pub total: u64,
    pub start: u64,
    pub end: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EntryRangeOutcome {
    Satisfied(EntryRange),
    Unsatisfiable { total: u64 },
}

/// Maximum bytes returned for an open-ended `Range: bytes=start-` request
/// against a large uncached asset (EPUB-09). WebView2 `<audio>`/`<video>`
/// elements probe with `bytes=0-`; capping keeps the response streaming in
/// bounded 206 slices instead of inflating the whole media entry.
const MAX_OPEN_RANGE_CHUNK_BYTES: u64 = 4 * 1024 * 1024;

/// Inclusive `(start, end)` for `spec` against `total`, or `None` when the
/// range cannot be satisfied (empty entry, start past the end, end before
/// start, zero suffix).
fn resolve_range_bounds(spec: ByteRangeSpec, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    match spec {
        ByteRangeSpec::From { start, end } => {
            if start >= total {
                return None;
            }
            let end = end.unwrap_or(total - 1).min(total - 1);
            (end >= start).then_some((start, end))
        }
        ByteRangeSpec::Suffix(n) => {
            if n == 0 {
                return None;
            }
            Some((total - n.min(total), total - 1))
        }
    }
}

/// Inflates `entry` only as far as `end`, discarding bytes before `start`
/// and retaining exactly `[start, end]`. Deflate has no random access, so
/// the prefix is still inflated — but neither retained nor copied, and
/// nothing past `end` is inflated at all.
fn read_zip_entry_range<R: Read + Seek>(
    archive: &mut ZipArchive<R>,
    index: usize,
    name: &str,
    start: u64,
    end: u64,
    cancel: Option<&CancelToken>,
) -> Result<Vec<u8>, AppError> {
    let entry = archive
        .by_index(index)
        .map_err(|_| AppError::file_not_found(name))?;
    if entry.name() != name {
        return Err(AppError::resource_status_error("source_changed", true));
    }
    let want = (end - start + 1) as usize;
    let mut out = Vec::with_capacity(want.min(4 * 1024 * 1024));
    let mut limited = entry.take(end + 1);
    let mut buf = [0u8; 64 * 1024];
    let mut pos: u64 = 0;
    loop {
        if cancel.is_some_and(|c| c.is_cancelled()) {
            return Err(AppError::internal("epub entry range read cancelled"));
        }
        let n = limited
            .read(&mut buf)
            .map_err(|e| AppError::corrupted_document(format!("read zip entry {name}: {e}")))?;
        if n == 0 {
            break;
        }
        let chunk_start = pos;
        pos += n as u64;
        if pos <= start {
            continue;
        }
        let from = start.saturating_sub(chunk_start) as usize;
        out.extend_from_slice(&buf[from..n]);
        if out.len() >= want {
            break;
        }
    }
    if out.len() != want {
        // Declared size promised bytes the entry does not contain.
        return Err(AppError::corrupted_document(format!(
            "epub entry {name} shorter than declared size"
        )));
    }
    Ok(out)
}

/// Drops an incomplete UTF-8 sequence cut off at the end of a byte prefix, so a truncated read
/// still decodes as UTF-8 instead of falling back to charset guessing.
pub fn trim_partial_utf8_tail(bytes: &mut Vec<u8>) {
    if matches!(Encoding::for_bom(bytes), Some((enc, _)) if enc != encoding_rs::UTF_8) {
        return;
    }
    if let Err(err) = std::str::from_utf8(bytes) {
        if err.error_len().is_none() {
            bytes.truncate(err.valid_up_to());
        }
    }
}

/// Decodes XML/XHTML/CSS bytes into UTF-8 honoring BOM, XML `encoding="..."`,
/// HTML `<meta charset="...">`, fast UTF-8 check, and `chardetng` heuristic fallback.
pub fn decode_text_bytes(bytes: &[u8]) -> String {
    if bytes.is_empty() {
        return String::new();
    }
    if let Some((enc, bom_len)) = Encoding::for_bom(bytes) {
        let (decoded, _, _) = enc.decode(&bytes[bom_len..]);
        return decoded.into_owned();
    }
    if let Ok(utf8) = std::str::from_utf8(bytes) {
        return utf8.to_string();
    }
    let head = &bytes[..bytes.len().min(1024)];
    let head_latin = String::from_utf8_lossy(head);
    if let Some(label) = extract_declared_charset(&head_latin) {
        if let Some(enc) = Encoding::for_label(label.as_bytes()) {
            let (decoded, _, _) = enc.decode(bytes);
            return decoded.into_owned();
        }
    }
    let mut detector = EncodingDetector::new();
    detector.feed(&bytes[..bytes.len().min(32 * 1024)], true);
    let enc = detector.guess(None, true);
    let (decoded, _, _) = enc.decode(bytes);
    decoded.into_owned()
}

fn extract_declared_charset(head: &str) -> Option<&str> {
    let lower = head.to_ascii_lowercase();
    for marker in ["encoding=", "charset="] {
        if let Some(pos) = lower.find(marker) {
            let rest = head[pos + marker.len()..].trim_start();
            if let Some(quote) = rest.chars().next().filter(|c| *c == '"' || *c == '\'') {
                let inner = &rest[1..];
                if let Some(end) = inner.find(quote) {
                    return Some(inner[..end].trim());
                }
            } else {
                let end = rest
                    .find(|c: char| c.is_ascii_whitespace() || c == ';' || c == '>' || c == '"')
                    .unwrap_or(rest.len());
                if end > 0 {
                    return Some(rest[..end].trim());
                }
            }
        }
    }
    None
}

/// Normalizes an internal archive path and rejects any `..` root escape, NUL byte, or backslash.
pub fn normalize_archive_path(raw: &str) -> Option<String> {
    let no_frag = raw.split(['#', '?']).next().unwrap_or("");
    let decoded = percent_decode(no_frag)?;
    if decoded.contains('\0') || decoded.contains('\\') {
        return None;
    }
    let mut stack: Vec<&str> = Vec::new();
    for seg in decoded.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            stack.pop()?;
            continue;
        }
        stack.push(seg);
    }
    if stack.is_empty() {
        None
    } else {
        Some(stack.join("/"))
    }
}

/// Resolves a relative link inside `base_file_path` within the EPUB container safely.
pub fn resolve_relative_archive_path(base_file_path: &str, rel_href: &str) -> Option<String> {
    let trimmed = rel_href.trim();
    if trimmed.is_empty() {
        return normalize_archive_path(base_file_path);
    }
    if let Some(stripped) = trimmed.strip_prefix('/') {
        return normalize_archive_path(stripped);
    }
    let base_dir = base_file_path
        .rsplit_once('/')
        .map(|(dir, _)| dir)
        .unwrap_or("");
    let combined = if base_dir.is_empty() {
        trimmed.to_string()
    } else {
        format!("{base_dir}/{trimmed}")
    };
    normalize_archive_path(&combined)
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn mime_for_path(path: &str) -> &'static str {
    let ext = path
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "xhtml" | "html" | "htm" => "application/xhtml+xml",
        "css" => "text/css",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "mp3" => "audio/mpeg",
        "m4a" | "aac" => "audio/mp4",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "wav" => "audio/wav",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "vtt" => "text/vtt",
        "smil" => "application/smil+xml",
        "xml" | "ncx" | "opf" => "application/xml",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_zip_slip_traversal_paths() {
        assert_eq!(
            resolve_relative_archive_path("OEBPS/text/ch1.xhtml", "../images/cover.png"),
            Some("OEBPS/images/cover.png".to_string())
        );
        assert_eq!(
            resolve_relative_archive_path("OEBPS/ch1.xhtml", "../../etc/passwd"),
            None
        );
        assert_eq!(normalize_archive_path("..\\..\\win.ini"), None);
    }

    #[test]
    fn decodes_gbk_and_shift_jis_with_declared_encoding() {
        let (gbk_bytes, _, _) =
            encoding_rs::GBK.encode("<?xml version=\"1.0\" encoding=\"GBK\"?><p>中文排版</p>");
        let decoded = decode_text_bytes(&gbk_bytes);
        assert!(decoded.contains("中文排版"));
    }

    #[test]
    fn reads_large_media_resource_beyond_16mib_without_evicting_cache() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        struct MemHandle(Vec<u8>);
        impl ResourceHandle for MemHandle {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }

        const LARGE_PNG_BYTES: usize = 20 * 1024 * 1024;
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            w.start_file("Text/ch1.xhtml", opts).unwrap();
            w.write_all(b"<p>hello</p>").unwrap();
            w.start_file("Images/fig6_2.png", opts).unwrap();
            let chunk = vec![0u8; 1024 * 1024];
            for _ in 0..(LARGE_PNG_BYTES / chunk.len()) {
                w.write_all(&chunk).unwrap();
            }
            w.finish().unwrap();
        }

        let archive = EpubArchive::open(Arc::new(MemHandle(buf))).unwrap();
        assert_eq!(
            archive.read_entry("Text/ch1.xhtml").unwrap(),
            b"<p>hello</p>"
        );
        let large = archive.read_resource_arc("Images/fig6_2.png").unwrap();
        assert_eq!(large.len(), LARGE_PNG_BYTES);

        // Large media (> 8 MiB) must not evict cached text entries.
        let cache = archive.cache.lock().unwrap();
        assert!(cache.map.contains_key("Text/ch1.xhtml"));
        assert!(!cache.map.contains_key("Images/fig6_2.png"));
    }

    #[test]
    fn opens_archive_with_more_than_ten_thousand_small_entries() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        struct MemHandle(Vec<u8>);
        impl ResourceHandle for MemHandle {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }

        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
            for idx in 0..10_005usize {
                w.start_file(format!("images/eq-{idx:05}.png"), opts)
                    .unwrap();
                w.write_all(b"png").unwrap();
            }
            w.finish().unwrap();
        }

        let archive = EpubArchive::open(Arc::new(MemHandle(buf))).unwrap();
        assert!(archive.has_entry("images/eq-10004.png"));
    }

    #[test]
    fn counts_each_entry_once_toward_the_uncompressed_cap() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        struct MemHandle(Vec<u8>);
        impl ResourceHandle for MemHandle {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }

        // Above the 8 MiB per-entry cache limit, so every read inflates the entry again,
        // exactly like the Range requests a <video> issues while seeking.
        const VIDEO_BYTES: usize = 9 * 1024 * 1024;
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            let chunk = vec![0u8; 1024 * 1024];
            for name in ["Video/a.webm", "Video/b.webm"] {
                w.start_file(name, opts).unwrap();
                for _ in 0..(VIDEO_BYTES / chunk.len()) {
                    w.write_all(&chunk).unwrap();
                }
            }
            w.finish().unwrap();
        }

        let mut archive = EpubArchive::open(Arc::new(MemHandle(buf))).unwrap();
        archive.total_unpacked_cap = 12 * 1024 * 1024;
        for _ in 0..5 {
            let video = archive.read_resource_arc("Video/a.webm").unwrap();
            assert_eq!(video.len(), VIDEO_BYTES);
        }
        assert_eq!(
            archive.cumulative_unpacked.load(Ordering::Relaxed),
            VIDEO_BYTES as u64
        );

        // A distinct entry still counts, so a genuine zip bomb keeps hitting the cap,
        // and a failed read must not let the next attempt through.
        assert!(archive.read_resource_arc("Video/b.webm").is_err());
        assert!(archive.read_resource_arc("Video/b.webm").is_err());
        assert!(archive.read_resource_arc("Video/a.webm").is_ok());
    }

    fn mem_archive(files: &[(&str, &[u8])]) -> EpubArchive {
        use std::io::Write;
        use zip::write::SimpleFileOptions;
        struct MemHandle(Vec<u8>);
        impl ResourceHandle for MemHandle {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = SimpleFileOptions::default();
            for (name, data) in files {
                w.start_file(*name, opts).unwrap();
                w.write_all(data).unwrap();
            }
            w.finish().unwrap();
        }
        EpubArchive::open(Arc::new(MemHandle(buf))).unwrap()
    }

    #[test]
    fn shadow_entries_do_not_overwrite_first_and_case_lookup_is_exact_first() {
        // Exact-normalized collisions: first wins, later shadow unreachable.
        let archive = mem_archive(&[
            ("a/b.txt", b"first"),
            ("a/./b.txt", b"shadow-dot"),
            ("%61/b.txt", b"shadow-pct"),
            ("Text/CH1.xhtml", b"upper"),
            ("text/ch1.xhtml", b"lower"),
        ]);
        assert_eq!(archive.read_entry("a/b.txt").unwrap(), b"first");
        assert!(archive.is_ambiguous_path("a/b.txt"));
        // Case variants: exact case resolves each; ambiguous ci does not guess.
        assert_eq!(archive.read_entry("Text/CH1.xhtml").unwrap(), b"upper");
        assert_eq!(archive.read_entry("text/ch1.xhtml").unwrap(), b"lower");
        assert!(archive.read_entry("TEXT/CH1.XHTML").is_err());
        assert!(archive.is_ambiguous_path("text/ch1.xhtml"));
        assert_eq!(archive.ambiguous_path_count(), 2);
        // Unambiguous ci fallback still works.
        let archive2 = mem_archive(&[("OEBPS/Chapter1.xhtml", b"one")]);
        assert_eq!(archive2.read_entry("oebps/chapter1.xhtml").unwrap(), b"one");
    }

    #[test]
    fn contended_read_opens_private_archive_instead_of_queueing() {
        let archive = Arc::new(mem_archive(&[("a.txt", b"alpha"), ("b.txt", b"beta")]));
        let guard = archive.inner.lock().unwrap();
        let reader = {
            let archive = Arc::clone(&archive);
            std::thread::spawn(move || archive.read_entry("b.txt"))
        };
        // Would deadlock/timeout if the read queued behind the held lock.
        assert_eq!(reader.join().unwrap().unwrap(), b"beta");
        drop(guard);
        assert_eq!(archive.read_entry("a.txt").unwrap(), b"alpha");
        archive.clear_cache();
        assert!(archive.cache.lock().unwrap().map.is_empty());
    }

    #[test]
    fn concurrent_over_cap_reads_are_rejected_without_bypass() {
        let mut archive = mem_archive(&[
            ("OEBPS/dup.xhtml", b"first-dup"),
            ("OEBPS/./dup.xhtml", b"second-dup"),
            ("OEBPS/big.bin", &vec![b'x'; 256]),
        ]);
        assert!(archive.is_ambiguous_path("OEBPS/dup.xhtml"));
        assert_eq!(archive.read_entry("OEBPS/dup.xhtml").unwrap(), b"first-dup");

        archive.total_unpacked_cap = 128;
        let archive = Arc::new(archive);
        let t1 = {
            let archive = Arc::clone(&archive);
            std::thread::spawn(move || archive.read_entry_arc("OEBPS/big.bin"))
        };
        let t2 = {
            let archive = Arc::clone(&archive);
            std::thread::spawn(move || archive.read_entry_arc("OEBPS/big.bin"))
        };
        assert!(t1.join().unwrap().is_err());
        assert!(t2.join().unwrap().is_err());
    }
    #[test]
    fn large_epub_reopens_observed_and_rejects_replacement_for_uncached_entry() {
        use omniview_core::{
            CancelToken, ObjectIdentity, ObservationScope, ResourceAvailability,
            ResourceObservation, ResourceStatusCapabilities, ResourceUri,
        };
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        struct State {
            bytes: Vec<u8>,
            identity: Vec<u8>,
        }
        struct Handle {
            uri: ResourceUri,
            inner: Mutex<State>,
        }
        impl ResourceHandle for Handle {
            fn uri(&self) -> &ResourceUri {
                &self.uri
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.inner.lock().unwrap().bytes.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(
                    self.inner.lock().unwrap().bytes.clone(),
                )))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(
                    self.inner.lock().unwrap().bytes.clone(),
                )))
            }
            fn observe_status(
                &self,
                _cancel: &CancelToken,
            ) -> Result<ResourceObservation, AppError> {
                let st = self.inner.lock().unwrap();
                Ok(ResourceObservation {
                    scope: ObservationScope::OpenedObject,
                    availability: ResourceAvailability::Available,
                    read_access: ResourceAvailability::Available,
                    size_bytes: Some(st.bytes.len() as u64),
                    modified_unix_nanos: Some(5000),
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
                })
            }
            fn open_seekable_reader_observed(
                &self,
                cancel: &CancelToken,
            ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
                Ok((self.open_seekable_reader()?, self.observe_status(cancel)?))
            }
        }

        let build = |chapter: &[u8]| {
            let mut buf = Vec::new();
            {
                let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
                let stored =
                    SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
                w.start_file("Text/ch1.xhtml", stored).unwrap();
                w.write_all(chapter).unwrap();
                w.start_file("Text/ch2.xhtml", stored).unwrap();
                w.write_all(b"<p>two</p>").unwrap();
                w.start_file("Images/big.bin", stored).unwrap();
                w.write_all(&vec![0u8; 5 * 1024 * 1024]).unwrap();
                w.finish().unwrap();
            }
            buf
        };
        let handle = Arc::new(Handle {
            uri: ResourceUri::parse("file:///virtual/book.epub").unwrap(),
            inner: Mutex::new(State {
                bytes: build(b"<p>one</p>"),
                identity: vec![1],
            }),
        });
        let archive = EpubArchive::open(handle.clone()).unwrap();
        assert_eq!(archive.read_entry("Text/ch1.xhtml").unwrap(), b"<p>one</p>");

        // Same-size, same-mtime rename-over: cached chapter stays readable,
        // uncached chapter must fail closed instead of mixing generations.
        {
            let mut st = handle.inner.lock().unwrap();
            st.bytes = build(b"<p>ONE</p>");
            st.identity = vec![2];
        }
        assert_eq!(archive.read_entry("Text/ch1.xhtml").unwrap(), b"<p>one</p>");
        let err = archive.read_entry("Text/ch2.xhtml").unwrap_err();
        assert_eq!(err.params["reason"], "source_changed");
    }

    #[test]
    fn range_bounds_resolve_against_total() {
        use ByteRangeSpec::{From, Suffix};
        assert_eq!(
            resolve_range_bounds(
                From {
                    start: 0,
                    end: Some(9)
                },
                100
            ),
            Some((0, 9))
        );
        assert_eq!(
            resolve_range_bounds(
                From {
                    start: 90,
                    end: None
                },
                100
            ),
            Some((90, 99))
        );
        assert_eq!(
            resolve_range_bounds(
                From {
                    start: 90,
                    end: Some(500)
                },
                100
            ),
            Some((90, 99))
        );
        assert_eq!(resolve_range_bounds(Suffix(10), 100), Some((90, 99)));
        assert_eq!(resolve_range_bounds(Suffix(500), 100), Some((0, 99)));
        assert_eq!(
            resolve_range_bounds(
                From {
                    start: 100,
                    end: None
                },
                100
            ),
            None
        );
        assert_eq!(
            resolve_range_bounds(
                From {
                    start: 50,
                    end: Some(40)
                },
                100
            ),
            None
        );
        assert_eq!(resolve_range_bounds(Suffix(0), 100), None);
        assert_eq!(resolve_range_bounds(Suffix(1), 0), None);
    }

    #[test]
    fn range_reads_slice_large_entries_without_caching_them() {
        use std::io::Write;
        use zip::write::SimpleFileOptions;

        struct MemHandle(Vec<u8>);
        impl ResourceHandle for MemHandle {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }

        // 10 MiB patterned media: above the 8 MiB entry-cache ceiling, so
        // ranges take the streaming path; 1 KiB note takes the cached path.
        let media: Vec<u8> = (0..10 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts =
                SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
            w.start_file("Audio/book.mp3", opts).unwrap();
            w.write_all(&media).unwrap();
            w.start_file("Text/note.txt", opts).unwrap();
            w.write_all(&vec![b'x'; 1024]).unwrap();
            w.finish().unwrap();
        }
        let archive = EpubArchive::open(Arc::new(MemHandle(buf))).unwrap();
        let cancel = CancelToken::new();
        let satisfied = |outcome: EntryRangeOutcome| match outcome {
            EntryRangeOutcome::Satisfied(range) => range,
            other => panic!("expected satisfied range, got {other:?}"),
        };

        let head = satisfied(
            archive
                .read_resource_range(
                    "Audio/book.mp3",
                    ByteRangeSpec::From {
                        start: 0,
                        end: Some(99),
                    },
                    Some(&cancel),
                )
                .unwrap(),
        );
        assert_eq!(head.bytes, media[..100]);
        assert_eq!(head.total, media.len() as u64);

        // Open-ended `bytes=0-` on a large entry is capped to a bounded slice.
        let open = satisfied(
            archive
                .read_resource_range(
                    "Audio/book.mp3",
                    ByteRangeSpec::From {
                        start: 0,
                        end: None,
                    },
                    Some(&cancel),
                )
                .unwrap(),
        );
        assert_eq!(open.bytes.len() as u64, MAX_OPEN_RANGE_CHUNK_BYTES);
        assert_eq!(open.end, MAX_OPEN_RANGE_CHUNK_BYTES - 1);
        assert_eq!(open.total, media.len() as u64);

        let mid = satisfied(
            archive
                .read_resource_range(
                    "Audio/book.mp3",
                    ByteRangeSpec::From {
                        start: 5 * 1024 * 1024,
                        end: Some(5 * 1024 * 1024 + 999),
                    },
                    Some(&cancel),
                )
                .unwrap(),
        );
        assert_eq!(mid.bytes, media[5 * 1024 * 1024..5 * 1024 * 1024 + 1000]);

        let tail = satisfied(
            archive
                .read_resource_range("Audio/book.mp3", ByteRangeSpec::Suffix(64), Some(&cancel))
                .unwrap(),
        );
        assert_eq!(tail.bytes, media[media.len() - 64..]);
        assert_eq!(tail.end, media.len() as u64 - 1);

        // Unsatisfiable ranges report the total for a 416 response.
        assert_eq!(
            archive
                .read_resource_range(
                    "Audio/book.mp3",
                    ByteRangeSpec::From {
                        start: media.len() as u64,
                        end: None
                    },
                    Some(&cancel),
                )
                .unwrap(),
            EntryRangeOutcome::Unsatisfiable {
                total: media.len() as u64
            }
        );

        // The large entry was counted once against the cumulative cap and
        // never retained in the entry cache.
        assert_eq!(
            archive.cumulative_unpacked.load(Ordering::Relaxed),
            media.len() as u64
        );
        assert!(!archive
            .cache
            .lock()
            .unwrap()
            .map
            .contains_key("Audio/book.mp3"));

        // A pre-cancelled token aborts before inflating.
        let cancelled = CancelToken::new();
        cancelled.cancel();
        assert!(archive
            .read_resource_range(
                "Audio/book.mp3",
                ByteRangeSpec::From {
                    start: 0,
                    end: Some(9)
                },
                Some(&cancelled),
            )
            .is_err());

        // Small entries populate the entry cache through the range path.
        let note = satisfied(
            archive
                .read_resource_range(
                    "Text/note.txt",
                    ByteRangeSpec::From {
                        start: 10,
                        end: Some(19),
                    },
                    Some(&cancel),
                )
                .unwrap(),
        );
        assert_eq!(note.bytes, vec![b'x'; 10]);
        assert!(archive
            .cache
            .lock()
            .unwrap()
            .map
            .contains_key("Text/note.txt"));
    }
}
