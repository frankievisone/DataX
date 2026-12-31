# Raw delivery format

This is the format the build pipeline expects from the data engineers. The synthetic
generator (`synth/generate.py`) writes exactly this format, so the pipeline is tested
against it before any real data exists. Send this file to the data engineers with the
data request.

All files are Parquet (or CSV, see below), in one folder, with a `manifest.json`.

A large table may come as a **folder of part files** instead of one file, as Spark,
Databricks, Snowflake and BigQuery write them: `people.parquet/part-*.parquet` or
`people/*.parquet` (subfolders are fine). Files starting with `_` or `.` (`_SUCCESS`,
`.crc` checksums) are ignored. Parts are read together by column name, so their column
order may differ, but every part must have every column, with the same types. Send a
table either as a file or as a folder, not both. Row counts in `manifest.json` are for
the whole table (all parts), under the table's file name (`people.parquet`).

## Files

| File | One row per | Columns |
| --- | --- | --- |
| `people.parquet` | person | `source_person_id` (string, unique), `first_name`, `last_name`, `street`, `city`, `state` (USPS code), `zip5` (5-char string), `county`, `dma` (Nielsen code, string), `cbsa` (5-digit string), `birth_year` (int, nullable), `gender` (nullable) |
| `person_contacts.parquet` | email, phone or mobile ad ID | `source_person_id`, `kind` (`email`, `phone` or `maid`), `value`, `rank` (1 = best, per kind), `phone_type` (nullable: `mobile`, `landline`, ...; for `maid` the device type, `ios`/`android`) |
| `person_traits.parquet` | person-trait membership | `source_person_id`, `trait_code` |
| `trait_catalog_person.parquet` | person trait | `trait_code` (unique), `domain`, `name`, `value`, `label`, `description`, `sensitive_category` (nullable; see `compliance.yaml`) |
| `businesses.parquet` | business | `source_business_id` (unique), `name`, `street`, `city`, `state`, `zip5`, `county`, `dma`, `cbsa`, `website`, `industry`, `employee_range` |
| `business_contacts.parquet` | email or phone | `source_business_id`, `kind`, `value`, `rank` |
| `business_traits.parquet` | business-trait membership | `source_business_id`, `trait_code` |
| `trait_catalog_business.parquet` | business trait | same columns as the person catalog |
| `employment.parquet` | person-employer link | `source_business_id`, `source_person_id` |
| `suppression.parquet` | suppressed identifier | `kind` (`email` or `phone`), `value` |
| `manifest.json` | the delivery | see below |

Geography traits (state, county, ZIP, DMA, CBSA) are **not** in the trait files. The
pipeline builds them from the columns in `people.parquet` and `businesses.parquet`. It also makes
age groups (five years wide, from birth year and the build year), gender, industry, company size,
"Has an email address" and "Has a phone number", unless the delivery's catalog already has a
trait of that name.

## Column mapping (a delivery in its own names)

If the files use other names (`consumers.csv` with `PERSON_ID`, `FIRST_NM`...), nothing
needs renaming: a mapping file tells the build which is which.

```bash
python build/suggest_mapping.py --raw ~/build/raw > mapping.yaml      # reads column names only
python build/suggest_mapping.py --headers headers.txt > mapping.yaml  # or from a list of headers
```

The draft marks every guess and lists what it couldn't place. Check each line, then pass
`--mapping mapping.yaml` to both `check_delivery.py` and `pipeline.py`:

```yaml
files:
  people.parquet: consumers            # the table's name in the delivery (file or folder)
columns:
  people.parquet:
    source_person_id: PERSON_ID        # our column: their column
    gender: null                       # they don't have it: an empty column
```

Columns that may be `null` (empty): `gender`, `birth_year` (then age rules treat everyone as
unknown age), `county`, `dma`, `cbsa`, `phone_type`, `website`, `industry`,
`employee_range`, `description`, `sensitive_category` (only if nothing is sensitive).
A header list is only column names, so it is safe to share; rows never are.

