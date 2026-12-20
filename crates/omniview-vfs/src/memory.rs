use omniview_core::{
    AppError, LiveResourceStat, ObservationScope, ReadSeek, ResourceAvailability, ResourceHandle,
    ResourceKind, ResourceObservation, ResourceStatusCapabilities, ResourceUri, SourceRevision,
    VfsEntry, VfsProvider,
};
use std::collections::HashMap;
use std::io::{Cursor, Read};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

pub const MEMORY_SCHEME: &str = "memory";
pub const MAX_MEMORY_TEXT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_MEMORY_IMAGE_BYTES: usize = 16 * 1024 * 1024;
pub const MAX_MEMORY_TOTAL_BYTES: usize = 32 * 1024 * 1024;
const MAX_LEAF_NAME_LEN: usize = 120;

struct MemoryEntry {
    name: String,
    bytes: Arc<[u8]>,
    revision: u64,
}

#[derive(Default)]
struct MemoryStore {
    entries: HashMap<String, MemoryEntry>,
    total_bytes: usize,
}

/// Bounded read-only in-memory VFS provider (`memory://ephemeral/{id}/{leaf}`).
///
/// Entries never touch disk, carry no timestamps or OS paths, report
/// `immutable_snapshot: true` with a monotonic `source_revision`, and are freed
/// immediately when removed on document close.
#[derive(Clone, Default)]
pub struct MemoryVfsProvider {
    store: Arc<Mutex<MemoryStore>>,
    next_rev: Arc<AtomicU64>,
}

impl MemoryVfsProvider {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(
        &self,
        id: &str,
        leaf_name: &str,
        bytes: Vec<u8>,
        is_image: bool,
    ) -> Result<ResourceUri, AppError> {
        let safe_id = validate_segment(id, "id")?;
        let safe_leaf = validate_segment(leaf_name, "name")?;
        let item_limit = if is_image {
            MAX_MEMORY_IMAGE_BYTES
        } else {
            MAX_MEMORY_TEXT_BYTES
        };
        if bytes.is_empty() {
            return Err(AppError::internal("ephemeral_empty"));
        }
        if bytes.len() > item_limit {
            return Err(AppError::internal("ephemeral_size_limit"));
        }

        let uri = ResourceUri::parse(&format!(
            "{MEMORY_SCHEME}://ephemeral/{safe_id}/{safe_leaf}"
        ))?;
        let canonical = uri.as_str().to_string();
        let size = bytes.len();
        let revision = self.next_rev.fetch_add(1, Ordering::Relaxed) + 1;
        let shared: Arc<[u8]> = Arc::from(bytes);

        let mut guard = self
            .store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let replaced_bytes = guard.entries.get(&canonical).map_or(0, |e| e.bytes.len());
        let projected = guard
            .total_bytes
            .saturating_sub(replaced_bytes)
            .saturating_add(size);
        if projected > MAX_MEMORY_TOTAL_BYTES {
            return Err(AppError::internal("ephemeral_total_limit"));
        }
        guard.total_bytes = projected;
        guard.entries.insert(
            canonical,
            MemoryEntry {
                name: safe_leaf,
                bytes: shared,
                revision,
            },
        );
        Ok(uri)
    }

    /// Removes an ephemeral entry immediately, releasing its backing byte slice.
    pub fn remove(&self, uri: &ResourceUri) -> bool {
        let mut guard = self
            .store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(removed) = guard.entries.remove(uri.as_str()) {
            guard.total_bytes = guard.total_bytes.saturating_sub(removed.bytes.len());
            true
        } else {
            false
        }
    }

    pub fn entry_count(&self) -> usize {
        self.store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entries
            .len()
    }

    pub fn total_bytes(&self) -> usize {
        self.store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .total_bytes
    }

    fn lookup(&self, uri: &ResourceUri) -> Result<(String, Arc<[u8]>, u64), AppError> {
        let guard = self
            .store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let entry = guard
            .entries
            .get(uri.as_str())
            .ok_or_else(|| AppError::file_not_found(uri.as_str()))?;
        Ok((entry.name.clone(), Arc::clone(&entry.bytes), entry.revision))
    }
}

fn validate_segment(raw: &str, field: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_LEAF_NAME_LEN
        || trimmed == "."
        || trimmed == ".."
        || trimmed.contains("..")
        || trimmed.chars().any(|c| {
            c.is_control()
                || matches!(
                    c,
                    '/' | '\\' | ':' | '?' | '#' | '%' | '*' | '"' | '<' | '>' | '|'
                )
        })
    {
        return Err(AppError::invalid_uri(&format!("invalid memory {field}")));
    }
    Ok(trimmed.to_string())
}

struct SharedSliceReader(Arc<[u8]>);

impl AsRef<[u8]> for SharedSliceReader {
    fn as_ref(&self) -> &[u8] {
        &self.0
    }
}

