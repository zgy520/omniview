use serde::Serialize;
use std::sync::{Arc, Mutex};

/// Standard default preset offered when opting into the system-wide snapshot hotkey.
#[cfg_attr(not(any(test, feature = "ipc-contract")), allow(dead_code))]
pub const DEFAULT_SNAPSHOT_HOTKEY: &str = "Alt+Shift+S";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedHotkey {
    pub modifiers: u32,
    pub vk: u32,
    pub canonical: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct GlobalHotkeyStatus {
    pub shortcut: String,
    pub enabled: bool,
    pub registered: bool,
    pub conflict: bool,
    pub supported: bool,
}

const MOD_ALT: u32 = 0x0001;
const MOD_CONTROL: u32 = 0x0002;
const MOD_SHIFT: u32 = 0x0004;
const MOD_WIN: u32 = 0x0008;

/// Parses a human-readable hotkey specification (such as `"Ctrl+Shift+A"`, `"Alt+A"`, `"F1"`,
/// or `""` / `"off"` to disable) into Win32 modifier flags + virtual-key code.
pub fn parse_hotkey(raw: &str) -> Result<Option<ParsedHotkey>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.eq_ignore_ascii_case("off")
        || trimmed.eq_ignore_ascii_case("none")
    {
        return Ok(None);
    }

    let mut modifiers = 0u32;
    let mut vk: Option<(u32, String)> = None;

    for part in trimmed.split('+').map(str::trim).filter(|p| !p.is_empty()) {
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "ctrl" | "control" => modifiers |= MOD_CONTROL,
            "shift" => modifiers |= MOD_SHIFT,
            "alt" => modifiers |= MOD_ALT,
            "win" | "super" | "meta" | "cmd" => modifiers |= MOD_WIN,
            _ => {
                if vk.is_some() {
                    return Err(format!("multiple non-modifier keys in hotkey: {trimmed}"));
                }
                let parsed = parse_virtual_key(&lower)
                    .ok_or_else(|| format!("unsupported hotkey key: {part}"))?;
                vk = Some(parsed);
            }
        }
    }

    let Some((vk_code, key_name)) = vk else {
        return Err(format!("missing trigger key in hotkey: {trimmed}"));
    };

    // Bare alphanumeric keys without modifiers or function keys would hijack normal typing.
    let is_function_key = (0x70..=0x7B).contains(&vk_code) || vk_code == 0x2C;
    if modifiers == 0 && !is_function_key {
        return Err(format!(
            "hotkey requires at least one modifier (Ctrl/Shift/Alt) or a function key: {trimmed}"
        ));
    }

    let mut parts: Vec<&str> = Vec::new();
    if modifiers & MOD_CONTROL != 0 {
        parts.push("Ctrl");
    }
    if modifiers & MOD_ALT != 0 {
        parts.push("Alt");
    }
    if modifiers & MOD_SHIFT != 0 {
        parts.push("Shift");
    }
    if modifiers & MOD_WIN != 0 {
        parts.push("Win");
    }
    parts.push(&key_name);

    Ok(Some(ParsedHotkey {
        modifiers,
        vk: vk_code,
        canonical: parts.join("+"),
    }))
}

fn parse_virtual_key(lower: &str) -> Option<(u32, String)> {
    if lower.len() == 1 {
        let b = lower.as_bytes()[0];
        if b.is_ascii_lowercase() {
            let upper = b.to_ascii_uppercase();
            return Some((u32::from(upper), (upper as char).to_string()));
        }
        if b.is_ascii_digit() {
            return Some((u32::from(b), (b as char).to_string()));
        }
    }
    if let Some(num_str) = lower.strip_prefix('f') {
        if let Ok(n) = num_str.parse::<u32>() {
            if (1..=12).contains(&n) {
                return Some((0x70 + (n - 1), format!("F{n}")));
            }
        }
    }
    if matches!(lower, "printscreen" | "prtsc" | "snapshot") {
        return Some((0x2C, "PrintScreen".to_string()));
    }
    None
}

#[cfg(target_os = "windows")]
mod win32 {
    use super::*;
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::mpsc;

