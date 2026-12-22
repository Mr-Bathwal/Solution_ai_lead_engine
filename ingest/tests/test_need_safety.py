"""What the need engine must never do: give a company another type's legal dates, undo what happened while
it ran, trust an empty answer, or leave another business's address on a company (review of 22 Dec 2026)."""
from datetime import date, datetime, timezone

import pytest
from test_kb import loaded  # noqa: F401  (a fixture)
from test_kb_matching import C, _index
from test_need_review import _company

from leadengine.kb import build, match
from leadengine.need import deadlines, leads, schemes

D = date
QUIET = {"log": lambda m: None}
SALT = {"HOLDOUT_SALT": "safety"}


def cal(kind, tc, inc, as_of=None):
    return {d.id: d for d in deadlines.calendar_for(kind, tc, inc, as_of or inc)}


# ---- the right law for the company ----------------------------------------------------------------------

@pytest.mark.parametrize("name,expected", [
    ("GOMTI KISAN PRODUCER COMPANY LIMITED", "PRODUCER"), ("Gomti Farmers Producer Co. Ltd", "PRODUCER"),
    ("FRAM PRODUCT PRODUCERS PRIVATE LIMITED", "PTC"), ("GOMTI FILM PRODUCTION PRIVATE LIMITED", "PTC")])
def test_a_producer_company_is_known_by_its_name(name, expected):
    assert deadlines.rule_type("PTC", name) == expected


def test_other_types_keep_their_own_rules():
    assert deadlines.rule_type("NPL", "GOMTI PRODUCER COMPANY LIMITED") == "NPL" and deadlines.rule_type(None, None) is None


def test_a_producer_company_holds_its_first_agm_within_90_days():
    c = _company("U01100UP2026PTC100001", "2026-09-10", name="GOMTI KISAN PRODUCER COMPANY LIMITED")
    a = leads.assess(c, D(2026, 9, 20), leads.fit.load_config(), deadlines.load_rules(), schemes.load_rules())
    got = {d["id"]: d for d in a["needs"]["deadlines"]}
    assert got["first_agm_producer"]["due"] == "2026-12-09" and got["first_agm_producer"]["status"] == "upcoming"
    assert not {"first_agm", "adt_1", "aoc_4", "annual_return"} & set(got), "the ordinary company's meeting dates do not apply"
    assert got["producer_annual_filings"]["status"] == "conditional" and got["producer_annual_filings"]["due"] is None
    assert got["first_board_meeting"]["status"] == "conditional", "s.378V, not s.173(1)"
    assert {"first_auditor", "inc_20a", "share_certificates", "income_tax_return_company"} <= {k for k, d in got.items() if d["status"] in deadlines.FIRM}
    assert not a["reasons"], "it is still a company we contact"


def test_no_other_company_gets_the_producer_dates():
    for tc in ("PTC", "OPC", "PLC", "NPL"):
        assert not {"first_agm_producer", "producer_annual_filings"} & set(cal("company", tc, D(2026, 9, 10)))


@pytest.mark.parametrize("month", range(1, 13))
def test_an_llps_first_year_dates_are_firm_only_when_its_first_year_is_settled(month):
    c = cal("llp", None, D(2026, month, 10))
    settled = 4 <= month <= 9
    for rule in ("llp_form_8", "llp_form_11"):
        assert (c[rule].status != "conditional") == settled, (rule, month)
        assert c[rule].due and (settled or c[rule].note)
    assert c["llp_agreement"].status in deadlines.FIRM and c["income_tax_return_llp"].status in deadlines.FIRM


def test_a_public_company_is_not_offered_what_needs_startup_recognition():
    f = schemes.Facts(kind="company", type_code="PLC", incorporated=D(2026, 9, 1), as_of=D(2026, 10, 1))
    v = {x["scheme_id"]: x["verdict"] for x in schemes.evaluate(f)}
    assert {k for k, x in v.items() if x == "not_eligible"} == {
        "dpiit_recognition", "startup_tax_holiday", "sisfs", "up_startup_recognition", "up_sustenance_allowance", "up_prototype_grant",
        "up_seed_capital", "up_patent_quality_refund", "gem_startup_relaxations"}
    assert v["udyam_registration"] != "not_eligible"


def _verdicts(code, as_of=None):
    f = schemes.Facts(kind="company", type_code="PTC", incorporated=D(2026, 9, 1), as_of=as_of or D(2026, 12, 22), activity_code=code)
    return {x["scheme_id"]: x for x in schemes.evaluate(f)}


