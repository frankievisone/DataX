# Offline audience search app: build spec

Dec 12, 2026 · @Frankie

## Overview

The app searches about 175 million person records and about 19 million business records by trait and exports CSV lists, running entirely from one encrypted external drive with no internet connection. The drive carries the app and the data; whatever computer it is plugged into lends its RAM and processor.

**Goal:** type a plain-words audience ("homeowners in Ohio interested in solar"), see a count across the whole dataset in seconds, preview and sort the matching people, and export them to CSV.

**Fixed constraints**

- One user. No accounts, no sharing, no server.
- One dataset, built once. There are no monthly imports; the database is read-only after the build.
- Fully offline. The app contains no network code and makes no network calls.
- Runs from a SanDisk Extreme 1 TB portable SSD (USB 3.2 Gen 2, 10 Gbps) on Windows 10/11, macOS 13+ (Apple silicon and Intel) and Linux (x86_64; Ubuntu 22.04+, Debian 12+, Fedora 36+). It keeps working for years with no updates: everything it needs is frozen on the drive (docs/evergreen.md).
- The database file is unreadable without a passphrase.

**Success criteria** (targets to confirm in testing, on a 32 GB host with the SanDisk Extreme)

- Count for an audience of up to 5 traits across all records: under 3 seconds.
- First 100 preview rows: under 2 seconds.
- Export of 500,000 people to CSV: under 60 seconds.
- Zero network traffic during any session.

**Out of scope:** multiple users, data refreshes, editing records, web hosting, mobile.

## Hardware and drive layout

Everything the app needs lives in one folder on the drive; nothing is installed on the host computer.

| Item | Spec |
| --- | --- |
| Working drive | SanDisk Extreme Portable SSD, 1 TB (model SDSSDE31-1T00-G25), USB 3.2 Gen 2 (10 Gbps), up to 1,050 MB/s read; formatted exFAT. Update its firmware with SanDisk's own tool before first use; leave SanDisk's password lock off |
| Backup drives | 2 × portable USB hard drives, 500 GB or larger (the finished database is 60–180 GB), from a known brand such as WD Elements; identical clones, one kept off-site |
| Host computer | 32 GB RAM minimum, 64 GB recommended; a USB-C port of 10 Gbps or faster; Windows 10/11 x64, macOS 13+ (Apple silicon or Intel), or Linux x86_64 with glibc 2.35+ |
| Build machine (one time) | 64 GB+ RAM and 2 TB+ free internal NVMe for the raw data and build step |

**Drive folder layout**

```
/AUDIENCE/
  app/mac/DataX.app               macOS build (universal, notarized, stapled)
  app/windows/DataX.exe  Windows build + webview2/ (frozen runtime)
  app/linux/DataX.AppImage  Linux build (bundles WebKitGTK)
  app/<os>/audience-core          command-line fallback, needs no web view
  start-linux.sh, START HERE.txt  launch help
  data/audience.duckdb            the dataset: encrypted, read-only
  data/optouts.enc                opt-out list: AES-256-GCM, written by the app
  data/models/                    offline embedding model for plain-words search
  exports/                        default location for CSV exports
  logs/                           export audit log
  tmp/                            DuckDB spill space (cleared on exit)
  MANIFEST.sha256                 checksums used to verify clones
  README.txt                      how to unlock and run
```

**Rules for working with the drive**

- DuckDB's temporary files go to `/AUDIENCE/tmp`, never to the host's disk, so no data is left behind on a borrowed computer.
- exFAT has no journaling: always eject the drive before unplugging it.
- Backups are byte-for-byte clones. After copying, verify them against `MANIFEST.sha256`.
- An unsigned app run from an external drive triggers macOS Gatekeeper and Windows SmartScreen warnings. Sign the Windows build (with a timestamp) and sign, notarize and staple the Mac build, or accept the warning on first launch. On Linux, exFAT has no run permission, so `start-linux.sh` starts a temporary copy of the AppImage (no data copied).

## Architecture and tech stack

The app is a Tauri desktop program with a Rust query core and DuckDB built in, reading one encrypted database file from the drive.

