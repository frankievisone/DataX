"""The pipeline must refuse unsafe combinations before touching any data."""
import json
import os
import shutil

import pytest

import pipeline


def run(raw, out, *extra):
    return pipeline.main(["--raw", raw, "--out", out, "--build-date", "2026-12-13", *extra])


def test_unconfirmed_rules_refused(raw_dir, tmp_path):
    os.environ["AUD_PASSPHRASE"] = "x" * 16
    with pytest.raises(SystemExit, match="not confirmed"):
        run(raw_dir, str(tmp_path / "o"))


def test_test_flags_refused_on_real_data(raw_dir, tmp_path):
    real = tmp_path / "real"
    shutil.copytree(raw_dir, real)
    m = json.loads((real / "manifest.json").read_text())
    m["synthetic"] = False
    (real / "manifest.json").write_text(json.dumps(m))
    os.environ["AUD_PASSPHRASE"] = "x" * 16
    with pytest.raises(SystemExit, match="synthetic"):
        run(str(real), str(tmp_path / "o"), "--allow-unconfirmed-rules")


def test_manifest_row_count_mismatch(raw_dir, tmp_path):
    bad = tmp_path / "bad"
    shutil.copytree(raw_dir, bad)
    m = json.loads((bad / "manifest.json").read_text())
    m["row_counts"]["people.parquet"] += 1
    (bad / "manifest.json").write_text(json.dumps(m))
    os.environ["AUD_PASSPHRASE"] = "x" * 16
    with pytest.raises(SystemExit, match="manifest says"):
        run(str(bad), str(tmp_path / "o"), "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf")


def test_existing_output_not_overwritten(drive, raw_dir):
    os.environ["AUD_PASSPHRASE"] = "x" * 16
    with pytest.raises(SystemExit, match="already exists"):
        run(raw_dir, drive, "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf")


def test_bucketed_build_matches_single_pass(raw_dir, drive, tmp_path):
    """Splitting bitmap building into many buckets must not change any result."""
    from audience_engine.store import Audience, AudienceStore
    from conftest import PASSPHRASE
    out = str(tmp_path / "AUDIENCE")
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    run(raw_dir, out, "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf",
        "--rows-per-bucket", "3000")
    a, b = AudienceStore.open(drive, PASSPHRASE), AudienceStore.open(out, PASSPHRASE)
    try:
        ta = a.con.execute("SELECT trait_id, cardinality, md5(bitmap::VARCHAR) FROM aud.trait_bitmaps ORDER BY 1").fetchall()
        tb = b.con.execute("SELECT trait_id, cardinality, md5(bitmap::VARCHAR) FROM aud.trait_bitmaps ORDER BY 1").fetchall()
        assert ta == tb  # same traits, same counts, byte-identical bitmaps
        for t in ("trait_bitmaps", "business_bitmaps"):
            assert a.con.execute(f"SELECT count(*) FROM aud.{t}").fetchall() == \
                   b.con.execute(f"SELECT count(*) FROM aud.{t}").fetchall()
    finally:
        a.close(); b.close()


def test_known_limits_come_from_compliance_yaml(store):
    """Data info's "known limits" are written by the build from compliance.yaml, not the app."""
    import yaml
    from conftest import ROOT
    cfg = yaml.safe_load(open(os.path.join(ROOT, "compliance.yaml")))
    limits = store.info()["known_limits"]
    assert limits[0] == f"Nobody under {cfg['age']['minimum_age']} is included."
    assert "withheld for residents of some states" in limits[1]
    assert limits[2:] == cfg["known_limits"]
