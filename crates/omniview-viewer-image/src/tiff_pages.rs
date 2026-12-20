use std::collections::HashSet;
use std::io::{self, Read, Seek, SeekFrom};

pub const MAX_TIFF_PAGES: usize = 1024;
/// Total directory entries read while scanning one IFD chain. The scan only
/// needs each page's orientation/ICC tags, so once this budget is spent the rest
/// of a directory is skipped by seeking to its next-IFD pointer instead of
/// reading it: page count and reachability are preserved, orientation/ICC fall
/// back to defaults, and a forged chain of overlapping 65,535-entry directories
/// cannot turn opening (before the first frame) into unbounded I/O.
pub const MAX_TIFF_DIRECTORY_ENTRIES_SCANNED: u64 = 256 * 1024;
/// Directory entries read per batch (bounded stack buffer, no allocation
/// proportional to a forged entry count).
const TIFF_DIRECTORY_BATCH_ENTRIES: u64 = 128;
/// Largest per-page ICC profile the scan will record (profiles are
/// typically well under 1 MiB; this only rejects forged counts).
pub const MAX_TIFF_ICC_BYTES: u64 = 16 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TiffEndian {
    Little,
    Big,
}

impl TiffEndian {
    #[inline]
    fn read_u16(self, b: [u8; 2]) -> u16 {
        match self {
            Self::Little => u16::from_le_bytes(b),
            Self::Big => u16::from_be_bytes(b),
        }
    }

    #[inline]
    fn read_u32(self, b: [u8; 4]) -> u32 {
        match self {
            Self::Little => u32::from_le_bytes(b),
            Self::Big => u32::from_be_bytes(b),
        }
    }

