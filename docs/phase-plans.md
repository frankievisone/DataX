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

Already in `app/ui` (session two): API types, the real (`tauri.ts`) and mock (`mock.ts`)
backends, builder compiler (matches Python on shared cases), expression parser for instant
feedback, masking, and the screens: Unlock, Builder (three modes, groups, exclusions, trait
search with availability notes, live count with stale-reply protection, advanced editor),
Results (paging, sorting, reveal), Export dialog with progress, Opt-outs, Saved audiences.
24 tests including two end-to-end flows. `npm run dev` shows it in a browser with mock data
(passphrase `demo`).

Still to do:

- [ ] `app/src-tauri`: Tauri 2 project depending on `../../core` with feature `db`
- [ ] Commands exactly as docs/app-api.md, each a thin wrapper over
      `Session::with_store` returning `{code, message}` errors (map `StoreError` and
      `SessionError` to the error codes in app-api.md)
- [ ] `find_drives`: scan mounted volumes (macOS `/Volumes/*`, Windows drive letters) and the
      app's own location for `AUDIENCE/data/audience.duckdb`
- [ ] A 30-second timer calling `Session::check()` and emitting `locked` with the reason
- [ ] `export` emits `export_progress` from `Store::export_with_progress`
- [ ] Capabilities: only these commands + dialog save/open; no http, shell or updater
- [ ] UI finishing: virtualized results table (TanStack Virtual) for fast scrolling, location
      picker using `list_places`, opt-out CSV import, export log view, data info panel
- [ ] Run `npm run check:offline` in CI

**Prompt:**
> Read CLAUDE.md, docs/app-api.md and docs/ui-screens.md. The UI in app/ui is built and
> tested against a mock. Create the Tauri 2 shell in app/src-tauri that serves app/ui and
> implements every command in docs/app-api.md on top of core::session::Session (feature
> db). Map errors to the app-api.md error codes. Add the 30-second lock check and the
> export_progress events. Deny all network capabilities. Then finish the UI items in
> docs/phase-plans.md Phase 4. Test with a synthetic drive built by build/pipeline.py.

**Done when:** the full flow (unlock, build an audience, preview, sort, export, opt out,
save, lock, auto-lock after idle, lock on drive removal) works on synthetic data on both
Mac and Windows, and `npm run check:offline` passes.

**Watch for:** large previews freezing the UI (keep pages at 100 rows); counts arriving
out of order (the UI's `useLatest` already drops stale replies); Windows paths in SQL.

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
