//! Audience expressions: parse and evaluate with Roaring bitmaps.
//! Port of `engine/audience_engine/query.py`; behaviour must stay identical.
//!
//! `geo.state=OH AND ("intent.Home>Solar Energy" OR household.is_home_owner=true) AND NOT x`
//! AND binds tighter than OR; `A AND NOT B` is a difference; bare `NOT B` = everyone except B.

use roaring::RoaringBitmap;
use std::collections::BTreeSet;
use std::fmt;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Node {
    Ref(String),
    Not(Box<Node>),
    And(Vec<Node>),
    Or(Vec<Node>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExpressionError(pub String);

impl fmt::Display for ExpressionError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for ExpressionError {}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Tok {
    LParen,
    RParen,
    And,
    Or,
    Not,
    Ref(String),
}

fn tokenize(text: &str) -> Result<Vec<Tok>, ExpressionError> {
    let chars: Vec<char> = text.trim().chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
        } else if c == '(' {
            out.push(Tok::LParen);
            i += 1;
        } else if c == ')' {
            out.push(Tok::RParen);
            i += 1;
        } else if c == '"' {
            let mut s = String::new();
            i += 1;
            let mut closed = false;
            while i < chars.len() {
                if chars[i] == '\\' && i + 1 < chars.len() {
                    s.push(chars[i + 1]);
                    i += 2;
                } else if chars[i] == '"' {
                    closed = true;
                    i += 1;
                    break;
                } else {
                    s.push(chars[i]);
                    i += 1;
                }
            }
            if !closed {
                return Err(ExpressionError("A quote is not closed".into()));
            }
            out.push(Tok::Ref(s));
        } else {
            let start = i;
            while i < chars.len() && !chars[i].is_whitespace() && !"()\"".contains(chars[i]) {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            out.push(match word.to_ascii_uppercase().as_str() {
                "AND" => Tok::And,
                "OR" => Tok::Or,
                "NOT" => Tok::Not,
                _ => Tok::Ref(word),
            });
        }
    }
    Ok(out)
}

struct Parser {
    t: Vec<Tok>,
    i: usize,
}

impl Parser {
    fn peek(&self) -> Option<&Tok> {
        self.t.get(self.i)
    }
    fn expect(&mut self, want: Tok) -> Result<(), ExpressionError> {
        match self.t.get(self.i) {
            Some(t) if *t == want => {
                self.i += 1;
                Ok(())
            }
            Some(t) => Err(ExpressionError(format!("Expected {want:?}, found {t:?}"))),
            None => Err(ExpressionError("The expression ends too early".into())),
        }
    }
    fn expr(&mut self) -> Result<Node, ExpressionError> {
        let mut items = vec![self.term()?];
        while self.peek() == Some(&Tok::Or) {
            self.i += 1;
            items.push(self.term()?);
        }
        Ok(if items.len() == 1 { items.pop().unwrap() } else { Node::Or(items) })
    }
    fn term(&mut self) -> Result<Node, ExpressionError> {
        let mut items = vec![self.factor()?];
        while self.peek() == Some(&Tok::And) {
            self.i += 1;
            items.push(self.factor()?);
        }
        Ok(if items.len() == 1 { items.pop().unwrap() } else { Node::And(items) })
    }
    fn factor(&mut self) -> Result<Node, ExpressionError> {
        match self.peek().cloned() {
            Some(Tok::Not) => {
                self.i += 1;
                Ok(Node::Not(Box::new(self.factor()?)))
            }
            Some(Tok::LParen) => {
                self.i += 1;
                let n = self.expr()?;
                self.expect(Tok::RParen)?;
                Ok(n)
            }
            Some(Tok::Ref(s)) => {
                self.i += 1;
                Ok(Node::Ref(s))
            }
            Some(t) => Err(ExpressionError(format!("Unexpected {t:?}"))),
            None => Err(ExpressionError("Empty expression".into())),
        }
    }
}

pub fn parse(text: &str) -> Result<Node, ExpressionError> {
    let t = tokenize(text)?;
    if t.is_empty() {
        return Err(ExpressionError("Empty expression".into()));
    }
    let n = t.len();
    let mut p = Parser { t, i: 0 };
    let node = p.expr()?;
    if p.i != n {
        return Err(ExpressionError(format!("Unexpected {:?}", p.t[p.i])));
    }
    Ok(node)
}

pub fn refs(node: &Node) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    fn walk(n: &Node, out: &mut BTreeSet<String>) {
        match n {
            Node::Ref(s) => {
                out.insert(s.clone());
            }
            Node::Not(c) => walk(c, out),
            Node::And(cs) | Node::Or(cs) => cs.iter().for_each(|c| walk(c, out)),
        }
    }
    walk(node, &mut out);
    out
}

