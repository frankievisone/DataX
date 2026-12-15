"""Synthetic data generator.

Writes fake people, businesses, contacts, traits, employment links and a suppression list
in the raw delivery format (docs/raw-format.md). Nothing here is real: names come from
short lists, emails use example.* domains and phones use the fictional 555 exchange.

Usage:
    python synth/generate.py --people 1000000 --businesses 100000 --out raw/
"""
from __future__ import annotations

import argparse
import json
import os
import time

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

# Rough US population shares by state (sums to ~1; normalized below).
STATES = {
    "CA": 11.7, "TX": 9.2, "FL": 6.8, "NY": 5.9, "PA": 3.9, "IL": 3.8, "OH": 3.5, "GA": 3.3,
    "NC": 3.2, "MI": 3.0, "NJ": 2.8, "VA": 2.6, "WA": 2.3, "AZ": 2.2, "TN": 2.1, "MA": 2.1,
    "IN": 2.0, "MD": 1.8, "MO": 1.8, "WI": 1.8, "CO": 1.8, "MN": 1.7, "SC": 1.6, "AL": 1.5,
    "LA": 1.4, "KY": 1.4, "OR": 1.3, "OK": 1.2, "CT": 1.1, "UT": 1.0, "IA": 1.0, "NV": 1.0,
    "AR": 0.9, "KS": 0.9, "MS": 0.9, "NM": 0.6, "NE": 0.6, "ID": 0.6, "WV": 0.5, "HI": 0.4,
    "NH": 0.4, "ME": 0.4, "MT": 0.3, "RI": 0.3, "DE": 0.3, "SD": 0.3, "ND": 0.2, "AK": 0.2,
    "DC": 0.2, "VT": 0.2, "WY": 0.2,
}
FIRST = ["James", "Mary", "Robert", "Patricia", "John", "Jennifer", "Michael", "Linda", "David",
         "Elizabeth", "William", "Barbara", "Richard", "Susan", "Joseph", "Jessica", "Thomas",
         "Sarah", "Carlos", "Maria", "Wei", "Aisha", "Raj", "Olga", "Kenji", "Fatima"]
LAST = ["Smith", "Johnson", "Williams", "Brown", "Jones", "Garcia", "Miller", "Davis", "Rodriguez",
        "Martinez", "Hernandez", "Lopez", "Wilson", "Anderson", "Thomas", "Taylor", "Moore",
        "Jackson", "Martin", "Lee", "Nguyen", "Patel", "Kim", "Cohen", "Okafor", "Silva"]
STREETS = ["Main St", "Oak Ave", "Maple Dr", "Cedar Ln", "Park Rd", "Elm St", "Lake View Dr",
           "Hill St", "River Rd", "Pine Ct"]
EMAIL_DOMAINS = ["example.com", "example.net", "example.org"]
INDUSTRIES = ["Software", "Construction", "Healthcare", "Retail", "Manufacturing", "Real Estate",
              "Restaurants", "Legal Services", "Accounting", "Logistics", "Education", "Insurance"]
EMPLOYEE_RANGES = ["1-9", "10-49", "50-199", "200-999", "1000+"]
ZIPS_PER_STATE = 40
COUNTIES_PER_STATE = 8
CBSAS_PER_STATE = 4
DMAS_PER_STATE = 3


