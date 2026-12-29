use crate::local_fs::{
    attrs_of, canonicalize_existing, is_sharing_violation, metadata_timestamps, uri_of_canonical,
    uri_to_local_path, LocalFsProvider,
};
use omniview_core::{
    validate_entry_name, AppError, CancelToken, ConflictPolicy, FileOpOutcome, FileOpProgress,
    LiveResourceStat, ResourceKind, ResourceUri, VfsEntry, VfsFileOps, VfsWriter,
};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static NEXT_TEMP_SEQ: AtomicU64 = AtomicU64::new(1);
const COPY_BUF_BYTES: usize = 64 * 1024;
const MAX_AUTO_RENAME_ATTEMPTS: usize = 10_000;

fn map_write_io_err(uri: &ResourceUri, err: io::Error) -> AppError {
    if is_sharing_violation(&err) {
        return AppError::sharing_violation(uri.as_str());
    }
    match err.kind() {
        io::ErrorKind::NotFound => AppError::file_not_found(uri.as_str()),
        io::ErrorKind::PermissionDenied => AppError::permission_denied(uri.as_str()),
        io::ErrorKind::AlreadyExists => AppError::already_exists(uri.as_str()),
        _ => AppError::internal(format!("io error: {}", err.kind())),
    }
}

fn live_stat_from_path(path: &Path) -> io::Result<LiveResourceStat> {
    let meta = fs::metadata(path)?;
    let (modified_unix_nanos, created_unix_nanos) = metadata_timestamps(&meta);
    Ok(LiveResourceStat {
        size_bytes: meta.len(),
        modified_unix_nanos,
        created_unix_nanos,
    })
}

fn stats_match(expected: &LiveResourceStat, actual: &LiveResourceStat) -> bool {
    if expected.size_bytes != actual.size_bytes {
        return false;
    }
    if expected.modified_unix_nanos != actual.modified_unix_nanos {
        return false;
    }
    if let (Some(exp_c), Some(act_c)) = (expected.created_unix_nanos, actual.created_unix_nanos) {
        if exp_c != act_c {
            return false;
        }
    }
    true
}

fn hide_temp_file_on_windows(path: &Path) {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn SetFileAttributesW(lp_file_name: *const u16, dw_file_attributes: u32) -> i32;
        }
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0000_0002;
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        wide.push(0);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            SetFileAttributesW(wide.as_ptr(), FILE_ATTRIBUTE_HIDDEN)
        }));
    }
    #[cfg(not(windows))]
    let _ = path;
}

/// Clears the temp-file `FILE_ATTRIBUTE_HIDDEN` bit before atomic rename on Windows.
/// When `inherit_from` exists (overwrite/copy), preserves its non-reparse attributes;
/// otherwise restores `FILE_ATTRIBUTE_NORMAL` so newly saved/copied files stay visible.
pub(crate) fn restore_attrs_before_rename_on_windows(tmp_path: &Path, inherit_from: Option<&Path>) {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        #[link(name = "kernel32")]
        extern "system" {
            fn GetFileAttributesW(lp_file_name: *const u16) -> u32;
            fn SetFileAttributesW(lp_file_name: *const u16, dw_file_attributes: u32) -> i32;
        }
        const INVALID_FILE_ATTRIBUTES: u32 = u32::MAX;
        const FILE_ATTRIBUTE_NORMAL: u32 = 0x0000_0080;
        const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
        const FILE_ATTRIBUTE_READONLY: u32 = 0x0000_0001;

        let mut target_attrs = FILE_ATTRIBUTE_NORMAL;
        if let Some(src) = inherit_from {
            let mut src_wide: Vec<u16> = src.as_os_str().encode_wide().collect();
            src_wide.push(0);
            let attrs = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
                GetFileAttributesW(src_wide.as_ptr())
            }))
            .unwrap_or(INVALID_FILE_ATTRIBUTES);
            if attrs != INVALID_FILE_ATTRIBUTES {
                let masked = attrs
                    & !(FILE_ATTRIBUTE_DIRECTORY
                        | FILE_ATTRIBUTE_REPARSE_POINT
                        | FILE_ATTRIBUTE_READONLY);
                target_attrs = if masked == 0 {
                    FILE_ATTRIBUTE_NORMAL
                } else {
                    masked
                };
            }
        }
        let mut tmp_wide: Vec<u16> = tmp_path.as_os_str().encode_wide().collect();
        tmp_wide.push(0);
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            SetFileAttributesW(tmp_wide.as_ptr(), target_attrs)
        }));
    }
    #[cfg(not(windows))]
    {
        let _ = (tmp_path, inherit_from);
    }
}

pub(crate) fn create_unique_temp_file(parent: &Path) -> io::Result<(PathBuf, File)> {
    let pid = std::process::id();
    for _ in 0..64 {
        let seq = NEXT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let candidate = parent.join(format!(".omniview-tmp-{pid}-{seq}.tmp"));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                hide_temp_file_on_windows(&candidate);
                return Ok((candidate, file));
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::new(
        io::ErrorKind::AlreadyExists,
        "failed to allocate temp file",
    ))
}

fn build_entry(path: &Path, uri_hint: &ResourceUri) -> Result<VfsEntry, AppError> {
    let meta = fs::symlink_metadata(path).map_err(|e| map_write_io_err(uri_hint, e))?;
    let is_link = meta.file_type().is_symlink();
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let attrs = attrs_of(&meta, path.file_name().unwrap_or_default(), Some(path));
    let kind = if meta.is_dir() {
        ResourceKind::Directory
    } else {
        ResourceKind::File
    };
    let canonical = if is_link {
        path.to_path_buf()
    } else {
        canonicalize_existing(path).unwrap_or_else(|_| path.to_path_buf())
    };
    let uri = uri_of_canonical(&canonical, kind == ResourceKind::Directory)?;
    let parent_uri = canonical
        .parent()
        .and_then(|p| uri_of_canonical(p, true).ok());
    let modified_at = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64);
    Ok(VfsEntry {
        uri,
        parent_uri,
        name,
        kind,
        size_bytes: meta.is_file().then_some(meta.len()),
        modified_at,
        attrs,
        is_link,
    })
}

fn is_cross_device_error(err: &io::Error) -> bool {
    #[cfg(windows)]
    {
        err.raw_os_error() == Some(17) // ERROR_NOT_SAME_DEVICE
    }
    #[cfg(unix)]
    {
        err.raw_os_error() == Some(18) // EXDEV
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = err;
        false
    }
}

