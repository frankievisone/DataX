"""Changing a drive's passphrase: the data stays as it is, the keys are re-wrapped."""
import os
import shutil
import subprocess
import sys

import pytest

from conftest import PASSPHRASE, ROOT

NEW = "a brand new long passphrase"


@pytest.fixture()
def copy(drive, tmp_path):
    out = str(tmp_path / "AUDIENCE")
    shutil.copytree(drive, out, ignore=shutil.ignore_patterns("tmp", "exports"))
    return out


def open_(root, pw):
    from audience_engine.store import AudienceStore
    return AudienceStore.open(root, pw)


def verify(root):
    p = subprocess.run([sys.executable, os.path.join(ROOT, "build", "verify_drive.py"), root],
                       capture_output=True, text=True)
    return p.returncode == 0, p.stdout


def test_change_keeps_everything_and_old_passphrase_stops_working(copy):
    from audience_engine.store import Audience, UnlockError
    aud = Audience("person", "geo.state=OH")
    s = open_(copy, PASSPHRASE)
    before = s.count(aud)
    s.optout("email", "someone@example.com", "person")
    s.saved_put("Ohio", aud)
    saved = [x["name"] for x in s.saved_list()]
    s.change_passphrase(PASSPHRASE, NEW)
    s.close()

    with pytest.raises(UnlockError, match="Wrong passphrase"):
        open_(copy, PASSPHRASE)
    s = open_(copy, NEW)
    try:
        assert s.count(aud) == before
        assert any(e["value"] == "someone@example.com" for e in s.optouts.entries)
        assert [x["name"] for x in s.saved_list()] == saved and "Ohio" in saved
    finally:
        s.close()
    ok, out = verify(copy)
    assert ok, out

    # And again, from a drive that already has a wrapped key.
    s = open_(copy, NEW)
    s.change_passphrase(NEW, "third time it is changed")
    s.close()
    assert open_(copy, "third time it is changed").count(aud) == before
    assert verify(copy)[0]


def test_refused_without_the_right_current_passphrase_or_a_good_new_one(copy):
    from audience_engine.store import UnlockError
    import json
    path = os.path.join(copy, "data", "keyinfo.json")
    original = open(path).read()
    s = open_(copy, PASSPHRASE)
    try:
        with pytest.raises(UnlockError):
            s.change_passphrase("not the passphrase", NEW)
        with pytest.raises(ValueError, match="at least 12"):
            s.change_passphrase(PASSPHRASE, "short")
        with pytest.raises(ValueError, match="same"):
            s.change_passphrase(PASSPHRASE, PASSPHRASE)
    finally:
        s.close()
    assert open(path).read() == original
    assert "wrapped_key_b64" not in json.loads(original)


def test_wrapped_keys_round_trip():
    from audience_engine.crypto import (TEST_KDF, WrongPassphrase, derive_keys, rewrap,
                                        unlock_keys)
    info = dict(TEST_KDF, salt_b64="AAECAwQFBgcICQoLDA0ODw==")
    keys = derive_keys("first passphrase here", info)
    wrapped = rewrap(keys, "second passphrase here", info)
    assert wrapped["salt_b64"] != info["salt_b64"]
    assert unlock_keys("second passphrase here", wrapped) == keys
    with pytest.raises(WrongPassphrase):
        unlock_keys("first passphrase here", wrapped)


def test_cli_change_passphrase(copy):
    env = {**os.environ, "AUD_DRIVE": copy, "AUD_PASSPHRASE": PASSPHRASE, "AUD_NEW_PASSPHRASE": NEW}
    p = subprocess.run([sys.executable, "-m", "audience_engine.cli", "change-passphrase"], env=env,
                       cwd=os.path.join(ROOT, "engine"), capture_output=True, text=True)
    assert p.returncode == 0, p.stderr
    assert "Passphrase changed" in p.stdout
    open_(copy, NEW).close()


def test_manifest_written_on_windows(copy):
    # The pipeline writes MANIFEST.sha256 in text mode, so on Windows its lines end in \r\n.
    m = os.path.join(copy, "MANIFEST.sha256")
    with open(m, "rb") as f:
        lf = f.read().replace(b"\r\n", b"\n")
    with open(m, "wb") as f:
        f.write(lf.replace(b"\n", b"\r\n"))
    s = open_(copy, PASSPHRASE)
    s.change_passphrase(PASSPHRASE, NEW)
    s.close()
    with open(m, "rb") as f:
        after = f.read()
    assert after.count(b"\r\n") == after.count(b"\n")
    ok, out = verify(copy)
    assert ok, out
