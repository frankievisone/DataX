"""Apply a partial delivery (only what changed) to an existing drive.

    AUD_PASSPHRASE=... python build/update.py --old /Volumes/DATAX/AUDIENCE --delta ~/build/delta \\
        --out ~/build/AUDIENCE [--mapping mapping.yaml] [--report report.json] [pipeline options...]

A partial delivery (docs/raw-format.md, "Partial updates") has the same tables as a full
one, every table optional, plus `deletes.parquet`:

- a new or changed person or business is sent **in full**: its row, all its contacts, all
  its traits and all its employment links. What was on the drive for it is replaced.
- `deletes.parquet` (`entity`, `source_id`) removes people (`person`), businesses
  (`business`) and traits (`person_trait`, `business_trait`, by trait_code).
- catalog rows add traits or replace them (same trait_code).
- `suppression.parquet` adds to the suppression list; earlier lists stay in force.

How: the current drive is read back into a delivery in our own format (people, contacts,
traits from the bitmaps, catalogs, employment, the suppression list as hashes), the changes
are merged into it, and build/refresh.py builds a new drive from the result with every
check and compliance rule of a full build, carrying opt-outs, saved audiences and the export
history over, with the same change report. The merged files live only in --merge-dir (default:
next to --out, on the build disk) and are deleted at the end, whatever happens.

What only a full delivery brings back: people the drive never had (under 18 at the last
build, suppressed), and sensitive traits withheld under the rules of that build. Run a full
refresh (build/refresh.py) now and then, and whenever compliance.yaml loosens.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "engine"))
import pipeline  # noqa: E402
import refresh  # noqa: E402
from raw_files import INTEGER_COLUMNS, Delivery, MappingError, sql_literal  # noqa: E402
from audience_engine.store import AudienceStore, UnlockError  # noqa: E402

DELETES = "deletes.parquet"
DELETE_ENTITIES = ("person", "business", "person_trait", "business_trait")
TABLES = {**pipeline.RAW_FILES, DELETES: ["entity", "source_id"]}

# Per entity: (people table on the drive, id, contacts table, contact columns, raw names)
ENTITIES = {
    "person": dict(rows="people", key="person_key", id="source_person_id", contacts="contacts",
                   raw="people.parquet", raw_contacts="person_contacts.parquet",
                   raw_traits="person_traits.parquet", catalog="trait_catalog_person.parquet",
                   traits="traits", bitmaps="trait_bitmaps", trait_delete="person_trait"),
    "business": dict(rows="businesses", key="business_key", id="source_business_id",
                     contacts="business_contacts", raw="businesses.parquet",
                     raw_contacts="business_contacts.parquet", raw_traits="business_traits.parquet",
                     catalog="trait_catalog_business.parquet", traits="business_traits",
                     bitmaps="business_bitmaps", trait_delete="business_trait"),
}
CATALOG = ["trait_code", "domain", "name", "value", "label", "description", "sensitive_category"]


class UpdateError(Exception):
    pass


def stem(name):
    return name.split(".")[0]


def typed(cols, alias=""):
    """Every column as text, except the whole-number ones, so old and new rows line up."""
    a = f"{alias}." if alias else ""
    return ", ".join(f"CAST({a}{c} AS {'BIGINT' if c in INTEGER_COLUMNS else 'VARCHAR'}) AS {c}"
                     for c in cols)


def scalar(con, sql, params=None):
    return con.execute(sql, params or []).fetchone()[0]


def ids(con, sql):
    return [r[0] for r in con.execute(sql).fetchall()]


def load_delta(con, delta_dir, mapping_path):
    """Views d_<table> over the delta's tables (empty where a table isn't sent). Returns
    the manifest and which tables were sent."""
    mf = os.path.join(delta_dir, "manifest.json")
    if not os.path.isfile(mf):
        raise UpdateError(f"{delta_dir}: no manifest.json")
    with open(mf) as f:
        manifest = json.load(f)
    if not manifest.get("delta"):
        raise UpdateError('manifest.json does not say "delta": true. A full delivery replaces the '
                          "drive: use build/refresh.py for it.")
    try:
        d = Delivery(delta_dir, mapping_path, con=con, required=TABLES)
        sent = []
        for name, cols in TABLES.items():
            files, shown = d.locate(name)
            view = f"d_{stem(name)}"
            if files is None:
                con.execute(f"CREATE OR REPLACE TEMP VIEW {view} AS SELECT "
                            + ", ".join(f"CAST(NULL AS {'BIGINT' if c in INTEGER_COLUMNS else 'VARCHAR'}) AS {c}"
                                        for c in cols) + " WHERE FALSE")
                continue
            bad = d.missing_mapped(name)
            if bad:
                raise UpdateError(f"{shown}: the mapping names columns it doesn't have: {bad}")
            src = d.sql(name)
            have = [r[0] for r in con.execute(f"DESCRIBE SELECT * FROM {src}").fetchall()]
            missing = [c for c in cols if c not in have]
            if missing:
                raise UpdateError(f"{shown} is missing columns: {missing}")
            con.execute(f"CREATE OR REPLACE TEMP VIEW {view} AS SELECT {typed(cols)} FROM {src}")
            sent.append(name)
            counts = manifest.get("row_counts", {})
            n = scalar(con, f"SELECT count(*) FROM {view}")
            if name in counts and int(counts[name]) != n:
                raise UpdateError(f"{name}: manifest says {int(counts[name]):,} rows, file has {n:,}")
    except MappingError as e:
        raise UpdateError(str(e)) from None
    except Exception as e:  # unreadable file: say which delivery it came from
        if isinstance(e, UpdateError):
            raise
        raise UpdateError(f"Could not read the partial delivery: {e}") from None
    return manifest, sent


def check_delta(con):
    """Rules a partial delivery must follow; each would quietly lose or mix up data."""
    problems = []
    bad = ids(con, f"""SELECT DISTINCT coalesce(entity, '(empty)') FROM d_deletes
                       WHERE entity IS NULL OR entity NOT IN {tuple(DELETE_ENTITIES)}""")
    if bad:
        problems.append(f"deletes.parquet: unknown entity {', '.join(bad)} "
                        f"(use {', '.join(DELETE_ENTITIES)})")
    n = scalar(con, "SELECT count(*) FROM d_deletes WHERE source_id IS NULL OR source_id = ''")
    if n:
        problems.append(f"deletes.parquet: {n:,} rows without a source_id")
    for entity, e in ENTITIES.items():
        rows, idc = f"d_{stem(e['raw'])}", e["id"]
        n = scalar(con, f"SELECT count(*) - count(DISTINCT {idc}) FROM {rows}")
        if n:
            problems.append(f"{e['raw']}: {n:,} duplicate {idc} values")
        n = scalar(con, f"SELECT count(*) FROM {rows} WHERE {idc} IS NULL OR {idc} = ''")
        if n:
            problems.append(f"{e['raw']}: {n:,} rows without a {idc}")
        for part in ("raw_contacts", "raw_traits"):
            t = f"d_{stem(e[part])}"
            n = scalar(con, f"SELECT count(DISTINCT {idc}) FROM {t} WHERE {idc} NOT IN (SELECT {idc} FROM {rows})")
            if n:
                problems.append(f"{e[part]}: rows for {n:,} {entity} IDs that aren't in {e['raw']}. "
                                f"A changed {entity} is sent in full: send its {e['raw']} row too.")
        n = scalar(con, f"""SELECT count(*) FROM {rows} WHERE {idc} IN
                           (SELECT source_id FROM d_deletes WHERE entity = '{entity}')""")
        if n:
            problems.append(f"{n:,} {entity} IDs are both sent and deleted")
        cat = f"d_{stem(e['catalog'])}"
        n = scalar(con, f"SELECT count(*) - count(DISTINCT trait_code) FROM {cat}")
        if n:
            problems.append(f"{e['catalog']}: {n:,} duplicate trait_code values")
        n = scalar(con, f"SELECT count(*) FROM {cat} WHERE domain = 'geo' OR trait_code LIKE 'geo.%'")
        if n:
            problems.append(f"{e['catalog']}: {n:,} traits in the reserved geo domain")
    n = scalar(con, """SELECT count(*) FROM d_employment
        WHERE source_person_id NOT IN (SELECT source_person_id FROM d_people)
          AND source_business_id NOT IN (SELECT source_business_id FROM d_businesses)""")
    if n:
        problems.append(f"employment.parquet: {n:,} links whose person and business are both unchanged. "
                        "Links are replaced for the people and businesses in the delivery: send the "
                        "person or the business with them.")
    if problems:
        raise UpdateError("The partial delivery can't be applied:\n  " + "\n  ".join(problems))


def made_by_build(con):
    """SQL: traits the build makes itself (places, and age, gender, ... from the records). They
    are not read back from the drive: the new build makes them again, for its own year."""
    row = con.execute("SELECT value FROM aud.meta WHERE key = 'record_traits'").fetchone()
    names = "".join(", " + sql_literal(x) for x in (json.loads(row[0]) if row else []))
    return f"(domain = 'geo' OR concat(domain, '.', name) IN (''{names}))"


def write_memberships(con, e, keep_codes_sql, path):
    """The drive's (source id, trait_code) memberships for delivered (non-place) traits, from
    the bitmaps, to Parquet. The person_key -> source id join happens in DuckDB."""
    import pyarrow as pa
    import pyarrow.parquet as pq
    from pyroaring import BitMap

    tmp = path + ".keys.parquet"
    schema = pa.schema([("trait_id", pa.int32()), ("k", pa.int64())])
    keep = ids(con, f"""SELECT trait_id FROM aud.{e['traits']}
                        WHERE NOT {made_by_build(con)} AND trait_code IN ({keep_codes_sql})""")
    cur = con.cursor()  # (a cursor doesn't see the connection's temp views, hence the id list)
    cur.execute(f"""SELECT trait_id, bitmap FROM aud.{e['bitmaps']}
                    WHERE trait_id IN (SELECT unnest(?::INTEGER[])) ORDER BY trait_id""", [keep])
    with pq.ParquetWriter(tmp, schema) as w:
        while True:
            rows = cur.fetchmany(64)
            if not rows:
                break
            for tid, blob in rows:
                keys = pa.array(BitMap.deserialize(blob).to_array(), type=pa.int64()) if blob else pa.array([], pa.int64())
                if len(keys):
                    w.write_table(pa.table({"trait_id": pa.array([tid] * len(keys), pa.int32()), "k": keys},
                                           schema=schema))
    cur.close()
    return tmp


def merge(con, work, delta_manifest, old_meta):
    """Write the merged delivery (our own format) into `work`. Returns counts of what changed."""
    q = sql_literal
    stats = {}
    deleted = {ent: f"(SELECT source_id FROM d_deletes WHERE entity = '{ent}')" for ent in DELETE_ENTITIES}

    def copy(name, sql):
        con.execute(f"COPY ({sql}) TO {q(os.path.join(work, name))} (FORMAT parquet)")
        return scalar(con, f"SELECT count(*) FROM read_parquet({q(os.path.join(work, name))})")

    counts = {}
    for entity, e in ENTITIES.items():
        idc, rows = e["id"], f"d_{stem(e['raw'])}"
        # Records whose drive copy goes: changed (sent again) or deleted.
        con.execute(f"""CREATE OR REPLACE TEMP TABLE drop_{entity} AS
            SELECT {idc} AS id FROM {rows} UNION SELECT source_id FROM d_deletes WHERE entity = '{entity}'""")
        sent = scalar(con, f"SELECT count(*) FROM {rows}")
        existing = scalar(con, f"SELECT count(*) FROM {rows} WHERE {idc} IN (SELECT {idc} FROM aud.{e['rows']})")
        gone = scalar(con, f"SELECT count(*) FROM aud.{e['rows']} WHERE {idc} IN {deleted[entity]}")
        stats[entity] = {"sent": sent, "replaced": existing, "new_or_not_on_drive": sent - existing,
                         "delete_requests": scalar(con, f"SELECT count(*) FROM {deleted[entity]}"),
                         "deleted_from_drive": gone}
        cols = pipeline.RAW_FILES[e["raw"]]
        keep = f"{idc} NOT IN (SELECT id FROM drop_{entity})"
        counts[e["raw"]] = copy(e["raw"], f"""
            SELECT {typed(cols)} FROM aud.{e['rows']} WHERE {keep}
            UNION ALL SELECT {', '.join(cols)} FROM {rows}""")
        ccols = pipeline.RAW_FILES[e["raw_contacts"]]
        old_c = ", ".join(f"r.{idc}" if c == idc else f"c.{c}" for c in ccols)
        counts[e["raw_contacts"]] = copy(e["raw_contacts"], f"""
            SELECT {typed(ccols, 'x')} FROM (SELECT {old_c} FROM aud.{e['contacts']} c
                JOIN aud.{e['rows']} r USING ({e['key']}) WHERE r.{keep}) x
            UNION ALL SELECT {', '.join(ccols)} FROM d_{stem(e['raw_contacts'])}""")
        # Catalog: the drive's delivered traits, replaced or deleted by the delta's.
        dcat = f"d_{stem(e['catalog'])}"
        changed_sensitivity = ids(con, f"""SELECT d.trait_code FROM {dcat} d JOIN aud.{e['traits']} t USING (trait_code)
            WHERE t.sensitive_category IS NOT NULL AND d.sensitive_category IS DISTINCT FROM t.sensitive_category""")
        if changed_sensitivity:
            raise UpdateError("These traits' sensitive_category changes, so people withheld under the old "
                              "category would stay missing: " + ", ".join(changed_sensitivity[:10])
                              + ". Do a full refresh (build/refresh.py) with a full delivery instead.")
        gone_codes = deleted[e["trait_delete"]]
        stats[entity + "_traits"] = {
            "catalog_rows_sent": scalar(con, f"SELECT count(*) FROM {dcat}"),
            "replaced": scalar(con, f"SELECT count(*) FROM {dcat} WHERE trait_code IN (SELECT trait_code FROM aud.{e['traits']})"),
            "deleted": scalar(con, f"SELECT count(*) FROM aud.{e['traits']} WHERE NOT {made_by_build(con)} AND trait_code IN {gone_codes}")}
        counts[e["catalog"]] = copy(e["catalog"], f"""
            SELECT {typed(CATALOG)} FROM aud.{e['traits']}
            WHERE NOT {made_by_build(con)} AND trait_code NOT IN (SELECT trait_code FROM {dcat}) AND trait_code NOT IN {gone_codes}
            UNION ALL SELECT {', '.join(CATALOG)} FROM {dcat}""")
        keep_codes = (f"SELECT trait_code FROM aud.{e['traits']} WHERE trait_code NOT IN {gone_codes}")
        keys = write_memberships(con, e, keep_codes, os.path.join(work, e["raw_traits"]))
        counts[e["raw_traits"]] = copy(e["raw_traits"], f"""
            SELECT CAST(r.{idc} AS VARCHAR) AS {idc}, CAST(t.trait_code AS VARCHAR) AS trait_code
            FROM read_parquet({q(keys)}) m
            JOIN aud.{e['traits']} t ON t.trait_id = m.trait_id
            JOIN aud.{e['rows']} r ON r.{e['key']} = m.k
            WHERE r.{keep}
            UNION ALL SELECT {idc}, trait_code FROM d_{stem(e['raw_traits'])}
                WHERE trait_code NOT IN {gone_codes}""")
        os.remove(keys)

    # Employment: links of every person and business in the delta are replaced by the delta's.
    counts["employment.parquet"] = copy("employment.parquet", """
        SELECT CAST(b.source_business_id AS VARCHAR) AS source_business_id,
               CAST(p.source_person_id AS VARCHAR) AS source_person_id
        FROM aud.employment x JOIN aud.businesses b USING (business_key) JOIN aud.people p USING (person_key)
        WHERE p.source_person_id NOT IN (SELECT id FROM drop_person)
          AND b.source_business_id NOT IN (SELECT id FROM drop_business)
        UNION ALL SELECT source_business_id, source_person_id FROM d_employment""")
    counts["suppression.parquet"] = copy("suppression.parquet", "SELECT kind, value FROM d_suppression")
    stats["suppression_added"] = counts["suppression.parquet"]
    copy(pipeline.SUPPRESSION_HASHES, "SELECT kind, hash FROM aud.suppression_hashes")

    manifest = {
        "snapshot_id": delta_manifest.get("snapshot_id"),
        "snapshot_date": delta_manifest.get("snapshot_date"),
        # Synthetic only if both the drive and the delta are.
        "synthetic": bool(old_meta.get("synthetic")) and bool(delta_manifest.get("synthetic")),
        "row_counts": counts,
        "partial_update": {"base_snapshot": old_meta.get("snapshot_id"),
                           "delta_snapshot": delta_manifest.get("snapshot_id")},
    }
    with open(os.path.join(work, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=2)
    return stats


def update(old, delta, out, passphrase, pipeline_args=(), report_path=None, mapping=None,
           work=None, log=print):
    old, out = os.path.abspath(old), os.path.abspath(out)
    if old == out:
        raise UpdateError("--out must be a new folder, not the drive being updated")
    work = os.path.abspath(work or out.rstrip(os.sep) + ".update-work")
    if os.path.exists(work):
        raise UpdateError(f"{work} already exists: remove it (it may hold data from a stopped update)")
    if "--mapping" in pipeline_args:
        raise UpdateError("--mapping goes to update.py itself (it applies to the partial delivery)")
    try:
        log("Reading the current drive and the partial delivery...")
        try:
            s = AudienceStore.open(old, passphrase)
        except UnlockError as e:
            raise UpdateError(str(e)) from None
        try:
            if s.warnings():
                raise UpdateError("The current drive has problems to sort out first:\n  "
                                  + "\n  ".join(s.warnings()))
            has_hashes = scalar(s.con, """SELECT count(*) FROM duckdb_tables()
                WHERE database_name = 'aud' AND table_name = 'suppression_hashes'""")
            if not has_hashes:
                raise UpdateError("This drive was built before partial updates existed, so it doesn't "
                                  "keep the suppression list. Do one full refresh (build/refresh.py); "
                                  "partial updates work from then on.")
            delta_manifest, sent = load_delta(s.con, delta, mapping)
            check_delta(s.con)
            os.makedirs(work)
            stats = merge(s.con, work, delta_manifest, s.meta)
            model = None
            models = os.path.join(old, "data", "models")
            if os.path.isdir(models) and os.listdir(models):
                model = os.path.join(models, sorted(os.listdir(models))[0])
        finally:
            s.close()
        args = list(pipeline_args)
        if model and "--model" not in args:
            args += ["--model", model]   # keep plain-words search as it was
        report = refresh.refresh(old, work, out, passphrase, args, None, log)
        report["partial_update"] = {"tables_sent": sent, **stats}
        if report_path:
            with open(report_path, "w") as f:
                json.dump(report, f, indent=2)
        return report
    finally:
        shutil.rmtree(work, ignore_errors=True)


def print_stats(r):
    u = r["partial_update"]
    print("\nPartial update:")
    for ent, name in (("person", "People"), ("business", "Businesses")):
        x = u[ent]
        print(f"  {name}: {x['sent']:,} sent ({x['replaced']:,} replaced, {x['new_or_not_on_drive']:,} new), "
              f"{x['deleted_from_drive']:,} deleted")
        t = u[ent + "_traits"]
        print(f"  {name[:-1] if ent == 'person' else 'Business'} traits: {t['catalog_rows_sent']:,} catalog rows sent "
              f"({t['replaced']:,} replaced), {t['deleted']:,} deleted")
    print(f"  Suppression: {u['suppression_added']:,} identifiers added")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--old", required=True, help="the current drive's AUDIENCE folder (read only)")
    ap.add_argument("--delta", required=True, help="the partial delivery")
    ap.add_argument("--out", required=True, help="new AUDIENCE folder to build")
    ap.add_argument("--mapping", default=None, help="column mapping for the partial delivery")
    ap.add_argument("--merge-dir", default=None,
                    help="folder for the merged files (default: next to --out; deleted at the end)")
    ap.add_argument("--report", default=None, help="also write the change report as JSON")
    a, rest = ap.parse_known_args(argv)
    pw = os.environ.get("AUD_PASSPHRASE")
    if not pw:
        import getpass
        pw = getpass.getpass("Passphrase of the current drive (the new drive uses the same): ")
    try:
        r = update(a.old, a.delta, a.out, pw, rest, a.report, a.mapping, a.merge_dir)
    except (UpdateError, refresh.RefreshError, pipeline.BuildError) as e:
        print(f"Update stopped: {e}", file=sys.stderr)
        return 1
    refresh.print_report(r)
    print_stats(r)
    print(f"\nNew drive: {a.out}\nCheck it (python build/verify_drive.py {a.out}), try it in the app, "
          "then copy it to the SanDisk drive as in docs/real-data-runbook.md.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
