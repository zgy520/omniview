//! Live updates of the folder on screen (EXP-35). One change notification per
//! visible directory, not recursive, on fixed local drives only. Removable and
//! network drives are not watched: an open handle there blocks "safely remove"
//! and may hang, so the frontend rechecks those on a timer instead.

use omniview_core::{AppError, ResourceUri};
use omniview_vfs::uri_to_local_path;
use std::collections::HashMap;
use std::sync::Mutex;

/// A window shows at most two folders; the margin covers hand-over while switching.
const MAX_WATCHES_PER_WINDOW: usize = 8;

#[derive(Default)]
pub(crate) struct DirectoryWatches {
    /// Keyed by window label and the watch id its page chose.
    active: Mutex<HashMap<(String, String), platform::Watch>>,
}

impl DirectoryWatches {
    /// Starts watching. `false` means this folder has to be polled instead.
    pub(crate) fn watch(
        &self,
        window: &str,
        watch_id: &str,
        uri_raw: &str,
        on_change: impl Fn() + Send + 'static,
    ) -> Result<bool, AppError> {
        let uri = ResourceUri::parse(uri_raw)?;
        if uri.scheme() != "file" {
            return Ok(false);
        }
        let path = uri_to_local_path(&uri)?;
        if !crate::locations::is_on_fixed_drive(&path) || !path.is_dir() {
            return Ok(false);
        }
        let mut active = self.active.lock().unwrap_or_else(|p| p.into_inner());
        if active.keys().filter(|(label, _)| label == window).count() >= MAX_WATCHES_PER_WINDOW {
            return Ok(false);
        }
        let Some(watch) = platform::Watch::start(&path, on_change) else {
            return Ok(false);
        };
        active.insert((window.to_string(), watch_id.to_string()), watch);
        Ok(true)
    }

