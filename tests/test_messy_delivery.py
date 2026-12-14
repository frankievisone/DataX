"""Real deliveries are messier than synthetic ones. These build deliberately awkward (but
valid) data end to end and check the drive is still right."""
import csv
import os

import duckdb
import pytest
import yaml

import pipeline
from audience_engine.store import Audience, AudienceStore

from conftest import BUILD_DATE, PASSPHRASE, ROOT
from test_check_delivery import copy, rewrite

SENSITIVE_WITH_RULE = ("ethnicity", "religion", "health")


def build(raw, out, compliance=None):
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    args = ["--raw", str(raw), "--out", str(out), "--build-date", BUILD_DATE,
            "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"]
    if compliance:
        args += ["--compliance", str(compliance)]
    pipeline.main(args)
    return AudienceStore.open(str(out), PASSPHRASE)


def ids(store, keys, entity="person"):
    table, key, col = (("aud.people", "person_key", "source_person_id") if entity == "person"
                       else ("aud.businesses", "business_key", "source_business_id"))
    keys = list(keys)
    if not keys:
        return set()
    return {str(r[0]) for r in store.con.execute(
        f"SELECT {col} FROM {table} WHERE {key} IN (SELECT unnest(?::UINTEGER[]))", [keys]).fetchall()}


def sensitive_codes(raw):
    con = duckdb.connect()
    return [c for (c,) in con.execute(
        f"SELECT trait_code FROM read_parquet('{raw}/trait_catalog_person.parquet') "
        f"WHERE sensitive_category IN {SENSITIVE_WITH_RULE}").fetchall()]


def test_integer_ids(raw_dir, tmp_path):
    """IDs delivered as BIGINT everywhere build the same audiences as text IDs."""
    d = copy(raw_dir, tmp_path)
    num = "CAST(regexp_replace({c}, '[^0-9]', '', 'g') AS BIGINT) AS {c}"
    for name, cols in pipeline.RAW_FILES.items():
        idcols = [c for c in cols if c in ("source_person_id", "source_business_id")]
        if idcols:
            rewrite(d, name, "SELECT * REPLACE (" + ", ".join(num.format(c=c) for c in idcols) + ") FROM t")
    a = build(raw_dir, tmp_path / "text" / "AUDIENCE")
    b = build(d, tmp_path / "int" / "AUDIENCE")
    try:
        exprs = [None, "geo.state=OH", "household.is_home_owner=true AND NOT geo.state=TX"]
        exprs += [f'"{c}"' for c in sensitive_codes(raw_dir)]
        for e in exprs:
            for entity in ("person", "business") if e is None else ("person",):
                assert a.count(Audience(entity, e)) == b.count(Audience(entity, e)), (entity, e)
        emp = Audience("person", None, "techstack.Salesforce")
        assert a.count(emp) == b.count(emp) > 0
    finally:
        a.close()
        b.close()


@pytest.mark.parametrize("withhold", [True, False])
def test_unknown_state_withholds_sensitive_traits(raw_dir, tmp_path, withhold):
    """People with no state or a non-USPS state ('Texas') can't be matched to the state
    rules: by default their sensitive traits are withheld."""
    d = copy(raw_dir, tmp_path)
    rewrite(d, "people.parquet", """SELECT * REPLACE (CASE
        WHEN hash(source_person_id) % 5 = 0 THEN NULL
        WHEN hash(source_person_id) % 5 = 1 THEN 'Texas' ELSE state END AS state) FROM t""")
    con = duckdb.connect()
    unknown = {r[0] for r in con.execute(
        f"SELECT source_person_id FROM read_parquet('{d}/people.parquet') "
        "WHERE state IS NULL OR state = 'Texas'").fetchall()}
    cfg = yaml.safe_load(open(os.path.join(ROOT, "compliance.yaml")))
    cfg["withhold_sensitive_when_state_unknown"] = withhold
    comp = tmp_path / "compliance.yaml"
    comp.write_text(yaml.safe_dump(cfg))
    s = build(d, tmp_path / "AUDIENCE", comp)
    try:
        have = set()
        for code in sensitive_codes(d):
            have |= ids(s, s.resolve(Audience("person", f'"{code}"'))) & unknown
        if withhold:
            assert not have
        else:
            assert have
        # A non-sensitive trait is untouched either way.
        assert ids(s, s.resolve(Audience("person", "household.is_home_owner=true"))) & unknown
    finally:
        s.close()


