"""Wide deliveries: header sheet -> drafted layout -> reshape -> check -> build -> engine.

The header sheet here is invented (no vendor's column names). Every expected answer is
recomputed in plain Python straight from the wide Parquet files, independently of the
reshape SQL, then the built drive is checked against the raw-format oracle.
"""
import csv
import json
import os

import pyarrow.parquet as pq
import pytest
import yaml

import check_delivery
import generate_wide
import pipeline
import reshape_wide
import suggest_layout
from audience_engine.store import Audience, AudienceStore

from conftest import BUILD_DATE, PASSPHRASE, ROOT
from test_engine import Oracle, source_ids

SHEET = """table,column,category,type,notes
persons,person_id,id,text,
persons,birth_year,demographic,integer,
persons,gender,demographic,text,
persons,household_income_band,household,text,
persons,misc_long_text,misc,text,
persons,culture_ethnic_group,culture,text,Blank for residents of 18 states with consent-based privacy laws
persons,hobby_is_angler,hobby,true/false,
persons,hobby_is_golfer,hobby,true/false,
persons,faith_church_member,faith,true/false,
persons,media_bible_reader,media,true/false,Blank for Colorado residents (state privacy law)
persons,household_size,household,integer,
persons,misc_score,misc,integer,
persons,hobby_last_seen,hobby,date,
persons,misc_growth,misc,decimal,
persons,misc_group_code,misc,integer,
persons,misc_has_boat,misc,text,
persons,interest_topics,interest,list (JSON array),
persons,mood_unknown,mood,blob,Some privacy-related note
persons_names,person_id,id,text,
persons_names,first_name,names,text,
persons_names,last_name,names,text,
persons_names,quality_score,names,decimal,
persons_emails,person_id,id,text,
persons_emails,email,emails,text,
persons_emails,quality_score,emails,decimal,
persons_emails,opted_in,emails,true/false,
persons_emails,is_work,emails,true/false,
persons_emails,last_date,emails,date,
persons_emails,opted_in_url,emails,text,
persons_phones,person_id,id,text,
persons_phones,phone,phones,text,
persons_phones,phone_type,phones,text,
persons_phones,on_do_not_call,phones,true/false,
persons_phones,mobile_carrier,phones,text,
persons_phones,quality_score,phones,decimal,
persons_mobile_devices,person_id,id,text,
persons_mobile_devices,device_id,maids,text,
persons_mobile_devices,device_id_type,maids,text,
persons_mobile_devices,quality_score,maids,decimal,
persons_addresses,person_id,id,text,
persons_addresses,address,addresses,text,
persons_addresses,city,addresses,text,
persons_addresses,state,addresses,text,
persons_addresses,zip5,addresses,integer,
persons_addresses,county_name,addresses,text,
persons_addresses,dma,addresses,integer,
persons_addresses,cbsa,addresses,integer,
persons_addresses,is_current,addresses,true/false,
persons_addresses,urbanicity_code,addresses,text,
persons_addresses,latitude,addresses,decimal,
persons_addresses,quality_score,addresses,decimal,
companies,business_id,id,text,
companies,industry,industry,text,
companies,employee_range,about,text,
companies,tech_uses_crm,tech,true/false,
companies,industry_naics_code,industry,integer,
companies,tech_vendors,tech,list (JSON array),
companies_names,business_id,id,text,
companies_names,company_name,names,text,
companies_names,quality_score,names,decimal,
companies_phones,business_id,id,text,
companies_phones,phone,phones,text,
companies_phones,quality_score,phones,decimal,
companies_addresses,business_id,id,text,
companies_addresses,street,addresses,text,
companies_addresses,city,addresses,text,
companies_addresses,state,addresses,text,
companies_addresses,postcode,addresses,text,
companies_addresses,is_primary,addresses,true/false,
companies_addresses,is_headquarters,addresses,true/false,
companies_addresses,quality_score,addresses,decimal,
companies_websites,business_id,id,text,
companies_websites,website,websites,text,
companies_websites,quality_score,websites,decimal,
companies_socials,business_id,id,text,
companies_socials,url,socials,text,
companies_social_profiles,business_id,id,text,
companies_social_profiles,linkedin_url,socials,text,
"""
TRUE = {"true", "t", "1", "yes", "y"}


