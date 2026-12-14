"""scripts/ready.py: the data-day rehearsal runs end to end on synthetic data and cleans up."""
import importlib.util
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def test_rehearsal_runs_and_cleans_up(tmp_path):
    spec = importlib.util.spec_from_file_location("ready", os.path.join(ROOT, "scripts", "ready.py"))
    ready = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ready)
    ready.main(["--work", str(tmp_path), "--people", "3000"])
    oks = [t for lvl, t in ready.results if lvl == "OK"]
    assert any(t.startswith("verify_drive") for t in oks), ready.results
    assert any(t.startswith("unlock, count") for t in oks), ready.results
    # Only environment checks may fail here (e.g. no httpfs in CI); the rehearsal itself must not.
    fails = [t for lvl, t in ready.results if lvl == "FAIL" and "httpfs" not in t]
    assert not fails, fails
    assert os.listdir(tmp_path) == []  # the rehearsal folder is gone
