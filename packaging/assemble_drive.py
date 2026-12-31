"""Put the built apps onto a drive folder made by build/pipeline.py (Phase 5).

    python packaging/assemble_drive.py --drive /Volumes/DATAX/AUDIENCE \
        --linux-appimage dist/DataX.AppImage --linux-cli dist/linux/audience-core \
        --windows-exe dist/DataX.exe --windows-cli dist/audience-core.exe \
        --windows-webview2 dist/webview2 \
        --mac-app dist/DataX.app --mac-cli dist/mac/audience-core

Any subset of platforms can be given; run it again later to add the others. It copies:

    app/linux/DataX.AppImage  app/linux/audience-core  app/linux/start-linux.sh
    app/windows/DataX.exe     app/windows/audience-core.exe  app/windows/webview2/
    app/mac/DataX.app         app/mac/audience-core
    START HERE.txt  USER GUIDE.txt  and one "Open DataX - <system>" file per app on the drive

and rewrites MANIFEST.sha256 with every app file added, so build/verify_drive.py checks the
apps on each clone as well as the data. The data lines are kept exactly as the pipeline
wrote them: this script never opens the data files.
"""
from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
DATA_PREFIXES = ("data/",)
SKIP = {".DS_Store"}


def sha256(path: str, buf: int = 8 << 20) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(buf):
            h.update(chunk)
    return h.hexdigest()


def copy(src: str, dst: str) -> None:
    if not os.path.exists(src):
        sys.exit(f"Not found: {src}")
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.isdir(src):
        if os.path.exists(dst):
            shutil.rmtree(dst)
        # symlinks=True keeps a macOS .app bundle (and its signature) intact.
        shutil.copytree(src, dst, symlinks=True)
    else:
        shutil.copy2(src, dst)
    print(f"  {dst}")  # not relpath: on Windows the drive and the current folder can be on different letters


# Plain-text files at the top of the drive, for whoever plugs it in.
TOP_FILES = ("START HERE.txt", "USER GUIDE.txt")
# One file to open per system, at the top of the drive; each only starts the app under app/.
OPENERS = {"Open DataX - Windows.cmd": "app/windows/DataX.exe",
           "Open DataX - Mac.command": "app/mac/DataX.app",
           "Open DataX - Linux.sh": "app/linux/DataX.AppImage"}


def app_files(drive: str) -> list[str]:
    """Every regular file under app/ plus the guides and "Open DataX" files at the top, as drive-relative POSIX paths."""
    out = []
    for root, dirs, files in os.walk(os.path.join(drive, "app")):
        dirs.sort()
        for name in sorted(files):
            if name in SKIP or name.startswith("._"):
                continue
            p = os.path.join(root, name)
            if os.path.islink(p):
                continue
            out.append(os.path.relpath(p, drive).replace(os.sep, "/"))
    for name in (*TOP_FILES, *OPENERS):
        if os.path.exists(os.path.join(drive, name)):
            out.append(name)
    return out


def rewrite_manifest(drive: str) -> int:
    path = os.path.join(drive, "MANIFEST.sha256")
    if not os.path.exists(path):
        sys.exit(f"No MANIFEST.sha256 in {drive}: build the data with build/pipeline.py first.")
    with open(path) as f:
        data_lines = [ln.rstrip("\n") for ln in f if ln.strip() and ln.split("  ", 1)[1].startswith(DATA_PREFIXES)]
    lines = data_lines + [f"{sha256(os.path.join(drive, rel))}  {rel}" for rel in app_files(drive)]
    tmp = path + ".new"
    with open(tmp, "w", newline="\n") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(tmp, path)
    return len(lines) - len(data_lines)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--drive", required=True, help="the AUDIENCE folder")
    ap.add_argument("--linux-appimage")
    ap.add_argument("--linux-cli")
    ap.add_argument("--windows-exe")
    ap.add_argument("--windows-cli")
    ap.add_argument("--windows-webview2", help="extracted WebView2 Fixed Version runtime folder")
    ap.add_argument("--mac-app", help="the .app bundle (universal, signed, notarized, stapled)")
    ap.add_argument("--mac-cli")
    a = ap.parse_args(argv)
    d = a.drive
    if not os.path.exists(os.path.join(d, "data", "keyinfo.json")):
        sys.exit(f"{d} does not look like an AUDIENCE folder (no data/keyinfo.json).")
    print("Copying:")
    plan = [
        (a.linux_appimage, "app/linux/DataX.AppImage"),
        (a.linux_cli, "app/linux/audience-core"),
        (a.windows_exe, "app/windows/DataX.exe"),
        (a.windows_cli, "app/windows/audience-core.exe"),
        (a.windows_webview2, "app/windows/webview2"),
        (a.mac_app, "app/mac/DataX.app"),
        (a.mac_cli, "app/mac/audience-core"),
    ]
    for src, rel in plan:
        if src:
            copy(src, os.path.join(d, *rel.split("/")))
    if a.windows_webview2 and not os.path.exists(os.path.join(d, "app", "windows", "webview2", "msedgewebview2.exe")):
        print("WARNING: no msedgewebview2.exe in the WebView2 folder; the app falls back to the host's WebView2.")
    if a.linux_appimage or os.path.exists(os.path.join(d, "app", "linux")):
        copy(os.path.join(HERE, "linux", "start-linux.sh"), os.path.join(d, "app", "linux", "start-linux.sh"))
    for name in TOP_FILES:
        copy(os.path.join(HERE, name), os.path.join(d, name))
    for name, app in OPENERS.items():
        if os.path.exists(os.path.join(d, *app.split("/"))):
            copy(os.path.join(HERE, "open", name), os.path.join(d, name))
    n = rewrite_manifest(d)
    print(f"MANIFEST.sha256 now lists {n} app file(s) besides the data.")
    print("Next: python build/verify_drive.py on this folder, then on every clone.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
