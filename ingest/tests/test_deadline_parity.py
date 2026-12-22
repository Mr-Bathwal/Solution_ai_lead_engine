"""The public calculator (Node) and the nightly run (Python) must give a company the same dates: both
work them out from config/rules/deadlines.json. This runs the real rules through both and compares
every field, so a rule that uses a feature only one side knows fails here."""
import json
import os
import shutil
import subprocess
from calendar import monthrange
from datetime import date, timedelta

import pytest

from leadengine.config import ROOT
from leadengine.need import deadlines

TYPES = [("company", "PTC"), ("company", "OPC"), ("company", "PLC"), ("company", "NPL"), ("company", "PRODUCER"), ("llp", None)]
AGES = (0, 1, 29, 31, 180, 400, 700)        # how long after incorporation the question is asked: every status turns up

NODE = """
import { calendarFor } from '%s';
import { readFileSync } from 'node:fs';
const { rules, cases } = JSON.parse(readFileSync(0, 'utf8'));
console.log(JSON.stringify(cases.map(([kind, typeCode, incorporated, asOf]) => calendarFor({ kind, typeCode, incorporated }, { asOf, rules }))));
"""


def cases():
    """The first, second, last but one and last day of each month from the rules' first day, over a leap
    year: the days where month arithmetic and the financial years turn."""
    n = 0
    for month in range(45):
        year, m = 2025 + (3 + month) // 12, (3 + month) % 12 + 1
        last = monthrange(year, m)[1]
        for day in (1, 2, last - 1, last):
            for kind, code in TYPES:
                inc = date(year, m, day)
                yield kind, code, inc, inc + timedelta(days=AGES[n % len(AGES)])
                n += 1


def test_the_calculator_and_the_nightly_run_agree_on_every_date():
    node = shutil.which("node")
    if not node:
        assert not os.environ.get("CI"), "CI must have Node, or nobody compares the two"
        pytest.skip("Node is not installed")
    rules = deadlines.load_rules()
    asked = list(cases())
    script = NODE % (ROOT / "services" / "src" / "util" / "deadlines.js").as_uri()
    r = subprocess.run([node, "--input-type=module", "-e", script], capture_output=True, timeout=60,
                       input=json.dumps({"rules": rules, "cases": [[k, c, i.isoformat(), a.isoformat()] for k, c, i, a in asked]}).encode())
    assert r.returncode == 0, r.stderr.decode()
    answers = json.loads(r.stdout)
    assert len(answers) == len(asked) == 1080
    seen = set()
    for (kind, code, inc, as_of), theirs in zip(asked, answers, strict=True):
        ours = [d.to_doc() for d in deadlines.calendar_for(kind, code, inc, as_of, rules)]
        assert theirs == ours, f"{kind} {code} incorporated {inc}, asked on {as_of}"
        seen |= {d["status"] for d in ours}
    assert seen == {"due_soon", "upcoming", "was_due", "conditional", "advisory"}, "the cases reach every status"


def test_the_rules_say_from_which_day_they_hold():
    rules = deadlines.load_rules()
    first = date.fromisoformat(rules["covers"]["incorporated_from"])
    # the first tax year must be one the rules' income-tax dates were checked for (2025-26 onwards)
    assert deadlines.anchors("company", first)["first_tax_year_end"] == date(2026, 3, 31)
    assert deadlines.anchors("company", first - timedelta(days=1))["first_tax_year_end"] == date(2025, 3, 31)


def test_a_question_for_the_ca_is_never_text_a_founder_reads():
    rules = deadlines.load_rules()
    for r in rules["rules"] + rules["overrides"]:
        if "open_for_ca" in r:
            assert r["open_for_ca"].strip().endswith((".", "?")), r["id"]
        shown = " ".join(str(v) for k, v in r.items() if k not in ("open_for_ca", "verified_against", "change_note", "why"))
        assert "October review" not in shown and "CA to confirm" not in shown and "the CA should" not in shown, r["id"]
