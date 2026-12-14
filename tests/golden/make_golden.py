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


def build(tmp):
    raw = os.path.join(tmp, "raw")
    out = os.path.join(tmp, "AUDIENCE")
    generate.main(GEN_ARGS + ["--out", raw])
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", raw, "--out", out, "--build-date", BUILD_DATE,
                   "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"])
    return out


def answers(drive):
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
    finally:
        s.close()
    return {"generator_args": GEN_ARGS, "build_date": BUILD_DATE, "passphrase": PASSPHRASE,
            "audiences": out}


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