```
 SanDisk Extreme, 1 TB (the drive)          Host computer (32-64 GB RAM)
 +--------------------------------+         +--------------------------------------+
 | App binaries (Win, Mac, Linux) | ------> | Desktop UI: unlock, builder, results |
 | optout file (small, encrypted) | --+     | Trait matcher: words -> traits       |
 | audience.duckdb (encrypted,    | --+---> | Query core: Roaring bitmaps + DuckDB |
 |   read-only, 60-180 GB)        |         | CSV writer                           |
 | exports/ and logs/             | <------ |                                      |
 +--------------------------------+         +--------------------------------------+
```

The query core is the only part that touches the data: the UI asks it for counts, rows and exports, and it reads the database and the opt-out list from the drive.

| Layer | Choice | Why |
| --- | --- | --- |
| App shell | Tauri 2 (Rust) | One codebase for Windows, macOS and Linux; small portable binaries; network access can be denied outright |
| UI | React and TypeScript, TanStack Table | Fast virtualized table for millions of rows |
| Database | DuckDB 1.4+ via `duckdb-rs` | Embedded, columnar, built-in AES-GCM encryption |
| Set math | Roaring bitmaps (`roaring` crate) | AND, OR and NOT across 175 million people in milliseconds |
| Plain-words search | ONNX Runtime with a small bundled embedding model (such as all-MiniLM-L6-v2) | Matches phrases to traits fully offline |
| Key derivation | Argon2id | Turns the passphrase into the encryption key |
| Build pipeline | Python 3.11+, DuckDB, `pyroaring` | One-time conversion of the raw delivery |

## Data model and schema

The dataset is stored as a few narrow tables plus one compressed membership list per trait, all keyed on a dense internal person number. The trait lists are what make searches fast; the people and contacts tables are read only when you preview or export.

| Table | One row per | Key columns | Purpose |
| --- | --- | --- | --- |
| `people` | person | `person_key`, name, street, city, `state`, `zip5`, county, DMA, CBSA, birth year, gender | Identity and location, sorted by state then ZIP |
| `contacts` | email or phone | `person_key`, `kind` (email or phone), `value`, `rank`, `phone_type` | Contact details, many per person |
| `traits` | trait | `trait_id`, `domain`, `name`, `value`, `label`, `description`, `size`, `availability_note`, `embedding` | The searchable catalog of person traits |
| `trait_bitmaps` | trait | `trait_id`, `bitmap` (BLOB) | A Roaring bitmap of every `person_key` with that trait |
| `businesses` | business | `business_key`, name, street, city, `state`, `zip5`, website, plus the firmographic fields in the delivery | Company identity and location, sorted by state then ZIP |
| `business_contacts` | email or phone | `business_key`, `kind`, `value`, `rank` | Company contact details |
| `business_traits` | trait | Same columns as `traits` | The catalog of business traits: industry, tech stack, funding, hiring, digital, app store and intent |
| `business_bitmaps` | trait | `trait_id`, `bitmap` (BLOB) | A Roaring bitmap of every `business_key` with that trait |
| `employment` | person–employer link | `business_key`, `person_key`, sorted by `business_key` | Connects businesses to the people who work there |
| `meta` | build | build date, source snapshot ID, row counts, schema version | What's in the file and when it was built |
| `optouts` (separate file) | opt-out | `person_key` or `business_key`, matched identifier, `added_at` | Records removed from every result and export |

People and businesses have separate keys, catalogs and bitmaps. The `employment` table is the only bridge between them.

**Design rules**

- `person_key` is a dense integer from 0 to N−1, assigned at build time in state and ZIP order. Dense keys keep the bitmaps small, and the ordering keeps one area's people next to each other on disk.
- Never use Exact Match entity IDs as the key. They aren't permanent; keep the source ID only as a reference column if your engineers want it.
- Geography is stored twice: as columns in `people` for display, and as traits (state, county, ZIP, DMA, CBSA) so a place combines with interests in the same search.
- Every trait carries its `availability_note`, so the app can say when a count is reduced by state privacy rules.
- If bitmaps prove hard to build, the fallback is a long `trait_members (trait_id, person_key)` table sorted by `trait_id`. It's slower but simpler; switch later without changing the UI.