fn same_path_platform(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    if cfg!(windows) {
        let ca = canonicalize_existing(a).unwrap_or_else(|_| a.to_path_buf());
        let cb = canonicalize_existing(b).unwrap_or_else(|_| b.to_path_buf());
        return ca
            .to_string_lossy()
            .eq_ignore_ascii_case(&cb.to_string_lossy());
    }
    false
}

fn path_is_same_or_descendant(dir: &Path, candidate: &Path) -> bool {
    let norm_dir = canonicalize_existing(dir).unwrap_or_else(|_| dir.to_path_buf());
    let norm_cand = canonicalize_existing(candidate).unwrap_or_else(|_| candidate.to_path_buf());
    if cfg!(windows) {
        let a = norm_dir.to_string_lossy().to_ascii_lowercase();
        let b = norm_cand.to_string_lossy().to_ascii_lowercase();
        let a = a.trim_end_matches(['\\', '/']);
        let b = b.trim_end_matches(['\\', '/']);
        b == a
            || b.strip_prefix(a)
                .is_some_and(|rest| rest.starts_with(['\\', '/']))
    } else {
        norm_cand == norm_dir || norm_cand.starts_with(&norm_dir)
    }
}

fn split_stem_ext(name: &str) -> (&str, &str) {
    if let Some(dot) = name.rfind('.') {
        if dot > 0 {
            return (&name[..dot], &name[dot..]);
        }
    }
    (name, "")
}

fn pick_auto_rename_dest(
    dest_dir: &Path,
    file_name: &str,
    uri_hint: &ResourceUri,
) -> Result<PathBuf, AppError> {
    let (stem, ext) = split_stem_ext(file_name);
    for idx in 2..=MAX_AUTO_RENAME_ATTEMPTS + 1 {
        let candidate = dest_dir.join(format!("{stem} ({idx}){ext}"));
        if fs::symlink_metadata(&candidate).is_err() {
            return Ok(candidate);
        }
    }
    Err(AppError::already_exists(uri_hint.as_str()))
}

fn resolve_conflict_dest(
    src_is_dir: bool,
    dest_dir: &Path,
    file_name: &str,
    dest_hint: &ResourceUri,
    policy: ConflictPolicy,
) -> Result<Option<PathBuf>, AppError> {
    let dest = dest_dir.join(file_name);
    let existing = match fs::symlink_metadata(&dest) {
        Ok(meta) => Some(meta),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(map_write_io_err(dest_hint, e)),
    };
    let Some(existing_meta) = existing else {
        return Ok(Some(dest));
    };
    match policy {
        ConflictPolicy::Skip => Ok(None),
        ConflictPolicy::AutoRename => {
            pick_auto_rename_dest(dest_dir, file_name, dest_hint).map(Some)
        }
        ConflictPolicy::Overwrite => {
            if src_is_dir != existing_meta.is_dir() {
                return Err(AppError::already_exists(dest_hint.as_str()));
            }
            Ok(Some(dest))
        }
    }
}

fn is_link_or_reparse(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x0000_0400;
        meta.file_type().is_symlink() || (meta.file_attributes() & REPARSE_POINT != 0)
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}

fn delete_path_permanent(
    path: &Path,
    uri_hint: &ResourceUri,
    cancel: &CancelToken,
) -> Result<(), AppError> {
    if cancel.is_cancelled() {
        return Err(AppError::operation_cancelled());
    }
    let meta = fs::symlink_metadata(path).map_err(|e| map_write_io_err(uri_hint, e))?;
    if is_link_or_reparse(&meta) {
        // Never recurse into symlink or junction targets.
        #[cfg(windows)]
        let res = {
            use std::os::windows::fs::MetadataExt;
            const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
            if meta.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0 {
                fs::remove_dir(path)
            } else {
                fs::remove_file(path)
            }
        };
        #[cfg(not(windows))]
        let res = fs::remove_file(path);
        return res.map_err(|e| map_write_io_err(uri_hint, e));
    }
    if meta.is_dir() {
        let entries = fs::read_dir(path).map_err(|e| map_write_io_err(uri_hint, e))?;
        for entry_res in entries {
            if cancel.is_cancelled() {
                return Err(AppError::operation_cancelled());
            }
            let entry = entry_res.map_err(|e| map_write_io_err(uri_hint, e))?;
            delete_path_permanent(&entry.path(), uri_hint, cancel)?;
        }
        fs::remove_dir(path).map_err(|e| map_write_io_err(uri_hint, e))
    } else {
        fs::remove_file(path).map_err(|e| map_write_io_err(uri_hint, e))
    }
}

/// Sets the modified time of a file or folder.
fn set_modified_time(path: &Path, time: SystemTime) -> io::Result<()> {
    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_WRITE_ATTRIBUTES: u32 = 0x0000_0100;
        // Without this flag Windows refuses to open folders.
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        OpenOptions::new()
            .access_mode(FILE_WRITE_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(path)?
    };
    #[cfg(not(windows))]
    let file = File::open(path)?;
    file.set_modified(time)
}

/// The stream in which Windows notes that a file came from the internet.
#[cfg(windows)]
fn zone_mark_path(path: &Path) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(":Zone.Identifier");
    PathBuf::from(name)
}

/// Keeps the warning Windows shows for downloaded files. File systems without streams, such as
/// FAT, cannot hold the mark. The copy goes ahead without it, as it does in Windows Explorer.
fn copy_zone_mark(src: &Path, dest: &Path) {
    #[cfg(windows)]
    {
        const MAX_ZONE_MARK_BYTES: u64 = 64 * 1024;
        let mut mark = Vec::new();
        let read = File::open(zone_mark_path(src))
            .and_then(|file| file.take(MAX_ZONE_MARK_BYTES).read_to_end(&mut mark));
        if read.is_ok() {
            let _ = fs::write(zone_mark_path(dest), mark);
        }
    }
    #[cfg(not(windows))]
    let _ = (src, dest);
}

struct CopyContext<'a> {
    uri_hint: &'a ResourceUri,
    policy: ConflictPolicy,
    cancel: &'a CancelToken,
    bytes_copied: u64,
    items_done: u64,
    total_bytes: Option<u64>,
    /// Multi-file recursive copies skip per-file `sync_all` to keep NTFS throughput high;
    /// single-file atomic saves and cross-volume moves keep durability enabled.
    sync_each_file: bool,
    skipped_links: usize,
    // Roll back only entries published by this operation, never a directory
    // walk that could pick up a competing writer's new files.
    created: Vec<(PathBuf, Option<LiveResourceStat>)>,
    cleanup_bytes: usize,
    on_progress: &'a dyn Fn(FileOpProgress),
}

