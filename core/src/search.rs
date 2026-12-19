//! Plain-words trait search. Port of `engine/audience_engine/search.py`; rankings must be
//! identical (checked by the "searches" section of tests/golden/answers.json).

use serde::Serialize;
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, Serialize)]
pub struct Trait {
    pub trait_id: i32,
    pub code: String,
    pub domain: String,
    pub name: String,
    pub value: String,
    pub label: String,
    pub description: String,
    pub availability_note: Option<String>,
    pub size: i64,
    #[serde(skip)]
    pub search_text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Match {
    #[serde(flatten)]
    pub trait_: Trait,
    pub score: f64,
}

const STOP: &[&str] = &[
    "the", "a", "an", "of", "in", "and", "or", "for", "to", "who", "with", "people", "that", "are", "is", "on", "at", "by",
];

/// Everyday words -> words trait labels use: the same file Python reads (thesaurus.json).
static THESAURUS: std::sync::OnceLock<HashMap<String, Vec<String>>> = std::sync::OnceLock::new();

fn synonyms(w: &str) -> Option<&'static Vec<String>> {
    THESAURUS
        .get_or_init(|| {
            let doc: serde_json::Value = serde_json::from_str(include_str!("../../engine/audience_engine/thesaurus.json"))
                .expect("thesaurus.json is valid JSON");
            doc["words"].as_object().expect("thesaurus.json has words").iter()
                .map(|(k, v)| (k.clone(), v.as_array().expect("a list").iter().map(|x| x.as_str().expect("a word").to_string()).collect()))
                .collect()
        })
        .get(w)
}

/// Weight of a catalog word matched by typo tolerance (Python `TYPO_WEIGHT`).
pub const TYPO_WEIGHT: f64 = 0.6;

/// Levenshtein distance between a and b (by characters), or limit + 1 once it is known to be
/// larger. Port of Python `edit_distance`.
pub fn edit_distance(a: &str, b: &str, limit: usize) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.len().abs_diff(b.len()) > limit {
        return limit + 1;
    }
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut cur = vec![0usize; b.len() + 1];
        cur[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            cur[j + 1] = (prev[j + 1] + 1).min(cur[j] + 1).min(prev[j] + usize::from(ca != cb));
        }
        if cur.iter().min().copied().unwrap_or(0) > limit {
            return limit + 1;
        }
        prev = cur;
    }
    prev[b.len()]
}

const STATE_NAMES: &[(&str, &str)] = &[
    ("alabama", "AL"), ("alaska", "AK"), ("arizona", "AZ"), ("arkansas", "AR"), ("california", "CA"),
    ("colorado", "CO"), ("connecticut", "CT"), ("delaware", "DE"), ("florida", "FL"), ("georgia", "GA"),
    ("hawaii", "HI"), ("idaho", "ID"), ("illinois", "IL"), ("indiana", "IN"), ("iowa", "IA"),
    ("kansas", "KS"), ("kentucky", "KY"), ("louisiana", "LA"), ("maine", "ME"), ("maryland", "MD"),
    ("massachusetts", "MA"), ("michigan", "MI"), ("minnesota", "MN"), ("mississippi", "MS"),
    ("missouri", "MO"), ("montana", "MT"), ("nebraska", "NE"), ("nevada", "NV"), ("ohio", "OH"),
    ("oklahoma", "OK"), ("oregon", "OR"), ("pennsylvania", "PA"), ("tennessee", "TN"), ("texas", "TX"),
    ("utah", "UT"), ("vermont", "VT"), ("virginia", "VA"), ("washington", "WA"), ("wisconsin", "WI"),
    ("wyoming", "WY"), ("district of columbia", "DC"), ("new hampshire", "NH"), ("new jersey", "NJ"),
    ("new mexico", "NM"), ("new york", "NY"), ("north carolina", "NC"), ("north dakota", "ND"),
    ("rhode island", "RI"), ("south carolina", "SC"), ("south dakota", "SD"), ("west virginia", "WV"),
];

/// Very light plural folding: 'owners' -> 'owner', 'categories' -> 'category'.
pub fn stem(w: &str) -> String {
    let n = w.chars().count();
    if n > 4 && w.ends_with("ies") {
        return format!("{}y", &w[..w.len() - 3]);
    }
    if n > 3 && w.ends_with('s') && !w.ends_with("ss") {
        return w[..w.len() - 1].to_string();
    }
    w.to_string()
}

/// Lowercase, split on anything that isn't a-z or 0-9 (same as Python's `[a-z0-9]+`).
fn raw_words(text: &str) -> Vec<String> {
    let lower = text.to_lowercase();
    let mut out = Vec::new();
    let mut cur = String::new();
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            cur.push(c);
        } else if !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

