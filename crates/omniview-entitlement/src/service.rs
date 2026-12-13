use crate::token::{decode_hex_32, OfflineEntitlementToken, ISSUED_SKEW_SECS};
use ed25519_dalek::VerifyingKey;
use omniview_core::{AppError, EntitlementStatus, EntitlementTier, PlatformHost};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const SECURE_KEY_TOKEN: &str = "entitlement.offline_token";
const SECURE_KEY_HIGH_WATER: &str = "entitlement_clock_high_water";
const MAX_TOKEN_JSON_BYTES: usize = 16 * 1024;
const PRODUCTION_PUBLIC_KEY_HEX: Option<&str> = option_env!("OMNIVIEW_ENTITLEMENT_PUBLIC_KEY_HEX");

pub struct EntitlementService {
    verifying_key: Option<VerifyingKey>,
    /// Highest wall-clock time ever observed (persisted), so rolling the
    /// system clock back cannot extend an expired entitlement.
    clock_high_water: Mutex<u64>,
    last_persisted_high_water: Mutex<u64>,
    cached_token: Mutex<Option<OfflineEntitlementToken>>,
}

impl EntitlementService {
    pub fn load_from_host(host: &dyn PlatformHost) -> Result<Self, AppError> {
        match PRODUCTION_PUBLIC_KEY_HEX
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            Some(hex) => Self::load_with_verifying_key_hex(host, hex),
            None => Ok(Self {
                verifying_key: None,
                clock_high_water: Mutex::new(0),
                last_persisted_high_water: Mutex::new(0),
                cached_token: Mutex::new(None),
            }),
        }
    }

    pub fn load_with_verifying_key_hex(
        host: &dyn PlatformHost,
        key_hex: &str,
    ) -> Result<Self, AppError> {
        let pk_bytes = decode_hex_32(key_hex)?;
        let verifying_key = VerifyingKey::from_bytes(&pk_bytes)
            .map_err(|_| AppError::internal("invalid entitlement verifying key"))?;
        Self::load_with_verifying_key(host, verifying_key)
    }

    pub fn load_with_verifying_key(
        host: &dyn PlatformHost,
        verifying_key: VerifyingKey,
    ) -> Result<Self, AppError> {
        let loaded = match host.secure_store_get(SECURE_KEY_TOKEN)? {
            Some(raw) if !raw.trim().is_empty() => {
                match serde_json::from_str::<OfflineEntitlementToken>(&raw) {
                    Ok(tok) if tok.verify_with_key(&verifying_key).is_ok() => Some(tok),
                    _ => None,
                }
            }
            _ => None,
        };
        let stored_high_water = host
            .secure_store_get(SECURE_KEY_HIGH_WATER)
            .ok()
            .flatten()
            .and_then(|raw| raw.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let now = now_epoch_secs();
        let high_water = stored_high_water.max(now);
        let mut persisted_high_water = stored_high_water;
        if high_water > stored_high_water
            && host
                .secure_store_set(SECURE_KEY_HIGH_WATER, &high_water.to_string())
                .is_ok()
        {
            persisted_high_water = high_water;
        }
        Ok(Self {
            verifying_key: Some(verifying_key),
            clock_high_water: Mutex::new(high_water),
            last_persisted_high_water: Mutex::new(persisted_high_water),
            cached_token: Mutex::new(loaded),
        })
    }

    pub fn is_verification_configured(&self) -> bool {
        self.verifying_key.is_some()
    }

    pub fn status(&self) -> EntitlementStatus {
        let now = now_epoch_secs();
        let effective_now = {
            let mut guard = self
                .clock_high_water
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if now > *guard {
                *guard = now;
            }
            *guard
        };
        self.status_at(effective_now)
    }

    pub fn status_with_host(&self, host: &dyn PlatformHost) -> EntitlementStatus {
        let now = now_epoch_secs();
        let effective_now = {
            let mut guard = self
                .clock_high_water
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if now > *guard {
                *guard = now;
            }
            *guard
        };
        let should_persist = {
            let last = *self
                .last_persisted_high_water
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            effective_now > last && effective_now.saturating_sub(last) >= 60
        };
        if should_persist
            && host
                .secure_store_set(SECURE_KEY_HIGH_WATER, &effective_now.to_string())
                .is_ok()
        {
            *self
                .last_persisted_high_water
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = effective_now;
        }
        self.status_at(effective_now)
    }

    fn persist_high_water(&self, host: &dyn PlatformHost) {
        let now = now_epoch_secs();
        let value = {
            let mut guard = self
                .clock_high_water
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if now > *guard {
                *guard = now;
            }
            *guard
        };
        if host
            .secure_store_set(SECURE_KEY_HIGH_WATER, &value.to_string())
            .is_ok()
        {
            *self
                .last_persisted_high_water
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = value;
        }
    }

    pub fn status_at(&self, now_epoch_secs: u64) -> EntitlementStatus {
        let guard = self
            .cached_token
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match guard.as_ref() {
            Some(tok) => tok.evaluate_at(now_epoch_secs),
            None => EntitlementStatus {
                tier: EntitlementTier::Free,
                offline_grace_active: false,
            },
        }
    }

    pub fn apply_token_json(
        &self,
        host: &dyn PlatformHost,
        token_json: &str,
    ) -> Result<EntitlementStatus, AppError> {
        let Some(verifying_key) = &self.verifying_key else {
            return Err(AppError::entitlement_required());
        };
        if token_json.len() > MAX_TOKEN_JSON_BYTES {
            return Err(AppError::entitlement_required());
        }
        let tok: OfflineEntitlementToken =
            serde_json::from_str(token_json).map_err(|_| AppError::entitlement_required())?;
        tok.verify_with_key(verifying_key)?;
        if tok.issued_at > now_epoch_secs().saturating_add(ISSUED_SKEW_SECS) {
            return Err(AppError::entitlement_required());
        }
        let canonical = serde_json::to_string(&tok)
            .map_err(|e| AppError::internal(format!("serialize token: {e}")))?;
        host.secure_store_set(SECURE_KEY_TOKEN, &canonical)?;
        self.persist_high_water(host);
        {
            let mut guard = self
                .cached_token
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = Some(tok);
        }
        Ok(self.status())
    }

    pub fn clear_token(&self, host: &dyn PlatformHost) -> Result<EntitlementStatus, AppError> {
        host.secure_store_set(SECURE_KEY_TOKEN, "")?;
        {
            let mut guard = self
                .cached_token
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            *guard = None;
        }
        Ok(self.status())
    }
}

