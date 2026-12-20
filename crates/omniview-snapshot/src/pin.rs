//! The picture of a pinned image's window: the image with a faint glow and a border around it.

use omniview_core::AppError;

/// Width of the frame around the image, on every side. The window is larger than the image by
/// twice this.
pub const PIN_MARGIN: u32 = 6;

/// Colour of the glow, the border and the tint on the image's edge.
const GLOW_RGB: [u8; 3] = [0xAA, 0xAA, 0xF0];
/// Opacity of the six rings of the frame, from the outermost to the border next to the image.
const RING_ALPHA: [u8; PIN_MARGIN as usize] = [11, 30, 50, 69, 87, 141];
/// The corner pixel of the border is fainter: the border's corners are slightly round.
const BORDER_CORNER_ALPHA: u8 = 92;
/// The outermost rows and columns of the image carry a tint of the glow colour.
const EDGE_TINT_ALPHA: u8 = 64;

/// How far inside the image an edge or corner resize hit extends from the border.
pub const PIN_RESIZE_EDGE_INSET: u32 = 6;
pub const PIN_RESIZE_CORNER_INSET: u32 = 10;

/// One notch of the wheel changes the height of a pinned image by this many pixels; the width
/// follows in proportion. Measured: 260 high goes to 300, 340, ... and to 220, 180, ...
pub const PIN_ZOOM_STEP: u32 = 40;
/// A notch that would make the image lower or narrower than this is refused: an image 260 high
/// stops at 60.
pub const PIN_MIN_SIDE: u32 = 40;
/// Bound the scale and the total pixel count:
/// they keep a pin from growing into a picture too large to hold.
pub const PIN_MAX_SCALE: u32 = 5;
pub const PIN_MAX_PIXELS: u64 = 16_000_000;

/// Size of a pinned image scaled proportionally to `target_height`, or `None` when that size is
/// not allowed. The original height always returns the original dimensions.
pub fn pin_size_for_height(orig_w: u32, orig_h: u32, target_height: i64) -> Option<(u32, u32)> {
    if orig_w == 0 || orig_h == 0 || target_height <= 0 {
        return None;
    }
    if target_height == i64::from(orig_h) {
        return Some((orig_w, orig_h));
    }
    if target_height < i64::from(PIN_MIN_SIDE)
        || target_height > i64::from(orig_h) * i64::from(PIN_MAX_SCALE)
        || target_height > i64::from(crate::payload::MAX_BITMAP_DIM)
    {
        return None;
    }
    // Rounded to the nearest pixel; exact for the measured sizes.
    let new_width =
        (i64::from(orig_w) * target_height * 2 + i64::from(orig_h)) / (i64::from(orig_h) * 2);
    if new_width < i64::from(PIN_MIN_SIDE)
        || new_width > i64::from(crate::payload::MAX_BITMAP_DIM)
        || (new_width as u64) * (target_height as u64) > PIN_MAX_PIXELS
    {
        return None;
    }
    Some((new_width as u32, target_height as u32))
}

/// Size of a pinned image `steps` notches of the wheel away from its original size (negative:
/// smaller), or `None` when that size is not allowed. Zero steps is always the original size.
pub fn pin_size_at(width: u32, height: u32, steps: i32) -> Option<(u32, u32)> {
    if width == 0 || height == 0 {
        return None;
    }
    let target_height =
        i64::from(height).checked_add(i64::from(PIN_ZOOM_STEP) * i64::from(steps))?;
    pin_size_for_height(width, height, target_height)
}

/// Steps the current pin size `(cur_w, cur_h)` by `notches` wheel turns while keeping the
/// original aspect ratio and bounds. Stops at the furthest allowed size.
pub fn pin_zoom_by_notches(
    orig_w: u32,
    orig_h: u32,
    cur_w: u32,
    cur_h: u32,
    notches: i32,
) -> (u32, u32) {
    let direction = notches.signum();
    if direction == 0 {
        return (cur_w, cur_h);
    }
    let mut reached = (cur_w, cur_h);
    for _ in 0..notches.unsigned_abs() {
        let next_h = i64::from(reached.1) + i64::from(PIN_ZOOM_STEP) * i64::from(direction);
        let Some(next) = pin_size_for_height(orig_w, orig_h, next_h) else {
            break;
        };
        reached = next;
    }
    reached
}