@pytest.fixture(scope="module")
def sheet(tmp_path_factory):
    p = tmp_path_factory.mktemp("sheet") / "headers.csv"
    p.write_text(SHEET)
    return str(p)


@pytest.fixture(scope="module")
def drafted(sheet):
    rows = list(csv.DictReader(open(sheet)))
    return suggest_layout.draft(rows, suggest_layout.load_hints(os.path.join(ROOT, "compliance.yaml")))


@pytest.fixture(scope="module")
def wide(sheet, tmp_path_factory):
    out = tmp_path_factory.mktemp("wide")
    generate_wide.main(["--headers", sheet, "--people", "2500", "--businesses", "300",
                        "--out", str(out), "--seed", "7"])
    return str(out)


@pytest.fixture(scope="module")
def layout(drafted, tmp_path_factory):
    lay, _ = drafted
    lay = json.loads(json.dumps(lay))
    lay["max_text_values"] = 60   # so the 90-value text column has rare values to leave out
    p = tmp_path_factory.mktemp("layout") / "layout.yaml"
    p.write_text(yaml.safe_dump(lay, sort_keys=False))
    return str(p)


@pytest.fixture(scope="module")
def reshaped(wide, layout, tmp_path_factory):
    out = tmp_path_factory.mktemp("rawfmt") / "raw"
    reshape_wide.main(["--raw", wide, "--layout", layout, "--out", str(out),
                       "--report", str(out) + ".report.json"])
    return str(out)


def rows(folder, table):
    return pq.read_table(os.path.join(folder, table + ".parquet")).to_pylist()


def ranked(items):
    """items: (value, quality, key) -> values, best quality first (ties by value)."""
    return [v for v, q, _ in sorted(items, key=lambda x: (x[1] is None, -(x[1] or 0), x[0]))]


# ---------------------------------------------------------------------------- layout

def test_draft_finds_tables_roles_and_sensitive_columns(drafted):
    lay, review = drafted
    p, b = lay["person"], lay["business"]
    assert (p["table"], p["id"], p["birth_year"], p["gender"]) == ("persons", "person_id", "birth_year", "gender")
    assert p["names"] == {"table": "persons_names", "first": "first_name", "last": "last_name",
                          "quality": "quality_score"}
    assert p["phones"]["do_not_call"] == "on_do_not_call" and p["phones"]["leave_out_do_not_call"] is True
    assert p["addresses"]["zip5"] == "zip5" and p["addresses"]["current"] == "is_current"
    assert b["addresses"]["zip5"] == "postcode" and b["addresses"]["headquarters"] == "is_headquarters"
    assert b["websites"]["value"] == "website" and b["industry"] == "industry"
    t = p["traits"]
    assert t["hobby_is_angler"] == {"domain": "hobby", "name": "is_angler", "kind": "flag", "label": "Angler"}
    assert t["interest_topics"]["kind"] == "list"
    assert t["culture_ethnic_group"]["sensitive"] == "ethnicity"
    assert t["faith_church_member"]["sensitive"] == "religion"
    assert t["media_bible_reader"]["sensitive"] == "colorado_only"
    assert t["hobby_last_seen"]["kind"] == "date" and t["misc_group_code"]["kind"] == "code"
    assert p["skip"] == ["mood_unknown"]
    assert p["emails"]["traits"]["last_date"] == {"domain": "contact", "name": "email_last_seen", "kind": "date", "label": "Email last seen"}
    assert p["emails"]["not_searchable"] == ["opted_in_url"] and p["addresses"]["not_searchable"] == ["latitude"]
    assert p["addresses"]["traits"]["urbanicity_code"]["value_names"]["R"] == "Rural"
    assert any("mood_unknown" in r and "not understood" in r for r in review)
    assert lay["unused_tables"] == ["companies_socials"]
    assert suggest_layout.humanize("interested_fishing") == "Interested in fishing"