fn now_epoch_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};
    use omniview_core::{FormFactor, PlatformKind, PluginPolicy, ResourceUri, VfsProvider};

    struct MemSecureHost {
        store: Mutex<std::collections::HashMap<String, String>>,
    }

    impl MemSecureHost {
        fn new() -> Self {
            Self {
                store: Mutex::new(std::collections::HashMap::new()),
            }
        }
    }

    impl PlatformHost for MemSecureHost {
        fn platform_kind(&self) -> PlatformKind {
            PlatformKind::Windows
        }
        fn form_factor(&self) -> FormFactor {
            FormFactor::Desktop
        }
        fn plugin_policy(&self) -> PluginPolicy {
            PluginPolicy::DynamicDownload
        }
        fn device_id(&self) -> &str {
            "ent-test-device"
        }
        fn app_data_dir_uri(&self) -> Result<ResourceUri, AppError> {
            Err(AppError::unsupported_scheme("file"))
        }
        fn cache_dir_uri(&self) -> Result<ResourceUri, AppError> {
            Err(AppError::unsupported_scheme("file"))
        }
        fn plugin_dir_uri(&self) -> Result<ResourceUri, AppError> {
            Err(AppError::unsupported_scheme("file"))
        }
        fn log_dir_uri(&self) -> Result<ResourceUri, AppError> {
            Err(AppError::unsupported_scheme("file"))
        }
        fn system_locale(&self) -> Option<String> {
            None
        }
        fn secure_store_get(&self, key: &str) -> Result<Option<String>, AppError> {
            Ok(self.store.lock().expect("lock").get(key).cloned())
        }
        fn secure_store_set(&self, key: &str, value: &str) -> Result<(), AppError> {
            self.store
                .lock()
                .expect("lock")
                .insert(key.to_string(), value.to_string());
            Ok(())
        }
        fn register_platform_vfs_providers(&self) -> Vec<Box<dyn VfsProvider>> {
            Vec::new()
        }
    }

    fn sign_token(signing_key: &SigningKey, mut tok: OfflineEntitlementToken) -> String {
        let sig = signing_key.sign(&tok.canonical_payload());
        tok.signature = sig.to_bytes().iter().map(|b| format!("{b:02x}")).collect();
        serde_json::to_string(&tok).expect("serialize")
    }

    #[test]
    fn verifies_ed25519_offline_token_grace_period_and_rejects_tampering() {
        let secret = [0x37u8; 32];
        let signing_key = SigningKey::from_bytes(&secret);
        let verifying_key = signing_key.verifying_key();
        let host = MemSecureHost::new();

        let svc = EntitlementService::load_with_verifying_key(&host, verifying_key).expect("load");
        assert_eq!(svc.status().tier, EntitlementTier::Free);

        let now = now_epoch_secs();
        let valid_json = sign_token(
            &signing_key,
            OfflineEntitlementToken {
                sub: "user-001".into(),
                tier: EntitlementTier::Pro,
                issued_at: now - 60,
                expires_at: now + 3600,
                grace_until: now + 86_400 * 14,
                features: vec!["pro".into()],
                signature: String::new(),
            },
        );
        let applied = svc.apply_token_json(&host, &valid_json).expect("apply pro");
        assert_eq!(applied.tier, EntitlementTier::Pro);
        assert!(!applied.offline_grace_active);

        // Reload from persisted secure store
        let svc2 =
            EntitlementService::load_with_verifying_key(&host, verifying_key).expect("reload");
        assert_eq!(svc2.status().tier, EntitlementTier::Pro);

        // Evaluate grace window & post-grace expiry
        let in_grace = svc2.status_at(now + 4000);
        assert_eq!(in_grace.tier, EntitlementTier::Pro);
        assert!(in_grace.offline_grace_active);

        let expired = svc2.status_at(now + 86_400 * 20);
        assert_eq!(expired.tier, EntitlementTier::Free);
        assert!(!expired.offline_grace_active);

        // Tampered payload rejected
        let tampered = valid_json.replace("user-001", "user-evil");
        assert!(svc2.apply_token_json(&host, &tampered).is_err());
        assert_eq!(svc2.status().tier, EntitlementTier::Pro);

        // Clear token resets to Free
        let cleared = svc2.clear_token(&host).expect("clear");
        assert_eq!(cleared.tier, EntitlementTier::Free);
    }

    #[test]
    fn unconfigured_production_host_stays_free_and_rejects_rfc8032_test_key() {
        let host = MemSecureHost::new();
        // Seed secure store with a token signed using RFC 8032 test vector #1 private seed.
        let rfc_token = r#"{"sub":"forged","tier":"pro","issued_at":1700000000,"expires_at":4102444800,"grace_until":4105036800,"features":["batch_export"],"signature":"9c42d1bac011a2802bf8fb1f10e11b8e665dfbbc6f38ff57bb62c0348dbc208b637adc8363cc442087908634711563f68231f81d0ff9992560fdd39924b7a106"}"#;
        host.secure_store_set(SECURE_KEY_TOKEN, rfc_token)
            .expect("seed");

        let svc = EntitlementService::load_from_host(&host).expect("load unconfigured");
        assert!(!svc.is_verification_configured());
        assert_eq!(svc.status().tier, EntitlementTier::Free);

        let err = svc
            .apply_token_json(&host, rfc_token)
            .expect_err("RFC 8032 test vector token must be rejected when unconfigured");
        assert_eq!(err.code, omniview_core::ErrorCode::EntitlementRequired);
        assert_eq!(svc.status().tier, EntitlementTier::Free);
    }

    #[test]
    fn rejects_excessive_grace_future_issuance_and_featureless_paid_tokens() {
        let secret = [0x41u8; 32];
        let signing_key = SigningKey::from_bytes(&secret);
        let host = MemSecureHost::new();
        let svc = EntitlementService::load_with_verifying_key(&host, signing_key.verifying_key())
            .expect("load");
        let now = now_epoch_secs();
        let base = OfflineEntitlementToken {
            sub: "user-002".into(),
            tier: EntitlementTier::Pro,
            issued_at: now - 60,
            expires_at: now + 3600,
            grace_until: now + 3600 + 14 * 86_400,
            features: vec!["pro".into()],
            signature: String::new(),
        };
        // Grace beyond 30 days.
        let mut tok = base.clone();
        tok.grace_until = tok.expires_at + 31 * 86_400;
        assert!(svc
            .apply_token_json(&host, &sign_token(&signing_key, tok))
            .is_err());
        // Issued in the future.
        let mut tok = base.clone();
        tok.issued_at = now + 86_400;
        tok.expires_at = now + 2 * 86_400;
        tok.grace_until = tok.expires_at + 14 * 86_400;
        assert!(svc
            .apply_token_json(&host, &sign_token(&signing_key, tok))
            .is_err());
        // Paid tier without features.
        let mut tok = base.clone();
        tok.features = Vec::new();
        assert!(svc
            .apply_token_json(&host, &sign_token(&signing_key, tok))
            .is_err());
        // Expiry before issuance.
        let mut tok = base.clone();
        tok.expires_at = tok.issued_at - 1;
        assert!(svc
            .apply_token_json(&host, &sign_token(&signing_key, tok))
            .is_err());
        assert_eq!(svc.status().tier, EntitlementTier::Free);

        // Valid token applies; a rolled-back clock (high-water ahead of
        // expiry+grace) cannot resurrect it.
        let applied = svc
            .apply_token_json(&host, &sign_token(&signing_key, base.clone()))
            .expect("apply valid");
        assert_eq!(applied.tier, EntitlementTier::Pro);
        *svc.clock_high_water.lock().unwrap() = base.grace_until + 1;
        assert_eq!(svc.status().tier, EntitlementTier::Free);

        // Persisted high-water mark survives reload across clock rollback.
        host.secure_store_set(SECURE_KEY_HIGH_WATER, &(base.grace_until + 100).to_string())
            .unwrap();
        let reloaded =
            EntitlementService::load_with_verifying_key(&host, signing_key.verifying_key())
                .expect("reload");
        assert_eq!(reloaded.status_with_host(&host).tier, EntitlementTier::Free);
    }
}
