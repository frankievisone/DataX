//! Passphrase -> keys, and the encrypted opt-out file.
//! Port of `engine/audience_engine/crypto.py`; the formats must stay byte-compatible.
//!
//! Argon2id(passphrase, salt from data/keyinfo.json) -> 64 bytes:
//!   0..32  -> DuckDB ENCRYPTION_KEY, as lowercase hex
//!   32..64 -> AES-256-GCM key for data/optouts.enc
//! optouts.enc = b"AUDOPT1" || nonce(12) || ciphertext+tag, with AAD = b"AUDOPT1".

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
}

pub struct Keys {
    pub db_key_hex: String,
    pub optout_key: [u8; 32],
}

#[derive(Debug)]
pub enum CryptoError {
    Kdf(String),
    BadFile,
    Decrypt,
}

impl std::fmt::Display for CryptoError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CryptoError::Kdf(e) => write!(f, "key derivation failed: {e}"),
            CryptoError::BadFile => write!(f, "not an opt-out file"),
            CryptoError::Decrypt => write!(f, "could not decrypt (wrong passphrase or damaged file)"),
        }
    }
}
impl std::error::Error for CryptoError {}

pub fn derive_keys(passphrase: &str, info: &KeyInfo) -> Result<Keys, CryptoError> {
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
    let mut optout_key = [0u8; 32];
    optout_key.copy_from_slice(&out[32..]);
    Ok(Keys { db_key_hex: hex::encode(&out[..32]), optout_key })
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
