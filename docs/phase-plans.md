# Phase plans for Claude Code

Each remaining phase as a checklist, a prompt to paste into Claude Code, the check that
ends the phase, and what usually goes wrong. Do them in order. Commit at the end of each.

Before every session: "Read CLAUDE.md. We're on phase N. Follow docs/phase-plans.md."

---

## Phase 3b: finish the Rust core (done in session two)

- [x] `cargo test --features db` passes, including `tests/golden.rs` against the reference drive
- [x] `preview` masks contacts unless `reveal`
- [x] Trait search ported; identical rankings and scores on 11 answer-key queries
- [x] `list_places` for the geography picker (Python + Rust, in the answer key)
- [x] Batched export with progress callback; byte-identical to Python (answer key)
- [x] Real LRU bitmap cache
- [x] Saved audiences in `data/saved.enc`
- [x] Session layer with idle and drive-removal auto-lock (`core/src/session.rs`)
- [x] Rust benchmark (`audience-bench`), on par with Python
- [ ] **Verify on your machine:** RAM detection on macOS and Windows (`core/src/sysinfo.rs`
      was written but could not be compiled for those targets in the cloud session)

**Check on your machine first:**
> Read CLAUDE.md. Build the reference drive with
> `python tests/golden/make_golden.py --check --keep /tmp/golden-drive`, then run
> `AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release --features db` in core/ and fix
> anything platform-specific (sysinfo.rs on this OS, Windows path quoting in SQL).

---

## Phase 3c: offline plain-words search model

- [x] Evaluation set: `tests/search_eval/queries.json` (55 plain-words queries with the
      traits a person would expect) and `bench/search_eval.py`. **Keyword baseline: 61.8%
      top-5 hit rate, 0.2 ms median** (34 of 55; the misses are paraphrases such as
      "anglers", "law firms", "npr listeners"). `tests/test_search_eval.py` guards it.
- [x] **Model chosen and tested: all-MiniLM-L6-v2** (sentence-transformers, Apache-2.0; ONNX
      export by Xenova, revision `751bff3`). On the evaluation set: **98.2% top-5** (keywords
      alone 61.8%; 54 of 55 queries); Python 3 ms, Rust 4 ms median per search, model load
      0.2 s; Python and Rust give identical rankings on all 66 test searches (scores within
      1.4e-6; vectors within 4.2e-7); our tokenizer = Hugging Face's on 5,085 texts with its
      30,522-token vocabulary. 90 MB on the drive. Tested in session six from a third-party
      npm copy (huggingface.co was blocked), whose hashes are pinned in `packaging/fetch_model.py`.
- [ ] **On your machine:** `python packaging/fetch_model.py --out models/all-MiniLM-L6-v2`.
      It downloads from huggingface.co at the pinned revision and stops unless every file's
      SHA-256 matches, which proves the tested copy was the official one. Then build drives
      with `--model models/all-MiniLM-L6-v2`. (The Apache licence hash was already checked
      against apache.org.)
- [x] Tokenizer: BERT WordPiece, identical in Python (`engine/audience_engine/tokenizer.py`)
      and Rust (`core/src/tokenizer.rs`); 30 shared cases plus a 20,000-text fuzz run, and
      matches Hugging Face `tokenizers` on the shared cases
- [x] Inference: `engine/audience_engine/embedder.py` (onnxruntime) and `core/src/embed.rs`
      (pure-Rust `tract-onnx`, no native library to ship); vectors agree to 1e-16
- [x] Pipeline `--model DIR`: copies the model to `data/models/`, fills `traits.embedding`
      for non-geo traits (people and businesses), lists the model in `MANIFEST.sha256`
- [x] Search blends `4 x cosine` into the keyword score (Python and Rust identical; answer
      key `model_searches`); missing or broken model = keywords only
- [x] All of it tested with a random-weight stand-in model (`tests/fixtures/standin-model`,
      made by `tests/golden/make_standin_model.py`)

