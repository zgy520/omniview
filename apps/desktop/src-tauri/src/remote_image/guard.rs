//! Pure, platform-independent guards for the remote image proxy.
//!
//! Everything in this module depends only on `std`, so the SSRF policy (IP ranges, DNS answer
//! validation, image magic bytes and pixel caps, cache/concurrency limits) can be unit-tested
//! without Tauri, WinHTTP, or a GUI toolkit. The Windows fetch path in the parent module is a
//! thin shell around these checks.

use std::collections::{HashMap, VecDeque};
use std::hash::Hash;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, ToSocketAddrs};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

/// Longest image side the WebView is asked to decode from a remote origin.
pub(crate) const MAX_IMAGE_DIMENSION: u32 = 16_384;
/// Total pixel cap: a small compressed file must not expand into a multi-gigabyte bitmap.
pub(crate) const MAX_IMAGE_PIXELS: u64 = 64_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GuardError {
    /// A resolved address is private, loopback, link-local, CGNAT, or otherwise non-public.
    BlockedAddress,
    /// Name resolution failed or returned no addresses.
    ResolutionFailed,
    /// The payload magic bytes do not match any allowed raster format.
    UnknownFormat,
    /// The payload magic bytes disagree with the declared `Content-Type`.
    FormatMismatch,
    /// Dimensions could not be read from the image header, or are zero.
    InvalidDimensions,
    /// Dimensions exceed [`MAX_IMAGE_DIMENSION`] or [`MAX_IMAGE_PIXELS`].
    DimensionsTooLarge,
}

// ---------------------------------------------------------------------------
// IP range policy
// ---------------------------------------------------------------------------

/// Returns `true` for every IPv4 range that must never be reached by the proxy: private,
/// loopback, link-local (including the cloud metadata address 169.254.169.254), CGNAT,
/// benchmarking, documentation, multicast, and reserved space. Only globally routable
/// unicast addresses pass.
pub(crate) fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    a == 0 // 0.0.0.0/8 "this host on this network"
        || a == 10 // 10.0.0.0/8 private
        || a == 127 // 127.0.0.0/8 loopback
        || (a == 100 && (b & 0xc0) == 0x40) // 100.64.0.0/10 CGNAT shared address space
        || (a == 169 && b == 254) // 169.254.0.0/16 link-local
        || (a == 172 && (b & 0xf0) == 16) // 172.16.0.0/12 private
        || (a == 192 && b == 0 && c == 0) // 192.0.0.0/24 IETF protocol assignments
        || (a == 192 && b == 0 && c == 2) // 192.0.2.0/24 TEST-NET-1
        || (a == 192 && b == 88 && c == 99) // 192.88.99.0/24 deprecated 6to4 relay anycast
        || (a == 192 && b == 168) // 192.168.0.0/16 private
        || (a == 198 && (b & 0xfe) == 18) // 198.18.0.0/15 benchmarking
        || (a == 198 && b == 51 && c == 100) // 198.51.100.0/24 TEST-NET-2
        || (a == 203 && b == 0 && c == 113) // 203.0.113.0/24 TEST-NET-3
        || (a & 0xf0) == 224 // 224.0.0.0/4 multicast
        || (a & 0xf0) == 240 // 240.0.0.0/4 reserved, including 255.255.255.255
}

/// Returns `true` for every IPv6 address that is not ordinary global unicast. IPv4-mapped and
/// IPv4-compatible forms are judged by their embedded IPv4 address, as are 6to4 relays; NAT64
/// well-known prefixes, Teredo, ORCHID, documentation, ULA, link-local, multicast, loopback,
/// and the unspecified address are all blocked by the global-unicast whitelist plus the
/// special ranges carved out of it.
pub(crate) fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    let seg = ip.segments();
    // ::ffff:a.b.c.d (mapped) and ::a.b.c.d (compatible, deprecated): judge the embedded IPv4.
    if seg[..5] == [0, 0, 0, 0, 0] && (seg[5] == 0xffff || seg[5] == 0) {
        let embedded = Ipv4Addr::new(
            (seg[6] >> 8) as u8,
            (seg[6] & 0xff) as u8,
            (seg[7] >> 8) as u8,
            (seg[7] & 0xff) as u8,
        );
        // :: and ::1 land here too; their embedded forms 0.0.0.0 / 0.0.0.1 are blocked above.
        return is_blocked_ipv4(embedded);
    }
    // Only 2000::/3 is global unicast. This alone excludes loopback, ULA (fc00::/7),
    // link-local (fe80::/10), multicast (ff00::/8), NAT64 (64:ff9b::/96, 64:ff9b:1::/48),
    // discard-only (100::/64), and SRv6 SIDs (5f00::/16).
    if (seg[0] & 0xe000) != 0x2000 {
        return true;
    }
    // Special-purpose ranges inside 2000::/3.
    if seg[0] == 0x2001 && seg[1] == 0x0000 {
        return true; // 2001::/32 Teredo (embeds an IPv4 endpoint)
    }
    if seg[0] == 0x2001 && seg[1] == 0x0002 {
        return true; // 2001:2::/48 benchmarking
    }
    if seg[0] == 0x2001 && seg[1] == 0x0db8 {
        return true; // 2001:db8::/32 documentation
    }
    if seg[0] == 0x2001 && ((seg[1] & 0xfff0) == 0x0010 || (seg[1] & 0xfff0) == 0x0020) {
        return true; // 2001:10::/28 ORCHID and 2001:20::/28 ORCHIDv2
    }
    if seg[0] == 0x3fff && (seg[1] & 0xf000) == 0 {
        return true; // 3fff::/20 documentation
    }
    if seg[0] == 0x2002 {
        // 2002::/16 6to4: judge the embedded IPv4 relay address.
        let embedded = Ipv4Addr::new(
            (seg[1] >> 8) as u8,
            (seg[1] & 0xff) as u8,
            (seg[2] >> 8) as u8,
            (seg[2] & 0xff) as u8,
        );
        return is_blocked_ipv4(embedded);
    }
    false
}

