//! Platform Recycle Bin / Trash bridge for Windows desktop shell (ADR-023).
//! Zero external crate dependencies: uses `shell32!SHFileOperationW` inside `catch_unwind`.

use omniview_core::{AppError, TrashOutcome};
use std::path::PathBuf;

/// Encodes local paths into the double-NUL-terminated UTF-16 buffer required by
/// `SHFILEOPSTRUCTW.pFrom`. Strips `\\?\` only when the resulting path stays below
/// `MAX_PATH` (260 UTF-16 units); rejects paths `>= 260` units or containing embedded
/// NULs by returning `None` so callers fall back to `TrashOutcome::Unsupported`.
pub fn encode_shfileop_from(paths: &[PathBuf]) -> Option<Vec<u16>> {
    if paths.is_empty() {
        return None;
    }
    #[cfg(windows)]
    use std::os::windows::ffi::OsStrExt;

    let mut out: Vec<u16> = Vec::new();
    for path in paths {
        let raw_text = path.to_string_lossy();
        let normalized = if let Some(rest) = raw_text.strip_prefix(r"\\?\") {
            if rest.starts_with(r"UNC\") {
                return None;
            }
            rest
        } else {
            raw_text.as_ref()
        };
        #[cfg(windows)]
        let units: Vec<u16> = std::ffi::OsStr::new(normalized).encode_wide().collect();
        #[cfg(not(windows))]
        let units: Vec<u16> = normalized.encode_utf16().collect();

        if units.is_empty() || units.len() >= 260 || units.contains(&0) {
            return None;
        }
        out.extend_from_slice(&units);
        out.push(0);
    }
    out.push(0);
    Some(out)
}

/// Extracts the DOS drive root (e.g. `C:\`) for fixed-volume Recycle Bin checks.
/// Returns `None` for UNC paths, relative paths, or malformed prefixes.
pub fn drive_root_for_recycle_check(path: &std::path::Path) -> Option<String> {
    let raw_text = path.to_string_lossy();
    let normalized = if let Some(rest) = raw_text.strip_prefix(r"\\?\") {
        if rest.starts_with(r"UNC\") {
            return None;
        }
        rest
    } else if raw_text.starts_with(r"\\") {
        return None;
    } else {
        raw_text.as_ref()
    };
    let bytes = normalized.as_bytes();
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
    {
        let letter = (bytes[0] as char).to_ascii_uppercase();
        return Some(format!("{letter}:\\"));
    }
    None
}

#[cfg(windows)]
fn is_drive_recycle_bin_supported(root: &str) -> bool {
    #[repr(C)]
    struct ShQueryRbInfo {
        cb_size: u32,
        i64_size: i64,
        i64_num_items: i64,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetDriveTypeW(lp_root_path_name: *const u16) -> u32;
        fn GetVolumeNameForVolumeMountPointW(
            lpsz_volume_mount_point: *const u16,
            lpsz_volume_name: *mut u16,
            cch_buffer_length: u32,
        ) -> i32;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: *mut std::ffi::c_void,
            lp_sub_key: *const u16,
            lp_value: *const u16,
            dw_flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut u8,
            pcb_data: *mut u32,
        ) -> i32;
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHQueryRecycleBinW(
            psz_root_path: *const u16,
            p_sh_query_rb_info: *mut ShQueryRbInfo,
        ) -> i32;
    }

    const DRIVE_FIXED: u32 = 3;
    const HKEY_CURRENT_USER: *mut std::ffi::c_void =
        0x80000001u32 as usize as *mut std::ffi::c_void;
    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;

    let mut root_w: Vec<u16> = root.encode_utf16().collect();
    root_w.push(0);

    let ok = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let drive_type = unsafe { GetDriveTypeW(root_w.as_ptr()) };
        if drive_type != DRIVE_FIXED {
            return false;
        }
        // Pre-check NukeOnDelete so FOF_WANTNUKEWARNING never opens a blocking dialog
        // on a headless background thread when the user disabled Recycle Bin for this volume.
        let mut vol_buf = [0u16; 64];
        if unsafe {
            GetVolumeNameForVolumeMountPointW(
                root_w.as_ptr(),
                vol_buf.as_mut_ptr(),
                vol_buf.len() as u32,
            )
        } != 0
        {
            let vol_len = vol_buf
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(vol_buf.len());
            let vol_name = String::from_utf16_lossy(&vol_buf[..vol_len]);
            if let (Some(start), Some(end)) = (vol_name.find('{'), vol_name.find('}')) {
                if start < end {
                    let guid = &vol_name[start..=end];
                    let sub_key: Vec<u16> = format!(
                        r"Software\Microsoft\Windows\CurrentVersion\Explorer\BitBucket\Volume\{guid}"
                    )
                    .encode_utf16()
                    .chain(std::iter::once(0))
                    .collect();
                    let val_name: Vec<u16> = "NukeOnDelete"
                        .encode_utf16()
                        .chain(std::iter::once(0))
                        .collect();
                    let mut nuke: u32 = 0;
                    let mut size: u32 = std::mem::size_of::<u32>() as u32;
                    let status = unsafe {
                        RegGetValueW(
                            HKEY_CURRENT_USER,
                            sub_key.as_ptr(),
                            val_name.as_ptr(),
                            RRF_RT_REG_DWORD,
                            std::ptr::null_mut(),
                            (&mut nuke as *mut u32).cast::<u8>(),
                            &mut size,
                        )
                    };
                    if status == 0 && nuke != 0 {
                        return false;
                    }
                }
            }
        }
        let mut info = ShQueryRbInfo {
            cb_size: std::mem::size_of::<ShQueryRbInfo>() as u32,
            i64_size: 0,
            i64_num_items: 0,
        };
        let hr = unsafe { SHQueryRecycleBinW(root_w.as_ptr(), &mut info) };
        hr == 0
    }));
    matches!(ok, Ok(true))
}

