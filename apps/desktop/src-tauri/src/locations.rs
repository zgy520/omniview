//! Known locations and volume enumeration for the resource explorer
//! (EXP-01), behind `PlatformHost::known_locations` / `volumes`.
//!
//! Everything is resolved at this native boundary and returned as canonical
//! `file://` directory URIs; bare OS paths never cross into core/IPC.
//! Windows uses hand-written kernel32/shell32 FFI (zero new dependency):
//! `GetLogicalDrives` for volumes and `SHGetKnownFolderPath` for known
//! folders. Linux/macOS read `HOME`/XDG conventions and mount roots.

use omniview_core::{KnownLocation, KnownLocationKind, VolumeInfo};
use omniview_vfs::uri_from_local_path;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

/// Volume add/remove generation (EXP-06a authorization signal). Bumped by
/// the Windows `WM_DEVICECHANGE` hook below; other platforms stay 0 and
/// the frontend revalidates on focus/refresh instead.
static VOLUME_GENERATION: AtomicU64 = AtomicU64::new(0);

pub(crate) fn volume_change_generation() -> u64 {
    VOLUME_GENERATION.load(Ordering::SeqCst)
}

#[cfg(windows)]
mod device_change {
    use super::VOLUME_GENERATION;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicIsize, Ordering};

    const WM_DEVICECHANGE: u32 = 0x0219;
    const DBT_DEVICEARRIVAL: usize = 0x8000;
    const DBT_DEVICEREMOVECOMPLETE: usize = 0x8004;
    const WM_NCDESTROY: u32 = 0x0082;
    const GWLP_WNDPROC: i32 = -4;

    type WndProc = unsafe extern "system" fn(*mut c_void, u32, usize, isize) -> isize;

    static PREV_WNDPROC: AtomicIsize = AtomicIsize::new(0);
    static HOOKED_HWND: AtomicIsize = AtomicIsize::new(0);

    extern "system" {
        fn SetWindowLongPtrW(hwnd: *mut c_void, index: i32, value: isize) -> isize;
        fn CallWindowProcW(
            prev: WndProc,
            hwnd: *mut c_void,
            msg: u32,
            wparam: usize,
            lparam: isize,
        ) -> isize;
    }

    unsafe extern "system" fn device_change_wndproc(
        hwnd: *mut c_void,
        msg: u32,
        wparam: usize,
        lparam: isize,
    ) -> isize {
        if msg == WM_DEVICECHANGE
            && (wparam == DBT_DEVICEARRIVAL || wparam == DBT_DEVICEREMOVECOMPLETE)
        {
            VOLUME_GENERATION.fetch_add(1, Ordering::SeqCst);
        }
        let prev = PREV_WNDPROC.load(Ordering::SeqCst);
        if msg == WM_NCDESTROY {
            if prev != 0 {
                unsafe {
                    SetWindowLongPtrW(hwnd, GWLP_WNDPROC, prev);
                }
            }
            HOOKED_HWND.store(0, Ordering::SeqCst);
            PREV_WNDPROC.store(0, Ordering::SeqCst);
        }
        if prev != 0 {
            // SAFETY: prev is the window procedure SetWindowLongPtrW
            // returned for this same window.
            let prev_proc: WndProc = unsafe { std::mem::transmute(prev) };
            unsafe { CallWindowProcW(prev_proc, hwnd, msg, wparam, lparam) }
        } else {
            0
        }
    }

    /// Subclasses the main window once so volume removal bumps the
    /// authorization generation. Must run on the UI thread.
    pub(crate) fn install(hwnd: isize) {
        if hwnd == 0
            || HOOKED_HWND
                .compare_exchange(0, hwnd, Ordering::SeqCst, Ordering::SeqCst)
                .is_err()
        {
            return;
        }
        // SAFETY: hwnd is the live main window on the UI thread; the
        // replacement proc forwards every message to the previous proc.
        let prev = unsafe {
            SetWindowLongPtrW(
                hwnd as *mut c_void,
                GWLP_WNDPROC,
                device_change_wndproc as WndProc as usize as isize,
            )
        };
        PREV_WNDPROC.store(prev, Ordering::SeqCst);
    }
}

