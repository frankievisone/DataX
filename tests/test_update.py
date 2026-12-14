"""build/update.py: a partial delivery applied to a drive gives exactly the drive a full
build of the merged delivery would give."""
import json
import os
import shutil

import duckdb
import pytest

import pipeline
import update
from audience_engine.store import AudienceStore

from conftest import PASSPHRASE
from test_refresh import ARGS

NEW_TRAIT = "delta.Bought a Kayak"


def copy_sql(con, sql, path):
    con.execute(f"COPY ({sql}) TO '{path}' (FORMAT parquet)")
    return con.execute(f"SELECT count(*) FROM read_parquet('{path}')").fetchone()[0]


def write_manifest(folder, counts, **extra):
    m = {"snapshot_id": "test", "snapshot_date": "2026-12-01", "synthetic": True,
         "row_counts": counts, **extra}
    (folder / "manifest.json").write_text(json.dumps(m))


def lst(xs):
    return "(" + ", ".join(f"'{x}'" for x in xs) + ")"


@pytest.fixture(scope="module")
def case(raw_dir, tmp_path_factory):
    base = tmp_path_factory.mktemp("update")
    con = duckdb.connect()
    for name in pipeline.RAW_FILES:
        con.execute(f"CREATE VIEW {name.split('.')[0]} AS SELECT * FROM read_parquet('{raw_dir}/{name}')")
    people = [r[0] for r in con.execute("""SELECT source_person_id FROM people
        WHERE birth_year < 1990 ORDER BY hash(source_person_id) LIMIT 120""").fetchall()]
    new_p, changed_p, deleted_p, suppress_p = people[:40], people[40:70], people[70:90], people[90:91]
    # someone already suppressed, sent again: must stay out
    resent_suppressed = con.execute("""SELECT c.source_person_id FROM person_contacts c
        JOIN suppression s ON s.kind = c.kind AND lower(trim(s.value)) = lower(trim(c.value))
        WHERE c.kind = 'email' ORDER BY 1 LIMIT 1""").fetchone()[0]
    changed_p.append(resent_suppressed)
    new_email = con.execute(f"""SELECT value FROM person_contacts WHERE kind = 'email'
        AND source_person_id = '{suppress_p[0]}' ORDER BY rank LIMIT 1""").fetchone()[0]
    biz = [r[0] for r in con.execute("SELECT source_business_id FROM businesses ORDER BY hash(source_business_id) LIMIT 13").fetchall()]
    new_b, changed_b, deleted_b = biz[:5], biz[5:10], biz[10:13]
    codes = [r[0] for r in con.execute("""SELECT trait_code FROM trait_catalog_person
        WHERE sensitive_category IS NULL ORDER BY trait_code LIMIT 2""").fetchall()]
    deleted_t, renamed_t = codes

    # The changes, as the expected full delivery would have them.
    ch_people = f"SELECT * REPLACE (last_name || 'son' AS last_name) FROM people WHERE source_person_id IN {lst(changed_p)}"
    ch_contacts = f"""SELECT * FROM person_contacts WHERE source_person_id IN {lst(changed_p)}
        AND NOT (kind = 'phone' AND rank = 1)"""
    ch_traits = f"""SELECT * FROM person_traits WHERE source_person_id IN {lst(changed_p)}
        UNION ALL SELECT source_person_id, '{NEW_TRAIT}' FROM people WHERE source_person_id IN {lst(changed_p + new_p)}"""
    new_cat = f"""SELECT '{NEW_TRAIT}' AS trait_code, 'delta' AS domain, 'Kayak' AS name, 'true' AS value,
        'Bought a kayak' AS label, 'Bought a kayak in the last year' AS description, NULL::VARCHAR AS sensitive_category
        UNION ALL SELECT * REPLACE ('Renamed trait' AS label) FROM trait_catalog_person WHERE trait_code = '{renamed_t}'"""
    ch_biz = f"SELECT * REPLACE (name || ' Group' AS name) FROM businesses WHERE source_business_id IN {lst(changed_b)}"
    sent_p, sent_b = changed_p + new_p, changed_b + new_b

    # 1. The old drive: everything except the new people and businesses.
    old_raw = base / "old_raw"
    shutil.copytree(raw_dir, old_raw)
    counts = {}
    for name in pipeline.RAW_FILES:
        t = name.split(".")[0]
        cond = []
        cols = pipeline.RAW_FILES[name]
        if "source_person_id" in cols:
            cond.append(f"source_person_id NOT IN {lst(new_p)}")
        if "source_business_id" in cols:
            cond.append(f"source_business_id NOT IN {lst(new_b)}")
        where = (" WHERE " + " AND ".join(cond)) if cond else ""
        counts[name] = copy_sql(con, f"SELECT * FROM {t}{where}", old_raw / name)
    write_manifest(old_raw, counts, snapshot_id="base")
    old = base / "old" / "AUDIENCE"
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", str(old_raw), "--out", str(old), *ARGS])

    # 2. The partial delivery.
    delta = base / "delta"
    delta.mkdir()
    dc = {
        "people.parquet": copy_sql(con, f"""{ch_people} UNION ALL
            SELECT * FROM people WHERE source_person_id IN {lst(new_p)}""", delta / "people.parquet"),
        "person_contacts.parquet": copy_sql(con, f"""{ch_contacts} UNION ALL
            SELECT * FROM person_contacts WHERE source_person_id IN {lst(new_p)}""", delta / "person_contacts.parquet"),
        "person_traits.parquet": copy_sql(con, f"""{ch_traits} UNION ALL
            SELECT * FROM person_traits WHERE source_person_id IN {lst(new_p)}""", delta / "person_traits.parquet"),
        "trait_catalog_person.parquet": copy_sql(con, new_cat, delta / "trait_catalog_person.parquet"),
        "businesses.parquet": copy_sql(con, f"""{ch_biz} UNION ALL
            SELECT * FROM businesses WHERE source_business_id IN {lst(new_b)}""", delta / "businesses.parquet"),
        "business_contacts.parquet": copy_sql(con, f"SELECT * FROM business_contacts WHERE source_business_id IN {lst(sent_b)}",
                                              delta / "business_contacts.parquet"),
        "business_traits.parquet": copy_sql(con, f"SELECT * FROM business_traits WHERE source_business_id IN {lst(sent_b)}",
                                            delta / "business_traits.parquet"),
        "employment.parquet": copy_sql(con, f"""SELECT * FROM employment WHERE source_person_id IN {lst(sent_p)}
            OR source_business_id IN {lst(sent_b)}""", delta / "employment.parquet"),
        "suppression.parquet": copy_sql(con, f"SELECT 'email' AS kind, '{new_email.upper()}' AS value", delta / "suppression.parquet"),
        "deletes.parquet": copy_sql(con, f"""
            SELECT 'person' AS entity, source_person_id AS source_id FROM people WHERE source_person_id IN {lst(deleted_p)}
            UNION ALL SELECT 'business', source_business_id FROM businesses WHERE source_business_id IN {lst(deleted_b)}
            UNION ALL SELECT 'person_trait', '{deleted_t}'""", delta / "deletes.parquet"),
    }
    write_manifest(delta, dc, snapshot_id="delta-1", delta=True)

    # 3. The expected full delivery: the whole raw folder with the same changes.
    full_raw = base / "full_raw"
    full_raw.mkdir()
    drop_p = lst(changed_p + deleted_p)
    drop_b = lst(changed_b + deleted_b)
    fc = {
        "people.parquet": f"SELECT * FROM people WHERE source_person_id NOT IN {drop_p} UNION ALL {ch_people}",
        "person_contacts.parquet": f"SELECT * FROM person_contacts WHERE source_person_id NOT IN {drop_p} UNION ALL {ch_contacts}",
        "person_traits.parquet": f"""SELECT * FROM (SELECT * FROM person_traits WHERE source_person_id NOT IN {drop_p}
            UNION ALL {ch_traits} UNION ALL SELECT source_person_id, '{NEW_TRAIT}' FROM people WHERE source_person_id IN {lst(new_p)})
            WHERE trait_code <> '{deleted_t}'""",
        "trait_catalog_person.parquet": f"""SELECT * FROM trait_catalog_person WHERE trait_code NOT IN ('{deleted_t}', '{renamed_t}')
            UNION ALL {new_cat}""",
        "businesses.parquet": f"SELECT * FROM businesses WHERE source_business_id NOT IN {drop_b} UNION ALL {ch_biz}",
        "business_contacts.parquet": f"SELECT * FROM business_contacts WHERE source_business_id NOT IN {lst(deleted_b)}",
        "business_traits.parquet": f"SELECT * FROM business_traits WHERE source_business_id NOT IN {lst(deleted_b)}",
        "trait_catalog_business.parquet": "SELECT * FROM trait_catalog_business",
        "employment.parquet": f"""SELECT * FROM employment WHERE source_person_id NOT IN {lst(deleted_p)}
            AND source_business_id NOT IN {lst(deleted_b)}""",
        "suppression.parquet": f"SELECT * FROM suppression UNION ALL SELECT 'email', '{new_email.upper()}'",
    }
    write_manifest(full_raw, {n: copy_sql(con, s, full_raw / n) for n, s in fc.items()})
    expected = base / "expected" / "AUDIENCE"
    pipeline.main(["--raw", str(full_raw), "--out", str(expected), *ARGS])

    out = base / "new" / "AUDIENCE"
    report = update.update(str(old), str(delta), str(out), PASSPHRASE, ARGS,
                           report_path=str(base / "report.json"), log=lambda *_: None)
    return dict(base=base, old=old, delta=delta, out=out, expected=expected, report=report,
                suppress_p=suppress_p[0], resent_suppressed=resent_suppressed, deleted_t=deleted_t,
                n=dict(new_p=len(new_p), changed_p=len(changed_p), deleted_p=len(deleted_p)))


