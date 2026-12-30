"""Command-line front end to the engine (for testing before the desktop app exists).

    export AUD_DRIVE=/Volumes/DATAX/AUDIENCE        # or pass --drive
    python -m audience_engine.cli info
    python -m audience_engine.cli traits "homeowners in ohio interested in solar"
    python -m audience_engine.cli count  --expr 'geo.state=OH AND household.is_home_owner=true'
    python -m audience_engine.cli preview --expr '...' --limit 20 [--sort last_name] [--reveal]
    python -m audience_engine.cli count  --expr 'employment.job_level=Director' --employer 'techstack.Salesforce'
    python -m audience_engine.cli count  --entity business --expr 'techstack.Salesforce AND geo.state=OH'
    python -m audience_engine.cli export --expr '...' --label "Ohio homeowners"
    python -m audience_engine.cli export --expr '...' --columns first_name,last_name,emails --max-identifiers 2
    python -m audience_engine.cli export --expr '...' --layout mailing --split-rows 50000
    python -m audience_engine.cli optout --email someone@example.com   (or --phone, --csv, --name First Last ZIP)
    python -m audience_engine.cli log    [--limit 20]
    python -m audience_engine.cli change-passphrase   (asks for the new one twice)

The passphrase comes from AUD_PASSPHRASE or a prompt.
"""
from __future__ import annotations

import argparse
import getpass
import json
import os
import sys
import time

from .store import Audience, AudienceStore, UnlockError


def table(rows, max_width=22):
    if not rows:
        print("(no rows)"); return
    cols = list(rows[0])
    def cell(v):
        s = "" if v is None else str(v)
        return s if len(s) <= max_width else s[: max_width - 1] + "…"
    widths = [max(len(c), *(len(cell(r[c])) for r in rows)) for c in cols]
    print("  ".join(c.ljust(w) for c, w in zip(cols, widths)))
    for r in rows:
        print("  ".join(cell(r[c]).ljust(w) for c, w in zip(cols, widths)))


def main(argv=None):
    ap = argparse.ArgumentParser(prog="audience", description="Offline audience search (CLI)")
    ap.add_argument("--drive", default=os.environ.get("AUD_DRIVE"), help="the AUDIENCE folder")
    ap.add_argument("--low-memory", action="store_true", help="force low-memory mode")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("info")
    t = sub.add_parser("traits"); t.add_argument("query"); t.add_argument("--entity", default="person")
    t.add_argument("--limit", type=int, default=15)
    for name in ("count", "preview", "export"):
        p = sub.add_parser(name)
        p.add_argument("--entity", default="person", choices=["person", "business"])
        p.add_argument("--expr", default=None)
        p.add_argument("--employer", default=None, help="employer traits (people only)")
        if name == "preview":
            p.add_argument("--limit", type=int, default=20); p.add_argument("--offset", type=int, default=0)
            p.add_argument("--sort"); p.add_argument("--desc", action="store_true")
            p.add_argument("--reveal", action="store_true", help="show full emails and phones")
        if name == "export":
            p.add_argument("--label", default="audience"); p.add_argument("--path")
            p.add_argument("--max-identifiers", type=int, default=3)
            p.add_argument("--columns", help="comma-separated: base columns, emails, phones, employer")
            p.add_argument("--layout", default="standard",
                           help="standard, emails, phones, mailing, meta or google (store.LAYOUTS)")
            p.add_argument("--split-rows", type=int, help="split into files of this many rows")
            p.add_argument("--no-data-sheet", action="store_true", help="don't write the data sheet")
    o = sub.add_parser("optout")
    o.add_argument("--entity", default="person", choices=["person", "business"])
    g = o.add_mutually_exclusive_group(required=True)
    g.add_argument("--email"); g.add_argument("--phone"); g.add_argument("--csv")
    g.add_argument("--name", nargs=3, metavar=("FIRST", "LAST", "ZIP"), help="person by name and ZIP")
    lg = sub.add_parser("log"); lg.add_argument("--limit", type=int, default=20)
    sub.add_parser("change-passphrase", help="give the drive a new passphrase (data is not rewritten)")
    a = ap.parse_args(argv)
    if not a.drive:
        ap.error("set --drive or AUD_DRIVE to the AUDIENCE folder")
    pw = os.environ.get("AUD_PASSPHRASE") or getpass.getpass("Passphrase: ")
    try:
        t0 = time.time()
        store = AudienceStore.open(a.drive, pw, low_memory=True if a.low_memory else None)
        print(f"[unlocked in {time.time() - t0:.1f}s]", file=sys.stderr)
    except UnlockError as e:
        print(f"Could not unlock: {e}", file=sys.stderr); return 1
    try:
        if a.cmd == "info":
            print(json.dumps(store.info(), indent=2))
        elif a.cmd == "traits":
            for m in store.search_traits(a.entity, a.query, limit=a.limit):
                note = f"  [{m.trait.availability_note}]" if m.trait.availability_note else ""
                print(f"{m.trait.size:>12,}  {m.trait.label}  ->  {m.trait.code}{note}")
        elif a.cmd in ("count", "preview", "export"):
            aud = Audience(a.entity, a.expr, a.employer)
            t0 = time.time()
            if a.cmd == "count":
                keys = store.resolve(aud)
                print(f"{aud.describe()}\n{len(keys):,} ({time.time() - t0:.2f}s)")
                r = store.reach(aud, keys)
                if r is not None:
                    print(f"with email {r['email']:,} · with phone {r['phone']:,}")
            elif a.cmd == "preview":
                rows = store.preview(aud, limit=a.limit, offset=a.offset, sort=a.sort, desc=a.desc,
                                     reveal=a.reveal)
                table(rows); print(f"({time.time() - t0:.2f}s)", file=sys.stderr)
            elif a.cmd == "export":
                cols = [c.strip() for c in a.columns.split(",")] if a.columns else None
                r = store.export(aud, label=a.label, path=a.path, max_identifiers=a.max_identifiers, columns=cols,
                                 layout=a.layout, split_rows=a.split_rows, data_sheet=not a.no_data_sheet)
                print(f"Exported {r['rows']:,} rows to {', '.join(r['paths'])} in {r['seconds']}s")
                if r["data_sheet_path"]:
                    print(f"Data sheet: {r['data_sheet_path']}")
                print("Exports are not encrypted. Delete the file once you have used it.")
        if a.cmd == "optout":
            if a.csv:
                r = store.optout_import_csv(a.csv, a.entity)
                print(f"Read {r['rows']:,} row(s) from the CSV.")
                n = r["matched"]
            elif a.name:
                n = store.optout_person_by_name(*a.name)
            else:
                n = store.optout("email" if a.email else "phone", a.email or a.phone, a.entity)
            print(f"Opted out {n} matching record(s).")
        if a.cmd == "change-passphrase":
            new = os.environ.get("AUD_NEW_PASSPHRASE") or getpass.getpass("New passphrase: ")
            if "AUD_NEW_PASSPHRASE" not in os.environ and getpass.getpass("New passphrase again: ") != new:
                print("The two new passphrases differ; nothing changed.", file=sys.stderr); return 1
            try:
                store.change_passphrase(pw, new)
            except (UnlockError, ValueError) as e:
                print(f"Not changed: {e}", file=sys.stderr); return 1
            print("Passphrase changed. Copies of the drive made before now (backups) still open with the old\n"
                  "passphrase: copy data/keyinfo.json and MANIFEST.sha256 to each backup.")
        if a.cmd == "log":
            for e in store.export_log(a.limit):
                print(f"{e['time']}  {e['rows']:>9,} rows  {e['file']}  {e['audience']}")
    finally:
        store.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
