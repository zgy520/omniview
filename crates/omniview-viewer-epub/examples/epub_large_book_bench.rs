//! EPUB-09 measurement: large-book / oversized-chapter costs on deterministic
//! synthetic books generated in memory (not real publisher samples).
//! Run with `--release`.
//!
//! Covers: 1500-chapter open, ~4 MiB single chapter process (cold/cached),
//! GBK (non-UTF-8) chapter, 32 MiB media entry full re-reads (the pre-fix
//! Range path) vs bounded range reads, and IDPF/Adobe font deobfuscation.

use omniview_core::{AppError, ByteRangeSpec, CancelToken, ReadSeek, ResourceHandle, ResourceUri};
use omniview_viewer_epub::font::{deobfuscate_font, FontObfuscation};
use omniview_viewer_epub::session::EpubViewerSession;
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

fn build_epub(entries: &[(&str, Vec<u8>)]) -> Arc<[u8]> {
    let mut buf = Vec::new();
    {
        let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
        let stored = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        w.start_file("mimetype", stored).unwrap();
        w.write_all(b"application/epub+zip").unwrap();
        let opts = zip::write::SimpleFileOptions::default();
        for (name, data) in entries {
            w.start_file(*name, opts).unwrap();
            w.write_all(data).unwrap();
        }
        w.finish().unwrap();
    }
    Arc::from(buf.into_boxed_slice())
}

fn container(opf: &str) -> (&'static str, Vec<u8>) {
    (
        "META-INF/container.xml",
        format!(
            "<?xml version=\"1.0\"?><container version=\"1.0\" xmlns=\"urn:oasis:names:tc:opendocument:xmlns:container\"><rootfiles><rootfile full-path=\"{opf}\" media-type=\"application/oebps-package+xml\"/></rootfiles></container>"
        )
        .into_bytes(),
    )
}

fn open(bytes: Arc<[u8]>) -> EpubViewerSession {
    EpubViewerSession::open(Arc::new(Mem {
        uri: ResourceUri::parse("file:///bench/book.epub").unwrap(),
        bytes,
    }))
    .unwrap()
}

