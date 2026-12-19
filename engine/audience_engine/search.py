"""Plain-words trait search, fully offline.

Today this is keyword scoring (token match + prefix match + a few synonyms + state names),
weighted by how rare each word is across the catalog. SPEC.md also calls for a bundled
embedding model: when trait embeddings are present and an `embed` function is supplied,
`TraitIndex.search` blends cosine similarity into the score. Nothing is ever added to an
audience automatically; these are suggestions the user picks from.
"""
from __future__ import annotations

import bisect
import json
import math
import os
import re
from collections import Counter
from dataclasses import dataclass
from typing import Callable, Optional

import numpy as np

WORD = re.compile(r"[a-z0-9]+")
STOP = {"the", "a", "an", "of", "in", "and", "or", "for", "to", "who", "with", "people", "that",
        "are", "is", "on", "at", "by"}
# Everyday words -> words trait labels use. Shared with the Rust core (compiled in there).
THESAURUS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "thesaurus.json")
with open(THESAURUS_FILE, encoding="utf-8") as _f:
    SYNONYMS: dict[str, list[str]] = json.load(_f)["words"]
# A query word that matches nothing is compared with the catalog's words: within 1 edit
# (words of 4-7 letters) or 2 (8 or more), same first letter. Such matches count at this weight.
TYPO_WEIGHT = 0.6
STATE_NAMES = {
    "alabama": "AL", "alaska": "AK", "arizona": "AZ", "arkansas": "AR", "california": "CA",
    "colorado": "CO", "connecticut": "CT", "delaware": "DE", "florida": "FL", "georgia": "GA",
    "hawaii": "HI", "idaho": "ID", "illinois": "IL", "indiana": "IN", "iowa": "IA",
    "kansas": "KS", "kentucky": "KY", "louisiana": "LA", "maine": "ME", "maryland": "MD",
    "massachusetts": "MA", "michigan": "MI", "minnesota": "MN", "mississippi": "MS",
    "missouri": "MO", "montana": "MT", "nebraska": "NE", "nevada": "NV", "ohio": "OH",
    "oklahoma": "OK", "oregon": "OR", "pennsylvania": "PA", "tennessee": "TN", "texas": "TX",
    "utah": "UT", "vermont": "VT", "virginia": "VA", "washington": "WA", "wisconsin": "WI",
    "wyoming": "WY", "district of columbia": "DC", "new hampshire": "NH", "new jersey": "NJ",
    "new mexico": "NM", "new york": "NY", "north carolina": "NC", "north dakota": "ND",
    "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", "west virginia": "WV",
}


@dataclass
class Trait:
    trait_id: int
    code: str
    domain: str
    name: str
    value: str
    label: str
    description: str
    availability_note: Optional[str]
    size: int
    search_text: str


@dataclass
class Match:
    trait: Trait
    score: float


def stem(w: str) -> str:
    """Very light plural folding: 'owners' -> 'owner', 'vehicles' -> 'vehicle'."""
    if len(w) > 4 and w.endswith("ies"):
        return w[:-3] + "y"
    if len(w) > 3 and w.endswith("s") and not w.endswith("ss"):
        return w[:-1]
    return w


def edit_distance(a: str, b: str, limit: int) -> int:
    """Levenshtein distance between a and b, or limit + 1 once it is known to be larger."""
    if abs(len(a) - len(b)) > limit:
        return limit + 1
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i] + [0] * len(b)
        for j, cb in enumerate(b, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb))
        if min(cur) > limit:
            return limit + 1
        prev = cur
    return prev[-1]


def words(text: str):
    return [stem(w) for w in WORD.findall(text.lower()) if w not in STOP]


