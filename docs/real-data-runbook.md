# Real-data build day runbook

Do this yourself, on the build machine, without Claude Code or any other AI tool open on
the data. Allow a full day the first time.

**The short way:** `scripts/data_day.py` runs every step below in order, with extra checks, on
Windows, Mac and Linux (`docs/DATA-DAY.md`). This file has the reasons and the by-hand commands.

**The drive the data arrives on is never formatted and never becomes the DataX drive** until
the finished drive and both backups are checked: it holds readable data, maybe the only copy.

## Before the day

Run `python scripts/ready.py --model ~/build/models/all-MiniLM-L6-v2 --work ~/build` once the
model is fetched: it checks the machine and rehearses this whole day on synthetic data, and
must say the computer is **READY for data day** (it lists any decision still open). One-page version of this runbook: `docs/DATA-DAY.md`.

- [ ] Written confirmation that the data licences allow a full offline copy
- [ ] `compliance.yaml` reviewed by the data engineers and set to `confirmed_by_data_team: true`
- [ ] `residents_left_out` in `compliance.yaml` decided: a list of states, or `[]` for none
- [ ] Delivery matches `docs/raw-format.md`, with `manifest.json` (and no `"synthetic"` key)
- [ ] Wide delivery (a column per trait)? `layout.yaml` drafted with `build/suggest_layout.py`
      and checked line by line, `TO REVIEW` resolved, and the vendor's state lists for
      sensitive columns match `sensitive_rules` (docs/raw-format.md, "Wide deliveries").
      Reshape first: `python build/reshape_wide.py --raw ~/build/wide --layout ~/build/layout.yaml --out ~/build/raw`
- [ ] Every `sensitive_category` in the person trait catalog appears in `compliance.yaml`
      (in a rule, or in `sensitive_categories_without_state_rules`)
- [ ] Build machine: 64 GB+ RAM, 2 TB+ free internal SSD, full-disk encryption on
- [ ] SanDisk Extreme (SDSSDE31-1T00-G25): firmware updated with SanDisk's own tool, holding no data, SanDisk's password lock left off, formatted exFAT, labelled `DATAX` (the commands below use `/Volumes/DATAX`; on Windows use its drive letter)
- [ ] Two backup drives formatted exFAT, labelled (not `DATAX`, so they are never mistaken for the main drive)
- [ ] A passphrase chosen: at least 5 random words. Write it down twice and store the copies
      in two separate secure places. **There is no recovery without it.**
- [ ] The finished app builds and passes all tests on synthetic data (phases 3-5 done)

## On the day

1. **Install once (needs internet), then disconnect if you prefer:**
   ```bash
   pip install -r requirements.txt
   python -c "import duckdb; duckdb.connect().execute('INSTALL httpfs')"
   python packaging/fetch_model.py --out ~/build/models/all-MiniLM-L6-v2   # search model
   ```
   `fetch_model.py` must end with "Model folder ready" (it stops on any checksum mismatch).
2. **Stage the delivery** on the build machine's internal drive, e.g. `~/build/raw/`.
   **Check it first** (minutes, not hours):
   ```bash
   python build/check_delivery.py --raw ~/build/raw --report ~/build/delivery-check.json
   ```
   It checks files, columns, types, row counts, IDs, state and ZIP formats, birth years,
   contact kinds, links between files, trait codes, and that every `sensitive_category` is
   named in `compliance.yaml`. **FAIL** lines must be fixed before the build (the build
   refuses to start on them anyway); **WARN** lines are worth a look. The report holds only
   counts and column names, never a value from the data, so you may share it (for example
   with Claude) to get help. Each problem comes with a query you can run yourself to see the
   rows: do that on the build machine, not in an AI tool.
3. **Run the build** to an internal folder first (faster than writing to USB):
   ```bash
   python build/pipeline.py --raw ~/build/raw --out ~/build/AUDIENCE \
       --work ~/build/spill --memory-limit 48GB --model ~/build/models/all-MiniLM-L6-v2
   ```
   Type the passphrase twice when asked. Do **not** pass any `--insecure-*`, `--test-*` or
   `--allow-unconfirmed-rules` flags; the pipeline refuses them for real data anyway.
   For scale: a synthetic 10 M-person delivery in the vendor's wide format (about 82
   traits per person, 818 M memberships) took 3 min to reshape, 19 s to check and 11 min to
   build on a 4-core, 15 GB machine; expect roughly 3-4 hours at 175 M on a machine like
   that, less on a bigger one. Leave at least 200 GB free (see docs/DATA-DAY.md).
