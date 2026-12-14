# Real-data build day runbook

Do this yourself, on the build machine, without Claude Code or any other AI tool open on
the data. Allow a full day the first time.

## Before the day

Run `python scripts/ready.py --model ~/build/models/all-MiniLM-L6-v2 --work ~/build` once the
model is fetched: it checks the machine and rehearses this whole day on synthetic data, and
must end with **READY for data day.** One-page version of this runbook: `docs/DATA-DAY.md`.

- [ ] Written confirmation that the data licences allow a full offline copy
- [ ] `compliance.yaml` reviewed by the data engineers and set to `confirmed_by_data_team: true`
- [ ] Delivery matches `docs/raw-format.md`, with `manifest.json` (and no `"synthetic"` key)
- [ ] Every `sensitive_category` in the person trait catalog appears in `compliance.yaml`
      (in a rule, or in `sensitive_categories_without_state_rules`)
- [ ] Build machine: 64 GB+ RAM, 2 TB+ free internal SSD, full-disk encryption on
- [ ] Samsung T7 checked in Samsung Magician, formatted exFAT, labelled
- [ ] Two backup drives formatted exFAT, labelled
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
   For scale: a synthetic 10 M-person build took 89 s and 8.8 GB on a 4-core laptop-class
   machine; expect roughly 30-60 min at 175 M (more if there are many more traits per
   person). The delivery check took 18 s at 10 M people.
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
6. **Put the apps on it, then copy to the T7.** Download the three artifacts of the latest
   `package` run (GitHub, Actions tab) and unpack each into its own folder, e.g.
   `mkdir -p ~/build/apps/mac && tar -xzf audience-search-mac.tar.gz -C ~/build/apps/mac`
   (same for `linux` and `windows`; use `tar`, not a zip tool, so the apps stay runnable).
   ```bash
   A=~/build/apps
   python packaging/assemble_drive.py --drive ~/build/AUDIENCE \
       --mac-app $A/mac/AudienceSearch.app --mac-cli $A/mac/audience-core \
       --windows-exe $A/windows/AudienceSearch.exe --windows-cli $A/windows/audience-core.exe \
       --windows-webview2 $A/windows/webview2 \
       --linux-appimage $A/linux/AudienceSearch.AppImage --linux-cli $A/linux/audience-core
   ```
   (Leave out `--windows-webview2` if that run's summary says the runtime was not included.)
   It adds `START HERE.txt`, `start-linux.sh` and the apps to `MANIFEST.sha256`. Then copy
   the whole `AUDIENCE` folder to the T7 (docs/cross-platform.md has the drive layout).
7. **Verify the copy:** `python build/verify_drive.py /Volumes/T7/AUDIENCE` must print
   "All files match."
8. **Benchmark on the T7:** `python bench/benchmark.py /Volumes/T7/AUDIENCE`, on the computer
   that will use it.
9. **Clone to both backups** and run `verify_drive.py` on each.
10. **Delete the raw data and the internal copy** from the build machine: empty the trash and,
    if the machine's disk isn't encrypted, use a secure-erase tool. Keep only the drives.

## After

- Store the backups in two places, one off-site.
- Record in a safe place: build date, snapshot ID, people and business counts, where the
  passphrase copies are kept.
- Exports are plain CSV: keep them on encrypted storage and delete them after use.
