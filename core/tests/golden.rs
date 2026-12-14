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
    for q in answers["searches"].as_array().unwrap() {
        let e = Entity::parse(q["entity"].as_str().unwrap()).unwrap();
        let query = q["query"].as_str().unwrap();
        let hits = store.search_traits(e, query, 10, q["include_geo"].as_bool().unwrap());
        let codes: Vec<&str> = hits.iter().map(|m| m.trait_.code.as_str()).collect();
        let want: Vec<&str> = q["codes"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(codes, want, "search {query:?}");
        for (m, w) in hits.iter().zip(q["scores"].as_array().unwrap()) {
            assert!((m.score - w.as_f64().unwrap()).abs() < 1e-6, "search {query:?} score");
        }
    }
    for p in answers["places"].as_array().unwrap() {
        let e = Entity::parse(p["entity"].as_str().unwrap()).unwrap();
        let got: Vec<String> = store
            .list_places(e, p["level"].as_str().unwrap(), p["parent"].as_str())
            .unwrap()
            .into_iter()
            .map(|t| t.code)
            .collect();
        let want: Vec<String> = p["codes"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_string()).collect();
        assert_eq!(got, want, "places {p}");
    }
    // Full CSV exports must be byte-identical to Python's, also when written in small batches.
    use sha2::{Digest, Sha256};
    let dir = std::env::temp_dir().join(format!("aud-golden-{}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    for x in answers["exports"].as_array().unwrap() {
        let a = &answers["audiences"][x["audience_index"].as_u64().unwrap() as usize];
        let aud = Audience {
            entity: Entity::parse(a["entity"].as_str().unwrap()).unwrap(),
            expr: a["expr"].as_str().map(String::from),
            employer_expr: a["employer_expr"].as_str().map(String::from),
        };
        for batch in [100_000usize, 7] {
            let path = dir.join(format!("e{batch}.csv"));
            let mut calls = 0;
            let rows = store.export_batched(&aud, &path, 3, batch, |_, _| calls += 1).unwrap();
            assert_eq!(rows, x["rows"].as_u64().unwrap());
            assert!(calls >= 1);
            let digest = hex::encode(Sha256::digest(fs::read(&path).unwrap()));
            assert_eq!(digest, x["sha256"].as_str().unwrap(), "export {} batch {batch}", a["description"]);
        }
    }
    let _ = fs::remove_dir_all(&dir);
}
