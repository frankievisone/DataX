//! Cross-language compatibility: the Rust core must read what the Python side writes.
//! Fixtures come from `python tests/golden/make_fixtures.py`.

use audience_core::crypto::{decrypt_blob, derive_keys, encrypt_blob, random_nonce, KeyInfo};
use roaring::RoaringBitmap;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

fn fixture(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(name)
}

#[test]
fn argon2_keys_match_python() {
    let cases: Vec<Value> = serde_json::from_str(&fs::read_to_string(fixture("keys.json")).unwrap()).unwrap();
    assert!(cases.len() >= 2);
    for c in cases {
        let info: KeyInfo = serde_json::from_value(c["keyinfo"].clone()).unwrap();
        let keys = derive_keys(c["passphrase"].as_str().unwrap(), &info).unwrap();
        assert_eq!(keys.db_key_hex, c["db_key_hex"].as_str().unwrap(), "{}", c["name"]);
        assert_eq!(hex::encode(keys.optout_key), c["optout_key_hex"].as_str().unwrap(), "{}", c["name"]);
    }
}

#[test]
fn optout_file_written_by_python_decrypts() {
    let cases: Vec<Value> = serde_json::from_str(&fs::read_to_string(fixture("keys.json")).unwrap()).unwrap();
    let key: [u8; 32] = hex::decode(cases[0]["optout_key_hex"].as_str().unwrap()).unwrap().try_into().unwrap();
    let blob = fs::read(fixture("optouts.enc")).unwrap();
    let plain = decrypt_blob(&key, &blob).unwrap();
    let got: Value = serde_json::from_slice(&plain).unwrap();
    let want: Value = serde_json::from_str(&fs::read_to_string(fixture("optouts.json")).unwrap()).unwrap();
    assert_eq!(got, want);

    // Round trip in Rust, and a wrong key must fail.
    let again = encrypt_blob(&key, &plain, random_nonce());
    assert_eq!(decrypt_blob(&key, &again).unwrap(), plain);
    let mut wrong = key;
    wrong[0] ^= 1;
    assert!(decrypt_blob(&wrong, &blob).is_err());
}

#[test]
fn pyroaring_bitmaps_deserialize() {
    let meta: Value = serde_json::from_str(&fs::read_to_string(fixture("bitmaps.json")).unwrap()).unwrap();
    for (name, m) in meta.as_object().unwrap() {
        let bytes = fs::read(fixture(&format!("bitmap_{name}.bin"))).unwrap();
        let bm = RoaringBitmap::deserialize_from(&bytes[..]).unwrap();
        assert_eq!(bm.len(), m["cardinality"].as_u64().unwrap(), "{name}");
        let sum: u64 = bm.iter().map(u64::from).sum();
        assert_eq!(sum, m["sum"].as_u64().unwrap(), "{name}");
        let first: Vec<u64> = bm.iter().take(5).map(u64::from).collect();
        let want_first: Vec<u64> = m["first"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
        assert_eq!(first, want_first, "{name}");
    }
}

/// Shared with tests/test_builder.py and app/ui lib.test.ts: quote(code) parses back to code.
#[test]
fn awkward_trait_codes_round_trip() {
    use audience_core::query::{parse, Node};
    let cases: Value = serde_json::from_str(
        &fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden/ui_cases.json")).unwrap(),
    )
    .unwrap();
    for c in cases["codes"].as_array().unwrap() {
        let code = c["code"].as_str().unwrap();
        let expr = c["expr"].as_str().unwrap();
        assert_eq!(parse(expr).unwrap(), Node::Ref(code.to_string()), "{code:?}");
        let both = parse(&format!("x AND NOT {expr}")).unwrap();
        assert_eq!(
            both,
            Node::And(vec![Node::Ref("x".into()), Node::Not(Box::new(Node::Ref(code.to_string())))]),
            "{code:?}"
        );
    }
}

#[test]
fn wrapped_keys_written_by_python_open() {
    use audience_core::crypto::{rewrap, unlock_keys, CryptoError};
    let cases: Vec<Value> = serde_json::from_str(&fs::read_to_string(fixture("keys_wrapped.json")).unwrap()).unwrap();
    assert!(cases.len() >= 2);
    for c in &cases {
        let info: KeyInfo = serde_json::from_value(c["keyinfo"].clone()).unwrap();
        let keys = unlock_keys(c["passphrase"].as_str().unwrap(), &info).unwrap();
        assert_eq!(keys.db_key_hex, c["db_key_hex"].as_str().unwrap(), "{}", c["name"]);
        assert_eq!(hex::encode(keys.optout_key), c["optout_key_hex"].as_str().unwrap(), "{}", c["name"]);
        assert!(matches!(unlock_keys("not the passphrase", &info), Err(CryptoError::WrongPassphrase)));
        // Rust re-wraps byte for byte like Python, given the same salt and nonce.
        let mut salt = [0u8; 16];
        for (i, b) in salt.iter_mut().enumerate() {
            *b = 16 + i as u8;
        }
        let mut nonce = [0u8; 12];
        for (i, b) in nonce.iter_mut().enumerate() {
            *b = i as u8;
        }
        let again = rewrap(&keys, c["passphrase"].as_str().unwrap(), &info, Some(salt), Some(nonce)).unwrap();
        assert_eq!(serde_json::to_value(&again).unwrap(), c["keyinfo"], "{}", c["name"]);
    }
}
