use omniview_core::{
    is_plain_child_name, AppError, CancelToken, DirChild, DirChildAttrs, DirScan, LiveResourceStat,
    ObjectIdentity, ObservationScope, ReadSeek, ResourceAvailability, ResourceHandle, ResourceKind,
    ResourceObservation, ResourceStatusCapabilities, ResourceUri, VfsEntry, VfsFileOps,
    VfsProvider, VfsWriter,
};
use std::cmp::Ordering;
use std::collections::BinaryHeap;
use std::ffi::OsString;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;
use url::Url;

/// Optional platform hook returning a comparable [`ObjectIdentity`] for an already-opened file.
pub type FileIdentityProbe = Arc<dyn Fn(&File) -> Option<ObjectIdentity> + Send + Sync>;

/// Shared by Windows hosts through PlatformHost, always using the opened file.
#[cfg(windows)]
pub fn win_file_object_identity(file: &std::fs::File) -> Option<ObjectIdentity> {
    use std::os::windows::io::AsRawHandle;

    #[repr(C)]
    struct FileTime {
        low: u32,
        high: u32,
    }

    #[repr(C)]
    struct ByHandleFileInformation {
        file_attributes: u32,
        creation_time: FileTime,
        last_access_time: FileTime,
        last_write_time: FileTime,
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetFileInformationByHandle(
            file: *mut std::ffi::c_void,
            info: *mut ByHandleFileInformation,
        ) -> i32;
    }

    let raw = file.as_raw_handle();
    if raw.is_null() {
        return None;
    }
    let info = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::zeroed();
        let ok = unsafe { GetFileInformationByHandle(raw, info.as_mut_ptr()) };
        if ok == 0 {
            return None;
        }
        Some(unsafe { info.assume_init() })
    }))
    .ok()
    .flatten()?;

    let mut key = Vec::with_capacity(12);
    key.extend_from_slice(&info.volume_serial_number.to_le_bytes());
    key.extend_from_slice(&info.file_index_high.to_le_bytes());
    key.extend_from_slice(&info.file_index_low.to_le_bytes());
    Some(ObjectIdentity {
        scope: "win32_file_id".to_string(),
        key,
    })
}

#[cfg(not(windows))]
pub fn win_file_object_identity(_file: &std::fs::File) -> Option<ObjectIdentity> {
    None
}

/// Maximum entries returned by one `list_dir` call: the first ones in name order.
/// Bounds the memory one listing can hold (a few hundred bytes per entry).
pub const MAX_LIST_DIR_ENTRIES: usize = 20_000;

/// Upper bound on directory entries one `list_dir` call examines, so a pathological
/// directory cannot stall the caller. Within this bound the result is exactly the
/// first `MAX_LIST_DIR_ENTRIES` names in sorted order, regardless of the order the
/// filesystem enumerates them in.
const MAX_LIST_DIR_SCAN: usize = 200_000;

/// One directory child, reduced to what `list_dir` returns. Ordered by display name
/// (then raw name) so a bounded max-heap can keep the smallest names while scanning.
pub(crate) struct ListedChild {
    name: String,
    os_name: OsString,
    is_dir: bool,
    is_symlink: bool,
    file_size: Option<u64>,
    modified_at: Option<i64>,
    attrs: DirChildAttrs,
}

/// Windows `FILE_ATTRIBUTE_*` bits -> explorer attributes (EXP-01). Pure so
/// the mapping is testable on every platform; the bits themselves come from
/// std `MetadataExt::file_attributes()` on Windows, zero dependency.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn attrs_from_windows_bits(bits: u32) -> DirChildAttrs {
    const HIDDEN: u32 = 0x0000_0002;
    const SYSTEM: u32 = 0x0000_0004;
    const REPARSE_POINT: u32 = 0x0000_0400;
    const OFFLINE: u32 = 0x0000_1000;
    const RECALL_ON_OPEN: u32 = 0x0004_0000;
    const RECALL_ON_DATA_ACCESS: u32 = 0x0040_0000;
    DirChildAttrs {
        hidden: bits & HIDDEN != 0,
        system: bits & SYSTEM != 0,
        reparse: bits & REPARSE_POINT != 0,
        cloud_placeholder: bits & (RECALL_ON_OPEN | RECALL_ON_DATA_ACCESS) != 0,
        offline: bits & OFFLINE != 0,
        unknown: false,
    }
}

/// Whether a reparse tag denotes a cloud-files placeholder (CfAPI tags
/// `IO_REPARSE_TAG_CLOUD*`, 0x9000001A family) as opposed to a junction
/// (0xA0000003) or symlink (0xA000000C). Pure; the tag itself is read by the
/// Windows FFI below only for reparse entries.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn reparse_tag_is_cloud(tag: u32) -> bool {
    tag >> 16 == 0x9000 && tag & 0x0000_0FFF == 0x001A
}

pub(crate) fn attrs_of(
    meta: &fs::Metadata,
    name: &std::ffi::OsStr,
    path: Option<&Path>,
) -> DirChildAttrs {
    #[cfg(windows)]
    {
        let _ = name;
        use std::os::windows::fs::MetadataExt;
        let mut attrs = attrs_from_windows_bits(meta.file_attributes());
        if attrs.reparse && !attrs.cloud_placeholder {
            // Attribute bits alone cannot tell a junction from a cloud
            // placeholder whose recall bits are clear; ask for the tag
            // without following the reparse point or recalling content.
            match path.and_then(win_reparse_tag) {
                Some(tag) => attrs.cloud_placeholder = reparse_tag_is_cloud(tag),
                None => attrs.unknown = true,
            }
        }
        attrs
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        DirChildAttrs {
            hidden: name.to_str().is_some_and(|n| n.starts_with('.')),
            system: false,
            reparse: meta.file_type().is_symlink(),
            cloud_placeholder: false,
            offline: false,
            unknown: false,
        }
    }
}

/// Reads the reparse tag of `path` itself (`FILE_FLAG_OPEN_REPARSE_POINT`:
/// the link is opened, never its target, so a cloud placeholder is not
/// recalled). Hand-written kernel32 FFI, cfg-gated to Windows (EXP-01 FFI
/// inventory: this plus volume/known-folder enumeration in the shell).
#[cfg(windows)]
fn win_reparse_tag(path: &Path) -> Option<u32> {
    use std::os::windows::ffi::OsStrExt;
    #[repr(C)]
    struct FileAttributeTagInfo {
        file_attributes: u32,
        reparse_tag: u32,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn CreateFileW(
            name: *const u16,
            access: u32,
            share: u32,
            security: *mut std::ffi::c_void,
            disposition: u32,
            flags: u32,
            template: *mut std::ffi::c_void,
        ) -> *mut std::ffi::c_void;
        fn GetFileInformationByHandleEx(
            file: *mut std::ffi::c_void,
            class: i32,
            info: *mut std::ffi::c_void,
            size: u32,
        ) -> i32;
        fn CloseHandle(handle: *mut std::ffi::c_void) -> i32;
    }
    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const FILE_SHARE_ALL: u32 = 0x0000_0007;
    const OPEN_EXISTING: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_TAG_INFO: i32 = 9;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
        let handle = CreateFileW(
            wide.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_ALL,
            std::ptr::null_mut(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        );
        if handle.is_null() || handle as isize == -1 {
            return None;
        }
        let mut info = FileAttributeTagInfo {
            file_attributes: 0,
            reparse_tag: 0,
        };
        let ok = GetFileInformationByHandleEx(
            handle,
            FILE_ATTRIBUTE_TAG_INFO,
            &mut info as *mut _ as *mut std::ffi::c_void,
            std::mem::size_of::<FileAttributeTagInfo>() as u32,
        );
        CloseHandle(handle);
        (ok != 0).then_some(info.reparse_tag)
    }))
    .ok()
    .flatten()
}

