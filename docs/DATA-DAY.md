# Data day, one page

The full steps, with the reasons, are in `docs/real-data-runbook.md`. This is the short
version to keep open on the day. **No Claude or other AI tool on the data**: the only thing
from the real data you may share is the `check_delivery.py` report (counts only).

## Before the data arrives

1. The data team has confirmed `compliance.yaml` (`confirmed_by_data_team: true`) and every
   `sensitive_category` they use is named in it. You have the licence OK in writing.
2. On the build machine (64 GB+ RAM, 2 TB+ free, disk encryption on), with internet:
   ```bash
   pip install -r requirements.txt
   python -c "import duckdb; duckdb.connect().execute('INSTALL httpfs')"
   python packaging/fetch_model.py --out ~/build/models/all-MiniLM-L6-v2
   python scripts/ready.py --model ~/build/models/all-MiniLM-L6-v2 --work ~/build
   ```
   `ready.py` must end with **READY for data day.** (It rehearses the whole day on
   synthetic data in a few minutes and deletes what it made.)
3. The three app builds (`datax-<os>.tar.gz`) are downloaded from the latest
   `package` run (GitHub, Actions tab).
4. If the files use their own names (not `people.parquet`, `source_person_id`...): draft a
   mapping from the header list (names only, safe to share) and check every line:
   `python build/suggest_mapping.py --headers headers.txt > ~/build/mapping.yaml`.
   Then add `--mapping ~/build/mapping.yaml` to steps 1 and 2 below.
5. If the delivery is **wide** (a column per trait, side tables for names, emails, phones and
   addresses): draft the layout from the vendor's header sheet and check every line, above all
   the `TO REVIEW` list of sensitive columns (docs/raw-format.md, "Wide deliveries"):
   `python build/suggest_layout.py --headers headers.csv > ~/build/layout.yaml`.
   On the day, run step 0 first and use `~/build/raw` from it.
6. The SanDisk drive and two backup drives are formatted exFAT. The passphrase (5+ random words) is
   written down twice, stored in two places.

## On the day

| Step | Command | Must say |
| --- | --- | --- |
| 0. Wide delivery only: reshape | `python build/reshape_wide.py --raw ~/build/wide --layout ~/build/layout.yaml --out ~/build/raw --memory-limit 48GB --report ~/build/reshape-report.json` | the row counts, then `next: ...check_delivery` |
| 1. Check the delivery | `python build/check_delivery.py --raw ~/build/raw` | `0 blocking problem(s)` |
| 2. Build | `python build/pipeline.py --raw ~/build/raw --out ~/build/AUDIENCE --work ~/build/spill --memory-limit 48GB --model ~/build/models/all-MiniLM-L6-v2` | `verify: checks=8, problems=0` |
| 3. Smoke test | `cd engine && AUD_DRIVE=~/build/AUDIENCE python -m audience_engine.cli count --expr 'geo.state=OH'` | a sensible count |
| 4. Apps onto the drive | unpack the three `.tar.gz` builds with `tar -xzf`, then `python packaging/assemble_drive.py --drive ~/build/AUDIENCE ...` (runbook step 6 has the full command) | no errors |
| 5. Copy to the SanDisk drive, verify | `python build/verify_drive.py /Volumes/DATAX/AUDIENCE` | `All files match.` |
| 6. Open the app from the SanDisk drive | double-click (Mac: right-click > Open the first time; Windows: More info > Run anyway) | unlocks, counts |
| 7. Backups | copy to both, `verify_drive.py` on each | `All files match.` |
| 8. Clean up | delete `~/build/raw`, `~/build/spill`, `~/build/AUDIENCE`, empty the trash | |

Set `--memory-limit` to about 75% of the machine's RAM.

**Rehearsal at 10 M people in the vendor's wide format** (synthetic, your header sheet's
columns at its Ohio fill rates, about 82 traits per person; 4 vCPUs, 15 GB RAM,
`--memory-limit 10GB`): wide files 1.9 GB; reshape 3 min 12 s; delivery check 19 s;
build 11 min (818 M trait memberships, 100 K traits incl. places, verify `problems=0`);
database 1.2 GB; temp space peaked near 16 GB. In the app: unlock 0.8 s, first count 2 s,
later counts under 1 ms, trait search 24 ms, export of 7.2 M rows 19 s.

Straight-line to 175 M on the same small machine: reshape about 1 hour, build about 3-4
hours, database about 21 GB. Bigger machines are faster. Temp space stays near one
bucket's worth because the build works one bucket at a time, but leave **at least 200 GB
free** on the build machine for the wide files, the reshaped files, the database and temp.

**If step 1 fails:** fix the delivery (or ask the data engineers), not the code. The report
says what is wrong and gives a query to see the rows yourself. You may paste the report into
Claude for help; never paste the rows.

## Later: new data

Full delivery: `python build/refresh.py --old /Volumes/DATAX/AUDIENCE --raw ~/build/raw --out ~/build/AUDIENCE ...`.
Partial delivery (only changes): `python build/update.py --old /Volumes/DATAX/AUDIENCE --delta ~/build/delta --out ~/build/AUDIENCE ...`.
Both keep opt-outs, saved audiences and the export history, and print a change report (counts only).
Don't use the app until the new build is on the SanDisk drive. Full steps: docs/real-data-runbook.md, "Updating the data".

