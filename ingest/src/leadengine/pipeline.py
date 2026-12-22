"""Runs one source end to end and records the run."""
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone

from .net.fetcher import BudgetExhausted, PoliteFetcher
from .records import RunContext
from .sink import MongoSink, new_run_id

# A run with any of these did not read the whole listing: it is "partial", and retires nothing.
LISTING_MARKERS = ("unavailable", "api_pages_failed", "directory_pages_failed", "portfolio_unparsed")
# A run with any of these read everything but could not make sense of part of it: "partial", for a person to look.
DATA_MARKERS = ("dates_unread",)
PARTIAL_MARKERS = (*LISTING_MARKERS, *DATA_MARKERS, "profiles_failed")
# Profile pages are details of startups the listing already named. A few that always fail (a broken
# page on the portal) must not mark every weekly run partial for ever, nor stop retirement, which
# depends on the listing alone; many failures (a profile host down) still make the run partial.
PROFILE_FAILURES_PARTIAL = (10, 0.05)          # at least this many, or this share of the profiles tried


def is_partial(stats: dict) -> bool:
    if any(stats.get(m) for m in (*LISTING_MARKERS, *DATA_MARKERS)):
        return True
    failed = stats.get("profiles_failed", 0)
    tried = failed + stats.get("profiles_fetched", 0)
    n, share = PROFILE_FAILURES_PARTIAL
    return failed > 0 and (failed >= n or failed / tried >= share)


def listing_whole(stats: dict) -> bool:
    """Whether the run read every directory or API page: what retirement needs."""
    return not any(stats.get(m) for m in LISTING_MARKERS) and not stats.get("truncated")


@dataclass
class RunSummary:
    run_id: str
    source: str
    status: str
    stats: dict
    notes: list


def make_fetcher(settings, source: str | None = None) -> PoliteFetcher:
    """A fetcher with the crawl settings from caps.json. A source may have its own request budget
    (crawl.max_requests_by_source), because a full monthly re-read of every profile is far larger
    than a weekly run."""
    c = settings.crawl
    budget = (c.get("max_requests_by_source") or {}).get(source) or c.get("max_requests_per_run", 3000)
    return PoliteFetcher(settings.user_agent, min_gap=c.get("min_gap_seconds_per_host", 2.0),
                         timeout=c.get("timeout_seconds", 40), max_requests=budget,
                         robots_ttl=c.get("robots_cache_hours", 24) * 3600, insecure_hosts=settings.insecure_hosts,
                         blocked_hosts=frozenset(c.get("blocked_hosts", [])),
                         max_bytes=int(c.get("max_response_mb", 25) * 1024 * 1024))


def run_source(source, *, sink: MongoSink, rawstore, fetcher=None, params: dict | None = None, log=print) -> RunSummary:
    run_id = new_run_id(source.name)
    ctx = RunContext(run_id=run_id, fetcher=fetcher, rawstore=rawstore, known_keys=sink.known_keys, log=log)
    sink.start_run(run_id, source.name, params or {})
    started = datetime.now(timezone.utc)
    status = "ok"
    stopped_early = False
    written = Counter()      # filled as batches are written, so it survives a run that stops early
    try:
        try:
            sink.write(source.collect(ctx), run_id, stats=written)
        except BudgetExhausted as exc:
            ctx.note(f"stopped early: {exc}")
            status, stopped_early = "partial", True
        # a page that named a person who asked to be erased (erasure.py) is not kept
        for key in sorted(getattr(sink, "erased_raw_keys", ())):
            rawstore.delete(key)
        by_source = {}
        for src, key in ctx.seen:
            by_source.setdefault(src, []).append(key)
        for src, keys in by_source.items():
            written["listed_not_reread"] += sink.touch(src, keys, started, run_id)
    except BaseException as exc:   # including Ctrl+C, so no run is left "running" for ever
        what = "interrupted" if isinstance(exc, KeyboardInterrupt) else f"failed: {type(exc).__name__}: {exc}"
        ctx.note(what)
        sink.finish_run(run_id, "failed", {**ctx.stats, **written, **_fetch_stats(fetcher)}, ctx.notes)
        raise
    if is_partial(ctx.stats):
        status = "partial"
    if ctx.stats.get("profiles_failed") and status == "ok":
        ctx.note(f"{ctx.stats['profiles_failed']} profile page(s) could not be read; they are tried again next run")
    complete = (not stopped_early and getattr(source, "complete_listing", False) and listing_whole(ctx.stats))
    # the listings this run read whole: the source's own, or (a source that writes several) the ones it says
    listings = (source.complete_listings(ctx.stats) if hasattr(source, "complete_listings") else [source.name]) if complete else []
    stats = {**ctx.stats, **written, **_fetch_stats(fetcher)}
    sink.finish_run(run_id, status, stats, ctx.notes, complete=complete, listings=listings)
    if listings:
        stats["retired"] = 0
        for name in listings:
            r = sink.retire_unlisted(name)
            stats["retired"] += r["retired"]
            if r.get("note"):
                ctx.note(f"{name}: {r['note']}")
                log(f"{name}: {r['note']}")
        sink.db.ingest_runs.update_one({"_id": run_id}, {"$set": {"stats.retired": stats["retired"], "notes": ctx.notes[-200:]}})
    return RunSummary(run_id, source.name, status, stats, ctx.notes)


def _fetch_stats(fetcher) -> dict:
    if fetcher is None:
        return {}
    s = fetcher.stats
    out = {"http_requests": s.requests, "http_retries": s.retries, "http_redirects": s.redirects,
           "http_disallowed": s.disallowed, "http_errors": s.errors}
    out.update({f"http_{k}": v for k, v in s.by_status.items()})
    return out
