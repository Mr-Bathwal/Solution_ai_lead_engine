"""Company websites and the contacts they publish (design 7.1, 7.3): found through a search API,
confirmed by name, searched again at day 7, 30 and 90; role addresses only, never a person's."""
from datetime import datetime, timedelta, timezone

import pytest
import requests

from leadengine.enrich import cache
from leadengine.enrich.websites import MAX_SEARCH_FAILURES, Websites, about_in, contacts_in, domain_fits, page_names_company
from leadengine.net.fetcher import BudgetExhausted, Disallowed, FetchResult, Unreachable

NOW = datetime(2026, 11, 16, 6, 0, tzinfo=timezone.utc)
MONTH = "2026-11"
CAPS = {"monthly": {"web_searches": 1000}}


class Search:
    provider = "test"

    def __init__(self, results):
        self.results, self.queries = results, []

    def search(self, q):
        self.queries.append(q)
        return self.results.get(q, [])


class Fetcher:
    """Pages by URL; a URL mapped to Disallowed is refused as robots.txt would."""

    def __init__(self, pages):
        self.pages, self.asked = pages, []

    def get(self, url):
        self.asked.append(url)
        page = self.pages.get(url)
        if page is Disallowed:
            raise Disallowed(url)
        status, html = page if page else (404, "")
        return FetchResult(url, url, status, html.encode(), "text/html", NOW, 0.1)


def _company(db, cin, name, district="Lucknow", **attrs):
    db.companies.insert_one({"_id": cin, "kind": "company", "state": "UP", "name": name, "ids": {"cin": cin, "uplc": [], "domain": None},
                             "attrs": {"registered_district": {"value": district, "source": "infyner", "seen_at": NOW}, **attrs},
                             "sources": ["mca_monthly"], "first_seen_at": NOW, "updated_at": NOW, "schema_version": 2, "cohort": "2026-10", "former_names": []})
    db.leads.insert_one({"company_id": cin, "stage": "shortlisted", "holdout": False, "eligible": True, "cohort": "2026-10",
                         "shortlist": {"month": MONTH, "rank": 1}, "created_at": NOW, "updated_at": NOW})


GOMTI = "U10799UP2026PTC200001"
HOME = "<html><head><title>Gomti Agro Foods</title></head><body><h1>Gomti Agro Foods Pvt Ltd</h1><a href='/contact-us'>Contact us</a></body></html>"
CONTACT = ("<html><body><p>Write to info@gomtiagro.in or rahul.verma@gomtiagro.in, or our agency hello@agency.in.</p>"
           "<a href='mailto:sales@gomtiagro.in?subject=Hi'>Sales</a><form><input type='email' name='e'><textarea></textarea></form></body></html>")


def test_a_site_is_taken_only_when_its_domain_and_home_page_name_the_company(db):
    assert domain_fits("gomtiagro.in", "GOMTI AGRO FOODS PRIVATE LIMITED")
    assert not domain_fits("agrofoods.in", "GOMTI AGRO FOODS PRIVATE LIMITED"), "only generic words in common"
    assert page_names_company("<p>CIN U10799UP2026PTC200001</p>", "ANY NAME PRIVATE LIMITED", GOMTI)
    assert not page_names_company("<p>Gomti Traders</p>", "GOMTI AGRO FOODS PRIVATE LIMITED", GOMTI)
    _company(db, GOMTI, "GOMTI AGRO FOODS PRIVATE LIMITED")
    q = '"GOMTI AGRO FOODS" Lucknow'
    search = Search({q: [{"url": "https://www.zaubacorp.com/company/GOMTI-AGRO"}, {"url": "https://gomtitraders.in/"},
                         {"url": "https://www.gomtiagro.in/about"}]})
    fetcher = Fetcher({"https://gomtitraders.in/": (200, "<p>Gomti Traders</p>"), "https://gomtiagro.in/": (200, HOME),
                       "https://gomtiagro.in/contact-us": (200, CONTACT)})
    stats = Websites(db, None, CAPS, fetcher=fetcher, search=search, log=lambda *_: None, clock=lambda: NOW).run(MONTH)
    assert search.queries == [q]
    assert "https://www.zaubacorp.com/company/GOMTI-AGRO" not in fetcher.asked, "a directory is never taken for the company's site"
    c = db.companies.find_one({"_id": GOMTI})
    assert c["attrs"]["website"]["value"] == "https://gomtiagro.in" and c["attrs"]["website"]["source"] == "web_discovery"
    assert c["ids"]["domain"] == "gomtiagro.in"
    # and the contacts step read the site the same night
    assert c["attrs"]["website_email"]["value"] == "info@gomtiagro.in"
    assert c["attrs"]["website_email"]["ref"]["legal_basis"] == "published_by_company"
    assert c["attrs"]["contact_form"]["value"] == "https://gomtiagro.in/contact-us"
    assert "rahul.verma@gomtiagro.in" not in str(c), "a person's address is never kept"
    assert stats["websites_found"] == 1 and stats["emails_found"] == 1


