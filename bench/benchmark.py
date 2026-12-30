"""Time the operations in SPEC.md "Performance targets" against a built drive.

    AUD_PASSPHRASE=... python bench/benchmark.py /path/to/AUDIENCE [--low-memory]

Run it on the real hardware (the SanDisk drive on the target computer) to get the numbers that
matter; results from other machines are only indicative.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "engine"))
from audience_engine.store import Audience, AudienceStore  # noqa: E402


def timed(fn):
    t0 = time.perf_counter(); out = fn(); return out, time.perf_counter() - t0


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("drive"); ap.add_argument("--low-memory", action="store_true")
    a = ap.parse_args(argv)
    pw = os.environ["AUD_PASSPHRASE"]
    res = {}
    store, res["unlock_and_open_s"] = timed(lambda: AudienceStore.open(a.drive, pw, low_memory=True if a.low_memory else None))
    idx = store.index["person"]
    big = sorted((t for t in idx.traits if t.domain != "geo"), key=lambda t: -t.size)
    five = " AND ".join(f'"{t.code}"' for t in [big[0], big[3], big[6]]) + ' AND (geo.state=CA OR geo.state=TX)'
    aud5 = Audience("person", five)
    n, res["first_count_cold_s"] = timed(lambda: store.count(aud5))
    _, res["count_5_traits_warm_s"] = timed(lambda: store.count(aud5))
    res["count_5_traits_rows"] = n
    emp = Audience("person", "employment.job_level=Director OR employment.job_level=VP", "techstack.Salesforce OR techstack.HubSpot")
    store.count(emp)
    m, res["count_people_at_business_warm_s"] = timed(lambda: store.count(emp))
    res["people_at_business_rows"] = m
    _, res["preview_100_s"] = timed(lambda: store.preview(aud5, limit=100))
    wide = Audience("person", f'"{big[0].code}"')
    res["wide_audience_rows"] = store.count(wide)
    _, res["sort_wide_top_100_s"] = timed(lambda: store.preview(wide, limit=100, sort="last_name"))
    exp_aud = Audience("person", f'"{big[1].code}" AND "{big[0].code}"')
    with tempfile.TemporaryDirectory() as d:
        r, res["export_s"] = timed(lambda: store.export(exp_aud, path=os.path.join(d, "x.csv")))
    res["export_rows"] = r["rows"]
    res["low_memory_mode"] = store.low_memory
    res["people"], res["businesses"] = store.n["person"], store.n["business"]
    store.close()
    print(json.dumps({k: round(v, 3) if isinstance(v, float) else v for k, v in res.items()}, indent=2))


if __name__ == "__main__":
    main()
