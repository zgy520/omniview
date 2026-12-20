//! Explorer spacebar quick-preview guard and opt-in Win32 hook / Shell COM probe (ADR-017).
//!
//! Default is strictly OFF. When disabled, zero hooks or background threads stay resident.
//! Core guard predicates are pure Rust so every safety invariant is unit-testable on any host.

use std::sync::{Arc, Mutex};

pub const EXPLORER_PREVIEW_PREF_KEY: &str = "explorer_space_preview_enabled";

const EXPLORER_WINDOW_CLASSES: &[&str] = &["CabinetWClass", "ExploreWClass", "Progman", "WorkerW"];

const BLOCKED_FOCUS_CLASSES: &[&str] = &[
    "Edit",
    "ComboBox",
    "ComboBoxEx32",
    "RichEdit",
    "RichEdit20W",
    "RichEdit50W",
    "SearchEditBox",
    "Address Band Root",
    "Breadcrumb Parent",
    "ToolbarWindow32",
];

const SUPPORTED_EXTENSIONS: &[&str] = &[
    "txt", "md", "markdown", "log", "json", "jsonl", "ndjson", "jsonc", "csv", "tsv", "xml",
    "yaml", "yml", "toml", "ini", "cfg", "rs", "ts", "tsx", "js", "jsx", "py", "go", "java", "c",
    "cpp", "h", "css", "html", "sql", "sh", "ps1", "png", "jpg", "jpeg", "webp", "bmp", "gif",
    "ico", "svg", "avif", "tif", "tiff", "psd", "psb", "cr2", "cr3", "nef", "nrw", "arw", "srf",
    "sr2", "dng", "orf", "rw2", "pef", "srw", "raf", "erf", "kdc", "dcs", "iiq", "3fr", "fff",
    "mos", "pdf", "epub", "docx", "xlsx", "xlsm", "xlsb", "xls", "ods", "pptx",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExplorerKeyContext<'a> {
    pub enabled: bool,
    pub is_space_key: bool,
    pub is_repeat: bool,
    pub ctrl: bool,
    pub alt: bool,
    pub win: bool,
    pub foreground_class: &'a str,
    pub focus_class: &'a str,
    pub selected_extensions: &'a [&'a str],
}

pub fn is_explorer_class(class_name: &str) -> bool {
    let trimmed = class_name.trim();
    EXPLORER_WINDOW_CLASSES
        .iter()
        .any(|cls| cls.eq_ignore_ascii_case(trimmed))
}

pub fn is_editable_focus_class(class_name: &str) -> bool {
    let trimmed = class_name.trim();
    if trimmed.is_empty() {
        return false;
    }
    BLOCKED_FOCUS_CLASSES
        .iter()
        .any(|cls| cls.eq_ignore_ascii_case(trimmed))
        || trimmed.to_ascii_lowercase().contains("edit")
}

pub fn is_supported_preview_extension(ext: &str) -> bool {
    let clean = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    SUPPORTED_EXTENSIONS.contains(&clean.as_str())
}

/// Evaluates all ADR-017 trigger guards before ever intercepting `Space`.
pub fn should_trigger_explorer_space(ctx: &ExplorerKeyContext<'_>) -> bool {
    if !ctx.enabled || !ctx.is_space_key || ctx.is_repeat || ctx.ctrl || ctx.alt || ctx.win {
        return false;
    }
    if !is_explorer_class(ctx.foreground_class) {
        return false;
    }
    if is_editable_focus_class(ctx.focus_class) {
        return false;
    }
    if ctx.selected_extensions.len() != 1 {
        return false;
    }
    is_supported_preview_extension(ctx.selected_extensions[0])
}

/// Delivers the preview URI plus the Explorer window handle to restore focus to.
pub type PreviewCallback = Arc<dyn Fn(String, isize) + Send + Sync>;

#[cfg(target_os = "windows")]
mod win32 {
    use super::*;
    use std::ffi::c_void;
    use std::path::PathBuf;
    use std::ptr::{null, null_mut};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::mpsc;

    const WH_KEYBOARD_LL: i32 = 13;
    const WM_KEYDOWN: usize = 0x0100;
    const WM_KEYUP: usize = 0x0101;
    const WM_SYSKEYDOWN: usize = 0x0104;
    const WM_SYSKEYUP: usize = 0x0105;
    const WM_APP_PROBE_SPACE: u32 = 0x8011;
    const WM_APP_QUIT: u32 = 0x8012;
    const PM_NOREMOVE: u32 = 0x0000;

