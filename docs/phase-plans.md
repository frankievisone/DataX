# Phase plans for Claude Code

Each remaining phase as a checklist, a prompt to paste into Claude Code, the check that
ends the phase, and what usually goes wrong. Do them in order. Commit at the end of each.

Before every session: "Read CLAUDE.md. We're on phase N. Follow docs/phase-plans.md."

---

## Phase 3b: finish the Rust core

The Python engine is done and tested. The Rust core (`core/`) already has the expression
parser, the crypto (byte-compatible with Python, proven by `core/tests/compat.rs`), the
store with a CLI, and passes the golden answer key. What's left:

- [x] `cargo test --features db` passes, including `tests/golden.rs` against the reference drive
- [x] `preview` masks contacts unless `reveal` (match `mask_email` / `mask_phone` in store.py)
- [ ] Port the remaining Python tests (opt-out persistence, wrong passphrase, export log, sorting)
- [ ] Trait search: port `search.py` (tokens, plural folding, synonyms, state names, scoring)
- [ ] `list_places` for the geography picker
- [ ] Export progress callback (count rows written per 100,000-key batch)
- [ ] RAM detection on macOS (`sysctl hw.memsize`) and Windows (`GlobalMemoryStatusEx`)
- [ ] Real LRU bitmap cache (the current one clears everything when full)
- [ ] Saved audiences file `data/saved.enc` (same AES-GCM format as opt-outs)
- [ ] Benchmark binary matching `bench/benchmark.py`; compare with Python on the same drive

**Prompt:**
> Read CLAUDE.md and docs/app-api.md. Finish Phase 3b in core/. First build the reference
> drive with `python tests/golden/make_golden.py --check --keep /tmp/golden-drive`, then run
> `AUD_GOLDEN_DRIVE=/tmp/golden-drive cargo test --release --features db` and fix anything
> that fails. Then work through the Phase 3b checklist in docs/phase-plans.md one item at a
> time, adding a Rust test for each that compares against the Python engine on the same
> drive. Don't change the on-disk formats.

**Done when:** all Rust tests pass, the golden test passes, and the Rust benchmark is at
least as fast as the Python one on a 2 million person synthetic drive.

**Watch for:** DuckDB version mismatch (the Rust crate bundles its own DuckDB; the file
must be readable by it, so build drives with the same major version or newer reader);
Windows paths in SQL strings (always escape quotes, prefer forward slashes).

---

## Phase 3c: offline plain-words search model

- [ ] Choose a small sentence-embedding model with a permissive licence that runs on CPU via
      ONNX Runtime (candidates to evaluate: all-MiniLM-L6-v2, Apache-2.0; bge-small-en-v1.5,
      MIT). Check the licence file yourself before bundling.
- [ ] Pipeline step 6: compute and store `traits.embedding` (and business traits)
- [ ] Engine: blend cosine similarity into `TraitIndex.search` (Python `embed=` hook exists)
- [ ] Rust: `ort` crate, model file in `data/models/`, loaded lazily after unlock
- [ ] Evaluation set: 50 plain-words queries with the traits a person would expect; track
      top-5 hit rate before and after

**Done when:** top-5 hit rate improves on the evaluation set and search stays under 100 ms.

---

## Phase 4: Tauri desktop app

- [ ] `app/` with Tauri 2 + React + TypeScript + Vite; Rust side depends on `core/`
- [ ] Commands and events exactly as docs/app-api.md
- [ ] Screens exactly as docs/ui-screens.md
- [ ] Security: no network capabilities; strict CSP; CI check for network permissions and
      remote URLs in the bundle
- [ ] Idle auto-lock (15 min) and drive-removal detection
- [ ] Builder state compiles to the expression syntax; unit tests for the compiler

**Prompt:**
> Read CLAUDE.md, docs/app-api.md and docs/ui-screens.md. Create the Tauri 2 app in app/
> using the core/ crate. Implement the commands in app-api.md first with tests, then the
> five screens. No network access of any kind: deny it in capabilities, set a strict CSP,
> and add a CI check that fails on any network permission or remote URL. Test against a
> synthetic drive built with build/pipeline.py.

**Done when:** the full flow (unlock, build an audience, preview, sort, export, opt out,
lock) works on synthetic data on both Mac and Windows.

**Watch for:** large previews freezing the UI (keep pages at 100 rows); stale counts
arriving after newer ones (tag each `count` call and drop out-of-order replies).

---

## Phase 5: portable packaging on the drive

- [ ] Mac: universal or Apple-silicon build, signed with a Developer ID and notarized, runs
      from an exFAT volume
- [ ] Windows: x64 build, code-signed, runs from the drive without installation
- [ ] The app finds its `AUDIENCE` folder relative to its own location on the drive
- [ ] `tmp/` on the drive is used for DuckDB spill; nothing written to the host
- [ ] End-to-end test on two different computers with the Samsung T7: 16 GB and 32 GB+

**Done when:** a fresh computer with nothing installed can run the app from the drive,
and the benchmark meets SPEC.md targets on the 32 GB machine.

**Watch for:** macOS quarantine flags on apps copied to external drives (signing and
notarization fix it); Windows SmartScreen on unsigned builds; exFAT has no permissions, so
don't rely on file modes.

---

## Phase 6: real data (outside Claude Code)

Follow docs/real-data-runbook.md. Claude Code is not used in this phase.