impl CopyContext<'_> {
    fn remember_created(&mut self, path: &Path, stat: Option<LiveResourceStat>) {
        // Cleanup is best effort. Leave complete copies rather than consuming
        // unbounded memory or recursively deleting a shared destination.
        let cost =
            path.as_os_str().len() + std::mem::size_of::<(PathBuf, Option<LiveResourceStat>)>();
        if self.cleanup_bytes + cost <= 8 * 1024 * 1024 {
            self.cleanup_bytes += cost;
            self.created.push((path.to_path_buf(), stat));
        }
    }

    fn cleanup_created(&self) {
        for (path, stat) in self.created.iter().rev() {
            if let Some(saved) = stat {
                if live_stat_from_path(path).is_ok_and(|now| stats_match(saved, &now)) {
                    let _ = fs::remove_file(path);
                }
            } else {
                let _ = fs::remove_dir(path);
            }
        }
    }
}

fn copy_file_cancellable(
    src: &Path,
    dest: &Path,
    existed: bool,
    ctx: &mut CopyContext<'_>,
) -> Result<u64, AppError> {
    let mut reader = File::open(src).map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
    let src_meta = reader.metadata().ok();
    let expected_len = src_meta.as_ref().map(fs::Metadata::len);
    let parent = dest
        .parent()
        .ok_or_else(|| AppError::invalid_uri(ctx.uri_hint.as_str()))?;
    let (tmp_path, mut writer) =
        create_unique_temp_file(parent).map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
    let mut buf = vec![0u8; COPY_BUF_BYTES];
    let mut copied_this_file = 0u64;
    let copy_res = (|| -> Result<(), AppError> {
        loop {
            if ctx.cancel.is_cancelled() {
                return Err(AppError::operation_cancelled());
            }
            let n = reader
                .read(&mut buf)
                .map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
            if n == 0 {
                break;
            }
            writer
                .write_all(&buf[..n])
                .map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
            copied_this_file += n as u64;
            ctx.bytes_copied += n as u64;
            (ctx.on_progress)(FileOpProgress {
                bytes_copied: ctx.bytes_copied,
                total_bytes: ctx.total_bytes,
                items_done: ctx.items_done,
                total_items: None,
            });
        }
        copy_zone_mark(src, &tmp_path);
        // Last, because every write moves the time. Not all file systems can store it.
        if let Some(time) = src_meta.as_ref().and_then(|m| m.modified().ok()) {
            let _ = writer.set_modified(time);
        }
        if ctx.sync_each_file {
            writer
                .sync_all()
                .map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
        }
        drop(writer);
        if let Some(expected) = expected_len {
            if copied_this_file != expected {
                return Err(AppError::internal("copy_size_mismatch"));
            }
        }
        restore_attrs_before_rename_on_windows(&tmp_path, Some(src));
        let staged = (!existed)
            .then(|| live_stat_from_path(&tmp_path).ok())
            .flatten();
        // A competing writer can claim a free name after conflict resolution.
        if matches!(ctx.policy, ConflictPolicy::Overwrite) {
            fs::rename(&tmp_path, dest)
        } else {
            publish_new(&tmp_path, dest)
        }
        .map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
        if let Some(stat) = staged {
            ctx.remember_created(dest, Some(stat));
        }
        ctx.items_done += 1;
        (ctx.on_progress)(FileOpProgress {
            bytes_copied: ctx.bytes_copied,
            total_bytes: ctx.total_bytes,
            items_done: ctx.items_done,
            total_items: None,
        });
        Ok(())
    })();
    if let Err(err) = copy_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }
    Ok(copied_this_file)
}

fn copy_entry_recursive(
    src: &Path,
    dest: &Path,
    ctx: &mut CopyContext<'_>,
) -> Result<(), AppError> {
    if ctx.cancel.is_cancelled() {
        return Err(AppError::operation_cancelled());
    }
    let meta = fs::symlink_metadata(src).map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
    if is_link_or_reparse(&meta) {
        // Never recurse into symlinks or junctions during recursive copy.
        ctx.skipped_links = ctx.skipped_links.saturating_add(1);
        return Ok(());
    }
    if meta.is_dir() {
        // Only explicit overwrite may merge. A move must not skip an uncopied
        // child and then remove the original directory.
        let created = match fs::create_dir(dest) {
            Ok(()) => {
                ctx.remember_created(dest, None);
                true
            }
            Err(err)
                if err.kind() == io::ErrorKind::AlreadyExists
                    && matches!(ctx.policy, ConflictPolicy::Overwrite)
                    && fs::symlink_metadata(dest)
                        .is_ok_and(|m| m.is_dir() && !is_link_or_reparse(&m)) =>
            {
                false
            }
            Err(err) => return Err(map_write_io_err(ctx.uri_hint, err)),
        };
        let entries = fs::read_dir(src).map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
        for entry_res in entries {
            if ctx.cancel.is_cancelled() {
                return Err(AppError::operation_cancelled());
            }
            let entry = entry_res.map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
            let child_src = entry.path();
            let child_name = entry.file_name();
            let child_dest = dest.join(&child_name);
            let child_meta =
                fs::symlink_metadata(&child_src).map_err(|e| map_write_io_err(ctx.uri_hint, e))?;
            if let Ok(dest_meta) = fs::symlink_metadata(&child_dest) {
                if child_meta.is_dir() != dest_meta.is_dir() {
                    return Err(AppError::already_exists(ctx.uri_hint.as_str()));
                }
                if child_meta.is_file() {
                    match ctx.policy {
                        ConflictPolicy::Skip => {
                            return Err(AppError::already_exists(ctx.uri_hint.as_str()));
                        }
                        ConflictPolicy::AutoRename => {
                            let Some(name_str) = child_name.to_str() else {
                                return Err(AppError::invalid_uri(ctx.uri_hint.as_str()));
                            };
                            let alt = pick_auto_rename_dest(dest, name_str, ctx.uri_hint)?;
                            copy_entry_recursive(&child_src, &alt, ctx)?;
                            continue;
                        }
                        ConflictPolicy::Overwrite => {}
                    }
                }
            }
            copy_entry_recursive(&child_src, &child_dest, ctx)?;
        }
        // After the contents, which move it. A folder that was merged into keeps its own.
        if let (true, Ok(time)) = (created, meta.modified()) {
            let _ = set_modified_time(dest, time);
        }
        Ok(())
    } else {
        let existed = fs::symlink_metadata(dest).is_ok();
        copy_file_cancellable(src, dest, existed, ctx)?;
        Ok(())
    }
}

