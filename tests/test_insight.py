"""Audience insight: breakdowns and trait profiles, checked by brute force from the drive's
own rows and bitmaps, on a full drive and on one with a profile sample."""
import os
from fractions import Fraction

import pytest
from pyroaring import BitMap

import pipeline
from audience_engine.store import Audience, AudienceStore, index_of, pct

from conftest import BUILD_DATE, PASSPHRASE

HOMEOWNERS = Audience("person", "household.is_home_owner=true")


@pytest.fixture(scope="module")
def s(drive):
    st = AudienceStore.open(drive, PASSPHRASE)
    yield st
    st.close()


@pytest.fixture(scope="module")
def sampled(raw_dir, tmp_path_factory):
    out = os.path.join(str(tmp_path_factory.mktemp("sampled")), "AUDIENCE")
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", raw_dir, "--out", out, "--build-date", BUILD_DATE, "--allow-unconfirmed-rules",
                   "--insecure-test-crypto", "--test-kdf", "--profile-sample", "1500"])
    st = AudienceStore.open(out, PASSPHRASE)
    yield st
    st.close()


def age_band(birth_year):
    if birth_year is None:
        return "Unknown"
    age = int(BUILD_DATE[:4]) - birth_year
    for lo, hi in pipeline.AGE_BANDS:
        if age >= lo and (hi is None or age <= hi):
            return f"{lo}-{hi}" if hi else f"{lo}+"
    return "Unknown"


def gender(g):
    g = (g or "").strip()[:1].upper()
    return {"M": "Male", "F": "Female", "": "Unknown"}.get(g, "Other")


def test_person_breakdowns(s):
    r = s.insight(HOMEOWNERS)
    keys = set(s.resolve(HOMEOWNERS))
    rows = s.con.execute("SELECT person_key, state, birth_year, gender FROM aud.people").fetchall()
    for dim, f in (("state", lambda r: r[1] or "Unknown"), ("age", lambda r: age_band(r[2])),
                   ("gender", lambda r: gender(r[3]))):
        want_all, want_aud = {}, {}
        for row in rows:
            v = f(row)
            want_all[v] = want_all.get(v, 0) + 1
            if row[0] in keys:
                want_aud[v] = want_aud.get(v, 0) + 1
        got = next(b for b in r["breakdowns"] if b["dimension"] == dim)["values"]
        for v in got:
            assert v["count"] == want_aud.get(v["value"], 0) and v["everyone"] == want_all[v["value"]], (dim, v)
        assert sum(v["count"] for v in got) == len(keys)
    states = next(b for b in r["breakdowns"] if b["dimension"] == "state")["values"]
    assert [v["count"] for v in states] == sorted((v["count"] for v in states), reverse=True)
    ages = [v["value"] for v in next(b for b in r["breakdowns"] if b["dimension"] == "age")["values"]]
    assert ages[:3] == ["18-24", "25-34", "35-44"]


def test_business_breakdowns(s):
    aud = Audience("business", "geo.state=CA")
    r = s.insight(aud)
    assert [b["dimension"] for b in r["breakdowns"]] == ["state", "industry", "employee_range"]
    keys = set(s.resolve(aud))
    ind = {}
    for k, v in s.con.execute("SELECT business_key, industry FROM aud.businesses").fetchall():
        if k in keys:
            ind[v or "Unknown"] = ind.get(v or "Unknown", 0) + 1
    got = {v["value"]: v["count"] for v in r["breakdowns"][1]["values"]}
    assert got == {k: v for k, v in ind.items() if v}


def brute_profile(store, aud, rate):
    """The profile computed the slow, obvious way."""
    e = aud.entity
    n = store.n[e]
    sample = BitMap(range(0, n, rate))
    a = store.resolve(aud) & sample
    excluded = set(store.meta.get("profile_excluded_traits", {}).get(e, []))
    defined = {t for t in (aud.expr or "").replace('"', " ").split() if "." in t}
    min_count = max(10, len(a) // 50)
    rows = []
    for t in store.index[e].traits:
        if t.domain == "geo" or t.code in excluded or t.size == 0:
            continue
        bm = store.bitmap(e, t.code) & sample
        c, b = len(a & bm), len(bm)
        if b and b < len(sample) and c >= min_count:
            rows.append((t.code, c, b))
    over = sorted((x for x in rows if Fraction(x[1], len(a)) > Fraction(x[2], len(sample)) and x[0] not in defined),
                  key=lambda x: (-Fraction(x[1], x[2]), -x[1], x[0]))
    common = sorted(rows, key=lambda x: (-x[1], x[0]))
    return [x[0] for x in over[:20]], [x[0] for x in common[:10]], len(a)


@pytest.mark.parametrize("fixture,rate_expected", [("s", 1), ("sampled", 4)])
def test_profile_matches_brute_force(request, fixture, rate_expected):
    st = request.getfixturevalue(fixture)
    assert st.meta["profile_sample"]["person"] == rate_expected
    for aud in (HOMEOWNERS, Audience("person")):
        p = st.insight(aud)["profile"]
        over, common, na = brute_profile(st, aud, rate_expected)
        assert p["sample_every"] == rate_expected and p["audience"] == na and not p["too_small"]
        assert [t["code"] for t in p["standouts"]] == over
        assert [t["code"] for t in p["common"]] == common
        assert all(not t["in_definition"] for t in p["standouts"])
    common = st.insight(HOMEOWNERS)["profile"]["common"]
    assert any(t["in_definition"] for t in common)  # the defining trait shows, flagged


def test_profile_leaves_out_sensitive_and_small(s):
    excluded = set(s.meta["profile_excluded_traits"]["person"])
    assert excluded  # the synthetic catalog has sensitive traits
    p = s.insight(Audience("person"))["profile"]
    assert not {t["code"] for t in p["standouts"] + p["common"]} & excluded
    tiny = s.insight(Audience("person", "geo.state=WY AND household.is_home_owner=true"))["profile"]
    assert tiny["too_small"] and tiny["standouts"] == [] and tiny["common"] == []


def test_insight_csv(s, tmp_path):
    path = str(tmp_path / "i.csv")
    r = s.insight_csv(HOMEOWNERS, path)
    lines = open(path, encoding="utf-8").read().splitlines()
    assert lines[0] == "section,value,audience,audience_pct,everyone,everyone_pct,index"
    assert len(lines) - 1 == r["rows"]
    ins = s.insight(HOMEOWNERS)
    gender_rows = [l.split(",") for l in lines if l.startswith("Gender,")]
    g = next(b for b in ins["breakdowns"] if b["dimension"] == "gender")["values"]
    assert [x[1] for x in gender_rows] == [v["value"] for v in g]
    assert any(l.startswith("Stands out,") for l in lines) and any(l.startswith("Most common,") for l in lines)
    assert not os.path.exists(path + ".partial")


def test_rounding_helpers():
    assert pct(1, 3) == "33.3" and pct(2, 3) == "66.7" and pct(1, 8) == "12.5" and pct(0, 5) == "0.0" and pct(1, 0) == ""
    assert index_of(10, 100, 50, 1000) == "200" and index_of(1, 3, 1, 3) == "100" and index_of(1, 0, 1, 1) == ""