fn needs_child_path(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x0000_0400;
        if meta.file_attributes() & REPARSE_POINT != 0 {
            return true;
        }
    }
    meta.file_type().is_symlink()
}

/// Kind of a child: a link reports the kind of its target when that can be
/// known without recalling cloud content; size/time stay the link's own.
fn child_kind(path: Option<&Path>, meta: &fs::Metadata, attrs: DirChildAttrs) -> ResourceKind {
    if meta.is_dir() {
        return ResourceKind::Directory;
    }
    if meta.file_type().is_symlink() && !attrs.blocks_auto_read() {
        if let Some(p) = path {
            if let Ok(target) = fs::metadata(p) {
                if target.is_dir() {
                    return ResourceKind::Directory;
                }
            }
        }
    }
    ResourceKind::File
}

impl PartialEq for ListedChild {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}
impl Eq for ListedChild {}
impl PartialOrd for ListedChild {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for ListedChild {
    fn cmp(&self, other: &Self) -> Ordering {
        self.name
            .cmp(&other.name)
            .then_with(|| self.os_name.cmp(&other.os_name))
    }
}

/// Lists `dir_path`, returning at most `max_entries` children: the first ones in name
/// order among up to `max_scan` enumerated entries. Truncating while enumerating
/// would instead keep whatever the filesystem happened to return first, which drops
/// arbitrary files (for example the one being viewed) from large directories.
pub(crate) struct BoundedListing {
    pub(crate) children: Vec<ListedChild>,
    #[allow(dead_code)]
    pub(crate) skipped: u64,
    #[allow(dead_code)]
    pub(crate) examined: u64,
    #[allow(dead_code)]
    pub(crate) truncated: bool,
}

fn list_dir_bounded(
    dir_path: &Path,
    max_entries: usize,
    max_scan: usize,
) -> io::Result<BoundedListing> {
    let mut smallest: BinaryHeap<ListedChild> = BinaryHeap::new();
    let mut skipped = 0u64;
    let mut examined = 0u64;
    let mut truncated = false;
    let mut entries = fs::read_dir(dir_path)?;
    loop {
        if examined as usize >= max_scan {
            // Only truncated if something actually remains unexamined.
            truncated = entries.next().is_some();
            break;
        }
        let Some(entry_res) = entries.next() else {
            break;
        };
        examined += 1;
        // Per-entry enumeration errors are partial failures, not fatal:
        // count and continue (EXP-01 local-error semantics).
        let Ok(entry) = entry_res else {
            skipped += 1;
            continue;
        };
        let os_name = entry.file_name();
        // Non-Unicode names have no URI identity: skipped and counted in
        // both `list_dir` and `scan_dir` (unified member sets, EXP-01).
        let Some(name) = os_name.to_str().map(str::to_string) else {
            skipped += 1;
            continue;
        };
        let Ok(meta) = entry.metadata() else {
            skipped += 1;
            continue;
        };
        let child_path = needs_child_path(&meta).then(|| dir_path.join(&os_name));
        let attrs = attrs_of(&meta, &os_name, child_path.as_deref());
        let kind = child_kind(child_path.as_deref(), &meta, attrs);
        smallest.push(ListedChild {
            name,
            os_name,
            is_dir: kind == ResourceKind::Directory,
            is_symlink: meta.file_type().is_symlink(),
            file_size: meta.is_file().then_some(meta.len()),
            modified_at: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64),
            attrs,
        });
        if smallest.len() > max_entries {
            smallest.pop();
            truncated = true;
        }
    }
    Ok(BoundedListing {
        children: smallest.into_sorted_vec(),
        skipped,
        examined,
        truncated,
    })
}

/// The identity URI of a child of the canonical directory `dir_path` as a scan reported it,
/// built as `list_dir` builds it. Only a link is looked at again, to find where it leads.
/// A name that is not one plain file name (a separator, `..`, a drive prefix) names no child.
fn child_uri(dir_path: &Path, child: &DirChild<'_>) -> Option<ResourceUri> {
    let mut components = Path::new(child.name).components();
    let plain = matches!(
        (components.next(), components.next()),
        (Some(std::path::Component::Normal(_)), None)
    );
    if !plain || child.name.chars().any(std::path::is_separator) {
        return None;
    }
    let child_path = dir_path.join(child.name);
    if child.is_link {
        // Links resolve to their target so aliases share one identity URI.
        return uri_from_local_path(&child_path).ok();
    }
    let url = if child.kind == ResourceKind::Directory {
        Url::from_directory_path(&child_path)
    } else {
        Url::from_file_path(&child_path)
    };
    ResourceUri::parse(url.ok()?.as_str()).ok()
}

/// Canonicalizes an existing path (resolving symlinks/junctions and `.`/`..`),
/// stripping the Windows verbatim `\\?\` prefix so the result round-trips
/// through `file://` URIs. Preserves the underlying `io::Error` (e.g.
/// `PermissionDenied` vs `NotFound`).
pub(crate) fn canonicalize_existing(path: &Path) -> io::Result<PathBuf> {
    fs::canonicalize(path).map(strip_verbatim_prefix)
}

#[cfg(windows)]
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path
}

#[cfg(not(windows))]
fn strip_verbatim_prefix(path: PathBuf) -> PathBuf {
    path
}

/// Lexically normalizes `.` and redundant separators without touching the
/// filesystem (for paths that do not exist yet).
fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}

/// The `file://` URI of `path`, which is canonical already: nothing is looked up again.
pub(crate) fn uri_of_canonical(path: &Path, is_dir: bool) -> Result<ResourceUri, AppError> {
    let url = if is_dir {
        Url::from_directory_path(path)
    } else {
        Url::from_file_path(path)
    }
    .map_err(|()| AppError::invalid_uri(&path.to_string_lossy()))?;
    ResourceUri::parse(url.as_str())
}

/// Converts an OS filesystem path to a canonical `file://` `ResourceUri`.
/// Existing paths are canonicalized first, so symlink/junction aliases of the
/// same file map to one identity URI. This adapter is the ONLY boundary
/// allowed to touch OS `PathBuf` <-> `file://` conversion.
pub fn uri_from_local_path(path: &Path) -> Result<ResourceUri, AppError> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| AppError::internal(format!("cwd: {e}")))?
            .join(path)
    };
    let resolved = canonicalize_existing(&abs).unwrap_or_else(|_| normalize_lexical(&abs));
    uri_of_canonical(&resolved, resolved.is_dir())
}

