"""End-to-end tests on a freshly built synthetic drive.

The oracle recomputes every expected answer straight from the raw Parquet files with
plain Python sets, independently of the pipeline's tables and bitmaps.
"""
import csv
import json
import os
import random
import subprocess
import sys

import duckdb
import pytest

from audience_engine.store import Audience, AudienceStore, UnlockError

from conftest import PASSPHRASE, ROOT


class Oracle:
    def __init__(self, raw, rules):
        c = duckdb.connect()
        rp = lambda f: f"read_parquet('{os.path.join(raw, f)}')"
        extra = rules["extra_years"]
        cutoff = rules["birth_cutoff"]
        people = c.execute(f"SELECT source_person_id, state, zip5, birth_year FROM {rp('people.parquet')}").fetchall()
        sup = set(c.execute(f"SELECT kind, CASE WHEN kind='email' THEN lower(trim(value)) ELSE right(regexp_replace(value,'[^0-9]','','g'),10) END FROM {rp('suppression.parquet')}").fetchall())
        pcont = c.execute(f"SELECT source_person_id, kind, value FROM {rp('person_contacts.parquet')}").fetchall()
        bad_people = {pid for pid, k, v in pcont if (k, v.lower() if k == 'email' else v) in sup}
        self.pcontact_kinds = {(pid, k) for pid, k, v in pcont}
        self.state = {}
        self.people = set()
        for pid, st, z, by in people:
            if by is not None and (by >= cutoff or by in extra):
                continue
            if pid in bad_people:
                continue
            self.people.add(pid); self.state[pid] = st
        self.minors_in_raw = sum(1 for _, _, _, by in people if by is not None and by >= cutoff)
        self.ptraits = {}
        for pid, code in c.execute(f"SELECT source_person_id, trait_code FROM {rp('person_traits.parquet')}").fetchall():
            if pid in self.people:
                self.ptraits.setdefault(code, set()).add(pid)
        for pid, st in self.state.items():
            self.ptraits.setdefault(f"geo.state={st}", set()).add(pid)
        bcont = c.execute(f"SELECT source_business_id, kind, value FROM {rp('business_contacts.parquet')}").fetchall()
        bad_biz = {b for b, k, v in bcont if (k, v.lower() if k == 'email' else v) in sup}
        self.bcontact_kinds = {(b, k) for b, k, v in bcont}
        self.biz = {b for (b,) in c.execute(f"SELECT source_business_id FROM {rp('businesses.parquet')}").fetchall()} - bad_biz
        self.btraits = {}
        for b, code in c.execute(f"SELECT source_business_id, trait_code FROM {rp('business_traits.parquet')}").fetchall():
            if b in self.biz:
                self.btraits.setdefault(code, set()).add(b)
        self.emp = {}
        for b, p in c.execute(f"SELECT source_business_id, source_person_id FROM {rp('employment.parquet')}").fetchall():
            if b in self.biz and p in self.people:
                self.emp.setdefault(b, set()).add(p)
        cat = c.execute(f"SELECT trait_code, sensitive_category FROM {rp('trait_catalog_person.parquet')}").fetchall()
        self.sensitive = {code: cat_ for code, cat_ in cat if cat_}
        self.plain_codes = [code for code, cat_ in cat if not cat_ and code in self.ptraits]


def source_ids(store, entity, keys):
    table, key, col = (("aud.people", "person_key", "source_person_id") if entity == "person"
                       else ("aud.businesses", "business_key", "source_business_id"))
    keys = list(keys)
    if not keys:
        return set()
    return {r[0] for r in store.con.execute(f"SELECT {col} FROM {table} WHERE {key} IN (SELECT unnest(?::UINTEGER[]))", [keys]).fetchall()}


@pytest.fixture(scope="module")
def oracle(raw_dir, rules):
    return Oracle(raw_dir, rules)


def test_random_combinations_match_oracle(store, oracle):
    rng = random.Random(5)
    codes = oracle.plain_codes
    for _ in range(120):
        a, b, c = rng.sample(codes, 3)
        st = rng.choice(["OH", "CA", "FL", "NY", "TX", "PA"])
        form = rng.randrange(4)
        if form == 0:
            expr, exp = f'"{a}" AND "{b}"', oracle.ptraits[a] & oracle.ptraits[b]
        elif form == 1:
            expr, exp = f'("{a}" OR "{b}") AND geo.state={st}', (oracle.ptraits[a] | oracle.ptraits[b]) & oracle.ptraits.get(f"geo.state={st}", set())
        elif form == 2:
            expr, exp = f'"{a}" AND NOT "{b}"', oracle.ptraits[a] - oracle.ptraits[b]
        else:
            expr, exp = f'"{a}" OR "{b}" AND "{c}"', oracle.ptraits[a] | (oracle.ptraits[b] & oracle.ptraits[c])
        got = store.resolve(Audience("person", expr))
        assert len(got) == len(exp), expr
        assert source_ids(store, "person", got) == exp, expr


