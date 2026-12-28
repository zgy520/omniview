use omniview_core::{AppError, ResourceUri};
use omniview_vfs::{entry_uri_from_local_path, uri_from_local_path, uri_to_local_path};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

/// External URIs (second-instance opens, drag-and-drop) that arrive before
/// the frontend has registered its listener and taken the launch files.
/// Emitting into the void would lose the file the user just double-clicked,
/// so they queue here and are handed over with the launch URIs instead.
#[derive(Debug, Default)]
pub(crate) struct ExternalUriQueue {
    ready: bool,
    queued: Vec<String>,
}

const MAX_QUEUED_EXTERNAL_URIS: usize = 64;

impl ExternalUriQueue {
    /// Returns true when the frontend is listening and the URI should be
    /// emitted as an event; otherwise it is queued (bounded, de-duplicated
    /// against the tail so a repeated double-click opens one tab).
    pub(crate) fn push(&mut self, uri: String) -> bool {
        if self.ready {
            return true;
        }
        if self.queued.last() != Some(&uri) && self.queued.len() < MAX_QUEUED_EXTERNAL_URIS {
            self.queued.push(uri);
        }
        false
    }

    /// Marks the frontend ready and drains everything queued so far.
    pub(crate) fn mark_ready_and_drain(&mut self) -> Vec<String> {
        self.ready = true;
        std::mem::take(&mut self.queued)
    }
}

fn external_uri_queue() -> &'static Mutex<ExternalUriQueue> {
    static QUEUE: OnceLock<Mutex<ExternalUriQueue>> = OnceLock::new();
    QUEUE.get_or_init(|| Mutex::new(ExternalUriQueue::default()))
}

/// Queues an external URI until the frontend is ready. True = emit it now.
pub(crate) fn queue_external_uri(uri: String) -> bool {
    external_uri_queue()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .push(uri)
}

/// True once the frontend listener is registered. Preview requests use this
/// instead of the queue: a preview must never be replayed as a formal open.
pub(crate) fn frontend_ready() -> bool {
    external_uri_queue()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .ready
}

/// Called when the frontend takes the launch files (its listener is already
/// registered by then): returns the queued external URIs and switches to
/// direct emission.
pub(crate) fn drain_queued_external_uris() -> Vec<String> {
    external_uri_queue()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .mark_ready_and_drain()
}

pub(crate) fn is_allowed_webview_url(url: &tauri::Url) -> bool {
    match url.scheme() {
        "tauri" | "omniview-asset" | "omniview-epub" | "about" | "data" | "blob" => true,
        "http" | "https" => matches!(
            url.host_str(),
            Some(
                "tauri.localhost"
                    | "localhost"
                    | "127.0.0.1"
                    | "omniview-asset.localhost"
                    | "omniview-epub.localhost"
            )
        ),
        _ => false,
    }
}

pub(crate) fn validate_external_url(raw: &str) -> Result<String, AppError> {
    let trimmed = raw.trim();
    #[cfg(target_os = "windows")]
    if trimmed.eq_ignore_ascii_case("ms-settings:defaultapps") {
        return Ok("ms-settings:defaultapps".to_string());
    }
    let parsed = tauri::Url::parse(trimmed).map_err(|_| AppError::invalid_uri("external"))?;
    match parsed.scheme() {
        "http" | "https" | "mailto" => Ok(parsed.as_str().to_string()),
        scheme => Err(AppError::unsupported_scheme(scheme)),
    }
}

pub(crate) fn launch_external_url(raw: &str) -> Result<(), AppError> {
    let safe_url = validate_external_url(raw)?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", &safe_url])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| AppError::internal(format!("open external url: {e}")))?;
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| AppError::internal(format!("open external url: {e}")))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&safe_url)
            .spawn()
            .map_err(|e| AppError::internal(format!("open external url: {e}")))?;
        return Ok(());
    }

    #[allow(unreachable_code)]
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RevealTarget {
    SelectFile(PathBuf),
    OpenDirectory(PathBuf),
}

pub(crate) fn resolve_reveal_target(uri_raw: &str) -> Result<RevealTarget, AppError> {
    let uri = ResourceUri::parse(uri_raw)?;
    let path = uri_to_local_path(&uri)?;
    if path.is_dir() {
        return Ok(RevealTarget::OpenDirectory(path));
    }
    if path.is_file() {
        return Ok(RevealTarget::SelectFile(path));
    }
    if let Some(parent) = path.parent() {
        if parent.is_dir() {
            return Ok(RevealTarget::OpenDirectory(parent.to_path_buf()));
        }
    }
    Err(AppError::file_not_found(uri.as_str()))
}

#[cfg(target_os = "windows")]
fn sanitize_windows_explorer_path(path: &std::path::Path) -> Result<String, AppError> {
    let raw = path.to_string_lossy();
    let stripped = if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = raw.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        raw.into_owned()
    };
    let normalized = stripped.replace('/', "\\");
    if normalized.contains(['"', '\0', '\r', '\n']) {
        return Err(AppError::invalid_uri("reveal path"));
    }
    Ok(normalized)
}

