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
| `person_contacts.parquet` | email or phone | `source_person_id`, `kind` (`email` or `phone`), `value`, `rank` (1 = best), `phone_type` (nullable: `mobile`, `landline`, ...) |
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
pipeline builds them from the columns in `people.parquet` and `businesses.parquet`.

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

## Normalization the pipeline applies

- Emails are lower-cased and trimmed; phones are reduced to 10 digits.
- `zip5` is left-padded to 5 characters.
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

