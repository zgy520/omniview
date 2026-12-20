//! Bitmap payloads exchanged with the UI as raw bytes.
//!
//! A bitmap is `[u32 width][u32 height][RGBA rows, top-down]`, integers little-endian. A frozen
//! frame is a bitmap followed by its metadata as UTF-8 JSON, so both arrive in one transfer.

use omniview_core::AppError;

/// Largest width or height of a bitmap accepted from or handed to the UI.
pub const MAX_BITMAP_DIM: u32 = 16_384;

/// Largest frozen frame, in pixels, captured as one piece: two 4K monitors with some room.
/// A frame costs 4 bytes per pixel and exists about four times while it travels to the UI.
pub const MAX_FRAME_PIXELS: u64 = 20_000_000;

const HEADER_LEN: usize = 8;

/// Whether a frame of this size may be captured and transferred as one piece.
pub fn frame_within_budget(width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && width <= MAX_BITMAP_DIM
        && height <= MAX_BITMAP_DIM
        && u64::from(width) * u64::from(height) <= MAX_FRAME_PIXELS
}

fn pixel_bytes(width: u32, height: u32) -> Result<usize, AppError> {
    if width == 0 || height == 0 || width > MAX_BITMAP_DIM || height > MAX_BITMAP_DIM {
        return Err(AppError::internal(format!(
            "invalid bitmap dimensions: {width}x{height}"
        )));
    }
    (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| AppError::internal("bitmap size overflow"))
}

fn read_header(payload: &[u8]) -> Result<(u32, u32, usize), AppError> {
    if payload.len() < HEADER_LEN {
        return Err(AppError::internal("bitmap payload too short"));
    }
    let width = u32::from_le_bytes([payload[0], payload[1], payload[2], payload[3]]);
    let height = u32::from_le_bytes([payload[4], payload[5], payload[6], payload[7]]);
    Ok((width, height, pixel_bytes(width, height)?))
}

/// Allocates a frozen frame in one piece: header, zeroed pixels, then `meta_json`. The pixels
/// are filled in place through [`frame_pixels_mut`], so the frame is never copied to grow it.
pub fn new_frame_payload(width: u32, height: u32, meta_json: &[u8]) -> Result<Vec<u8>, AppError> {
    if !frame_within_budget(width, height) {
        return Err(AppError::internal(format!(
            "frame {width}x{height} exceeds the {MAX_FRAME_PIXELS} pixel budget"
        )));
    }
    let pixels = pixel_bytes(width, height)?;
    let mut payload = vec![0u8; HEADER_LEN + pixels + meta_json.len()];
    payload[0..4].copy_from_slice(&width.to_le_bytes());
    payload[4..8].copy_from_slice(&height.to_le_bytes());
    payload[HEADER_LEN + pixels..].copy_from_slice(meta_json);
    Ok(payload)
}

/// The pixel bytes of a frame made by [`new_frame_payload`].
pub fn frame_pixels_mut(payload: &mut [u8]) -> Result<&mut [u8], AppError> {
    let (_, _, pixels) = read_header(payload)?;
    payload
        .get_mut(HEADER_LEN..HEADER_LEN + pixels)
        .ok_or_else(|| AppError::internal("frame payload truncated"))
}

/// Turns BGRA pixels, as GDI delivers them, into opaque RGBA in place.
pub fn bgra_to_opaque_rgba(pixels: &mut [u8]) {
    for px in pixels.as_chunks_mut::<4>().0.iter_mut() {
        px.swap(0, 2);
        px[3] = 255;
    }
}

/// A frozen frame taken apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameParts<'a> {
    pub width: u32,
    pub height: u32,
    /// Top-down RGBA rows.
    pub rgba: &'a [u8],
    /// UTF-8 JSON; empty when the payload is a plain bitmap.
    pub meta: &'a [u8],
}

/// Splits a frozen frame into its size, pixels and metadata. A bitmap handed back by the UI
/// (a selection to copy or pin) is cut from a frozen frame, so it is held to the same pixel
/// budget: the dimension cap alone would admit a 16384x16384 bitmap, a gigabyte of pixels.
pub fn split_frame_payload(payload: &[u8]) -> Result<FrameParts<'_>, AppError> {
    let (width, height, expected) = read_header(payload)?;
    if u64::from(width) * u64::from(height) > MAX_FRAME_PIXELS {
        return Err(AppError::internal(format!(
            "bitmap {width}x{height} exceeds the {MAX_FRAME_PIXELS} pixel budget"
        )));
    }
    let rest = &payload[HEADER_LEN..];
    if rest.len() < expected {
        return Err(AppError::internal(format!(
            "frame payload truncated: expected {expected} pixel bytes, got {}",
            rest.len()
        )));
    }
    let (rgba, meta) = rest.split_at(expected);
    Ok(FrameParts {
        width,
        height,
        rgba,
        meta,
    })
}

