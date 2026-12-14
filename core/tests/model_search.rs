//! Search with a real embedding model must match Python, and stay fast.
//!
//!   python tests/golden/make_model_search_cases.py --drive DRIVE --out FILE
//!   AUD_MODEL_DRIVE=DRIVE AUD_MODEL_SEARCH_CASES=FILE cargo test --release --features db --test model_search -- --nocapture
//!
//! Skipped unless both are set (a real model is too large to commit; the stand-in model is
//! covered by the answer key in tests/golden.rs).
#![cfg(feature = "db")]

use audience_core::store::{Entity, Store};
use serde_json::Value;
use std::time::Instant;

#[test]
fn model_search_matches_python() {
    let (Ok(drive), Ok(cases)) = (std::env::var("AUD_MODEL_DRIVE"), std::env::var("AUD_MODEL_SEARCH_CASES")) else {
        eprintln!("AUD_MODEL_DRIVE / AUD_MODEL_SEARCH_CASES not set; skipping (see file header)");
        return;
    };
    let doc: Value = serde_json::from_str(&std::fs::read_to_string(cases).unwrap()).unwrap();
    let store = Store::open(&drive, doc["passphrase"].as_str().unwrap(), None).unwrap();
    let t = Instant::now();
    assert!(store.embedder().is_some(), "the drive's model did not load");
    eprintln!("model load: {:.0} ms", t.elapsed().as_secs_f64() * 1000.0);
    let (mut times, mut worst) = (Vec::new(), 0f64);
    for q in doc["cases"].as_array().unwrap() {
        let e = Entity::parse(q["entity"].as_str().unwrap()).unwrap();
        let query = q["query"].as_str().unwrap();
        let t = Instant::now();
        let hits = store.search_traits(e, query, 10, q["include_geo"].as_bool().unwrap());
        times.push(t.elapsed().as_secs_f64() * 1000.0);
        let codes: Vec<&str> = hits.iter().map(|m| m.trait_.code.as_str()).collect();
        let want: Vec<&str> = q["codes"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(codes, want, "search {query:?}");
        for (m, w) in hits.iter().zip(q["scores"].as_array().unwrap()) {
            worst = worst.max((m.score - w.as_f64().unwrap()).abs());
        }
    }
    times.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let median = times[times.len() / 2];
    let max = times[times.len() - 1];
    eprintln!("{} searches: median {median:.1} ms, slowest {max:.1} ms; largest score difference {worst:.1e}", times.len());
    assert!(worst < 1e-4, "scores differ from Python by {worst:.1e}");
    assert!(median < 100.0, "median search {median:.1} ms is over 100 ms");
}
