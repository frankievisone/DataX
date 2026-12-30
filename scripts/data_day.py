"""Data day, one guided command per step. The same on Windows, macOS and Linux.

    python scripts/data_day.py receive --from <drive or folder the data arrived on>
    python scripts/data_day.py check
    python scripts/data_day.py build
    python scripts/data_day.py apps          (app builds downloaded into ~/build/apps)
    python scripts/data_day.py copy --to <the empty exFAT drive>      (once per drive)
    python scripts/data_day.py status

Everything happens in ~/build (change with --work). Each step says what to do next and stops
when something is wrong. It runs the same scripts as docs/real-data-runbook.md.

It is built around the mistakes that would hurt most:
  - the drive the data arrived on is only read, never changed, and every file copied from it
    is read back and compared (SHA-256);
  - the finished database is only copied to a drive that holds nothing else, so readable raw
    files never end up next to it;
  - only file names, column names and counts are printed, never a value from the data;
  - it refuses to run inside a Claude Code session unless the delivery is synthetic.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import getpass
import hashlib
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tarfile
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
for sub in ("engine", "build", "packaging"):
    sys.path.insert(0, os.path.join(ROOT, sub))

BUF = 8 << 20
DATA_EXT = (".parquet", ".csv", ".csv.gz")
CONVERT = {
    (".xlsx", ".xls", ".xlsb", ".xlsm"): "Excel files: ask for CSV or Parquet instead. Excel stops at "
        "1,048,576 rows and drops the leading zeros of ZIP codes, so don't just re-save them",
    (".zip", ".7z", ".rar", ".tar", ".tgz", ".tar.gz"): "archives: unpack them into a folder on this "
        "computer first, then use that folder as --from",
    (".tsv", ".txt", ".dat", ".psv"): "text files that are not .csv: if they hold data, ask for CSV or "
        "Parquet; if they are only notes, add --ignore-others",
}
SYSTEM = {"system volume information", "$recycle.bin", "lost+found", "found.000"}
CLOUD = ("dropbox", "onedrive", "google drive", "googledrive", "icloud", "mobile documents", "cloudstorage")


def stop(msg):
    sys.exit(f"\nSTOPPED: {msg}")


def hidden(name):
    return name.startswith((".", "~$")) or name.lower() in SYSTEM


def human(n):
    for unit in ("bytes", "KB", "MB", "GB"):
        if n < 1024:
            return f"{n:,.0f} {unit}"
        n /= 1024
    return f"{n:,.1f} TB"


def inside(path, folder):
    path, folder = (os.path.normcase(os.path.realpath(p)) for p in (path, folder))
    try:
        return os.path.commonpath([path, folder]) == folder
    except ValueError:  # different drive letters
        return False


def is_synthetic(folder):
    try:
        with open(os.path.join(folder, "manifest.json")) as f:
            return json.load(f).get("synthetic") is True
    except (OSError, ValueError):
        return False


def guard(folder):
    """CLAUDE.md hard rule 1: no real data in an AI session."""
    if os.environ.get("CLAUDECODE") and not is_synthetic(folder):
        stop("this is a Claude Code session and the data is not marked synthetic. Close Claude "
             "Code and run this yourself in an ordinary terminal.")


class Work:
    def __init__(self, path):
        self.root = os.path.abspath(os.path.expanduser(path))
        for name in ("incoming", "raw", "wide", "spill", "apps", "AUDIENCE"):
            setattr(self, name.lower(), os.path.join(self.root, name))
        self.mapping = os.path.join(self.root, "mapping.yaml")
        self.layout = os.path.join(self.root, "layout.yaml")
        self.model = os.path.join(self.root, "models", "all-MiniLM-L6-v2")
        self.built = os.path.join(self.audience, "MANIFEST.sha256")

    def delivery(self):
        for p in (self.raw, self.wide):
            if os.path.isdir(p):
                return p
        stop("no delivery here yet. First: python scripts/data_day.py receive --from <drive or folder>")


def memory_limit():
    from audience_engine.store import total_ram_bytes
    return f"{max(int(total_ram_bytes() / 2**30 * 0.75), 2)}GB"


# ---------------------------------------------------------------- receive

def scan(src):
    """(data files, other files) as paths relative to src."""
    data, other = [], []
    for root, dirs, files in os.walk(src):
        dirs[:] = sorted(d for d in dirs if not hidden(d) and not d.startswith("_"))
        for f in sorted(files):
            if hidden(f) or f.startswith("_"):
                continue
            rel = os.path.relpath(os.path.join(root, f), src)
            ok = f.lower().endswith(DATA_EXT) or rel.lower() == "manifest.json"
            (data if ok else other).append(rel)
    return data, other


def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while b := f.read(BUF):
            h.update(b)
    return h.hexdigest()


def copy_checked(src, dst):
    """Copy, then read the copy back and compare."""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    h = hashlib.sha256()
    with open(src, "rb") as i, open(dst + ".part", "wb") as o:
        while b := i.read(BUF):
            h.update(b)
            o.write(b)
        o.flush()
        os.fsync(o.fileno())
    if sha(dst + ".part") != h.hexdigest():
        stop(f"{os.path.basename(src)} changed while copying. Try another cable or port, then run this again.")
    os.replace(dst + ".part", dst)


def lower_ext(rel):
    for ext in sorted(DATA_EXT, key=len, reverse=True):
        if rel.lower().endswith(ext):
            return rel[: -len(ext)] + ext
    return rel.lower() if rel.lower() == "manifest.json" else rel


def describe(folder):
    """{table: [(column, type)]} from the files' headers. No row is kept or shown."""
    import duckdb
    import raw_files
    con = duckdb.connect()
    out = {}
    for entry in sorted(os.listdir(folder)):
        p = os.path.join(folder, entry)
        files = raw_files._parts(p) if os.path.isdir(p) else ([p] if entry.endswith(DATA_EXT) else [])
        if not files:
            continue
        stem = entry
        for ext in DATA_EXT:
            stem = stem.removesuffix(ext)
        lit = raw_files.sql_literal(files[0])
        try:
            if files[0].endswith(".parquet"):
                cols = con.execute(f"DESCRIBE SELECT * FROM read_parquet({lit})").fetchall()
            else:
                cols = con.execute(f"DESCRIBE SELECT * FROM read_csv({lit}, header = true)").fetchall()
        except duckdb.Error:
            # DuckDB's message can quote a line of the file, so it is not shown.
            stop(f"{entry} can't be read as {'Parquet' if files[0].endswith('.parquet') else 'CSV'}. "
                 "It may be damaged or cut short: ask for it again.")
        if raw_files.looks_like_data([c[0] for c in cols]):
            stop(f"{entry}: the first row looks like data, not column names. Ask for the file with a "
                 "header row. (Nothing from it was written or shown.)")
        out[stem] = [(c[0], sheet_type(c[1])) for c in cols]
    return out


