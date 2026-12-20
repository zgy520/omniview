//! IMG-08 measurement: merged-composite decode cost on a synthetic
//! 6000x4000 RGB RLE PSD (deterministic gradient planes, generated in
//! memory, not a real Photoshop sample). Run with `--release`.

use omniview_viewer_image::psd_preview::decode_psd_composite;
use std::io::Cursor;
use std::time::Instant;

fn vm_hwm_kib() -> u64 {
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

fn main() {
    let (width, height) = (6000u32, 4000u32);
    let mut bytes = Vec::new();
    bytes.extend_from_slice(b"8BPS");
    bytes.extend_from_slice(&1u16.to_be_bytes());
    bytes.extend_from_slice(&[0u8; 6]);
    bytes.extend_from_slice(&3u16.to_be_bytes());
    bytes.extend_from_slice(&height.to_be_bytes());
    bytes.extend_from_slice(&width.to_be_bytes());
    bytes.extend_from_slice(&8u16.to_be_bytes());
    bytes.extend_from_slice(&3u16.to_be_bytes());
    bytes.extend_from_slice(&0u32.to_be_bytes()); // color mode data
    bytes.extend_from_slice(&0u32.to_be_bytes()); // image resources
    bytes.extend_from_slice(&0u32.to_be_bytes()); // layer/mask
    bytes.extend_from_slice(&1u16.to_be_bytes()); // RLE

    // Gradient rows, literal PackBits runs.
    let mut encoded_rows: Vec<Vec<u8>> = Vec::new();
    for channel in 0..3u32 {
        for y in 0..height {
            let row: Vec<u8> = (0..width)
                .map(|x| ((x / 24 + y / 16 + channel * 61) % 256) as u8)
                .collect();
            let mut enc = Vec::new();
            for chunk in row.chunks(128) {
                enc.push((chunk.len() - 1) as u8);
                enc.extend_from_slice(chunk);
            }
            encoded_rows.push(enc);
        }
    }
    for enc in &encoded_rows {
        bytes.extend_from_slice(&(enc.len() as u16).to_be_bytes());
    }
    for enc in &encoded_rows {
        bytes.extend_from_slice(enc);
    }
    println!(
        "synthetic PSD: {}x{} RGB RLE, {:.1} MiB",
        width,
        height,
        bytes.len() as f64 / 1048576.0
    );

    let before = vm_hwm_kib();
    let mut times = Vec::new();
    for _ in 0..5 {
        let start = Instant::now();
        let out = decode_psd_composite(&mut Cursor::new(bytes.clone())).expect("decode");
        times.push(start.elapsed());
        assert_eq!(out.image.dimensions(), (width, height));
    }
    times.sort();
    println!(
        "decode median: {:?}; VmHWM delta: {} KiB",
        times[times.len() / 2],
        vm_hwm_kib().saturating_sub(before)
    );
}
