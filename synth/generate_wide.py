"""Fake WIDE delivery for any header sheet: the shape build/reshape_wide.py reads.

    python synth/generate_wide.py --headers headers.csv --people 20000 --businesses 2000 --out wide/

Reads only the header sheet (table, column, type[, category, notes]) and writes one Parquet
file per table with made-up rows, marked synthetic in manifest.json. Which table holds
names, emails, addresses and so on is worked out the same way build/suggest_layout.py does,
so the generated rows fit the drafted layout. The data has the awkward parts real data has:
several names and addresses per person with quality scores, duplicate emails in other
cases, phone numbers with punctuation, ZIP codes stored as numbers (leading zeros lost),
lower-case states, minors, do-not-call phones, empty cells, a text column with many values
and a number column with many values, and JSON-array list columns.
"""
from __future__ import annotations

import argparse
import csv
import json
import os
import sys

import numpy as np
import pyarrow as pa
import pyarrow.parquet as pq

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "build"))
import suggest_layout  # noqa: E402

FIRST = ["Ann", "Bob", "Carla", "Dev", "Ema", "Femi", "Gus", "Hana", "Ivan", "José", "Kim", "Lea"]
LAST = ["Smith", "Ng", "O'Brien", "García", "Kowalski", "Okafor", "Lee", "Brown", "Patel", "Novak"]
STATES = ["OH", "TX", "CO", "CA", "NY", "FL", "PA", "OK", "IL", "WA"]
CITIES = ["Springfield", "Riverside", "Franklin", "Greenville", "Fairview"]
WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet",
         "kilo", "lima", "mike", "november", "oscar", "papa", "quebec", "romeo", "sierra", "tango"]


def load_sheet(path):
    with open(path, newline="", encoding="utf-8-sig") as f:
        return [r for r in csv.DictReader(f) if (r.get("table") or "").strip() and (r.get("column") or "").strip()]


