use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use omniview_core::{AppError, EntitlementStatus, EntitlementTier};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OfflineEntitlementToken {
    pub sub: String,
    pub tier: EntitlementTier,
    pub issued_at: u64,
    pub expires_at: u64,
    pub grace_until: u64,
    #[serde(default)]
    pub features: Vec<String>,
    pub signature: String,
}

impl OfflineEntitlementToken {
    pub fn canonical_payload(&self) -> Vec<u8> {
        let tier_str = match self.tier {
            EntitlementTier::Free => "free",
            EntitlementTier::Pro => "pro",
            EntitlementTier::ProAiAddon => "pro_ai_addon",
        };
        let mut features = self.features.clone();
        features.sort();
        format!(
            "omniview:entitlement:v1|{}|{}|{}|{}|{}|{}",
            self.sub.trim(),
            tier_str,
            self.issued_at,
            self.expires_at,
            self.grace_until,
            features.join(",")
        )
        .into_bytes()
    }

    pub fn verify_with_key(&self, verifying_key: &VerifyingKey) -> Result<(), AppError> {
        if self.sub.trim().is_empty() || self.grace_until < self.expires_at {
            return Err(AppError::entitlement_required());
        }
        let sig_bytes = decode_hex_64(&self.signature)?;
        let signature = Signature::from_bytes(&sig_bytes);
        verifying_key
            .verify(&self.canonical_payload(), &signature)
            .map_err(|_| AppError::entitlement_required())
    }

    pub fn evaluate_at(&self, now_epoch_secs: u64) -> EntitlementStatus {
        if self.tier == EntitlementTier::Free {
            return EntitlementStatus {
                tier: EntitlementTier::Free,
                offline_grace_active: false,
            };
        }
        if now_epoch_secs <= self.expires_at {
            EntitlementStatus {
                tier: self.tier,
                offline_grace_active: false,
            }
        } else if now_epoch_secs <= self.grace_until {
            EntitlementStatus {
                tier: self.tier,
                offline_grace_active: true,
            }
        } else {
            EntitlementStatus {
                tier: EntitlementTier::Free,
                offline_grace_active: false,
            }
        }
    }
}

pub fn decode_hex_32(hex: &str) -> Result<[u8; 32], AppError> {
    let bytes = decode_hex_bytes(hex, 32)?;
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&bytes);
    Ok(arr)
}

pub fn decode_hex_64(hex: &str) -> Result<[u8; 64], AppError> {
    let bytes = decode_hex_bytes(hex, 64)?;
    let mut arr = [0u8; 64];
    arr.copy_from_slice(&bytes);
    Ok(arr)
}

fn decode_hex_bytes(hex: &str, expected_len: usize) -> Result<Vec<u8>, AppError> {
    let trimmed = hex.trim();
    if trimmed.len() != expected_len * 2 || !trimmed.is_ascii() {
        return Err(AppError::entitlement_required());
    }
    let mut out = Vec::with_capacity(expected_len);
    for pair in trimmed.as_bytes().as_chunks::<2>().0 {
        let hi = hex_nibble(pair[0])?;
        let lo = hex_nibble(pair[1])?;
        out.push((hi << 4) | lo);
    }
    Ok(out)
}

fn hex_nibble(b: u8) -> Result<u8, AppError> {
    match b {
        b'0'..=b'9' => Ok(b - b'0'),
        b'a'..=b'f' => Ok(b - b'a' + 10),
        b'A'..=b'F' => Ok(b - b'A' + 10),
        _ => Err(AppError::entitlement_required()),
    }
}