/// Shared cross-volume move fallback (copy + verify -> delete source).
/// Exposed `pub(crate)` for deterministic cancellation/partial-cleanup tests.
pub(crate) fn move_entry_via_copy_fallback(
    src_path: &Path,
    dest_path: &Path,
    src_uri: &ResourceUri,
    policy: ConflictPolicy,
    cancel: &CancelToken,
    on_progress: &dyn Fn(FileOpProgress),
) -> Result<VfsEntry, AppError> {
    let meta = fs::symlink_metadata(src_path).map_err(|e| map_write_io_err(src_uri, e))?;
    if is_link_or_reparse(&meta) {
        return Err(AppError::cross_volume_link_unsupported(src_uri.as_str()));
    }
    let mut ctx = CopyContext {
        uri_hint: src_uri,
        policy,
        cancel,
        bytes_copied: 0,
        items_done: 0,
        total_bytes: meta.is_file().then_some(meta.len()),
        sync_each_file: true,
        skipped_links: 0,
        created: Vec::new(),
        cleanup_bytes: 0,
        on_progress,
    };
    let copy_res = copy_entry_recursive(src_path, dest_path, &mut ctx);
    if let Err(err) = copy_res {
        ctx.cleanup_created();
        return Err(err);
    }
    if ctx.skipped_links > 0 {
        ctx.cleanup_created();
        return Err(AppError::cross_volume_contains_links(
            src_uri.as_str(),
            ctx.skipped_links,
        ));
    }
    delete_path_permanent(src_path, src_uri, cancel)?;
    build_entry(dest_path, src_uri)
}

// Publish within the same directory. Never fall back to a replacing rename.
#[cfg(windows)]
fn publish_new(temp: &Path, target: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, new_name: *const u16, flags: u32) -> i32;
    }
    let wide = |path: &Path| -> io::Result<Vec<u16>> {
        let mut name: Vec<_> = path.as_os_str().encode_wide().collect();
        if name.contains(&0) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        name.push(0);
        Ok(name)
    };
    let from = wide(temp)?;
    let to = wide(target)?;
    // SAFETY: both owned strings are NUL terminated and live for the call.
    // Zero flags prohibit replacement as well as copy-and-delete across volumes.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(not(windows))]
fn publish_new(temp: &Path, target: &Path) -> io::Result<()> {
    fs::hard_link(temp, target)?;
    // The target is committed. Failure to unlink the staging name cannot undo it.
    let _ = fs::remove_file(temp);
    Ok(())
}

fn stage_and_publish(
    uri: &ResourceUri,
    parent: &Path,
    bytes: &[u8],
    publish: impl FnOnce(&Path) -> Result<(), AppError>,
) -> Result<(), AppError> {
    let (temp, mut file) = create_unique_temp_file(parent).map_err(|e| map_write_io_err(uri, e))?;
    let staged = file.write_all(bytes).and_then(|()| file.sync_all());
    drop(file);
    let result = staged
        .map_err(|e| map_write_io_err(uri, e))
        .and_then(|()| publish(&temp));
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

/// Streams a new file to `target`, or to the next free `name (n)` when that name is taken.
/// Existing files are never replaced. `fill` returns `false` when cancelled. A cancelled or
/// failed write leaves nothing behind. Returns the path that was created.
pub fn create_file_streamed(
    target: &Path,
    uri_hint: &ResourceUri,
    fill: impl FnOnce(&mut File) -> Result<bool, AppError>,
) -> Result<Option<PathBuf>, AppError> {
    let (Some(parent), Some(name)) = (target.parent(), target.file_name().and_then(|n| n.to_str()))
    else {
        return Err(AppError::invalid_uri(uri_hint.as_str()));
    };
    let (temp, mut file) =
        create_unique_temp_file(parent).map_err(|e| map_write_io_err(uri_hint, e))?;
    let filled = fill(&mut file);
    drop(file);
    let result = filled.and_then(|complete| {
        if !complete {
            return Ok(None);
        }
        restore_attrs_before_rename_on_windows(&temp, None);
        let mut dest = target.to_path_buf();
        for _ in 0..MAX_AUTO_RENAME_ATTEMPTS {
            match publish_new(&temp, &dest) {
                Ok(()) => return Ok(Some(dest)),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                    dest = pick_auto_rename_dest(parent, name, uri_hint)?;
                }
                Err(e) => return Err(map_write_io_err(uri_hint, e)),
            }
        }
        Err(AppError::already_exists(uri_hint.as_str()))
    });
    if !matches!(result, Ok(Some(_))) {
        let _ = fs::remove_file(&temp);
    }
    result
}

impl VfsWriter for LocalFsProvider {
    fn create_atomic(&self, uri: &ResourceUri, bytes: &[u8]) -> Result<LiveResourceStat, AppError> {
        let target = uri_to_local_path(uri)?;
        let parent = target
            .parent()
            .ok_or_else(|| AppError::invalid_uri(uri.as_str()))?;
        stage_and_publish(uri, parent, bytes, |temp| {
            restore_attrs_before_rename_on_windows(temp, None);
            publish_new(temp, &target).map_err(|err| {
                if err.kind() == io::ErrorKind::AlreadyExists {
                    AppError::write_conflict(uri.as_str())
                } else {
                    map_write_io_err(uri, err)
                }
            })
        })?;
        live_stat_from_path(&target).map_err(|e| map_write_io_err(uri, e))
    }

    fn write_atomic(
        &self,
        uri: &ResourceUri,
        expected_stat: Option<LiveResourceStat>,
        bytes: &[u8],
    ) -> Result<LiveResourceStat, AppError> {
        let target_path = uri_to_local_path(uri)?;
        let parent = target_path
            .parent()
            .ok_or_else(|| AppError::invalid_uri(uri.as_str()))?;
        if !parent.is_dir() {
            return Err(AppError::file_not_found(uri.as_str()));
        }

        if let Some(expected) = expected_stat {
            let current = live_stat_from_path(&target_path).map_err(|e| {
                if e.kind() == io::ErrorKind::NotFound {
                    AppError::write_conflict(uri.as_str())
                } else {
                    map_write_io_err(uri, e)
                }
            })?;
            if !stats_match(&expected, &current) {
                return Err(AppError::write_conflict(uri.as_str()));
            }
        }

        stage_and_publish(uri, parent, bytes, |tmp_path| {
            if let Some(expected) = expected_stat {
                let current = live_stat_from_path(&target_path).map_err(|e| {
                    if e.kind() == io::ErrorKind::NotFound {
                        AppError::write_conflict(uri.as_str())
                    } else {
                        map_write_io_err(uri, e)
                    }
                })?;
                if !stats_match(&expected, &current) {
                    return Err(AppError::write_conflict(uri.as_str()));
                }
            }
            let inherit_from = target_path.exists().then_some(target_path.as_path());
            restore_attrs_before_rename_on_windows(tmp_path, inherit_from);
            fs::rename(tmp_path, &target_path).map_err(|e| map_write_io_err(uri, e))
        })?;
        live_stat_from_path(&target_path).map_err(|e| map_write_io_err(uri, e))
    }
}