pub(crate) fn launch_reveal_in_file_manager(uri_raw: &str) -> Result<(), AppError> {
    let target = resolve_reveal_target(uri_raw)?;

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        match target {
            RevealTarget::SelectFile(file) => {
                let clean = sanitize_windows_explorer_path(&file)?;
                std::process::Command::new("explorer.exe")
                    .raw_arg(format!("/select,\"{clean}\""))
                    .spawn()
                    .map_err(|e| AppError::internal(format!("reveal file: {e}")))?;
            }
            RevealTarget::OpenDirectory(dir) => {
                let clean = sanitize_windows_explorer_path(&dir)?;
                std::process::Command::new("explorer.exe")
                    .arg(clean)
                    .spawn()
                    .map_err(|e| AppError::internal(format!("reveal directory: {e}")))?;
            }
        }
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        match target {
            RevealTarget::SelectFile(file) => {
                std::process::Command::new("open")
                    .arg("-R")
                    .arg(&file)
                    .spawn()
                    .map_err(|e| AppError::internal(format!("reveal file: {e}")))?;
            }
            RevealTarget::OpenDirectory(dir) => {
                std::process::Command::new("open")
                    .arg(&dir)
                    .spawn()
                    .map_err(|e| AppError::internal(format!("reveal directory: {e}")))?;
            }
        }
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let dir = match target {
            RevealTarget::SelectFile(file) => file
                .parent()
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(".")),
            RevealTarget::OpenDirectory(dir) => dir,
        };
        std::process::Command::new("xdg-open")
            .arg(&dir)
            .spawn()
            .map_err(|e| AppError::internal(format!("reveal directory: {e}")))?;
        return Ok(());
    }

    #[allow(unreachable_code)]
    Ok(())
}

/// EXP-14 host-boundary copy: the frontend sends only the canonical URI;
/// the bare OS path is materialized here in the shell and written
/// straight to the clipboard. It never enters React state, IPC
/// responses, SQLite or logs.
/// Canonical URI payload read from the OS file clipboard (`CF_HDROP`).
/// Bare OS paths are converted to `ResourceUri` at the shell boundary and never
/// cross into frontend state or logs.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub(crate) struct OsFileClipboardPayload {
    pub mode: String,
    pub uris: Vec<String>,
}

const MAX_OS_CLIPBOARD_FILES: usize = 10_000;
const DROPFILES_HEADER_BYTES: usize = 20;

/// Encodes local paths into a Windows `DROPFILES` struct (20-byte header with
/// `fWide = 1`) followed by double-NUL-terminated UTF-16 path strings.
pub(crate) fn encode_dropfiles_wide(paths: &[PathBuf]) -> Option<Vec<u8>> {
    if paths.is_empty() || paths.len() > MAX_OS_CLIPBOARD_FILES {
        return None;
    }
    let mut wide: Vec<u16> = Vec::new();
    for path in paths {
        let raw = path.to_string_lossy();
        let normalized = if let Some(rest) = raw.strip_prefix(r"\\?\") {
            if let Some(unc) = rest.strip_prefix(r"UNC\") {
                format!(r"\\{unc}")
            } else {
                rest.to_string()
            }
        } else {
            raw.into_owned()
        };
        if normalized.is_empty() || normalized.contains('\0') {
            continue;
        }
        wide.extend(normalized.encode_utf16());
        wide.push(0);
    }
    if wide.is_empty() {
        return None;
    }
    wide.push(0);

    let mut buf = Vec::with_capacity(DROPFILES_HEADER_BYTES + wide.len() * 2);
    buf.extend_from_slice(&(DROPFILES_HEADER_BYTES as u32).to_le_bytes()); // pFiles
    buf.extend_from_slice(&0i32.to_le_bytes()); // pt.x
    buf.extend_from_slice(&0i32.to_le_bytes()); // pt.y
    buf.extend_from_slice(&0i32.to_le_bytes()); // fNC
    buf.extend_from_slice(&1u32.to_le_bytes()); // fWide = TRUE
    for unit in wide {
        buf.extend_from_slice(&unit.to_le_bytes());
    }
    Some(buf)
}

#[cfg(test)]
pub(crate) fn parse_dropfiles_wide(buf: &[u8]) -> Option<Vec<String>> {
    if buf.len() < DROPFILES_HEADER_BYTES {
        return None;
    }
    let offset = u32::from_le_bytes(buf[0..4].try_into().ok()?) as usize;
    let f_wide = u32::from_le_bytes(buf[16..20].try_into().ok()?);
    if f_wide == 0 || offset > buf.len() {
        return None;
    }
    let body = &buf[offset..];
    let mut units = Vec::with_capacity(body.len() / 2);
    for &chunk in body.as_chunks::<2>().0 {
        units.push(u16::from_le_bytes(chunk));
    }
    let mut out = Vec::new();
    let mut start = 0;
    while start < units.len() {
        let Some(rel_end) = units[start..].iter().position(|&u| u == 0) else {
            break;
        };
        if rel_end == 0 {
            break;
        }
        out.push(String::from_utf16_lossy(&units[start..start + rel_end]));
        start += rel_end + 1;
    }
    Some(out)
}