fn main() {
    // ---- 1500-chapter book: open + book_info (layout hints) ----
    let mut manifest = String::new();
    let mut spine = String::new();
    let mut entries: Vec<(String, Vec<u8>)> = Vec::new();
    for i in 0..1500 {
        manifest.push_str(&format!(
            "<item id=\"c{i}\" href=\"ch{i}.xhtml\" media-type=\"application/xhtml+xml\"/>"
        ));
        spine.push_str(&format!("<itemref idref=\"c{i}\"/>"));
        entries.push((
            format!("OEBPS/ch{i}.xhtml"),
            format!(
                "<html><body><h1>Chapter {i}</h1><p>{}</p></body></html>",
                "正文内容。".repeat(40)
            )
            .into_bytes(),
        ));
    }
    let opf = format!(
        "<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" version=\"3.0\" unique-identifier=\"bid\"><metadata xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><dc:title>Big</dc:title><dc:identifier id=\"bid\">urn:uuid:12345678-1234-1234-1234-1234567890ab</dc:identifier><dc:language>zh</dc:language></metadata><manifest>{manifest}</manifest><spine>{spine}</spine></package>"
    );
    let mut all: Vec<(&str, Vec<u8>)> = vec![container("OEBPS/content.opf")];
    all.push(("OEBPS/content.opf", opf.into_bytes()));
    let owned: Vec<(String, Vec<u8>)> = entries;
    for (name, data) in &owned {
        all.push((name.as_str(), data.clone()));
    }
    let big = build_epub(&all);
    println!(
        "1500-chapter book: {:.1} KiB zip",
        big.len() as f64 / 1024.0
    );
    let mut times = Vec::new();
    for _ in 0..11 {
        let start = Instant::now();
        let session = open(Arc::clone(&big));
        let info = session.book_info();
        assert_eq!(info.spine_count, 1500);
        times.push(start.elapsed());
    }
    println!("open+book_info median {:?}", median(times));

    // ---- Oversized chapter (~4 MiB, 20k paragraphs) + GBK chapter + media ----
    let para = "<p>这是一段用于测量的正文，包含标点符号、English words and numbers 12345，继续填充到足够长度。</p>";
    let huge_body = para.repeat(20_000);
    let huge = format!("<html><head><title>Huge</title></head><body>{huge_body}</body></html>");
    let gbk_text = format!(
        "<?xml version=\"1.0\" encoding=\"GBK\"?><html><body>{}</body></html>",
        "<p>中文段落内容测试编码转换性能。</p>".repeat(8_000)
    );
    let (gbk_bytes, _, _) = encoding_rs::GBK.encode(&gbk_text);
    // 32 MiB media: deterministic LCG bytes (incompressible-ish, like audio).
    let mut media = vec![0u8; 32 * 1024 * 1024];
    let mut state: u32 = 0x1234_5678;
    for b in media.iter_mut() {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        *b = (state >> 24) as u8;
    }
    let opf2 = "<?xml version=\"1.0\"?><package xmlns=\"http://www.idpf.org/2007/opf\" version=\"2.0\" unique-identifier=\"bid\"><metadata xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><dc:title>Mixed</dc:title><dc:identifier id=\"bid\">urn:uuid:12345678-1234-1234-1234-1234567890ab</dc:identifier><dc:language>zh</dc:language></metadata><manifest><item id=\"h\" href=\"huge.xhtml\" media-type=\"application/xhtml+xml\"/><item id=\"g\" href=\"gbk.xhtml\" media-type=\"application/xhtml+xml\"/><item id=\"fx\" href=\"fixed.xhtml\" media-type=\"application/xhtml+xml\" properties=\"rendition:layout-pre-paginated\"/><item id=\"m\" href=\"audio.mp3\" media-type=\"audio/mpeg\"/></manifest><spine><itemref idref=\"h\"/><itemref idref=\"g\"/><itemref idref=\"fx\"/></spine></package>";
    let mixed = build_epub(&[
        container("OEBPS/content.opf"),
        ("OEBPS/content.opf", opf2.as_bytes().to_vec()),
        ("OEBPS/huge.xhtml", huge.into_bytes()),
        ("OEBPS/gbk.xhtml", gbk_bytes.into_owned()),
        (
            "OEBPS/fixed.xhtml",
            b"<html><head><meta name=\"viewport\" content=\"width=800,height=1200\"/></head><body><p>fixed</p></body></html>".to_vec(),
        ),
        ("OEBPS/audio.mp3", media),
    ]);
    println!(
        "mixed book (huge+GBK+fixed+32MiB media): {:.1} MiB zip",
        mixed.len() as f64 / 1048576.0
    );

    let mut cold = Vec::new();
    let mut warm = Vec::new();
    for _ in 0..7 {
        let session = open(Arc::clone(&mixed));
        let start = Instant::now();
        let ch = session.read_chapter(0).unwrap();
        cold.push(start.elapsed());
        assert!(ch.html.len() > 3 * 1024 * 1024);
        let start = Instant::now();
        let _ = session.read_chapter(0).unwrap();
        warm.push(start.elapsed());
    }
    println!(
        "huge chapter cold process median {:?}, cached median {:?}",
        median(cold),
        median(warm)
    );

    let mut gbk_times = Vec::new();
    for _ in 0..7 {
        let session = open(Arc::clone(&mixed));
        let start = Instant::now();
        let ch = session.read_chapter(1).unwrap();
        gbk_times.push(start.elapsed());
        assert!(ch.html.contains("中文段落"));
    }
    println!("GBK chapter cold process median {:?}", median(gbk_times));

    // Media: full re-read per Range request (pre-fix behaviour; entry > 8 MiB
    // is never in the entry cache).
    let session = open(Arc::clone(&mixed));
    let mut full = Vec::new();
    for _ in 0..5 {
        let start = Instant::now();
        let (bytes, _) = session.read_resource_arc("OEBPS/audio.mp3").unwrap();
        let _slice = &bytes[16 * 1024 * 1024..16 * 1024 * 1024 + 64 * 1024];
        full.push(start.elapsed());
    }
    println!("32MiB media full re-read+slice median {:?}", median(full));

    // Bounded range reads: 64 KiB at start / middle / end.
    let cancel = CancelToken::new();
    for (label, start_off) in [
        ("start", 0u64),
        ("middle", 16 * 1024 * 1024),
        ("end-64KiB", 32 * 1024 * 1024 - 64 * 1024),
    ] {
        let mut times = Vec::new();
        for _ in 0..5 {
            let start = Instant::now();
            let out = session
                .read_resource_range(
                    "OEBPS/audio.mp3",
                    ByteRangeSpec::From {
                        start: start_off,
                        end: Some(start_off + 64 * 1024 - 1),
                    },
                    &cancel,
                )
                .unwrap()
                .expect("range supported");
            times.push(start.elapsed());
            let omniview_core::AssetRangeOutcome::Satisfied(out) = out else {
                panic!("range must be satisfiable");
            };
            assert_eq!(out.bytes.len(), 64 * 1024);
            assert_eq!(out.total, 32 * 1024 * 1024);
        }
        println!(
            "32MiB media range 64KiB @{label} median {:?}",
            median(times)
        );
    }

    // Font deobfuscation: only the first ~1 KiB is XORed; cost is the copy.
    for (label, kind) in [
        ("IDPF", FontObfuscation::Idpf),
        ("Adobe", FontObfuscation::Adobe),
    ] {
        let mut times = Vec::new();
        for _ in 0..21 {
            let font = vec![0x5Au8; 4 * 1024 * 1024];
            let start = Instant::now();
            let out = deobfuscate_font(kind, "urn:uuid:12345678-1234-1234-1234-1234567890ab", font);
            times.push(start.elapsed());
            assert_eq!(out.len(), 4 * 1024 * 1024);
        }
        println!("{label} deobfuscate 4MiB font median {:?}", median(times));
    }
}