    const HOTKEY_ID: i32 = 0x4F56; // "OV"
    const MOD_NOREPEAT: u32 = 0x4000;
    const WM_HOTKEY: u32 = 0x0312;
    const WM_APP_REBIND: u32 = 0x8001;
    const WM_APP_QUIT: u32 = 0x8002;
    const PM_NOREMOVE: u32 = 0x0000;
    const ERROR_HOTKEY_ALREADY_REGISTERED: u32 = 1409;

    #[repr(C)]
    #[derive(Default)]
    struct Point {
        x: i32,
        y: i32,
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

    #[link(name = "user32")]
    extern "system" {
        fn RegisterHotKey(hwnd: *mut c_void, id: i32, fs_modifiers: u32, vk: u32) -> i32;
        fn UnregisterHotKey(hwnd: *mut c_void, id: i32) -> i32;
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
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn GetCurrentThreadId() -> u32;
        fn GetLastError() -> u32;
    }

    struct RebindCommand {
        parsed: Option<ParsedHotkey>,
        reply: mpsc::SyncSender<GlobalHotkeyStatus>,
    }

    fn off_status() -> GlobalHotkeyStatus {
        GlobalHotkeyStatus {
            shortcut: String::new(),
            enabled: false,
            registered: false,
            conflict: false,
            supported: true,
        }
    }

    /// The hotkey thread exists only while a shortcut is enabled: switching
    /// the hotkey off unregisters it and ends the thread instead of leaving
    /// it resident, and switching back on spawns a fresh one.
    pub struct GlobalHotkeyManager {
        on_trigger: Arc<dyn Fn() + Send + Sync>,
        thread_id: AtomicU32,
        join_handle: Mutex<Option<std::thread::JoinHandle<()>>>,
        pending_rebind: Arc<Mutex<Option<RebindCommand>>>,
        status: Mutex<GlobalHotkeyStatus>,
        op_lock: Mutex<()>,
    }

    impl GlobalHotkeyManager {
        pub fn start<F>(initial_shortcut: &str, on_trigger: F) -> Self
        where
            F: Fn() + Send + Sync + 'static,
        {
            let mgr = Self {
                on_trigger: Arc::new(on_trigger),
                thread_id: AtomicU32::new(0),
                join_handle: Mutex::new(None),
                pending_rebind: Arc::new(Mutex::new(None)),
                status: Mutex::new(off_status()),
                op_lock: Mutex::new(()),
            };
            if matches!(parse_hotkey(initial_shortcut), Ok(Some(_))) {
                let _ = mgr.set_shortcut(initial_shortcut);
            }
            mgr
        }

