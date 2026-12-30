"""compliance.yaml residents_left_out: whole states left out of the drive."""
import datetime as dt
import json
import os
import shutil

import duckdb
import pytest
import yaml

import pipeline
from conftest import BUILD_DATE, PASSPHRASE, ROOT

DATE = dt.date.fromisoformat(BUILD_DATE)


def rules_file(tmp_path, **left_out):
    cfg = yaml.safe_load(open(os.path.join(ROOT, "compliance.yaml")))
    cfg["residents_left_out"].update(left_out)
    p = tmp_path / "compliance.yaml"
    p.write_text(yaml.safe_dump(cfg))
    return str(p), cfg


def test_residents_of_listed_states_are_not_on_the_drive(raw_dir, drive, tmp_path):
    from audience_engine.store import AudienceStore
    path, _ = rules_file(tmp_path, states=["CA", "TX"])
    out = str(tmp_path / "AUDIENCE")
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", raw_dir, "--out", out, "--build-date", BUILD_DATE, "--compliance", path,
                   "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"])
    a, b = AudienceStore.open(drive, PASSPHRASE), AudienceStore.open(out, PASSPHRASE)
    try:
        keep = f"SELECT source_person_id FROM aud.people WHERE state NOT IN ('CA', 'TX') AND state IN {pipeline.USPS_SQL} ORDER BY 1"
        want = a.con.execute(keep).fetchall()
        assert 0 < len(want) < a.con.execute("SELECT count(*) FROM aud.people").fetchone()[0]
        assert b.con.execute("SELECT source_person_id FROM aud.people ORDER BY 1").fetchall() == want
        assert any("CA, TX are not included" in x for x in b.info()["known_limits"])
        # Businesses there stay (they are not people).
        n = "SELECT count(*) FROM aud.businesses WHERE state = 'CA'"
        assert a.con.execute(n).fetchone() == b.con.execute(n).fetchone()
    finally:
        a.close(); b.close()


def test_odd_state_values_cannot_slip_past(tmp_path):
    path, _ = rules_file(tmp_path, states=["CA"])
    cond = pipeline.left_out_sql(pipeline.load_rules(path, DATE))
    con = duckdb.connect()
    con.execute("CREATE TABLE t (state VARCHAR)")
    con.executemany("INSERT INTO t VALUES (?)", [["CA"], [" ca"], ["California"], [""], [None], ["OH"], ["NV"]])
    assert con.execute(f"SELECT state FROM t WHERE NOT {cond} ORDER BY 1").fetchall() == [("NV",), ("OH",)]
    path, _ = rules_file(tmp_path, states=["CA"], leave_out_when_state_unknown=False)
    cond = pipeline.left_out_sql(pipeline.load_rules(path, DATE))
    assert con.execute(f"SELECT count(*) FROM t WHERE {cond}").fetchone() == (2,)


def test_bad_state_code_refused(tmp_path):
    path, _ = rules_file(tmp_path, states=["California"])
    with pytest.raises(SystemExit, match="not USPS"):
        pipeline.load_rules(path, DATE)


def test_real_build_refuses_until_decided(raw_dir, tmp_path, monkeypatch):
    """Confirming the rules is not enough while this one is still empty."""
    monkeypatch.setenv("AUD_PASSPHRASE", "x" * 16)
    real = tmp_path / "real"
    shutil.copytree(raw_dir, real)
    m = json.loads((real / "manifest.json").read_text())
    m["synthetic"] = False
    (real / "manifest.json").write_text(json.dumps(m))
    path, cfg = rules_file(tmp_path, states=None)
    cfg["confirmed_by_data_team"] = True
    open(path, "w").write(yaml.safe_dump(cfg))
    with pytest.raises(SystemExit, match="undecided"):
        pipeline.main(["--raw", str(real), "--out", str(tmp_path / "o"), "--compliance", path])


def test_florida_is_a_consent_state(rules):
    assert "FL" in rules["notes"]["religion"]
