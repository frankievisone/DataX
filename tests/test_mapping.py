"""A delivery in its own names (via a column mapping), or as CSV, builds the same drive."""
import os
import shutil

import duckdb
import pytest
import yaml

import check_delivery
import pipeline
from audience_engine.store import Audience, AudienceStore

from conftest import BUILD_DATE, PASSPHRASE, ROOT

COMPLIANCE = os.path.join(ROOT, "compliance.yaml")


def build(raw, out, mapping=None):
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    args = ["--raw", str(raw), "--out", str(out), "--build-date", BUILD_DATE,
            "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"]
    if mapping:
        args += ["--mapping", str(mapping)]
    pipeline.main(args)


def same_drive(a_dir, b_dir, tmp_path):
    a, b = AudienceStore.open(str(a_dir), PASSPHRASE), AudienceStore.open(str(b_dir), PASSPHRASE)
    try:
        for entity, expr in [("person", None), ("business", None), ("person", "geo.state=OH"),
                             ("person", "household.is_home_owner=true AND NOT geo.state=TX")]:
            aud = Audience(entity, expr)
            assert a.count(aud) == b.count(aud), (entity, expr)
            pa_, pb = tmp_path / "a.csv", tmp_path / "b.csv"
            a.export(aud, path=str(pa_))
            b.export(aud, path=str(pb))
            assert pa_.read_bytes() == pb.read_bytes(), (entity, expr)
    finally:
        a.close()
        b.close()


@pytest.fixture(scope="module")
def reference(raw_dir, tmp_path_factory):
    out = tmp_path_factory.mktemp("ref") / "AUDIENCE"
    build(raw_dir, out)
    return out


RENAMES = {
    "people.parquet": ("consumers", {"source_person_id": "PERSON_ID", "first_name": "FIRST_NM",
                                     "last_name": "Last Name", "birth_year": "BirthYear"}),
    "person_contacts.parquet": ("consumer_contacts", {"source_person_id": "PERSON_ID",
                                                      "value": "CONTACT"}),
    "person_traits.parquet": (None, {"source_person_id": "PERSON_ID", "trait_code": "SEGMENT"}),
}


def renamed_delivery(raw_dir, d):
    shutil.copytree(raw_dir, d)
    con = duckdb.connect()
    mapping = {"files": {}, "columns": {}}
    for name, (new_name, cols) in RENAMES.items():
        src = d / name
        sel = ", ".join(f'"{c}" AS "{cols.get(c, c)}"' for c in
                        [r[0] for r in con.execute(f"DESCRIBE SELECT * FROM read_parquet('{src}')").fetchall()])
        dest = d / ((new_name or name.removesuffix(".parquet")) + ".parquet")
        tmp = str(dest) + ".tmp"
        con.execute(f"COPY (SELECT {sel} FROM read_parquet('{src}')) TO '{tmp}' (FORMAT parquet)")
        src.unlink()
        os.replace(tmp, dest)
        if new_name:
            mapping["files"][name] = new_name
        mapping["columns"][name] = dict(cols)
    # They don't send phone_type: an empty column.
    con.execute(f"""COPY (SELECT * EXCLUDE (phone_type) FROM read_parquet('{d / "consumer_contacts.parquet"}'))
                    TO '{d / "cc.tmp"}' (FORMAT parquet)""")
    os.replace(d / "cc.tmp", d / "consumer_contacts.parquet")
    mapping["columns"]["person_contacts.parquet"]["phone_type"] = None
    return mapping


def test_mapped_delivery_builds_the_same_drive(raw_dir, reference, tmp_path):
    d = tmp_path / "raw"
    mapping = renamed_delivery(raw_dir, d)
    mfile = tmp_path / "mapping.yaml"
    mfile.write_text(yaml.safe_dump(mapping))
    # Without the mapping the check names what is missing.
    rep = check_delivery.check(str(d), COMPLIANCE)
    assert any("file is missing" in i["message"] for i in rep.blocking)
    rep = check_delivery.check(str(d), COMPLIANCE, mapping_path=str(mfile))
    assert not rep.blocking, rep.blocking
    out = tmp_path / "AUDIENCE"
    build(d, out, mfile)
    # phone_type is empty in this delivery, so compare everything else.
    same_drive(reference, out, tmp_path)


