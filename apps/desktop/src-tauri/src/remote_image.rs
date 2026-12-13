//! Strict opt-in HTTPS remote image proxy backed by OS WinHTTP on Windows.
//!
//! Remote Markdown images are blocked by CSP by default and only fetched when the user explicitly
//! grants `(doc_id, host)` consent in the current session.

use omniview_core::AppError;
use std::collections::{HashMap, HashSet};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Mutex;
use tauri::Url;

pub(crate) const MAX_REMOTE_IMAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_REDIRECT_HOPS: usize = 3;

#[derive(Debug, Default)]
pub(crate) struct RemoteImageAllowlist {
    hosts_by_doc: Mutex<HashMap<u64, HashSet<String>>>,
}

impl RemoteImageAllowlist {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn allow(&self, doc_id: u64, raw_host: &str) -> Result<String, AppError> {
        let host = normalize_and_validate_host(raw_host)?;
        let mut guard = self
            .hosts_by_doc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.entry(doc_id).or_default().insert(host.clone());
        Ok(host)
    }

    pub(crate) fn is_allowed(&self, doc_id: u64, raw_host: &str) -> bool {
        let Ok(host) = normalize_and_validate_host(raw_host) else {
            return false;
        };
        let guard = self
            .hosts_by_doc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard
            .get(&doc_id)
            .is_some_and(|hosts| hosts.contains(&host))
    }

    pub(crate) fn revoke_doc(&self, doc_id: u64) {
        let mut guard = self
            .hosts_by_doc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(&doc_id);
    }

    pub(crate) fn clear(&self) {
        let mut guard = self
            .hosts_by_doc
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.clear();
    }
}

pub(crate) fn normalize_and_validate_host(raw_host: &str) -> Result<String, AppError> {
    let trimmed = raw_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if trimmed.is_empty() || trimmed.contains(['/', '\\', '@', '?', '#', ' ']) {
        return Err(AppError::permission_denied("remote_image_invalid_host"));
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(AppError::permission_denied("remote_image_private_host"));
        }
        return Ok(trimmed);
    }
    if trimmed == "localhost"
        || trimmed.ends_with(".localhost")
        || trimmed.ends_with(".local")
        || trimmed.ends_with(".internal")
    {
        return Err(AppError::permission_denied("remote_image_private_host"));
    }
    let parsed = Url::parse(&format!("https://{trimmed}/"))
        .map_err(|_| AppError::permission_denied("remote_image_invalid_host"))?;
    let host_str = parsed
        .host_str()
        .ok_or_else(|| AppError::permission_denied("remote_image_invalid_host"))?;
    let canonical = host_str
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if canonical.is_empty()
        || canonical == "localhost"
        || canonical.ends_with(".localhost")
        || canonical.ends_with(".local")
        || canonical.ends_with(".internal")
    {
        return Err(AppError::permission_denied("remote_image_private_host"));
    }
    if let Ok(ip) = canonical.parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(AppError::permission_denied("remote_image_private_host"));
        }
        return Ok(canonical);
    }
    Ok(canonical)
}

fn is_blocked_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (o[0] == 100 && (64..=127).contains(&o[1]))
        || o[0] == 0
}

fn is_blocked_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return is_blocked_ipv4(mapped);
    }
    let seg0 = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || (seg0 & 0xfe00) == 0xfc00
        || (seg0 & 0xffc0) == 0xfe80
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_blocked_ipv4(v4),
        IpAddr::V6(v6) => is_blocked_ipv6(v6),
    }
}

pub(crate) fn validate_allowed_https_url(
    raw_url: &str,
    allowlist: &RemoteImageAllowlist,
    doc_id: u64,
) -> Result<(Url, String), AppError> {
    let parsed =
        Url::parse(raw_url.trim()).map_err(|_| AppError::invalid_uri("remote_image_url"))?;
    if parsed.scheme() != "https" {
        return Err(AppError::unsupported_scheme(parsed.scheme()));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(AppError::permission_denied("remote_image_userinfo_blocked"));
    }
    let host_raw = parsed
        .host_str()
        .ok_or_else(|| AppError::invalid_uri("remote_image_missing_host"))?;
    let host = normalize_and_validate_host(host_raw)?;
    if !allowlist.is_allowed(doc_id, &host) {
        return Err(AppError::permission_denied(&format!(
            "remote_image_host_not_allowed:{host}"
        )));
    }
    Ok((parsed, host))
}

