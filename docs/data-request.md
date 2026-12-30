# Data request for the data engineering team

Subject: One-time snapshot for an offline audience search tool

Hi team,

I'm building an offline, encrypted search tool that runs from a single drive, and I need a
one-time snapshot of our people and business data. Details:

**What I need**

1. People, businesses, their contacts, trait memberships, trait catalogs, employer-employee
   links and the suppression list, all from the same snapshot, in the format described in
   the attached `raw-format.md` (Parquet files plus a `manifest.json` with row counts;
   a large table may be a folder of part files, as Spark or Snowflake write them).
2. The **compliance rule table** filled into the attached `compliance.yaml`: the age rule,
   and which sensitive trait categories are withheld for residents of which states,
   including rules that start later (Oklahoma 2027-01-01, Alabama 2027-05-01). Please
   confirm or correct the template and set `confirmed_by_data_team: true`. Two points to decide:
   - `residents_left_out`: our notice says residents of CA, CT, OR and VT are not delivered.
     Should they be left out here too (`states: [CA, CT, OR, VT]`), or nobody (`states: []`)?
   - Sole-proprietor businesses with an address in those states: please leave them out of the
     files if the rule applies here (the format has no sole-proprietor column).
3. In each trait catalog, the `sensitive_category` column set for every sensitive trait,
   using **exactly** the category names in `compliance.yaml` (lower case, same spelling).
   If a category needs no state rule, list it under `sensitive_categories_without_state_rules`.
   The build refuses any category it can't match, so nothing is skipped by a spelling
   difference.
4. Formats that the build checks before it starts: `state` as upper-case USPS codes,
   `zip5`, `cbsa` and `dma` as text (not numbers), `birth_year` and `rank` as integers,
   the same type for an ID in every file. A quick way to check the files before sending:
   `python build/check_delivery.py --raw <folder>` from the project (I can share it).
   Please send Parquet or CSV with a header row, not Excel.
5. **Written confirmation that our data licences allow a full offline copy** held on an
   encrypted drive for internal use.
6. The average number of traits per person and per business, so I can size the drive.

**How it will be handled**

- The build runs once on an encrypted build machine; the raw files are deleted afterwards.
- The output database is AES-GCM encrypted and opened read-only; people under 18 and
  withheld sensitive traits are removed during the build and verified absent.
- Opt-out and deletion requests after the snapshot go into an encrypted opt-out list that
  every search and export excludes.
- No part of the data is sent to any cloud service or AI tool.

Questions: should people with no birth year be kept or removed? Is there anything withheld
for all residents (not just some states) that I should add?

Thanks,
Frankie
