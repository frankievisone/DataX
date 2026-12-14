"""Put the full project and every dependency on the drive, so it can be rebuilt offline.

    python packaging/make_source.py --out /Volumes/T7/AUDIENCE/source

Years from now, with no internet, someone can rebuild the app from `source/` with only the
pinned tools installed (Rust 1.97.0, Node 22.23.5, Python 3.12). It writes:

    source/audience-search/                 the committed project (git archive of HEAD: no
                                            data, no build output, nothing git-ignored)
    source/audience-search/vendor/          every Rust crate for core/ and app/src-tauri/
                                            (cargo vendor), wired up in .cargo/config.toml
    source/audience-search/app/ui/npm-cache/  every npm package, for Linux, macOS (Apple
                                            silicon and Intel) and Windows
    source/audience-search/wheels/          Python wheels for the pipeline, the same 4
                                            platforms, Python 3.12 (gaps in MISSING.txt)
    source/REBUILD.txt                      the offline rebuild steps
    source/MANIFEST.sha256                  checksums (python build/verify_drive.py source)

Needs the network while it runs, once. --skip-deps writes only the project and the
instructions (for tests, or to refresh the code without downloading again).
"""
from __future__ import annotations

import argparse
import hashlib
import io
import os
import shutil
import subprocess
import sys
import tarfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROJECT = "audience-search"

# (npm --os, npm --cpu, pip --platform tags) for every computer the drive supports.
PLATFORMS = [
    ("linux", "x64", ["manylinux_2_28_x86_64", "manylinux_2_17_x86_64", "manylinux2014_x86_64"]),
    ("darwin", "arm64", ["macosx_11_0_arm64", "macosx_12_0_arm64", "macosx_13_0_arm64", "macosx_14_0_arm64",
                        "macosx_10_9_universal2", "macosx_10_13_universal2"]),
    ("darwin", "x64", ["macosx_10_13_x86_64", "macosx_10_15_x86_64", "macosx_12_0_x86_64", "macosx_13_0_x86_64",
                      "macosx_10_9_universal2", "macosx_10_13_universal2"]),
    ("win32", "x64", ["win_amd64"]),
]
PYTHON_VERSION = "3.12"

REBUILD = """\
Rebuild the Audience Search app from this folder, with no internet
==================================================================

Everything the build needs is here except the three pinned tools. Install them first,
from installers kept with this drive or from any copy you trust:

  Rust 1.97.0     (rustup toolchain install 1.97.0, or the standalone installer)
  Node 22.23.5
  Python 3.12     (only for the build pipeline, not for the app)
  Linux also needs: libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev patchelf
  macOS needs the Xcode command-line tools; Windows the Visual Studio C++ build tools.

Copy audience-search/ to the computer's own disk first (building on the drive is slow).
Then, from inside it:

1. The user interface (uses app/ui/npm-cache, no downloads):

     cd app/ui
     npm ci --offline --cache npm-cache
     npm test
     npm run build
     cd ../..

2. The app and the command-line tool (uses vendor/ through .cargo/config.toml).
   Set CARGO_TARGET_DIR to one folder first, so DuckDB is compiled once for both:
     macOS/Linux:  export CARGO_TARGET_DIR="$PWD/target"
     Windows:      set CARGO_TARGET_DIR=%CD%\target

     cd app/src-tauri
     cargo build --release --offline --locked --features custom-protocol
     cd ../../core
     cargo build --release --offline --locked --features db --bin audience-core
     cd ..

   The first build compiles DuckDB: allow 10-30 minutes (it took 17 + 11 minutes on a
   2-core cloud machine when this was tested with the network switched off).
   The app is target/release/audience-search (.exe on Windows), the command-line tool
   target/release/audience-core.
   To make the AppImage or Mac .app, see .github/workflows/package.yml: the bundlers
   download helper tools, so bundle on a computer that is online, or use the plain
   executable.

3. Optional, the Python pipeline and tests:

     python -m venv .venv
     (Windows: .venv\\Scripts\\activate   others: . .venv/bin/activate)
     pip install --no-index --find-links wheels -r requirements.txt
     (wheels/MISSING.txt, if present, lists packages with no wheel for a platform)
     python -m pytest -q tests

Check this folder for damage first:  python audience-search/build/verify_drive.py .
(run from the folder that holds this file; it reads MANIFEST.sha256).
"""