pub(crate) fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_ipv6(v6),
    }
}

/// Validates a full set of DNS answers. Fail-closed: an empty answer is an error, and a single
/// non-public address poisons the whole answer, because the HTTP stack is free to pick any of
/// them (and a rebinding answer set is exactly "one public, one private").
pub(crate) fn validate_resolved_ips(ips: &[IpAddr]) -> Result<(), GuardError> {
    if ips.is_empty() {
        return Err(GuardError::ResolutionFailed);
    }
    if ips.iter().any(|ip| is_blocked_ip(*ip)) {
        return Err(GuardError::BlockedAddress);
    }
    Ok(())
}

/// Resolves `host` with the system resolver and validates every answer. IP literals are
/// validated directly. This is a pre-flight check only: WinHTTP resolves again when it
/// connects, so a TTL-0 rebinding race between the two resolutions cannot be fully closed
/// without pinning the connection to a validated address (which would break TLS SNI/certificate
/// validation by hostname and needs a custom TLS stack). The check still stops the common
/// cases: split-horizon names, hosts-file entries, and stable rebinding records that point at
/// intranet addresses.
pub(crate) fn resolve_host_public(host: &str) -> Result<Vec<IpAddr>, GuardError> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        validate_resolved_ips(&[ip])?;
        return Ok(vec![ip]);
    }
    let addrs = (host, 443u16)
        .to_socket_addrs()
        .map_err(|_| GuardError::ResolutionFailed)?;
    let mut ips: Vec<IpAddr> = Vec::new();
    for addr in addrs {
        let ip = addr.ip();
        if !ips.contains(&ip) {
            ips.push(ip);
        }
    }
    validate_resolved_ips(&ips)?;
    Ok(ips)
}

// ---------------------------------------------------------------------------
// Image magic bytes and dimensions
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ImageFormat {
    Png,
    Jpeg,
    Gif,
    WebP,
    Avif,
    Bmp,
    Ico,
}

impl ImageFormat {
    pub(crate) fn mime(self) -> &'static str {
        match self {
            ImageFormat::Png => "image/png",
            ImageFormat::Jpeg => "image/jpeg",
            ImageFormat::Gif => "image/gif",
            ImageFormat::WebP => "image/webp",
            ImageFormat::Avif => "image/avif",
            ImageFormat::Bmp => "image/bmp",
            ImageFormat::Ico => "image/x-icon",
        }
    }
}

fn be_u16(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes([*bytes.get(at)?, *bytes.get(at + 1)?]))
}

fn be_u32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes([
        *bytes.get(at)?,
        *bytes.get(at + 1)?,
        *bytes.get(at + 2)?,
        *bytes.get(at + 3)?,
    ]))
}

fn le_u16(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes([*bytes.get(at)?, *bytes.get(at + 1)?]))
}

fn le_u32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes([
        *bytes.get(at)?,
        *bytes.get(at + 1)?,
        *bytes.get(at + 2)?,
        *bytes.get(at + 3)?,
    ]))
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    const SIG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    if bytes.get(..8)? != SIG || bytes.get(12..16)? != b"IHDR" {
        return None;
    }
    Some((be_u32(bytes, 16)?, be_u32(bytes, 20)?))
}

fn jpeg_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(..3)? != [0xff, 0xd8, 0xff] {
        return None;
    }
    let mut i = 2usize;
    loop {
        // Each segment starts with 0xFF (possibly padded) and a marker byte.
        if *bytes.get(i)? != 0xff {
            return None;
        }
        let mut marker_at = i + 1;
        while *bytes.get(marker_at)? == 0xff {
            marker_at += 1;
        }
        let marker = *bytes.get(marker_at)?;
        i = marker_at + 1;
        match marker {
            // Standalone markers carry no length: TEM, RSTn, SOI, EOI.
            0x01 | 0xd0..=0xd9 => continue,
            // Start of scan: entropy data follows; dimensions must have appeared by now.
            0xda => return None,
            _ => {}
        }
        let seg_len = be_u16(bytes, i)? as usize;
        if seg_len < 2 {
            return None;
        }
        // SOF0..SOF15 except DHT (0xc4), JPG (0xc8), DAC (0xcc).
        if matches!(
            marker,
            0xc0..=0xc3 | 0xc5..=0xc7 | 0xc9..=0xcb | 0xcd..=0xcf
        ) {
            let height = be_u16(bytes, i + 3)? as u32;
            let width = be_u16(bytes, i + 5)? as u32;
            return Some((width, height));
        }
        i = i.checked_add(seg_len)?;
    }
}

fn gif_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let header = bytes.get(..6)?;
    if header != b"GIF87a" && header != b"GIF89a" {
        return None;
    }
    Some((le_u16(bytes, 6)? as u32, le_u16(bytes, 8)? as u32))
}

fn webp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(..4)? != b"RIFF" || bytes.get(8..12)? != b"WEBP" {
        return None;
    }
    match bytes.get(12..16)? {
        b"VP8X" => {
            let width =
                1 + u32::from_le_bytes([*bytes.get(24)?, *bytes.get(25)?, *bytes.get(26)?, 0]);
            let height =
                1 + u32::from_le_bytes([*bytes.get(27)?, *bytes.get(28)?, *bytes.get(29)?, 0]);
            Some((width, height))
        }
        b"VP8L" => {
            if *bytes.get(20)? != 0x2f {
                return None;
            }
            let bits = le_u32(bytes, 21)?;
            Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1))
        }
        b"VP8 " => {
            if bytes.get(23..26)? != [0x9d, 0x01, 0x2a] {
                return None;
            }
            let width = (le_u16(bytes, 26)? & 0x3fff) as u32;
            let height = (le_u16(bytes, 28)? & 0x3fff) as u32;
            Some((width, height))
        }
        _ => None,
    }
}

