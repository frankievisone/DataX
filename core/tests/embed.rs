//! The Rust embedder (tract) must give the vectors Python (onnxruntime) wrote to
//! tests/golden/embed_cases.json for the stand-in model, within the stated tolerance.
//! Another model: AUD_EMBED_MODEL=<model dir> AUD_EMBED_CASES=<cases written by
//! tests/golden/make_embed_cases.py --model DIR --out FILE>.
#![cfg(feature = "embed")]

use std::path::PathBuf;

use audience_core::embed::{find_model_dir, Embedder, Kind};
use serde_json::Value;

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

#[test]
fn matches_python_vectors() {
    let (model, cases) = match (std::env::var_os("AUD_EMBED_MODEL"), std::env::var_os("AUD_EMBED_CASES")) {
        (Some(m), Some(c)) => (PathBuf::from(m), PathBuf::from(c)),
        _ => (root().join("tests/fixtures/standin-model"), root().join("tests/golden/embed_cases.json")),
    };
    let e = Embedder::load(&model).unwrap();
    let cases: Value = serde_json::from_str(&std::fs::read_to_string(cases).unwrap()).unwrap();
    let tol = cases["tolerance"].as_f64().unwrap();
    let mut worst = 0f64;
    for c in cases["cases"].as_array().unwrap() {
        let kind = if c["kind"] == "query" { Kind::Query } else { Kind::Passage };
        let text = c["text"].as_str().unwrap();
        let got = e.embed_one(text, kind).unwrap();
        let want: Vec<f64> = c["vector"].as_array().unwrap().iter().map(|x| x.as_f64().unwrap()).collect();
        assert_eq!(got.len(), want.len(), "{text:?}");
        for (g, w) in got.iter().zip(&want) {
            worst = worst.max((*g as f64 - w).abs());
        }
        let norm: f64 = got.iter().map(|x| (*x as f64) * (*x as f64)).sum::<f64>().sqrt();
        assert!((norm - 1.0).abs() < 1e-5, "not normalized for {text:?}");
    }
    eprintln!("largest difference from Python: {worst:.2e}");
    assert!(worst <= tol, "largest difference {worst:.2e} > {tol:.0e}");
}

#[test]
fn finds_model_folder_and_rejects_bad_config() {
    let fixtures = root().join("tests/fixtures");
    assert_eq!(find_model_dir(&fixtures), Some(fixtures.join("standin-model")));
    assert_eq!(find_model_dir(&fixtures.join("does-not-exist")), None);
    let tmp = std::env::temp_dir().join(format!("aud-embed-{}", std::process::id()));
    std::fs::create_dir_all(&tmp).unwrap();
    std::fs::write(tmp.join("embedder.json"), r#"{"format": 2, "dim": 4, "inputs": {"input_ids": "a", "attention_mask": "b"}}"#).unwrap();
    assert!(Embedder::load(&tmp).err().unwrap().contains("format"));
    let _ = std::fs::remove_dir_all(&tmp);
}
