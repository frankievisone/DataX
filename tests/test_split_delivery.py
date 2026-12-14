"""A delivery whose tables are folders of part files builds exactly the same drive."""
import os

import duckdb
import pytest

import check_delivery
import pipeline
import raw_files
from audience_engine.store import Audience, AudienceStore

from conftest import BUILD_DATE, PASSPHRASE, ROOT

COMPLIANCE = os.path.join(ROOT, "compliance.yaml")


def split(src_dir, dst_dir, parts=3):
    """Copy a delivery, turning each table into a folder of parts. Odd tables use the
    folder name without .parquet, one part per table has its columns in reverse order,
    and Spark's marker and checksum files sit next to the parts."""
    os.makedirs(dst_dir)
    con = duckdb.connect()
    for i, name in enumerate(pipeline.RAW_FILES):
        src = os.path.join(src_dir, name)
        folder = os.path.join(dst_dir, name if i % 2 == 0 else name[:-len(".parquet")])
        os.makedirs(os.path.join(folder, "sub"))
        cols = [r[0] for r in con.execute(f"DESCRIBE SELECT * FROM read_parquet('{src}')").fetchall()]
        for p in range(parts):
            order = ", ".join(reversed(cols)) if p == 1 else "*"
            # The last part sits in a subfolder, as partitioned writers do.
            out = os.path.join(folder, "sub" if p == parts - 1 else "", f"part-{p:05d}.parquet")
            con.execute(f"""COPY (SELECT {order} FROM (SELECT *, row_number() OVER () AS _n
                                FROM read_parquet('{src}')) WHERE hash(_n) % {parts} = {p})
                            TO '{out}' (FORMAT parquet)""")
        open(os.path.join(folder, "_SUCCESS"), "w").close()
        open(os.path.join(folder, ".part-00000.parquet.crc"), "w").close()
    with open(os.path.join(src_dir, "manifest.json")) as f, \
            open(os.path.join(dst_dir, "manifest.json"), "w") as g:
        g.write(f.read())


@pytest.fixture(scope="module")
def split_raw(raw_dir, tmp_path_factory):
    d = str(tmp_path_factory.mktemp("split") / "raw")
    split(raw_dir, d)
    return d


def test_locate(split_raw):
    files, shown = raw_files.Delivery(split_raw).locate("people.parquet")
    assert len(files) == 3 and shown == "people.parquet/**/*.parquet"
    files, shown = raw_files.Delivery(split_raw).locate("person_contacts.parquet")
    assert len(files) == 3 and shown == "person_contacts/**/*.parquet"
    assert not any(os.path.basename(f).startswith(("_", ".")) for f in files)


def test_check_passes_and_names_folders_only(split_raw, tmp_path, capsys):
    rep = check_delivery.check(split_raw, COMPLIANCE, None)
    assert not rep.blocking, rep.blocking
    assert any("3 part files" in i["message"] for i in rep.items)
    out = tmp_path / "report.json"
    assert check_delivery.main(["--raw", split_raw, "--report", str(out)]) == 0
    text = capsys.readouterr().out + out.read_text()
    assert "people.parquet/**/*.parquet" in text  # the synthetic ZIP warning's query
    assert split_raw not in text


def test_ambiguous_and_empty_tables(split_raw, tmp_path):
    import shutil
    d = tmp_path / "raw"
    shutil.copytree(split_raw, d)
    # people both as people.parquet/ and people/
    os.makedirs(d / "people")
    shutil.copy(raw_files.Delivery(split_raw).locate("people.parquet")[0][0], d / "people" / "part-0.parquet")
    rep = check_delivery.check(str(d), COMPLIANCE, None, quick=True)
    assert any("both a file and a folder" in i["message"] for i in rep.blocking)
    with pytest.raises(pipeline.BuildError, match="more than once"):
        pipeline.raw_source(str(d), "people.parquet")
    # an empty folder
    shutil.rmtree(d / "people")
    shutil.rmtree(d / "employment.parquet")
    os.makedirs(d / "employment.parquet")
    rep = check_delivery.check(str(d), COMPLIANCE, None, quick=True)
    assert any("no part files" in i["message"] for i in rep.blocking)


def test_split_build_matches_single_file_build(split_raw, raw_dir, tmp_path):
    # Both drives built here: the shared `drive` fixture gains opt-outs from other tests.
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    drive, out = str(tmp_path / "one" / "AUDIENCE"), str(tmp_path / "split" / "AUDIENCE")
    for raw, dest in [(raw_dir, drive), (split_raw, out)]:
        pipeline.main(["--raw", raw, "--out", dest, "--build-date", BUILD_DATE,
                       "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"])
    a, b = AudienceStore.open(drive, PASSPHRASE), AudienceStore.open(out, PASSPHRASE)
    try:
        for entity, expr in [("person", None), ("business", None),
                             ("person", "geo.state=OH"),
                             ("person", "household.is_home_owner=true AND NOT geo.state=TX")]:
            aud = Audience(entity, expr) if expr else Audience(entity)
            assert a.count(aud) == b.count(aud)
            pa_, pb = str(tmp_path / "a.csv"), str(tmp_path / "b.csv")
            a.export(aud, path=pa_)
            b.export(aud, path=pb)
            with open(pa_, "rb") as f, open(pb, "rb") as g:
                assert f.read() == g.read(), (entity, expr)
    finally:
        a.close()
        b.close()