/// Walks one level of ISO-BMFF boxes in `bytes[start..end]`, returning the payload range of the
/// first box of type `wanted`.
fn find_box(bytes: &[u8], start: usize, end: usize, wanted: &[u8; 4]) -> Option<(usize, usize)> {
    let mut at = start;
    while at + 8 <= end && at + 8 <= bytes.len() {
        let size32 = be_u32(bytes, at)? as u64;
        let kind = bytes.get(at + 4..at + 8)?;
        let (header_len, total) = match size32 {
            1 => {
                let large = u64::from_be_bytes(bytes.get(at + 8..at + 16)?.try_into().ok()?);
                (16u64, large)
            }
            0 => (8u64, (end - at) as u64),
            n => (8u64, n),
        };
        if total < header_len {
            return None;
        }
        let box_end = at.checked_add(total as usize)?.min(end).min(bytes.len());
        let payload_start = at.checked_add(header_len as usize)?;
        if payload_start > box_end {
            return None;
        }
        if kind == wanted {
            return Some((payload_start, box_end));
        }
        at = at.checked_add(total as usize)?;
    }
    None
}

fn avif_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    // ftyp must declare an AVIF brand (major or compatible); HEIC/HEIF brands are not accepted.
    let (ftyp_start, ftyp_end) = find_box(bytes, 0, bytes.len().min(1024), b"ftyp")?;
    if ftyp_start != 8 {
        return None;
    }
    let mut brand_at = ftyp_start;
    let mut is_avif = false;
    while brand_at + 4 <= ftyp_end {
        let brand = bytes.get(brand_at..brand_at + 4)?;
        if brand == b"avif" || brand == b"avis" {
            is_avif = true;
            break;
        }
        // Major brand, minor version, then compatible brands: all 4-byte slots.
        brand_at += 4;
    }
    if !is_avif {
        return None;
    }
    // meta (full box: 4 bytes version/flags) -> iprp -> ipco -> all ispe boxes.
    let (meta_start, meta_end) = find_box(bytes, 0, bytes.len(), b"meta")?;
    let (iprp_start, iprp_end) = find_box(bytes, meta_start + 4, meta_end, b"iprp")?;
    let (ipco_start, ipco_end) = find_box(bytes, iprp_start, iprp_end, b"ipco")?;
    let mut at = ipco_start;
    let mut max_w = 0u32;
    let mut max_h = 0u32;
    let mut found_ispe = false;
    while let Some((ispe_start, ispe_end)) = find_box(bytes, at, ipco_end, b"ispe") {
        if ispe_start + 12 > ispe_end {
            return None;
        }
        let w = be_u32(bytes, ispe_start + 4)?;
        let h = be_u32(bytes, ispe_start + 8)?;
        if w == 0 || h == 0 {
            return None;
        }
        if w > MAX_IMAGE_DIMENSION
            || h > MAX_IMAGE_DIMENSION
            || (w as u64).saturating_mul(h as u64) > MAX_IMAGE_PIXELS
        {
            return Some((w, h));
        }
        max_w = max_w.max(w);
        max_h = max_h.max(h);
        found_ispe = true;
        at = ispe_end;
    }
    found_ispe.then_some((max_w, max_h))
}

fn bmp_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(..2)? != b"BM" {
        return None;
    }
    let dib_size = le_u32(bytes, 14)?;
    if dib_size == 12 {
        // BITMAPCOREHEADER: u16 dimensions.
        Some((le_u16(bytes, 18)? as u32, le_u16(bytes, 20)? as u32))
    } else if dib_size >= 40 {
        let width = le_u32(bytes, 18)? as i32;
        let height = le_u32(bytes, 22)? as i32;
        if width <= 0 || height == 0 {
            return None;
        }
        Some((width as u32, height.unsigned_abs()))
    } else {
        None
    }
}

fn ico_entry_payload_dimensions(payload: &[u8]) -> Option<(u32, u32)> {
    if payload.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return png_dimensions(payload);
    }
    let dib_size = le_u32(payload, 0)?;
    if dib_size == 12 {
        let w = le_u16(payload, 4)? as u32;
        let h_raw = le_u16(payload, 6)? as u32;
        if w == 0 || h_raw == 0 {
            return None;
        }
        return Some((w, (h_raw / 2).max(1)));
    }
    if dib_size >= 40 && payload.len() >= 12 {
        let w = le_u32(payload, 4)? as i32;
        let h_raw = le_u32(payload, 8)? as i32;
        if w <= 0 || h_raw == 0 {
            return None;
        }
        return Some((w as u32, (h_raw.unsigned_abs() / 2).max(1)));
    }
    None
}

fn ico_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(..4)? != [0x00, 0x00, 0x01, 0x00] {
        return None;
    }
    let count = le_u16(bytes, 4)? as usize;
    if count == 0 {
        return None;
    }
    let mut max_w = 0u32;
    let mut max_h = 0u32;
    for i in 0..count {
        let entry = 6 + i * 16;
        let w = *bytes.get(entry)?;
        let h = *bytes.get(entry + 1)?;
        let dir_w = if w == 0 { 256 } else { w as u32 };
        let dir_h = if h == 0 { 256 } else { h as u32 };
        let data_size = le_u32(bytes, entry + 8)? as usize;
        let data_offset = le_u32(bytes, entry + 12)? as usize;
        if data_size == 0 {
            return None;
        }
        let data_end = data_offset.checked_add(data_size)?;
        let payload = bytes.get(data_offset..data_end)?;
        let (pw, ph) = ico_entry_payload_dimensions(payload)?;
        if pw == 0 || ph == 0 {
            return None;
        }
        if pw > MAX_IMAGE_DIMENSION
            || ph > MAX_IMAGE_DIMENSION
            || (pw as u64).saturating_mul(ph as u64) > MAX_IMAGE_PIXELS
        {
            return Some((pw, ph));
        }
        max_w = max_w.max(dir_w).max(pw);
        max_h = max_h.max(dir_h).max(ph);
    }
    Some((max_w, max_h))
}

