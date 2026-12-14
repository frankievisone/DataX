//! BERT-style WordPiece tokenizer (uncased): port of `engine/audience_engine/tokenizer.py`.
//!
//! The offline embedding model (Phase 3c) reads token ids. Trait embeddings are computed by
//! the Python build pipeline and query embeddings by this code in the app, so both must
//! produce the same ids for the same text. `tests/tokenizer.rs` checks every case in
//! `tests/golden/tokenizer_cases.json`, which Python writes; the Python suite also checks
//! those cases against the Hugging Face `tokenizers` library when it is installed.
//!
//! Character classes come from Unicode tables (crate `unicode-general-category`, Unicode
//! 16) where Python uses `unicodedata` (Unicode 15 in Python 3.12). The two can differ only
//! on characters added to Unicode after 15.0, which trait labels and searches don't use.

use std::collections::HashMap;
use std::path::Path;

use unicode_general_category::get_general_category;
use unicode_normalization::UnicodeNormalization;

pub const MAX_CHARS_PER_WORD: usize = 100;

const CJK_RANGES: [(u32, u32); 8] = [
    (0x4E00, 0x9FFF),
    (0x3400, 0x4DBF),
    (0x20000, 0x2A6DF),
    (0x2A700, 0x2B73F),
    (0x2B740, 0x2B81F),
    (0x2B820, 0x2CEAF),
    (0xF900, 0xFAFF),
    (0x2F800, 0x2FA1F),
];

fn category(c: char) -> &'static str {
    get_general_category(c).abbreviation()
}

fn is_whitespace(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r') || category(c) == "Zs"
}

fn is_control(c: char) -> bool {
    if matches!(c, '\t' | '\n' | '\r') {
        return false;
    }
    category(c).starts_with('C')
}

fn is_punctuation(c: char) -> bool {
    let cp = c as u32;
    if (33..=47).contains(&cp) || (58..=64).contains(&cp) || (91..=96).contains(&cp) || (123..=126).contains(&cp) {
        return true;
    }
    category(c).starts_with('P')
}

fn is_cjk(c: char) -> bool {
    let cp = c as u32;
    CJK_RANGES.iter().any(|&(lo, hi)| lo <= cp && cp <= hi)
}

/// Python's `str.split()` with no argument: what counts as whitespace there. After the
/// cleaning step only spaces, U+2028 and U+2029 can remain, but keep the full rule.
fn is_py_split_space(c: char) -> bool {
    c.is_whitespace() || matches!(c, '\u{1c}'..='\u{1f}')
}

/// Words and punctuation, lower-cased, without accents (same steps as Python).
pub fn basic_tokenize(text: &str) -> Vec<String> {
    let mut cleaned = String::with_capacity(text.len());
    for c in text.chars() {
        let cp = c as u32;
        if cp == 0 || cp == 0xFFFD || is_control(c) {
            continue;
        }
        if is_whitespace(c) {
            cleaned.push(' ');
        } else if is_cjk(c) {
            cleaned.push(' ');
            cleaned.push(c);
            cleaned.push(' ');
        } else {
            cleaned.push(c);
        }
    }
    let normalized: String = cleaned.nfc().collect();
    let mut words = Vec::new();
    for word in normalized.split(is_py_split_space).filter(|w| !w.is_empty()) {
        // One character at a time, like Python's per-character lower() (no final-sigma rule).
        let lower: String = word.chars().flat_map(char::to_lowercase).collect();
        let stripped: String = lower.nfd().filter(|&c| category(c) != "Mn").collect();
        let mut cur = String::new();
        for c in stripped.chars() {
            if is_punctuation(c) {
                if !cur.is_empty() {
                    words.push(std::mem::take(&mut cur));
                }
                words.push(c.to_string());
            } else {
                cur.push(c);
            }
        }
        if !cur.is_empty() {
            words.push(cur);
        }
    }
    words
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Encoding {
    pub tokens: Vec<String>,
    pub ids: Vec<u32>,
}

pub struct WordPiece {
    vocab: HashMap<String, u32>,
    unk: String,
    cls: String,
    sep: String,
}

impl WordPiece {
    pub fn new(tokens: Vec<String>) -> Result<Self, String> {
        let mut vocab = HashMap::with_capacity(tokens.len());
        for (i, t) in tokens.into_iter().enumerate() {
            if vocab.insert(t, i as u32).is_some() {
                return Err("vocab.txt has duplicate tokens".into());
            }
        }
        for special in ["[UNK]", "[CLS]", "[SEP]"] {
            if !vocab.contains_key(special) {
                return Err(format!("vocab.txt has no {special} token"));
            }
        }
        Ok(WordPiece { vocab, unk: "[UNK]".into(), cls: "[CLS]".into(), sep: "[SEP]".into() })
    }

    /// One token per line; the line number is the id. Only the line ending is removed.
    pub fn from_file(path: &Path) -> Result<Self, String> {
        let text = std::fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
        let mut lines: Vec<String> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l).to_string()).collect();
        if text.ends_with('\n') {
            lines.pop(); // the final newline ends the last line; it doesn't start another
        }
        Self::new(lines)
    }

    pub fn id(&self, token: &str) -> Option<u32> {
        self.vocab.get(token).copied()
    }

    pub fn word_pieces(&self, word: &str) -> Vec<String> {
        let chars: Vec<char> = word.chars().collect();
        if chars.len() > MAX_CHARS_PER_WORD {
            return vec![self.unk.clone()];
        }
        let mut pieces = Vec::new();
        let mut start = 0;
        while start < chars.len() {
            let mut end = chars.len();
            let mut found = None;
            while start < end {
                let mut sub: String = chars[start..end].iter().collect();
                if start > 0 {
                    sub.insert_str(0, "##");
                }
                if self.vocab.contains_key(&sub) {
                    found = Some(sub);
                    break;
                }
                end -= 1;
            }
            match found {
                Some(p) => {
                    pieces.push(p);
                    start = end;
                }
                None => return vec![self.unk.clone()],
            }
        }
        pieces
    }

    pub fn tokenize(&self, text: &str) -> Vec<String> {
        basic_tokenize(text).iter().flat_map(|w| self.word_pieces(w)).collect()
    }

    /// `[CLS]` + tokens + `[SEP]`, at most `max_len` tokens in total.
    pub fn encode(&self, text: &str, max_len: usize) -> Result<Encoding, String> {
        if max_len < 2 {
            return Err("max_len must be at least 2".into());
        }
        let mut tokens = vec![self.cls.clone()];
        tokens.extend(self.tokenize(text).into_iter().take(max_len - 2));
        tokens.push(self.sep.clone());
        let ids = tokens.iter().map(|t| self.vocab[t]).collect();
        Ok(Encoding { tokens, ids })
    }
}
