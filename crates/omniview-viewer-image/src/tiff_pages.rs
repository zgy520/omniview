use std::collections::HashSet;
use std::io::{self, Read, Seek, SeekFrom};

pub const MAX_TIFF_PAGES: usize = 1024;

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

    while next_ifd != 0 && pages.len() < MAX_TIFF_PAGES {
        if !visited.insert(next_ifd) {
            break;
        }
        let off = next_ifd as u64;
        if off + 2 > file_len {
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
        // Batch directory reads, especially for seekable files with many tags.
        let mut batch = [0u8; 12 * 128];
        let mut remaining = entry_count;
        'tags: while remaining > 0 {
            let count = remaining.min(128);
            remaining -= count;
            let data = &mut batch[..count as usize * 12];
            reader.read_exact(data).ok()?;
            for entry_buf in data.as_chunks::<12>().0 {
                let tag = endian.read_u16([entry_buf[0], entry_buf[1]]);
                if tag == 0x0112 {
                    let field_type = endian.read_u16([entry_buf[2], entry_buf[3]]);
                    let val_count =
                        endian.read_u32([entry_buf[4], entry_buf[5], entry_buf[6], entry_buf[7]]);
                    if field_type == 3 && val_count >= 1 {
                        let raw = endian.read_u16([entry_buf[8], entry_buf[9]]);
                        if (1..=8).contains(&raw) {
                            orientation = raw;
                            break 'tags;
                        }
                    }
                }
            }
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
}