impl VfsFileOps for LocalFsProvider {
    fn create_file(
        &self,
        parent_uri: &ResourceUri,
        name: &str,
        initial_bytes: &[u8],
    ) -> Result<VfsEntry, AppError> {
        validate_entry_name(name)?;
        let parent_path = uri_to_local_path(parent_uri)?;
        if !parent_path.is_dir() {
            return Err(AppError::file_not_found(parent_uri.as_str()));
        }
        let target = parent_path.join(name);
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
            .map_err(|e| map_write_io_err(parent_uri, e))?;
        let res = (|| -> io::Result<()> {
            file.write_all(initial_bytes)?;
            file.sync_all()
        })();
        if let Err(err) = res {
            drop(file);
            let _ = fs::remove_file(&target);
            return Err(map_write_io_err(parent_uri, err));
        }
        drop(file);
        build_entry(&target, parent_uri)
    }

    fn create_dir(&self, parent_uri: &ResourceUri, name: &str) -> Result<VfsEntry, AppError> {
        validate_entry_name(name)?;
        let parent_path = uri_to_local_path(parent_uri)?;
        if !parent_path.is_dir() {
            return Err(AppError::file_not_found(parent_uri.as_str()));
        }
        let target = parent_path.join(name);
        fs::create_dir(&target).map_err(|e| map_write_io_err(parent_uri, e))?;
        build_entry(&target, parent_uri)
    }

    fn rename(&self, uri: &ResourceUri, new_name: &str) -> Result<VfsEntry, AppError> {
        validate_entry_name(new_name)?;
        let src_path = uri_to_local_path(uri)?;
        if fs::symlink_metadata(&src_path).is_err() {
            return Err(AppError::file_not_found(uri.as_str()));
        }
        let parent = src_path
            .parent()
            .ok_or_else(|| AppError::invalid_uri(uri.as_str()))?;
        let dest = parent.join(new_name);
        let is_case_only_rename = cfg!(windows)
            && src_path != dest
            && src_path
                .to_string_lossy()
                .eq_ignore_ascii_case(&dest.to_string_lossy());
        if !is_case_only_rename && fs::symlink_metadata(&dest).is_ok() {
            return Err(AppError::already_exists(new_name));
        }
        #[cfg(windows)]
        let renamed = if is_case_only_rename {
            fs::rename(&src_path, &dest)
        } else {
            publish_new(&src_path, &dest)
        };
        #[cfg(not(windows))]
        let renamed = fs::rename(&src_path, &dest);
        renamed.map_err(|e| map_write_io_err(uri, e))?;
        build_entry(&dest, uri)
    }

