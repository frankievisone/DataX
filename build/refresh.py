"""Refresh a drive with a new delivery, keeping everything people did in the app.

    AUD_PASSPHRASE=... python build/refresh.py --old /Volumes/DATAX/AUDIENCE --raw ~/build/raw \\
        --out ~/build/AUDIENCE [--report ~/build/refresh-report.json] [pipeline options...]

1. Opens the current drive (--old, read only) with the passphrase.
2. Builds a new drive from the new delivery (build/pipeline.py, same options, same
   passphrase) into --out.
3. Carries over:
   - every opt-out request, applied again to the new data by email, phone or name, so it
     also removes new records with that identifier; requests that match nobody today stay
     on file. The original request dates are kept.
   - saved audiences (any whose traits no longer exist are listed in the report)
   - the export history (logs/exports.log)
4. Writes a change report: people and businesses added and removed, traits added,
   removed, grown and shrunk, opt-outs carried. Counts and trait names only, never a
   record, so the report is safe to share.

The old drive is never changed. Run on the build machine, like the first build
(docs/real-data-runbook.md, "Refreshing the data").
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "engine"))
import pipeline  # noqa: E402
from audience_engine.crypto import load_keyinfo, unlock_keys  # noqa: E402
from audience_engine.query import ExpressionError, Ref, parse  # noqa: E402
from audience_engine.store import AudienceStore, normalize  # noqa: E402


class RefreshError(Exception):
    pass


def name_parts(entry):
    """[first, last, zip5] of a name opt-out. Older entries kept only "First Last 12345":
    then the first word is the first name and the rest the last name."""
    if entry.get("name_parts"):
        return list(entry["name_parts"])
    words = entry["value"].split()
    if len(words) < 3:
        return None
    return [words[0], " ".join(words[1:-1]), words[-1]]


def reapply_optouts(store, old_entries):
    """New opt-out entries for `store` from the old drive's entries. One request per
    (entity, kind, value); its earliest date is kept."""
    requests = {}
    for e in old_entries:
        k = (e["entity"], e["kind"], e["value"])
        if k not in requests or e["added_at"] < requests[k]["added_at"]:
            requests[k] = e
    out, unmatched_before, matched_now = [], 0, 0
    for (entity, kind, value), e in requests.items():
        if kind in ("email", "phone"):
            table, key = (("aud.contacts", "person_key") if entity == "person"
                          else ("aud.business_contacts", "business_key"))
            keys = [r[0] for r in store.con.execute(
                f"SELECT DISTINCT {key} FROM {table} WHERE kind = ? AND value = ? ORDER BY 1",
                [kind, normalize(kind, value)]).fetchall()]
            extra = {}
        elif kind == "name":
            parts = name_parts(e)
            if parts is None:
                keys, extra = [], {}
            else:
                first, last, zip5 = parts
                keys = [r[0] for r in store.con.execute(
                    """SELECT person_key FROM aud.people WHERE lower(first_name) = lower(?)
                       AND lower(last_name) = lower(?) AND zip5 = ? ORDER BY person_key""",
                    [first, last, zip5]).fetchall()]
                extra = {"name_parts": parts}
        else:
            raise RefreshError(f"unknown opt-out kind {kind!r} on the old drive")
        base = {"entity": entity, "kind": kind, "value": value, "added_at": e["added_at"], **extra}
        out += [{**base, "key": int(k)} for k in keys] or [{**base, "key": -1}]
        matched_now += len(keys)
    unmatched_before = sum(1 for e in requests.values() if e["key"] < 0)
    return out, {"requests": len(requests), "requests_matching_nobody_before": unmatched_before,
                 "records_opted_out_now": len({(e["entity"], e["key"]) for e in out if e["key"] >= 0}),
                 "requests_matching_nobody_now": sum(1 for e in out if e["key"] < 0)}


def refs(node):
    if isinstance(node, Ref):
        return [node.code]
    kids = getattr(node, "children", None) or [getattr(node, "child", None)]
    return [c for k in kids if k is not None for c in refs(k)]


def check_saved(store, saved):
    """Saved audiences whose traits are missing from the new data: {name: [codes]}."""
    problems = {}
    for s in saved:
        missing = []
        for expr, entity in ((s.get("expr"), s["entity"]), (s.get("employer_expr"), "business")):
            if not expr:
                continue
            try:
                codes = refs(parse(expr))
            except ExpressionError:
                missing.append("(expression no longer reads)")
                continue
            missing += [c for c in codes if c not in store.index[entity].by_code]
        if missing:
            problems[s["name"]] = sorted(set(missing))
    return problems


def trait_sizes(con, schema, table):
    return {code: (size, label, domain) for code, size, label, domain in con.execute(
        f"SELECT trait_code, size, label, domain FROM {schema}.{table}").fetchall()}


def change_report(store, old_root, passphrase, top=25):
    """Counts-only comparison of the new drive (store) with the old drive."""
    keys = unlock_keys(passphrase, load_keyinfo(os.path.join(old_root, "data", "keyinfo.json")))
    db = os.path.join(old_root, "data", "audience.duckdb").replace("'", "''")
    con = store.con
    con.execute(f"ATTACH '{db}' AS old (ENCRYPTION_KEY '{keys.db_key_hex}', READ_ONLY)")
    try:
        rep = {}
        for entity, table, idcol in (("people", "people", "source_person_id"),
                                     ("businesses", "businesses", "source_business_id")):
            old_n = con.execute(f"SELECT count(*) FROM old.{table}").fetchone()[0]
            new_n = con.execute(f"SELECT count(*) FROM aud.{table}").fetchone()[0]
            added = con.execute(f"SELECT count(*) FROM aud.{table} n ANTI JOIN old.{table} o USING ({idcol})").fetchone()[0]
            removed = con.execute(f"SELECT count(*) FROM old.{table} o ANTI JOIN aud.{table} n USING ({idcol})").fetchone()[0]
            rep[entity] = {"before": old_n, "after": new_n, "added": added, "removed": removed}
        for entity, table in (("person_traits", "traits"), ("business_traits", "business_traits")):
            a_all, b_all = trait_sizes(con, "old", table), trait_sizes(con, "aud", table)
            # Places (geo.*) follow the people; reported as counts so they don't swamp the traits.
            geo = {"added": len([c for c in b_all.keys() - a_all.keys() if b_all[c][2] == "geo"]),
                   "removed": len([c for c in a_all.keys() - b_all.keys() if a_all[c][2] == "geo"])}
            a = {c: v for c, v in a_all.items() if v[2] != "geo"}
            b = {c: v for c, v in b_all.items() if v[2] != "geo"}
            changes = []
            for code in a.keys() & b.keys():
                before, after = a[code][0], b[code][0]
                if before != after:
                    changes.append({"trait": code, "label": b[code][1], "before": before, "after": after,
                                    "change_pct": round(100.0 * (after - before) / before, 1) if before else None})
            changes.sort(key=lambda c: (-abs(c["after"] - c["before"]), c["trait"]))
            rep[entity] = {
                "before": len(a), "after": len(b),
                "added": sorted(b.keys() - a.keys()), "removed": sorted(a.keys() - b.keys()),
                "changed": len(changes), "largest_changes": changes[:top], "places": geo,
            }
        meta = dict(con.execute("SELECT key, value FROM old.meta").fetchall())
        rep["old_build"] = {k: json.loads(meta[k]) for k in ("build_date", "snapshot_id") if k in meta}
        return rep
    finally:
        con.execute("DETACH old")


def refresh(old, raw, out, passphrase, pipeline_args=(), report_path=None, log=print):
    old, out = os.path.abspath(old), os.path.abspath(out)
    if old == out:
        raise RefreshError("--out must be a new folder, not the drive being refreshed")
    t0 = time.time()
    log("Opening the current drive...")
    s = AudienceStore.open(old, passphrase)
    try:
        old_optouts = list(s.optouts.entries)
        old_saved = list(s.saved.entries)
        old_presets = list(s.presets.entries)
        warnings = s.warnings()
    finally:
        s.close()
    if warnings:
        raise RefreshError("The current drive has problems to sort out first:\n  " + "\n  ".join(warnings))
    old_logs = [os.path.join(old, "logs", n) for n in ("exports.log", "optouts.log")]
    leftover_exports = [f for f in os.listdir(os.path.join(old, "exports"))] if os.path.isdir(
        os.path.join(old, "exports")) else []

    log("Building the new drive...")
    os.environ["AUD_PASSPHRASE"] = passphrase
    pipeline.main(["--raw", raw, "--out", out, *pipeline_args])

    log("Carrying over opt-outs, saved views, export presets and the logs...")
    s = AudienceStore.open(out, passphrase)
    try:
        entries, optout_stats = reapply_optouts(s, old_optouts)
        s.optouts.entries = entries
        s.optouts.save()
        s.saved.entries = old_saved
        if old_saved:
            s.saved.save()
        s.presets.entries = old_presets
        if old_presets:
            s.presets.save()
        saved_problems = check_saved(s, old_saved)
        for old_log in old_logs:
            if os.path.exists(old_log):
                os.makedirs(os.path.join(out, "logs"), exist_ok=True)
                with open(old_log, "rb") as f, open(os.path.join(out, "logs", os.path.basename(old_log)), "ab") as g:
                    g.write(f.read())
        report = {
            "refreshed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "seconds": round(time.time() - t0, 1),
            **change_report(s, old, passphrase),
            "opt_outs": optout_stats,
            "saved_audiences": {"carried": len(old_saved), "with_missing_traits": saved_problems},
            "export_presets": {"carried": len(old_presets)},
            "exports_left_on_old_drive": len(leftover_exports),
        }
    finally:
        s.close()
    if report_path:
        with open(report_path, "w") as f:
            json.dump(report, f, indent=2)
    return report


def print_report(r):
    p, b = r["people"], r["businesses"]
    print(f"\nPeople      {p['before']:>14,} -> {p['after']:>14,}   (+{p['added']:,} new, -{p['removed']:,} gone)")
    print(f"Businesses  {b['before']:>14,} -> {b['after']:>14,}   (+{b['added']:,} new, -{b['removed']:,} gone)")
    for k, name in (("person_traits", "Person traits"), ("business_traits", "Business traits")):
        t = r[k]
        print(f"{name}: {t['before']:,} -> {t['after']:,}; {len(t['added'])} new, "
              f"{len(t['removed'])} removed, {t['changed']:,} changed size")
        for c in t["largest_changes"][:10]:
            pct = f"{c['change_pct']:+.1f}%" if c["change_pct"] is not None else ""
            print(f"    {c['label'][:50]:50} {c['before']:>12,} -> {c['after']:>12,} {pct}")
        if t["removed"]:
            print(f"    removed: {', '.join(t['removed'][:10])}{' ...' if len(t['removed']) > 10 else ''}")
        if t["places"]["added"] or t["places"]["removed"]:
            print(f"    places: {t['places']['added']:,} new, {t['places']['removed']:,} no longer have anyone")
    o = r["opt_outs"]
    print(f"Opt-outs: {o['requests']:,} requests carried over; {o['records_opted_out_now']:,} records "
          f"opted out in the new data; {o['requests_matching_nobody_now']:,} match nobody (kept on file)")
    sa = r["saved_audiences"]
    print(f"Saved audiences: {sa['carried']} carried over")
    if r.get("export_presets", {}).get("carried"):
        print(f"Export presets: {r['export_presets']['carried']} carried over")
    for name, codes in sa["with_missing_traits"].items():
        print(f"    '{name}' uses traits that are gone: {', '.join(codes)}")
    if r["exports_left_on_old_drive"]:
        print(f"Note: {r['exports_left_on_old_drive']} export file(s) are still in exports/ on the old "
              "drive. They are not copied; delete them once used.")


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--old", required=True, help="the current drive's AUDIENCE folder (read only)")
    ap.add_argument("--raw", required=True, help="the new delivery")
    ap.add_argument("--out", required=True, help="new AUDIENCE folder to build")
    ap.add_argument("--report", default=None, help="also write the change report as JSON")
    a, rest = ap.parse_known_args(argv)
    pw = os.environ.get("AUD_PASSPHRASE")
    if not pw:
        import getpass
        pw = getpass.getpass("Passphrase of the current drive (the new drive uses the same): ")
    try:
        r = refresh(a.old, a.raw, a.out, pw, rest, a.report)
    except (RefreshError, pipeline.BuildError) as e:
        print(f"Refresh stopped: {e}", file=sys.stderr)
        return 1
    print_report(r)
    print(f"\nDone. Next: run build/verify_drive.py on {a.out}, copy it to the drive (docs/real-data-runbook.md).")
    return 0


if __name__ == "__main__":
    sys.exit(main())