    #[inline]
    pub fn write_u32(self, v: u32) -> [u8; 4] {
        match self {
            Self::Little => v.to_le_bytes(),
            Self::Big => v.to_be_bytes(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TiffIfdEntry {
    pub ifd_offset: u32,
    /// Absolute byte offset of the 4-byte `next_ifd_offset` field at the end of this IFD.
    pub next_ptr_offset: u64,
    /// Per-page EXIF orientation tag (`0x0112`), normalized to `1..=8` (default `1`).
    pub orientation: u16,
    /// Per-page ICC profile tag (`34675`) as `(offset, len)` into the file,
    /// validated in-bounds and length-capped during the scan. Recorded here
    /// because the `image` TIFF decoder only surfaces the tag when written
    /// with BYTE type, while real-world writers use UNDEFINED per spec.
    pub icc_range: Option<(u64, u64)>,
}

#[derive(Debug, Clone)]
pub struct TiffDirectory {
    pub endian: TiffEndian,
    pub pages: Vec<TiffIfdEntry>,
}

/// Scans classic TIFF (magic 42) IFD chain without decoding any image strips.
/// Returns `None` for non-TIFF, BigTIFF (magic 43), or malformed headers.
pub fn scan_classic_tiff_directory<R: Read + Seek>(reader: &mut R) -> Option<TiffDirectory> {
    reader.seek(SeekFrom::Start(0)).ok()?;
    let mut header = [0u8; 8];
    reader.read_exact(&mut header).ok()?;
    let endian = match &header[0..2] {
        b"II" => TiffEndian::Little,
        b"MM" => TiffEndian::Big,
        _ => return None,
    };
    let magic = endian.read_u16([header[2], header[3]]);
    if magic != 42 {
        return None;
    }
    let mut next_ifd = endian.read_u32([header[4], header[5], header[6], header[7]]);
    let file_len = reader.seek(SeekFrom::End(0)).ok()?;
    let mut visited = HashSet::new();
    let mut pages = Vec::new();
    let mut entries_budget = MAX_TIFF_DIRECTORY_ENTRIES_SCANNED;

    while next_ifd != 0 && pages.len() < MAX_TIFF_PAGES {
        if !visited.insert(next_ifd) {
            break;
        }
        let off = next_ifd as u64;
        // An IFD cannot live inside the 8-byte header; a pointer there (or
        // past EOF, however large) ends the chain with the pages already
        // found instead of parsing header bytes as a directory.
        if off < 8 || off + 2 > file_len {
            break;
        }
        if reader.seek(SeekFrom::Start(off)).is_err() {
            break;
        }
        let mut count_buf = [0u8; 2];
        if reader.read_exact(&mut count_buf).is_err() {
            break;
        }
        let entry_count = endian.read_u16(count_buf) as u64;
        let entries_bytes = entry_count.saturating_mul(12);
        let next_ptr_offset = off.saturating_add(2).saturating_add(entries_bytes);
        if next_ptr_offset.saturating_add(4) > file_len {
            break;
        }

        let mut orientation: u16 = 1;
        let mut orientation_found = false;
        let mut icc_range: Option<(u64, u64)> = None;
        // Batch directory reads, especially for seekable files with many tags.
        // Never read past the scan budget: entries beyond it are skipped by
        // the seek to `next_ptr_offset` below.
        let mut batch = [0u8; 12 * TIFF_DIRECTORY_BATCH_ENTRIES as usize];
        let mut remaining = entry_count.min(entries_budget);
        entries_budget -= remaining;
        let mut entries_readable = true;
        'tags: while remaining > 0 {
            let count = remaining.min(TIFF_DIRECTORY_BATCH_ENTRIES);
            remaining -= count;
            let data = &mut batch[..count as usize * 12];
            if reader.read_exact(data).is_err() {
                // Truncated / unreadable directory: keep the pages already
                // scanned rather than discarding the whole chain.
                entries_readable = false;
                break;
            }
            for entry_buf in data.as_chunks::<12>().0 {
                let tag = endian.read_u16([entry_buf[0], entry_buf[1]]);
                if tag == 0x0112 {
                    let field_type = endian.read_u16([entry_buf[2], entry_buf[3]]);
                    let val_count =
                        endian.read_u32([entry_buf[4], entry_buf[5], entry_buf[6], entry_buf[7]]);
                    if field_type == 3 && val_count == 1 {
                        let raw = endian.read_u16([entry_buf[8], entry_buf[9]]);
                        if (1..=8).contains(&raw) {
                            orientation = raw;
                            orientation_found = true;
                        }
                    }
                } else if tag == 34675 && icc_range.is_none() {
                    let field_type = endian.read_u16([entry_buf[2], entry_buf[3]]);
                    let val_count =
                        endian.read_u32([entry_buf[4], entry_buf[5], entry_buf[6], entry_buf[7]])
                            as u64;
                    let value_offset =
                        endian.read_u32([entry_buf[8], entry_buf[9], entry_buf[10], entry_buf[11]])
                            as u64;
                    // UNDEFINED (7) per spec, BYTE (1) from some writers.
                    // Inline (<= 4 byte) profiles are not real profiles.
                    if (field_type == 7 || field_type == 1)
                        && val_count > 4
                        && val_count <= MAX_TIFF_ICC_BYTES
                        && value_offset
                            .checked_add(val_count)
                            .is_some_and(|end| end <= file_len)
                    {
                        icc_range = Some((value_offset, val_count));
                    }
                }
                if orientation_found && icc_range.is_some() {
                    break 'tags;
                }
            }
        }
        // Refund entries not actually read (orientation found early).
        entries_budget += remaining;
        if !entries_readable {
            break;
        }
        let mut next_buf = [0u8; 4];
        if reader.seek(SeekFrom::Start(next_ptr_offset)).is_err()
            || reader.read_exact(&mut next_buf).is_err()
        {
            break;
        }

        pages.push(TiffIfdEntry {
            ifd_offset: next_ifd,
            next_ptr_offset,
            orientation,
            icc_range,
        });
        next_ifd = endian.read_u32(next_buf);
    }

    if pages.is_empty() {
        return None;
    }
    Some(TiffDirectory { endian, pages })
}

/// Zero-copy `Read + Seek` view presenting a single IFD from a multi-page classic TIFF
/// by virtually patching only the 4-byte header `first_ifd_offset` and the target IFD's
/// 4-byte `next_ifd_offset` to `0`.
pub struct SingleIfdTiffReader<R> {
    inner: R,
    pos: u64,
    first_ifd_bytes: [u8; 4],
    next_ptr_offset: u64,
}

impl<R: Read + Seek> SingleIfdTiffReader<R> {
    pub fn new(inner: R, endian: TiffEndian, entry: TiffIfdEntry) -> Self {
        Self {
            inner,
            pos: 0,
            first_ifd_bytes: endian.write_u32(entry.ifd_offset),
            next_ptr_offset: entry.next_ptr_offset,
        }
    }

    fn patch_range(&self, start: u64, buf: &mut [u8]) {
        let end = start.saturating_add(buf.len() as u64);
        // Patch header bytes [4..8) with the selected IFD offset.
        if start < 8 && end > 4 {
            let p_start = start.max(4);
            let p_end = end.min(8);
            for abs in p_start..p_end {
                buf[(abs - start) as usize] = self.first_ifd_bytes[(abs - 4) as usize];
            }
        }
        // Patch selected IFD's next_ifd pointer [next_ptr_offset..next_ptr_offset+4) with 0.
        let z_end = self.next_ptr_offset.saturating_add(4);
        if start < z_end && end > self.next_ptr_offset {
            let p_start = start.max(self.next_ptr_offset);
            let p_end = end.min(z_end);
            for abs in p_start..p_end {
                buf[(abs - start) as usize] = 0;
            }
        }
    }
}

impl<R: Read + Seek> Read for SingleIfdTiffReader<R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let start = self.pos;
        let n = self.inner.read(buf)?;
        if n > 0 {
            self.patch_range(start, &mut buf[..n]);
            self.pos = start.saturating_add(n as u64);
        }
        Ok(n)
    }
}

impl<R: Read + Seek> Seek for SingleIfdTiffReader<R> {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let next = self.inner.seek(pos)?;
        self.pos = next;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageFormat, ImageReader};
    use std::io::Cursor;