pub(crate) fn write_os_file_clipboard(uris: &[String], is_cut: bool) -> Result<(), AppError> {
    if uris.is_empty() {
        #[cfg(target_os = "windows")]
        {
            use std::ffi::c_void;
            const CF_HDROP: u32 = 15;
            #[link(name = "user32")]
            extern "system" {
                fn OpenClipboard(hwnd: *mut c_void) -> i32;
                fn CloseClipboard() -> i32;
                fn EmptyClipboard() -> i32;
                fn IsClipboardFormatAvailable(format: u32) -> i32;
            }
            let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
                if IsClipboardFormatAvailable(CF_HDROP) != 0
                    && OpenClipboard(std::ptr::null_mut()) != 0
                {
                    EmptyClipboard();
                    CloseClipboard();
                }
            }));
        }
        return Ok(());
    }
    let mut paths = Vec::with_capacity(uris.len().min(MAX_OS_CLIPBOARD_FILES));
    for raw in uris.iter().take(MAX_OS_CLIPBOARD_FILES) {
        let uri = ResourceUri::parse(raw)?;
        paths.push(uri_to_local_path(&uri)?);
    }
    let Some(drop_bytes) = encode_dropfiles_wide(&paths) else {
        return Ok(());
    };
    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;
        const CF_HDROP: u32 = 15;
        const GMEM_MOVEABLE: u32 = 0x0002;
        const GMEM_ZEROINIT: u32 = 0x0040;
        const DROPEFFECT_COPY: u32 = 1;
        const DROPEFFECT_MOVE: u32 = 2;

        #[link(name = "user32")]
        extern "system" {
            fn OpenClipboard(hwnd: *mut c_void) -> i32;
            fn CloseClipboard() -> i32;
            fn EmptyClipboard() -> i32;
            fn SetClipboardData(format: u32, hmem: *mut c_void) -> *mut c_void;
            fn RegisterClipboardFormatW(lpsz_format: *const u16) -> u32;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GlobalAlloc(flags: u32, bytes: usize) -> *mut c_void;
            fn GlobalFree(hmem: *mut c_void) -> *mut c_void;
            fn GlobalLock(hmem: *mut c_void) -> *mut c_void;
            fn GlobalUnlock(hmem: *mut c_void) -> i32;
        }

        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            let hdrop = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, drop_bytes.len());
            if hdrop.is_null() {
                return Err(AppError::internal("GlobalAlloc CF_HDROP failed"));
            }
            let dst = GlobalLock(hdrop) as *mut u8;
            if dst.is_null() {
                GlobalFree(hdrop);
                return Err(AppError::internal("GlobalLock CF_HDROP failed"));
            }
            std::ptr::copy_nonoverlapping(drop_bytes.as_ptr(), dst, drop_bytes.len());
            GlobalUnlock(hdrop);

            if OpenClipboard(std::ptr::null_mut()) == 0 {
                GlobalFree(hdrop);
                return Err(AppError::internal("OpenClipboard failed"));
            }
            EmptyClipboard();
            let hdrop_ok = !SetClipboardData(CF_HDROP, hdrop).is_null();
            if !hdrop_ok {
                GlobalFree(hdrop);
            }

            let fmt_name: Vec<u16> = "Preferred DropEffect"
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let effect_fmt = RegisterClipboardFormatW(fmt_name.as_ptr());
            if hdrop_ok && effect_fmt != 0 {
                let heffect = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, 4);
                if !heffect.is_null() {
                    let eff_dst = GlobalLock(heffect) as *mut u32;
                    if !eff_dst.is_null() {
                        *eff_dst = if is_cut {
                            DROPEFFECT_MOVE
                        } else {
                            DROPEFFECT_COPY
                        };
                        GlobalUnlock(heffect);
                        if SetClipboardData(effect_fmt, heffect).is_null() {
                            GlobalFree(heffect);
                        }
                    } else {
                        GlobalFree(heffect);
                    }
                }
            }
            CloseClipboard();
            if !hdrop_ok {
                return Err(AppError::internal("SetClipboardData CF_HDROP failed"));
            }
            Ok(())
        }));
        match res {
            Ok(inner) => inner,
            Err(_) => Err(AppError::internal("os file clipboard write panicked")),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (drop_bytes, is_cut);
        Ok(())
    }
}