def test_everyone_count(store, oracle):
    assert store.count(Audience("person")) == len(oracle.people)
    assert store.count(Audience("business")) == len(oracle.biz)


def test_reach_matches_oracle(store, oracle):
    """'With email' / 'with phone' counts equal a count straight from the raw contact files."""
    st = "OH"
    exp = oracle.ptraits.get(f"geo.state={st}", set())
    assert store.reach(Audience("person", f"geo.state={st}")) == {
        "email": sum((p, "email") in oracle.pcontact_kinds for p in exp),
        "phone": sum((p, "phone") in oracle.pcontact_kinds for p in exp)}
    assert store.reach(Audience("person")) == {
        "email": sum((p, "email") in oracle.pcontact_kinds for p in oracle.people),
        "phone": sum((p, "phone") in oracle.pcontact_kinds for p in oracle.people)}
    bexp = oracle.btraits["techstack.Salesforce"]
    assert store.reach(Audience("business", "techstack.Salesforce")) == {
        "email": sum((b, "email") in oracle.bcontact_kinds for b in bexp),
        "phone": sum((b, "phone") in oracle.bcontact_kinds for b in bexp)}


def test_business_queries_match_oracle(store, oracle):
    exp = oracle.btraits["techstack.Salesforce"] - oracle.btraits.get("industry.Software", set())
    got = store.resolve(Audience("business", "techstack.Salesforce AND NOT industry.Software"))
    assert source_ids(store, "business", got) == exp


def test_people_at_businesses_match_oracle(store, oracle):
    biz = oracle.btraits["techstack.AWS"]
    employees = set().union(*(oracle.emp.get(b, set()) for b in biz))
    exp = employees & (oracle.ptraits["employment.job_level=Director"] | oracle.ptraits["employment.job_level=VP"])
    aud = Audience("person", "employment.job_level=Director OR employment.job_level=VP", "techstack.AWS")
    got = store.resolve(aud)
    assert source_ids(store, "person", got) == exp
    rows = store.preview(aud, limit=5)
    assert all(r["employer"] for r in rows)


def test_no_minors(store, oracle, rules):
    assert oracle.minors_in_raw > 0, "synthetic data should contain minors to test the filter"
    n = store.con.execute(f"SELECT count(*) FROM aud.people WHERE birth_year >= {rules['birth_cutoff']}").fetchall()[0][0]
    assert n == 0


def test_sensitive_traits_withheld_by_state(store, oracle, rules):
    withheld = {}
    for cat, st in rules["withheld"]:
        withheld.setdefault(cat, set()).add(st)
    checked = 0
    for code, cat in oracle.sensitive.items():
        if code not in store.index["person"].by_code:
            continue
        got = source_ids(store, "person", store.resolve(Audience("person", f'"{code}"')))
        states = withheld.get(cat, set())
        assert not any(oracle.state[p] in states for p in got), code
        exp = {p for p in oracle.ptraits.get(code, set()) if oracle.state[p] not in states}
        assert got == exp, code
        checked += 1
        t = store.trait("person", code)
        assert t.availability_note and "Withheld" in t.availability_note
    assert checked >= 5


def test_suppressed_people_absent(store, raw_dir):
    c = duckdb.connect()
    sup = [v for (v,) in c.execute(f"SELECT lower(value) FROM read_parquet('{raw_dir}/suppression.parquet') WHERE kind='email'").fetchall()]
    n = store.con.execute("SELECT count(*) FROM aud.contacts WHERE kind='email' AND value IN (SELECT unnest(?::VARCHAR[]))", [sup]).fetchall()[0][0]
    assert sup and n == 0


def test_preview_masks_and_pages(store):
    aud = Audience("person", "household.is_home_owner=true")
    page1 = store.preview(aud, limit=10)
    page2 = store.preview(aud, limit=10, offset=10)
    assert len(page1) == 10 and len(page2) == 10
    assert page1 != page2
    emails = [r["email_1"] for r in page1 if r["email_1"]]
    assert emails and all("****" in e for e in emails)
    full = store.preview(aud, limit=10, reveal=True)
    assert any("@example." in (r["email_1"] or "") for r in full)


