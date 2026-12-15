"""build/check_delivery.py: catches realistic delivery problems, never prints data values."""
import datetime as dt
import json
import os
import shutil

import duckdb
import pytest

import check_delivery
import pipeline

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
COMPLIANCE = os.path.join(ROOT, "compliance.yaml")
DATE = dt.date(2026, 12, 13)


def copy(raw_dir, tmp_path):
    d = tmp_path / "raw"
    shutil.copytree(raw_dir, d)
    return d


def rewrite(d, name, select, fix_count=True):
    """Replace a file with `select` over its current contents (as table t)."""
    path = str(d / name)
    tmp = path + ".new"
    con = duckdb.connect()
    con.execute(f"CREATE VIEW t AS SELECT * FROM read_parquet('{path}')")
    con.execute(f"COPY ({select}) TO '{tmp}' (FORMAT parquet)")
    n = con.execute(f"SELECT count(*) FROM read_parquet('{tmp}')").fetchone()[0]
    os.replace(tmp, path)
    if fix_count:
        m = json.loads((d / "manifest.json").read_text())
        m["row_counts"][name] = n
        (d / "manifest.json").write_text(json.dumps(m))


def run(d, quick=False):
    return check_delivery.check(str(d), COMPLIANCE, DATE, quick=quick)


def failed(rep):
    return " | ".join(f"{i['check']}: {i['message']}" for i in rep.blocking)


def test_clean_synthetic_delivery_passes(raw_dir):
    rep = run(raw_dir)
    assert not rep.blocking, failed(rep)
    # The generator makes a few 6-digit ZIPs for its last states (the build keeps 5 digits);
    # left as is so the answer key doesn't change. Nothing else may warn.
    warns = [i for i in rep.items if i["level"] == "WARN" and "zip5" not in i["message"]]
    assert not warns, warns


@pytest.mark.parametrize("name,select,expect", [
    ("trait_catalog_person.parquet",
     "SELECT * REPLACE (CASE WHEN sensitive_category = 'health' THEN 'Health' ELSE sensitive_category END AS sensitive_category) FROM t",
     "not in compliance.yaml, 1 of them differ only in capitals"),
    ("people.parquet", "SELECT * REPLACE (lower(state) AS state) FROM t", "lower case"),
    ("people.parquet", "SELECT * REPLACE (birth_year::VARCHAR AS birth_year) FROM t", "birth_year is VARCHAR"),
    ("person_contacts.parquet", "SELECT * REPLACE (rank::VARCHAR AS rank) FROM t", "rank is VARCHAR"),
    ("trait_catalog_person.parquet", "SELECT * FROM t UNION ALL (SELECT * FROM t LIMIT 3)", "more than once"),
    ("trait_catalog_person.parquet",
     "SELECT * FROM t UNION ALL SELECT * REPLACE ('geo.state=ZZ' AS trait_code) FROM (SELECT * FROM t LIMIT 1)",
     "reserved 'geo' domain"),
    ("people.parquet", "SELECT * EXCLUDE (gender) FROM t", "missing columns ['gender']"),
    ("person_traits.parquet", "SELECT * REPLACE (hash(source_person_id) AS source_person_id) FROM t", "different types"),
    ("people.parquet", "SELECT * FROM t UNION ALL (SELECT * FROM t LIMIT 5)", "duplicate source_person_id"),
])
def test_blocking_problems_are_caught(raw_dir, tmp_path, name, select, expect):
    d = copy(raw_dir, tmp_path)
    rewrite(d, name, select)
    rep = run(d)
    assert expect in failed(rep), failed(rep) or rep.items


def test_row_count_and_missing_file(raw_dir, tmp_path):
    d = copy(raw_dir, tmp_path)
    m = json.loads((d / "manifest.json").read_text())
    m["row_counts"]["people.parquet"] += 1
    (d / "manifest.json").write_text(json.dumps(m))
    (d / "suppression.parquet").unlink()
    f = failed(run(d))
    assert "manifest says" in f and "suppression.parquet: file is missing" in f


