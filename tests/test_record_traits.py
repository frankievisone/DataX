"""Age, gender, industry and company size: traits the build makes from the records, checked
against a plain Python count over the raw files."""
import json
import os
import shutil
from collections import Counter

import duckdb
import pytest

import pipeline
from audience_engine.store import Audience, AudienceStore

from conftest import PASSPHRASE

ARGS = ["--build-date", "2026-12-13", "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"]


def age_group(age):
    if age < 18:
        return None
    if age <= 20:
        return "18-20"
    if age <= 24:
        return "21-24"
    if age >= 85:
        return "85+"
    lo = age // 5 * 5
    return f"{lo}-{lo + 4}"


def on_drive(s, table):
    return dict(s.con.execute(f"SELECT trait_code, size FROM aud.{table}").fetchall())


def test_every_person_is_in_their_age_group_and_gender(store, raw_dir):
    kept = {r[0] for r in store.con.execute("SELECT source_person_id FROM aud.people").fetchall()}
    rows = duckdb.sql(f"SELECT source_person_id, birth_year, gender FROM read_parquet('{raw_dir}/people.parquet')").fetchall()
    ages = Counter(age_group(2026 - by) for i, by, _ in rows if i in kept and by is not None)
    sexes = Counter({"male": "Male", "female": "Female"}.get((g or "").lower()) for i, _, g in rows if i in kept)
    got = on_drive(store, "traits")
    assert {k.split("=")[1]: n for k, n in got.items() if k.startswith("demographic.age=")} == {k: n for k, n in ages.items() if k}
    assert {k.split("=")[1]: n for k, n in got.items() if k.startswith("demographic.gender=")} == {k: n for k, n in sexes.items() if k}
    # Unknown birth years are in no group: "not 18 to 20" keeps them.
    every = " OR ".join(f"demographic.age={g}" for g in ages if g)
    assert store.count(Audience("person", f"NOT ({every})")) == sum(1 for i, by, _ in rows if i in kept and by is None) > 0


def test_ages_combine_with_other_rules_and_show_in_rows(store):
    aud = Audience("person", "(demographic.age=35-39 OR demographic.age=40-44) AND demographic.gender=Female AND geo.state=OH")
    n = store.count(aud)
    want = store.con.execute("SELECT count(*) FROM aud.people WHERE 2026 - birth_year BETWEEN 35 AND 44 AND lower(gender) = 'female' AND state = 'OH'").fetchall()[0][0]
    assert n == want > 0
    assert all(1982 <= r["birth_year"] <= 1991 for r in store.preview(aud, limit=50))


def test_company_size_and_the_deliverys_own_industry(store, raw_dir):
    got = on_drive(store, "business_traits")
    kept = {r[0] for r in store.con.execute("SELECT source_business_id FROM aud.businesses").fetchall()}
    rows = duckdb.sql(f"SELECT source_business_id, employee_range FROM read_parquet('{raw_dir}/businesses.parquet')").fetchall()
    assert {k.split("=")[1]: n for k, n in got.items() if k.startswith("about.employees=")} == Counter(e for i, e in rows if i in kept)
    # The synthetic catalog brings industry itself, so the build adds no second copy.
    assert sum(k.startswith("industry.") for k in got) == len({k for k in got if k.startswith("industry.") and "industry=" not in k})


def test_who_can_be_reached_is_a_rule(store):
    for kind, name in (("email", "has_email"), ("phone", "has_phone")):
        want = store.con.execute(f"SELECT count(DISTINCT person_key) FROM aud.contacts WHERE kind = '{kind}'").fetchall()[0][0]
        assert store.count(Audience("person", f"contact.{name}=true")) == want > 0
        assert on_drive(store, "business_traits")[f"contact.{name}=true"] > 0