/// The `file://` URI of the directory entry `path` itself. A symlink or junction keeps its own
/// address instead of resolving to its target, so moving or deleting the result can only affect
/// the link. Everything else gets its canonical identity URI.
pub fn entry_uri_from_local_path(path: &Path) -> Result<ResourceUri, AppError> {
    let is_link = fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink());
    match (path.parent(), path.file_name()) {
        (Some(parent), Some(name)) if is_link => {
            let folder = canonicalize_existing(parent)
                .map_err(|_| AppError::invalid_uri(&path.to_string_lossy()))?;
            uri_of_canonical(&folder.join(name), path.is_dir())
        }
        _ => uri_from_local_path(path),
    }
}

/// Converts a `file://` `ResourceUri` back to a local `PathBuf`.
///
/// Rejects any decoded path that still contains a `..` component. Valid URIs never carry `..`
/// segments, but percent-encoded separators inside one segment (`..%5C..%5Cx`) only turn into
/// real separators during decoding, so the check must run on the decoded path.
pub fn uri_to_local_path(uri: &ResourceUri) -> Result<PathBuf, AppError> {
    if uri.scheme() != "file" {
        return Err(AppError::unsupported_scheme(uri.scheme()));
    }
    let parsed = Url::parse(uri.as_str()).map_err(|_| AppError::invalid_uri(uri.as_str()))?;
    let path = parsed
        .to_file_path()
        .map_err(|()| AppError::invalid_uri(uri.as_str()))?;
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(AppError::invalid_uri(uri.as_str()));
    }
    #[cfg(windows)]
    {
        // Reject NTFS alternate-data-stream colons and reserved device names
        // in any component past the drive prefix.
        for component in path.components() {
            if let std::path::Component::Normal(name) = component {
                let text = name.to_string_lossy();
                if text.contains(':') {
                    return Err(AppError::invalid_uri(uri.as_str()));
                }
                let stem = text.split('.').next().unwrap_or("").to_ascii_uppercase();
                if matches!(
                    stem.as_str(),
                    "CON"
                        | "PRN"
                        | "AUX"
                        | "NUL"
                        | "COM1"
                        | "COM2"
                        | "COM3"
                        | "COM4"
                        | "COM5"
                        | "COM6"
                        | "COM7"
                        | "COM8"
                        | "COM9"
                        | "LPT1"
                        | "LPT2"
                        | "LPT3"
                        | "LPT4"
                        | "LPT5"
                        | "LPT6"
                        | "LPT7"
                        | "LPT8"
                        | "LPT9"
                ) {
                    return Err(AppError::invalid_uri(uri.as_str()));
                }
            }
        }
    }
    Ok(normalize_lexical(&path))
}

fn open_shared_readonly_file(path: &Path) -> io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_SHARE_READ (1) | FILE_SHARE_WRITE (2) | FILE_SHARE_DELETE (4)
        opts.share_mode(0x0000_0001 | 0x0000_0002 | 0x0000_0004);
    }
    opts.open(path)
}

pub(crate) fn map_io_err(uri: &ResourceUri, err: io::Error) -> AppError {
    match err.kind() {
        io::ErrorKind::NotFound => AppError::file_not_found(uri.as_str()),
        io::ErrorKind::PermissionDenied => AppError::permission_denied(uri.as_str()),
        _ => AppError::internal(format!("io error: {}", err.kind())),
    }
}

pub(crate) fn metadata_timestamps(meta: &fs::Metadata) -> (Option<u128>, Option<u128>) {
    let modified = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos());
    let created = meta
        .created()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos());
    (modified, created)
}

pub(crate) fn is_sharing_violation(err: &io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(err.raw_os_error(), Some(32 | 33))
    }
    #[cfg(not(windows))]
    {
        let _ = err;
        false
    }
}

fn classify_metadata_error(path: &Path, err: &io::Error) -> ResourceAvailability {
    if is_sharing_violation(err) {
        return ResourceAvailability::TemporarilyUnavailable;
    }
    match err.kind() {
        io::ErrorKind::PermissionDenied => ResourceAvailability::AccessDenied,
        io::ErrorKind::NotFound => {
            #[cfg(windows)]
            if err.raw_os_error() == Some(3) {
                // ERROR_PATH_NOT_FOUND covers both missing parent directories and unmounted drives.
                return ResourceAvailability::Unknown;
            }
            if path.parent().is_some_and(Path::is_dir) {
                ResourceAvailability::Missing
            } else {
                ResourceAvailability::Unknown
            }
        }
        _ => ResourceAvailability::Unknown,
    }
}

fn map_observed_open_error(err: &io::Error) -> AppError {
    if is_sharing_violation(err) {
        return AppError::resource_status_error("sharing_violation", true);
    }
    match err.kind() {
        io::ErrorKind::PermissionDenied => AppError::resource_status_error("access_denied", true),
        io::ErrorKind::NotFound => AppError::resource_status_error("missing", true),
        _ => AppError::resource_status_error("io_error", true),
    }
}

pub struct LocalFileHandle {
    uri: ResourceUri,
    path: PathBuf,
    size_bytes: Option<u64>,
    identity_probe: Option<FileIdentityProbe>,
}

impl LocalFileHandle {
    fn identity_for_opened_file(&self, file: &File, meta: &fs::Metadata) -> Option<ObjectIdentity> {
        if let Some(identity) = self.identity_probe.as_ref().and_then(|probe| probe(file)) {
            return Some(identity);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let mut key = Vec::with_capacity(16);
            key.extend_from_slice(&meta.dev().to_le_bytes());
            key.extend_from_slice(&meta.ino().to_le_bytes());
            Some(ObjectIdentity {
                scope: "unix_dev_ino".to_string(),
                key,
            })
        }
        #[cfg(windows)]
        {
            let _ = meta;
            win_file_object_identity(file)
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = meta;
            None
        }
    }

    fn observation_from_meta(
        &self,
        scope: ObservationScope,
        meta: &fs::Metadata,
        object_identity: Option<ObjectIdentity>,
        read_access: ResourceAvailability,
    ) -> ResourceObservation {
        let (modified_unix_nanos, created_unix_nanos) = metadata_timestamps(meta);
        let mut capabilities = self.status_capabilities();
        // Report identity capability for this observation only when identity
        // evidence was actually captured from the opened object. A probe
        // closure existing is not itself evidence.
        capabilities.object_identity = object_identity.is_some();
        ResourceObservation {
            scope,
            availability: ResourceAvailability::Available,
            read_access,
            size_bytes: Some(meta.len()),
            modified_unix_nanos,
            created_unix_nanos,
            object_identity,
            source_revision: None,
            capabilities,
        }
    }
}

