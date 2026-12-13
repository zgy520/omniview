use omniview_core::{AppError, ReadSeek};
use std::io::SeekFrom;

const HEAD_SCAN_BYTES: usize = 1024;
const TAIL_EOF_SCAN_BYTES: usize = 64 * 1024;
const OBJ_HEAD_SCAN_BYTES: usize = 256 * 1024;
const OBJ_TAIL_SCAN_BYTES: usize = 64 * 1024;

/// Performs fast structural validation on PDF bytes before passing them to PDFium FFI.
/// Avoids linear scans of large (100 MB+) PDF bodies by inspecting head/tail windows only.
pub fn validate_pdf_structure(bytes: &[u8]) -> Result<(), AppError> {
    let total_len = bytes.len() as u64;
    let obj_head = &bytes[..bytes.len().min(OBJ_HEAD_SCAN_BYTES)];
    let obj_tail = &bytes[bytes.len().saturating_sub(OBJ_TAIL_SCAN_BYTES)..];
    validate_pdf_windows(obj_head, obj_tail, total_len)
}

/// Performs identical head/tail structural validation directly on a seekable stream without
/// reading the entire PDF file into memory (used for streaming `FPDF_LoadCustomDocument`).
pub fn validate_pdf_stream(reader: &mut dyn ReadSeek, total_len: u64) -> Result<(), AppError> {
    if total_len < 32 {
        return Err(AppError::corrupted_document("PDF file too small"));
    }

    let head_len = (total_len.min(OBJ_HEAD_SCAN_BYTES as u64)) as usize;
    let mut head_buf = vec![0u8; head_len];
    reader
        .seek(SeekFrom::Start(0))
        .map_err(|e| AppError::internal(format!("seek pdf head: {e}")))?;
    let head_read = read_exact_or_eof(reader, &mut head_buf)?;
    head_buf.truncate(head_read);

    let tail_len = (total_len.min(OBJ_TAIL_SCAN_BYTES as u64)) as usize;
    let tail_start = total_len.saturating_sub(tail_len as u64);
    let mut tail_buf = vec![0u8; tail_len];
    reader
        .seek(SeekFrom::Start(tail_start))
        .map_err(|e| AppError::internal(format!("seek pdf tail: {e}")))?;
    let tail_read = read_exact_or_eof(reader, &mut tail_buf)?;
    tail_buf.truncate(tail_read);

    // Reset cursor cleanly to start for downstream consumers.
    let _ = reader.seek(SeekFrom::Start(0));

    validate_pdf_windows(&head_buf, &tail_buf, total_len)
}

fn read_exact_or_eof(reader: &mut dyn ReadSeek, buf: &mut [u8]) -> Result<usize, AppError> {
    let mut total = 0usize;
    while total < buf.len() {
        let n = reader
            .read(&mut buf[total..])
            .map_err(|e| AppError::internal(format!("read pdf window: {e}")))?;
        if n == 0 {
            break;
        }
        total += n;
    }
    Ok(total)
}

fn validate_pdf_windows(obj_head: &[u8], obj_tail: &[u8], total_len: u64) -> Result<(), AppError> {
    if total_len < 32 {
        return Err(AppError::corrupted_document("PDF file too small"));
    }

    let head_len = obj_head.len().min(HEAD_SCAN_BYTES);
    if !contains_subslice(&obj_head[..head_len], b"%PDF-") {
        return Err(AppError::corrupted_document("missing %PDF- header"));
    }

    let tail_eof_start = obj_tail.len().saturating_sub(TAIL_EOF_SCAN_BYTES);
    let trailer_scan = &obj_tail[tail_eof_start..];
    let has_eof = contains_subslice(trailer_scan, b"%%EOF");

    let mut has_valid_startxref = false;
    if let Some(pos) = rfind_subslice(trailer_scan, b"startxref") {
        let after = &trailer_scan[pos + b"startxref".len()..];
        let num_str: String = after
            .iter()
            .copied()
            .skip_while(|b| b.is_ascii_whitespace())
            .take_while(|b| b.is_ascii_digit())
            .map(char::from)
            .collect();
        let Ok(offset) = num_str.parse::<u64>() else {
            return Err(AppError::corrupted_document("invalid startxref offset"));
        };
        if offset >= total_len {
            return Err(AppError::corrupted_document("startxref offset past EOF"));
        }
        has_valid_startxref = true;
    }

    if !has_eof && !has_valid_startxref {
        return Err(AppError::corrupted_document("missing %%EOF marker"));
    }

    Ok(())
}

fn contains_subslice(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn rfind_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).rposition(|w| w == needle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_corrupted_header_and_broken_xref() {
        assert!(validate_pdf_structure(b"%PDF-CORRUPT-HEADER").is_err());
        assert!(validate_pdf_structure(
            b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n999999\n"
        )
        .is_err());
    }

    #[test]
    fn accepts_pdf_with_trailing_comments_within_16kb() {
        let mut bytes =
            b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n10\n%%EOF\n".to_vec();
        bytes.extend(vec![b' '; 6000]);
        assert!(validate_pdf_structure(&bytes).is_ok());
    }

    #[test]
    fn accepts_pdf_with_32kb_trailing_garbage_and_object_stream_without_plain_obj() {
        // 1. 32 KiB trailing garbage after %%EOF
        let mut trailing =
            b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n10\n%%EOF\n".to_vec();
        trailing.extend(vec![0u8; 32 * 1024]);
        assert!(validate_pdf_structure(&trailing).is_ok());

        // 2. PDF whose head/tail windows contain a large compressed stream without literal `obj`
        let mut compressed_like = b"%PDF-1.7\n%\xE2\xE3\xCF\xD3\n".to_vec();
        compressed_like.extend(vec![0xABu8; 400 * 1024]);
        compressed_like.extend_from_slice(b"\nstartxref\n16\n%%EOF\n");
        assert!(validate_pdf_structure(&compressed_like).is_ok());
    }

    #[test]
    fn stream_precheck_truncates_short_reads_instead_of_reading_zero_padding() {
        let truncated = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n".to_vec();
        let mut cursor = std::io::Cursor::new(truncated);
        // Reported total_len is larger than actual readable bytes; tail window hits EOF early.
        let res = validate_pdf_stream(&mut cursor, 4096);
        assert!(res.is_err());
    }
}
