use serde::{Deserialize, Serialize};
use std::io::Cursor;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ipc-contract", derive(ts_rs::TS))]
pub struct ImageExifMetadata {
    pub orientation: u32,
    pub camera_make: Option<String>,
    pub camera_model: Option<String>,
    pub lens_model: Option<String>,
    pub date_time: Option<String>,
    pub exposure_time: Option<String>,
    pub f_number: Option<String>,
    pub iso: Option<String>,
    pub focal_length: Option<String>,
    pub gps_coords: Option<String>,
}

impl Default for ImageExifMetadata {
    fn default() -> Self {
        Self {
            orientation: 1,
            camera_make: None,
            camera_model: None,
            lens_model: None,
            date_time: None,
            exposure_time: None,
            f_number: None,
            iso: None,
            focal_length: None,
            gps_coords: None,
        }
    }
}

fn clean_display(raw: String) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

fn read_tag_text(exif: &exif::Exif, tag: exif::Tag) -> Option<String> {
    let field = exif.get_field(tag, exif::In::PRIMARY)?;
    clean_display(field.display_value().with_unit(exif).to_string())
}

fn read_gps_dms_deg(
    exif: &exif::Exif,
    coord_tag: exif::Tag,
    ref_tag: exif::Tag,
    neg_char: char,
) -> Option<f64> {
    let field = exif.get_field(coord_tag, exif::In::PRIMARY)?;
    let exif::Value::Rational(rats) = &field.value else {
        return None;
    };
    if rats.len() < 3 {
        return None;
    }
    let deg = rats[0].to_f64();
    let min = rats[1].to_f64();
    let sec = rats[2].to_f64();
    if !deg.is_finite() || !min.is_finite() || !sec.is_finite() {
        return None;
    }
    let mut val = deg + min / 60.0 + sec / 3600.0;
    if let Some(ref_field) = exif.get_field(ref_tag, exif::In::PRIMARY) {
        let ref_txt = ref_field.display_value().to_string();
        if ref_txt.trim().to_ascii_uppercase().starts_with(neg_char) {
            val = -val;
        }
    }
    Some(val)
}

fn extract_gps_coords(exif: &exif::Exif) -> Option<String> {
    let lat = read_gps_dms_deg(exif, exif::Tag::GPSLatitude, exif::Tag::GPSLatitudeRef, 'S')?;
    let lon = read_gps_dms_deg(
        exif,
        exif::Tag::GPSLongitude,
        exif::Tag::GPSLongitudeRef,
        'W',
    )?;
    if lat.abs() > 90.0 || lon.abs() > 180.0 {
        return None;
    }
    Some(format!("{lat:.5}, {lon:.5}"))
}

/// Extracts EXIF orientation (1..=8), camera/lens metadata, and read-only GPS coordinates.
/// Returns default metadata cleanly if the container has no EXIF segment.
pub fn extract_exif(bytes: &[u8]) -> ImageExifMetadata {
    let mut cursor = Cursor::new(bytes);
    let Ok(parsed) = exif::Reader::new().read_from_container(&mut cursor) else {
        return ImageExifMetadata::default();
    };
    exif_from_parsed(&parsed)
}

/// EXIF from a bare TIFF payload (JPEG APP1 / PNG eXIf / WebP EXIF / AVIF
/// Exif item), used when the segment sits beyond the header sample window.
pub fn extract_exif_from_tiff(tiff: &[u8]) -> ImageExifMetadata {
    let Ok(parsed) = exif::Reader::new().read_raw(tiff.to_vec()) else {
        return ImageExifMetadata::default();
    };
    exif_from_parsed(&parsed)
}

