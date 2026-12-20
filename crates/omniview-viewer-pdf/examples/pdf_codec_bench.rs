//! PDF-06 measurement: bitmap encode/decode cost of the PDF page pipeline
//! on deterministic synthetic pages (text / photo / engineering drawing),
//! comparing the current settings (PNG Fast+Sub, JPEG q88 for text-free
//! photo pages) against zero-new-dependency alternatives already in the
//! `image` crate (PNG levels/filters, JPEG qualities, lossless WebP).
//!
//! Scope note: this measures encode + `image`-crate decode + bytes on
//! synthetic RGB buffers only. PDFium rasterization and WebView2
//! decode/compositing are NOT measured here (no pdfium.dll / WebView2 on
//! the Linux dev machine); decode numbers are a same-codec proxy, not
//! end-to-end figures. Run with `--release`.

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::codecs::webp::WebPEncoder;
use image::{ColorType, ImageEncoder};
use std::time::Instant;

fn lcg(state: &mut u64) -> u64 {
    *state = state
        .wrapping_mul(6364136223846793005)
        .wrapping_add(1442695040888963407);
    *state >> 33
}

/// A4 at 100% zoom / DPR 1 (quantized scale 1.5): 893x1263.
const W: u32 = 893;
const H: u32 = 1263;

fn text_page() -> Vec<u8> {
    // White page, ~46 lines of glyph-like strokes with gray AA edges,
    // a heading band and a small table grid: stands in for a text page.
    let mut rgb = vec![255u8; (W * H * 3) as usize];
    let put = |rgb: &mut Vec<u8>, x: u32, y: u32, v: u8| {
        if x < W && y < H {
            let i = ((y * W + x) * 3) as usize;
            rgb[i] = v;
            rgb[i + 1] = v;
            rgb[i + 2] = v;
        }
    };
    let mut s = 0x1234_5678u64;
    for line in 0..46u32 {
        let y0 = 70 + line * 25;
        let mut x = 64u32;
        while x < W - 90 {
            let glyph_w = 5 + (lcg(&mut s) % 6) as u32;
            let strokes = 1 + (lcg(&mut s) % 3) as u32;
            for st in 0..strokes {
                let sx = x + st * 3;
                for dy in 0..11u32 {
                    if !lcg(&mut s).is_multiple_of(5) {
                        put(&mut rgb, sx, y0 + dy, 25);
                        put(&mut rgb, sx + 1, y0 + dy, 90); // AA edge
                    }
                }
            }
            x += glyph_w + 4;
            if lcg(&mut s).is_multiple_of(7) {
                x += 10; // word gap
            }
        }
    }
    for x in 64..W - 64 {
        put(&mut rgb, x, 48, 40);
        put(&mut rgb, x, 49, 40);
    }
    rgb
}

fn photo_page() -> Vec<u8> {
    // Smooth gradient field + deterministic per-pixel noise: stands in
    // for a scanned/photo page (high entropy, no text layer).
    let mut rgb = vec![0u8; (W * H * 3) as usize];
    let mut s = 0x9e37_79b9u64;
    for y in 0..H {
        for x in 0..W {
            let i = ((y * W + x) * 3) as usize;
            let n = (lcg(&mut s) % 25) as i32 - 12;
            let r = ((x * 255 / W) as i32 + n).clamp(0, 255) as u8;
            let g = ((y * 255 / H) as i32 + n).clamp(0, 255) as u8;
            let b = (((x + y) * 255 / (W + H)) as i32 - n).clamp(0, 255) as u8;
            rgb[i] = r;
            rgb[i + 1] = g;
            rgb[i + 2] = b;
        }
    }
    rgb
}

fn drawing_page() -> Vec<u8> {
    // White page, thin colored lines/diagonals/circle outlines + small
    // dimension text strokes: stands in for an engineering drawing.
    let mut rgb = vec![255u8; (W * H * 3) as usize];
    let put = |rgb: &mut Vec<u8>, x: i32, y: i32, c: [u8; 3]| {
        if x >= 0 && y >= 0 && (x as u32) < W && (y as u32) < H {
            let i = ((y as u32 * W + x as u32) * 3) as usize;
            rgb[i..i + 3].copy_from_slice(&c);
        }
    };
    for gx in (60..W - 40).step_by(56) {
        for y in 60..H - 60 {
            put(&mut rgb, gx as i32, y as i32, [200, 210, 225]);
        }
    }
    for gy in (60..H - 40).step_by(56) {
        for x in 60..W - 60 {
            put(&mut rgb, x as i32, gy as i32, [200, 210, 225]);
        }
    }
    for t in 0..1400 {
        let x = 80 + t / 2;
        let y = 100 + t * 3 / 4;
        put(&mut rgb, x, y, [20, 20, 160]);
        put(&mut rgb, x, y + 1, [120, 120, 210]);
        put(&mut rgb, W as i32 - x, y, [170, 30, 30]);
    }
    for ring in 0..3 {
        let r = 90.0 + ring as f64 * 55.0;
        for deg in 0..3600 {
            let a = deg as f64 * std::f64::consts::PI / 1800.0;
            let x = (W as f64 / 2.0 + r * a.cos()) as i32;
            let y = (H as f64 / 2.0 + r * a.sin()) as i32;
            put(&mut rgb, x, y, [30, 120, 30]);
        }
    }
    rgb
}

struct Row {
    name: &'static str,
    bytes: usize,
    enc_ms: f64,
    dec_ms: f64,
    psnr: f64,
    white_mae: f64,
}