/// Minimum and maximum allowed heights `(min_h, max_h)` for proportional scaling of a pin of
/// original size `(orig_w, orig_h)`.
pub fn pin_height_bounds(orig_w: u32, orig_h: u32) -> Option<(u32, u32)> {
    if orig_w == 0 || orig_h == 0 {
        return None;
    }
    let ow = i64::from(orig_w);
    let oh = i64::from(orig_h);
    let min_side = i64::from(PIN_MIN_SIDE);

    let min_h = if orig_w < PIN_MIN_SIDE || orig_h < PIN_MIN_SIDE {
        oh
    } else {
        let min_by_width = (min_side * oh + ow - 1) / ow;
        let mut h = min_side.max(min_by_width.saturating_sub(1));
        while h < oh && pin_size_for_height(orig_w, orig_h, h).is_none() {
            h += 1;
        }
        h
    };

    let max_by_scale = oh * i64::from(PIN_MAX_SCALE);
    let max_by_dim = i64::from(crate::payload::MAX_BITMAP_DIM);
    let max_by_width = (max_by_dim * oh) / ow + 1;
    let max_by_pixels = ((PIN_MAX_PIXELS as f64) * (oh as f64) / (ow as f64))
        .sqrt()
        .ceil() as i64
        + 1;
    let mut max_h = max_by_scale
        .min(max_by_dim)
        .min(max_by_width)
        .min(max_by_pixels)
        .max(oh);
    while max_h > oh && pin_size_for_height(orig_w, orig_h, max_h).is_none() {
        max_h -= 1;
    }
    while pin_size_for_height(orig_w, orig_h, max_h + 1).is_some() {
        max_h += 1;
    }

    Some((min_h as u32, max_h as u32))
}

/// Which edge or corner of a pin window is being dragged to resize it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinResizeEdge {
    North,
    South,
    West,
    East,
    NorthWest,
    NorthEast,
    SouthWest,
    SouthEast,
}

