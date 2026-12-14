//! The Rust core must reproduce the answer key (tests/golden/answers.json) exactly.
//!
//! Build the reference drive first:
//!   python tests/golden/make_golden.py --check --keep /tmp/golden-drive
//! then:
//!   AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release --features db --test golden
#![cfg(feature = "db")]

use audience_core::store::{Audience, Entity, Store};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;

#[test]
fn answer_key_matches() {
    let Ok(drive) = std::env::var("AUD_GOLDEN_DRIVE") else {
        eprintln!("AUD_GOLDEN_DRIVE not set; skipping (see file header)");
        return;
    };
    let answers: Value = serde_json::from_str(
        &fs::read_to_string(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden/answers.json")).unwrap(),
    )
    .unwrap();
    let mut store = Store::open(&drive, answers["passphrase"].as_str().unwrap(), None).unwrap();
    for a in answers["audiences"].as_array().unwrap() {
        let aud = Audience {
            entity: Entity::parse(a["entity"].as_str().unwrap()).unwrap(),
            expr: a["expr"].as_str().map(String::from),
            employer_expr: a["employer_expr"].as_str().map(String::from),
        };
        let desc = a["description"].as_str().unwrap();
        assert_eq!(aud.describe().unwrap(), desc);
        let keys = store.resolve(&aud).unwrap();
        assert_eq!(keys.len(), a["count"].as_u64().unwrap(), "{desc}");
        let first: Vec<u64> = keys.iter().take(10).map(u64::from).collect();
        let want: Vec<u64> = a["first_keys"].as_array().unwrap().iter().map(|v| v.as_u64().unwrap()).collect();
        assert_eq!(first, want, "{desc}");
        let rows = store.preview(&aud, 3, 0, None, false, true).unwrap();
        let want_rows = a["first_rows"].as_array().unwrap();
        assert_eq!(rows.len(), want_rows.len(), "{desc}");
        for (got, want) in rows.iter().zip(want_rows) {
            for (k, v) in want.as_object().unwrap() {
                assert_eq!(got.get(k).unwrap_or(&Value::Null), v, "{desc}: column {k}");
            }
        }
    }
}
