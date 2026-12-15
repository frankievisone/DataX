"""Export layouts (export_layouts.json), split files and data sheets, checked against values
computed here from the drive's own tables, independently of the layout SQL."""
import csv
import hashlib
import io
import os

import pytest

from audience_engine.store import LAYOUTS, Audience, AudienceStore

from conftest import PASSPHRASE

OHIO = Audience("person", "geo.state=OH")
BIZ = Audience("business", "geo.state=CA")


def sha(s):
    return hashlib.sha256(s.encode("utf-8")).hexdigest()


def read(path):
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.reader(f))


@pytest.fixture(scope="module")
def s(drive):
    st = AudienceStore.open(drive, PASSPHRASE)
    yield st
    st.close()


def contacts(s, aud, kind):
    """{key: [values by rank]} for the audience."""
    keys = sorted(s.resolve(aud))
    table, key = ("aud.contacts", "person_key") if aud.entity == "person" else ("aud.business_contacts", "business_key")
    out = {}
    for k, v in s.con.execute(f"""SELECT {key}, value FROM {table} WHERE kind = ? AND {key} IN
            (SELECT unnest(?::UINTEGER[])) ORDER BY {key}, rank, value""", [kind, keys]).fetchall():
        out.setdefault(k, []).append(v)
    return keys, out


@pytest.mark.parametrize("aud,kind,k", [(OHIO, "email", 3), (OHIO, "phone", 1), (BIZ, "email", 2)])
def test_contact_lists(s, tmp_path, aud, kind, k):
    keys, by_key = contacts(s, aud, kind)
    want, seen = [], set()
    for key in keys:
        for v in by_key.get(key, [])[:k]:
            if v not in seen:
                seen.add(v)
                want.append(v)
    r = s.export(aud, path=str(tmp_path / "x.csv"), layout=kind + "s", max_identifiers=k)
    rows = read(r["path"])
    assert rows[0][0] == kind
    assert [x[0] for x in rows[1:]] == want and r["rows"] == len(want) and r["records"] == len(keys)


def test_mailing_one_row_per_household(s, tmp_path):
    keys = sorted(s.resolve(OHIO))
    people = s.con.execute("""SELECT person_key, street, zip5 FROM aud.people WHERE person_key IN
        (SELECT unnest(?::UINTEGER[])) ORDER BY person_key""", [keys]).fetchall()
    households = {}
    for k, street, z in people:
        if street and street.strip() and z:
            households.setdefault((street.strip().upper(), z), []).append(k)
    r = s.export(OHIO, path=str(tmp_path / "m.csv"), layout="mailing")
    rows = read(r["path"])
    assert rows[0] == ["first_name", "last_name", "street", "city", "state", "zip5", "people_at_address"]
    assert len(rows) - 1 == len(households)
    assert sum(int(x[6]) for x in rows[1:]) == sum(len(v) for v in households.values())


def test_meta_hashes(s, tmp_path):
    r = s.export(OHIO, path=str(tmp_path / "meta.csv"), layout="meta")
    rows = read(r["path"])
    assert rows[0] == LAYOUTS["layouts"]["meta"]["person_header"]
    keys = sorted(s.resolve(OHIO))
    assert len(rows) - 1 == len(keys)
    p = s.con.execute("SELECT first_name, last_name, zip5, city, state, birth_year, gender FROM aud.people "
                      "WHERE person_key = ?", [keys[0]]).fetchone()
    _, emails = contacts(s, OHIO, "email")
    _, phones = contacts(s, OHIO, "phone")
    first = rows[1]
    em = emails.get(keys[0], [])
    assert first[0] == (sha(em[0]) if em else "")
    ph = phones.get(keys[0], [])
    assert first[3] == (sha("1" + ph[0]) if ph else "")
    letters = lambda x: "".join(ch for ch in x.strip().lower() if ch.isalpha())
    assert first[6] == sha(letters(p[0])) and first[7] == sha(letters(p[1]))
    assert first[8] == sha(p[2]) and first[9] == sha(letters(p[3])) and first[10] == sha(p[4].lower())
    assert first[11] == sha("us")
    assert first[12] == (sha(str(p[5])) if p[5] is not None else "")
    g = (p[6] or "").strip().lower()[:1]
    assert first[13] == (sha(g) if g in ("m", "f") else "")
    assert all(len(v) in (0, 64) for row in rows[1:] for v in row)