def test_sorted_preview(store):
    rows = store.preview(Audience("person", "geo.state=CA"), limit=50, sort="last_name")
    names = [r["last_name"] for r in rows]
    assert names == sorted(names)


def test_export_csv_and_log(store, drive, tmp_path):
    aud = Audience("person", "geo.state=OH AND household.is_home_owner=true")
    path = str(tmp_path / "out.csv")
    r = store.export(aud, label="t", path=path)
    with open(path) as f:
        rows = list(csv.DictReader(f))
    assert len(rows) == r["rows"] == store.count(aud)
    assert "email_1" in rows[0] and "person_key" not in rows[0] and "source_person_id" not in rows[0]
    with open(os.path.join(drive, "logs", "exports.log")) as f:
        last = json.loads(f.read().strip().splitlines()[-1])
    assert last["rows"] == r["rows"] and last["expr"] == aud.expr


def test_optout_removes_and_persists(drive, tmp_path):
    drive = _private_copy(drive, tmp_path)  # an opt-out on the shared drive changes other tests' counts
    s = AudienceStore.open(drive, PASSPHRASE)
    row = s.con.execute("SELECT c.person_key, c.value FROM aud.contacts c WHERE kind='email' LIMIT 1").fetchall()[0]
    key, email = row
    before = s.count(Audience("person"))
    assert s.optout("email", email.upper()) == 1
    assert s.count(Audience("person")) == before - 1
    assert key not in s.resolve(Audience("person"))
    s.close()
    s2 = AudienceStore.open(drive, PASSPHRASE)
    assert s2.count(Audience("person")) == before - 1
    s2.close()
    with open(os.path.join(drive, "data", "optouts.enc"), "rb") as f:
        assert email.encode() not in f.read()


def test_wrong_passphrase(drive):
    with pytest.raises(UnlockError):
        AudienceStore.open(drive, "not the passphrase")


def test_database_has_no_plaintext(drive):
    with open(os.path.join(drive, "data", "audience.duckdb"), "rb") as f:
        blob = f.read()
    assert b"example.com" not in blob and b"Smith" not in blob


def test_open_without_key_fails(drive):
    c = duckdb.connect()
    with pytest.raises(duckdb.Error):
        c.execute(f"ATTACH '{drive}/data/audience.duckdb' AS x (READ_ONLY)")


def test_trait_search(store):
    labels = [m.trait.code for m in store.index["person"].search("homeowners in ohio interested in solar", limit=5)]
    assert "geo.state=OH" in labels and "household.is_home_owner=true" in labels
    assert "intent.Home>Solar Energy" in labels


def test_unknown_trait_is_clear_error(store):
    with pytest.raises(KeyError):
        store.count(Audience("person", "no.such=trait"))


def test_verify_drive_detects_tampering(drive, tmp_path):
    import shutil
    copy = tmp_path / "copy"
    shutil.copytree(drive, copy)
    ok = subprocess.run([sys.executable, os.path.join(ROOT, "build", "verify_drive.py"), str(copy)], capture_output=True)
    assert ok.returncode == 0
    with open(copy / "data" / "keyinfo.json", "a") as f:
        f.write(" ")
    bad = subprocess.run([sys.executable, os.path.join(ROOT, "build", "verify_drive.py"), str(copy)], capture_output=True)
    assert bad.returncode == 1


def test_list_places(store):
    states = store.list_places("person", "state")
    assert states[0].size >= states[-1].size and all(t.name == "state" for t in states)
    counties = store.list_places("person", "county", parent="OH")
    assert counties and all(t.code.startswith("geo.county=OH:") for t in counties)
    zips = store.list_places("business", "zip5", parent="CA")
    assert zips and all(t.domain == "geo" for t in zips)
    with pytest.raises(ValueError):
        store.list_places("person", "city")