    const VK_SPACE: u32 = 0x20;
    const VK_CONTROL: i32 = 0x11;
    const VK_MENU: i32 = 0x12;
    const VK_LWIN: i32 = 0x5B;
    const VK_RWIN: i32 = 0x5C;

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const CLSCTX_INPROC_SERVER: u32 = 0x1;
    const CLSCTX_LOCAL_SERVER: u32 = 0x4;
    const DISPATCH_METHOD: u16 = 0x1;
    const DISPATCH_PROPERTYGET: u16 = 0x2;
    const VT_EMPTY: u16 = 0;
    const VT_I4: u16 = 3;
    const VT_BSTR: u16 = 8;
    const VT_DISPATCH: u16 = 9;
    const VT_I8: u16 = 20;

    static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
    static SPACE_DOWN: AtomicBool = AtomicBool::new(false);

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    const IID_NULL: Guid = Guid {
        data1: 0,
        data2: 0,
        data3: 0,
        data4: [0; 8],
    };
    const IID_IDISPATCH: Guid = Guid {
        data1: 0x0002_0400,
        data2: 0x0000,
        data3: 0x0000,
        data4: [0xC0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x46],
    };
    const CLSID_SHELL_APPLICATION: Guid = Guid {
        data1: 0x1370_9620,
        data2: 0xC279,
        data3: 0x11CE,
        data4: [0xA4, 0x9E, 0x44, 0x45, 0x53, 0x54, 0x00, 0x00],
    };

