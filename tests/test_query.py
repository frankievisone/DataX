import pytest
from pyroaring import BitMap

from audience_engine.query import And, ExpressionError, Not, Or, Ref, evaluate, parse

SETS = {"a": BitMap([1, 2, 3, 4]), "b": BitMap([3, 4, 5]), "c": BitMap([4, 9]),
        "x y": BitMap([1, 9])}
U = BitMap(range(10))


def ev(text):
    return set(evaluate(parse(text), SETS.__getitem__, lambda: BitMap(U)))


def test_precedence_and_binds_tighter_than_or():
    assert parse("a OR b AND c") == Or((Ref("a"), And((Ref("b"), Ref("c")))))
    assert ev("a OR b AND c") == {1, 2, 3, 4}


def test_parentheses_and_quotes():
    assert ev('(a OR b) AND "x y"') == {1}
    assert ev("(a OR b) AND c") == {4}


def test_not_forms():
    assert ev("a AND NOT b") == {1, 2}
    assert ev("NOT a") == {0, 5, 6, 7, 8, 9}
    assert ev("NOT a AND NOT b") == {0, 6, 7, 8, 9}
    assert parse("NOT NOT a") == Not(Not(Ref("a")))


def test_keywords_case_insensitive():
    assert ev("a and not b") == {1, 2}


def test_evaluate_does_not_mutate_inputs():
    before = {k: BitMap(v) for k, v in SETS.items()}
    ev("a AND b OR c AND NOT a")
    assert SETS == before


@pytest.mark.parametrize("bad", ["", "a AND", "(a OR b", "a b", "AND a", ")"])
def test_errors(bad):
    with pytest.raises(ExpressionError):
        parse(bad)


def test_golden_answer_key_reproduces():
    """The fixed answer key in tests/golden/answers.json must still match."""
    import os, subprocess, sys
    here = os.path.dirname(os.path.abspath(__file__))
    r = subprocess.run([sys.executable, os.path.join(here, "golden", "make_golden.py"), "--check"],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stdout[-2000:] + r.stderr[-2000:]
