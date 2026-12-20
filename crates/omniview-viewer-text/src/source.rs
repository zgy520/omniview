//! Seekable views of text bytes. Both adapters preserve the resource identity; offsets
//! are always relative to the uncompressed stream, including its BOM.
use crate::index::NewlineMode;
use omniview_core::{
    AppError, CancelToken, LiveResourceStat, ObservationScope, ReadSeek, ResourceAvailability,
    ResourceHandle, ResourceObservation, ResourceStatusCapabilities, ResourceUri, SourceRevision,
};
use serde::{Deserialize, Serialize};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

pub(crate) const BLOCK: usize = 64 * 1024;
static REMAINING: AtomicUsize = AtomicUsize::new(256 * 1024 * 1024);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum GzipStatus {
    Complete,
    Budget,
    Truncated,
    Invalid,
}

struct Snapshot {
    budget: &'static AtomicUsize,
    pages: Vec<Box<[u8]>>,
    len: usize,
}

impl Drop for Snapshot {
    fn drop(&mut self) {
        self.pages.clear();
        self.budget.fetch_add(self.len, Ordering::AcqRel);
    }
}

struct Expanded(ResourceUri, Arc<Snapshot>);
struct Pages(Arc<Snapshot>, u64);

impl Read for Pages {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.1 >= self.0.len as u64 {
            return Ok(0);
        }
        let pos = self.1 as usize;
        let mut src = &self.0.pages[pos / BLOCK][pos % BLOCK..];
        let n = src.read(buf)?;
        self.1 += n as u64;
        Ok(n)
    }
}

fn seek_to(current: u64, len: u64, from: SeekFrom) -> io::Result<u64> {
    match from {
        SeekFrom::Start(n) => Some(n),
        SeekFrom::Current(delta) => current.checked_add_signed(delta),
        SeekFrom::End(delta) => len.checked_add_signed(delta),
    }
    .ok_or_else(|| io::ErrorKind::InvalidInput.into())
}

impl Seek for Pages {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        self.1 = seek_to(self.1, self.0.len as u64, from)?;
        Ok(self.1)
    }
}

impl Expanded {
    fn snapshot_observation(&self) -> ResourceObservation {
        // The decompressed bytes are an immutable in-memory snapshot. The
        // revision token identifies this snapshot instance (kept alive by
        // the handle) and proves byte identity for continuous reads of the
        // snapshot itself; the original compressed file is observed through
        // the engine baseline handle, not through this adapter.
        let mut token = Vec::with_capacity(16);
        token.extend_from_slice(&(Arc::as_ptr(&self.1) as usize).to_le_bytes());
        token.extend_from_slice(&(self.1.len as u64).to_le_bytes());
        ResourceObservation {
            scope: ObservationScope::ImmutableSnapshot,
            availability: ResourceAvailability::Available,
            read_access: ResourceAvailability::Available,
            size_bytes: Some(self.1.len as u64),
            modified_unix_nanos: None,
            created_unix_nanos: None,
            object_identity: None,
            source_revision: Some(SourceRevision {
                scope: "expanded_snapshot".to_string(),
                token,
                proves_bytes_unchanged: true,
            }),
            capabilities: ResourceStatusCapabilities {
                live_stat: false,
                immutable_snapshot: true,
                bounded_sampling: false,
                object_identity: false,
                source_revision: true,
            },
        }
    }
}

impl ResourceHandle for Expanded {
    fn uri(&self) -> &ResourceUri {
        &self.0
    }
    fn try_local_path(&self) -> Option<&Path> {
        None
    }
    fn size_bytes(&self) -> Option<u64> {
        Some(self.1.len as u64)
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        Ok(Box::new(Pages(self.1.clone(), 0)))
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        Ok(Box::new(Pages(self.1.clone(), 0)))
    }
    fn status_capabilities(&self) -> ResourceStatusCapabilities {
        self.snapshot_observation().capabilities
    }
    fn observe_status(&self, cancel: &CancelToken) -> Result<ResourceObservation, AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        Ok(self.snapshot_observation())
    }
    fn open_seekable_reader_observed(
        &self,
        cancel: &CancelToken,
    ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
        if cancel.is_cancelled() {
            return Err(AppError::resource_status_error("cancelled", true));
        }
        Ok((self.open_seekable_reader()?, self.snapshot_observation()))
    }
}

