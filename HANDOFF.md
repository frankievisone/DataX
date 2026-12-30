# Handoff: DataX, the offline audience search app

This file is for the next person, or the next Claude account, picking up this project.
Read it first, then `CLAUDE.md` (rules, status, decisions), then `SPEC.md` (the full
spec). `docs/phase-plans.md` has the checklist and done-check for each phase.

Updated 2026-12-19, after session thirteen (typo-tolerant search with a shared thesaurus, adding several traits at once, a plain-words USER GUIDE.txt for the team on the drive; full verification, release builds and the session audit re-run).
**On your own computer, start with `docs/LOCAL-HANDOFF-PROMPT.md`**: one prompt that takes a fresh clone to a drive ready for the real data. Last commit: see `git log -1`.

---

## 1. What this is, in one paragraph

A desktop app that runs from an encrypted SanDisk Extreme drive, with no install and no
network, on Windows, macOS and Linux. You unlock the drive with a passphrase, build an
audience from traits and places (people, or people at businesses), see a count and a
masked preview, and export a CSV. Opt-outs, saved audiences and an export log are kept
encrypted on the drive. Stack: Tauri 2 (Rust) shell, React + TypeScript UI, a Rust query
core (`core/`, DuckDB 2.0.1 bundled, Roaring bitmaps, Argon2id, AES-GCM), and a Python
reference engine (`engine/`) that is the **oracle**: Rust and the UI must give exactly
the same answers. Python also has the build pipeline and the synthetic data generator.

## 2. Hard rules (copied from CLAUDE.md, do not relax)

1. **Never read, open, list or copy real data.** Only synthetic data from `synth/` may be
   used in a Claude session. A drive without `"synthetic": true` in `manifest.json` is
   real: stop and ask.
2. **The finished app makes no network calls.** No HTTP clients, telemetry, updaters,
   CDN assets. `npm run check:offline` enforces this, including Tauri permissions.
3. **Compliance rules live in `compliance.yaml`, never in code.**
4. **Never commit data** (Parquet, DuckDB, CSV, drive folders are git-ignored).
5. **The Python engine is the oracle.** Change Python first, regenerate the answer key
   (`tests/golden/make_golden.py`), then make Rust and the UI match it.

## 3. Where things stand

| Phase | State |
| --- | --- |
| 0–2 Setup, synthetic data, build pipeline | Done |
| 3 Query core (Python + Rust) | Done. Rust matches Python byte-for-byte on the answer key and on a 2 M-person drive |
| 3c Plain-words search model | **Done except one download**: all-MiniLM-L6-v2 chosen and tested, **98.2 % top-5** (keywords 61.8 %), Python = Rust. Fetch it with `packaging/fetch_model.py` where huggingface.co is reachable |
| 4 Desktop app | Done: all 33 commands (incl. export presets, opt-out activity log, saved view notes/folders/column layouts), full UI in the approved **DataX design** (docs/ui-screens.md; app named DataX, DataX icons, loading states built from the logo), with "with email / with phone" counts. Linux: a whole session leaves nothing on the host and makes no network connection (audited). **CI on GitHub passes on Linux, macOS and Windows**, including the full Rust suite against the answer key and the app command tests. Not yet run by hand on a Mac or Windows PC |
| 5 Packaging | Linux AppImage built, put on a test drive with `packaging/assemble_drive.py`, verified, started via `start-linux.sh`. Release workflow (`package`) **builds all three apps on GitHub** (Linux AppImage, universal Mac app, Windows exe, each with its command-line tool) as `.tar.gz`. The frozen WebView2 runtime is added once its download link is pinned (item 2 below); until then the exe uses the WebView2 built into Windows 10/11. Unsigned until certificates exist. `source/` (vendored deps) done and an offline rebuild proven |
| 6 Real data | Waiting on the data engineers; done by the owner, outside Claude |

The code is on GitHub at **github.com/frankievisone/DataX** (branch `main`).
`ci` runs on every push (quick suite on all three OSes; add `[full]` to a commit message, or
run it by hand, for the full Rust suite). `package` is run by hand from the Actions tab and
uploads the three app builds as artifacts.

## 4. Get the code running

Everything is on GitHub: **github.com/frankievisone/DataX** (public, branch
`main`), code only (data is git-ignored, test fixtures are synthetic). CI runs on Linux,
macOS and Windows on every push; run the `package` workflow from the Actions tab for the
three app builds (`datax-<os>.tar.gz`; unpack with `tar -xzf`). The old handoff zip is
out of date: clone instead.

