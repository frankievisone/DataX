# UI screens

Five screens, in the order people use them. Desktop window, minimum 1100 x 700. Plain,
dense, fast: this is a work tool used by one person, not a consumer app.

## 1. Unlock

- Drive picker (from `find_drives`), preselected when there's one. If none: "Plug in the
  AUDIENCE drive" with a Retry button.
- Passphrase field, Enter to submit, spinner during the ~0.5 s key derivation.
- Errors: "Wrong passphrase" (field stays, cleared); "This drive's database is missing or
  damaged: run verify_drive" for `DRIVE_NOT_FOUND`.
- Footer: build date and snapshot from `info` after unlocking; a "Synthetic data" badge
  when `synthetic` is true, so test drives are never mistaken for real ones.

## 2. Audience builder (main screen)

Layout: left column builds the audience; right column shows the live count and preview.

**Top switch:** People | Businesses | People at businesses.

**Search box:** "Describe who you're looking for". As you type (debounced), a dropdown of
`TraitHit`s: label, size (e.g. "2.1M"), domain tag, and the availability note in small
type when present. Click or Enter adds the trait to the current group.

**Groups:** the audience is a list of groups combined with AND. Inside a group, traits
combine with OR. Each trait chip can be flipped to "exclude" (AND NOT). This covers what
people actually build without exposing raw boolean syntax:

```
Group 1 (any of):   Homeowner
Group 2 (any of):   Researching solar panels  |  Researching electric vehicles
Location:           Ohio  |  Pennsylvania
Exclude:            Renter
```

compiles to

```
household.is_home_owner=true AND ("intent.Home>Solar Energy" OR "intent.Auto>Electric Vehicles")
  AND (geo.state=OH OR geo.state=PA) AND NOT household.is_home_owner=false
```

The plain-words line (`count.description`) is always shown under the builder. An
"Advanced" toggle reveals the raw expression for editing; invalid input shows the parser's
message inline and keeps the last valid count.

**Location picker:** state list with search; selecting a state offers its counties, ZIPs,
DMAs and CBSAs (`list_places`). Places are just traits in a Location group.

**People at businesses:** two builders stacked: "The business" (business traits) and
"The person" (person traits such as job level and function).

**Live count:** large number, updates within ~1 s of any change, with the time taken in
small type. If the count is under 200, show the suggestions from SPEC.md (widen the
location, use OR within a group, add a decision-maker trait).

## 3. Results

- Virtualized table (TanStack Table), 100 rows per page fetch, infinite scroll.
- Column picker and click-to-sort (sorting calls `preview` with `sort`).
- Emails and phones masked; a "Reveal contacts" toggle with a one-line warning. Reveal
  turns itself off when leaving the screen.
- Row count and "showing 1-100 of 52,341".

## 4. Export

- Dialog from the Results screen: file label, column checklist, emails/phones per person
  (1-5, default 3), destination (default `exports/` on the drive).
- Shows the row count before confirming, then a progress bar (`export_progress`).
- After: path, row count, time, and the reminder "This CSV is not encrypted. Delete it when
  you're done." with a Show in Finder/Explorer button.
- Calling/texting note when phones are included: Do Not Call status isn't in the data;
  check the registers and consent rules before calling or texting.

## 5. Opt-outs

- Add by email, phone, or name + ZIP; import a CSV (`kind,value`).
- Table of entries (masked values, date, matched yes/no).
- Note: "Opted-out people are removed from every count, preview and export immediately."

## Also

- **Saved audiences:** sidebar list; save the current builder state by name; re-run.
- **Data info:** build date, record counts, schema version, low-memory mode indicator.
- **Export log:** date, audience description, rows, file name.
- **Auto-lock** after 15 minutes idle returns to Unlock and clears all results from memory.