    #[repr(C)]
    #[derive(Default)]
    struct Point {
        x: i32,
        y: i32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct Rect {
        left: i32,
        top: i32,
        right: i32,
        bottom: i32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct Msg {
        hwnd: *mut c_void,
        message: u32,
        w_param: usize,
        l_param: isize,
        time: u32,
        pt: Point,
        l_private: u32,
    }

    #[repr(C)]
    struct KbdLlHookStruct {
        vk_code: u32,
        scan_code: u32,
        flags: u32,
        time: u32,
        dw_extra_info: usize,
    }

    #[repr(C)]
    struct GuiThreadInfo {
        cb_size: u32,
        flags: u32,
        hwnd_active: *mut c_void,
        hwnd_focus: *mut c_void,
        hwnd_capture: *mut c_void,
        hwnd_menu_owner: *mut c_void,
        hwnd_move_size: *mut c_void,
        hwnd_caret: *mut c_void,
        rc_caret: Rect,
    }

    #[repr(C)]
    struct Variant {
        vt: u16,
        w_reserved1: u16,
        w_reserved2: u16,
        w_reserved3: u16,
        data: [u64; 2],
    }

    impl Variant {
        fn empty() -> Self {
            Self {
                vt: VT_EMPTY,
                w_reserved1: 0,
                w_reserved2: 0,
                w_reserved3: 0,
                data: [0; 2],
            }
        }
        fn from_i32(v: i32) -> Self {
            Self {
                vt: VT_I4,
                w_reserved1: 0,
                w_reserved2: 0,
                w_reserved3: 0,
                data: [v as u64, 0],
            }
        }
        fn as_i64(&self) -> Option<i64> {
            match self.vt {
                VT_I4 => Some((self.data[0] as i32) as i64),
                VT_I8 => Some(self.data[0] as i64),
                _ => None,
            }
        }
        fn as_dispatch(&self) -> *mut IDispatch {
            if self.vt == VT_DISPATCH {
                self.data[0] as *mut IDispatch
            } else {
                null_mut()
            }
        }
        fn take_bstr_string(&self) -> Option<String> {
            if self.vt != VT_BSTR {
                return None;
            }
            let bstr = self.data[0] as *const u16;
            if bstr.is_null() {
                return None;
            }
            unsafe {
                let len = SysStringLen(bstr) as usize;
                let slice = std::slice::from_raw_parts(bstr, len);
                Some(String::from_utf16_lossy(slice))
            }
        }
    }

    impl Drop for Variant {
        fn drop(&mut self) {
            unsafe {
                let _ = VariantClear(self);
            }
        }
    }

    #[repr(C)]
    struct DispParams {
        rgvarg: *mut Variant,
        rgdispid_named_args: *mut i32,
        c_args: u32,
        c_named_args: u32,
    }

    #[repr(C)]
    struct IDispatchVtbl {
        query_interface:
            unsafe extern "system" fn(*mut IDispatch, *const Guid, *mut *mut c_void) -> i32,
        add_ref: unsafe extern "system" fn(*mut IDispatch) -> u32,
        release: unsafe extern "system" fn(*mut IDispatch) -> u32,
        get_type_info_count: unsafe extern "system" fn(*mut IDispatch, *mut u32) -> i32,
        get_type_info: unsafe extern "system" fn(*mut IDispatch, u32, u32, *mut *mut c_void) -> i32,
        get_ids_of_names: unsafe extern "system" fn(
            *mut IDispatch,
            *const Guid,
            *const *const u16,
            u32,
            u32,
            *mut i32,
        ) -> i32,
        invoke: unsafe extern "system" fn(
            *mut IDispatch,
            i32,
            *const Guid,
            u32,
            u16,
            *mut DispParams,
            *mut Variant,
            *mut c_void,
            *mut u32,
        ) -> i32,
    }

    #[repr(C)]
    struct IDispatch {
        lp_vtbl: *const IDispatchVtbl,
    }

    struct DispatchPtr(*mut IDispatch);

    impl DispatchPtr {
        fn from_owned(ptr: *mut IDispatch) -> Option<Self> {
            if ptr.is_null() {
                None
            } else {
                Some(Self(ptr))
            }
        }

        fn disp_id(&self, name: &str) -> Option<i32> {
            let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
            let ptr = wide.as_ptr();
            let mut id = 0i32;
            let hr = unsafe {
                ((*(*self.0).lp_vtbl).get_ids_of_names)(self.0, &IID_NULL, &ptr, 1, 0, &mut id)
            };
            if hr >= 0 {
                Some(id)
            } else {
                None
            }
        }

        fn invoke(&self, name: &str, flags: u16, args: &mut [Variant]) -> Option<Variant> {
            let id = self.disp_id(name)?;
            let mut params = DispParams {
                rgvarg: if args.is_empty() {
                    null_mut()
                } else {
                    args.as_mut_ptr()
                },
                rgdispid_named_args: null_mut(),
                c_args: args.len() as u32,
                c_named_args: 0,
            };
            let mut result = Variant::empty();
            let hr = unsafe {
                ((*(*self.0).lp_vtbl).invoke)(
                    self.0,
                    id,
                    &IID_NULL,
                    0,
                    flags,
                    &mut params,
                    &mut result,
                    null_mut(),
                    null_mut(),
                )
            };
            if hr >= 0 {
                Some(result)
            } else {
                None
            }
        }

        fn take_dispatch_prop(&self, name: &str) -> Option<DispatchPtr> {
            let v = self.invoke(name, DISPATCH_PROPERTYGET | DISPATCH_METHOD, &mut [])?;
            let ptr = v.as_dispatch();
            if ptr.is_null() {
                return None;
            }
            unsafe {
                ((*(*ptr).lp_vtbl).add_ref)(ptr);
            }
            DispatchPtr::from_owned(ptr)
        }
    }

    impl Drop for DispatchPtr {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    ((*(*self.0).lp_vtbl).release)(self.0);
                }
            }
        }
    }

    struct ComGuard(bool);
    impl ComGuard {
        fn init_sta() -> Self {
            let hr = unsafe { CoInitializeEx(null(), COINIT_APARTMENTTHREADED) };
            Self(hr >= 0)
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                unsafe {
                    CoUninitialize();
                }
            }
        }
    }

    type HookProc = unsafe extern "system" fn(i32, usize, isize) -> isize;

    #[link(name = "user32")]
    extern "system" {
        fn SetWindowsHookExW(
            id_hook: i32,
            lpfn: HookProc,
            hmod: *mut c_void,
            dw_thread_id: u32,
        ) -> *mut c_void;
        fn UnhookWindowsHookEx(hhk: *mut c_void) -> i32;
        fn CallNextHookEx(hhk: *mut c_void, n_code: i32, w_param: usize, l_param: isize) -> isize;
        fn GetForegroundWindow() -> *mut c_void;
        fn GetClassNameW(hwnd: *mut c_void, lp_class_name: *mut u16, n_max_count: i32) -> i32;
        fn GetWindowThreadProcessId(hwnd: *mut c_void, lpdw_process_id: *mut u32) -> u32;
        fn GetGUIThreadInfo(id_thread: u32, pgui: *mut GuiThreadInfo) -> i32;
        fn GetAsyncKeyState(v_key: i32) -> i16;
        fn PeekMessageW(
            lp_msg: *mut Msg,
            hwnd: *mut c_void,
            w_msg_filter_min: u32,
            w_msg_filter_max: u32,
            w_remove_msg: u32,
        ) -> i32;
        fn GetMessageW(
            lp_msg: *mut Msg,
            hwnd: *mut c_void,
            w_msg_filter_min: u32,
            w_msg_filter_max: u32,
        ) -> i32;
        fn PostThreadMessageW(id_thread: u32, msg: u32, w_param: usize, l_param: isize) -> i32;
        fn IsWindow(hwnd: *mut c_void) -> i32;
        fn SetForegroundWindow(hwnd: *mut c_void) -> i32;
        fn BringWindowToTop(hwnd: *mut c_void) -> i32;
        fn AttachThreadInput(id_attach: u32, id_attach_to: u32, f_attach: i32) -> i32;
    }

    /// Best-effort focus restore to the Explorer window that triggered the
    /// preview. AttachThreadInput lifts the foreground lock for this call.
    pub(super) fn restore_foreground(hwnd: isize) -> bool {
        if hwnd == 0 {
            return false;
        }
        let target = hwnd as *mut c_void;
        unsafe {
            if IsWindow(target) == 0 {
                return false;
            }
            let fg = GetForegroundWindow();
            let fg_tid = if fg.is_null() {
                0
            } else {
                GetWindowThreadProcessId(fg, null_mut())
            };
            let target_tid = GetWindowThreadProcessId(target, null_mut());
            let attached = fg_tid != 0
                && target_tid != 0
                && fg_tid != target_tid
                && AttachThreadInput(fg_tid, target_tid, 1) != 0;
            let ok = SetForegroundWindow(target) != 0;
            if ok {
                let _ = BringWindowToTop(target);
            }
            if attached {
                let _ = AttachThreadInput(fg_tid, target_tid, 0);
            }
            ok
        }
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(pv_reserved: *const c_void, dw_co_init: u32) -> i32;
        fn CoUninitialize();
        fn CoCreateInstance(
            rclsid: *const Guid,
            p_unk_outer: *mut c_void,
            dw_cls_context: u32,
            riid: *const Guid,
            ppv: *mut *mut c_void,
        ) -> i32;
    }

    #[link(name = "oleaut32")]
    extern "system" {
        fn VariantClear(pvarg: *mut Variant) -> i32;
        fn SysStringLen(bstr: *const u16) -> u32;
    }

    fn window_class_name(hwnd: *mut c_void) -> String {
        if hwnd.is_null() {
            return String::new();
        }
        let mut buf = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if len <= 0 {
            String::new()
        } else {
            String::from_utf16_lossy(&buf[..len as usize])
        }
    }

    fn focused_control_class(fg_hwnd: *mut c_void) -> String {
        if fg_hwnd.is_null() {
            return String::new();
        }
        let tid = unsafe { GetWindowThreadProcessId(fg_hwnd, null_mut()) };
        if tid == 0 {
            return String::new();
        }
        let mut info = GuiThreadInfo {
            cb_size: std::mem::size_of::<GuiThreadInfo>() as u32,
            flags: 0,
            hwnd_active: null_mut(),
            hwnd_focus: null_mut(),
            hwnd_capture: null_mut(),
            hwnd_menu_owner: null_mut(),
            hwnd_move_size: null_mut(),
            hwnd_caret: null_mut(),
            rc_caret: Rect::default(),
        };
        if unsafe { GetGUIThreadInfo(tid, &mut info) } == 0 {
            return String::new();
        }
        window_class_name(info.hwnd_focus)
    }

    fn key_down(vk: i32) -> bool {
        (unsafe { GetAsyncKeyState(vk) } as u16) & 0x8000 != 0
    }

    unsafe extern "system" fn keyboard_proc(n_code: i32, w_param: usize, l_param: isize) -> isize {
        if n_code >= 0 && l_param != 0 {
            let kb = &*(l_param as *const KbdLlHookStruct);
            if kb.vk_code == VK_SPACE {
                if w_param == WM_KEYUP || w_param == WM_SYSKEYUP {
                    SPACE_DOWN.store(false, Ordering::Relaxed);
                } else if w_param == WM_KEYDOWN || w_param == WM_SYSKEYDOWN {
                    let was_down = SPACE_DOWN.swap(true, Ordering::Relaxed);
                    // Only treat as repeat if Space is physically still held; prevents a missed
                    // WM_KEYUP from silently swallowing the user's next single tap.
                    let is_repeat = was_down && key_down(VK_SPACE as i32);
                    if !is_repeat
                        && !key_down(VK_CONTROL)
                        && !key_down(VK_MENU)
                        && !key_down(VK_LWIN)
                        && !key_down(VK_RWIN)
                    {
                        let fg = GetForegroundWindow();
                        let fg_cls = window_class_name(fg);
                        if is_explorer_class(&fg_cls) {
                            let focus_cls = focused_control_class(fg);
                            if !is_editable_focus_class(&focus_cls) {
                                let tid = HOOK_THREAD_ID.load(Ordering::Acquire);
                                if tid != 0 {
                                    let _ =
                                        PostThreadMessageW(tid, WM_APP_PROBE_SPACE, fg as usize, 0);
                                }
                            }
                        }
                    }
                }
            }
        }
        CallNextHookEx(null_mut(), n_code, w_param, l_param)
    }

    /// Queries the single selected local file path from the Explorer window matching `fg_hwnd`
    /// using late-bound `Shell.Application` `IDispatch` COM (immutable Windows ABI).
    pub(super) fn query_explorer_single_selected_path(fg_hwnd: isize) -> Option<PathBuf> {
        let _com = ComGuard::init_sta();
        let mut raw: *mut c_void = null_mut();
        let hr = unsafe {
            CoCreateInstance(
                &CLSID_SHELL_APPLICATION,
                null_mut(),
                CLSCTX_INPROC_SERVER | CLSCTX_LOCAL_SERVER,
                &IID_IDISPATCH,
                &mut raw,
            )
        };
        if hr < 0 || raw.is_null() {
            return None;
        }
        let shell = DispatchPtr::from_owned(raw as *mut IDispatch)?;
        let windows = shell.take_dispatch_prop("Windows")?;
        let count = windows
            .invoke("Count", DISPATCH_PROPERTYGET | DISPATCH_METHOD, &mut [])?
            .as_i64()?;
        let mut selected = None;
        for idx in 0..count {
            let win_var = windows.invoke(
                "Item",
                DISPATCH_METHOD | DISPATCH_PROPERTYGET,
                &mut [Variant::from_i32(idx as i32)],
            )?;
            let win_ptr = win_var.as_dispatch();
            if win_ptr.is_null() {
                continue;
            }
            unsafe {
                ((*(*win_ptr).lp_vtbl).add_ref)(win_ptr);
            }
            let Some(win) = DispatchPtr::from_owned(win_ptr) else {
                continue;
            };
            let Some(hwnd_val) = win
                .invoke("HWND", DISPATCH_PROPERTYGET, &mut [])
                .and_then(|v| v.as_i64())
            else {
                continue;
            };
            if hwnd_val != fg_hwnd as i64 {
                continue;
            }
            let doc = win.take_dispatch_prop("Document")?;
            let items = doc.take_dispatch_prop("SelectedItems")?;
            let sel_count = items
                .invoke("Count", DISPATCH_PROPERTYGET | DISPATCH_METHOD, &mut [])?
                .as_i64()?;
            if sel_count == 0 {
                // On Windows 11 tabbed Explorer, multiple tabs share one frame HWND; keep scanning.
                continue;
            }
            if sel_count != 1 {
                return None;
            }
            let item_var = items.invoke(
                "Item",
                DISPATCH_METHOD | DISPATCH_PROPERTYGET,
                &mut [Variant::from_i32(0)],
            )?;
            let item_ptr = item_var.as_dispatch();
            if item_ptr.is_null() {
                return None;
            }
            unsafe {
                ((*(*item_ptr).lp_vtbl).add_ref)(item_ptr);
            }
            let item = DispatchPtr::from_owned(item_ptr)?;
            let path_str = item
                .invoke("Path", DISPATCH_PROPERTYGET, &mut [])?
                .take_bstr_string()?;
            let path = PathBuf::from(path_str);
            // Two selected tabs sharing a frame cannot be distinguished by HWND.
            // Do not open the first (possibly background) selection in that case.
            if selected.replace(path).is_some() {
                return None;
            }
        }
        selected.filter(|path| path.is_file())
    }

    /// Verifies `Shell.Application` instantiates via COM and enumerates Explorer windows cleanly.
    #[cfg(test)]
    pub(super) fn test_shell_windows_count() -> Result<i64, i32> {
        let _com = ComGuard::init_sta();
        let mut raw: *mut c_void = null_mut();
        let hr = unsafe {
            CoCreateInstance(
                &CLSID_SHELL_APPLICATION,
                null_mut(),
                CLSCTX_INPROC_SERVER | CLSCTX_LOCAL_SERVER,
                &IID_IDISPATCH,
                &mut raw,
            )
        };
        if hr < 0 || raw.is_null() {
            return Err(hr);
        }
        let shell = DispatchPtr::from_owned(raw as *mut IDispatch).ok_or(-1)?;
        let windows = shell.take_dispatch_prop("Windows").ok_or(-2)?;
        windows
            .invoke("Count", DISPATCH_PROPERTYGET | DISPATCH_METHOD, &mut [])
            .and_then(|v| v.as_i64())
            .ok_or(-3)
    }

    #[derive(Default)]
    struct ProbeQueue {
        // One pending slot, with a generation fence for work already inside Shell COM.
        pending: Mutex<Option<(u64, isize)>>,
        generation: std::sync::atomic::AtomicU64,
        stopped: AtomicBool,
    }

    impl ProbeQueue {
        fn push(&self, hwnd: isize) {
            let seq = self.generation.fetch_add(1, Ordering::AcqRel) + 1;
            *self.pending.lock().unwrap_or_else(|p| p.into_inner()) = Some((seq, hwnd));
        }
        fn current(&self, seq: u64) -> bool {
            !self.stopped.load(Ordering::Acquire) && self.generation.load(Ordering::Acquire) == seq
        }
    }

    #[test]
    fn newer_selection_and_stop_invalidate_inflight_probes() {
        let queue = ProbeQueue::default();
        queue.push(1);
        queue.push(2);
        assert!(!queue.current(1));
        assert!(queue.current(2));
        assert_eq!(queue.pending.lock().unwrap().take(), Some((2, 2)));
        queue.stopped.store(true, Ordering::Release);
        assert!(!queue.current(2));
    }

    pub(super) struct HookHandle {
        thread_id: u32,
        join: std::thread::JoinHandle<()>,
    }

    impl HookHandle {
        pub(super) fn spawn(on_preview: PreviewCallback) -> Option<Self> {
            let (ready_tx, ready_rx) = mpsc::sync_channel::<u32>(1);
            let (signal, events) = mpsc::sync_channel::<()>(1);
            let probes = Arc::new(ProbeQueue::default());
            let queue = Arc::clone(&probes);
            // Never run COM, retry sleeps or filesystem queries on the low-level hook loop.
            std::thread::Builder::new()
                .name("ov-explorer-probe".into())
                .spawn(move || {
                    while events.recv().is_ok() {
                        let Some((seq, fg_hwnd)) = queue
                            .pending
                            .lock()
                            .unwrap_or_else(|p| p.into_inner())
                            .take()
                        else {
                            continue;
                        };
                        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            if !queue.current(seq)
                                || unsafe { GetForegroundWindow() } as isize != fg_hwnd
                            {
                                return;
                            }
                            let mut path = query_explorer_single_selected_path(fg_hwnd);
                            if path.is_none() {
                                // Give Explorer a brief moment to commit selection if Space was
                                // pressed on a focused-but-unselected item.
                                std::thread::sleep(std::time::Duration::from_millis(35));
                                path = query_explorer_single_selected_path(fg_hwnd);
                            }
                            if let Some(path) = path {
                                let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
                                let exts = [ext];
                                let fg_cls = window_class_name(fg_hwnd as *mut c_void);
                                let focus_cls = focused_control_class(fg_hwnd as *mut c_void);
                                let ctx = ExplorerKeyContext {
                                    enabled: true,
                                    is_space_key: true,
                                    is_repeat: false,
                                    ctrl: key_down(VK_CONTROL),
                                    alt: key_down(VK_MENU),
                                    win: key_down(VK_LWIN) || key_down(VK_RWIN),
                                    foreground_class: &fg_cls,
                                    focus_class: &focus_cls,
                                    selected_extensions: &exts,
                                };
                                if should_trigger_explorer_space(&ctx) {
                                    if let Ok(uri) = omniview_vfs::uri_from_local_path(&path) {
                                        if queue.current(seq)
                                            && unsafe { GetForegroundWindow() } as isize == fg_hwnd
                                        {
                                            on_preview(uri.as_str().to_string(), fg_hwnd);
                                        }
                                    }
                                }
                            }
                        }));
                    }
                })
                .ok()?;
            let join = std::thread::Builder::new()
                .name("ov-explorer-preview".to_string())
                .spawn(move || {
                    let tid = unsafe { GetCurrentThreadId() };
                    HOOK_THREAD_ID.store(tid, Ordering::Release);
                    let mut msg = Msg::default();
                    unsafe {
                        PeekMessageW(&mut msg, null_mut(), 0, 0, PM_NOREMOVE);
                    }
                    let hook =
                        unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, keyboard_proc, null_mut(), 0) };
                    let _ = ready_tx.send(if hook.is_null() { 0 } else { tid });
                    if hook.is_null() {
                        HOOK_THREAD_ID.store(0, Ordering::Release);
                        return;
                    }
                    while unsafe { GetMessageW(&mut msg, null_mut(), 0, 0) } > 0 {
                        if msg.message == WM_APP_QUIT {
                            break;
                        }
                        if msg.message == WM_APP_PROBE_SPACE {
                            let fg_hwnd = msg.w_param as isize;
                            probes.push(fg_hwnd);
                            let _ = signal.try_send(());
                        }
                    }
                    probes.stopped.store(true, Ordering::Release);
                    unsafe {
                        let _ = UnhookWindowsHookEx(hook);
                    }
                    SPACE_DOWN.store(false, Ordering::Relaxed);
                    HOOK_THREAD_ID.store(0, Ordering::Release);
                })
                .ok()?;
            match ready_rx.recv() {
                Ok(tid) if tid != 0 => Some(Self {
                    thread_id: tid,
                    join,
                }),
                _ => {
                    let _ = join.join();
                    None
                }
            }
        }

        pub(super) fn stop(self) {
            unsafe {
                let _ = PostThreadMessageW(self.thread_id, WM_APP_QUIT, 0, 0);
            }
            let _ = self.join.join();
        }
    }
}