TABLES = {
    "people": "SELECT * FROM aud.people ORDER BY person_key",
    "contacts": "SELECT * FROM aud.contacts ORDER BY ALL",
    "businesses": "SELECT * FROM aud.businesses ORDER BY business_key",
    "business_contacts": "SELECT * FROM aud.business_contacts ORDER BY ALL",
    "employment": "SELECT * FROM aud.employment ORDER BY ALL",
    "suppression_hashes": "SELECT * FROM aud.suppression_hashes ORDER BY ALL",
    "traits": "SELECT * EXCLUDE (embedding) FROM aud.traits ORDER BY trait_id",
    "business_traits": "SELECT * EXCLUDE (embedding) FROM aud.business_traits ORDER BY trait_id",
    "trait_bitmaps": "SELECT * FROM aud.trait_bitmaps ORDER BY trait_id",
    "business_bitmaps": "SELECT * FROM aud.business_bitmaps ORDER BY trait_id",
    "reach_bitmaps": "SELECT * FROM aud.reach_bitmaps ORDER BY ALL",
}


def dump(root):
    s = AudienceStore.open(str(root), PASSPHRASE)
    try:
        return {t: s.con.execute(q).fetchall() for t, q in TABLES.items()}
    finally:
        s.close()


def test_same_drive_as_a_full_build(case):
    got, want = dump(case["out"]), dump(case["expected"])
    for t in TABLES:
        assert got[t] == want[t], t


