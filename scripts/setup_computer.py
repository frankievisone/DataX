"""Get the build computer ready for data day. One command, run once, with internet.

    Windows:      py scripts\\setup_computer.py
    Mac, Linux:   python3 scripts/setup_computer.py

It needs only Python 3.12 or 3.13 (python.org) and this folder. It:
  1. makes a private Python environment in .venv and installs the pinned packages
  2. installs DuckDB's encryption extension
  3. downloads the search model and checks it against pinned SHA-256s
  4. downloads the Windows, Mac and Linux app builds if the GitHub command line (gh) is
     signed in, otherwise says where to get them
  5. rehearses data day on synthetic data (scripts/ready.py)
Safe to run again: whatever is already there is kept. It never touches real data.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import struct
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VENV = os.path.join(ROOT, ".venv")
VENV_PY = os.path.join(VENV, "Scripts", "python.exe") if os.name == "nt" else os.path.join(VENV, "bin", "python")
REPO = "frankievisone/DataX"
APPS = ("linux", "windows", "mac")


def step(text):
    print(f"\n== {text}", flush=True)


def run(*args):
    if subprocess.call(list(args), cwd=ROOT):
        sys.exit("\nSTOPPED: that step failed (see above). Fix it, then run this again; finished steps are kept.")


def have_apps(folder):
    return [o for o in APPS if os.path.isdir(os.path.join(folder, o)) or any(
        os.path.exists(os.path.join(folder, f"datax-{o}{e}")) for e in (".zip", ".tar.gz"))]


def get_apps(folder):
    """The latest good `package` run's builds, through gh. True when all three are there."""
    os.makedirs(folder, exist_ok=True)
    missing = [o for o in APPS if o not in have_apps(folder)]
    if missing and shutil.which("gh") and not subprocess.call(
            ["gh", "auth", "status"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL):
        got = subprocess.run(["gh", "run", "list", "-R", REPO, "--workflow", "package.yml", "--branch", "main",
                              "--status", "success", "-L", "1", "--json", "databaseId"],
                             capture_output=True, text=True)
        runs = json.loads(got.stdout or "[]") if got.returncode == 0 else []
        for o in missing if runs else []:
            subprocess.call(["gh", "run", "download", str(runs[0]["databaseId"]), "-R", REPO,
                             "-n", f"datax-{o}", "-D", folder])
    missing = [o for o in APPS if o not in have_apps(folder)]
    if not missing:
        print("All three app builds are here.")
        return True
    print("Still to download by hand (sign in to GitHub first):")
    print(f"  1. Open https://github.com/{REPO}/actions/workflows/package.yml")
    print("  2. Open the newest run with a green tick, scroll down to Artifacts")
    print(f"  3. Save {', '.join('datax-' + o for o in missing)} into {folder} and leave them zipped")
    return False


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--work", default="~/build", help="folder on this computer's own disk (default ~/build)")
    ap.add_argument("--skip-apps", action="store_true", help="don't look for the app builds")
    a = ap.parse_args(argv)
    work = os.path.abspath(os.path.expanduser(a.work))
    if not (3, 12) <= sys.version_info[:2] <= (3, 13) or struct.calcsize("P") != 8:
        sys.exit(f"This is Python {sys.version.split()[0]}. Install 64-bit Python 3.12 or 3.13 from python.org "
                 "(on Windows then use: py -3.13 scripts\\setup_computer.py).")

    step("1 of 5: Python packages")
    if not os.path.exists(VENV_PY):
        run(sys.executable, "-m", "venv", VENV)
    run(VENV_PY, "-m", "pip", "install", "--quiet", "--disable-pip-version-check", "-r",
        os.path.join(ROOT, "requirements.txt"))
    print("Installed.")

    step("2 of 5: encryption extension")
    run(VENV_PY, "-c", "import duckdb; c = duckdb.connect(); c.execute('INSTALL httpfs'); c.execute('LOAD httpfs')")
    print("Installed.")

    step("3 of 5: search model")
    model = os.path.join(work, "models", "all-MiniLM-L6-v2")
    if os.path.exists(os.path.join(model, "embedder.json")):
        print("Already here.")
    else:
        run(VENV_PY, os.path.join(ROOT, "packaging", "fetch_model.py"), "--out", model)

    step("4 of 5: app builds")
    apps = a.skip_apps or get_apps(os.path.join(work, "apps"))

    step("5 of 5: rehearsal on synthetic data")
    run(VENV_PY, os.path.join(ROOT, "scripts", "ready.py"), "--model", model, "--work", work)
    print("\nSETUP DONE." + ("" if apps else " Only the app builds in step 4 are still to download."))
    print("Before data day: turn on this computer's disk encryption (BitLocker or FileVault).")
    print("On the day: docs/DATA-DAY.md")
    return 0


if __name__ == "__main__":
    sys.exit(main())