def test_saved_audiences_encrypted_and_persist(drive):
    s = AudienceStore.open(drive, PASSPHRASE)
    s.saved_put("Ohio owners", Audience("person", "geo.state=OH AND household.is_home_owner=true"))
    s.saved_put("SF users", Audience("business", "techstack.Salesforce"))
    s.saved_put("Ohio owners", Audience("person", "geo.state=OH"))  # overwrite by name
    with pytest.raises(Exception):
        s.saved_put("bad", Audience("person", "a AND"))
    s.close()
    s2 = AudienceStore.open(drive, PASSPHRASE)
    names = [e["name"] for e in s2.saved_list()]
    assert names == ["Ohio owners", "SF users"]
    assert s2.saved_list()[0]["expr"] == "geo.state=OH"
    assert s2.saved_delete("SF users") and not s2.saved_delete("nope")
    s2.close()
    with open(os.path.join(drive, "data", "saved.enc"), "rb") as f:
        assert b"Ohio" not in f.read()


def test_export_columns_and_log_reader(store, tmp_path):
    aud = Audience("person", "geo.state=OH")
    path = str(tmp_path / "cols.csv")
    r = store.export(aud, path=path, columns=["zip5", "first_name", "first_name", "phones"], max_identifiers=2)
    with open(path) as f:
        rows = list(csv.DictReader(f))
    assert list(rows[0].keys()) == ["zip5", "first_name", "phone_1", "phone_2"]
    assert len(rows) == r["rows"]
    log = store.export_log(limit=5)
    assert log[0]["file"] == "cols.csv" and log[0]["columns"] == ["zip5", "first_name", "first_name", "phones"]
    with pytest.raises(ValueError):
        store.export(aud, path=path, columns=[])
    with pytest.raises(ValueError):
        store.export(aud, path=path, columns=["person_key"])
    with pytest.raises(ValueError):
        store.export(Audience("business"), path=path, columns=["name", "employer"])


def _private_copy(drive, tmp_path):
    import shutil
    copy = str(tmp_path / "AUDIENCE")
    shutil.copytree(drive, copy)
    for f in ("optouts.enc", "saved.enc"):
        p = os.path.join(copy, "data", f)
        if os.path.exists(p):
            os.remove(p)
    return copy


def test_optout_by_name_and_csv_import(drive, tmp_path):
    copy = _private_copy(drive, tmp_path)
    s = AudienceStore.open(copy, PASSPHRASE)
    try:
        first, last, zip5, key = s.con.execute(
            "SELECT first_name, last_name, zip5, person_key FROM aud.people ORDER BY person_key LIMIT 1").fetchall()[0]
        before = s.count(Audience("person"))
        assert s.optout_person_by_name(f" {first.upper()} ", last.lower(), zip5) >= 1
        assert key not in s.resolve(Audience("person"))
        assert s.optout_person_by_name(first, last, zip5) >= 1  # repeat: no duplicate entries
        assert s.info()["opt_outs"] == before - s.count(Audience("person"))
        with pytest.raises(ValueError):
            s.optout_person_by_name("", last, zip5)
        bad = tmp_path / "bad.csv"
        bad.write_text("email\nx@y.com\n")
        with pytest.raises(ValueError):
            s.optout_import_csv(str(bad))
        bad.write_text("kind,value\nfax,123\n")
        with pytest.raises(ValueError):
            s.optout_import_csv(str(bad))
        phone = s.con.execute("SELECT value FROM aud.contacts WHERE kind='phone' LIMIT 1").fetchall()[0][0]
        good = tmp_path / "good.csv"
        good.write_text(f"kind,value\nphone,{phone}\nemail,nobody@example.invalid\n")
        r = s.optout_import_csv(str(good))
        assert r["rows"] == 2 and r["matched"] >= 1
    finally:
        s.close()