        fn ensure_thread(&self) -> Result<u32, String> {
            let tid = self.thread_id.load(Ordering::SeqCst);
            if tid != 0 {
                return Ok(tid);
            }
            let pending_worker = Arc::clone(&self.pending_rebind);
            let on_trigger = Arc::clone(&self.on_trigger);
            let (ready_tx, ready_rx) = mpsc::sync_channel::<u32>(1);
            let handle = std::thread::Builder::new()
                .name("omniview-hotkey".to_string())
                .spawn(move || {
                    let mut msg = Msg::default();
                    // Force Win32 to materialize this thread's message queue before signaling ready.
                    unsafe {
                        PeekMessageW(&mut msg, std::ptr::null_mut(), 0, 0, PM_NOREMOVE);
                    }
                    let tid = unsafe { GetCurrentThreadId() };
                    let _ = ready_tx.send(tid);

                    let mut active = false;
                    'message_loop: loop {
                        let res = unsafe { GetMessageW(&mut msg, std::ptr::null_mut(), 0, 0) };
                        if res <= 0 {
                            break;
                        }
                        match msg.message {
                            WM_HOTKEY if msg.w_param == HOTKEY_ID as usize => {
                                let cb = Arc::clone(&on_trigger);
                                // Run trigger on a detached worker so the hotkey loop never stalls.
                                let _ = std::thread::Builder::new()
                                    .name("omniview-hotkey-fire".to_string())
                                    .spawn(move || cb());
                            }
                            WM_APP_REBIND => {
                                let cmd = pending_worker
                                    .lock()
                                    .unwrap_or_else(|p| p.into_inner())
                                    .take();
                                if let Some(cmd) = cmd {
                                    if active {
                                        unsafe {
                                            UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID);
                                        }
                                        active = false;
                                    }
                                    match cmd.parsed {
                                        // Off: report, then end the thread.
                                        None => {
                                            let _ = cmd.reply.send(off_status());
                                            break 'message_loop;
                                        }
                                        Some(hk) => {
                                            let ok = unsafe {
                                                RegisterHotKey(
                                                    std::ptr::null_mut(),
                                                    HOTKEY_ID,
                                                    hk.modifiers | MOD_NOREPEAT,
                                                    hk.vk,
                                                )
                                            };
                                            let status = if ok != 0 {
                                                active = true;
                                                GlobalHotkeyStatus {
                                                    shortcut: hk.canonical,
                                                    enabled: true,
                                                    registered: true,
                                                    conflict: false,
                                                    supported: true,
                                                }
                                            } else {
                                                let err = unsafe { GetLastError() };
                                                GlobalHotkeyStatus {
                                                    shortcut: hk.canonical,
                                                    enabled: true,
                                                    registered: false,
                                                    conflict: err
                                                        == ERROR_HOTKEY_ALREADY_REGISTERED
                                                        || err != 0,
                                                    supported: true,
                                                }
                                            };
                                            let _ = cmd.reply.send(status);
                                        }
                                    }
                                }
                            }
                            WM_APP_QUIT => {
                                break;
                            }
                            _ => {}
                        }
                    }

                    if active {
                        unsafe {
                            UnregisterHotKey(std::ptr::null_mut(), HOTKEY_ID);
                        }
                    }
                })
                .map_err(|e| format!("failed to spawn hotkey thread: {e}"))?;
            let tid = ready_rx
                .recv_timeout(std::time::Duration::from_secs(2))
                .map_err(|_| "hotkey thread did not start".to_string())?;
            if tid == 0 {
                return Err("hotkey thread did not start".to_string());
            }
            self.thread_id.store(tid, Ordering::SeqCst);
            *self.join_handle.lock().unwrap_or_else(|p| p.into_inner()) = Some(handle);
            Ok(tid)
        }

        fn join_thread(&self) {
            self.thread_id.store(0, Ordering::SeqCst);
            if let Some(handle) = self
                .join_handle
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take()
            {
                let _ = handle.join();
            }
        }

        fn send_rebind(
            &self,
            tid: u32,
            parsed: Option<ParsedHotkey>,
        ) -> Result<GlobalHotkeyStatus, String> {
            let (tx, rx) = mpsc::sync_channel(1);
            {
                let mut guard = self
                    .pending_rebind
                    .lock()
                    .unwrap_or_else(|p| p.into_inner());
                *guard = Some(RebindCommand { parsed, reply: tx });
            }
            let posted = unsafe { PostThreadMessageW(tid, WM_APP_REBIND, 0, 0) };
            if posted == 0 {
                return Err("failed to dispatch hotkey rebind message".to_string());
            }
            rx.recv_timeout(std::time::Duration::from_secs(2))
                .map_err(|_| "hotkey rebind timed out".to_string())
        }

        pub fn set_shortcut(&self, raw: &str) -> Result<GlobalHotkeyStatus, String> {
            let _op = self.op_lock.lock().unwrap_or_else(|p| p.into_inner());
            let parsed = parse_hotkey(raw)?;
            let next_status = match parsed {
                None => {
                    let tid = self.thread_id.load(Ordering::SeqCst);
                    if tid == 0 {
                        off_status()
                    } else {
                        // The thread unregisters, replies, and exits.
                        let res = self.send_rebind(tid, None);
                        self.join_thread();
                        match res {
                            Ok(status) => status,
                            Err(err) => {
                                *self.status.lock().unwrap_or_else(|p| p.into_inner()) =
                                    off_status();
                                return Err(err);
                            }
                        }
                    }
                }
                Some(hk) => {
                    let tid = self.ensure_thread()?;
                    self.send_rebind(tid, Some(hk))?
                }
            };
            *self.status.lock().unwrap_or_else(|p| p.into_inner()) = next_status.clone();
            Ok(next_status)
        }

        pub fn status(&self) -> GlobalHotkeyStatus {
            self.status
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone()
        }

