"""Find and read a delivery's tables, applying an optional column mapping.

Each table (for example people.parquet) may arrive as:

  people.parquet                 one Parquet file
  people.csv / people.csv.gz     one CSV file (header row; every value read as text)
  people.parquet/, people/       a folder of part files (*.parquet or *.csv[.gz]), as Spark,
                                 Databricks, Snowflake and BigQuery write them

Part files may sit in subfolders. Files whose name starts with "_" or "." (_SUCCESS,
.crc checksums, _temporary) are skipped. Parts are read together by column name, so their
column order may differ; every part must have every required column.

A mapping file (docs/raw-format.md, "Column mapping") lets a delivery keep its own names:

  files:
    people.parquet: consumers           # the table's name in the delivery (file or folder)
  columns:
    people.parquet:
      source_person_id: PERSON_ID       # our column: their column
      gender: null                      # they don't have it: an empty column
"""
import os

import yaml

EXTENSIONS = (".parquet", ".csv", ".csv.gz")
INTEGER_COLUMNS = ("birth_year", "rank")   # CSV values are converted to whole numbers


class AmbiguousTable(Exception):
    pass


class MappingError(Exception):
    pass


def sql_literal(s):
    return "'" + s.replace("'", "''") + "'"


def ident(s):
    return '"' + s.replace('"', '""') + '"'


def _parts(folder):
    out = []
    for root, dirs, files in os.walk(folder):
        dirs[:] = sorted(d for d in dirs if not d.startswith(("_", ".")))
        out += [os.path.join(root, f) for f in sorted(files)
                if f.endswith(EXTENSIONS) and not f.startswith(("_", "."))]
    return out


def _kind(path):
    return "parquet" if path.endswith(".parquet") else "csv"


def looks_like_data(columns):
    """True when "column names" look like a row of data: a CSV without a header row. Column
    names are printed and shared, so a first row of real values must never pass as names."""
    def odd(c):
        c = str(c).strip()
        digits = sum(ch.isdigit() for ch in c)
        return not c or "@" in c or c[0].isdigit() or digits >= 7
    columns = list(columns)
    return bool(columns) and (sum(map(odd, columns)) >= max(1, len(columns) * 0.1)
                              or any("@" in str(c) for c in columns))


def load_mapping(path):
    if not path:
        return {"files": {}, "columns": {}}
    with open(path, encoding="utf-8") as f:
        m = yaml.safe_load(f) or {}
    unknown = set(m) - {"files", "columns"}
    if unknown:
        raise MappingError(f"{os.path.basename(path)}: unknown sections {sorted(unknown)} "
                           "(expected files, columns)")
    return {"files": m.get("files") or {}, "columns": m.get("columns") or {}}