def test_report(case):
    u = case["report"]["partial_update"]
    n = case["n"]
    assert u["person"]["sent"] == n["new_p"] + n["changed_p"]
    assert u["person"]["delete_requests"] == n["deleted_p"]
    assert u["person_traits"] == {"catalog_rows_sent": 2, "replaced": 1, "deleted": 1}
    assert u["suppression_added"] == 1
    r = case["report"]["person_traits"]
    assert NEW_TRAIT in r["added"] and case["deleted_t"] in r["removed"]
    assert json.load(open(case["base"] / "report.json"))["partial_update"] == u


def test_suppression_old_and_new(case):
    s = AudienceStore.open(str(case["out"]), PASSPHRASE)
    try:
        on = lambda pid: s.con.execute("SELECT count(*) FROM aud.people WHERE source_person_id = ?", [pid]).fetchone()[0]
        assert on(case["suppress_p"]) == 0           # newly suppressed, unchanged record
        assert on(case["resent_suppressed"]) == 0    # suppressed in the first delivery, sent again
    finally:
        s.close()
    assert not os.path.exists(str(case["out"]) + ".update-work")


def bad_delta(case, name, sql, manifest_extra=None):
    d = case["base"] / f"bad_{name.split('.')[0]}"
    shutil.rmtree(d, ignore_errors=True)
    shutil.copytree(case["delta"], d)
    con = duckdb.connect()
    con.execute(f"CREATE VIEW t AS SELECT * FROM read_parquet('{case['delta'] / name}')")
    n = copy_sql(con, sql, d / name)
    m = json.loads((d / "manifest.json").read_text())
    m["row_counts"][name] = n
    m.update(manifest_extra or {})
    (d / "manifest.json").write_text(json.dumps(m))
    return d


def run(case, delta, tag):
    out = case["base"] / tag / "AUDIENCE"
    with pytest.raises(update.UpdateError) as e:
        update.update(str(case["old"]), str(delta), str(out), PASSPHRASE, ARGS, log=lambda *_: None)
    assert not os.path.exists(out) and not os.path.exists(str(out) + ".update-work")
    return str(e.value)


def test_contacts_without_their_person_refused(case):
    d = bad_delta(case, "person_contacts.parquet",
                  "SELECT * FROM t UNION ALL SELECT 'NOBODY', 'email', 'x@example.org', 1, NULL")
    assert "send its people.parquet row too" in run(case, d, "bad1")


def test_full_delivery_refused(case):
    d = bad_delta(case, "deletes.parquet", "SELECT * FROM t", {"delta": False})
    assert "refresh.py" in run(case, d, "bad2")


def test_unknown_delete_entity_refused(case):
    d = bad_delta(case, "deletes.parquet", "SELECT * FROM t UNION ALL SELECT 'household', 'X'")
    assert "unknown entity household" in run(case, d, "bad3")


def test_sensitivity_change_refused(case):
    s = AudienceStore.open(str(case["old"]), PASSPHRASE)
    code = s.con.execute("SELECT trait_code FROM aud.traits WHERE sensitive_category IS NOT NULL LIMIT 1").fetchone()[0]
    s.close()
    d = bad_delta(case, "trait_catalog_person.parquet",
                  f"SELECT * FROM t UNION ALL SELECT '{code}', 'x', 'x', 'x', 'x', 'x', NULL")
    assert "full refresh" in run(case, d, "bad4")