/// Sniffs the real format from magic bytes and reads the pixel dimensions from the header.
/// Returns `None` when the payload is not one of the allowed raster formats or its header is
/// truncated/malformed; callers must fail closed.
pub(crate) fn sniff_image(bytes: &[u8]) -> Option<(ImageFormat, u32, u32)> {
    type DimensionParser = fn(&[u8]) -> Option<(u32, u32)>;
    let candidates: [(ImageFormat, DimensionParser); 7] = [
        (ImageFormat::Png, png_dimensions),
        (ImageFormat::Jpeg, jpeg_dimensions),
        (ImageFormat::Gif, gif_dimensions),
        (ImageFormat::WebP, webp_dimensions),
        (ImageFormat::Avif, avif_dimensions),
        (ImageFormat::Bmp, bmp_dimensions),
        (ImageFormat::Ico, ico_dimensions),
    ];
    for (format, parse) in candidates {
        if let Some((width, height)) = parse(bytes) {
            return Some((format, width, height));
        }
    }
    None
}

/// Validates a fetched payload against its declared MIME type: the magic bytes must agree with
/// the declaration (a server must not smuggle HTML/SVG/other content past the raster allowlist
/// by lying in `Content-Type`), and the header dimensions must fit the decode caps. Note this
/// bounds the canvas size, not animated frame count.
pub(crate) fn validate_image_payload(
    declared_mime: &str,
    bytes: &[u8],
) -> Result<ImageFormat, GuardError> {
    let (format, width, height) = sniff_image(bytes).ok_or(GuardError::UnknownFormat)?;
    if format.mime() != declared_mime {
        return Err(GuardError::FormatMismatch);
    }
    if width == 0 || height == 0 {
        return Err(GuardError::InvalidDimensions);
    }
    if width > MAX_IMAGE_DIMENSION
        || height > MAX_IMAGE_DIMENSION
        || (width as u64).saturating_mul(height as u64) > MAX_IMAGE_PIXELS
    {
        return Err(GuardError::DimensionsTooLarge);
    }
    Ok(format)
}

/// Whether an upstream `Cache-Control` header permits keeping the bytes in the in-memory
/// session cache. `no-store`, `no-cache`, and `private` are honored; anything unparsable is
/// treated as cacheable only when none of those tokens appear.
pub(crate) fn cache_control_allows_cache(header: Option<&str>) -> bool {
    let Some(header) = header else {
        return true;
    };
    !header.split(',').any(|directive| {
        let name = directive
            .trim()
            .split('=')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        matches!(name.as_str(), "no-store" | "no-cache" | "private")
    })
}

// ---------------------------------------------------------------------------
// Concurrency gate
// ---------------------------------------------------------------------------

struct GateState {
    active: usize,
    waiting: usize,
}

/// Counting semaphore bounding simultaneous upstream fetches, with a bounded wait queue so a
/// document with hundreds of remote images cannot park unbounded blocking threads.
pub(crate) struct FetchGate {
    state: Mutex<GateState>,
    released: Condvar,
    max_active: usize,
    max_waiting: usize,
}

pub(crate) enum GateOutcome<'a> {
    Acquired(GatePermit<'a>),
    /// The wait queue is full; reject immediately instead of queueing.
    Busy,
    /// No slot freed up before the caller's deadline.
    TimedOut,
}

pub(crate) struct GatePermit<'a> {
    gate: &'a FetchGate,
}

impl Drop for GatePermit<'_> {
    fn drop(&mut self) {
        let mut state = self
            .gate
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        state.active = state.active.saturating_sub(1);
        drop(state);
        self.gate.released.notify_one();
    }
}

impl FetchGate {
    pub(crate) fn new(max_active: usize, max_waiting: usize) -> Self {
        Self {
            state: Mutex::new(GateState {
                active: 0,
                waiting: 0,
            }),
            released: Condvar::new(),
            max_active: max_active.max(1),
            max_waiting,
        }
    }

    pub(crate) fn acquire(&self, deadline: Instant) -> GateOutcome<'_> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if state.active < self.max_active {
            state.active += 1;
            return GateOutcome::Acquired(GatePermit { gate: self });
        }
        if state.waiting >= self.max_waiting {
            return GateOutcome::Busy;
        }
        state.waiting += 1;
        let outcome = loop {
            let now = Instant::now();
            if now >= deadline {
                break GateOutcome::TimedOut;
            }
            let (guard, _) = self
                .released
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = guard;
            if state.active < self.max_active {
                state.active += 1;
                break GateOutcome::Acquired(GatePermit { gate: self });
            }
        };
        state.waiting -= 1;
        outcome
    }
}

// ---------------------------------------------------------------------------
// In-flight de-duplication
// ---------------------------------------------------------------------------

pub(crate) struct InFlightSlot<V> {
    result: Mutex<Option<V>>,
    done: Condvar,
}

/// Collapses concurrent requests for the same key into one upstream fetch. The first caller
/// becomes the leader and must call [`InFlightMap::finish`]; followers wait for its result.
pub(crate) struct InFlightMap<K, V> {
    slots: Mutex<HashMap<K, Arc<InFlightSlot<V>>>>,
}

pub(crate) enum InFlightRole<V> {
    Leader,
    Follower(Arc<InFlightSlot<V>>),
}

impl<K: Eq + Hash + Clone, V: Clone> InFlightMap<K, V> {
    pub(crate) fn new() -> Self {
        Self {
            slots: Mutex::new(HashMap::new()),
        }
    }

    pub(crate) fn begin(&self, key: &K) -> InFlightRole<V> {
        let mut slots = self
            .slots
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(slot) = slots.get(key) {
            return InFlightRole::Follower(Arc::clone(slot));
        }
        slots.insert(
            key.clone(),
            Arc::new(InFlightSlot {
                result: Mutex::new(None),
                done: Condvar::new(),
            }),
        );
        InFlightRole::Leader
    }

