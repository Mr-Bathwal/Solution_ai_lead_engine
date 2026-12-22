"""A founder's name erased from portal records: stored team lists, profile pages, and later crawls."""
import pytest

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
