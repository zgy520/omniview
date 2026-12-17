//! Startup stage timings for local benchmarking.
//!
//! Nothing is recorded unless `OMNIVIEW_BOOT_TRACE` is set. When it is, the shell prints one JSON
//! line on stderr once startup has finished. The line holds stage names and durations only: no
//! paths, URIs or document data, and nothing leaves the process.

use std::io::Write;
use std::time::{Instant, SystemTime, UNIX_EPOCH};

pub(crate) struct BootTrace {
    /// Wall-clock time at which the trace began, for alignment with the process creation time.
    started_unix_ms: f64,
    last: Instant,
    stages: Vec<(&'static str, f64)>,
}

impl BootTrace {
    /// Starts a trace when the environment asks for one.
    pub(crate) fn start_if_requested() -> Option<Self> {
        std::env::var_os("OMNIVIEW_BOOT_TRACE")?;
        let started_unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs_f64() * 1000.0)
            .unwrap_or(0.0);
        Some(Self {
            started_unix_ms,
            last: Instant::now(),
            stages: Vec::new(),
        })
    }

    /// Ends the stage that began when the previous one ended.
    pub(crate) fn stage(&mut self, name: &'static str) {
        let now = Instant::now();
        self.stages
            .push((name, now.duration_since(self.last).as_secs_f64() * 1000.0));
        self.last = now;
    }

    fn to_json(&self) -> String {
        // An array of pairs, so the order of the stages survives serialization.
        let stages: Vec<serde_json::Value> = self
            .stages
            .iter()
            .map(|(name, ms)| serde_json::json!([name, ms]))
            .collect();
        serde_json::json!({
            "omniview_boot_trace": {
                "started_unix_ms": self.started_unix_ms,
                "stages_ms": stages,
            }
        })
        .to_string()
    }

    pub(crate) fn finish(self) {
        // A windowed process may have no stderr at all; a failed write is not an error here.
        let _ = writeln!(std::io::stderr(), "{}", self.to_json());
    }
}

/// Ends a stage of an optional trace.
pub(crate) fn stage(trace: &mut Option<BootTrace>, name: &'static str) {
    if let Some(trace) = trace {
        trace.stage(name);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_stages_in_order_with_durations_only() {
        let mut trace = BootTrace {
            started_unix_ms: 1000.0,
            last: Instant::now(),
            stages: Vec::new(),
        };
        trace.stage("window");
        trace.stage("engine");
        let value: serde_json::Value = serde_json::from_str(&trace.to_json()).unwrap();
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
}
