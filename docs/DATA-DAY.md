# Data day, one page

One guided command per step, the same on Windows, Mac and Linux. Each step says what to do
next and stops if something is wrong. The reasons and the by-hand commands are in
`docs/real-data-runbook.md`.

**Do this yourself in an ordinary terminal, with Claude Code closed.** Never give the data to
Claude or any other AI tool. You may share the column names (`~/build/headers.txt`) and the
delivery report (`~/build/delivery-check.json`): they hold names and counts only.

## The drive the data arrives on

- **Do not format it, and do not put DataX on it.** It holds readable data.
- Plug it in only for the `receive` step, then unplug it and lock it away until the finished
  drive and both backups are checked.
- The finished database goes on a **different, empty** drive. If you only have one drive and
  the data arrived on it, buy or borrow another before the `copy` step.

## Before the data arrives

1. **Decisions in `compliance.yaml`** (the build refuses to start without them):
   the data team confirms the rules (`confirmed_by_data_team: true`), and
   `residents_left_out` lists the states whose residents are left out, or `[]` for none.
   You also have the licence OK in writing.
2. **The computer** (64 GB+ RAM recommended, 200 GB+ free at the very least and 2 TB
   recommended, disk encryption on), with internet, in the project folder:
   ```bash
   pip install -r requirements.txt
   python -c "import duckdb; duckdb.connect().execute('INSTALL httpfs')"
   python packaging/fetch_model.py --out ~/build/models/all-MiniLM-L6-v2
   python scripts/ready.py --model ~/build/models/all-MiniLM-L6-v2 --work ~/build
   ```
   `ready.py` rehearses the day on synthetic data. It must say the computer is **READY**, and
   it lists any decision still open.
3. **The app builds:** download `datax-windows`, `datax-mac` and `datax-linux` from the latest
   `package` run (GitHub, Actions tab) into `~/build/apps`. Leave them zipped.
4. **The drives:** the empty main drive (named `DATAX`) and two backups, formatted exFAT.
5. **The passphrase:** 5+ random words, written down twice, stored in two places.

On Windows, `~` is your user folder: write `$HOME\build` in PowerShell.

## On the day

| Step | Command | What it does |
| --- | --- | --- |
| 1 | `python scripts/data_day.py receive --from <drive>` | copies the data off its drive, compares every file, and works out its format. `<drive>` is e.g. `E:\` or `/Volumes/NAME` |
| 2 | `python scripts/data_day.py check` | checks the delivery; must end with `0 blocking problem(s)`. If step 1 drafted a mapping or layout, check every line of it first, then add `--reviewed` |
| 3 | `python scripts/data_day.py build` | asks for the passphrase, builds and verifies the encrypted database, prints a few counts to look at. This is the long step |
| 4 | `python scripts/data_day.py apps` | adds the three apps and the guides |
| 5 | `python scripts/data_day.py copy --to <empty drive>` | copies it and reads every file back; must end with `DONE` |
| 6 | open the app from the drive | Mac: right-click > Open the first time. Windows: More info > Run anyway. Unlock, search, count |
| 7 | step 5 again for each backup drive | |
| 8 | clean up | delete `~/build` (raw, wide, spill, AUDIENCE) and empty the trash |

Lost your place? `python scripts/data_day.py status`. Any step can be run again safely.

**If the files are Excel (.xlsx), zipped or .txt**, step 1 says so and copies nothing. Ask for
CSV or Parquet: Excel cuts files off at 1,048,576 rows and drops leading zeros from ZIPs.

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

**If the check fails:** fix the delivery (or ask the data engineers), not the code. The report
says what is wrong and gives a query to see the rows yourself. You may paste the report into
Claude for help; never paste the rows.

## Later: new data

Full delivery: `python build/refresh.py --old /Volumes/DATAX/AUDIENCE --raw ~/build/raw --out ~/build/AUDIENCE ...`.
Partial delivery (only changes): `python build/update.py --old /Volumes/DATAX/AUDIENCE --delta ~/build/delta --out ~/build/AUDIENCE ...`.
Both keep opt-outs, saved audiences and the export history, and print a change report (counts only).
Don't use the app until the new build is on the SanDisk drive. Full steps: docs/real-data-runbook.md, "Updating the data".