ODD = ['Zoë', "O'Brien", 'Smith, Jr.', 'Say "hi"', 'Line\nbreak', 'José María', '李', '🎣 Fisher',
       '=1+1', '  padded  ']


def test_odd_names_export_exactly(raw_dir, tmp_path):
    """Accents, commas, quotes, line breaks, other scripts and emoji survive the build and
    come back exactly from a CSV reader."""
    d = copy(raw_dir, tmp_path)
    cases = ", ".join(f"({i}, '{v.replace(chr(39), chr(39) * 2)}')" for i, v in enumerate(ODD))
    rewrite(d, "people.parquet", f"""
        WITH odd(i, v) AS (VALUES {cases})
        SELECT t.* REPLACE (coalesce(o.v, t.last_name) AS last_name,
                            coalesce(o2.v, t.city) AS city)
        FROM (SELECT *, row_number() OVER (ORDER BY source_person_id) - 1 AS _n FROM t) t
        LEFT JOIN odd o ON o.i = t._n LEFT JOIN odd o2 ON o2.i = t._n - 20""")
    # rewrite() kept the helper column; drop it
    rewrite(d, "people.parquet", "SELECT * EXCLUDE (_n) FROM t")
    s = build(d, tmp_path / "AUDIENCE")
    try:
        out = tmp_path / "all.csv"
        s.export(Audience("person"), path=str(out))
        with open(out, newline="", encoding="utf-8") as f:
            rows = list(csv.DictReader(f))
        names = {r["last_name"] for r in rows}
        cities = {r["city"] for r in rows}
        # Each odd value comes back byte for byte (a couple of people may be minors or
        # suppressed and so not exported).
        assert len(set(ODD) & names) >= len(ODD) - 2, set(ODD) - names
        assert len(set(ODD) & cities) >= len(ODD) - 2, set(ODD) - cities
    finally:
        s.close()


def test_integer_ids_pass_the_delivery_check(raw_dir, tmp_path):
    import check_delivery
    d = copy(raw_dir, tmp_path)
    for name, cols in pipeline.RAW_FILES.items():
        idcols = [c for c in cols if c in ("source_person_id", "source_business_id")]
        if idcols:
            rewrite(d, name, "SELECT * REPLACE (" + ", ".join(
                f"CAST(regexp_replace({c}, '[^0-9]', '', 'g') AS BIGINT) AS {c}" for c in idcols) + ") FROM t")
    rep = check_delivery.check(str(d), os.path.join(ROOT, "compliance.yaml"), None)
    assert not rep.blocking, rep.blocking


def test_zip_forms_agree_with_place_traits(raw_dir, tmp_path):
    """'1234', ' 12345-6789' and '123456789' are stored as the ZIP their place trait names;
    an odd value is kept whole rather than cut into someone else's ZIP."""
    d = copy(raw_dir, tmp_path)
    con = duckdb.connect()
    pids = [r[0] for r in con.execute(f"""SELECT source_person_id FROM read_parquet('{raw_dir}/people.parquet')
        WHERE birth_year < 1990 ORDER BY source_person_id LIMIT 4""").fetchall()]
    forms = ["1234", " 12345-6789", "123456789", "ABC12"]
    case = " ".join(f"WHEN '{p}' THEN '{z}'" for p, z in zip(pids, forms))
    rewrite(d, "people.parquet", f"SELECT * REPLACE (CASE source_person_id {case} ELSE zip5 END AS zip5) FROM t")
    s = build(d, tmp_path / "out" / "AUDIENCE")
    try:
        got = dict(s.con.execute("SELECT source_person_id, zip5 FROM aud.people WHERE source_person_id IN "
                                 f"(SELECT unnest(?::VARCHAR[]))", [pids]).fetchall())
        want = ["01234", "12345", "12345", "ABC12"]
        for p, z in zip(pids, want):
            if p in got:   # (suppressed people aren't on the drive)
                assert got[p] == z
                assert p in ids(s, s.resolve(Audience("person", f"geo.zip5={z}")))
        bad = s.con.execute("""SELECT count(*) FROM aud.people p WHERE zip5 IS NOT NULL AND NOT EXISTS
            (SELECT 1 FROM aud.traits t WHERE t.trait_code = 'geo.zip5=' || p.zip5)""").fetchone()[0]
        assert bad == 0
    finally:
        s.close()