/// Installs the volume-change signal on the main window (Windows only;
/// no-op elsewhere, where focus/refresh revalidation is the fallback).
pub(crate) fn install_volume_change_hook(hwnd: isize) {
    #[cfg(windows)]
    device_change::install(hwnd);
    #[cfg(not(windows))]
    let _ = hwnd;
}

fn location(kind: KnownLocationKind, path: PathBuf) -> Option<KnownLocation> {
    if !path.is_dir() {
        return None;
    }
    let uri = uri_from_local_path(&path).ok()?;
    let uri = uri.canonical_directory().ok()?;
    Some(KnownLocation {
        kind,
        uri: uri.as_str().to_string(),
    })
}

/// Drive letters present in a `GetLogicalDrives` bitmask (bit 0 = A:).
/// Pure so the mapping is testable on every platform.
pub(crate) fn windows_drive_letters(mask: u32) -> Vec<char> {
    (0..26u32)
        .filter(|i| mask & (1 << i) != 0)
        .map(|i| char::from(b'A' + i as u8))
        .collect()
}

#[cfg(windows)]
mod win {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::path::PathBuf;

    #[repr(C)]
    pub(super) struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    const fn guid(data1: u32, data2: u16, data3: u16, data4: [u8; 8]) -> Guid {
        Guid {
            data1,
            data2,
            data3,
            data4,
        }
    }

    // FOLDERID_* known-folder identifiers.
    pub(super) const PROFILE: Guid = guid(
        0x5E6C858F,
        0x0E22,
        0x4760,
        [0x9A, 0xFE, 0xEA, 0x33, 0x17, 0xB6, 0x71, 0x73],
    );
    pub(super) const DESKTOP: Guid = guid(
        0xB4BFCC3A,
        0xDB2C,
        0x424C,
        [0xB0, 0x29, 0x7F, 0xE9, 0x9A, 0x87, 0xC6, 0x41],
    );
    pub(super) const DOCUMENTS: Guid = guid(
        0xFDD39AD0,
        0x238F,
        0x46AF,
        [0xAD, 0xB4, 0x6C, 0x85, 0x48, 0x03, 0x69, 0xC7],
    );
    pub(super) const DOWNLOADS: Guid = guid(
        0x374DE290,
        0x123F,
        0x4565,
        [0x91, 0x64, 0x39, 0xC4, 0x92, 0x5E, 0x46, 0x7B],
    );
    pub(super) const PICTURES: Guid = guid(
        0x33E28130,
        0x4E1E,
        0x4676,
        [0x83, 0x5A, 0x98, 0x39, 0x5C, 0x3B, 0xC3, 0xBB],
    );
    pub(super) const MUSIC: Guid = guid(
        0x4BD8D571,
        0x6D19,
        0x48D3,
        [0xBE, 0x97, 0x42, 0x22, 0x20, 0x08, 0x0E, 0x43],
    );
    pub(super) const VIDEOS: Guid = guid(
        0x18989B1D,
        0x99B5,
        0x455B,
        [0x84, 0x1C, 0xAB, 0x7C, 0x74, 0xE4, 0xDD, 0xFC],
    );

