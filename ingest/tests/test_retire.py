"""Startups that left a portal: retired only after two complete crawls miss them, never in bulk, never deleted."""
from leadengine.pipeline import run_source
from leadengine.records import Record
from leadengine.sink import MongoSink
from test_kb import loaded  # noqa: F401  (the KB fixture: four companies, six portal startups)

QUIET = dict(log=lambda m: None)


class Portal:
    """A portal listing `keys`; records are made during the run, as a real crawl makes them."""
    name = "upsm"
    complete_listing = True

    def __init__(self, keys, partial=False, truncated=False, name=None):
        self.keys, self.partial, self.truncated = list(keys), partial, truncated
        self.name = name or self.name

    def collect(self, ctx):
        if self.partial:
            ctx.stats["api_pages_failed"] += 1
        if self.truncated:
            ctx.stats["truncated"] = 1
        for k in self.keys:
            yield Record(self.name, k, {"startup_name": f"Startup {k}"}, "published_by_company")


def _keys(n):
    return [f"UPLC_{i:08d}" for i in range(1, n + 1)]


def _crawl(db, raw, keys, **kw):
    return run_source(Portal(keys, **kw), sink=MongoSink(db), rawstore=raw, **QUIET)


def _gone(db):
    return sorted(d["natural_key"] for d in db.source_state.find({"gone_since": {"$ne": None}}))


def test_retired_only_after_two_complete_crawls_miss_it(db, raw):
    every = _keys(40)
    _crawl(db, raw, every)
    s = _crawl(db, raw, every[1:])                       # first miss
    assert s.stats["retired"] == 0 and _gone(db) == []
    s = _crawl(db, raw, every[1:])                       # second miss in a row
    assert s.stats["retired"] == 1 and _gone(db) == [every[0]]
    run = db.ingest_runs.find_one({"_id": s.run_id})
    assert run["complete"] is True and run["stats"]["retired"] == 1
    assert any("retired 1 startups" in n for n in run["notes"])
    sink = MongoSink(db)
    assert len(list(sink.current("upsm"))) == 40, "nothing is deleted"
    assert every[0] not in {r["natural_key"] for r in sink.current("upsm", listed_only=True)}


def test_partial_and_truncated_crawls_never_count(db, raw):
    every = _keys(40)
    _crawl(db, raw, every)
    _crawl(db, raw, every[1:], partial=True)
    _crawl(db, raw, every[1:], truncated=True)
    _crawl(db, raw, every[1:])
    assert _gone(db) == [], "only one complete crawl has missed it"
    runs = {r["status"]: r["complete"] for r in db.ingest_runs.find()}
    assert runs["partial"] is False


def test_a_mass_disappearance_is_refused_and_explained(db, raw):
    every = _keys(40)
    _crawl(db, raw, every)
    _crawl(db, raw, every[3:])
    s = _crawl(db, raw, every[3:])                       # 3 of 40 missing: over 5%
    assert s.stats["retired"] == 0 and _gone(db) == []
    assert any("not retiring 3 of 40" in n for n in s.notes)


def test_a_startup_listed_again_comes_back(db, raw):
    every = _keys(40)
    _crawl(db, raw, every)
    _crawl(db, raw, every[1:])
    _crawl(db, raw, every[1:])
    assert _gone(db) == [every[0]]
    _crawl(db, raw, every)                               # listed again, re-read
    assert _gone(db) == []

    _crawl(db, raw, every[1:])
    _crawl(db, raw, every[1:])
    assert _gone(db) == [every[0]]

    class Lister(Portal):                                # listed again, seen but not re-read
        def collect(self, ctx):
            for k in self.keys:
                ctx.saw("upsm", k)
            return iter(())

    run_source(Lister(every), sink=MongoSink(db), rawstore=raw, **QUIET)
    assert _gone(db) == []


def test_sources_that_are_not_listings_never_retire(db, raw):
    class Backfill(Portal):
        complete_listing = False

    every = _keys(40)
    for keys in (every, every[1:], every[1:], every[1:]):
        run_source(Backfill(keys), sink=MongoSink(db), rawstore=raw, **QUIET)
    assert _gone(db) == []
    assert all(r["complete"] is False for r in db.ingest_runs.find())


