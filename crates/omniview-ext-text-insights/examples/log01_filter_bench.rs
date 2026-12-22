//! LOG-01 evaluation bench: multi-condition log filtering vs literal search.
//!
//! Deterministic synthetic log generated in memory (never written to disk):
//! `cargo run --release -p omniview-ext-text-insights --example log01_filter_bench`
//! Optional arg: line count (default 700_000, ~64 MiB).
//!
//! Numbers are a same-machine A/B comparison only; they are not a Windows
//! real-machine measurement.

use omniview_core::{AppError, CancelToken, EngineEvent, EventSink, ResourceHandle, ResourceUri};
use omniview_ext_text_insights::filter::{
    scan_filter_large_chunked, CompiledFilter, FilterCombineMode, FilterScanBudget,
    FilterScanRequest, StackFollowState, TextFilterQuery,
};
use omniview_viewer_text::search::{search_large_handle, search_large_sequential, SearchParams};
use std::io::{Read, Seek, SeekFrom};
use std::sync::Arc;
use std::time::Instant;

struct ArcCursor {
    data: Arc<Vec<u8>>,
    pos: u64,
}

impl Read for ArcCursor {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let start = (self.pos as usize).min(self.data.len());
        let n = buf.len().min(self.data.len() - start);
        buf[..n].copy_from_slice(&self.data[start..start + n]);
        self.pos += n as u64;
        Ok(n)
    }
}

impl Seek for ArcCursor {
    fn seek(&mut self, style: SeekFrom) -> std::io::Result<u64> {
        let next = match style {
            SeekFrom::Start(p) => p as i64,
            SeekFrom::End(p) => self.data.len() as i64 + p,
            SeekFrom::Current(p) => self.pos as i64 + p,
        };
        self.pos = next.max(0) as u64;
        Ok(self.pos)
    }
}

struct MemHandle {
    uri: ResourceUri,
    bytes: Arc<Vec<u8>>,
}

impl ResourceHandle for MemHandle {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.bytes.len() as u64)
    }
    fn try_local_path(&self) -> Option<&std::path::Path> {
        None
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        Ok(Box::new(ArcCursor {
            data: self.bytes.clone(),
            pos: 0,
        }))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
        Ok(Box::new(ArcCursor {
            data: self.bytes.clone(),
            pos: 0,
        }))
    }
}

struct NullSink;
impl EventSink for NullSink {
    fn emit(&self, _event: EngineEvent) {}
}

/// Deterministic log: timestamps spread over one day, level mix
/// INFO 70% / WARN 15% / ERROR 10% / DEBUG 5%, keyword terms with known
/// frequencies, periodic Java-style stack blocks after some ERROR lines.
fn generate(lines: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(lines * 96);
    for i in 0..lines {
        let secs = (i as u64 * 86_400) / lines.max(1) as u64;
        let (h, m, s) = (secs / 3600, (secs % 3600) / 60, secs % 60);
        let level = match i % 20 {
            0 | 1 => "ERROR",
            2..=4 => "WARN",
            5 => "DEBUG",
            _ => "INFO",
        };
        let mut msg = String::from("request handled ok");
        if i % 7 == 0 {
            msg.push_str(" database query slow");
        }
        if i % 11 == 0 {
            msg.push_str(" timeout waiting upstream");
        }
        if i % 13 == 0 {
            msg.push_str(" retry scheduled");
        }
        if i % 5 == 0 {
            msg.push_str(" healthcheck probe");
        }
        out.extend_from_slice(
            format!(
                "2026-12-20T{h:02}:{m:02}:{s:02}.{:03} {level} service=api req={i:07} {msg}\n",
                i % 1000
            )
            .as_bytes(),
        );
        if i % 1000 == 0 {
            for frame in 0..8 {
                out.extend_from_slice(
                    format!(
                        "\tat com.example.Service{frame}.run(Service{frame}.java:{})\n",
                        40 + frame
                    )
                    .as_bytes(),
                );
            }
        }
    }
    out
}

fn rss_hwm_kib() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("VmHWM:"))
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|v| v.parse().ok())
        })
        .unwrap_or(0)
}

fn median_ms(mut runs: Vec<f64>) -> f64 {
    runs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    runs[runs.len() / 2]
}

fn bench<F: FnMut() -> u64>(name: &str, bytes: usize, mut f: F) {
    // One warm-up (page cache / allocator), then 3 timed runs, median.
    let matched = f();
    let mut times = Vec::new();
    for _ in 0..3 {
        let t = Instant::now();
        let m = f();
        times.push(t.elapsed().as_secs_f64() * 1000.0);
        assert_eq!(m, matched, "{name}: matched count unstable across runs");
    }
    let ms = median_ms(times);
    let mib_s = (bytes as f64 / 1_048_576.0) / (ms / 1000.0);
    println!("{name:<58} {ms:9.1} ms  {mib_s:8.1} MiB/s  matched={matched}");
}