class TraitIndex:
    def __init__(self, traits: list[Trait], embeddings: Optional[np.ndarray] = None):
        self.traits = traits
        self.by_code = {t.code: t for t in traits}
        self.by_id = {t.trait_id: t for t in traits}
        self.tokens = [set(words(t.search_text)) for t in traits]
        df = Counter(w for toks in self.tokens for w in toks)
        n = max(len(traits), 1)
        self.idf = {w: math.log(1 + n / c) for w, c in df.items()}
        self.vocab = sorted(df)
        # One row per trait (zeros where a trait has no vector, e.g. places). float64, so the
        # similarities are the same in the Rust port to well below the 0.001 score rounding.
        self.embeddings = None if embeddings is None else np.asarray(embeddings, dtype=np.float64)

    def _expand(self, query: str):
        q = query.lower()
        geo = []
        # Longest names first, so "west virginia" is not read as "virginia".
        for name, code in sorted(STATE_NAMES.items(), key=lambda kv: (-len(kv[0]), kv[0])):
            if re.search(rf"\b{name}\b", q):
                geo.append(f"geo.state={code}")
                q = re.sub(rf"\b{name}\b", " ", q)
        toks: list[tuple[str, float]] = []
        for raw in WORD.findall(q):
            if raw in STOP:
                continue
            st = stem(raw)
            syn = SYNONYMS.get(raw, SYNONYMS.get(st))
            toks.append((st, 1.0))
            toks.extend((stem(x), 1.0) for x in syn or [])
            if syn is None:
                toks.extend((v, TYPO_WEIGHT) for v in self.near(st))
        return toks, geo, q.strip()

    def near(self, w: str) -> list[str]:
        """Catalog words a mistyped query word probably meant: none when the word is known
        (or begins a known word); else those within 1 edit (4-7 letters) or 2 (8 or more)
        with the same first letter, A-Z. Words with digits never match this way."""
        # Letters only: a number one digit off (a ZIP, a code) is another place, not a typo.
        if len(w) < 4 or not w.isalpha() or w in self.idf:
            return []
        vocab = self.vocab  # sorted, so a prefix and a first letter are each one contiguous run
        i = bisect.bisect_left(vocab, w)
        if i < len(vocab) and vocab[i].startswith(w):
            return []
        limit = 1 if len(w) <= 7 else 2
        lo = bisect.bisect_left(vocab, w[0])
        hi = bisect.bisect_left(vocab, chr(ord(w[0]) + 1))
        return [v for v in vocab[lo:hi]
                if abs(len(v) - len(w)) <= limit and edit_distance(w, v, limit) <= limit]

    def search(self, query: str, limit: int = 15, include_geo: bool = True,
               embed: Optional[Callable[[str], np.ndarray]] = None) -> list[Match]:
        if query in self.by_code:
            return [Match(self.by_code[query], 100.0)]
        toks, geo_codes, phrase = self._expand(query)
        scores = np.zeros(len(self.traits))
        for i, (t, ttoks) in enumerate(zip(self.traits, self.tokens)):
            if t.domain == "geo" and not include_geo:
                continue
            s = 0.0
            for w, wt in toks:
                if w in ttoks:
                    s += wt * self.idf.get(w, 1.0)
                elif len(w) >= 3 and any(x.startswith(w) for x in ttoks):
                    s += 0.5 * wt * self.idf.get(w, 1.0)
            if phrase and len(phrase) > 3 and phrase in t.search_text:
                s += 3.0
            if t.domain == "geo":
                s *= 0.3  # places are matched by name below; keep loose geo hits low
            scores[i] = s
        if embed is not None and self.embeddings is not None:
            v = np.asarray(embed(query), dtype=np.float64)
            sims = self.embeddings @ (v / (float(np.sqrt(np.sum(v * v))) or 1.0))
            scores = scores + 4.0 * np.clip(sims, 0, None)
        for code in geo_codes:
            t = self.by_code.get(code)
            if t is not None:
                scores[self.traits.index(t)] += 50.0
        order = np.argsort(-scores, kind="stable")
        out = []
        for i in order[: limit * 3]:
            if scores[i] <= 0:
                break
            out.append(Match(self.traits[i], float(scores[i])))
        # Tie-break on score rounded to 3 places (same formula in the Rust port), then size.
        out.sort(key=lambda m: (-math.floor(m.score * 1000 + 0.5), -m.trait.size))
        return out[:limit]

    # ---- browsing the catalog by category (the UI's "All categories"); places have their own picker
    BROWSE_SORTS = ("size", "label")
    BROWSE_MAX = 500

    def categories(self) -> list[dict]:
        """Every category (domain) but geography, A-Z, with its trait count and its groups
        (trait `name`s, A-Z) and theirs."""
        doms: dict[str, Counter] = {}
        for t in self.traits:
            if t.domain != "geo":
                doms.setdefault(t.domain, Counter())[t.name] += 1
        return [{"domain": d, "traits": sum(c.values()),
                 "names": [{"name": n, "traits": c[n]} for n in sorted(c)]}
                for d, c in sorted(doms.items())]

    def browse(self, domain: str, name: Optional[str] = None, filter: str = "", sort: str = "size",
               offset: int = 0, limit: int = 100) -> tuple[int, list[Trait]]:
        """Traits of one category (and optionally one group), every word of `filter` found in
        the label or code (lower case), largest first ("size") or A-Z ("label"). Returns the
        number that match and the page asked for."""
        if domain == "geo" or not any(t.domain == domain for t in self.traits):
            raise ValueError(f"Unknown category: {domain}")
        if sort not in self.BROWSE_SORTS:
            raise ValueError(f"sort must be one of {self.BROWSE_SORTS}")
        if offset < 0 or not 1 <= limit <= self.BROWSE_MAX:
            raise ValueError(f"offset must be 0 or more and limit 1 to {self.BROWSE_MAX}")
        words_ = filter.lower().split()
        hits = [t for t in self.traits if t.domain == domain and (name is None or t.name == name)
                and all(w in (t.label + " " + t.code).lower() for w in words_)]
        hits.sort(key=(lambda t: (-t.size, t.code)) if sort == "size" else (lambda t: (t.label.lower(), t.code)))
        return len(hits), hits[offset:offset + limit]