pub(crate) fn read_os_file_clipboard() -> Result<Option<OsFileClipboardPayload>, AppError> {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;
        use std::os::windows::ffi::OsStringExt;
        const CF_HDROP: u32 = 15;
        const DROPEFFECT_MOVE: u32 = 2;

        #[link(name = "user32")]
        extern "system" {
            fn OpenClipboard(hwnd: *mut c_void) -> i32;
            fn CloseClipboard() -> i32;
            fn IsClipboardFormatAvailable(format: u32) -> i32;
            fn GetClipboardData(format: u32) -> *mut c_void;
            fn RegisterClipboardFormatW(lpsz_format: *const u16) -> u32;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GlobalLock(hmem: *mut c_void) -> *mut c_void;
            fn GlobalUnlock(hmem: *mut c_void) -> i32;
            fn GlobalSize(hmem: *mut c_void) -> usize;
        }
        #[link(name = "shell32")]
        extern "system" {
            fn DragQueryFileW(
                hdrop: *mut c_void,
                i_file: u32,
                lpsz_file: *mut u16,
                cch: u32,
            ) -> u32;
        }

        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            // Not the same as holding no files: callers clear a finished cut only when it is.
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return Err(AppError::internal("OpenClipboard failed"));
            }
            if IsClipboardFormatAvailable(CF_HDROP) == 0 {
                CloseClipboard();
                return Ok(None);
            }
            let hdrop = GetClipboardData(CF_HDROP);
            if hdrop.is_null() {
                CloseClipboard();
                return Ok(None);
            }
            let count = DragQueryFileW(hdrop, 0xFFFF_FFFF, std::ptr::null_mut(), 0)
                .min(MAX_OS_CLIPBOARD_FILES as u32);
            let mut paths = Vec::with_capacity(count as usize);
            for i in 0..count {
                let len = DragQueryFileW(hdrop, i, std::ptr::null_mut(), 0);
                if len == 0 || len > 32_768 {
                    continue;
                }
                let mut buf = vec![0u16; (len + 1) as usize];
                let copied = DragQueryFileW(hdrop, i, buf.as_mut_ptr(), buf.len() as u32);
                if copied == 0 {
                    continue;
                }
                let os_path = std::ffi::OsString::from_wide(&buf[..copied as usize]);
                let path = PathBuf::from(os_path);
                if path.exists() {
                    paths.push(path);
                }
            }
            let mut is_cut = false;
            let fmt_name: Vec<u16> = "Preferred DropEffect"
                .encode_utf16()
                .chain(std::iter::once(0))
                .collect();
            let effect_fmt = RegisterClipboardFormatW(fmt_name.as_ptr());
            if effect_fmt != 0 && IsClipboardFormatAvailable(effect_fmt) != 0 {
                let heffect = GetClipboardData(effect_fmt);
                if !heffect.is_null() && GlobalSize(heffect) >= 4 {
                    let ptr = GlobalLock(heffect) as *const u32;
                    if !ptr.is_null() {
                        is_cut = (*ptr & DROPEFFECT_MOVE) != 0;
                        GlobalUnlock(heffect);
                    }
                }
            }
            CloseClipboard();
            // The entries themselves: a cut link is moved, a copied one is read through but
            // keeps its own name.
            let uris: Vec<String> = paths
                .iter()
                .filter_map(|path| {
                    let uri = entry_uri_from_local_path(path).ok()?;
                    let slash = path.is_dir() && !uri.as_str().ends_with('/');
                    Some(format!("{}{}", uri.as_str(), if slash { "/" } else { "" }))
                })
                .collect();
            if uris.is_empty() {
                return Ok(None);
            }
            Ok(Some(OsFileClipboardPayload {
                mode: if is_cut { "cut" } else { "copy" }.to_string(),
                uris,
            }))
        }));
        match res {
            Ok(inner) => inner,
            Err(_) => Ok(None),
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

pub(crate) fn copy_system_path_to_clipboard(uri_raw: &str) -> Result<(), AppError> {
    let uri = ResourceUri::parse(uri_raw)?;
    let path = uri_to_local_path(&uri)?;
    let text = path.to_string_lossy().into_owned();
    write_text_to_clipboard(&text)
}

/// EXP-36 "paste path and go": reads the clipboard inside the shell and returns
/// only the canonical URI. `None` when it holds no existing absolute path.
pub(crate) fn pasted_location() -> Result<Option<String>, AppError> {
    match read_text_from_clipboard() {
        Some(text) => resolve_pasted_location(&text),
        None => Ok(None),
    }
}

pub(crate) fn resolve_pasted_location(text: &str) -> Result<Option<String>, AppError> {
    let Some(line) = text.lines().map(str::trim).find(|line| !line.is_empty()) else {
        return Ok(None);
    };
    let line = line.trim_matches('"').trim();
    let path = if line.starts_with("file://") {
        match ResourceUri::parse(line).and_then(|uri| uri_to_local_path(&uri)) {
            Ok(path) => path,
            Err(_) => return Ok(None),
        }
    } else {
        PathBuf::from(line)
    };
    // `C:name` and `\name` depend on hidden per-process state, so they are not paths here.
    if !path.is_absolute() {
        return Ok(None);
    }
    if path.is_dir() {
        let uri = uri_from_local_path(&path)?.canonical_directory()?;
        return Ok(Some(uri.as_str().to_string()));
    }
    if path.is_file() {
        return Ok(Some(uri_from_local_path(&path)?.as_str().to_string()));
    }
    Ok(None)
}

fn read_text_from_clipboard() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;
        const CF_UNICODETEXT: u32 = 13;
        #[link(name = "user32")]
        extern "system" {
            fn OpenClipboard(hwnd: *mut c_void) -> i32;
            fn CloseClipboard() -> i32;
            fn GetClipboardData(format: u32) -> *mut c_void;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GlobalLock(hmem: *mut c_void) -> *mut c_void;
            fn GlobalUnlock(hmem: *mut c_void) -> i32;
            fn GlobalSize(hmem: *mut c_void) -> usize;
        }
        // SAFETY: the clipboard owns the block; it is read only while the clipboard
        // is open and locked, and never beyond the size the system reports.
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return None;
            }
            let hmem = GetClipboardData(CF_UNICODETEXT);
            let mut text = None;
            if !hmem.is_null() {
                let src = GlobalLock(hmem) as *const u16;
                if !src.is_null() {
                    // A path is short; never copy a large clipboard text for this.
                    let len = (GlobalSize(hmem) / 2).min(33_000);
                    let units = std::slice::from_raw_parts(src, len);
                    let end = units.iter().position(|&unit| unit == 0).unwrap_or(len);
                    text = Some(String::from_utf16_lossy(&units[..end]));
                    GlobalUnlock(hmem);
                }
            }
            CloseClipboard();
            text
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        None
    }
}

