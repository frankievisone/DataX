"""Write tests/golden/embed_cases.json: stand-in model vectors that Rust must reproduce.

    python tests/golden/make_embed_cases.py           # write (needs onnxruntime)
    python tests/golden/make_embed_cases.py --check   # compare, within 1e-5

Vectors come from engine/audience_engine/embedder.py (onnxruntime) on the stand-in model in
tests/fixtures/standin-model/. core/tests/embed.rs checks that the Rust embedder (tract)
gives the same vectors within 1e-5 per component.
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


def cases():
    e = Embedder(MODEL)
    return [{"kind": k, "text": t, "vector": [float(x) for x in e.embed_one(t, k)]} for k, t in TEXTS]


def main(argv=None):
    check = "--check" in (argv if argv is not None else sys.argv[1:])
    got = cases()
    if check:
        want = json.load(open(OUT, encoding="utf-8"))["cases"]
        worst = max(float(np.max(np.abs(np.array(g["vector"]) - np.array(w["vector"])))) for g, w in zip(got, want))
        ok = len(got) == len(want) and all(g["text"] == w["text"] for g, w in zip(got, want)) and worst <= TOL
        print(f"Embedding cases {'match' if ok else 'DIFFER'} (largest difference {worst:.2e}).")
        return 0 if ok else 1
    with open(OUT, "w", encoding="utf-8", newline="\n") as f:
        json.dump({"model": "tests/fixtures/standin-model", "tolerance": TOL, "cases": got}, f, ensure_ascii=False)
        f.write("\n")
    print(f"Wrote {len(got)} cases to {OUT}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
