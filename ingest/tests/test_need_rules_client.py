"""The platform rules engine: an outage costs a few timeouts, not one per company."""
from datetime import date

import requests

from leadengine.need import schemes


class Down:
    def __init__(self):
        self.calls = 0

    def post(self, *a, **kw):
        self.calls += 1
        raise requests.ConnectTimeout("rules engine down")


def test_after_five_failures_in_a_row_the_night_uses_the_provisional_rules():
    c = schemes.PlatformRulesClient("https://rules.example", "k")
    c.session = Down()
    f = schemes.Facts(kind="company", type_code="PTC", incorporated=date(2026, 9, 1), as_of=date(2026, 10, 27))
    sources = [schemes.verdicts_for(f, client=c)[1] for _ in range(100)]
    assert set(sources) == {"provisional_rules"}
    assert c.session.calls == schemes.PlatformRulesClient.MAX_CONSECUTIVE_FAILURES == 5


class Answers:
    """The platform answers 200 with a body that is not {verdicts: [...]}."""

    def __init__(self, body):
        self.body = body

    def post(self, *a, **kw):
        body = self.body

        class R:
            def raise_for_status(self):
                pass

            def json(self):
                return body
        return R()


def test_an_answer_that_is_not_an_object_falls_back_instead_of_failing_the_night():
    f = schemes.Facts(kind="company", type_code="PTC", incorporated=date(2026, 9, 1), as_of=date(2026, 10, 27))
    for body in ([], "ok", None, {}, {"rules_version": "x"}, {"verdicts": "none"}, {"verdicts": []},
                 {"verdicts": ["eligible"]}, {"verdicts": [{"scheme_id": "x", "name": "X", "verdict": "maybe"}]},
                 {"verdicts": [{"scheme_id": "x", "verdict": "eligible"}]}, {"verdicts": [{"name": "X", "verdict": "eligible"}]}):
        c = schemes.PlatformRulesClient("https://rules.example", "k")
        c.session = Answers(body)
        verdicts, source = schemes.verdicts_for(f, client=c)
        assert source == "provisional_rules" and verdicts and c.failures == 1, body


def test_a_usable_verdict_is_kept_beside_one_that_is_not():
    f = schemes.Facts(kind="company", type_code="PTC", incorporated=date(2026, 9, 1), as_of=date(2026, 10, 27))
    c = schemes.PlatformRulesClient("https://rules.example", "k")
    c.session = Answers({"rules_version": "p1", "verdicts": [{"scheme_id": "sisfs", "name": "Seed Fund", "verdict": "not_eligible"}, {"verdict": "eligible"}]})
    verdicts, source = schemes.verdicts_for(f, client=c)
    assert source == "platform_rules_engine" and [v["scheme_id"] for v in verdicts] == ["sisfs"] and c.failures == 0
