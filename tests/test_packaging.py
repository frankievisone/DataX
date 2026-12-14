"""packaging/assemble_drive.py puts apps on a drive and keeps verify_drive.py meaningful."""
import os
import shutil
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "packaging"))


def test_assemble_drive_adds_apps_to_manifest(drive, tmp_path):
    import assemble_drive
    import verify_drive
    d = str(tmp_path / "AUDIENCE")
    shutil.copytree(drive, d)
    with open(os.path.join(d, "MANIFEST.sha256")) as f:
        data_lines = f.read()
    dist = tmp_path / "dist"
    (dist / "webview2").mkdir(parents=True)
    (dist / "webview2" / "msedgewebview2.exe").write_bytes(b"wv2")
    app = dist / "Audience Search.app" / "Contents" / "MacOS"
    app.mkdir(parents=True)
    (app / "audience-search").write_bytes(b"mac")
    (dist / "x.AppImage").write_bytes(b"appimage")
    (dist / "cli").write_bytes(b"cli")
    assert assemble_drive.main(["--drive", d, "--linux-appimage", str(dist / "x.AppImage"), "--linux-cli", str(dist / "cli"),
                                "--windows-webview2", str(dist / "webview2"), "--mac-app", str(dist / "Audience Search.app")]) == 0
    with open(os.path.join(d, "MANIFEST.sha256")) as f:
        text = f.read()
    assert text.startswith(data_lines)  # data lines kept as the pipeline wrote them
    for rel in ["app/linux/AudienceSearch.AppImage", "app/linux/audience-core", "app/linux/start-linux.sh",
                "app/windows/webview2/msedgewebview2.exe", "app/mac/AudienceSearch.app/Contents/MacOS/audience-search",
                "START HERE.txt"]:
        assert f"  {rel}\n" in text
    assert verify_drive.verify(d)
    # Running it again (e.g. to add Windows later) doesn't duplicate lines.
    assemble_drive.main(["--drive", d])
    with open(os.path.join(d, "MANIFEST.sha256")) as f:
        assert f.read() == text
    # A changed app file is caught on a clone.
    with open(os.path.join(d, "app", "linux", "audience-core"), "ab") as f:
        f.write(b"!")
    assert not verify_drive.verify(d)