def test_contacts_keep_role_addresses_on_the_companys_own_domain_only():
    found = contacts_in(CONTACT, "https://gomtiagro.in/contact-us", "gomtiagro.in")
    assert found["emails"] == ["info@gomtiagro.in", "sales@gomtiagro.in"]
    assert found["form"] is True
    links = contacts_in(HOME, "https://gomtiagro.in/", "gomtiagro.in")["links"]
    assert links == ["https://gomtiagro.in/contact-us"]


def test_a_company_not_found_is_searched_again_at_day_7_30_and_90_then_no_more(db):
    _company(db, GOMTI, "GOMTI AGRO FOODS PRIVATE LIMITED")
    search = Search({})
    t = [NOW]
    w = lambda: Websites(db, None, CAPS, fetcher=Fetcher({}), search=search, log=lambda *_: None, clock=lambda: t[0])
    w().run(MONTH)
    w().run(MONTH)
    assert len(search.queries) == 1, "not twice the same day"
    rec = cache.get(db, "web", "website", GOMTI, t[0])
    assert (rec["expires_at"].replace(tzinfo=timezone.utc) - NOW).days == 120, "kept past the last retry"
    for day, expected in [(6, 1), (7, 2), (20, 2), (30, 3), (89, 3), (90, 4), (120, 4)]:
        t[0] = NOW + timedelta(days=day)
        if day == 120:
            # past the record's life: still never a fifth search, because the fourth is the last
            cache.put(db, "web", "website", GOMTI, status="not_found", result={"attempts": [NOW.isoformat()] * 4}, now=t[0], ttl_days=120)
        # the nightly runs with the month of its own day (day 30 is December, day 90 is February):
        # a November shortlist is still searched again in those months
        w().run(t[0].strftime("%Y-%m"))
        assert len(search.queries) == expected, (day, search.queries)
    # after the live months a company is no longer a target at all
    assert Websites(db, None, CAPS, fetcher=Fetcher({}), search=search, log=lambda *_: None,
                    clock=lambda: NOW + timedelta(days=200))._shortlisted("2027-06") == []


def test_no_guessing_robots_and_caps_are_respected_and_no_provider_means_contacts_only(db):
    _company(db, GOMTI, "GOMTI AGRO FOODS PRIVATE LIMITED")
    _company(db, "U62099UP2026PTC200002", "SARNATH LEARNING PRIVATE LIMITED", website={"value": "https://sarnathlearning.in", "source": "startinup", "seen_at": NOW})
    db.companies.update_one({"_id": "U62099UP2026PTC200002"}, {"$set": {"ids.domain": "sarnathlearning.in"}})
    q = '"GOMTI AGRO FOODS" Lucknow'
    fetcher = Fetcher({"https://gomtiagro.in/": Disallowed, "https://sarnathlearning.in/": (200, "<p>Write to contact@sarnathlearning.in</p>")})
    Websites(db, None, CAPS, fetcher=fetcher, search=Search({q: [{"url": "https://gomtiagro.in/"}]}), log=lambda *_: None, clock=lambda: NOW).run(MONTH)
    assert "website" not in db.companies.find_one({"_id": GOMTI})["attrs"], "robots.txt said no: nothing is guessed"
    assert db.companies.find_one({"_id": "U62099UP2026PTC200002"})["attrs"]["website_email"]["value"] == "contact@sarnathlearning.in"
    # no search provider: the search is skipped and said so; a website from a portal is still read for contacts
    db.companies.update_one({"_id": "U62099UP2026PTC200002"}, {"$unset": {"attrs.website_email": ""}})
    db.enrichment_cache.delete_many({})
    stats = Websites(db, None, CAPS, fetcher=fetcher, search=None, log=lambda *_: None, clock=lambda: NOW).run(MONTH)
    assert stats["search_skipped_not_configured"] == 1 and stats["emails_found"] == 1
    # a cap of two searches a month, one already spent above: one more company is searched, the other waits
    _company(db, "U62099UP2026PTC200003", "KASHI CRAFTS PRIVATE LIMITED")
    db.enrichment_cache.delete_many({})
    s = Search({})
    stats = Websites(db, None, {"monthly": {"web_searches": 2}}, fetcher=Fetcher({}), search=s, log=lambda *_: None, clock=lambda: NOW).run(MONTH)
    assert len(s.queries) == 1 and stats["search_stopped_cap"] == 1