def test_review_left_in_layout_is_refused(layout, tmp_path):
    lay = yaml.safe_load(open(layout))
    lay["person"]["traits"]["hobby_is_golfer"]["sensitive"] = "REVIEW"
    p = tmp_path / "l.yaml"
    p.write_text(yaml.safe_dump(lay))
    with pytest.raises(reshape_wide.LayoutError, match="REVIEW"):
        reshape_wide.load_layout(str(p))


def test_geo_domain_and_missing_column_refused(wide, layout, tmp_path):
    lay = yaml.safe_load(open(layout))
    lay["person"]["traits"]["hobby_is_golfer"]["domain"] = "geo"
    with pytest.raises(reshape_wide.LayoutError, match="reserved"):
        reshape_wide.Reshaper(wide, lay, str(tmp_path / "a")).run()
    lay = yaml.safe_load(open(layout))
    lay["person"]["names"]["first"] = "given_name"
    with pytest.raises(reshape_wide.LayoutError, match="given_name"):
        reshape_wide.Reshaper(wide, lay, str(tmp_path / "b")).run()


# ---------------------------------------------------------------------------- reshape

def test_people_get_best_name_and_address(wide, reshaped):
    names, addrs = {}, {}
    for r in rows(wide, "persons_names"):
        names.setdefault(str(r["person_id"]), []).append(r)
    for r in rows(wide, "persons_addresses"):
        addrs.setdefault(str(r["person_id"]), []).append(r)
    people = {r["source_person_id"]: r for r in rows(reshaped, "people")}
    src = rows(wide, "persons")
    assert len(people) == len(src)
    for s in src:
        pid = str(s["person_id"])
        got = people[pid]
        n = sorted(names.get(pid, []), key=lambda r: -r["quality_score"])
        assert (got["first_name"], got["last_name"]) == ((n[0]["first_name"], n[0]["last_name"]) if n else (None, None))
        a = sorted(addrs.get(pid, []), key=lambda r: (not r["is_current"], -r["quality_score"]))
        if a:
            a = a[0]
            assert got["street"] == a["address"] and got["city"] == a["city"]
            assert got["state"] == a["state"].upper()
            assert got["zip5"] == str(a["zip5"]) and got["dma"] == str(a["dma"])
            assert got["cbsa"] == str(a["cbsa"]).zfill(5) and got["county"] == a["county_name"]
        else:
            assert got["state"] is None and got["zip5"] is None
        assert got["birth_year"] == s["birth_year"] and got["gender"] == s["gender"]


def test_contacts_deduped_ranked_and_do_not_call_left_out(wide, reshaped):
    """Emails (opted-in first), phones (do-not-call left out) and mobile ad IDs (lower case),
    one per distinct value, ranked best first."""
    exp = {}
    for kind, table, val, typ in (("email", "persons_emails", "email", None),
                                  ("phone", "persons_phones", "phone", "phone_type"),
                                  ("maid", "persons_mobile_devices", "device_id", "device_id_type")):
        best = {}
        for r in rows(wide, table):
            if kind == "phone" and r["on_do_not_call"]:
                continue
            v = r[val].strip().lower() if kind == "maid" else r[val]
            key = "".join(ch for ch in v if ch.isdigit())[-10:] if kind == "phone" else v.lower()
            opt = bool(r.get("opted_in")) if kind == "email" else False
            item = (v, r["quality_score"], r[typ] if typ else None, opt)
            sort = (not opt, -r["quality_score"], v)
            k = (str(r["person_id"]), key)
            if k not in best or sort < best[k][0]:
                best[k] = (sort, item)
        per = {}
        for (pid, _), (sort, item) in best.items():
            per.setdefault(pid, []).append((sort, item))
        for pid, items in per.items():
            for rank, (_, item) in enumerate(sorted(items), 1):
                exp[(pid, kind, rank)] = (item[0], item[2])
    got = {(r["source_person_id"], r["kind"], r["rank"]): (r["value"], r["phone_type"])
           for r in rows(reshaped, "person_contacts")}
    assert got == exp
    assert sum(1 for r in rows(wide, "persons_phones") if r["on_do_not_call"]) > 0
    assert any(k[1] == "maid" for k in got)


