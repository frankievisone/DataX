"""Draft a layout for a WIDE delivery from its header sheet (column names only, never rows).

A wide delivery has one row per person with one column per trait (`hobby_is_angler`,
`household_income_band`, ...) and side tables for names, emails, phones, addresses and so on,
several rows per person. `build/reshape_wide.py` turns it into the raw format the build reads
(docs/raw-format.md); this script writes the layout that tells it which column is which.

    python build/suggest_layout.py --headers headers.csv > layout.yaml

The header sheet is a CSV with at least `table,column,type` (and optionally `category`,
`notes`), one row per column. Every line of the draft is a guess to check: which table holds
names, which address column is the ZIP, how each trait column becomes traits, and which
columns are sensitive. Sensitive guesses come from the vendor's notes and from
`sensitive_column_hints` in compliance.yaml; the data team confirms them.
"""
from __future__ import annotations

import argparse
import csv
import os
import re
import sys

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Header-sheet type -> how a trait column becomes traits.
KINDS = {
    "true/false": "flag",           # a trait for "true" only
    "boolean": "flag",
    "text": "value",                # a trait per value
    "integer": "value",
    "list (json array)": "list",    # a trait per element of the list
}
SKIP_TYPES = {"date", "decimal", "timestamp"}

# Side-table roles, found by the table name's ending and each column by its name.
SIDE = {
    "names": {"person": {"first": ["first_name"], "last": ["last_name"]},
              "business": {"name": ["company_name", "name", "business_name"]}},
    "emails": {"value": ["email", "email_address"], "opted_in": ["opted_in"]},
    "phones": {"value": ["phone", "phone_number"], "type": ["phone_type"],
               "do_not_call": ["do_not_call", "on_do_not_call", "dnc"]},
    "addresses": {"street": ["address", "street", "address_line_1"], "city": ["city"],
                  "state": ["state"], "zip5": ["zip5", "postcode", "zip", "postal_code"],
                  "county": ["county_name", "county"], "dma": ["dma"], "cbsa": ["cbsa"],
                  "current": ["is_current", "is_primary"], "headquarters": ["is_headquarters"]},
    "websites": {"value": ["website", "domain", "url"]},
    "mobile_devices": {"value": ["device_id", "maid"], "type": ["device_id_type", "device_type"]},
}
QUALITY = ["quality_score", "quality", "score"]
ID_NAMES = {"person": ["person_id", "source_person_id", "individual_id"],
            "business": ["business_id", "source_business_id", "company_id"]}
# Wide columns that are record fields rather than traits: an exact name first, else the
# first column matching the first pattern that matches any.
FIELDS = {"person": {"birth_year": ["birth_year", r"_birth_year$"],
                     "gender": ["gender", r"_gender$"]},
          "business": {"industry": ["industry", r"(^|_)industry_industry", r"(^|_)industry(_|$)"],
                       "employee_range": ["employee_range", r"employee.*range"]}}
# Columns that say the same as a record field (age goes stale; birth year does not).
SKIP_PATTERNS = [r"(^|_)age$"]

SMALL_WORDS = {"and", "or", "of", "in", "on", "to", "the", "a", "an", "for", "with"}
ACRONYMS = {"us", "rv", "it", "diy", "tv", "cio", "ciso", "crm", "cms", "erp", "abm", "qa",
            "grc", "ios", "seo", "sic", "naics", "nascar", "amex", "g2", "devops"}


def humanize(name: str) -> str:
    """`is_angler` -> "Angler", `interested_fishing` -> "Interested in fishing"."""
    words = name.split("_")
    if words[:1] in (["is"], ["has"]) and len(words) > 1:
        words = words[1:]
    if words[:1] == ["interested"] and len(words) > 1:
        words = ["interested", "in"] + words[1:]
    if words[:1] == ["donated"] and len(words) > 1:
        words = ["donated", "to"] + words[1:]
    out = []
    for i, w in enumerate(words):
        if w in ACRONYMS:
            out.append(w.upper())
        elif i and w in SMALL_WORDS:
            out.append(w)
        else:
            out.append(w)
    s = " ".join(out)
    return s[:1].upper() + s[1:]


def pick(cols, names):
    low = {c.lower(): c for c in cols}
    for n in names:
        if n in low:
            return low[n]
    return None


def side_kind(table: str):
    for k in SIDE:
        if table.endswith("_" + k) or table == k:
            return k
    return None


def load_hints(path):
    with open(path, encoding="utf-8") as f:
        cfg = yaml.safe_load(f) or {}
    return [(re.compile(h["match"], re.I), h["category"]) for h in cfg.get("sensitive_column_hints") or []]


