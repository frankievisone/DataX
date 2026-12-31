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
import hashlib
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
    # Session fifteen: age, gender and company size, made by the build from the records.
    ("person", "(demographic.age=35-39 OR demographic.age=40-44 OR demographic.age=45-49) AND demographic.gender=Female", None),
    ("person", "NOT demographic.age=85+", '"about.employees=1000+"'),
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
    # Session thirteen: typo tolerance and the shared thesaurus (thesaurus.json).
    ("person", "homeownr fishng", True),
    ("person", "electrik cars in texas", True),
    ("person", "anglers and golfers", False),
    ("person", "vice presidents", True),
    ("business", "restuarants using salesforse", True),
    ("business", "trucking companies and law firms", False),
    ("person", "women aged 35 to 39", False),
    ("person", "elderly men", True),
    ("business", "headcount", True),
]


PLACES = [("person", "state", None), ("person", "county", "OH"), ("person", "zip5", "CA"),
          ("business", "dma", "TX")]
EXPORTS = [2, 9, 12]  # indexes into AUDIENCES whose full CSV export is fingerprinted
# Exports with chosen columns and identifier counts: (audience index, columns, max_identifiers).
COLUMN_EXPORTS = [
    (2, ["last_name", "first_name", "zip5", "emails"], 2),
    (9, ["first_name", "last_name", "employer", "phones"], 1),
    (1, ["first_name", "state", "employer"], 3),
    (12, ["name", "website", "emails", "phones"], 4),
]

# Other layouts (export_layouts.json), split files and data sheets:
# (audience index, layout, max_identifiers, rows per file or None).
LAYOUT_EXPORTS = [
    (2, "emails", 2, None), (2, "phones", 3, 40), (2, "mailing", 3, None), (2, "meta", 3, None),
    (2, "google", 3, 50), (9, "emails", 3, None), (12, "emails", 3, None), (12, "phones", 2, None),
    (12, "mailing", 3, 7), (12, "meta", 3, None), (12, "google", 3, None), (2, "standard", 3, 25),
    (12, "standard", 1, 6), (2, "maids_meta", 2, None), (9, "maids_google", 3, 30),
]

INSIGHT_CSVS = [0, 2, 12]  # audiences whose insight CSV is fingerprinted

# Category browsing: (entity, domain, name, filter, sort, offset, limit)
BROWSES = [
    ("person", "intent", None, "", "size", 0, 100), ("person", "intent", None, "", "label", 5, 10),
    ("person", "intent", None, "SOLAR  panel", "size", 0, 100), ("person", "employment", "job_level", "", "label", 0, 100),
    ("person", "employment", None, "dir", "size", 0, 2), ("person", "religion", None, "", "size", 0, 100),
    ("business", "industry", None, "", "label", 0, 500), ("business", "techstack", None, "sales", "size", 0, 100),
    ("person", "intent", None, "zzzz", "size", 0, 100), ("person", "intent", None, "", "size", 46, 100),
    ("person", "demographic", "age", "", "label", 0, 500), ("business", "about", "employees", "", "label", 0, 500),
]


def sheet_fingerprint(text):
    """The data sheet without its time stamp."""
    body = "\n".join(l for l in text.split("\n") if not l.startswith("Exported: "))
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


# The stand-in embedding model (random weights): exercises the model path end to end.
MODEL = os.path.join(ROOT, "tests", "fixtures", "standin-model")