def run(cmd: list[str], cwd: str, env: dict | None = None, quiet_fail: bool = False) -> str:
    print("  $", " ".join(cmd), flush=True)
    r = subprocess.run(cmd, cwd=cwd, env={**os.environ, **(env or {})}, text=True,
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if r.returncode != 0:
        if quiet_fail:
            raise RuntimeError(r.stderr[-2000:])
        sys.stderr.write(r.stdout[-4000:] + r.stderr[-4000:])
        raise SystemExit(f"Failed ({r.returncode}): {' '.join(cmd)}")
    return r.stdout


def export_project(repo: str, dest: str) -> None:
    """Committed files of HEAD only: nothing untracked, ignored or uncommitted."""
    dirty = run(["git", "status", "--porcelain", "--untracked-files=no"], repo).strip()
    if dirty:
        print("  Note: uncommitted changes are not included (only HEAD is exported).")
    data = subprocess.run(["git", "archive", "--format=tar", "HEAD"], cwd=repo,
                          check=True, stdout=subprocess.PIPE).stdout
    if os.path.exists(dest):
        shutil.rmtree(dest)
    os.makedirs(dest)
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        tar.extractall(dest, filter="data")
    commit = run(["git", "rev-parse", "HEAD"], repo).strip()
    with open(os.path.join(dest, "SOURCE_COMMIT"), "w") as f:
        f.write(commit + "\n")


def add_cargo_config(project: str, vendored_config: str) -> None:
    """Append cargo vendor's [source] section to the project's .cargo/config.toml."""
    path = os.path.join(project, ".cargo", "config.toml")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    existing = open(path).read() if os.path.exists(path) else ""
    if "[source.crates-io]" in existing:
        return
    with open(path, "a") as f:
        f.write("\n# Added by packaging/make_source.py: build from vendor/ with no network.\n")
        f.write(vendored_config.strip() + "\n")


def vendor_rust(project: str) -> None:
    out = run(["cargo", "vendor", "--locked", "--manifest-path", "core/Cargo.toml",
               "--sync", "app/src-tauri/Cargo.toml", "vendor"], project)
    add_cargo_config(project, out)


def vendor_npm(project: str) -> None:
    ui = os.path.join(project, "app", "ui")
    cache = os.path.join(ui, "npm-cache")
    # npm only fetches the optional native packages (esbuild, rollup, the Tauri CLI) for
    # the platform it is told about, so fill the cache once per supported platform.
    for os_name, cpu, _ in PLATFORMS:
        run(["npm", "ci", "--cache", cache, "--prefer-online", "--ignore-scripts", "--no-audit",
             "--no-fund", f"--os={os_name}", f"--cpu={cpu}"], ui)
        shutil.rmtree(os.path.join(ui, "node_modules"), ignore_errors=True)
    shutil.rmtree(os.path.join(cache, "_logs"), ignore_errors=True)


def requirements(project: str) -> list[str]:
    with open(os.path.join(project, "requirements.txt")) as f:
        return [ln.split("#")[0].strip() for ln in f if ln.split("#")[0].strip()]


# pip download --platform judges "sys_platform" markers by the machine it runs on, not the
# target, so Windows-only requirements are fetched for Windows explicitly.
EXTRA_WINDOWS = ["pyreadline3==3.5.6"]


def vendor_python(project: str) -> list[str]:
    """Wheels for each platform. Returns "<platform>: <requirement>" for any that has none.

    Python is only needed for the build pipeline, so a gap (for example a package that no
    longer publishes Intel Mac wheels) is recorded in wheels/MISSING.txt, not fatal.
    """
    wheels = os.path.join(project, "wheels")
    missing = []
    for os_name, cpu, tags in PLATFORMS:
        base = [sys.executable, "-m", "pip", "download", "-q", "-d", wheels, "--only-binary=:all:",
                "--python-version", PYTHON_VERSION, "--implementation", "cp"]
        for t in tags:
            base += ["--platform", t]
        if os_name == "win32":
            run(base + ["--no-deps"] + EXTRA_WINDOWS, project)
        try:
            run(base + ["-r", "requirements.txt"], project, quiet_fail=True)
            continue
        except RuntimeError:
            pass
        # Something has no wheel here: fetch each requirement on its own to find it.
        for req in [r for r in requirements(project) if ";" not in r]:
            try:
                run(base + [req], project, quiet_fail=True)
            except RuntimeError:
                missing.append(f"{os_name}-{cpu}: {req}")
    if missing:
        with open(os.path.join(wheels, "MISSING.txt"), "w", newline="\n") as f:
            f.write("No Python " + PYTHON_VERSION + " wheel was published for these. On that platform,\n"
                    "run the pipeline on another computer, or install them online once.\n\n")
            f.writelines(m + "\n" for m in missing)
        for m in missing:
            print("  No wheel:", m)
    return missing


def write_manifest(out: str) -> int:
    lines = []
    for root, dirs, files in os.walk(out):
        dirs.sort()
        for name in sorted(files):
            p = os.path.join(root, name)
            rel = os.path.relpath(p, out).replace(os.sep, "/")
            if rel == "MANIFEST.sha256":
                continue
            h = hashlib.sha256()
            with open(p, "rb") as f:
                while chunk := f.read(8 << 20):
                    h.update(chunk)
            lines.append(f"{h.hexdigest()}  {rel}\n")
    with open(os.path.join(out, "MANIFEST.sha256"), "w", newline="\n") as f:
        f.writelines(lines)
    return len(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--out", required=True, help="the drive's source/ folder")
    ap.add_argument("--repo", default=ROOT, help="the git checkout to export (default: this one)")
    ap.add_argument("--skip-deps", action="store_true", help="project and instructions only, no downloads")
    a = ap.parse_args(argv)

    out = os.path.abspath(a.out)
    os.makedirs(out, exist_ok=True)
    project = os.path.join(out, PROJECT)
    print("Project (HEAD):")
    export_project(a.repo, project)
    if not a.skip_deps:
        print("Rust crates:")
        vendor_rust(project)
        print("npm packages (4 platforms):")
        vendor_npm(project)
        print("Python wheels (4 platforms):")
        vendor_python(project)
    with open(os.path.join(out, "REBUILD.txt"), "w", newline="\n") as f:
        f.write(REBUILD)
    n = write_manifest(out)
    print(f"Done: {n} files in {out}, listed in MANIFEST.sha256.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