/// Decodes a bitmap that holds nothing but the header and the pixels, as the UI sends it.
pub fn decode_bitmap_payload(payload: &[u8]) -> Result<(u32, u32, &[u8]), AppError> {
    let frame = split_frame_payload(payload)?;
    if !frame.meta.is_empty() {
        return Err(AppError::internal(format!(
            "bitmap payload has {} unexpected trailing bytes",
            frame.meta.len()
        )));
    }
    Ok((frame.width, frame.height, frame.rgba))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_payload_carries_its_metadata_behind_the_pixels() {
        let meta = br#"{"origin":[-1920,0]}"#;
        let mut payload = new_frame_payload(2, 1, meta).expect("allocate");
        assert_eq!(payload.len(), 8 + 2 * 4 + meta.len());
        assert_eq!(&payload[..8], &[2, 0, 0, 0, 1, 0, 0, 0]);
        frame_pixels_mut(&mut payload)
            .expect("pixels")
            .copy_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);

        let frame = split_frame_payload(&payload).expect("split");
        assert_eq!((frame.width, frame.height), (2, 1));
        assert_eq!(frame.rgba, &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(frame.meta, meta);

        // A frame is not a plain bitmap: the strict decoder refuses the metadata.
        assert!(decode_bitmap_payload(&payload).is_err());
        assert!(split_frame_payload(&payload[..12]).is_err());
        assert!(frame_pixels_mut(&mut payload[..12]).is_err());
    }

    #[test]
    fn bitmap_payload_round_trips_and_rejects_malformed_input() {
        let mut payload = new_frame_payload(3, 2, &[]).expect("allocate");
        assert_eq!(payload.len(), 8 + 3 * 2 * 4);
        frame_pixels_mut(&mut payload).expect("pixels")[0..4].copy_from_slice(&[10, 20, 30, 40]);

        let (width, height, rgba) = decode_bitmap_payload(&payload).expect("decode");
        assert_eq!((width, height, rgba.len()), (3, 2, 24));
        assert_eq!(&rgba[0..4], &[10, 20, 30, 40]);

        // The dimension cap alone admits 16384x16384; the pixel budget refuses it before
        // the (absent) gigabyte of pixels is even looked for.
        let oversized = [0, 64, 0, 0, 0, 64, 0, 0];
        let err = decode_bitmap_payload(&oversized).expect_err("over budget");
        assert!(format!("{err:?}").contains("pixel budget"), "{err:?}");
        assert!(split_frame_payload(&oversized).is_err());

        assert!(decode_bitmap_payload(&payload[..4]).is_err());
        assert!(decode_bitmap_payload(&payload[..payload.len() - 1]).is_err());
        assert!(new_frame_payload(0, 4, &[]).is_err());
        assert!(new_frame_payload(MAX_BITMAP_DIM + 1, 1, &[]).is_err());
        assert!(new_frame_payload(MAX_BITMAP_DIM, MAX_BITMAP_DIM, &[]).is_err());
        let zero_height = [5, 0, 0, 0, 0, 0, 0, 0];
        assert!(decode_bitmap_payload(&zero_height).is_err());
    }

    #[test]
    fn converts_gdi_bgra_rows_to_opaque_rgba() {
        let mut pixels = [10, 20, 30, 0, 40, 50, 60, 128];
        bgra_to_opaque_rgba(&mut pixels);
        assert_eq!(pixels, [30, 20, 10, 255, 60, 50, 40, 255]);
    }

    #[test]
    fn frame_budget_admits_common_desktops_and_refuses_oversized_ones() {
        // The reference setup: 1920x1080 at 150 % next to 2560x1440.
        assert!(frame_within_budget(4480, 1440));
        // Two 4K monitors side by side.
        assert!(frame_within_budget(7680, 2160));
        // Three of them exceed the pixel budget.
        assert!(!frame_within_budget(11_520, 2160));
        assert!(!frame_within_budget(MAX_BITMAP_DIM + 1, 100));
        assert!(!frame_within_budget(0, 1080));
    }
}