fn write_text_to_clipboard(text: &str) -> Result<(), AppError> {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;
        const CF_UNICODETEXT: u32 = 13;
        const GMEM_MOVEABLE: u32 = 0x0002;
        #[link(name = "user32")]
        extern "system" {
            fn OpenClipboard(hwnd: *mut c_void) -> i32;
            fn CloseClipboard() -> i32;
            fn EmptyClipboard() -> i32;
            fn SetClipboardData(format: u32, hmem: *mut c_void) -> *mut c_void;
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GlobalAlloc(flags: u32, bytes: usize) -> *mut c_void;
            fn GlobalFree(hmem: *mut c_void) -> *mut c_void;
            fn GlobalLock(hmem: *mut c_void) -> *mut c_void;
            fn GlobalUnlock(hmem: *mut c_void) -> i32;
        }
        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = wide.len() * 2;
        unsafe {
            let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if hmem.is_null() {
                return Err(AppError::internal("GlobalAlloc failed"));
            }
            let dst = GlobalLock(hmem) as *mut u16;
            if dst.is_null() {
                GlobalFree(hmem);
                return Err(AppError::internal("GlobalLock failed"));
            }
            std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
            GlobalUnlock(hmem);
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                GlobalFree(hmem);
                return Err(AppError::internal("OpenClipboard failed"));
            }
            EmptyClipboard();
            let ok = !SetClipboardData(CF_UNICODETEXT, hmem).is_null();
            CloseClipboard();
            if !ok {
                GlobalFree(hmem);
                return Err(AppError::internal("SetClipboardData failed"));
            }
        }
        Ok(())
    }
    #[cfg(not(target_os = "windows"))]
    {
        // Path travels via stdin, never argv (visible in process lists).
        use std::io::Write;
        #[cfg(target_os = "macos")]
        let candidates: &[&str] = &["pbcopy"];
        #[cfg(not(target_os = "macos"))]
        let candidates: &[&str] = &["wl-copy", "xclip", "xsel"];
        for tool in candidates {
            let mut cmd = std::process::Command::new(tool);
            if *tool == "xclip" {
                cmd.args(["-selection", "clipboard"]);
            }
            if *tool == "xsel" {
                cmd.args(["--clipboard", "--input"]);
            }
            cmd.stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            if let Ok(mut child) = cmd.spawn() {
                if let Some(stdin) = child.stdin.as_mut() {
                    let _ = stdin.write_all(text.as_bytes());
                }
                drop(child.stdin.take());
                if child.wait().map(|st| st.success()).unwrap_or(false) {
                    return Ok(());
                }
            }
        }
        Err(AppError::internal("no clipboard tool available"))
    }
}

const BLOCKED_DEFAULT_OPEN_EXTENSIONS: &[&str] = &[
    "exe",
    "bat",
    "cmd",
    "com",
    "msi",
    "msp",
    "msu",
    "scr",
    "pif",
    "ps1",
    "psm1",
    "psd1",
    "vbs",
    "vbe",
    "js",
    "jse",
    "wsf",
    "wsh",
    "hta",
    "cpl",
    "msc",
    "reg",
    "lnk",
    "url",
    "appref-ms",
    "sh",
    "command",
    "desktop",
    // Installers, packages and archives that run or register code when opened.
    "jar",
    "jnlp",
    "application",
    "appinstaller",
    "appx",
    "appxbundle",
    "msix",
    "msixbundle",
    "ppkg",
    "diagcab",
    "inf",
    "gadget",
    "xll",
    // Shell and help files that carry commands, and images Windows mounts.
    "scf",
    "chm",
    "hlp",
    "library-ms",
    "search-ms",
    "settingcontent-ms",
    "iso",
    "img",
    "vhd",
    "vhdx",
];

pub(crate) fn resolve_default_open_target(uri_raw: &str) -> Result<PathBuf, AppError> {
    let uri = ResourceUri::parse(uri_raw)?;
    let path = uri_to_local_path(&uri)?;
    if !path.is_file() {
        return Err(AppError::file_not_found(uri.as_str()));
    }
    if let Some(ext) = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
    {
        if BLOCKED_DEFAULT_OPEN_EXTENSIONS.contains(&ext.as_str()) {
            return Err(AppError::permission_denied(uri.as_str()));
        }
    }
    Ok(path)
}