class Delivery:
    """The tables of one delivery folder. `con` is used to read column names."""

    def __init__(self, raw, mapping_path=None, con=None, required=None):
        import duckdb
        self.raw, self.con = raw, con or duckdb.connect()
        self.mapping = load_mapping(mapping_path)
        self.required = required or {}
        for name in list(self.mapping["files"]) + list(self.mapping["columns"]):
            if self.required and name not in self.required:
                raise MappingError(f"mapping names an unknown table {name!r} "
                                   f"(tables: {', '.join(self.required)})")
        for name, cols in self.mapping["columns"].items():
            bad = [c for c in (cols or {}) if self.required and c not in self.required[name]]
            if bad:
                raise MappingError(f"mapping for {name} names columns the format doesn't have: {bad}")

    # ---------------------------------------------------------------- finding
    def locate(self, name):
        """(files, shown) for table `name`, or (None, None) if it isn't there. `shown` is the
        table as written in reports, relative to the delivery folder."""
        base = self.mapping["files"].get(name) or name
        stems = {base}
        for ext in EXTENSIONS:
            if base.endswith(ext):
                stems.add(base[: -len(ext)])
        stems = sorted(stems, key=len)
        candidates = []
        for stem in stems:
            for ext in ("",) + EXTENSIONS:
                p = os.path.join(self.raw, stem + ext)
                if ext and os.path.isfile(p):
                    candidates.append(([p], stem + ext))
                elif os.path.isdir(p):
                    parts = _parts(p)
                    suffix = next((e for e in EXTENSIONS if parts and parts[0].endswith(e)), "")
                    candidates.append((parts, f"{stem + ext}/**/*{suffix}"))
        seen, unique = set(), []
        for files, shown in candidates:
            if shown not in seen:
                seen.add(shown)
                unique.append((files, shown))
        if len(unique) > 1:
            raise AmbiguousTable(f"{name} is in the delivery more than once (as "
                                 + " and ".join(c[1] for c in unique) + ")")
        return unique[0] if unique else (None, None)

    # ---------------------------------------------------------------- reading
    @staticmethod
    def _read(files, shown=None):
        kinds = {_kind(f) for f in files}
        if len(kinds) > 1:
            raise MappingError("a table mixes Parquet and CSV part files")
        kind = kinds.pop()
        if shown is not None:
            arg = sql_literal(shown)
        elif len(files) == 1:
            arg = sql_literal(files[0])
        else:
            arg = "[" + ", ".join(sql_literal(f) for f in files) + "]"
        if kind == "parquet":
            return f"read_parquet({arg}, union_by_name = true)"
        return f"read_csv({arg}, header = true, all_varchar = true, union_by_name = true)"

    def is_csv(self, name):
        files, _ = self.locate(name)
        return bool(files) and _kind(files[0]) == "csv"

    def base_sql(self, name, shown=False):
        """The table as delivered (no mapping)."""
        files, sh = self.locate(name)
        if not files:
            raise FileNotFoundError(name)
        return self._read(files, sh if shown else None)

    def mapped_columns(self, name):
        return self.mapping["columns"].get(name) or {}

    def missing_mapped(self, name):
        """Their columns that the mapping names but the table doesn't have."""
        have = {r[0].lower() for r in self.con.execute(
            f"DESCRIBE SELECT * FROM {self.base_sql(name)}").fetchall()}
        return [t for t in self.mapped_columns(name).values()
                if t is not None and str(t).lower() not in have]

    def sql(self, name, shown=False, cast_integers=True):
        """The table under our column names, CSV whole-number columns converted."""
        base = self.base_sql(name, shown)
        cmap = self.mapped_columns(name)
        csv = self.is_csv(name)
        if not cmap and not csv:
            return base
        have = [r[0] for r in self.con.execute(f"DESCRIBE SELECT * FROM {self.base_sql(name)}").fetchall()]
        lower = {h.lower(): h for h in have}
        sources = {str(t).lower() for t in cmap.values() if t is not None}
        ours = {o.lower() for o in cmap}
        cols = [ident(h) for h in have if h.lower() not in sources and h.lower() not in ours]
        for o, t in cmap.items():
            if t is None:
                cols.append(f"CAST(NULL AS VARCHAR) AS {ident(o)}")
            elif str(t).lower() in lower:
                cols.append(f"{ident(lower[str(t).lower()])} AS {ident(o)}")
        sel = ", ".join(cols)
        out = f"(SELECT {sel} FROM {base})"
        if csv and cast_integers:
            ints = [c for c in INTEGER_COLUMNS if c in self.required.get(name, ())]
            present = {h.lower() for h in have} - sources | {o.lower() for o, t in cmap.items() if t is not None}
            ints = [c for c in ints if c in present]
            if ints:
                rep = ", ".join(f"TRY_CAST({ident(c)} AS BIGINT) AS {ident(c)}" for c in ints)
                out = f"(SELECT * REPLACE ({rep}) FROM {out})"
        return out

    def bad_integers(self, name, col):
        """CSV only: rows whose `col` has a value that isn't a whole number."""
        inner = self.sql(name, cast_integers=False)
        return self.con.execute(
            f"SELECT count(*) FROM {inner} WHERE {ident(col)} IS NOT NULL "
            f"AND trim({ident(col)}) <> '' AND TRY_CAST({ident(col)} AS BIGINT) IS NULL").fetchone()[0]
