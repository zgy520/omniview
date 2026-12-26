//! Zero-dependency C ABI bridge exposing the headless [`OmniViewEngine`] to native shells
//! (Apple SwiftUI, Android Kotlin/JNI, HarmonyOS, C/C++).
//!
//! Every `extern "C"` entrypoint validates all raw pointers and wraps execution in
//! `std::panic::catch_unwind` so Rust panics can never unwind across the C ABI boundary.

use omniview_core::{
    AppError, EngineEvent, EventSink, FormFactor, PlatformHost, PlatformKind, PluginPolicy,
    ResourceUri, VfsProvider,
};
use omniview_engine::OmniViewEngine;
use std::collections::HashMap;
use std::ffi::{c_char, c_void, CStr};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::ptr;
use std::sync::{Arc, Mutex};

pub const OMNIVIEW_FFI_ABI_VERSION: u32 = 1;

/// Owned byte buffer allocated by Rust and released via [`omniview_bytes_free`].
#[repr(C)]
#[derive(Debug)]
pub struct OvBytes {
    pub ptr: *mut u8,
    pub len: usize,
    pub cap: usize,
}

impl OvBytes {
    fn empty() -> Self {
        Self {
            ptr: ptr::null_mut(),
            len: 0,
            cap: 0,
        }
    }

    fn from_vec(mut vec: Vec<u8>) -> Self {
        let ptr = vec.as_mut_ptr();
        let len = vec.len();
        let cap = vec.capacity();
        std::mem::forget(vec);
        Self { ptr, len, cap }
    }

    fn from_str(s: &str) -> Self {
        Self::from_vec(s.as_bytes().to_vec())
    }
}

/// Unified C ABI return envelope carrying JSON or zero-Base64 raw asset bytes.
#[repr(C)]
#[derive(Debug)]
pub struct OvResult {
    pub ok: bool,
    pub data: OvBytes,
    pub mime: OvBytes,
    pub error_json: OvBytes,
}

impl OvResult {
    fn ok_json_bytes(res: Result<Vec<u8>, serde_json::Error>) -> Self {
        match res {
            Ok(bytes) => Self {
                ok: true,
                data: OvBytes::from_vec(bytes),
                mime: OvBytes::from_str("application/json"),
                error_json: OvBytes::empty(),
            },
            Err(err) => Self::err(AppError::internal(format!("ffi serialize result: {err}"))),
        }
    }

    fn ok_bytes(bytes: &[u8], mime: &str) -> Self {
        Self {
            ok: true,
            data: OvBytes::from_vec(bytes.to_vec()),
            mime: OvBytes::from_str(mime),
            error_json: OvBytes::empty(),
        }
    }

    fn err(err: AppError) -> Self {
        let json = serde_json::to_vec(&err).unwrap_or_else(|_| {
            b"{\"code\":\"INTERNAL_ERROR\",\"params\":{},\"recoverable\":false}".to_vec()
        });
        Self {
            ok: false,
            data: OvBytes::empty(),
            mime: OvBytes::empty(),
            error_json: OvBytes::from_vec(json),
        }
    }
}

pub type OvEventCallback =
    extern "C" fn(user_data: *mut c_void, event_json_ptr: *const u8, event_json_len: usize);

#[repr(C)]
pub struct OvHostConfig {
    pub platform_kind: u8,
    pub form_factor: u8,
    pub plugin_policy: u8,
    pub device_id: *const c_char,
    pub app_data_dir_uri: *const c_char,
    pub cache_dir_uri: *const c_char,
    pub plugin_dir_uri: *const c_char,
    pub log_dir_uri: *const c_char,
    pub system_locale: *const c_char,
    pub event_cb: Option<OvEventCallback>,
    pub event_user_data: *mut c_void,
}

/// Opaque engine handle owned by the foreign caller and freed via [`omniview_engine_destroy`].
pub struct OmniViewEngineHandle {
    engine: OmniViewEngine,
}

struct FfiHostAdapter {
    platform_kind: PlatformKind,
    form_factor: FormFactor,
    plugin_policy: PluginPolicy,
    device_id: String,
    app_data_dir_uri: ResourceUri,
    cache_dir_uri: ResourceUri,
    plugin_dir_uri: ResourceUri,
    log_dir_uri: ResourceUri,
    system_locale: Option<String>,
    secure_store: Mutex<HashMap<String, String>>,
}

impl PlatformHost for FfiHostAdapter {
    fn platform_kind(&self) -> PlatformKind {
        self.platform_kind.clone()
    }

    fn form_factor(&self) -> FormFactor {
        self.form_factor
    }

    fn plugin_policy(&self) -> PluginPolicy {
        self.plugin_policy
    }

