"""Check a drive copy (working drive or backup) against its MANIFEST.sha256.

Usage:
    python build/verify_drive.py /Volumes/DATAX/AUDIENCE
Exit code 0 = every file matches; 1 = something is missing or different.
"""
from __future__ import annotations

import hashlib
import os
import sys


def sha256(path, buf=8 << 20):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(buf):
            h.update(chunk)
    return h.hexdigest()


def verify(root: str) -> bool:
    manifest = os.path.join(root, "MANIFEST.sha256")
    if not os.path.exists(manifest):
        print(f"No MANIFEST.sha256 in {root}")
        return False
    ok = True
    with open(manifest) as f:
        for line in f:
            if not line.strip():
                continue
            digest, rel = line.strip().split("  ", 1)
            path = os.path.join(root, rel)
            if not os.path.exists(path):
                print(f"MISSING  {rel}"); ok = False; continue
            actual = sha256(path)
            print(f"{'OK      ' if actual == digest else 'CHANGED '} {rel}")
            ok &= actual == digest
    print("All files match." if ok else "This copy does NOT match. Do not rely on it.")
    return ok


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print(__doc__); sys.exit(2)
    sys.exit(0 if verify(sys.argv[1]) else 1)
