"""Passphrase -> keys, and the small encrypted opt-out file.

One passphrase unlocks everything. Argon2id stretches it into 64 bytes:
  - bytes 0-31  -> the DuckDB database key (passed as hex to ENCRYPTION_KEY)
  - bytes 32-63 -> the AES-256-GCM key for the opt-out file

The salt and Argon2 settings live in data/keyinfo.json (not secret). The passphrase and
the derived keys are never written to disk.

Changing the passphrase (keyinfo with "wrapped_key_b64"): the 64 key bytes stay the same,
so the database and the encrypted lists are not rewritten. Instead they are stored in
keyinfo.json encrypted with AES-256-GCM under a key-encryption key, bytes 0-31 of
Argon2id(new passphrase, new salt):
    wrapped_key_b64 = base64(nonce(12) || AES-GCM(kek, nonce, key bytes, AAD=b"AUDKEY2"))
A drive built by the pipeline has no wrapped key until its passphrase is first changed;
its key bytes are then the ones the build derived. Copies of the drive made before a
change (backups) keep the old keyinfo.json, so they still open with the old passphrase.
"""
from __future__ import annotations

import base64
import json
import os
from dataclasses import dataclass

from argon2.low_level import Type, hash_secret_raw
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

DEFAULT_KDF = {"kdf": "argon2id", "time_cost": 3, "memory_cost_kib": 262144, "parallelism": 2,
               "version": 1}
# Light settings for automated tests only.
TEST_KDF = {"kdf": "argon2id", "time_cost": 1, "memory_cost_kib": 8192, "parallelism": 1,
            "version": 1}


@dataclass
class Keys:
    db_key_hex: str
    optout_key: bytes


def new_keyinfo(test_mode: bool = False) -> dict:
    info = dict(TEST_KDF if test_mode else DEFAULT_KDF)
    info["salt_b64"] = base64.b64encode(os.urandom(16)).decode()
    return info


def _argon2(passphrase: str, keyinfo: dict) -> bytes:
    if not passphrase:
        raise ValueError("Passphrase is empty")
    return hash_secret_raw(
        secret=passphrase.encode("utf-8"),
        salt=base64.b64decode(keyinfo["salt_b64"]),
        time_cost=int(keyinfo["time_cost"]),
        memory_cost=int(keyinfo["memory_cost_kib"]),
        parallelism=int(keyinfo["parallelism"]),
        hash_len=64,
        type=Type.ID,
    )


def derive_keys(passphrase: str, keyinfo: dict) -> Keys:
    """Keys straight from the passphrase (a drive whose passphrase was never changed)."""
    raw = _argon2(passphrase, keyinfo)
    return Keys(db_key_hex=raw[:32].hex(), optout_key=raw[32:])


WRAP_AAD = b"AUDKEY2"
MIN_PASSPHRASE = 12


class WrongPassphrase(ValueError):
    pass


def unlock_keys(passphrase: str, keyinfo: dict) -> Keys:
    """The drive's keys from its passphrase, for either kind of keyinfo.json.
    Raises WrongPassphrase when a wrapped key does not open (the database open catches a
    wrong passphrase on a drive without one)."""
    if "wrapped_key_b64" not in keyinfo:
        return derive_keys(passphrase, keyinfo)
    kek = _argon2(passphrase, keyinfo)[:32]
    blob = base64.b64decode(keyinfo["wrapped_key_b64"])
    try:
        raw = AESGCM(kek).decrypt(blob[:12], blob[12:], WRAP_AAD)
    except Exception:
        raise WrongPassphrase("Wrong passphrase") from None
    if len(raw) != 64:
        raise WrongPassphrase("Wrong passphrase")
    return Keys(db_key_hex=raw[:32].hex(), optout_key=raw[32:])


def check_new_passphrase(old: str, new: str) -> None:
    if len(new) < MIN_PASSPHRASE:
        raise ValueError(f"Use at least {MIN_PASSPHRASE} characters for the new passphrase "
                         "(several random words are best)")
    if new == old:
        raise ValueError("The new passphrase is the same as the current one")


def rewrap(keys: Keys, new_passphrase: str, keyinfo: dict, salt: bytes | None = None,
           nonce: bytes | None = None) -> dict:
    """A new keyinfo.json that opens the same keys with `new_passphrase` (same Argon2
    settings, new salt). `salt` and `nonce` are for test fixtures only."""
    info = {k: keyinfo[k] for k in ("kdf", "time_cost", "memory_cost_kib", "parallelism", "version")}
    info["salt_b64"] = base64.b64encode(salt or os.urandom(16)).decode()
    kek = _argon2(new_passphrase, info)[:32]
    nonce = nonce or os.urandom(12)
    raw = bytes.fromhex(keys.db_key_hex) + keys.optout_key
    info["wrapped_key_b64"] = base64.b64encode(nonce + AESGCM(kek).encrypt(nonce, raw, WRAP_AAD)).decode()
    return info


def load_keyinfo(path: str) -> dict:
    with open(path) as f:
        return json.load(f)


def save_keyinfo(path: str, info: dict) -> None:
    """Write keyinfo.json whole or not at all: a half-written file would lock everyone out."""
    tmp = path + ".new"
    with open(tmp, "w") as f:
        json.dump(info, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)


MAGIC = b"AUDOPT1"


def encrypt_blob(key: bytes, plaintext: bytes) -> bytes:
    nonce = os.urandom(12)
    return MAGIC + nonce + AESGCM(key).encrypt(nonce, plaintext, MAGIC)


def decrypt_blob(key: bytes, blob: bytes) -> bytes:
    if not blob.startswith(MAGIC):
        raise ValueError("Not an opt-out file")
    nonce = blob[len(MAGIC):len(MAGIC) + 12]
    return AESGCM(key).decrypt(nonce, blob[len(MAGIC) + 12:], MAGIC)
