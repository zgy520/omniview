//! Zero-dependency OS-protected secret blob encryption.
//! On Windows, uses Win32 DPAPI (`crypt32::CryptProtectData` / `CryptUnprotectData`)
//! bound to the current OS user profile with `CRYPTPROTECT_UI_FORBIDDEN`.

use omniview_core::AppError;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

const DPAPI_MAGIC: &[u8; 8] = b"OVDPAPI1";

#[cfg(target_os = "windows")]
mod win_dpapi {
    use omniview_core::AppError;
    use std::ffi::c_void;
    use std::ptr;

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x01;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            p_data_in: *const DataBlob,
            sz_data_descr: *const u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            p_data_in: *const DataBlob,
            ppsz_data_descr: *mut *mut u16,
            p_optional_entropy: *const DataBlob,
            pv_reserved: *mut c_void,
            p_prompt_struct: *mut c_void,
            dw_flags: u32,
            p_data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(h_mem: *mut c_void) -> *mut c_void;
    }

    const ENTROPY: &[u8] = b"OmniView.SecureStore.v1";

    pub(super) fn protect(plaintext: &[u8]) -> Result<Vec<u8>, AppError> {
        let mut input = plaintext.to_vec();
        let mut entropy_buf = ENTROPY.to_vec();
        let in_blob = DataBlob {
            cb_data: u32::try_from(input.len())
                .map_err(|_| AppError::internal("secure store payload too large"))?,
            pb_data: input.as_mut_ptr(),
        };
        let entropy_blob = DataBlob {
            cb_data: entropy_buf.len() as u32,
            pb_data: entropy_buf.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptProtectData(
                &in_blob,
                ptr::null(),
                &entropy_blob,
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err(AppError::internal("Windows DPAPI CryptProtectData failed"));
        }
        let slice =
            unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let result = slice.to_vec();
        unsafe {
            LocalFree(out_blob.pb_data.cast::<c_void>());
        }
        Ok(result)
    }

    pub(super) fn unprotect(ciphertext: &[u8]) -> Result<Vec<u8>, AppError> {
        let mut input = ciphertext.to_vec();
        let mut entropy_buf = ENTROPY.to_vec();
        let in_blob = DataBlob {
            cb_data: u32::try_from(input.len())
                .map_err(|_| AppError::internal("secure store ciphertext too large"))?,
            pb_data: input.as_mut_ptr(),
        };
        let entropy_blob = DataBlob {
            cb_data: entropy_buf.len() as u32,
            pb_data: entropy_buf.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                &entropy_blob,
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return Err(AppError::internal(
                "Windows DPAPI CryptUnprotectData failed",
            ));
        }
        let slice =
            unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let result = slice.to_vec();
        unsafe {
            LocalFree(out_blob.pb_data.cast::<c_void>());
        }
        Ok(result)
    }
}

pub fn encrypt_blob(plaintext: &[u8]) -> Result<Vec<u8>, AppError> {
    #[cfg(target_os = "windows")]
    {
        let protected = win_dpapi::protect(plaintext)?;
        let mut out = Vec::with_capacity(DPAPI_MAGIC.len() + protected.len());
        out.extend_from_slice(DPAPI_MAGIC);
        out.extend_from_slice(&protected);
        Ok(out)
    }
    #[cfg(not(target_os = "windows"))]
    {
        // QA-05: never write secrets as plaintext behind a magic header.
        // Until a Keychain/libsecret backend lands, storing fails closed and
        // the caller surfaces the error; existing files stay readable below
        // so a future backend can migrate them.
        let _ = plaintext;
        Err(AppError::unsupported_action("secure_store", "encrypt"))
    }
}

pub fn decrypt_blob(raw: &[u8]) -> Result<Vec<u8>, AppError> {
    let payload = raw
        .strip_prefix(DPAPI_MAGIC)
        .ok_or_else(|| AppError::internal("invalid secure store header"))?;
    #[cfg(target_os = "windows")]
    {
        win_dpapi::unprotect(payload)
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(payload.to_vec())
    }
}

