# App API: how the desktop UI talks to the Rust core

The Tauri app is two halves: a React UI and the Rust core (`core/`). The UI never touches
the database, the drive files or the passphrase-derived keys. It calls the **commands**
below with `invoke(name, args)` and receives JSON. This file is the contract both halves
build against; change it here first.

## Session rules

- One session at a time. `unlock` opens the `Store`; every other command fails with
  `LOCKED` until then.
- The core locks itself (drops the `Store`, clears the bitmap cache and wipes `tmp/`)
  after **15 minutes** with no command, when the drive disappears, and on `lock` or app
  quit. The UI listens for the `locked` event and returns to the unlock screen.
- The passphrase is passed once to `unlock`, never stored, never logged, and the
  UI clears its input field as soon as the call returns.
- **Masking happens in the core**, not the UI: `preview` returns masked emails and phones
  unless `reveal: true`. Unmasked contact data reaches the UI only when the user turns
  on Reveal, and never sits in UI state longer than the visible page.

## Types

```ts
type Entity = "person" | "business";

interface Audience {
  entity: Entity;
  expr: string | null;          // trait expression for the entity itself; null = everyone
  employer_expr: string | null; // people only: traits of their employer
}

interface TraitHit {
  code: string;                 // e.g. "household.is_home_owner=true"
  label: string;                // "Homeowner"
  domain: string;               // "household", "geo", "intent", ...
  size: number;                 // records with the trait, after compliance filters
  availability_note: string | null; // shown under the trait when present
  score: number;
}

interface ErrorBody { code: ErrorCode; message: string } // message is user-readable
type ErrorCode = "LOCKED" | "WRONG_PASSPHRASE" | "DRIVE_NOT_FOUND" | "UNKNOWN_TRAIT"
  | "BAD_EXPRESSION" | "INVALID" | "EXPORT_FAILED" | "DISK_FULL" | "DAMAGED" | "CANCELLED" | "INTERNAL";
// CANCELLED (export): stopped with cancel_export; no file of that export is kept.
// DAMAGED (unlock): data/optouts.enc or saved.enc is unreadable and so are its .new/.bak
// copies; the message says which file to restore from the drive backup.
```

## Commands

