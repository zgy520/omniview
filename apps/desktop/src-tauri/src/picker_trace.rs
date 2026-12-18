//! Native file-picker stage timings for the BOOT-03 latency investigation.
//!
//! Nothing is recorded unless `OMNIVIEW_PICKER_TRACE` is set. When it is, the shell prints one
//! JSON line on stderr after the picker returns. The line holds stage names and durations only:
//! no paths, URIs, file names or document data, and nothing leaves the process.
//!
//! Stages are recorded as milliseconds elapsed since the trace origin (the `pick_file_uris`
//! command entry). A watcher thread, started before the native dialog is shown, records when the
//! Win32 `#32770` dialog window is created, becomes visible and reaches the foreground. The
//! caller correlates `started_unix_ms` with the frontend key-down timestamp to close the
//! "shortcut -> IPC" gap; "editable" is confirmed by the QA driver via UI Automation.

use std::io::Write;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone)]
pub(crate) struct PickerTrace {
    started_unix_ms: f64,
    origin: Instant,
    marks: Arc<Mutex<Vec<(&'static str, f64)>>>,
}

impl PickerTrace {
    /// Starts a trace when the environment asks for one.
    pub(crate) fn start_if_requested() -> Option<Self> {
        std::env::var_os("OMNIVIEW_PICKER_TRACE")?;
        let started_unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        Some(Self {
            started_unix_ms,
            origin: Instant::now(),
            marks: Arc::new(Mutex::new(Vec::new())),
        })
    }

    /// Records a named milestone. Cheap and lock-protected so it is safe from any thread.
    pub(crate) fn mark(&self, name: &'static str) {
        let elapsed = self.origin.elapsed().as_secs_f64() * 1000.0;
        let mut marks = self.marks.lock().unwrap_or_else(|p| p.into_inner());
        marks.push((name, elapsed));
    }

    /// Starts a watcher that polls for the native `#32770` dialog window of this process.
    pub(crate) fn spawn_watcher(&self) -> PickerWatcher {
        let marks = Arc::clone(&self.marks);
        let origin = self.origin;
        let stop = Arc::new(AtomicBool::new(false));
        let stop_flag = Arc::clone(&stop);
        #[cfg(windows)]
        let join = {
            let stop_flag = Arc::clone(&stop_flag);
            Some(std::thread::spawn(move || {
                observe_dialog_window(origin, marks, stop_flag);
            }))
        };
        #[cfg(not(windows))]
        let join: Option<std::thread::JoinHandle<()>> = None;
        PickerWatcher {
            stop: stop_flag,
            join,
        }
    }

    fn to_json(&self) -> String {
        let marks: Vec<serde_json::Value> = self
            .marks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .iter()
            .map(|(name, ms)| serde_json::json!([name, ms]))
            .collect();
        serde_json::json!({
            "omniview_picker_trace": {
                "started_unix_ms": self.started_unix_ms,
                "stages_ms": marks,
            }
        })
        .to_string()
    }

