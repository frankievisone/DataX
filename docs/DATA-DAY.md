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
3. The three app builds (`audience-search-<os>.tar.gz`) are downloaded from the latest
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
6. The T7 and two backup drives are formatted exFAT. The passphrase (5+ random words) is
   written down twice, stored in two places.

## On the day

| Step | Command | Must say |
| --- | --- | --- |
| 0. Wide delivery only: reshape | `python build/reshape_wide.py --raw ~/build/wide --layout ~/build/layout.yaml --out ~/build/raw --memory-limit 48GB --report ~/build/reshape-report.json` | the row counts, then `next: ...check_delivery` |
| 1. Check the delivery | `python build/check_delivery.py --raw ~/build/raw` | `0 blocking problem(s)` |
| 2. Build | `python build/pipeline.py --raw ~/build/raw --out ~/build/AUDIENCE --work ~/build/spill --memory-limit 48GB --model ~/build/models/all-MiniLM-L6-v2` | `verify: checks=8, problems=0` |
| 3. Smoke test | `cd engine && AUD_DRIVE=~/build/AUDIENCE python -m audience_engine.cli count --expr 'geo.state=OH'` | a sensible count |
| 4. Apps onto the drive | unpack the three `.tar.gz` builds with `tar -xzf`, then `python packaging/assemble_drive.py --drive ~/build/AUDIENCE ...` (runbook step 6 has the full command) | no errors |
| 5. Copy to the T7, verify | `python build/verify_drive.py /Volumes/T7/AUDIENCE` | `All files match.` |
| 6. Open the app from the T7 | double-click (Mac: right-click > Open the first time; Windows: More info > Run anyway) | unlocks, counts |
| 7. Backups | copy to both, `verify_drive.py` on each | `All files match.` |
| 8. Clean up | delete `~/build/raw`, `~/build/spill`, `~/build/AUDIENCE`, empty the trash | |

Set `--memory-limit` to about 75% of the machine's RAM. The reshape (step 0) took 23 s for
200 K synthetic people with your header sheet's ~290 trait columns on 4 vCPUs; straight-line,
that is a few hours at 175 M on a small machine, so start it first. At 175 M people expect the build to
take roughly 30-60 minutes (a 10 M-person rehearsal took 89 s on a small machine).

**If step 1 fails:** fix the delivery (or ask the data engineers), not the code. The report
says what is wrong and gives a query to see the rows yourself. You may paste the report into
Claude for help; never paste the rows.

## Later: new data

Full delivery: `python build/refresh.py --old /Volumes/T7/AUDIENCE --raw ~/build/raw --out ~/build/AUDIENCE ...`.
Partial delivery (only changes): `python build/update.py --old /Volumes/T7/AUDIENCE --delta ~/build/delta --out ~/build/AUDIENCE ...`.
Both keep opt-outs, saved audiences and the export history, and print a change report (counts only).
Don't use the app until the new drive is on the T7. Full steps: docs/real-data-runbook.md, "Updating the data".