    pub(crate) fn unwatch(&self, window: &str, watch_id: &str) {
        self.active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&(window.to_string(), watch_id.to_string()));
    }

    pub(crate) fn release_window(&self, window: &str) {
        self.active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|(label, _), _| label != window);
    }

    pub(crate) fn release_all(&self) {
        self.active
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
    }
}

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::Arc;

    type Handle = *mut c_void;

    /// Editors write a file in several steps; report the burst once.
    const SETTLE_MS: u32 = 400;
    const INFINITE: u32 = u32::MAX;
    const WAIT_OBJECT_0: u32 = 0;
    const INVALID_HANDLE: isize = -1;
    // Names, attributes, sizes and write times of the direct children.
    const CHANGES: u32 = 0x1 | 0x2 | 0x4 | 0x8 | 0x10;

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateEventW(
            security: *mut c_void,
            manual: i32,
            initial: i32,
            name: *const u16,
        ) -> Handle;
        fn SetEvent(event: Handle) -> i32;
        fn CloseHandle(handle: Handle) -> i32;
        fn FindFirstChangeNotificationW(path: *const u16, subtree: i32, filter: u32) -> Handle;
        fn FindNextChangeNotification(change: Handle) -> i32;
        fn FindCloseChangeNotification(change: Handle) -> i32;
        fn WaitForMultipleObjects(count: u32, handles: *const Handle, all: i32, ms: u32) -> u32;
        fn WaitForSingleObject(handle: Handle, ms: u32) -> u32;
    }

    struct StopEvent(Handle);
    // SAFETY: an event handle may be signalled and waited on from any thread.
    unsafe impl Send for StopEvent {}
    unsafe impl Sync for StopEvent {}
    impl Drop for StopEvent {
        fn drop(&mut self) {
            // SAFETY: the last owner closes the handle it created.
            unsafe { CloseHandle(self.0) };
        }
    }

    struct ChangeHandle(Handle);
    // SAFETY: moved once into the waiting thread, which is its only user.
    unsafe impl Send for ChangeHandle {}
    impl Drop for ChangeHandle {
        fn drop(&mut self) {
            // SAFETY: valid until this single close.
            unsafe { FindCloseChangeNotification(self.0) };
        }
    }

    /// Dropping it wakes the thread, which then releases the folder.
    pub(super) struct Watch(Arc<StopEvent>);

    impl Drop for Watch {
        fn drop(&mut self) {
            // SAFETY: the event outlives this call through the Arc.
            unsafe { SetEvent(self.0 .0) };
        }
    }

    impl Watch {
        pub(super) fn start(path: &Path, on_change: impl Fn() + Send + 'static) -> Option<Self> {
            let wide: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
            // SAFETY: plain creation; the result is checked before use.
            let event = unsafe { CreateEventW(std::ptr::null_mut(), 1, 0, std::ptr::null()) };
            if event.is_null() {
                return None;
            }
            let stop = Arc::new(StopEvent(event));
            // SAFETY: `wide` is NUL-terminated and lives across the call.
            let raw = unsafe { FindFirstChangeNotificationW(wide.as_ptr(), 0, CHANGES) };
            if raw.is_null() || raw as isize == INVALID_HANDLE {
                return None;
            }
            let change = ChangeHandle(raw);
            let thread_stop = Arc::clone(&stop);
            std::thread::Builder::new()
                .name("omniview-dir-watch".into())
                .spawn(move || run(&thread_stop, &change, &on_change))
                .ok()?;
            Some(Self(stop))
        }
    }

    fn run(stop: &StopEvent, change: &ChangeHandle, on_change: &dyn Fn()) {
        let handles = [stop.0, change.0];
        loop {
            // SAFETY: both handles are owned by this thread's arguments.
            let woken = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
            if woken != WAIT_OBJECT_0 + 1 {
                return;
            }
            // SAFETY: as above.
            if unsafe { WaitForSingleObject(stop.0, SETTLE_MS) } == WAIT_OBJECT_0 {
                return;
            }
            // Re-arm before reporting, so a change during the rescan is not lost.
            // SAFETY: as above.
            let armed = unsafe { FindNextChangeNotification(change.0) } != 0;
            on_change();
            if !armed {
                return; // The folder is gone; the report above shows that.
            }
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::path::Path;

    pub(super) struct Watch;

    impl Watch {
        pub(super) fn start(_path: &Path, _on_change: impl Fn() + Send + 'static) -> Option<Self> {
            None
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::DirectoryWatches;
    use omniview_vfs::uri_from_local_path;
    use std::fs;
    use std::sync::mpsc::{channel, RecvTimeoutError};
    use std::time::Duration;

    #[test]
    fn reports_content_and_name_changes_then_releases_the_folder() {
        let dir = std::env::temp_dir().join(format!("omniview_watch_{}", std::process::id()));
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("a.txt"), "1").unwrap();
        let uri = uri_from_local_path(&dir).unwrap();
        let watches = DirectoryWatches::default();
        let (tx, rx) = channel();
        let started = watches.watch("main", "w1", uri.as_str(), move || {
            let _ = tx.send(());
        });
        if !started.unwrap() {
            // The temp folder is not on a fixed drive here: polling covers it.
            let _ = fs::remove_dir_all(&dir);
            return;
        }
        let wait = Duration::from_secs(5);
        // Growing a file does not touch the folder's own modified time.
        fs::write(dir.join("a.txt"), "longer").unwrap();
        rx.recv_timeout(wait).expect("content change");
        fs::write(dir.join("b.txt"), "new").unwrap();
        rx.recv_timeout(wait).expect("new file");
        while rx.recv_timeout(Duration::from_millis(900)).is_ok() {}
        fs::write(dir.join("sub").join("deep.txt"), "x").unwrap();
        while rx.recv_timeout(Duration::from_millis(900)).is_ok() {}

        // Another window's release leaves this watch alone.
        watches.release_window("win-2");
        fs::write(dir.join("c.txt"), "x").unwrap();
        rx.recv_timeout(wait).expect("still watched");
        watches.unwatch("main", "w1");
        // The sender is dropped with the thread, so nothing can arrive any more.
        loop {
            match rx.recv_timeout(wait) {
                Ok(()) => continue,
                Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => panic!("watch thread still running"),
            }
        }
        fs::remove_dir_all(&dir).expect("folder is free again");
    }

    #[test]
    fn virtual_and_missing_folders_fall_back_to_polling() {
        let watches = DirectoryWatches::default();
        assert!(!watches
            .watch("main", "v", "disk://volumes/", || {})
            .unwrap());
        let gone = std::env::temp_dir().join("omniview_watch_missing");
        let uri = uri_from_local_path(&gone).unwrap();
        assert!(!watches.watch("main", "g", uri.as_str(), || {}).unwrap());
    }
}
