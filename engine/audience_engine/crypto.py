"""Passphrase -> keys, and the small encrypted opt-out file.

One passphrase unlocks everything. Argon2id stretches it into 64 bytes:
  - bytes 0-31  -> the DuckDB database key (passed as hex to ENCRYPTION_KEY)
  - bytes 32-63 -> the AES-256-GCM key for the opt-out file

The salt and Argon2 settings live in data/keyinfo.json (not secret). The passphrase and
the derived keys are never written to disk.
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


def derive_keys(passphrase: str, keyinfo: dict) -> Keys:
    if not passphrase:
        raise ValueError("Passphrase is empty")
    raw = hash_secret_raw(
        secret=passphrase.encode("utf-8"),
        salt=base64.b64decode(keyinfo["salt_b64"]),
        time_cost=int(keyinfo["time_cost"]),
        memory_cost=int(keyinfo["memory_cost_kib"]),
        parallelism=int(keyinfo["parallelism"]),
        hash_len=64,
        type=Type.ID,
    )
    return Keys(db_key_hex=raw[:32].hex(), optout_key=raw[32:])


def load_keyinfo(path: str) -> dict:
    with open(path) as f:
        return json.load(f)


def save_keyinfo(path: str, info: dict) -> None:
    with open(path, "w") as f:
        json.dump(info, f, indent=2)


MAGIC = b"AUDOPT1"


def encrypt_blob(key: bytes, plaintext: bytes) -> bytes:
    nonce = os.urandom(12)
    return MAGIC + nonce + AESGCM(key).encrypt(nonce, plaintext, MAGIC)


def decrypt_blob(key: bytes, blob: bytes) -> bytes:
    if not blob.startswith(MAGIC):
        raise ValueError("Not an opt-out file")
    nonce = blob[len(MAGIC):len(MAGIC) + 12]
    return AESGCM(key).decrypt(nonce, blob[len(MAGIC) + 12:], MAGIC)