pub(crate) fn validate_raster_mime(content_type: &str) -> Result<&'static str, AppError> {
    let mime = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    match mime.as_str() {
        "image/png" => Ok("image/png"),
        "image/jpeg" | "image/jpg" => Ok("image/jpeg"),
        "image/webp" => Ok("image/webp"),
        "image/gif" => Ok("image/gif"),
        "image/avif" => Ok("image/avif"),
        "image/bmp" => Ok("image/bmp"),
        "image/x-icon" | "image/vnd.microsoft.icon" => Ok("image/x-icon"),
        _ => Err(AppError::unsupported_format()),
    }
}

pub(crate) struct RemoteImagePayload {
    pub(crate) mime: &'static str,
    pub(crate) bytes: Vec<u8>,
}

pub(crate) fn fetch_allowed_remote_image(
    allowlist: &RemoteImageAllowlist,
    doc_id: u64,
    raw_url: &str,
) -> Result<RemoteImagePayload, AppError> {
    let (mut current_url, mut current_host) =
        validate_allowed_https_url(raw_url, allowlist, doc_id)?;

    #[cfg(target_os = "windows")]
    {
        for hop in 0..=MAX_REDIRECT_HOPS {
            match winhttp::fetch_https_single(&current_url, &current_host)? {
                winhttp::SingleResponse::Ok(payload) => return Ok(payload),
                winhttp::SingleResponse::Redirect(location) => {
                    if hop >= MAX_REDIRECT_HOPS {
                        return Err(AppError::permission_denied(
                            "remote_image_too_many_redirects",
                        ));
                    }
                    let next = current_url
                        .join(location.trim())
                        .map_err(|_| AppError::invalid_uri("remote_image_redirect"))?;
                    let (validated_url, validated_host) =
                        validate_allowed_https_url(next.as_str(), allowlist, doc_id)?;
                    current_url = validated_url;
                    current_host = validated_host;
                }
            }
        }
        Err(AppError::permission_denied(
            "remote_image_too_many_redirects",
        ))
    }

    #[cfg(not(target_os = "windows"))]
    {
        let _ = (&current_url, &current_host, MAX_REDIRECT_HOPS);
        Err(AppError::unsupported_action("remote_image", "proxy"))
    }
}

#[cfg(target_os = "windows")]
mod winhttp {
    use super::{validate_raster_mime, RemoteImagePayload, MAX_REMOTE_IMAGE_BYTES};
    use omniview_core::AppError;
    use std::ffi::c_void;
    use std::iter::once;
    use std::ptr;
    use tauri::Url;

    #[allow(clippy::upper_case_acronyms)]
    type HINTERNET = *mut c_void;

    const WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY: u32 = 4;
    const WINHTTP_FLAG_SECURE: u32 = 0x0080_0000;
    const WINHTTP_OPTION_DISABLE_FEATURE: u32 = 63;
    const WINHTTP_DISABLE_COOKIES: u32 = 0x0000_0001;
    const WINHTTP_DISABLE_REDIRECTS: u32 = 0x0000_0002;
    const WINHTTP_QUERY_CONTENT_TYPE: u32 = 1;
    const WINHTTP_QUERY_CONTENT_LENGTH: u32 = 5;
    const WINHTTP_QUERY_STATUS_CODE: u32 = 19;
    const WINHTTP_QUERY_LOCATION: u32 = 33;
    const WINHTTP_QUERY_FLAG_NUMBER: u32 = 0x2000_0000;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    const TIMEOUT_MS: i32 = 10_000;