def person_catalog(filler=0, seed=0):
    """(code, domain, name, value, label, description, sensitive_category, prevalence or group).

    `filler` adds that many generic interest traits with small random prevalence, so trait
    counts per person and bitmap sizes look more like the real data.
    """
    rows = []

    def add(code, domain, name, value, label, desc, prev, sens=None, group=None):
        rows.append(dict(trait_code=code, domain=domain, name=name, value=value, label=label,
                         description=desc, sensitive_category=sens, _prev=prev, _group=group))

    # Categorical profile traits: exactly one value per person within a group.
    for v, p in [("true", 0.62), ("false", 0.38)]:
        add(f"household.is_home_owner={v}", "household", "is_home_owner", v,
            "Homeowner" if v == "true" else "Renter",
            "Owns their home" if v == "true" else "Rents their home", p, group="home")
    for v, p in [("true", 0.35), ("false", 0.65)]:
        add(f"household.has_children_in_household={v}", "household", "has_children_in_household", v,
            "Children in household" if v == "true" else "No children in household",
            "Household with children under 18" if v == "true" else "No children in the household",
            p, group="kids")
    for v, p in [("High School", 0.30), ("Some College", 0.20), ("Bachelor's Degree", 0.30),
                 ("Graduate Degree", 0.15), ("Unknown", 0.05)]:
        add(f"education.education={v}", "education", "education", v, v, f"Education: {v}", p,
            group="edu")
    for v, p in [("Entry", 0.30), ("Manager", 0.20), ("Director", 0.08), ("VP", 0.04),
                 ("C-Team", 0.03), ("Unknown", 0.35)]:
        add(f"employment.job_level={v}", "employment", "job_level", v, f"Job level: {v}",
            f"Job level {v}", p, group="joblevel")
    for v, p in [("Sales", 0.12), ("Marketing", 0.08), ("Engineering", 0.10), ("Finance", 0.07),
                 ("Operations", 0.10), ("Healthcare", 0.08), ("Education", 0.06), ("Unknown", 0.39)]:
        add(f"employment.job_function={v}", "employment", "job_function", v,
            f"Job function: {v}", f"Works in {v}", p, group="jobfn")

    # Independent yes/no traits.
    add("political.donated_political_cause_recently=true", "political",
        "donated_political_cause_recently", "true", "Recent political donor",
        "Donated to a political cause recently", 0.06)
    interests = [
        ("intent", "Home>Solar Energy", "Researching solar panels", 0.04),
        ("intent", "Auto>Electric Vehicles", "Researching electric vehicles", 0.05),
        ("intent", "Finance>Mortgages", "Shopping for a mortgage", 0.03),
        ("intent", "Travel>Cruises", "Researching cruises", 0.04),
        ("intent", "Home>Remodeling", "Planning a home remodel", 0.06),
        ("intent", "Insurance>Auto Insurance", "Shopping for auto insurance", 0.05),
        ("intent", "Business>CRM Software", "Researching CRM software", 0.02),
        ("affinity", "Outdoors>Hunting", "Hunting enthusiast", 0.05),
        ("affinity", "Outdoors>Fishing", "Fishing enthusiast", 0.08),
        ("affinity", "Sports>Golf", "Golf enthusiast", 0.07),
        ("affinity", "Pets>Dog Owners", "Dog owner", 0.30),
        ("affinity", "Pets>Cat Owners", "Cat owner", 0.22),
        ("affinity", "News>Conservative Talk Radio", "Listens to conservative talk radio", 0.06),
        ("affinity", "News>Public Radio", "Listens to public radio", 0.07),
        ("lifestyle", "Fitness>Gym Members", "Gym member", 0.18),
        ("lifestyle", "Food>Organic Shoppers", "Buys organic food", 0.15),
        ("purchase", "Retail>Luxury Goods", "Buys luxury goods", 0.04),
        ("purchase", "Home>Pool Supplies", "Buys pool supplies", 0.03),
        ("financial", "Investing>Active Investors", "Active investor", 0.10),
        ("iab", "IAB>Technology & Computing", "Interested in technology", 0.20),
    ]
    for dom, path, label, p in interests:
        add(f"{dom}.{path}", dom, "segment", path, label, label, p)
    # Sensitive traits (withheld by state in the build).
    for code, label, cat, p in [
        ("religion.Christian", "Christian", "religion", 0.40),
        ("religion.Catholic", "Catholic", "religion", 0.18),
        ("religion.Jewish", "Jewish", "religion", 0.02),
        ("ethnicity.Hispanic", "Hispanic or Latino", "ethnicity", 0.17),
        ("health.Diabetes Interest", "Interested in diabetes care", "health", 0.05),
        ("affinity.Religious Media", "Consumes religious media", "colorado_only", 0.08),
    ]:
        add(code, code.split(".")[0], "segment", code.split(".", 1)[1], label, label, p, sens=cat)
    frng = np.random.default_rng(seed + 1)
    for i in range(filler):
        p = float(frng.uniform(0.002, 0.06))
        add(f"intent.Filler>Topic {i:04d}", "intent", "segment", f"Filler>Topic {i:04d}",
            f"Synthetic interest topic {i:04d}", f"Synthetic interest topic {i:04d}", p)
    return rows


def business_catalog():
    rows = []

    def add(code, domain, value, label, prev):
        rows.append(dict(trait_code=code, domain=domain, name="segment", value=value, label=label,
                         description=label, sensitive_category=None, _prev=prev, _group=None))

    for t, p in [("Salesforce", 0.08), ("HubSpot", 0.10), ("Shopify", 0.05), ("AWS", 0.15),
                 ("Microsoft 365", 0.35), ("Google Workspace", 0.30), ("QuickBooks", 0.25)]:
        add(f"techstack.{t}", "techstack", t, f"Uses {t}", p)
    for t, p in [("Seed", 0.01), ("Series A", 0.008), ("Series B+", 0.005)]:
        add(f"funding.{t}", "funding", t, f"Raised {t} funding", p)
    for t, p in [("Hiring Sales", 0.06), ("Hiring Engineers", 0.04), ("Hiring Drivers", 0.03)]:
        add(f"hiring.{t}", "hiring", t, t, p)
    for t, p in [("Has E-commerce Site", 0.12), ("Runs Paid Search Ads", 0.09)]:
        add(f"digital.{t}", "digital", t, t, p)
    for t, p in [("Researching Payroll Software", 0.03), ("Researching Fleet Management", 0.02)]:
        add(f"intent.{t}", "intent", t, t, p)
    return rows