    fn device_id(&self) -> &str {
        &self.device_id
    }

    fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
        Ok(self.app_data_dir_uri.clone())
    }

    fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
        Ok(self.cache_dir_uri.clone())
    }

    fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
        Ok(self.plugin_dir_uri.clone())
    }

    fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
        Ok(self.log_dir_uri.clone())
    }

    fn system_locale(&self) -> Option<String> {
        self.system_locale.clone()
    }

    fn secure_store_get(&self, key: &str) -> Result<Option<String>, AppError> {
        let guard = self
            .secure_store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        Ok(guard.get(key).cloned())
    }

    fn secure_store_set(&self, key: &str, value: &str) -> Result<(), AppError> {
        let mut guard = self
            .secure_store
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(key.to_string(), value.to_string());
        Ok(())
    }

    fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
        Vec::new()
    }
}

struct FfiEventSink {
    cb: Option<OvEventCallback>,
    user_data: usize,
}

impl EventSink for FfiEventSink {
    fn emit(&self, event: EngineEvent) {
        if let Some(cb) = self.cb {
            if let Ok(bytes) = serde_json::to_vec(&event) {
                cb(self.user_data as *mut c_void, bytes.as_ptr(), bytes.len());
            }
        }
    }
}

unsafe fn read_required_cstr<'a>(ptr: *const c_char, field: &str) -> Result<&'a str, AppError> {
    if ptr.is_null() {
        return Err(AppError::internal(format!("null pointer for {field}")));
    }
    CStr::from_ptr(ptr)
        .to_str()
        .map_err(|_| AppError::internal(format!("invalid utf-8 for {field}")))
}

unsafe fn read_optional_cstr<'a>(
    ptr: *const c_char,
    field: &str,
) -> Result<Option<&'a str>, AppError> {
    if ptr.is_null() {
        return Ok(None);
    }
    CStr::from_ptr(ptr)
        .to_str()
        .map(Some)
        .map_err(|_| AppError::internal(format!("invalid utf-8 for {field}")))
}

fn decode_platform_kind(v: u8) -> PlatformKind {
    match v {
        0 => PlatformKind::Windows,
        1 => PlatformKind::MacOs,
        2 => PlatformKind::Linux,
        3 => PlatformKind::Android,
        4 => PlatformKind::Ios,
        5 => PlatformKind::IpadOs,
        _ => PlatformKind::Other("other".to_string()),
    }
}

fn decode_form_factor(v: u8) -> FormFactor {
    match v {
        0 => FormFactor::Desktop,
        1 => FormFactor::Tablet,
        _ => FormFactor::Phone,
    }
}

fn decode_plugin_policy(v: u8) -> PluginPolicy {
    match v {
        0 => PluginPolicy::DynamicDownload,
        1 => PluginPolicy::StaticBundled,
        _ => PluginPolicy::HostNativeBridge,
    }
}

#[no_mangle]
pub extern "C" fn omniview_abi_version() -> u32 {
    OMNIVIEW_FFI_ABI_VERSION
}

/// Releases an [`OvBytes`] buffer previously allocated by OmniView FFI.
///
/// # Safety
/// `bytes` must have been returned by an OmniView FFI function and must not be freed more than once.
#[no_mangle]
pub unsafe extern "C" fn omniview_bytes_free(bytes: OvBytes) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if !bytes.ptr.is_null() && bytes.cap > 0 {
            let _ = Vec::from_raw_parts(bytes.ptr, bytes.len, bytes.cap);
        }
    }));
}

/// Releases all buffers owned by an [`OvResult`].
///
/// # Safety
/// `result` must have been returned by an OmniView FFI function and must not be freed more than once.
#[no_mangle]
pub unsafe extern "C" fn omniview_result_free(result: OvResult) {
    omniview_bytes_free(result.data);
    omniview_bytes_free(result.mime);
    omniview_bytes_free(result.error_json);
}

