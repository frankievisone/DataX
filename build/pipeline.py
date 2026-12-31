"""One-time build pipeline: raw delivery -> encrypted, read-only search database.

Runs once, on the build machine (64 GB+ RAM, 2 TB+ free internal disk), never inside a
Claude Code session when the input is real data. Steps follow SPEC.md, "One-time build
pipeline":

  1 receive   2 validate   3 compliance filters   4 keys   5 tables   6 trait catalog
  7 bitmaps   8 verify     9 encrypt (throughout) 10 ship (folder layout + manifest)

Usage:
    AUD_PASSPHRASE='...' python build/pipeline.py --raw raw/ --out out/AUDIENCE

The passphrase can also be typed at the prompt. Keep it somewhere safe: without it the
database cannot be opened, and there is no recovery.
"""
from __future__ import annotations

import argparse
import datetime as dt
import getpass
import hashlib
import json
import os
import random
import shutil
import sys
import time

import duckdb
import numpy as np
import pyarrow as pa
import yaml
from pyroaring import BitMap

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "engine"))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import raw_files  # noqa: E402
from audience_engine import SCHEMA_VERSION  # noqa: E402
from audience_engine.compat import arrow_reader, one, scalar  # noqa: E402
from audience_engine.crypto import derive_keys, new_keyinfo, save_keyinfo  # noqa: E402

# USPS codes: states, DC, territories, military. A person with any other state value is
# "state unknown" for the sensitive rules (compliance.yaml withhold_sensitive_when_state_unknown).
USPS = sorted("""AL AK AZ AR CA CO CT DE FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE
NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY DC PR VI GU AS MP AA AE AP""".split())
USPS_SQL = "(" + ", ".join(f"'{s}'" for s in USPS) + ")"

# One ZIP value everywhere (stored column, place traits, key order): 1-5 digits are padded
# ('1234' -> '01234'), ZIP+4 keeps its first five; anything else is kept as sent (and
# check_delivery.py warns about it), never cut short into someone else's ZIP.
ZIP5_SQL = ("CASE WHEN regexp_full_match(trim(CAST(zip5 AS VARCHAR)), '[0-9]{1,5}') "
            "THEN lpad(trim(CAST(zip5 AS VARCHAR)), 5, '0') "
            "WHEN regexp_full_match(trim(CAST(zip5 AS VARCHAR)), '[0-9]{5}-?[0-9]{4}') "
            "THEN left(trim(CAST(zip5 AS VARCHAR)), 5) "
            "ELSE NULLIF(trim(CAST(zip5 AS VARCHAR)), '') END")

SUPPRESSION_HASHES = "suppression_hashes.parquet"  # optional: written by build/update.py

RAW_FILES = {
    "people.parquet": ["source_person_id", "first_name", "last_name", "street", "city", "state",
                       "zip5", "county", "dma", "cbsa", "birth_year", "gender"],
    "person_contacts.parquet": ["source_person_id", "kind", "value", "rank", "phone_type"],
    "person_traits.parquet": ["source_person_id", "trait_code"],
    "trait_catalog_person.parquet": ["trait_code", "domain", "name", "value", "label",
                                     "description", "sensitive_category"],
    "businesses.parquet": ["source_business_id", "name", "street", "city", "state", "zip5",
                           "county", "dma", "cbsa", "website", "industry", "employee_range"],
    "business_contacts.parquet": ["source_business_id", "kind", "value", "rank"],
    "business_traits.parquet": ["source_business_id", "trait_code"],
    "trait_catalog_business.parquet": ["trait_code", "domain", "name", "value", "label",
                                       "description", "sensitive_category"],
    "employment.parquet": ["source_business_id", "source_person_id"],
    "suppression.parquet": ["kind", "value"],
}
GEO_COLUMNS = ["state", "zip5", "county", "dma", "cbsa"]

# Age groups a person can be searched by. Five years wide, so "35 to 50" is close to exact,
# with a break at 21. The age is the one reached in the build year (only birth year is known).
AGE_GROUPS = [(18, 20), (21, 24)] + [(a, a + 4) for a in range(25, 85, 5)] + [(85, None)]
EMPLOYEE_GROUPS = [(1, 9), (10, 49), (50, 199), (200, 499), (500, 999), (1000, 4999), (5000, 9999), (10000, None)]


def _groups(expr, groups):
    """SQL CASE: the group ("35-39", "85+") a number falls in, else NULL."""
    return "CASE " + " ".join(f"WHEN {expr} BETWEEN {a} AND {b} THEN '{a}-{b}'" if b else f"WHEN {expr} >= {a} THEN '{a}+'"
                              for a, b in groups) + " END"


# Traits the build makes from the record itself, so the facts every record carries can be
# searched and not just exported: (domain, name, value SQL, label SQL, description SQL).
# One is left out when the delivery's own catalog already has a trait of that name.
RECORD_TRAITS = {
    "person": [
        ("demographic", "age", _groups("{year} - birth_year", AGE_GROUPS),
         "'Age: ' || replace(replace(value, '-', ' to '), '+', ' and over')",
         "'Aged ' || replace(replace(value, '-', ' to '), '+', ' and over') || ' in {year}, by birth year'"),
        ("demographic", "gender",
         "CASE WHEN upper(trim(gender)) IN ('M', 'MALE') THEN 'Male' WHEN upper(trim(gender)) IN ('F', 'FEMALE') THEN 'Female' END",
         "'Gender: ' || value", "value"),
    ],
    "business": [
        ("industry", "industry", "nullif(trim(replace(industry, '\"', '')), '')", "'Industry: ' || value", "'Industry: ' || value"),
        ("about", "employees",
         "CASE WHEN regexp_full_match(trim(employee_range), '[0-9]{{1,9}}') THEN "
         + _groups("TRY_CAST(trim(employee_range) AS BIGINT)", EMPLOYEE_GROUPS)
         + " ELSE nullif(trim(replace(employee_range, '\"', '')), '') END",
         "'Employees: ' || value", "'Has ' || value || ' employees'"),
    ],
}
# Names under which a delivery may bring the same fact as its own trait.
SAME_FACT = {"age": ["age", "age_range", "age_band"], "gender": ["gender", "sex"], "industry": ["industry"],
             "employees": ["employees", "employee_range", "employee_count_range"]}


# Traits for who can be reached, from the same bitmaps as the "with email" counts: (contact kind, name, label).
REACH_TRAITS = [("email", "has_email", "Has an email address"), ("phone", "has_phone", "Has a phone number")]


def reach_traits(con, raw_catalog_view):
    """The REACH_TRAITS the delivery's own catalog doesn't already have."""
    own = {r[0] for r in con.execute(f"SELECT DISTINCT lower(name) FROM {raw_catalog_view} WHERE domain = 'contact'").fetchall()}
    return [t for t in REACH_TRAITS if t[1] not in own]


def record_traits(con, entity, raw_catalog_view, year):
    """The RECORD_TRAITS this delivery needs, with {year} filled in."""
    own = {r[0] for r in con.execute(f"SELECT DISTINCT lower(name) FROM {raw_catalog_view} WHERE name IS NOT NULL").fetchall()}
    return [(d, n, *(x.format(year=year) for x in sql)) for d, n, *sql in RECORD_TRAITS[entity]
            if not own & set(SAME_FACT[n])]


class BuildError(SystemExit):
    pass