def sheet_type(t):
    """DuckDB type -> the header sheet's words (build/suggest_layout.py)."""
    t = t.upper()
    if t.endswith("[]"):
        return "list (json array)"
    if t == "BOOLEAN":
        return "true/false"
    if t.startswith("DATE"):
        return "date"
    if t.startswith("TIME"):
        return "timestamp"
    if t.startswith(("DECIMAL", "DOUBLE", "FLOAT", "REAL")):
        return "decimal"
    return "integer" if "INT" in t else "text"


def shape(tables):
    """'ours' (docs/raw-format.md names), 'wide' (a column per trait) or 'renamed'."""
    from pipeline import RAW_FILES
    if all(set(cols) <= {c for c, _ in tables.get(name.removesuffix(".parquet"), [])}
           for name, cols in RAW_FILES.items()):
        return "ours"
    return "wide" if any(len(c) > 60 for c in tables.values()) else "renamed"


def receive(a, w):
    src = os.path.abspath(os.path.expanduser(a.source))
    if not os.path.isdir(src):
        stop(f"{src} is not a folder. Give the drive or the folder the data is in.")
    # A drive with everything inside one folder: use that folder.
    while True:
        names = [n for n in os.listdir(src) if not hidden(n)]
        if len(names) == 1 and os.path.isdir(os.path.join(src, names[0])):
            inner = [n for n in os.listdir(os.path.join(src, names[0])) if not hidden(n)]
            if len(inner) > 1:
                src = os.path.join(src, names[0])
                continue
        break
    guard(src)
    if os.path.isdir(w.raw) or os.path.isdir(w.wide):
        stop(f"there is already a delivery in {w.root} (raw or wide). Move it away first.")
    if inside(w.root, src):
        stop(f"the work folder {w.root} is inside {src}. Use --work with a folder on this computer's own disk.")
    if any(c in w.root.lower() for c in CLOUD):
        stop(f"{w.root} looks like a cloud-synced folder: the data would be uploaded. Use --work elsewhere.")

    data, other = scan(src)
    print(f"Reading from {src} (it is never changed). Found {len(data)} data file(s).")
    if other and not a.ignore_others:
        lines = []
        for exts, why in CONVERT.items():
            hit = [o for o in other if o.lower().endswith(exts) and not o.lower().endswith(DATA_EXT)]
            if hit:
                lines.append(f"  {len(hit)} {why}.\n      e.g. {hit[0]}")
        if lines:
            stop("some files can't be used as they are:\n" + "\n".join(lines))
    if not [d for d in data if d.lower() != "manifest.json"]:
        stop("no Parquet or CSV files found. Point --from at the folder that holds them.")
    for o in other:
        print(f"  left out (not a data file): {o}")

    size = sum(os.path.getsize(os.path.join(src, d)) for d in data)
    os.makedirs(w.incoming, exist_ok=True)
    free = shutil.disk_usage(w.root).free
    print(f"{human(size)} to copy; {human(free)} free in {w.root}.")
    if free < size * 1.05:
        stop("not enough free space on this computer for the copy.")
    if free < size * 3 + 50 * 2**30:
        print("NOTE: space is tight. The build also needs room for temporary files and the database.")
    for i, rel in enumerate(data, 1):
        s, d = os.path.join(src, rel), os.path.join(w.incoming, lower_ext(rel))
        if os.path.exists(d) and os.path.getsize(d) == os.path.getsize(s) and sha(d) == sha(s):
            print(f"  [{i}/{len(data)}] {rel}: already copied")
            continue
        copy_checked(s, d)
        print(f"  [{i}/{len(data)}] {rel}: copied and compared ({human(os.path.getsize(d))})", flush=True)

    tables = describe(w.incoming)
    with open(os.path.join(w.root, "headers.csv"), "w", newline="", encoding="utf-8") as f:
        out = csv.writer(f)
        out.writerow(["table", "column", "type"])
        out.writerows([t, c, ty] for t, cols in tables.items() for c, ty in cols)
    with open(os.path.join(w.root, "headers.txt"), "w", encoding="utf-8") as f:
        f.writelines(f"{t}: {', '.join(c for c, _ in cols)}\n" for t, cols in tables.items())
    kind = shape(tables)
    if not os.path.exists(os.path.join(w.incoming, "manifest.json")):
        day = a.snapshot_date or dt.date.today().isoformat()
        with open(os.path.join(w.incoming, "manifest.json"), "w") as f:
            json.dump({"snapshot_id": day, "snapshot_date": day, "row_counts": {}}, f, indent=2)
        print(f"NOTE: no manifest.json came with the data, so one was made, dated {day}. Without the "
              "sender's row counts nobody can tell if a file was cut short: ask them for the counts.")
    os.replace(w.incoming, w.wide if kind == "wide" else w.raw)

    print(f"\nDONE. Every file was copied and compared. Column names only: {os.path.join(w.root, 'headers.txt')}")
    print("Unplug the drive the data came on and keep it safe. Don't format it until the finished")
    print("drive and both backups have been checked.")
    if kind == "ours":
        print("\nThe files are in our format. NEXT: python scripts/data_day.py check")
    elif kind == "wide":
        import suggest_layout
        draft(w.layout, suggest_layout, ["--headers", os.path.join(w.root, "headers.csv")])
        print("\nThis is the wide format (a column per trait). A layout was drafted from the column names.")
        print(f"NEXT: check every line of {w.layout}, above all the TO REVIEW list, then:")
        print("      python scripts/data_day.py check")
    else:
        import suggest_mapping
        draft(w.mapping, suggest_mapping, ["--headers", os.path.join(w.root, "headers.txt")])
        print("\nThe files use their own names. A mapping was drafted from the column names.")
        print(f"NEXT: check every line of {w.mapping} (and the notes at its end), then:")
        print("      python scripts/data_day.py check")


