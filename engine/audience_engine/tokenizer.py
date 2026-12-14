"""BERT-style WordPiece tokenizer (uncased), for the offline embedding model (Phase 3c).

Small sentence-embedding models (MiniLM, bge-small, e5-small and similar) read text as
WordPiece token ids from a `vocab.txt`. The app must compute the query embedding in Rust
exactly as the build pipeline computes trait embeddings in Python, so this file is the
reference and `core/src/tokenizer.rs` is its port; both are checked against
`tests/golden/tokenizer_cases.json`.

The algorithm follows the standard BERT tokenizer (`BasicTokenizer` + `WordpieceTokenizer`
with lower casing and accent stripping):

1. Clean: drop U+0000, U+FFFD and control/format characters (Unicode category C*, except
   tab, newline and carriage return); turn every whitespace character into a space.
2. Put spaces around CJK ideographs, so each is its own word.
3. NFC-normalize, split on whitespace.
4. Per word: lower-case (character by character), strip accents (NFD, drop category Mn), then split off every
   punctuation character (ASCII symbols and Unicode category P*) as its own word.
5. WordPiece each word: greedy longest match from the left, continuation pieces start with
   "##"; a word longer than 100 characters, or one that can't be covered, is [UNK].

`encode` adds [CLS] ... [SEP] and truncates to `max_len` tokens in total.
"""
from __future__ import annotations

import unicodedata
from dataclasses import dataclass

MAX_CHARS_PER_WORD = 100

_CJK_RANGES = (
    (0x4E00, 0x9FFF), (0x3400, 0x4DBF), (0x20000, 0x2A6DF), (0x2A700, 0x2B73F),
    (0x2B740, 0x2B81F), (0x2B820, 0x2CEAF), (0xF900, 0xFAFF), (0x2F800, 0x2FA1F),
)


def _is_whitespace(ch: str) -> bool:
    return ch in " \t\n\r" or unicodedata.category(ch) == "Zs"


def _is_control(ch: str) -> bool:
    if ch in "\t\n\r":
        return False
    return unicodedata.category(ch).startswith("C")


def _is_punctuation(ch: str) -> bool:
    cp = ord(ch)
    if 33 <= cp <= 47 or 58 <= cp <= 64 or 91 <= cp <= 96 or 123 <= cp <= 126:
        return True
    return unicodedata.category(ch).startswith("P")


def _is_cjk(cp: int) -> bool:
    return any(lo <= cp <= hi for lo, hi in _CJK_RANGES)


def basic_tokenize(text: str) -> list[str]:
    """Steps 1-4: words and punctuation, lower-cased, without accents."""
    out = []
    for ch in text:
        cp = ord(ch)
        if cp == 0 or cp == 0xFFFD or _is_control(ch):
            continue
        if _is_whitespace(ch):
            out.append(" ")
        elif _is_cjk(cp):
            out.append(f" {ch} ")
        else:
            out.append(ch)
    text = unicodedata.normalize("NFC", "".join(out))
    words: list[str] = []
    for word in text.split():
        # Lower-case one character at a time, like the Hugging Face tokenizers library and
        # Rust's char::to_lowercase (no word-final sigma rule: "ΟΔΟΣ" -> "οδοσ").
        lower = "".join(c.lower() for c in word)
        word = "".join(c for c in unicodedata.normalize("NFD", lower) if unicodedata.category(c) != "Mn")
        cur = []
        for ch in word:
            if _is_punctuation(ch):
                if cur:
                    words.append("".join(cur))
                    cur = []
                words.append(ch)
            else:
                cur.append(ch)
        if cur:
            words.append("".join(cur))
    # A word made only of accents is empty once they are stripped.
    return [w for w in words if w]


@dataclass
class Encoding:
    tokens: list[str]
    ids: list[int]


class WordPiece:
    def __init__(self, vocab: list[str], unk: str = "[UNK]", cls: str = "[CLS]", sep: str = "[SEP]"):
        self.vocab = {tok: i for i, tok in enumerate(vocab)}
        if len(self.vocab) != len(vocab):
            raise ValueError("vocab.txt has duplicate tokens")
        for special in (unk, cls, sep):
            if special not in self.vocab:
                raise ValueError(f"vocab.txt has no {special} token")
        self.unk, self.cls, self.sep = unk, cls, sep

    @classmethod
    def from_file(cls, path: str) -> "WordPiece":
        # One token per line; the line number is the id. Lines end at "\n" (a "\r" before it
        # is dropped too); the same rule as core/src/tokenizer.rs.
        with open(path, encoding="utf-8", newline="") as f:
            text = f.read()
        lines = [ln[:-1] if ln.endswith("\r") else ln for ln in text.split("\n")]
        if text.endswith("\n"):
            lines.pop()
        return cls(lines)

    def word_pieces(self, word: str) -> list[str]:
        chars = list(word)
        if len(chars) > MAX_CHARS_PER_WORD:
            return [self.unk]
        pieces, start = [], 0
        while start < len(chars):
            end, found = len(chars), None
            while start < end:
                sub = "".join(chars[start:end])
                if start > 0:
                    sub = "##" + sub
                if sub in self.vocab:
                    found = sub
                    break
                end -= 1
            if found is None:
                return [self.unk]
            pieces.append(found)
            start = end
        return pieces

    def tokenize(self, text: str) -> list[str]:
        return [p for w in basic_tokenize(text) for p in self.word_pieces(w)]

    def encode(self, text: str, max_len: int = 128) -> Encoding:
        if max_len < 2:
            raise ValueError("max_len must be at least 2")
        toks = [self.cls] + self.tokenize(text)[: max_len - 2] + [self.sep]
        return Encoding(toks, [self.vocab[t] for t in toks])