    /// Publishes the leader's result to followers and frees the key for future requests.
    pub(crate) fn finish(&self, key: &K, value: V) {
        let slot = {
            let mut slots = self
                .slots
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            slots.remove(key)
        };
        if let Some(slot) = slot {
            let mut result = slot
                .result
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *result = Some(value);
            drop(result);
            slot.done.notify_all();
        }
    }
}

/// Waits for the leader's result until `deadline`; `None` on timeout (the leader may still
/// finish later, but this caller gives up).
pub(crate) fn wait_in_flight<V: Clone>(
    slot: &Arc<InFlightSlot<V>>,
    deadline: Instant,
) -> Option<V> {
    let mut result = slot
        .result
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    loop {
        if let Some(value) = &*result {
            return Some(value.clone());
        }
        let now = Instant::now();
        if now >= deadline {
            return None;
        }
        let (guard, _) = slot
            .done
            .wait_timeout(result, deadline - now)
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        result = guard;
    }
}

impl<K, V> Default for InFlightMap<K, V> {
    fn default() -> Self {
        Self {
            slots: Mutex::new(HashMap::new()),
        }
    }
}

// ---------------------------------------------------------------------------
// Session cache
// ---------------------------------------------------------------------------

struct CacheEntry<V> {
    value: V,
    bytes: usize,
    stored_at: Instant,
}

/// Short-lived, memory-only cache for fetched images, keyed by `(doc_id, url)` so consent
/// revocation can evict exactly one document's entries. Bounded by total bytes and TTL; the
/// WebView still receives `Cache-Control: no-store`, so bytes live only in this process and
/// only until expiry, eviction, document close, or app exit. Upstream `no-store`/`private`
/// responses are never inserted (see [`cache_control_allows_cache`]).
pub(crate) struct ImageCache<V> {
    entries: HashMap<(u64, String), CacheEntry<V>>,
    /// Least-recently-used first.
    order: VecDeque<(u64, String)>,
    total_bytes: usize,
    max_total_bytes: usize,
    max_entry_bytes: usize,
    ttl: Duration,
}

impl<V: Clone> ImageCache<V> {
    pub(crate) fn new(max_total_bytes: usize, max_entry_bytes: usize, ttl: Duration) -> Self {
        Self {
            entries: HashMap::new(),
            order: VecDeque::new(),
            total_bytes: 0,
            max_total_bytes,
            max_entry_bytes,
            ttl,
        }
    }

    fn remove_key(&mut self, key: &(u64, String)) {
        if let Some(entry) = self.entries.remove(key) {
            self.total_bytes = self.total_bytes.saturating_sub(entry.bytes);
        }
        self.order.retain(|k| k != key);
    }

    fn touch(&mut self, key: &(u64, String)) {
        self.order.retain(|k| k != key);
        self.order.push_back(key.clone());
    }

    pub(crate) fn get(&mut self, doc_id: u64, url: &str, now: Instant) -> Option<V> {
        let key = (doc_id, url.to_string());
        let expired = now.duration_since(self.entries.get(&key)?.stored_at) > self.ttl;
        if expired {
            self.remove_key(&key);
            return None;
        }
        let value = self.entries.get(&key)?.value.clone();
        self.touch(&key);
        Some(value)
    }

    pub(crate) fn insert(&mut self, doc_id: u64, url: &str, value: V, bytes: usize, now: Instant) {
        if bytes > self.max_entry_bytes || bytes > self.max_total_bytes {
            return;
        }
        let key = (doc_id, url.to_string());
        self.remove_key(&key);
        // Evict expired entries first, then least-recently-used, until the entry fits.
        let expired: Vec<(u64, String)> = self
            .entries
            .iter()
            .filter(|(_, entry)| now.duration_since(entry.stored_at) > self.ttl)
            .map(|(k, _)| k.clone())
            .collect();
        for key in expired {
            self.remove_key(&key);
        }
        while self.total_bytes + bytes > self.max_total_bytes {
            let Some(oldest) = self.order.front().cloned() else {
                break;
            };
            self.remove_key(&oldest);
        }
        self.total_bytes += bytes;
        self.entries.insert(
            key.clone(),
            CacheEntry {
                value,
                bytes,
                stored_at: now,
            },
        );
        self.order.push_back(key);
    }

    pub(crate) fn evict_doc(&mut self, doc_id: u64) {
        let keys: Vec<(u64, String)> = self
            .entries
            .keys()
            .filter(|(id, _)| *id == doc_id)
            .cloned()
            .collect();
        for key in keys {
            self.remove_key(&key);
        }
    }

    pub(crate) fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.total_bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    fn v4(s: &str) -> IpAddr {
        IpAddr::V4(s.parse::<Ipv4Addr>().unwrap())
    }

    fn v6(s: &str) -> IpAddr {
        IpAddr::V6(s.parse::<Ipv6Addr>().unwrap())
    }

    #[test]
    fn blocks_non_public_ipv4_ranges() {
        for ip in [
            "0.0.0.0",
            "0.1.2.3",
            "10.0.0.1",
            "10.255.255.255",
            "100.64.0.1",
            "100.127.255.255",
            "127.0.0.1",
            "127.53.0.1",
            "169.254.169.254",
            "169.254.0.1",
            "172.16.0.1",
            "172.31.255.255",
            "192.0.0.1",
            "192.0.0.170",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.19.255.255",
            "198.51.100.1",
            "203.0.113.1",
            "224.0.0.1",
            "239.255.255.255",
            "240.0.0.1",
            "255.255.255.255",
        ] {
            assert!(is_blocked_ip(v4(ip)), "must block {ip}");
        }
        for ip in [
            "1.1.1.1",
            "8.8.8.8",
            "93.184.216.34",
            "100.63.255.255",
            "100.128.0.1",
            "172.15.0.1",
            "172.32.0.1",
            "192.0.1.1",
            "192.31.196.1",
            "192.52.193.1",
            "192.167.0.1",
            "192.169.0.1",
            "198.17.0.1",
            "198.20.0.1",
            "223.255.255.255",
        ] {
            assert!(!is_blocked_ip(v4(ip)), "must allow {ip}");
        }
    }

