"""Am I ready for data day? One command on the build machine, before the real data arrives.

    python scripts/ready.py [--model models/all-MiniLM-L6-v2] [--work ~/build] [--people 200000]

Checks the build machine (Python and pinned packages, DuckDB's httpfs extension for secure
encryption, RAM, free disk, the search model, compliance.yaml), then rehearses the whole
data day on SYNTHETIC data in a temporary folder: generate a delivery -> check_delivery ->
build (with the model if given) -> verify_drive -> open, count, search, preview, export.
Everything it creates is deleted at the end. It never reads real data.

Exit code 0 = ready (warnings may remain), 1 = something must be fixed first.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata as md
import json
import os
import re
import shutil
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
for sub in ("engine", "build", "synth", "packaging"):
    sys.path.insert(0, os.path.join(ROOT, sub))

PASS = "synthetic rehearsal passphrase"
results = []  # (level, text)
todo = []     # decisions only people can make; the real build refuses to start without them


def say(level, text):
    results.append((level, text))
    print(f"  {level:<4}  {text}", flush=True)


def section(title):
    print(f"\n{title}", flush=True)


def check_python():
    section("Python and packages")
    v = sys.version_info
    if v < (3, 12):
        say("FAIL", f"Python {v.major}.{v.minor}: use 3.12 or newer")
    else:
        say("OK", f"Python {v.major}.{v.minor}.{v.micro}")
    pins = {}
    with open(os.path.join(ROOT, "requirements.txt")) as f:
        for line in f:
            line = line.split("#")[0].strip()
            m = re.match(r"^([A-Za-z0-9_.-]+)==([^\s;]+)\s*(;.*)?$", line)
            if m and not (m.group(3) and "win32" in m.group(3) and sys.platform != "win32"):
                pins[m.group(1)] = m.group(2)
    bad = []
    for name, want in pins.items():
        try:
            have = md.version(name)
        except md.PackageNotFoundError:
            bad.append(f"{name} missing")
            continue
        if have != want:
            bad.append(f"{name} {have} (want {want})")
    if bad:
        say("FAIL", "packages differ from requirements.txt: " + ", ".join(bad)
            + "  ->  pip install -r requirements.txt")
    else:
        say("OK", f"{len(pins)} pinned packages installed")
    return not bad


def check_httpfs():
    import duckdb
    con = duckdb.connect()
    try:
        con.execute("LOAD httpfs")
        say("OK", "DuckDB httpfs extension installed (secure encryption works offline)")
        return True
    except Exception:
        say("FAIL", "DuckDB httpfs extension not installed: the real build needs it. With internet, run once: "
            "python -c \"import duckdb; duckdb.connect().execute('INSTALL httpfs')\"")
        return False


def check_machine(work):
    section("Build machine")
    from audience_engine.store import total_ram_bytes
    gb = total_ram_bytes() / 2**30
    say("OK" if gb >= 60 else "WARN", f"{gb:.0f} GB RAM"
        + ("" if gb >= 60 else " (64 GB+ recommended at full size; use --memory-limit about 75% of RAM)"))
    os.makedirs(work, exist_ok=True)
    free = shutil.disk_usage(work).free / 2**40
    say("OK" if free >= 1.8 else "WARN", f"{free:.2f} TB free in {work}"
        + ("" if free >= 1.8 else " (2 TB+ recommended for the delivery, spill files and the output)"))
    say("INFO", "Check by hand: full-disk encryption is on (FileVault / BitLocker / LUKS)")


def check_model(model):
    section("Search model")
    if not model:
        say("WARN", "no --model given: search will use keywords, the thesaurus and typo matching only; "
            "the model also finds traits by meaning (98.2% top-5 in testing). "
            "Get it with: python packaging/fetch_model.py --out models/all-MiniLM-L6-v2")
        return None
    import fetch_model
    need = ["model.onnx", "vocab.txt", "embedder.json", "LICENSE"]
    missing = [n for n in need if not os.path.exists(os.path.join(model, n))]
    if missing:
        say("FAIL", f"model folder {model} lacks {missing}: rerun fetch_model.py into a new folder")
        return None
    h = hashlib.sha256()
    with open(os.path.join(model, "model.onnx"), "rb") as f:
        for b in iter(lambda: f.read(8 << 20), b""):
            h.update(b)
    if h.hexdigest() != fetch_model.FILES["onnx/model.onnx"]:
        say("FAIL", "model.onnx does not match the pinned SHA-256: fetch it again")
        return None
    with open(os.path.join(model, "embedder.json")) as f:
        cfg = json.load(f)
    from audience_engine.embedder import Embedder
    v = Embedder(model).embed_one("people who like fishing")
    if len(v) != cfg["dim"]:
        say("FAIL", f"model gives {len(v)} numbers per text, embedder.json says {cfg['dim']}")
        return None
    say("OK", f"model checks out ({cfg['dim']} dimensions, pinned SHA-256)")
    return model


def check_compliance():
    section("Compliance rules")
    import yaml
    with open(os.path.join(ROOT, "compliance.yaml")) as f:
        cfg = yaml.safe_load(f)
    if cfg.get("confirmed_by_data_team"):
        say("OK", "compliance.yaml is confirmed by the data team")
    else:
        say("WARN", "compliance.yaml is NOT confirmed yet (confirmed_by_data_team: false): the real "
            "build refuses to run until the data team confirms it")
        todo.append("compliance.yaml: the data team confirms it (confirmed_by_data_team: true)")
    if (cfg.get("residents_left_out") or {}).get("states") is None:
        say("WARN", "compliance.yaml residents_left_out is undecided: the real build refuses to run until it is")
        todo.append("compliance.yaml: decide residents_left_out (states whose residents are left out, or [])")


def rehearse(people, model, tmp):
    section(f"Rehearsal on synthetic data ({people:,} people)")
    import generate
    import check_delivery
    import pipeline
    import verify_drive
    from audience_engine.store import Audience, AudienceStore
    raw = os.path.join(tmp, "raw")
    out = os.path.join(tmp, "AUDIENCE")
    t = time.time()
    generate.main(["--people", str(people), "--businesses", str(max(people // 10, 1000)), "--out", raw])
    say("OK", f"synthetic delivery written ({time.time() - t:.0f} s)")

    t = time.time()
    rep = check_delivery.check(raw, os.path.join(ROOT, "compliance.yaml"))
    if rep.blocking:
        say("FAIL", "check_delivery found blocking problems in synthetic data: " + "; ".join(i["message"] for i in rep.blocking))
        return False
    say("OK", f"check_delivery: no blocking problems ({time.time() - t:.1f} s)")

    t = time.time()
    os.environ["AUD_PASSPHRASE"] = PASS
    args = ["--raw", raw, "--out", out, "--allow-unconfirmed-rules", "--test-kdf"]
    try:
        import duckdb
        duckdb.connect().execute("LOAD httpfs")
    except Exception:
        args.append("--insecure-test-crypto")
    if model:
        args += ["--model", model]
    try:
        pipeline.main(args)
    except SystemExit as e:
        if e.code not in (0, None):
            say("FAIL", f"build failed: {e}")
            return False
    finally:
        os.environ.pop("AUD_PASSPHRASE", None)
    say("OK", f"build finished, verification passed ({time.time() - t:.0f} s)")

    if not verify_drive.verify(out):
        say("FAIL", "verify_drive: the built folder does not match its MANIFEST")
        return False
    say("OK", "verify_drive: all files match")

    t = time.time()
    s = AudienceStore.open(out, PASS)
    try:
        info = s.info()
        n = s.count(Audience("person", "geo.state=OH"))
        hits = s.search_traits("person", "people who like fishing", limit=5)
        rows = s.preview(Audience("person", "geo.state=OH"), limit=10)
        exp = s.export(Audience("person", "geo.state=OH"), label="rehearsal")
        ok = n > 0 and hits and len(rows) == 10 and exp
    finally:
        s.close()
    if not ok:
        say("FAIL", "open/count/search/preview/export gave an empty result")
        return False
    say("OK", f"unlock, count ({n:,} in OH), search ('{hits[0].trait.label}' first"
        f"{', model on' if info.get('embeddings') or model else ''}), preview, export ({time.time() - t:.1f} s)")
    return True


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--model", help="the search model folder from packaging/fetch_model.py")
    ap.add_argument("--work", default=os.path.expanduser("~/build"),
                    help="where the real build will run (free space is checked here)")
    ap.add_argument("--people", type=int, default=200_000, help="size of the synthetic rehearsal")
    ap.add_argument("--no-rehearsal", action="store_true", help="checks only, skip the rehearsal")
    a = ap.parse_args(argv)

    print("Data-day readiness check (synthetic only; nothing here reads real data)")
    ok = check_python()
    if ok:
        check_httpfs()  # the rehearsal works without it (synthetic test encryption)
    check_machine(a.work)
    model = check_model(a.model) if ok else None
    check_compliance()
    if ok and not a.no_rehearsal:
        tmp = tempfile.mkdtemp(prefix="aud-rehearsal-", dir=a.work)
        try:
            rehearse(a.people, model, tmp)
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    fails = [t for lvl, t in results if lvl == "FAIL"]
    warns = [t for lvl, t in results if lvl == "WARN"]
    print(f"\n{len(fails)} to fix, {len(warns)} warning(s).")
    if fails:
        print("NOT READY: fix the FAIL lines above, then run this again.")
    elif todo:
        print("This computer is READY for data day. The real build will still refuse to start until:")
        for t in todo:
            print(f"  - {t}")
    else:
        print("READY for data day.")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
