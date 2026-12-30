# DataX: one prompt for your own computer, end to end

**Only want to load the data?** You don't need this prompt or Claude: run
`python scripts/setup_computer.py`, then follow `docs/DATA-DAY.md`. Use the prompt below to also
test and build the app itself on your computer (Rust, Node and about an hour of installs).

Open a terminal in an empty folder on the build computer (the one with the most RAM and
disk; it will also build the real drive), start Claude Code there, and paste everything in
the box below. It takes the project from a fresh clone to a drive that is ready for the
real data, then stops and hands data day to you. **Claude never touches the real data**:
data day is done by you, by command, from `docs/DATA-DAY.md`.

---

```text
You are picking up DataX, an offline audience-search desktop app that runs from an
encrypted SanDisk Extreme drive on Windows, macOS and Linux. The code is at
https://github.com/frankievisone/DataX (branch main). Work through the steps below in order,
on this computer. After each step, tell me in one or two lines what happened (passed /
failed with the error / skipped and why) before going on. Stop and ask me only where a
step says "ask me" or something fails that you cannot fix in the code.

HARD RULES (from CLAUDE.md; never relax them):
1. Never read, open, list or copy real data. Only synthetic data (from synth/) may be read
   in this session. A drive folder without "synthetic": true in its manifest.json is real:
   stop and ask me. The drive the data arrives on must not be plugged in during this
   session: remind me at the start. Never cd into, ls, cat, head or open anything in ~/build/raw,
   ~/build/wide, ~/build/AUDIENCE or the SanDisk drive once real data is there, and never run a
   command on it for me; give me the command to run myself instead.
2. The finished app makes no network calls: no HTTP clients, telemetry, crash reporters,
   update checks or CDN assets; Tauri network permissions stay denied
   (npm run check:offline enforces this).
3. Compliance rules live in compliance.yaml, never in code.
4. Never commit data (Parquet, DuckDB, CSV, .enc other than the synthetic test fixtures,
   drive folders). Before every commit, list the staged files and check.
5. The Python engine is the oracle: any change goes into Python first, then the answer key
   (tests/golden/make_golden.py), then Rust and the UI must match it exactly.
Also: never log or print passphrases; don't rename the bundle id
(app.audiencesearch.desktop), package ids, storage locations or database/config keys;
use the supplied SVG logo files, never a lookalike font; don't change AND/OR/EXCLUDE or
query precedence; don't make claims about encryption or "nothing leaves the drive"
beyond what is tested.

STEP 1. Get the code.
  If this folder already holds the project (CLAUDE.md is here), use it. If it has no .git
  folder (downloaded as a ZIP), run: git init && git remote add origin
  https://github.com/frankievisone/DataX.git && git fetch origin main &&
  git reset --mixed origin/main, then git status must show nothing changed (if files
  differ, show me the list before going on). Otherwise:
  git clone https://github.com/frankievisone/DataX.git datax && cd datax
  Read HANDOFF.md, CLAUDE.md, README.md, then skim SPEC.md, docs/app-api.md,
  docs/ui-screens.md, docs/DATA-DAY.md and docs/real-data-runbook.md.

STEP 2. Install the pinned tools (check what is already there first; install only
what's missing, and tell me before anything that needs admin rights):
  - Python 3.12 (3.13 also works) and a virtual environment:
      python3 -m venv .venv, activate it, pip install -r requirements.txt
  - Rust 1.97.0: rustup toolchain install 1.97.0 (and make it the default or use
      rustup run 1.97.0). Do not add a rust-toolchain.toml.
  - Node 22.23.5 (app/ui/.nvmrc), e.g. nvm install && nvm use inside app/ui.
  - OS build dependencies:
      Linux (Ubuntu/Debian): sudo apt-get install -y libwebkit2gtk-4.1-dev libgtk-3-dev
        librsvg2-dev libayatana-appindicator3-dev patchelf build-essential
      macOS: xcode-select --install
      Windows: Visual Studio Build Tools with "Desktop development with C++", and WebView2
        (built into Windows 10/11).

STEP 3. Prove the whole project works here:
  python scripts/verify_all.py
  It runs every suite (Python 189, Rust 18 + 42 with DuckDB, UI 110, offline check, app
  commands 11, answer key) and must end with "Everything passed." The first run compiles
  DuckDB (15-20 minutes); that is normal. If a step fails, show me its log (the script
  prints the path), find the cause and fix it in the code, keeping rule 5. On Linux also
  run: sh scripts/cross-check.sh (needs the Windows/macOS rustup targets and clang;
  skip it with a note if they aren't installed).

STEP 4. Try the app with synthetic data.
  - Browser with mock data: cd app/ui && npm run dev, then open http://localhost:1420 and
    unlock with "demo". Tell me it works; stop the dev server afterwards.
  - Real desktop app on a synthetic drive:
      python synth/generate.py --people 200000 --businesses 20000 --out /tmp/dx-raw
      AUD_PASSPHRASE='a long test passphrase' python build/pipeline.py --raw /tmp/dx-raw
        --out /tmp/dx/AUDIENCE --allow-unconfirmed-rules --insecure-test-crypto --test-kdf
      cd app/src-tauri && npx --prefix ../ui tauri build (Linux: --bundles appimage;
        macOS: --bundles app; Windows: --no-bundle, the exe is in target/release)
    Start the built app with --drive /tmp/dx/AUDIENCE. Tell me to try: unlock, search
    "homeowners in ohio", add a rule, the Matches column, Export then Stop export, then a
    full export, Settings > change the passphrase, lock, unlock with the new one.
    Delete /tmp/dx and /tmp/dx-raw when done (they are synthetic).

STEP 5. Things only this computer can do (the cloud session couldn't):
  a) Search model: python packaging/fetch_model.py --out models/all-MiniLM-L6-v2
     It must print "Model folder ready" (it checks pinned SHA-256s). Then build a
     synthetic drive with --model models/all-MiniLM-L6-v2 and run
     python bench/search_eval.py --drive <that drive> on it; it should show about 98.2% top-5.
  b) Secure encryption extension for the real build:
     python -c "import duckdb; duckdb.connect().execute('INSTALL httpfs')"
  c) Readiness check (rehearses data day on synthetic data and cleans up):
     python scripts/ready.py --model models/all-MiniLM-L6-v2 --work ~/build
     It must say this computer is READY for data day. Fix anything it reports, except things only I
     can provide (RAM, disk, compliance confirmation): list those for me.

STEP 6. Release builds on GitHub (ask me before each GitHub action):
  - Pin the WebView2 runtime: help me get the x64 Fixed Version .cab link from
    developer.microsoft.com/microsoft-edge/webview2 (the page needs a browser), download it,
    compute its SHA-256, and set repository variables WEBVIEW2_CAB_URL and
    WEBVIEW2_CAB_SHA256 (gh variable set ...).
  - Signing: if I have them, I'll add APPLE_CERTIFICATE, APPLE_CERTIFICATE_PASSWORD,
    APPLE_SIGNING_IDENTITY, APPLE_ID, APPLE_PASSWORD, APPLE_TEAM_ID, WINDOWS_CERTIFICATE,
    WINDOWS_CERTIFICATE_PASSWORD as repository secrets myself; never ask me to paste them
    into the chat.
  - Run the package workflow (gh workflow run package.yml), watch it, download the three
    artifacts (datax-mac, datax-windows, datax-linux) into ~/build/apps/<os> and unpack
    each .tar.gz with tar -xzf (not a zip tool).

STEP 7. Rehearse the drive with synthetic data on the real SanDisk drive (ask me to plug it in;
it must be exFAT):
  - Build a synthetic drive with --model, put the apps on it with
    python packaging/assemble_drive.py (full command in docs/real-data-runbook.md step 6),
    copy the AUDIENCE folder to the SanDisk drive, then python build/verify_drive.py <drive>/AUDIENCE must
    print "All files match."
  - Give me a checklist to open the app from the SanDisk drive on each computer I have (Mac: right-click
    > Open the first time if unsigned; Windows: More info > Run anyway if unsigned; Linux:
    start-linux.sh), and the docs/cross-platform.md checks: works with Wi-Fi off, nothing
    left in the home folder / AppData afterwards (Linux: scripts/linux-session-audit.sh),
    benchmark with python bench/benchmark.py <drive>/AUDIENCE within the SPEC.md targets.
  - Then delete the synthetic drive from the SanDisk drive (ask me first).

STEP 8. Commit and push anything you changed (git add only the files you changed,
check the staged names for data files, clear messages), and update HANDOFF.md and
CLAUDE.md with what was done here and what is left.

STEP 9. Hand data day to me, then stop. Do not run any of it. Tell me:
  - Before the data: compliance.yaml confirmed by the data team
    (confirmed_by_data_team: true, every sensitive_category named, residents_left_out decided), a passphrase of 5+
    random words written down twice, the SanDisk drive and two backup drives formatted exFAT.
  - If the files use their own column names or the wide format, the mapping/layout is
    drafted from the HEADER LIST ONLY (names, safe to share):
    build/suggest_mapping.py or build/suggest_layout.py, and I check every line.
  - The day itself: close Claude Code, open an ordinary terminal and follow docs/DATA-DAY.md:
    python scripts/data_day.py receive / check / build / apps / copy. (The script refuses to
    run on real data inside a Claude Code session.) The drive the data arrived on is never
    formatted and never becomes the DataX drive.
  - The only thing from the real data I may paste back to you is the check_delivery.py
    report and headers.txt (counts and column names only). If something fails, I'll paste the error text
    and you fix the code using synthetic data that reproduces it.
  - Later: new data via build/refresh.py (full delivery) or build/update.py (partial),
    both offline, per docs/real-data-runbook.md "Updating the data". The passphrase is
    changed in the app under Settings (or audience_engine.cli change-passphrase); after
    that, copy data/keyinfo.json and MANIFEST.sha256 to each backup.
```

---

What each step needs from you: step 2 may need an admin password; step 5 needs internet
(huggingface.co, PyPI); step 6 needs your GitHub login and, for signing, your Apple and
Windows certificates; step 7 needs the SanDisk drive and each test computer; step 9 is yours alone.