def geo_arrays(rng, n, state_codes, state_p):
    st_idx = rng.choice(len(state_codes), size=n, p=state_p)
    z = rng.integers(0, ZIPS_PER_STATE, size=n)
    zip5 = np.char.zfill((10000 + st_idx * 1800 + z * 37).astype(str), 5)
    county_i = z % COUNTIES_PER_STATE
    states = np.asarray(state_codes)[st_idx]
    county = np.char.add(np.char.add(states, ":County "), (county_i + 1).astype(str))
    cbsa = (20000 + st_idx * 10 + (z % CBSAS_PER_STATE)).astype(str)
    dma = (500 + st_idx * 3 + (z % DMAS_PER_STATE)).astype(str)
    city = np.char.add(np.char.add(states, " City "), (z % 10 + 1).astype(str))
    return states, zip5, county, cbsa, dma, city


def memberships(rng, ids, catalog):
    """Return (ids, codes) arrays of trait memberships for a chunk of entities."""
    n = len(ids)
    out_ids, out_codes = [], []
    groups = {}
    for r in catalog:
        if r["_group"]:
            groups.setdefault(r["_group"], []).append(r)
        else:
            k = rng.binomial(n, r["_prev"])
            pick = rng.choice(n, size=k, replace=False) if k else np.empty(0, dtype=np.int64)
            out_ids.append(ids[np.sort(pick)])
            out_codes.append(np.full(k, r["trait_code"], dtype=object))
    for rows in groups.values():
        p = np.array([r["_prev"] for r in rows], dtype=float)
        choice = rng.choice(len(rows), size=n, p=p / p.sum())
        for i, r in enumerate(rows):
            sel = ids[choice == i]
            out_ids.append(sel)
            out_codes.append(np.full(len(sel), r["trait_code"], dtype=object))
    return np.concatenate(out_ids), np.concatenate(out_codes)


class Writers:
    def __init__(self, out):
        self.out, self.w, self.counts = out, {}, {}

    def write(self, name, table: pa.Table):
        if name not in self.w:
            self.w[name] = pq.ParquetWriter(os.path.join(self.out, name), table.schema,
                                            compression="zstd")
            self.counts[name] = 0
        self.w[name].write_table(table)
        self.counts[name] += table.num_rows

    def close(self):
        for w in self.w.values():
            w.close()


