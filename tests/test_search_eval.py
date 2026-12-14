"""Phase 3c evaluation set: keyword search must not get worse than its recorded baseline,
and an embedding model is only worth bundling if it beats it (bench/search_eval.py)."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "bench"))

KEYWORD_BASELINE = 0.618  # 34 of 55, December 2026, keyword search only


def test_keyword_search_baseline(store):
    import search_eval
    rate, ms, _ = search_eval.evaluate(store.index)
    assert rate >= KEYWORD_BASELINE - 1e-9
    assert ms < 100
