"""Small helpers that work across DuckDB 1.4+ and 2.x Python APIs."""
from __future__ import annotations

import duckdb


def arrow_table(con: duckdb.DuckDBPyConnection, sql: str, params=None):
    if params is None:
        rel = con.sql(sql)
        for name in ("to_arrow_table", "arrow"):
            fn = getattr(rel, name, None)
            if fn is not None:
                return fn()
    cur = con.execute(sql, params) if params is not None else con.execute(sql)
    for name in ("to_arrow_table", "fetch_arrow_table", "arrow"):
        fn = getattr(cur, name, None)
        if fn is not None:
            return fn()
    raise RuntimeError("This DuckDB version has no Arrow table fetch method")


def arrow_reader(con: duckdb.DuckDBPyConnection, sql: str, batch_size: int = 1_000_000):
    """Stream a query as Arrow record batches. Run it on its own cursor (con.cursor()) if
    the same connection must run other statements while the stream is open."""
    rel = con.sql(sql)
    fn = getattr(rel, "to_arrow_reader", None)
    if fn is not None:
        return fn(batch_size)
    return con.execute(sql).fetch_record_batch(batch_size)


def one(con: duckdb.DuckDBPyConnection, sql: str, params=None):
    """First row or None. Fetches the whole result, so the connection is free afterwards
    (DuckDB 2.x refuses new work while a result is partly read)."""
    cur = con.execute(sql, params) if params is not None else con.execute(sql)
    rows = cur.fetchall()
    return rows[0] if rows else None


def scalar(con: duckdb.DuckDBPyConnection, sql: str, params=None):
    row = one(con, sql, params)
    return None if row is None else row[0]
