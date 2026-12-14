"""Audience builder state -> expression string.

The UI (docs/ui-screens.md) lets people build an audience as groups instead of typing
boolean syntax:
  - groups are combined with AND
  - traits inside a group are combined with OR
  - a group can be an exclusion group (AND NOT (any of ...))

This module is the reference for that compilation; the TypeScript UI must produce the
same strings (port `tests/test_builder.py`).
"""
from __future__ import annotations

from dataclasses import dataclass, field

SAFE_BARE = set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._=-:/>&+'")


def quote(code: str) -> str:
    """Quote a trait code unless it is safe to write bare."""
    if code and all(c in SAFE_BARE for c in code) and code.upper() not in ("AND", "OR", "NOT"):
        return code
    return '"' + code.replace("\\", "\\\\").replace('"', '\\"') + '"'


@dataclass
class Group:
    traits: list[str] = field(default_factory=list)
    exclude: bool = False


def compile_groups(groups: list[Group]) -> str | None:
    """Return the expression, or None for 'everyone' (no traits chosen)."""
    include, exclude = [], []
    for g in groups:
        codes = [quote(c) for c in dict.fromkeys(g.traits) if c]
        if not codes:
            continue
        part = codes[0] if len(codes) == 1 else "(" + " OR ".join(codes) + ")"
        (exclude if g.exclude else include).append(part)
    if not include and not exclude:
        return None
    parts = include + [f"NOT {p}" for p in exclude]
    return " AND ".join(parts)