impl ResourceHandle for LocalFileHandle {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }

    fn try_local_path(&self) -> Option<&Path> {
        Some(&self.path)
    }

    fn size_bytes(&self) -> Option<u64> {
        self.size_bytes
    }

    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        let file = open_shared_readonly_file(&self.path).map_err(|e| map_io_err(&self.uri, e))?;
        Ok(Box::new(file))
    }

    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        let file = open_shared_readonly_file(&self.path).map_err(|e| map_io_err(&self.uri, e))?;
        Ok(Box::new(file))
    }

    fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
        let meta = fs::metadata(&self.path).map_err(|e| map_io_err(&self.uri, e))?;
        let (modified_unix_nanos, created_unix_nanos) = metadata_timestamps(&meta);
        Ok(Some(LiveResourceStat {
            size_bytes: meta.len(),
            modified_unix_nanos,
            created_unix_nanos,
        }))
    }

    fn status_capabilities(&self) -> ResourceStatusCapabilities {
        ResourceStatusCapabilities {
            live_stat: true,
            immutable_snapshot: false,
            bounded_sampling: true,
            object_identity: self.identity_probe.is_some() || cfg!(any(unix, windows)),
            source_revision: false,
        }
    }

    fn observe_status(&self, cancel: &CancelToken) -> Result<ResourceObservation, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        let mut caps = self.status_capabilities();
        // Open first, then take facts from the opened object. Taking path
        // metadata first and falling back to it after a failed open can
        // report a just-deleted/replaced file as the old available object.
        match open_shared_readonly_file(&self.path) {
            Ok(file) => {
                if cancel.is_cancelled() {
                    return Err(AppError::resource_status_error("cancelled", true));
                }
                match file.metadata() {
                    Ok(meta) => {
                        let identity = self.identity_for_opened_file(&file, &meta);
                        drop(file);
                        Ok(self.observation_from_meta(
                            ObservationScope::OpenedObject,
                            &meta,
                            identity,
                            ResourceAvailability::Available,
                        ))
                    }
                    Err(_) => {
                        caps.object_identity = false;
                        Ok(ResourceObservation::unavailable(
                            ResourceAvailability::Unknown,
                            ResourceAvailability::Available,
                            caps,
                        ))
                    }
                }
            }
            Err(open_err) => {
                if cancel.is_cancelled() {
                    return Err(AppError::resource_status_error("cancelled", true));
                }
                let read_access = if is_sharing_violation(&open_err) {
                    ResourceAvailability::TemporarilyUnavailable
                } else if open_err.kind() == io::ErrorKind::PermissionDenied {
                    ResourceAvailability::AccessDenied
                } else {
                    ResourceAvailability::Unknown
                };
                // Metadata is taken only after the failed open, so it
                // describes the current address at observation time (for
                // example a locked but present file), never stale facts
                // captured before a deletion/replacement.
                match fs::metadata(&self.path) {
                    Ok(meta) => Ok(self.observation_from_meta(
                        ObservationScope::CurrentAddress,
                        &meta,
                        None,
                        read_access,
                    )),
                    Err(meta_err) => {
                        let availability = classify_metadata_error(&self.path, &meta_err);
                        let read_access = match availability {
                            ResourceAvailability::AccessDenied => {
                                ResourceAvailability::AccessDenied
                            }
                            ResourceAvailability::TemporarilyUnavailable => {
                                ResourceAvailability::TemporarilyUnavailable
                            }
                            _ => read_access,
                        };
                        caps.object_identity = false;
                        Ok(ResourceObservation::unavailable(
                            availability,
                            read_access,
                            caps,
                        ))
                    }
                }
            }
        }
    }

    fn open_seekable_reader_observed(
        &self,
        cancel: &CancelToken,
    ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        let file =
            open_shared_readonly_file(&self.path).map_err(|e| map_observed_open_error(&e))?;
        let meta = file.metadata().map_err(|e| map_observed_open_error(&e))?;
        let identity = self.identity_for_opened_file(&file, &meta);
        let obs = self.observation_from_meta(
            ObservationScope::OpenedObject,
            &meta,
            identity,
            ResourceAvailability::Available,
        );
        Ok((Box::new(file), obs))
    }
}

#[derive(Default)]
pub struct LocalFsProvider {
    identity_probe: Option<FileIdentityProbe>,
}

impl LocalFsProvider {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_identity_probe(mut self, probe: FileIdentityProbe) -> Self {
        self.identity_probe = Some(probe);
        self
    }
}

