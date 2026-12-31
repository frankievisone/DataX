# UI screens

Six screens, in the order people use them. Designed for the desktop window (minimum
720 x 540), and whole at every width from a 360 px phone to a 2560 px monitor:
above 1180 px the match summary sits beside the rules; 1060-1180 px it narrows and rule
labels sit above their chips (1366 px at 125% scaling is about 1093 CSS px); below 1060 px
it goes under the rules; below 900 px the rail becomes a drawer behind a menu button
(Escape closes it and returns focus); below 640 px rows stack, dialogs fill the screen
with their actions at the bottom, and tables scroll inside their panel. Over 1800 px the
page centres at a wider cap. No width scrolls the page sideways (checked at 360, 390,
768, 1024, 1280, 1920 and 2560 px with axe). Plain, dense, fast: this is a work tool used by one
person, not a consumer app.

**DataX design (December 2026, branch `datax-design`, supersedes the Ledger notes below
where they differ).** Brand labels read DataX; bundle id, package names, executable names,
storage paths and config keys are unchanged. Supplied outlined SVGs only
(`app/ui/src/assets/brand/`): detailed icon above 32 px, compact mark at 32 px and below.
Workspace `#F4F2ED`, rail `#EEEAE4`, surfaces `#FFFEFA`, ink `#17181B`, secondary
`#62635F`, borders `#E3DFD5`; ember `#E88835` only as accent, dark ember `#9A4615` for
text and focus on light surfaces. Unlock is a split poster + form. The view builder puts
the match rules first with the graphite match summary beside them (stacked below under
1060 px); "Advanced expression" is a collapsed disclosure. The preview shows contact
*availability* (Email / Phone flags) until "Reveal contacts" is ticked. Export has an
output summary (rows shown exactly only when one row per record) and a pinned footer.

**Loading.** One family, built from the logo's 3 x 3 tiles (`app/ui/src/Loading.tsx`):
`TileLoader` runs a lit "comet" clockwise round the eight ring tiles while the ember
centre breathes; with known progress it lights one ring tile per eighth and the centre
when done. `Working` adds an m:ss timer; export adds rows done, time left (only after
1.5 s) and a progress line. Data that is on its way shows as shimmering skeleton lines
(rows, bars, list items) with the real layout, so nothing jumps when it lands; new rows
settle in with a short stagger. The unlock poster's tile field sweeps while opening.
Everything stops under reduced motion. `?slow` on the browser preview slows the mock
9x to review these states.

## 1. Unlock

- Drive picker (from `find_drives`), preselected when there's one. If none: "Plug in the
  AUDIENCE drive" with a Retry button.
- Passphrase field, Enter to submit, spinner during the ~0.5 s key derivation.
- Errors: "Wrong passphrase" (field stays, cleared); "This drive's database is missing or
  damaged: run verify_drive" for `DRIVE_NOT_FOUND`.
- Footer: build date and snapshot from `info` after unlocking; a "Synthetic data" badge
  when `synthetic` is true, so test drives are never mistaken for real ones.

## 2. Audience builder (main screen)