def test_optout_remove_takes_back_a_request_and_logs_it(drive, tmp_path):
    copy = _private_copy(drive, tmp_path)
    s = AudienceStore.open(copy, PASSPHRASE)
    try:
        email = s.con.execute("SELECT value FROM aud.contacts WHERE kind='email' LIMIT 1").fetchall()[0][0]
        phone = s.con.execute("SELECT value FROM aud.contacts WHERE kind='phone' LIMIT 1").fetchall()[0][0]
        before = s.count(Audience("person"))
        n_email = s.optout("email", email)
        n_phone = s.optout("phone", phone)
        assert n_email >= 1 and n_phone >= 1
        after = s.count(Audience("person"))
        # The email request: every entry with that identifier goes.
        i = next(i for i, e in enumerate(s.optouts.entries) if e["kind"] == "email")
        e = s.optouts.entries[i]
        with pytest.raises(ValueError):
            s.optout_remove(i, e["added_at"], "  ")  # a reason is required
        with pytest.raises(ValueError):
            s.optout_remove(i, "1999-01-01T00:00:00Z", "mistake")  # list changed
        with pytest.raises(ValueError):
            s.optout_remove(len(s.optouts.entries), e["added_at"], "mistake")
        assert s.optout_remove(i, e["added_at"], "Added the wrong address") == n_email
        assert not any(x["kind"] == "email" for x in s.optouts.entries)
        assert any(x["kind"] == "phone" for x in s.optouts.entries)  # other requests stay
        assert after <= s.count(Audience("person")) <= before
        s.close()
        s = AudienceStore.open(copy, PASSPHRASE)  # persists
        assert not any(x["kind"] == "email" for x in s.optouts.entries)
        lines = open(os.path.join(copy, "logs", "optouts.log")).read().splitlines()
        rec = json.loads(lines[-1])
        assert rec["action"] == "removed" and rec["kind"] == "email" and rec["records"] == n_email
        assert rec["reason"] == "Added the wrong address" and "****" in rec["value_masked"]
        assert email not in "\n".join(lines)  # never the plain identifier
        # A no-match request can be removed too (records 0).
        s.optout("email", "nobody@example.invalid")
        j = len(s.optouts.entries) - 1
        assert s.optout_remove(j, s.optouts.entries[j]["added_at"], "typo") == 0
    finally:
        s.close()


def test_optout_log_records_adds_imports_and_removals(drive, tmp_path):
    """logs/optouts.log holds every change to the opt-out list, newest first through
    optout_log, identifiers masked; Rust writes the same lines."""
    copy = _private_copy(drive, tmp_path)
    if os.path.exists(os.path.join(copy, "logs", "optouts.log")):
        os.remove(os.path.join(copy, "logs", "optouts.log"))  # other tests add opt-outs on the shared drive
    s = AudienceStore.open(copy, PASSPHRASE)
    try:
        assert s.optout_log() == []
        email = s.con.execute("SELECT value FROM aud.contacts WHERE kind='email' LIMIT 1").fetchall()[0][0]
        n = s.optout("email", email)
        first, last, zip5 = s.con.execute("SELECT first_name, last_name, zip5 FROM aud.people LIMIT 1").fetchall()[0]
        m = s.optout_person_by_name(first, last, zip5)
        csv = tmp_path / "list.csv"
        csv.write_text("kind,value\nemail,nobody@example.invalid\nphone,2165550000\n")
        r = s.optout_import_csv(str(csv))
        i = next(i for i, e in enumerate(s.optouts.entries) if e["kind"] == "email" and e["value"] == email)
        s.optout_remove(i, s.optouts.entries[i]["added_at"], "wrong address")
        log = s.optout_log()
        assert [e["action"] for e in log] == ["removed", "imported", "added", "added"]
        assert log[3]["kind"] == "email" and log[3]["records"] == n and "****" in log[3]["value_masked"]
        assert log[2]["kind"] == "name" and log[2]["value_masked"] == "(name)" and log[2]["records"] == m
        assert log[1]["rows"] == 2 and log[1]["records"] == r["matched"] and log[1]["value_masked"] == "list.csv"
        assert s.optout_log(limit=1) == log[:1]
        text = open(os.path.join(copy, "logs", "optouts.log")).read()
        assert email not in text and first + " " + last not in text and "2165550000" not in text
    finally:
        s.close()


def test_saved_view_note_folder_and_layout(drive, tmp_path):
    copy = _private_copy(drive, tmp_path)
    s = AudienceStore.open(copy, PASSPHRASE)
    try:
        s.saved_put("Ohio", Audience("person", "geo.state=OH"))
        layout = {"columns": ["first_name", "city"], "pinned": ["first_name"], "widths": {"city": 180}}
        s.saved_meta("Ohio", "  For the spring mailer ", "  Client   A ", layout)
        e = s.saved_list()[0]
        assert (e["note"], e["folder"], e["layout"]) == ("For the spring mailer", "Client A", layout)
        s.saved_put("Ohio", Audience("person", "geo.state=OH AND household.is_home_owner=true"))
        assert s.saved_list()[0]["folder"] == "Client A"  # saving again keeps them
        for bad in ({"columns": "city"}, {"widths": {"city": 5}}, {"widths": {"city": True}},
                    {"other": []}, [], {"pinned": [""]}):
            with pytest.raises(ValueError):
                s.saved_meta("Ohio", None, None, bad)
        with pytest.raises(ValueError):
            s.saved_meta("Ohio", "x" * 1001, None, None)
        with pytest.raises(ValueError):
            s.saved_meta("Nope", None, None, None)
        s.close()
        s = AudienceStore.open(copy, PASSPHRASE)
        assert s.saved_list()[0]["layout"] == layout
        s.saved_meta("Ohio", "", " ", {})
        assert not {"note", "folder", "layout"} & set(s.saved_list()[0])
    finally:
        s.close()