**Expected size** (estimate until your engineers give the average number of traits per record): 60–180 GB for `audience.duckdb` with about 175 million people and 19 million businesses, out of 300 GB–1 TB+ of raw delivery.

## One-time build pipeline

A Python script turns the raw delivery into the encrypted database once, on the build machine, and is never run again unless the dataset is rebuilt. Expect it to run for several hours on 175 million records.

1. **Receive.** Raw files from the data engineers, ideally Parquet, plus a manifest of row counts and a data dictionary. Stage them on the build machine's internal drive, not the LaCie.
2. **Validate.** Check the schema, row counts against the manifest, null rates and duplicate people. Stop on any mismatch.
3. **Apply compliance filters.** Driven by a config file (`compliance.yaml`), not hard-coded:
   - Drop everyone under 18 as of the build date, and everyone born in 2008 while that rule applies (until January 1, 2027).
   - Drop the withheld sensitive traits (ethnicity, religion, health and others) for residents of the states the rule table lists.
   - Load the suppression list current at snapshot time.
4. **Assign keys.** Sort people by state then ZIP and number them 0 to N−1 as `person_key`.
5. **Write tables.** `people`, `contacts`, `traits` and `meta`, as described in the data model.
6. **Build the trait catalog.** Clean labels and descriptions, then compute an embedding per trait with the bundled model so plain-words search works offline.
7. **Build bitmaps.** One Roaring bitmap per trait, including the geographic traits.
8. **Verify.** Each trait's bitmap count matches its source size within the expected loss from the filters; 1,000 random people round-trip correctly; no withheld field appears for a listed state.
9. **Encrypt.** Write the final file with DuckDB's built-in AES-GCM-256 encryption, using a key derived from the passphrase. Open it read-only once to confirm it works.
10. **Ship.** Copy the folder to the LaCie, write `MANIFEST.sha256`, clone to the backup drives and verify each clone. Securely delete the raw files from the build machine.

**Business data** goes through the same ten steps in the same run: businesses are validated, keyed 0 to N−1 as `business_key` in state and ZIP order, written to their own tables, and indexed with their own bitmaps. The `employment` links are checked so every link points at a person and a business that survived the filters; links to removed people are dropped.

The script is idempotent and logs every step, so it can resume after a failure and its log becomes the build record.

## App features and screens

The app has five screens, used in order: unlock, build an audience, review results, export, and manage opt-outs.

1. **Unlock.** Passphrase entry. A wrong passphrase shows an error and nothing loads. The app locks itself after 15 minutes idle and when the drive is ejected.
2. **Audience builder.**
   - A plain-words search box that suggests matching traits, each with its size and any availability note. You choose which to add; nothing is added automatically.
   - A geography picker for state, county, ZIP, DMA and CBSA.
   - Groups that combine traits with AND, OR and AND NOT, shown in plain words ("in Ohio AND homeowner AND (solar OR EV)").
   - A live count that updates as you change the audience.
3. **Results.** A fast-scrolling table of matching people with sortable, choosable columns. Emails and phones are masked on screen by default, with a toggle to reveal them.
4. **Export.** Choose columns, the number of emails and phones per person (default 3) and a file name, then export to CSV in `exports/` or a folder you pick. Shows a progress bar and adds an entry to the audit log.
5. **Opt-outs.** Add a person by email, phone or name and address, or import a CSV. Opted-out people disappear from every count, preview and export immediately.

**People, businesses, or people at businesses.** A switch at the top of the audience builder picks what you're searching:

- **People:** person traits only, as above.
- **Businesses:** business traits such as industry, tech stack, funding and hiring; exports are company records.
- **People at businesses:** business traits pick the companies, person traits narrow the employees ("Directors and VPs at companies using Salesforce in Ohio"); exports are people, with their employer's name beside them.

**Also included**

- Saved audiences: keeps the audience definition (traits and logic), never the people, so it can be re-run.
- Data info panel: build date, record counts and schema version from `meta`.
- Export log viewer: date, audience definition, row count and file name for every export.

## Search and query engine

A search never scans the 175 million records: it combines precomputed trait bitmaps in memory to get the count, then reads full records only for the rows shown or exported.

**How one search runs**