fn exif_from_parsed(parsed: &exif::Exif) -> ImageExifMetadata {
    let orientation = parsed
        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|f| f.value.get_uint(0))
        .filter(|&v| (1..=8).contains(&v))
        .unwrap_or(1);

    let date_time = read_tag_text(parsed, exif::Tag::DateTimeOriginal)
        .or_else(|| read_tag_text(parsed, exif::Tag::DateTime));

    ImageExifMetadata {
        orientation,
        camera_make: read_tag_text(parsed, exif::Tag::Make),
        camera_model: read_tag_text(parsed, exif::Tag::Model),
        lens_model: read_tag_text(parsed, exif::Tag::LensModel),
        date_time,
        exposure_time: read_tag_text(parsed, exif::Tag::ExposureTime),
        f_number: read_tag_text(parsed, exif::Tag::FNumber),
        iso: read_tag_text(parsed, exif::Tag::PhotographicSensitivity),
        focal_length: read_tag_text(parsed, exif::Tag::FocalLength),
        gps_coords: extract_gps_coords(parsed),
    }
}

/// Returns true when EXIF orientation transposes image width and height (orientations 5..=8).
pub fn orientation_swaps_axes(orientation: u32) -> bool {
    matches!(orientation, 5..=8)
}

/// Extracts a human-readable ICC color profile description (e.g. `Display P3`, `sRGB IEC61966-2.1`)
/// from PNG (`iCCP` / `sRGB`), JPEG (`APP2 ICC_PROFILE`), or WebP (`ICCP`) header bytes.
pub fn extract_icc_profile_name(header_bytes: &[u8]) -> Option<String> {
    if header_bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        return extract_png_icc_name(header_bytes);
    }
    if header_bytes.starts_with(&[0xFF, 0xD8]) {
        return extract_jpeg_icc_name(header_bytes);
    }
    if header_bytes.len() >= 12 && &header_bytes[..4] == b"RIFF" && &header_bytes[8..12] == b"WEBP"
    {
        return extract_webp_icc_name(header_bytes);
    }
    None
}

/// Raw ICC profile bytes from JPEG APP2 / WebP ICCP header bytes, capped at
/// 1 MiB, for embedding into generated PNG thumbnails/previews. PNG iCCP is
/// zlib-compressed and not inflated here (decoder path supplies it instead).
pub fn extract_icc_profile_bytes(header_bytes: &[u8]) -> Option<Vec<u8>> {
    const MAX_ICC_BYTES: usize = 1024 * 1024;
    if header_bytes.starts_with(&[0xFF, 0xD8]) {
        let mut pos = 2usize;
        let mut chunks: Vec<(u8, Vec<u8>)> = Vec::new();
        while pos + 4 <= header_bytes.len() {
            if header_bytes[pos] != 0xFF {
                pos += 1;
                continue;
            }
            while pos < header_bytes.len() && header_bytes[pos] == 0xFF {
                pos += 1;
            }
            if pos >= header_bytes.len() {
                break;
            }
            let marker = header_bytes[pos];
            pos += 1;
            if marker == 0xD9 || marker == 0xDA {
                break;
            }
            if marker == 0x00 || (0xD0..=0xD8).contains(&marker) {
                continue;
            }
            if pos + 2 > header_bytes.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([header_bytes[pos], header_bytes[pos + 1]]) as usize;
            if seg_len < 2 || pos + seg_len > header_bytes.len() {
                break;
            }
            let payload = &header_bytes[pos + 2..pos + seg_len];
            if marker == 0xE2 && payload.len() > 14 && payload.starts_with(b"ICC_PROFILE\0") {
                chunks.push((payload[12], payload[14..].to_vec()));
            }
            pos += seg_len;
        }
        if chunks.is_empty() {
            return None;
        }
        chunks.sort_by_key(|(seq, _)| *seq);
        let mut icc = Vec::new();
        for (_, chunk) in chunks {
            if icc.len().saturating_add(chunk.len()) > MAX_ICC_BYTES {
                return None;
            }
            icc.extend_from_slice(&chunk);
        }
        return Some(icc);
    }
    if header_bytes.len() >= 12 && &header_bytes[..4] == b"RIFF" && &header_bytes[8..12] == b"WEBP"
    {
        let mut pos = 12usize;
        while pos + 8 <= header_bytes.len() {
            let fourcc = &header_bytes[pos..pos + 4];
            let size = u32::from_le_bytes(header_bytes[pos + 4..pos + 8].try_into().ok()?) as usize;
            let data_start = pos + 8;
            let data_end = data_start.checked_add(size)?;
            if data_end > header_bytes.len() {
                break;
            }
            if fourcc == b"ICCP" {
                if size > MAX_ICC_BYTES {
                    return None;
                }
                return Some(header_bytes[data_start..data_end].to_vec());
            }
            pos = data_end.saturating_add(size & 1);
        }
    }
    None
}

