use crate::EpubViewerSession;
use omniview_core::{AppError, DocumentProvider, DocumentSession, OpenRequest};
use std::sync::Arc;

pub struct EpubViewerProvider;

fn has_epub_mimetype_header(header: &[u8]) -> bool {
    // ZIP local file header: signature (0..4), compression method at 8..10 (stored = 0),
    // filename len at 26..28, extra len at 28..30, filename at 30..
    if !header.starts_with(b"PK\x03\x04") || header.len() < 38 {
        return false;
    }
    let compression = u16::from_le_bytes([header[8], header[9]]);
    let name_len = u16::from_le_bytes([header[26], header[27]]) as usize;
    let extra_len = u16::from_le_bytes([header[28], header[29]]) as usize;
    if compression != 0 || name_len != 8 {
        return false;
    }
    if &header[30..38] != b"mimetype" {
        return false;
    }
    let payload_start = 38usize.saturating_add(extra_len);
    let magic = b"application/epub+zip";
    header
        .get(payload_start..payload_start + magic.len())
        .is_some_and(|slice| slice == magic)
}

impl DocumentProvider for EpubViewerProvider {
    fn id(&self) -> &'static str {
        "omniview.viewer.epub"
    }

    fn viewer_kind(&self) -> &'static str {
        "epub"
    }

    fn sniff_magic(&self, header: &[u8], ext: Option<&str>) -> Option<String> {
        if header.starts_with(b"PK\x03\x04")
            && (ext == Some("epub") || has_epub_mimetype_header(header))
        {
            Some("epub".into())
        } else {
            None
        }
    }

    fn match_extension(&self, ext: &str) -> Option<String> {
        (ext == "epub").then(|| "epub".into())
    }

    fn open(&self, req: &OpenRequest<'_>) -> Result<Arc<dyn DocumentSession>, AppError> {
        Ok(Arc::new(EpubViewerSession::open(Arc::clone(&req.handle))?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sniffs_epub_by_extension_or_uncompressed_mimetype_entry() {
        let provider = EpubViewerProvider;
        let mut epub_header = Vec::from(b"PK\x03\x04".as_slice());
        epub_header.resize(30, 0);
        epub_header[26..28].copy_from_slice(&8u16.to_le_bytes());
        epub_header.extend_from_slice(b"mimetype");
        epub_header.extend_from_slice(b"application/epub+zip");

        assert_eq!(
            provider.sniff_magic(&epub_header, None).as_deref(),
            Some("epub")
        );
        assert_eq!(
            provider.sniff_magic(&epub_header, Some("dat")).as_deref(),
            Some("epub")
        );

        let docx_header = b"PK\x03\x04\x14\x00\x00\x00\x08\x00[Content_Types].xml";
        assert_eq!(provider.sniff_magic(docx_header, None), None);
        assert_eq!(
            provider.sniff_magic(docx_header, Some("epub")),
            Some("epub".into())
        );
    }
}
