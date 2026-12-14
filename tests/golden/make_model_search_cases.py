"""Search results with a drive's embedding model, for the Rust core to reproduce.

    python tests/golden/make_model_search_cases.py --drive DRIVE --out FILE [--passphrase P]
    AUD_MODEL_DRIVE=DRIVE AUD_MODEL_SEARCH_CASES=FILE cargo test --release --features db --test model_search

Runs every query of tests/search_eval/queries.json (and the answer key's searches) through
the Python engine with the drive's model, and records codes and scores. Used when trying a
real model, which is too large to commit; the stand-in model is covered by the answer key.
Synthetic drives only.
"""
import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "engine"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from audience_engine.store import AudienceStore  # noqa: E402


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--drive", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--passphrase", default=os.environ.get("AUD_PASSPHRASE", "golden test passphrase"))
    a = ap.parse_args(argv)
    from make_golden import SEARCHES
    queries = [(q["entity"], q["query"], False) for q in json.load(open(os.path.join(ROOT, "tests", "search_eval", "queries.json")))["queries"]]
    queries += list(SEARCHES)
    s = AudienceStore.open(a.drive, a.passphrase)
    try:
        if not s.meta.get("synthetic"):
            sys.exit("Refusing: this drive is not marked synthetic.")
        if s.embedder() is None:
            sys.exit("This drive has no usable model (build it with pipeline.py --model).")
        cases = []
        for entity, query, include_geo in queries:
            hits = s.search_traits(entity, query, limit=10, include_geo=include_geo)
            cases.append({"entity": entity, "query": query, "include_geo": include_geo,
                          "codes": [m.trait.code for m in hits], "scores": [m.score for m in hits]})
        model = s.meta["embedding_model"]
    finally:
        s.close()
    with open(a.out, "w", encoding="utf-8", newline="\n") as f:
        json.dump({"passphrase": a.passphrase, "model": model, "cases": cases}, f, ensure_ascii=False, indent=1)
    print(f"Wrote {len(cases)} searches with model {model['folder']} to {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
