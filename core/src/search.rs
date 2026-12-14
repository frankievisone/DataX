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

fn synonyms(w: &str) -> Option<&'static [&'static str]> {
    Some(match w {
        "homeowner" | "homeowners" => &["home", "owner", "owns"],
        "renter" | "renters" => &["rents", "renter"],
        "kids" => &["children"],
        "parents" => &["children"],
        "ev" | "evs" => &["electric", "vehicles"],
        "solar" => &["solar", "panels"],
        "conservative" => &["conservative"],
        "liberal" => &["public", "radio"],
        "christian" => &["christian"],
        "execs" | "executives" => &["c", "team", "vp", "director"],
        "decision" => &["director", "vp", "c", "team"],
        "owners" => &["owner"],
        _ => return None,
    })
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

pub struct TraitIndex {
    pub traits: Vec<Trait>,
    by_code: HashMap<String, usize>,
    tokens: Vec<HashSet<String>>,
    idf: HashMap<String, f64>,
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
        let idf = df.into_iter().map(|(w, c)| (w, (1.0 + n / c as f64).ln())).collect();
        let by_code = traits.iter().enumerate().map(|(i, t)| (t.code.clone(), i)).collect();
        TraitIndex { traits, by_code, tokens, idf }
    }

    pub fn get(&self, code: &str) -> Option<&Trait> {
        self.by_code.get(code).map(|&i| &self.traits[i])
    }

    fn expand(&self, query: &str) -> (Vec<String>, Vec<String>, String) {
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
            toks.push(st);
            if let Some(list) = syn {
                toks.extend(list.iter().map(|x| stem(x)));
            }
        }
        (toks, geo, q.trim().to_string())
    }

    pub fn search(&self, query: &str, limit: usize, include_geo: bool) -> Vec<Match> {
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
            for w in &toks {
                let idf = self.idf.get(w).copied().unwrap_or(1.0);
                if ttoks.contains(w) {
                    s += idf;
                } else if w.chars().count() >= 3 && ttoks.iter().any(|x| x.starts_with(w.as_str())) {
                    s += 0.5 * idf;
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
}
