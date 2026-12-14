import json
import os
import sys

import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "engine"))
sys.path.insert(0, os.path.join(ROOT, "build"))
sys.path.insert(0, os.path.join(ROOT, "synth"))

PASSPHRASE = "correct horse battery staple"
BUILD_DATE = "2026-12-13"


@pytest.fixture(scope="session")
def raw_dir(tmp_path_factory):
    import generate
    out = tmp_path_factory.mktemp("raw")
    generate.main(["--people", "6000", "--businesses", "700", "--out", str(out), "--seed", "11",
                   "--filler-traits", "40", "--suppress-rate", "0.01"])
    return str(out)


@pytest.fixture(scope="session")
def drive(raw_dir, tmp_path_factory):
    import pipeline
    out = os.path.join(str(tmp_path_factory.mktemp("drive")), "AUDIENCE")
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", raw_dir, "--out", out, "--build-date", BUILD_DATE,
                   "--allow-unconfirmed-rules", "--insecure-test-crypto", "--test-kdf"])
    return out


@pytest.fixture()
def store(drive):
    from audience_engine.store import AudienceStore
    s = AudienceStore.open(drive, PASSPHRASE)
    yield s
    s.close()


@pytest.fixture(scope="session")
def rules():
    import datetime as dt
    import pipeline
    return pipeline.load_rules(os.path.join(ROOT, "compliance.yaml"), dt.date.fromisoformat(BUILD_DATE))
