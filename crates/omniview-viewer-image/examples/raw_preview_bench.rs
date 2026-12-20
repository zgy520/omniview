//! IMG-06 measurement: embedded-preview extraction cost on a synthetic
//! ~45 MiB TIFF-IFD RAW (deterministic, generated in memory, not a real
//! camera sample). Run with `--release`.

use image::{DynamicImage, ImageFormat};
use omniview_viewer_image::raw_preview::extract_raw_preview;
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

fn put(bytes: &mut Vec<u8>, offset: usize, data: &[u8]) {
    if bytes.len() < offset + data.len() {
        bytes.resize(offset + data.len(), 0);
    }
    bytes[offset..offset + data.len()].copy_from_slice(data);
}

fn ifd(bytes: &mut Vec<u8>, offset: usize, entries: &[(u16, u16, u32, u32)], next: u32) {
    let mut data = Vec::new();
    data.extend_from_slice(&(entries.len() as u16).to_le_bytes());
    for (tag, ty, count, value) in entries {
        data.extend_from_slice(&tag.to_le_bytes());
        data.extend_from_slice(&ty.to_le_bytes());
        data.extend_from_slice(&count.to_le_bytes());
        data.extend_from_slice(&value.to_le_bytes());
    }
    data.extend_from_slice(&next.to_le_bytes());
    put(bytes, offset, &data);
}

fn main() {
    // 1600x1067 preview JPEG (gradient so it compresses like a photo).
    let mut img = image::RgbImage::new(1600, 1067);
    for (x, y, px) in img.enumerate_pixels_mut() {
        *px = image::Rgb([
            (x * 255 / 1600) as u8,
            (y * 255 / 1067) as u8,
            ((x + y) % 251) as u8,
        ]);
    }
    let mut preview = Vec::new();
    DynamicImage::ImageRgb8(img)
        .write_to(&mut Cursor::new(&mut preview), ImageFormat::Jpeg)
        .expect("jpeg");

    let sensor_len = 45 * 1024 * 1024usize;
    let preview_off = 8192usize;
    let sensor_off = preview_off + preview.len() + 4096;
    let mut bytes = b"II*\0".to_vec();
    bytes.extend_from_slice(&8u32.to_le_bytes());
    put(&mut bytes, preview_off, &preview);
    bytes.resize(sensor_off + sensor_len, 0x5A); // fake sensor strip
    ifd(
        &mut bytes,
        1024,
        &[
            (256, 4, 1, 6000),
            (257, 4, 1, 4000),
            (259, 3, 1, 34713),
            (262, 3, 1, 32803),
            (273, 4, 1, sensor_off as u32),
            (279, 4, 1, sensor_len as u32),
        ],
        0,
    );
    ifd(
        &mut bytes,
        512,
        &[
            (254, 4, 1, 1),
            (256, 4, 1, 1600),
            (257, 4, 1, 1067),
            (259, 3, 1, 7),
            (262, 3, 1, 6),
            (273, 4, 1, preview_off as u32),
            (279, 4, 1, preview.len() as u32),
        ],
        0,
    );
    ifd(&mut bytes, 8, &[(274, 3, 1, 1), (330, 4, 1, 1024)], 512);
    println!(
        "synthetic RAW: {:.1} MiB, preview JPEG {} KiB",
        bytes.len() as f64 / 1048576.0,
        preview.len() / 1024
    );

    let hwm_before = vm_hwm_kib();
    let mut times = Vec::new();
    for _ in 0..21 {
        let start = Instant::now();
        let found = extract_raw_preview(&mut Cursor::new(&bytes)).expect("preview");
        times.push(start.elapsed());
        assert_eq!((found.width, found.height), (1600, 1067));
        assert_eq!(found.original_width, Some(6000));
    }
    times.sort();
    println!(
        "extract median {:?} (min {:?}, max {:?}), VmHWM delta {} KiB",
        times[times.len() / 2],
        times[0],
        times[times.len() - 1],
        vm_hwm_kib().saturating_sub(hwm_before)
    );
}