    fn append_rgb_ifd(
        buf: &mut Vec<u8>,
        w: u32,
        h: u32,
        rgb: [u8; 3],
        orientation: u16,
        next_ifd_patch_out: &mut usize,
    ) -> u32 {
        let strip_offset = buf.len() as u32;
        for _ in 0..(w * h) {
            buf.extend_from_slice(&rgb);
        }
        let strip_bytes = w * h * 3;
        let bps_offset = buf.len() as u32;
        for _ in 0..3 {
            buf.extend_from_slice(&8u16.to_le_bytes());
        }
        let ifd_offset = buf.len() as u32;
        let entries: Vec<(u16, u16, u32, [u8; 4])> = vec![
            (256, 4, 1, w.to_le_bytes()),              // ImageWidth
            (257, 4, 1, h.to_le_bytes()),              // ImageLength
            (258, 3, 3, bps_offset.to_le_bytes()),     // BitsPerSample
            (259, 3, 1, [1, 0, 0, 0]),                 // Compression=None
            (262, 3, 1, [2, 0, 0, 0]),                 // Photometric=RGB
            (273, 4, 1, strip_offset.to_le_bytes()),   // StripOffsets
            (274, 3, 1, [orientation as u8, 0, 0, 0]), // Orientation
            (277, 3, 1, [3, 0, 0, 0]),                 // SamplesPerPixel
            (278, 4, 1, h.to_le_bytes()),              // RowsPerStrip
            (279, 4, 1, strip_bytes.to_le_bytes()),    // StripByteCounts
        ];
        buf.extend_from_slice(&(entries.len() as u16).to_le_bytes());
        for (tag, ty, cnt, val) in entries {
            buf.extend_from_slice(&tag.to_le_bytes());
            buf.extend_from_slice(&ty.to_le_bytes());
            buf.extend_from_slice(&cnt.to_le_bytes());
            buf.extend_from_slice(&val);
        }
        *next_ifd_patch_out = buf.len();
        buf.extend_from_slice(&0u32.to_le_bytes());
        ifd_offset
    }