/// Opt-in lifecycle holder for Explorer spacebar quick preview.
/// Defaults to disabled (`false`): zero hooks or background threads stay resident when off.
#[derive(Clone)]
pub struct ExplorerPreviewManager {
    inner: Arc<Mutex<ExplorerPreviewInner>>,
    last_explorer_hwnd: Arc<std::sync::atomic::AtomicIsize>,
}

struct ExplorerPreviewInner {
    enabled: bool,
    on_preview: Option<PreviewCallback>,
    #[cfg(target_os = "windows")]
    hook: Option<win32::HookHandle>,
}

impl Default for ExplorerPreviewManager {
    fn default() -> Self {
        Self::new()
    }
}

impl ExplorerPreviewManager {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(ExplorerPreviewInner {
                enabled: false,
                on_preview: None,
                #[cfg(target_os = "windows")]
                hook: None,
            })),
            last_explorer_hwnd: Arc::new(std::sync::atomic::AtomicIsize::new(0)),
        }
    }

    pub fn set_callback(&self, cb: PreviewCallback) {
        let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.on_preview = Some(cb);
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_enabled(&self) -> bool {
        let guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
        guard.enabled
    }

    pub fn set_enabled(&self, enabled: bool) {
        #[cfg(target_os = "windows")]
        let to_stop = {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.enabled = enabled;
            if enabled {
                if guard.hook.is_none() {
                    if let Some(cb) = guard.on_preview.clone() {
                        guard.hook = win32::HookHandle::spawn(cb);
                    }
                }
                None
            } else {
                guard.hook.take()
            }
        };
        #[cfg(target_os = "windows")]
        if let Some(handle) = to_stop {
            handle.stop();
        }
        #[cfg(not(target_os = "windows"))]
        {
            let mut guard = self.inner.lock().unwrap_or_else(|p| p.into_inner());
            guard.enabled = enabled;
        }
    }

    pub fn shutdown(&self) {
        self.set_enabled(false);
    }

    /// Records the Explorer window a preview came from (focus restore target).
    pub fn note_explorer_hwnd(&self, hwnd: isize) {
        self.last_explorer_hwnd
            .store(hwnd, std::sync::atomic::Ordering::Release);
    }

    /// Restores focus to the recorded Explorer window. False when there is
    /// no live target (non-Windows, window gone, or foreground lock held).
    pub fn restore_explorer_focus(&self) -> bool {
        let hwnd = self
            .last_explorer_hwnd
            .load(std::sync::atomic::Ordering::Acquire);
        #[cfg(target_os = "windows")]
        {
            win32::restore_foreground(hwnd)
        }
        #[cfg(not(target_os = "windows"))]
        {
            let _ = hwnd;
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn valid_ctx<'a>(exts: &'a [&'a str]) -> ExplorerKeyContext<'a> {
        ExplorerKeyContext {
            enabled: true,
            is_space_key: true,
            is_repeat: false,
            ctrl: false,
            alt: false,
            win: false,
            foreground_class: "CabinetWClass",
            focus_class: "DirectUIHWND",
            selected_extensions: exts,
        }
    }

    #[test]
    fn allows_only_clean_single_supported_explorer_selection() {
        assert!(should_trigger_explorer_space(&valid_ctx(&["pdf"])));
        assert!(should_trigger_explorer_space(&valid_ctx(&[".JPG"])));
        assert!(should_trigger_explorer_space(&valid_ctx(&["md"])));

        // Disabled by default blocks trigger.
        let mut disabled = valid_ctx(&["pdf"]);
        disabled.enabled = false;
        assert!(!should_trigger_explorer_space(&disabled));

        // Rename / address bar / search input boxes never trigger.
        for focus in [
            "Edit",
            "ComboBox",
            "SearchEditBox",
            "RichEdit20W",
            "ToolbarWindow32",
        ] {
            let mut c = valid_ctx(&["pdf"]);
            c.focus_class = focus;
            assert!(
                !should_trigger_explorer_space(&c),
                "must block focus {focus}"
            );
        }

        // Non-Explorer windows never trigger.
        let mut chrome = valid_ctx(&["pdf"]);
        chrome.foreground_class = "Chrome_WidgetWin_1";
        assert!(!should_trigger_explorer_space(&chrome));

        // Modifiers, repeats, multi-select, and unsupported formats never trigger.
        let mut ctrl = valid_ctx(&["pdf"]);
        ctrl.ctrl = true;
        assert!(!should_trigger_explorer_space(&ctrl));

        let mut rep = valid_ctx(&["pdf"]);
        rep.is_repeat = true;
        assert!(!should_trigger_explorer_space(&rep));

        assert!(!should_trigger_explorer_space(&valid_ctx(&["pdf", "txt"])));
        assert!(!should_trigger_explorer_space(&valid_ctx(&[])));
        assert!(!should_trigger_explorer_space(&valid_ctx(&["exe"])));
    }

    #[test]
    fn manager_defaults_off_and_shuts_down_cleanly() {
        let mgr = ExplorerPreviewManager::new();
        assert!(!mgr.is_enabled());
        mgr.set_enabled(true);
        assert!(mgr.is_enabled());
        mgr.shutdown();
        assert!(!mgr.is_enabled());
        mgr.note_explorer_hwnd(0);
        assert!(!mgr.restore_explorer_focus());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn shell_com_probe_returns_none_safely_for_invalid_hwnd() {
        let count = win32::test_shell_windows_count()
            .expect("Shell.Application COM must instantiate and expose Windows().Count");
        assert!(count >= 0);
        assert!(win32::query_explorer_single_selected_path(0).is_none());
    }
}