def draft(path, module, args):
    """Run a drafting script into `path`, never over a file someone already checked."""
    import contextlib
    import io
    if os.path.exists(path):
        print(f"Keeping the {os.path.basename(path)} that is already there.")
        return
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        module.main(args)
    with open(path, "w", encoding="utf-8") as f:
        f.write(buf.getvalue())


# ---------------------------------------------------------------- check, build

def check(a, w):
    guard(w.delivery())
    used = w.layout if os.path.isdir(w.wide) else w.mapping
    if os.path.exists(used) and not a.reviewed:
        stop(f"{used} decides which column is which, and which traits are sensitive. It starts as a guess "
             "from the column names. When a person has checked every line, run this again with --reviewed.")
    if not os.path.isdir(w.raw):
        if not os.path.exists(w.layout):
            stop(f"{w.layout} is missing: draft it with build/suggest_layout.py and check it.")
        import reshape_wide
        print("Reshaping the wide delivery first (about an hour at full size)...\n")
        with open(os.path.join(w.wide, "manifest.json")) as f:
            m = json.load(f)
        tmp = w.raw + ".reshaping"
        shutil.rmtree(tmp, ignore_errors=True)  # only this step makes that folder
        rc = reshape_wide.main(["--raw", w.wide, "--layout", w.layout, "--out", tmp,
                                "--memory-limit", a.memory_limit or memory_limit(),
                                "--snapshot-id", str(m.get("snapshot_id") or m.get("snapshot_date")),
                                "--snapshot-date", str(m.get("snapshot_date")),
                                "--report", os.path.join(w.root, "reshape-report.json")])
        if rc:
            stop("the reshape failed; see above. Fix the layout, then run this again.")
        os.replace(tmp, w.raw)
    import check_delivery
    report = os.path.join(w.root, "delivery-check.json")
    args = ["--raw", w.raw, "--report", report, "--memory-limit", a.memory_limit or memory_limit()]
    passed = os.path.join(w.root, "check-passed")
    if os.path.exists(passed):
        os.remove(passed)
    if check_delivery.main(args + mapping(w)):
        stop(f"fix the FAIL lines above before building. {report} holds counts and column names only, "
             "so you may share it to get help.")
    open(passed, "w").close()
    print("\nNEXT: python scripts/data_day.py build")