pub(crate) fn expand(
    input: &dyn ResourceHandle,
) -> Result<(Arc<dyn ResourceHandle>, GzipStatus), AppError> {
    let mut reader = input.open_seekable_reader()?;
    let mut header = [0; 3];
    if reader.read_exact(&mut header).is_err() || header != [0x1f, 0x8b, 8] {
        return Err(AppError::unsupported_format());
    }
    reader
        .rewind()
        .map_err(|_| AppError::corrupted_document("gzip_seek"))?;
    let (data, status) = inflate(reader, &REMAINING)?;
    Ok((
        Arc::new(Expanded(input.uri().clone(), Arc::new(data))),
        status,
    ))
}

fn inflate(
    input: impl Read,
    budget: &'static AtomicUsize,
) -> Result<(Snapshot, GzipStatus), AppError> {
    let mut decoder = flate2::read::MultiGzDecoder::new(input);
    let mut data = Snapshot {
        budget,
        pages: Vec::new(),
        len: 0,
    };
    let status = 'pages: loop {
        // Decode straight into the retained page; copying each 64 KiB page
        // out of a scratch buffer doubled the memory traffic at the cap.
        let mut page = vec![0; BLOCK];
        let mut filled = 0;
        let mut end = None;
        while filled < BLOCK {
            // At the exact limit still verify the trailer. One byte distinguishes EOF
            // from an over-budget stream without retaining another page.
            let want =
                (BLOCK - filled).min(budget.load(Ordering::Acquire).saturating_sub(filled).max(1));
            match decoder.read(&mut page[filled..filled + want]) {
                Ok(0) => end = Some(GzipStatus::Complete),
                Ok(n) => filled += n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => {
                    end = Some(GzipStatus::Truncated)
                }
                Err(_) => end = Some(GzipStatus::Invalid),
            }
            if end.is_some() || filled > budget.load(Ordering::Acquire) {
                break;
            }
        }
        let available = budget
            .try_update(Ordering::AcqRel, Ordering::Acquire, |left| {
                Some(left.saturating_sub(filled))
            })
            .unwrap();
        let keep = filled.min(available);
        data.len += keep;
        if keep > 0 {
            page.truncate(keep);
            data.pages.push(page.into_boxed_slice());
        }
        if data.pages.len() == 1 && !crate::provider::looks_like_text(&data.pages[0]) {
            return Err(AppError::unsupported_format());
        }
        if keep < filled || (keep < BLOCK && end.is_none()) {
            break 'pages GzipStatus::Budget;
        }
        if let Some(status) = end {
            break 'pages status;
        }
    };
    if data.len == 0 {
        return Err(if status == GzipStatus::Budget {
            AppError::internal("gzip_budget")
        } else {
            AppError::corrupted_document("gzip_empty")
        });
    }
    Ok((data, status))
}

pub(crate) struct CrSource(pub Arc<dyn ResourceHandle>, pub NewlineMode);

impl ResourceHandle for CrSource {
    fn uri(&self) -> &ResourceUri {
        self.0.uri()
    }
    fn try_local_path(&self) -> Option<&Path> {
        None
    }
    fn size_bytes(&self) -> Option<u64> {
        self.0.size_bytes()
    }
    fn live_stat(&self) -> Result<Option<LiveResourceStat>, AppError> {
        self.0.live_stat()
    }
    fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
        Ok(self.open_seekable_reader()?)
    }
    fn open_seekable_reader(&self) -> Result<Box<dyn ReadSeek + Send>, AppError> {
        Ok(Box::new(CrReader {
            inner: self.0.open_seekable_reader()?,
            mode: self.1,
            pos: 0,
            start: 0,
            block: Vec::new(),
            loaded: false,
        }))
    }
    fn status_capabilities(&self) -> ResourceStatusCapabilities {
        self.0.status_capabilities()
    }
    fn observe_status(&self, cancel: &CancelToken) -> Result<ResourceObservation, AppError> {
        // CR normalization preserves byte length and source identity, so the
        // inner observation describes this view's source exactly.
        self.0.observe_status(cancel)
    }
    fn open_seekable_reader_observed(
        &self,
        cancel: &CancelToken,
    ) -> Result<(Box<dyn ReadSeek + Send>, ResourceObservation), AppError> {
        let (inner, obs) = self.0.open_seekable_reader_observed(cancel)?;
        Ok((
            Box::new(CrReader {
                inner,
                mode: self.1,
                pos: 0,
                start: 0,
                block: Vec::new(),
                loaded: false,
            }),
            obs,
        ))
    }
}