fn clean_icc_label(raw: &str) -> Option<String> {
    let trimmed = raw
        .trim_matches(|c: char| c.is_control() || c.is_whitespace())
        .trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(64).collect())
    }
}

fn extract_png_icc_name(bytes: &[u8]) -> Option<String> {
    let mut pos = 8usize;
    let mut has_srgb = false;
    while pos + 12 <= bytes.len() {
        let len = u32::from_be_bytes(bytes[pos..pos + 4].try_into().ok()?) as usize;
        let kind = &bytes[pos + 4..pos + 8];
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(len) else {
            break;
        };
        if data_end > bytes.len() {
            break;
        }
        let data = &bytes[data_start..data_end];
        if kind == b"iCCP" {
            let nul = data
                .iter()
                .position(|&b| b == 0)
                .unwrap_or(data.len().min(79));
            if let Ok(name) = std::str::from_utf8(&data[..nul]) {
                if let Some(clean) = clean_icc_label(name) {
                    return Some(clean);
                }
            }
        } else if kind == b"sRGB" {
            has_srgb = true;
        } else if kind == b"IDAT" || kind == b"IEND" {
            break;
        }
        pos = data_end.saturating_add(4);
    }
    if has_srgb {
        Some("sRGB".to_string())
    } else {
        None
    }
}

fn extract_jpeg_icc_name(bytes: &[u8]) -> Option<String> {
    let mut pos = 2usize;
    let mut icc_chunks: Vec<(u8, Vec<u8>)> = Vec::new();
    while pos + 4 <= bytes.len() {
        if bytes[pos] != 0xFF {
            pos += 1;
            continue;
        }
        while pos < bytes.len() && bytes[pos] == 0xFF {
            pos += 1;
        }
        if pos >= bytes.len() {
            break;
        }
        let marker = bytes[pos];
        pos += 1;
        if marker == 0xD9 || marker == 0xDA {
            break;
        }
        if marker == 0x00 || (0xD0..=0xD8).contains(&marker) {
            continue;
        }
        if pos + 2 > bytes.len() {
            break;
        }
        let seg_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
        if seg_len < 2 || pos + seg_len > bytes.len() {
            break;
        }
        let payload = &bytes[pos + 2..pos + seg_len];
        if marker == 0xE2 && payload.len() > 14 && payload.starts_with(b"ICC_PROFILE\0") {
            let seq = payload[12];
            icc_chunks.push((seq, payload[14..].to_vec()));
        }
        pos += seg_len;
    }
    if icc_chunks.is_empty() {
        return None;
    }
    icc_chunks.sort_by_key(|(seq, _)| *seq);
    let mut icc = Vec::new();
    for (_, chunk) in icc_chunks {
        if icc.len().saturating_add(chunk.len()) > 256 * 1024 {
            break;
        }
        icc.extend_from_slice(&chunk);
    }
    parse_icc_desc_tag(&icc)
}

fn extract_webp_icc_name(bytes: &[u8]) -> Option<String> {
    let mut pos = 12usize;
    while pos + 8 <= bytes.len() {
        let fourcc = &bytes[pos..pos + 4];
        let size = u32::from_le_bytes(bytes[pos + 4..pos + 8].try_into().ok()?) as usize;
        let data_start = pos + 8;
        let Some(data_end) = data_start.checked_add(size) else {
            break;
        };
        if data_end > bytes.len() {
            break;
        }
        if fourcc == b"ICCP" {
            return parse_icc_desc_tag(&bytes[data_start..data_end]);
        }
        pos = data_end.saturating_add(size & 1);
    }
    None
}