def mapping(w):
    # A wide delivery is already reshaped to our names.
    return ["--mapping", w.mapping] if os.path.exists(w.mapping) and not os.path.isdir(w.wide) else []


def build(a, w):
    w.delivery()
    guard(w.raw)
    if not os.path.exists(os.path.join(w.root, "check-passed")):
        stop("the delivery has not passed the check yet: python scripts/data_day.py check")
    if os.path.exists(w.built):
        stop(f"{w.audience} is already built. NEXT: python scripts/data_day.py apps")
    args = ["--raw", w.raw, "--out", w.audience, "--work", w.spill,
            "--memory-limit", a.memory_limit or memory_limit()] + mapping(w)
    if os.path.isdir(w.audience):
        print("An unfinished build is there from before; starting it again.")
        args.append("--force")
    if os.path.isdir(w.model):
        args += ["--model", w.model]
    elif not a.no_model:
        stop(f"the search model is not in {w.model}. Get it with:\n  python packaging/fetch_model.py "
             f"--out \"{w.model}\"\nor add --no-model to build without it (search by keywords only).")
    if is_synthetic(w.raw) and a.synthetic_test:
        args += ["--allow-unconfirmed-rules", "--test-kdf"]
        try:
            import duckdb
            duckdb.connect().execute("LOAD httpfs")
        except duckdb.Error:
            args.append("--insecure-test-crypto")
    passphrase = os.environ.get("AUD_PASSPHRASE")
    if not passphrase:
        print("Choose the drive's passphrase: 5 or more random words. There is NO recovery without it.")
        passphrase = getpass.getpass("New passphrase: ")
        if passphrase != getpass.getpass("Repeat it: "):
            stop("the two passphrases differ.")
        if len(passphrase) < 12:
            stop("use at least 12 characters.")
    import pipeline
    os.environ["AUD_PASSPHRASE"] = passphrase
    try:
        pipeline.main(args)
    finally:
        os.environ.pop("AUD_PASSPHRASE", None)

    from audience_engine.store import Audience, AudienceStore
    s = AudienceStore.open(w.audience, passphrase)
    try:
        people = s.con.execute("SELECT count(*) FROM aud.people").fetchone()[0]
        firms = s.con.execute("SELECT count(*) FROM aud.businesses").fetchone()[0]
        ohio = s.count(Audience("person", "geo.state=OH"))
        print(f"\nTried it: {people:,} people, {firms:,} businesses, {ohio:,} people in Ohio. "
              "Do these look right for the delivery?")
    finally:
        s.close()
    print("NEXT: python scripts/data_day.py apps")


