"""A founder's name erased from portal records: stored team lists, profile pages, and later crawls."""
from datetime import datetime, timezone

import pytest
from conftest import restricted_login

from leadengine.enrich import cache
from leadengine.enrich.infyner import VendorAnswer
from leadengine.enrich.waterfall import Waterfall, _keep_raw
from leadengine.erasure import ErasedNames, erase_name, normalize_person
from leadengine.pipeline import run_source
from leadengine.rawstore import FileRawStore
from leadengine.records import Record
from leadengine.sink import MongoSink

SECRET = "k" * 64
QUIET = dict(log=lambda m: None)


class Profiles:
    """A profile crawl: each startup's page is stored (personal) and its team kept in the record."""
    name = "startinup"

    def __init__(self, teams):
        self.teams = teams

    def collect(self, ctx):
        for uplc, team in self.teams.items():
            page = f"<h1>{uplc}</h1>" + "".join(f"<p>{t}</p>" for t in team)
            ref = ctx.rawstore.put(page.encode(), source="startinup", url=f"https://startinup.up.gov.in/{uplc}",
                                   content_type="text/html", personal=True)
            yield Record("startinup", uplc, {"startup_name": uplc, "team": [{"name": t, "role": "Founder"} for t in team]},
                         "published_by_company", raw_ref=ref, personal_fields=("team",))


def _team(db, uplc):
    rec = MongoSink(db).current("startinup")
    return next([t["name"] for t in r["payload"]["team"]] for r in rec if r["natural_key"] == uplc)


def test_names_match_however_they_are_written():
    assert normalize_person("Dr. A.K.  Singh") == normalize_person("dr a k singh") == "dr a k singh"
    assert normalize_person("राम कुमार") == "राम कुमार", "vowel signs are part of the name"
    assert normalize_person("123 _ !") == ""


def test_an_erased_founder_is_removed_now_and_dropped_by_later_crawls(db, tmp_path):
    raw = FileRawStore(tmp_path / "raw")
    teams = {"UPLC_1": ["Asha Verma", "Ravi Gupta"], "UPLC_2": ["ASHA  VERMA"], "UPLC_3": ["Neha Rao"]}
    run_source(Profiles(teams), sink=MongoSink(db), rawstore=raw, **QUIET)
    pages = {d["natural_key"]: d["raw_ref"]["key"] for d in db.source_records.find()}

    dry = erase_name(db, raw, "asha verma", secret=SECRET)
    assert (dry["records"], dry["raw_pages"], dry["applied"]) == (2, 2, False)
    assert _team(db, "UPLC_1") == ["Asha Verma", "Ravi Gupta"], "a dry run changes nothing"

    done = erase_name(db, raw, "Asha Verma", secret=SECRET, apply=True, actor="cli:test")
    assert done["raw_removed"] == 2
    assert _team(db, "UPLC_1") == ["Ravi Gupta"] and _team(db, "UPLC_2") == [] and _team(db, "UPLC_3") == ["Neha Rao"]
    for uplc in ("UPLC_1", "UPLC_2"):
        with pytest.raises(FileNotFoundError):
            raw.get({"key": pages[uplc]})
    raw.get({"key": pages["UPLC_3"]})
    entry = db.suppressions.find_one({"kind": "name"})
    assert entry["value"] is None and "asha" not in str(entry).lower(), "only a keyed hash is kept"
    assert [d["detail"].get("done", False) for d in db.audit_log.find({"action": "erasure"})] == [False, True]

    # the portal still lists her: the next crawl drops her before anything is stored
    import os
    os.environ["CONTACT_KEY_SECRET"] = SECRET
    try:
        s = run_source(Profiles({"UPLC_1": ["Asha Verma", "Ravi Gupta", "Sunil Das"]}), sink=MongoSink(db), rawstore=raw, **QUIET)
    finally:
        del os.environ["CONTACT_KEY_SECRET"]
    assert s.stats["team_names_erased"] == 1 and _team(db, "UPLC_1") == ["Ravi Gupta", "Sunil Das"]
    rec = db.source_records.find_one({"natural_key": "UPLC_1", "payload.team.name": "Sunil Das"})
    assert rec["raw_ref"] is None, "the page naming her is not kept"
    left = list(raw.keys_under("startinup/"))
    assert left and all("Asha" not in raw.get({"key": k}).decode() for k in left)


def test_without_the_key_no_team_name_is_kept_once_any_was_erased(db):
    db.suppressions.insert_one({"_id": "name:" + "0" * 64, "kind": "name", "value": None, "reason": "erasure_request",
                                "created_at": __import__("datetime").datetime.now()})
    names = ErasedNames(db, secret="")
    assert names and names.erased("Anyone At All")
    assert not ErasedNames(db.client["empty_" + db.name]).erased("Anyone At All")


CIN = "U62099UP2026PTC400001"


