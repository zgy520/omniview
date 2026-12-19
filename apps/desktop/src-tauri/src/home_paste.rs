//! One-shot transfer for an explicit Ctrl+V on the native Windows home.
//! No clipboard data is read at startup or retained across a clipboard change.
use omniview_core::AppError;

#[tauri::command]
pub(crate) async fn take_home_paste(
    window: tauri::Window,
) -> Result<tauri::ipc::Response, AppError> {
    if window.label() != crate::state::MAIN_WINDOW_LABEL {
        return Err(AppError::internal("unauthorized_window"));
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(windows::take)
            .await
            .map(tauri::ipc::Response::new)
            .map_err(|_| AppError::internal("home_paste_failed"))
    }
    #[cfg(not(windows))]
    Err(AppError::unsupported_format())
}

#[cfg(windows)]
pub(crate) use windows::{clear, pending, remember_gesture};

#[cfg(windows)]
mod windows {
    use omniview_vfs::{MAX_MEMORY_IMAGE_BYTES, MAX_MEMORY_TEXT_BYTES};
    use std::ffi::c_void;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    const FAILED: u8 = 0;
    const TEXT: u8 = 1;
    const PNG: u8 = 2;
    const BMP: u8 = 3;
    const TOO_LARGE: u8 = 4;
    const UNSUPPORTED: u8 = 5;
    static GESTURE: Mutex<Option<(u32, Instant)>> = Mutex::new(None);

    #[link(name = "user32")]
    extern "system" {
        fn GetClipboardSequenceNumber() -> u32;
        fn RegisterClipboardFormatW(name: *const u16) -> u32;
        fn OpenClipboard(hwnd: *mut c_void) -> i32;
        fn CloseClipboard() -> i32;
        fn GetClipboardData(format: u32) -> *mut c_void;
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalSize(mem: *mut c_void) -> usize;
        fn GlobalLock(mem: *mut c_void) -> *mut c_void;
        fn GlobalUnlock(mem: *mut c_void) -> i32;
    }

    pub(crate) fn remember_gesture() {
        *GESTURE.lock().unwrap_or_else(|e| e.into_inner()) =
            Some((unsafe { GetClipboardSequenceNumber() }, Instant::now()));
    }

    pub(crate) fn pending() -> bool {
        GESTURE.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    pub(crate) fn clear() {
        GESTURE.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    struct Clipboard;
    impl Drop for Clipboard {
        fn drop(&mut self) {
            unsafe {
                CloseClipboard();
            }
        }
    }
    struct Locked(*mut c_void);
    impl Drop for Locked {
        fn drop(&mut self) {
            unsafe {
                GlobalUnlock(self.0);
            }
        }
    }

    pub(super) fn take() -> Vec<u8> {
        let Some((seq, when)) = GESTURE.lock().unwrap_or_else(|e| e.into_inner()).take() else {
            return vec![FAILED];
        };
        if seq == 0 || when.elapsed() > Duration::from_secs(30) {
            return vec![FAILED];
        }
        // SAFETY: only HGLOBAL-backed formats are requested. The clipboard
        // stays open and the handle stays locked throughout the bounded copy.
        unsafe {
            if OpenClipboard(std::ptr::null_mut()) == 0 {
                return vec![FAILED];
            }
            let _clipboard = Clipboard;
            if GetClipboardSequenceNumber() != seq {
                return vec![FAILED];
            }
            let png = RegisterClipboardFormatW([80, 78, 71, 0].as_ptr());
            for (format, tag) in [(png, PNG), (8, BMP), (13, TEXT)] {
                if format == 0 {
                    continue;
                }
                let mem = GetClipboardData(format);
                if mem.is_null() {
                    continue;
                }
                let len = GlobalSize(mem);
                if len == 0 {
                    continue;
                }
                if len > MAX_MEMORY_IMAGE_BYTES + 2 {
                    return vec![TOO_LARGE];
                }
                let ptr = GlobalLock(mem);
                if ptr.is_null() {
                    return vec![FAILED];
                }
                let _locked = Locked(mem);
                return frame(tag, std::slice::from_raw_parts(ptr.cast::<u8>(), len));
            }
        }
        vec![UNSUPPORTED]
    }

    fn frame(tag: u8, data: &[u8]) -> Vec<u8> {
        let mut result = vec![tag];
        if tag == TEXT {
            let units = data
                .as_chunks::<2>()
                .0
                .iter()
                .copied()
                .map(u16::from_le_bytes)
                .take_while(|&v| v != 0);
            for ch in char::decode_utf16(units) {
                let mut buf = [0; 4];
                let bytes = ch
                    .unwrap_or(char::REPLACEMENT_CHARACTER)
                    .encode_utf8(&mut buf)
                    .as_bytes();
                if result.len() - 1 + bytes.len() > MAX_MEMORY_TEXT_BYTES {
                    return vec![TOO_LARGE];
                }
                result.extend_from_slice(bytes);
            }
            return result;
        }
        if tag == BMP {
            // CF_DIB lacks the 14-byte BITMAPFILEHEADER.
            if data.len() < 40 {
                return vec![UNSUPPORTED];
            }
            let field =
                |i: usize| u32::from_le_bytes([data[i], data[i + 1], data[i + 2], data[i + 3]]);
            let header = field(0) as usize;
            if !matches!(header, 40 | 52 | 56 | 108 | 124) {
                return vec![UNSUPPORTED];
            }
            let bits = u16::from_le_bytes([data[14], data[15]]);
            let used = field(32) as usize;
            let palette = if used == 0 && bits <= 8 {
                1usize << bits
            } else {
                used
            };
            let masks = if header == 40 && field(16) == 3 {
                12
            } else {
                0
            };
            let offset = header + masks + 4 * palette;
            if offset >= data.len() {
                return vec![UNSUPPORTED];
            }
            result.extend_from_slice(b"BM");
            result.extend_from_slice(&((data.len() + 14) as u32).to_le_bytes());
            result.extend_from_slice(&[0; 4]);
            result.extend_from_slice(&((offset + 14) as u32).to_le_bytes());
        }
        if result.len() - 1 + data.len() > MAX_MEMORY_IMAGE_BYTES {
            return vec![TOO_LARGE];
        }
        result.extend_from_slice(data);
        result
    }

    #[test]
    fn scoped_clipboard_frames_preserve_unicode_and_bitmap_offsets() {
        let text: Vec<u8> = "A中😀\0ignore"
            .encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect();
        assert_eq!(&frame(TEXT, &text)[1..], "A中😀".as_bytes());
        let mut dib = [0; 44];
        dib[0] = 40;
        dib[14] = 32;
        let bytes = frame(BMP, &dib);
        assert_eq!(&bytes[1..3], b"BM");
        assert_eq!(bytes[11], 54);
        assert_eq!(frame(BMP, &dib[..39]), [UNSUPPORTED]);
        assert_eq!(frame(PNG, &[1, 2, 3]), [PNG, 1, 2, 3]);
        assert_eq!(take(), [FAILED]);
    }
}
