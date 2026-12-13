use crate::archive::{normalize_archive_path, EpubArchive};
use omniview_core::{AppError, ErrorCode};
use roxmltree::Document;
use std::collections::HashMap;

pub const IDPF_FONT_OBFUSCATION_URI: &str = "http://www.idpf.org/2008/embedding";
pub const ADOBE_FONT_OBFUSCATION_URI: &str = "http://ns.adobe.com/pdf/enc#encryption";

fn drm_protected_error(algorithm: &str) -> AppError {
    AppError::new(
        ErrorCode::UnsupportedFormat,
        serde_json::json!({
            "reason": "epub_drm_protected",
            "algorithm": algorithm,
        }),
        true,
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FontObfuscation {
    Idpf,
    Adobe,
}

/// Parses `META-INF/encryption.xml` when present.
///
/// Recognized font obfuscation entries (IDPF / Adobe) are returned for transparent on-demand
/// deobfuscation; any real DRM or unrecognized encryption algorithm returns `unsupported_format`.
pub fn parse_encryption_xml(
    archive: &EpubArchive,
) -> Result<HashMap<String, FontObfuscation>, AppError> {
    let mut map = HashMap::new();
    if !archive.has_entry("META-INF/encryption.xml") {
        return Ok(map);
    }
    let Ok(bytes) = archive.read_entry("META-INF/encryption.xml") else {
        return Ok(map);
    };
    let text = crate::archive::decode_text_bytes(&bytes);
    let clean = crate::opf::strip_harmless_xml_doctype(&text);
    let Ok(doc) = Document::parse(&clean) else {
        return Err(drm_protected_error("malformed_encryption_xml"));
    };

    for enc_data in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "EncryptedData")
    {
        let algorithm = enc_data
            .descendants()
            .find(|n| n.is_element() && n.tag_name().name() == "EncryptionMethod")
            .and_then(|n| n.attribute("Algorithm"))
            .unwrap_or("");

        let kind = match algorithm {
            IDPF_FONT_OBFUSCATION_URI => FontObfuscation::Idpf,
            ADOBE_FONT_OBFUSCATION_URI => FontObfuscation::Adobe,
            other => return Err(drm_protected_error(other)),
        };

        let uri = enc_data
            .descendants()
            .find(|n| n.is_element() && n.tag_name().name() == "CipherReference")
            .and_then(|n| n.attribute("URI"))
            .and_then(normalize_archive_path)
            .ok_or_else(|| drm_protected_error(algorithm))?;

        map.insert(uri.to_ascii_lowercase(), kind);
    }

    Ok(map)
}

/// Deobfuscates an IDPF (1040-byte SHA-1 XOR) or Adobe (1024-byte UUID XOR) font payload.
pub fn deobfuscate_font(
    kind: FontObfuscation,
    unique_identifier: &str,
    mut bytes: Vec<u8>,
) -> Vec<u8> {
    match kind {
        FontObfuscation::Idpf => {
            let stripped: String = unique_identifier
                .chars()
                .filter(|c| !matches!(c, ' ' | '\t' | '\r' | '\n'))
                .collect();
            if stripped.is_empty() {
                return bytes;
            }
            let key = sha1_digest(stripped.as_bytes());
            let limit = bytes.len().min(1040);
            for (i, b) in bytes[..limit].iter_mut().enumerate() {
                *b ^= key[i % key.len()];
            }
            bytes
        }
        FontObfuscation::Adobe => {
            let Some(key) = parse_uuid_bytes(unique_identifier) else {
                return bytes;
            };
            let limit = bytes.len().min(1024);
            for (i, b) in bytes[..limit].iter_mut().enumerate() {
                *b ^= key[i % key.len()];
            }
            bytes
        }
    }
}

fn parse_uuid_bytes(raw: &str) -> Option<[u8; 16]> {
    let trimmed = raw.trim();
    let hex_source = trimmed
        .strip_prefix("urn:uuid:")
        .or_else(|| trimmed.strip_prefix("URN:UUID:"))
        .unwrap_or(trimmed);
    let hex: String = hex_source
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .collect();
    if hex.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    for (idx, chunk) in hex.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        let hi = hex_val(chunk[0])?;
        let lo = hex_val(chunk[1])?;
        out[idx] = (hi << 4) | lo;
    }
    Some(out)
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Minimal RFC 3174 SHA-1 digest used solely for EPUB IDPF font deobfuscation.
pub fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h0: u32 = 0x6745_2301;
    let mut h1: u32 = 0xEFCD_AB89;
    let mut h2: u32 = 0x98BA_DCFE;
    let mut h3: u32 = 0x1032_5476;
    let mut h4: u32 = 0xC3D2_E1F0;

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 72);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for block in msg.as_chunks::<64>().0 {
        let mut w = [0u32; 80];
        for (i, word) in block.as_chunks::<4>().0.iter().enumerate() {
            w[i] = u32::from_be_bytes(*word);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }

        let (mut a, mut b, mut c, mut d, mut e) = (h0, h1, h2, h3, h4);
        for (i, &wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | ((!b) & d), 0x5A82_7999u32),
                20..=39 => (b ^ c ^ d, 0x6ED9_EBA1u32),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1B_BCDCu32),
                _ => (b ^ c ^ d, 0xCA62_C1D6u32),
            };
            let temp = a
                .rotate_left(5)
                .wrapping_add(f)
                .wrapping_add(e)
                .wrapping_add(k)
                .wrapping_add(wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = temp;
        }
        h0 = h0.wrapping_add(a);
        h1 = h1.wrapping_add(b);
        h2 = h2.wrapping_add(c);
        h3 = h3.wrapping_add(d);
        h4 = h4.wrapping_add(e);
    }

    let mut out = [0u8; 20];
    for (idx, h) in [h0, h1, h2, h3, h4].into_iter().enumerate() {
        out[idx * 4..idx * 4 + 4].copy_from_slice(&h.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha1_matches_rfc_vector_for_idpf_keys() {
        let digest = sha1_digest(b"abc");
        assert_eq!(
            digest,
            [
                0xa9, 0x99, 0x3e, 0x36, 0x47, 0x06, 0x81, 0x6a, 0xba, 0x3e, 0x25, 0x71, 0x78, 0x50,
                0xc2, 0x6c, 0x9c, 0xd0, 0xd8, 0x9d
            ]
        );
    }

    #[test]
    fn round_trips_idpf_and_adobe_font_obfuscation() {
        let original = vec![0x4F, 0x54, 0x54, 0x4F, 0x00, 0x10, 0x20, 0x30];
        let id = "urn:uuid:12345678-1234-5678-1234-567812345678";

        let idpf_obf = deobfuscate_font(FontObfuscation::Idpf, id, original.clone());
        assert_ne!(idpf_obf, original);
        assert_eq!(
            deobfuscate_font(FontObfuscation::Idpf, id, idpf_obf),
            original
        );

        let adobe_obf = deobfuscate_font(FontObfuscation::Adobe, id, original.clone());
        assert_ne!(adobe_obf, original);
        assert_eq!(
            deobfuscate_font(FontObfuscation::Adobe, id, adobe_obf),
            original
        );
    }

    #[test]
    fn rejects_drm_encrypted_epub_with_drm_reason_param() {
        use omniview_core::ResourceHandle;
        use std::io::{Cursor, Read, Write};
        use zip::write::SimpleFileOptions;

        struct MemHandle(Vec<u8>);
        impl ResourceHandle for MemHandle {
            fn uri(&self) -> &omniview_core::ResourceUri {
                unreachable!()
            }
            fn try_local_path(&self) -> Option<&std::path::Path> {
                None
            }
            fn size_bytes(&self) -> Option<u64> {
                Some(self.0.len() as u64)
            }
            fn open_reader(&self) -> Result<Box<dyn Read + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
            fn open_seekable_reader(
                &self,
            ) -> Result<Box<dyn omniview_core::ReadSeek + Send>, AppError> {
                Ok(Box::new(Cursor::new(self.0.clone())))
            }
        }

        let mut buf = Vec::new();
        {
            let mut w = zip::ZipWriter::new(Cursor::new(&mut buf));
            let opts = SimpleFileOptions::default();
            w.start_file("META-INF/encryption.xml", opts).unwrap();
            w.write_all(
                br#"<?xml version="1.0"?><encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><enc:CipherData><enc:CipherReference URI="OEBPS/ch1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>"#,
            )
            .unwrap();
            w.finish().unwrap();
        }
        let archive = EpubArchive::open(std::sync::Arc::new(MemHandle(buf))).unwrap();
        let err = parse_encryption_xml(&archive).unwrap_err();
        assert_eq!(err.code, ErrorCode::UnsupportedFormat);
        assert_eq!(err.params["reason"], "epub_drm_protected");
        assert_eq!(
            err.params["algorithm"],
            "http://www.w3.org/2001/04/xmlenc#aes128-cbc"
        );
    }
}
