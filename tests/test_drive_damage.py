"""A drive pulled at the wrong moment, or a damaged file, never loses opt-outs silently and
never leaves an export that looks complete. Same behaviour in core/tests/store.rs."""
import os
import shutil

import pytest

from audience_engine.store import Audience, AudienceStore, UnlockError

from conftest import PASSPHRASE


@pytest.fixture()
def d(drive, tmp_path):
    out = tmp_path / "AUDIENCE"
    shutil.copytree(drive, out)
    for f in ("optouts.enc", "optouts.enc.bak", "optouts.enc.new", "saved.enc", "saved.enc.bak"):
        p = out / "data" / f
        if p.exists():
            p.unlink()
    return out


def add_two(d):
    s = AudienceStore.open(str(d), PASSPHRASE)
    s.optout("email", "first@example.com")
    s.optout("email", "second@example.com")
    s.close()


def values(d):
    s = AudienceStore.open(str(d), PASSPHRASE)
    try:
        return [e["value"] for e in s.optouts.entries], s.info()["warnings"]
    finally:
        s.close()


def test_save_keeps_previous_copy(d):
    add_two(d)
    data = d / "data"
    assert (data / "optouts.enc").exists() and (data / "optouts.enc.bak").exists()
    assert not (data / "optouts.enc.new").exists()
    assert values(d) == (["first@example.com", "second@example.com"], [])


@pytest.mark.parametrize("damage", ["truncated", "empty", "missing", "garbage"])
def test_damaged_list_restored_from_copy_with_warning(d, damage):
    add_two(d)
    main = d / "data" / "optouts.enc"
    blob = main.read_bytes()
    if damage == "truncated":
        main.write_bytes(blob[: len(blob) // 2])
    elif damage == "empty":
        main.write_bytes(b"")
    elif damage == "missing":
        main.unlink()
    else:
        main.write_bytes(os.urandom(len(blob)))
    got, warnings = values(d)
    # .bak holds the list before the last save: the first opt-out
    assert got == ["first@example.com"]
    assert len(warnings) == 1 and "opt-out list" in warnings[0] and "optouts.enc.bak" in warnings[0]
    # repaired: the next open needs no copy
    assert values(d) == (["first@example.com"], [])


def test_pulled_between_renames_uses_newest_copy(d):
    """Drive pulled after X -> X.bak but before X.new -> X: the complete X.new is used."""
    add_two(d)
    data = d / "data"
    shutil.copy(data / "optouts.enc", data / "optouts.enc.new")
    (data / "optouts.enc").unlink()
    got, warnings = values(d)
    assert got == ["first@example.com", "second@example.com"]
    assert "optouts.enc.new" in warnings[0]


def test_no_readable_copy_refuses_to_unlock(d):
    add_two(d)
    for f in ("optouts.enc", "optouts.enc.bak"):
        (d / "data" / f).write_bytes(b"damaged")
    with pytest.raises(UnlockError, match="optouts.enc .*damaged.*Restore"):
        AudienceStore.open(str(d), PASSPHRASE)


def test_saved_audiences_restored_too(d):
    s = AudienceStore.open(str(d), PASSPHRASE)
    s.saved_put("one", Audience("person", "geo.state=OH"))
    s.saved_put("two", Audience("person", "geo.state=TX"))
    s.close()
    (d / "data" / "saved.enc").write_bytes(b"")
    s = AudienceStore.open(str(d), PASSPHRASE)
    try:
        assert [x["name"] for x in s.saved_list()] == ["one"]
        assert "saved audiences" in s.info()["warnings"][0]
    finally:
        s.close()


def test_export_leaves_no_partial_file(d, tmp_path):
    s = AudienceStore.open(str(d), PASSPHRASE)
    try:
        out = tmp_path / "x.csv"
        s.export(Audience("person", "geo.state=OH"), path=str(out))
        assert out.exists() and not (tmp_path / "x.csv.partial").exists()
        # a failing export leaves neither the file nor a partial
        bad = tmp_path / "y.csv"
        with pytest.raises(Exception):
            s.export(Audience("person", "geo.state=OH"), path=str(bad), columns=["no_such_column"])
        assert not bad.exists() and not (tmp_path / "y.csv.partial").exists()
    finally:
        s.close()