**To try a different model** (on a machine that can reach huggingface.co):
export it to ONNX with outputs `last_hidden_state` (e.g. `optimum-cli export onnx --model
sentence-transformers/all-MiniLM-L6-v2 out/`), put `model.onnx`, `vocab.txt` and an
`embedder.json` like the stand-in's (set `dim`, `max_len`, `pooling`, and `query_prefix` /
`passage_prefix` for bge/e5 style models) in one folder, then:
1. `pytest tests/test_tokenizer.py` with `tokenizers` installed (HF cross-check).
2. Rebuild a synthetic drive with `--model` and run `bench/search_eval.py`; tune the blend
   weight (4.0 in `search.py` and `search.rs`, keep them equal) until it beats 61.8 %.
3. Keep the stand-in for the answer key (a real model is too big to commit), and check the
   new model's Python/Rust agreement and speed:
   `python tests/golden/make_embed_cases.py --model DIR --out /tmp/e.json`,
   `python tests/golden/make_model_search_cases.py --drive DRIVE --out /tmp/s.json`, then in
   `core/`: `AUD_EMBED_MODEL=DIR AUD_EMBED_CASES=/tmp/e.json AUD_MODEL_DRIVE=DRIVE
   AUD_MODEL_SEARCH_CASES=/tmp/s.json cargo test --release --features db --test embed --test model_search -- --nocapture`
   (fails on any ranking difference or a median search over 100 ms).

**Done when:** top-5 hit rate improves on the evaluation set and search stays under 100 ms.

**Left:** one command on a machine that can reach huggingface.co (above).

---

## Phase 4: Tauri desktop app

Already in `app/ui` (session two): API types, the real (`tauri.ts`) and mock (`mock.ts`)
backends, builder compiler (matches Python on shared cases), expression parser for instant
feedback, masking, and the screens: Unlock, Builder (three modes, groups, exclusions, trait
search with availability notes, live count with stale-reply protection, advanced editor),
Results (paging, sorting, reveal), Export dialog with progress, Opt-outs, Saved audiences.
24 tests including two end-to-end flows. `npm run dev` shows it in a browser with mock data
(passphrase `demo`).

Done in session three (`app/src-tauri`, compiled and run on Linux):

- [x] Tauri 2 project depending on `../../core` with feature `db`
- [x] All commands from docs/app-api.md (14 at first, 18 after session four) as thin wrappers (`src/lib.rs`) over plain,
      testable functions (`src/api.rs`), errors mapped to `{code, message}`
- [x] `find_drives`: `--drive` argument first, then the app's own location, then mounted
      volumes on all three OSes (`core/src/drives.rs`)
- [x] 30-second timer calling `Session::check()` and emitting `locked`
- [x] `export` emits `export_progress`; default path `exports/<label>-<date>.csv` on the drive
- [x] Capabilities: dialog save/open only; no http, shell or updater; strict CSP
- [x] 5 Rust tests drive every command against the answer key
- [x] Launched under Xvfb with `--drive`, unlocked the test drive, ran a search

Still to do:

- [ ] Compile and run on **Windows and macOS** (CI matrix or real machines); fix anything
      platform-specific. See docs/cross-platform.md "Testing matrix".
- [x] Bundle the fonts locally (Inter and Inter Tight, `@fontsource-variable/*`, imported in `main.tsx`)
- [x] Keyboard shortcuts show ⌘ on macOS and Ctrl on Windows/Linux: ⌘/Ctrl+K search,
      +E export, +S save, +L lock
- [x] UI finishing (session four): virtualized results table (TanStack Virtual, pages of
      100 fetched as you scroll, far pages dropped so revealed contacts don't linger, scroll
      capped at 100,000 rows with a note that export has them all), column picker, location
      picker using `list_places` (states, then counties/ZIPs/DMAs/CBSAs within a state),
      opt-out by name + ZIP and CSV import, export dialog with column checklist, destination
      picker and "Show in folder", export log view, data info panel with the data's known
      limits, save dialog (no `window.prompt`, which some web views lack), saved audiences
      reopen as editable groups with labels, Advanced editor converts back to groups
- [x] Core and Tauri gaps closed: `optout_add_person`, `optout_import`, `export_log`,
      `reveal_export`, export `columns` (Python oracle first, answer key extended, Rust
      matches byte for byte); export log timestamps in ISO 8601 with `seconds`