1. **Words to traits.** The search box text is embedded with the bundled offline model and compared against every trait's embedding, alongside a plain keyword match. The top matches are shown; you pick which to use.
2. **Load bitmaps.** The Rust core loads the bitmap for each chosen trait from `trait_bitmaps`, and caches it in RAM for the session.
3. **Combine.** AND, OR and AND NOT become bitmap intersection, union and difference. The opt-out bitmap is always subtracted last.
4. **Count.** The result's cardinality is the count, which is effectively instant.
5. **Preview.** The first 1,000 keys are fetched from `people` and `contacts` by key. Because keys follow state and ZIP order, these reads are mostly sequential.
6. **Sort.** Sorting the full result loads its keys into a temporary DuckDB table and sorts with a join, spilling to `/AUDIENCE/tmp` if needed.
7. **Export.** Keys are streamed in batches of 100,000, joined to `people` and `contacts`, and written with DuckDB's `COPY ... TO` CSV writer.

**People-at-business searches** add one step: business traits are combined into a business bitmap first, the `employment` table maps those businesses to their employees, and that employee bitmap is then combined with the person traits. The build step stores each business's employee list so this mapping is a lookup, not a scan.

**DuckDB settings at startup**

- Open `audience.duckdb` with `READ_ONLY` and the decryption key.
- `memory_limit` = 70% of the host's RAM; `threads` = all cores.
- `temp_directory` = `/AUDIENCE/tmp`, emptied on exit.

**Known limits of the data, shown in the app rather than hidden**

- There is no political party or leaning field. "Conservative" matches related interest and donation traits only.
- Religion and other sensitive traits are withheld for residents of some states, so national counts for them are lower than the trait's raw size. The trait's availability note says which.
- Do Not Call status is not included. Check the registers before calling or texting anyone on an export.

## Security and compliance

The drive holds personal data on about 175 million people, so a lost drive must be a locked brick and every legal restriction on the source data must carry over into the copy.

**Security**