def test_mapping_errors_are_reported(raw_dir, tmp_path):
    d = tmp_path / "raw"
    mapping = renamed_delivery(raw_dir, d)
    mapping["columns"]["people.parquet"]["first_name"] = "NO_SUCH_COLUMN"
    mfile = tmp_path / "mapping.yaml"
    mfile.write_text(yaml.safe_dump(mapping))
    rep = check_delivery.check(str(d), COMPLIANCE, mapping_path=str(mfile))
    assert any("NO_SUCH_COLUMN" in i["message"] for i in rep.blocking)
    mfile.write_text(yaml.safe_dump({"columns": {"people.parquet": {"shoe_size": "SHOE"}}}))
    rep = check_delivery.check(str(d), COMPLIANCE, mapping_path=str(mfile))
    assert any("shoe_size" in i["message"] for i in rep.blocking)
    mfile.write_text(yaml.safe_dump({"files": {"pets.parquet": "pets"}}))
    with pytest.raises(pipeline.BuildError, match="unknown table"):
        build(d, tmp_path / "AUDIENCE", mfile)


def csv_delivery(raw_dir, d, gzip_people=False):
    os.makedirs(d)
    con = duckdb.connect()
    for name in pipeline.RAW_FILES:
        stem = name.removesuffix(".parquet")
        ext = ".csv.gz" if gzip_people and name == "people.parquet" else ".csv"
        con.execute(f"COPY (SELECT * FROM read_parquet('{raw_dir}/{name}')) TO '{d / (stem + ext)}' (HEADER)")
    shutil.copy(os.path.join(raw_dir, "manifest.json"), d / "manifest.json")


def test_csv_delivery_builds_the_same_drive(raw_dir, reference, tmp_path):
    d = tmp_path / "raw"
    csv_delivery(raw_dir, d, gzip_people=True)
    rep = check_delivery.check(str(d), COMPLIANCE)
    assert not rep.blocking, rep.blocking
    out = tmp_path / "AUDIENCE"
    build(d, out)
    same_drive(reference, out, tmp_path)


def test_csv_with_text_in_a_number_column_is_blocked(raw_dir, tmp_path):
    d = tmp_path / "raw"
    csv_delivery(raw_dir, d)
    con = duckdb.connect()
    p = d / "people.csv"
    con.execute(f"""COPY (SELECT * REPLACE (CASE WHEN source_person_id IN ('P1', 'P2') THEN 'unknown'
                    ELSE CAST(birth_year AS VARCHAR) END AS birth_year)
                    FROM read_csv('{p}', all_varchar = true)) TO '{d / "p.tmp"}' (HEADER, FORMAT csv)""")
    os.replace(d / "p.tmp", p)
    rep = check_delivery.check(str(d), COMPLIANCE)
    msgs = [i for i in rep.blocking if "not whole numbers" in i["message"]]
    assert msgs and msgs[0]["count"] == 2


def test_suggest_mapping_drafts_a_working_mapping(raw_dir, tmp_path, capsys):
    import suggest_mapping
    d = tmp_path / "raw"
    want = renamed_delivery(raw_dir, d)
    tables = suggest_mapping.read_delivery_headers(str(d))
    mapping, notes = suggest_mapping.suggest(tables)
    assert mapping["files"] == want["files"]
    for name, cols in want["columns"].items():
        for ours, theirs in cols.items():
            if theirs is not None:
                assert mapping["columns"][name][ours] == theirs, (name, ours)
    assert any("phone_type" in n for n in notes)
    # with the one gap filled in, the draft passes the check
    mapping["columns"]["person_contacts.parquet"]["phone_type"] = None
    mfile = tmp_path / "mapping.yaml"
    mfile.write_text(yaml.safe_dump(mapping))
    rep = check_delivery.check(str(d), COMPLIANCE, mapping_path=str(mfile))
    assert not rep.blocking, rep.blocking
    # the CLI prints the same draft, from a headers list too
    hfile = tmp_path / "headers.txt"
    hfile.write_text("\n".join(f"{t}: {', '.join(c)}" for t, c in tables.items()))
    assert suggest_mapping.main(["--headers", str(hfile)]) == 0
    printed = yaml.safe_load(capsys.readouterr().out)
    assert printed["files"] == want["files"]


def test_suggest_mapping_flags_wide_contacts():
    import suggest_mapping
    _, notes = suggest_mapping.suggest({"people": ["PERSON_ID", "EMAIL1", "EMAIL2", "PHONE1"]})
    assert any("one column per contact" in n for n in notes)
