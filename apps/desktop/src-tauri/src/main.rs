#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--pdf-worker")
    {
        std::process::exit(omniview_wiring::run_pdf_worker_stdio());
    }
    // Before `run`, so the loader-to-main gap is not folded into shell setup.
    omniview_desktop::boot_trace_process_entry();
    omniview_desktop::run();
}
