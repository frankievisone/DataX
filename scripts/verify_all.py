"""Does everything still work on this computer? One command, after cloning the repo.

    python scripts/verify_all.py            # every suite (first run compiles DuckDB: ~15-20 min)
    python scripts/verify_all.py --quick    # Python, UI and the Rust core without DuckDB (minutes)
    python scripts/verify_all.py --only ui  # one step (see --list)

Runs the developer suites from CLAUDE.md in order, on SYNTHETIC data only, and prints one
line per step with its result. Works the same on macOS, Linux and Windows. Uses the Python
it was started with (start it from the project's virtual environment), and `cargo`/`npm`
from PATH. The answer-key drive is built in a temporary folder and deleted at the end
(keep it with --keep DIR). It reads no real data and makes no change to the repository
except `app/ui/dist` and the usual build folders, which are git-ignored.

Exit code 0 = every step passed; 1 = at least one failed (its last output lines are shown).
This is the developer check; `scripts/ready.py` is the data-day check of the build machine.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WIN = os.name == "nt"


def tool(name: str) -> str | None:
    """Full path of a command (npm is npm.cmd on Windows)."""
    return shutil.which(name + ".cmd") if WIN and name in ("npm", "npx") else shutil.which(name)


def steps(golden: str, quick: bool):
    py = sys.executable
    ui = os.path.join(ROOT, "app", "ui")
    core = os.path.join(ROOT, "core")
    shell = os.path.join(ROOT, "app", "src-tauri")
    shared_target = {"CARGO_TARGET_DIR": os.path.join(core, "target")}
    golden_env = {"AUD_GOLDEN_DRIVE": golden}
    s = [
        # (key, title, command, cwd, extra env, needs, quick)
        ("python", "Python engine + pipeline", [py, "-m", "pytest", "-q", "tests"], ROOT, {}, None, True),
        ("golden", "Answer key (Python)", [py, os.path.join("tests", "golden", "make_golden.py"), "--check", "--keep", golden], ROOT, {}, None, False),
        ("rust", "Rust core, no DuckDB", ["cargo", "test", "--locked"], core, {}, "cargo", True),
        ("rust-db", "Rust core vs answer key", ["cargo", "test", "--locked", "--release", "--features", "db"], core, golden_env, "cargo", False),
        ("ui-install", "UI packages (npm ci)", ["npm", "ci", "--no-audit", "--no-fund"], ui, {}, "npm", True),
        ("ui", "UI tests", ["npm", "test"], ui, {}, "npm", True),
        ("ui-types", "UI type check", ["npm", "run", "typecheck"], ui, {}, "npm", True),
        ("ui-build", "UI build", ["npm", "run", "build"], ui, {}, "npm", True),
        ("offline", "Offline check (no network URLs or permissions)", ["npm", "run", "check:offline"], ui, {}, "npm", True),
        ("app", "App commands vs answer key", ["cargo", "test", "--locked", "--release"], shell, {**shared_target, **golden_env}, "cargo", False),
    ]
    return [x for x in s if x[6] or not quick]


def run(cmd, cwd, env, log):
    exe = tool(cmd[0]) or cmd[0]
    full_env = {**os.environ, **env}
    with open(log, "w", encoding="utf-8", errors="replace") as out:
        p = subprocess.run([exe, *cmd[1:]], cwd=cwd, env=full_env, stdout=out, stderr=subprocess.STDOUT)
    return p.returncode


def tail(path, n=25):
    with open(path, encoding="utf-8", errors="replace") as f:
        return "".join(f.readlines()[-n:])


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--quick", action="store_true", help="skip the DuckDB-backed Rust suites and the answer-key drive")
    ap.add_argument("--only", action="append", default=[], help="run only this step (repeatable)")
    ap.add_argument("--keep", help="build the answer-key drive here and keep it")
    ap.add_argument("--list", action="store_true", help="list the steps and exit")
    args = ap.parse_args(argv)

    tmp = os.path.join(tempfile.gettempdir(), f"datax-verify-{os.getpid()}")
    golden = os.path.abspath(args.keep) if args.keep else os.path.join(tmp, "golden-drive")
    plan = steps(golden, args.quick)
    if args.list:
        for key, title, *_ in plan:
            print(f"  {key:<11} {title}")
        return 0
    if args.only:
        unknown = set(args.only) - {k for k, *_ in plan}
        if unknown:
            print(f"Unknown step(s): {', '.join(sorted(unknown))}. See --list.")
            return 1
        plan = [x for x in plan if x[0] in args.only]
        # Suites that read the answer-key drive need it built first.
        if any(k in ("rust-db", "app") for k, *_ in plan) and "golden" not in args.only and not (
                args.keep and os.path.isdir(golden)):
            plan = [x for x in steps(golden, False) if x[0] == "golden"] + plan

    if sys.version_info < (3, 12):
        print(f"Python {sys.version_info.major}.{sys.version_info.minor}: use 3.12 or newer.")
        return 1
    os.makedirs(tmp, exist_ok=True)
    print(f"DataX check: {len(plan)} step(s), logs in {tmp}\n", flush=True)
    failed = []
    try:
        for key, title, cmd, cwd, env, needs, _ in plan:
            if needs and not tool(needs):
                print(f"  FAIL  {title}: `{needs}` not found on PATH (see HANDOFF.md section 4)", flush=True)
                failed.append(key)
                continue
            log = os.path.join(tmp, f"{key}.log")
            t = time.monotonic()
            print(f"  ....  {title}", end="\r", flush=True)
            code = run(cmd, cwd, env, log)
            took = time.monotonic() - t
            mark = "OK  " if code == 0 else "FAIL"
            print(f"  {mark}  {title}  ({took:,.0f} s)", flush=True)
            if code:
                failed.append(key)
                print("        " + tail(log).replace("\n", "\n        ").rstrip(), flush=True)
                if key == "ui-install":
                    print("        UI steps need the packages; stopping the UI steps here.")
                    plan = [x for x in plan if x[2][0] != "npm"]
    finally:
        if not failed:
            shutil.rmtree(tmp, ignore_errors=True)
    print()
    if failed:
        print(f"{len(failed)} step(s) failed: {', '.join(failed)}. Full logs: {tmp}")
        return 1
    print("Everything passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