**CSV** works too (`people.csv`, `people.csv.gz`, or folders of them): every value is read
as text, so ZIP codes keep their leading zeros, and `birth_year` and `rank` are converted
to whole numbers. Any value there that isn't a whole number blocks the build.

Shapes that need more than renaming are flagged by `suggest_mapping.py`: one column per
email or phone (`EMAIL1`, `EMAIL2`), or one column per trait. Those need a reshaping step;
tell the developer which shape arrived.

## Wide deliveries (one column per trait)

Some vendors send one row per person with a column per trait (`hobby_is_angler`,
`household_income_band`, ...) and side tables with several rows each (`people_names`,
`people_emails`, `people_phones`, `people_addresses`; the same for businesses), each row with
a quality score. A reshaping step turns that into the format above; nothing else changes.

```bash
# 1. Draft the layout from the vendor's header sheet (table,column,type[,category,notes]).
#    Column names only, never rows: safe to share. Keep it out of the public repository.
python build/suggest_layout.py --headers headers.csv > ~/build/layout.yaml
# 2. Check every line of layout.yaml (see below), then reshape on the build machine:
python build/reshape_wide.py --raw ~/build/wide --layout ~/build/layout.yaml --out ~/build/raw \
    --memory-limit 48GB --report ~/build/reshape-report.json
# 3. Then check and build ~/build/raw as usual.
```

What the reshape does:

- **People and businesses:** one row each. The name is the best-quality row; the address is
  the current (or primary, then headquarters) row with the best quality. States are put in
  capitals, CBSA codes padded to 5 digits; the build pads ZIP codes.
- **Contacts:** every email and phone, one per distinct value, ranked by quality (1 = best).
  With `leave_out_do_not_call: true` (the draft's default), phones flagged do-not-call are
  left out of the drive.
- **Traits:** `kind: flag` makes one trait for "true" (`hobby.is_angler=true`); `value` makes
  one per value (`household.income_band=50-75K`); `list` makes one per element of a JSON
  array; `date` makes one per year; `code` makes one per code (SIC, NAICS), never ranges, and a
  NAICS column also gives `naics_sector` in words; `present` makes one when there is any value.
  A number column with more than `max_values` values (60) becomes about ten ranges; a text
  column keeps its `max_text_values` (1000) most common values, and the report says how many
  rare values (and rows) were left out. `value_names:` gives codes readable labels (`R: Rural`).
- **Side tables** are searchable too: each lists `traits:` (work email, phone type and carrier,
  last seen, area type, congressional district, LinkedIn page...). Address ones come from the
  one address the record keeps; phones left out as do-not-call count for nothing.
  `not_searchable:` names the columns that stay out (streets, coordinates, internal numbers).
- **Catalog:** label and description from the layout; `sensitive:` becomes the trait's
  `sensitive_category`, so the build withholds it by state like any other.
- **Mobile ad IDs** become contacts of kind `maid` (lower case), ranked by quality, with the
  trait `contact.has_mobile_ad_id=true` ("Has a mobile ad ID"); they export in the two
  mobile-ID formats (docs/exports.md).
- **Email opt-in:** opted-in emails are ranked first (so exports use them first), and
  `contact.has_opted_in_email=true` ("Has an opted-in email") marks who has one.
- **Not carried over:** the columns under `skip:` and `not_searchable:`. There is no employment table, so the app hides
  "People at businesses" and Data info says why.

Checking the drafted layout:

- `TO REVIEW` at the top lists every sensitive guess, from the vendor's notes ("Blank for
  Colorado residents" becomes `colorado_only`; "blank for residents of 18 states" becomes the
  category its name suggests) and from `sensitive_column_hints` in `compliance.yaml`. A column
  marked `sensitive: REVIEW` must get a category (or lose the line) before the reshape runs.
