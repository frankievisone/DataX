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
