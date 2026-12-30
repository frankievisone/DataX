"""scripts/data_day.py: the guided data day, end to end on synthetic data, and its guards."""
import csv
import importlib.util
import json
import os
import shutil

import duckdb
import pytest

from conftest import PASSPHRASE, ROOT

spec = importlib.util.spec_from_file_location("data_day", os.path.join(ROOT, "scripts", "data_day.py"))
day = importlib.util.module_from_spec(spec)
spec.loader.exec_module(day)


def step(work, *args):
    return day.main(["--work", str(work), *map(str, args)])


@pytest.fixture()
def arrived(raw_dir, tmp_path):
    """The drive the data arrived on, everything inside one folder."""
    d = tmp_path / "arrived"
    shutil.copytree(raw_dir, d / "Delivery")
    (d / ".Trashes").mkdir()
    return d


def snapshot(folder):
    return {str(p): (p.stat().st_size, p.stat().st_mtime_ns) for p in folder.rglob("*") if p.is_file()}


def test_whole_day(arrived, tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("AUD_PASSPHRASE", PASSPHRASE)
    work, before = tmp_path / "build", snapshot(arrived)
    step(work, "receive", "--from", arrived)
    assert snapshot(arrived) == before  # the arrival drive is untouched
    with pytest.raises(SystemExit, match="not passed the check"):
        step(work, "build", "--no-model", "--synthetic-test")
    step(work, "check")
    step(work, "build", "--no-model", "--synthetic-test")
    for name, files in {"linux": ["DataX.AppImage"], "windows": ["DataX.exe"]}.items():
        (work / "apps" / name).mkdir(parents=True)
        for f in files:
            (work / "apps" / name / f).write_bytes(b"app")
    with pytest.raises(SystemExit, match="no app build for: mac"):
        step(work, "apps")
    step(work, "apps", "--only-these")
    # Never next to readable data: the arrival drive is refused, and stays as it was.
    with pytest.raises(SystemExit, match="holds other files"):
        step(work, "copy", "--to", arrived)
    assert snapshot(arrived) == before
    target = tmp_path / "DATAX"
    (target / "System Volume Information").mkdir(parents=True)
    step(work, "copy", "--to", target)
    assert (target / "AUDIENCE" / "app" / "windows" / "DataX.exe").exists()
    assert (target / "AUDIENCE" / "USER GUIDE.txt").exists()
    assert not (target / "AUDIENCE.partial").exists()
    with pytest.raises(SystemExit, match="already exists"):
        step(work, "copy", "--to", target)
    from audience_engine.store import AudienceStore
    AudienceStore.open(str(target / "AUDIENCE"), PASSPHRASE).close()
    capsys.readouterr()
    step(work, "status")
    assert "copy --to" in capsys.readouterr().out


def test_real_data_refused_in_a_claude_session(arrived, tmp_path, monkeypatch):
    m = arrived / "Delivery" / "manifest.json"
    d = json.loads(m.read_text())
    del d["synthetic"]
    m.write_text(json.dumps(d))
    monkeypatch.setenv("CLAUDECODE", "1")
    with pytest.raises(SystemExit, match="Claude Code session"):
        step(tmp_path / "build", "receive", "--from", arrived)
    assert not (tmp_path / "build").exists()
    monkeypatch.delenv("CLAUDECODE")
    step(tmp_path / "build", "receive", "--from", arrived)


@pytest.mark.parametrize("name,why", [("people.xlsx", "Excel"), ("people.zip", "archives"), ("people.txt", "text files")])
def test_unusable_files_stop_before_copying(arrived, tmp_path, name, why):
    (arrived / "Delivery" / name).write_bytes(b"x")
    with pytest.raises(SystemExit, match=why):
        step(tmp_path / "build", "receive", "--from", arrived)
    assert not (tmp_path / "build" / "incoming").exists()


def test_csv_without_a_header_row_never_leaks(tmp_path, monkeypatch, capsys):
    monkeypatch.delenv("CLAUDECODE", raising=False)
    src = tmp_path / "in"
    src.mkdir()
    (src / "people.csv").write_text("10001,Zelda,Quux,zelda@example.com,OH\n10002,Bob,Roe,bob@example.com,OH\n")
    with pytest.raises(SystemExit) as e:
        step(tmp_path / "build", "receive", "--from", src)
    seen = str(e.value) + capsys.readouterr().out
    assert "header row" in seen and "Zelda" not in seen and "zelda" not in seen
    assert not (tmp_path / "build" / "headers.txt").exists()


def test_own_names_draft_a_mapping_that_must_be_reviewed(raw_dir, tmp_path, monkeypatch):
    monkeypatch.delenv("CLAUDECODE", raising=False)
    src = tmp_path / "in"
    shutil.copytree(raw_dir, src)
    con = duckdb.connect()
    con.execute(f"COPY (SELECT source_person_id AS PERSON_ID, * EXCLUDE source_person_id FROM "
                f"'{src / 'people.parquet'}') TO '{src / 'Consumers.CSV'}' (FORMAT csv, HEADER)")
    (src / "people.parquet").unlink()
    (src / "manifest.json").unlink()
    work = tmp_path / "build"
    step(work, "receive", "--from", src, "--snapshot-date", "2026-12-01")
    assert (work / "raw" / "Consumers.csv").exists()  # the ending is made lower case
    assert json.loads((work / "raw" / "manifest.json").read_text())["snapshot_date"] == "2026-12-01"
    assert "PERSON_ID" in (work / "mapping.yaml").read_text()
    with pytest.raises(SystemExit, match="--reviewed"):
        step(work, "check")
    step(work, "check", "--reviewed")


def test_wide_delivery_gets_a_layout(tmp_path, monkeypatch):
    monkeypatch.delenv("CLAUDECODE", raising=False)
    src = tmp_path / "in"
    src.mkdir()
    cols = ", ".join(f"true AS hobby_is_thing_{chr(97 + i // 26)}{chr(97 + i % 26)}" for i in range(70))
    duckdb.connect().execute(f"COPY (SELECT 'p1' AS person_id, {cols}) TO '{src / 'person_wide.parquet'}'")
    work = tmp_path / "build"
    step(work, "receive", "--from", src)
    assert (work / "wide").is_dir() and not (work / "raw").exists()
    rows = list(csv.DictReader(open(work / "headers.csv")))
    assert {r["type"] for r in rows if r["column"].startswith("hobby")} == {"true/false"}
    assert "hobby_is_thing_aa" in (work / "layout.yaml").read_text()


def test_work_folder_guards(arrived, tmp_path):
    with pytest.raises(SystemExit, match="is inside"):
        step(arrived / "Delivery" / "build", "receive", "--from", arrived)
    with pytest.raises(SystemExit, match="cloud"):
        step(tmp_path / "OneDrive" / "build", "receive", "--from", arrived)