def test_a_plant_subsidy_is_open_only_to_the_activity_it_is_for():
    food, metal, software, unknown = (_verdicts(c) for c in ("10712", "25990", "62011", None))
    assert [v["up_food_processing_subsidy"]["verdict"] for v in (food, metal, software, unknown)] == [
        "check_required", "not_eligible", "not_eligible", "check_required"]
    assert [v["up_msme_capital_subsidy"]["verdict"] for v in (metal, software, unknown)] == ["check_required", "not_eligible", "check_required"]
    late = _verdicts("10712", as_of=D(2027, 9, 1))["up_food_processing_subsidy"]
    assert late["missing"] == ["whether the policy is still in force"], "after its last year the policy itself must be checked"


def test_a_trader_is_told_what_udyam_brings_a_trader():
    trader, maker = _verdicts("46900")["udyam_registration"], _verdicts("25990")["udyam_registration"]
    assert "priority-sector" in trader["benefit"] and trader["benefit"] != maker["benefit"]
    assert "45-day" in trader["reason"], "the payment protection is not for traders"


def test_the_activity_comes_from_the_company_and_goes_to_the_platform():
    c = _company("U10712UP2026PTC100001", "2026-09-10")
    c["attrs"]["nic_code"] = {"value": "10712", "source": "mca_monthly"}
    a = leads.assess(c, D(2026, 12, 22), leads.fit.load_config(), deadlines.load_rules(), schemes.load_rules())
    got = {s["scheme_id"]: s["verdict"] for s in a["needs"]["schemes"]}
    assert (got["up_food_processing_subsidy"], got["up_msme_capital_subsidy"]) == ("check_required", "check_required")
    assert schemes.Facts(kind="company", type_code="PTC", incorporated=None, as_of=D(2026, 12, 22), activity_code="10712").public()["activity_code"] == "10712"


# ---- what happens while the nightly runs ----------------------------------------------------------------

class During:
    """A database whose first write to `leads` finds that someone else has written in the meantime."""

    def __init__(self, db, change):
        self._db, self._change = db, change

    def __getattr__(self, name):
        return self if name == "leads" else getattr(self._db, name)

    def bulk_write(self, *a, **kw):
        if self._change:
            change, self._change = self._change, None
            change(self._db)
        return self._db.leads.bulk_write(*a, **kw)

    def find(self, *a, **kw):
        return self._db.leads.find(*a, **kw)


def test_a_claim_or_payment_during_the_run_is_never_undone(db):
    ids = [f"U62099UP2026PTC70000{i}" for i in range(4)]
    db.companies.insert_many([_company(i, "2026-09-15") for i in ids])
    leads.run(db, month="2026-11", cohorts=["2026-08"], as_of=D(2026, 10, 1), holdout_pct=0, env=SALT, **QUIET)
    assert {x["stage"] for x in db.leads.find()} == {"discovered"}
    moved = dict(zip(ids[:3], ("contacted", "claimed", "customer"), strict=True))

    def meanwhile(real):
        for cid, stage in moved.items():
            real.leads.update_one({"company_id": cid}, {"$set": {"stage": stage}})

    leads.run(During(db, meanwhile), month="2026-10", cohorts=["2026-09"], as_of=D(2026, 10, 3), holdout_pct=0, env=SALT, **QUIET)
    assert {x["company_id"]: x["stage"] for x in db.leads.find()} == moved | {ids[3]: "shortlisted"}


def test_an_older_cohort_never_takes_a_company_off_its_own_months_list(db):
    ids = [f"U62099UP2026PTC71000{i}" for i in range(3)]
    db.companies.insert_many([_company(i, "2026-09-15") for i in ids[:2]])
    leads.run(db, month="2026-10", as_of=D(2026, 10, 3), holdout_pct=0, env=SALT, **QUIET)
    db.companies.insert_one(_company(ids[2], "2026-09-20"))
    r = leads.run(db, month="2026-11", cohorts=["2026-09"], as_of=D(2026, 11, 3), shortlist_size=2, holdout_pct=0, env=SALT, **QUIET)
    months = {x["company_id"]: x["shortlist"]["month"] for x in db.leads.find()}
    assert months == {ids[0]: "2026-10", ids[1]: "2026-10", ids[2]: "2026-11"} and r["shortlisted"] == 1


# ---- the CA's signature and the platform's rules engine -------------------------------------------------

class Platform:
    available, failures = True, 0

    def __init__(self, up):
        self.up = up

    def verdicts(self, f):
        if not self.up:
            raise ValueError("maintenance")
        return [{"scheme_id": "sisfs", "name": "Seed Fund", "verdict": "check_required", "rules_version": "p1"}]


