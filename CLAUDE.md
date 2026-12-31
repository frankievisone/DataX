# CLAUDE.md: DataX, the offline audience search app

Read this first, then SPEC.md (the full build spec). New to the project? Start with HANDOFF.md. The app must run on **Windows, macOS
and Linux** from the same drive (docs/cross-platform.md) and keep working for years with
no updates (docs/evergreen.md). Work one phase at a time and end each
phase with its acceptance check from SPEC.md, "Build phases for Claude Code".

## Hard rules

1. **Never read, open, list or copy real data.** Only synthetic data (from `synth/`) may
   exist in this project or be read in a Claude Code session. Anything you read leaves the
   machine. If a path looks like a real delivery (no `"synthetic": true` in its
   `manifest.json`), stop and ask.
2. **The finished app makes no network calls.** No HTTP clients, telemetry, crash
   reporters, update checks or CDN assets. Tauri network permissions stay denied.
3. **Compliance rules live in `compliance.yaml`, never in code.**
4. **Never commit data.** `.gitignore` already excludes Parquet, DuckDB, CSV and drive folders.
5. **The Python engine is the oracle.** Any Rust or UI code must return exactly the same
   counts and rows as `engine/audience_engine` on the same drive. Port the tests.

## Status (built and tested in the first six sessions)

| Phase | State | Where |
| --- | --- | --- |
| 0. Setup | Done: layout, git, requirements | repo root |
| 1. Synthetic data | Done | `synth/generate.py` |
| 2. Build pipeline | Done, all 10 steps, 8 verification checks (plus residents left out by state) | `build/pipeline.py`, `build/verify_drive.py` |
| 3. Query core | **Done (Phase 3b complete except Mac/Windows verification).** Python reference + Rust core: parser, crypto, trait search (identical rankings), places, resolve/count, preview (masked), sorting, batched export with progress (byte-identical to Python), opt-outs, saved audiences, LRU cache, low-memory mode, session with auto-lock, CLI and benchmark | `engine/audience_engine/`, `core/` |
| 3c. Offline embedding model | **Done; one download left.** Model: all-MiniLM-L6-v2 (Apache-2.0): 98.2% top-5 vs 61.8% keywords, 4 ms per search in Rust, identical Python/Rust rankings. Tokenizer and ONNX inference in Python (onnxruntime) and Rust (pure `tract-onnx`); pipeline `--model`; blended search; answer key with a stand-in model. Left: `python packaging/fetch_model.py --out models/all-MiniLM-L6-v2` on a machine that can reach huggingface.co (checks pinned SHA-256s) | `engine/audience_engine/{tokenizer,embedder}.py`, `core/src/{tokenizer,embed}.rs`, `bench/search_eval.py` |
| 4. Desktop app (Tauri) | **Shell done and running on Linux:** the commands in docs/app-api.md over `core::session::Session`, `locked` + `export_progress` events, 30 s auto-lock timer, `--drive` argument, `{code, message}` errors, strict CSP and capabilities; command tests against the answer key; launched under Xvfb and unlocked the test drive. **UI finished (session four):** virtualized results with column picker, location picker, opt-outs by name/ZIP and CSV import, export dialog (columns, destination, show in folder), export log, data info, save dialog, saved audiences reopen as groups, ⌘/Ctrl shortcuts; all 33 commands (24 then; sessions eleven and twelve added 9). **Session five:** window created in code so all web view files go to the drive's `tmp/webview` (nothing on the host, proven by `scripts/linux-session-audit.sh`); Windows and macOS type-check cleanly (`scripts/cross-check.sh`). **Session six:** restyled to the chosen Light design. **Session nine:** the approved **DataX** design (docs/ui-screens.md): DataX brand and app name (DataX.exe / DataX.app / DataX.AppImage), new icons, view builder with graphite match summary, contact flags until revealed, export output summary, and a loading system built from the logo (tile loader, timers, skeleton lines). **CI on GitHub (session six):** quick and full suites pass on Ubuntu 22.04, macOS 15 and Windows 2022, including the answer key and app command tests. **Session ten:** Settings screen (change the passphrase, session, About), Stop export, a Matches column (which rules each record meets), count-change chip. **Session twelve:** export presets, Export from Compare views, opt-out activity log, saved view folders and notes, pinned/resized columns kept per saved view, first-run guide, light/dark button in the top bar. **Not yet:** running by hand on a Mac or Windows PC | `app/src-tauri/`, `app/ui/` |
| 5. Portable packaging | **Release workflow and drive assembly written:** `.github/workflows/package.yml` (AppImage, universal Mac app, portable Windows exe, CLI for each; signs/notarizes when secrets exist), `packaging/assemble_drive.py` (apps onto the drive + `MANIFEST.sha256`), launcher, START HERE. `packaging/make_source.py` builds `source/` (project + vendored crates + npm cache for 4 platforms + Python 3.12 wheels); offline rebuild proven. The workflow downloads the WebView2 Fixed Version runtime and puts it next to the Windows exe (pin `WEBVIEW2_CAB_URL`/`WEBVIEW2_CAB_SHA256` repo variables). Not yet: run on real machines, certificates | docs/cross-platform.md, docs/evergreen.md |
| 6. Real data | Waiting on inputs from the data engineers | see SPEC.md last section |