/// Creates a headless OmniView engine instance wired with all built-in viewers.
///
/// # Safety
/// `config` must be a valid non-null pointer to [`OvHostConfig`] whose non-null string fields are
/// valid NUL-terminated UTF-8 strings. `out_error_json` may be null or point to a writable [`OvBytes`].
#[no_mangle]
pub unsafe extern "C" fn omniview_engine_create(
    config: *const OvHostConfig,
    out_error_json: *mut OvBytes,
) -> *mut OmniViewEngineHandle {
    let outcome = catch_unwind(AssertUnwindSafe(
        || -> Result<*mut OmniViewEngineHandle, AppError> {
            if config.is_null() {
                return Err(AppError::internal("null OvHostConfig pointer"));
            }
            let cfg = &*config;
            let device_id = read_required_cstr(cfg.device_id, "device_id")?.to_string();
            let app_data_dir_uri = ResourceUri::parse(read_required_cstr(
                cfg.app_data_dir_uri,
                "app_data_dir_uri",
            )?)?;
            let cache_dir_uri =
                ResourceUri::parse(read_required_cstr(cfg.cache_dir_uri, "cache_dir_uri")?)?;
            let plugin_dir_uri =
                ResourceUri::parse(read_required_cstr(cfg.plugin_dir_uri, "plugin_dir_uri")?)?;
            let log_dir_uri =
                ResourceUri::parse(read_required_cstr(cfg.log_dir_uri, "log_dir_uri")?)?;
            let system_locale =
                read_optional_cstr(cfg.system_locale, "system_locale")?.map(str::to_string);

            let host = Arc::new(FfiHostAdapter {
                platform_kind: decode_platform_kind(cfg.platform_kind),
                form_factor: decode_form_factor(cfg.form_factor),
                plugin_policy: decode_plugin_policy(cfg.plugin_policy),
                device_id,
                app_data_dir_uri,
                cache_dir_uri,
                plugin_dir_uri,
                log_dir_uri,
                system_locale,
                secure_store: Mutex::new(HashMap::new()),
            });
            let sink = Arc::new(FfiEventSink {
                cb: cfg.event_cb,
                user_data: cfg.event_user_data as usize,
            });

            let engine = omniview_wiring::create_desktop_engine(host, sink)?;
            Ok(Box::into_raw(Box::new(OmniViewEngineHandle { engine })))
        },
    ));

    match outcome {
        Ok(Ok(handle)) => handle,
        Ok(Err(err)) => {
            if !out_error_json.is_null() {
                let bytes = serde_json::to_vec(&err).unwrap_or_default();
                *out_error_json = OvBytes::from_vec(bytes);
            }
            ptr::null_mut()
        }
        Err(_) => {
            if !out_error_json.is_null() {
                let err = AppError::internal("panic intercepted in omniview_engine_create");
                let bytes = serde_json::to_vec(&err).unwrap_or_default();
                *out_error_json = OvBytes::from_vec(bytes);
            }
            ptr::null_mut()
        }
    }
}

/// Destroys an engine handle previously created by [`omniview_engine_create`].
///
/// # Safety
/// `handle` must be null or a pointer returned by [`omniview_engine_create`] that has not been destroyed.
#[no_mangle]
pub unsafe extern "C" fn omniview_engine_destroy(handle: *mut OmniViewEngineHandle) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if !handle.is_null() {
            drop(Box::from_raw(handle));
        }
    }));
}

/// Opens a document by normalized `ResourceUri` and returns JSON `DocOpenResponse`.
///
/// # Safety
/// `handle` must be a valid engine handle and `uri_utf8` a valid NUL-terminated UTF-8 string.
#[no_mangle]
pub unsafe extern "C" fn omniview_doc_open(
    handle: *mut OmniViewEngineHandle,
    uri_utf8: *const c_char,
) -> OvResult {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return OvResult::err(AppError::internal("null engine handle"));
        }
        let uri = match read_required_cstr(uri_utf8, "uri_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        match (&*handle).engine.doc_open(uri) {
            Ok(resp) => OvResult::ok_json_bytes(serde_json::to_vec(&resp)),
            Err(e) => OvResult::err(e),
        }
    }))
    .unwrap_or_else(|_| OvResult::err(AppError::internal("panic in omniview_doc_open")))
}

/// Closes an open document session.
///
/// # Safety
/// `handle` must be a valid engine handle.
#[no_mangle]
pub unsafe extern "C" fn omniview_doc_close(
    handle: *mut OmniViewEngineHandle,
    doc_id: u64,
) -> OvResult {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return OvResult::err(AppError::internal("null engine handle"));
        }
        match (&*handle).engine.doc_close(doc_id) {
            Ok(()) => OvResult::ok_json_bytes(serde_json::to_vec(&true)),
            Err(e) => OvResult::err(e),
        }
    }))
    .unwrap_or_else(|_| OvResult::err(AppError::internal("panic in omniview_doc_close")))
}