    #[test]
    fn batches_large_directories_and_reads_orientation_after_a_batch_boundary() {
        struct Counted(Cursor<Vec<u8>>, usize);
        impl Read for Counted {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.1 += 1;
                self.0.read(buf)
            }
        }
        impl Seek for Counted {
            fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
                self.0.seek(pos)
            }
        }
        let mut bytes = vec![73, 73, 42, 0, 8, 0, 0, 0, 129, 0];
        bytes.resize(10 + 128 * 12, 0);
        bytes.extend_from_slice(&[18, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0]);
        let mut file = Counted(Cursor::new(bytes), 0);
        assert_eq!(
            scan_classic_tiff_directory(&mut file).unwrap().pages[0].orientation,
            6
        );
        assert_eq!(file.1, 5);
    }

    #[test]
    fn scans_multipage_tiff_and_decodes_each_page_independently() {
        let mut buf = Vec::new();
        buf.extend_from_slice(b"II");
        buf.extend_from_slice(&42u16.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());

        let mut patch0 = 0usize;
        let ifd0 = append_rgb_ifd(&mut buf, 2, 2, [255, 0, 0], 1, &mut patch0);
        let mut patch1 = 0usize;
        let ifd1 = append_rgb_ifd(&mut buf, 2, 2, [0, 0, 255], 6, &mut patch1);

        buf[4..8].copy_from_slice(&ifd0.to_le_bytes());
        buf[patch0..patch0 + 4].copy_from_slice(&ifd1.to_le_bytes());

        let dir = scan_classic_tiff_directory(&mut Cursor::new(&buf)).expect("directory");
        assert_eq!(dir.pages.len(), 2);
        assert_eq!(dir.pages[0].orientation, 1);
        assert_eq!(dir.pages[1].orientation, 6);

        let r0 = std::io::BufReader::new(SingleIfdTiffReader::new(
            Cursor::new(&buf),
            dir.endian,
            dir.pages[0],
        ));
        let mut d0 = ImageReader::new(r0);
        d0.set_format(ImageFormat::Tiff);
        let img0 = d0.decode().expect("page 0").to_rgb8();
        assert_eq!(img0.get_pixel(0, 0).0, [255, 0, 0]);

        let r1 = std::io::BufReader::new(SingleIfdTiffReader::new(
            Cursor::new(&buf),
            dir.endian,
            dir.pages[1],
        ));
        let mut d1 = ImageReader::new(r1);
        d1.set_format(ImageFormat::Tiff);
        let img1 = d1.decode().expect("page 1").to_rgb8();
        assert_eq!(img1.get_pixel(0, 0).0, [0, 0, 255]);
    }

    fn header(first_ifd: u32) -> Vec<u8> {
        let mut buf = b"II".to_vec();
        buf.extend_from_slice(&42u16.to_le_bytes());
        buf.extend_from_slice(&first_ifd.to_le_bytes());
        buf
    }

    /// Append a tag-less IFD; returns (ifd_offset, next_ptr_patch_offset).
    fn append_empty_ifd(buf: &mut Vec<u8>) -> (u32, usize) {
        let ifd = buf.len() as u32;
        buf.extend_from_slice(&0u16.to_le_bytes());
        let patch = buf.len();
        buf.extend_from_slice(&0u32.to_le_bytes());
        (ifd, patch)
    }

    #[test]
    fn cycle_huge_offset_and_header_pointer_end_chain_keeping_prior_pages() {
        // Self-cycle and two-page cycle terminate with each page once.
        let mut buf = header(8);
        let (_, patch0) = append_empty_ifd(&mut buf);
        let (ifd1, patch1) = append_empty_ifd(&mut buf);
        buf[patch0..patch0 + 4].copy_from_slice(&ifd1.to_le_bytes());
        buf[patch1..patch1 + 4].copy_from_slice(&8u32.to_le_bytes());
        let dir = scan_classic_tiff_directory(&mut Cursor::new(&buf)).expect("cycle");
        assert_eq!(dir.pages.len(), 2);

        for bad_next in [u32::MAX, 4u32, 0xFFFF_FFF0] {
            let mut buf = header(8);
            let (_, patch0) = append_empty_ifd(&mut buf);
            buf[patch0..patch0 + 4].copy_from_slice(&bad_next.to_le_bytes());
            let dir = scan_classic_tiff_directory(&mut Cursor::new(&buf)).expect("prior page");
            assert_eq!(dir.pages.len(), 1, "next={bad_next:#x}");
        }
        // First IFD inside the header or past EOF: no directory at all.
        for bad_first in [4u32, u32::MAX] {
            assert!(scan_classic_tiff_directory(&mut Cursor::new(header(bad_first))).is_none());
        }
    }

    #[test]
    fn truncated_or_forged_entry_count_keeps_prior_pages() {
        // Page 1 claims 65,535 entries in a file far too small for them.
        let mut buf = header(8);
        let (_, patch0) = append_empty_ifd(&mut buf);
        let ifd1 = buf.len() as u32;
        buf.extend_from_slice(&u16::MAX.to_le_bytes());
        buf.resize(buf.len() + 64, 0);
        buf[patch0..patch0 + 4].copy_from_slice(&ifd1.to_le_bytes());
        let dir = scan_classic_tiff_directory(&mut Cursor::new(&buf)).expect("prior page");
        assert_eq!(dir.pages.len(), 1);

        // Same forgery on the first page: no directory.
        let mut buf = header(8);
        buf.extend_from_slice(&u16::MAX.to_le_bytes());
        buf.resize(buf.len() + 64, 0);
        assert!(scan_classic_tiff_directory(&mut Cursor::new(&buf)).is_none());

        // Truncated next-pointer: entries fit, the 4-byte pointer does not.
        let mut buf = header(8);
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.resize(buf.len() + 12 + 2, 0);
        assert!(scan_classic_tiff_directory(&mut Cursor::new(&buf)).is_none());
    }

    #[test]
    fn entry_scan_budget_bounds_reads_without_losing_pages() {
        struct Counting(Cursor<Vec<u8>>, u64);
        impl Read for Counting {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                let n = self.0.read(buf)?;
                self.1 += n as u64;
                Ok(n)
            }
        }
        impl Seek for Counting {
            fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
                self.0.seek(pos)
            }
        }
        // Five directories each claiming the maximum 65,535 entries
        // (786,420 entry bytes apiece, all zero tags). Without a total
        // budget the scan would read ~3.9 MB before the first frame.
        let mut buf = header(8);
        let mut patches = Vec::new();
        let mut offsets = Vec::new();
        for _ in 0..5 {
            offsets.push(buf.len() as u32);
            buf.extend_from_slice(&u16::MAX.to_le_bytes());
            buf.resize(buf.len() + u16::MAX as usize * 12, 0);
            patches.push(buf.len());
            buf.extend_from_slice(&0u32.to_le_bytes());
        }
        for i in 0..4 {
            buf[patches[i]..patches[i] + 4].copy_from_slice(&offsets[i + 1].to_le_bytes());
        }
        let mut file = Counting(Cursor::new(buf), 0);
        let dir = scan_classic_tiff_directory(&mut file).expect("directory");
        assert_eq!(dir.pages.len(), 5);
        assert!(dir.pages.iter().all(|p| p.orientation == 1));
        let cap = MAX_TIFF_DIRECTORY_ENTRIES_SCANNED * 12 + 4096;
        assert!(file.1 <= cap, "read {} bytes, cap {cap}", file.1);
    }

    #[test]
    fn page_count_is_capped_and_big_endian_orientation_is_read() {
        let mut buf = header(8);
        let mut patch = None;
        for _ in 0..(MAX_TIFF_PAGES + 6) {
            let (ifd, next_patch) = append_empty_ifd(&mut buf);
            if let Some(prev) = patch {
                buf[prev..prev + 4].copy_from_slice(&ifd.to_le_bytes());
            }
            patch = Some(next_patch);
        }
        let dir = scan_classic_tiff_directory(&mut Cursor::new(&buf)).expect("directory");
        assert_eq!(dir.pages.len(), MAX_TIFF_PAGES);

        // Big-endian ("MM") chain, orientation-only directories.
        let mut buf = b"MM".to_vec();
        buf.extend_from_slice(&42u16.to_be_bytes());
        buf.extend_from_slice(&8u32.to_be_bytes());
        for (orientation, next) in [(3u16, 26u32), (8u16, 0u32)] {
            buf.extend_from_slice(&1u16.to_be_bytes());
            buf.extend_from_slice(&0x0112u16.to_be_bytes());
            buf.extend_from_slice(&3u16.to_be_bytes());
            buf.extend_from_slice(&1u32.to_be_bytes());
            buf.extend_from_slice(&orientation.to_be_bytes());
            buf.extend_from_slice(&0u16.to_be_bytes());
            buf.extend_from_slice(&next.to_be_bytes());
        }
        let dir = scan_classic_tiff_directory(&mut Cursor::new(&buf)).expect("be directory");
        assert_eq!(dir.endian, TiffEndian::Big);
        assert_eq!(
            dir.pages.iter().map(|p| p.orientation).collect::<Vec<_>>(),
            vec![3, 8]
        );
    }

    #[test]
    fn orientation_tag_with_count_other_than_one_is_ignored() {
        let mut buf = b"II".to_vec();
        buf.extend_from_slice(&42u16.to_le_bytes());
        buf.extend_from_slice(&8u32.to_le_bytes());
        buf.extend_from_slice(&1u16.to_le_bytes());
        buf.extend_from_slice(&0x0112u16.to_le_bytes());
        buf.extend_from_slice(&3u16.to_le_bytes()); // SHORT
        buf.extend_from_slice(&4u32.to_le_bytes()); // count=4 -> offset, not inline
        buf.extend_from_slice(&6u16.to_le_bytes()); // would look like valid orientation 6
        buf.extend_from_slice(&0u16.to_le_bytes());
        buf.extend_from_slice(&0u32.to_le_bytes());
        let dir = scan_classic_tiff_directory(&mut Cursor::new(&buf)).expect("directory");
        assert_eq!(dir.pages.len(), 1);
        assert_eq!(dir.pages[0].orientation, 1);
    }
}