class Log:
    def __init__(self, path):
        self.path, self.t0 = path, time.time()
        os.makedirs(os.path.dirname(path), exist_ok=True)
        self.f = open(path, "a")

    def step(self, name, **info):
        rec = {"t": round(time.time() - self.t0, 2), "step": name, **info}
        self.f.write(json.dumps(rec, default=str) + "\n"); self.f.flush()
        extra = ", ".join(f"{k}={v:,}" if isinstance(v, int) else f"{k}={v}" for k, v in info.items())
        print(f"[{rec['t']:>8.1f}s] {name}" + (f": {extra}" if extra else ""))


def q(path: str) -> str:
    return "'" + path.replace("'", "''") + "'"


# ---------------------------------------------------------------- setup

def enable_encrypted_writes(con, insecure: bool, log: Log):
    """Secure encrypted writes need DuckDB's httpfs extension (it provides OpenSSL)."""
    for stmt in ("LOAD httpfs", "INSTALL httpfs", "LOAD httpfs"):
        try:
            con.execute(stmt)
            if stmt == "LOAD httpfs":
                log.step("crypto", module="httpfs (OpenSSL)")
                return
        except Exception:
            continue
    if not insecure:
        raise BuildError(
            "Could not load DuckDB's httpfs extension, which secure encryption needs.\n"
            "On the build machine (with internet), run once: python -c \"import duckdb; "
            "duckdb.connect().execute('INSTALL httpfs')\"\n"
            "For synthetic test builds only, pass --insecure-test-crypto.")
    con.execute("SET force_mbedtls_unsafe = 'true'")
    log.step("crypto", module="mbedtls (TEST ONLY: not secure)")


def load_rules(path: str, build_date: dt.date):
    with open(path) as f:
        cfg = yaml.safe_load(f)
    age = cfg.get("age", {})
    cutoff = build_date.year - int(age.get("minimum_age", 18))
    extra = [int(e["year"]) for e in age.get("extra_excluded_birth_years", [])
             if build_date < dt.date.fromisoformat(str(e["until"]))]
    future = bool(cfg.get("apply_future_rules", True))
    withheld = []  # (category, state)
    notes = {}     # category -> sorted states
    for r in cfg.get("sensitive_rules", []):
        eff = r.get("effective_from")
        active = eff is None or future or dt.date.fromisoformat(str(eff)) <= build_date
        if not active:
            continue
        for cat in r["categories"]:
            for st in r["states"]:
                withheld.append((cat, st))
                notes.setdefault(cat, set()).add(st)
    residents = cfg.get("residents_left_out") or {}
    left_out = residents.get("states")   # None = nobody has decided yet (a real build refuses)
    bad = [st for st in left_out or [] if st not in USPS]
    if bad:
        raise BuildError(f"compliance.yaml residents_left_out: not USPS state codes: {bad}")
    return {
        "left_out_states": sorted(left_out or []),
        "left_out_decided": left_out is not None,
        "left_out_unknown": bool(residents.get("leave_out_when_state_unknown", True)),
        "confirmed": bool(cfg.get("confirmed_by_data_team", False)),
        "birth_cutoff": cutoff,
        "extra_years": extra,
        "exclude_unknown": bool(age.get("exclude_unknown_birth_year", False)),
        "withheld": withheld,
        "notes": {k: sorted(v) for k, v in notes.items()},
        "suppression": bool(cfg.get("suppression", {}).get("enabled", True)),
        "unknown_state_withhold": bool(cfg.get("withhold_sensitive_when_state_unknown", True)),
        "insight_no_sensitive": bool(cfg.get("insight_leaves_out_sensitive_traits", True)),
        "known_limits": known_limits(cfg, withheld),
    }


NO_EMPLOYMENT_LIMIT = ("This delivery doesn't link people to the businesses they work at, so "
                       "\"People at businesses\" searches are not available.")


def known_limits(cfg, withheld):
    """Lines for the app's Data info page: the rules applied, then compliance.yaml known_limits."""
    age = int(cfg.get("age", {}).get("minimum_age", 18))
    out = [f"Nobody under {age} is included."]
    left_out = (cfg.get("residents_left_out") or {}).get("states")
    if left_out:
        out.append(f"People who live in {', '.join(sorted(left_out))} are not included.")
    if withheld:
        out.append("Religion and other sensitive traits are withheld for residents of some states "
                   "under state privacy laws, so their counts are lower than the trait's national "
                   "size. Each such trait shows a note.")
    return out + [str(x) for x in cfg.get("known_limits") or []]


# ---------------------------------------------------------------- steps

def delivery(raw, mapping_path=None, con=None):
    """The delivery's tables (build/raw_files.py): files or folders of parts, Parquet or CSV,
    with an optional column mapping. Accepts a folder or a Delivery."""
    if isinstance(raw, raw_files.Delivery):
        return raw
    try:
        return raw_files.Delivery(raw, mapping_path, con, required=RAW_FILES)
    except raw_files.MappingError as e:
        raise BuildError(f"Column mapping: {e}")


def raw_source(raw, name):
    """SQL for one table under the raw-format column names."""
    d = delivery(raw)
    try:
        files, _ = d.locate(name)
    except raw_files.AmbiguousTable as e:
        raise BuildError(str(e))
    if files is None:
        raise BuildError(f"Missing file in delivery: {name}")
    if not files:
        raise BuildError(f"{name}: folder has no part files")
    try:
        return d.sql(name)
    except raw_files.MappingError as e:
        raise BuildError(f"{name}: {e}")


def step_validate(con, raw, manifest, log, compliance_path=None, build_date=None):
    raw = delivery(raw)
    if compliance_path:
        # Blocking format checks (build/check_delivery.py): types, state codes and sensitive
        # categories that compliance.yaml doesn't name would silently skip a privacy rule.
        import check_delivery
        rep = check_delivery.check(raw.raw, compliance_path, build_date, quick=True,
                                   delivery=raw)
        if rep.blocking:
            msgs = "\n".join(f"  {i['check']}: {i['message']}"
                              + (f" ({i['count']:,})" if isinstance(i["count"], int) else "")
                              for i in rep.blocking)
            raise BuildError("The delivery has blocking problems (details: python "
                             "build/check_delivery.py --raw <folder>):\n" + msgs)
    counts = manifest.get("row_counts", {})
    for name, cols in RAW_FILES.items():
        src = raw_source(raw, name)
        have = [r[0] for r in con.execute(f"DESCRIBE SELECT * FROM {src}").fetchall()]
        missing = [c for c in cols if c not in have]
        if missing:
            raise BuildError(f"{name} is missing columns: {missing}")
        n = scalar(con, f"SELECT count(*) FROM {src}")
        if name in counts and int(counts[name]) != n:
            raise BuildError(f"{name}: manifest says {counts[name]:,} rows, file has {n:,}")
        log.step("validate", file=name, rows=n, parts=len(raw.locate(name)[0]))
    for name, col in [("people.parquet", "source_person_id"),
                      ("businesses.parquet", "source_business_id")]:
        dup = scalar(con, f"SELECT count(*) - count(DISTINCT {col}) FROM {raw_source(raw, name)}")
        if dup:
            raise BuildError(f"{name}: {dup:,} duplicate {col} values")