def test_contact_traits(wide, reshaped):
    traits = {}
    for r in rows(reshaped, "person_traits"):
        traits.setdefault(r["trait_code"], set()).add(r["source_person_id"])
    assert traits["contact.has_mobile_ad_id=true"] == {str(r["person_id"]) for r in rows(wide, "persons_mobile_devices")}
    assert traits["contact.has_opted_in_email=true"] == {
        str(r["person_id"]) for r in rows(wide, "persons_emails") if r["opted_in"]}
    cat = {r["trait_code"]: r for r in rows(reshaped, "trait_catalog_person")}
    assert cat["contact.has_mobile_ad_id=true"]["label"] == "Has a mobile ad ID"
    assert cat["contact.has_opted_in_email=true"]["sensitive_category"] is None


def test_traits_match_the_wide_columns(wide, reshaped, layout):
    lay = yaml.safe_load(open(layout))
    src = rows(wide, "persons")
    got = {}
    for r in rows(reshaped, "person_traits"):
        got.setdefault(r["trait_code"], set()).add(r["source_person_id"])
    cat = {r["trait_code"]: r for r in rows(reshaped, "trait_catalog_person")}
    report = json.load(open(reshaped + ".report.json"))
    seen_ranges = seen_top = False
    for col, spec in lay["person"]["traits"].items():
        pre = f"{spec['domain']}.{spec['name']}="
        mine = {c: ids for c, ids in got.items() if c.startswith(pre)}
        if spec["kind"] == "flag":
            exp = {str(s["person_id"]) for s in src if s[col] is True}
            assert mine == ({pre + "true": exp} if exp else {}), col
            assert cat[pre + "true"]["label"] == spec["label"]
            continue
        cells = {}
        for s in src:
            v = s[col]
            if v is None:
                continue
            vals = json.loads(v) if spec["kind"] == "list" else [str(v)]
            for x in vals:
                if x.strip():
                    cells.setdefault(x.strip(), set()).add(str(s["person_id"]))
        info = report["traits"][f"persons.{col}"]
        if spec["kind"] == "date":
            by_year = {}
            for v, ids in cells.items():
                by_year.setdefault(v[:4], set()).update(ids)
            assert mine == {pre + y: ids for y, ids in by_year.items()} and len(by_year) > 3
        elif spec["kind"] == "code":
            assert mine == {pre + v: ids for v, ids in cells.items()} and not info.get("ranges"), col
        elif len(cells) <= 60:
            assert mine == {pre + v: ids for v, ids in cells.items()}, col
        elif info.get("ranges"):
            seen_ranges = True
            assert 2 <= len(mine) <= 10
            # Every person with a value is in exactly one range, and the range holds the value.
            for v, ids in cells.items():
                hit = [c for c in mine if _in_range(c[len(pre):], float(v))]
                assert len(hit) == 1, (col, v)
                assert ids <= mine[hit[0]]
            assert set().union(*mine.values()) == set().union(*cells.values())
        else:
            seen_top = True
            top = sorted(cells, key=lambda v: (-len(cells[v]), v))[:60]
            assert mine == {pre + v: cells[v] for v in top}, col
            assert info["left_out_values"] == len(cells) - 60
        for c in mine:
            assert cat[c]["sensitive_category"] == spec.get("sensitive")
    assert seen_ranges and seen_top