def build(tmp):
    raw = os.path.join(tmp, "raw")
    out = os.path.join(tmp, "AUDIENCE")
    generate.main(GEN_ARGS + ["--out", raw])
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", raw, "--out", out, "--build-date", BUILD_DATE,
                   "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf", "--model", MODEL,
                   # a small trait-profile sample (every 3rd person), so the sampled path is checked
                   "--profile-sample", "2000"])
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
                        "description": aud.describe(), "count": len(keys), "reach": s.reach(aud, keys),
                        "first_keys": [int(k) for k in first], "first_rows": rows})
        # "searches": keywords only; "model_searches": blended with the drive's model (what the
        # app does when a model is on the drive).
        searches, model_searches = [], []
        for entity, query, include_geo in SEARCHES:
            for use_model, dest in ((False, searches), (True, model_searches)):
                hits = s.search_traits(entity, query, limit=10, include_geo=include_geo, use_model=use_model)
                dest.append({"entity": entity, "query": query, "include_geo": include_geo,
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
        for i, cols, k in COLUMN_EXPORTS:
            entity, expr, emp = AUDIENCES[i]
            with _tf.TemporaryDirectory() as d:
                path = os.path.join(d, "x.csv")
                r = s.export(Audience(entity, expr, emp), path=path, columns=cols, max_identifiers=k)
                with open(path, "rb") as f:
                    data = f.read()
            exports.append({"audience_index": i, "columns": cols, "max_identifiers": k, "rows": r["rows"],
                            "header": data.split(b"\n", 1)[0].decode(),
                            "sha256": hashlib.sha256(data).hexdigest()})
        layout_exports = []
        for i, layout, k, split in LAYOUT_EXPORTS:
            entity, expr, emp = AUDIENCES[i]
            with _tf.TemporaryDirectory() as d:
                r = s.export(Audience(entity, expr, emp), path=os.path.join(d, "x.csv"), layout=layout,
                             max_identifiers=k, split_rows=split)
                files = []
                for p in r["paths"]:
                    with open(p, "rb") as f:
                        data = f.read()
                    files.append({"name": os.path.basename(p), "sha256": hashlib.sha256(data).hexdigest(),
                                  "header": data.split(b"\n", 1)[0].decode()})
                with open(r["data_sheet_path"], encoding="utf-8") as f:
                    sheet = sheet_fingerprint(f.read())
            layout_exports.append({"audience_index": i, "layout": layout, "max_identifiers": k,
                                   "split_rows": split, "rows": r["rows"], "records": r["records"],
                                   "files": files, "data_sheet_sha256": sheet})
        insights = [s.insight(Audience(entity, expr, emp)) for entity, expr, emp in AUDIENCES]
        insight_csvs = []
        for i in INSIGHT_CSVS:
            entity, expr, emp = AUDIENCES[i]
            with _tf.TemporaryDirectory() as d:
                r = s.insight_csv(Audience(entity, expr, emp), os.path.join(d, "i.csv"))
                with open(r["path"], "rb") as f:
                    insight_csvs.append({"audience_index": i, "rows": r["rows"], "sha256": hashlib.sha256(f.read()).hexdigest()})
        categories = {e: s.trait_categories(e) for e in ("person", "business")}
        browses = [{"args": dict(zip(("entity", "domain", "name", "filter", "sort", "offset", "limit"), b)),
                    "result": s.browse_traits(*b)} for b in BROWSES]
        people = s.preview(Audience("person"), limit=40, reveal=True)
    finally:
        s.close()
    return {"generator_args": GEN_ARGS, "build_date": BUILD_DATE, "passphrase": PASSPHRASE,
            "audiences": out, "searches": searches, "model_searches": model_searches, "places": places, "exports": exports,
            "layout_exports": layout_exports,
            "insights": insights, "insight_csvs": insight_csvs,
            "categories": categories, "browses": browses, "optouts": optout_cases(drive, people)}


def optout_cases(drive, people):
    """Opt-outs by name and by CSV import, run on a private copy of the drive (they write
    data/optouts.enc). Records how many records each step matched and the counts after."""
    import shutil
    with tempfile.TemporaryDirectory() as d:
        copy = os.path.join(d, "AUDIENCE")
        shutil.copytree(drive, copy)
        for f in ("optouts.enc", "saved.enc"):
            if os.path.exists(os.path.join(copy, "data", f)):
                os.remove(os.path.join(copy, "data", f))
        s = AudienceStore.open(copy, PASSPHRASE)
        everyone = Audience("person")
        try:
            p = people[0]
            steps = [{"kind": "name", "first_name": p["first_name"].upper(), "last_name": p["last_name"].lower(),
                      "zip5": p["zip5"]},
                     {"kind": "name", "first_name": "Nobody", "last_name": "Atall", "zip5": "00000"}]
            emails = [r["email_1"] for r in people[1:] if r.get("email_1")][:3]
            phones = [r["phone_1"] for r in people[1:] if r.get("phone_1")][:3]
            lines = ["Kind,Value"] + [f"email,{e.upper()}" for e in emails]
            lines += [f"phone,({ph[:3]}) {ph[3:6]}-{ph[6:]}" for ph in phones] + ["email,nobody@example.invalid"]
            steps.append({"kind": "csv", "csv": "\n".join(lines) + "\n"})
            out = []
            for st in steps:
                if st["kind"] == "name":
                    matched = s.optout_person_by_name(st["first_name"], st["last_name"], st["zip5"])
                    res = {"matched": matched}
                else:
                    path = os.path.join(d, "optouts.csv")
                    with open(path, "w") as f:
                        f.write(st["csv"])
                    res = s.optout_import_csv(path)
                out.append({**st, **res, "count_after": s.count(everyone),
                            "active_optouts": s.info()["opt_outs"]})
        finally:
            s.close()
    return out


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