    fn move_entry(
        &self,
        src_uri: &ResourceUri,
        dest_dir_uri: &ResourceUri,
        policy: ConflictPolicy,
        cancel: &CancelToken,
        on_progress: &dyn Fn(FileOpProgress),
    ) -> Result<FileOpOutcome, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::operation_cancelled());
        }
        let src_path = uri_to_local_path(src_uri)?;
        let dest_dir = uri_to_local_path(dest_dir_uri)?;
        let src_meta = fs::symlink_metadata(&src_path).map_err(|e| map_write_io_err(src_uri, e))?;
        if !dest_dir.is_dir() {
            return Err(AppError::invalid_uri(dest_dir_uri.as_str()));
        }
        let is_real_dir = src_meta.is_dir() && !is_link_or_reparse(&src_meta);
        if is_real_dir && path_is_same_or_descendant(&src_path, &dest_dir) {
            return Err(AppError::cycle_detected(src_uri.as_str()));
        }
        let file_name = src_path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| AppError::invalid_uri(src_uri.as_str()))?;
        let Some(dest_path) = resolve_conflict_dest(
            src_meta.is_dir(),
            &dest_dir,
            file_name,
            dest_dir_uri,
            policy,
        )?
        else {
            return Ok(FileOpOutcome::Skipped);
        };
        if same_path_platform(&dest_path, &src_path) {
            return build_entry(&src_path, src_uri).map(FileOpOutcome::Completed);
        }
        #[cfg(windows)]
        let moved = if matches!(policy, ConflictPolicy::Overwrite) {
            fs::rename(&src_path, &dest_path)
        } else {
            publish_new(&src_path, &dest_path)
        };
        #[cfg(not(windows))]
        let moved = fs::rename(&src_path, &dest_path);
        match moved {
            Ok(()) => build_entry(&dest_path, dest_dir_uri).map(FileOpOutcome::Completed),
            Err(err) if is_cross_device_error(&err) => move_entry_via_copy_fallback(
                &src_path,
                &dest_path,
                src_uri,
                policy,
                cancel,
                on_progress,
            )
            .map(FileOpOutcome::Completed),
            Err(err) => Err(map_write_io_err(src_uri, err)),
        }
    }

    fn copy_entry(
        &self,
        src_uri: &ResourceUri,
        dest_dir_uri: &ResourceUri,
        policy: ConflictPolicy,
        cancel: &CancelToken,
        on_progress: &dyn Fn(FileOpProgress),
    ) -> Result<FileOpOutcome, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::operation_cancelled());
        }
        let src_path = uri_to_local_path(src_uri)?;
        let dest_dir = uri_to_local_path(dest_dir_uri)?;
        let mut src_meta =
            fs::symlink_metadata(&src_path).map_err(|e| map_write_io_err(src_uri, e))?;
        if !dest_dir.is_dir() {
            return Err(AppError::invalid_uri(dest_dir_uri.as_str()));
        }
        // A link that was picked itself is copied as what it leads to, under its own name.
        // Links found further down are still skipped.
        let read_path = if src_meta.file_type().is_symlink() {
            let target =
                canonicalize_existing(&src_path).map_err(|e| map_write_io_err(src_uri, e))?;
            src_meta = fs::symlink_metadata(&target).map_err(|e| map_write_io_err(src_uri, e))?;
            target
        } else {
            src_path.clone()
        };
        let is_real_dir = src_meta.is_dir() && !is_link_or_reparse(&src_meta);
        if is_real_dir && path_is_same_or_descendant(&read_path, &dest_dir) {
            return Err(AppError::cycle_detected(src_uri.as_str()));
        }
        let file_name = src_path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or_else(|| AppError::invalid_uri(src_uri.as_str()))?;
        let Some(dest_path) = resolve_conflict_dest(
            src_meta.is_dir(),
            &dest_dir,
            file_name,
            dest_dir_uri,
            policy,
        )?
        else {
            return Ok(FileOpOutcome::Skipped);
        };
        if same_path_platform(&dest_path, &src_path) {
            return build_entry(&src_path, src_uri).map(FileOpOutcome::Completed);
        }
        let mut ctx = CopyContext {
            uri_hint: src_uri,
            policy,
            cancel,
            bytes_copied: 0,
            items_done: 0,
            total_bytes: src_meta.is_file().then_some(src_meta.len()),
            sync_each_file: !src_meta.is_dir(),
            skipped_links: 0,
            created: Vec::new(),
            cleanup_bytes: 0,
            on_progress,
        };
        let res = copy_entry_recursive(&read_path, &dest_path, &mut ctx);
        if let Err(err) = res {
            ctx.cleanup_created();
            return Err(err);
        }
        build_entry(&dest_path, dest_dir_uri).map(FileOpOutcome::Completed)
    }

    fn delete_permanent(&self, uri: &ResourceUri, cancel: &CancelToken) -> Result<(), AppError> {
        let path = uri_to_local_path(uri)?;
        delete_path_permanent(&path, uri, cancel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::uri_from_local_path;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "omniview_vfs_write_{label}_{}_{}",
            std::process::id(),
            NEXT_TEMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn validate_entry_name_rejects_reserved_and_illegal_names() {
        for bad in [
            "", ".", "..", "a/b", "a\\b", "a:b", "a*b", "a?b", "a\"b", "a<b", "a>b", "a|b",
            "lead ", "dot.", "CON", "con.txt", "NUL", "lpt1.log", "COM9", "hi\0x",
        ] {
            assert!(
                validate_entry_name(bad).is_err(),
                "expected reject: {bad:?}"
            );
        }
        for good in [
            "notes.md",
            "file (2).txt",
            "报告_2026.json",
            ".gitignore",
            "config.yaml",
        ] {
            assert!(
                validate_entry_name(good).is_ok(),
                "expected accept: {good:?}"
            );
        }
    }

    #[test]
    fn competing_atomic_creates_publish_one_whole_file_without_temp_leaks() {
        let dir = temp_dir("exclusive");
        let file = dir.join("并发 文件.txt");
        let uri = uri_from_local_path(&file).unwrap();
        let gate = std::sync::Barrier::new(8);
        let results = std::thread::scope(|scope| {
            let workers: Vec<_> = (0..8u8)
                .map(|id| {
                    let gate = &gate;
                    let uri = &uri;
                    scope.spawn(move || {
                        let bytes = vec![id; 65537];
                        gate.wait();
                        (id, LocalFsProvider::new().create_atomic(uri, &bytes))
                    })
                })
                .collect();
            workers
                .into_iter()
                .map(|w| w.join().unwrap())
                .collect::<Vec<_>>()
        });
        let mut winner = None;
        for (id, result) in results {
            match result {
                Ok(stat) => {
                    assert!(winner.replace(id).is_none());
                    assert_eq!(stat.size_bytes, 65537);
                }
                Err(err) => assert_eq!(err.params["reason"], "write_conflict"),
            }
        }
        assert_eq!(fs::read(&file).unwrap(), vec![winner.unwrap(); 65537]);
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_file(file).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn write_atomic_replaces_content_and_enforces_occ_stat() {
        let dir = temp_dir("atomic");
        let file = dir.join("note.txt");
        fs::write(&file, b"v1").unwrap();
        let uri = uri_from_local_path(&file).unwrap();
        let provider = LocalFsProvider::new();

        let initial_stat = live_stat_from_path(&file).unwrap();
        let updated_stat = provider
            .write_atomic(&uri, Some(initial_stat), b"v2-updated")
            .unwrap();
        assert_eq!(fs::read(&file).unwrap(), b"v2-updated");
        assert_eq!(updated_stat.size_bytes, 10);

        // Stale stat must be rejected with write_conflict and leave no temp file.
        let err = provider
            .write_atomic(&uri, Some(initial_stat), b"v3-stale")
            .unwrap_err();
        assert_eq!(err.params["reason"], "write_conflict");
        assert_eq!(fs::read(&file).unwrap(), b"v2-updated");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".omniview-tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "temp file leaked: {leftovers:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_file_and_rename_enforce_exclusive_guards() {
        let dir = temp_dir("create_rename");
        let dir_uri = uri_from_local_path(&dir).unwrap();
        let provider = LocalFsProvider::new();

        let created = provider.create_file(&dir_uri, "a.md", b"hello").unwrap();
        assert_eq!(created.name, "a.md");
        let dup_err = provider
            .create_file(&dir_uri, "a.md", b"overwrite")
            .unwrap_err();
        assert_eq!(dup_err.params["reason"], "already_exists");
        assert_eq!(fs::read(dir.join("a.md")).unwrap(), b"hello");

        let _b = provider.create_file(&dir_uri, "b.md", b"other").unwrap();
        let rename_err = provider.rename(&created.uri, "b.md").unwrap_err();
        assert_eq!(rename_err.params["reason"], "already_exists");

        let renamed = provider.rename(&created.uri, "c.md").unwrap();
        assert_eq!(renamed.name, "c.md");
        assert!(dir.join("c.md").exists());
        assert!(!dir.join("a.md").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn move_entry_rejects_moving_directory_into_descendant() {
        let dir = temp_dir("cycle");
        let parent = dir.join("parent");
        let child = parent.join("child");
        fs::create_dir_all(&child).unwrap();
        let parent_uri = uri_from_local_path(&parent).unwrap();
        let child_uri = uri_from_local_path(&child).unwrap();
        let provider = LocalFsProvider::new();

        let err = provider
            .move_entry(
                &parent_uri,
                &child_uri,
                ConflictPolicy::AutoRename,
                &CancelToken::new(),
                &|_| {},
            )
            .unwrap_err();
        assert_eq!(err.params["reason"], "cycle_detected");
        assert!(parent.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_move_keeps_the_competing_file_inside_a_new_destination_directory() {
        let root = temp_dir("late_nested");
        let src = root.join("src");
        let dest = root.join("dest");
        fs::create_dir(&src).unwrap();
        fs::write(src.join("data"), b"source").unwrap();
        let uri = uri_from_local_path(&src).unwrap();
        let result = move_entry_via_copy_fallback(
            &src,
            &dest,
            &uri,
            ConflictPolicy::Skip,
            &CancelToken::new(),
            &|_| fs::write(dest.join("data"), b"existing").unwrap(),
        );
        assert!(result.is_err());
        assert_eq!(fs::read(src.join("data")).unwrap(), b"source");
        assert_eq!(fs::read(dest.join("data")).unwrap(), b"existing");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn fallback_does_not_merge_a_late_directory_or_discard_its_skipped_children() {
        let root = temp_dir("late_directory");
        let src = root.join("src");
        let dest = root.join("dest");
        fs::create_dir(&src).unwrap();
        fs::create_dir(&dest).unwrap();
        fs::write(src.join("data"), b"source").unwrap();
        fs::write(dest.join("data"), b"existing").unwrap();
        let uri = uri_from_local_path(&src).unwrap();
        let attempt = |policy| {
            move_entry_via_copy_fallback(&src, &dest, &uri, policy, &CancelToken::new(), &|_| {})
        };
        assert!(attempt(ConflictPolicy::Skip).is_err());
        assert_eq!(fs::read(src.join("data")).unwrap(), b"source");
        assert_eq!(fs::read(dest.join("data")).unwrap(), b"existing");
        attempt(ConflictPolicy::Overwrite).unwrap();
        assert_eq!(fs::read(dest.join("data")).unwrap(), b"source");
        assert!(!src.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn late_destination_never_replaces_a_competing_file_or_deletes_the_source() {
        let root = temp_dir("late_destination");
        let src = root.join("source.txt");
        let dest = root.join("dest.txt");
        fs::write(&src, b"original").unwrap();
        let uri = uri_from_local_path(&src).unwrap();
        for policy in [ConflictPolicy::Skip, ConflictPolicy::AutoRename] {
            let result = move_entry_via_copy_fallback(
                &src,
                &dest,
                &uri,
                policy,
                &CancelToken::new(),
                &|progress| {
                    if progress.items_done == 0 {
                        fs::write(&dest, b"concurrent").unwrap();
                    }
                },
            );
            assert!(result.is_err());
            assert_eq!(fs::read(&src).unwrap(), b"original");
            assert_eq!(fs::read(&dest).unwrap(), b"concurrent");
            assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
            fs::remove_file(&dest).unwrap();
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn copy_fallback_cancel_preserves_source_and_cleans_partial_dest() {
        let dir = temp_dir("fallback_cancel");
        let src = dir.join("big.bin");
        let dest = dir.join("dest.bin");
        fs::write(&src, vec![0x42u8; 256 * 1024]).unwrap();
        let src_uri = uri_from_local_path(&src).unwrap();
        let cancel = CancelToken::new();

        let err = move_entry_via_copy_fallback(
            &src,
            &dest,
            &src_uri,
            ConflictPolicy::Overwrite,
            &cancel,
            &|progress| {
                if progress.bytes_copied > 0 {
                    cancel.cancel();
                }
            },
        )
        .unwrap_err();
        assert_eq!(err.params["reason"], "cancelled");
        assert!(
            src.exists(),
            "source must survive cancelled cross-volume move"
        );
        assert!(!dest.exists(), "partial destination must not remain");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains(".omniview-tmp-"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    fn set_modified(path: &Path, seconds: u64) -> std::time::SystemTime {
        let time = UNIX_EPOCH + std::time::Duration::from_secs(seconds);
        set_modified_time(path, time).unwrap();
        assert_eq!(modified(path), time);
        time
    }

    fn modified(path: &Path) -> std::time::SystemTime {
        fs::metadata(path).unwrap().modified().unwrap()
    }

    #[test]
    fn copies_and_cross_volume_moves_keep_modified_times_of_files_and_folders() {
        let dir = temp_dir("mtime");
        let src = dir.join("src");
        let nested = src.join("nested");
        fs::create_dir_all(&nested).unwrap();
        fs::write(nested.join("a.txt"), b"a").unwrap();
        fs::write(src.join("b.txt"), b"b").unwrap();
        // Children first: writing them moves the time of their folder.
        let file_time = set_modified(&nested.join("a.txt"), 1_500_000_000);
        let nested_time = set_modified(&nested, 1_510_000_000);
        let root_time = set_modified(&src, 1_520_000_000);
        let src_uri = uri_from_local_path(&src).unwrap();
        let check = |root: &Path| {
            assert_eq!(fs::read(root.join("nested/a.txt")).unwrap(), b"a");
            assert_eq!(modified(&root.join("nested/a.txt")), file_time);
            assert_eq!(modified(&root.join("nested")), nested_time);
            assert_eq!(modified(root), root_time);
        };

        let copies = dir.join("copies");
        fs::create_dir(&copies).unwrap();
        LocalFsProvider::new()
            .copy_entry(
                &src_uri,
                &uri_from_local_path(&copies).unwrap(),
                ConflictPolicy::Skip,
                &CancelToken::new(),
                &|_| {},
            )
            .unwrap();
        check(&copies.join("src"));

        let moved = dir.join("moved");
        move_entry_via_copy_fallback(
            &src,
            &moved,
            &src_uri,
            ConflictPolicy::Skip,
            &CancelToken::new(),
            &|_| {},
        )
        .unwrap();
        assert!(!src.exists());
        check(&moved);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn copies_keep_the_downloaded_mark_without_moving_the_modified_time() {
        let dir = temp_dir("zone");
        let src = dir.join("setup.exe");
        let dest = dir.join("moved.exe");
        let mark = b"[ZoneTransfer]\r\nZoneId=3\r\n";
        fs::write(&src, b"exe").unwrap();
        fs::write(zone_mark_path(&src), mark).unwrap();
        let time = set_modified(&src, 1_500_000_000);
        move_entry_via_copy_fallback(
            &src,
            &dest,
            &uri_from_local_path(&src).unwrap(),
            ConflictPolicy::Skip,
            &CancelToken::new(),
            &|_| {},
        )
        .unwrap();
        assert_eq!(fs::read(&dest).unwrap(), b"exe");
        assert_eq!(fs::read(zone_mark_path(&dest)).unwrap(), mark);
        assert_eq!(modified(&dest), time);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn write_atomic_and_copy_clear_temp_hidden_attribute_on_windows() {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_HIDDEN: u32 = 0x0000_0002;
        let dir = temp_dir("hidden_attr");
        let file = dir.join("note.txt");
        let file_uri = uri_from_local_path(&file).unwrap();
        let copy_dest = dir.join("copied");
        fs::create_dir_all(&copy_dest).unwrap();
        let copy_dest_uri = uri_from_local_path(&copy_dest).unwrap();
        let provider = LocalFsProvider::new();

        // New file via atomic write must stay visible (not hidden).
        provider.write_atomic(&file_uri, None, b"v1").unwrap();
        assert_eq!(
            fs::metadata(&file).unwrap().file_attributes() & FILE_ATTRIBUTE_HIDDEN,
            0,
            "newly atomically saved file must not inherit temp hidden bit"
        );

        // Overwrite existing visible file must stay visible.
        provider.write_atomic(&file_uri, None, b"v2").unwrap();
        assert_eq!(
            fs::metadata(&file).unwrap().file_attributes() & FILE_ATTRIBUTE_HIDDEN,
            0,
            "overwritten visible file must not become hidden"
        );

        // Copy must stay visible.
        let copied = provider
            .copy_entry(
                &file_uri,
                &copy_dest_uri,
                ConflictPolicy::Overwrite,
                &CancelToken::new(),
                &|_| {},
            )
            .unwrap();
        match copied {
            FileOpOutcome::Completed(entry) => assert_eq!(entry.name, "note.txt"),
            other => panic!("expected Completed outcome, got {other:?}"),
        }
        assert_eq!(
            fs::metadata(copy_dest.join("note.txt"))
                .unwrap()
                .file_attributes()
                & FILE_ATTRIBUTE_HIDDEN,
            0,
            "copied file must not inherit temp hidden bit"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn move_fallback_preserves_junction_instead_of_deleting_it() {
        let dir = temp_dir("fallback_junction");
        let src_root = dir.join("src");
        let target = dir.join("target");
        let link = src_root.join("link");
        let dest_root = dir.join("dest");
        fs::create_dir_all(&src_root).unwrap();
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("keep.txt"), b"ok").unwrap();
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .status()
            .expect("create junction");
        assert!(status.success(), "mklink /J failed");

        let src_uri = uri_from_local_path(&src_root).unwrap();
        let err = move_entry_via_copy_fallback(
            &src_root,
            &dest_root,
            &src_uri,
            ConflictPolicy::Overwrite,
            &CancelToken::new(),
            &|_| {},
        )
        .unwrap_err();
        assert_eq!(err.params["reason"], "cross_volume_contains_links");
        assert!(link.exists(), "junction in source must remain untouched");
        assert_eq!(fs::read(target.join("keep.txt")).unwrap(), b"ok");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn streamed_create_never_replaces_and_leaves_nothing_when_cancelled_or_failed() {
        let dir = temp_dir("streamed");
        let target = dir.join("a.txt");
        fs::write(&target, b"mine").unwrap();
        let hint = uri_from_local_path(&target).unwrap();

        let created = create_file_streamed(&target, &hint, |f| {
            f.write_all(b"theirs").unwrap();
            Ok(true)
        })
        .unwrap()
        .unwrap();
        assert_eq!(created, dir.join("a (2).txt"));
        assert_eq!(fs::read(&created).unwrap(), b"theirs");

        let cancelled = create_file_streamed(&target, &hint, |f| {
            f.write_all(b"half").unwrap();
            Ok(false)
        });
        assert!(cancelled.unwrap().is_none());
        assert!(create_file_streamed(&target, &hint, |_| Err(AppError::internal("read"))).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"mine");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn entry_uri_of_a_junction_moves_and_deletes_only_the_link() {
        let dir = temp_dir("entry_uri");
        let (target, link, dest) = (dir.join("target"), dir.join("link"), dir.join("dest"));
        fs::create_dir_all(&target).unwrap();
        fs::create_dir_all(&dest).unwrap();
        fs::write(target.join("precious.txt"), b"keep-me").unwrap();
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .status()
            .expect("create junction");
        assert!(status.success(), "mklink /J failed");

        let provider = LocalFsProvider::new();
        let link_uri = crate::entry_uri_from_local_path(&link).unwrap();
        assert_ne!(link_uri, uri_from_local_path(&link).unwrap());
        assert_eq!(
            crate::entry_uri_from_local_path(&target).unwrap(),
            uri_from_local_path(&target).unwrap()
        );

        let FileOpOutcome::Completed(copy) = provider
            .copy_entry(
                &link_uri,
                &uri_from_local_path(&dest).unwrap(),
                ConflictPolicy::Skip,
                &CancelToken::new(),
                &|_| {},
            )
            .unwrap()
        else {
            panic!("expected a completed copy");
        };
        assert_eq!(copy.name, "link");
        let copied = dest.join("link");
        assert!(!fs::symlink_metadata(&copied)
            .unwrap()
            .file_type()
            .is_symlink());
        assert_eq!(fs::read(copied.join("precious.txt")).unwrap(), b"keep-me");
        fs::remove_dir_all(&copied).unwrap();

        let moved = provider
            .move_entry(
                &link_uri,
                &uri_from_local_path(&dest).unwrap(),
                ConflictPolicy::Skip,
                &CancelToken::new(),
                &|_| {},
            )
            .unwrap();
        let FileOpOutcome::Completed(entry) = moved else {
            panic!("expected a completed move");
        };
        assert!(fs::symlink_metadata(&link).is_err());
        let renamed = provider.rename(&entry.uri, "renamed").unwrap();
        provider
            .delete_permanent(&renamed.uri, &CancelToken::new())
            .unwrap();
        assert_eq!(fs::read_dir(&dest).unwrap().count(), 0);
        assert_eq!(fs::read(target.join("precious.txt")).unwrap(), b"keep-me");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(windows)]
    #[test]
    fn delete_permanent_on_junction_keeps_target_intact() {
        let dir = temp_dir("junction");
        let target = dir.join("target");
        let link = dir.join("link");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("precious.txt"), b"keep-me").unwrap();

        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .status()
            .expect("create junction");
        assert!(status.success(), "mklink /J failed");

        let link_uri =
            ResourceUri::parse(url::Url::from_directory_path(&link).unwrap().as_str()).unwrap();
        let provider = LocalFsProvider::new();
        provider
            .delete_permanent(&link_uri, &CancelToken::new())
            .unwrap();
        assert!(!link.exists(), "junction itself should be removed");
        assert_eq!(
            fs::read(target.join("precious.txt")).unwrap(),
            b"keep-me",
            "junction target contents must remain untouched"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn delete_permanent_on_symlink_dir_keeps_target_intact() {
        let dir = temp_dir("symlink");
        let target = dir.join("target");
        let link = dir.join("link");
        fs::create_dir_all(&target).unwrap();
        fs::write(target.join("precious.txt"), b"keep-me").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let link_uri =
            ResourceUri::parse(url::Url::from_directory_path(&link).unwrap().as_str()).unwrap();
        let provider = LocalFsProvider::new();
        provider
            .delete_permanent(&link_uri, &CancelToken::new())
            .unwrap();
        assert!(!link.exists());
        assert_eq!(fs::read(target.join("precious.txt")).unwrap(), b"keep-me");
        let _ = fs::remove_dir_all(&dir);
    }
}
