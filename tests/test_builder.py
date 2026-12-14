from pyroaring import BitMap

from audience_engine.builder import Group, compile_groups, quote
from audience_engine.query import evaluate, parse


def test_spec_example():
    expr = compile_groups([
        Group(["household.is_home_owner=true"]),
        Group(["intent.Home>Solar Energy", "intent.Auto>Electric Vehicles"]),
        Group(["geo.state=OH", "geo.state=PA"]),
        Group(["household.is_home_owner=false"], exclude=True),
    ])
    assert expr == ('household.is_home_owner=true AND ("intent.Home>Solar Energy" OR '
                    '"intent.Auto>Electric Vehicles") AND (geo.state=OH OR geo.state=PA) '
                    'AND NOT household.is_home_owner=false')
    parse(expr)


def test_empty_is_everyone():
    assert compile_groups([]) is None
    assert compile_groups([Group([]), Group([], exclude=True)]) is None


def test_only_exclusions():
    assert compile_groups([Group(["a", "b"], exclude=True)]) == "NOT (a OR b)"


def test_duplicates_removed_and_quoting():
    assert compile_groups([Group(["a", "a", "b"])]) == "(a OR b)"
    assert quote("AND") == '"AND"'
    assert quote('weird "code" (x)') == '"weird \\"code\\" (x)"'


def test_compiled_expression_evaluates_as_groups_mean():
    sets = {"a": BitMap([1, 2]), "b": BitMap([3]), "c": BitMap([1, 3, 5]), "d": BitMap([5])}
    expr = compile_groups([Group(["a", "b"]), Group(["c"]), Group(["d"], exclude=True)])
    got = evaluate(parse(expr), sets.__getitem__, lambda: BitMap(range(10)))
    assert set(got) == ({1, 2, 3} & {1, 3, 5}) - {5}


def test_awkward_codes_round_trip():
    """Every parser (Python here, Rust core/tests/compat.rs, TypeScript lib.test.ts) reads
    quote(code) back as exactly that code, alone and inside an expression."""
    import json
    import os
    from audience_engine.query import And, Not, Ref
    path = os.path.join(os.path.dirname(__file__), "golden", "ui_cases.json")
    for c in json.load(open(path, encoding="utf-8"))["codes"]:
        assert quote(c["code"]) == c["expr"]
        assert parse(c["expr"]) == Ref(c["code"])
        assert parse(f'x AND NOT {c["expr"]}') == And((Ref("x"), Not(Ref(c["code"]))))