/// Computes the new window top-left `(x, y)` and image size `(width, height)` while dragging
/// `edge` by `(dx, dy)` desktop pixels from a drag starting at `(start_win_x, start_win_y)`
/// with image size `(start_w, start_h)`.
#[allow(clippy::too_many_arguments)]
pub fn pin_resize_rect(
    orig_w: u32,
    orig_h: u32,
    start_win_x: i32,
    start_win_y: i32,
    start_w: u32,
    start_h: u32,
    edge: PinResizeEdge,
    dx: i32,
    dy: i32,
) -> (i32, i32, u32, u32) {
    if orig_w == 0 || orig_h == 0 || start_w == 0 || start_h == 0 {
        return (start_win_x, start_win_y, start_w, start_h);
    }
    let Some((min_h, max_h)) = pin_height_bounds(orig_w, orig_h) else {
        return (start_win_x, start_win_y, start_w, start_h);
    };

    let ow = f64::from(orig_w);
    let oh = f64::from(orig_h);
    let sw = i64::from(start_w);
    let sh = i64::from(start_h);
    let dx64 = i64::from(dx);
    let dy64 = i64::from(dy);

    let target_h = match edge {
        PinResizeEdge::North => sh - dy64,
        PinResizeEdge::South => sh + dy64,
        PinResizeEdge::West => (((sw - dx64) as f64) * oh / ow).round() as i64,
        PinResizeEdge::East => (((sw + dx64) as f64) * oh / ow).round() as i64,
        PinResizeEdge::NorthWest
        | PinResizeEdge::NorthEast
        | PinResizeEdge::SouthWest
        | PinResizeEdge::SouthEast => {
            let cand_w = match edge {
                PinResizeEdge::NorthWest | PinResizeEdge::SouthWest => sw - dx64,
                _ => sw + dx64,
            } as f64;
            let cand_h = match edge {
                PinResizeEdge::NorthWest | PinResizeEdge::NorthEast => sh - dy64,
                _ => sh + dy64,
            } as f64;
            let scale = (cand_w * ow + cand_h * oh) / (ow * ow + oh * oh);
            (scale * oh).round() as i64
        }
    };

    let clamped_h = target_h.clamp(i64::from(min_h), i64::from(max_h));
    let (new_w, new_h) = if let Some(size) = pin_size_for_height(orig_w, orig_h, clamped_h) {
        size
    } else if clamped_h <= (i64::from(orig_h) + i64::from(PIN_MIN_SIDE)) / 2 {
        (orig_w, orig_h)
    } else {
        pin_size_for_height(orig_w, orig_h, i64::from(PIN_MIN_SIDE)).unwrap_or((start_w, start_h))
    };

    let dw = i64::from(new_w) - sw;
    let dh = i64::from(new_h) - sh;
    let new_x = match edge {
        PinResizeEdge::West | PinResizeEdge::NorthWest | PinResizeEdge::SouthWest => {
            start_win_x.saturating_sub(dw as i32)
        }
        PinResizeEdge::North | PinResizeEdge::South => start_win_x.saturating_sub((dw / 2) as i32),
        _ => start_win_x,
    };
    let new_y = match edge {
        PinResizeEdge::North | PinResizeEdge::NorthWest | PinResizeEdge::NorthEast => {
            start_win_y.saturating_sub(dh as i32)
        }
        PinResizeEdge::West | PinResizeEdge::East => start_win_y.saturating_sub((dh / 2) as i32),
        _ => start_win_y,
    };
    (new_x, new_y, new_w, new_h)
}

/// The window of a pinned image, ready for a layered window: top-down BGRA with the colours
/// multiplied by their alpha.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PinFrame {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

/// What a point of a pin's window belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PinHit {
    /// The interior of the image: dragging moves the pin.
    Image,
    /// An edge or corner of the pin: dragging scales it proportionally.
    Resize(PinResizeEdge),
    /// Outside the pin window.
    Outside,
}

/// Size of the window around an image of `width` by `height`.
pub fn pin_window_size(width: u32, height: u32) -> (u32, u32) {
    (
        width.saturating_add(PIN_MARGIN * 2),
        height.saturating_add(PIN_MARGIN * 2),
    )
}

/// What lies at `(x, y)` of the window of an image of `width` by `height`.
pub fn pin_hit_test(x: i32, y: i32, width: u32, height: u32) -> PinHit {
    if width == 0 || height == 0 {
        return PinHit::Outside;
    }
    let (win_w, win_h) = pin_window_size(width, height);
    if x < 0 || y < 0 || i64::from(x) >= i64::from(win_w) || i64::from(y) >= i64::from(win_h) {
        return PinHit::Outside;
    }
    let img_l = PIN_MARGIN as i32;
    let img_t = PIN_MARGIN as i32;
    let img_r = i64::from(img_l) + i64::from(width);
    let img_b = i64::from(img_t) + i64::from(height);
    let edge_x = PIN_RESIZE_EDGE_INSET.min(width / 4) as i32;
    let edge_y = PIN_RESIZE_EDGE_INSET.min(height / 4) as i32;
    let corner_x = PIN_RESIZE_CORNER_INSET.min(width / 3) as i32;
    let corner_y = PIN_RESIZE_CORNER_INSET.min(height / 3) as i32;

    let on_w = i64::from(x) < i64::from(img_l) + i64::from(edge_x);
    let on_e = i64::from(x) >= img_r - i64::from(edge_x);
    let on_n = i64::from(y) < i64::from(img_t) + i64::from(edge_y);
    let on_s = i64::from(y) >= img_b - i64::from(edge_y);
    if !on_w && !on_e && !on_n && !on_s {
        return PinHit::Image;
    }

    let near_w = i64::from(x) < i64::from(img_l) + i64::from(corner_x);
    let near_e = i64::from(x) >= img_r - i64::from(corner_x);
    let near_n = i64::from(y) < i64::from(img_t) + i64::from(corner_y);
    let near_s = i64::from(y) >= img_b - i64::from(corner_y);
    let edge = if (on_n && near_w) || (on_w && near_n) {
        PinResizeEdge::NorthWest
    } else if (on_n && near_e) || (on_e && near_n) {
        PinResizeEdge::NorthEast
    } else if (on_s && near_w) || (on_w && near_s) {
        PinResizeEdge::SouthWest
    } else if (on_s && near_e) || (on_e && near_s) {
        PinResizeEdge::SouthEast
    } else if on_n {
        PinResizeEdge::North
    } else if on_s {
        PinResizeEdge::South
    } else if on_w {
        PinResizeEdge::West
    } else {
        PinResizeEdge::East
    };
    PinHit::Resize(edge)
}