/// Evaluate to a new bitmap. `get` returns the bitmap for a trait code.
pub fn evaluate<G, U, E>(node: &Node, get: &mut G, universe: &U) -> Result<RoaringBitmap, E>
where
    G: FnMut(&str) -> Result<RoaringBitmap, E>,
    U: Fn() -> RoaringBitmap,
{
    Ok(match node {
        Node::Ref(code) => get(code)?,
        Node::Not(c) => universe() - evaluate(c, get, universe)?,
        Node::Or(cs) => {
            let mut out = RoaringBitmap::new();
            for c in cs {
                out |= evaluate(c, get, universe)?;
            }
            out
        }
        Node::And(cs) => {
            let mut pos = Vec::new();
            let mut neg = Vec::new();
            for c in cs {
                match c {
                    Node::Not(inner) => neg.push(inner.as_ref()),
                    other => pos.push(evaluate(other, get, universe)?),
                }
            }
            let mut out = if pos.is_empty() {
                universe()
            } else {
                pos.sort_by_key(|b| b.len());
                let mut it = pos.into_iter();
                let mut acc = it.next().unwrap();
                for b in it {
                    acc &= b;
                    if acc.is_empty() {
                        break;
                    }
                }
                acc
            };
            for c in neg {
                if !out.is_empty() {
                    out -= evaluate(c, get, universe)?;
                }
            }
            out
        }
    })
}

/// Plain-words rendering, identical to Python's `to_text`.
pub fn to_text(node: &Node) -> String {
    match node {
        Node::Ref(s) => s.clone(),
        Node::Not(c) => format!("NOT {}", to_text(c)),
        Node::And(cs) | Node::Or(cs) => {
            let joiner = if matches!(node, Node::And(_)) { " AND " } else { " OR " };
            cs.iter()
                .map(|c| match c {
                    Node::And(_) | Node::Or(_) => format!("({})", to_text(c)),
                    _ => to_text(c),
                })
                .collect::<Vec<_>>()
                .join(joiner)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn sets() -> HashMap<&'static str, RoaringBitmap> {
        let mut m = HashMap::new();
        m.insert("a", [1u32, 2, 3, 4].into_iter().collect());
        m.insert("b", [3u32, 4, 5].into_iter().collect());
        m.insert("c", [4u32, 9].into_iter().collect());
        m.insert("x y", [1u32, 9].into_iter().collect());
        m
    }

    fn ev(text: &str) -> Vec<u32> {
        let s = sets();
        let uni = || (0u32..10).collect::<RoaringBitmap>();
        let mut get = |c: &str| -> Result<RoaringBitmap, String> {
            s.get(c).cloned().ok_or_else(|| format!("unknown {c}"))
        };
        evaluate(&parse(text).unwrap(), &mut get, &uni).unwrap().iter().collect()
    }

    #[test]
    fn precedence() {
        assert_eq!(
            parse("a OR b AND c").unwrap(),
            Node::Or(vec![Node::Ref("a".into()), Node::And(vec![Node::Ref("b".into()), Node::Ref("c".into())])])
        );
        assert_eq!(ev("a OR b AND c"), vec![1, 2, 3, 4]);
    }

    #[test]
    fn parens_quotes_not() {
        assert_eq!(ev("(a OR b) AND \"x y\""), vec![1]);
        assert_eq!(ev("a AND NOT b"), vec![1, 2]);
        assert_eq!(ev("NOT a"), vec![0, 5, 6, 7, 8, 9]);
        assert_eq!(ev("NOT a AND NOT b"), vec![0, 6, 7, 8, 9]);
        assert_eq!(ev("a and not b"), vec![1, 2]);
    }

    #[test]
    fn errors() {
        for bad in ["", "a AND", "(a OR b", "a b", "AND a", ")", "\"open"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn text_rendering() {
        assert_eq!(to_text(&parse("a AND (b OR c) AND NOT x").unwrap()), "a AND (b OR c) AND NOT x");
    }
}