def test_google_country_and_zip_plain(s, tmp_path):
    r = s.export(OHIO, path=str(tmp_path / "g.csv"), layout="google")
    rows = read(r["path"])
    assert rows[0] == LAYOUTS["layouts"]["google"]["person_header"]
    keys = sorted(s.resolve(OHIO))
    _, phones = contacts(s, OHIO, "phone")
    ph = phones.get(keys[0], [])
    assert rows[1][3] == (sha("+1" + ph[0]) if ph else "")
    assert all(row[8] == "US" and len(row[9]) in (0, 5) for row in rows[1:])


@pytest.mark.parametrize("layout", ["standard", "emails"])
def test_split_files_join_to_the_whole(s, tmp_path, layout):
    whole = s.export(OHIO, path=str(tmp_path / "whole.csv"), layout=layout, data_sheet=False)
    data = open(whole["path"], encoding="utf-8").read().splitlines()
    n = 37
    r = s.export(OHIO, path=str(tmp_path / "parts.csv"), layout=layout, split_rows=n)
    assert [os.path.basename(p) for p in r["paths"]] == [f"parts-{i:03d}.csv" for i in range(1, len(r["paths"]) + 1)]
    assert len(r["paths"]) == -(-whole["rows"] // n) and r["rows"] == whole["rows"]
    joined = []
    for p in r["paths"]:
        lines = open(p, encoding="utf-8").read().splitlines()
        assert lines[0] == data[0] and len(lines) - 1 <= n
        joined += lines[1:]
    assert joined == data[1:]


def test_split_exact_multiple_leaves_no_empty_file(s, tmp_path):
    total = s.count(OHIO)
    r = s.export(OHIO, path=str(tmp_path / "e.csv"), split_rows=total)
    assert len(r["paths"]) == 1 and r["rows"] == total
    assert not os.path.exists(tmp_path / "e-002.csv")


def test_data_sheet(s, tmp_path):
    r = s.export(OHIO, path=str(tmp_path / "d.csv"), layout="mailing", split_rows=50)
    text = open(r["data_sheet_path"], encoding="utf-8").read()
    reach = s.reach(OHIO)
    assert os.path.basename(r["data_sheet_path"]) == "d-datasheet.txt"
    assert "Audience: People: geo.state=OH" in text and "Format: Mailing list." in text
    assert f"Records in the audience: {s.count(OHIO)} people" in text
    assert f"With an email: {reach['email']}. With a phone: {reach['phone']}." in text
    assert f"Rows written: {r['rows']} in {len(r['paths'])} files" in text
    for p in r["paths"]:
        assert os.path.basename(p) in text
    assert "Handling:" in text and "Known limits of the data:" in text
    r2 = s.export(OHIO, path=str(tmp_path / "n.csv"), data_sheet=False)
    assert r2["data_sheet_path"] is None and not os.path.exists(tmp_path / "n-datasheet.txt")


def test_log_and_errors(s, tmp_path):
    r = s.export(BIZ, path=str(tmp_path / "b.csv"), layout="google", split_rows=10)
    log = s.export_log(1)[0]
    assert log["layout"] == "google" and log["files"] == [os.path.basename(p) for p in r["paths"]]
    assert log["records"] == s.count(BIZ)
    with pytest.raises(ValueError, match="Unknown layout"):
        s.export(OHIO, path=str(tmp_path / "x.csv"), layout="fax")
    with pytest.raises(ValueError, match="full records"):
        s.export(OHIO, path=str(tmp_path / "x.csv"), layout="emails", columns=["emails"])
    with pytest.raises(ValueError, match="at least 1"):
        s.export(OHIO, path=str(tmp_path / "x.csv"), split_rows=0)
    assert not os.path.exists(tmp_path / "x.csv")
    assert not [f for f in os.listdir(tmp_path) if f.endswith(".partial")]


def test_every_layout_both_entities(s, tmp_path):
    for layout in LAYOUTS["order"]:
        for aud in (OHIO, BIZ, Audience("person", "geo.state=OH", "geo.state=OH")):
            if aud.entity not in LAYOUTS["layouts"][layout].get("entities", ("person", "business")):
                with pytest.raises(ValueError, match="only for"):
                    s.export(aud, path=str(tmp_path / f"{layout}-{aud.entity}.csv"), layout=layout)
                continue
            r = s.export(aud, path=str(tmp_path / f"{layout}-{aud.entity}.csv"), layout=layout)
            assert os.path.getsize(r["path"]) > 0 and r["records"] == s.count(aud)
