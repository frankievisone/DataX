//! The WordPiece tokenizer must give exactly the tokens and ids Python wrote to
//! tests/golden/tokenizer_cases.json (python tests/golden/make_tokenizer_cases.py).

use std::path::PathBuf;

use audience_core::tokenizer::{basic_tokenize, WordPiece};
use serde_json::Value;

fn golden() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../tests/golden")
}

#[test]
fn matches_python_cases() {
    let tok = WordPiece::from_file(&golden().join("tokenizer_vocab.txt")).unwrap();
    let cases: Value = serde_json::from_str(&std::fs::read_to_string(golden().join("tokenizer_cases.json")).unwrap()).unwrap();
    let cases = cases["cases"].as_array().unwrap();
    assert!(cases.len() >= 30);
    for c in cases {
        let text = c["text"].as_str().unwrap();
        let tokens: Vec<String> = c["tokens"].as_array().unwrap().iter().map(|t| t.as_str().unwrap().to_string()).collect();
        assert_eq!(tok.tokenize(text), tokens, "tokens for {text:?}");
        for n in [16usize, 128] {
            let ids: Vec<u32> = c[format!("ids_{n}")].as_array().unwrap().iter().map(|v| v.as_u64().unwrap() as u32).collect();
            assert_eq!(tok.encode(text, n).unwrap().ids, ids, "ids_{n} for {text:?}");
        }
    }
}

#[test]
fn rules_and_errors() {
    assert_eq!(basic_tokenize("Café e\u{301}clair, OK!"), ["cafe", "eclair", ",", "ok", "!"]);
    assert_eq!(basic_tokenize("ΟΔΟΣ"), ["οδοσ"]);
    assert!(basic_tokenize("\u{301}").is_empty());
    let v = |xs: &[&str]| xs.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    assert!(WordPiece::new(v(&["[UNK]", "[CLS]"])).is_err());
    assert!(WordPiece::new(v(&["[UNK]", "[CLS]", "[SEP]", "a", "a"])).is_err());
    let tok = WordPiece::new(v(&["[UNK]", "[CLS]", "[SEP]", "a"])).unwrap();
    assert!(tok.encode("a", 1).is_err());
    assert_eq!(tok.encode("a a a", 3).unwrap().ids, [1, 3, 2]);
}