```bash
git clone https://github.com/frankievisone/DataX.git datax && cd datax
git log --oneline -5
```

### Tools to install on your computer

Install the pinned tools, then run `python scripts/verify_all.py` (section 5).

- Python 3.12 (3.13 also works), Rust **1.97.0** (`rustup toolchain install 1.97.0`),
  Node **22.23.5** (`app/ui/.nvmrc`), git.
- Linux: `sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev patchelf`
- macOS: Xcode command-line tools. Windows: Visual Studio Build Tools (C++), WebView2.
- Local runs can reach huggingface.co, so Phase 3c can be done there.

## 5. Check that everything works (all of this passed at handoff, on Linux)

**One command, any OS:** from the project's virtual environment,
`python scripts/verify_all.py` runs every suite below in order and prints one line per
step, ending with **Everything passed.** `--quick` skips the DuckDB suites (minutes
instead of the first 15-20 minute DuckDB compile); `--list` and `--only <step>` run part.

**Set up a build machine in one command:** `python scripts/setup_computer.py` (then docs/DATA-DAY.md).
**Quickest check on the build machine:** `python scripts/ready.py --model <model folder>`
checks Python, packages, httpfs, RAM, disk, the model and `compliance.yaml`, then rehearses
data day on synthetic data. The full developer suites:

```bash
python -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt
python -m pytest -q tests                                        # 189 passed
python tests/golden/make_golden.py --check --keep /tmp/golden-drive  # "Answer key matches."
cd core && cargo test                                            # 18 passed, no DuckDB
AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release --features db   # 42 passed
cd ../app/ui && npm ci && npm test                               # 110 passed
npx tsc -b --noEmit && npm run build && npm run check:offline
cd ../src-tauri && CARGO_TARGET_DIR=../../core/target AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release   # 11 passed
cd ../.. && sh scripts/cross-check.sh                            # 6 x ok (Windows + 2 Macs; Linux only)
```

Build the Linux app (also builds the UI; run from `app/src-tauri`):

```bash
CARGO_TARGET_DIR=../../core/target npx --prefix ../ui tauri build --bundles appimage -- --locked
```

Try the UI in a browser with mock data: `cd app/ui && npm run dev` (port 1420).
The golden test drive's passphrase is in `tests/golden/answers.json` (synthetic only).

## 6. What's left, in order

Each item: what to do, then how you know it's done.

1. **Phase 3c, fetch the search model** (needs huggingface.co, so on your machine). The
   model is chosen and tested (all-MiniLM-L6-v2: 98.2 % top-5 vs 61.8 %, 4 ms in Rust).
   Run `python packaging/fetch_model.py --out models/all-MiniLM-L6-v2`; it stops unless
   every file matches the pinned SHA-256. *Done when* it prints "Model folder ready" and
   `bench/search_eval.py` on a drive built with `--model` shows 98.2 %.
2. **Pin the WebView2 runtime** (5 minutes, needs a browser): Microsoft's page draws its
   download links with JavaScript, so the workflow can't find them itself. On
   developer.microsoft.com/microsoft-edge/webview2 > Fixed Version, pick x64, copy the
   `.cab` link; download it once and get its SHA-256 (`sha256sum` / `Get-FileHash`). Add
   both as repository variables `WEBVIEW2_CAB_URL` and `WEBVIEW2_CAB_SHA256` (Settings >
   Secrets and variables > Actions > Variables) and rerun `package`.
3. **Try the three app builds** from the `package` run's artifacts on a synthetic drive
   (`packaging/assemble_drive.py`), on a real Mac and Windows PC. Check nothing is left
   in the home folder / AppData after a session (Linux: `scripts/linux-session-audit.sh`).
4. **Signing (Phase 5).** Add the secrets below and rerun `package`.
   *Done when* the Mac app opens from exFAT with Wi-Fi off (notarized and stapled) and
   the Windows exe runs without SmartScreen blocking it.
5. **Real-machine test with the SanDisk drive** (docs/cross-platform.md matrix: Windows 10/11, macOS
   13+, Ubuntu 22.04/24.04, Fedora; 16 GB and 32 GB+). Done by the owner. *Done when* a
   fresh machine of each OS with no internet runs the app from the drive and the
   benchmark meets SPEC.md targets.
6. **Phase 6, real data:** `docs/DATA-DAY.md` (one page) and `docs/real-data-runbook.md`, by the owner, **outside Claude**.
   First run `python build/check_delivery.py --raw <delivery>`: its report has only counts
   and column names, so it is the one thing from the real data that may be shared with
   Claude when something needs fixing.

## 7. Needs the owner (Claude can't do these)