def guess_sensitive(column, notes, hints):
    """(category, reason) or (None, None)."""
    n = (notes or "").lower()
    for rx, cat in hints:
        if rx.search(column):
            if "colorado" in n and "states" not in n:
                return "colorado_only", "vendor note: blank for Colorado; name matches " + cat
            return cat, ("vendor note: " + notes.strip()) if n else "column name matches " + rx.pattern
    if "privacy" in n or "blank for" in n:
        if "colorado" in n and "states" not in n:
            return "colorado_only", "vendor note: " + notes.strip()
        return "REVIEW", "vendor note: " + notes.strip()
    return None, None


def draft(rows, hints):
    by_table = {}
    for r in rows:
        by_table.setdefault(r["table"].strip(), []).append(r)
    tables = list(by_table)

    def main_table(entity):
        for t in tables:
            if side_kind(t) is None and pick([r["column"] for r in by_table[t]], ID_NAMES[entity]):
                return t
        return None

    layout = {"max_values": 60}
    review = []
    used = set()
    for entity in ("person", "business"):
        main = main_table(entity)
        if not main:
            continue
        used.add(main)
        cols = [r["column"] for r in by_table[main]]
        id_col = pick(cols, ID_NAMES[entity])
        ent = {"table": main, "id": id_col}
        for field, (exact, *patterns) in FIELDS[entity].items():
            c = pick(cols, [exact]) or next((x for p_ in patterns for x in cols if re.search(p_, x.lower())), None)
            ent[field] = c
        # Side tables: any table of a known kind that carries the same id column.
        for t in tables:
            k = side_kind(t)
            if not k or t in used:
                continue
            tcols = [r["column"] for r in by_table[t]]
            if pick(tcols, [id_col]) is None:
                continue
            used.add(t)
            roles = SIDE[k].get(entity, SIDE[k]) if k == "names" else SIDE[k]
            spec = {"table": t}
            for role, names in roles.items():
                c = pick(tcols, names)
                if c:
                    spec[role] = c
            q = pick(tcols, QUALITY)
            if q:
                spec["quality"] = q
            if spec.get("do_not_call"):
                # Safe default: numbers on a do-not-call list never reach an export.
                spec["leave_out_do_not_call"] = True
            ent[k] = spec
        traits, skipped = {}, []
        record_fields = {ent.get(f) for f in FIELDS[entity]} | {id_col}
        for r in by_table[main]:
            c = r["column"]
            if c in record_fields:
                continue
            typ = (r.get("type") or "").strip().lower()
            if typ in SKIP_TYPES or any(re.search(p_, c.lower()) for p_ in SKIP_PATTERNS):
                skipped.append(c)
                continue
            kind = KINDS.get(typ)
            if not kind:
                skipped.append(c)
                review.append(f"{main}.{c}: type {typ!r} not understood, skipped")
                continue
            cat = (r.get("category") or "").strip() or c.split("_", 1)[0]
            name = c[len(cat) + 1:] if c.startswith(cat + "_") else c
            spec = {"domain": cat, "name": name, "kind": kind, "label": humanize(name)}
            sens, why = guess_sensitive(c, r.get("notes"), hints)
            if sens:
                spec["sensitive"] = sens
                review.append(f"{main}.{c}: sensitive {sens} ({why})")
            traits[c] = spec
        ent["traits"] = traits
        if skipped:
            ent["skip"] = skipped
        layout[entity] = ent
    leftover = [t for t in tables if t not in used]
    if leftover:
        layout["unused_tables"] = leftover
    return layout, review


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--headers", required=True, help="header sheet CSV: table,column,type[,category,notes]")
    ap.add_argument("--compliance", default=os.path.join(ROOT, "compliance.yaml"))
    a = ap.parse_args(argv)
    with open(a.headers, newline="", encoding="utf-8-sig") as f:
        rows = [r for r in csv.DictReader(f) if (r.get("table") or "").strip() and (r.get("column") or "").strip()]
    missing = {"table", "column", "type"} - set(rows[0] if rows else {})
    if missing:
        sys.exit(f"header sheet needs columns {sorted(missing)}")
    layout, review = draft(rows, load_hints(a.compliance))
    out = sys.stdout
    out.write("# Layout for build/reshape_wide.py, drafted by build/suggest_layout.py from a header sheet.\n"
              "# Check every line. Labels are what people search for and see in the app; edit freely.\n"
              "# kind: flag = a trait when true; value = a trait per value; list = a trait per list element.\n"
              "# sensitive: a category from compliance.yaml; the build withholds it by state.\n"
              "# max_values: a value column with more distinct values than this keeps its most common\n"
              "#   ones (numbers become ranges instead); the reshape report says what was left out.\n"
              "# leave_out_do_not_call: true keeps phones flagged do-not-call out of the drive.\n"
              "# sensitive: REVIEW must be replaced with a category (or removed) before reshaping.\n")
    if review:
        out.write("#\n# TO REVIEW:\n" + "".join(f"#   {r}\n" for r in review))
    yaml.safe_dump(layout, out, sort_keys=False, allow_unicode=True, width=120)


if __name__ == "__main__":
    main()