/// `under` covered by `colour` at `alpha` of 255.
fn blend(under: u8, colour: u8, alpha: u32) -> u8 {
    ((u32::from(under) * (255 - alpha) + u32::from(colour) * alpha + 127) / 255) as u8
}

/// Builds the window picture of a pinned image from its top-down RGBA pixels. The image is
/// taken as opaque.
pub fn compose_pin(rgba: &[u8], width: u32, height: u32) -> Result<PinFrame, AppError> {
    // A pin is cut from a frozen frame and zoomed within PIN_MAX_PIXELS, so nothing larger
    // than the frame budget is ever composed; refuse before allocating its picture.
    if width > crate::payload::MAX_BITMAP_DIM
        || height > crate::payload::MAX_BITMAP_DIM
        || u64::from(width) * u64::from(height) > crate::payload::MAX_FRAME_PIXELS
    {
        return Err(AppError::internal(format!(
            "pin {width}x{height} exceeds the frame pixel budget"
        )));
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| AppError::internal("pin size overflow"))?;
    if width == 0 || height == 0 || rgba.len() != expected {
        return Err(AppError::internal("invalid rgba dimensions for a pin"));
    }
    let (win_w, win_h) = pin_window_size(width, height);
    let (ww, wh) = (win_w as usize, win_h as usize);
    let (iw, ih) = (width as usize, height as usize);
    let margin = PIN_MARGIN as usize;
    let out_len = ww
        .checked_mul(wh)
        .and_then(|px| px.checked_mul(4))
        .ok_or_else(|| AppError::internal("pin size overflow"))?;
    let mut bgra = vec![0u8; out_len];

    // The frame: rings by how far a pixel lies outside the image, on the axis where it is
    // farther. The four outermost corner pixels stay clear.
    for y in 0..wh {
        let out_y = if y < margin {
            margin - y
        } else if y >= margin + ih {
            y - (margin + ih) + 1
        } else {
            0
        };
        for x in 0..ww {
            let out_x = if x < margin {
                margin - x
            } else if x >= margin + iw {
                x - (margin + iw) + 1
            } else {
                0
            };
            let far = out_x.max(out_y);
            if far == 0 {
                continue;
            }
            let alpha = if out_x == margin && out_y == margin {
                0
            } else if out_x == 1 && out_y == 1 {
                BORDER_CORNER_ALPHA
            } else {
                RING_ALPHA[margin - far]
            };
            let alpha = u32::from(alpha);
            let px = &mut bgra[(y * ww + x) * 4..(y * ww + x) * 4 + 4];
            px[0] = ((u32::from(GLOW_RGB[2]) * alpha + 127) / 255) as u8;
            px[1] = ((u32::from(GLOW_RGB[1]) * alpha + 127) / 255) as u8;
            px[2] = ((u32::from(GLOW_RGB[0]) * alpha + 127) / 255) as u8;
            px[3] = alpha as u8;
        }
    }

    // The image, with the tint on its outermost rows and columns (twice in its corners).
    let tint = u32::from(EDGE_TINT_ALPHA);
    for y in 0..ih {
        let src_row = &rgba[y * iw * 4..(y + 1) * iw * 4];
        let edge_row = y == 0 || y == ih - 1;
        for x in 0..iw {
            let src = &src_row[x * 4..x * 4 + 4];
            let mut rgb = [src[0], src[1], src[2]];
            // Once for an edge row, once more for an edge column.
            let layers = usize::from(edge_row) + usize::from(x == 0 || x == iw - 1);
            for _ in 0..layers {
                for (value, glow) in rgb.iter_mut().zip(GLOW_RGB) {
                    *value = blend(*value, glow, tint);
                }
            }
            let at = ((y + margin) * ww + x + margin) * 4;
            bgra[at] = rgb[2];
            bgra[at + 1] = rgb[1];
            bgra[at + 2] = rgb[0];
            bgra[at + 3] = 255;
        }
    }

    Ok(PinFrame {
        width: win_w,
        height: win_h,
        bgra,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(width: u32, height: u32, rgb: [u8; 3]) -> Vec<u8> {
        (0..width * height)
            .flat_map(|_| [rgb[0], rgb[1], rgb[2], 255])
            .collect()
    }

    fn px(frame: &PinFrame, x: u32, y: u32) -> [u8; 4] {
        let at = ((y * frame.width + x) * 4) as usize;
        [
            frame.bgra[at],
            frame.bgra[at + 1],
            frame.bgra[at + 2],
            frame.bgra[at + 3],
        ]
    }

    #[test]
    fn frames_the_image_with_six_glow_rings() {
        let frame = compose_pin(&solid(60, 40, [0, 0, 0]), 60, 40).expect("compose");
        assert_eq!((frame.width, frame.height), (72, 52));
        assert_eq!(pin_window_size(650, 260), (662, 272));
        // Over black the rings show #07070A, #14141D, #21212F, #2E2E41, #3A3A52 and the
        // border #5E5E85: the glow colour times each ring's opacity. Stored premultiplied, BGRA.
        let ring = |d: u32| px(&frame, d, 26);
        assert_eq!(ring(0), [0x0A, 0x07, 0x07, 11]);
        assert_eq!(ring(1), [0x1C, 0x14, 0x14, 30]);
        assert_eq!(ring(2), [0x2F, 0x21, 0x21, 50]);
        assert_eq!(ring(3), [0x41, 0x2E, 0x2E, 69]);
        assert_eq!(ring(4), [0x52, 0x3A, 0x3A, 87]);
        assert_eq!(ring(5), [0x85, 0x5E, 0x5E, 141]);
        // The same rings on the other three sides.
        assert_eq!(px(&frame, 30, 0), ring(0));
        assert_eq!(px(&frame, 71, 26), ring(0));
        assert_eq!(px(&frame, 30, 51), ring(0));
        assert_eq!(px(&frame, 66, 26), ring(5));
        assert_eq!(px(&frame, 30, 46), ring(5));
        // Corners: the outermost pixel is clear, the border's corner fainter; elsewhere the
        // ring of the axis on which the pixel lies farther out.
        assert_eq!(px(&frame, 0, 0), [0, 0, 0, 0]);
        assert_eq!(px(&frame, 71, 51), [0, 0, 0, 0]);
        assert_eq!(px(&frame, 5, 5)[3], 92);
        assert_eq!(px(&frame, 1, 0), ring(0));
        assert_eq!(px(&frame, 3, 5), ring(3));
    }

    #[test]
    fn shows_the_image_opaque_with_a_tint_on_its_outermost_pixels() {
        let frame = compose_pin(&solid(60, 40, [255, 0, 0]), 60, 40).expect("compose");
        // Inside: the image as it is (BGRA).
        assert_eq!(px(&frame, 20, 20), [0, 0, 255, 255]);
        // First row and column: a quarter of the glow colour over the image, giving
        // #EA2B3C over pure red.
        assert_eq!(px(&frame, 20, 6), [0x3C, 0x2B, 0xEA, 255]);
        assert_eq!(px(&frame, 6, 20), [0x3C, 0x2B, 0xEA, 255]);
        assert_eq!(px(&frame, 20, 45), [0x3C, 0x2B, 0xEA, 255]);
        // The image's corner gets the tint of its row and of its column.
        let black = compose_pin(&solid(60, 40, [0, 0, 0]), 60, 40).expect("compose");
        assert_eq!(px(&black, 6, 6), [0x69, 0x4B, 0x4B, 255]);
        assert_eq!(px(&black, 20, 6), [0x3C, 0x2B, 0x2B, 255]);
    }

    #[test]
    fn leaves_the_top_right_corner_of_the_image_unobstructed() {
        let frame = compose_pin(&solid(100, 60, [0, 0, 0]), 100, 60).expect("compose");
        // No close button is drawn over the image's top-right corner.
        assert_eq!(px(&frame, 86, 25), [0, 0, 0, 255]);
        assert_eq!(px(&frame, 86, 19), [0, 0, 0, 255]);
        assert_eq!(px(&frame, 80, 25), [0, 0, 0, 255]);
    }

    #[test]
    fn classifies_image_interior_resize_edges_and_outside() {
        // Interior moves the pin; edges and corners (including the 6 px glow margin) resize it.
        assert_eq!(pin_hit_test(50, 30, 100, 60), PinHit::Image);
        assert_eq!(pin_hit_test(86, 25, 100, 60), PinHit::Image);
        assert_eq!(pin_hit_test(12, 12, 100, 60), PinHit::Image);

        assert_eq!(
            pin_hit_test(6, 6, 100, 60),
            PinHit::Resize(PinResizeEdge::NorthWest)
        );
        assert_eq!(
            pin_hit_test(15, 6, 100, 60),
            PinHit::Resize(PinResizeEdge::NorthWest)
        );
        assert_eq!(
            pin_hit_test(105, 6, 100, 60),
            PinHit::Resize(PinResizeEdge::NorthEast)
        );
        assert_eq!(
            pin_hit_test(6, 65, 100, 60),
            PinHit::Resize(PinResizeEdge::SouthWest)
        );
        assert_eq!(
            pin_hit_test(105, 65, 100, 60),
            PinHit::Resize(PinResizeEdge::SouthEast)
        );

        assert_eq!(
            pin_hit_test(50, 6, 100, 60),
            PinHit::Resize(PinResizeEdge::North)
        );
        assert_eq!(
            pin_hit_test(50, 66, 100, 60),
            PinHit::Resize(PinResizeEdge::South)
        );
        assert_eq!(
            pin_hit_test(5, 30, 100, 60),
            PinHit::Resize(PinResizeEdge::West)
        );
        assert_eq!(
            pin_hit_test(106, 30, 100, 60),
            PinHit::Resize(PinResizeEdge::East)
        );

        assert_eq!(pin_hit_test(-1, 30, 100, 60), PinHit::Outside);
        assert_eq!(pin_hit_test(112, 30, 100, 60), PinHit::Outside);
        assert_eq!(pin_hit_test(50, 72, 100, 60), PinHit::Outside);
        assert_eq!(pin_hit_test(16, 16, 20, 20), PinHit::Image);
    }

    #[test]
    fn zooms_from_any_current_size_and_resizes_proportionally_around_opposite_anchor() {
        assert_eq!(pin_zoom_by_notches(650, 260, 650, 260, 1), (750, 300));
        assert_eq!(pin_zoom_by_notches(650, 260, 675, 270, -1), (575, 230));
        assert_eq!(pin_zoom_by_notches(650, 260, 150, 60, -5), (150, 60));

        // Zero drag delta leaves size and origin unchanged.
        assert_eq!(
            pin_resize_rect(200, 100, 50, 60, 200, 100, PinResizeEdge::SouthEast, 0, 0),
            (50, 60, 200, 100)
        );
        // Dragging SouthEast grows proportionally from top-left anchor.
        assert_eq!(
            pin_resize_rect(
                200,
                100,
                50,
                60,
                200,
                100,
                PinResizeEdge::SouthEast,
                100,
                50
            ),
            (50, 60, 300, 150)
        );
        // Dragging NorthWest shifts top-left so bottom-right stays fixed.
        assert_eq!(
            pin_resize_rect(
                200,
                100,
                100,
                100,
                200,
                100,
                PinResizeEdge::NorthWest,
                -40,
                -20
            ),
            (60, 80, 240, 120)
        );
        // Dragging East widens proportionally and keeps vertical center anchored.
        assert_eq!(
            pin_resize_rect(200, 100, 100, 100, 200, 100, PinResizeEdge::East, 40, 0),
            (100, 90, 240, 120)
        );
        // Clamps to min and max bounds.
        assert_eq!(
            pin_resize_rect(
                200,
                100,
                100,
                100,
                200,
                100,
                PinResizeEdge::South,
                -500,
                -500
            ),
            (160, 100, 80, 40)
        );
        assert_eq!(
            pin_resize_rect(
                200,
                100,
                100,
                100,
                200,
                100,
                PinResizeEdge::SouthEast,
                2000,
                2000
            ),
            (100, 100, 1000, 500)
        );
    }

    #[test]
    fn zooms_by_forty_pixels_of_height_per_notch_as_measured() {
        // 650 x 260 scales down to 150 x 60, where the next notch is refused.
        let sizes: Vec<_> = (-6..=2).map(|n| pin_size_at(650, 260, n)).collect();
        assert_eq!(
            sizes,
            vec![
                None,
                Some((150, 60)),
                Some((250, 100)),
                Some((350, 140)),
                Some((450, 180)),
                Some((550, 220)),
                Some((650, 260)),
                Some((750, 300)),
                Some((850, 340)),
            ]
        );
        // Fourteen notches up were still accepted there: 2050 x 820.
        assert_eq!(pin_size_at(650, 260, 14), Some((2050, 820)));
        // A portrait image: 300 x 400 goes to 330 x 440, 360 x 480, 390 x 520, and down to 210 x 280.
        assert_eq!(pin_size_at(300, 400, 1), Some((330, 440)));
        assert_eq!(pin_size_at(300, 400, 3), Some((390, 520)));
        assert_eq!(pin_size_at(300, 400, -3), Some((210, 280)));
    }

    #[test]
    fn keeps_a_zoomed_pin_within_sensible_bounds() {
        // Our own limits: five times the original height, and sixteen million pixels.
        assert_eq!(pin_size_at(650, 260, 26), Some((3250, 1300)));
        assert_eq!(pin_size_at(650, 260, 27), None);
        assert_eq!(pin_size_at(3000, 2000, 30), Some((4800, 3200)));
        assert_eq!(pin_size_at(3000, 2000, 34), None);
        // Neither side gets smaller than forty pixels; a narrow image stops by its width.
        assert_eq!(pin_size_at(100, 1000, -15), Some((40, 400)));
        assert_eq!(pin_size_at(100, 1000, -16), None);
        // A small image keeps its size when asked for less and can still grow.
        assert_eq!(pin_size_at(30, 30, 0), Some((30, 30)));
        assert_eq!(pin_size_at(30, 30, -1), None);
        assert_eq!(pin_size_at(30, 30, 1), Some((70, 70)));
        assert_eq!(pin_size_at(0, 30, 0), None);
    }

    #[test]
    fn rejects_pictures_whose_size_does_not_match() {
        assert!(compose_pin(&[0; 12], 2, 2).is_err());
        assert!(compose_pin(&[], 0, 4).is_err());
        // Over the frame pixel budget: refused on size alone, before the pixels are read.
        assert!(compose_pin(&[], 16_384, 16_384).is_err());
        assert!(compose_pin(&[], 16_385, 1).is_err());
    }
}