    #[link(name = "winhttp")]
    extern "system" {
        fn WinHttpOpen(
            psz_agent_w: *const u16,
            dw_access_type: u32,
            psz_proxy_w: *const u16,
            psz_proxy_bypass_w: *const u16,
            dw_flags: u32,
        ) -> HINTERNET;
        fn WinHttpSetTimeouts(
            h_internet: HINTERNET,
            n_resolve_timeout: i32,
            n_connect_timeout: i32,
            n_send_timeout: i32,
            n_receive_timeout: i32,
        ) -> i32;
        fn WinHttpConnect(
            h_session: HINTERNET,
            pswz_server_name: *const u16,
            n_server_port: u16,
            dw_reserved: u32,
        ) -> HINTERNET;
        fn WinHttpOpenRequest(
            h_connect: HINTERNET,
            pwsz_verb: *const u16,
            pwsz_object_name: *const u16,
            pwsz_version: *const u16,
            pwsz_referrer: *const u16,
            ppwsz_accept_types: *const *const u16,
            dw_flags: u32,
        ) -> HINTERNET;
        fn WinHttpSetOption(
            h_internet: HINTERNET,
            dw_option: u32,
            lp_buffer: *mut c_void,
            dw_buffer_length: u32,
        ) -> i32;
        fn WinHttpSendRequest(
            h_request: HINTERNET,
            lpsz_headers: *const u16,
            dw_headers_length: u32,
            lp_optional: *mut c_void,
            dw_optional_length: u32,
            dw_total_length: u32,
            dw_context: usize,
        ) -> i32;
        fn WinHttpReceiveResponse(h_request: HINTERNET, lp_reserved: *mut c_void) -> i32;
        fn WinHttpQueryHeaders(
            h_request: HINTERNET,
            dw_info_level: u32,
            pwsz_name: *const u16,
            lp_buffer: *mut c_void,
            lpdw_buffer_length: *mut u32,
            lpdw_index: *mut u32,
        ) -> i32;
        fn WinHttpQueryDataAvailable(
            h_request: HINTERNET,
            lpdw_number_of_bytes_available: *mut u32,
        ) -> i32;
        fn WinHttpReadData(
            h_request: HINTERNET,
            lp_buffer: *mut c_void,
            dw_number_of_bytes_to_read: u32,
            lpdw_number_of_bytes_read: *mut u32,
        ) -> i32;
        fn WinHttpCloseHandle(h_internet: HINTERNET) -> i32;
    }

    extern "system" {
        fn GetLastError() -> u32;
    }

    struct WinHttpHandle(HINTERNET);