struct CrReader {
    inner: Box<dyn ReadSeek + Send>,
    mode: NewlineMode,
    pos: u64,
    start: u64,
    block: Vec<u8>,
    /// `block` holds the converted bytes for `start..start + block.len()`;
    /// a short block means EOF inside it, so reads at/past its end must not
    /// reload it from the inner reader on every call.
    loaded: bool,
}

impl Seek for CrReader {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        self.pos = match from {
            SeekFrom::End(_) => self.inner.seek(from)?,
            _ => seek_to(self.pos, 0, from)?,
        };
        Ok(self.pos)
    }
}

impl Read for CrReader {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        // Align even odd-byte seeks to complete UTF-16 units. Look ahead one unit so a
        // CRLF later than the detection sample never becomes two line breaks.
        let offset = (self.pos % BLOCK as u64) as usize;
        let start = self.pos - offset as u64;
        if !self.loaded || self.start != start {
            self.inner.seek(SeekFrom::Start(start))?;
            self.block.clear();
            let width = if self.mode.is_utf16() { 2 } else { 1 };
            self.inner
                .by_ref()
                .take((BLOCK + width) as u64)
                .read_to_end(&mut self.block)?;
            // Convert only CR units not followed by LF (a later CRLF stays
            // one break). Locate CR bytes with memchr instead of scanning
            // every byte/unit: a pure-CR log index was ~20x the LF cost.
            let cr = self.mode.cr_pair();
            let lf = self.mode.lf_pair();
            let limit = self.block.len().min(BLOCK);
            let mut from = 0;
            while let Some(rel) = memchr::memchr(b'\r', &self.block[from..limit]) {
                let at = from + rel;
                // Unit start holding this CR byte; other code units that
                // merely contain a 0x0D byte fail the pair check below.
                let unit = if width == 1 {
                    at
                } else if cr[0] == b'\r' {
                    at & !1
                } else {
                    at.saturating_sub(1) & !1
                };
                if self.block.get(unit..unit + width) == Some(&cr[..width])
                    && self.block.get(unit + width..unit + 2 * width) != Some(&lf[..width])
                {
                    self.block[unit..unit + width].copy_from_slice(&lf[..width]);
                }
                from = at + 1;
            }
            self.block.truncate(BLOCK);
            self.start = start;
            self.loaded = true;
        }
        let Some(mut bytes) = self.block.get(offset..) else {
            return Ok(0);
        };
        let n = bytes.read(out)?;
        self.pos += n as u64;
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Cursor, Write};

    #[test]
    fn shared_budget_is_exact_and_follows_the_last_reader() {
        static LIMIT: AtomicUsize = AtomicUsize::new(BLOCK + 3);
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(&vec![b'x'; BLOCK]).unwrap();
        let input = encoder.finish().unwrap();
        let (first, status) = inflate(input.as_slice(), &LIMIT).unwrap();
        assert_eq!(status, GzipStatus::Complete);
        let (extra, status) = inflate(input.as_slice(), &LIMIT).unwrap();
        assert_eq!((extra.len, status), (3, GzipStatus::Budget));
        assert!(inflate(input.as_slice(), &LIMIT).is_err());
        let handle = Expanded(
            ResourceUri::parse("file:///test.gz").unwrap(),
            Arc::new(first),
        );
        let reader = handle.open_reader().unwrap();
        drop(handle);
        assert_eq!(LIMIT.load(Ordering::Acquire), 0);
        drop(reader);
        let (exact, status) = inflate(input.as_slice(), &LIMIT).unwrap();
        assert_eq!(status, GzipStatus::Complete);
        drop((exact, extra));
        assert_eq!(LIMIT.load(Ordering::Acquire), BLOCK + 3);
    }

    #[test]
    fn odd_reads_and_seeks_preserve_crlf_and_non_ascii_code_units() {
        for mode in [
            NewlineMode::Byte,
            NewlineMode::Utf16Le,
            NewlineMode::Utf16Be,
        ] {
            let width = if mode.is_utf16() { 2 } else { 1 };
            let cr = mode.cr_pair();
            let lf = mode.lf_pair();
            let mut input = vec![b'x'; BLOCK - width];
            input.extend(&cr[..width]);
            input.extend(&lf[..width]);
            input.extend([13, 13]);
            input.extend(&cr[..width]);
            let mut expected = input.clone();
            expected[BLOCK + width + 2..].copy_from_slice(&lf[..width]);
            if width == 1 {
                expected[BLOCK + 1..BLOCK + 3].fill(10);
            }
            let mut reader = CrReader {
                inner: Box::new(Cursor::new(input)),
                mode,
                block: vec![],
                start: 0,
                pos: 0,
                loaded: false,
            };
            for at in (BLOCK - 3..expected.len()).rev() {
                reader.seek(SeekFrom::Start(at as u64)).unwrap();
                let mut byte = [0];
                reader.read_exact(&mut byte).unwrap();
                assert_eq!(byte[0], expected[at]);
            }
        }
    }

    #[test]
    fn cr_conversion_skips_code_units_merely_containing_a_cr_byte() {
        // U+0D0A / U+0D41 contain a 0x0D byte but are not CR; only the real
        // CR units convert, in both UTF-16 orders.
        for (mode, encode) in [
            (NewlineMode::Utf16Le, u16::to_le_bytes as fn(u16) -> [u8; 2]),
            (NewlineMode::Utf16Be, u16::to_be_bytes as fn(u16) -> [u8; 2]),
        ] {
            let units = [0x0d0au16, 0x000d, 0x0d41, 0x000d, 0x000a, 0x000d];
            let input: Vec<u8> = units.iter().flat_map(|u| encode(*u)).collect();
            let mut reader = CrReader {
                inner: Box::new(Cursor::new(input)),
                mode,
                block: vec![],
                start: 0,
                pos: 0,
                loaded: false,
            };
            let mut out = Vec::new();
            reader.read_to_end(&mut out).unwrap();
            let got: Vec<u16> = out
                .as_chunks::<2>()
                .0
                .iter()
                .map(|b| match mode {
                    NewlineMode::Utf16Be => u16::from_be_bytes(*b),
                    _ => u16::from_le_bytes(*b),
                })
                .collect();
            // CR -> LF, CRLF pair untouched, trailing CR -> LF.
            assert_eq!(got, [0x0d0a, 0x000a, 0x0d41, 0x000d, 0x000a, 0x000a]);
        }
    }

    #[test]
    fn cr_reader_eof_reads_do_not_reload_the_last_block() {
        struct Counting {
            inner: Cursor<Vec<u8>>,
            reads: Arc<AtomicUsize>,
        }
        impl Read for Counting {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.reads.fetch_add(1, Ordering::AcqRel);
                self.inner.read(buf)
            }
        }
        impl Seek for Counting {
            fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
                self.inner.seek(from)
            }
        }
        let reads = Arc::new(AtomicUsize::new(0));
        let mut reader = CrReader {
            inner: Box::new(Counting {
                inner: Cursor::new(b"a\rb\r".to_vec()),
                reads: Arc::clone(&reads),
            }),
            mode: NewlineMode::Byte,
            block: vec![],
            start: 0,
            pos: 0,
            loaded: false,
        };
        let mut out = Vec::new();
        reader.read_to_end(&mut out).unwrap();
        assert_eq!(out, b"a\nb\n");
        let after_eof = reads.load(Ordering::Acquire);
        for _ in 0..8 {
            let mut byte = [0];
            assert_eq!(reader.read(&mut byte).unwrap(), 0);
        }
        reader.seek(SeekFrom::Start(100)).unwrap();
        let mut byte = [0];
        assert_eq!(reader.read(&mut byte).unwrap(), 0);
        // EOF reads in the loaded block never touch the inner reader again.
        assert_eq!(reads.load(Ordering::Acquire), after_eof);
    }
}