    #[link(name = "kernel32")]
    extern "system" {
        fn GetLogicalDrives() -> u32;
        fn GetDriveTypeW(root: *const u16) -> u32;
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            free_for_caller: *mut u64,
            total: *mut u64,
            total_free: *mut u64,
        ) -> i32;
        fn GetVolumeInformationW(
            root: *const u16,
            volume_name: *mut u16,
            volume_name_size: u32,
            serial_number: *mut u32,
            max_component_len: *mut u32,
            fs_flags: *mut u32,
            fs_name: *mut u16,
            fs_name_size: u32,
        ) -> i32;
    }
    #[link(name = "shell32")]
    extern "system" {
        fn SHGetKnownFolderPath(
            id: *const Guid,
            flags: u32,
            token: *mut std::ffi::c_void,
            path: *mut *mut u16,
        ) -> i32;
    }
    #[link(name = "ole32")]
    extern "system" {
        fn CoTaskMemFree(ptr: *mut std::ffi::c_void);
    }

    pub(super) fn logical_drives_mask() -> u32 {
        std::panic::catch_unwind(|| unsafe { GetLogicalDrives() }).unwrap_or(0)
    }

    pub(super) fn known_folder(id: &Guid) -> Option<PathBuf> {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            let mut raw: *mut u16 = std::ptr::null_mut();
            let hr = SHGetKnownFolderPath(id, 0, std::ptr::null_mut(), &mut raw);
            if hr != 0 || raw.is_null() {
                return None;
            }
            let mut len = 0usize;
            while *raw.add(len) != 0 {
                len += 1;
            }
            let text = OsString::from_wide(std::slice::from_raw_parts(raw, len));
            CoTaskMemFree(raw as *mut std::ffi::c_void);
            Some(PathBuf::from(text))
        }))
        .ok()
        .flatten()
    }

    pub(super) const DRIVE_FIXED: u32 = 3;
    pub(super) const DRIVE_REMOTE: u32 = 4;
    pub(super) const DRIVE_RAMDISK: u32 = 6;

    pub(super) fn drive_type(root: &str) -> u32 {
        let wide: Vec<u16> = root.encode_utf16().chain([0]).collect();
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            GetDriveTypeW(wide.as_ptr())
        }))
        .unwrap_or(0)
    }

    pub(super) fn volume_label(root: &str) -> Option<String> {
        let wide: Vec<u16> = root.encode_utf16().chain([0]).collect();
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            let mut buf = [0u16; 261];
            let ok = GetVolumeInformationW(
                wide.as_ptr(),
                buf.as_mut_ptr(),
                buf.len() as u32,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                0,
            );
            if ok == 0 {
                return None;
            }
            let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
            (len > 0).then(|| {
                OsString::from_wide(&buf[..len])
                    .to_string_lossy()
                    .into_owned()
            })
        }))
        .ok()
        .flatten()
    }

    pub(super) fn disk_space(root: &str) -> (Option<u64>, Option<u64>) {
        let wide: Vec<u16> = root.encode_utf16().chain([0]).collect();
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| unsafe {
            let (mut free, mut total, mut total_free) = (0u64, 0u64, 0u64);
            let ok = GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, &mut total, &mut total_free);
            if ok == 0 {
                (None, None)
            } else {
                (Some(total), Some(free))
            }
        }))
        .unwrap_or((None, None))
    }
}

pub(crate) fn known_locations() -> Vec<KnownLocation> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        for (kind, id) in [
            (KnownLocationKind::Home, &win::PROFILE),
            (KnownLocationKind::Desktop, &win::DESKTOP),
            (KnownLocationKind::Documents, &win::DOCUMENTS),
            (KnownLocationKind::Downloads, &win::DOWNLOADS),
            (KnownLocationKind::Pictures, &win::PICTURES),
            (KnownLocationKind::Music, &win::MUSIC),
            (KnownLocationKind::Videos, &win::VIDEOS),
        ] {
            if let Some(found) = win::known_folder(id).and_then(|path| location(kind, path)) {
                out.push(found);
            }
        }
    }
    #[cfg(not(windows))]
    {
        if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
            for (kind, sub) in [
                (KnownLocationKind::Home, ""),
                (KnownLocationKind::Desktop, "Desktop"),
                (KnownLocationKind::Documents, "Documents"),
                (KnownLocationKind::Downloads, "Downloads"),
                (KnownLocationKind::Pictures, "Pictures"),
                (KnownLocationKind::Music, "Music"),
                (KnownLocationKind::Videos, "Videos"),
            ] {
                let path = if sub.is_empty() {
                    home.clone()
                } else {
                    home.join(sub)
                };
                if let Some(found) = location(kind, path) {
                    out.push(found);
                }
            }
        }
    }
    out.push(KnownLocation {
        kind: KnownLocationKind::ThisPc,
        uri: "disk://volumes/".to_string(),
    });
    out
}

/// Whether `path` sits on a fixed local drive (EXP-35 change notifications).
pub(crate) fn is_on_fixed_drive(path: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        drive_type_of(path) == Some(win::DRIVE_FIXED)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

/// Whether `path` is a network share or a mapped network drive (EXP-65).
/// Windows answers from its own drive table; the server is not contacted.
pub(crate) fn is_on_network(path: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        matches!(
            path.components().next(),
            Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..))
        ) || drive_type_of(path) == Some(win::DRIVE_REMOTE)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        false
    }
}