    /// Stops the watcher (if any) and writes one JSON line to stderr.
    pub(crate) fn finish(self, watcher: Option<PickerWatcher>) {
        if let Some(watcher) = watcher {
            watcher.stop();
        }
        // A windowed process may have no stderr at all; a failed write is not an error here.
        let _ = writeln!(std::io::stderr(), "{}", self.to_json());
    }
}

pub(crate) struct PickerWatcher {
    stop: Arc<AtomicBool>,
    join: Option<std::thread::JoinHandle<()>>,
}

impl PickerWatcher {
    fn stop(self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(join) = self.join {
            let _ = join.join();
        }
    }
}

#[cfg(windows)]
fn observe_dialog_window(
    origin: Instant,
    marks: Arc<Mutex<Vec<(&'static str, f64)>>>,
    stop: Arc<AtomicBool>,
) {
    use std::ffi::c_void;

    type Hwnd = *mut c_void;

    extern "system" {
        fn EnumWindows(
            callback: unsafe extern "system" fn(Hwnd, isize) -> i32,
            lparam: isize,
        ) -> i32;
        fn GetClassNameW(hwnd: Hwnd, name: *mut u16, max_count: i32) -> i32;
        fn IsWindowVisible(hwnd: Hwnd) -> i32;
        fn GetWindowThreadProcessId(hwnd: Hwnd, process_id: *mut u32) -> u32;
        fn GetForegroundWindow() -> Hwnd;
        fn PostMessageW(hwnd: Hwnd, msg: u32, wparam: usize, lparam: isize) -> i32;
    }

    const WM_CLOSE: u32 = 0x0010;

    struct Scan {
        pid: u32,
        hwnd: Hwnd,
        created: bool,
        visible: bool,
        foreground: bool,
    }

    unsafe extern "system" fn visit(hwnd: Hwnd, lparam: isize) -> i32 {
        let state = &mut *(lparam as *mut Scan);
        let mut class = [0u16; 32];
        if GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32) == 0 {
            return 1;
        }
        if String::from_utf16_lossy(&class[..]).trim_end_matches('\0') != "#32770" {
            return 1;
        }
        let mut win_pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, &mut win_pid);
        if win_pid != state.pid {
            return 1;
        }
        if state.hwnd.is_null() {
            state.hwnd = hwnd;
        }
        state.created = true;
        if IsWindowVisible(hwnd) != 0 {
            state.visible = true;
        }
        if GetForegroundWindow() == hwnd {
            state.foreground = true;
        }
        1
    }

    let started = Instant::now();
    let deadline = started + std::time::Duration::from_secs(30);
    let mut dialog_hwnd: Hwnd = std::ptr::null_mut();
    let mut created_at = 0.0f64;
    let mut visible_at = 0.0f64;
    let mut foreground_at = 0.0f64;
    while !stop.load(Ordering::SeqCst) && Instant::now() < deadline {
        let mut state = Scan {
            pid: std::process::id(),
            hwnd: std::ptr::null_mut(),
            created: false,
            visible: false,
            foreground: false,
        };
        unsafe {
            let _ = EnumWindows(visit, &mut state as *mut Scan as isize);
        }
        if !state.hwnd.is_null() {
            dialog_hwnd = state.hwnd;
        }
        let now = origin.elapsed().as_secs_f64() * 1000.0;
        if state.created && created_at == 0.0 {
            created_at = now;
        }
        if state.visible && visible_at == 0.0 {
            visible_at = now;
        }
        if state.foreground && foreground_at == 0.0 {
            foreground_at = now;
        }
        // Close the dialog as soon as it has been observed visible (and foreground, when it
        // reaches it) so `pick_file_uris` returns and the trace can be printed. This runs only
        // under `OMNIVIEW_PICKER_TRACE`.
        if visible_at != 0.0
            && (foreground_at != 0.0
                || Instant::now() - started >= std::time::Duration::from_secs(3))
        {
            if !dialog_hwnd.is_null() {
                unsafe {
                    let _ = PostMessageW(dialog_hwnd, WM_CLOSE, 0, 0);
                }
            }
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
    if created_at != 0.0 {
        let mut marks = marks.lock().unwrap_or_else(|p| p.into_inner());
        marks.push(("dialog_created", created_at));
        if visible_at != 0.0 {
            marks.push(("dialog_visible", visible_at));
        }
        if foreground_at != 0.0 {
            marks.push(("dialog_foreground", foreground_at));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_stage_names_and_elapsed_ms_only() {
        let trace = PickerTrace {
            started_unix_ms: 1234.5,
            origin: Instant::now(),
            marks: Arc::new(Mutex::new(Vec::new())),
        };
        trace.mark("command_entry");
        trace.mark("plugin_call");
        let value: serde_json::Value = serde_json::from_str(&trace.to_json()).unwrap();
        let body = &value["omniview_picker_trace"];
        assert_eq!(body["started_unix_ms"], 1234.5);
        let stages = body["stages_ms"].as_array().unwrap();
        assert_eq!(
            stages
                .iter()
                .map(|pair| pair[0].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["command_entry", "plugin_call"]
        );
        assert!(stages.iter().all(|pair| pair[1].as_f64().unwrap() >= 0.0));
    }
}