/// Track B session-level command dispatch (`doc_invoke`).
///
/// # Safety
/// `handle` must be valid; `action_utf8` must be NUL-terminated UTF-8; `payload_json_utf8` may be
/// null (treated as JSON `null`) or NUL-terminated UTF-8 JSON.
#[no_mangle]
pub unsafe extern "C" fn omniview_doc_invoke(
    handle: *mut OmniViewEngineHandle,
    doc_id: u64,
    action_utf8: *const c_char,
    payload_json_utf8: *const c_char,
    request_id: u64,
) -> OvResult {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return OvResult::err(AppError::internal("null engine handle"));
        }
        let action = match read_required_cstr(action_utf8, "action_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        let payload = match read_optional_cstr(payload_json_utf8, "payload_json_utf8") {
            Ok(Some(raw)) if !raw.trim().is_empty() => match serde_json::from_str(raw) {
                Ok(v) => v,
                Err(e) => {
                    return OvResult::err(AppError::internal(format!("invalid json payload: {e}")))
                }
            },
            Ok(_) => serde_json::Value::Null,
            Err(e) => return OvResult::err(e),
        };
        match (&*handle)
            .engine
            .doc_invoke(doc_id, action, payload, request_id)
        {
            Ok(val) => OvResult::ok_json_bytes(serde_json::to_vec(&val)),
            Err(e) => OvResult::err(e),
        }
    }))
    .unwrap_or_else(|_| OvResult::err(AppError::internal("panic in omniview_doc_invoke")))
}

/// Provider-level command dispatch (`provider_invoke`).
///
/// # Safety
/// `handle` must be valid; `viewer_kind_utf8` and `action_utf8` must be NUL-terminated UTF-8.
#[no_mangle]
pub unsafe extern "C" fn omniview_provider_invoke(
    handle: *mut OmniViewEngineHandle,
    viewer_kind_utf8: *const c_char,
    action_utf8: *const c_char,
    payload_json_utf8: *const c_char,
    request_id: u64,
) -> OvResult {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return OvResult::err(AppError::internal("null engine handle"));
        }
        let viewer_kind = match read_required_cstr(viewer_kind_utf8, "viewer_kind_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        let action = match read_required_cstr(action_utf8, "action_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        let payload = match read_optional_cstr(payload_json_utf8, "payload_json_utf8") {
            Ok(Some(raw)) if !raw.trim().is_empty() => match serde_json::from_str(raw) {
                Ok(v) => v,
                Err(e) => {
                    return OvResult::err(AppError::internal(format!("invalid json payload: {e}")))
                }
            },
            Ok(_) => serde_json::Value::Null,
            Err(e) => return OvResult::err(e),
        };
        match (&*handle)
            .engine
            .provider_invoke(viewer_kind, action, payload, request_id)
        {
            Ok(val) => OvResult::ok_json_bytes(serde_json::to_vec(&val)),
            Err(e) => OvResult::err(e),
        }
    }))
    .unwrap_or_else(|_| OvResult::err(AppError::internal("panic in omniview_provider_invoke")))
}

/// Reads a raw binary document asset (zero Base64) via `AssetProvider`.
///
/// # Safety
/// `handle` must be valid; `sub_path_utf8` must be NUL-terminated UTF-8; `query_utf8` may be null.
#[no_mangle]
pub unsafe extern "C" fn omniview_read_doc_asset(
    handle: *mut OmniViewEngineHandle,
    doc_id: u64,
    sub_path_utf8: *const c_char,
    query_utf8: *const c_char,
    request_id: u64,
) -> OvResult {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return OvResult::err(AppError::internal("null engine handle"));
        }
        let sub_path = match read_required_cstr(sub_path_utf8, "sub_path_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        let query = match read_optional_cstr(query_utf8, "query_utf8") {
            Ok(q) => q,
            Err(e) => return OvResult::err(e),
        };
        match (&*handle)
            .engine
            .read_doc_asset(doc_id, sub_path, query, request_id)
        {
            Ok(asset) => OvResult::ok_bytes(&asset.bytes, asset.mime),
            Err(e) => OvResult::err(e),
        }
    }))
    .unwrap_or_else(|_| OvResult::err(AppError::internal("panic in omniview_read_doc_asset")))
}

/// Signals cancellation for an in-flight cancellable request.
///
/// # Safety
/// `handle` must be null or a valid engine handle.
#[no_mangle]
pub unsafe extern "C" fn omniview_request_cancel(
    handle: *mut OmniViewEngineHandle,
    request_id: u64,
) {
    let _ = catch_unwind(AssertUnwindSafe(|| {
        if !handle.is_null() {
            (&*handle).engine.request_cancel(request_id);
        }
    }));
}

