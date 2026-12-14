"""Write tests/golden/embed_cases.json: stand-in model vectors that Rust must reproduce.

    python tests/golden/make_embed_cases.py           # write (needs onnxruntime)
    python tests/golden/make_embed_cases.py --check   # compare, within 1e-5
    python tests/golden/make_embed_cases.py --model DIR --out FILE   # any model (not committed)

Vectors come from engine/audience_engine/embedder.py (onnxruntime) on the stand-in model in
tests/fixtures/standin-model/. core/tests/embed.rs checks that the Rust embedder (tract)
gives the same vectors within 1e-5 per component. For another model, write its cases with
--model/--out and run the Rust test with AUD_EMBED_MODEL=DIR AUD_EMBED_CASES=FILE.
"""
import json
import os
import sys

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "engine"))
from audience_engine.embedder import Embedder  # noqa: E402

MODEL = os.path.join(ROOT, "tests", "fixtures", "standin-model")
OUT = os.path.join(ROOT, "tests", "golden", "embed_cases.json")
TOL = 1e-5
TEXTS = [
    ("query", "homeowners in Ohio interested in solar"),
    ("query", "people who own dogs & cats"),
    ("query", "VP-level executives at tech companies (Salesforce)"),
    ("query", "Café résumé naïve"),
    ("query", ""),
    ("query", "🐶"),
    ("query", " ".join(["solar"] * 200)),  # longer than max_len: truncated
    ("passage", "Researching solar panels intent home solar energy"),
    ("passage", "Home owner household is home owner true"),
    ("passage", "Ohio geo state oh"),
]


def cases(model=MODEL):
    e = Embedder(model)
    return [{"kind": k, "text": t, "vector": [float(x) for x in e.embed_one(t, k)]} for k, t in TEXTS]


def main(argv=None):
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--out", default=OUT)
    a = ap.parse_args(argv)
    check, out = a.check, a.out
    got = cases(a.model)
    if check:
        want = json.load(open(out, encoding="utf-8"))["cases"]
        worst = max(float(np.max(np.abs(np.array(g["vector"]) - np.array(w["vector"])))) for g, w in zip(got, want))
        ok = len(got) == len(want) and all(g["text"] == w["text"] for g, w in zip(got, want)) and worst <= TOL
        print(f"Embedding cases {'match' if ok else 'DIFFER'} (largest difference {worst:.2e}).")
        return 0 if ok else 1
    model = os.path.relpath(a.model, ROOT).replace(os.sep, "/") if a.model == MODEL else os.path.abspath(a.model)
    with open(out, "w", encoding="utf-8", newline="\n") as f:
        json.dump({"model": model, "tolerance": TOL, "cases": got}, f, ensure_ascii=False)
        f.write("\n")
    print(f"Wrote {len(got)} cases to {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