- An Apple Developer ID and a Windows code-signing certificate. Repo secrets expected by
  `package.yml`: `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`,
  `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`, `WINDOWS_CERTIFICATE`,
  `WINDOWS_CERTIFICATE_PASSWORD`.
- One run of `packaging/fetch_model.py` on a machine that can reach huggingface.co.
- Real data inputs (docs/data-request.md) and the SanDisk drive test machines.

## 8. Things learned the hard way

- **First DuckDB build is slow:** `cargo build --features db` compiles bundled DuckDB,
  about 15–20 minutes on 2 vCPUs. Share it with the app: `CARGO_TARGET_DIR=../../core/target`.
  A `cargo` that looks stuck is usually downloading crates; `cargo fetch` first shows it.
- **`tauri build` runs `beforeBuildCommand` from `app/`**, so it is `npm --prefix ui run build`
  (fixed in session four). Run the Tauri CLI from `app/src-tauri` as shown above.
- **DuckDB 2.x:** fetch each result fully before the next statement; stream on a separate
  cursor (`engine/audience_engine/compat.py`). Python and Rust DuckDB versions are pinned
  together (`duckdb==2.0.1` / crate `=1.20001.0`): upgrade both and rerun the answer key.
- **UI tests in jsdom:** the virtualized table renders nothing unless element sizes are
  stubbed (`app/ui/src/setupTests.ts`); use `scrollTop = 0`, not `scrollTo`.
- **No `window.prompt`/`confirm`** in the UI (not every web view has them).
- **The opener plugin is used from Rust only** (`reveal_export`); the UI has no opener
  permission and the offline check fails if one is added.
- **No `rust-toolchain.toml`** on purpose (it forces a download where rust-lang.org is blocked).
- In the default cloud environment, huggingface.co is blocked; GitHub, npm, PyPI and
  crates.io work.
- **Web views write to the host even in incognito** (Tauri always gives them a data
  folder). The window is therefore created in code (`app/src-tauri/src/lib.rs`) with its
  data folder on the drive. Don't move the window back into `tauri.conf.json`.
- **Windows needs `icon.ico`** or the build fails; icons are committed in `app/src-tauri/icons`.
- **`tract-onnx` assembles kernels on Windows** with `ml64.exe`/`lib.exe` (Visual Studio
  Build Tools have them; the cross-check uses LLVM stand-ins).
- **`pip download` ignores other platforms' markers**: `make_source.py` fetches
  `pyreadline3` for Windows explicitly.
- **Line endings:** `.gitattributes` forces LF; without it a Windows checkout would change
  file hashes the answer key depends on.
- **Windows refuses to flush a read-only handle** (`File::open(..).sync_all()` is "Access is
  denied"): open files for writing before `sync_all`. Only the full Windows suite (answer-key
  exports) caught it, so run the full suite (`[full]` in a commit message, or "Run workflow")
  after touching file handling. The nightly full run (06:17 UTC) had not fired yet on
  2026-12-15; check the Actions tab shows "schedule" runs, or start one by hand.
- **Files written in text mode on Windows have `\r\n` line endings** (e.g. `MANIFEST.sha256`
  from the pipeline): code that edits such a file keeps them as they are.
- **GitHub's macOS runners can be scarce:** a Mac job that never starts is cancelled after
  15 minutes with no steps run. That is the queue, not the code: use "Re-run failed jobs".

## 9. Prompt to start the next session

**On your own computer, end to end:** paste the prompt in `docs/LOCAL-HANDOFF-PROMPT.md`
into Claude Code in an empty folder. It clones the repo, installs the pinned tools, runs
every suite, fetches the search model, runs `ready.py`, the release builds and a synthetic
rehearsal on the SanDisk drive, then hands data day to you (Claude never touches the real data).

**Changing the drive's passphrase:** in the app, Settings (⌘/Ctrl ,) > Passphrase, or
`python -m audience_engine.cli change-passphrase`. Backups keep the old one until you copy
`data/keyinfo.json` and `MANIFEST.sha256` onto them (docs/real-data-runbook.md).

A shorter prompt for a cloud session, in the repo:

> Read HANDOFF.md, CLAUDE.md and SPEC.md. Follow the hard rules in CLAUDE.md exactly:
> synthetic data only, no network in the app, Python is the oracle. First run the checks in
> HANDOFF.md section 5 and tell me the results. Then work through section 6 in order,
> starting with whatever doesn't need anything from me. Test each item, commit it, and
> update CLAUDE.md and docs/phase-plans.md as you go. Ask me before anything that needs
> certificates, accounts, or real data.
