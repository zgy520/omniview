#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == "--pdf-worker")
    {
        std::process::exit(omniview_wiring::run_pdf_worker_stdio());
    }
    omniview_desktop::run();
}
