"""Find a delivery's table files.

Each table (for example people.parquet) may arrive as:

  people.parquet               one file
  people.parquet/part-*.parquet  a folder of part files (Spark, Databricks, Snowflake)
  people/*.parquet             the same without the extension on the folder

Part files may sit in subfolders. Files whose name starts with "_" or "." (_SUCCESS,
.crc checksums, _temporary) are skipped. Parts are read together by column name, so their
column order may differ; every part must have every required column.
"""
import os


class AmbiguousTable(Exception):
    pass


def _parts(folder):
    out = []
    for root, dirs, files in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if not d.startswith(("_", ".")))
        out += [os.path.join(root, f) for f in sorted(files)
                if f.endswith(".parquet") and not f.startswith(("_", "."))]
    return out


def locate(raw, name):
    """Return (files, shown) for table `name`, or (None, None) if it isn't there.

    `shown` is how the table is written in a report: relative to the delivery folder.
    Raises AmbiguousTable if the table is there both as a file and as a folder."""
    stem = name[:-len(".parquet")]
    single = os.path.join(raw, name)
    candidates = []
    if os.path.isfile(single):
        candidates.append(([single], name))
    for folder in (single, os.path.join(raw, stem)):
        if os.path.isdir(folder):
            rel = os.path.basename(folder)
            candidates.append((_parts(folder), f"{rel}/**/*.parquet"))
    if len(candidates) > 1:
        raise AmbiguousTable(f"{name} is in the delivery more than once (as "
                             + " and ".join(c[1] for c in candidates) + ")")
    return candidates[0] if candidates else (None, None)


def sql_literal(s):
    return "'" + s.replace("'", "''") + "'"


def read_sql(files):
    """A read_parquet(...) expression over the given files."""
    if len(files) == 1:
        return f"read_parquet({sql_literal(files[0])})"
    return ("read_parquet([" + ", ".join(sql_literal(f) for f in files)
            + "], union_by_name = true)")


def shown_sql(shown):
    if shown.endswith("*.parquet"):
        return f"read_parquet({sql_literal(shown)}, union_by_name = true)"
    return f"read_parquet({sql_literal(shown)})"
