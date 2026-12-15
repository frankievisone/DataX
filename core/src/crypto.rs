//! Passphrase -> keys, and the encrypted opt-out file.
//! Port of `engine/audience_engine/crypto.py`; the formats must stay byte-compatible.
//!
//! Argon2id(passphrase, salt from data/keyinfo.json) -> 64 bytes:
//!   0..32  -> DuckDB ENCRYPTION_KEY, as lowercase hex
//!   32..64 -> AES-256-GCM key for data/optouts.enc
//! optouts.enc = b"AUDOPT1" || nonce(12) || ciphertext+tag, with AAD = b"AUDOPT1".
//!
//! After a passphrase change, keyinfo.json also holds `wrapped_key_b64`: the same 64 key
//! bytes, encrypted with AES-256-GCM under bytes 0..32 of Argon2id(new passphrase, new
//! salt): base64(nonce(12) || ciphertext+tag), AAD = b"AUDKEY2". Nothing else is rewritten.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use base64::Engine;
use serde::{Deserialize, Serialize};

pub const MAGIC: &[u8] = b"AUDOPT1";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeyInfo {
    pub kdf: String,
    pub time_cost: u32,
    pub memory_cost_kib: u32,
    pub parallelism: u32,
    pub version: u32,
    pub salt_b64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_key_b64: Option<String>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct Keys {
    pub db_key_hex: String,
    pub optout_key: [u8; 32],
}

pub const WRAP_AAD: &[u8] = b"AUDKEY2";
pub const MIN_PASSPHRASE: usize = 12;

#[derive(Debug)]
pub enum CryptoError {
    Kdf(String),
    BadFile,
    Decrypt,
    /// A wrapped key did not open with this passphrase.
    WrongPassphrase,
}

impl std::fmt::Display for CryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CryptoError::Kdf(e) => write!(f, "key derivation failed: {e}"),
            CryptoError::BadFile => write!(f, "not an opt-out file"),
            CryptoError::Decrypt => write!(f, "could not decrypt (wrong passphrase or damaged file)"),
            CryptoError::WrongPassphrase => write!(f, "Wrong passphrase"),
        }
    }
}
impl std::error::Error for CryptoError {}

fn argon2_raw(passphrase: &str, info: &KeyInfo) -> Result<[u8; 64], CryptoError> {
    if passphrase.is_empty() {
        return Err(CryptoError::Kdf("passphrase is empty".into()));
    }
    if info.kdf != "argon2id" {
        return Err(CryptoError::Kdf(format!("unsupported kdf {}", info.kdf)));
    }
    let salt = base64::engine::general_purpose::STANDARD
        .decode(&info.salt_b64)
        .map_err(|e| CryptoError::Kdf(e.to_string()))?;
    let params = Params::new(info.memory_cost_kib, info.time_cost, info.parallelism, Some(64))
        .map_err(|e| CryptoError::Kdf(e.to_string()))?;
    let mut out = [0u8; 64];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(passphrase.as_bytes(), &salt, &mut out)
        .map_err(|e| CryptoError::Kdf(e.to_string()))?;
    Ok(out)
}

fn keys_of(raw: &[u8]) -> Keys {
    let mut optout_key = [0u8; 32];
    optout_key.copy_from_slice(&raw[32..64]);
    Keys { db_key_hex: hex::encode(&raw[..32]), optout_key }
}

/// Keys straight from the passphrase (a drive whose passphrase was never changed).
pub fn derive_keys(passphrase: &str, info: &KeyInfo) -> Result<Keys, CryptoError> {
    Ok(keys_of(&argon2_raw(passphrase, info)?))
}