def test_side_table_columns_are_searchable(wide, reshaped):
    """Work email, last seen, carrier, area type, LinkedIn: recomputed from the wide files."""
    got = {}
    for f in ("person", "business"):
        for r in rows(reshaped, f + "_traits"):
            got.setdefault(r["trait_code"], []).append(r[f"source_{f}_id"])
    for ids in got.values():
        assert len(ids) == len(set(ids))   # one row per record, however many phones it has

    def want(table, key, col, value, keep=lambda r: True):
        out = {}
        for r in rows(wide, table):
            if r[col] not in (None, "") and keep(r):
                out.setdefault(value(r[col]), set()).add(str(r[key]))
        return out

    def have(prefix):
        return {k[len(prefix):]: set(v) for k, v in got.items() if k.startswith(prefix)}
    assert have("contact.has_work_email=") == {"true": want("persons_emails", "person_id", "is_work", str)["True"]}
    assert have("contact.email_last_seen=") == want("persons_emails", "person_id", "last_date", lambda v: v[:4])
    assert have("contact.phone_carrier=") == want("persons_phones", "person_id", "mobile_carrier", str, lambda r: not r["on_do_not_call"])
    assert have("contact.phone_type=") == want("persons_phones", "person_id", "phone_type", str, lambda r: not r["on_do_not_call"])
    assert have("digital.has_linkedin_page=") == {"true": set().union(*want("companies_social_profiles", "business_id", "linkedin_url", str).values())}
    # The area type is the kept address's own, never another address of the same person.
    people = {r["source_person_id"]: r for r in rows(reshaped, "people")}
    by_street = {}
    for r in rows(wide, "persons_addresses"):
        by_street.setdefault((str(r["person_id"]), r["address"]), set()).add(r["urbanicity_code"])
    area = {i: v for v, ids in have("location.area_type=").items() for i in ids}
    assert area
    for i, p in people.items():
        if p["street"]:
            assert area.get(i) in by_street[(i, p["street"])]


def test_values_read_well(tmp_path):
    """Yes/No columns, dates in either order, money, codes and NAICS sectors."""
    import duckdb
    raw = tmp_path / "w"
    raw.mkdir()
    con = duckdb.connect()
    con.execute(f"""COPY (SELECT 'B' || i AS business_id, CASE WHEN i % 2 = 0 THEN 'true' ELSE 'false' END AS web,
        (i % 12 + 1) || '/' || (i % 28 + 1) || '/' || (2015 + i % 9) AS raised_on, '$' || printf('%,d', i * 1000) AS spend,
        CASE WHEN i % 3 = 0 THEN 236115 + i ELSE 541511 + i END AS naics, 'U' AS area FROM range(200) t(i)) TO '{raw}/biz.parquet'""")
    (raw / "manifest.json").write_text('{"synthetic": true, "snapshot_id": "x", "snapshot_date": "2026-12-01"}')
    t = lambda name, kind, label, **k: dict(domain="about", name=name, kind=kind, label=label, **k)
    lay = {"business": {"table": "biz", "id": "business_id", "traits": {
        "web": t("web", "value", "Web app"), "raised_on": t("raised", "value", "Raised"), "spend": t("spend", "value", "Ad spend"),
        "naics": t("naics_code", "code", "NAICS code"), "area": t("area", "value", "Area", value_names={"U": "Urban"})}}, "max_text_values": 500}
    out = tmp_path / "raw"
    reshape_wide.Reshaper(str(raw), lay, str(out)).run()
    label = {r["trait_code"]: r["label"] for r in rows(str(out), "trait_catalog_business")}
    assert label["about.web=true"] == "Web app: Yes" and label["about.area=U"] == "Area: Urban"
    assert [k for k in label if "raised" in k] == [f"about.raised={y}" for y in range(2015, 2024)]
    assert 2 <= len([k for k in label if k.startswith("about.spend=")]) <= 10     # "$1,000" is a number
    assert len([k for k in label if k.startswith("about.naics_code=")]) == 200     # never ranges
    n = {}
    for r in rows(str(out), "business_traits"):
        n[r["trait_code"]] = n.get(r["trait_code"], 0) + 1
    assert n["about.naics_sector=Construction"] == 67 and n["about.naics_sector=Professional and technical services"] == 133
    assert label["about.naics_sector=Construction"] == "Industry sector: Construction"