Tests (Python, Rust, app commands and answer key last run 2026-12-31, session fifteen; UI and layout 2026-12-31, session fifteen: number ranges and All filters; CI runs them on all three OSes):

| Suite | Command | Count |
| --- | --- | --- |
| Everything, any OS | `python scripts/verify_all.py` (`--quick` skips the DuckDB suites) | every suite below except cross-check and the session audit, one line each |
| Python engine + pipeline | `python -m pytest -q tests` | 198 (adds age, gender, company size and reachability from the records; side-table facets, years, codes and NAICS sectors in wide deliveries; the Linux opener starting the app from a path with spaces; the guided data day end to end with its guards, residents left out by state, CSVs without a header row; the shared thesaurus, edit distance, typo matches and their lower weight, numbers never typo-matched; export presets, the opt-out activity log (adds, imports, removals), saved view note/folder/layout and their carry-over on refresh; opt-out removal (logged, per request), passphrase change incl. the CLI, a manifest written on Windows and a refresh after it, matched rules; wide deliveries: header sheet -> layout -> reshape vs an oracle from the wide files -> build, incl. mobile ad IDs and opted-in emails; refresh and delta updates, export layouts, insight, category browsing, messy deliveries, drive damage; 1 skipped without `tokenizers`, the Hugging Face tokenizer cross-check) |
| Rust, no DuckDB | `cd core && cargo test` | 18 (Python-written wrapped keys, parser, search incl. typos and thesaurus, RAM, drive finding incl. drive letters, cross-language crypto + bitmaps, tokenizer) |
| Rust, full | `python tests/golden/make_golden.py --check --keep /tmp/golden-drive` then `AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release --features db` | 42 (adds typo and thesaurus search; export presets, the opt-out activity log, saved view note/folder/layout; opt-out removal, passphrase change vs `verify_drive.py`, export stop, matched rules, insight and category browsing; reach, answer key incl. column exports, opt-outs and model searches, store, session, embeddings vs Python) |
| UI | `cd app/ui && npm install && npm test` | 235 (number ranges, filter editor, All filters, range chips, Insight by any category; rules from a sentence: splitting, opposites and guesses never ticked, counts equal to the core's; what a suggestion leaves, what each rule does; typo-tolerant search on the mock, Shift multi-pick and "Added" marks, All filters when nothing matches, ticking category traits into one any-of rule or separate rules, ticks cleared on a record-type change; export presets, Export from Compare, opt-out activity, saved view folders and notes, pinned and resized columns kept per saved view, first-run guide; opt-out removal, export history Delete and Export again, the auto-lock warning, saved view rename/duplicate, undo/redo, shortcuts sheet, Compare views, dark theme, grouped and marked suggestions with recent picks; search type All/Traits/Places and the Search button, Clear all, export history Open view / Show in folder, Settings and passphrase change, Stop export, Matches column, count-change chip, builder + masking + groups round-trip vs Python cases, 16 end-to-end flows on the mock, export-dialog contract snapshots (the arguments sent to the core), loading helpers, window guards, crash screen) |
| UI offline check | `cd app/ui && npm run build && npm run check:offline` | fails on any network URL, and on any network/shell/opener/updater permission in the Tauri config |
| App commands (Tauri shell, no window) | `cd app/src-tauri && AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release` | 11 (saved_meta, presets and optout_log incl. LOCKED/INVALID and surviving a relock; optout_remove, delete_exports, idle_left/keep_alive; cancel_export, change_passphrase and matched rows; window never leaves the app; every command vs the answer key incl. model search, LOCKED/error codes, opt-outs + saved survive relock, name/CSV opt-outs, export log, reveal checks, web view folder on the drive) |
| Linux launcher | `sh -n packaging/linux/start-linux.sh` | syntax; tested by hand on a `noexec` mount |
| Windows + macOS compile | `sh scripts/cross-check.sh` | `cargo check` of core and app for x86_64-pc-windows-msvc, aarch64/x86_64-apple-darwin (needs those rustup targets and clang) |
| UI layout at every size | `cd app/ui && npx vite --port 1420 --strictPort`, then `node app/ui/scripts/layout-sweep.cjs` | 40 screens and dialogs x 13 sizes (320 px phone to 1920 px desktop) x light/dark: overlapping text, text past the window edge or cut off, sideways page scroll |
| Whole-session audit (Linux) | `sh scripts/linux-session-audit.sh <app binary> <AUDIENCE> <passphrase>` | unlock, search, add trait, export, search places, Compare views, export history, Settings, lock under Xvfb + strace with an empty HOME: fails on any network connection or file left on the host |

Build the desktop app: `cd app/ui && npm run build`, then
`cd app/src-tauri && cargo build --release --features custom-protocol` (or, from `app/src-tauri`, `npx --prefix ../ui tauri build --bundles appimage`,
which also builds the UI and was tested in session four: 96 MB AppImage, assembled onto a
drive with `packaging/assemble_drive.py`, verified, and started through `start-linux.sh`).
Without `custom-protocol` the window looks for the Vite dev server instead of the embedded UI.
Tip: `CARGO_TARGET_DIR=../../core/target` reuses the DuckDB already compiled for `core/`.

The answer key (`tests/golden/answers.json`) holds 14 audiences, 17 trait searches (keywords only, incl. typos and thesaurus words, and again with the stand-in model), 4 place
lists, 7 export SHA-256 fingerprints (3 full, 4 with chosen columns and identifier counts),
15 export-format fingerprints (email, phone, mailing, Meta and Google hashed, mobile ad IDs, split files, data sheets)
and 3 opt-out steps (by name, no match, CSV import). Python generates it; Rust must reproduce it
exactly. `tests/golden/ui_cases.json` does the same for the UI's builder and masking. The Python suite builds a fresh
synthetic drive and checks the engine against an independent brute-force oracle computed
straight from the raw files, including 120 random audience expressions, people-at-business
searches, minors removed, sensitive traits withheld by state, suppression, opt-outs,
encryption and drive verification.

Rust vs Python on the 2 M-person drive: identical counts (incl. people-at-business) and a
byte-identical 1,165,869-row export CSV. Rust benchmark (`core/target/release/audience-bench`)
is on par with Python: unlock 0.6 s (Argon2 runs single-threaded in Rust), preview 0.03 s,
sort 1.2 M rows 1.9 s, export 758 K rows 1.8 s. First `cargo build
--features db` compiles bundled DuckDB: about 18 minutes on 2 vCPUs, then incremental.

**Scale rehearsal (session six, 4 vCPU, 15 GB RAM, low-memory mode):** synthetic 10 M people
/ 1 M businesses / 170 M trait rows (885 MB raw). `check_delivery.py` 18 s; build 89 s, peak
8.8 GB with `--memory-limit 10GB`, database 788 MB, verify `problems=0`. Rust core: unlock
0.53 s, cold first count 2.0 s, warm 5-trait count <0.001 s, people-at-business 0.15 s,
preview 0.07 s, sort wide result 6.8 s, export 3.79 M rows 12.8 s. All inside the SPEC
targets for a 32 GB host. Straight-line to 175 M: build roughly 30-60 min, database about
14 GB at synthetic trait density (real data has more traits per person, so more).

**Wide-format rehearsal (session eight, same machine):** synthetic 10 M people in the
vendor's wide format with its real fill rates (~82 traits per person, 818 M memberships).
Reshape 192 s, check 19 s, build 664 s (memberships now written one bucket at a time; a
single pass ran out of disk), database 1.2 GB, verify `problems=0`. Rust core: unlock
0.77 s, cold count 2.1 s, warm 5-trait count 0.9 ms, preview 0.05 s, sort wide result
9.0 s, export 7.24 M rows 18.9 s, trait search 24 ms avg over 100 K traits.

Benchmark on the first-session machine (2 vCPU, 7 GB RAM, synthetic 1.88 M people /
200 K businesses, low-memory mode): unlock 0.42 s; cold 5-trait count 0.37 s; warm count
<0.01 s; people-at-business count 0.02 s; preview 100 rows 0.03 s; sort 1.2 M rows top-100
1.6 s; export 758 K rows 1.2 s. Build: 23 s; database 142 MB (about 13 GB extrapolated to
175 M people at synthetic trait density; real data has more traits per person).

## Quick start

```bash
pip install -r requirements.txt
python synth/generate.py --people 200000 --businesses 20000 --out raw/
AUD_PASSPHRASE='a long test passphrase' python build/pipeline.py --raw raw/ --out out/AUDIENCE \
    --allow-unconfirmed-rules --insecure-test-crypto --test-kdf
cd engine
export AUD_DRIVE=../out/AUDIENCE AUD_PASSPHRASE='a long test passphrase'
python -m audience_engine.cli info
python -m audience_engine.cli traits "homeowners in ohio interested in solar"
python -m audience_engine.cli count --expr 'geo.state=OH AND household.is_home_owner=true'
python -m audience_engine.cli preview --expr 'geo.state=OH AND household.is_home_owner=true' --limit 10
python -m audience_engine.cli count --expr 'employment.job_level=Director' --employer 'techstack.Salesforce'
python -m audience_engine.cli export --expr 'geo.state=OH' --label "Ohio"
```

`--insecure-test-crypto` and `--test-kdf` are refused unless the manifest says
`"synthetic": true`. On a machine with internet, run once
`python -c "import duckdb; duckdb.connect().execute('INSTALL httpfs')"` and drop
`--insecure-test-crypto`: secure encrypted writes need DuckDB's httpfs extension (OpenSSL).
Reading an encrypted file does not, so the app needs no extension and no network.

## Layout

```
SPEC.md                    full build spec (exported from the planning doc)
CLAUDE.md                  this file
HANDOFF.md                 handoff: how to restore, verify, what is left, prompt for the next session
compliance.yaml            age, sensitive-trait and suppression rules (template, unconfirmed)
docs/raw-format.md         the delivery format to send to the data engineers
synth/generate.py          fake data in that exact format, any scale
build/pipeline.py          one-time build: raw -> encrypted read-only drive folder
build/suggest_layout.py    wide delivery: draft layout.yaml from the vendor's header sheet (names only)
build/reshape_wide.py      wide delivery (a column per trait) -> the raw format, counts-only report
synth/generate_wide.py     fake wide delivery for any header sheet
build/check_delivery.py    pre-flight check of a delivery (counts only, safe to share); build runs its blocking checks
build/verify_drive.py      check a drive or backup against MANIFEST.sha256
engine/audience_engine/    reference engine (Python): the oracle for the Rust core
  crypto.py                Argon2id passphrase -> DB key + opt-out key; AES-GCM opt-out file
  query.py                 expression parser and bitmap evaluation
  search.py                plain-words trait search (keywords + optional embedding blend)
  tokenizer.py             BERT WordPiece (identical to core/src/tokenizer.rs)
  embedder.py              ONNX sentence embeddings for the model in data/models/
  store.py                 open drive, resolve, count, preview, export, opt-outs, low-memory mode
  cli.py                   command-line front end
  builder.py               UI groups -> expression (reference for the TypeScript UI)
core/                      Rust query core (Cargo crate audience_core)
  src/query.rs             parser + bitmap evaluation (port of query.py)
  src/search.rs            plain-words trait search (port of search.py, identical ranking)
  src/tokenizer.rs         BERT WordPiece (port of tokenizer.py)
  src/embed.rs             ONNX embeddings with pure-Rust tract-onnx [embed, part of db]
  src/crypto.rs            Argon2id + AES-GCM, byte-compatible with crypto.py
  src/sysinfo.rs           RAM detection (Linux tested; macOS/Windows written, verify in Phase 5)
  src/store.rs             open, resolve, count, preview, export, places, opt-outs, saved [db]
  src/session.rs           one session, auto-lock on idle / drive removal (for Tauri) [db]
  src/bin/cli.rs           audience-core CLI [db]
  src/bin/bench.rs         audience-bench, same operations as bench/benchmark.py [db]
  tests/compat.rs          Python-written keys, opt-out file, bitmaps read identically
  tests/golden.rs          must reproduce tests/golden/answers.json [db]
  tests/store.rs           opt-outs, saved audiences, errors, sorting, masking, session [db]
  tests/tokenizer.rs       shared tokenizer cases;  tests/embed.rs  vectors vs Python [db]
app/src-tauri/             Tauri 2 desktop shell (one codebase for Windows, macOS, Linux)
  src/api.rs               every command as a plain, testable function over Session
  src/lib.rs               Tauri commands, auto-lock timer, events
  src/main.rs              entry; on Windows uses a frozen WebView2 from the drive if present
  tests/api.rs             commands vs the answer key [needs AUD_GOLDEN_DRIVE]
  tauri.conf.json          window, strict CSP, bundle targets (app, appimage, nsis)
core/src/drives.rs         find the AUDIENCE folder on any OS (mount points, drive letters)
packaging/                 START HERE.txt, USER GUIDE.txt (team guide) and linux/start-linux.sh for the drive
.github/workflows/ci.yml   test matrix on Linux, macOS and Windows (pinned versions)
.cargo/config.toml         Windows: static C runtime (no Visual C++ install needed)
app/ui/                    React + TypeScript UI (Vite). `npm run dev` = browser + mock data
  src/api/                 types (docs/app-api.md), tauri.ts (real), mock.ts (browser dev)
  src/lib/                 builder (groups -> expression), expr parser, masking, formatting
  src/screens/             Unlock, Builder, Results, Dialogs (Export, Opt-outs), Settings
  scripts/check-offline.mjs  fails the build on any network URL
tests/                     pytest suite with independent oracle
tests/golden/              answer key (answers.json), its generator, Rust fixtures generator,
                           tokenizer and embedding cases, stand-in model generator
tests/fixtures/standin-model/  32-dim random ONNX model for tests (NOT a real model)
bench/benchmark.py         timings for SPEC.md performance targets
bench/search_eval.py       Phase 3c: top-5 hit rate of trait search on tests/search_eval/queries.json
packaging/assemble_drive.py  put the built apps on a drive folder and extend MANIFEST.sha256
packaging/fetch_model.py   download the search model from huggingface.co, check pinned hashes
packaging/make_source.py   build source/: project + vendored crates, npm cache, wheels (offline rebuild)
scripts/cross-check.sh     type-check core + app for Windows and macOS from Linux
scripts/verify_all.py      run every developer suite, any OS (`--quick`, `--only`)
docs/LOCAL-HANDOFF-PROMPT.md  one prompt for a Claude Code session on your own computer, end to end
scripts/setup_computer.py  one command: Python env, httpfs, search model, app builds, rehearsal
.github/workflows/rehearsal.yml  setup + whole guided day on clean Windows/macOS/Linux, real model and crypto
scripts/data_day.py        the guided data day: receive, check, build, apps, copy, status (any OS)
scripts/ready.py           data-day readiness: checks the build machine, rehearses the day on synthetic data
docs/DATA-DAY.md           one-page data-day card (full steps: docs/real-data-runbook.md)
scripts/linux-session-audit.sh  prove a full app session leaves nothing on the host, no network
.github/workflows/package.yml  release builds for the three OSes (signing when secrets exist)
docs/app-api.md            contract between the Tauri UI and the Rust core
docs/ui-screens.md         the five screens, states and copy
docs/phase-plans.md        checklist + Claude Code prompt + done-check for each phase
docs/real-data-runbook.md  build day with the real data (no AI tools)
docs/data-request.md       message to send the data engineers
docs/cross-platform.md     Windows / macOS / Linux: support matrix, drive layout, per-OS rules
docs/evergreen.md          what is frozen on the drive so OS updates can't break the app
```

Drive folder produced by the build (copy to the SanDisk drive as `/AUDIENCE`):

```
data/audience.duckdb   encrypted (AES-GCM), opened read-only by the app
data/keyinfo.json      Argon2id salt and settings (not secret)
data/optouts.enc       created on first opt-out; AES-256-GCM, written by the app
data/models/<name>/     offline embedding model (model.onnx, vocab.txt, embedder.json)
exports/  logs/  tmp/  README.txt  MANIFEST.sha256  START HERE.txt  USER GUIDE.txt
app/windows/DataX.exe  + webview2/ (frozen runtime)  + audience-core.exe
app/mac/DataX.app               (universal, notarized, stapled) + audience-core
app/linux/DataX.AppImage + audience-core   and  start-linux.sh at the top
```

## Decisions made in the first session (differences from SPEC.md)

- **Opt-out list is `data/optouts.enc`, not `optout.duckdb`.** Writing an encrypted DuckDB
  file securely needs the httpfs extension, which an offline app can't download. The app
  encrypts the small opt-out file itself with AES-256-GCM, using the second half of the
  Argon2id output. Rust: `argon2` + `aes-gcm` crates; format in `crypto.py`
  (`b"AUDOPT1" + 12-byte nonce + ciphertext`, AAD = magic; plaintext is a JSON list).
- **Key derivation:** Argon2id (t=3, m=256 MiB, p=2) -> 64 bytes; bytes 0-31 as hex are the
  DuckDB `ENCRYPTION_KEY`; bytes 32-63 are the opt-out key. Same scheme must be used in Rust.
- **Businesses have county, DMA and CBSA** in the raw format, so places work for both.
- **Geography traits are built by the pipeline** from the people and business columns
  (`geo.state=OH`, `geo.zip5=...`, `geo.county=OH:Cuyahoga`, `geo.dma=...`, `geo.cbsa=...`).
- **Trait search is keyword-based** (with plural folding, synonyms, state names), with an
  optional embedding blend once a model is on the drive (session five, below).
- **Low-memory mode** is automatic under 30 GB RAM: smaller bitmap cache (5% of RAM vs
  25%) and DuckDB memory limit 50% (vs 70%). Bitmaps are loaded per trait on demand.
- **Masking happens in the core** (Python and Rust `preview` mask unless `reveal`); the
  UI's copy in `format.ts` exists only for the mock and opt-out lists.
- **Saved audiences** live in `data/saved.enc`, same AES-GCM format and key as opt-outs.
- **Rust export runs in batches of 100,000 keys** (progress events) with key-range filters
  per batch; output is byte-identical to a single-pass export (checked by the answer key).
- **Bitmap building is bucketed by trait_id** (`--rows-per-bucket`, default 150 M rows), so
  no single sort exceeds memory at full scale; a test proves buckets don't change results.
- **Library versions are pinned** (requirements.txt and `duckdb = "=1.20001.0"` = DuckDB
  2.0.1). Upgrade Python and Rust DuckDB together and rerun the answer key.
- **DuckDB 2.x API:** fetch results fully (`compat.one`) before the next statement; stream
  on a separate `con.cursor()`. `compat.py` covers 1.4+ and 2.x.

- **Cross-platform from one codebase:** Tauri 2 + Rust + React. Windows uses WebView2
  (frozen copy on the drive), macOS WKWebView, Linux WebKitGTK inside the AppImage. Paths
  always via `std::path`; no shell commands; fonts bundled locally; ⌘ on Mac, Ctrl elsewhere.
- **Evergreen:** no updater, pinned Rust 1.97.0 (`rust-version`, CI) / Node (`.nvmrc`) /
  Python, static Windows C runtime, notarization stapled, Linux built on Ubuntu 22.04.
  No `rust-toolchain.toml` on purpose (it forces a download where rust-lang.org is blocked).
- **Linux on exFAT:** exFAT has no "run" permission and some distros mount drives
  `noexec`, so `start-linux.sh` copies only the AppImage to `$XDG_RUNTIME_DIR` and starts it
  with `--drive`. No data is copied.

## Decisions made in session four

- **Export columns** follow the Python reference: base columns in the order chosen, then
  `email_1..k`, `phone_1..k`, then `employer`. Repeats are dropped; an empty list, an
  unknown column or `employer` for businesses is `INVALID`.
- **Opt-out by name** keeps a no-match request on file (like emails and phones) and never
  shows the name back (`(name)` in the list). **CSV import** reads every value as text
  (phone numbers keep leading digits) and checks every row before applying any.
- **Timestamps** written by the Rust core are UTC ISO 8601 (`2026-12-14T03:06:55Z`).
- **Show in folder** uses the opener plugin from Rust only (`reveal_export` checks the path
  is an existing `.csv`); the UI has no opener permission, so it can't open URLs.
- **No `window.prompt`/`confirm`** in the UI (not every web view supports them): a save
  dialog and a two-click delete instead.
- **Results scroll stops at 100,000 rows** (export has them all): keeps the scroll height
  inside what every web view can draw and avoids very deep sorted pages. Pages far from
  the visible rows are dropped, so revealed contacts don't linger in memory.
- **Phase 3c inference**: prefer pure-Rust `tract-onnx` to `ort` when the model arrives,
  so no native ONNX Runtime library has to be shipped or downloaded.

## Decisions made in session five

- **Tokenizer is our own** (no `tokenizers`/`tokenizers-rs` in the app): ~200 lines each
  in Python and Rust, matching Hugging Face BERT uncased, including its odd cases
  (per-character lowercasing, so no Greek final sigma; accents stripped after NFD).
- **Inference:** Python uses onnxruntime (build machine only); Rust uses `tract-onnx`, so
  the app ships no native library. Pooling is done in float64 in both; one text at a time
  (no padding), so the two agree to ~1e-16.
- **Blend:** `score += 4.0 * max(cosine, 0)` before the place bonus; place traits get no
  vector. The model is loaded lazily on the first search; if it fails, search silently
  uses keywords, the app never errors over it.
- **Model files are listed in `MANIFEST.sha256`**, so `verify_drive.py` catches a damaged model.
- **Web view data on the drive:** Tauri always gives WebKit/WebView2 a data folder, even
  in incognito, so the window is created in code with `data_directory(<drive>/tmp/webview)`.
  Linux also disables the Mesa shader cache. The session lock clears only files directly
  in `tmp/`.
- **Windows drive search** looks only at `X:\AUDIENCE` on each fixed/removable drive
  letter (no network drives, no folder scanning), so a slow mapped share can't hang start-up.
- **`.gitattributes`** keeps LF line endings everywhere (Windows checkouts would otherwise
  change the answer-key fingerprints) and marks binaries.
- **App icons** (`.ico`, `.icns`) are committed; the Windows build fails without the `.ico`.

## Decisions made in session ten

- **Passphrase change re-wraps the key, it doesn't re-encrypt.** `keyinfo.json` may hold
  `wrapped_key_b64` = base64(12-byte nonce + AES-256-GCM(kek, the 64 key bytes, AAD
  `AUDKEY2`)), kek = bytes 0-31 of Argon2id(new passphrase, new salt). Drives from the
  pipeline have no wrapped key (keys derived directly) until the first change, whose derived
  64 bytes become the wrapped master. `MANIFEST.sha256`'s keyinfo line is rewritten
  atomically (Rust hashes with DuckDB `sha256(read_blob)`, no new crate). New passphrase: 12+
  characters and different. Python and Rust are byte-identical (`core/tests/fixtures/keys_wrapped.json`).
- **Export stop:** `ExportOptions.cancel` (an `AtomicBool`) is checked before each batch and
  split part; `cancel_export` also interrupts the running DuckDB query. `CANCELLED`, no
  file kept. The interrupt handle exists only while an export runs.
- **Matches column:** `preview(..., matched)` adds `_matched`, the expression's trait codes
  the row's key has (`refs(parse(expr))`); `_` names never appear in `columns`.

## Decisions made in session eleven

- **Opt-outs are stored one entry per (request, record).** The same value is not stored twice
  (duplicate check on entity, key, kind, value), but an email and a phone for the same person
  are two entries, so taking one back leaves the other in force. `info.opt_outs` and Rust
  `active_optouts` count distinct (entity, key). `optout_remove(index, added_at, reason)`
  removes every entry of that request's (entity, kind, value), requires a reason, and appends
  a masked JSON line to `logs/optouts.log`. Python and Rust are the same.
- **Deleting exports** is limited to bare `.csv`/`.txt` names inside the drive's `exports/`
  (no paths, no `..`, no dot files); the export log keeps the row and reports `on_drive`.
- **Auto-lock warning:** `idle_left` reads the time left without counting as use;
  `keep_alive` counts as use. The UI polls every 15 s and warns in the last 90 s.
- **Theme is kept in memory**, not in localStorage: on macOS the web view's storage is not on
  the drive, so nothing about the theme is written to the host. Each start follows the OS.
- **Compare views** only composes expressions (`(A) AND (B)`, `(A) AND NOT (B)`, `(B) AND NOT (A)`)
  and asks the core to count them, so query semantics and precedence are unchanged.
- **Undo/redo and recent picks** live in memory only (100 steps; last 5 picks per record type).
- **Every screen formats from 320 px phones to 1920 px desktops**, light and dark, checked by `app/ui/scripts/layout-sweep.cjs`. Side panel items never shrink (they overlapped in the phone drawer); the export summary is a `section`, not an `aside` (the drawer rules hid it on tablets).

## Decisions made in session twelve

- **Export presets** live in `data/presets.enc` (same AES-GCM file scheme and key as opt-outs and
  saved views): `{name, entity, settings, saved_at}`; settings are the export dialog's choices
  (format, columns, contacts per record, split rows, data sheet), never people. `build/refresh.py`
  carries them, the export log and the opt-out log to a rebuilt drive.
- **Opt-out activity** is one JSON line per add, per CSV import (a single "imported" line with
  rows and records) and per removal in `logs/optouts.log`, always masked (`(name)` for names,
  the file name for imports). Python and Rust write the same fields.
- **Saved views carry `note`, `folder` and `layout`** (`saved_meta`); saving a view again,
  renaming and duplicating keep them. `layout.columns` lists the hidden columns, `pinned` the
  columns pinned left, `widths` whole pixels 40-800. An unsaved view's layout stays in memory.
- **Compare views export** sends the part's composed expression to the normal export; nothing
  about query semantics changes.
- **The first-run guide** shows when a drive has no saved views and no exports; closing it is
  per session (nothing stored on the host), Settings brings it back.
- **Theme toggle** in the top bar flips light/dark for the session, like Settings > Appearance.

## Decisions made in session thirteen

- **One thesaurus for both engines:** `engine/audience_engine/thesaurus.json` (everyday word ->
  catalog words, keys sorted). Python reads it; Rust compiles it in with `include_str!`, so the
  two can't drift. The UI mock imports the same file for the browser preview.
- **Typo tolerance:** a query word (after plural folding) of 4+ letters that has no thesaurus
  entry, is not a catalog word and does not begin one also matches catalog words with the same
  first letter within 1 edit (4-7 letters) or 2 (8+). Those matches score at `TYPO_WEIGHT` 0.6
  of a typed word, so an exact word always beats a typo. With no typos or thesaurus words the
  scores are unchanged (weight 1.0). Search eval: keywords-only top-5 61.8% -> 100% on
  `tests/search_eval/queries.json`, but the thesaurus was written with those misses in view,
  so that figure is optimistic; a fresh 30-query held-out set of typos and new phrasings
  scored 27/30 before the last thesaurus additions.
- **Numbers are never typo-matched** (a ZIP one digit off is another place): only words of
  letters get typo matches, in Python, Rust and the mock.
- **Typo lookup uses the sorted vocabulary** (binary search for the prefix check and the
  first-letter range): on a synthetic 100 K-trait catalog a misspelled search takes 20-25 ms
  in Rust, a few ms more than an exact one.
- **USER GUIDE.txt** (`packaging/`) is the team's plain-words guide; `assemble_drive.py` puts it
  at the top of the drive next to START HERE.txt and lists both in `MANIFEST.sha256`.
- **Picking several traits:** Shift+Enter / Shift+click in the search, and tick boxes in All
  categories (one any-of rule, or a rule each). Both only build ordinary rules; AND/OR/EXCLUDE
  and precedence are unchanged.

## Decisions made in session fourteen

- **Guided data day** (`scripts/data_day.py`): one command per step on any OS, over the same
  scripts as the runbook. The arrival drive is only read; every copy is read back (SHA-256);
  `copy` refuses a drive that holds anything else, so readable data never sits beside the
  database. With `CLAUDECODE` set it refuses any delivery not marked synthetic (hard rule 1).
- **`residents_left_out`** in `compliance.yaml` leaves out everyone who lives in the listed
  states (unknown states too, by default). `states: null` means undecided and a real build
  refuses; `[]` means nobody. Florida was added to the consent states. Both come from Exact
  Match's notice of December 2026; the data team confirms them.
- **CSV files without a header row are refused** (`raw_files.looks_like_data`) before any
  "column name" is printed, because those names would be a person's data.
- **Rules from a sentence** (`app/ui/src/lib/sentence.ts`, UI only): splits the text, looks each
  part up with `search_traits`, and shows ordinary rules to check before any is added. The
  core and query semantics are untouched. A label with the opposite meaning ("No children" for
  "children"), a shopping word with no shopping trait, and a match on none of the words are never
  ticked; a county the drive doesn't have is not widened to its state.
- **One file to open per system at the top of the drive** (`packaging/open/`, "Open DataX - Windows /
  Mac / Linux"): each only starts the app under `app/`. No single program file runs on all three
  systems. `rehearsal.yml` proves the Windows and Mac ones start a stand-in app.
- **What-if counts** ("With X added: N", "Rule impact") only call `count`, one at a
  time, and are kept in memory until the opt-out list changes.

## Decisions made in session fifteen

- **The build makes traits from the records** (`RECORD_TRAITS` in `build/pipeline.py`): age groups
  (five years wide, by the build year), gender, industry, company size, and `contact.has_email` /
  `has_phone` from the reach bitmaps. One is left out when the delivery's catalog has a trait of
  that name. meta `record_traits` lists them; a partial update makes them again instead of reading
  them back; insight's trait lists leave them out. Verification check 8 counts them.
- **Wide deliveries: everything useful is searchable.** Side tables have `traits:` too
  (`FACETS` in `suggest_layout.py`); dates become years, code columns are never ranges, NAICS
  gives sectors in words, text columns keep 1000 values. Address facets come from the kept address.
- **Number ranges are UI only** (`app/ui/src/lib/bands.ts`): it reads the drive's own labels
  ("35 to 39", "$75,000 - $99,999", "250K+") and picks ordinary traits, so the core, the
  expression language and saved views are unchanged. A range takes the closest groups (each must
  share more than its edge with it) and the screen names them when they don't fit exactly.
- **"Not women over 65" stays unticked**: as two rules it would leave out all women.
- **Merged range chips are display only**; the rule keeps every trait.
- **Insight > Break down by** counts `(view) AND trait` for each value. Traits with an
  availability note are left out, as in the trait lists.

## Next steps, in order

Detailed checklists, prompts and done-checks are in **docs/phase-plans.md**.

1. **Run the `package` workflow** (Actions tab) and try its three app builds on a real Mac
   and Windows PC with a synthetic drive. Pin the WebView2 variables from its summary.
2. **Phase 3c, fetch the model** on a machine that can reach huggingface.co:
   `python packaging/fetch_model.py --out models/all-MiniLM-L6-v2`, then build with `--model`.
3. **Phase 5, packaging:** certificates (Apple Developer ID, Windows code signing),
   then the testing matrix
   in docs/cross-platform.md on real machines with the SanDisk drive.
4. **Phase 6, real data:** docs/DATA-DAY.md / docs/real-data-runbook.md, outside Claude Code.
