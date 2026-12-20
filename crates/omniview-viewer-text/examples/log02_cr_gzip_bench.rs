//! LOG-02 measurement: pure-CR vs LF mapping/deep-jump cost and gzip
//! large-file inflate peak / close release on deterministic synthetic logs
//! generated in memory (not real log samples). Run with `--release`.
//!
//! Covers: ~56 MiB log (700k lines) as LF, pure CR, gzip(LF), gzip(CR):
//! open + first viewport, full background index, deep jump after index;
//! plus a >256 MiB gzip payload hitting the shared budget cap, a second
//! gzip open while the cap is held, and budget release after close.

use omniview_core::{AppError, CancelToken, ReadSeek, ResourceHandle, ResourceUri};
use omniview_viewer_text::session::TextViewerSession;
use omniview_viewer_text::GzipStatus;
use std::io::{Cursor, Read, Write};
use std::sync::Arc;
use std::time::{Duration, Instant};

struct Mem {
    uri: ResourceUri,
    bytes: Arc<[u8]>,
}

impl ResourceHandle for Mem {
    fn uri(&self) -> &ResourceUri {
        &self.uri
    }
    fn try_local_path(&self) -> Option<&std::path::Path> {
        None
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.bytes.len() as u64)
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        Ok(Box::new(Cursor::new(Arc::clone(&self.bytes))))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        Ok(Box::new(Cursor::new(Arc::clone(&self.bytes))))
    }
}

fn median(mut times: Vec<Duration>) -> Duration {
    times.sort();
    times[times.len() / 2]
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

/// Deterministic log lines (~80 B): timestamp, level, xorshift hex payload.
fn log_bytes(lines: usize, ending: u8) -> Vec<u8> {
    let mut out = Vec::with_capacity(lines * 80);
    let mut state = 0x9e37_79b9_7f4a_7c15u64;
    for i in 0..lines {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let level = ["INFO", "WARN", "ERROR", "DEBUG"][i % 4];
        out.extend_from_slice(
            format!(
                "2026-12-20T15:00:{:02}.{:03} {level} worker-{} req={:016x} needle-{} status=200 dur={}ms",
                i % 60,
                i % 1000,
                i % 8,
                state,
                i,
                state % 900 + 1
            )
            .as_bytes(),
        );
        out.push(ending);
    }
    out
}

fn gzip(bytes: &[u8]) -> Arc<[u8]> {
    let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    enc.write_all(bytes).unwrap();
    Arc::from(enc.finish().unwrap().into_boxed_slice())
}

fn open(bytes: &Arc<[u8]>, name: &str, ext: &str) -> TextViewerSession {
    TextViewerSession::open(
        Arc::new(Mem {
            uri: ResourceUri::parse(&format!("file:///{name}")).unwrap(),
            bytes: Arc::clone(bytes),
        }),
        ext,
    )
    .unwrap()
}

fn vm_rss_kib() -> u64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("VmRSS:"))
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|v| v.parse().ok())
        })
        .unwrap_or(0)
}

fn main() {
    // `cap` runs only the budget scenario in a fresh process so the RSS
    // delta is not masked by allocator reuse from the variant payloads.
    let cap_only = std::env::args().nth(1).as_deref() == Some("cap");
    let lines = 700_000usize;
    let lf = log_bytes(if cap_only { 20_000 } else { lines }, b'\n');
    let cr = if cap_only {
        Vec::new()
    } else {
        log_bytes(lines, b'\r')
    };
    assert!(cap_only || lf.len() == cr.len());
    println!(
        "payload {:.1} MiB, {lines} lines",
        lf.len() as f64 / 1048576.0
    );
    let variants: Vec<(&str, Arc<[u8]>, &str, &str)> = vec![
        (
            "LF",
            Arc::from(lf.clone().into_boxed_slice()),
            "app.log",
            "log",
        ),
        (
            "CR",
            Arc::from(cr.clone().into_boxed_slice()),
            "app.log",
            "log",
        ),
        ("gzip(LF)", gzip(&lf), "app.log.gz", "gz"),
        ("gzip(CR)", gzip(&cr), "app.log.gz", "gz"),
    ];
    for (label, bytes, name, ext) in variants.iter().filter(|_| !cap_only) {
        let mut opens = Vec::new();
        let mut indexes = Vec::new();
        let mut jumps = Vec::new();
        for _ in 0..3 {
            let t = Instant::now();
            let session = open(bytes, name, ext);
            let first = session.read_viewport(0, 60, 0, 300).unwrap();
            assert_eq!(first.lines.len(), 60);
            opens.push(t.elapsed());
            let t = Instant::now();
            let (total, complete) = session
                .complete_background_index(&CancelToken::new())
                .unwrap();
            assert!(complete && total == lines as u64, "{label} total={total}");
            indexes.push(t.elapsed());
            // Deep jump near EOF; byte offset must match the LF original
            // exactly (CR conversion is length-preserving).
            let t = Instant::now();
            let rows = session
                .read_context_lines((lines - 2) as u64, 1, 1, 0, 300)
                .unwrap();
            jumps.push(t.elapsed());
            let row = rows
                .iter()
                .find(|r| r.line_number == (lines - 2) as u64)
                .unwrap();
            assert!(row.text.contains(&format!("needle-{}", lines - 2)));
            drop(session);
        }
        println!(
            "{label:9} stored {:6.1} MiB  open+first {:7.1} ms  full-index {:7.1} ms  deep-jump {:6.2} ms",
            bytes.len() as f64 / 1048576.0,
            ms(median(opens)),
            ms(median(indexes)),
            ms(median(jumps)),
        );
    }

    // Shared 256 MiB budget: payload beyond the cap opens as Budget partial
    // at exactly the cap; a second gzip while held gets no budget; closing
    // releases it for a later complete open.
    // Stream the >cap payload into the encoder so the plain bytes never
    // sit in memory beside the snapshot being measured.
    let big_gz = {
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        let mut plain = 0usize;
        for chunk in 0..36 {
            let part = log_bytes(100_000, b'\n');
            plain += part.len();
            enc.write_all(&part).unwrap();
            let _ = chunk;
        }
        println!("cap payload {:.1} MiB", plain as f64 / 1048576.0);
        Arc::from(enc.finish().unwrap().into_boxed_slice())
    };
    let rss_before = vm_rss_kib();
    let t = Instant::now();
    let session = open(&big_gz, "big.log.gz", "gz");
    let open_ms = ms(t.elapsed());
    let info = session.info();
    assert_eq!(info.gzip, Some(GzipStatus::Budget));
    assert_eq!(info.file_size, 256 * 1024 * 1024);
    let small_gz = gzip(&lf[..1_000_000]);
    // Budget fully held: a second gzip open retains zero bytes and fails
    // with gzip_budget instead of opening partial.
    let second = TextViewerSession::open(
        Arc::new(Mem {
            uri: ResourceUri::parse("file:///small.log.gz").unwrap(),
            bytes: Arc::clone(&small_gz),
        }),
        "gz",
    );
    println!(
        "gzip>cap open {open_ms:.1} ms status={:?} size={} MiB VmRSS +{:.0} MiB; second while held: {}",
        info.gzip,
        info.file_size / 1048576,
        (vm_rss_kib().saturating_sub(rss_before)) as f64 / 1024.0,
        if second.is_err() { "Err(gzip_budget)" } else { "opened" },
    );
    drop(second);
    drop(session);
    let again = open(&small_gz, "small.log.gz", "gz");
    assert_eq!(again.info().gzip, Some(GzipStatus::Complete));
    println!("after close, small gzip reopens Complete (budget released)");
}