def _director(db, raw, name="Asha Verma", din="01234567", contacts=(), cid=CIN):
    """A company whose bought profile names a director: in people, the cached answer and the raw answers."""
    now = datetime.now(timezone.utc)
    db.people.insert_one({"din": din, "name": name, "company_ids": [cid], "contacts": list(contacts), "created_at": now, "updated_at": now})
    answer = VendorAnswer("found", fields={"name": "GOMTI", "directors": [{"name": name.upper(), "din": din}, {"name": "Ravi Gupta", "din": "07654321"}]},
                          raw=f'{{"cin": "{cid}", "directors": ["{name}"]}}'.encode())
    cache.put(db, "infyner", "profile", cid, status="found", result={"fields": answer.fields, "items": [], "error": None},
              raw_ref={"key": _keep_raw(raw, answer, "profile", cid)})
    _keep_raw(raw, VendorAnswer("found", raw=f'{{"data": [{{"cin": "{cid}"}}]}}'.encode()), "search", "gomti|pvt ltd")
    raw.put(b"another company", source="vendor_infyner", url="infyner://profile/U62099UP2026PTC400002", redact=False)


def test_a_directors_name_is_erased_from_the_data_we_bought(db, tmp_path):
    raw = FileRawStore(tmp_path / "raw")
    _director(db, raw)
    dry = erase_name(db, raw, "asha verma", secret=SECRET)
    assert (dry["directors"], dry["vendor_answers"], dry["companies"]) == (1, 1, [CIN]) and db.people.count_documents({}) == 1
    done = erase_name(db, raw, "asha verma", secret=SECRET, apply=True)
    assert db.people.count_documents({}) == 0 and done["vendor_raw_removed"] == 2, "the profile, and the search that listed the company"
    left = db.enrichment_cache.find_one({"op": "profile"})
    assert [d["name"] for d in left["result"]["fields"]["directors"]] == ["Ravi Gupta"] and left["raw_ref"] is None
    assert len(list(raw.keys_under("vendor_infyner"))) == 1, "another company's answer stays"
    assert CIN not in str(list(db.audit_log.find())), "the log does not point at the person"


def test_someone_who_claimed_a_page_is_reported_not_deleted(db, tmp_path):
    raw = FileRawStore(tmp_path / "raw")
    _director(db, raw, contacts=[{"channel": "email", "address": "asha@gomti.in", "source": "company_page_claim", "legal_basis": "consent"}])
    done = erase_name(db, raw, "Asha Verma", secret=SECRET, apply=True)
    assert done["claimed_pages_by_this_name"] == 1 and "lead-engine erase" in done["note"] and db.people.count_documents({}) == 1
    assert done["vendor_raw_removed"] == 2, "the vendor's answers about the company still go"


def test_a_later_vendor_answer_does_not_bring_the_name_back(db, tmp_path, monkeypatch):
    raw = FileRawStore(tmp_path / "raw")
    erase_name(db, raw, "Asha Verma", secret=SECRET, apply=True)
    monkeypatch.setenv("CONTACT_KEY_SECRET", SECRET)
    now = datetime.now(timezone.utc)
    db.companies.insert_one({"_id": CIN, "kind": "company", "state": "UP", "name": "GOMTI PRIVATE LIMITED", "ids": {"cin": CIN}, "attrs": {},
                             "sources": ["mca_monthly"], "first_seen_at": now, "updated_at": now, "schema_version": 2, "former_names": []})
    db.leads.insert_one({"company_id": CIN, "stage": "shortlisted", "holdout": False, "eligible": True, "cohort": "2026-09",
                         "shortlist": {"month": "2026-10", "rank": 1}, "created_at": now, "updated_at": now})

    class Vendor:
        def profile(self, cid):
            return VendorAnswer("found", raw=b'{"directors": ["ASHA VERMA", "Ravi Gupta"]}', fields={
                "directors": [{"name": "ASHA VERMA", "din": "01234567"}, {"name": "Ravi Gupta", "din": "07654321"}]})

    w = Waterfall(db, raw, {"monthly": {"paid_profile_lookups": 5}, "daily": {"free_basic_lookups": 5}}, client=Vendor(), log=lambda m: None)
    out = w.run("2026-10", steps=("profile",))
    assert out["erased_directors_dropped"] == 1 and [p["name"] for p in db.people.find()] == ["Ravi Gupta"]
    assert "asha" not in str(db.enrichment_cache.find_one()).lower() and list(raw.keys_under("vendor_infyner")) == []


def test_a_login_that_may_not_erase_changes_nothing(tmp_path):
    """As in production: the application's login may only find and insert on source_records."""
    with restricted_login() as (admin, app):
        raw = FileRawStore(tmp_path / "raw")
        run_source(Profiles({"UPLC_1": ["Asha Verma"]}), sink=MongoSink(admin), rawstore=raw, **QUIET)
        with pytest.raises(PermissionError, match="nothing was erased"):
            erase_name(app, raw, "Asha Verma", secret=SECRET, apply=True)
        assert _team(admin, "UPLC_1") == ["Asha Verma"] and len(list(raw.keys_under("startinup"))) == 1
        assert admin.suppressions.count_documents({}) == admin.audit_log.count_documents({"action": "erasure"}) == 0
        assert erase_name(admin, raw, "Asha Verma", secret=SECRET, apply=True)["records"] == 1 and _team(admin, "UPLC_1") == []
