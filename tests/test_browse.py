"""Browsing the trait catalog by category, checked against the raw catalog files."""
import os

import duckdb
import pytest

from audience_engine.store import AudienceStore

from conftest import PASSPHRASE


@pytest.fixture(scope="module")
def s(drive):
    st = AudienceStore.open(drive, PASSPHRASE)
    yield st
    st.close()


def raw_catalog(raw_dir, entity):
    con = duckdb.connect()
    rows = con.execute(f"SELECT trait_code, domain, name, label FROM read_parquet('{os.path.join(raw_dir, f'trait_catalog_{entity}.parquet')}')").fetchall()
    # and what the build makes from the records (tests/test_record_traits.py checks who is in them)
    if entity == "person":
        rows += [(f"demographic.age={v}", "demographic", "age", f"Age: {t}") for v, t in AGES]
        rows += [(f"demographic.gender={v}", "demographic", "gender", f"Gender: {v}") for v in ("Male", "Female")]
    else:
        rows += [(f"about.employees={v}", "about", "employees", f"Employees: {v}") for v in ("1-9", "10-49", "50-199", "200-999", "1000+")]
    rows += [("contact.has_email=true", "contact", "has_email", "Has an email address"), ("contact.has_phone=true", "contact", "has_phone", "Has a phone number")]
    return [dict(zip(("code", "domain", "name", "label"), r)) for r in rows]


AGES = [("18-20", "18 to 20"), ("21-24", "21 to 24")] + [(f"{a}-{a + 4}", f"{a} to {a + 4}") for a in range(25, 85, 5)] + [("85+", "85 and over")]


@pytest.mark.parametrize("entity", ["person", "business"])
def test_categories_cover_the_catalog(s, raw_dir, entity):
    raw = raw_catalog(raw_dir, entity)
    cats = s.trait_categories(entity)
    assert [c["domain"] for c in cats] == sorted({r["domain"] for r in raw})
    for c in cats:
        mine = [r for r in raw if r["domain"] == c["domain"]]
        assert c["traits"] == len(mine)
        assert [n["name"] for n in c["names"]] == sorted({r["name"] for r in mine})
        assert sum(n["traits"] for n in c["names"]) == c["traits"]
    assert all(c["domain"] != "geo" for c in cats)


def test_browse_pages_filters_and_sorts(s, raw_dir):
    cats = s.trait_categories("person")
    big = max(cats, key=lambda c: c["traits"])
    d = big["domain"]
    everything = s.browse_traits("person", d, limit=500)
    assert everything["total"] == big["traits"] == len(everything["items"])
    sizes = [(-t["size"], t["code"]) for t in everything["items"]]
    assert sizes == sorted(sizes)
    # pages join up to the whole list
    pages = [s.browse_traits("person", d, offset=o, limit=3)["items"] for o in range(0, big["traits"], 3)]
    assert [t["code"] for p in pages for t in p] == [t["code"] for t in everything["items"]]
    # A-Z
    az = s.browse_traits("person", d, sort="label", limit=500)["items"]
    assert [(t["label"].lower(), t["code"]) for t in az] == sorted((t["label"].lower(), t["code"]) for t in az)
    # one group
    name = big["names"][0]
    grp = s.browse_traits("person", d, name=name["name"], limit=500)
    assert grp["total"] == name["traits"] and all(t["name"] == name["name"] for t in grp["items"])
    # filter: every word, in label or code, any case
    raw = [r for r in raw_catalog(raw_dir, "person") if r["domain"] == d]
    word = everything["items"][0]["label"].split()[0]
    want = sorted(r["code"] for r in raw if word.lower() in (r["label"] + " " + r["code"]).lower())
    got = s.browse_traits("person", d, filter=f"  {word.upper()} ", limit=500)
    assert sorted(t["code"] for t in got["items"]) == want and got["total"] == len(want)
    assert s.browse_traits("person", d, filter=f"{word} zzzznotthere")["total"] == 0


def test_browse_refuses_bad_requests(s):
    for kw in ({"domain": "geo"}, {"domain": "nope"}, {"domain": "household", "sort": "random"},
               {"domain": "household", "limit": 0}, {"domain": "household", "limit": 501},
               {"domain": "household", "offset": -1}):
        with pytest.raises(ValueError):
            s.browse_traits("person", **kw)