4. **Read the build log** (`~/build/AUDIENCE/logs/build.log`): row counts per file, people
   removed for age and suppression, sensitive memberships withheld, verification `problems=0`.
   Spot-check: people count is roughly 175 million, businesses roughly 19 million.
5. **Smoke test** with the CLI on the internal copy:
   ```bash
   cd engine && AUD_DRIVE=~/build/AUDIENCE python -m audience_engine.cli info
   python -m audience_engine.cli count --expr 'geo.state=OH'
   python -m audience_engine.cli traits "people who like fishing"
   ```
   The `traits` search should suggest fishing-related traits even though the words differ
   (that is the search model working; the build log's `embeddings:` line names it).
   Compare a few counts with the Exact Match web app for the same snapshot (state totals,
   one common trait). Small differences from the compliance filters are expected.
6. **Put the apps on it, then copy to the SanDisk drive.** Download the three artifacts of the latest
   `package` run (GitHub, Actions tab) and unpack each into its own folder, e.g.
   `mkdir -p ~/build/apps/mac && tar -xzf datax-mac.tar.gz -C ~/build/apps/mac`
   (same for `linux` and `windows`; use `tar`, not a zip tool, so the apps stay runnable).
   ```bash
   A=~/build/apps
   python packaging/assemble_drive.py --drive ~/build/AUDIENCE \
       --mac-app $A/mac/DataX.app --mac-cli $A/mac/audience-core \
       --windows-exe $A/windows/DataX.exe --windows-cli $A/windows/audience-core.exe \
       --windows-webview2 $A/windows/webview2 \
       --linux-appimage $A/linux/DataX.AppImage --linux-cli $A/linux/audience-core
   ```
   (Leave out `--windows-webview2` if that run's summary says the runtime was not included.)
   It adds `START HERE.txt`, `USER GUIDE.txt`, `start-linux.sh`, the "Open DataX" files and the apps to `MANIFEST.sha256`. Then copy
   the whole `AUDIENCE` folder to the SanDisk drive (docs/cross-platform.md has the drive layout).
7. **Verify the copy:** `python build/verify_drive.py /Volumes/DATAX/AUDIENCE` must print
   "All files match."
8. **Benchmark on the SanDisk drive:** `python bench/benchmark.py /Volumes/DATAX/AUDIENCE`, on the computer
   that will use it.
9. **Clone to both backups** and run `verify_drive.py` on each.
10. **Delete the raw data and the internal copy** from the build machine: empty the trash and,
    if the machine's disk isn't encrypted, use a secure-erase tool. Keep only the drives.

## Updating the data (new deliveries, still offline)

New data never goes through Claude or any online tool: it is applied on the build machine
by command, like the first build, and the result is a new drive folder. The drive in use is
only read, never changed, so a failed update loses nothing.

**Two kinds of update:**

| The data team sends | Command | Use when |
| --- | --- | --- |
| a **full delivery** (everything, same format as the first) | `build/refresh.py` | the normal case; also now and then after partial updates |
| a **partial delivery** (only new, changed and deleted records; docs/raw-format.md, "Partial updates") | `build/update.py` | frequent small updates between full ones |

Both carry everything people did in the app over to the new drive: **opt-outs** (applied
again to the new data by email, phone or name, so they also remove new records with that
email, and requests that match nobody stay on file with their dates), **saved audiences**
(the report lists any whose traits are gone) and the **export history**. Both end with a
change report of counts and trait names only, never a record, so it is safe to share
(`--report report.json` also writes it as a file).

1. **Stop using the app** from now until step 6: opt-outs added in between would not be on
   the new drive. Plug in the SanDisk drive.
2. **Check the delivery** as in "On the day" step 2 (a partial delivery: check it with
   `python build/update.py ...`, which runs its own checks before building and stops with a
   plain message on any problem).
3. **Build the new drive** next to the old one, on the build machine's disk:
   ```bash
   # full delivery
   python build/refresh.py --old /Volumes/DATAX/AUDIENCE --raw ~/build/raw --out ~/build/AUDIENCE \
       --report ~/build/refresh-report.json --work ~/build/spill --memory-limit 48GB \
       --model ~/build/models/all-MiniLM-L6-v2
   # partial delivery (the search model is taken from the old drive)
   python build/update.py --old /Volumes/DATAX/AUDIENCE --delta ~/build/delta --out ~/build/AUDIENCE \
       --report ~/build/update-report.json --work ~/build/spill --memory-limit 48GB
   ```
   Type the drive's passphrase when asked; the new drive uses the same one. Every check and
   compliance rule of a full build runs again. `update.py` rebuilds the drive from the old
   drive's contents plus the changes, so it takes about as long as a full build.
4. **Read the report** it prints: people and businesses added and removed, traits that
   appeared, disappeared or changed most, opt-outs carried, saved audiences with missing
   traits. Large surprises (a state losing half its people) mean asking the data team before
   going on.
5. **Smoke test** the new drive (step 5 of "On the day").
6. **Swap the drives:** put the apps on it (`assemble_drive.py`, step 6), copy it to the SanDisk drive as
   `AUDIENCE.new`, `verify_drive.py` it, then rename the old folder `AUDIENCE.old` and the new
   one `AUDIENCE`. Open the app and check the opt-out list. Delete `AUDIENCE.old` once the
   backups are updated (step 9). If the SanDisk drive lacks room for both, update a backup first and
   use it as `--old`.
7. **Clean up** as in step 10: the delivery, `~/build/AUDIENCE`, the spill folder.

**What only a full delivery fixes:** people under 18 at an earlier build turn 18 and appear,
records that were suppressed come back if the suppression list drops them, and sensitive
traits withheld under the rules of an earlier build return if `compliance.yaml` loosens. A
partial update never brings these back, so ask for a full delivery every few months and
whenever the compliance rules change. `update.py` refuses a partial delivery that changes a
trait's sensitive category (that also needs a full delivery).

Partial updates need a drive built by this version or later (the drive keeps the
suppression list, as hashes, so later updates apply it to everyone). An older drive
needs one full refresh first; `update.py` says so.

## Audience insight sample size

The Insight tab profiles traits on a sample so it stays quick at 175 M people: the pipeline keeps
every Nth record, N chosen so about `--profile-sample` records (default 2,000,000) are profiled.
Breakdowns (state, age, gender, industry, size) always count everyone. Use `--profile-sample 0`
to profile everyone (slower Insight, bigger drive). Sensitive traits are left out of the
profile while `compliance.yaml` has `insight_leaves_out_sensitive_traits: true`.

## Changing the passphrase

In the app: **Settings** (⌘/Ctrl ,) > Passphrase. Or on the build machine:
`cd engine && AUD_DRIVE=/Volumes/DATAX/AUDIENCE python -m audience_engine.cli change-passphrase`
(asks for the current passphrase, then the new one twice). At least 12 characters; 5+ random
words is best.

- It takes about a second: the drive's key is stored again, locked with the new passphrase
  (`data/keyinfo.json` and its line in `MANIFEST.sha256` change). The data is not
  re-encrypted, and opt-outs, saved views and the export log stay as they are.
- **Backups still open with the old passphrase.** To bring one up to date, copy
  `data/keyinfo.json` and `MANIFEST.sha256` from the SanDisk drive onto it, then run `verify_drive.py` on it.
- If the old passphrase may have been seen by someone who also had a copy of the drive (or
  of its old `keyinfo.json`), changing it is not enough: the key itself is unchanged. Change
  the passphrase, then rebuild with `build/refresh.py` (it uses the new passphrase); the
  rebuilt drive gets an entirely new key. Retire the old copies.
- A refresh or update of a drive whose passphrase was changed uses the new passphrase.

## After

- Store the backups in two places, one off-site.
- Record in a safe place: build date, snapshot ID, people and business counts, where the
  passphrase copies are kept.
- Exports are plain CSV: keep them on encrypted storage and delete them after use.
