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

#[cfg(windows)]
pub fn trash_local_paths(paths: &[PathBuf]) -> Result<TrashOutcome, AppError> {
    if paths.is_empty() {
        return Ok(TrashOutcome::Trashed);
    }
    let Some(mut from_buf) = encode_shfileop_from(paths) else {
        return Ok(TrashOutcome::Unsupported);
    };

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

    let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let mut op = ShFileOpStructW {
            hwnd: std::ptr::null_mut(),
            w_func: FO_DELETE,
            p_from: from_buf.as_mut_ptr(),
            p_to: std::ptr::null(),
            f_flags: FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT,
            f_any_operations_aborted: 0,
            h_name_mappings: std::ptr::null_mut(),
            lpsz_progress_title: std::ptr::null(),
        };
        let code = unsafe { SHFileOperationW(&mut op) };
        (code, op.f_any_operations_aborted)
    }));

    match res {
        Ok((0, 0)) => Ok(TrashOutcome::Trashed),
        Ok((0, _aborted)) => Ok(TrashOutcome::Unsupported),
        Ok((code, _)) if code == 0x78 || code == 0x79 || code == 0x05 => {
            Err(AppError::permission_denied("trash"))
        }
        Ok((code, _)) => Err(AppError::internal(format!("trash_failed_code_{code}"))),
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
}