/// Unified polymorphic domain command dispatch (`fs`, `editor`, `notes`, and registered extensions).
///
/// # Safety
/// `handle` must be valid; `domain_utf8` and `action_utf8` must be NUL-terminated UTF-8;
/// `payload_json_utf8` may be null (treated as JSON `null`) or NUL-terminated UTF-8 JSON.
#[no_mangle]
pub unsafe extern "C" fn omniview_domain_invoke(
    handle: *mut OmniViewEngineHandle,
    domain_utf8: *const c_char,
    action_utf8: *const c_char,
    payload_json_utf8: *const c_char,
    request_id: u64,
) -> OvResult {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return OvResult::err(AppError::internal("null engine handle"));
        }
        let domain = match read_required_cstr(domain_utf8, "domain_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        let action = match read_required_cstr(action_utf8, "action_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        let payload = match read_optional_cstr(payload_json_utf8, "payload_json_utf8") {
            Ok(Some(raw)) if !raw.trim().is_empty() => match serde_json::from_str(raw) {
                Ok(v) => v,
                Err(e) => {
                    return OvResult::err(AppError::internal(format!("invalid json payload: {e}")))
                }
            },
            Ok(_) => serde_json::Value::Null,
            Err(e) => return OvResult::err(e),
        };
        match (&*handle)
            .engine
            .domain_invoke(domain, action, payload, request_id)
        {
            Ok(val) => OvResult::ok_json_bytes(serde_json::to_vec(&val)),
            Err(e) => OvResult::err(e),
        }
    }))
    .unwrap_or_else(|_| OvResult::err(AppError::internal("panic in omniview_domain_invoke")))
}

/// Zero-Base64 unified binary domain command dispatch (e.g. `notes.append_image_block`).
///
/// # Safety
/// `handle` must be valid; `domain_utf8` and `action_utf8` must be NUL-terminated UTF-8;
/// `header_json_utf8` may be null or NUL-terminated UTF-8 JSON; if `bytes_len > 0`, `bytes_ptr`
/// must point to `bytes_len` readable bytes for the duration of the call.
#[no_mangle]
pub unsafe extern "C" fn omniview_domain_invoke_binary(
    handle: *mut OmniViewEngineHandle,
    domain_utf8: *const c_char,
    action_utf8: *const c_char,
    header_json_utf8: *const c_char,
    bytes_ptr: *const u8,
    bytes_len: usize,
    request_id: u64,
) -> OvResult {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return OvResult::err(AppError::internal("null engine handle"));
        }
        let domain = match read_required_cstr(domain_utf8, "domain_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        let action = match read_required_cstr(action_utf8, "action_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        let header = match read_optional_cstr(header_json_utf8, "header_json_utf8") {
            Ok(Some(raw)) if !raw.trim().is_empty() => match serde_json::from_str(raw) {
                Ok(v) => v,
                Err(e) => {
                    return OvResult::err(AppError::internal(format!("invalid json header: {e}")))
                }
            },
            Ok(_) => serde_json::Value::Null,
            Err(e) => return OvResult::err(e),
        };
        let bytes: &[u8] = if bytes_len == 0 {
            &[]
        } else if bytes_ptr.is_null() {
            return OvResult::err(AppError::internal("null bytes_ptr with non-zero bytes_len"));
        } else {
            std::slice::from_raw_parts(bytes_ptr, bytes_len)
        };
        match (&*handle)
            .engine
            .domain_invoke_binary(domain, action, header, bytes, request_id)
        {
            Ok(val) => OvResult::ok_json_bytes(serde_json::to_vec(&val)),
            Err(e) => OvResult::err(e),
        }
    }))
    .unwrap_or_else(|_| OvResult::err(AppError::internal("panic in omniview_domain_invoke_binary")))
}