    impl Drop for WinHttpHandle {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = WinHttpCloseHandle(self.0);
                }
            }
        }
    }

    pub(super) enum SingleResponse {
        Ok(RemoteImagePayload),
        Redirect(String),
    }

    fn to_wide_null(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(once(0)).collect()
    }

    fn query_header_u32(request: HINTERNET, level: u32) -> Option<u32> {
        let mut value: u32 = 0;
        let mut len: u32 = std::mem::size_of::<u32>() as u32;
        let ok = unsafe {
            WinHttpQueryHeaders(
                request,
                level | WINHTTP_QUERY_FLAG_NUMBER,
                ptr::null(),
                (&mut value as *mut u32).cast::<c_void>(),
                &mut len,
                ptr::null_mut(),
            )
        };
        if ok != 0 {
            Some(value)
        } else {
            None
        }
    }

    fn query_header_string(request: HINTERNET, level: u32) -> Option<String> {
        let mut len: u32 = 0;
        let _ = unsafe {
            WinHttpQueryHeaders(
                request,
                level,
                ptr::null(),
                ptr::null_mut(),
                &mut len,
                ptr::null_mut(),
            )
        };
        if len == 0 || unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER {
            return None;
        }
        let u16_len = (len as usize).div_ceil(2);
        let mut buf = vec![0u16; u16_len];
        let mut actual_bytes = (buf.len() * 2) as u32;
        let ok = unsafe {
            WinHttpQueryHeaders(
                request,
                level,
                ptr::null(),
                buf.as_mut_ptr().cast::<c_void>(),
                &mut actual_bytes,
                ptr::null_mut(),
            )
        };
        if ok == 0 {
            return None;
        }
        let units = (actual_bytes as usize) / 2;
        let slice = &buf[..units.min(buf.len())];
        let trimmed_len = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
        Some(String::from_utf16_lossy(&slice[..trimmed_len]))
    }

    pub(super) fn fetch_https_single(url: &Url, host: &str) -> Result<SingleResponse, AppError> {
        let agent = to_wide_null("OmniView/0.2");
        let session = WinHttpHandle(unsafe {
            WinHttpOpen(
                agent.as_ptr(),
                WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY,
                ptr::null(),
                ptr::null(),
                0,
            )
        });
        if session.0.is_null() {
            return Err(AppError::internal("winhttp session init failed"));
        }
        unsafe {
            let _ = WinHttpSetTimeouts(session.0, TIMEOUT_MS, TIMEOUT_MS, TIMEOUT_MS, TIMEOUT_MS);
        }

        let host_w = to_wide_null(host);
        let port = url.port_or_known_default().unwrap_or(443);
        let connect = WinHttpHandle(unsafe { WinHttpConnect(session.0, host_w.as_ptr(), port, 0) });
        if connect.0.is_null() {
            return Err(AppError::internal("winhttp connect failed"));
        }

        let mut object_path = if url.path().is_empty() {
            "/".to_string()
        } else {
            url.path().to_string()
        };
        if let Some(q) = url.query() {
            object_path.push('?');
            object_path.push_str(q);
        }
        let verb_w = to_wide_null("GET");
        let object_w = to_wide_null(&object_path);
        let request = WinHttpHandle(unsafe {
            WinHttpOpenRequest(
                connect.0,
                verb_w.as_ptr(),
                object_w.as_ptr(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                WINHTTP_FLAG_SECURE,
            )
        });
        if request.0.is_null() {
            return Err(AppError::internal("winhttp request open failed"));
        }

        let mut disable_flags = WINHTTP_DISABLE_COOKIES | WINHTTP_DISABLE_REDIRECTS;
        let opt_ok = unsafe {
            WinHttpSetOption(
                request.0,
                WINHTTP_OPTION_DISABLE_FEATURE,
                (&mut disable_flags as *mut u32).cast::<c_void>(),
                std::mem::size_of::<u32>() as u32,
            )
        };
        if opt_ok == 0 {
            return Err(AppError::internal("winhttp disable option failed"));
        }

        let accept_header =
            to_wide_null("Accept: image/avif,image/webp,image/png,image/jpeg,image/gif,image/bmp,image/x-icon\r\n");
        let sent = unsafe {
            WinHttpSendRequest(
                request.0,
                accept_header.as_ptr(),
                u32::MAX,
                ptr::null_mut(),
                0,
                0,
                0,
            )
        };
        if sent == 0 {
            return Err(AppError::internal("winhttp send failed"));
        }
        if unsafe { WinHttpReceiveResponse(request.0, ptr::null_mut()) } == 0 {
            return Err(AppError::internal("winhttp response failed"));
        }

        let status = query_header_u32(request.0, WINHTTP_QUERY_STATUS_CODE).unwrap_or(0);
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let location = query_header_string(request.0, WINHTTP_QUERY_LOCATION)
                .ok_or_else(|| AppError::invalid_uri("remote_image_missing_redirect_location"))?;
            return Ok(SingleResponse::Redirect(location));
        }
        if status != 200 {
            return Err(AppError::internal(format!("remote_image_http_{status}")));
        }

        if let Some(len) = query_header_u32(request.0, WINHTTP_QUERY_CONTENT_LENGTH) {
            if (len as usize) > MAX_REMOTE_IMAGE_BYTES {
                return Err(AppError::permission_denied("remote_image_too_large"));
            }
        }

        let content_type =
            query_header_string(request.0, WINHTTP_QUERY_CONTENT_TYPE).unwrap_or_default();
        let mime = validate_raster_mime(&content_type)?;

        let mut bytes = Vec::new();
        loop {
            let mut available: u32 = 0;
            if unsafe { WinHttpQueryDataAvailable(request.0, &mut available) } == 0 {
                return Err(AppError::internal("winhttp query data failed"));
            }
            if available == 0 {
                break;
            }
            let chunk_len = (available as usize).min(64 * 1024);
            if bytes.len().saturating_add(chunk_len) > MAX_REMOTE_IMAGE_BYTES {
                return Err(AppError::permission_denied("remote_image_too_large"));
            }
            let mut chunk = vec![0u8; chunk_len];
            let mut read_len: u32 = 0;
            if unsafe {
                WinHttpReadData(
                    request.0,
                    chunk.as_mut_ptr().cast::<c_void>(),
                    chunk_len as u32,
                    &mut read_len,
                )
            } == 0
            {
                return Err(AppError::internal("winhttp read failed"));
            }
            if read_len == 0 {
                break;
            }
            chunk.truncate(read_len as usize);
            if bytes.len().saturating_add(chunk.len()) > MAX_REMOTE_IMAGE_BYTES {
                return Err(AppError::permission_denied("remote_image_too_large"));
            }
            bytes.extend_from_slice(&chunk);
        }

        if bytes.is_empty() {
            return Err(AppError::corrupted_document("remote_image_empty"));
        }

        Ok(SingleResponse::Ok(RemoteImagePayload { mime, bytes }))
    }
}