    #[test]
    fn blocks_non_public_ipv6_ranges() {
        for ip in [
            "::",
            "::1",
            "::ffff:127.0.0.1",
            "::ffff:192.168.1.1",
            "::ffff:169.254.169.254",
            "::127.0.0.1",
            "64:ff9b::a9fe:a9fe",
            "64:ff9b:1::1",
            "100::1",
            "2001::1",
            "2001:2::1",
            "2001:db8::1",
            "2001:10::1",
            "2001:1f::1",
            "2001:20::1",
            "2001:2f::1",
            "2002:7f00:1::1",
            "2002:c0a8:101::1",
            "3fff::1",
            "3fff:0fff::1",
            "5f00::1",
            "fc00::1",
            "fd12:3456::1",
            "fe80::1",
            "febf::1",
            "fec0::1",
            "ff02::1",
        ] {
            assert!(is_blocked_ip(v6(ip)), "must block {ip}");
        }
        for ip in [
            "2606:4700:4700::1111",
            "2001:4860:4860::8888",
            "2001:1::1",
            "2001:3::1",
            "2001:30::1",
            "2002:5db8:d822::1",
            "3fff:1000::1",
            "::ffff:8.8.8.8",
        ] {
            assert!(!is_blocked_ip(v6(ip)), "must allow {ip}");
        }
    }

    #[test]
    fn dns_answer_validation_is_fail_closed() {
        assert_eq!(
            validate_resolved_ips(&[]),
            Err(GuardError::ResolutionFailed)
        );
        assert!(validate_resolved_ips(&[v4("93.184.216.34")]).is_ok());
        assert!(validate_resolved_ips(&[v4("93.184.216.34"), v6("2606:4700::1111")]).is_ok());
        // One private address poisons the whole answer (rebinding set).
        assert_eq!(
            validate_resolved_ips(&[v4("93.184.216.34"), v4("192.168.1.1")]),
            Err(GuardError::BlockedAddress)
        );
        assert_eq!(
            validate_resolved_ips(&[v6("::1")]),
            Err(GuardError::BlockedAddress)
        );
        // IP literals are judged without touching the resolver.
        assert_eq!(
            resolve_host_public("169.254.169.254"),
            Err(GuardError::BlockedAddress)
        );
        assert_eq!(
            resolve_host_public("::ffff:10.0.0.1"),
            Err(GuardError::BlockedAddress)
        );
        assert_eq!(resolve_host_public("8.8.8.8"), Ok(vec![v4("8.8.8.8")]));
    }