@pytest.mark.parametrize("name,select,expect", [
    ("people.parquet", "SELECT * REPLACE (zip5::INTEGER AS zip5) FROM t", "lose leading zeros"),
    ("people.parquet", "SELECT * REPLACE (CASE WHEN state = 'OH' THEN 'Ohio' ELSE state END AS state) FROM t", "not USPS codes"),
    ("person_contacts.parquet", "SELECT * REPLACE (CASE WHEN kind = 'phone' THEN 'PHONE' ELSE kind END AS kind) FROM t", "not 'email', 'phone' or 'maid'"),
    ("person_traits.parquet", "SELECT * REPLACE (trait_code || 'x' AS trait_code) FROM t", "not in trait_catalog_person"),
    ("person_contacts.parquet", "SELECT * REPLACE (source_person_id || 'x' AS source_person_id) FROM t", "not in people.parquet"),
    ("employment.parquet", "SELECT * REPLACE (source_business_id || 'x' AS source_business_id) FROM t", "not in businesses.parquet"),
    ("people.parquet", "SELECT * REPLACE (zip5 || '-12' AS zip5) FROM t", "not a ZIP"),
])
def test_warnings(raw_dir, tmp_path, name, select, expect):
    d = copy(raw_dir, tmp_path)
    rewrite(d, name, select)
    rep = run(d)
    warns = " | ".join(i["message"] for i in rep.items if i["level"] == "WARN")
    assert expect in warns, rep.items


def test_report_never_contains_values(raw_dir, tmp_path, capsys):
    d = copy(raw_dir, tmp_path)
    rewrite(d, "people.parquet", "SELECT * REPLACE (lower(state) AS state, zip5 || '-1234' AS zip5) FROM t")
    rewrite(d, "trait_catalog_person.parquet",
            "SELECT * REPLACE (CASE WHEN sensitive_category = 'health' THEN 'Health' ELSE sensitive_category END AS sensitive_category) FROM t")
    out = tmp_path / "report.json"
    assert check_delivery.main(["--raw", str(d), "--build-date", "2026-12-13", "--report", str(out)]) == 1
    text = capsys.readouterr().out + out.read_text()
    con = duckdb.connect()
    values = set()
    for name, col in [("people.parquet", "source_person_id"), ("people.parquet", "last_name"),
                      ("people.parquet", "city"), ("person_contacts.parquet", "value"),
                      ("trait_catalog_person.parquet", "label")]:
        values |= {r[0] for r in con.execute(
            f"SELECT DISTINCT {col} FROM read_parquet('{d / name}') WHERE length({col}) >= 6 LIMIT 2000").fetchall()}
    leaked = [v for v in values if v in text]
    assert not leaked, leaked[:5]
    assert "'Health'" not in text and "-1234" not in text
    assert str(d) not in text


def test_build_refuses_blocking_problems(raw_dir, tmp_path):
    d = copy(raw_dir, tmp_path)
    rewrite(d, "trait_catalog_person.parquet",
            "SELECT * REPLACE (CASE WHEN sensitive_category = 'religion' THEN 'Religion ' ELSE sensitive_category END AS sensitive_category) FROM t")
    os.environ["AUD_PASSPHRASE"] = "x" * 16
    with pytest.raises(SystemExit, match="would NOT be withheld"):
        pipeline.main(["--raw", str(d), "--out", str(tmp_path / "o"), "--build-date", "2026-12-13",
                       "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"])


def test_category_listed_without_rule_is_accepted(raw_dir, tmp_path):
    d = copy(raw_dir, tmp_path)
    rewrite(d, "trait_catalog_person.parquet",
            "SELECT * REPLACE (CASE WHEN sensitive_category = 'health' THEN 'financial_hardship' ELSE sensitive_category END AS sensitive_category) FROM t")
    assert "not in compliance.yaml" in failed(run(d, quick=True))
    import yaml
    cfg = yaml.safe_load(open(COMPLIANCE))
    cfg["sensitive_categories_without_state_rules"] = ["financial_hardship"]
    alt = tmp_path / "c.yaml"
    alt.write_text(yaml.safe_dump(cfg))
    assert not check_delivery.check(str(d), str(alt), DATE, quick=True).blocking