#[cfg(test)]
mod tests {
    use super::{
        normalize_and_validate_host, validate_allowed_https_url, validate_raster_mime,
        RemoteImageAllowlist,
    };
    use omniview_core::ErrorCode;

    #[test]
    fn allowlist_grants_and_revokes_per_doc_host() {
        let allowlist = RemoteImageAllowlist::new();
        let host = allowlist
            .allow(1, "CDN.Example.COM.")
            .expect("allow valid host");
        assert_eq!(host, "cdn.example.com");
        assert!(allowlist.is_allowed(1, "cdn.example.com"));
        assert!(!allowlist.is_allowed(2, "cdn.example.com"));
        assert!(!allowlist.is_allowed(1, "other.example.com"));

        allowlist.revoke_doc(1);
        assert!(!allowlist.is_allowed(1, "cdn.example.com"));
    }

    #[test]
    fn rejects_non_https_private_hosts_and_unapproved_hosts() {
        let allowlist = RemoteImageAllowlist::new();
        allowlist.allow(1, "images.example.com").unwrap();

        let http_err = validate_allowed_https_url("http://images.example.com/a.png", &allowlist, 1)
            .expect_err("http must fail");
        assert_eq!(http_err.code, ErrorCode::UnsupportedUriScheme);

        let unapproved =
            validate_allowed_https_url("https://untrusted.example.com/a.png", &allowlist, 1)
                .expect_err("unapproved host must fail");
        assert_eq!(unapproved.code, ErrorCode::PermissionDenied);

        for private_host in [
            "localhost",
            "api.localhost",
            "127.0.0.1",
            "10.0.0.5",
            "172.16.1.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "::1",
            "fc00::1",
            "fe80::1",
            "printer.local",
        ] {
            assert!(
                normalize_and_validate_host(private_host).is_err(),
                "private host must be blocked: {private_host}"
            );
        }
    }

    #[test]
    fn allows_only_strict_raster_image_mimes_and_rejects_svg_or_html() {
        assert_eq!(
            validate_raster_mime("image/png; charset=utf-8").unwrap(),
            "image/png"
        );
        assert_eq!(validate_raster_mime("IMAGE/JPEG").unwrap(), "image/jpeg");
        assert_eq!(validate_raster_mime("image/webp").unwrap(), "image/webp");
        assert_eq!(validate_raster_mime("image/avif").unwrap(), "image/avif");
        assert!(validate_raster_mime("image/svg+xml").is_err());
        assert!(validate_raster_mime("text/html").is_err());
        assert!(validate_raster_mime("application/octet-stream").is_err());
    }
}
