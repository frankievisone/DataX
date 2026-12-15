"""scripts/verify_all.py: the one-command developer check runs the documented suites."""
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "scripts", "verify_all.py")


def run(*args):
    return subprocess.run([sys.executable, SCRIPT, *args], capture_output=True, text=True, cwd=ROOT)


def test_lists_every_suite():
    p = run("--list")
    assert p.returncode == 0
    keys = [line.split()[0] for line in p.stdout.splitlines() if line.strip()]
    assert keys == ["python", "golden", "rust", "rust-db", "ui-install", "ui",
                    "ui-types", "ui-build", "offline", "app"]


def test_quick_skips_duckdb_suites():
    keys = [line.split()[0] for line in run("--quick", "--list").stdout.splitlines() if line.strip()]
    assert "rust-db" not in keys and "app" not in keys and "golden" not in keys
    assert "python" in keys and "offline" in keys


def test_unknown_step_is_refused():
    p = run("--only", "nope")
    assert p.returncode == 1 and "Unknown step" in p.stdout