#[cfg(target_os = "windows")]
mod win_default_open {
    use super::sanitize_windows_explorer_path;
    use omniview_core::AppError;
    use std::ffi::c_void;
    use std::iter::once;
    use std::os::windows::process::CommandExt;
    use std::path::Path;
    use std::ptr;

    const ASSOCF_NOTRUNCATE: u32 = 0x0000_0020;
    const ASSOCSTR_EXECUTABLE: u32 = 2;
    const SW_SHOWNORMAL: i32 = 1;
    const SE_ERR_NOASSOC: isize = 31;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    #[link(name = "shlwapi")]
    extern "system" {
        fn AssocQueryStringW(
            flags: u32,
            str_type: u32,
            psz_assoc: *const u16,
            psz_extra: *const u16,
            psz_out: *mut u16,
            pcch_out: *mut u32,
        ) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut c_void,
            lp_operation: *const u16,
            lp_file: *const u16,
            lp_parameters: *const u16,
            lp_directory: *const u16,
            n_show_cmd: i32,
        ) -> isize;
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(once(0)).collect()
    }

    fn normalize_win_exe_path(path: &Path) -> String {
        sanitize_windows_explorer_path(path)
            .unwrap_or_else(|_| path.to_string_lossy().replace('/', "\\"))
            .trim()
            .to_ascii_lowercase()
    }

    fn is_default_handler_current_exe(path: &Path) -> bool {
        let Some(ext) = path.extension().and_then(|e| e.to_str()) else {
            return false;
        };
        if ext.is_empty() {
            return false;
        }
        let Ok(current_exe) = std::env::current_exe() else {
            return false;
        };
        let current_norm = normalize_win_exe_path(&current_exe);
        let dot_ext = format!(".{ext}");
        let dot_ext_w = to_wide_null(&dot_ext);
        let open_w = to_wide_null("open");

        let handler = std::panic::catch_unwind(|| {
            let mut buf = vec![0u16; 1024];
            let mut len = buf.len() as u32;
            let hr = unsafe {
                AssocQueryStringW(
                    ASSOCF_NOTRUNCATE,
                    ASSOCSTR_EXECUTABLE,
                    dot_ext_w.as_ptr(),
                    open_w.as_ptr(),
                    buf.as_mut_ptr(),
                    &mut len,
                )
            };
            if hr < 0 || len == 0 {
                return None;
            }
            let used = (len as usize).min(buf.len());
            let raw = String::from_utf16_lossy(&buf[..used]);
            Some(raw.trim_end_matches('\0').trim().to_string())
        })
        .ok()
        .flatten();

        let Some(handler_exe) = handler else {
            return false;
        };
        normalize_win_exe_path(Path::new(&handler_exe)) == current_norm
    }

    fn launch_open_with_dialog(clean_path: &str) -> Result<(), AppError> {
        std::process::Command::new("rundll32.exe")
            .args(["shell32.dll,OpenAs_RunDLL", clean_path])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
            .map_err(|e| AppError::internal(format!("open with dialog: {e}")))?;
        Ok(())
    }

    pub(super) fn launch(path: &Path) -> Result<(), AppError> {
        let clean = sanitize_windows_explorer_path(path)?;
        if is_default_handler_current_exe(path) {
            return launch_open_with_dialog(&clean);
        }
        let op_w = to_wide_null("open");
        let file_w = to_wide_null(&clean);
        let rc = std::panic::catch_unwind(|| unsafe {
            ShellExecuteW(
                ptr::null_mut(),
                op_w.as_ptr(),
                file_w.as_ptr(),
                ptr::null(),
                ptr::null(),
                SW_SHOWNORMAL,
            )
        })
        .map_err(|_| AppError::internal("ShellExecuteW panicked"))?;

        if rc > 32 {
            return Ok(());
        }
        if rc == SE_ERR_NOASSOC {
            return launch_open_with_dialog(&clean);
        }
        Err(AppError::internal(format!(
            "open with default app failed (code {rc})"
        )))
    }
}

pub(crate) fn launch_open_with_default_app(uri_raw: &str) -> Result<(), AppError> {
    let path = resolve_default_open_target(uri_raw)?;

    #[cfg(target_os = "windows")]
    {
        return win_default_open::launch(&path);
    }

    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&path)
            .spawn()
            .map_err(|e| AppError::internal(format!("open with default app: {e}")))?;
        return Ok(());
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(&path)
            .spawn()
            .map_err(|e| AppError::internal(format!("open with default app: {e}")))?;
        return Ok(());
    }

    #[allow(unreachable_code)]
    Ok(())
}

/// `base` is the directory a relative argument was typed in.
pub(crate) fn normalize_arg_to_uri(raw: &str, base: &Path) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return None;
    }
    if let Ok(uri) = ResourceUri::parse(trimmed) {
        return Some(uri.into());
    }
    // EXP-02: directories route to a directory tab, not the document opener.
    existing_path_to_uri(&base.join(trimmed))
}

/// Touches the disk: an unreachable network drive can hold this for a long
/// time, so window and single-instance callbacks must not call it directly.
pub(crate) fn existing_path_to_uri(path: &Path) -> Option<String> {
    if !(path.is_file() || path.is_dir()) {
        return None;
    }
    uri_from_local_path(path).ok().map(Into::into)
}