def create_views(con, raw):
    raw = delivery(raw)
    for name in RAW_FILES:
        view = "raw_" + name.replace(".parquet", "")
        # IDs are text on the drive whatever type the delivery used (numbers are common).
        ids = [c for c in RAW_FILES[name] if c in ("source_person_id", "source_business_id")]
        repl = [f"CAST({c} AS VARCHAR) AS {c}" for c in ids]
        if "zip5" in RAW_FILES[name]:
            repl.append(f"{ZIP5_SQL} AS zip5")
        cast = (" REPLACE (" + ", ".join(repl) + ")") if repl else ""
        con.execute(f"CREATE OR REPLACE VIEW {view} AS SELECT *{cast} FROM {raw_source(raw, name)}")
    norm = ("CASE WHEN kind IN ('email', 'maid') THEN lower(trim(value)) "
            "ELSE right(regexp_replace(value, '[^0-9]', '', 'g'), 10) END")
    con.execute(f"CREATE OR REPLACE VIEW n_person_contacts AS SELECT source_person_id, kind, {norm} AS value, rank, phone_type FROM raw_person_contacts")
    con.execute(f"CREATE OR REPLACE VIEW n_business_contacts AS SELECT source_business_id, kind, {norm} AS value, rank FROM raw_business_contacts")
    con.execute(f"CREATE OR REPLACE VIEW n_suppression AS SELECT DISTINCT kind, {norm} AS value FROM raw_suppression")
    # Earlier deliveries' suppression lists, carried as SHA-256 of the normalised value
    # (build/update.py writes suppression_hashes.parquet), so a partial update re-applies them.
    hashes = os.path.join(raw.raw, SUPPRESSION_HASHES)
    carried = (f" UNION SELECT kind, hash FROM read_parquet({q(hashes)})" if os.path.exists(hashes) else "")
    con.execute("CREATE OR REPLACE VIEW n_suppression_hash AS "
                f"SELECT DISTINCT kind, sha256(value) AS hash FROM n_suppression{carried}")
    con.execute(f"CREATE OR REPLACE TEMP TABLE carried_hashes AS SELECT {'TRUE' if carried else 'FALSE'} AS present")


def left_out_sql(rules):
    """SQL condition for people left out because of where they live, or None. The state is
    compared trimmed and upper-cased so " ca" can't slip past; anything that still isn't a
    USPS code ("California") counts as unknown."""
    if not rules["left_out_states"]:
        return None
    st = "upper(trim(coalesce(state, '')))"
    states = ", ".join(f"'{x}'" for x in rules["left_out_states"])
    cond = f"{st} IN ({states})"
    if rules["left_out_unknown"]:
        cond += f" OR {st} NOT IN {USPS_SQL}"
    return f"({cond})"


def step_compliance_and_keys(con, rules, log):
    extra = ",".join(str(y) for y in rules["extra_years"]) or "NULL"
    unknown = "TRUE" if rules["exclude_unknown"] else "FALSE"
    con.execute(f"""
        CREATE TABLE excl_people AS
        SELECT source_person_id, 'age' AS reason FROM raw_people
        WHERE birth_year >= {rules['birth_cutoff']} OR birth_year IN ({extra})
           OR (birth_year IS NULL AND {unknown})
           OR source_person_id IS NULL OR source_person_id = ''
    """)
    log.step("compliance", removed_under_age=scalar(con, "SELECT count(*) FROM excl_people"))
    if left_out_sql(rules):
        con.execute(f"INSERT INTO excl_people SELECT source_person_id, 'residence' FROM raw_people WHERE {left_out_sql(rules)}")
        log.step("compliance", left_out_by_residence=scalar(
            con, "SELECT count(DISTINCT source_person_id) FROM excl_people WHERE reason = 'residence'"))
    if rules["suppression"]:
        con.execute("""INSERT INTO excl_people
            SELECT DISTINCT c.source_person_id, 'suppressed' FROM n_person_contacts c
            JOIN n_suppression s USING (kind, value)""")
        con.execute("""CREATE TABLE excl_biz AS
            SELECT DISTINCT c.source_business_id FROM n_business_contacts c
            JOIN n_suppression s USING (kind, value)""")
        if scalar(con, "SELECT present FROM carried_hashes"):
            con.execute("""INSERT INTO excl_people
                SELECT DISTINCT c.source_person_id, 'suppressed' FROM n_person_contacts c
                JOIN n_suppression_hash s ON s.kind = c.kind AND s.hash = sha256(c.value)""")
            con.execute("""INSERT INTO excl_biz
                SELECT DISTINCT c.source_business_id FROM n_business_contacts c
                JOIN n_suppression_hash s ON s.kind = c.kind AND s.hash = sha256(c.value)""")
    else:
        con.execute("CREATE TABLE excl_biz (source_business_id VARCHAR)")
    log.step("compliance",
             removed_suppressed_people=scalar(con, "SELECT count(DISTINCT source_person_id) FROM excl_people WHERE reason='suppressed'"),
             removed_suppressed_businesses=scalar(con, "SELECT count(DISTINCT source_business_id) FROM excl_biz"))

    con.execute("""
        CREATE TABLE people_k AS
        SELECT (row_number() OVER (ORDER BY state, zip5, source_person_id) - 1)::UINTEGER AS person_key, p.*
        FROM raw_people p
        WHERE NOT EXISTS (SELECT 1 FROM excl_people e WHERE e.source_person_id = p.source_person_id)
    """)
    con.execute("""
        CREATE TABLE biz_k AS
        SELECT (row_number() OVER (ORDER BY state, zip5, source_business_id) - 1)::UINTEGER AS business_key, b.*
        FROM raw_businesses b
        WHERE b.source_business_id IS NOT NULL AND b.source_business_id <> ''
          AND NOT EXISTS (SELECT 1 FROM excl_biz e WHERE e.source_business_id = b.source_business_id)
    """)
    log.step("keys", people=scalar(con, "SELECT count(*) FROM people_k"),
             businesses=scalar(con, "SELECT count(*) FROM biz_k"))


def step_tables(con, log):
    con.execute("""CREATE TABLE tgt.people AS
        SELECT person_key, source_person_id, first_name, last_name, street, city, state,
               zip5, county, dma, cbsa, birth_year, gender
        FROM people_k ORDER BY person_key""")
    con.execute("""CREATE TABLE tgt.contacts AS
        SELECT k.person_key, c.kind, c.value, c.rank, c.phone_type
        FROM n_person_contacts c JOIN people_k k USING (source_person_id)
        WHERE c.value IS NOT NULL AND c.value <> ''
        ORDER BY k.person_key, c.kind, c.rank""")
    con.execute("""CREATE TABLE tgt.businesses AS
        SELECT business_key, source_business_id, name, street, city, state,
               zip5, county, dma, cbsa, website, industry, employee_range
        FROM biz_k ORDER BY business_key""")
    con.execute("""CREATE TABLE tgt.business_contacts AS
        SELECT k.business_key, c.kind, c.value, c.rank
        FROM n_business_contacts c JOIN biz_k k USING (source_business_id)
        WHERE c.value IS NOT NULL AND c.value <> ''
        ORDER BY k.business_key, c.kind, c.rank""")
    con.execute("""CREATE TABLE tgt.employment AS
        SELECT DISTINCT b.business_key, p.person_key
        FROM raw_employment e
        JOIN biz_k b USING (source_business_id)
        JOIN people_k p USING (source_person_id)
        ORDER BY b.business_key, p.person_key""")
    # The suppression list as hashes, so a later partial update can apply it again.
    con.execute("CREATE TABLE tgt.suppression_hashes AS SELECT kind, hash FROM n_suppression_hash ORDER BY kind, hash")
    dropped = scalar(con, "SELECT count(*) FROM raw_employment") - scalar(con, "SELECT count(*) FROM tgt.employment")
    log.step("tables", contacts=scalar(con, "SELECT count(*) FROM tgt.contacts"),
             business_contacts=scalar(con, "SELECT count(*) FROM tgt.business_contacts"),
             employment_links=scalar(con, "SELECT count(*) FROM tgt.employment"),
             employment_links_dropped=dropped)


