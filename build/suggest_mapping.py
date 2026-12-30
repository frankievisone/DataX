"""Draft a column mapping (docs/raw-format.md, "Column mapping") from a delivery's headers.

    python build/suggest_mapping.py --raw ~/build/raw > mapping.yaml
    python build/suggest_mapping.py --headers headers.txt > mapping.yaml

Reads ONLY column names (never a row), so its output is safe to share. --headers takes a
text file listing each table's columns:

    consumers: PERSON_ID, FIRST_NM, LAST_NM, ADDR1, CITY, ST, ZIP, ...
    consumer_emails: PERSON_ID, EMAIL, EMAIL_RANK

Every guess is marked; check each one before using the file. Columns it can't place are
listed at the end. Shapes that need more than renaming (one column per email, one column
per trait) are flagged for a reshaping step.
"""
from __future__ import annotations

import argparse
import os
import re
import sys

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from pipeline import RAW_FILES  # noqa: E402
import raw_files  # noqa: E402

# Other names delivery files commonly use for our columns (normalised: lower case, no
# spaces, underscores or dashes).
SYNONYMS = {
    "source_person_id": ["personid", "individualid", "indid", "consumerid", "pid", "recordid", "id"],
    "source_business_id": ["businessid", "companyid", "bizid", "orgid", "firmid", "id", "recordid"],
    "first_name": ["firstname", "fname", "firstnm", "givenname", "first"],
    "last_name": ["lastname", "lname", "lastnm", "surname", "familyname", "last"],
    "street": ["address", "address1", "addr1", "addr", "streetaddress", "addressline1", "street1"],
    "city": ["city", "town", "cityname"],
    "state": ["st", "statecode", "stateabbr", "state", "province"],
    "zip5": ["zip", "zipcode", "zip5", "postalcode", "postcode", "zcta"],
    "county": ["county", "countyname"],
    "dma": ["dma", "dmacode", "nielsendma", "dmaid"],
    "cbsa": ["cbsa", "cbsacode", "msa", "msacode", "metro"],
    "birth_year": ["birthyear", "yob", "dobyear", "yearofbirth", "byear"],
    "gender": ["gender", "sex"],
    "kind": ["kind", "type", "contacttype", "channel"],
    "value": ["value", "contact", "contactvalue", "email", "phone", "emailaddress", "phonenumber"],
    "rank": ["rank", "priority", "order", "seq", "sequence", "emailrank", "phonerank"],
    "phone_type": ["phonetype", "linetype", "phonelinetype"],
    "trait_code": ["traitcode", "trait", "segment", "segmentcode", "segmentid", "code", "attribute", "audienceid"],
    "domain": ["domain", "category", "group", "vertical"],
    "name": ["name", "attributename", "traitname"],
    "label": ["label", "displayname", "segmentname", "title", "traitlabel"],
    "description": ["description", "desc", "details", "definition"],
    "sensitive_category": ["sensitivecategory", "sensitive", "sensitivity"],
    "website": ["website", "url", "domainname", "web"],
    "industry": ["industry", "naics", "sic", "naicsdesc", "industryname"],
    "employee_range": ["employeerange", "employees", "empsize", "employeesize", "emprange", "headcount"],
}

WIDE_CONTACT = re.compile(r"^(email|phone)[_ ]?\d+$", re.I)


def norm(s: str) -> str:
    return re.sub(r"[\s_\-.]+", "", s.lower())


def guess(ours: str, theirs: list[str]) -> str | None:
    by_norm = {norm(t): t for t in theirs}
    for cand in [norm(ours)] + SYNONYMS.get(ours, []):
        if cand in by_norm:
            return by_norm[cand]
    return None


def table_score(cols: list[str], table: str) -> int:
    return sum(1 for c in RAW_FILES[table] if guess(c, cols))