def _in_range(value, x):
    if "-" in value[1:]:
        lo, hi = value.split("-", 1) if not value.startswith("-") else ("-" + value[1:].split("-", 1)[0], value[1:].split("-", 1)[1])
        return float(lo) - 1e-5 * abs(x) <= x <= float(hi) + 1e-5 * abs(x)   # bounds are rounded
    return float(value) == x


def test_businesses_and_manifest(wide, reshaped):
    biz = {r["source_business_id"]: r for r in rows(reshaped, "businesses")}
    src = rows(wide, "companies")
    assert len(biz) == len(src)
    webs = {}
    for r in rows(wide, "companies_websites"):
        webs.setdefault(r["business_id"], []).append(r)
    for s in src:
        b = biz[s["business_id"]]
        assert b["industry"] == s["industry"] and b["employee_range"] == s["employee_range"]
        w = sorted(webs.get(s["business_id"], []), key=lambda r: -r["quality_score"])
        assert b["website"] == (w[0]["website"] if w else None)
    assert rows(reshaped, "employment") == [] and rows(reshaped, "suppression") == []
    m = json.load(open(os.path.join(reshaped, "manifest.json")))
    assert m["synthetic"] is True and m["reshaped_from_wide"] is True
    for name, n in m["row_counts"].items():
        assert pq.read_metadata(os.path.join(reshaped, name)).num_rows == n


def test_output_folder_must_be_empty(wide, layout, reshaped):
    with pytest.raises(SystemExit):
        reshape_wide.main(["--raw", wide, "--layout", layout, "--out", reshaped])


# ---------------------------------------------------------------------------- build

def test_reshaped_delivery_passes_check_and_builds(reshaped, tmp_path, rules):
    rep = check_delivery.check(reshaped, os.path.join(ROOT, "compliance.yaml"),
                               __import__("datetime").date.fromisoformat(BUILD_DATE))
    assert not rep.blocking, rep.items
    out = os.path.join(str(tmp_path), "AUDIENCE")
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", reshaped, "--out", out, "--build-date", BUILD_DATE,
                   "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"])
    store = AudienceStore.open(out, PASSPHRASE)
    try:
        oracle = Oracle(reshaped, rules)
        assert store.count(Audience("person")) == len(oracle.people)
        assert store.count(Audience("business")) == len(oracle.biz)
        for code in oracle.plain_codes[:40]:
            got = source_ids(store, "person", store.resolve(Audience("person", f'"{code}"')))
            assert got == oracle.ptraits[code], code
        withheld = {}
        for cat, st in rules["withheld"]:
            withheld.setdefault(cat, set()).add(st)
        checked = 0
        for code, cat in oracle.sensitive.items():
            if code not in store.index["person"].by_code:
                continue
            got = source_ids(store, "person", store.resolve(Audience("person", f'"{code}"')))
            states = withheld.get(cat, set())
            exp = {p for p in oracle.ptraits.get(code, set())
                   if oracle.state[p] not in states and oracle.state[p] is not None}
            assert got == exp, code
            checked += 1
        assert checked >= 3
        assert store.meta["employment_links"] == 0
        assert store.meta["contact_kinds"] == ["email", "maid", "phone"]
        r = store.export(Audience("person", '"contact.has_mobile_ad_id=true"'), label="m",
                         path=str(tmp_path / "m.csv"), layout="maids_google", max_identifiers=1)
        lines = (tmp_path / "m.csv").read_text().splitlines()
        assert lines[0] == "Mobile Device ID" and r["rows"] == len(lines) - 1
        assert all(x == x.lower() and len(x) == 36 for x in lines[1:])
        with pytest.raises(ValueError, match="only for people"):
            store.export(Audience("business"), label="b", path=str(tmp_path / "b.csv"), layout="maids_meta")
        assert pipeline.NO_EMPLOYMENT_LIMIT in store.meta["known_limits"]
        hits = store.search_traits("person", "angler", limit=5)
        assert any(m.trait.code == "hobby.is_angler=true" for m in hits)
    finally:
        store.close()