        pub fn shutdown(&self) {
            let _op = self.op_lock.lock().unwrap_or_else(|p| p.into_inner());
            let tid = self.thread_id.swap(0, Ordering::SeqCst);
            if tid != 0 {
                unsafe {
                    PostThreadMessageW(tid, WM_APP_QUIT, 0, 0);
                }
                if let Some(handle) = self
                    .join_handle
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .take()
                {
                    let _ = handle.join();
                }
            }
            *self.status.lock().unwrap_or_else(|p| p.into_inner()) = off_status();
        }
    }

    impl Drop for GlobalHotkeyManager {
        fn drop(&mut self) {
            self.shutdown();
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod fallback {
    use super::*;

    pub struct GlobalHotkeyManager {
        status: Mutex<GlobalHotkeyStatus>,
    }

    impl GlobalHotkeyManager {
        pub fn start<F>(initial_shortcut: &str, _on_trigger: F) -> Self
        where
            F: Fn() + Send + Sync + 'static,
        {
            let parsed = parse_hotkey(initial_shortcut).ok().flatten();
            Self {
                status: Mutex::new(GlobalHotkeyStatus {
                    shortcut: parsed
                        .as_ref()
                        .map(|p| p.canonical.clone())
                        .unwrap_or_default(),
                    enabled: parsed.is_some(),
                    registered: false,
                    conflict: false,
                    supported: false,
                }),
            }
        }

        pub fn set_shortcut(&self, raw: &str) -> Result<GlobalHotkeyStatus, String> {
            let parsed = parse_hotkey(raw)?;
            let st = GlobalHotkeyStatus {
                shortcut: parsed
                    .as_ref()
                    .map(|p| p.canonical.clone())
                    .unwrap_or_default(),
                enabled: parsed.is_some(),
                registered: false,
                conflict: false,
                supported: false,
            };
            *self.status.lock().unwrap_or_else(|p| p.into_inner()) = st.clone();
            Ok(st)
        }

        pub fn status(&self) -> GlobalHotkeyStatus {
            self.status
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .clone()
        }

        pub fn shutdown(&self) {}
    }
}

#[cfg(target_os = "windows")]
pub use win32::GlobalHotkeyManager;

#[cfg(not(target_os = "windows"))]
pub use fallback::GlobalHotkeyManager;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_and_canonical_hotkeys_and_rejects_unsafe_bare_letters() {
        let a = parse_hotkey("shift + ctrl + a").unwrap().unwrap();
        assert_eq!(a.canonical, "Ctrl+Shift+A");
        assert_eq!(a.modifiers, MOD_CONTROL | MOD_SHIFT);
        assert_eq!(a.vk, u32::from(b'A'));

        let alt = parse_hotkey("Alt+A").unwrap().unwrap();
        assert_eq!(alt.canonical, "Alt+A");
        assert_eq!(alt.modifiers, MOD_ALT);
        assert_eq!(alt.vk, u32::from(b'A'));

        let f1 = parse_hotkey("f1").unwrap().unwrap();
        assert_eq!(f1.canonical, "F1");
        assert_eq!(f1.modifiers, 0);
        assert_eq!(f1.vk, 0x70);

        assert_eq!(parse_hotkey("off").unwrap(), None);
        assert_eq!(parse_hotkey("").unwrap(), None);

        // Bare letter without modifier must be rejected
        assert!(parse_hotkey("a").is_err());
        // Missing key must be rejected
        assert!(parse_hotkey("Ctrl+Shift").is_err());
    }

    #[test]
    fn default_hotkey_is_alt_shift_s_in_canonical_form() {
        let parsed = parse_hotkey(DEFAULT_SNAPSHOT_HOTKEY).unwrap().unwrap();
        assert_eq!(parsed.modifiers, MOD_ALT | MOD_SHIFT);
        assert_eq!(parsed.vk, u32::from(b'S'));
        // The settings panel selects the preset whose text equals the reported shortcut, so the
        // default has to be spelled exactly as the parser canonicalizes it.
        assert_eq!(parsed.canonical, DEFAULT_SNAPSHOT_HOTKEY);
        assert_eq!(DEFAULT_SNAPSHOT_HOTKEY, "Alt+Shift+S");
    }
}