def test_a_retired_startup_leaves_the_company_but_stays_on_its_page(db, raw, loaded):
    from leadengine.kb import build
    vezras, cin = "UPLC_00000001", "U62099UP2026PTC100001"
    build.build(db, raw, log=lambda m: None, use_splink=False)
    assert db.companies.find_one({"_id": cin})["ids"]["uplc"] == [vezras]

    db.source_state.update_one({"_id": f"startinup|{vezras}"}, {"$set": {"gone_since": db.source_state.find_one()["last_seen_at"]}})
    build.build(db, raw, log=lambda m: None, use_splink=False)
    c = db.companies.find_one({"_id": cin})
    assert c["ids"]["uplc"] == [] and c["ids"]["uplc_former"] == [vezras], "remembered as a former listing"
    assert "district" not in c["attrs"] and c["sources"] == ["mca_monthly"], "its portal facts are no longer used"
    assert db.entity_links.find_one({"_id": f"startup:{vezras}"}) is None

    db.source_state.update_one({"_id": f"startinup|{vezras}"}, {"$set": {"gone_since": None}})     # listed again
    build.build(db, raw, log=lambda m: None, use_splink=False)
    c = db.companies.find_one({"_id": cin})
    assert c["ids"]["uplc"] == [vezras] and c["ids"]["uplc_former"] == []


def test_a_reviewers_different_is_not_a_former_listing(db, raw, loaded):
    from datetime import datetime, timezone
    from leadengine.kb import build
    build.build(db, raw, log=lambda m: None, use_splink=False)
    db.match_reviews.insert_one({"_id": "startup:UPLC_00000001|U62099UP2026PTC100001", "entity_type": "startup",
                                 "entity_key": "UPLC_00000001", "company_id": "U62099UP2026PTC100001", "decision": "different",
                                 "decided_by": "reviewer@solutionai.in", "decided_at": datetime.now(timezone.utc), "source": "admin"})
    build.build(db, raw, log=lambda m: None, use_splink=False)
    ids = db.companies.find_one({"_id": "U62099UP2026PTC100001"})["ids"]
    assert ids["uplc"] == [] and not ids.get("uplc_former")


class Incubators:
    """An incubator run: the recognised table, and one incubator's portfolio listing `portfolio`."""
    name = "incubator"
    complete_listing = True
    portfolios = True

    def __init__(self, portfolio, profiles_failed=0):
        self.portfolio, self.profiles_failed = list(portfolio), profiles_failed

    def complete_listings(self, stats):
        from leadengine.sources.incubators import IncubatorSource
        return IncubatorSource.complete_listings(self, stats)

    def collect(self, ctx):
        if self.profiles_failed:
            ctx.stats["profiles_failed"] += self.profiles_failed
            ctx.stats["profiles_fetched"] += 100            # a few failures of many: the run is still "ok"
        yield Record("incubator", "inc:aicbimtech", {"name": "AIC BIMTECH"}, "published_by_company")
        for k in self.portfolio:
            yield Record("incubator_portfolio", f"inc:aicbimtech|{k}", {"incubator": "AIC BIMTECH", "uplc": k},
                         "published_by_company")


def test_a_startup_an_incubator_drops_loses_the_incubator_after_two_whole_runs(db, raw):
    every = _keys(30)
    sink = MongoSink(db)
    run = lambda keys, **kw: run_source(Incubators(keys, **kw), sink=sink, rawstore=raw, **QUIET)  # noqa: E731
    run(every)
    # a profile failed: the portfolio was not read whole, so its links never count as missed
    s = run(every[1:], profiles_failed=1)
    assert s.status == "ok" and db.ingest_runs.find_one({"_id": s.run_id})["complete_listings"] == ["incubator"]
    run(every[1:])
    assert _gone(db) == [], "one whole run is not two"
    s = run(every[1:])
    assert s.stats["retired"] == 1 and _gone(db) == [f"inc:aicbimtech|{every[0]}"]
    assert f"inc:aicbimtech|{every[0]}" not in {r["natural_key"] for r in sink.current("incubator_portfolio", listed_only=True)}
