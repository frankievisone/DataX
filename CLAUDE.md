# CLAUDE.md: Offline audience search app

Read this first, then SPEC.md (the full build spec). Work one phase at a time and end each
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

## Status (built and tested in the first session)

| Phase | State | Where |
| --- | --- | --- |
| 0. Setup | Done: layout, git, requirements | repo root |
| 1. Synthetic data | Done | `synth/generate.py` |
| 2. Build pipeline | Done, all 10 steps, 7 verification checks | `build/pipeline.py`, `build/verify_drive.py` |
| 3. Query core | **Python reference done. Rust core working:** parser, crypto, store (resolve, count, preview with masking, export, opt-outs) and CLI; passes the golden answer key; exports byte-identical to Python | `engine/audience_engine/`, `core/` |
| 4. Desktop app (Tauri) | Not started | `app/` (create) |
| 5. Portable packaging | Not started | |
| 6. Real data | Waiting on inputs from the data engineers | see SPEC.md last section |

Test suite: `python -m pytest -q tests` (38 tests; about 15 s). Rust:
`cd core && cargo test` (parser, plus cross-language compatibility of keys, the opt-out
file and Roaring bitmaps); `cargo test --release --features db` adds the store and the
golden answer-key test (see docs/phase-plans.md, Phase 3b). The Python suite builds a fresh
synthetic drive and checks the engine against an independent brute-force oracle computed
straight from the raw files, including 120 random audience expressions, people-at-business
searches, minors removed, sensitive traits withheld by state, suppression, opt-outs,
encryption and drive verification.

Rust vs Python on the 2 M-person drive: identical counts (incl. people-at-business) and a
byte-identical 1,165,869-row export CSV (Rust 2.6 s, Python 2.8 s). First `cargo build
--features db` compiles bundled DuckDB: about 18 minutes on 2 vCPUs, then incremental.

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
compliance.yaml            age, sensitive-trait and suppression rules (template, unconfirmed)
docs/raw-format.md         the delivery format to send to the data engineers
synth/generate.py          fake data in that exact format, any scale
build/pipeline.py          one-time build: raw -> encrypted read-only drive folder
build/verify_drive.py      check a drive or backup against MANIFEST.sha256
engine/audience_engine/    reference engine (Python): the oracle for the Rust core
  crypto.py                Argon2id passphrase -> DB key + opt-out key; AES-GCM opt-out file
  query.py                 expression parser and bitmap evaluation
  search.py                plain-words trait search (keyword now; embedding hook ready)
  store.py                 open drive, resolve, count, preview, export, opt-outs, low-memory mode
  cli.py                   command-line front end
  builder.py               UI groups -> expression (reference for the TypeScript UI)
core/                      Rust query core (Cargo crate audience_core)
  src/query.rs             parser + bitmap evaluation (port of query.py)
  src/crypto.rs            Argon2id + AES-GCM, byte-compatible with crypto.py
  src/store.rs             open, resolve, count, preview (masked), export, opt-outs [feature db]
  src/bin/cli.rs           audience-core CLI [feature db]
  tests/compat.rs          Python-written keys, opt-out file, bitmaps read identically
  tests/golden.rs          must reproduce tests/golden/answers.json [feature db]
tests/                     pytest suite with independent oracle
tests/golden/              answer key (answers.json), its generator, Rust fixtures generator
bench/benchmark.py         timings for SPEC.md performance targets
docs/app-api.md            contract between the Tauri UI and the Rust core
docs/ui-screens.md         the five screens, states and copy
docs/phase-plans.md        checklist + Claude Code prompt + done-check for each phase
docs/real-data-runbook.md  build day with the real data (no AI tools)
docs/data-request.md       message to send the data engineers
```

Drive folder produced by the build (copy to the T7 as `/AUDIENCE`):

```
data/audience.duckdb   encrypted (AES-GCM), opened read-only by the app
data/keyinfo.json      Argon2id salt and settings (not secret)
data/optouts.enc       created on first opt-out; AES-256-GCM, written by the app
data/models/           offline embedding model goes here (not yet chosen)
exports/  logs/  tmp/  app/mac/  app/windows/  README.txt  MANIFEST.sha256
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
- **Trait search is keyword-based for now** (with plural folding, synonyms, state names).
  `traits.embedding` exists (NULL). Next: pick a small ONNX embedding model, store it in
  `data/models/`, fill embeddings at build time, and pass `embed=` to `TraitIndex.search`.
- **Low-memory mode** is automatic under 30 GB RAM: smaller bitmap cache (5% of RAM vs
  25%) and DuckDB memory limit 50% (vs 70%). Bitmaps are loaded per trait on demand.
- **DuckDB 2.x API:** fetch results fully (`compat.one`) before the next statement; stream
  on a separate `con.cursor()`. `compat.py` covers 1.4+ and 2.x.

## Next steps, in order

Detailed checklists, prompts and done-checks are in **docs/phase-plans.md**.

1. **Phase 3b, finish the Rust core:** golden test green, trait search port, places,
   export progress, Mac/Windows RAM detection, LRU cache, saved audiences, benchmark.
2. **Phase 3c, offline embedding model** for plain-words search.
3. **Phase 4, Tauri app** (`app/`) per docs/app-api.md and docs/ui-screens.md.
4. **Phase 5, packaging:** signed Mac and Windows builds that run from the drive.
5. **Phase 6, real data:** docs/real-data-runbook.md, outside Claude Code.
