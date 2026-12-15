# Exports

Every export is a CSV file (or several), written by the app or the CLI
(`python -m audience_engine.cli export --layout ... --split-rows ...`). Opted-out records are
never in an export. Exports are **not encrypted**: keep them on encrypted storage and delete
them when the job is done.

## Formats

The formats are defined once, in `engine/audience_engine/export_layouts.json`, which both
the Python engine and the app (compiled in) read, so both write the same bytes (checked by
the answer key, `layout_exports`).

| Format | One row per | Columns | Use |
| --- | --- | --- | --- |
| **Full records** (`standard`) | record | the columns you choose; `email_1..k`, `phone_1..k`; `employer` | analysis, CRM import |
| **Email list** (`emails`) | email address (up to *k* per record) | `email`, name, `city`, `state`, `zip5` | email platforms; each address once |
| **Phone list** (`phones`) | phone number (up to *k* per record) | `phone`, `phone_type` (people), name, place | call / SMS tools (check Do Not Call first) |
| **Mailing list** (`mailing`) | postal address | name, `street`, `city`, `state`, `zip5`, `people_at_address` | direct mail: one piece per household (same street and ZIP); businesses one row each |
| **Meta upload (hashed)** (`meta`) | record | `email` ×3, `phone` ×3, `fn`, `ln`, `zip`, `ct`, `st`, `country`, `doby`, `gen` | Meta customer list. Every value normalised, then SHA-256 hashed |
| **Google Ads upload (hashed)** (`google`) | record | `Email` ×3, `Phone` ×3, `First Name`, `Last Name`, `Country`, `Zip` | Google Customer Match. Emails, phones and names hashed; country and ZIP plain |
| **Meta upload (mobile ad IDs)** (`maids_meta`) | mobile ad ID (up to *k* per person) | `madid` | Meta customer list of mobile advertiser IDs, lower case with hyphens, not hashed. People only |
| **Google Ads upload (mobile ad IDs)** (`maids_google`) | mobile ad ID (up to *k* per person) | `Mobile Device ID` | Google Customer Match mobile ID list (its own list; Google doesn't mix it with contact info). People only |

The two mobile-ID formats appear only for people, and only on a drive whose delivery had
mobile ad IDs (`info.contact_kinds` includes `maid`). To build an audience of people who have
one, add the trait "Has a mobile ad ID" (wide deliveries; see docs/raw-format.md).

Records with nothing for a list (no email for an email list, no street for a mailing list)
are left out of it; the data sheet gives both numbers.

**Normalisation before hashing**

- Meta: emails lower case, trimmed; phones `1` + 10 digits; first and last name and city
  lower case, letters only (accents kept); state two lower-case letters; ZIP five digits;
  country `us`; year of birth; gender `m` or `f`. Empty values stay empty.
- Google: emails lower case, trimmed; phones `+1` + 10 digits (E.164); names lower case,
  trimmed. Country `US` and ZIP are not hashed.

**Check these rules against the current Meta and Google Ads help pages before the first real
upload** (they were written without access to those pages). If a rule differs, change only
`export_layouts.json`, then rerun `python tests/golden/make_golden.py` and the test suites.

Hashed files still identify people to the platform: upload only under the agreement with it,
and never audiences built on sensitive traits (health, religion, ethnicity and the like).

## Split files

"Split into files of N rows" writes `name-001.csv`, `name-002.csv`, ... each with the header
row, in the same order as the single file (the parts joined back are the whole file). Useful
for upload limits and for spreadsheets (Excel stops at 1,048,576 rows).

## Data sheet

Next to each export (`name-datasheet.txt`, on by default): the audience in words, the
format, how many records and how many with an email and a phone, the rows in each file,
the columns, the data snapshot and build date, notes on the format, the known limits of
the data (from `compliance.yaml`), and how to handle the file. It holds counts, never a
record, so it can travel with the file to whoever uses it.

## Export history

Every export is logged in `logs/exports.log` (shown in the app under Export history): time,
audience, format, rows, records, files and data sheet. A data refresh carries it over.