# ---------------------------------------------------------------- apps, copy

FILES = {"linux": ("DataX.AppImage", "audience-core"), "windows": ("DataX.exe", "audience-core.exe"),
         "mac": ("DataX.app", "audience-core")}


def unpack_apps(folder):
    """datax-<os>.zip (as GitHub downloads it) or datax-<os>.tar.gz -> <folder>/<os>/."""
    for os_name in FILES:
        dest = os.path.join(folder, os_name)
        if os.path.isdir(dest):
            continue
        tgz, z = (os.path.join(folder, f"datax-{os_name}{e}") for e in (".tar.gz", ".zip"))
        if not os.path.exists(tgz) and os.path.exists(z):
            with zipfile.ZipFile(z) as zf:
                zf.extract(f"datax-{os_name}.tar.gz", folder)
        if os.path.exists(tgz):
            with tarfile.open(tgz) as t:
                t.extractall(dest, filter="tar")
            print(f"Unpacked {os_name}.")


def apps(a, w):
    if not os.path.exists(w.built):
        stop("build the database first: python scripts/data_day.py build")
    guard(w.delivery())
    unpack_apps(w.apps) if os.path.isdir(w.apps) else None
    args, missing = ["--drive", w.audience], []
    for os_name, (app, cli) in FILES.items():
        d = os.path.join(w.apps, os_name)
        if not os.path.exists(os.path.join(d, app)):
            missing.append(os_name)
            continue
        args += [{"linux": "--linux-appimage", "windows": "--windows-exe", "mac": "--mac-app"}[os_name],
                 os.path.join(d, app)]
        if os.path.exists(os.path.join(d, cli)):
            args += [f"--{os_name}-cli", os.path.join(d, cli)]
        if os_name == "windows" and os.path.isdir(os.path.join(d, "webview2")):
            args += ["--windows-webview2", os.path.join(d, "webview2")]
    if missing and not a.only_these:
        stop(f"no app build for: {', '.join(missing)}. Download datax-<os> from the latest \"package\" run "
             f"on GitHub (Actions tab) into {w.apps}, or add --only-these to go on without.")
    import assemble_drive
    assemble_drive.main(args)
    print("\nNEXT: plug in the empty exFAT drive, then: python scripts/data_day.py copy --to <drive>")


def copy_tree(src, dst):
    """Copy a folder to exFAT, which has no owners or permissions (so those may fail quietly)."""
    for root, dirs, files in os.walk(src):
        here = os.path.normpath(os.path.join(dst, os.path.relpath(root, src)))
        os.makedirs(here, exist_ok=True)
        for f in files:
            s, d = os.path.join(root, f), os.path.join(here, f)
            shutil.copyfile(s, d, follow_symlinks=False)
            try:
                shutil.copymode(s, d, follow_symlinks=False)
            except OSError:
                pass