- **Encryption at rest.** DuckDB has supported AES encryption of database files since version 1.4.0 ([DuckDB](https://duckdb.org/2025/11/19/encryption-in-duckdb)). Use AES-GCM-256 for `audience.duckdb`. The app encrypts the small opt-out file (`optouts.enc`) itself with AES-256-GCM, because writing an encrypted DuckDB file securely needs an extension an offline app can't download. Both keys are derived from the passphrase with Argon2id and are never written to disk.
- **No network.** The app has no HTTP client, and Tauri's permissions deny all network access. A CI test fails the build if any network capability appears.
- **Nothing left on the host.** Temp files stay on the drive, and the app writes no caches or logs to the host computer.
- **Auto-lock** after 15 minutes idle, and on drive eject.
- **Exports are plain CSV and are sensitive.** Keep them on the drive or another encrypted location, and delete them once used.
- **Physical custody.** The working drive and backups are stored locked up, with the off-site clone in a second secure location.

**Compliance** (rules from Exact Match's privacy notice, carried into the build config)

- People under 18 are excluded entirely, along with everyone born in 2008 until January 1, 2027.
- Sensitive categories such as ethnicity, religion, health, sexual orientation and gender identity are excluded for residents of Colorado, Connecticut, Delaware, Indiana, Kentucky, Maryland, Minnesota, Montana, Nebraska, New Hampshire, New Jersey, Oregon, Rhode Island, Texas and Virginia. Oklahoma joins on January 1, 2027 and Alabama on May 1, 2027; some categories are restricted in a few further states. Your engineers supply the exact rule table.
- Opt-out and deletion requests received after the build go into the opt-out list and are honored immediately.
- Anti-discrimination limits apply to how exports are used: no choosing or excluding recipients of housing, credit, job or insurance offers by protected traits.
- Confirm in writing that your data licenses allow a full offline copy before the real data goes on the drive.

## Performance targets and testing

All development and load testing runs on a synthetic dataset of 175 million fake people, so real personal data never sits in a development environment and speed is proven at full scale before the real build.

| Operation | Target, 32 GB host | Target, 64 GB host |
| --- | --- | --- |
| Unlock and open database | under 10 s | under 10 s |
| First search after unlock (cold) | under 20 s | under 15 s |
| Count, up to 5 traits (warm) | under 3 s | under 1 s |
| Count, people at matching businesses (warm) | under 10 s | under 5 s |
| Preview first 100 rows | under 2 s | under 1 s |
| Sort a 1 million person result | under 20 s | under 12 s |
| Export 500,000 people to CSV | under 60 s | under 45 s |

These are targets, not measurements. Phase 3 benchmarks set the real numbers.

**Test matrix:** Windows 10 and 11 PCs, an Apple silicon Mac (and Intel if available), Ubuntu 22.04/24.04 and Fedora (one with an NVIDIA GPU); the SanDisk Extreme on a 10 Gbps USB-C port and on a slower 5 Gbps port; 32 GB and 64 GB of RAM.

**Correctness tests**

- Bitmap counts match a brute-force SQL count on a 1 million person sample, for 200 random trait combinations.
- Opted-out people never appear in counts, previews or exports.
- No withheld field appears for any person in a listed state, and no one under 18 appears at all.
- The database cannot be opened without the passphrase, and a wrong passphrase gives a clear error.
- A full session with network monitoring shows zero outbound connections.
- A clone verified against `MANIFEST.sha256` gives identical results to the original drive.

## Build phases for Claude Code

Build in six phases, each ending in something you can run and check. Real data enters only in the last phase. Rough total for an experienced developer working with Claude Code: 3–6 weeks.

**Setup:** put this spec in the repo as `CLAUDE.md`, and have Claude Code work one phase at a time, ending each with the phase's acceptance check.

```
audience-search/
  CLAUDE.md        this spec
  synth/           synthetic data generator
  build/           one-time build pipeline (Python)
  core/            Rust query core and CLI
  app/             Tauri desktop app (Rust + React)
  tests/           correctness and performance tests
  compliance.yaml  age and state rules, from the data engineers
```

| Phase | What gets built | Done when |
| --- | --- | --- |
| 0. Setup | Repo, toolchains (Rust, Node, Python 3.11+, DuckDB 1.4+), CI with lint and tests | CI passes on Windows, macOS and Linux |
| 1. Synthetic data | Generator for 175 million fake people and 19 million fake businesses, with realistic trait sizes and employer links, plus a 1 million sample | Full set generated as Parquet in the expected raw format |
| 2. Build pipeline | Steps 1–10 of the pipeline, run on synthetic data | Encrypted `audience.duckdb` built, verified and opened read-only |
| 3. Query core | Rust library and CLI: bitmaps, count, preview, sort, export, opt-outs, people-at-business searches | Correctness tests pass; benchmarks recorded against the targets |
| 4. Desktop app | Tauri app with all five screens on top of the core | Full flow works on synthetic data on both platforms |
| 5. Portable packaging | Signed Windows and notarized Mac builds and a Linux AppImage, all running from the SanDisk Extreme with no network permission and no updater | End-to-end test passes on a fresh, offline computer of each OS |
| 6. Real data | Pipeline run on the real snapshot, verification, clones | Spot checks match the source; backups verified against the manifest |

**Prompting tips for Claude Code**

- Start each session with "Read CLAUDE.md; we're on phase N."
- Ask for tests first in phases 2 and 3, then the code that passes them.
- Keep the compliance rules in `compliance.yaml`, never in code, so they can be updated without a rebuild of the app.

## Inputs needed and open questions

Phases 0–5 can start now on synthetic data; phase 6 waits on these inputs from the data engineers.

**From the data engineers**

- [ ] Written confirmation that the data licenses allow a full offline copy
- [ ] Delivery format (Parquet preferred) and a manifest of row counts, with business records and employer–employee links in the same snapshot as the people
- [ ] Data dictionary: every field, its type and its domain
- [ ] Average number of traits per person, to size the drive and the bitmaps
- [ ] Trait catalogs for people and for businesses, with labels, descriptions and availability notes
- [ ] Compliance rule table: the age rule and which traits are withheld in which states
- [ ] Suppression and opt-out list as of the snapshot date

**Open questions**

- All three platforms are in scope (Windows, macOS, Linux). Which one should phase 5 finish first?
- Should emails and phones be masked in the results table by default?
- Should there be a maximum export size?
- Will the app be signed with an Apple Developer ID ($99/year) and a Windows code-signing certificate? Linux needs no signing.