def build_catalog(con, entity, raw_catalog_view, keyed_table, rules, made=(), reach=()):
    """Create temp catalog `cat_<entity>` with integer trait_id, including geo traits and the
    traits made from the record itself (`made`, from record_traits)."""
    geo_union = " UNION ALL ".join(
        f"SELECT DISTINCT 'geo.{c}=' || {c} AS trait_code, 'geo' AS domain, '{c}' AS name, "
        f"{c} AS value, '{c.upper() if c in ('dma', 'cbsa') else c.title()}: ' || {c} AS label, "
        f"'Lives or is located in {c} ' || {c} AS description, NULL AS sensitive_category "
        f"FROM {keyed_table} WHERE {c} IS NOT NULL"
        for c in GEO_COLUMNS)
    for d, n, value, label, desc in made:
        geo_union += (f" UNION ALL SELECT '{d}.{n}=' || value AS trait_code, '{d}' AS domain, '{n}' AS name, value, "
                      f"{label} AS label, {desc} AS description, NULL AS sensitive_category "
                      f"FROM (SELECT DISTINCT {value} AS value FROM {keyed_table}) WHERE value IS NOT NULL")
    for _, name, label in reach:
        geo_union += (f" UNION ALL SELECT 'contact.{name}=true', 'contact', '{name}', 'true', '{label}', "
                      f"'{label} on this drive', NULL")
    con.execute(f"""
        CREATE TABLE cat_{entity} AS
        SELECT (row_number() OVER (ORDER BY domain, trait_code) - 1)::INTEGER AS trait_id, *
        FROM (SELECT trait_code, domain, name, value, label, description, sensitive_category
              FROM {raw_catalog_view} UNION ALL {geo_union})
    """)
    notes = [(cat, "Withheld for residents of " + ", ".join(sts)
              + " under state privacy laws, so counts are lower than the trait's national size.")
             for cat, sts in rules["notes"].items()]
    con.execute(f"CREATE TABLE notes_{entity} (sensitive_category VARCHAR, availability_note VARCHAR)")
    if notes and entity == "person":
        con.executemany(f"INSERT INTO notes_{entity} VALUES (?, ?)", notes)


