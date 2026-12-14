"""Audience expressions: parse and evaluate with Roaring bitmaps.

Syntax (case-insensitive keywords, parentheses for grouping):

    geo.state=OH AND household.is_home_owner=true AND ("intent.Home>Solar Energy" OR "intent.Auto>Electric Vehicles")
    religion.Christian AND NOT geo.state=TX

A trait reference is its trait code. Codes containing spaces or parentheses must be quoted.
AND binds tighter than OR. `A AND NOT B` is a set difference; a bare `NOT B` means
"everyone except B".
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Callable, Union

from pyroaring import BitMap

TOKEN_RE = re.compile(r'\s*(?:(\()|(\))|"((?:[^"\\]|\\.)*)"|([^\s()"]+))')
KEYWORDS = {"AND", "OR", "NOT"}


class ExpressionError(ValueError):
    pass


@dataclass(frozen=True)
class Ref:
    code: str


@dataclass(frozen=True)
class Not:
    child: "Node"


@dataclass(frozen=True)
class And:
    children: tuple


@dataclass(frozen=True)
class Or:
    children: tuple


Node = Union[Ref, Not, And, Or]


def tokenize(text: str):
    pos, out = 0, []
    text = text.strip()
    while pos < len(text):
        m = TOKEN_RE.match(text, pos)
        if not m or m.end() == pos:
            raise ExpressionError(f"Cannot read the expression near: {text[pos:pos + 20]!r}")
        lp, rp, quoted, bare = m.groups()
        if lp:
            out.append(("(", "("))
        elif rp:
            out.append((")", ")"))
        elif quoted is not None:
            # Any backslash escapes the next character (same as core/src/query.rs, expr.ts).
            out.append(("REF", re.sub(r"\\(.)", r"\1", quoted, flags=re.S)))
        elif bare.upper() in KEYWORDS:
            out.append((bare.upper(), bare.upper()))
        else:
            out.append(("REF", bare))
        pos = m.end()
    return out


class _Parser:
    def __init__(self, tokens):
        self.t, self.i = tokens, 0

    def peek(self):
        return self.t[self.i][0] if self.i < len(self.t) else None

    def take(self, kind=None):
        if self.i >= len(self.t):
            raise ExpressionError("The expression ends too early")
        tok = self.t[self.i]
        if kind and tok[0] != kind:
            raise ExpressionError(f"Expected {kind}, found {tok[1]!r}")
        self.i += 1
        return tok

    def expr(self):
        items = [self.term()]
        while self.peek() == "OR":
            self.take("OR"); items.append(self.term())
        return items[0] if len(items) == 1 else Or(tuple(items))

    def term(self):
        items = [self.factor()]
        while self.peek() == "AND":
            self.take("AND"); items.append(self.factor())
        return items[0] if len(items) == 1 else And(tuple(items))

    def factor(self):
        k = self.peek()
        if k == "NOT":
            self.take("NOT"); return Not(self.factor())
        if k == "(":
            self.take("("); node = self.expr(); self.take(")"); return node
        if k == "REF":
            return Ref(self.take("REF")[1])
        raise ExpressionError(f"Unexpected {self.t[self.i][1]!r}" if k else "Empty expression")


def parse(text: str) -> Node:
    tokens = tokenize(text)
    if not tokens:
        raise ExpressionError("Empty expression")
    p = _Parser(tokens)
    node = p.expr()
    if p.i != len(tokens):
        raise ExpressionError(f"Unexpected {tokens[p.i][1]!r}")
    return node


def refs(node: Node) -> set:
    if isinstance(node, Ref):
        return {node.code}
    if isinstance(node, Not):
        return refs(node.child)
    return set().union(*(refs(c) for c in node.children))


def evaluate(node: Node, get: Callable[[str], BitMap], universe: Callable[[], BitMap]) -> BitMap:
    """Evaluate to a new BitMap. `get` returns the bitmap for a trait code (do not mutate it)."""
    if isinstance(node, Ref):
        return BitMap(get(node.code))
    if isinstance(node, Not):
        return universe() - evaluate(node.child, get, universe)
    if isinstance(node, Or):
        out = BitMap()
        for c in node.children:
            out |= evaluate(c, get, universe)
        return out
    pos = [c for c in node.children if not isinstance(c, Not)]
    neg = [c.child for c in node.children if isinstance(c, Not)]
    if pos:
        # Intersect smallest first: cheaper and the result can only shrink.
        sets = sorted((evaluate(c, get, universe) for c in pos), key=len)
        out = sets[0]
        for s in sets[1:]:
            out &= s
            if not out:
                break
    else:
        out = universe()
    for c in neg:
        if out:
            out -= evaluate(c, get, universe)
    return out


def to_text(node: Node) -> str:
    """Plain-words rendering used in the UI and the export log."""
    if isinstance(node, Ref):
        return node.code
    if isinstance(node, Not):
        return f"NOT {to_text(node.child)}"
    joiner = " AND " if isinstance(node, And) else " OR "
    return joiner.join(f"({to_text(c)})" if isinstance(c, (And, Or)) else to_text(c)
                       for c in node.children)
