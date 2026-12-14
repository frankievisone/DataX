"""Build the reference drive and record the answer key (tests/golden/answers.json).

The answer key lists fixed audiences with their exact counts and first rows. The Python
engine produced it; the Rust core and the desktop app must reproduce it exactly.

    python tests/golden/make_golden.py            # writes answers.json and builds the drive
    python tests/golden/make_golden.py --check    # rebuild and compare (used by pytest)

The drive is rebuilt from a fixed seed, so counts and keys are deterministic. Everything
is synthetic.
"""
import argparse
import json
import os
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
for p in ("engine", "build", "synth"):
    sys.path.insert(0, os.path.join(ROOT, p))

import generate  # noqa: E402
import pipeline  # noqa: E402
from audience_engine.store import Audience, AudienceStore  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
ANSWERS = os.path.join(HERE, "answers.json")
PASSPHRASE = "golden test passphrase"
GEN_ARGS = ["--people", "6000", "--businesses", "700", "--seed", "11", "--filler-traits", "40",
            "--suppress-rate", "0.01"]
BUILD_DATE = "2026-12-13"

AUDIENCES = [
    ("person", None, None),
    ("person", "geo.state=OH", None),
    ("person", "geo.state=OH AND household.is_home_owner=true", None),
    ("person", 'household.is_home_owner=true AND ("intent.Home>Solar Energy" OR "intent.Auto>Electric Vehicles")', None),
    ("person", '"affinity.Pets>Dog Owners" AND NOT "affinity.Pets>Cat Owners"', None),
    ("person", "NOT household.has_children_in_household=true", None),
    ("person", "religion.Christian", None),
    ("person", 'religion.Christian AND "affinity.News>Conservative Talk Radio"', None),
    ("person", "geo.state=TX AND religion.Christian", None),
    ("person", "employment.job_level=Director OR employment.job_level=VP", "techstack.Salesforce"),
    ("person", None, "industry.Software AND NOT geo.state=CA"),
    ("business", None, None),
    ("business", "techstack.Salesforce AND NOT industry.Software", None),
    ("business", "(techstack.AWS OR techstack.Shopify) AND geo.state=CA", None),
]


SEARCHES = [
    ("person", "homeowners in ohio interested in solar", True),
    ("person", "christian conservatives", True),
    ("person", "decision makers", True),
    ("person", "dog owners in west virginia and new york", True),
    ("person", "renters with kids", False),
    ("person", "electric vehicles", True),
    ("person", "household.is_home_owner=true", True),
    ("person", "zzzz nothing matches", True),
    ("business", "salesforce", True),
    ("business", "companies hiring engineers in california", True),
    ("business", "software", False),
]


PLACES = [("person", "state", None), ("person", "county", "OH"), ("person", "zip5", "CA"),
          ("business", "dma", "TX")]
EXPORTS = [2, 9, 12]  # indexes into AUDIENCES whose full CSV export is fingerprinted


def build(tmp):
    raw = os.path.join(tmp, "raw")
    out = os.path.join(tmp, "AUDIENCE")
    generate.main(GEN_ARGS + ["--out", raw])
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", raw, "--out", out, "--build-date", BUILD_DATE,
                   "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"])
    return out


def answers(drive):
    import shutil
    logs = os.path.join(drive, "logs", "exports.log")
    s = AudienceStore.open(drive, PASSPHRASE)
    out = []
    try:
        for entity, expr, emp in AUDIENCES:
            aud = Audience(entity, expr, emp)
            keys = s.resolve(aud)
            first = list(keys[:10]) if len(keys) else []
            rows = s.preview(aud, limit=3, reveal=True)
            out.append({"entity": entity, "expr": expr, "employer_expr": emp,
                        "description": aud.describe(), "count": len(keys),
                        "first_keys": [int(k) for k in first], "first_rows": rows})
        searches = []
        for entity, query, include_geo in SEARCHES:
            hits = s.index[entity].search(query, limit=10, include_geo=include_geo)
            searches.append({"entity": entity, "query": query, "include_geo": include_geo,
                             "codes": [m.trait.code for m in hits],
                             "scores": [round(m.score, 9) for m in hits]})
        places = []
        for entity, level, parent in PLACES:
            places.append({"entity": entity, "level": level, "parent": parent,
                           "codes": [t.code for t in s.list_places(entity, level, parent)]})
        exports = []
        import hashlib, tempfile as _tf
        for i in EXPORTS:
            entity, expr, emp = AUDIENCES[i]
            with _tf.TemporaryDirectory() as d:
                path = os.path.join(d, "x.csv")
                r = s.export(Audience(entity, expr, emp), path=path)
                with open(path, "rb") as f:
                    digest = hashlib.sha256(f.read()).hexdigest()
            exports.append({"audience_index": i, "rows": r["rows"], "sha256": digest})
    finally:
        s.close()
    return {"generator_args": GEN_ARGS, "build_date": BUILD_DATE, "passphrase": PASSPHRASE,
            "audiences": out, "searches": searches, "places": places, "exports": exports}


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--check", action="store_true")
    ap.add_argument("--keep", help="also keep the built drive at this path")
    a = ap.parse_args(argv)
    with tempfile.TemporaryDirectory() as tmp:
        drive = build(tmp)
        got = answers(drive)
        if a.keep:
            import shutil
            shutil.copytree(drive, a.keep, dirs_exist_ok=True)
    if a.check:
        with open(ANSWERS) as f:
            want = json.load(f)
        if got != want:
            for g, w in zip(got["audiences"], want["audiences"]):
                if g != w:
                    print("MISMATCH:", w["description"], "want", w["count"], "got", g["count"])
            for g, w in zip(got.get("searches", []), want.get("searches", [])):
                if g != w:
                    print("SEARCH MISMATCH:", w["query"], "want", w["codes"][:3], "got", g["codes"][:3])
            return 1
        print("Answer key matches.")
        return 0
    with open(ANSWERS, "w") as f:
        json.dump(got, f, indent=2, default=str)
    print(f"Wrote {ANSWERS}")
    for x in got["audiences"]:
        print(f"{x['count']:>6}  {x['description']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