/// Reads a raw binary notes/canvas attachment (zero Base64) from CAS.
///
/// # Safety
/// `handle` must be valid; `page_id_utf8` and `att_id_utf8` must be NUL-terminated UTF-8 strings.
#[no_mangle]
pub unsafe extern "C" fn omniview_read_notes_asset(
    handle: *mut OmniViewEngineHandle,
    page_id_utf8: *const c_char,
    att_id_utf8: *const c_char,
) -> OvResult {
    catch_unwind(AssertUnwindSafe(|| {
        if handle.is_null() {
            return OvResult::err(AppError::internal("null engine handle"));
        }
        let page_id = match read_required_cstr(page_id_utf8, "page_id_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        let att_id = match read_required_cstr(att_id_utf8, "att_id_utf8") {
            Ok(s) => s,
            Err(e) => return OvResult::err(e),
        };
        match (&*handle).engine.read_notes_asset(page_id, att_id) {
            Ok(asset) => OvResult::ok_bytes(&asset.bytes, asset.mime),
            Err(e) => OvResult::err(e),
        }
    }))
    .unwrap_or_else(|_| OvResult::err(AppError::internal("panic in omniview_read_notes_asset")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use omniview_vfs::uri_from_local_path;
    use std::ffi::CString;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use uuid::Uuid;

    extern "C" fn count_events(
        user_data: *mut c_void,
        _event_json_ptr: *const u8,
        event_json_len: usize,
    ) {
        if !user_data.is_null() && event_json_len > 0 {
            let counter = unsafe { &*(user_data as *const AtomicUsize) };
            counter.fetch_add(1, Ordering::Relaxed);
        }
    }

    fn bytes_to_str(bytes: &OvBytes) -> String {
        if bytes.ptr.is_null() || bytes.len == 0 {
            return String::new();
        }
        let slice = unsafe { std::slice::from_raw_parts(bytes.ptr, bytes.len) };
        String::from_utf8_lossy(slice).into_owned()
    }

    #[test]
    fn ffi_engine_lifecycle_open_invoke_asset_and_destroy() {
        assert_eq!(omniview_abi_version(), 1);
        let root = std::env::temp_dir().join(format!("omniview_ffi_test_{}", Uuid::new_v4()));
        fs::create_dir_all(&root).expect("mkdir");

        let sample_txt = root.join("hello.txt");
        fs::write(&sample_txt, "line 1\nline 2 from ffi\n").expect("write txt");
        let sample_svg = root.join("icon.svg");
        fs::write(
            &sample_svg,
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"16\" height=\"16\"></svg>",
        )
        .expect("write svg");

        let device_id = CString::new("ffi-ios-dev").unwrap();
        let data_uri =
            CString::new(uri_from_local_path(&root.join("data")).unwrap().as_str()).unwrap();
        let cache_uri =
            CString::new(uri_from_local_path(&root.join("cache")).unwrap().as_str()).unwrap();
        let plugin_uri =
            CString::new(uri_from_local_path(&root.join("plugins")).unwrap().as_str()).unwrap();
        let log_uri =
            CString::new(uri_from_local_path(&root.join("logs")).unwrap().as_str()).unwrap();
        let locale = CString::new("en").unwrap();
        let event_count = AtomicUsize::new(0);

        let cfg = OvHostConfig {
            platform_kind: 5, // IpadOs
            form_factor: 1,   // Tablet
            plugin_policy: 1, // StaticBundled
            device_id: device_id.as_ptr(),
            app_data_dir_uri: data_uri.as_ptr(),
            cache_dir_uri: cache_uri.as_ptr(),
            plugin_dir_uri: plugin_uri.as_ptr(),
            log_dir_uri: log_uri.as_ptr(),
            system_locale: locale.as_ptr(),
            event_cb: Some(count_events),
            event_user_data: (&event_count as *const AtomicUsize) as *mut c_void,
        };

        let mut err_buf = OvBytes::empty();
        let handle = unsafe { omniview_engine_create(&cfg, &mut err_buf) };
        assert!(
            !handle.is_null(),
            "engine create failed: {}",
            bytes_to_str(&err_buf)
        );
        unsafe { omniview_bytes_free(err_buf) };

        // 1. Open text document and invoke text.read_lines via Track B C ABI
        let txt_uri = CString::new(uri_from_local_path(&sample_txt).unwrap().as_str()).unwrap();
        let open_res = unsafe { omniview_doc_open(handle, txt_uri.as_ptr()) };
        assert!(
            open_res.ok,
            "open txt failed: {}",
            bytes_to_str(&open_res.error_json)
        );
        let opened_json: serde_json::Value =
            serde_json::from_str(&bytes_to_str(&open_res.data)).expect("parse open json");
        let doc_id = opened_json["doc_id"].as_u64().expect("doc_id");
        assert_eq!(opened_json["viewer_kind"], "text");
        unsafe { omniview_result_free(open_res) };

        let action = CString::new("text.read_viewport").unwrap();
        let payload =
            CString::new(r#"{"start_line":0,"line_count":10,"col_start":0,"max_cols":256}"#)
                .unwrap();
        let read_res =
            unsafe { omniview_doc_invoke(handle, doc_id, action.as_ptr(), payload.as_ptr(), 101) };
        assert!(
            read_res.ok,
            "doc_invoke failed: {}",
            bytes_to_str(&read_res.error_json)
        );
        let read_json: serde_json::Value =
            serde_json::from_str(&bytes_to_str(&read_res.data)).expect("parse lines json");
        assert_eq!(read_json["lines"][1]["text"], "line 2 from ffi");
        unsafe { omniview_result_free(read_res) };

        unsafe { omniview_request_cancel(handle, 999) };
        let close_res = unsafe { omniview_doc_close(handle, doc_id) };
        assert!(close_res.ok);
        unsafe { omniview_result_free(close_res) };

        // 2. Open SVG image and read raw binary asset (zero Base64) via C ABI
        let svg_uri = CString::new(uri_from_local_path(&sample_svg).unwrap().as_str()).unwrap();
        let open_svg = unsafe { omniview_doc_open(handle, svg_uri.as_ptr()) };
        assert!(
            open_svg.ok,
            "open svg failed: {}",
            bytes_to_str(&open_svg.error_json)
        );
        let svg_json: serde_json::Value =
            serde_json::from_str(&bytes_to_str(&open_svg.data)).expect("parse svg json");
        let svg_doc_id = svg_json["doc_id"].as_u64().expect("svg doc_id");
        unsafe { omniview_result_free(open_svg) };

        let sub_path = CString::new("preview").unwrap();
        let asset_res = unsafe {
            omniview_read_doc_asset(handle, svg_doc_id, sub_path.as_ptr(), ptr::null(), 102)
        };
        assert!(
            asset_res.ok,
            "read_doc_asset failed: {}",
            bytes_to_str(&asset_res.error_json)
        );
        assert_eq!(bytes_to_str(&asset_res.mime), "image/svg+xml");
        assert!(bytes_to_str(&asset_res.data).contains("<svg"));
        unsafe { omniview_result_free(asset_res) };

        unsafe { omniview_engine_destroy(handle) };
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn ffi_rejects_null_pointers_and_invalid_utf8_without_panicking() {
        let mut err_buf = OvBytes::empty();
        let null_handle = unsafe { omniview_engine_create(ptr::null(), &mut err_buf) };
        assert!(null_handle.is_null());
        assert!(bytes_to_str(&err_buf).contains("INTERNAL_ERROR"));
        unsafe { omniview_bytes_free(err_buf) };

        let bad_open = unsafe { omniview_doc_open(ptr::null_mut(), ptr::null()) };
        assert!(!bad_open.ok);
        assert!(bytes_to_str(&bad_open.error_json).contains("INTERNAL_ERROR"));
        unsafe { omniview_result_free(bad_open) };

        let invalid_utf8: [u8; 3] = [0xFF, 0xFE, 0x00];
        let bad_invoke = unsafe {
            omniview_doc_invoke(
                ptr::null_mut(),
                1,
                invalid_utf8.as_ptr() as *const c_char,
                ptr::null(),
                0,
            )
        };
        assert!(!bad_invoke.ok);
        unsafe { omniview_result_free(bad_invoke) };

        // Destroying null handle must be a safe no-op
        unsafe { omniview_engine_destroy(ptr::null_mut()) };
        unsafe { omniview_request_cancel(ptr::null_mut(), 1) };

        let dom = CString::new("notes").unwrap();
        let act = CString::new("append_image_block").unwrap();
        let bad_bin = unsafe {
            omniview_domain_invoke_binary(
                ptr::null_mut(),
                dom.as_ptr(),
                act.as_ptr(),
                ptr::null(),
                ptr::null(),
                10,
                0,
            )
        };
        assert!(!bad_bin.ok);
        unsafe { omniview_result_free(bad_bin) };
    }

    #[test]
    fn ffi_domain_invoke_covers_fs_editor_notes_and_binary_assets() {
        let root = std::env::temp_dir().join(format!("omniview_ffi_p2_{}", Uuid::new_v4()));
        let work_dir = root.join("work");
        fs::create_dir_all(&work_dir).expect("mkdir work");

        let device_id = CString::new("ffi-p2-dev").unwrap();
        let data_uri =
            CString::new(uri_from_local_path(&root.join("data")).unwrap().as_str()).unwrap();
        let cache_uri =
            CString::new(uri_from_local_path(&root.join("cache")).unwrap().as_str()).unwrap();
        let plugin_uri =
            CString::new(uri_from_local_path(&root.join("plugins")).unwrap().as_str()).unwrap();
        let log_uri =
            CString::new(uri_from_local_path(&root.join("logs")).unwrap().as_str()).unwrap();
        let locale = CString::new("en").unwrap();
        let event_count = AtomicUsize::new(0);

        let cfg = OvHostConfig {
            platform_kind: 0,
            form_factor: 0,
            plugin_policy: 1,
            device_id: device_id.as_ptr(),
            app_data_dir_uri: data_uri.as_ptr(),
            cache_dir_uri: cache_uri.as_ptr(),
            plugin_dir_uri: plugin_uri.as_ptr(),
            log_dir_uri: log_uri.as_ptr(),
            system_locale: locale.as_ptr(),
            event_cb: Some(count_events),
            event_user_data: (&event_count as *const AtomicUsize) as *mut c_void,
        };

        let mut err_buf = OvBytes::empty();
        let handle = unsafe { omniview_engine_create(&cfg, &mut err_buf) };
        assert!(!handle.is_null(), "{}", bytes_to_str(&err_buf));
        unsafe { omniview_bytes_free(err_buf) };

        let call_domain = |domain: &str,
                           action: &str,
                           payload: serde_json::Value|
         -> serde_json::Value {
            let d = CString::new(domain).unwrap();
            let a = CString::new(action).unwrap();
            let p = CString::new(serde_json::to_string(&payload).unwrap()).unwrap();
            let res =
                unsafe { omniview_domain_invoke(handle, d.as_ptr(), a.as_ptr(), p.as_ptr(), 1) };
            assert!(
                res.ok,
                "{domain}.{action} failed: {}",
                bytes_to_str(&res.error_json)
            );
            let val: serde_json::Value = serde_json::from_str(&bytes_to_str(&res.data)).unwrap();
            unsafe { omniview_result_free(res) };
            val
        };

        // 1. fs.create_file
        let parent_uri = uri_from_local_path(&work_dir).unwrap().as_str().to_string();
        let created = call_domain(
            "fs",
            "create_file",
            serde_json::json!({
                "parentUri": parent_uri,
                "name": "doc.md",
                "initialText": "# Hello",
                "opId": 1,
            }),
        );
        let file_uri = created["uri"].as_str().unwrap().to_string();

        // 2. editor lifecycle: open_file -> save -> create_draft -> save_as -> close_draft
        let opened = call_domain(
            "editor",
            "open_file",
            serde_json::json!({ "uri": file_uri }),
        );
        let draft_id = opened["draft_id"].as_str().unwrap().to_string();
        let saved = call_domain(
            "editor",
            "save",
            serde_json::json!({
                "draftId": draft_id,
                "content": "# Updated from FFI",
                "encoding": "utf8",
                "lineEnding": "lf",
            }),
        );
        assert_eq!(saved["status"], "saved");
        call_domain(
            "editor",
            "close_draft",
            serde_json::json!({ "draftId": draft_id }),
        );

        // 3. notes lifecycle: ensure_default_page -> append_doc_ref
        let page_snap = call_domain(
            "notes",
            "ensure_default_page",
            serde_json::json!({
                "defaultNotebookTitle": "Notebook",
                "defaultSectionTitle": "Section",
                "defaultPageTitle": "Board",
            }),
        );
        let page_id = page_snap["page"]["id"].as_str().unwrap().to_string();
        let doc_ref = call_domain(
            "notes",
            "append_doc_ref",
            serde_json::json!({
                "pageId": page_id,
                "defaultNotebookTitle": "Notebook",
                "defaultSectionTitle": "Section",
                "defaultPageTitle": "Board",
                "title": "doc.md",
                "sourceUri": file_uri,
                "viewerKind": "text",
                "excerpt": "Updated from FFI",
            }),
        );
        assert_eq!(doc_ref["block"]["block_type"], "doc_ref");

        // 4. Binary domain invoke: notes.append_image_block + omniview_read_notes_asset
        let png_bytes: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        let dom = CString::new("notes").unwrap();
        let act = CString::new("append_image_block").unwrap();
        let hdr = CString::new(
            serde_json::to_string(&serde_json::json!({
                "page_id": page_id,
                "mime": "image/png",
                "caption": "ffi-img",
            }))
            .unwrap(),
        )
        .unwrap();
        let bin_res = unsafe {
            omniview_domain_invoke_binary(
                handle,
                dom.as_ptr(),
                act.as_ptr(),
                hdr.as_ptr(),
                png_bytes.as_ptr(),
                png_bytes.len(),
                2,
            )
        };
        assert!(bin_res.ok, "{}", bytes_to_str(&bin_res.error_json));
        let bin_json: serde_json::Value =
            serde_json::from_str(&bytes_to_str(&bin_res.data)).unwrap();
        let att_id = bin_json["block"]["attachment_ids"][0]
            .as_str()
            .expect("attachment id")
            .to_string();
        unsafe { omniview_result_free(bin_res) };

        let p_id_c = CString::new(page_id.as_str()).unwrap();
        let a_id_c = CString::new(att_id.as_str()).unwrap();
        let asset_res =
            unsafe { omniview_read_notes_asset(handle, p_id_c.as_ptr(), a_id_c.as_ptr()) };
        assert!(asset_res.ok, "{}", bytes_to_str(&asset_res.error_json));
        assert_eq!(bytes_to_str(&asset_res.mime), "image/png");
        let got_bytes =
            unsafe { std::slice::from_raw_parts(asset_res.data.ptr, asset_res.data.len) };
        assert_eq!(got_bytes, &png_bytes);
        unsafe { omniview_result_free(asset_res) };

        unsafe { omniview_engine_destroy(handle) };
        let _ = fs::remove_dir_all(&root);
    }
}
