"""Phase 3c: measure plain-words trait search against tests/search_eval/queries.json.

    python bench/search_eval.py --drive /tmp/golden-drive [--passphrase ...] [--show-misses]

Prints the top-5 hit rate (a query is a hit when any trait a person would expect is among
the first five non-geographic suggestions) and the median search time. Run it before and
after adding the offline embedding model: the model is worth bundling only if the hit
rate goes up and search stays under 100 ms (docs/phase-plans.md, Phase 3c).
Synthetic drives only.
"""
import argparse
import json
import os
import statistics
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "engine"))

from audience_engine.store import AudienceStore  # noqa: E402

EVAL = os.path.join(ROOT, "tests", "search_eval", "queries.json")


def evaluate(index_by_entity, embed=None, k=None):
    """Returns (hit_rate, median_ms, misses). `index_by_entity` maps entity -> TraitIndex."""
    doc = json.load(open(EVAL))
    k = k or doc["k"]
    hits, times, misses = 0, [], []
    for q in doc["queries"]:
        idx = index_by_entity[q["entity"]]
        t0 = time.perf_counter()
        kwargs = {"embed": embed} if embed else {}
        got = [m.trait.code for m in idx.search(q["query"], limit=k, include_geo=False, **kwargs)]
        times.append((time.perf_counter() - t0) * 1000)
        if set(got) & set(q["expect"]):
            hits += 1
        else:
            misses.append((q["query"], q["expect"], got))
    return hits / len(doc["queries"]), statistics.median(times), misses


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--drive", required=True)
    ap.add_argument("--passphrase", default=os.environ.get("AUD_PASSPHRASE", "golden test passphrase"))
    ap.add_argument("--show-misses", action="store_true")
    a = ap.parse_args(argv)
    s = AudienceStore.open(a.drive, a.passphrase)
    try:
        if not s.meta.get("synthetic"):
            sys.exit("Refusing: this drive is not marked synthetic.")
        rate, ms, misses = evaluate(s.index)
    finally:
        s.close()
    print(f"top-5 hit rate: {rate:.1%}   median search: {ms:.2f} ms   misses: {len(misses)}")
    if a.show_misses:
        for q, want, got in misses:
            print(f"  MISS {q!r}: want one of {want}\n        got {got}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