- The vendor's list of states for a category must match `sensitive_rules` in `compliance.yaml`.
- Labels are what people search for and see; reword any that read badly.
- `skip:` lists columns left out (age, which birth year replaces, and types not understood).

## manifest.json

```json
{
  "snapshot_id": "2026-12-01",
  "snapshot_date": "2026-12-01",
  "row_counts": {
    "people.parquet": 175000000,
    "person_contacts.parquet": 612000000,
    "...": 0
  }
}
```

The pipeline stops if any file's row count differs from the manifest.

## Partial updates (only what changed)

Between full deliveries, a **partial delivery** can carry only the changes. It is a folder
in the same format, where **every table is optional**, plus `deletes.parquet`, and its
`manifest.json` says `"delta": true` (`row_counts` as usual, for the tables sent).

- **A new or changed person or business is sent in full**: its `people.parquet` (or
  `businesses.parquet`) row, **all** its contacts, **all** its traits and **all** its
  employment links. Whatever the drive had for that ID is replaced, so a contact or trait
  left out is removed. Contacts or traits for an ID that isn't in the people (or businesses)
  file are refused.
- **Employment links** in the delivery replace the links of every person and business
  sent. A link whose person and business are both unchanged is refused.
- **`deletes.parquet`** (`entity`, `source_id`): `person` and `business` remove records by
  their source ID; `person_trait` and `business_trait` remove a trait by its `trait_code`.
- **Catalog rows** add new traits, or replace a trait with the same `trait_code` (a new
  label or description). Changing a trait's `sensitive_category` needs a full delivery.
- **`suppression.parquet`** adds identifiers; earlier suppression lists stay in force, for
  every record on the drive.
- A **column mapping** works the same way (`build/update.py --mapping mapping.yaml`).

Example: three changed people, one new business, two deletions.

```
delta/
  manifest.json            {"snapshot_id": "2027-01-15", "snapshot_date": "2027-01-15",
                            "delta": true, "row_counts": {...}}
  people.parquet           3 rows
  person_contacts.parquet  every contact of those 3
  person_traits.parquet    every trait of those 3
  businesses.parquet       1 row,  business_contacts.parquet / business_traits.parquet: its rows
  employment.parquet       every link of those 3 people and that business
  deletes.parquet          person,P123  /  person_trait,interest.Old Trait
```

Please still send a full delivery every few months: only a full delivery brings back people
who have turned 18 since the last build.

## Normalization the pipeline applies

- Emails and mobile ad IDs are lower-cased and trimmed; phones are reduced to 10 digits.
- `zip5`: up to 5 digits are left-padded (`1234` → `01234`); ZIP+4 (`12345-6789`) keeps its first five. Anything else is kept as sent (the check warns), so it won't match a 5-digit ZIP.
- Rows with an empty `source_*_id` are rejected and counted in the build log.
- IDs may be text or integers (the same type in every file); the drive stores them as text.
- A person whose `state` is empty or not a USPS code (`Texas`, `XX`) can't be matched to the
  state privacy rules, so by default their sensitive traits are withheld
  (`withhold_sensitive_when_state_unknown` in `compliance.yaml`). Their other traits stay.

## Checking a delivery

`python build/check_delivery.py --raw <folder>` checks a delivery against this page in a
few minutes. The build refuses to start on any of these, because each could quietly skip a
privacy rule or break links between files:

- `birth_year` or `rank` not stored as integers; IDs with different types in different files
- `state` in lower case or with spaces (`oh`, `OH `): state rules match exact USPS codes
- a `sensitive_category` not named in `compliance.yaml` (`Health` is not `health`)
- duplicate `trait_code` in a catalog, or catalog traits in the reserved `geo` domain
- missing files or columns, row counts that differ from `manifest.json`, duplicate IDs

Please send `zip5`, `cbsa` and `dma` as text (numbers lose leading zeros).

