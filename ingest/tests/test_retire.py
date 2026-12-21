"""Startups that left a portal: retired only after two complete crawls miss them, never in bulk, never deleted."""
from leadengine.pipeline import run_source
from leadengine.records import Record
from leadengine.sink import MongoSink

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