| Command | Args | Returns | Notes |
| --- | --- | --- | --- |
| `find_drives` | none | `{ path: string, label: string }[]` | Folders with `data/audience.duckdb`, in this order: the `--drive <path>` argument (the Linux launcher passes it), the folder the app runs from (walking up), then `AUDIENCE` folders on mounted volumes: Windows drive letters, macOS `/Volumes/*`, Linux `/media/$USER/*`, `/run/media/$USER/*`, `/media/*`, `/mnt/*` |
| `unlock` | `{ drive: string, passphrase: string }` | `Info` | Argon2id takes ~0.5 s by design; show a spinner |
| `lock` | none | `null` | |
| `info` | none | `Info` | `{ app_version, drive, people, businesses, build_date, snapshot_id, schema_version, low_memory_mode, opt_outs, synthetic, warnings, known_limits, export_layouts: { name, label, summary, entities, needs }[], employment_links, contact_kinds }` (`entities`: which of person/business a layout is for; `needs`: a contact kind the drive must have, listed in `contact_kinds` (`email`, `phone`, `maid`; `null` on older drives); employment_links: person-to-employer links on the drive, `null` on drives built before it was recorded; `0` hides "People at businesses". warnings: problems found at unlock, e.g. a list restored from its `.bak` copy; the UI shows them once) |
| `search_traits` | `{ entity, query, limit?: 15, include_geo?: true }` | `TraitHit[]` | Suggestions only; nothing is added automatically. Uses the shared thesaurus (`engine/audience_engine/thesaurus.json`) and typo tolerance, identical in Python and Rust |
| `list_places` | `{ entity, level: "state"\|"county"\|"zip5"\|"dma"\|"cbsa", parent?: string }` | `TraitHit[]` | Feeds the geography picker; `parent` = state code to list its counties/ZIPs |
| `count` | `{ audience }` | `{ count: number, ms: number, description: string, reach: { email: number, phone: number } \| null }` | Debounce 250 ms in the UI; cancel stale calls. `reach`: how many of the count have at least one email / phone (opt-outs removed); `null` on drives built before session six |
| `preview` | `{ audience, limit: 100, offset: 0, sort?: column, desc?: bool, reveal?: false, matched?: false }` | `{ columns: string[], rows: object[], total: number, ms: number }` | Rows are masked unless `reveal`. `matched`: each row also gets `_matched`, the sorted trait codes of the audience's own expression that the record has (the Matches column); names starting with `_` are never in `columns`. Same as Python `preview(..., matched=True)` |
| `export` | `{ audience, label, columns?: string[], max_identifiers?: 3, path?: string, layout?: "standard", split_rows?: number, data_sheet?: true }` | `{ rows, records, path, paths, data_sheet, seconds }` | Emits `export_progress` events `{ done, total }`; default path `exports/<label>-<date>.csv`. `layout`: one of `info.export_layouts` (docs/exports.md); `columns` only with `standard`: base column names plus `emails`, `phones` and (people) `employer`, in that output order; omitted = every column. `split_rows`: files of that many rows named `<name>-001.csv`... (`paths` lists them). `data_sheet`: writes `<name>-datasheet.txt`. `path` may be a file ending in `.csv` or a folder (the default file name is used inside it) |
| `optout_add` | `{ entity, kind: "email"\|"phone", value }` | `{ matched: number }` | Takes effect for every later call immediately |
| `optout_add_person` | `{ first_name, last_name, zip5 }` | `{ matched: number }` | Case-insensitive; ZIP padded to 5 digits; a request with no match is kept on file (shown as `(name)`) |
| `optout_import` | `{ entity, csv_path }` | `{ matched: number, rows: number }` | Header row with columns `kind,value` (any case, other columns ignored); every value read as text; every row is checked before any is applied (`INVALID` names the bad lines) |
| `optout_list` | `{ offset?, limit? }` | `{ entries: { index, entity, kind, value_masked, added_at, matched }[], total }` | Values masked, newest first. `index` is the entry's place in the stored list (for `optout_remove`). Each request is kept per record it matched; the same value again is not stored twice |
| `optout_remove` | `{ index, added_at, reason }` | `{ restored: number }` | Takes back one request added by mistake: removes every entry with that request's type and value. `added_at` must match the entry at `index`, else `INVALID` "The opt-out list has changed: reload it and try again". `reason` 1-500 characters, required. Appends `{time, action: "removed", entity, kind, value_masked, added_at, records, reason}` to `logs/optouts.log` (masked value only; adds and imports are logged there too, see `optout_log`). `restored`: how many records are back in counts and exports (a record another request still covers stays out). Same as Python `Store.optout_remove` |
| `saved_list` / `saved_put` / `saved_delete` | `{ name, audience }` | saved audiences | Stored in `data/saved.enc` (same AES-GCM scheme as opt-outs); definitions only, never people. Each may carry `note`, `folder` and `layout` (below); `saved_put` of an existing name keeps them |
| `saved_meta` | `{ name, note: string\|null, folder: string\|null, layout: { columns?, pinned?, widths? }\|null }` | `null` | Note (trimmed, up to 1,000 characters), folder (spaces collapsed, up to 60) and results-table layout of a saved view; null or blank clears each. `layout.columns`: columns hidden in the table; `pinned`: columns pinned left, in order; `widths`: column -> whole pixels 40-800; names 1-64 characters, at most 200 of each; an empty layout is stored as none. `INVALID` for an unknown view or a bad value. Same as Python `Store.saved_meta` |
| `preset_list` / `preset_put` / `preset_delete` | `{ name, entity, settings }` / `{ name }` | `{ name, entity, settings, saved_at }[]` / `null` / `boolean` | Export presets: the export dialog's choices under a name, in `data/presets.enc` (same AES-GCM scheme). `name`: spaces collapsed, 1-80 characters; `settings`: a JSON object of at most 8,000 characters (the UI stores `layout`, `columns`, `maxIdentifiers`, `splitRows`, `dataSheet`). Never people or contacts. Carried over by `build/refresh.py` |
| `optout_log` | `{ limit?: 100 }` | `{ time, action, entity, kind, value_masked, records, rows?, reason?, added_at? }[]`, newest first | From `logs/optouts.log`: `added` (one request; `kind` email, phone or name), `imported` (one line per CSV: `kind` `csv`, `value_masked` the file name, `rows`), `removed` (with its `reason`). Identifiers are always masked; names show as `(name)`. `limit` up to 10,000 |
| `trait_categories` | `{ entity }` | `{ domain, traits, names: [{ name, traits }] }[]` | Every category of the trait catalog except geography (places have `list_places`), A-Z, with its trait count and its groups (the catalog's trait `name`s, A-Z). For "All categories" |
| `browse_traits` | `{ entity, domain, name?: string, filter?: "", sort?: "size", offset?: 0, limit?: 100 }` | `{ total, items: [{ code, label, domain, name, size, availability_note }] }` | One category's traits (one group with `name`). `filter`: every word must appear in the lower-cased label or code. `sort`: `"size"` (largest first, then code) or `"label"` (A-Z, lower case, then code). `limit` 1-500. `INVALID` for `geo`, an unknown category, sort or limit. Same JSON as Python `AudienceStore.browse_traits` (answer key `categories`, `browses`) |
| `insight` | `{ audience }` | `{ entity, count, everyone, breakdowns: [{ dimension, label, values: [{ value, count, everyone }] }], profile: { sample_every, audience, everyone, min_count, too_small, standouts, common } }` | Who is in the audience compared with everyone. Breakdowns: people by state, age band and gender; businesses by state, industry and company size ("Unknown" last; count-ordered dimensions leave out values with no one in the audience). `profile` counts traits on every `sample_every`-th record (pipeline `--profile-sample`, default 2,000,000 records; 1 = everyone): `too_small` under 100 sampled records; only traits held by at least `min_count` = max(10, sampled/50). `standouts`: up to 20 with index above 100 that are not in the audience's own expression, highest index first; `common`: the 10 most held. Items are `{ code, label, domain, count, everyone, in_definition }`. Geography is never profiled; sensitive traits are left out when `compliance.yaml` has `insight_leaves_out_sensitive_traits: true`. Same JSON as Python `Store.insight` (answer key `insights`) |
| `insight_export` | `{ audience, label, path?: string }` | `{ path, rows }` | CSV `section,value,audience,audience_pct,everyone,everyone_pct,index`, default `exports/<label>-insight-<date>.csv`; byte-identical to Python `Store.insight_csv` (answer key `insight_csvs`). Counts only, no contacts |
| `export_log` | `{ limit?: 100 }` | `{ time, audience, entity, expr, employer_expr, rows, file, columns, seconds, layout, records, files, data_sheet, on_drive }[]`, newest first | From `logs/exports.log` (one JSON object per line; `time` is UTC ISO 8601). `on_drive`: the export's first file is still in the drive's `exports/` folder (false once deleted, or for a file saved elsewhere) |
| `delete_exports` | `{ files: string[] }` | `{ deleted: number }` | Deletes exported files from the drive's `exports/` folder only: bare file names ending `.csv` or `.txt`, no folders, `..` or leading dots (`INVALID`; every name is checked before any is deleted). Files already gone are skipped. The export log keeps its entry |
| `idle_left` | none | `number \| null` | Seconds until the idle auto-lock; `null` when locked. Asking does not count as use. The UI warns in the last 90 seconds |
| `keep_alive` | none | `null` | Counts as use: restarts the 15-minute idle timer ("Stay unlocked") |
| `cancel_export` | none | `boolean` | Stops the running export at the next batch (and interrupts the query in progress); `export` then fails with `CANCELLED` and every file it wrote is removed. `false` when no export is running. Not blocked by the session lock |
| `change_passphrase` | `{ current, new }` | `null` | Re-wraps the drive's key: `data/keyinfo.json` gets a new salt and `wrapped_key_b64`, and its line in `MANIFEST.sha256` is rewritten; the data is not re-encrypted, and backups still open with the old passphrase. `WRONG_PASSPHRASE` "The current passphrase is not right"; `INVALID` for under 12 characters or the same passphrase. The session stays unlocked. Same files as Python `Store.change_passphrase` and `audience_engine.cli change-passphrase` |
| `reveal_export` | `{ path }` | `null` | Shows an exported CSV in Finder / Explorer / the file manager. Only an existing `.csv` file, only while unlocked. Implemented in Rust with the opener plugin; the UI holds no opener permission |

## Events (core -> UI)

| Event | Payload |
| --- | --- |
| `locked` | `{ reason: "idle" \| "drive_removed" \| "user" }` |
| `export_progress` | `{ done: number, total: number }` |

## Command-line arguments

- `--drive <path>` or `--drive=<path>`: the `AUDIENCE` folder to offer first. Needed on
  Linux when the launcher runs a copy of the AppImage from `$XDG_RUNTIME_DIR`.

## Implementation

`app/src-tauri/src/api.rs` holds each command as a plain function (tested in
`app/src-tauri/tests/api.rs`); `src/lib.rs` wraps them with `#[tauri::command(async)]` so
long work never blocks the window. Error codes: `WRONG_PASSPHRASE`, `DRIVE_NOT_FOUND`,
`UNKNOWN_TRAIT`, `BAD_EXPRESSION`, `INVALID`, `DISK_FULL`, `LOCKED`, `CANCELLED`, `INTERNAL`.

## Tauri configuration requirements

- No `http` plugin, no `shell` plugin, no updater. Capabilities allow only the commands
  above plus the dialog plugin's file-save and file-open dialogs. The opener plugin is
  registered for `reveal_export` only and has no permission in the capabilities, so the UI
  cannot open URLs or programs with it.
- Content Security Policy: `default-src 'self'; connect-src ipc: http://ipc.localhost`;
  no remote fonts, scripts or images. Bundle every asset.
- CI check: fail the build if `tauri.conf.json` or capabilities grant any network
  permission, or if the frontend bundle contains `http://` or `https://` URLs other than
  the IPC origin.