#[cfg(windows)]
pub fn trash_local_paths(paths: &[PathBuf]) -> Result<TrashOutcome, AppError> {
    if paths.is_empty() {
        return Ok(TrashOutcome::Trashed);
    }
    let Some(mut from_buf) = encode_shfileop_from(paths) else {
        return Ok(TrashOutcome::Unsupported);
    };
    // Verify every target sits on a fixed volume with an active Recycle Bin so
    // removable/network/disabled-bin volumes never silently permanently delete.
    let mut checked_roots: Vec<String> = Vec::new();
    for path in paths {
        let Some(root) = drive_root_for_recycle_check(path) else {
            return Ok(TrashOutcome::Unsupported);
        };
        if !checked_roots.iter().any(|r| r == &root) {
            if !is_drive_recycle_bin_supported(&root) {
                return Ok(TrashOutcome::Unsupported);
            }
            checked_roots.push(root);
        }
    }

    #[repr(C)]
    struct ShFileOpStructW {
        hwnd: *mut std::ffi::c_void,
        w_func: u32,
        p_from: *const u16,
        p_to: *const u16,
        f_flags: u16,
        f_any_operations_aborted: i32,
        h_name_mappings: *mut std::ffi::c_void,
        lpsz_progress_title: *const u16,
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHFileOperationW(lp_file_op: *mut ShFileOpStructW) -> i32;
    }

    const FO_DELETE: u32 = 3;
    const FOF_SILENT: u16 = 0x0004;
    const FOF_NOCONFIRMATION: u16 = 0x0010;
    const FOF_ALLOWUNDO: u16 = 0x0040;
    const FOF_NOERRORUI: u16 = 0x0400;
    // Overrides FOF_NOCONFIRMATION if Windows would permanently destroy items (e.g. bin full/disabled).
    const FOF_WANTNUKEWARNING: u16 = 0x4000;

    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut op = ShFileOpStructW {
            hwnd: std::ptr::null_mut(),
            w_func: FO_DELETE,
            p_from: from_buf.as_mut_ptr(),
            p_to: std::ptr::null(),
            f_flags: FOF_ALLOWUNDO
                | FOF_NOCONFIRMATION
                | FOF_NOERRORUI
                | FOF_SILENT
                | FOF_WANTNUKEWARNING,
            f_any_operations_aborted: 0,
            h_name_mappings: std::ptr::null_mut(),
            lpsz_progress_title: std::ptr::null(),
        };
        let code = unsafe { SHFileOperationW(&mut op) };
        (code, op.f_any_operations_aborted)
    }));

    match res {
        Ok((0, 0)) => Ok(TrashOutcome::Trashed),
        Ok((0, _aborted)) => Err(AppError::operation_cancelled()),
        Ok((0x20, _)) => {
            if paths.len() > 1 {
                let trashed = paths
                    .iter()
                    .filter(|p| std::fs::symlink_metadata(p).is_err())
                    .count();
                if trashed > 0 {
                    return Ok(TrashOutcome::PartiallyTrashed {
                        trashed,
                        failed: paths.len().saturating_sub(trashed),
                    });
                }
            }
            Err(AppError::sharing_violation("trash"))
        }
        Ok((code, _)) if code == 0x78 || code == 0x79 || code == 0x05 => {
            Err(AppError::permission_denied("trash"))
        }
        Ok((code, _)) => {
            if paths.len() > 1 {
                let trashed = paths
                    .iter()
                    .filter(|p| std::fs::symlink_metadata(p).is_err())
                    .count();
                if trashed > 0 {
                    return Ok(TrashOutcome::PartiallyTrashed {
                        trashed,
                        failed: paths.len().saturating_sub(trashed),
                    });
                }
            }
            Err(AppError::internal(format!("trash_failed_code_{code}")))
        }
        Err(_) => Err(AppError::internal("trash_panic")),
    }
}