def test_ages_are_found_in_plain_words(store):
    top = lambda q, e="person": [h.trait.code for h in store.index[e].search(q, 5, False)]
    assert top("women")[0] == "demographic.gender=Female"
    assert top("men")[0] == "demographic.gender=Male"
    assert all(c.startswith("demographic.age=") for c in top("age"))
    assert all(c.startswith("about.employees=") for c in top("employees", "business"))


@pytest.fixture(scope="module")
def odd(raw_dir, tmp_path_factory):
    """A delivery with untidy genders, exact employee numbers, its own age trait and no industry traits."""
    base = tmp_path_factory.mktemp("odd")
    raw = base / "raw"
    shutil.copytree(raw_dir, raw)
    con = duckdb.connect()

    def rewrite(name, sql):
        con.execute(f"COPY ({sql.format(t=f'read_parquet({chr(39)}{raw_dir}/{name}{chr(39)})')}) TO '{raw / name}' (FORMAT parquet)")
    rewrite("people.parquet", """SELECT * REPLACE (CASE WHEN lower(gender) = 'male' THEN ' male ' WHEN hash(source_person_id) % 3 = 0
        THEN 'nonbinary' ELSE 'Female' END AS gender) FROM {t}""")
    rewrite("businesses.parquet", """SELECT * REPLACE ((hash(source_business_id) % 12000)::VARCHAR AS employee_range,
        CASE WHEN hash(source_business_id) % 5 = 0 THEN '' ELSE 'Trade "A" & Co' END AS industry) FROM {t}""")
    rewrite("trait_catalog_person.parquet", """SELECT * FROM {t} UNION ALL SELECT 'demographic.age=Senior', 'demographic',
        'age', 'Senior', 'Age: Senior', 'Senior', NULL""")
    rewrite("trait_catalog_business.parquet", "SELECT * FROM {t} WHERE domain <> 'industry'")
    rewrite("business_traits.parquet", "SELECT * FROM {t} WHERE trait_code NOT LIKE 'industry.%'")
    m = json.loads((raw / "manifest.json").read_text())
    for name in ("trait_catalog_person.parquet", "trait_catalog_business.parquet", "business_traits.parquet"):
        m["row_counts"][name] = con.execute(f"SELECT count(*) FROM read_parquet('{raw / name}')").fetchone()[0]
    (raw / "manifest.json").write_text(json.dumps(m))
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", str(raw), "--out", str(base / "AUDIENCE"), *ARGS])
    s = AudienceStore.open(str(base / "AUDIENCE"), PASSPHRASE)
    yield s
    s.close()


def test_untidy_values(odd):
    people, firms = on_drive(odd, "traits"), on_drive(odd, "business_traits")
    q = lambda sql: odd.con.execute(sql).fetchall()[0][0]
    # The delivery's own age trait wins: no second set of ages.
    assert [k for k in people if k.startswith("demographic.age")] == ["demographic.age=Senior"]
    assert {k for k in people if k.startswith("demographic.gender")} == {"demographic.gender=Male", "demographic.gender=Female"}
    assert people["demographic.gender=Male"] == q("SELECT count(*) FROM aud.people WHERE gender = ' male '")
    # Exact numbers become groups.
    assert firms["about.employees=50-199"] == q("SELECT count(*) FROM aud.businesses WHERE employee_range::INT BETWEEN 50 AND 199")
    assert firms["about.employees=10000+"] == q("SELECT count(*) FROM aud.businesses WHERE employee_range::INT >= 10000")
    # Quotes can't break an expression, and an empty value makes no trait.
    code = "industry.industry=Trade A & Co"
    assert [k for k in firms if k.startswith("industry.")] == [code]
    assert odd.count(Audience("business", f'"{code}"')) == firms[code] == q("SELECT count(*) FROM aud.businesses WHERE industry <> ''")
    assert json.loads(q("SELECT value FROM aud.meta WHERE key = 'record_traits'")) == ["about.employees", "contact.has_email", "contact.has_phone", "demographic.gender", "industry.industry"]