fn main() {
    let lines: usize = std::env::args()
        .nth(1)
        .and_then(|a| a.parse().ok())
        .unwrap_or(700_000);
    let raw = generate(lines);
    let bytes = raw.len();
    println!(
        "LOG-01 bench: {lines} log lines (+stack frames), {:.1} MiB, workers={}",
        bytes as f64 / 1_048_576.0,
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
    );
    let handle = MemHandle {
        uri: ResourceUri::parse("file:///bench.log").unwrap(),
        bytes: Arc::new(raw),
    };
    let sink = NullSink;
    let rss0 = rss_hwm_kib();

    let search = |query: &'static str, terms: &'static [String], parallel: bool| {
        let handle = &handle;
        let sink = &sink;
        move || {
            let params = SearchParams {
                encoding: "UTF-8",
                query,
                include_terms: terms,
                exclude: "",
                exclude_terms: &[],
                include_mode: FilterCombineMode::All,
                case_sensitive: false,
                use_regex: false,
                doc_id: 1,
                request_id: 1,
            };
            let out = if parallel {
                search_large_handle(handle, &params, &CancelToken::new(), sink)
            } else {
                search_large_sequential(handle, &params, &CancelToken::new(), sink)
            }
            .unwrap();
            out.total_hits as u64
        }
    };

    // Sparse/absent terms force a full scan (search stops at its 10k hit cap,
    // so frequent-term search times are not full-scan comparable).
    bench(
        "search literal absent (parallel, full scan)",
        bytes,
        search("zzz_absent_term", &[], true),
    );
    bench(
        "search literal absent (sequential, full scan)",
        bytes,
        search("zzz_absent_term", &[], false),
    );
    bench(
        "search literal 'timeout' (parallel, 10k cap)",
        bytes,
        search("timeout", &[], true),
    );
    bench(
        "search literal 'timeout' (sequential)",
        bytes,
        search("timeout", &[], false),
    );
    let multi: &'static [String] =
        Box::leak(Box::new(vec!["database".to_string(), "retry".to_string()]));
    bench(
        "search 3-term AND (parallel)",
        bytes,
        search("timeout", multi, true),
    );
    bench(
        "search 3-term AND (sequential)",
        bytes,
        search("timeout", multi, false),
    );

    let filter = |name: &'static str, query: TextFilterQuery| {
        let handle = &handle;
        bench(name, bytes, move || {
            let compiled = CompiledFilter::compile(&query).unwrap();
            let out = scan_filter_large_chunked(
                handle,
                "UTF-8",
                &compiled,
                FilterScanRequest {
                    start_byte: 0,
                    start_line_number: 0,
                    initial_stack_state: StackFollowState::default(),
                    initial_pending: None,
                    budget: FilterScanBudget::UNBOUNDED,
                },
                &CancelToken::new(),
            )
            .unwrap();
            out.matched_lines.len() as u64
        });
    };

    filter(
        "filter include 'timeout'",
        TextFilterQuery {
            include: "timeout".into(),
            ..Default::default()
        },
    );
    filter(
        "filter 3-term AND + exclude 'healthcheck'",
        TextFilterQuery {
            include: "timeout".into(),
            include_terms: vec!["database".into(), "retry".into()],
            exclude: "healthcheck".into(),
            ..Default::default()
        },
    );
    filter(
        "filter 3-term ANY",
        TextFilterQuery {
            include: "timeout".into(),
            include_terms: vec!["database".into(), "retry".into()],
            include_mode: FilterCombineMode::Any,
            ..Default::default()
        },
    );
    filter(
        "filter levels error+warn only",
        TextFilterQuery {
            levels: vec!["error".into(), "warn".into()],
            ..Default::default()
        },
    );
    // Middle third of 2026-12-20 (UTC-naive as parsed): 08:00..16:00.
    let day0 = 1_797_724_800_000i64; // 2026-12-20T00:00:00Z
    filter(
        "filter time range 08:00-16:00 only",
        TextFilterQuery {
            start_ts_ms: Some(day0 + 8 * 3600 * 1000),
            end_ts_ms: Some(day0 + 16 * 3600 * 1000),
            ..Default::default()
        },
    );
    filter(
        "filter time range + include 'timeout'",
        TextFilterQuery {
            include: "timeout".into(),
            start_ts_ms: Some(day0 + 8 * 3600 * 1000),
            end_ts_ms: Some(day0 + 16 * 3600 * 1000),
            ..Default::default()
        },
    );
    filter(
        "filter levels=error + stack traces attached",
        TextFilterQuery {
            levels: vec!["error".into()],
            include_stack_traces: true,
            ..Default::default()
        },
    );
    filter(
        "filter levels=error, stack traces off",
        TextFilterQuery {
            levels: vec!["error".into()],
            include_stack_traces: false,
            ..Default::default()
        },
    );
    filter(
        "filter regex 'time(out|d out)'",
        TextFilterQuery {
            include: "time(out|d out)".into(),
            use_regex: true,
            ..Default::default()
        },
    );
    filter(
        "filter include absent term (full scan)",
        TextFilterQuery {
            include: "zzz_absent_term".into(),
            ..Default::default()
        },
    );
    filter(
        "filter include 'timeout' case-sensitive",
        TextFilterQuery {
            include: "timeout".into(),
            case_sensitive: true,
            ..Default::default()
        },
    );

    println!(
        "VmHWM delta during bench: {} KiB (sample itself {:.1} MiB resident)",
        rss_hwm_kib().saturating_sub(rss0),
        bytes as f64 / 1_048_576.0
    );
}