pub(crate) fn resolve_launch_uris() -> Vec<String> {
    std::env::args_os()
        .skip(1)
        .filter_map(|arg| {
            let arg_str = arg.to_string_lossy();
            normalize_arg_to_uri(&arg_str, Path::new(""))
        })
        .collect()
}

#[allow(dead_code)]
pub(crate) fn resolve_launch_uri() -> Option<String> {
    resolve_launch_uris().into_iter().next()
}

#[cfg(test)]
mod tests {
    #[test]
    fn pasted_paths_become_uris_only_when_absolute_and_present() {
        let dir = std::env::temp_dir().join(format!("omniview_paste_{} a", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("R&D 50%.txt");
        std::fs::write(&file, "x").unwrap();
        let resolve = |text: String| super::resolve_pasted_location(&text).unwrap();
        let folder = resolve(format!("\r\n  \"{}\"  \r\nsecond line", dir.display())).unwrap();
        assert!(folder.starts_with("file:///") && folder.ends_with('/'));
        let opened = resolve(file.display().to_string()).unwrap();
        assert!(opened.starts_with(&folder) && !opened.ends_with('/'));
        assert_eq!(resolve(opened.clone()), Some(opened));
        for text in [
            "",
            "notes.txt",
            "..\\up",
            "C:relative",
            "\\rooted",
            "https://a.b/c",
        ] {
            assert_eq!(resolve(text.to_string()), None, "{text}");
        }
        assert_eq!(resolve(dir.join("gone").display().to_string()), None);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    use super::{
        encode_dropfiles_wide, is_allowed_webview_url, parse_dropfiles_wide,
        resolve_default_open_target, resolve_reveal_target, validate_external_url,
        ExternalUriQueue, RevealTarget,
    };
    use omniview_core::ErrorCode;
    use omniview_vfs::uri_from_local_path;
    use std::path::PathBuf;

    #[test]
    fn allows_only_app_internal_webview_origins() {
        let allowed = [
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "http://localhost:1420/",
            "http://127.0.0.1:1420/",
            "http://omniview-asset.localhost/pdf/1/page/0",
            "omniview-epub://localhost/1/chapter1.png",
            "about:blank",
            "blob:http://tauri.localhost/1234",
        ];
        for raw in allowed {
            let url = tauri::Url::parse(raw).expect("valid internal test url");
            assert!(is_allowed_webview_url(&url), "should allow {raw}");
        }

        let blocked = [
            "https://example.com/",
            "http://github.com/tauri-apps",
            "mailto:test@example.com",
            "javascript:alert(1)",
            "file:///C:/Windows/win.ini",
        ];
        for raw in blocked {
            let url = tauri::Url::parse(raw).expect("valid blocked test url");
            assert!(!is_allowed_webview_url(&url), "should block {raw}");
        }
    }

    #[test]
    fn launch_arguments_resolve_against_the_callers_directory() {
        let dir = std::env::temp_dir().join(format!("omniview_args_{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        let resolve = |raw: &str| super::normalize_arg_to_uri(raw, &dir);

        let file = resolve("notes.txt").unwrap();
        assert!(file.starts_with("file:///") && file.ends_with("/notes.txt"));
        // An absolute path ignores the caller's directory; a folder is accepted too.
        let absolute = dir.join("notes.txt").display().to_string();
        assert_eq!(resolve(&absolute), Some(file.clone()));
        assert_eq!(resolve(&file), Some(file));
        assert!(resolve("sub").is_some());
        for raw in ["", "  ", "--flag", "gone.txt"] {
            assert_eq!(resolve(raw), None, "{raw}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn external_uris_queue_until_the_frontend_is_ready() {
        let mut queue = ExternalUriQueue::default();
        // Before readiness: queued, not emitted, tail duplicates collapsed.
        assert!(!queue.push("file:///D:/a.txt".to_string()));
        assert!(!queue.push("file:///D:/a.txt".to_string()));
        assert!(!queue.push("file:///D:/b.txt".to_string()));
        assert_eq!(
            queue.mark_ready_and_drain(),
            vec![
                "file:///D:/a.txt".to_string(),
                "file:///D:/b.txt".to_string()
            ]
        );
        // After readiness: emitted directly, nothing left queued.
        assert!(queue.push("file:///D:/c.txt".to_string()));
        assert!(queue.mark_ready_and_drain().is_empty());
    }

    #[test]
    fn external_uri_queue_is_bounded() {
        let mut queue = ExternalUriQueue::default();
        for i in 0..200 {
            assert!(!queue.push(format!("file:///D:/f{i}.txt")));
        }
        assert_eq!(queue.mark_ready_and_drain().len(), 64);
    }

    #[test]
    fn validates_only_safe_external_url_schemes() {
        assert_eq!(
            validate_external_url("  https://example.com/a?b=1&c=2  ").unwrap(),
            "https://example.com/a?b=1&c=2"
        );
        assert_eq!(
            validate_external_url("http://example.org").unwrap(),
            "http://example.org/"
        );
        assert_eq!(
            validate_external_url("mailto:a@b.com").unwrap(),
            "mailto:a@b.com"
        );

        assert!(validate_external_url("file:///C:/test.txt").is_err());
        assert!(validate_external_url("javascript:alert(1)").is_err());
        assert!(validate_external_url("ms-settings:privacy").is_err());
        assert!(validate_external_url("not a url").is_err());
        #[cfg(target_os = "windows")]
        assert_eq!(
            validate_external_url("ms-settings:defaultapps").unwrap(),
            "ms-settings:defaultapps"
        );
    }

    #[test]
    fn resolves_reveal_target_for_existing_file_missing_file_fallback_and_non_file_scheme() {
        let raw_dir =
            std::env::temp_dir().join(format!("omniview_reveal_test_{}", std::process::id()));
        std::fs::create_dir_all(&raw_dir).expect("create test dir");
        let base_dir = omniview_vfs::uri_to_local_path(
            &uri_from_local_path(&raw_dir).expect("canonical dir uri"),
        )
        .expect("canonical base dir");

        let file_path = base_dir.join("示例 文档,sample.txt");
        std::fs::write(&file_path, b"hello").expect("write test file");

        let file_uri = uri_from_local_path(&file_path).expect("build file uri");
        assert_eq!(
            resolve_reveal_target(file_uri.as_str()).expect("resolve existing file"),
            RevealTarget::SelectFile(file_path.clone())
        );

        let missing_in_existing_dir = base_dir.join("deleted_externally.txt");
        let missing_uri = uri_from_local_path(&missing_in_existing_dir).expect("missing file uri");
        assert_eq!(
            resolve_reveal_target(missing_uri.as_str()).expect("fallback to parent dir"),
            RevealTarget::OpenDirectory(base_dir.clone())
        );

        let missing_dir_file = base_dir.join("no_such_subdir").join("file.txt");
        let missing_dir_uri = uri_from_local_path(&missing_dir_file).expect("missing dir uri");
        let not_found_err = resolve_reveal_target(missing_dir_uri.as_str()).unwrap_err();
        assert_eq!(not_found_err.code, ErrorCode::FileNotFound);

        let remote_err = resolve_reveal_target("https://example.com/a.pdf").unwrap_err();
        assert_eq!(remote_err.code, ErrorCode::UnsupportedUriScheme);

        let _ = std::fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn resolves_default_open_target_and_blocks_executables() {
        let raw_dir =
            std::env::temp_dir().join(format!("omniview_default_open_test_{}", std::process::id()));
        std::fs::create_dir_all(&raw_dir).expect("create test dir");
        let base_dir = omniview_vfs::uri_to_local_path(
            &uri_from_local_path(&raw_dir).expect("canonical dir uri"),
        )
        .expect("canonical base dir");

        for name in ["report.docx", "sheet.xlsx", "notes.txt"] {
            let p = base_dir.join(name);
            std::fs::write(&p, b"sample").expect("write test file");
            let uri = uri_from_local_path(&p).expect("uri");
            assert_eq!(resolve_default_open_target(uri.as_str()).unwrap(), p);
        }

        for blocked in [
            "app.exe",
            "run.bat",
            "script.ps1",
            "shortcut.lnk",
            "Tool.JAR",
            "help.chm",
            "folder.scf",
            "setup.msix",
        ] {
            let p = base_dir.join(blocked);
            std::fs::write(&p, b"blocked").expect("write blocked file");
            let uri = uri_from_local_path(&p).expect("uri");
            let err = resolve_default_open_target(uri.as_str()).unwrap_err();
            assert_eq!(
                err.code,
                ErrorCode::PermissionDenied,
                "should block {blocked}"
            );
        }

        let dir_uri = uri_from_local_path(&base_dir).expect("dir uri");
        assert_eq!(
            resolve_default_open_target(dir_uri.as_str())
                .unwrap_err()
                .code,
            ErrorCode::FileNotFound
        );

        let missing_uri = uri_from_local_path(&base_dir.join("missing.docx")).expect("missing uri");
        assert_eq!(
            resolve_default_open_target(missing_uri.as_str())
                .unwrap_err()
                .code,
            ErrorCode::FileNotFound
        );

        assert_eq!(
            resolve_default_open_target("https://example.com/doc.docx")
                .unwrap_err()
                .code,
            ErrorCode::UnsupportedUriScheme
        );

        let _ = std::fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn encodes_and_parses_dropfiles_wide_buffer_roundtrip() {
        let paths = vec![
            PathBuf::from(r"\\?\D:\Folder A\note.txt"),
            PathBuf::from(r"D:\Folder B\中文.md"),
        ];
        let buf = encode_dropfiles_wide(&paths).expect("encode dropfiles");
        // DROPFILES header is 20 bytes with pFiles = 20 and fWide = 1.
        assert_eq!(u32::from_le_bytes(buf[0..4].try_into().unwrap()), 20);
        assert_eq!(u32::from_le_bytes(buf[16..20].try_into().unwrap()), 1);
        let parsed = parse_dropfiles_wide(&buf).expect("parse dropfiles");
        assert_eq!(
            parsed,
            vec![
                r"D:\Folder A\note.txt".to_string(),
                r"D:\Folder B\中文.md".to_string(),
            ]
        );
        assert!(encode_dropfiles_wide(&[]).is_none());
    }
}