    fn png_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        bytes.extend_from_slice(&13u32.to_be_bytes());
        bytes.extend_from_slice(b"IHDR");
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&[8, 6, 0, 0, 0]);
        bytes
    }

    fn jpeg_bytes(width: u16, height: u16) -> Vec<u8> {
        let mut bytes = vec![0xff, 0xd8];
        // APP0 segment to exercise segment skipping.
        bytes.extend_from_slice(&[0xff, 0xe0, 0x00, 0x10]);
        bytes.extend_from_slice(b"JFIF\0");
        bytes.extend_from_slice(&[0u8; 9]);
        // SOF0.
        bytes.extend_from_slice(&[0xff, 0xc0, 0x00, 0x11, 0x08]);
        bytes.extend_from_slice(&height.to_be_bytes());
        bytes.extend_from_slice(&width.to_be_bytes());
        bytes.extend_from_slice(&[0u8; 10]);
        bytes
    }

    fn gif_bytes(width: u16, height: u16) -> Vec<u8> {
        let mut bytes = b"GIF89a".to_vec();
        bytes.extend_from_slice(&width.to_le_bytes());
        bytes.extend_from_slice(&height.to_le_bytes());
        bytes.extend_from_slice(&[0, 0, 0]);
        bytes
    }

    fn webp_vp8x_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = b"RIFF".to_vec();
        bytes.extend_from_slice(&22u32.to_le_bytes());
        bytes.extend_from_slice(b"WEBPVP8X");
        bytes.extend_from_slice(&10u32.to_le_bytes());
        bytes.extend_from_slice(&[0, 0, 0, 0]);
        bytes.extend_from_slice(&(width - 1).to_le_bytes()[..3]);
        bytes.extend_from_slice(&(height - 1).to_le_bytes()[..3]);
        bytes
    }

    fn webp_vp8l_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = b"RIFF".to_vec();
        bytes.extend_from_slice(&17u32.to_le_bytes());
        bytes.extend_from_slice(b"WEBPVP8L");
        bytes.extend_from_slice(&5u32.to_le_bytes());
        bytes.push(0x2f);
        let bits = (width - 1) | ((height - 1) << 14);
        bytes.extend_from_slice(&bits.to_le_bytes());
        bytes
    }

    fn webp_vp8_bytes(width: u16, height: u16) -> Vec<u8> {
        let mut bytes = b"RIFF".to_vec();
        bytes.extend_from_slice(&22u32.to_le_bytes());
        bytes.extend_from_slice(b"WEBPVP8 ");
        bytes.extend_from_slice(&10u32.to_le_bytes());
        bytes.extend_from_slice(&[0, 0, 0]); // frame tag
        bytes.extend_from_slice(&[0x9d, 0x01, 0x2a]);
        bytes.extend_from_slice(&width.to_le_bytes());
        bytes.extend_from_slice(&height.to_le_bytes());
        bytes
    }

    fn bmff_box(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut bytes = ((payload.len() + 8) as u32).to_be_bytes().to_vec();
        bytes.extend_from_slice(kind);
        bytes.extend_from_slice(payload);
        bytes
    }

    fn avif_bytes(width: u32, height: u32) -> Vec<u8> {
        let mut ftyp_payload = b"avif".to_vec();
        ftyp_payload.extend_from_slice(&0u32.to_be_bytes());
        ftyp_payload.extend_from_slice(b"avifmif1");
        let mut ispe_payload = vec![0u8; 4];
        ispe_payload.extend_from_slice(&width.to_be_bytes());
        ispe_payload.extend_from_slice(&height.to_be_bytes());
        let ipco = bmff_box(b"ipco", &bmff_box(b"ispe", &ispe_payload));
        let iprp = bmff_box(b"iprp", &ipco);
        let mut meta_payload = vec![0u8; 4];
        meta_payload.extend_from_slice(&iprp);
        let mut bytes = bmff_box(b"ftyp", &ftyp_payload);
        bytes.extend_from_slice(&bmff_box(b"meta", &meta_payload));
        bytes
    }

    fn bmp_bytes(width: i32, height: i32) -> Vec<u8> {
        let mut bytes = vec![0u8; 54];
        bytes[0] = b'B';
        bytes[1] = b'M';
        bytes[14..18].copy_from_slice(&40u32.to_le_bytes());
        bytes[18..22].copy_from_slice(&width.to_le_bytes());
        bytes[22..26].copy_from_slice(&height.to_le_bytes());
        bytes
    }

    fn ico_bytes() -> Vec<u8> {
        let dib16 = {
            let mut d = vec![0u8; 40];
            d[0..4].copy_from_slice(&40u32.to_le_bytes());
            d[4..8].copy_from_slice(&16i32.to_le_bytes());
            d[8..12].copy_from_slice(&32i32.to_le_bytes());
            d
        };
        let png256 = png_bytes(256, 256);
        let offset1 = 6 + 32;
        let offset2 = offset1 + dib16.len();
        let mut bytes = vec![0x00, 0x00, 0x01, 0x00, 0x02, 0x00];
        bytes.extend_from_slice(&[16, 16, 0, 0, 1, 0, 32, 0]);
        bytes.extend_from_slice(&(dib16.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&(offset1 as u32).to_le_bytes());
        bytes.extend_from_slice(&[0, 0, 0, 0, 1, 0, 32, 0]);
        bytes.extend_from_slice(&(png256.len() as u32).to_le_bytes());
        bytes.extend_from_slice(&(offset2 as u32).to_le_bytes());
        bytes.extend_from_slice(&dib16);
        bytes.extend_from_slice(&png256);
        bytes
    }

    #[test]
    fn sniffs_magic_bytes_and_dimensions_for_every_allowed_format() {
        assert_eq!(
            sniff_image(&png_bytes(800, 600)),
            Some((ImageFormat::Png, 800, 600))
        );
        assert_eq!(
            sniff_image(&jpeg_bytes(1024, 768)),
            Some((ImageFormat::Jpeg, 1024, 768))
        );
        assert_eq!(
            sniff_image(&gif_bytes(320, 200)),
            Some((ImageFormat::Gif, 320, 200))
        );
        assert_eq!(
            sniff_image(&webp_vp8x_bytes(1920, 1080)),
            Some((ImageFormat::WebP, 1920, 1080))
        );
        assert_eq!(
            sniff_image(&webp_vp8l_bytes(111, 222)),
            Some((ImageFormat::WebP, 111, 222))
        );
        assert_eq!(
            sniff_image(&webp_vp8_bytes(640, 480)),
            Some((ImageFormat::WebP, 640, 480))
        );
        assert_eq!(
            sniff_image(&avif_bytes(4032, 3024)),
            Some((ImageFormat::Avif, 4032, 3024))
        );
        assert_eq!(
            sniff_image(&bmp_bytes(100, -50)),
            Some((ImageFormat::Bmp, 100, 50))
        );
        assert_eq!(
            sniff_image(&ico_bytes()),
            Some((ImageFormat::Ico, 256, 256))
        );
        // Non-images and truncated headers fail closed.
        assert_eq!(
            sniff_image(b"<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
            None
        );
        assert_eq!(sniff_image(b"<!doctype html><html></html>"), None);
        assert_eq!(sniff_image(&png_bytes(10, 10)[..12]), None);
        assert_eq!(sniff_image(&[]), None);
    }

    #[test]
    fn payload_validation_rejects_mime_mismatch_and_pixel_bombs() {
        assert_eq!(
            validate_image_payload("image/png", &png_bytes(10, 10)),
            Ok(ImageFormat::Png)
        );
        // HTML/SVG smuggled under an image Content-Type.
        assert_eq!(
            validate_image_payload("image/png", b"<html><script>1</script></html>"),
            Err(GuardError::UnknownFormat)
        );
        // Real image, wrong declared type.
        assert_eq!(
            validate_image_payload("image/png", &jpeg_bytes(10, 10)),
            Err(GuardError::FormatMismatch)
        );
        assert_eq!(
            validate_image_payload("image/jpeg", &png_bytes(10, 10)),
            Err(GuardError::FormatMismatch)
        );
        // Zero and oversized dimensions.
        assert_eq!(
            validate_image_payload("image/png", &png_bytes(0, 10)),
            Err(GuardError::InvalidDimensions)
        );
        assert_eq!(
            validate_image_payload("image/png", &png_bytes(MAX_IMAGE_DIMENSION + 1, 10)),
            Err(GuardError::DimensionsTooLarge)
        );
        assert_eq!(
            validate_image_payload("image/png", &png_bytes(16_384, 16_384)),
            Err(GuardError::DimensionsTooLarge)
        );
        assert!(validate_image_payload("image/png", &png_bytes(8_000, 8_000)).is_ok());
    }

    #[test]
    fn cache_control_no_store_private_and_no_cache_are_honored() {
        assert!(cache_control_allows_cache(None));
        assert!(cache_control_allows_cache(Some("public, max-age=31536000")));
        assert!(!cache_control_allows_cache(Some("no-store")));
        assert!(!cache_control_allows_cache(Some("private, max-age=0")));
        assert!(!cache_control_allows_cache(Some("No-Cache")));
        assert!(!cache_control_allows_cache(Some(
            "max-age=60, no-store=\"Set-Cookie\""
        )));
    }

    #[test]
    fn fetch_gate_bounds_concurrency_queue_and_wait() {
        let gate = FetchGate::new(1, 1);
        let deadline = Instant::now() + Duration::from_millis(200);
        let permit = match gate.acquire(deadline) {
            GateOutcome::Acquired(permit) => permit,
            _ => panic!("first acquire must succeed"),
        };
        // One waiter may queue; it times out while the permit is held.
        assert!(matches!(
            gate.acquire(Instant::now() + Duration::from_millis(30)),
            GateOutcome::TimedOut
        ));
        drop(permit);
        assert!(matches!(gate.acquire(deadline), GateOutcome::Acquired(_)));
    }

    #[test]
    fn fetch_gate_rejects_when_wait_queue_is_full() {
        let gate = Arc::new(FetchGate::new(1, 1));
        let _permit = match gate.acquire(Instant::now() + Duration::from_secs(1)) {
            GateOutcome::Acquired(permit) => permit,
            _ => panic!("first acquire must succeed"),
        };
        let waiter_gate = Arc::clone(&gate);
        let waiter = std::thread::spawn(move || {
            matches!(
                waiter_gate.acquire(Instant::now() + Duration::from_millis(300)),
                GateOutcome::TimedOut
            )
        });
        std::thread::sleep(Duration::from_millis(50));
        assert!(matches!(
            gate.acquire(Instant::now() + Duration::from_secs(1)),
            GateOutcome::Busy
        ));
        assert!(waiter.join().unwrap());
    }

    #[test]
    fn in_flight_dedup_shares_the_leader_result() {
        let map: InFlightMap<(u64, String), u32> = InFlightMap::new();
        let key = (7u64, "https://cdn.example/a.png".to_string());
        assert!(matches!(map.begin(&key), InFlightRole::Leader));
        let follower = match map.begin(&key) {
            InFlightRole::Follower(slot) => slot,
            InFlightRole::Leader => panic!("second begin must follow"),
        };
        map.finish(&key, 42);
        assert_eq!(
            wait_in_flight(&follower, Instant::now() + Duration::from_secs(1)),
            Some(42)
        );
        // The key is free again after finishing.
        assert!(matches!(map.begin(&key), InFlightRole::Leader));
        map.finish(&key, 1);
    }

    #[test]
    fn cache_enforces_byte_cap_ttl_and_per_doc_eviction() {
        let t0 = Instant::now();
        let mut cache: ImageCache<u32> = ImageCache::new(100, 60, Duration::from_secs(60));
        cache.insert(1, "a", 1, 60, t0);
        cache.insert(1, "b", 2, 60, t0);
        // Inserting "b" evicted "a" (least recently used) to respect the byte cap.
        assert_eq!(cache.get(1, "a", t0), None);
        assert_eq!(cache.get(1, "b", t0), Some(2));
        // Oversized entries are never cached.
        cache.insert(1, "huge", 3, 61, t0);
        assert_eq!(cache.get(1, "huge", t0), None);
        // Entries expire after the TTL.
        assert_eq!(cache.get(1, "b", t0 + Duration::from_secs(61)), None);
        // Per-document eviction leaves other documents alone.
        cache.insert(1, "x", 4, 10, t0);
        cache.insert(2, "x", 5, 10, t0);
        cache.evict_doc(1);
        assert_eq!(cache.get(1, "x", t0), None);
        assert_eq!(cache.get(2, "x", t0), Some(5));
        cache.clear();
        assert_eq!(cache.get(2, "x", t0), None);
    }

    #[test]
    fn avif_decoy_ispe_and_ico_embedded_png_bombs_are_rejected() {
        let mut ftyp_payload = b"avif".to_vec();
        ftyp_payload.extend_from_slice(&0u32.to_be_bytes());
        ftyp_payload.extend_from_slice(b"avifmif1");
        let mut small_ispe = vec![0u8; 4];
        small_ispe.extend_from_slice(&1u32.to_be_bytes());
        small_ispe.extend_from_slice(&1u32.to_be_bytes());
        let mut bomb_ispe = vec![0u8; 4];
        bomb_ispe.extend_from_slice(&20_000u32.to_be_bytes());
        bomb_ispe.extend_from_slice(&20_000u32.to_be_bytes());
        let mut ipco_inner = bmff_box(b"ispe", &small_ispe);
        ipco_inner.extend_from_slice(&bmff_box(b"ispe", &bomb_ispe));
        let iprp = bmff_box(b"iprp", &bmff_box(b"ipco", &ipco_inner));
        let mut meta_payload = vec![0u8; 4];
        meta_payload.extend_from_slice(&iprp);
        let mut decoy_avif = bmff_box(b"ftyp", &ftyp_payload);
        decoy_avif.extend_from_slice(&bmff_box(b"meta", &meta_payload));
        assert_eq!(
            validate_image_payload("image/avif", &decoy_avif),
            Err(GuardError::DimensionsTooLarge)
        );

        let bomb_png = png_bytes(16_384, 16_384);
        let mut bomb_ico = vec![0x00, 0x00, 0x01, 0x00, 0x01, 0x00];
        bomb_ico.extend_from_slice(&[16, 16, 0, 0, 1, 0, 32, 0]);
        bomb_ico.extend_from_slice(&(bomb_png.len() as u32).to_le_bytes());
        bomb_ico.extend_from_slice(&(22u32).to_le_bytes());
        bomb_ico.extend_from_slice(&bomb_png);
        assert_eq!(
            validate_image_payload("image/x-icon", &bomb_ico),
            Err(GuardError::DimensionsTooLarge)
        );
    }
}