pub(crate) fn parse_icc_desc_tag(icc: &[u8]) -> Option<String> {
    if icc.len() < 132 || &icc[36..40] != b"acsp" {
        return None;
    }
    let tag_count = u32::from_be_bytes(icc[128..132].try_into().ok()?) as usize;
    let table_end = 132usize.checked_add(tag_count.min(256).checked_mul(12)?)?;
    if table_end > icc.len() {
        return None;
    }
    for i in 0..tag_count.min(256) {
        let rec = &icc[132 + i * 12..132 + (i + 1) * 12];
        if &rec[0..4] != b"desc" {
            continue;
        }
        let offset = u32::from_be_bytes(rec[4..8].try_into().ok()?) as usize;
        let size = u32::from_be_bytes(rec[8..12].try_into().ok()?) as usize;
        let end = offset.checked_add(size)?;
        let tag = icc.get(offset..end)?;
        if tag.len() < 12 {
            continue;
        }
        if &tag[0..4] == b"desc" {
            let ascii_len = u32::from_be_bytes(tag[8..12].try_into().ok()?) as usize;
            let text_end = 12usize.checked_add(ascii_len.saturating_sub(1))?;
            if let Some(slice) = tag.get(12..text_end) {
                if let Ok(s) = std::str::from_utf8(slice) {
                    if let Some(clean) = clean_icc_label(s) {
                        return Some(clean);
                    }
                }
            }
        } else if &tag[0..4] == b"mluc" && tag.len() >= 28 {
            let count = u32::from_be_bytes(tag[8..12].try_into().ok()?) as usize;
            if count > 0 {
                let str_len = u32::from_be_bytes(tag[20..24].try_into().ok()?) as usize;
                let str_off = u32::from_be_bytes(tag[24..28].try_into().ok()?) as usize;
                let str_end = str_off.checked_add(str_len)?;
                if let Some(utf16_bytes) = tag.get(str_off..str_end) {
                    let units: Vec<u16> = utf16_bytes
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|c| u16::from_be_bytes(*c))
                        .collect();
                    let decoded = String::from_utf16_lossy(&units);
                    if let Some(clean) = clean_icc_label(&decoded) {
                        return Some(clean);
                    }
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_cleanly_when_no_exif_present() {
        let meta = extract_exif(b"not an image");
        assert_eq!(meta.orientation, 1);
        assert!(meta.camera_make.is_none());
        assert!(meta.lens_model.is_none());
        assert!(meta.gps_coords.is_none());
    }

    #[test]
    fn extracts_png_iccp_profile_name() {
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let mut iccp = b"Display P3\0".to_vec();
        iccp.push(0); // compression method
        iccp.extend_from_slice(&[0x78, 0x9C, 0x03, 0x00]); // minimal dummy zlib bytes
        png.extend_from_slice(&(iccp.len() as u32).to_be_bytes());
        png.extend_from_slice(b"iCCP");
        png.extend_from_slice(&iccp);
        png.extend_from_slice(&[0u8; 4]); // crc

        assert_eq!(
            extract_icc_profile_name(&png).as_deref(),
            Some("Display P3")
        );
    }

    #[test]
    fn parses_icc_v4_mluc_display_p3_description() {
        let mut icc = vec![0u8; 256];
        icc[36..40].copy_from_slice(b"acsp");
        icc[128..132].copy_from_slice(&1u32.to_be_bytes()); // 1 tag
                                                            // tag record at 132: sig='desc', offset=144, size=48
        icc[132..136].copy_from_slice(b"desc");
        icc[136..140].copy_from_slice(&144u32.to_be_bytes());
        icc[140..144].copy_from_slice(&48u32.to_be_bytes());

        let tag = &mut icc[144..192];
        tag[0..4].copy_from_slice(b"mluc");
        tag[8..12].copy_from_slice(&1u32.to_be_bytes()); // record count = 1
        tag[12..16].copy_from_slice(&12u32.to_be_bytes()); // record size = 12
        let text_utf16: Vec<u8> = "Display P3"
            .encode_utf16()
            .flat_map(|u| u.to_be_bytes())
            .collect();
        tag[20..24].copy_from_slice(&(text_utf16.len() as u32).to_be_bytes());
        tag[24..28].copy_from_slice(&28u32.to_be_bytes());
        tag[28..28 + text_utf16.len()].copy_from_slice(&text_utf16);

        assert_eq!(parse_icc_desc_tag(&icc).as_deref(), Some("Display P3"));
    }
}