/// Type of the lettered drive `path` starts with.
#[cfg(windows)]
fn drive_type_of(path: &std::path::Path) -> Option<u32> {
    use std::path::{Component, Prefix};
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return None;
    };
    match prefix.kind() {
        Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
            Some(win::drive_type(&format!("{}:\\", char::from(letter))))
        }
        _ => None,
    }
}

pub(crate) fn volumes() -> Vec<VolumeInfo> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        for letter in windows_drive_letters(win::logical_drives_mask()) {
            let root = format!("{letter}:\\");
            let kind = win::drive_type(&root);
            // Only probe space and label on fast local drives so offline
            // network drives or empty removable media never stall explorer_locations().
            let (label, total_bytes, free_bytes) =
                if kind == win::DRIVE_FIXED || kind == win::DRIVE_RAMDISK {
                    let (total, free) = win::disk_space(&root);
                    (win::volume_label(&root), total, free)
                } else {
                    (None, None, None)
                };
            out.push(VolumeInfo {
                uri: format!("file:///{letter}:/"),
                label,
                total_bytes,
                free_bytes,
            });
        }
    }
    #[cfg(not(windows))]
    {
        let mut roots = vec![PathBuf::from("/")];
        #[cfg(target_os = "macos")]
        roots.push(PathBuf::from("/Volumes"));
        #[cfg(target_os = "linux")]
        {
            roots.push(PathBuf::from("/media"));
            roots.push(PathBuf::from("/mnt"));
        }
        for root in roots {
            if root == PathBuf::from("/") {
                if let Some(found) = location(KnownLocationKind::ThisPc, root) {
                    out.push(VolumeInfo {
                        uri: found.uri,
                        label: None,
                        total_bytes: None,
                        free_bytes: None,
                    });
                }
                continue;
            }
            if let Ok(entries) = std::fs::read_dir(&root) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if path.is_dir() {
                        if let Ok(uri) = uri_from_local_path(&path) {
                            if let Ok(uri) = uri.canonical_directory() {
                                out.push(VolumeInfo {
                                    uri: uri.as_str().to_string(),
                                    label: entry.file_name().to_str().map(str::to_string),
                                    total_bytes: None,
                                    free_bytes: None,
                                });
                            }
                        }
                    }
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drive_letters_come_from_the_mask() {
        assert_eq!(windows_drive_letters(0), Vec::<char>::new());
        assert_eq!(windows_drive_letters(0b101), vec!['A', 'C']);
        assert_eq!(windows_drive_letters(1 << 25), vec!['Z']);
    }

    #[cfg(windows)]
    #[test]
    fn network_locations_are_told_apart_without_contacting_them() {
        use omniview_core::ResourceUri;
        use omniview_vfs::uri_to_local_path;
        let started = std::time::Instant::now();
        // `.invalid` never resolves, so any lookup would show up as a delay.
        for raw in [
            "file://server.invalid/share/",
            "file://server.invalid/share/a/b.txt",
        ] {
            let path = uri_to_local_path(&ResourceUri::parse(raw).unwrap()).unwrap();
            assert!(is_on_network(&path), "{raw}");
            assert!(!is_on_fixed_drive(&path), "{raw}");
        }
        assert!(started.elapsed() < std::time::Duration::from_millis(500));
        let system = std::env::var("SystemRoot").unwrap();
        assert!(!is_on_network(std::path::Path::new(&system)));
        assert!(is_on_fixed_drive(std::path::Path::new(&system)));
    }

    #[test]
    fn locations_are_canonical_uris_without_bare_paths() {
        for loc in known_locations() {
            assert!(
                loc.uri.starts_with("file://") || loc.uri == "disk://volumes/",
                "{}",
                loc.uri
            );
            assert!(loc.uri.ends_with('/'));
        }
        for volume in volumes() {
            assert!(volume.uri.starts_with("file://"), "{}", volume.uri);
        }
    }
}
