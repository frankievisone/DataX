"""Pre-flight check of a raw delivery, before the (hours-long) build.

    python build/check_delivery.py --raw ~/build/raw [--report report.json]

Checks the delivery against docs/raw-format.md and compliance.yaml: files, columns, types,
row counts, IDs, state and ZIP formats, birth years, contact kinds, links between files,
trait codes and sensitive categories. Exit code 0 = no blocking problems, 1 = blocking
problems (the build would refuse or give wrong results), 2 = could not run.

SAFE TO SHARE: the report holds only counts, file and column names, types and the expected
values from the format spec. It never prints a value from the delivery. For each problem it
prints a DuckDB query you can run yourself (not in an AI tool) to see the rows.

The build (build/pipeline.py) runs the blocking checks itself (`quick=True`) and refuses
to start if any fail, so a compliance rule can't be skipped by a spelling difference.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys

import duckdb
import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from pipeline import RAW_FILES, GEO_COLUMNS, USPS  # noqa: E402
import raw_files  # noqa: E402

FAIL, WARN, INFO = "FAIL", "WARN", "INFO"

INTEGER_TYPES = {"TINYINT", "SMALLINT", "INTEGER", "BIGINT", "HUGEINT", "UTINYINT",
                 "USMALLINT", "UINTEGER", "UBIGINT", "UHUGEINT"}
TEXT_TYPES = {"VARCHAR"}
ID_COLUMNS = {"people.parquet": "source_person_id", "businesses.parquet": "source_business_id"}


def q(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


class Report:
    def __init__(self):
        self.items = []
        self.redact = lambda sql: sql

    def add(self, level, check, message, count=None, see=None):
        self.items.append({"level": level, "check": check, "message": message,
                           "count": count, "see": see and self.redact(see)})

    @property
    def blocking(self):
        return [i for i in self.items if i["level"] == FAIL]

    def print(self, out=None):
        out = out or sys.stdout
        order = {FAIL: 0, WARN: 1, INFO: 2}
        for i in sorted(self.items, key=lambda i: order[i["level"]]):
            n = f" ({i['count']:,})" if isinstance(i["count"], int) else ""
            print(f"{i['level']:<4}  {i['check']}: {i['message']}{n}", file=out)
            if i["see"] and i["level"] != INFO:
                print(f"      to see them yourself (DuckDB, in the delivery folder): {i['see']}", file=out)
        f, w = len(self.blocking), sum(i["level"] == WARN for i in self.items)
        print(f"\n{f} blocking problem(s), {w} warning(s).", file=out)
        if f:
            print("Fix the blocking problems (or ask the data engineers to) before the build.", file=out)


def sensitive_categories(compliance_path):
    """Categories compliance.yaml accounts for: in a state rule, or listed as having none."""
    with open(compliance_path) as f:
        cfg = yaml.safe_load(f) or {}
    cats = set()
    for r in cfg.get("sensitive_rules", []) or []:
        cats.update(r.get("categories", []))
    cats.update(cfg.get("sensitive_categories_without_state_rules", []) or [])
    return cats


def check(raw, compliance_path, build_date=None, quick=False, con=None, delivery=None,
          mapping_path=None):
    """Return a Report. quick=True runs only the cheap blocking checks (used by the build)."""
    build_date = build_date or dt.date.today()
    rep = Report()
    con = con or duckdb.connect()
    # A table is one file or a folder of part files, Parquet or CSV, read under our column
    # names through the optional mapping (build/raw_files.py).
    files, src, rel, unreadable = {}, {}, {}, {}
    if delivery is None:
        try:
            delivery = raw_files.Delivery(raw, mapping_path, con, required=RAW_FILES)
        except (raw_files.MappingError, OSError, ValueError) as e:
            rep.add(FAIL, "mapping", str(e))
            return rep
    for n in RAW_FILES:
        try:
            files[n], shown = delivery.locate(n)
        except raw_files.AmbiguousTable:
            files[n], shown = "ambiguous", None
        if files[n] and files[n] != "ambiguous":
            try:
                missing = delivery.missing_mapped(n)
                if missing:
                    unreadable[n] = f"the mapping names columns the file doesn't have: {missing}"
                    continue
                src[n] = delivery.sql(n)
                # Queries printed in the report name files only (run them from the delivery
                # folder), so the report carries no local paths either.
                rel[src[n]] = delivery.sql(n, shown=True)
            except (duckdb.Error, raw_files.MappingError) as e:
                unreadable[n] = ("can't be read" if isinstance(e, duckdb.Error) else str(e))

    def shown(sql):
        for v, r in rel.items():
            sql = sql.replace(v, r)
        return sql
    rep.redact = shown

    # --- manifest
    mpath = os.path.join(raw, "manifest.json")
    manifest = {}
    if not os.path.exists(mpath):
        rep.add(FAIL, "manifest", "manifest.json is missing")
    else:
        try:
            with open(mpath) as f:
                manifest = json.load(f)
        except ValueError:
            rep.add(FAIL, "manifest", "manifest.json is not valid JSON")
    if manifest.get("synthetic") is True:
        rep.add(INFO, "manifest", "synthetic test data")
    if manifest and not manifest.get("snapshot_id"):
        rep.add(WARN, "manifest", "no snapshot_id")
    counts = manifest.get("row_counts", {}) or {}

    # --- files and columns
    types = {}
    present = set()
    for name, cols in RAW_FILES.items():
        if files[name] is None:
            rep.add(FAIL, name, "file is missing")
            continue
        if files[name] == "ambiguous":
            rep.add(FAIL, name, "is in the delivery as both a file and a folder; send one")
            continue
        if not files[name]:
            rep.add(FAIL, name, "folder has no part files (.parquet, .csv or .csv.gz)")
            continue
        if len(files[name]) > 1:
            rep.add(INFO, name, f"{len(files[name]):,} part files")
        if name in unreadable:
            rep.add(FAIL, name, unreadable[name])
            continue
        try:
            desc = con.execute(f"DESCRIBE SELECT * FROM {src[name]}").fetchall()
        except duckdb.Error:
            rep.add(FAIL, name, "can't be read as Parquet or CSV")
            continue
        if delivery.is_csv(name):
            for c in raw_files.INTEGER_COLUMNS:
                if c in cols and any(r[0] == c for r in desc):
                    bad = delivery.bad_integers(name, c)
                    if bad:
                        rep.add(FAIL, name, f"{c} has values that are not whole numbers", bad)
        types[name] = {r[0]: r[1] for r in desc}
        missing = [c for c in cols if c not in types[name]]
        if missing:
            rep.add(FAIL, name, f"missing columns {missing}")
            continue
        present.add(name)
        extra = [c for c in types[name] if c not in cols]
        if extra and raw_files.looks_like_data(types[name]):
            rep.add(FAIL, name, "the first row looks like data, not column names: ask for the file with a header row")
        elif extra:
            rep.add(INFO, name, f"extra columns, ignored by the build: {extra}")
        if name not in counts:
            rep.add(WARN, name, "no row count in manifest.json")
        if not quick:
            n = con.execute(f"SELECT count(*) FROM {src[name]}").fetchone()[0]
            if name in counts and int(counts[name]) != n:
                rep.add(FAIL, name, f"manifest says {int(counts[name]):,} rows, file has {n:,}")
            if n == 0 and name in ("people.parquet", "trait_catalog_person.parquet"):
                rep.add(FAIL, name, "file has no rows")
            elif n == 0 and name != "suppression.parquet":
                rep.add(WARN, name, "file has no rows")

    def has(*names):
        return all(n in present for n in names)

    def typ(name, col):
        return types[name][col].split("(")[0]

    # --- types
    for name, col, want, level in [
        ("people.parquet", "birth_year", INTEGER_TYPES, FAIL),
        ("person_contacts.parquet", "rank", INTEGER_TYPES, FAIL),
        ("business_contacts.parquet", "rank", INTEGER_TYPES, FAIL),
        *[(n, c, TEXT_TYPES, WARN) for n in ("people.parquet", "businesses.parquet")
          for c in ("state", "zip5", "county", "dma", "cbsa")],
        *[(n, "trait_code", TEXT_TYPES, FAIL) for n in RAW_FILES if "trait" in n],
        *[(n, "sensitive_category", TEXT_TYPES | {"NULL"}, FAIL) for n in RAW_FILES if "catalog" in n],
    ]:
        if name in present and typ(name, col) not in want:
            hint = ""
            if col in ("zip5", "cbsa", "dma"):
                hint = " (numbers lose leading zeros: ask for text)"
            rep.add(level, name, f"column {col} is {typ(name, col)}, expected "
                    f"{'an integer' if want is INTEGER_TYPES else 'text'}{hint}")
    for idcol, files in [("source_person_id", ["people.parquet", "person_contacts.parquet",
                                               "person_traits.parquet", "employment.parquet"]),
                         ("source_business_id", ["businesses.parquet", "business_contacts.parquet",
                                                 "business_traits.parquet", "employment.parquet"])]:
        seen = {typ(f, idcol) for f in files if f in present}
        if len(seen) > 1:
            rep.add(FAIL, idcol, f"has different types across files {sorted(seen)}: links between files would fail")
    if rep.blocking:
        return rep  # the content checks below need the files, columns and types as specified

    # --- trait catalogs (small; also run by the build)
    accounted = sensitive_categories(compliance_path)
    for name in ("trait_catalog_person.parquet", "trait_catalog_business.parquet"):
        if not has(name):
            continue
        s = src[name]
        dup = con.execute(f"SELECT count(*) FROM (SELECT trait_code FROM {s} GROUP BY 1 HAVING count(*) > 1)").fetchone()[0]
        if dup:
            rep.add(FAIL, name, "trait_code values appear more than once", dup,
                    f"SELECT trait_code, count(*) FROM {s} GROUP BY 1 HAVING count(*) > 1")
        empty = con.execute(f"SELECT count(*) FROM {s} WHERE trait_code IS NULL OR trim(trait_code) = ''").fetchone()[0]
        if empty:
            rep.add(FAIL, name, "rows with an empty trait_code", empty)
        geo = con.execute(f"SELECT count(*) FROM {s} WHERE trait_code LIKE 'geo.%' OR domain = 'geo'").fetchone()[0]
        if geo:
            rep.add(FAIL, name, "traits use the reserved 'geo' domain (the build makes geography traits itself)", geo,
                    f"SELECT * FROM {s} WHERE trait_code LIKE 'geo.%' OR domain = 'geo'")
        nolabel = con.execute(f"SELECT count(*) FROM {s} WHERE label IS NULL OR trim(label) = ''").fetchone()[0]
        if nolabel:
            rep.add(WARN, name, "traits with no label (shown blank in the app)", nolabel)
        if typ(name, "sensitive_category") == "NULL":
            continue
        cats = [r[0] for r in con.execute(
            f"SELECT DISTINCT sensitive_category FROM {s} WHERE sensitive_category IS NOT NULL").fetchall()]
        if name == "trait_catalog_person.parquet":
            unknown = [c for c in cats if c not in accounted]
            if unknown:
                n = con.execute(f"SELECT count(*) FROM {s} WHERE sensitive_category IS NOT NULL AND sensitive_category NOT IN "
                                f"(SELECT unnest(?::VARCHAR[]))", [sorted(accounted)]).fetchone()[0]
                near = [c for c in unknown if c.strip().lower() in {a.lower() for a in accounted}]
                rep.add(FAIL, name,
                        f"{len(unknown)} sensitive_category value(s) are not in compliance.yaml"
                        + (f", {len(near)} of them differ only in capitals or spaces" if near else "")
                        + ": those traits would NOT be withheld. Add each category to a rule or to "
                        "sensitive_categories_without_state_rules", n,
                        f"SELECT sensitive_category, count(*) FROM {s} WHERE sensitive_category IS NOT NULL GROUP BY 1")
        elif cats:
            rep.add(WARN, name, "business traits have a sensitive_category: only person traits are withheld by state",
                    len(cats))

    # --- state format (sensitive withholding matches state codes exactly)
    for name in ("people.parquet", "businesses.parquet"):
        if not has(name):
            continue
        s = src[name]
        fixable, other, null = con.execute(f"""SELECT
            count(*) FILTER (WHERE state NOT IN (SELECT unnest(?::VARCHAR[])) AND upper(trim(state)) IN (SELECT unnest(?::VARCHAR[]))),
            count(*) FILTER (WHERE state IS NOT NULL AND trim(state) <> '' AND upper(trim(state)) NOT IN (SELECT unnest(?::VARCHAR[]))),
            count(*) FILTER (WHERE state IS NULL OR trim(state) = '')
            FROM {s}""", [USPS, USPS, USPS]).fetchone()
        see = f"SELECT state, count(*) FROM {s} GROUP BY 1 ORDER BY 2 DESC"
        if fixable:
            rep.add(FAIL if name == "people.parquet" else WARN, name,
                    "state codes in lower case or with spaces: state privacy rules and state "
                    "searches match exact upper-case USPS codes", fixable, see)
        person = name == "people.parquet"
        unknown_note = ("; their sensitive traits are withheld (compliance.yaml "
                        "withhold_sensitive_when_state_unknown)" if person else "")
        if other:
            rep.add(WARN, name, "state values that are not USPS codes (full names?)" + unknown_note,
                    other, see)
        if null:
            rep.add(WARN, name, "rows with no state" + unknown_note, null)

    # --- birth years (age rule)
    if has("people.parquet"):
        s = src["people.parquet"]
        yr = build_date.year
        nulls, future, old = con.execute(f"""SELECT count(*) FILTER (WHERE birth_year IS NULL),
            count(*) FILTER (WHERE birth_year > {yr}), count(*) FILTER (WHERE birth_year < {yr - 120})
            FROM {s}""").fetchone()
        if nulls:
            rep.add(INFO, "people.parquet", "people with no birth year (kept or removed per "
                    "compliance.yaml exclude_unknown_birth_year)", nulls)
        if future:
            rep.add(WARN, "people.parquet", "birth_year in the future (removed as under 18)", future)
        if old:
            rep.add(WARN, "people.parquet", "birth_year more than 120 years ago", old)

    if quick:
        return rep

    # --- IDs
    for name, col in ID_COLUMNS.items():
        if not has(name):
            continue
        s = src[name]
        empty, dup = con.execute(f"""SELECT count(*) FILTER (WHERE {col} IS NULL OR CAST({col} AS VARCHAR) = ''),
            count({col}) - count(DISTINCT {col}) FROM {s}""").fetchone()
        if dup:
            rep.add(FAIL, name, f"duplicate {col} values", dup,
                    f"SELECT {col}, count(*) FROM {s} GROUP BY 1 HAVING count(*) > 1")
        if empty:
            rep.add(WARN, name, f"rows with an empty {col} (rejected by the build)", empty)

    # --- ZIP codes
    for name in ("people.parquet", "businesses.parquet"):
        if has(name):
            s = src[name]
            ok = "regexp_full_match(trim(zip5::VARCHAR), '[0-9]{1,5}|[0-9]{5}-?[0-9]{4}')"
            bad = con.execute(f"SELECT count(*) FROM {s} WHERE zip5 IS NOT NULL AND trim(zip5::VARCHAR) <> '' AND NOT {ok}").fetchone()[0]
            if bad:
                rep.add(WARN, name, "zip5 values that are not a ZIP (up to 5 digits, or ZIP+4): kept as sent, "
                        "so a search for a 5-digit ZIP won't find them", bad,
                        f"SELECT zip5 FROM {s} WHERE NOT {ok} LIMIT 20")

    # --- contacts
    for name, idcol, parent in [("person_contacts.parquet", "source_person_id", "people.parquet"),
                                ("business_contacts.parquet", "source_business_id", "businesses.parquet")]:
        if not has(name):
            continue
        s = src[name]
        badkind = con.execute(f"""SELECT
            count(*) FILTER (WHERE kind IS NULL OR kind NOT IN ('email', 'phone', 'maid')),
            count(*) FILTER (WHERE kind = 'email' AND value NOT LIKE '%_@_%'),
            count(*) FILTER (WHERE kind = 'phone' AND length(regexp_replace(value, '[^0-9]', '', 'g')) NOT IN (10, 11)),
            count(*) FILTER (WHERE rank IS NULL),
            count(*) FILTER (WHERE kind = 'maid' AND NOT regexp_full_match(lower(trim(value)),
                '[0-9a-f]{{8}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{4}}-[0-9a-f]{{12}}')) FROM {s}""").fetchone()
        badkind, noat, badphone, norank, badmaid = badkind
        if badkind:
            rep.add(WARN, name, "kind is not 'email', 'phone' or 'maid' (these rows are not used)", badkind,
                    f"SELECT kind, count(*) FROM {s} GROUP BY 1")
        if badmaid:
            rep.add(WARN, name, "mobile ad IDs not in the 8-4-4-4-12 form (ad platforms may not match them)", badmaid)
        if noat:
            rep.add(WARN, name, "emails without an @", noat)
        if badphone:
            rep.add(WARN, name, "phones without 10 digits", badphone)
        if norank:
            rep.add(WARN, name, "rows with no rank (export order of contacts undefined)", norank)
        if has(parent):
            orphans = con.execute(f"SELECT count(*) FROM {s} c ANTI JOIN {src[parent]} p USING ({idcol})").fetchone()[0]
            if orphans:
                rep.add(WARN, name, f"rows whose {idcol} is not in {parent} (dropped)", orphans)

    # --- trait memberships
    for name, idcol, parent, cat in [
            ("person_traits.parquet", "source_person_id", "people.parquet", "trait_catalog_person.parquet"),
            ("business_traits.parquet", "source_business_id", "businesses.parquet", "trait_catalog_business.parquet")]:
        if not has(name):
            continue
        s = src[name]
        if has(parent):
            orphans = con.execute(f"SELECT count(*) FROM {s} ANTI JOIN {src[parent]} p USING ({idcol})").fetchone()[0]
            if orphans:
                rep.add(WARN, name, f"rows whose {idcol} is not in {parent} (dropped)", orphans)
        if has(cat):
            codes, rows = con.execute(f"""SELECT count(DISTINCT trait_code), count(*) FROM {s} t
                ANTI JOIN {src[cat]} c USING (trait_code)""").fetchone()
            if rows:
                rep.add(WARN, name, f"{codes:,} trait_code value(s) not in {cat}: these memberships are dropped", rows,
                        f"SELECT trait_code, count(*) FROM {s} ANTI JOIN {src[cat]} USING (trait_code) GROUP BY 1")
            unused = con.execute(f"SELECT count(*) FROM {src[cat]} c ANTI JOIN (SELECT DISTINCT trait_code FROM {s}) USING (trait_code)").fetchone()[0]
            if unused:
                rep.add(INFO, cat, "traits with no members", unused)

    # --- employment
    if has("employment.parquet"):
        s = src["employment.parquet"]
        for idcol, parent in [("source_person_id", "people.parquet"), ("source_business_id", "businesses.parquet")]:
            if has(parent):
                n = con.execute(f"SELECT count(*) FROM {s} ANTI JOIN {src[parent]} USING ({idcol})").fetchone()[0]
                if n:
                    rep.add(WARN, "employment.parquet", f"links whose {idcol} is not in {parent} (dropped)", n)

    # --- suppression
    if has("suppression.parquet"):
        s = src["suppression.parquet"]
        bad = con.execute(f"SELECT count(*) FROM {s} WHERE kind IS NULL OR kind NOT IN ('email', 'phone')").fetchone()[0]
        if bad:
            rep.add(WARN, "suppression.parquet", "kind is not 'email' or 'phone' (these rows suppress nothing)", bad,
                    f"SELECT kind, count(*) FROM {s} GROUP BY 1")
    return rep


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--raw", required=True, help="folder with the raw delivery")
    ap.add_argument("--mapping", default=None, help="column mapping (docs/raw-format.md)")
    ap.add_argument("--compliance", default=os.path.join(HERE, "..", "compliance.yaml"))
    ap.add_argument("--build-date", default=dt.date.today().isoformat())
    ap.add_argument("--memory-limit", default=None, help="DuckDB memory limit, e.g. 48GB")
    ap.add_argument("--report", default=None, help="also write the report as JSON")
    a = ap.parse_args(argv)
    if not os.path.isdir(a.raw):
        print(f"Not a folder: {a.raw}", file=sys.stderr)
        return 2
    con = duckdb.connect()
    if a.memory_limit:
        con.execute(f"SET memory_limit = {q(a.memory_limit)}")
    rep = check(a.raw, a.compliance, dt.date.fromisoformat(a.build_date), con=con,
                mapping_path=a.mapping)
    print(f"Delivery check of {len(RAW_FILES)} files (counts only, no values from the data)\n")
    rep.print()
    if a.report:
        with open(a.report, "w") as f:
            json.dump(rep.items, f, indent=2)
    return 1 if rep.blocking else 0


if __name__ == "__main__":
    sys.exit(main())