pub fn words(text: &str) -> Vec<String> {
    raw_words(text).into_iter().filter(|w| !STOP.contains(&w.as_str())).map(|w| stem(&w)).collect()
}

/// Replace whole-word occurrences of `name` in `q` with a space. Returns None if absent.
/// "Whole word" matches Python's `\b`: neighbours must not be [A-Za-z0-9_].
fn cut_word(q: &str, name: &str) -> Option<String> {
    let is_word = |c: char| c.is_alphanumeric() || c == '_';
    let mut found = false;
    let mut out = String::new();
    let mut rest = q;
    while let Some(pos) = rest.find(name) {
        let before = rest[..pos].chars().last();
        let after = rest[pos + name.len()..].chars().next();
        let ok = !before.is_some_and(is_word) && !after.is_some_and(is_word);
        out.push_str(&rest[..pos]);
        if ok {
            out.push(' ');
            found = true;
        } else {
            out.push_str(name);
        }
        rest = &rest[pos + name.len()..];
    }
    out.push_str(rest);
    found.then_some(out)
}

/// Most traits one `browse` page may return.
pub const BROWSE_MAX: usize = 500;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct CategoryName {
    pub name: String,
    pub traits: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Category {
    pub domain: String,
    pub traits: usize,
    pub names: Vec<CategoryName>,
}

pub struct TraitIndex {
    pub traits: Vec<Trait>,
    by_code: HashMap<String, usize>,
    tokens: Vec<HashSet<String>>,
    idf: HashMap<String, f64>,
    /// Every catalog word, sorted (Python `vocab`), for typo tolerance.
    vocab: Vec<String>,
    /// One row of `dim` values per trait (zeros for traits without a vector), f64 like the
    /// Python reference, so blended scores agree far below the 0.001 rounding.
    embeddings: Option<(usize, Vec<f64>)>,
}

impl TraitIndex {
    pub fn new(mut traits: Vec<Trait>) -> Self {
        traits.sort_by_key(|t| t.trait_id);
        let tokens: Vec<HashSet<String>> = traits.iter().map(|t| words(&t.search_text).into_iter().collect()).collect();
        let mut df: HashMap<String, usize> = HashMap::new();
        for toks in &tokens {
            for w in toks {
                *df.entry(w.clone()).or_default() += 1;
            }
        }
        let n = traits.len().max(1) as f64;
        let mut vocab: Vec<String> = df.keys().cloned().collect();
        vocab.sort();
        let idf = df.into_iter().map(|(w, c)| (w, (1.0 + n / c as f64).ln())).collect();
        let by_code = traits.iter().enumerate().map(|(i, t)| (t.code.clone(), i)).collect();
        TraitIndex { traits, by_code, tokens, idf, vocab, embeddings: None }
    }

    /// Attach trait vectors (by trait_id; a missing or empty vector counts as zeros).
    pub fn with_embeddings(mut self, dim: usize, by_id: &HashMap<i32, Vec<f32>>) -> Self {
        if dim == 0 {
            return self;
        }
        let mut flat = vec![0f64; self.traits.len() * dim];
        for (i, t) in self.traits.iter().enumerate() {
            if let Some(v) = by_id.get(&t.trait_id).filter(|v| v.len() == dim) {
                for (d, x) in v.iter().enumerate() {
                    flat[i * dim + d] = *x as f64;
                }
            }
        }
        self.embeddings = Some((dim, flat));
        self
    }

    pub fn has_embeddings(&self) -> bool {
        self.embeddings.is_some()
    }

    pub fn get(&self, code: &str) -> Option<&Trait> {
        self.by_code.get(code).map(|&i| &self.traits[i])
    }

    /// Catalog words a mistyped query word probably meant (Python `near`): none when the word
    /// is known or begins a known word; else those within 1 edit (4-7 letters) or 2 (8 or
    /// more) with the same first letter, A-Z.
    pub fn near(&self, w: &str) -> Vec<String> {
        let len = w.chars().count();
        // Letters only: a number one digit off (a ZIP, a code) is another place, not a typo.
        if len < 4 || !w.chars().all(|c| c.is_ascii_alphabetic()) || self.idf.contains_key(w) {
            return Vec::new();
        }
        // vocab is sorted (byte order = code point order, as in Python), so the words that
        // begin with w, and those with w's first letter, are each one contiguous run.
        let i = self.vocab.partition_point(|v| v.as_str() < w);
        if self.vocab.get(i).is_some_and(|v| v.starts_with(w)) {
            return Vec::new();
        }
        let limit = if len <= 7 { 1 } else { 2 };
        let first = &w[..w.chars().next().map_or(0, char::len_utf8)];
        let lo = self.vocab.partition_point(|v| v.as_str() < first);
        self.vocab[lo..].iter().take_while(|v| v.starts_with(first))
            .filter(|v| edit_distance(w, v, limit) <= limit).cloned().collect()
    }

    fn expand(&self, query: &str) -> (Vec<(String, f64)>, Vec<String>, String) {
        let mut q = query.to_lowercase();
        let mut geo = Vec::new();
        let mut names: Vec<&(&str, &str)> = STATE_NAMES.iter().collect();
        names.sort_by(|a, b| b.0.len().cmp(&a.0.len()).then(a.0.cmp(b.0)));
        for (name, code) in names {
            if let Some(cut) = cut_word(&q, name) {
                geo.push(format!("geo.state={code}"));
                q = cut;
            }
        }
        let mut toks = Vec::new();
        for raw in raw_words(&q) {
            if STOP.contains(&raw.as_str()) {
                continue;
            }
            let st = stem(&raw);
            let syn = synonyms(&raw).or_else(|| synonyms(&st));
            toks.push((st.clone(), 1.0));
            match syn {
                Some(list) => toks.extend(list.iter().map(|x| (stem(x), 1.0))),
                None => toks.extend(self.near(&st).into_iter().map(|v| (v, TYPO_WEIGHT))),
            }
        }
        (toks, geo, q.trim().to_string())
    }

    pub fn search(&self, query: &str, limit: usize, include_geo: bool) -> Vec<Match> {
        self.search_with(query, limit, include_geo, None)
    }

    /// `query_vec`: the query embedded with the drive's model, if any (Python `embed=`).
    pub fn search_with(&self, query: &str, limit: usize, include_geo: bool, query_vec: Option<&[f32]>) -> Vec<Match> {
        if let Some(t) = self.get(query) {
            return vec![Match { trait_: t.clone(), score: 100.0 }];
        }
        let (toks, geo_codes, phrase) = self.expand(query);
        let mut scores = vec![0.0f64; self.traits.len()];
        for (i, (t, ttoks)) in self.traits.iter().zip(&self.tokens).enumerate() {
            if t.domain == "geo" && !include_geo {
                continue;
            }
            let mut s = 0.0;
            for (w, wt) in &toks {
                let idf = self.idf.get(w).copied().unwrap_or(1.0);
                if ttoks.contains(w) {
                    s += wt * idf;
                } else if w.chars().count() >= 3 && ttoks.iter().any(|x| x.starts_with(w.as_str())) {
                    s += 0.5 * wt * idf;
                }
            }
            if !phrase.is_empty() && phrase.chars().count() > 3 && t.search_text.contains(&phrase) {
                s += 3.0;
            }
            if t.domain == "geo" {
                s *= 0.3;
            }
            scores[i] = s;
        }
        if let (Some(v), Some((dim, emb))) = (query_vec, &self.embeddings) {
            if v.len() == *dim {
                let norm = v.iter().map(|x| (*x as f64) * (*x as f64)).sum::<f64>().sqrt();
                let norm = if norm == 0.0 { 1.0 } else { norm };
                let u: Vec<f64> = v.iter().map(|x| *x as f64 / norm).collect();
                for (i, s) in scores.iter_mut().enumerate() {
                    let row = &emb[i * dim..(i + 1) * dim];
                    let sim: f64 = row.iter().zip(&u).map(|(a, b)| a * b).sum();
                    *s += 4.0 * sim.max(0.0);
                }
            }
        }
        for code in geo_codes {
            if let Some(&i) = self.by_code.get(&code) {
                scores[i] += 50.0;
            }
        }
        let mut order: Vec<usize> = (0..scores.len()).collect();
        order.sort_by(|&a, &b| scores[b].partial_cmp(&scores[a]).unwrap_or(std::cmp::Ordering::Equal));
        let mut out: Vec<Match> = Vec::new();
        for &i in order.iter().take(limit * 3) {
            if scores[i] <= 0.0 {
                break;
            }
            out.push(Match { trait_: self.traits[i].clone(), score: scores[i] });
        }
        let rounded = |s: f64| (s * 1000.0 + 0.5).floor() as i64;
        out.sort_by(|a, b| rounded(b.score).cmp(&rounded(a.score)).then(b.trait_.size.cmp(&a.trait_.size)));
        out.truncate(limit);
        out
    }

    /// Every category (domain) but geography, A-Z, with its trait count and groups (trait
    /// `name`s, A-Z). Port of Python `TraitIndex.categories`.
    pub fn categories(&self) -> Vec<Category> {
        let mut doms: std::collections::BTreeMap<&str, std::collections::BTreeMap<&str, usize>> = Default::default();
        for t in self.traits.iter().filter(|t| t.domain != "geo") {
            *doms.entry(&t.domain).or_default().entry(&t.name).or_default() += 1;
        }
        doms.into_iter()
            .map(|(d, names)| Category {
                domain: d.to_string(),
                traits: names.values().sum(),
                names: names.into_iter().map(|(n, c)| CategoryName { name: n.to_string(), traits: c }).collect(),
            })
            .collect()
    }

    /// One category's traits (optionally one group), every word of `filter` found in the
    /// lower-cased label + code, largest first ("size") or A-Z ("label"); the total that match
    /// and one page. Port of Python `TraitIndex.browse`.
    pub fn browse(&self, domain: &str, name: Option<&str>, filter: &str, sort: &str, offset: usize, limit: usize)
        -> Result<(usize, Vec<&Trait>), String> {
        if domain == "geo" || !self.traits.iter().any(|t| t.domain == domain) {
            return Err(format!("Unknown category: {domain}"));
        }
        if sort != "size" && sort != "label" {
            return Err("sort must be one of ('size', 'label')".into());
        }
        if !(1..=BROWSE_MAX).contains(&limit) {
            return Err(format!("offset must be 0 or more and limit 1 to {BROWSE_MAX}"));
        }
        let words: Vec<String> = filter.to_lowercase().split_whitespace().map(String::from).collect();
        let mut hits: Vec<&Trait> = self.traits.iter()
            .filter(|t| t.domain == domain && name.map_or(true, |n| t.name == n))
            .filter(|t| {
                let hay = format!("{} {}", t.label, t.code).to_lowercase();
                words.iter().all(|w| hay.contains(w.as_str()))
            })
            .collect();
        if sort == "size" {
            hits.sort_by(|a, b| b.size.cmp(&a.size).then_with(|| a.code.cmp(&b.code)));
        } else {
            hits.sort_by(|a, b| a.label.to_lowercase().cmp(&b.label.to_lowercase()).then_with(|| a.code.cmp(&b.code)));
        }
        let total = hits.len();
        Ok((total, hits.into_iter().skip(offset).take(limit).collect()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stems() {
        assert_eq!(stem("owners"), "owner");
        assert_eq!(stem("categories"), "category");
        assert_eq!(stem("class"), "class");
        assert_eq!(stem("bus"), "bus");
    }

    #[test]
    fn state_names_longest_first() {
        let idx = TraitIndex::new(vec![]);
        let (_, geo, rest) = idx.expand("people in west virginia and new york");
        assert_eq!(geo, vec!["geo.state=WV", "geo.state=NY"]);
        assert_eq!(rest, "people in   and");
        let (_, geo, _) = idx.expand("arkansas");
        assert_eq!(geo, vec!["geo.state=AR"]);
    }

    fn t(i: i32, code: &str, label: &str) -> Trait {
        let (d, rest) = code.split_once('.').unwrap();
        Trait { trait_id: i, code: code.into(), domain: d.into(), name: rest.into(), value: String::new(),
                label: label.into(), description: String::new(), availability_note: None, size: 100,
                search_text: format!("{label} {code}") }
    }

    #[test]
    fn typos_and_thesaurus() {
        assert_eq!(edit_distance("fishng", "fishing", 1), 1);
        assert_eq!(edit_distance("abc", "abcdef", 1), 2);
        let idx = TraitIndex::new(vec![
            t(1, "affinity.Outdoors>Fishing", "Fishing enthusiast"),
            t(2, "techstack.Salesforce", "Uses Salesforce"),
        ]);
        assert_eq!(idx.near("fishng"), vec!["fishing"]);
        assert!(idx.near("fishing").is_empty() && idx.near("fish").is_empty() && idx.near("gishing").is_empty());
        assert_eq!(idx.search("salesforse", 3, false)[0].trait_.code, "techstack.Salesforce");
        assert_eq!(idx.search("anglers", 3, false)[0].trait_.code, "affinity.Outdoors>Fishing");
        let exact = idx.search("fishing", 3, false)[0].score;
        let typo = idx.search("fishng", 3, false)[0].score;
        assert!((typo - TYPO_WEIGHT * exact).abs() < 1e-9);
        let zips = TraitIndex::new(vec![t(3, "geo.zip5=44109", "ZIP: 44109"), t(4, "geo.zip5=44119", "ZIP: 44119")]);
        assert!(zips.near("44199").is_empty() && zips.search("44199", 5, true).is_empty());
    }
}