def copy(a, w):
    if not os.path.exists(w.built):
        stop("build the database first: python scripts/data_day.py build")
    guard(w.delivery())
    if not os.path.isdir(os.path.join(w.audience, "app")) or not any(
            f for _, _, fs in os.walk(os.path.join(w.audience, "app")) for f in fs):
        stop("the apps are not on it yet: python scripts/data_day.py apps")
    dest = os.path.abspath(os.path.expanduser(a.to))
    if not os.path.isdir(dest):
        stop(f"{dest} is not there. Plug the drive in and give its path (e.g. E:\\ or /Volumes/DATAX).")
    dest_audience, partial = os.path.join(dest, "AUDIENCE"), os.path.join(dest, "AUDIENCE.partial")
    if os.path.exists(dest_audience):
        stop(f"{dest_audience} already exists. To replace an older version see \"Updating the data\" in "
             "docs/real-data-runbook.md.")
    others = [n for n in os.listdir(dest) if not hidden(n) and n != "AUDIENCE.partial"]
    if others:
        stop(f"{dest} holds other files ({len(others)}, e.g. {others[0]}). The finished database must not sit "
             "next to readable data. Use an empty drive. If this is the drive the data came on, keep it as it "
             "is until another drive and the backups are checked.")
    if os.path.exists(partial):
        shutil.rmtree(partial)  # only this script makes that folder
    size = sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(w.audience) for f in fs)
    if shutil.disk_usage(dest).free < size * 1.02:
        stop(f"the drive has too little free space ({human(size)} needed).")
    print(f"Copying {human(size)} to {dest_audience} ...", flush=True)
    copy_tree(w.audience, partial)
    print("Reading the copy back:")
    import verify_drive
    if not verify_drive.verify(partial):
        stop("the copy does not match. Try another cable, port or drive.")
    os.replace(partial, dest_audience)
    print(f"\nDONE: {dest_audience} is complete. Eject the drive, then open the app from it and unlock it.")
    print("NEXT: the same command for each backup drive. When the drive and both backups are done and the")
    print(f"app opens, delete {w.root} (raw, wide, spill, AUDIENCE) and empty the trash.")


def status(a, w):
    steps = [("receive", os.path.isdir(w.raw) or os.path.isdir(w.wide)),
             ("check", os.path.exists(os.path.join(w.root, "check-passed"))),
             ("build", os.path.exists(w.built)),
             ("apps", os.path.exists(os.path.join(w.audience, "START HERE.txt")))]
    for name, done in steps:
        print(f"  {'done' if done else '-   '}  {name}")
    todo = next((n for n, d in steps if not d), "copy --to <drive>")
    print(f"NEXT: python scripts/data_day.py {todo}")


def use_venv(argv):
    """Started with the computer's own Python? Run again with the one setup_computer.py made."""
    if importlib.util.find_spec("duckdb"):
        return None
    py = os.path.join(ROOT, ".venv", *(("Scripts", "python.exe") if os.name == "nt" else ("bin", "python")))
    if not os.path.exists(py) or os.environ.get("DATAX_IN_VENV"):
        stop("this computer is not set up yet. First: python scripts/setup_computer.py")
    return subprocess.call([py, os.path.abspath(__file__), *argv], env={**os.environ, "DATAX_IN_VENV": "1"})


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--work", default="~/build", help="folder on this computer's own disk (default ~/build)")
    sub = ap.add_subparsers(dest="step", required=True)
    p = sub.add_parser("receive", help="copy the delivery off its drive and compare every file")
    p.add_argument("--from", dest="source", required=True)
    p.add_argument("--snapshot-date", help="YYYY-MM-DD the data was taken (only used when no manifest.json came)")
    p.add_argument("--ignore-others", action="store_true", help="skip files that are not Parquet or CSV")
    p = sub.add_parser("check", help="reshape if wide, then check the delivery (counts only)")
    p.add_argument("--memory-limit")
    p.add_argument("--reviewed", action="store_true", help="a person has checked mapping.yaml / layout.yaml line by line")
    p = sub.add_parser("build", help="build the encrypted database and try it")
    p.add_argument("--memory-limit")
    p.add_argument("--no-model", action="store_true", help="build without the search model")
    p.add_argument("--synthetic-test", action="store_true", help=argparse.SUPPRESS)
    p = sub.add_parser("apps", help="put the Windows, Mac and Linux apps on it")
    p.add_argument("--only-these", action="store_true", help="go on without the builds that are missing")
    p = sub.add_parser("copy", help="copy to an empty drive and check every file")
    p.add_argument("--to", required=True)
    sub.add_parser("status", help="what is done and what is next")
    a = ap.parse_args(argv)
    rc = use_venv(sys.argv[1:] if argv is None else argv)
    if rc is not None:
        return rc
    for stream in (sys.stdout, sys.stderr):  # a Windows console may not know every letter in a file name
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    globals()[a.step](a, Work(a.work))
    return 0


if __name__ == "__main__":
    sys.exit(main())
