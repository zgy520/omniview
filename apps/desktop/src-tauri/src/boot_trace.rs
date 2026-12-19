//! Startup stage timings for local benchmarking.
//!
//! Nothing is recorded unless `OMNIVIEW_BOOT_TRACE` is set. When it is, the shell prints JSON
//! lines on stderr: one setup summary, plus a page-load line for each navigation event. Each line
//! holds stage names and durations only: no paths, URIs or document data, and nothing leaves the
//! process.

use std::io::Write;
use std::sync::{Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

struct SharedTrace {
    started_unix_ms: f64,
    origin: Instant,
    last: Instant,
    stages: Vec<(&'static str, f64)>,
    finished: bool,
}

fn shared() -> &'static Mutex<Option<SharedTrace>> {
    static SLOT: OnceLock<Mutex<Option<SharedTrace>>> = OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(None))
}

fn unix_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

/// True when the process was started with `OMNIVIEW_BOOT_TRACE` set.
pub(crate) fn enabled() -> bool {
    static ENABLED: OnceLock<bool> = OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var_os("OMNIVIEW_BOOT_TRACE").is_some())
}

/// Starts the process-wide trace at `main`, when the environment asks for one.
/// A second call does nothing. The trace records stage names and durations only.
pub(crate) fn process_entry() {
    if !enabled() {
        return;
    }
    let mut slot = shared().lock().unwrap_or_else(|p| p.into_inner());
    if slot.is_some() {
        return;
    }
    let now = Instant::now();
    *slot = Some(SharedTrace {
        started_unix_ms: unix_ms(),
        origin: now,
        last: now,
        stages: vec![("main", 0.0)],
        finished: false,
    });
}

/// Records the time since the previous stage. No effect unless [`process_entry`] ran.
pub(crate) fn mark(name: &'static str) {
    if !enabled() {
        return;
    }
    let mut slot = shared().lock().unwrap_or_else(|p| p.into_inner());
    let Some(trace) = slot.as_mut() else {
        return;
    };
    if trace.finished {
        return;
    }
    let now = Instant::now();
    trace
        .stages
        .push((name, now.duration_since(trace.last).as_secs_f64() * 1000.0));
    trace.last = now;
}

/// Writes the setup-stage line. Page-load lines are separate and may already have been written.
pub(crate) fn finish() {
    if !enabled() {
        return;
    }
    let mut slot = shared().lock().unwrap_or_else(|p| p.into_inner());
    let Some(trace) = slot.as_mut() else {
        return;
    };
    if trace.finished {
        return;
    }
    trace.finished = true;
    let line = trace_line(trace.started_unix_ms, &trace.stages);
    let _ = writeln!(std::io::stderr(), "{line}");
}

fn trace_line(started_unix_ms: f64, stages: &[(&'static str, f64)]) -> String {
    // An array of pairs, so the order of the stages survives serialization.
    let stages: Vec<serde_json::Value> = stages
        .iter()
        .map(|(name, ms)| serde_json::json!([name, ms]))
        .collect();
    serde_json::json!({
        "omniview_boot_trace": {
            "started_unix_ms": started_unix_ms,
            "stages_ms": stages,
        }
    })
    .to_string()
}

/// Writes one page-load line with milliseconds since process entry. The URL is not recorded.
pub(crate) fn page(name: &'static str) {
    if !enabled() {
        return;
    }
    let slot = shared().lock().unwrap_or_else(|p| p.into_inner());
    let Some(trace) = slot.as_ref() else {
        return;
    };
    let elapsed = trace.origin.elapsed().as_secs_f64() * 1000.0;
    let line = serde_json::json!({
        "omniview_boot_page": { "name": name, "elapsed_ms": elapsed }
    });
    let _ = writeln!(std::io::stderr(), "{line}");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_stages_in_order_with_durations_only() {
        let value: serde_json::Value =
            serde_json::from_str(&trace_line(1000.0, &[("window", 1.5), ("engine", 2.25)]))
                .unwrap();
        let body = &value["omniview_boot_trace"];
        assert_eq!(body["started_unix_ms"], 1000.0);
        let stages = body["stages_ms"].as_array().unwrap();
        assert_eq!(
            stages
                .iter()
                .map(|pair| pair[0].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["window", "engine"]
        );
        assert!(stages.iter().all(|pair| pair[1].as_f64().unwrap() >= 0.0));
    }

    #[test]
    fn shared_trace_is_inert_without_the_environment_variable() {
        if enabled() {
            return;
        }
        process_entry();
        mark("run");
        page("page_load_started");
        finish();
    }
}