def test_a_night_without_the_platform_does_not_withdraw_the_dates_a_ca_signed():
    c = _company("U62099UP2026PTC720001", "2026-09-10")
    dates, ours = deadlines.load_rules() | {"confirmed_by": "CA"}, schemes.load_rules() | {"confirmed_by": None}
    up, down = (leads.assess(c, D(2026, 9, 20), leads.fit.load_config(), dates, ours, Platform(u))["needs"] for u in (True, False))
    flags = ("deadlines_confirmed", "schemes_confirmed", "rules_confirmed")
    assert [up[k] for k in flags] == [True, True, True]
    assert [down[k] for k in flags] == [True, False, False], "reminders go on; a first email, which names schemes, waits"


def test_signing_the_rules_lets_the_engine_go_on(db, signed):
    db.companies.insert_one(_company("U62099UP2026PTC730001", "2026-09-15"))
    leads.run(db, month="2026-10", as_of=D(2026, 10, 3), holdout_pct=0, env=SALT, **QUIET)
    lead = db.leads.find_one()
    assert lead["needs"]["rules_confirmed"] is True and lead["next_action"]["type"] == "enrich_full_profile"


# ---- another business's address or name -----------------------------------------------------------------

def _reject(db, uplc, cid):
    db.match_reviews.insert_one({"_id": f"startup:{uplc}|{cid}", "entity_type": "startup", "entity_key": uplc, "company_id": cid,
                                 "decision": "different", "decided_by": "reviewer@solutionai.in",
                                 "decided_at": datetime.now(timezone.utc), "source": "admin"})


@pytest.mark.parametrize("erased", [False, True])
def test_unlinking_a_startup_takes_its_sites_address_away(db, raw, loaded, erased):  # noqa: F811
    cid, now = "U62099UP2026PTC100001", datetime.now(timezone.utc)
    build.build(db, raw, use_splink=False, **QUIET)
    mail = {"value": None if erased else "info@vezras.in", "source": "company_website", "ref": {"domain": "vezras.in"}, "seen_at": now}
    if erased:
        mail["erased_at"] = now
    db.companies.update_one({"_id": cid}, {"$set": {"attrs.website_email": mail, "attrs.contact_form": {
        "value": "https://www.vezras.in/contact", "source": "company_website", "seen_at": now}}})
    db.companies.update_one({"_id": cid}, {"$set": {"attrs.website_about": {"value": "Vezras builds software for shops.", "source": "company_website",
                                                                            "ref": {"domain": "vezras.in"}, "seen_at": now}}})
    db.enrichment_cache.insert_one({"_id": f"web:contacts:{cid}", "provider": "web", "op": "contacts", "key": cid, "status": "found",
                                    "result": {}, "fetched_at": now, "expires_at": now})
    build.build(db, raw, use_splink=False, **QUIET)
    kept = db.companies.find_one({"_id": cid})["attrs"]
    assert {"website_email", "contact_form", "website_about"} <= set(kept), "the site is still this company's"

    _reject(db, "UPLC_00000001", cid)
    build.build(db, raw, use_splink=False, **QUIET)
    c = db.companies.find_one({"_id": cid})
    assert c["ids"]["domain"] is None and "contact_form" not in c["attrs"] and "website_about" not in c["attrs"], "another company's words are not kept"
    assert ("website_email" in c["attrs"]) == erased, "the mark that an address was erased always stays"
    assert db.enrichment_cache.find_one({"_id": f"web:contacts:{cid}"}) is None, "the right site is read once it is known"


def test_a_public_company_ending_in_the_initial_p_is_not_a_private_one():
    plc = C("U62099UP2026PLC000001", "GOMTI P LIMITED")
    assert (plc.form, plc.clean) == ("ltd", "gomti p")
    assert C("U62099UP2026PLC000002", "GOMTI LIMITED").form == "ltd"
    ptc = C("U62099UP2026PTC000003", "GOMTI (P) LIMITED")
    assert (ptc.form, ptc.clean) == ("pvt ltd", "gomti")


def test_a_bare_brand_name_gives_way_to_the_startup_that_wrote_the_name_in_full():
    c = C("U62099UP2026PTC000008", "NEXORA PRIVATE LIMITED")
    idx = _index(c)
    bare = match.Decision("BARE", "linked", c.id, "exact_name", 1.0, evidence={"form_in_name": False})
    full = match.Decision("FULL", "linked", c.id, "exact_name", 1.0, evidence={"form_in_name": True})
    assert match.one_to_one({"BARE": bare, "FULL": full}, idx) == 1
    assert (bare.status, full.status) == ("review", "linked") and bare.evidence["also_claimed_by"] == ["FULL"]
    alone = match.Decision("BARE", "linked", c.id, "exact_name", 1.0, evidence={"form_in_name": False})
    assert match.one_to_one({"BARE": alone}, idx) == 0 and alone.status == "linked"