- [x] Offline check also fails on any network, shell, opener or updater permission in the
      Tauri capabilities, a network origin in the CSP, or a network plugin in Cargo.toml
- [ ] Your UI/UX refinement pass (design canvas: Light.dc.html is the chosen direction)

**Prompt:**
> Read CLAUDE.md, docs/app-api.md, docs/ui-screens.md and docs/cross-platform.md. The
> Tauri shell in app/src-tauri and the UI in app/ui are built and tested on Linux. Make
> sure they build and pass every test on Windows and macOS too (push to the private repo
> so CI runs, or use the machines I have). Then finish the UI items in docs/phase-plans.md
> Phase 4. Test only with a synthetic drive built by build/pipeline.py.

**Done when:** the full flow (unlock, build an audience, preview, sort, export, opt out,
save, lock, auto-lock after idle, lock on drive removal) works on synthetic data on
Windows, macOS and Linux, and `npm run check:offline` passes.

**Watch for:** large previews freezing the UI (keep pages at 100 rows); counts arriving
out of order (the UI's `useLatest` already drops stale replies); Windows paths in SQL
(backslashes; always pass paths as parameters); case-sensitive file names on Linux.

---

## Phase 5: portable packaging on the drive (all three OSes)

Full details: docs/cross-platform.md (layout, per-OS rules) and docs/evergreen.md (what is
frozen on the drive so OS updates can't break it, with its own checklist).

- [ ] Windows: x64 portable exe (no installer needed), static C runtime, Authenticode-signed
      with a timestamp, **frozen WebView2 Fixed Version runtime** in `app/windows/webview2/`
- [ ] macOS: universal build (Apple silicon + Intel), Developer ID, hardened runtime,
      notarized and **stapled**; opens from exFAT with Wi-Fi off
- [ ] Linux: AppImage built on Ubuntu 22.04 (bundles WebKitGTK); `start-linux.sh` at the
      drive root; works from a `noexec` mount and without FUSE
- [x] Release workflow `.github/workflows/package.yml`: AppImage (Ubuntu 22.04), universal
      macOS .app, portable Windows exe, `audience-core` for each; signs, notarizes and
      timestamps when the secrets are set; checks the exe needs no Visual C++ runtime
- [x] `packaging/assemble_drive.py` puts the apps on the drive and adds them to
      `MANIFEST.sha256` (tested), so `verify_drive.py` checks apps as well as data
- [x] `audience-core` CLI covers every task without a web view: count, preview, traits,
      places, export (columns, label, progress), opt-out (email, phone, name, CSV), export log;
      the passphrase is asked for without echo
- [ ] Command-line fallback `audience-core` for each OS in `app/<os>/`
- [x] `source/` on the drive with vendored dependencies (`packaging/make_source.py`); offline rebuild proven under `unshare -rn` (UI, Python 3.12, Rust app + core)
- [x] `tmp/` on the drive is used for DuckDB spill and the web view's files; nothing written to the host. Proven on Linux by `scripts/linux-session-audit.sh` (whole session under strace with an empty HOME: 0 network connections, HOME still empty). Repeat on Mac and Windows
- [x] `START HERE.txt` at the drive root (copied by `packaging/assemble_drive.py`)
- [ ] End-to-end test with the SanDisk Extreme on: Windows 10 and 11, macOS 13+ (Apple silicon
      and, if available, Intel), Ubuntu 22.04/24.04 and Fedora; 16 GB and 32 GB+ machines

**Done when:** a fresh computer of each OS, with nothing installed and no internet, can run
the app from the drive, and the benchmark meets SPEC.md targets on the 32 GB machine.

**Watch for:** macOS quarantine flags (signing + notarization + stapling fix it); Windows
SmartScreen on unsigned builds; exFAT has no permissions, so don't rely on file modes; blank
WebKitGTK windows on NVIDIA (the launcher sets `WEBKIT_DISABLE_DMABUF_RENDERER=1`).

---

## Phase 6: real data (outside Claude Code)

Follow docs/real-data-runbook.md. Claude Code is not used in this phase.