def test_export_presets_encrypted_and_persist(drive, tmp_path):
    copy = _private_copy(drive, tmp_path)
    s = AudienceStore.open(copy, PASSPHRASE)
    try:
        assert s.preset_list() == []
        settings = {"layout": "meta", "columns": ["email"], "split": 0}
        s.preset_put(" Meta   upload ", "person", settings)
        s.preset_put("Mail house", "person", {"layout": "mailing"})
        s.preset_put("Meta upload", "person", {"layout": "meta", "split": 50000})  # replaces
        assert [p["name"] for p in s.preset_list()] == ["Mail house", "Meta upload"]
        assert s.preset_list()[1]["settings"] == {"layout": "meta", "split": 50000}
        for args in (("", "person", {}), ("x", "everyone", {}), ("x", "person", []),
                     ("x", "person", {"big": "y" * 8000}), ("y" * 81, "person", {})):
            with pytest.raises(ValueError):
                s.preset_put(*args)
        s.close()
        raw = open(os.path.join(copy, "data", "presets.enc"), "rb").read()
        assert b"Meta upload" not in raw and raw.startswith(b"AUDOPT1")
        s = AudienceStore.open(copy, PASSPHRASE)
        assert len(s.preset_list()) == 2
        assert s.preset_delete("Mail house") and not s.preset_delete("Mail house")
        assert [p["name"] for p in s.preset_list()] == ["Meta upload"]
    finally:
        s.close()


def test_optout_remove_keeps_a_record_another_request_still_covers(drive, tmp_path):
    """Same as Rust store test: one person out by email and by phone; taking back the
    email request keeps them out, taking back the phone request too brings them back."""
    copy = _private_copy(drive, tmp_path)
    s = AudienceStore.open(copy, PASSPHRASE)
    try:
        email, phone = s.con.execute("""SELECT e.value, p.value FROM aud.contacts e JOIN aud.contacts p
            ON e.person_key = p.person_key AND e.kind = 'email' AND p.kind = 'phone' LIMIT 1""").fetchall()[0]
        before = s.count(Audience("person"))
        assert s.optout("email", email) >= 1 and s.optout("phone", phone) >= 1
        out = before - s.count(Audience("person"))
        assert s.info()["opt_outs"] == out  # each record once
        i = next(i for i, e in enumerate(s.optouts.entries) if e["kind"] == "email")
        s.optout_remove(i, s.optouts.entries[i]["added_at"], "wrong address")
        shared = s.con.execute("""SELECT count(DISTINCT person_key) FROM aud.contacts WHERE kind='phone' AND value=?""",
                               [phone]).fetchall()[0][0]
        assert before - s.count(Audience("person")) == shared
        j = next(i for i, e in enumerate(s.optouts.entries) if e["kind"] == "phone")
        s.optout_remove(j, s.optouts.entries[j]["added_at"], "wrong number")
        assert s.count(Audience("person")) == before
    finally:
        s.close()


def test_preview_matched_rules(store):
    """Each row's "_matched" lists exactly the view's traits that the record has."""
    from audience_engine.store import Audience
    a, b = "geo.state=OH", "household.is_home_owner=true"
    both = store.preview(Audience("person", f"{a} AND {b}"), limit=40, matched=True)
    assert both and all(r["_matched"] == sorted([a, b]) for r in both)
    expr = f"{a} OR {b}"
    n = store.count(Audience("person", expr))
    rows = store.preview(Audience("person", expr), limit=n, matched=True)
    assert len(rows) == n and all(r["_matched"] for r in rows)
    for code in (a, b):
        assert sum(code in r["_matched"] for r in rows) == store.count(Audience("person", f"{code} AND ({expr})"))
    # Sorted pages carry the same per-row answer, and plain previews are unchanged.
    srt = store.preview(Audience("person", expr), limit=25, sort="last_name", matched=True)
    assert all(r["_matched"] for r in srt)
    assert "_matched" not in store.preview(Audience("person", expr), limit=3)[0]
    assert store.preview(Audience("person"), limit=2, matched=True)[0]["_matched"] == []
