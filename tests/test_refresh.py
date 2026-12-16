"""build/refresh.py: a new delivery becomes a new drive that keeps the opt-outs, saved
audiences and export history of the old one, with a counts-only change report."""
import hashlib
import json
import os
import shutil

import duckdb
import pytest

import pipeline
import refresh
from audience_engine.store import Audience, AudienceStore

from conftest import BUILD_DATE, PASSPHRASE
from test_check_delivery import rewrite

ARGS = ["--build-date", BUILD_DATE, "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"]
NEW_EMAIL = "brand.new.person@example.org"


def sha(path):
    return hashlib.sha256(open(path, "rb").read()).hexdigest()


@pytest.fixture(scope="module")
def setup(raw_dir, tmp_path_factory):
    base = tmp_path_factory.mktemp("refresh")
    old = base / "old" / "AUDIENCE"
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", raw_dir, "--out", str(old), *ARGS])
    con = duckdb.connect()
    # people present in both deliveries, and some that leave
    stay = con.execute(f"""SELECT p.source_person_id, p.first_name, p.last_name, p.zip5, c.value
        FROM read_parquet('{raw_dir}/people.parquet') p
        JOIN read_parquet('{raw_dir}/person_contacts.parquet') c USING (source_person_id)
        WHERE c.kind = 'email' AND p.birth_year < 1990 ORDER BY 1 LIMIT 3""").fetchall()
    leave = [r[0] for r in con.execute(f"""SELECT source_person_id FROM read_parquet('{raw_dir}/people.parquet')
        WHERE source_person_id NOT IN (SELECT unnest(?::VARCHAR[])) ORDER BY source_person_id DESC LIMIT 50""",
        [[s[0] for s in stay]]).fetchall()]
    s = AudienceStore.open(str(old), PASSPHRASE)
    on_old_drive = s.con.execute("SELECT count(*) FROM aud.people WHERE source_person_id IN (SELECT unnest(?::VARCHAR[]))",
                                 [leave]).fetchone()[0]
    s.optout("email", stay[0][4].upper())          # matched, normalised again on refresh
    s.optout("email", NEW_EMAIL)                   # matches nobody today
    s.optout_person_by_name(stay[1][1], stay[1][2], stay[1][3])
    s.saved_put("Ohio homeowners", Audience("person", "geo.state=OH AND household.is_home_owner=true"))
    s.saved_put("Solar", Audience("person", '"intent.Home>Solar Energy" AND geo.state=TX'))
    s.saved_meta("Solar", "Spring campaign", "Client A", {"pinned": ["first_name"]})
    s.preset_put("Meta upload", "person", {"layout": "meta"})
    s.export(Audience("person", "geo.state=OH"), label="ohio")
    old_optouts = list(s.optouts.entries)
    s.close()

    # The new delivery: 50 people gone, one new person with the opted-out email, one trait gone.
    new = base / "raw"
    shutil.copytree(raw_dir, new)
    ids = ", ".join(f"'{x}'" for x in leave)
    for name in ("people.parquet", "person_contacts.parquet", "person_traits.parquet", "employment.parquet"):
        rewrite(new, name, f"SELECT * FROM t WHERE source_person_id NOT IN ({ids})")
    rewrite(new, "people.parquet", f"""SELECT * FROM t UNION ALL
        SELECT * REPLACE ('NEW1' AS source_person_id) FROM t WHERE source_person_id = '{stay[2][0]}'""")
    rewrite(new, "person_contacts.parquet", f"""SELECT * FROM t UNION ALL
        SELECT 'NEW1', 'email', '{NEW_EMAIL}', 1, NULL""")
    rewrite(new, "trait_catalog_person.parquet", "SELECT * FROM t WHERE trait_code <> 'intent.Home>Solar Energy'")
    rewrite(new, "person_traits.parquet", "SELECT * FROM t WHERE trait_code <> 'intent.Home>Solar Energy'")
    old_db = sha(old / "data" / "audience.duckdb")
    out = base / "new" / "AUDIENCE"
    report = refresh.refresh(str(old), str(new), str(out), PASSPHRASE, ARGS,
                             report_path=str(base / "report.json"), log=lambda *_: None)
    return {"old": old, "out": out, "report": report, "old_db": old_db, "stay": stay,
            "old_optouts": old_optouts, "base": base,
            "removed": on_old_drive}


def test_old_drive_untouched(setup):
    assert sha(setup["old"] / "data" / "audience.duckdb") == setup["old_db"]