class Gen:
    def __init__(self, rng, many_after=2):
        self.rng = rng
        self.text_seen = 0
        self.int_seen = 0
        self.many_after = many_after

    def column(self, typ, n, col=""):
        """Generic values for a column of header-sheet type `typ`."""
        r, typ = self.rng, typ.strip().lower()
        blank = r.random(n) < 0.3
        if typ in ("true/false", "boolean"):
            v = r.random(n) < r.uniform(0.05, 0.5)
            return pa.array([None if b else bool(x) for b, x in zip(blank, v)], pa.bool_())
        if typ == "integer":
            self.int_seen += 1
            hi = 1500 if self.int_seen == self.many_after else int(r.integers(3, 9))
            v = r.integers(0, hi, n)
            return pa.array([None if b else int(x) for b, x in zip(blank, v)], pa.int64())
        if typ == "decimal":
            return pa.array([None if b else float(x) for b, x in zip(blank, r.random(n))], pa.float64())
        if typ in ("date", "timestamp"):
            d = r.integers(0, 3000, n)
            return pa.array([None if b else f"2018-01-01+{int(x)}" for b, x in zip(blank, d)], pa.string())
        if typ.startswith("list"):
            out = []
            for b in blank:
                if b:
                    out.append(None)
                else:
                    k = int(r.integers(0, 4))
                    out.append(json.dumps(sorted({str(w).title() for w in r.choice(WORDS[:8], k)})))
            return pa.array(out, pa.string())
        # text
        self.text_seen += 1
        k = 90 if self.text_seen == self.many_after else int(r.integers(2, 6))
        vocab = [f"{w} {i}" if k > len(WORDS) else w.title() for i, w in
                 enumerate((WORDS * (k // len(WORDS) + 1))[:k])]
        p = np.arange(k, 0, -1, dtype=float)
        p /= p.sum()
        v = r.choice(vocab, n, p=p)
        return pa.array([None if b else str(x) for b, x in zip(blank, v)], pa.string())


def side_rows(rng, ids, lo, hi):
    k = rng.integers(lo, hi + 1, len(ids))
    return np.repeat(ids, k), int(k.sum())


def build_side(gen, rng, kind, entity, spec, cols, ids, id_type):
    """Rows for one side table: role columns get realistic values, the rest generic ones."""
    lo, hi = {"names": (0, 2), "emails": (0, 3), "phones": (0, 3), "addresses": (0, 2),
              "websites": (0, 2), "mobile_devices": (0, 2)}.get(kind, (0, 2))
    if kind == "names" or kind == "addresses":
        lo = 1                                # every record has one or more; 2% get none below
    rid, n = side_rows(rng, ids, lo, hi)
    if kind in ("names", "addresses"):        # 2% of records have none at all
        keep = ~np.isin(rid, ids[rng.random(len(ids)) < 0.02])
        rid, n = rid[keep], int(keep.sum())
    data = {}
    roles = {v: k for k, v in spec.items() if k != "table"}
    for c, typ in cols:
        role = roles.get(c)
        if c == spec_id(spec, cols, entity):
            data[c] = pa.array(rid.tolist(), id_type)
        elif role == "quality":
            data[c] = pa.array(np.round(rng.random(n), 6).tolist(), pa.float64())
        elif role == "first":
            data[c] = pa.array(rng.choice(FIRST, n).tolist())
        elif role == "last":
            data[c] = pa.array(rng.choice(LAST, n).tolist())
        elif role == "name":
            data[c] = pa.array([f"{w.title()} {x} Co" for w, x in zip(rng.choice(WORDS, n), rng.integers(1, 500, n))])
        elif role == "value" and kind == "emails":
            local = rng.integers(0, 4000, n)
            data[c] = pa.array([(f"User{x}@Example.com" if x % 7 == 0 else f"user{x}@example.com") for x in local])
        elif role == "value" and kind == "phones":
            num = rng.integers(2000000000, 2000400000, n)
            data[c] = pa.array([(f"({str(x)[:3]}) {str(x)[3:6]}-{str(x)[6:]}" if x % 3 == 0 else str(x)) for x in num])
        elif role == "value" and kind == "websites":
            data[c] = pa.array([f"www.site{x}.example" for x in rng.integers(0, 10**6, n)])
        elif role == "value" and kind == "mobile_devices":
            data[c] = pa.array([f"{x:032x}" for x in rng.integers(0, 2**62, n)])
        elif role == "type":
            data[c] = pa.array(rng.choice(["mobile", "landline", "voip"], n).tolist() if kind == "phones"
                               else rng.choice(["aaid", "idfa"], n).tolist())
        elif role in ("do_not_call", "current", "headquarters", "opted_in"):
            p = {"do_not_call": 0.1, "current": 0.6, "headquarters": 0.5, "opted_in": 0.7}[role]
            data[c] = pa.array((rng.random(n) < p).tolist(), pa.bool_())
        elif role == "street":
            data[c] = pa.array([f"{x} {w.title()} St" for x, w in zip(rng.integers(1, 9999, n), rng.choice(WORDS, n))])
        elif role == "city":
            data[c] = pa.array(rng.choice(CITIES, n).tolist())
        elif role == "state":
            st = rng.choice(STATES, n)
            data[c] = pa.array([s.lower() if i % 50 == 0 else s for i, s in enumerate(st)])
        elif role == "zip5":
            z = rng.integers(501, 99950, n)
            data[c] = (pa.array(z.tolist(), pa.int64()) if typ == "integer" else pa.array([f"{x:05d}" for x in z]))
        elif role == "county":
            data[c] = pa.array([f"County {x}" for x in rng.integers(1, 8, n)])
        elif role == "dma":
            data[c] = pa.array(rng.integers(500, 520, n).tolist(), pa.int64()) if typ == "integer" \
                else pa.array([str(x) for x in rng.integers(500, 520, n)])
        elif role == "cbsa":
            data[c] = pa.array(rng.choice([1000, 10420, 17460, 35620], n).tolist(), pa.int64()) if typ == "integer" \
                else pa.array(rng.choice(["01000", "10420", "17460", "35620"], n).tolist())
        else:
            data[c] = gen.column(typ, n, c)
    return pa.table(data)


def spec_id(spec, cols, entity):
    names = [c for c, _ in cols]
    return suggest_layout.pick(names, suggest_layout.ID_NAMES[entity])


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--headers", required=True)
    ap.add_argument("--people", type=int, default=5000)
    ap.add_argument("--businesses", type=int, default=500)
    ap.add_argument("--out", required=True)
    ap.add_argument("--seed", type=int, default=0)
    a = ap.parse_args(argv)
    rows = load_sheet(a.headers)
    layout, _ = suggest_layout.draft(rows, [])
    rng = np.random.default_rng(a.seed)
    gen = Gen(rng)
    by_table = {}
    for r in rows:
        by_table.setdefault(r["table"].strip(), []).append((r["column"].strip(), (r.get("type") or "text")))
    os.makedirs(a.out, exist_ok=True)
    counts = {}
    done = set()
    for entity, n, id_type in (("person", a.people, pa.int64()), ("business", a.businesses, pa.string())):
        ent = layout.get(entity)
        if not ent:
            continue
        ids = (np.arange(1, n + 1) if entity == "person" else np.array([f"B{i:06d}" for i in range(1, n + 1)]))
        data = {}
        for c, typ in by_table[ent["table"]]:
            if c == ent["id"]:
                data[c] = pa.array(ids.tolist(), id_type)
            elif c == ent.get("birth_year"):
                by = rng.integers(1935, 2012, n)
                data[c] = pa.array([None if i % 40 == 0 else int(x) for i, x in enumerate(by)], pa.int64())
            elif c == ent.get("gender"):
                data[c] = pa.array(rng.choice(["M", "F", "U"], n).tolist())
            elif c == ent.get("industry"):
                data[c] = pa.array(rng.choice(["Software", "Retail", "Construction", "Healthcare"], n).tolist())
            elif c == ent.get("employee_range"):
                data[c] = pa.array(rng.choice(["1-10", "11-50", "51-200", "201-500"], n).tolist())
            else:
                data[c] = gen.column(typ, n, c)
        pq.write_table(pa.table(data), os.path.join(a.out, ent["table"] + ".parquet"))
        counts[ent["table"] + ".parquet"] = n
        done.add(ent["table"])
        for kind in suggest_layout.SIDE:
            spec = ent.get(kind)
            if not spec:
                continue
            t = build_side(gen, rng, kind, entity, spec, by_table[spec["table"]], ids, id_type)
            pq.write_table(t, os.path.join(a.out, spec["table"] + ".parquet"))
            counts[spec["table"] + ".parquet"] = t.num_rows
            done.add(spec["table"])
    for t, cols in by_table.items():     # tables the layout doesn't use: a few generic rows
        if t not in done:
            tbl = pa.table({c: gen.column(typ, 50, c) for c, typ in cols})
            pq.write_table(tbl, os.path.join(a.out, t + ".parquet"))
            counts[t + ".parquet"] = 50
    with open(os.path.join(a.out, "manifest.json"), "w") as f:
        json.dump({"synthetic": True, "snapshot_id": f"synthetic-wide-seed{a.seed}",
                   "snapshot_date": "2026-12-01", "row_counts": counts}, f, indent=2)
    print(f"wrote {len(counts)} tables to {a.out}")


if __name__ == "__main__":
    main()