def test_initials_and_honorifics_fit_but_site_builders_never_count():
    # a name that starts with initials, or with an honorific the domain leaves out
    assert domain_fits("vnagro.in", "VN AGRO PRIVATE LIMITED")
    assert domain_fits("skfoods.com", "S.K. FOODS PRIVATE LIMITED")
    assert domain_fits("ramagro.in", "SHRI RAM AGRO PRIVATE LIMITED")
    assert not domain_fits("vnx.in", "VN AGRO PRIVATE LIMITED"), "initials alone are not enough"
    assert not domain_fits("ramagro.in", "SITA RAM AGRO PRIVATE LIMITED"), "only an honorific may be left out"
    # a subdomain of a free site builder belongs to the builder, not the company
    from leadengine.web import company_domain
    for url in ("https://vezras.weebly.com/", "https://vezras.myshopify.com", "https://vezras.netlify.app"):
        assert company_domain(url) is None, url


def test_a_changed_last_vowel_is_another_name_not_a_slip():
    from leadengine.names import typo_of
    assert not typo_of("hiranyo", "hiranya")
    assert typo_of("motors", "moors") and typo_of("yagnawealthh", "yagnawealth")


def test_a_directory_domain_stored_earlier_is_never_crawled_for_addresses(db):
    # stored before the directory list grew: the contacts step must still not collect the directory's support desk
    _company(db, GOMTI, "GOMTI AGRO FOODS PRIVATE LIMITED")
    db.companies.update_one({"_id": GOMTI}, {"$set": {"ids.domain": "tofler.in"}})
    fetcher = Fetcher({"https://tofler.in/": (200, "<p>Write to support@tofler.in</p>")})
    stats = Websites(db, None, CAPS, fetcher=fetcher, search=None, log=lambda *_: None, clock=lambda: NOW).run(MONTH)
    assert fetcher.asked == [] and stats["contacts_skipped_shared_domain"] == 1
    assert "website_email" not in db.companies.find_one({"_id": GOMTI})["attrs"]
    # an address collected from that directory before is removed, with its contact form, and never used
    db.companies.update_one({"_id": GOMTI}, {"$set": {
        "attrs.website_email": {"value": "support@tofler.in", "source": "company_website", "seen_at": NOW,
                                "ref": {"domain": "tofler.in", "legal_basis": "published_by_company"}},
        "attrs.contact_form": {"value": "https://tofler.in/contact", "source": "company_website", "seen_at": NOW}}})
    cache.put(db, "web", "contacts", GOMTI, status="found", result={"email": True}, kind="contact", now=NOW)
    stats = Websites(db, None, CAPS, fetcher=fetcher, search=None, log=lambda *_: None, clock=lambda: NOW).run(MONTH)
    attrs = db.companies.find_one({"_id": GOMTI})["attrs"]
    assert stats["shared_addresses_dropped"] == 1 and "website_email" not in attrs and "contact_form" not in attrs
    assert cache.get(db, "web", "contacts", GOMTI, NOW) is None


def test_a_found_site_is_recorded_as_the_companys_domain_too(db):
    _company(db, GOMTI, "GOMTI AGRO FOODS PRIVATE LIMITED")
    q = '"GOMTI AGRO FOODS" Lucknow'
    fetcher = Fetcher({"https://gomtiagro.in/": (200, HOME)})
    Websites(db, None, CAPS, fetcher=fetcher, search=Search({q: [{"url": "https://gomtiagro.in/"}]}), log=lambda *_: None, clock=lambda: NOW).run(MONTH)
    c = db.companies.find_one({"_id": GOMTI})
    assert c["ids"]["domain"] == "gomtiagro.in" and c["attrs"]["domain"]["source"] == "web_discovery"


class Refusing:
    """A search provider that answers every search with this HTTP status, or no answer at all."""
    provider = "google_cse"

    def __init__(self, status=None):
        self.status, self.asked = status, 0

    def search(self, q):
        self.asked += 1
        url = "https://www.googleapis.com/customsearch/v1?key=AIzaSyFAKE-SECRET&q=x"
        if self.status is None:
            raise requests.ConnectionError(f"Max retries exceeded with url: {url}")
        r = requests.Response()
        r.status_code, r.url = self.status, url
        r.raise_for_status()


@pytest.mark.parametrize("status,asked,stat", [(403, 1, "search_refused"), (401, 1, "search_refused"), (429, 1, "search_stopped_quota"),
                                               (None, MAX_SEARCH_FAILURES, "search_unavailable")])