struct MemoryResourceHandle {
    uri: ResourceUri,
    bytes: Arc<[u8]>,
    revision: u64,
}

impl ResourceHandle for MemoryResourceHandle {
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
        Ok(Box::new(Cursor::new(SharedSliceReader(Arc::clone(
            &self.bytes,
        )))))
    }

    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        Ok(Box::new(Cursor::new(SharedSliceReader(Arc::clone(
            &self.bytes,
        )))))
    }

    fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
        Ok(Some(LiveResourceStat {
            size_bytes: self.bytes.len() as u64,
            modified_unix_nanos: None,
            created_unix_nanos: None,
        }))
    }

    fn status_capabilities(&self) -> ResourceStatusCapabilities {
        ResourceStatusCapabilities {
            live_stat: false,
            immutable_snapshot: true,
            bounded_sampling: true,
            object_identity: false,
            source_revision: true,
        }
    }

    fn observe_status(
        &self,
        _cancel: &omniview_core::CancelToken,
    ) -> Result<ResourceObservation, AppError> {
        Ok(ResourceObservation {
            availability: ResourceAvailability::Available,
            read_access: ResourceAvailability::Available,
            scope: ObservationScope::ImmutableSnapshot,
            size_bytes: Some(self.bytes.len() as u64),
            modified_unix_nanos: None,
            created_unix_nanos: None,
            object_identity: None,
            source_revision: Some(SourceRevision {
                scope: "memory:ephemeral".to_string(),
                token: self.revision.to_le_bytes().to_vec(),
                proves_bytes_unchanged: true,
            }),
            capabilities: self.status_capabilities(),
        })
    }
}

impl VfsProvider for MemoryVfsProvider {
    fn scheme(&self) -> &'static str {
        MEMORY_SCHEME
    }

    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        let (name, bytes, _rev) = self.lookup(uri)?;
        Ok(VfsEntry {
            uri: uri.clone(),
            parent_uri: None,
            name,
            kind: ResourceKind::File,
            size_bytes: Some(bytes.len() as u64),
            modified_at: None,
            attrs: Default::default(),
            is_link: false,
        })
    }

    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
        Err(AppError::unsupported_scheme(dir_uri.scheme()))
    }

    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        let (_name, bytes, revision) = self.lookup(uri)?;
        Ok(Box::new(MemoryResourceHandle {
            uri: uri.clone(),
            bytes,
            revision,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_core::ErrorCode;

    #[test]
    fn enforces_limits_rejects_traversal_and_releases_on_remove() {
        let mem = MemoryVfsProvider::new();

        // Traversal and bare/bad names are rejected.
        assert!(mem.insert("../x", "a.txt", b"hi".to_vec(), false).is_err());
        assert!(mem
            .insert("id-1", "a/b.txt", b"hi".to_vec(), false)
            .is_err());
        assert!(mem.insert("id-1", "empty.txt", Vec::new(), false).is_err());

        // Per-item text limit (8 MiB) enforced.
        let err = mem
            .insert(
                "id-1",
                "big.txt",
                vec![b'x'; MAX_MEMORY_TEXT_BYTES + 1],
                false,
            )
            .expect_err("oversized text must fail");
        assert_eq!(err.params["detail"], "ephemeral_size_limit");

        // Global total limit (32 MiB) enforced across entries.
        let u1 = mem
            .insert("id-1", "img1.png", vec![1u8; MAX_MEMORY_IMAGE_BYTES], true)
            .unwrap();
        let u2 = mem
            .insert("id-2", "img2.png", vec![2u8; MAX_MEMORY_IMAGE_BYTES], true)
            .unwrap();
        assert_eq!(mem.entry_count(), 2);
        assert_eq!(mem.total_bytes(), 2 * MAX_MEMORY_IMAGE_BYTES);
        let overflow = mem
            .insert("id-3", "extra.txt", b"no room".to_vec(), false)
            .expect_err("total budget overflow must fail");
        assert_eq!(overflow.params["detail"], "ephemeral_total_limit");

        // Handle is immutable snapshot without local path or timestamps.
        let handle = mem.open_read(&u1).unwrap();
        assert!(handle.try_local_path().is_none());
        let obs = handle
            .observe_status(&omniview_core::CancelToken::new())
            .unwrap();
        assert_eq!(obs.availability, ResourceAvailability::Available);
        assert_eq!(obs.scope, ObservationScope::ImmutableSnapshot);
        assert!(obs.capabilities.immutable_snapshot);
        assert!(obs.modified_unix_nanos.is_none());
        assert!(obs.source_revision.is_some());

        // Removal immediately frees bytes and subsequent reads fail cleanly.
        assert!(mem.remove(&u1));
        assert!(mem.remove(&u2));
        assert_eq!(mem.entry_count(), 0);
        assert_eq!(mem.total_bytes(), 0);
        assert_eq!(mem.stat(&u1).unwrap_err().code, ErrorCode::FileNotFound);
    }
}