/// The drive's keys from its passphrase, for either kind of keyinfo.json (Python `unlock_keys`).
pub fn unlock_keys(passphrase: &str, info: &KeyInfo) -> Result<Keys, CryptoError> {
    let Some(w) = &info.wrapped_key_b64 else { return derive_keys(passphrase, info) };
    let kek = argon2_raw(passphrase, info)?;
    let blob = base64::engine::general_purpose::STANDARD.decode(w).map_err(|_| CryptoError::BadFile)?;
    if blob.len() < 12 + 16 {
        return Err(CryptoError::BadFile);
    }
    let cipher = Aes256Gcm::new_from_slice(&kek[..32]).expect("32-byte key");
    let nonce: [u8; 12] = blob[..12].try_into().map_err(|_| CryptoError::BadFile)?;
    let raw = cipher
        .decrypt(&Nonce::from(nonce), Payload { msg: &blob[12..], aad: WRAP_AAD })
        .map_err(|_| CryptoError::WrongPassphrase)?;
    if raw.len() != 64 {
        return Err(CryptoError::WrongPassphrase);
    }
    Ok(keys_of(&raw))
}

/// Python `check_new_passphrase`: same rules, same messages.
pub fn check_new_passphrase(old: &str, new: &str) -> Result<(), String> {
    if new.chars().count() < MIN_PASSPHRASE {
        return Err(format!("Use at least {MIN_PASSPHRASE} characters for the new passphrase (several random words are best)"));
    }
    if new == old {
        return Err("The new passphrase is the same as the current one".into());
    }
    Ok(())
}

/// A new KeyInfo that opens the same keys with `new_passphrase` (same Argon2 settings,
/// new salt). `salt` and `nonce` are fixed only in tests.
pub fn rewrap(keys: &Keys, new_passphrase: &str, info: &KeyInfo, salt: Option<[u8; 16]>, nonce: Option<[u8; 12]>) -> Result<KeyInfo, CryptoError> {
    let salt = salt.unwrap_or_else(|| {
        let mut s = [0u8; 16];
        rand::fill(&mut s);
        s
    });
    let mut out = KeyInfo { wrapped_key_b64: None, salt_b64: base64::engine::general_purpose::STANDARD.encode(salt), ..info.clone() };
    let kek = argon2_raw(new_passphrase, &out)?;
    let nonce = nonce.unwrap_or_else(random_nonce);
    let mut raw = hex::decode(&keys.db_key_hex).map_err(|e| CryptoError::Kdf(e.to_string()))?;
    raw.extend_from_slice(&keys.optout_key);
    let ct = Aes256Gcm::new_from_slice(&kek[..32]).expect("32-byte key")
        .encrypt(&Nonce::from(nonce), Payload { msg: &raw, aad: WRAP_AAD })
        .expect("AES-GCM encryption cannot fail for in-memory buffers");
    let mut blob = nonce.to_vec();
    blob.extend_from_slice(&ct);
    out.wrapped_key_b64 = Some(base64::engine::general_purpose::STANDARD.encode(blob));
    Ok(out)
}

pub fn encrypt_blob(key: &[u8; 32], plaintext: &[u8], nonce: [u8; 12]) -> Vec<u8> {
    let cipher = Aes256Gcm::new(key.into());
    let ct = cipher
        .encrypt(&Nonce::from(nonce), Payload { msg: plaintext, aad: MAGIC })
        .expect("AES-GCM encryption cannot fail for in-memory buffers");
    let mut out = Vec::with_capacity(MAGIC.len() + 12 + ct.len());
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    out
}

pub fn decrypt_blob(key: &[u8; 32], blob: &[u8]) -> Result<Vec<u8>, CryptoError> {
    if blob.len() < MAGIC.len() + 12 + 16 || &blob[..MAGIC.len()] != MAGIC {
        return Err(CryptoError::BadFile);
    }
    let nonce: [u8; 12] = blob[MAGIC.len()..MAGIC.len() + 12].try_into().map_err(|_| CryptoError::BadFile)?;
    let cipher = Aes256Gcm::new(key.into());
    cipher
        .decrypt(&Nonce::from(nonce), Payload { msg: &blob[MAGIC.len() + 12..], aad: MAGIC })
        .map_err(|_| CryptoError::Decrypt)
}

/// A fresh random nonce for `encrypt_blob`.
pub fn random_nonce() -> [u8; 12] {
    let mut n = [0u8; 12];
    rand::fill(&mut n);
    n
}
