"""Session thirteen: shared thesaurus, typo tolerance, and weights that leave old scores alone."""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "engine"))
from audience_engine import search  # noqa: E402
from audience_engine.search import Trait, TraitIndex, edit_distance  # noqa: E402


def T(i, code, label, size=100):
    d, _, rest = code.partition(".")
    return Trait(i, code, d, rest, "", label, "", None, size, f"{label} {code}")


INDEX = TraitIndex([
    T(1, "household.is_home_owner=true", "Homeowner", 600),
    T(2, "affinity.Outdoors>Fishing", "Fishing enthusiast", 80),
    T(3, "affinity.Outdoors>Golf", "Golf enthusiast", 70),
    T(4, "intent.Auto>Electric Vehicles", "Researching electric vehicles", 50),
    T(5, "employment.job_level=VP", "Job level: VP", 40),
    T(6, "techstack.Salesforce", "Uses Salesforce", 30),
])


def top(q):
    r = INDEX.search(q, limit=3, include_geo=False)
    return r[0].trait.code if r else None


def test_thesaurus_file_is_well_formed_and_sorted():
    path = os.path.join(os.path.dirname(search.__file__), "thesaurus.json")
    with open(path, encoding="utf-8") as f:
        doc = json.load(f)
    words = doc["words"]
    assert list(words) == sorted(words)
    for k, v in words.items():
        assert k == k.lower() and v and all(isinstance(x, str) and x == x.lower() for x in v), k
    assert search.SYNONYMS == words


def test_edit_distance():
    assert edit_distance("fishng", "fishing", 1) == 1
    assert edit_distance("salesforse", "salesforce", 2) == 1
    assert edit_distance("kitten", "sitting", 3) == 3
    assert edit_distance("abc", "abcdef", 1) == 2  # capped at limit + 1
    assert edit_distance("same", "same", 0) == 0


def test_near_only_for_unknown_words():
    assert INDEX.near("fishng") == ["fishing"]
    assert INDEX.near("salesforse") == ["salesforce"]
    assert INDEX.near("fishing") == []      # known word
    assert INDEX.near("fish") == []         # begins a known word
    assert INDEX.near("fsh") == []          # too short
    assert INDEX.near("gishing") == []      # first letter must match


def test_typos_and_thesaurus_words_find_the_trait():
    assert top("homeownr") == "household.is_home_owner=true"
    assert top("fishng") == "affinity.Outdoors>Fishing"
    assert top("anglers") == "affinity.Outdoors>Fishing"
    assert top("golfers") == "affinity.Outdoors>Golf"
    assert top("electrik cars") == "intent.Auto>Electric Vehicles"
    assert top("vice presidents") == "employment.job_level=VP"
    assert top("salesforse") == "techstack.Salesforce"


def test_typo_matches_weigh_less_than_exact_words():
    exact = INDEX.search("fishing", include_geo=False)[0].score
    typo = INDEX.search("fishng", include_geo=False)[0].score
    assert 0 < typo < exact
    assert abs(typo - search.TYPO_WEIGHT * exact) < 1e-9


def test_plain_words_score_as_before():
    # A word that is known and has no thesaurus entry: weight 1.0, exactly idf (+3 phrase).
    m = INDEX.search("enthusiast", include_geo=False)
    assert {x.trait.code for x in m} == {"affinity.Outdoors>Fishing", "affinity.Outdoors>Golf"}
    idf = INDEX.idf["enthusiast"]
    assert all(abs(x.score - (idf + 3.0)) < 1e-9 or abs(x.score - idf) < 1e-9 for x in m)


def test_numbers_are_never_typos():
    idx = TraitIndex([T(1, "geo.zip5=44109", "ZIP: 44109"), T(2, "geo.zip5=44119", "ZIP: 44119")])
    assert idx.near("44199") == []
    assert idx.search("44199") == []