impl VfsProvider for LocalFsProvider {
    fn scheme(&self) -> &'static str {
        "file"
    }

    fn stat(&self, uri: &ResourceUri) -> Result<VfsEntry, AppError> {
        let requested = uri_to_local_path(uri)?;
        // Canonical identity: symlink/junction aliases resolve to one URI.
        let path = canonicalize_existing(&requested).map_err(|e| map_io_err(uri, e))?;
        let meta = fs::metadata(&path).map_err(|e| map_io_err(uri, e))?;
        let kind = if meta.is_dir() {
            ResourceKind::Directory
        } else {
            ResourceKind::File
        };
        // `path` is canonical, and so is the directory it is in: their URIs are built
        // without looking either of them up again.
        let canonical_uri = uri_of_canonical(&path, meta.is_dir())?;
        let parent_uri = path.parent().and_then(|p| uri_of_canonical(p, true).ok());
        // Display name keeps the name the user asked for; identity is canonical.
        let name = requested
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_else(|| {
                path.file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_else(|| path.to_string_lossy().into_owned())
            });
        let modified_at = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs() as i64);

        let link_meta = fs::symlink_metadata(&requested).ok();
        let is_link = link_meta
            .as_ref()
            .is_some_and(|m| m.file_type().is_symlink());
        let attrs = link_meta
            .as_ref()
            .map(|m| {
                attrs_of(
                    m,
                    requested.file_name().unwrap_or_default(),
                    Some(&requested),
                )
            })
            .unwrap_or_default();
        Ok(VfsEntry {
            uri: canonical_uri,
            parent_uri,
            name,
            kind,
            size_bytes: if meta.is_file() {
                Some(meta.len())
            } else {
                None
            },
            modified_at,
            attrs,
            is_link,
        })
    }

    fn list_dir(&self, dir_uri: &ResourceUri) -> Result<Vec<VfsEntry>, AppError> {
        let requested = uri_to_local_path(dir_uri)?;
        let dir_path = canonicalize_existing(&requested).map_err(|e| map_io_err(dir_uri, e))?;
        if !dir_path.is_dir() {
            return Err(AppError::invalid_uri(dir_uri.as_str()));
        }
        let parent_uri = uri_of_canonical(&dir_path, true).ok();
        let listing = list_dir_bounded(&dir_path, MAX_LIST_DIR_ENTRIES, MAX_LIST_DIR_SCAN)
            .map_err(|e| map_io_err(dir_uri, e))?;
        let mut out = Vec::with_capacity(listing.children.len());
        for child in listing.children {
            let child_path = dir_path.join(&child.os_name);
            let child_uri = if child.is_symlink {
                // Links resolve to their target so aliases share one identity URI.
                uri_from_local_path(&child_path)
            } else {
                // `dir_path` is already canonical and the enumerated name is the on-disk
                // one, so this is the canonical child path: no per-entry filesystem
                // round trip is needed to derive the same identity URI.
                let url = if child.is_dir {
                    Url::from_directory_path(&child_path)
                } else {
                    Url::from_file_path(&child_path)
                };
                url.map_err(|()| AppError::invalid_uri(&child_path.to_string_lossy()))
                    .and_then(|url| ResourceUri::parse(url.as_str()))
            };
            let Ok(child_uri) = child_uri else {
                continue;
            };
            out.push(VfsEntry {
                uri: child_uri,
                parent_uri: parent_uri.clone(),
                name: child.name,
                kind: if child.is_dir {
                    ResourceKind::Directory
                } else {
                    ResourceKind::File
                },
                size_bytes: child.file_size,
                modified_at: child.modified_at,
                attrs: child.attrs,
                is_link: child.is_symlink,
            });
        }
        Ok(out)
    }

    fn scan_dir(
        &self,
        dir_uri: &ResourceUri,
        max_children: usize,
        cancel: &CancelToken,
        visit: &mut dyn FnMut(DirChild<'_>),
    ) -> Result<DirScan, AppError> {
        let requested = uri_to_local_path(dir_uri)?;
        let dir_path = canonicalize_existing(&requested).map_err(|e| map_io_err(dir_uri, e))?;
        if !dir_path.is_dir() {
            return Err(AppError::invalid_uri(dir_uri.as_str()));
        }
        let mut entries = fs::read_dir(&dir_path).map_err(|e| map_io_err(dir_uri, e))?;
        let mut examined = 0u64;
        let mut skipped = 0u64;
        loop {
            if examined as usize >= max_children {
                // Truncated only when a further child actually exists.
                return Ok(DirScan {
                    truncated: entries.next().is_some(),
                    skipped,
                    examined,
                });
            }
            if examined.is_multiple_of(256) && cancel.is_cancelled() {
                return Err(AppError::internal("directory scan cancelled"));
            }
            let Some(entry_res) = entries.next() else {
                break;
            };
            examined += 1;
            // Local errors (enumeration, metadata, non-Unicode name) skip
            // and count the child; they never fail the whole scan (EXP-01).
            let Ok(entry) = entry_res else {
                skipped += 1;
                continue;
            };
            let os_name = entry.file_name();
            let Some(name) = os_name.to_str() else {
                skipped += 1;
                continue;
            };
            let Ok(meta) = entry.metadata() else {
                skipped += 1;
                continue;
            };
            let child_path = needs_child_path(&meta).then(|| dir_path.join(&os_name));
            let attrs = attrs_of(&meta, &os_name, child_path.as_deref());
            visit(DirChild {
                name,
                kind: child_kind(child_path.as_deref(), &meta, attrs),
                is_link: meta.file_type().is_symlink(),
                size_bytes: meta.is_file().then_some(meta.len()),
                modified_at: meta
                    .modified()
                    .ok()
                    .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64),
                attrs,
            });
        }
        Ok(DirScan {
            truncated: false,
            skipped,
            examined,
        })
    }

    fn lookup_child(
        &self,
        dir_uri: &ResourceUri,
        name: &str,
    ) -> Result<Option<VfsEntry>, AppError> {
        if !is_plain_child_name(name) {
            return Err(AppError::invalid_uri(name));
        }
        let requested = uri_to_local_path(dir_uri)?;
        let dir_path = canonicalize_existing(&requested).map_err(|e| map_io_err(dir_uri, e))?;
        if !dir_path.is_dir() {
            return Err(AppError::invalid_uri(dir_uri.as_str()));
        }
        let child_path = dir_path.join(name);
        let meta = match fs::symlink_metadata(&child_path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(map_io_err(dir_uri, e)),
        };
        let attrs = attrs_of(&meta, std::ffi::OsStr::new(name), Some(&child_path));
        let kind = child_kind(Some(&child_path), &meta, attrs);
        let is_link = meta.file_type().is_symlink();
        let uri = if is_link {
            uri_from_local_path(&child_path)?
        } else {
            uri_of_canonical(&child_path, kind == ResourceKind::Directory)?
        };
        Ok(Some(VfsEntry {
            uri,
            parent_uri: uri_of_canonical(&dir_path, true).ok(),
            name: name.to_string(),
            kind,
            size_bytes: meta.is_file().then_some(meta.len()),
            modified_at: meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_secs() as i64),
            attrs,
            is_link,
        }))
    }

    fn child_uris(
        &self,
        dir_uri: &ResourceUri,
        children: &[DirChild<'_>],
    ) -> Result<Vec<Option<ResourceUri>>, AppError> {
        let requested = uri_to_local_path(dir_uri)?;
        let dir_path = canonicalize_existing(&requested).map_err(|e| map_io_err(dir_uri, e))?;
        if !dir_path.is_dir() {
            return Err(AppError::invalid_uri(dir_uri.as_str()));
        }
        Ok(children
            .iter()
            .map(|child| child_uri(&dir_path, child))
            .collect())
    }

    fn open_read(&self, uri: &ResourceUri) -> Result<Box<dyn ResourceHandle>, AppError> {
        let requested = uri_to_local_path(uri)?;
        let path = canonicalize_existing(&requested).map_err(|e| map_io_err(uri, e))?;
        let meta = fs::metadata(&path).map_err(|e| map_io_err(uri, e))?;
        if !meta.is_file() {
            return Err(AppError::invalid_uri(uri.as_str()));
        }
        Ok(Box::new(LocalFileHandle {
            uri: uri_of_canonical(&path, false)?,
            path,
            size_bytes: Some(meta.len()),
            identity_probe: self.identity_probe.clone(),
        }))
    }

    fn open_read_within(
        &self,
        base_dir_uri: &ResourceUri,
        uri: &ResourceUri,
    ) -> Result<Box<dyn ResourceHandle>, AppError> {
        let base_requested = uri_to_local_path(base_dir_uri)?;
        let base =
            canonicalize_existing(&base_requested).map_err(|e| map_io_err(base_dir_uri, e))?;
        if !base.is_dir() {
            return Err(AppError::invalid_uri(base_dir_uri.as_str()));
        }
        let requested = uri_to_local_path(uri)?;
        let target = canonicalize_existing(&requested).map_err(|e| map_io_err(uri, e))?;
        // Boundary check on canonical paths: a symlink/junction inside the
        // base directory that points outside is an escape, not a resource.
        if !target.starts_with(&base) {
            return Err(AppError::invalid_uri(uri.as_str()));
        }
        let meta = fs::metadata(&target).map_err(|e| map_io_err(uri, e))?;
        if !meta.is_file() {
            return Err(AppError::invalid_uri(uri.as_str()));
        }
        Ok(Box::new(LocalFileHandle {
            uri: uri_of_canonical(&target, false)?,
            path: target,
            size_bytes: Some(meta.len()),
            identity_probe: self.identity_probe.clone(),
        }))
    }

    fn as_writer(&self) -> Option<&dyn VfsWriter> {
        Some(self)
    }

    fn as_file_ops(&self) -> Option<&dyn VfsFileOps> {
        Some(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Seek, SeekFrom, Write};

    #[test]
    fn round_trips_paths_with_spaces_and_cjk() {
        let base = std::env::temp_dir().join("omniview_vfs_test dir_中文");
        let _ = fs::create_dir_all(&base);
        let file_path = base.join("测试 file.txt");
        fs::write(&file_path, b"hello omniview").expect("write temp file");

        let uri = uri_from_local_path(&file_path).expect("convert to uri");
        assert_eq!(uri.scheme(), "file");
        let back = uri_to_local_path(&uri).expect("convert back to path");
        let expected_path = canonicalize_existing(&file_path).expect("canonical temp path");
        assert_eq!(back, expected_path);

        let provider = LocalFsProvider::default();
        let entry = provider.stat(&uri).expect("stat file");
        assert_eq!(entry.size_bytes, Some(14));

        let handle = provider.open_read(&uri).expect("open read handle");
        let mut reader = handle.open_seekable_reader().expect("seekable reader");
        reader.seek(SeekFrom::Start(6)).expect("seek");
        let mut buf = String::new();
        reader.read_to_string(&mut buf).expect("read");
        assert_eq!(buf, "omniview");

        // Verify shared read mode allows external write while handle is open
        let mut ext = OpenOptions::new()
            .append(true)
            .open(&file_path)
            .expect("external append must succeed without sharing violation");
        ext.write_all(b"!").expect("append");
        drop(reader);

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn rejects_encoded_separators_that_decode_into_parent_dirs() {
        #[cfg(windows)]
        let bad = [
            "file:///D:/docs/a%2F..%2F..%2Fsecret.png",
            "file:///D:/docs/..%5C..%5Csecret.png",
            "file:///D:/docs/..%5c..%5csecret.png",
        ];
        #[cfg(not(windows))]
        let bad = ["file:///tmp/docs/a%2F..%2F..%2Fsecret.png"];

        for raw in bad {
            // Root cause: `to_file_path` decodes each segment, turning `%2F`/`%5C` into separators.
            let decoded = Url::parse(raw)
                .expect("url")
                .to_file_path()
                .expect("url crate decodes the path");
            assert!(decoded
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir)));

            let uri = ResourceUri::parse(raw).expect("single encoded segment parses as a uri");
            let err = uri_to_local_path(&uri).expect_err("decoded parent dir must be rejected");
            assert_eq!(
                err.code,
                omniview_core::ErrorCode::InvalidResourceUri,
                "input: {raw}"
            );
        }

        #[cfg(windows)]
        let ok = "file:///D:/docs/100%25%20done.png";
        #[cfg(not(windows))]
        let ok = "file:///tmp/docs/100%25%20done.png";
        let path = uri_to_local_path(&ResourceUri::parse(ok).expect("valid uri"))
            .expect("plain percent escapes still convert");
        assert!(path.ends_with("100% done.png"));
    }

    #[test]
    fn open_read_within_requires_directory_base() {
        let dir = std::env::temp_dir().join(format!(
            "omniview_vfs_base_dir_{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("note.txt");
        fs::write(&file, b"hello").unwrap();
        let file_uri = uri_from_local_path(&file).unwrap();
        let dir_uri = uri_from_local_path(&dir).unwrap();

        let provider = LocalFsProvider::default();
        let err = match provider.open_read_within(&file_uri, &file_uri) {
            Ok(_) => panic!("file base must be rejected"),
            Err(e) => e,
        };
        assert_eq!(err.code, omniview_core::ErrorCode::InvalidResourceUri);
        assert!(provider.open_read_within(&dir_uri, &file_uri).is_ok());

        let _ = fs::remove_dir_all(&dir);
    }

    fn unique_temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "omniview_vfs_{tag}_{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn truncated_listing_keeps_the_first_names_in_sorted_order() {
        let dir = unique_temp_dir("list_bounded");
        // Mixed case: filesystems enumerate these in an order (case-insensitive on NTFS,
        // hash order elsewhere) that differs from the byte order results are sorted in.
        let names = [
            "b.png", "Z.png", "a2.png", "A.png", "m.png", "c.png", "Y.png",
        ];
        for name in names {
            fs::write(dir.join(name), b"x").unwrap();
        }
        let mut sorted: Vec<String> = names.iter().map(|n| n.to_string()).collect();
        sorted.sort();
        let listed_names = |max_entries: usize, max_scan: usize| -> Vec<String> {
            list_dir_bounded(&dir, max_entries, max_scan)
                .unwrap()
                .children
                .into_iter()
                .map(|c| c.name)
                .collect()
        };

        // Untruncated: everything, sorted.
        assert_eq!(listed_names(100, usize::MAX), sorted);
        // Truncated: exactly the sorted prefix, never "whatever was enumerated first".
        for keep in [0, 1, 3, names.len() - 1] {
            assert_eq!(
                listed_names(keep, usize::MAX),
                sorted[..keep],
                "keep={keep}"
            );
        }
        // The scan bound limits how many entries are examined at all.
        let scanned = listed_names(100, 4);
        assert_eq!(scanned.len(), 4);
        assert!(scanned.windows(2).all(|w| w[0] < w[1]));
        assert!(scanned.iter().all(|n| sorted.contains(n)));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn listed_children_carry_the_same_identity_uri_as_stat() {
        let dir = unique_temp_dir("list_identity");
        let files = [
            "plain.png",
            "with space.JPG",
            "中文 图片.png",
            "100% #1 [a]&b.gif",
            "MiXeD.Case.WebP",
        ];
        for (i, name) in files.iter().enumerate() {
            fs::write(dir.join(name), vec![b'x'; i + 1]).unwrap();
        }
        fs::create_dir(dir.join("sub dir")).unwrap();

        let provider = LocalFsProvider::default();
        let dir_uri = uri_from_local_path(&dir).unwrap();
        let listed = provider.list_dir(&dir_uri).unwrap();
        assert_eq!(listed.len(), files.len() + 1);
        assert!(listed.windows(2).all(|w| w[0].name < w[1].name));

        for entry in &listed {
            let path = dir.join(&entry.name);
            // Same URI the engine derives when the file itself is opened, so callers
            // can find the current document among its siblings by URI equality.
            assert_eq!(
                entry.uri,
                uri_from_local_path(&path).unwrap(),
                "{}",
                entry.name
            );
            assert_eq!(entry.uri, provider.stat(&entry.uri).unwrap().uri);
            assert_eq!(entry.parent_uri.as_ref(), Some(&dir_uri));
            if entry.name == "sub dir" {
                assert_eq!(entry.kind, ResourceKind::Directory);
                assert_eq!(entry.size_bytes, None);
                assert!(entry.uri.as_str().ends_with('/'));
            } else {
                let idx = files.iter().position(|n| *n == entry.name).unwrap();
                assert_eq!(entry.kind, ResourceKind::File);
                assert_eq!(entry.size_bytes, Some(idx as u64 + 1));
                assert!(entry.modified_at.is_some());
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    /// What a scan reports of each child, kept beyond the scan.
    #[derive(Debug, Clone, PartialEq)]
    struct Scanned {
        name: String,
        kind: ResourceKind,
        is_link: bool,
        size_bytes: Option<u64>,
        modified_at: Option<i64>,
    }

    impl Scanned {
        fn as_child(&self) -> DirChild<'_> {
            DirChild {
                name: &self.name,
                kind: self.kind,
                is_link: self.is_link,
                size_bytes: self.size_bytes,
                modified_at: self.modified_at,
                attrs: DirChildAttrs::default(),
            }
        }
    }

    fn scan(dir_uri: &ResourceUri, max_children: usize) -> (Vec<Scanned>, bool) {
        let mut seen = Vec::new();
        let outcome = LocalFsProvider::default()
            .scan_dir(dir_uri, max_children, &CancelToken::new(), &mut |child| {
                seen.push(Scanned {
                    name: child.name.to_string(),
                    kind: child.kind,
                    is_link: child.is_link,
                    size_bytes: child.size_bytes,
                    modified_at: child.modified_at,
                });
            })
            .unwrap();
        (seen, outcome.truncated)
    }

    #[test]
    fn a_scan_visits_every_child_once_and_says_when_it_stopped_short() {
        let dir = unique_temp_dir("scan");
        let names = [
            "b.png", "Z.png", "a2.png", "A.txt", "m.png", "c.png", "Y.png",
        ];
        for (i, name) in names.iter().enumerate() {
            fs::write(dir.join(name), vec![b'x'; i + 1]).unwrap();
        }
        fs::create_dir(dir.join("sub dir")).unwrap();
        let provider = LocalFsProvider::default();
        let dir_uri = uri_from_local_path(&dir).unwrap();

        // Everything a listing has, with the same kinds, sizes and times; in no promised order.
        let (mut all, truncated) = scan(&dir_uri, usize::MAX);
        assert!(!truncated);
        all.sort_by(|a, b| a.name.cmp(&b.name));
        let listed: Vec<Scanned> = provider
            .list_dir(&dir_uri)
            .unwrap()
            .into_iter()
            .map(|entry| Scanned {
                name: entry.name,
                kind: entry.kind,
                is_link: false,
                size_bytes: entry.size_bytes,
                modified_at: entry.modified_at,
            })
            .collect();
        assert_eq!(all, listed);
        assert_eq!(all.len(), names.len() + 1);
        let sub = all.iter().find(|child| child.name == "sub dir").unwrap();
        assert_eq!((sub.kind, sub.size_bytes), (ResourceKind::Directory, None));
        let text = all.iter().find(|child| child.name == "A.txt").unwrap();
        assert_eq!((text.kind, text.size_bytes), (ResourceKind::File, Some(4)));

        // As many children as allowed and no more, saying that there are more.
        for max_children in [0, 1, 3, names.len()] {
            let (some, truncated) = scan(&dir_uri, max_children);
            assert_eq!(some.len(), max_children);
            assert!(truncated, "max_children={max_children}");
            assert!(some.iter().all(|child| all.contains(child)));
        }
        // Allowed exactly as many as there are: nothing was left out.
        let (exact, truncated) = scan(&dir_uri, names.len() + 1);
        assert_eq!(exact.len(), names.len() + 1);
        assert!(!truncated);

        let cancel = CancelToken::new();
        cancel.cancel();
        assert!(provider
            .scan_dir(&dir_uri, usize::MAX, &cancel, &mut |_| {})
            .is_err());
        // A file has no children to go through.
        let file_uri = uri_from_local_path(&dir.join("b.png")).unwrap();
        let err = provider
            .scan_dir(&file_uri, usize::MAX, &CancelToken::new(), &mut |_| {})
            .expect_err("a file is not a directory");
        assert_eq!(err.code, omniview_core::ErrorCode::InvalidResourceUri);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn scanned_children_get_the_identity_uris_a_listing_gives_them() {
        let dir = unique_temp_dir("child_uris");
        let files = [
            "plain.png",
            "with space.JPG",
            "中文 图片.png",
            "100% #1 [a]&b.gif",
            "MiXeD.Case.WebP",
        ];
        for name in files {
            fs::write(dir.join(name), b"x").unwrap();
        }
        fs::create_dir(dir.join("sub dir")).unwrap();
        let provider = LocalFsProvider::default();
        let dir_uri = uri_from_local_path(&dir).unwrap();
        let listed = provider.list_dir(&dir_uri).unwrap();

        let (scanned, _) = scan(&dir_uri, usize::MAX);
        assert_eq!(scanned.len(), listed.len());
        let children: Vec<DirChild<'_>> = scanned.iter().map(Scanned::as_child).collect();
        let uris = provider.child_uris(&dir_uri, &children).unwrap();
        assert_eq!(uris.len(), children.len());
        for (child, uri) in children.iter().zip(&uris) {
            let entry = listed.iter().find(|e| e.name == child.name).unwrap();
            assert_eq!(uri.as_ref(), Some(&entry.uri), "{}", child.name);
            // The URI the engine gives the child when it is opened, so that the open
            // document is found among its siblings by its URI; and its directory is the one
            // that was scanned.
            let opened = provider.stat(&entry.uri).unwrap();
            assert_eq!(opened.uri, entry.uri);
            assert_eq!(opened.parent_uri.as_ref(), Some(&dir_uri), "{}", child.name);
        }

        // Worked out from what the scan said alone: a child removed since keeps its URI.
        fs::remove_file(dir.join("plain.png")).unwrap();
        assert_eq!(provider.child_uris(&dir_uri, &children).unwrap(), uris);

        // What is not one plain file name names no child, whatever it would lead to.
        let mut not_names = vec!["", ".", "..", "sub dir/", "sub dir/x.png", "../x.png"];
        if cfg!(windows) {
            not_names.extend(["..\\x.png", "sub dir\\x.png", "C:x.png", "C:\\x.png"]);
        }
        let strangers: Vec<DirChild<'_>> = not_names
            .iter()
            .map(|name| DirChild {
                name,
                kind: ResourceKind::File,
                is_link: false,
                size_bytes: None,
                modified_at: None,
                attrs: DirChildAttrs::default(),
            })
            .collect();
        let none = provider.child_uris(&dir_uri, &strangers).unwrap();
        assert_eq!(none, vec![None; not_names.len()]);
        // Nor has a file children.
        let file_uri = uri_from_local_path(&dir.join("with space.JPG")).unwrap();
        assert!(provider.child_uris(&file_uri, &children).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_aliases_share_identity_and_cannot_escape_base_dir() {
        let base = std::env::temp_dir().join(format!(
            "omniview_vfs_link_{}",
            std::time::SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let docs = base.join("docs");
        let outside = base.join("outside");
        fs::create_dir_all(&docs).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let real = docs.join("real.txt");
        fs::write(&real, b"real").unwrap();
        let secret = outside.join("secret.txt");
        fs::write(&secret, b"secret").unwrap();
        std::os::unix::fs::symlink(&real, docs.join("alias.txt")).unwrap();
        std::os::unix::fs::symlink(&secret, docs.join("escape.txt")).unwrap();

        let provider = LocalFsProvider::default();
        let real_uri = uri_from_local_path(&real).unwrap();
        let alias_uri = uri_from_local_path(&docs.join("alias.txt")).unwrap();
        assert_eq!(real_uri, alias_uri, "aliases share one identity URI");
        assert_eq!(provider.stat(&alias_uri).unwrap().uri, real_uri);

        let docs_uri = uri_from_local_path(&docs).unwrap();
        let escape_uri = ResourceUri::parse(&format!(
            "{}/escape.txt",
            docs_uri.as_str().trim_end_matches('/')
        ))
        .unwrap();
        // Direct open of a user-chosen symlink works; document-relative
        // open within docs/ must refuse the escape.
        assert!(provider.open_read(&escape_uri).is_ok());
        let err = match provider.open_read_within(&docs_uri, &escape_uri) {
            Ok(_) => panic!("symlink escape must be rejected"),
            Err(e) => e,
        };
        assert_eq!(err.code, omniview_core::ErrorCode::InvalidResourceUri);
        assert!(provider.open_read_within(&docs_uri, &real_uri).is_ok());

        // list_dir is bounded and sorted.
        let listed = provider.list_dir(&docs_uri).unwrap();
        assert_eq!(listed.len(), 3);
        assert!(listed.windows(2).all(|w| w[0].name <= w[1].name));

        // A scan says which children are links, and they get the URIs of what they lead to.
        let (scanned, _) = scan(&docs_uri, usize::MAX);
        let children: Vec<DirChild<'_>> = scanned.iter().map(Scanned::as_child).collect();
        let uris = provider.child_uris(&docs_uri, &children).unwrap();
        for (child, uri) in children.iter().zip(&uris) {
            assert_eq!(child.is_link, child.name != "real.txt", "{}", child.name);
            let entry = listed.iter().find(|e| e.name == child.name).unwrap();
            assert_eq!(uri.as_ref(), Some(&entry.uri), "{}", child.name);
        }
        let alias = children.iter().position(|c| c.name == "alias.txt").unwrap();
        assert_eq!(uris[alias].as_ref(), Some(&real_uri));

        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn observe_status_uses_opened_object_and_never_revives_deleted_file() {
        let dir = unique_temp_dir("observe");
        let file = dir.join("doc.txt");
        fs::write(&file, b"hello").unwrap();
        let provider = LocalFsProvider::default();
        let uri = uri_from_local_path(&file).unwrap();
        let handle = provider.open_read(&uri).unwrap();

        let obs = handle.observe_status(&CancelToken::new()).unwrap();
        assert_eq!(obs.scope, ObservationScope::OpenedObject);
        assert_eq!(obs.availability, ResourceAvailability::Available);
        assert_eq!(obs.read_access, ResourceAvailability::Available);
        assert_eq!(obs.size_bytes, Some(5));
        #[cfg(unix)]
        {
            assert!(obs.object_identity.is_some());
            assert!(obs.capabilities.object_identity);
        }

        // Deletion after open must be Missing with no stale size/time facts,
        // not the previously observed available object.
        fs::remove_file(&file).unwrap();
        let obs = handle.observe_status(&CancelToken::new()).unwrap();
        assert_eq!(obs.availability, ResourceAvailability::Missing);
        assert_eq!(obs.size_bytes, None);
        assert_eq!(obs.modified_unix_nanos, None);
        assert!(obs.object_identity.is_none());
        assert!(!obs.capabilities.object_identity);

        // Recreating at the same address is a new observation of that address.
        fs::write(&file, b"world!").unwrap();
        let obs = handle.observe_status(&CancelToken::new()).unwrap();
        assert_eq!(obs.availability, ResourceAvailability::Available);
        assert_eq!(obs.size_bytes, Some(6));

        // Removing the parent directory is Unknown, not confident Missing.
        fs::remove_dir_all(&dir).unwrap();
        let obs = handle.observe_status(&CancelToken::new()).unwrap();
        assert_eq!(obs.availability, ResourceAvailability::Unknown);
        assert_eq!(obs.size_bytes, None);
    }

    #[test]
    fn access_denied_and_sharing_errors_map_without_leaking_os_text() {
        let denied = io::Error::from(io::ErrorKind::PermissionDenied);
        assert_eq!(
            classify_metadata_error(Path::new("/tmp/doc.txt"), &denied),
            ResourceAvailability::AccessDenied
        );
        assert_eq!(
            map_observed_open_error(&denied).params["reason"],
            "access_denied"
        );
        let missing = io::Error::from(io::ErrorKind::NotFound);
        assert_eq!(
            map_observed_open_error(&missing).params["reason"],
            "missing"
        );
    }
    #[test]
    fn windows_attribute_bits_and_reparse_tags_map_to_explorer_attrs() {
        let attrs = attrs_from_windows_bits(0x2 | 0x4 | 0x400 | 0x1000 | 0x400000);
        assert!(attrs.hidden && attrs.system && attrs.reparse);
        assert!(attrs.offline && attrs.cloud_placeholder);
        assert!(attrs.blocks_auto_read());
        assert!(!attrs_from_windows_bits(0x20).blocks_auto_read());
        assert!(reparse_tag_is_cloud(0x9000_001A));
        assert!(reparse_tag_is_cloud(0x9000_101A));
        assert!(!reparse_tag_is_cloud(0xA000_0003)); // junction
        assert!(!reparse_tag_is_cloud(0xA000_000C)); // symlink
    }

    #[cfg(unix)]
    #[test]
    fn non_unicode_names_skip_and_count_in_both_listings_and_lookup_is_exact() {
        use std::os::unix::ffi::OsStrExt;
        let dir = unique_temp_dir("exp01_skip");
        fs::write(dir.join("visible.txt"), b"x").unwrap();
        fs::write(dir.join(".hidden"), b"x").unwrap();
        let bad = std::ffi::OsStr::from_bytes(b"bad-\xff-name.txt");
        fs::write(dir.join(bad), b"x").unwrap();
        fs::create_dir(dir.join("sub")).unwrap();
        std::os::unix::fs::symlink(dir.join("sub"), dir.join("sub-link")).unwrap();

        let provider = LocalFsProvider::default();
        let dir_uri = uri_from_local_path(&dir).unwrap();

        // list_dir and scan_dir agree on members; the non-Unicode child is
        // absent from both and counted as skipped by the scan.
        let listed: Vec<String> = provider
            .list_dir(&dir_uri)
            .unwrap()
            .into_iter()
            .map(|e| e.name)
            .collect();
        let mut scanned_names = Vec::new();
        let outcome = provider
            .scan_dir(&dir_uri, usize::MAX, &CancelToken::new(), &mut |child| {
                scanned_names.push((child.name.to_string(), child.kind, child.attrs.hidden));
            })
            .unwrap();
        scanned_names.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            listed,
            scanned_names
                .iter()
                .map(|(n, _, _)| n.clone())
                .collect::<Vec<_>>()
        );
        assert_eq!(outcome.skipped, 1);
        assert_eq!(outcome.examined, 5);
        assert!(!outcome.complete(), "partial scan must not claim complete");
        assert!(scanned_names
            .iter()
            .any(|(n, _, hidden)| n == ".hidden" && *hidden));
        // A link to a directory reports Directory kind.
        assert!(scanned_names
            .iter()
            .any(|(n, kind, _)| n == "sub-link" && *kind == ResourceKind::Directory));

        // Exact lookup finds a child even when a scan budget of 1 truncates,
        // and rejects path fragments.
        let (_, truncated) = scan(&dir_uri, 1);
        assert!(truncated);
        let found = provider.lookup_child(&dir_uri, "visible.txt").unwrap();
        assert_eq!(found.unwrap().name, "visible.txt");
        assert!(provider
            .lookup_child(&dir_uri, "missing.txt")
            .unwrap()
            .is_none());
        assert!(provider.lookup_child(&dir_uri, "../visible.txt").is_err());
        assert!(provider.lookup_child(&dir_uri, "sub/inner").is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
