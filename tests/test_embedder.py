"""Phase 3c plumbing with the stand-in model: embedder, pipeline --model, blended search."""
import json
import os
import shutil
import subprocess
import sys

import numpy as np
import pytest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODEL = os.path.join(ROOT, "tests", "fixtures", "standin-model")
PASSPHRASE = "correct horse battery staple"
pytest.importorskip("onnxruntime")


def test_embed_cases_are_up_to_date():
    r = subprocess.run([sys.executable, os.path.join(ROOT, "tests", "golden", "make_embed_cases.py"), "--check"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr


def test_embedder_basics(tmp_path):
    from audience_engine.embedder import Embedder, find_model_dir
    e = Embedder(MODEL)
    v = e.embed_one("homeowners interested in solar")
    assert v.shape == (e.dim,) and v.dtype == np.float32
    assert abs(float(np.sum(v.astype(np.float64) ** 2)) - 1.0) < 1e-6
    assert np.array_equal(v, e.embed_one("homeowners interested in solar"))  # deterministic
    assert e.embed([]).shape == (0, e.dim)
    assert find_model_dir(os.path.dirname(MODEL)) == MODEL
    assert find_model_dir(str(tmp_path)) is None
    bad = tmp_path / "bad"
    shutil.copytree(MODEL, bad)
    cfg = json.loads((bad / "embedder.json").read_text())
    cfg["format"] = 2
    (bad / "embedder.json").write_text(json.dumps(cfg))
    with pytest.raises(ValueError):
        Embedder(str(bad))


@pytest.fixture(scope="module")
def model_drive(raw_dir, tmp_path_factory):
    import pipeline
    out = os.path.join(str(tmp_path_factory.mktemp("mdrive")), "AUDIENCE")
    os.environ["AUD_PASSPHRASE"] = PASSPHRASE
    pipeline.main(["--raw", raw_dir, "--out", out, "--build-date", "2026-12-13", "--allow-unconfirmed-rules",
                   "--insecure-test-crypto", "--test-kdf", "--model", MODEL])
    return out


def test_pipeline_puts_model_and_vectors_on_the_drive(model_drive):
    import verify_drive
    from audience_engine.store import AudienceStore
    assert os.path.isfile(os.path.join(model_drive, "data", "models", "standin-model", "model.onnx"))
    with open(os.path.join(model_drive, "MANIFEST.sha256")) as f:
        assert "data/models/standin-model/model.onnx" in f.read()
    assert verify_drive.verify(model_drive)
    s = AudienceStore.open(model_drive, PASSPHRASE)
    try:
        assert s.meta["embedding_model"]["folder"] == "standin-model"
        for entity in ("person", "business"):
            ix = s.index[entity]
            assert ix.embeddings is not None
            for t, row in zip(ix.traits, ix.embeddings):
                has = bool(np.any(row))
                assert has == (t.domain != "geo"), t.code  # places get no vector
        assert s.embedder() is not None
        kw = [m.trait.code for m in s.search_traits("person", "electric vehicles", use_model=False)]
        md = [m.trait.code for m in s.search_traits("person", "electric vehicles")]
        assert kw[0] == md[0] == "intent.Auto>Electric Vehicles"
        assert len(md) > len(kw)  # the model adds (here random) related suggestions
    finally:
        s.close()


def test_broken_model_falls_back_to_keywords(model_drive, tmp_path):
    from audience_engine.store import AudienceStore
    d = str(tmp_path / "AUDIENCE")
    shutil.copytree(model_drive, d)
    with open(os.path.join(d, "data", "models", "standin-model", "model.onnx"), "wb") as f:
        f.write(b"not a model")
    s = AudienceStore.open(d, PASSPHRASE)
    try:
        kw = [m.trait.code for m in s.search_traits("person", "solar", use_model=False)]
        assert [m.trait.code for m in s.search_traits("person", "solar")] == kw
    finally:
        s.close()


def test_model_search_cases_script(model_drive, tmp_path):
    out = tmp_path / "cases.json"
    r = subprocess.run([sys.executable, os.path.join(ROOT, "tests", "golden", "make_model_search_cases.py"),
                        "--drive", model_drive, "--out", str(out), "--passphrase", PASSPHRASE],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stdout + r.stderr
    doc = json.loads(out.read_text(encoding="utf-8"))
    assert doc["model"]["folder"] == "standin-model" and len(doc["cases"]) > 55
    assert all(c["codes"] for c in doc["cases"] if c["entity"] == "person")
