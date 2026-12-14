"""Write cross-language fixtures for the Rust core (core/tests/fixtures/).

They prove the Rust code reads exactly what the Python pipeline and engine write:
  - Argon2id key derivation gives the same DuckDB key and opt-out key
  - an opt-out file encrypted by Python decrypts in Rust (and vice versa via the test)
  - Roaring bitmaps serialized by pyroaring deserialize in Rust with the same members

Run after changing crypto.py or the bitmap format:
    python tests/golden/make_fixtures.py
"""
import base64
import json
import os
import sys

import numpy as np
from pyroaring import BitMap

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "engine"))
from audience_engine.crypto import TEST_KDF, DEFAULT_KDF, derive_keys, encrypt_blob  # noqa: E402

OUT = os.path.join(ROOT, "core", "tests", "fixtures")


def main():
    os.makedirs(OUT, exist_ok=True)
    cases = []
    for name, kdf, pw in [("test_kdf", TEST_KDF, "correct horse battery staple"),
                          ("default_kdf", DEFAULT_KDF, "a much longer passphrase with ünïcode 🔒")]:
        info = dict(kdf)
        info["salt_b64"] = base64.b64encode(bytes(range(16))).decode()
        k = derive_keys(pw, info)
        cases.append({"name": name, "passphrase": pw, "keyinfo": info,
                      "db_key_hex": k.db_key_hex, "optout_key_hex": k.optout_key.hex()})
    with open(os.path.join(OUT, "keys.json"), "w") as f:
        json.dump(cases, f, indent=2, ensure_ascii=False)

    key = bytes.fromhex(cases[0]["optout_key_hex"])
    entries = [{"entity": "person", "key": 42, "kind": "email", "value": "a@example.com",
                "added_at": "2026-12-13T19:00:00"}]
    with open(os.path.join(OUT, "optouts.enc"), "wb") as f:
        f.write(encrypt_blob(key, json.dumps(entries).encode()))
    with open(os.path.join(OUT, "optouts.json"), "w") as f:
        json.dump(entries, f)

    rng = np.random.default_rng(3)
    bitmaps = {
        "sparse": BitMap(rng.choice(5_000_000, 3000, replace=False).astype(np.uint32)),
        "dense": BitMap(rng.choice(70_000, 50_000, replace=False).astype(np.uint32)),
        "runs": BitMap(range(1_000_000, 1_300_000)) | BitMap(range(7, 70)),
        "empty": BitMap(),
        "max_u32_region": BitMap([2**32 - 1, 2**32 - 2, 0]),
    }
    meta = {}
    for name, bm in bitmaps.items():
        bm.run_optimize()
        with open(os.path.join(OUT, f"bitmap_{name}.bin"), "wb") as f:
            f.write(bm.serialize())
        arr = list(bm)
        meta[name] = {"cardinality": len(bm), "sum": int(sum(arr)), "first": arr[:5], "last": arr[-5:]}
    with open(os.path.join(OUT, "bitmaps.json"), "w") as f:
        json.dump(meta, f, indent=2)
    print(f"Wrote fixtures to {OUT}")


if __name__ == "__main__":
    main()
