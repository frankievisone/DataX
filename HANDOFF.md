# Handoff: offline audience search app

This file is for the next person, or the next Claude account, picking up this project.
Read it first, then `CLAUDE.md` (rules, status, decisions), then `SPEC.md` (the full
spec). `docs/phase-plans.md` has the checklist and done-check for each phase.

Handed over 2026-12-14, after the fourth build session. Last commit: see `git log -1`.

---

## 1. What this is, in one paragraph

A desktop app that runs from an encrypted Samsung T7 drive, with no install and no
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
| 3c Plain-words search model | Evaluation harness done (55 queries, keyword baseline **61.8 % top-5**). No model chosen: needs huggingface.co |
| 4 Desktop app | Done and tested **on Linux**: all 18 commands, full UI. Never compiled on Windows or macOS |
| 5 Packaging | Linux AppImage built, put on a test drive with `packaging/assemble_drive.py`, verified, started via `start-linux.sh`. Release workflow for all 3 OSes written but **never run** |
| 6 Real data | Waiting on the data engineers; done by the owner, outside Claude |

Both GitHub workflows (`.github/workflows/ci.yml`, `package.yml`) are written but have
never run, because the project has never been on GitHub. Expect a first round of fixes.

## 4. Get the code running

The handoff zip holds the full repo **with git history** (`.git/` included). Use it, not
older zips: an earlier zip was missing most of the working tree.

```bash
unzip audience-search-handoff.zip && cd audience-search
git log --oneline -3          # should show the session-four commit and the handoff commit
```

### Option A (recommended): put it on GitHub, then use Claude Code on the web

1. Create an **empty private** GitHub repo (no README/licence/.gitignore).
2. From a computer with git, in the unzipped folder:
   ```bash
   git remote remove origin 2>/dev/null; git remote add origin git@github.com:OWNER/REPO.git
   git push -u origin master
   ```
   (No computer handy? Start a Claude Code cloud session with GitHub connected at
   https://claude.ai/connect-github, upload the zip, and ask Claude to push it.)
3. CI (`ci.yml`) then runs on Linux, macOS and Windows on every push. Run the `package`
   workflow by hand from the Actions tab for the three app builds.
4. Start Claude Code sessions with that repo selected.

### Option B: Claude Code on your own computer

Install the pinned tools, then run the checks in section 5.

- Python 3.12 (3.13 also works), Rust **1.97.0** (`rustup toolchain install 1.97.0`),
  Node **22.23.5** (`app/ui/.nvmrc`), git.
- Linux: `sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev librsvg2-dev libayatana-appindicator3-dev patchelf`
- macOS: Xcode command-line tools. Windows: Visual Studio Build Tools (C++), WebView2.
- Local runs can reach huggingface.co, so Phase 3c can be done there.

## 5. Check that everything works (all of this passed at handoff, on Linux)

```bash
python -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt
python -m pytest -q tests                                        # 45 passed
python tests/golden/make_golden.py --check --keep /tmp/golden-drive  # "Answer key matches."
cd core && cargo test                                            # 12 passed, no DuckDB
AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release --features db   # 21 passed
cd ../app/ui && npm ci && npm test                               # 40 passed
npx tsc -b --noEmit && npm run build && npm run check:offline
cd ../src-tauri && CARGO_TARGET_DIR=../../core/target AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release   # 6 passed
```

Build the Linux app (also builds the UI; run from `app/src-tauri`):

```bash
CARGO_TARGET_DIR=../../core/target npx --prefix ../ui tauri build --bundles appimage -- --locked
```

Try the UI in a browser with mock data: `cd app/ui && npm run dev` (port 1420).
The golden test drive's passphrase is in `tests/golden/answers.json` (synthetic only).

## 6. What's left, in order

Each item: what to do, then how you know it's done.

1. **Get CI green on all three OSes.** Push to GitHub; fix whatever `ci.yml` finds on
   macOS and Windows (likely spots: `core/src/sysinfo.rs` RAM detection, `core/src/drives.rs`,
   path handling, the Windows static C runtime in `.cargo/config.toml`).
   *Done when* every job in `ci.yml` passes, including the nightly full Rust suite.
2. **Run the `package` workflow** (manual trigger). *Done when* it produces the AppImage,
   the universal macOS .app and the portable Windows exe, plus `audience-core` for each.
   Unsigned is fine at first.
3. **Small work that needs nothing from the owner:**
   - Update `docs/ui-screens.md` for the session-four screens (location picker, export
     dialog with columns and destination, opt-outs by name and CSV, export log, data info,
     save dialog, shortcuts). It still describes the earlier screens.
   - `source/` on the drive: a `packaging/make_source` script that vendors Rust crates
     (`cargo vendor`) and npm packages so the app can be rebuilt offline; prove one
     offline rebuild. Add a test like `tests/test_packaging.py`.
   - Phase 3c prep: a BERT WordPiece tokenizer in Python (`engine/`) and Rust (`core/`)
     giving identical token ids on shared test cases, so a small model can be dropped in.
4. **Phase 3c, the search model** (needs huggingface.co, so locally or with that host
   allowed). Pick a small CPU sentence-embedding model with a permissive licence
   (MiniLM / bge-small class), store it in `data/models/`, fill `traits.embedding` in
   pipeline step 6, blend cosine similarity into `TraitIndex.search` (the `embed=` hook
   exists), and port to Rust with pure-Rust `tract-onnx` (no native ONNX Runtime).
   Python and Rust must rank identically. *Done when* `bench/search_eval.py` beats 61.8 %
   top-5, and the answer key covers the new ranking.
5. **The owner's UI/UX pass.** The chosen design is a canvas called `Light.dc.html`,
   which is **not in this repo**: ask the owner for it.
6. **Signing and the frozen runtime (Phase 5).** Add the secrets below, rerun `package`;
   add the WebView2 Fixed Version runtime to `app/windows/webview2/`.
   *Done when* the Mac app opens from exFAT with Wi-Fi off (notarized and stapled) and
   the Windows exe runs without SmartScreen blocking it.
7. **Real-machine test with the T7** (docs/cross-platform.md matrix: Windows 10/11, macOS
   13+, Ubuntu 22.04/24.04, Fedora; 16 GB and 32 GB+). Done by the owner. *Done when* a
   fresh machine of each OS with no internet runs the app from the drive and the
   benchmark meets SPEC.md targets.
8. **Phase 6, real data:** `docs/real-data-runbook.md`, by the owner, **outside Claude**.

## 7. Needs the owner (Claude can't do these)

- A private GitHub repo, with the Claude GitHub App installed on it.
- An Apple Developer ID and a Windows code-signing certificate. Repo secrets expected by
  `package.yml`: `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`,
  `APPLE_ID`, `APPLE_PASSWORD`, `APPLE_TEAM_ID`, `WINDOWS_CERTIFICATE`,
  `WINDOWS_CERTIFICATE_PASSWORD`.
- huggingface.co access (or a local machine) for the search model.
- The design canvas `Light.dc.html`.
- Real data inputs (docs/data-request.md) and the T7 test machines.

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

## 9. Prompt to start the next session

Paste this into the new Claude Code session, in the repo:

> Read HANDOFF.md, CLAUDE.md and SPEC.md. Follow the hard rules in CLAUDE.md exactly:
> synthetic data only, no network in the app, Python is the oracle. First run the checks in
> HANDOFF.md section 5 and tell me the results. Then work through section 6 in order,
> starting with whatever doesn't need anything from me. Test each item, commit it, and
> update CLAUDE.md and docs/phase-plans.md as you go. Ask me before anything that needs
> certificates, accounts, or real data.
