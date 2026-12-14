"""Write tests/golden/ui_cases.json: cases the TypeScript UI must reproduce exactly.

  - builder: audience-builder groups -> expression string (engine/audience_engine/builder.py)
  - masks: email and phone masking (store.mask_email / mask_phone)

    python tests/golden/make_ui_cases.py
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.join(ROOT, "engine"))
from audience_engine.builder import Group, compile_groups, quote  # noqa: E402
from audience_engine.store import mask_email, mask_phone  # noqa: E402

GROUPS = [
    [],
    [{"traits": ["household.is_home_owner=true"]}],
    [{"traits": ["household.is_home_owner=true"]},
     {"traits": ["intent.Home>Solar Energy", "intent.Auto>Electric Vehicles"]},
     {"traits": ["geo.state=OH", "geo.state=PA"]},
     {"traits": ["household.is_home_owner=false"], "exclude": True}],
    [{"traits": ["a", "b"], "exclude": True}],
    [{"traits": ["a", "a", "b"]}, {"traits": []}],
    [{"traits": ["AND"]}, {"traits": ['weird "code" (x)']}],
    [{"traits": ["education.education=Bachelor's Degree"]}],
    [{"traits": ["geo.county=OH:County 1", "geo.zip5=44113"]}],
    [{"traits": ["x"], "exclude": True}, {"traits": ["y"]}],
]
EMAILS = ["jane.doe@example.com", "a@b.co", "no-at-sign", "", "ab@example.org", "x.y.z@mail.example.co.uk"]
PHONES = ["2165551234", "123", "", "5551234567890"]
# Trait codes every parser must read back exactly from quote(code): real catalogs use
# numeric codes, IAB-style codes, spaces, accents and other scripts.
CODES = ["100045", "IAB1-5", "interest.Fishing", "a b (c)", "or", "Not", "and",
         "a\\b", "ends\\", '"', '\\"', 'x"y\\z', "tab\tcode", "line\nbreak",
         "naïve=Ünïcode", "日本語.趣味", "emoji🎣", "geo.county=OH:St. Mary's"]


def main():
    cases = {
        "builder": [{"groups": g, "expr": compile_groups([Group(x["traits"], x.get("exclude", False)) for x in g])}
                    for g in GROUPS],
        "codes": [{"code": c, "expr": quote(c)} for c in CODES],
        "masks": {"email": [[e, mask_email(e)] for e in EMAILS],
                  "phone": [[p, mask_phone(p)] for p in PHONES]},
    }
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ui_cases.json")
    with open(path, "w") as f:
        json.dump(cases, f, indent=2)
    print(f"Wrote {path}")


if __name__ == "__main__":
    main()
