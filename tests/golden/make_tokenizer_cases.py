"""Write the tokenizer test vocabulary and cases that Rust must reproduce exactly.

    python tests/golden/make_tokenizer_cases.py          # write
    python tests/golden/make_tokenizer_cases.py --check  # fail if the files are out of date

tests/golden/tokenizer_vocab.txt is a small made-up vocabulary in the vocab.txt format of
BERT-style models (one token per line, the line number is the id). The real one comes with
the model chosen in Phase 3c. tests/golden/tokenizer_cases.json holds, for each text, the
tokens and ids from engine/audience_engine/tokenizer.py (the oracle) at two lengths.
"""
import json
import os
import string
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "engine"))
from audience_engine.tokenizer import WordPiece  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
VOCAB_PATH = os.path.join(HERE, "tokenizer_vocab.txt")
CASES_PATH = os.path.join(HERE, "tokenizer_cases.json")

WORDS = """the a of in and or for to who with people that are is on at by home owner owners homeowner
renter rent solar panel panels electric vehicle vehicles ohio pennsylvania texas new york state county
zip interest interested researching buy buying intent auto energy household income children kids parent
parents director vp c team executive executives decision maker job level function business businesses
employer salesforce tech stack small large company companies retail health care fitness golf travel
outdoors donor donors charity conservative liberal public radio cafe resume naive senior age over under
high low net worth credit card pet dog dogs cat cats owns own play un want ed ing ers er ly s es
σασ οδοσ σας ß straße ﬁne istanbul eclair""".split()
SUFFIXES = ["s", "es", "ing", "ed", "er", "ers", "ly", "able", "ment", "ness", "y"]
CJK = ["中", "国", "人"]

TEXTS = [
    "",
    "   ",
    "homeowners in Ohio interested in solar",
    "Homeowners in OHIO, interested in solar!",
    "people who own dogs & cats",
    "VP-level executives at tech companies (Salesforce)",
    "C-team decision makers",
    "renters under 35 with kids",
    "high net worth donors... to charity?",
    "Café résumé naïve",
    "éclair",  # e + combining acute: stripped to "eclair"
    "́",  # an accent on its own
    "tab\tnew\nline\rreturn",
    "zero​width and soft­hyphen",
    "nul\u0000char and replacement�char",
    "no break and em space",
    "line separator",
    "中国人 people",
    "emoji 🐶 dogs",
    "quotes “smart” and ‘single’ — dash",
    "unwanted playing played players",
    "zzzz qqqq",
    "x" * 101,
    "x" * 100,
    "ΣΑΣ ΟΔΟΣ",
    "İstanbul",
    "ß straße",
    "ﬁne ligature",
    "1,000,000+ income $150k",
    "a" * 3 + " " + " ".join(["solar"] * 200),
]


def vocab() -> list[str]:
    v = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]"]
    v += list(string.ascii_lowercase) + list(string.digits) + list(string.punctuation)
    v += ["##" + c for c in string.ascii_lowercase + string.digits]
    v += ["“", "”", "‘", "’", "—"] + CJK
    v += ["##" + s for s in SUFFIXES] + WORDS
    return list(dict.fromkeys(v))  # first occurrence wins, order kept


def cases(tok: WordPiece) -> list[dict]:
    out = []
    for t in TEXTS:
        row = {"text": t, "tokens": tok.tokenize(t)}
        for n in (16, 128):
            row[f"ids_{n}"] = tok.encode(t, max_len=n).ids
        out.append(row)
    return out


def main(argv=None) -> int:
    check = "--check" in (argv if argv is not None else sys.argv[1:])
    v = vocab()
    vocab_text = "".join(t + "\n" for t in v)
    tok = WordPiece(v)
    cases_text = json.dumps({"vocab": "tokenizer_vocab.txt", "cases": cases(tok)}, ensure_ascii=False, indent=1) + "\n"
    if check:
        ok = True
        for path, text in ((VOCAB_PATH, vocab_text), (CASES_PATH, cases_text)):
            if not os.path.exists(path) or open(path, encoding="utf-8").read() != text:
                print(f"Out of date: {os.path.relpath(path, ROOT)} (run without --check)")
                ok = False
        if ok:
            print("Tokenizer cases match.")
        return 0 if ok else 1
    with open(VOCAB_PATH, "w", encoding="utf-8", newline="\n") as f:
        f.write(vocab_text)
    with open(CASES_PATH, "w", encoding="utf-8", newline="\n") as f:
        f.write(cases_text)
    print(f"Wrote {len(v)} tokens and {len(TEXTS)} cases.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