#[cfg(not(windows))]
pub fn trash_local_paths(paths: &[PathBuf]) -> Result<TrashOutcome, AppError> {
    if paths.is_empty() {
        return Ok(TrashOutcome::Trashed);
    }
    Ok(TrashOutcome::Unsupported)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encode_shfileop_from_encodes_double_nul_and_strips_verbatim_prefix() {
        let paths = vec![
            PathBuf::from(r"\\?\C:\Temp\alpha.txt"),
            PathBuf::from(r"C:\Temp\beta.txt"),
        ];
        let encoded = encode_shfileop_from(&paths).expect("valid short paths");
        assert_eq!(encoded.last().copied(), Some(0));
        assert_eq!(encoded.get(encoded.len() - 2).copied(), Some(0));
        let decoded = String::from_utf16(&encoded[..encoded.len() - 2]).unwrap();
        assert_eq!(decoded, "C:\\Temp\\alpha.txt\0C:\\Temp\\beta.txt");
    }

    #[test]
    fn encode_shfileop_from_rejects_empty_long_and_embedded_nul_paths() {
        assert!(encode_shfileop_from(&[]).is_none());

        let long = format!(r"C:\{}", "a".repeat(260));
        assert!(encode_shfileop_from(&[PathBuf::from(long)]).is_none());

        let nul_path = PathBuf::from("C:\\Temp\\bad\0name.txt");
        assert!(encode_shfileop_from(&[nul_path]).is_none());
    }

    #[test]
    fn empty_slice_is_noop() {
        assert_eq!(trash_local_paths(&[]).unwrap(), TrashOutcome::Trashed);
    }

    /// Leaves one empty junction in the real Recycle Bin, so it only runs on request.
    #[cfg(windows)]
    #[test]
    #[ignore = "uses the real Recycle Bin"]
    fn trashing_a_junction_keeps_its_target() {
        let dir = std::env::temp_dir().join(format!("omniview_trash_link_{}", std::process::id()));
        let (target, link) = (dir.join("target"), dir.join("link"));
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("precious.txt"), b"keep-me").unwrap();
        let status = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&target)
            .status()
            .unwrap();
        assert!(status.success());

        assert_eq!(
            trash_local_paths(std::slice::from_ref(&link)).unwrap(),
            TrashOutcome::Trashed
        );
        assert!(std::fs::symlink_metadata(&link).is_err());
        assert_eq!(
            std::fs::read(target.join("precious.txt")).unwrap(),
            b"keep-me"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn drive_root_for_recycle_check_parses_dos_and_rejects_unc_or_relative() {
        assert_eq!(
            drive_root_for_recycle_check(std::path::Path::new(r"\\?\c:\Temp\a.txt")).as_deref(),
            Some("C:\\")
        );
        assert_eq!(
            drive_root_for_recycle_check(std::path::Path::new(r"D:/Docs/report.md")).as_deref(),
            Some("D:\\")
        );
        assert!(
            drive_root_for_recycle_check(std::path::Path::new(r"\\server\share\a.txt")).is_none()
        );
        assert!(
            drive_root_for_recycle_check(std::path::Path::new(r"\\?\UNC\server\share\a.txt"))
                .is_none()
        );
        assert!(drive_root_for_recycle_check(std::path::Path::new(r"relative\a.txt")).is_none());
    }
}