def test_change_report(setup):
    r = setup["report"]
    # (some of the 50 were never on the drive: minors and suppressed people)
    assert r["people"]["removed"] == setup["removed"] > 40 and r["people"]["added"] == 1
    assert r["people"]["after"] == r["people"]["before"] - setup["removed"] + 1
    assert r["businesses"]["added"] == r["businesses"]["removed"] == 0
    assert r["person_traits"]["removed"] == ["intent.Home>Solar Energy"]
    assert r["person_traits"]["changed"] > 0
    assert r["person_traits"]["places"]["removed"] > 0  # ZIPs where everyone left
    assert not any(c["trait"].startswith("geo.") for c in r["person_traits"]["largest_changes"])
    assert r["saved_audiences"] == {"carried": 2, "with_missing_traits": {"Solar": ["intent.Home>Solar Energy"]}}
    assert r["export_presets"] == {"carried": 1}
    assert json.load(open(setup["base"] / "report.json"))["people"] == r["people"]


def test_optouts_carried_and_applied_again(setup):
    s = AudienceStore.open(str(setup["out"]), PASSPHRASE)
    try:
        by_value = {}
        for e in s.optouts.entries:
            by_value.setdefault(e["value"], []).append(e)
        stay = setup["stay"]
        old_dates = {e["value"]: e["added_at"] for e in setup["old_optouts"]}
        # The email request matched nobody before; the new person has it now.
        new = by_value[NEW_EMAIL]
        assert len(new) == 1 and new[0]["key"] >= 0 and new[0]["added_at"] == old_dates[NEW_EMAIL]
        assert setup["report"]["opt_outs"]["requests_matching_nobody_before"] == 1
        assert setup["report"]["opt_outs"]["requests_matching_nobody_now"] == 0
        # The opted-out people are gone from every count.
        email = stay[0][4].lower()
        keys = [e["key"] for e in by_value[email]]
        assert keys and all(k >= 0 for k in keys)
        everyone = s.resolve(Audience("person"))
        assert not any(k in everyone for k in keys)
        name = next(e for e in s.optouts.entries if e["kind"] == "name")
        assert name["name_parts"] == [stay[1][1], stay[1][2], stay[1][3]] and name["key"] >= 0
        opted = {e["key"] for e in s.optouts.entries if e["entity"] == "person" and e["key"] >= 0}
        assert s.count(Audience("person")) == setup["report"]["people"]["after"] - len(opted)
    finally:
        s.close()


def test_saved_and_log_carried(setup):
    s = AudienceStore.open(str(setup["out"]), PASSPHRASE)
    try:
        assert [x["name"] for x in s.saved_list()] == ["Ohio homeowners", "Solar"]
        assert s.count(Audience("person", "geo.state=OH AND household.is_home_owner=true")) > 0
        log = s.export_log()
        assert len(log) == 1 and log[0]["rows"] > 0
        solar = s.saved_list()[1]
        assert (solar["note"], solar["folder"], solar["layout"]) == ("Spring campaign", "Client A", {"pinned": ["first_name"]})
        assert [p["name"] for p in s.preset_list()] == ["Meta upload"]
        assert [e["action"] for e in s.optout_log()] == ["added", "added", "added"]
    finally:
        s.close()


def test_legacy_name_entries_are_parsed():
    assert refresh.name_parts({"value": "Mary Ann Smith 44113"}) == ["Mary", "Ann Smith", "44113"]
    assert refresh.name_parts({"value": "x", "name_parts": ["A", "B", "00001"]}) == ["A", "B", "00001"]
    assert refresh.name_parts({"value": "Cher 12345"}) is None


def test_refuses_to_overwrite_the_old_drive(setup):
    with pytest.raises(refresh.RefreshError, match="new folder"):
        refresh.refresh(str(setup["old"]), "raw", str(setup["old"]), PASSPHRASE, ARGS)


def test_printed_report(setup, capsys):
    refresh.print_report(setup["report"])
    out = capsys.readouterr().out
    assert "People" in out and "Solar" in out and "match nobody" in out and "places:" in out


def test_refresh_after_a_passphrase_change(setup, raw_dir):
    # A drive whose passphrase was changed in the app refreshes with the new passphrase,
    # and the new drive opens with it too, carrying the same opt-outs.
    changed = setup["base"] / "changed" / "AUDIENCE"
    shutil.copytree(setup["old"], changed, ignore=shutil.ignore_patterns("tmp", "exports"))
    new_pw = "the changed drive passphrase"
    s = AudienceStore.open(str(changed), PASSPHRASE)
    s.change_passphrase(PASSPHRASE, new_pw)
    s.close()
    out = setup["base"] / "changed-new" / "AUDIENCE"
    refresh.refresh(str(changed), raw_dir, str(out), new_pw, ARGS, log=lambda *_: None)
    s = AudienceStore.open(str(out), new_pw)
    try:
        assert len(s.optouts.entries) == len(setup["old_optouts"])
        assert {x["name"] for x in s.saved_list()} == {"Ohio homeowners", "Solar"}
    finally:
        s.close()
