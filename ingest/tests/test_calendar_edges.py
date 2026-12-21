"""The engine goes live across a year end, in IST (UTC+05:30). The 05:00 IST nightly on 1 January runs at
23:30 UTC on 31 December, so every month and day must be the Indian one. These tests pin the edges."""
from datetime import date, datetime, timezone

from leadengine.enrich.caps import period
from leadengine.need import deadlines, fit, leads
from leadengine.util import ist_month

UTC = timezone.utc


def test_ist_month_turns_at_ist_midnight_not_utc():
    assert ist_month(datetime(2026, 12, 31, 18, 29, tzinfo=UTC)) == "2026-12"    # 23:59 IST on 31 Dec
    assert ist_month(datetime(2026, 12, 31, 18, 30, tzinfo=UTC)) == "2027-01"    # 00:00 IST on 1 Jan
    assert ist_month(datetime(2026, 12, 31, 23, 30, tzinfo=UTC)) == "2027-01"    # the 05:00 IST nightly


def test_previous_month_crosses_the_year():
    assert leads.previous_month("2027-01") == "2026-12"
    assert leads.previous_month("2026-03") == "2026-02"
    assert leads.previous_month("2026-10") == "2026-09"


def test_vendor_caps_reset_on_the_indian_day_and_month():
    nightly = datetime(2026, 12, 31, 23, 30, tzinfo=UTC)                         # 05:00 IST, 1 Jan
    assert period("monthly", nightly) == "2027-01"
    assert period("daily", nightly) == "2027-01-01"
    assert period("daily", datetime(2026, 12, 31, 18, 29, tzinfo=UTC)) == "2026-12-31"
    assert period("monthly", datetime(2027, 1, 1, 0, 0)) == "2027-01"            # naive is read as UTC


def test_calendar_months_at_month_and_year_ends():
    assert deadlines.add_months(date(2026, 12, 31), 2) == date(2027, 2, 28)
    assert deadlines.add_months(date(2027, 12, 31), 2) == date(2028, 2, 29)        # 2028 is a leap year
    assert deadlines.add_months(date(2026, 11, 30), 3) == date(2027, 2, 28)
    assert deadlines.add_months(date(2026, 1, 31), 12) == date(2027, 1, 31)


def test_first_financial_year_around_the_new_year():
    # Companies Act s.2(41): incorporated on or after 1 January -> 31 March of the next year
    assert deadlines.anchors("company", date(2026, 12, 30))["company_first_fy_end"] == date(2027, 3, 31)
    assert deadlines.anchors("company", date(2027, 1, 2))["company_first_fy_end"] == date(2028, 3, 31)
    assert deadlines.anchors("company", date(2027, 3, 31))["company_first_fy_end"] == date(2028, 3, 31)


def test_december_company_gets_a_sane_calendar_in_january():
    items = deadlines.calendar_for("company", "PTC", date(2026, 12, 20), as_of=date(2027, 1, 1))
    assert items, "a new company always has first-year deadlines"
    dated = [i for i in items if i.due]
    assert dated, "some deadlines have dates"
    assert all(i.due >= date(2026, 12, 20) for i in dated), "nothing falls due before incorporation"
    assert all(i.due.year in (2026, 2027, 2028) for i in dated)


def _company(i, cohort="2026-12", nic="62099"):
    """The same shape as test_need._company (the collection validator checks it)."""
    cin = f"U{nic}UP2026PTC{200000 + i:06d}"
    now = datetime.now(timezone.utc)
    return {"_id": cin, "kind": "company", "state": "UP", "name": f"YEAREND {i} TECHNOLOGIES PRIVATE LIMITED",
            "ids": {"cin": cin}, "cohort": cohort, "sources": ["mca_monthly"], "first_seen_at": now, "updated_at": now,
            "schema_version": 2, "former_names": [],
            "attrs": {"incorporation_date": {"value": f"{cohort}-15", "source": "mca_monthly", "seen_at": now},
                      "nic_code": {"value": nic, "source": "mca_monthly", "seen_at": now},
                      "listing": {"value": "unlisted", "source": "mca_monthly", "seen_at": now}}}


def test_january_shortlist_draws_on_decembers_companies(db):
    db.companies.insert_many([_company(i) for i in range(30)] + [_company(100 + i, cohort="2026-11") for i in range(5)])
    one_theme = fit.load_config() | {"shortlist_theme_cap_pct": None}
    r = leads.run(db, month="2027-01", as_of=date(2027, 1, 1), shortlist_size=10, holdout_pct=10,
                  cfg=one_theme, env={"HOLDOUT_SALT": "year-end"}, log=lambda m: None)
    assert r["shortlisted"] == 10
    short = list(db.leads.find({"shortlist.month": "2027-01"}))
    assert short and all(l["cohort"] == "2026-12" for l in short), "January's list is December's cohort"
