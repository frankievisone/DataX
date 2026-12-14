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