def step_memberships(con, rules, log, work, rows_per_bucket, made=None):
    """Write trait memberships to Parquet, split into buckets by trait_id.

    Each trait lands wholly in one bucket (trait_id % n_buckets), so bitmaps can be built
    one bucket at a time: every sort fits in memory however large the full data is. At
    real scale (175 M people x hundreds of traits) the memberships run to tens of billions
    of rows; one global sort would need hours and terabytes of spill.
    """
    unknown_state = "TRUE" if rules["unknown_state_withhold"] else "FALSE"
    con.execute("CREATE TABLE withheld (category VARCHAR, state VARCHAR)")
    if rules["withheld"]:
        con.executemany("INSERT INTO withheld VALUES (?, ?)", rules["withheld"])
    geo_p = " UNION ALL ".join(
        f"SELECT c.trait_id, p.person_key FROM people_k p JOIN cat_person c "
        f"ON c.trait_code = 'geo.{g}=' || p.{g}" for g in GEO_COLUMNS)
    made = made or {"person": [], "business": []}
    geo_p += "".join(f" UNION ALL SELECT c.trait_id, p.person_key FROM people_k p JOIN cat_person c "
                     f"ON c.trait_code = '{d}.{n}=' || ({value})" for d, n, value, *_ in made["person"])
    con.execute(f"""
        CREATE VIEW mem_person_src AS
        SELECT DISTINCT c.trait_id, p.person_key
        FROM raw_person_traits r
        JOIN people_k p USING (source_person_id)
        JOIN cat_person c ON c.trait_code = r.trait_code
        WHERE c.sensitive_category IS NULL OR NOT EXISTS (
            SELECT 1 FROM withheld w WHERE w.category = c.sensitive_category
              AND (w.state = 'ALL' OR w.state = p.state
                   OR ({unknown_state} AND (p.state IS NULL OR p.state NOT IN {USPS_SQL}))))
        UNION ALL {geo_p}
    """)
    geo_b = " UNION ALL ".join(
        f"SELECT c.trait_id, b.business_key FROM biz_k b JOIN cat_business c "
        f"ON c.trait_code = 'geo.{g}=' || b.{g}" for g in GEO_COLUMNS)
    geo_b += "".join(f" UNION ALL SELECT c.trait_id, b.business_key FROM biz_k b JOIN cat_business c "
                     f"ON c.trait_code = '{d}.{n}=' || ({value})" for d, n, value, *_ in made["business"])
    con.execute(f"""
        CREATE VIEW mem_business_src AS
        SELECT DISTINCT c.trait_id, b.business_key
        FROM raw_business_traits r
        JOIN biz_k b USING (source_business_id)
        JOIN cat_business c ON c.trait_code = r.trait_code
        UNION ALL {geo_b}
    """)
    buckets = {}
    for entity, key, raw_view in [("person", "person_key", "raw_person_traits"),
                                  ("business", "business_key", "raw_business_traits")]:
        est = scalar(con, f"SELECT count(*) FROM {raw_view}") + scalar(con, f"SELECT count(*) FROM cat_{entity}")
        n = max(1, -(-est // rows_per_bucket))
        out_dir = os.path.join(work, f"mem_{entity}")
        shutil.rmtree(out_dir, ignore_errors=True)
        # One bucket at a time: the DISTINCT then only ever holds one bucket's rows, so the
        # temp space it needs is a bucket's worth, not the whole table's (at 10 M people with
        # ~80 traits each, a single pass ran a 25 GB disk out of room).
        for b in range(n):
            os.makedirs(os.path.join(out_dir, f"bucket={b}"))
            con.execute(f"""COPY (SELECT trait_id, {key} FROM mem_{entity}_src WHERE trait_id % {n} = {b})
                TO {q(os.path.join(out_dir, f"bucket={b}", "data.parquet"))} (FORMAT parquet)""")
        glob = os.path.join(out_dir, "*", "*.parquet")
        con.execute(f"CREATE VIEW mem_{entity} AS SELECT trait_id, {key}, bucket FROM read_parquet({q(glob)}, hive_partitioning = true)")
        buckets[entity] = (out_dir, n)
    raw_sensitive = scalar(con, """SELECT count(*) FROM (SELECT DISTINCT r.source_person_id, r.trait_code
        FROM raw_person_traits r JOIN people_k p USING (source_person_id)
        JOIN cat_person c ON c.trait_code = r.trait_code WHERE c.sensitive_category IS NOT NULL)""")
    kept_sensitive = scalar(con, """SELECT count(*) FROM mem_person m JOIN cat_person c USING (trait_id)
        WHERE c.sensitive_category IS NOT NULL""")
    unknown = scalar(con, """SELECT count(DISTINCT trait_code) FROM raw_person_traits r
        WHERE NOT EXISTS (SELECT 1 FROM cat_person c WHERE c.trait_code = r.trait_code)""")
    log.step("memberships", person_rows=scalar(con, "SELECT count(*) FROM mem_person"),
             business_rows=scalar(con, "SELECT count(*) FROM mem_business"),
             person_buckets=buckets["person"][1], business_buckets=buckets["business"][1],
             sensitive_withheld=raw_sensitive - kept_sensitive, unknown_trait_codes=unknown)
    return buckets


def step_reach_bitmaps(con, log, reach=None):
    """Who can be reached: one bitmap per entity and contact kind (people with at least one
    email, with at least one phone; same for businesses), so the app shows "with email" /
    "with phone" next to every count instantly, whatever the audience size."""
    con.execute("CREATE TABLE tgt.reach_bitmaps (entity VARCHAR, kind VARCHAR, cardinality BIGINT, bitmap BLOB)")
    sizes = {}
    for entity, table, key in [("person", "tgt.contacts", "person_key"), ("business", "tgt.business_contacts", "business_key")]:
        for kind in ("email", "phone"):
            stream = con.cursor()
            bm = BitMap()
            for batch in arrow_reader(stream, f"SELECT DISTINCT {key} FROM {table} WHERE kind = '{kind}'"):
                bm.update(batch.column(0).to_numpy().astype(np.uint32))
            stream.close()
            bm.run_optimize()
            con.execute("INSERT INTO tgt.reach_bitmaps VALUES (?, ?, ?, ?)", [entity, kind, len(bm), bm.serialize()])
            sizes[f"{entity}_{kind}"] = len(bm)
            # The same people as a trait, so "has a phone number" can be a rule.
            con.execute(f"""INSERT INTO tgt.{'trait' if entity == 'person' else 'business'}_bitmaps
                SELECT c.trait_id, r.cardinality, r.bitmap FROM tgt.reach_bitmaps r JOIN cat_{entity} c
                  ON c.trait_code = 'contact.{dict((k, n) for k, n, _ in (reach or {}).get(entity, [])).get(kind, '')}=true'
                WHERE r.entity = '{entity}' AND r.kind = '{kind}' AND r.cardinality > 0""")
    log.step("reach", **sizes)


AGE_BANDS = [(18, 24), (25, 34), (35, 44), (45, 54), (55, 64), (65, 74), (75, None)]
# Dimensions for audience insight, beyond state (which has place traits): SQL per entity
# giving each record's value. Shared order and labels: engine/audience_engine/store.py.
BREAKDOWNS = {
    "person": {
        "age": "CASE WHEN birth_year IS NULL THEN 'Unknown' "
               + " ".join(f"WHEN {{year}} - birth_year {'BETWEEN ' + str(a) + ' AND ' + str(b) if b else '>= ' + str(a)} "
                          f"THEN '{a}-{b}' " if b else f"WHEN {{year}} - birth_year >= {a} THEN '{a}+' "
                          for a, b in AGE_BANDS)
               + "ELSE 'Unknown' END",
        "gender": "CASE upper(left(trim(coalesce(gender, '')), 1)) WHEN 'M' THEN 'Male' WHEN 'F' THEN 'Female' "
                  "WHEN '' THEN 'Unknown' ELSE 'Other' END",
    },
    "business": {
        "industry": "coalesce(nullif(trim(industry), ''), 'Unknown')",
        "employee_range": "coalesce(nullif(trim(employee_range), ''), 'Unknown')",
    },
}


def step_insight_bitmaps(con, build_date, sample_target, log):
    """Audience insight, precomputed so it is instant at any size:
    - breakdown_bitmaps: one bitmap per value of age band and gender (people) and industry
      and employee range (businesses);
    - sample_bitmaps: when there are more than `sample_target` records, every trait's
      members among a systematic sample (every n-th key; keys run in state and ZIP order,
      so the sample is spread like the data), so a trait profile reads ~1/n of the bitmaps.
      meta profile_sample gives n per entity (1 = no sample: the full bitmaps are used)."""
    con.execute("CREATE TABLE tgt.breakdown_bitmaps (entity VARCHAR, dimension VARCHAR, value VARCHAR, cardinality BIGINT, bitmap BLOB)")
    for entity, dims in BREAKDOWNS.items():
        table, key = ("tgt.people", "person_key") if entity == "person" else ("tgt.businesses", "business_key")
        for dim, expr in dims.items():
            expr = expr.format(year=build_date.year)
            values = [r[0] for r in con.execute(f"SELECT DISTINCT {expr} FROM {table} ORDER BY 1").fetchall()]
            groups = [BitMap() for _ in values]
            stream = con.cursor()
            # Value numbers instead of strings, so each batch is grouped with numpy.
            con.execute("CREATE OR REPLACE TABLE dim_values (vid INTEGER, v VARCHAR)")
            con.executemany("INSERT INTO dim_values VALUES (?, ?)", list(enumerate(values)))
            sql = f"SELECT d.vid, t.{key} FROM {table} t JOIN dim_values d ON d.v = ({expr})"
            for batch in arrow_reader(stream, sql):
                vid = batch.column(0).to_numpy()
                keys = batch.column(1).to_numpy().astype(np.uint32)
                order = np.argsort(vid, kind="stable")
                vid, keys = vid[order], keys[order]
                cuts = np.flatnonzero(np.diff(vid)) + 1
                for a, b in zip(np.concatenate([[0], cuts]), np.concatenate([cuts, [len(vid)]])):
                    if b > a:
                        groups[int(vid[a])].update(keys[a:b])
            stream.close()
            for v, bm in zip(values, groups):
                bm.run_optimize()
                con.execute("INSERT INTO tgt.breakdown_bitmaps VALUES (?, ?, ?, ?, ?)",
                            [entity, dim, v, len(bm), bm.serialize()])
    con.execute("CREATE TABLE tgt.sample_bitmaps (entity VARCHAR, trait_id INTEGER, cardinality BIGINT, bitmap BLOB)")
    rates = {}
    for entity, table, bm_table in [("person", "tgt.people", "tgt.trait_bitmaps"),
                                    ("business", "tgt.businesses", "tgt.business_bitmaps")]:
        n = scalar(con, f"SELECT count(*) FROM {table}")
        rate = max(1, -(-n // sample_target)) if sample_target else 1
        rates[entity] = rate
        if rate == 1:
            continue
        sample = BitMap(range(0, n, rate))
        stream = con.cursor()
        rows = stream.execute(f"""SELECT b.trait_id, b.bitmap FROM {bm_table} b JOIN cat_{entity} c USING (trait_id)
            WHERE c.domain <> 'geo' ORDER BY b.trait_id""")
        while True:
            chunk = rows.fetchmany(256)
            if not chunk:
                break
            out = []
            for tid, blob in chunk:
                s_bm = BitMap.deserialize(blob) & sample
                s_bm.run_optimize()
                out.append((entity, tid, len(s_bm), s_bm.serialize()))
            con.executemany("INSERT INTO tgt.sample_bitmaps VALUES (?, ?, ?, ?)", out)
        stream.close()
    log.step("insight", person_sample_every=rates["person"], business_sample_every=rates["business"],
             breakdowns=scalar(con, "SELECT count(*) FROM tgt.breakdown_bitmaps"))
    return rates


def step_bitmaps(con, entity, key_col, bucket_info, log, flush_every=256):
    table = f"tgt.{'trait' if entity == 'person' else 'business'}_bitmaps"
    con.execute(f"CREATE TABLE {table} (trait_id INTEGER, cardinality BIGINT, bitmap BLOB)")
    out_dir, n_buckets = bucket_info
    pending, n_traits = [], 0

    def flush():
        if not pending:
            return
        tbl = pa.table({"trait_id": pa.array([p[0] for p in pending], pa.int32()),
                        "cardinality": pa.array([p[1] for p in pending], pa.int64()),
                        "bitmap": pa.array([p[2] for p in pending], pa.binary())})
        con.register("bm_batch", tbl)
        con.execute(f"INSERT INTO {table} SELECT * FROM bm_batch")
        con.unregister("bm_batch")
        pending.clear()

    for b in range(n_buckets):
        files = os.path.join(out_dir, f"bucket={b}", "*.parquet")
        if not os.path.isdir(os.path.join(out_dir, f"bucket={b}")):
            continue
        stream = con.cursor()  # separate connection, so inserts can run while streaming
        reader = arrow_reader(stream, f"SELECT trait_id, {key_col} FROM read_parquet({q(files)}) ORDER BY trait_id, {key_col}")
        cur_id, cur_bm = None, None
        for batch in reader:
            tid = batch.column(0).to_numpy()
            keys = batch.column(1).to_numpy().astype(np.uint32)
            if len(tid) == 0:
                continue
            cuts = np.flatnonzero(np.diff(tid)) + 1
            starts = np.concatenate([[0], cuts]); ends = np.concatenate([cuts, [len(tid)]])
            for s, e in zip(starts, ends):
                t = int(tid[s])
                if t != cur_id:
                    if cur_bm is not None:
                        cur_bm.run_optimize()
                        pending.append((cur_id, len(cur_bm), cur_bm.serialize())); n_traits += 1
                        if len(pending) >= flush_every:
                            flush()
                    cur_id, cur_bm = t, BitMap()
                cur_bm.update(keys[s:e])
        if cur_bm is not None:
            cur_bm.run_optimize()
            pending.append((cur_id, len(cur_bm), cur_bm.serialize())); n_traits += 1
        stream.close()
        flush()
    log.step("bitmaps", entity=entity, traits=n_traits, buckets=n_buckets)


def step_catalog_tables(con):
    for entity, bm_table, out in [("person", "trait_bitmaps", "traits"),
                                  ("business", "business_bitmaps", "business_traits")]:
        con.execute(f"""
            CREATE TABLE tgt.{out} AS
            SELECT c.trait_id, c.trait_code, c.domain, c.name, c.value, c.label, c.description,
                   c.sensitive_category, n.availability_note,
                   lower(concat_ws(' ', c.label, c.description, c.domain, c.value)) AS search_text,
                   coalesce(b.cardinality, 0) AS size,
                   NULL::FLOAT[] AS embedding
            FROM cat_{entity} c
            LEFT JOIN tgt.{bm_table} b USING (trait_id)
            LEFT JOIN notes_{entity} n USING (sensitive_category)
            ORDER BY c.trait_id
        """)


def embedding_text(label, description) -> str:
    """What the model reads for a trait: its label, then its description if it adds anything."""
    label = (label or "").strip()
    desc = (description or "").strip()
    return f"{label}. {desc}" if desc and desc.lower() != label.lower() else label


def step_embeddings(con, model_dir, out, log):
    """Phase 3c: put the model on the drive and store a vector for every non-place trait.

    Places (domain geo) are found by name, so they get no vector (NULL), which keeps tens of
    thousands of ZIP codes out of the model step. The app embeds the query with the same
    model (core/src/embed.rs) and compares.
    """
    import pyarrow as pa
    from audience_engine.embedder import CONFIG, Embedder

    if not os.path.isfile(os.path.join(model_dir, CONFIG)):
        raise BuildError(f"{model_dir}: no {CONFIG} (see engine/audience_engine/embedder.py)")
    dest = os.path.join(out, "data", "models", os.path.basename(os.path.normpath(model_dir)))
    if os.path.exists(dest):
        shutil.rmtree(dest)
    shutil.copytree(model_dir, dest)
    emb = Embedder(dest)
    counts = {}
    for table in ("traits", "business_traits"):
        rows = con.execute(f"SELECT trait_id, label, description FROM tgt.{table} "
                           "WHERE domain <> 'geo' ORDER BY trait_id").fetchall()
        vecs = emb.embed(embedding_text(r[1], r[2]) for r in rows)
        arr = pa.table({"trait_id": pa.array([r[0] for r in rows], pa.int32()),
                        "embedding": pa.array([v.tolist() for v in vecs], pa.list_(pa.float32()))})
        con.register("emb_in", arr)
        con.execute(f"UPDATE tgt.{table} SET embedding = e.embedding::FLOAT[] FROM emb_in e "
                    f"WHERE tgt.{table}.trait_id = e.trait_id")
        con.unregister("emb_in")
        counts[table] = len(rows)
    log.step("embeddings", model=emb.name, dim=emb.dim, **counts)
    return {"name": emb.name, "folder": os.path.basename(dest), "dim": emb.dim}


def step_verify(con, rules, raw, log, sample=1000, made=None, reach=None):
    problems = []
    # 1. bitmap counts match membership counts (memberships are written distinct, so a
    #    duplicate row would also show up here as a count above the bitmap's)
    for entity, bm in [("person", "trait_bitmaps"), ("business", "business_bitmaps")]:
        bad = scalar(con, f"""SELECT count(*) FROM (
            SELECT trait_id, count(*) n FROM mem_{entity} GROUP BY trait_id) m
            FULL JOIN tgt.{bm} b USING (trait_id)
            WHERE m.n IS DISTINCT FROM b.cardinality AND trait_id NOT IN (SELECT trait_id FROM cat_{entity}
                WHERE trait_code IN ({', '.join(f"'contact.{n}=true'" for _, n, _ in (reach or {}).get(entity, [])) or 'NULL'}))""")
        if bad:
            problems.append(f"{entity}: {bad} traits whose bitmap count differs from memberships")
    # 1b. reach bitmaps match the contacts they were built from
    for entity, table, key in [("person", "contacts", "person_key"), ("business", "business_contacts", "business_key")]:
        for kind in ("email", "phone"):
            want = scalar(con, f"SELECT count(DISTINCT {key}) FROM tgt.{table} WHERE kind = '{kind}'")
            got = scalar(con, "SELECT cardinality FROM tgt.reach_bitmaps WHERE entity = ? AND kind = ?", [entity, kind])
            if got != want:
                problems.append(f"{entity}: 'with {kind}' bitmap holds {got}, contacts say {want}")
            for k, n, _ in (reach or {}).get(entity, []):
                size = scalar(con, f"SELECT coalesce(max(size), 0) FROM tgt.{'traits' if entity == 'person' else 'business_traits'} WHERE trait_code = 'contact.{n}=true'") if k == kind else want
                if size != want:
                    problems.append(f"{entity}: contact.{n} holds {size}, contacts say {want}")
    # 2. nobody under age
    extra = ",".join(str(y) for y in rules["extra_years"]) or "NULL"
    minors = scalar(con, f"SELECT count(*) FROM tgt.people WHERE birth_year >= {rules['birth_cutoff']} OR birth_year IN ({extra})")
    if minors:
        problems.append(f"{minors} people at or under the age cutoff remain")
    # 2b. nobody from a state whose residents are left out
    if left_out_sql(rules):
        n = scalar(con, f"SELECT count(*) FROM tgt.people WHERE {left_out_sql(rules)}")
        if n:
            problems.append(f"{n} people from states that are left out remain")
    # 3. no withheld trait for a listed state (bitmap intersection)
    sens = con.execute("SELECT trait_id, sensitive_category FROM tgt.traits WHERE sensitive_category IS NOT NULL").fetchall()
    state_ids = dict(con.execute("SELECT value, trait_id FROM tgt.traits WHERE domain='geo' AND name='state'").fetchall())
    bms = {}

    def bm(tid):
        if tid not in bms:
            row = one(con, "SELECT bitmap FROM tgt.trait_bitmaps WHERE trait_id = ?", [tid])
            bms[tid] = BitMap.deserialize(row[0]) if row else BitMap()
        return bms[tid]
    withheld = {}
    for cat, st in rules["withheld"]:
        withheld.setdefault(cat, set()).add(st)
    leaks = 0
    for tid, cat in sens:
        for st in withheld.get(cat, ()):
            if st == "ALL":
                leaks += len(bm(tid))
            elif st in state_ids:
                leaks += bm(tid).intersection_cardinality(bm(state_ids[st]))
    if rules["unknown_state_withhold"]:
        # people whose state is empty or not a USPS code get no sensitive trait with a rule
        unknown = BitMap(k for (k,) in con.execute(
            f"SELECT person_key FROM tgt.people WHERE state IS NULL OR state NOT IN {USPS_SQL}").fetchall())
        if unknown:
            for tid, cat in sens:
                if withheld.get(cat):
                    leaks += bm(tid).intersection_cardinality(unknown)
    if leaks:
        problems.append(f"{leaks} withheld sensitive memberships leaked")
    # 4. no suppressed identifier remains
    if rules["suppression"]:
        sup = scalar(con, """SELECT count(*) FROM tgt.contacts c JOIN n_suppression s USING (kind, value)""")
        sup += scalar(con, """SELECT count(*) FROM tgt.business_contacts c JOIN n_suppression s USING (kind, value)""")
        if scalar(con, "SELECT present FROM carried_hashes"):
            for t in ("contacts", "business_contacts"):
                sup += scalar(con, f"""SELECT count(*) FROM tgt.{t} c
                    JOIN n_suppression_hash s ON s.kind = c.kind AND s.hash = sha256(c.value)""")
        if sup:
            problems.append(f"{sup} suppressed identifiers remain")
    # 5. employment keys valid
    orphans = scalar(con, """SELECT count(*) FROM tgt.employment e
        WHERE e.person_key >= (SELECT count(*) FROM tgt.people)
           OR e.business_key >= (SELECT count(*) FROM tgt.businesses)""")
    if orphans:
        problems.append(f"{orphans} employment links point outside the tables")
    # 6. keys dense and ordered
    n = scalar(con, "SELECT count(*) FROM tgt.people")
    if n and scalar(con, "SELECT max(person_key) FROM tgt.people") != n - 1:
        problems.append("person_key is not dense 0..N-1")
    # 7. random round trip against the raw file
    ids = [r[0] for r in con.execute(f"SELECT source_person_id FROM tgt.people USING SAMPLE {sample} ROWS").fetchall()]
    if ids:
        mism = scalar(con, f"""SELECT count(*) FROM tgt.people t JOIN raw_people r USING (source_person_id)
            WHERE t.source_person_id IN (SELECT unnest(?::VARCHAR[]))
              AND (t.last_name IS DISTINCT FROM r.last_name OR t.state IS DISTINCT FROM r.state
                   OR t.birth_year IS DISTINCT FROM r.birth_year)""", [ids])
        if mism:
            problems.append(f"{mism} of {len(ids)} sampled people differ from the raw file")
    # 8. every record is in exactly one group of each trait made from it (age, gender, ...)
    for entity, table, traits, bm in [("person", "people", "traits", "trait_bitmaps"),
                                      ("business", "businesses", "business_traits", "business_bitmaps")]:
        for d, n, value, *_ in (made or {}).get(entity, []):
            want = scalar(con, f"SELECT count({value}) FROM tgt.{table}")
            got = scalar(con, f"""SELECT coalesce(sum(b.cardinality), 0) FROM tgt.{bm} b JOIN tgt.{traits} t USING (trait_id)
                WHERE t.domain = '{d}' AND t.name = '{n}'""")
            if got != want:
                problems.append(f"{entity}: {d}.{n} holds {got} records, the table says {want}")
    log.step("verify", checks=9, problems=len(problems))
    if problems:
        raise BuildError("Verification failed:\n  - " + "\n  - ".join(problems))


def sha256(path, buf=8 << 20):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(buf):
            h.update(chunk)
    return h.hexdigest()


def write_manifest(out):
    lines = []
    rels = ["data/audience.duckdb", "data/keyinfo.json"]
    models = os.path.join(out, "data", "models")
    for dirpath, _, files in sorted(os.walk(models)) if os.path.isdir(models) else []:
        for name in sorted(files):
            rels.append(os.path.relpath(os.path.join(dirpath, name), out).replace(os.sep, "/"))
    for rel in rels:
        lines.append(f"{sha256(os.path.join(out, rel))}  {rel}")
    with open(os.path.join(out, "MANIFEST.sha256"), "w") as f:
        f.write("\n".join(lines) + "\n")


README = """DATAX DRIVE

1. Plug this drive into a USB-C port (10 Gbps or faster). Computer needs 32 GB RAM.
2. Open the "Open DataX" file for your computer (see START HERE.txt). The apps are in app/.
3. Enter the passphrase. Without it the data cannot be opened. There is no recovery.

Always eject this drive before unplugging it (it is formatted exFAT, which has no journal).
Exports in exports/ are NOT encrypted: delete them once used.
To check a backup copy: python build/verify_drive.py <drive>/AUDIENCE
"""


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--raw", required=True, help="folder with the raw delivery")
    ap.add_argument("--out", required=True, help="output drive folder, e.g. /Volumes/DATAX/AUDIENCE")
    ap.add_argument("--mapping", default=None,
                    help="column mapping for a delivery that uses its own names (docs/raw-format.md)")
    ap.add_argument("--compliance", default=os.path.join(os.path.dirname(__file__), "..", "compliance.yaml"))
    ap.add_argument("--build-date", default=dt.date.today().isoformat())
    ap.add_argument("--work", default=None, help="spill folder on the build machine's internal disk")
    ap.add_argument("--memory-limit", default=None, help="DuckDB memory limit, e.g. 48GB")
    ap.add_argument("--allow-unconfirmed-rules", action="store_true",
                    help="allow compliance.yaml with confirmed_by_data_team: false (synthetic only)")
    ap.add_argument("--insecure-test-crypto", action="store_true",
                    help="TEST ONLY: encrypt without OpenSSL when httpfs is unavailable")
    ap.add_argument("--test-kdf", action="store_true", help="TEST ONLY: fast key derivation")
    ap.add_argument("--force", action="store_true", help="overwrite an existing output database")
    ap.add_argument("--model", default=None,
                    help="embedding model folder (embedder.json, model.onnx, vocab.txt) for plain-words search")
    ap.add_argument("--profile-sample", type=int, default=2_000_000,
                    help="records sampled for trait profiles (insight); 0 = everyone")
    ap.add_argument("--rows-per-bucket", type=int, default=150_000_000,
                    help="memberships per bitmap-building bucket (lower = less RAM per sort)")
    a = ap.parse_args(argv)

    build_date = dt.date.fromisoformat(a.build_date)
    with open(os.path.join(a.raw, "manifest.json")) as f:
        manifest = json.load(f)
    synthetic = bool(manifest.get("synthetic", False))
    rules = load_rules(a.compliance, build_date)
    if not rules["confirmed"] and not a.allow_unconfirmed_rules:
        raise BuildError("compliance.yaml is not confirmed by the data team "
                         "(confirmed_by_data_team: false). Confirm it before a real build.")
    if not rules["confirmed"] and not synthetic:
        raise BuildError("Unconfirmed compliance rules may only be used with synthetic data.")
    if not rules["left_out_decided"] and not synthetic:
        raise BuildError("compliance.yaml residents_left_out: states is still undecided. The data team "
                         "must list the states whose residents are left out, or write [] for none.")
    if (a.insecure_test_crypto or a.test_kdf) and not synthetic:
        raise BuildError("Test-only crypto flags may only be used with synthetic data.")

    out = os.path.abspath(a.out)
    db_path = os.path.join(out, "data", "audience.duckdb")
    if os.path.exists(db_path):
        if not a.force:
            raise BuildError(f"{db_path} already exists (use --force to rebuild)")
        os.remove(db_path)
        if os.path.exists(db_path + ".wal"):
            os.remove(db_path + ".wal")
    for sub in ["data/models", "exports", "logs", "tmp", "app/mac", "app/windows"]:
        os.makedirs(os.path.join(out, sub), exist_ok=True)
    log = Log(os.path.join(out, "logs", "build.log"))
    log.step("receive", snapshot=manifest.get("snapshot_id"), synthetic=synthetic,
             build_date=build_date.isoformat())

    passphrase = os.environ.get("AUD_PASSPHRASE")
    if not passphrase:
        passphrase = getpass.getpass("New passphrase for the database: ")
        if passphrase != getpass.getpass("Repeat passphrase: "):
            raise BuildError("Passphrases do not match")
    if len(passphrase) < 12 and not synthetic:
        raise BuildError("Use a passphrase of at least 12 characters")
    keyinfo = new_keyinfo(test_mode=a.test_kdf)
    keys = derive_keys(passphrase, keyinfo)
    save_keyinfo(os.path.join(out, "data", "keyinfo.json"), keyinfo)

    work = a.work or os.path.join(out, "tmp")
    os.makedirs(work, exist_ok=True)
    con = duckdb.connect()
    con.execute(f"SET temp_directory = {q(work)}")
    con.execute("SET preserve_insertion_order = false")
    if a.memory_limit:
        con.execute(f"SET memory_limit = {q(a.memory_limit)}")
    enable_encrypted_writes(con, a.insecure_test_crypto, log)
    con.execute(f"ATTACH {q(db_path)} AS tgt (ENCRYPTION_KEY '{keys.db_key_hex}', ENCRYPTION_CIPHER 'GCM')")

    raw = delivery(a.raw, a.mapping)
    create_views(con, raw)
    step_validate(con, raw, manifest, log, a.compliance, build_date)
    step_compliance_and_keys(con, rules, log)
    step_tables(con, log)
    made = {e: record_traits(con, e, f"raw_trait_catalog_{e}", build_date.year) for e in ("person", "business")}
    reach = {e: reach_traits(con, f"raw_trait_catalog_{e}") for e in ("person", "business")}
    build_catalog(con, "person", "raw_trait_catalog_person", "people_k", rules, made["person"], reach["person"])
    build_catalog(con, "business", "raw_trait_catalog_business", "biz_k", rules, made["business"], reach["business"])
    buckets = step_memberships(con, rules, log, work, a.rows_per_bucket, made)
    step_bitmaps(con, "person", "person_key", buckets["person"], log)
    step_bitmaps(con, "business", "business_key", buckets["business"], log)
    step_reach_bitmaps(con, log, reach)
    profile_sample = step_insight_bitmaps(con, build_date, a.profile_sample, log)
    step_catalog_tables(con)
    log.step("catalog", person_traits=scalar(con, "SELECT count(*) FROM tgt.traits"),
             business_traits=scalar(con, "SELECT count(*) FROM tgt.business_traits"))
    model = step_embeddings(con, a.model, out, log) if a.model else None
    step_verify(con, rules, a.raw, log, made=made, reach=reach)

    links = scalar(con, "SELECT count(*) FROM tgt.employment")
    meta = {
        "schema_version": SCHEMA_VERSION, "build_date": build_date.isoformat(),
        "snapshot_id": manifest.get("snapshot_id"), "synthetic": synthetic,
        "people": scalar(con, "SELECT count(*) FROM tgt.people"),
        "businesses": scalar(con, "SELECT count(*) FROM tgt.businesses"),
        "compliance_confirmed": rules["confirmed"], "duckdb_version": duckdb.__version__,
        "insecure_test_crypto": bool(a.insecure_test_crypto),
        "embedding_model": model,
        "known_limits": rules["known_limits"] + ([] if links else [NO_EMPLOYMENT_LIMIT]),
        # 0: the delivery links nobody to an employer, so the app hides "People at businesses".
        "employment_links": links,
        # Contact kinds on the drive ("maid" = mobile ad IDs); the app offers their exports.
        "contact_kinds": [r[0] for r in con.execute(
            "SELECT DISTINCT kind FROM tgt.contacts WHERE kind IS NOT NULL ORDER BY 1").fetchall()],
        "profile_sample": profile_sample,
        # Traits the build made from the records ("demographic.age"): a partial update makes them again.
        "record_traits": sorted({f"{d}.{n}" for ts in made.values() for d, n, *_ in ts} | {f"contact.{n}" for ts in reach.values() for _, n, _ in ts}),
        # Traits a trait profile never lists: sensitive ones (compliance.yaml
        # insight_leaves_out_sensitive_traits), and age, gender, ... which insight charts anyway.
        "profile_excluded_traits": {
            e: [r[0] for r in con.execute(f"""SELECT trait_code FROM cat_{e}
                WHERE ({'sensitive_category IS NOT NULL' if rules["insight_no_sensitive"] else 'FALSE'})
                   OR concat(domain, '.', name) IN ({', '.join(f"'{d}.{n}'" for d, n in [(d, n) for d, n, *_ in made[e]] + [("contact", n) for _, n, _ in reach[e]]) or 'NULL'})
                ORDER BY 1""").fetchall()]
            for e in ("person", "business")},
    }
    con.execute("CREATE TABLE tgt.meta (key VARCHAR, value VARCHAR)")
    con.executemany("INSERT INTO tgt.meta VALUES (?, ?)", [(k, json.dumps(v)) for k, v in meta.items()])
    con.execute("CHECKPOINT tgt")
    con.execute("DETACH tgt")
    con.close()
    log.step("encrypt", database=db_path, size_mb=round(os.path.getsize(db_path) / 1e6, 1))

    # Confirm the finished file opens read-only with the key, in a fresh DuckDB instance.
    chk = duckdb.connect()
    chk.execute(f"ATTACH {q(db_path)} AS aud (ENCRYPTION_KEY '{keys.db_key_hex}', READ_ONLY)")
    n = scalar(chk, "SELECT count(*) FROM aud.people")
    chk.close()
    if n != meta["people"]:
        raise BuildError("Reopened database does not match the build")
    for entity_dir, _ in buckets.values():
        shutil.rmtree(entity_dir, ignore_errors=True)
    shutil.rmtree(os.path.join(out, "tmp"), ignore_errors=True)
    os.makedirs(os.path.join(out, "tmp"), exist_ok=True)
    with open(os.path.join(out, "README.txt"), "w") as f:
        f.write(README)
    write_manifest(out)
    log.step("ship", out=out, people=meta["people"], businesses=meta["businesses"])
    print("\nDone. Next: copy this folder to the drive, run build/verify_drive.py on the copy, "
          "then securely delete the raw files from the build machine.")


if __name__ == "__main__":
    main()