def suggest(tables: dict[str, list[str]]) -> tuple[dict, list[str]]:
    """tables: delivery table name -> its column names. Returns (mapping, notes)."""
    mapping = {"files": {}, "columns": {}}
    notes = []
    used = set()
    for ours in RAW_FILES:
        stem = ours.removesuffix(".parquet")
        if stem in tables:
            theirs = stem
        else:
            ranked = sorted(((table_score(c, ours), t) for t, c in tables.items() if t not in used),
                            reverse=True)
            if not ranked or ranked[0][0] < max(1, len(RAW_FILES[ours]) // 2):
                notes.append(f"{ours}: no table in the delivery looks like it")
                continue
            theirs = ranked[0][1]
            mapping["files"][ours] = theirs
        used.add(theirs)
        cols = tables[theirs]
        cmap = {}
        for c in RAW_FILES[ours]:
            g = guess(c, cols)
            if g is None:
                notes.append(f"{ours}: no column for {c} (map it, or set it to null if they "
                             "don't have it and it is optional)")
            elif g != c:
                cmap[c] = g
        if cmap:
            mapping["columns"][ours] = cmap
        wide = [c for c in cols if WIDE_CONTACT.match(c)]
        if wide:
            notes.append(f"{theirs}: has one column per contact ({', '.join(wide[:4])}...): "
                         "needs reshaping to one row per contact, not just renaming")
        mapped = set(cmap.values()) | set(RAW_FILES[ours])
        extra = [c for c in cols if c not in mapped]
        if len(extra) > 20 and "traits" in ours:
            notes.append(f"{theirs}: {len(extra)} extra columns, maybe one column per trait: "
                         "needs reshaping to one row per membership")
    for t in tables:
        if t not in used and t != "manifest":
            notes.append(f"delivery table {t} isn't used")
    return mapping, notes


def read_headers_file(path: str) -> dict[str, list[str]]:
    tables = {}
    with open(path, encoding="utf-8-sig") as f:
        for line in f:
            if ":" in line and not line.strip().startswith("#"):
                t, cols = line.split(":", 1)
                tables[t.strip()] = [c.strip() for c in re.split(r"[,\t]", cols) if c.strip()]
    return tables


def read_delivery_headers(raw: str) -> dict[str, list[str]]:
    """Column names of every table file or folder in `raw` (DESCRIBE only, no rows)."""
    import duckdb
    con = duckdb.connect()
    tables = {}
    for entry in sorted(os.listdir(raw)):
        stem = entry
        for ext in raw_files.EXTENSIONS:
            stem = stem.removesuffix(ext)
        p = os.path.join(raw, entry)
        files = raw_files._parts(p) if os.path.isdir(p) else (
            [p] if entry.endswith(raw_files.EXTENSIONS) else [])
        if not files:
            continue
        sql = raw_files.Delivery._read(files)
        tables[stem] = [r[0] for r in con.execute(f"DESCRIBE SELECT * FROM {sql}").fetchall()]
        if raw_files.looks_like_data(tables[stem]):
            sys.exit(f"{entry}: the first row looks like data, not column names. Ask for the file "
                     "with a header row. (Nothing from it is shown here.)")
    return tables


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    src = ap.add_mutually_exclusive_group(required=True)
    src.add_argument("--raw", help="delivery folder (only column names are read)")
    src.add_argument("--headers", help="text file: one line per table, 'table: col, col, ...'")
    a = ap.parse_args(argv)
    tables = read_headers_file(a.headers) if a.headers else read_delivery_headers(a.raw)
    mapping, notes = suggest(tables)
    print("# Column mapping drafted by build/suggest_mapping.py. CHECK EVERY LINE: these are")
    print("# guesses from column names. Our names are on the left, the delivery's on the right.")
    print("# Use with: --mapping mapping.yaml (check_delivery.py and pipeline.py).")
    print(yaml.safe_dump(mapping, sort_keys=False), end="")
    if notes:
        print("\n# To sort out:")
        for n in notes:
            print(f"#   - {n}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