/// Loads the encrypted secure store map, automatically migrating and removing any legacy plaintext
/// `secure_store.json` file on first run.
pub fn load_or_migrate_secure_store(
    encrypted_path: &Path,
    legacy_plaintext_path: &Path,
) -> HashMap<String, String> {
    if let Ok(raw) = fs::read(encrypted_path) {
        if let Ok(plain) = decrypt_blob(&raw) {
            if let Ok(map) = serde_json::from_slice::<HashMap<String, String>>(&plain) {
                if legacy_plaintext_path.is_file() {
                    let _ = fs::remove_file(legacy_plaintext_path);
                }
                return map;
            }
        }
    }

    if let Ok(legacy_raw) = fs::read_to_string(legacy_plaintext_path) {
        if let Ok(map) = serde_json::from_str::<HashMap<String, String>>(&legacy_raw) {
            if save_secure_store(encrypted_path, &map).is_ok() {
                let _ = fs::remove_file(legacy_plaintext_path);
            }
            return map;
        }
    }

    HashMap::new()
}

pub fn save_secure_store(
    encrypted_path: &Path,
    map: &HashMap<String, String>,
) -> Result<(), AppError> {
    let encoded = serde_json::to_vec(map)
        .map_err(|e| AppError::internal(format!("encode secure store: {e}")))?;
    let encrypted = encrypt_blob(&encoded)?;
    let tmp_path = encrypted_path.with_extension("dpapi.tmp");
    fs::write(&tmp_path, &encrypted)
        .map_err(|e| AppError::internal(format!("write secure store tmp: {e}")))?;
    if encrypted_path.exists() {
        let _ = fs::remove_file(encrypted_path);
    }
    fs::rename(&tmp_path, encrypted_path)
        .map_err(|e| AppError::internal(format!("commit secure store: {e}")))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dpapi_round_trips_and_migrates_legacy_plaintext_secure_store() {
        let root = std::env::temp_dir().join(format!(
            "omniview_dpapi_test_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        fs::create_dir_all(&root).unwrap();
        let enc_path = root.join("secure_store.dpapi");
        let legacy_path = root.join("secure_store.json");

        // Seed legacy plaintext JSON
        fs::write(
            &legacy_path,
            r#"{"entitlement.offline_token":"secret-token-value-123"}"#,
        )
        .unwrap();

        let loaded = load_or_migrate_secure_store(&enc_path, &legacy_path);
        assert_eq!(
            loaded.get("entitlement.offline_token").map(String::as_str),
            Some("secret-token-value-123")
        );
        #[cfg(not(target_os = "windows"))]
        {
            // QA-05 fail-closed: no plaintext write, legacy file kept for a
            // future Keychain/libsecret migration, value still loads in memory.
            assert!(encrypt_blob(b"x").is_err());
            assert!(!enc_path.exists(), "must not write a plaintext store");
            assert!(legacy_path.exists(), "legacy file kept when save fails");
            let _ = fs::remove_dir_all(&root);
            return;
        }
        assert!(enc_path.is_file(), "encrypted store must be written");
        assert!(
            !legacy_path.exists(),
            "legacy plaintext secure_store.json must be removed after migration"
        );

        // On Windows, raw bytes on disk must NOT contain the plaintext secret
        let disk_bytes = fs::read(&enc_path).unwrap();
        assert!(disk_bytes.starts_with(DPAPI_MAGIC));
        #[cfg(target_os = "windows")]
        {
            let as_lossy = String::from_utf8_lossy(&disk_bytes);
            assert!(
                !as_lossy.contains("secret-token-value-123"),
                "DPAPI ciphertext on disk must never contain plaintext secret"
            );
        }

        // Reload from encrypted store cleanly
        let reloaded = load_or_migrate_secure_store(&enc_path, &legacy_path);
        assert_eq!(reloaded, loaded);

        let _ = fs::remove_dir_all(&root);
    }
}
