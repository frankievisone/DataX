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

Design: **Night desk** (December 2026, replacing the earlier Light design). Plum-black ground
`#1a0f1f`, cards `#241729`, white text, rose accent `#ff8fa3` (chart bars `#f0698a`, checked
with the dataviz palette validator on the dark card colour), dusk `#8f7aa8` for support. Type:
Inter Tight (light weight, very large, for the live count and headings) and Inter for
everything else, both bundled. The mark is two overlapping trait circles with the overlap lit
rose and a white dot: the audience is where the traits meet (`packaging/icon/mark.svg`, the
same drawing as the app icon and `src/Mark.tsx`). The unlock screen's picture is three
trait circles over a field of dots, the ones inside all three lit.

**Sidebar:** brand mark, Build an audience · Opt-outs · Export history, saved audiences
(click to reopen, × then "Delete?" to remove), New audience, a Dataset card (people,
businesses, build date; click for Data info), keyboard hints and Lock.

**Header:** "Build an audience", a "Synthetic data" pill on test drives, and the tabs
People | Businesses | People at businesses on the right.

**Live count card:** "Matching people" (or businesses), the count in 64 px, then "x% of
all people · n ms". Under it the audience as a plain sentence ("Homeowner or Renter, and
in Ohio, excluding Renter"; the exact expression is the tooltip). On the right: **With
email** and **With phone** tiles (`count.reach`, how many of the count have at least one;
hidden on drives built before session six), **Save** and **Export audience**. Under 200, the
small-audience suggestions from SPEC.md.

**Rules card:**
- One search box, "Describe who you're looking for" (⌘/Ctrl K). Each pick adds a **new
  rule** (AND); a place goes into the location rule. The dropdown shows label, kind
  ("place" or the trait's domain), size and any availability note.
- Rows, each a label then chips: **Must be** (first rule, indigo), **And any of** (green),
  **Located in** (amber), **But not** (red row). Chips in one row are alternatives, shown
  with "or" between them; **+ Or** opens a small search that adds to that row; **+ Place**
  opens the location picker. Hovering a row shows Exclude/Include and Remove.
- Under the rows: **+ Add a rule**, **+ Leave some out** (a "But not" row) and **+ Add a
  location**.

```
Must be      Homeowner
And any of   Researching solar panels  or  Researching electric vehicles
Located in   Ohio  or  Pennsylvania
But not      Renter
```

compiles to

```
household.is_home_owner=true AND ("intent.Home>Solar Energy" OR "intent.Auto>Electric Vehicles")
  AND (geo.state=OH OR geo.state=PA) AND NOT household.is_home_owner=false
```

**Advanced** (checkbox at the bottom of the card) swaps the rows for the raw expression;
invalid input shows the parser's message inline and keeps the last valid count (dimmed).
Turning it off rebuilds the rows when the expression is a plain AND of any-of groups;
otherwise it says so and stays in Advanced. People at businesses has a second raw field.

**Location picker:** tabs for State, County, ZIP, DMA and CBSA, a state selector, a filter
box, and "within ›" to drill from a state into its places (`list_places`). Lists stop at
300 entries; type to narrow.

**People at businesses:** two rule cards: "The business they work at" and "The person".

### All categories

"All categories" beside the big search opens the catalog browser: categories down the left
(A-Z, with how many traits each has), the open category's traits on the right with a group
row (for example Job level / Job function), a filter box, "Most people first" or "A to Z", and
"Show 100 more". "+ Add" adds the trait as its own rule, like picking it from the search;
traits already in the audience show "Added".

## 3. Results

- Virtualized table (TanStack Virtual), 100 rows per page fetch, loaded as you scroll.
  Scrolling stops at the first 100,000 rows with a note that export includes all of them;
  pages far from view are dropped from memory.
- Column picker and click-to-sort: ascending, descending, then off (sorting calls
  `preview` with `sort`).
- Emails and phones masked; a "Reveal contacts" toggle with a one-line warning. Reveal
  turns itself off when leaving the screen.
- A "Preview" card: "Showing 1–39 of 52,341", the sort if any, Columns and Reveal contacts.
  Export lives on the count card.
- **Preview | Insight** tabs on the results card. Insight (loaded when the tab is opened):
  - A bar chart per breakdown (state, age, gender; for businesses state, industry, company
    size): the audience's share as a bar in the accent colour, everyone's share as a light tick.
    Age and company size keep their natural order; state and industry show the top 8, then
    "Other (n)", then Unknown. Hovering or focusing a row shows its count, both shares and
    the index (100 = same as everyone). "Table view" shows every chart as a table.
  - "Stands out": traits this audience has more often than everyone, highest index first, each
    with "+ Add" (adds the trait as its own rule row; in Advanced mode, `AND` to the
    expression). "Most common": the traits most of them hold, with "in the definition" on the
    traits the audience was built from. A note says when traits are counted on a sample.
  - Too small to profile (under 100 sampled): a plain message instead of the trait lists.
  - "Export insight (CSV)" writes counts only (no contacts) to `exports/`, with Show in folder.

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