fn median(mut v: Vec<f64>) -> f64 {
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    v[v.len() / 2]
}

fn measure(name: &'static str, rgb: &[u8], encode: impl Fn(&[u8]) -> Vec<u8>) -> Row {
    let mut enc = Vec::new();
    let mut encoded = Vec::new();
    for _ in 0..7 {
        let t = Instant::now();
        encoded = encode(rgb);
        enc.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    let mut dec = Vec::new();
    let mut decoded = Vec::new();
    for _ in 0..7 {
        let t = Instant::now();
        decoded = image::load_from_memory(&encoded)
            .expect("decode")
            .to_rgb8()
            .into_raw();
        dec.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    let mut se = 0f64;
    let mut white_err = 0f64;
    let mut white_n = 0u64;
    for (a, b) in rgb.iter().zip(decoded.iter()) {
        let d = *a as f64 - *b as f64;
        se += d * d;
        if *a == 255 {
            white_err += d.abs();
            white_n += 1;
        }
    }
    let mse = se / rgb.len() as f64;
    let psnr = if mse == 0.0 {
        f64::INFINITY
    } else {
        10.0 * (255.0f64 * 255.0 / mse).log10()
    };
    Row {
        name,
        bytes: encoded.len(),
        enc_ms: median(enc),
        dec_ms: median(dec),
        psnr,
        white_mae: if white_n > 0 {
            white_err / white_n as f64
        } else {
            0.0
        },
    }
}

fn png(rgb: &[u8], c: CompressionType, f: FilterType) -> Vec<u8> {
    let mut out = Vec::new();
    PngEncoder::new_with_quality(&mut out, c, f)
        .write_image(rgb, W, H, ColorType::Rgb8.into())
        .expect("png");
    out
}

fn jpeg(rgb: &[u8], q: u8) -> Vec<u8> {
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, q)
        .write_image(rgb, W, H, ColorType::Rgb8.into())
        .expect("jpeg");
    out
}

fn webp_lossless(rgb: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    WebPEncoder::new_lossless(&mut out)
        .write_image(rgb, W, H, ColorType::Rgb8.into())
        .expect("webp");
    out
}

fn main() {
    // BGRA->RGB conversion cost (pipeline stage before encode), 1.13 MP.
    let bgra = vec![200u8; (W * H * 4) as usize];
    let mut conv = Vec::new();
    for _ in 0..15 {
        let t = Instant::now();
        let mut rgb = Vec::with_capacity((W * H * 3) as usize);
        for px in bgra.as_chunks::<4>().0 {
            rgb.extend_from_slice(&[px[2], px[1], px[0]]);
        }
        std::hint::black_box(&rgb);
        conv.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    println!(
        "page {W}x{H} ({:.2} MP), BGRA->RGB median {:.2} ms",
        (W * H) as f64 / 1e6,
        median(conv)
    );
    // BGRA->RGB variants: current extend_from_slice vs pre-sized chunks.
    let mut conv2 = Vec::new();
    for _ in 0..15 {
        let t = Instant::now();
        let mut rgb = vec![0u8; (W * H * 3) as usize];
        for (dst, px) in rgb
            .as_chunks_mut::<3>()
            .0
            .iter_mut()
            .zip(bgra.as_chunks::<4>().0)
        {
            dst[0] = px[2];
            dst[1] = px[1];
            dst[2] = px[0];
        }
        std::hint::black_box(&rgb);
        conv2.push(t.elapsed().as_secs_f64() * 1000.0);
    }
    println!("BGRA->RGB pre-sized chunks median {:.2} ms", median(conv2));

    for (label, rgb) in [
        ("text", text_page()),
        ("photo", photo_page()),
        ("drawing", drawing_page()),
    ] {
        println!("\n== {label} page ==");
        println!(
            "{:<26} {:>10} {:>9} {:>9} {:>8} {:>10}",
            "codec", "bytes", "enc ms", "dec ms", "PSNR dB", "white MAE"
        );
        let rows = [
            measure("PNG Fast/Sub (current)", &rgb, |r| {
                png(r, CompressionType::Fast, FilterType::Sub)
            }),
            measure("PNG Fast/NoFilter", &rgb, |r| {
                png(r, CompressionType::Fast, FilterType::NoFilter)
            }),
            measure("PNG Fast/Paeth", &rgb, |r| {
                png(r, CompressionType::Fast, FilterType::Paeth)
            }),
            measure("PNG Default/Sub", &rgb, |r| {
                png(r, CompressionType::Default, FilterType::Sub)
            }),
            measure("PNG Fast/Adaptive", &rgb, |r| {
                png(r, CompressionType::Fast, FilterType::Adaptive)
            }),
            measure("PNG Default/Adaptive", &rgb, |r| {
                png(r, CompressionType::Default, FilterType::Adaptive)
            }),
            measure("PNG Best/Adaptive", &rgb, |r| {
                png(r, CompressionType::Best, FilterType::Adaptive)
            }),
            measure("WebP lossless", &rgb, webp_lossless),
            measure("JPEG q92", &rgb, |r| jpeg(r, 92)),
            measure("JPEG q88 (current)", &rgb, |r| jpeg(r, 88)),
            measure("JPEG q82", &rgb, |r| jpeg(r, 82)),
            measure("JPEG q75", &rgb, |r| jpeg(r, 75)),
        ];
        for row in rows {
            println!(
                "{:<26} {:>10} {:>9.2} {:>9.2} {:>8.1} {:>10.3}",
                row.name, row.bytes, row.enc_ms, row.dec_ms, row.psnr, row.white_mae
            );
        }
    }
}
