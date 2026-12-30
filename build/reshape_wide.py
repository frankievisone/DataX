"""Reshape a WIDE delivery into the raw format the build reads (docs/raw-format.md).

A wide delivery has one row per person (or business) with one column per trait, plus side
tables with several rows each: names, emails, phones, addresses, websites. A layout file
(drafted by build/suggest_layout.py from the vendor's header sheet, then checked by the data
team) says which column is which:

    python build/reshape_wide.py --raw ~/build/wide --layout layout.yaml --out ~/build/raw

What it does, all inside DuckDB on the build machine:

- one row per person in people.parquet: the best name (highest quality score) and the best
  address (current or primary first, then quality), with birth year and gender;
- every email, phone and mobile ad ID in person_contacts.parquet (kind email, phone, maid),
  ranked by quality (1 = best; opted-in emails first); phones the vendor marks do-not-call
  are left out when the layout says `leave_out_do_not_call: true`; traits
  `contact.has_mobile_ad_id=true` and `contact.has_opted_in_email=true`;
- businesses the same way, with the best website, the industry and the employee range;
- each trait column becomes traits: `flag` = a trait for "true"; `value` = a trait per value;
  `list` = a trait per element of a JSON array. A value column with more than `max_values`
  values becomes ranges when every value is a number, or keeps its most common values;
- the trait catalogs (label, description, sensitive_category from the layout);
- empty employment and suppression tables (unless the layout names a suppression table),
  and manifest.json with the row counts. A synthetic delivery stays marked synthetic.

`--report` writes reshape_report.json: counts and column names only, never a value from a
row, so it is safe to share. Then run build/check_delivery.py and the build on --out.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import shutil
import sys

import yaml

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from raw_files import Delivery, ident, sql_literal  # noqa: E402

TRUE_WORDS = ("true", "t", "1", "yes", "y")
RANGES = 10          # a numeric column with too many values becomes this many ranges
ENTITY = {
    "person": dict(id="source_person_id", main="people.parquet", contacts="person_contacts.parquet",
                   traits="person_traits.parquet", catalog="trait_catalog_person.parquet"),
    "business": dict(id="source_business_id", main="businesses.parquet",
                     contacts="business_contacts.parquet", traits="business_traits.parquet",
                     catalog="trait_catalog_business.parquet"),
}


class LayoutError(Exception):
    pass


def _bool(expr):
    return f"(lower(trim(CAST({expr} AS VARCHAR))) IN {TRUE_WORDS})"


def _text(expr):
    return f"NULLIF(trim(CAST({expr} AS VARCHAR)), '')"


def _quality(spec):
    q = spec.get("quality")
    return f"TRY_CAST({ident(q)} AS DOUBLE) DESC NULLS LAST" if q else "1"


def _num_label(x):
    return str(int(x)) if float(x).is_integer() else f"{x:g}"


class Reshaper:
    def __init__(self, raw, layout, out, con=None, memory_limit=None, work=None):
        import duckdb
        self.raw, self.out = raw, out
        self.layout = layout
        self.con = con or duckdb.connect()
        # Spill files go to `work` (default: next to --out), never the current folder.
        self.work = work or (os.path.abspath(out).rstrip(os.sep) + ".reshape-tmp")
        self.con.execute(f"SET temp_directory = {sql_literal(self.work)}")
        self.con.execute("SET preserve_insertion_order = false")
        if memory_limit:
            self.con.execute(f"SET memory_limit = {sql_literal(memory_limit)}")
        self.d = Delivery(raw, con=self.con)
        self.max_values = int(layout.get("max_values") or 60)
        self.counts = {}
        self.derived = {}   # entity -> [(SQL of ids, name, label, description)]: domain "contact"
        self.report = {"tables": {}, "traits": {}, "notes": []}

    # ------------------------------------------------------------------ helpers
    def table(self, name):
        files, _ = self.d.locate(name)
        if not files:
            raise LayoutError(f"the layout names table {name!r}, which is not in {self.raw}")
        return self.d.base_sql(name)

    def columns(self, name):
        return {r[0]: r[1] for r in self.con.execute(f"DESCRIBE SELECT * FROM {self.table(name)}").fetchall()}

    def need(self, name, *cols):
        have = self.columns(name)
        missing = [c for c in cols if c and c not in have]
        if missing:
            raise LayoutError(f"{name} has no column(s) {missing}")

    def copy(self, sql, name):
        path = os.path.join(self.out, name)
        n = self.con.execute(f"COPY ({sql}) TO {sql_literal(path)} (FORMAT parquet, COMPRESSION zstd)").fetchone()[0]
        self.counts[name] = int(n)
        return int(n)

    def best(self, ent, spec, select, aliases, first=()):
        """One row per id from a side table: the `select` columns (named `aliases`) of the
        best row: `first` booleans true first, then highest quality, then the values."""
        t = spec["table"]
        idc = ident(ent["id"])
        q = f"TRY_CAST({ident(spec['quality'])} AS DOUBLE)" if spec.get("quality") else "CAST(NULL AS DOUBLE)"
        extra = "".join(f", {x} AS _f{i}" for i, x in enumerate(first))
        order = [f"_f{i} DESC" for i in range(len(first))] + ["_q DESC NULLS LAST"] + \
                [f"{a} NULLS LAST" for a in aliases]
        return (f"SELECT _id, {', '.join(aliases)} FROM (SELECT CAST({idc} AS VARCHAR) AS _id, {select}, "
                f"{q} AS _q{extra} FROM {self.table(t)} WHERE {idc} IS NOT NULL) "
                f"QUALIFY row_number() OVER (PARTITION BY _id ORDER BY {', '.join(order)}) = 1")

    # ------------------------------------------------------------------ records
    def records(self, kind, ent):
        e = ENTITY[kind]
        idc = ident(ent["id"])
        main = self.table(ent["table"])
        self.need(ent["table"], ent["id"], ent.get("birth_year"), ent.get("gender"),
                  ent.get("industry"), ent.get("employee_range"))
        joins, cols = [], []

        names = ent.get("names")
        if kind == "person":
            if names:
                self.need(names["table"], ent["id"], names.get("first"), names.get("last"), names.get("quality"))
                f = _text(ident(names["first"])) if names.get("first") else "NULL"
                l_ = _text(ident(names["last"])) if names.get("last") else "NULL"
                joins.append(("n", self.best(ent, names, f"{f} AS first_name, {l_} AS last_name",
                                              ["first_name", "last_name"])))
                cols += ["n.first_name", "n.last_name"]
            else:
                cols += ["CAST(NULL AS VARCHAR) AS first_name", "CAST(NULL AS VARCHAR) AS last_name"]
        else:
            if names:
                self.need(names["table"], ent["id"], names.get("name"), names.get("quality"))
                joins.append(("n", self.best(ent, names, f"{_text(ident(names['name']))} AS name", ["name"])))
                cols.append("n.name")
            else:
                cols.append("CAST(NULL AS VARCHAR) AS name")

        a = ent.get("addresses")
        addr = ["street", "city", "state", "zip5", "county", "dma", "cbsa"]
        if a:
            self.need(a["table"], ent["id"], *[a.get(k) for k in addr + ["current", "headquarters", "quality"]])
            parts = []
            for k in addr:
                src = ident(a[k]) if a.get(k) else "NULL"
                v = _text(src)
                if k == "state":
                    v = f"upper({v})"
                if k == "cbsa":   # numbers lose leading zeros
                    v = f"CASE WHEN regexp_full_match({v}, '[0-9]{{1,5}}') THEN lpad({v}, 5, '0') ELSE {v} END"
                parts.append(f"{v} AS {k}")
            first = [_bool(ident(a[k])) for k in ("current", "headquarters") if a.get(k)]
            joins.append(("a", self.best(ent, a, ", ".join(parts), addr, first)))
            cols += [f"a.{k}" for k in addr]
        else:
            cols += [f"CAST(NULL AS VARCHAR) AS {k}" for k in addr]

        if kind == "person":
            by = ent.get("birth_year")
            g = ent.get("gender")
            cols.append(f"TRY_CAST({ident(by)} AS BIGINT) AS birth_year" if by else "CAST(NULL AS BIGINT) AS birth_year")
            cols.append(f"{_text('m.' + ident(g))} AS gender" if g else "CAST(NULL AS VARCHAR) AS gender")
        else:
            w = ent.get("websites")
            if w:
                self.need(w["table"], ent["id"], w.get("value"), w.get("quality"))
                joins.append(("w", self.best(ent, w, f"{_text(ident(w['value']))} AS website", ["website"])))
                cols.append("w.website")
            else:
                cols.append("CAST(NULL AS VARCHAR) AS website")
            for f in ("industry", "employee_range"):
                cols.append(f"{_text('m.' + ident(ent[f]))} AS {f}" if ent.get(f) else f"CAST(NULL AS VARCHAR) AS {f}")
        sql = (f"SELECT CAST(m.{idc} AS VARCHAR) AS {e['id']}, " + ", ".join(cols) +
               f" FROM {main} m " +
               " ".join(f"LEFT JOIN ({q}) {al} ON {al}._id = CAST(m.{idc} AS VARCHAR)" for al, q in joins) +
               f" WHERE m.{idc} IS NOT NULL")
        n = self.copy(sql, e["main"])
        self.report["tables"][e["main"]] = {"rows": n}

    def contacts(self, kind, ent):
        e = ENTITY[kind]
        idc = ident(ent["id"])
        parts = []
        self.derived.setdefault(kind, [])
        for k in ("emails", "phones", "mobile_devices"):
            spec = ent.get(k)
            if not spec:
                continue
            self.need(spec["table"], ent["id"], spec.get("value"), spec.get("type"),
                      spec.get("do_not_call"), spec.get("quality"), spec.get("opted_in"))
            value = _text(ident(spec["value"]))
            if k == "mobile_devices":      # IDFA / AAID: compared and exported in lower case
                value = f"lower({value})"
            norm = (f"lower({value})" if k != "phones"
                    else f"right(regexp_replace({value}, '[^0-9]', '', 'g'), 10)")
            ptype = (_text(ident(spec["type"])) if (k != "emails" and spec.get("type"))
                     else "CAST(NULL AS VARCHAR)")
            where = [f"{idc} IS NOT NULL", f"{value} IS NOT NULL"]
            # Opted-in emails first (rank 1 is the one exports use first), then quality.
            optin = _bool(ident(spec["opted_in"])) if (k == "emails" and spec.get("opted_in")) else "false"
            dnc = spec.get("do_not_call")
            if k == "phones" and dnc:
                left = self.con.execute(f"SELECT count(*) FROM {self.table(spec['table'])} "
                                        f"WHERE {_bool(ident(dnc))}").fetchone()[0]
                if spec.get("leave_out_do_not_call"):
                    where.append(f"NOT {_bool(ident(dnc))}")
                    self.report["notes"].append(f"{spec['table']}: {left} do-not-call phone rows left out")
                else:
                    self.report["notes"].append(f"{spec['table']}: {left} do-not-call phone rows kept "
                                                "(set leave_out_do_not_call: true to leave them out)")
            kname = {"emails": "email", "phones": "phone", "mobile_devices": "maid"}[k]
            src = f"FROM {self.table(spec['table'])} WHERE {' AND '.join(where)}"
            # One row per id and contact (the best copy), then ranked: opted in, quality, value.
            parts.append(f"SELECT {e['id']}, kind, value, CAST(row_number() OVER (PARTITION BY {e['id']} "
                         f"ORDER BY _o DESC, _q DESC NULLS LAST, value) AS BIGINT) AS rank, phone_type FROM ("
                         f"SELECT CAST({idc} AS VARCHAR) AS {e['id']}, '{kname}' AS kind, {value} AS value, "
                         f"{ptype} AS phone_type, {optin} AS _o, "
                         f"{('TRY_CAST(' + ident(spec['quality']) + ' AS DOUBLE)') if spec.get('quality') else 'CAST(NULL AS DOUBLE)'} AS _q "
                         f"{src} "
                         f"QUALIFY row_number() OVER (PARTITION BY {idc}, {norm} ORDER BY {optin} DESC, {_quality(spec)}, {value}) = 1)")
            if k == "mobile_devices":
                self.derived[kind].append((f"SELECT DISTINCT CAST({idc} AS VARCHAR) AS _id {src}", "has_mobile_ad_id",
                                           "Has a mobile ad ID",
                                           "Has at least one mobile advertising ID (Apple IDFA or Android ad ID)"))
            if optin != "false":
                self.derived[kind].append((f"SELECT DISTINCT CAST({idc} AS VARCHAR) AS _id {src} AND {optin}",
                                           "has_opted_in_email", "Has an opted-in email",
                                           "Has at least one email address that opted in to marketing"))
        if kind == "business":
            parts = [f"SELECT * EXCLUDE (phone_type) FROM ({p})" for p in parts]
            empty = f"SELECT CAST(NULL AS VARCHAR) AS {e['id']}, CAST(NULL AS VARCHAR) AS kind, CAST(NULL AS VARCHAR) AS value, CAST(NULL AS BIGINT) AS rank WHERE false"
        else:
            empty = (f"SELECT CAST(NULL AS VARCHAR) AS {e['id']}, CAST(NULL AS VARCHAR) AS kind, CAST(NULL AS VARCHAR) AS value, "
                     "CAST(NULL AS BIGINT) AS rank, CAST(NULL AS VARCHAR) AS phone_type WHERE false")
        sql = " UNION ALL ".join(parts or [empty])
        n = self.copy(sql, e["contacts"])
        self.report["tables"][e["contacts"]] = {"rows": n}

    # ------------------------------------------------------------------ traits
    def _cells(self, ent, cols, kinds):
        """SQL: (_id, _col, _v) for every non-empty cell of the trait columns."""
        t, idc = ent["table"], ident(ent["id"])
        scalar = [c for c in cols if kinds[c] != "list"]
        lists = [c for c in cols if kinds[c] == "list"]
        have = self.columns(t)
        parts = []
        if scalar:
            casts = ", ".join(f"CAST({ident(c)} AS VARCHAR) AS {ident(c)}" for c in scalar)
            on = ", ".join(ident(c) for c in scalar)
            parts.append(f"SELECT _id, _col, trim(_v) AS _v FROM (UNPIVOT (SELECT CAST({idc} AS VARCHAR) AS _id, {casts} "
                         f"FROM {self.table(t)} WHERE {idc} IS NOT NULL) ON {on} INTO NAME _col VALUE _v) "
                         f"WHERE trim(_v) <> ''")
        for c in lists:
            typ = have[c].upper()
            arr = (f"CAST({ident(c)} AS VARCHAR[])" if typ.endswith("[]")
                   else f"TRY_CAST(json(CAST({ident(c)} AS VARCHAR)) AS VARCHAR[])")
            parts.append(f"SELECT DISTINCT _id, _col, trim(_v) AS _v FROM (SELECT CAST({idc} AS VARCHAR) AS _id, "
                         f"{sql_literal(c)} AS _col, unnest({arr}) AS _v FROM {self.table(t)} "
                         f"WHERE {idc} IS NOT NULL) WHERE _v IS NOT NULL AND trim(_v) <> ''")
        return " UNION ALL ".join(parts)

    def traits(self, kind, ent):
        e = ENTITY[kind]
        specs = ent.get("traits") or {}
        self.need(ent["table"], *specs)
        codes = {}
        for c, s in specs.items():
            if s.get("domain") == "geo":
                raise LayoutError(f"{c}: domain 'geo' is reserved for places the build makes itself")
            if s.get("kind") not in ("flag", "value", "list"):
                raise LayoutError(f"{c}: kind must be flag, value or list, not {s.get('kind')!r}")
            key = (s["domain"], s["name"])
            if key in codes:
                raise LayoutError(f"{c} and {codes[key]} both make traits {s['domain']}.{s['name']}")
            codes[key] = c
        kinds = {c: s["kind"] for c, s in specs.items()}
        mapping = []   # (column, cell value, trait_code)
        catalog = []
        if specs:
            cells = self._cells(ent, list(specs), kinds)
            stats = self.con.execute(f"SELECT _col, _v, count(*) FROM ({cells}) GROUP BY 1, 2").fetchall()
        else:
            stats = []
        by_col = {}
        for col, v, n in stats:
            by_col.setdefault(col, []).append((v, n))
        for col, s in specs.items():
            vals = by_col.get(col, [])
            dom, name, label = s["domain"], s["name"], s.get("label") or name
            desc = s.get("description") or label
            sens = s.get("sensitive")
            info = {"kind": s["kind"], "values": len(vals), "rows": sum(n for _, n in vals)}

            def add(value, lab, dsc):
                code = f"{dom}.{name}={value}"
                catalog.append((code, dom, name, value, lab, dsc, sens))
                return code

            if s["kind"] == "flag":
                code = add("true", label, desc)
                true_vals = [v for v, _ in vals if v.lower() in TRUE_WORDS]
                mapping += [(col, v, code) for v in true_vals]
                info["traits"] = 1
                info["members"] = sum(n for v, n in vals if v in true_vals)
            else:
                nums = {}
                for v, _ in vals:
                    try:
                        nums[v] = float(v)
                    except ValueError:
                        break
                numeric = bool(vals) and len(nums) == len(vals)
                if len(vals) <= self.max_values:
                    keep = sorted(vals, key=(lambda x: (nums[x[0]], x[0])) if numeric else (lambda x: x[0]))
                    for v, _ in keep:
                        mapping.append((col, v, add(v, f"{label}: {v}", f"{desc}: {v}")))
                    info["traits"] = len(keep)
                elif numeric:
                    ranges = self._ranges(sorted(vals, key=lambda x: nums[x[0]]), nums)
                    for lo, hi, members in ranges:
                        value = f"{_num_label(lo)}-{_num_label(hi)}" if lo != hi else _num_label(lo)
                        txt = f"{_num_label(lo)} to {_num_label(hi)}" if lo != hi else _num_label(lo)
                        code = add(value, f"{label}: {txt}", f"{desc}: {txt}")
                        mapping += [(col, v, code) for v in members]
                    info["traits"] = len(ranges)
                    info["ranges"] = True
                else:
                    ranked = sorted(vals, key=lambda x: (-x[1], x[0]))
                    keep, drop = ranked[:self.max_values], ranked[self.max_values:]
                    for v, _ in sorted(keep):
                        mapping.append((col, v, add(v, f"{label}: {v}", f"{desc}: {v}")))
                    info["traits"] = len(keep)
                    info["left_out_values"] = len(drop)
                    info["left_out_rows"] = sum(n for _, n in drop)
            self.report["traits"][f"{ent['table']}.{col}"] = info

        import pyarrow as pa
        m = pa.table({"_col": [x[0] for x in mapping], "_v": [x[1] for x in mapping],
                      "trait_code": [x[2] for x in mapping]})
        self.con.register("_map", m)
        parts = []
        if specs:
            # One row per cell, and each column makes its own codes, so no DISTINCT and no
            # sort: the rows stream straight to the file (hundreds of millions at full size).
            parts.append(f"SELECT c._id AS {e['id']}, m.trait_code FROM ({self._cells(ent, list(specs), kinds)}) c "
                         f"JOIN _map m ON m._col = c._col AND m._v = c._v")
        for ids_sql, name, label, desc in self.derived.get(kind, []):
            code = f"contact.{name}=true"
            if ("contact", name) in codes:
                raise LayoutError(f"{codes[('contact', name)]} makes trait {code}, which the reshape makes itself")
            catalog.append((code, "contact", name, "true", label, desc, None))
            parts.append(f"SELECT x._id AS {e['id']}, {sql_literal(code)} AS trait_code FROM ({ids_sql}) x")
            self.report["traits"][f"(contacts).{name}"] = {"kind": "flag", "traits": 1}
        sql = (" UNION ALL ".join(parts) if parts else
               f"SELECT CAST(NULL AS VARCHAR) AS {e['id']}, CAST(NULL AS VARCHAR) AS trait_code WHERE false")
        n = self.copy(sql, e["traits"])
        self.con.unregister("_map")
        self.report["tables"][e["traits"]] = {"rows": n}
        cat = pa.table({k: pa.array([r[i] for r in catalog], pa.string()) for i, k in enumerate(
            ["trait_code", "domain", "name", "value", "label", "description", "sensitive_category"])})
        self.con.register("_cat", cat)
        self.copy("SELECT * FROM _cat ORDER BY trait_code", e["catalog"])
        self.con.unregister("_cat")
        self.report["tables"][e["catalog"]] = {"rows": len(catalog)}

    @staticmethod
    def _ranges(vals, nums):
        """Split sorted (value, count) into about RANGES groups of similar size."""
        total = sum(n for _, n in vals)
        target = total / RANGES
        out, cur, acc = [], [], 0
        for i, (v, n) in enumerate(vals):
            cur.append(v)
            acc += n
            last = i == len(vals) - 1
            if last or (acc >= target * (len(out) + 1) and len(out) < RANGES - 1):
                out.append((nums[cur[0]], nums[cur[-1]], cur))
                cur = []
        return out

    def empty_entity(self, kind):
        e = ENTITY[kind]
        if kind == "person":
            self.copy("SELECT " + ", ".join(
                f"CAST(NULL AS {'BIGINT' if c == 'birth_year' else 'VARCHAR'}) AS {c}" for c in
                ["source_person_id", "first_name", "last_name", "street", "city", "state", "zip5",
                 "county", "dma", "cbsa", "birth_year", "gender"]) + " WHERE false", e["main"])
            self.copy("SELECT CAST(NULL AS VARCHAR) AS source_person_id, CAST(NULL AS VARCHAR) AS kind, "
                      "CAST(NULL AS VARCHAR) AS value, CAST(NULL AS BIGINT) AS rank, "
                      "CAST(NULL AS VARCHAR) AS phone_type WHERE false", e["contacts"])
        else:
            self.copy("SELECT " + ", ".join(f"CAST(NULL AS VARCHAR) AS {c}" for c in
                      ["source_business_id", "name", "street", "city", "state", "zip5", "county", "dma",
                       "cbsa", "website", "industry", "employee_range"]) + " WHERE false", e["main"])
            self.copy("SELECT CAST(NULL AS VARCHAR) AS source_business_id, CAST(NULL AS VARCHAR) AS kind, "
                      "CAST(NULL AS VARCHAR) AS value, CAST(NULL AS BIGINT) AS rank WHERE false", e["contacts"])
        self.copy(f"SELECT CAST(NULL AS VARCHAR) AS {e['id']}, CAST(NULL AS VARCHAR) AS trait_code WHERE false", e["traits"])
        self.copy("SELECT " + ", ".join(f"CAST(NULL AS VARCHAR) AS {c}" for c in
                  ["trait_code", "domain", "name", "value", "label", "description", "sensitive_category"])
                  + " WHERE false", e["catalog"])
        self.report["notes"].append(f"no {kind} table in the layout: {e['main']} and its files are empty")

    # ------------------------------------------------------------------ run
    def run(self, snapshot_id=None, snapshot_date=None):
        os.makedirs(self.out, exist_ok=True)
        if os.listdir(self.out):
            raise LayoutError(f"{self.out} is not empty")
        for kind in ("person", "business"):
            ent = self.layout.get(kind)
            if not ent:
                self.empty_entity(kind)
                continue
            self.records(kind, ent)
            self.contacts(kind, ent)
            self.traits(kind, ent)
        self.copy("SELECT CAST(NULL AS VARCHAR) AS source_business_id, CAST(NULL AS VARCHAR) AS source_person_id "
                  "WHERE false", "employment.parquet")
        sup = self.layout.get("suppression")
        if sup:
            self.need(sup["table"], sup["kind"], sup["value"])
            self.copy(f"SELECT lower({_text(ident(sup['kind']))}) AS kind, {_text(ident(sup['value']))} AS value "
                      f"FROM {self.table(sup['table'])} WHERE {_text(ident(sup['value']))} IS NOT NULL",
                      "suppression.parquet")
        else:
            self.copy("SELECT CAST(NULL AS VARCHAR) AS kind, CAST(NULL AS VARCHAR) AS value WHERE false",
                      "suppression.parquet")
            self.report["notes"].append("no suppression table in the layout: suppression.parquet is empty")
        if self.layout.get("person") and self.layout.get("business"):
            self.report["notes"].append("no person-to-business links: 'People at businesses' will be empty")
        src = {}
        mpath = os.path.join(self.raw, "manifest.json")
        if os.path.exists(mpath):
            with open(mpath) as f:
                src = json.load(f)
        manifest = {
            "snapshot_id": snapshot_id or src.get("snapshot_id"),
            "snapshot_date": snapshot_date or src.get("snapshot_date"),
            "row_counts": dict(sorted(self.counts.items())),
            "reshaped_from_wide": True,
        }
        if not manifest["snapshot_id"] or not manifest["snapshot_date"]:
            raise LayoutError("no snapshot_id/snapshot_date: give --snapshot-id and --snapshot-date "
                              "(or put them in the wide delivery's manifest.json)")
        if src.get("synthetic") is True:
            manifest["synthetic"] = True
        with open(os.path.join(self.out, "manifest.json"), "w") as f:
            json.dump(manifest, f, indent=2)
        self.report["row_counts"] = manifest["row_counts"]
        return manifest


def load_layout(path):
    with open(path, encoding="utf-8") as f:
        layout = yaml.safe_load(f) or {}
    unknown = set(layout) - {"max_values", "person", "business", "suppression", "unused_tables"}
    if unknown:
        raise LayoutError(f"{os.path.basename(path)}: unknown sections {sorted(unknown)}")
    for kind in ("person", "business"):
        ent = layout.get(kind)
        if ent and not (ent.get("table") and ent.get("id")):
            raise LayoutError(f"{kind}: needs table and id")
        for c, s in ((ent or {}).get("traits") or {}).items():
            if str(s.get("sensitive") or "").upper() == "REVIEW":
                raise LayoutError(f"{kind}.traits.{c}: sensitive is still REVIEW; set a category "
                                  "from compliance.yaml or remove the line")
    return layout


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--raw", required=True, help="the wide delivery folder")
    ap.add_argument("--layout", required=True, help="layout.yaml (build/suggest_layout.py, checked)")
    ap.add_argument("--out", required=True, help="empty folder for the raw-format delivery")
    ap.add_argument("--snapshot-id")
    ap.add_argument("--snapshot-date", help="YYYY-MM-DD")
    ap.add_argument("--memory-limit", help="DuckDB memory limit, e.g. 20GB")
    ap.add_argument("--work", help="folder for DuckDB spill files (default: <out>.reshape-tmp, removed after)")
    ap.add_argument("--report", help="write the counts-only report here (JSON)")
    a = ap.parse_args(argv)
    if a.snapshot_date:
        dt.date.fromisoformat(a.snapshot_date)
    try:
        r = Reshaper(a.raw, load_layout(a.layout), a.out, memory_limit=a.memory_limit, work=a.work)
        try:
            manifest = r.run(a.snapshot_id, a.snapshot_date)
        finally:
            r.con.close()
            if not a.work:
                shutil.rmtree(r.work, ignore_errors=True)
    except LayoutError as e:
        sys.exit(f"reshape: {e}")
    if a.report:
        with open(a.report, "w") as f:
            json.dump(r.report, f, indent=2)
    for name, n in manifest["row_counts"].items():
        print(f"{name:34s} {n:>14,}")
    for note in r.report["notes"]:
        print("note:", note)
    cut = {k: v for k, v in r.report["traits"].items() if v.get("left_out_values")}
    for k, v in cut.items():
        print(f"note: {k}: kept the {v['traits']} most common values; "
              f"{v['left_out_values']} rarer values ({v['left_out_rows']} rows) left out")
    print(f"next: python build/check_delivery.py --raw {a.out}")


if __name__ == "__main__":
    main()