Design: **Ledger** (December 2026, chosen with the owner's Website Studio skill: Swiss /
modernist, "the product interface is the design asset"; replaces Graphite, which replaced
Light). Paper `#fbfaf7`, black ink `#141414`, hairline rules instead of cards and shadows,
3 px corners. Black is for actions (Export, Unlock); one signal orange `#e8620c` marks the
match itself (the share bar under the live count, the active nav and list rows, chart bars,
focus rings) and its darker step `#b3400a` is the only orange used for text. Errors and
"leave out" rows use their own red `#a3200f`. Type: Inter Tight for the live count and
headings, Inter for text, IBM Plex Mono (uppercase, tracked) for column heads, rule labels
("01 MUST BE") and figures' captions; all bundled. The mark is a 3 x 3 grid of cells on
black with the centre cell lit orange: everyone on the drive, and the exact match
(`packaging/icon/mark.svg`, the same drawing as the app icon and `src/Mark.tsx`). The unlock
screen is a black poster (name, one line, a ledger of cells with a few lit) beside the form;
below 860 px wide the poster shrinks to a header. **Premium layer** (owner's request): controls and cards
have rounder corners (12 px controls, 20 px cards, pill chips), soft layered shadows from
above, white cards on the paper, a segmented People/Businesses switch, and tactile buttons
(lift on hover, press on click; still under reduced motion). The black Export/Unlock button
has a solid colour under its gradient.

**Sidebar:** brand mark, View builder · Compare views · Opt-outs · Export history · Settings, saved audiences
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
  ("place" or the trait's domain), size and any availability note. A **Search** button
  beside it (and Enter when nothing is listed yet) searches at once, without waiting for
  the pause in typing.
- **Search in: All · Traits · Places** under the box chooses what the suggestions list:
  everything, traits only (no places), or places only (states, counties, ZIPs, DMAs, CBSAs).
  It only filters the suggestions; a picked trait or place is added exactly as before.
  **All filters** sits on the same row.
- **Filter by** (`screens/Quick.tsx`): one button per common filter the drive has (from
  `trait_categories`, at most eight, plus Location). It opens an editor: From/To when the
  group's values are numbers (`lib/bands.ts` reads them from the labels), else a tick list,
  with a live count, "Add rule" and "Leave these out". The rule it makes is an ordinary
  any-of rule; the button edits that rule from then on.
- **Range chips:** neighbouring number groups in a rule show as one chip ("Age: 35 to 54"),
  which opens the editor and is removed as one. Display only: the rule keeps every trait.
- **Numbers in a sentence** become From/To rows in "Check these rules". A range takes every
  group sharing more than its edge with it, and the panel names the groups when they don't
  fit exactly. Words with no safe reading ("not women over 65") start unticked.
- Rows, each a label then chips: **Must be** (first rule, indigo), **And any of** (green),
  **Located in** (amber), **But not** (red row). Chips in one row are alternatives, shown
  with "or" between them; **+ Or** opens a small search that adds to that row; **+ Place**
  opens the location picker. Hovering a row shows Exclude/Include and Remove.
- Under the rows: **+ Add rule**, **+ Exclude** (a "But not" row), **+ Add location** and,
  once any rule exists, **Clear all** (back to everyone).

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

"All filters" under the big search opens every category on one page: each group of traits is a
button that opens the same editor as **Filter by**, with "Find a filter" and "Collapse all /
Expand all". Categories are also down the left (A-Z, with how many traits each has); choosing one
opens the catalog browser: the open category's traits on the right with a group
row (for example Job level / Job function), a filter box, "Most people first" or "A to Z", and
"Show 100 more". "+ Add" adds the trait as its own rule, like picking it from the search;
traits already in the audience show "Added". Each trait also has a tick box: tick several and a
bar offers "Add as one rule (any of)" (needs two or more; a record needs any one of them) or
"Add as separate rules (all of)" (a rule each), and "Clear".

## 3. Results

- Virtualized table (TanStack Virtual), 100 rows per page fetch, loaded as you scroll.
  Scrolling stops at the first 100,000 rows with a note that export includes all of them;
  pages far from view are dropped from memory.
- Column picker and click-to-sort: ascending, descending, then off (sorting calls
  `preview` with `sort`).
- **Pin and resize columns:** in Columns, a pin beside each column keeps it at the left while
  the table scrolls sideways (pinned columns come first, in pin order, with a soft edge
  shadow). Drag a header's right edge to resize (40-800 px), double-click it to reset, or focus
  it and use ←/→ (16 px a step). "Reset columns" clears hidden, pinned and sized columns. A
  saved view keeps its layout (`saved_meta`, encrypted on the drive) and brings it back when
  reopened; an unsaved view keeps it in memory, and saving it stores it with the view.
- **Matches** column first, when the view has rules: which of the view's rules each record
  meets, as chips numbered like the rule rows (01, 02...), two at most then "+N" (the rest
  read out to screen readers). Comes from the core (`preview` with `matched`); not sortable.
- Emails and phones masked; a "Reveal contacts" toggle with a one-line warning. Reveal
  turns itself off when leaving the screen.
- A "Preview" card: "Showing 1–39 of 52,341", the sort if any, Columns and Reveal contacts.
  Export lives on the count card.
- **Preview | Insight** tabs on the results card. Insight (loaded when the tab is opened):
  - A bar chart per breakdown (state, age, gender; for businesses state, industry, company
    size): the audience's share as a bar in the accent colour, everyone's share as a black tick.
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
- **Presets:** "Preset" lists the saved presets for this kind of record; choosing one sets
  the format, columns, contacts per record, split files and data sheet ("Applied …"; a format
  this drive doesn't offer is skipped and said so). "Save as preset…" stores the current
  choices under a name (`preset_put`, `data/presets.enc`); "Delete preset" takes two clicks.
  Presets hold choices only, never people.
- Shows the row count before confirming, then a progress bar (`export_progress`). While it
  runs, Cancel becomes **Stop export** (`cancel_export`): "Stopping…", then "Export stopped.
  No file was kept.", and the dialog can export again.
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
- Table of entries, newest first (masked values, date, matched yes/no). On phones the rows stack.
- **Remove…** on a row takes back a request added by mistake: an inline form warns that every
  record it matched comes back unless another opt-out still covers it, and asks for a reason
  (required, kept in `logs/optouts.log` with the masked value; "leave out the person's
  details"). "Remove opt-out" is disabled until a reason is typed. Done: "Opt-out removed: N
  record(s) are back in counts and exports."
- **Activity log** (folded under the table): every add, CSV import (one line, with its rows)
  and removal from `logs/optouts.log`, newest first: when, action, the masked request (or the
  CSV file name), records and the removal reason (`optout_log`).
- Note: "Opted-out people are removed from every count, preview and export immediately."

## 6. Settings (⌘/Ctrl ,)

- **Passphrase:** current, new and new again, with Show passphrases, a strength meter (Too
  short, Fair, Strong, Very strong) and live checks (at least 12 characters, different from
  the current one, both entries match). A wrong current passphrase is shown on that field.
  Done: "Passphrase changed. Use the new one from now on; this session stays open", plus how
  to bring a backup up to date (copy `data/keyinfo.json` and `MANIFEST.sha256`). A "How this
  works" note: the key is re-wrapped, the data is not re-encrypted; if the old passphrase
  leaked along with a copy of the drive, change it and then rebuild from the delivery (new key).
- **Session:** locks after 15 minutes without use and when the drive is removed; the
  keyboard shortcuts; Lock now.
- **Appearance:** Match computer · Light · Dark. Kept in memory only (nothing is written to
  the computer), so each start follows the computer again. Dark uses the same ramps stepped
  for a dark surface and the light DataX wordmark.
- **All keyboard shortcuts (?)** opens the shortcuts sheet; **Show the getting-started guide**
  brings the first-run guide back to the builder.
- **About:** app name and version, drive folder, build date, records, memory mode, and
  "Online features: None".

## Dashboard details

- The count card shows how far the last change moved the count ("▾ −1,539"), only when it
  moved and the kind of record stayed the same.
- With no saved views the sidebar says how to save one (⌘/Ctrl S).
- **Getting started:** on a drive with no saved views and no exports, the builder opens with
  a four-step guide (find traits, combine them, check who matches, save and export) and the
  main shortcuts. "Got it" or × closes it for the session; nothing is stored on the computer.
- Pages rise in gently when you switch (off with reduced motion).

## Also

- **Saved audiences:** sidebar list; Save (⌘/Ctrl S) opens a small dialog for the name
  (filled in with the open saved view's name, so saving updates it; another name saves a copy);
  opening one rebuilds its groups (or opens Advanced when the expression has no group
  form). Delete takes two clicks ("Delete?"), since not every web view has `confirm`.
  "New audience" clears the builder.
- **Data info:** build date, record counts, schema version, low-memory mode indicator,
  and the known limits of the data (no political-party field, no Do Not Call status, nobody
  under 18, some sensitive traits withheld by state).
- **Export history:** newest first: date, view, format, rows, file name, and per row
  **Open view** (rebuilds that export's view in the builder, unsaved), **Export again** (opens
  that view, then the export dialog with the same format, columns and data sheet; the count is
  today's), **Show in folder** (looks in the drive's `exports/` folder; if the file was moved,
  deleted or saved elsewhere it says so) and **Delete** (two clicks, "Delete file?" / "Delete N
  files?": removes the export's files, parts and data sheet from `exports/`; the history keeps
  the row). A file no longer in `exports/` is struck through with "Not in the exports folder".
  On phones the rows stack as cards.
- **Compare views** (sidebar): pick View A and View B (the current view or any saved view of
  the same kind; people-at-business views can't be compared yet). A bar and a table show Only
  in A, In both, Only in B and In either, with each part as a share of A and of B; **Open in
  builder** opens a part as an unsaved view, and **Export** opens the export dialog for that part
alone (its count, labelled "In both", "Only in …"). The parts are the expressions `(A) AND NOT (B)`,
  `(A) AND (B)`, `(B) AND NOT (A)`, so the counts are the core's own.
- **Saved views:** each has Rename (pencil, or double-click the name; Enter or leaving the box
  saves, Esc cancels; a name already used is refused) and Duplicate ("<name> copy", "copy 2"…),
  both keeping the view's note, folder and column layout.
- **Folders and notes:** the folder button on a saved view opens "Folder and note" (folder up
  to 60 characters, suggested from existing ones; note up to 1,000). The sidebar lists views
  without a folder first, then each folder A-Z under its own small heading; a view with a note
  has an accent dot and shows the note in its tooltip. Stored with the view (`saved_meta`).
- **Undo / Redo** in the Match rules header, and ⌘/Ctrl Z, ⇧⌘Z or Ctrl Y while not typing:
  up to 100 steps; quick edits within 0.6 s count as one; filling in labels is not a step.
- **Search suggestions:** in All, traits first then places, each under a small heading; the
  searched words are marked in each label. With the box empty, focusing it lists this
  session's last 5 picks ("Recent", in memory only).
- **Keyboard:** ⌘ on Mac, Ctrl elsewhere. K: focus the trait search; E: export; S: save;
  L: lock now; Z: undo; ⇧Z / Y: redo; `?`: all shortcuts.
- **Auto-lock** after 15 minutes idle returns to Unlock and clears all results from memory.
  In the last 90 seconds a "Locking soon" box counts down with **Stay unlocked** (counts as
  use) and **Lock now**. The countdown asks the core (`idle_left`), which does not count as use.
- **Empty audience:** under the search, "Try" starters in plain words (homeowners, new
  movers…; for businesses, software companies…). A starter only fills the search box and
  opens its matches; it adds nothing by itself. Starters disappear once a rule exists.
- **Trait search** is an ARIA combobox (arrow keys, Enter, Escape; the active option is
  announced). When nothing matches it says so, with an "All filters" button that opens the
  catalog browser. Shift+Enter or Shift+click adds the active trait and keeps the list open for
  the next pick; traits already in the audience are marked "Added" and can't be added twice.
  Search forgives typos (one wrong letter, two in long words, same first letter: "homeownr",
  "salesforse") and knows everyday words for catalog terms ("anglers", "vice presidents",
  "teachers") from the shared thesaurus.
- **Live count:** the number rolls to its new value in about a quarter second and dims while
  counting; with the system's reduced-motion setting it changes at once. Screen readers hear
  the final number only.
- **Dialogs** (export, save) start on their first field, keep Tab inside, close on Escape
  (not while an export runs) and give focus back to the button that opened them.
- **Saved confirmation:** a short "Saved “name”" note at the bottom of the window.
- **If a screen fails to draw** the window shows "This screen stopped working" with Go back
  and Lock the drive, never a blank page; that screen's results are dropped with it.
- **Desktop window guards** (app only, not the browser preview): no reload (F5, ⌘/Ctrl R),
  print, find, view-source or developer-tools keys; no right-click menu except in text
  boxes; a file dropped on the window is ignored. The Rust side refuses any navigation away
  from the app's own pages and any new window (`api::navigation_allowed`, tested), on top of
  the CSP (`object-src`, `base-uri`, `form-action`, `frame-src`, `worker-src` all `'none'`).
- **Export formats** are grouped: *Lists* (full records, email, phone, mailing) and *Ad
  platforms* (Meta and Google Ads, each from contacts (hashed) or from mobile ad IDs). Each is
  a card with a short title and what it holds; the selected card is outlined in ink with an
  orange dot. Mobile-ID formats show only for people, and only on a drive that has mobile ad
  IDs. The button reads "Export N rows" for full records and "Export file" otherwise.
- **Sidebar:** the dataset card reads as a small ledger (people, businesses, build date) and
  the shortcuts as a list with keycaps.
- **Short audiences** get a preview table their own height (no empty scroll area).
- **Empty lists** (opt-outs, export history) show a small muted version of the mark with a
  centred note.
- **Data info:** known limits are numbered (01, 02...) and line up with the facts above.
- **Unlock poster:** a faint carbon twill under the art, visible only up close; switched off
  for high-contrast settings.