def test_a_provider_that_refuses_or_is_down_is_not_asked_again_that_night(db, status, asked, stat):
    for i in range(8):
        _company(db, f"U10799UP2026PTC30000{i}", f"GOMTI{i} FOODS PRIVATE LIMITED")
    log, search = [], Refusing(status)
    stats = Websites(db, None, CAPS, fetcher=Fetcher({}), search=search, log=log.append, clock=lambda: NOW).run(MONTH)
    assert search.asked == asked and stats[stat] == 1
    assert db.usage.find_one({"meter": "web.search"})["count"] == asked, "the month's cap is not spent on refusals"
    assert db.enrichment_cache.count_documents({"op": "website"}) == 0, "no company is marked as searched"
    assert "SECRET" not in " ".join(log), "the key travels in the URL, so the error's text is never logged"


@pytest.mark.parametrize("trouble,passing", [(requests.ConnectionError("no network"), True), (Unreachable("robots.txt unreachable"), True),
                                             (503, True), (404, False), (Disallowed("robots.txt"), False)])
def test_a_site_that_could_not_be_reached_is_read_again_tomorrow(db, trouble, passing):
    _company(db, GOMTI, "GOMTI AGRO FOODS PRIVATE LIMITED")
    db.companies.update_one({"_id": GOMTI}, {"$set": {"ids.domain": "gomtiagro.in"}})

    class Troubled(Fetcher):
        def get(self, url):
            if isinstance(trouble, int):
                return FetchResult(url, url, trouble, b"", "text/html", NOW, 0.1)
            raise trouble

    run = lambda fetcher, days: Websites(db, None, CAPS, fetcher=fetcher, search=None, log=lambda *_: None,  # noqa: E731
                                         clock=lambda: NOW + timedelta(days=days)).run(MONTH)
    run(Troubled({}), 0)
    assert cache.get(db, "web", "contacts", GOMTI, NOW)["status"] == ("error" if passing else "not_found")
    again = run(Fetcher({"https://gomtiagro.in/": (200, HOME), "https://gomtiagro.in/contact-us": (200, CONTACT)}), 0.99)
    assert (again.get("emails_found") == 1) is passing


def test_a_used_up_request_budget_leaves_the_rest_for_tomorrow(db):
    for i, cin in enumerate((GOMTI, "U10799UP2026PTC200009")):
        _company(db, cin, f"GOMTI{i} FOODS PRIVATE LIMITED")
        db.companies.update_one({"_id": cin}, {"$set": {"ids.domain": f"gomti{i}.in"}})

    class Spent(Fetcher):
        def get(self, url):
            raise BudgetExhausted("request budget used up")

    stats = Websites(db, None, CAPS, fetcher=Spent({}), search=None, log=lambda *_: None, clock=lambda: NOW).run(MONTH)
    assert stats["contacts_stopped_budget"] == 1 and db.enrichment_cache.count_documents({}) == 0


ABOUT = ("<html><head><title>Gomti Agro Foods | Millet mixes from Lucknow</title><meta name='description' content='Ready-to-cook millet mixes and spice blends. "
         "Call 98765 43210 or write to rahul.verma@gomtiagro.in'></head><body><h1>Gomti Agro Foods Pvt Ltd</h1></body></html>")


def test_what_a_site_says_the_company_does_is_kept_without_addresses_or_numbers(db):
    about = about_in(ABOUT)
    assert "Ready-to-cook millet mixes and spice blends" in about and about.startswith("Gomti Agro Foods | Millet mixes from Lucknow")
    assert "98765" not in about and "rahul.verma" not in about
    assert about_in("<title>Home</title>") is None, "next to nothing is nothing"
    assert len(about_in(f"<title>{'Millet mixes ' * 200}</title>")) <= 600

    _company(db, GOMTI, "GOMTI AGRO FOODS PRIVATE LIMITED", website={"value": "https://gomtiagro.in", "source": "web_discovery", "seen_at": NOW})
    db.companies.update_one({"_id": GOMTI}, {"$set": {"ids.domain": "gomtiagro.in"}})
    fetcher = Fetcher({"https://gomtiagro.in/": (200, ABOUT)})
    stats = Websites(db, None, CAPS, fetcher=fetcher, search=None, log=lambda *_: None, clock=lambda: NOW).run(MONTH)
    kept = db.companies.find_one({"_id": GOMTI})["attrs"]["website_about"]
    assert kept["value"] == about and kept["ref"] == {"domain": "gomtiagro.in"} and stats["about_found"] == 1
