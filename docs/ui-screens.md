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
message inline and keeps the last valid count (shown dimmed as "last valid"). Turning
Advanced off rebuilds the groups from the expression when it is a plain AND of any-of groups;
otherwise it says so and stays in Advanced. People at businesses has a second raw field for
the business part.

**Location picker:** "+ Add a location" makes a Location group and opens the picker: tabs
for State, County, ZIP, DMA and CBSA, a state selector, a filter box, and "within ›" to
drill from a state into its places (`list_places`). Lists stop at 300 entries; type to
narrow. Places are just traits in a Location group, and the group's search box also finds
places by name ("Type a place: state, county, ZIP…").

**People at businesses:** two builders stacked: "The business" (business traits) and
"The person" (person traits such as job level and function).

**Live count:** large number, updates within ~1 s of any change, with the time taken in
small type. If the count is under 200, show the suggestions from SPEC.md (widen the
location, use OR within a group, add a decision-maker trait).

## 3. Results

- Virtualized table (TanStack Virtual), 100 rows per page fetch, loaded as you scroll.
  Scrolling stops at the first 100,000 rows with a note that export includes all of them;
  pages far from view are dropped from memory.
- Column picker and click-to-sort: ascending, descending, then off (sorting calls
  `preview` with `sort`).
- Emails and phones masked; a "Reveal contacts" toggle with a one-line warning. Reveal
  turns itself off when leaving the screen.
- Row count and "showing 1-100 of 52,341".

## 4. Export

- Dialog from the builder or Results (⌘/Ctrl E): column checklist with All / None (the
  default set is sent as "no columns chosen"), emails/phones per person (1-5, default 3,
  shown only when contacts are chosen), destination: `exports/` on the drive by default, or
  Choose… for a save dialog. The file name comes from the saved audience's name if any.
- Note under the columns: don't use exports to choose or exclude people for housing,
  credit, job or insurance offers by protected traits.
- Shows the row count before confirming, then a progress bar (`export_progress`).
- After: path, row count, time, and the reminder "This CSV is not encrypted. Delete it when
  you're done." with a Show in Finder/Explorer button.
- Calling/texting note when phones are included: Do Not Call status isn't in the data;
  check the registers and consent rules before calling or texting.

## 5. Opt-outs

- Add by email or phone (person or business), or by name + ZIP (people only). A name opt-out is kept even
  when nothing matches, and the name is never shown back: the list says "(name)".
- Import a CSV…: a header row with `kind,value` (kind `email` or `phone`). Every row is
  checked first; on any bad row nothing is applied and the bad lines are listed. Then
  "Imported N rows, M matched".
- Table of entries, newest first (masked values, date, matched yes/no).
- Note: "Opted-out people are removed from every count, preview and export immediately."

## Also

- **Saved audiences:** sidebar list; Save (⌘/Ctrl S) opens a small dialog for the name;
  opening one rebuilds its groups (or opens Advanced when the expression has no group
  form). Delete takes two clicks ("Delete?"), since not every web view has `confirm`.
  "New audience" clears the builder.
- **Data info:** build date, record counts, schema version, low-memory mode indicator,
  and the known limits of the data (no political-party field, no Do Not Call status, nobody
  under 18, some sensitive traits withheld by state).
- **Export log:** newest first: date, audience description, columns, rows, file name.
- **Keyboard:** ⌘ on Mac, Ctrl elsewhere. K: focus the trait search; E: export; S: save;
  L: lock now.
- **Auto-lock** after 15 minutes idle returns to Unlock and clears all results from memory.
