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
    app = dist / "DataX.app" / "Contents" / "MacOS"
    app.mkdir(parents=True)
    (app / "datax").write_bytes(b"mac")
    (dist / "x.AppImage").write_bytes(b"appimage")
    (dist / "cli").write_bytes(b"cli")
    assert assemble_drive.main(["--drive", d, "--linux-appimage", str(dist / "x.AppImage"), "--linux-cli", str(dist / "cli"),
                                "--windows-webview2", str(dist / "webview2"), "--mac-app", str(dist / "DataX.app")]) == 0
    with open(os.path.join(d, "MANIFEST.sha256")) as f:
        text = f.read()
    assert text.startswith(data_lines)  # data lines kept as the pipeline wrote them
    for rel in ["app/linux/DataX.AppImage", "app/linux/audience-core", "app/linux/start-linux.sh",
                "app/windows/webview2/msedgewebview2.exe", "app/mac/DataX.app/Contents/MacOS/datax",
                "START HERE.txt", "USER GUIDE.txt", "Open DataX - Mac.command", "Open DataX - Linux.sh"]:
        assert f"  {rel}\n" in text
    assert not os.path.exists(os.path.join(d, "Open DataX - Windows.cmd"))  # no Windows app given
    assert verify_drive.verify(d)
    # Running it again (e.g. to add Windows later) doesn't duplicate lines.
    assemble_drive.main(["--drive", d])
    with open(os.path.join(d, "MANIFEST.sha256")) as f:
        assert f.read() == text
    # A changed app file is caught on a clone.
    with open(os.path.join(d, "app", "linux", "audience-core"), "ab") as f:
        f.write(b"!")
    assert not verify_drive.verify(d)


def test_linux_opener_starts_the_app_with_this_drive(tmp_path):
    """From another folder, on a path with spaces, as a real mounted drive has."""
    import subprocess
    import pytest
    if not sys.platform.startswith("linux"):
        pytest.skip("Linux launcher")
    d = tmp_path / "My Drive" / "AUDIENCE"
    (d / "app" / "linux").mkdir(parents=True)
    (d / "data").mkdir()
    (d / "data" / "audience.duckdb").write_bytes(b"x")
    app = d / "app" / "linux" / "DataX.AppImage"
    app.write_text('#!/bin/sh\necho "$@"\n')
    app.chmod(0o755)
    shutil.copy(os.path.join(ROOT, "packaging", "linux", "start-linux.sh"), d / "app" / "linux")
    shutil.copy(os.path.join(ROOT, "packaging", "open", "Open DataX - Linux.sh"), d)
    out = subprocess.run(["sh", str(d / "Open DataX - Linux.sh")], cwd=tmp_path, capture_output=True, text=True)
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip().endswith(f"--drive {d}")


def test_make_source_exports_committed_project_only(tmp_path):
    import subprocess
    import make_source
    import verify_drive
    if subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True).returncode != 0:
        import pytest
        pytest.skip("not a git checkout")
    out = tmp_path / "source"
    assert make_source.main(["--out", str(out), "--skip-deps"]) == 0
    proj = out / "audience-search"
    head = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True).stdout.strip()
    assert (proj / "SOURCE_COMMIT").read_text().strip() == head
    for rel in ["CLAUDE.md", "core/Cargo.lock", "app/src-tauri/Cargo.lock", "app/ui/package-lock.json",
                "requirements.txt", ".cargo/config.toml"]:
        assert (proj / rel).is_file(), rel
    # Only committed files: no build output, environments or data.
    tracked = set(subprocess.run(["git", "ls-files"], cwd=ROOT, capture_output=True, text=True).stdout.split("\n")) - {""}
    exported = {str(p.relative_to(proj)).replace(os.sep, "/") for p in proj.rglob("*") if p.is_file()} - {"SOURCE_COMMIT"}
    assert exported <= tracked
    assert (out / "REBUILD.txt").read_text().count("--offline") >= 2
    assert verify_drive.verify(str(out))


def test_make_source_cargo_config_is_added_once(tmp_path):
    import make_source
    proj = tmp_path / "p"
    (proj / ".cargo").mkdir(parents=True)
    (proj / ".cargo" / "config.toml").write_text('[target.x86_64-pc-windows-msvc]\nrustflags = ["-C", "target-feature=+crt-static"]\n')
    vendored = '[source.crates-io]\nreplace-with = "vendored-sources"\n\n[source.vendored-sources]\ndirectory = "vendor"\n'
    make_source.add_cargo_config(str(proj), vendored)
    make_source.add_cargo_config(str(proj), vendored)
    text = (proj / ".cargo" / "config.toml").read_text()
    assert text.startswith("[target.x86_64-pc-windows-msvc]")  # the static C runtime setting is kept
    assert text.count("[source.crates-io]") == 1 and 'directory = "vendor"' in text