def gen_people(rng, wr, n, chunk, catalog, state_codes, state_p, suppress_rate):
    pid = 0
    while pid < n:
        m = min(chunk, n - pid)
        ids_num = np.arange(pid, pid + m)
        ids = np.char.add("P", ids_num.astype(str))
        states, zip5, county, cbsa, dma, city = geo_arrays(rng, m, state_codes, state_p)
        first = np.asarray(FIRST)[rng.integers(0, len(FIRST), m)]
        last = np.asarray(LAST)[rng.integers(0, len(LAST), m)]
        street = np.char.add(np.char.add(rng.integers(1, 9999, m).astype(str), " "),
                             np.asarray(STREETS)[rng.integers(0, len(STREETS), m)])
        birth = rng.integers(1930, 2013, m).astype(float)
        birth[rng.random(m) < 0.03] = np.nan  # some unknown birth years
        gender = np.asarray(["Female", "Male", "Unknown"])[rng.choice(3, m, p=[0.5, 0.47, 0.03])]
        wr.write("people.parquet", pa.table({
            "source_person_id": ids, "first_name": first, "last_name": last, "street": street,
            "city": city, "state": states, "zip5": zip5, "county": county, "dma": dma,
            "cbsa": cbsa,
            "birth_year": pa.array(np.nan_to_num(birth).astype(np.int32), mask=np.isnan(birth)),
            "gender": gender}))

        # Contacts: 0-3 emails, 0-2 phones.
        n_email = rng.choice(4, m, p=[0.15, 0.45, 0.28, 0.12])
        n_phone = rng.choice(3, m, p=[0.25, 0.50, 0.25])
        c_ids, c_kind, c_val, c_rank, c_type = [], [], [], [], []
        e_owner = np.repeat(np.arange(m), n_email)
        e_rank = np.concatenate([np.arange(1, k + 1) for k in n_email]) if m else np.empty(0, int)
        e_val = np.char.add(np.char.add(np.char.add(np.char.lower(first[e_owner]), "."),
                                        np.char.lower(last[e_owner])),
                            np.char.add(np.char.add(ids_num[e_owner].astype(str), "_"),
                                        e_rank.astype(str)))
        e_val = np.char.add(np.char.add(e_val, "@"),
                            np.asarray(EMAIL_DOMAINS)[rng.integers(0, 3, len(e_owner))])
        c_ids.append(ids[e_owner]); c_kind.append(np.full(len(e_owner), "email", object))
        c_val.append(e_val); c_rank.append(e_rank); c_type.append(np.full(len(e_owner), None, object))
        p_owner = np.repeat(np.arange(m), n_phone)
        p_rank = np.concatenate([np.arange(1, k + 1) for k in n_phone]) if m else np.empty(0, int)
        area = rng.integers(201, 990, len(p_owner)).astype(str)
        line = np.char.zfill(rng.integers(0, 10000, len(p_owner)).astype(str), 4)
        p_val = np.char.add(np.char.add(area, "555"), line)
        c_ids.append(ids[p_owner]); c_kind.append(np.full(len(p_owner), "phone", object))
        c_val.append(p_val); c_rank.append(p_rank)
        c_type.append(np.asarray(["mobile", "landline"], object)[rng.integers(0, 2, len(p_owner))])
        # Mobile ad IDs (kind "maid"): their own random stream, so every other value matches
        # what earlier versions generated. Some arrive in upper case.
        mrng = np.random.default_rng([int(ids_num[0]) if m else 0, 7919])
        n_maid = mrng.choice(3, m, p=[0.55, 0.35, 0.10])
        d_owner = np.repeat(np.arange(m), n_maid)
        d_rank = np.concatenate([np.arange(1, k + 1) for k in n_maid]) if m else np.empty(0, int)
        raw = mrng.integers(0, 16, (len(d_owner), 32))
        hexs = ["".join("0123456789abcdef"[x] for x in r) for r in raw]
        d_val = np.asarray([f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}" for h in hexs], object)
        if len(d_val):
            d_val[::9] = [v.upper() for v in d_val[::9]]
        c_ids.append(ids[d_owner]); c_kind.append(np.full(len(d_owner), "maid", object))
        c_val.append(d_val); c_rank.append(d_rank)
        c_type.append(np.asarray(["ios", "android"], object)[mrng.integers(0, 2, len(d_owner))])
        vals = np.concatenate(c_val).astype(object)
        wr.write("person_contacts.parquet", pa.table({
            "source_person_id": np.concatenate(c_ids), "kind": np.concatenate(c_kind),
            "value": vals, "rank": np.concatenate(c_rank).astype(np.int32),
            "phone_type": pa.array(list(np.concatenate(c_type)), pa.string())}))
        if suppress_rate:
            k = rng.binomial(len(e_val), suppress_rate)
            sup = e_val[rng.choice(len(e_val), k, replace=False)] if k else np.empty(0, str)
            wr.write("suppression.parquet", pa.table({
                "kind": np.full(len(sup), "email", object), "value": sup.astype(object)}))

        t_ids, t_codes = memberships(rng, ids, catalog)
        wr.write("person_traits.parquet", pa.table({"source_person_id": t_ids,
                                                     "trait_code": t_codes}))
        pid += m


def gen_businesses(rng, wr, n, chunk, catalog, state_codes, state_p):
    bid = 0
    while bid < n:
        m = min(chunk, n - bid)
        ids_num = np.arange(bid, bid + m)
        ids = np.char.add("B", ids_num.astype(str))
        states, zip5, county, cbsa, dma, city = geo_arrays(rng, m, state_codes, state_p)
        industry = np.asarray(INDUSTRIES)[rng.integers(0, len(INDUSTRIES), m)]
        name = np.char.add(np.char.add(np.asarray(LAST)[rng.integers(0, len(LAST), m)], " "),
                           np.char.add(industry, np.char.add(" Co ", ids_num.astype(str))))
        site = np.char.add(np.char.add("www.biz", ids_num.astype(str)), ".example.com")
        street = np.char.add(np.char.add(rng.integers(1, 9999, m).astype(str), " "),
                             np.asarray(STREETS)[rng.integers(0, len(STREETS), m)])
        emp = np.asarray(EMPLOYEE_RANGES)[rng.choice(5, m, p=[0.6, 0.25, 0.1, 0.04, 0.01])]
        wr.write("businesses.parquet", pa.table({
            "source_business_id": ids, "name": name, "street": street, "city": city,
            "state": states, "zip5": zip5, "county": county, "dma": dma, "cbsa": cbsa,
            "website": site, "industry": industry,
            "employee_range": emp}))
        email = np.char.add(np.char.add("info@biz", ids_num.astype(str)), ".example.com")
        phone = np.char.add(np.char.add(rng.integers(201, 990, m).astype(str), "555"),
                            np.char.zfill(rng.integers(0, 10000, m).astype(str), 4))
        wr.write("business_contacts.parquet", pa.table({
            "source_business_id": np.concatenate([ids, ids]),
            "kind": np.concatenate([np.full(m, "email", object), np.full(m, "phone", object)]),
            "value": np.concatenate([email, phone]).astype(object),
            "rank": np.ones(2 * m, dtype=np.int32)}))
        # Industry as a trait too, so it is searchable.
        t_ids, t_codes = memberships(rng, ids, catalog)
        ind_codes = np.char.add("industry.", industry).astype(object)
        wr.write("business_traits.parquet", pa.table({
            "source_business_id": np.concatenate([t_ids, ids]),
            "trait_code": np.concatenate([t_codes, ind_codes])}))
        bid += m


def gen_employment(rng, wr, n_people, n_businesses, chunk, employed_rate=0.4):
    pid = 0
    while pid < n_people:
        m = min(chunk, n_people - pid)
        sel = np.nonzero(rng.random(m) < employed_rate)[0] + pid
        biz = rng.integers(0, n_businesses, len(sel))
        wr.write("employment.parquet", pa.table({
            "source_business_id": np.char.add("B", biz.astype(str)).astype(object),
            "source_person_id": np.char.add("P", sel.astype(str)).astype(object)}))
        pid += m


def write_catalog(path, catalog):
    keys = ["trait_code", "domain", "name", "value", "label", "description", "sensitive_category"]
    pq.write_table(pa.table({k: pa.array([r[k] for r in catalog], pa.string()) for k in keys}),
                   path, compression="zstd")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--people", type=int, default=100_000)
    ap.add_argument("--businesses", type=int, default=10_000)
    ap.add_argument("--out", default="raw")
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--chunk", type=int, default=250_000)
    ap.add_argument("--suppress-rate", type=float, default=0.001)
    ap.add_argument("--filler-traits", type=int, default=300,
                    help="generic person traits added to mimic real trait counts (default 300)")
    a = ap.parse_args(argv)
    os.makedirs(a.out, exist_ok=True)
    rng = np.random.default_rng(a.seed)
    codes = list(STATES)
    p = np.array([STATES[c] for c in codes]); p = p / p.sum()
    t0 = time.time()
    wr = Writers(a.out)
    pcat, bcat = person_catalog(a.filler_traits, a.seed), business_catalog()
    for ind in INDUSTRIES:
        bcat.append(dict(trait_code=f"industry.{ind}", domain="industry", name="industry",
                         value=ind, label=f"Industry: {ind}", description=f"Industry: {ind}",
                         sensitive_category=None, _prev=0, _group=None))
    gen_people(rng, wr, a.people, a.chunk, pcat, codes, p, a.suppress_rate)
    bmem = [r for r in bcat if r["domain"] != "industry"]
    gen_businesses(rng, wr, a.businesses, a.chunk, bmem, codes, p)
    gen_employment(rng, wr, a.people, a.businesses, a.chunk)
    # Add a few business emails to suppression so business suppression is exercised.
    wr.write("suppression.parquet", pa.table({"kind": ["email"], "value": ["info@biz1.example.com"]}))
    wr.close()
    write_catalog(os.path.join(a.out, "trait_catalog_person.parquet"), pcat)
    write_catalog(os.path.join(a.out, "trait_catalog_business.parquet"), bcat)
    counts = dict(wr.counts)
    counts["trait_catalog_person.parquet"] = len(pcat)
    counts["trait_catalog_business.parquet"] = len(bcat)
    manifest = {"snapshot_id": f"synthetic-seed{a.seed}", "snapshot_date": "2026-12-01",
                "synthetic": True, "row_counts": counts}
    with open(os.path.join(a.out, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
    print(f"Wrote synthetic delivery to {a.out} in {time.time() - t0:.1f}s")
    for k, v in sorted(counts.items()):
        print(f"  {k:34s} {v:>14,}")


if __name__ == "__main__":
    main()
