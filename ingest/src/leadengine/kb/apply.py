"""Writes the knowledge base's links onto company records.

For every company linked to a portal startup, the portal facts are copied onto the company as
attributes with their own source, date and a "medium" confidence (they are what the founder told
the portal, not what the registry says). The registry's own attributes are never overwritten.

The run is a full rebuild, so it is reproducible: a company that is no longer linked (a reviewer said
"different") loses its portal attributes, its UPLC numbers and the portal sources in the same write.

A website two different startups give is nobody's own (a directory, an incubator's or a parent
group's site): its domain is not written, so its addresses are never collected for either. A domain
another source found (the registry, web discovery) is never touched here.
"""
from collections import defaultdict
from datetime import datetime, timezone

from pymongo import UpdateOne

from ..enrich import cache
from ..web import company_domain
from .entities import Startup

PORTAL_SOURCES = ("startinup", "upsm", "incubator_portfolio")
# attribute -> the Startup field it comes from
PORTAL_ATTRS = {
    "brand": "brand", "website": "website", "district": "district", "pincode": "pincode", "portal_sector": "sector",
    "portal_industry": "industry", "stage": "stage", "incubators": "incubators", "women_led": "women_led",
    "startinup_listed": None, "upsm_listed": None, "portal_since": "since", "domain": None,
}


def shared_portal_domains(startups: dict[str, Startup], links: dict[str, list[str]]) -> set[str]:
    """Domains that two or more different startups give as their website. Startups linked to the same
    company count once (one company listed on two portals is one owner)."""
    company_of = {k: cid for cid, keys in links.items() for k in keys}
    owners = defaultdict(set)
    for key, s in startups.items():
        d = company_domain(s.website)
        if d:
            owners[d].add(company_of.get(key, key))
    return {d for d, who in owners.items() if len(who) > 1}


def _attrs_for(s: Startup) -> dict:
    """Portal facts for one startup, each with the portal it really came from (Startup.field_sources):
    a district only UP Startup Mission gave is labelled "upsm", not "startinup"."""
    src = "startinup" if "startinup" in s.sources else "upsm"
    latest = max(s.sources.values()) if s.sources else datetime.now(timezone.utc)
    out = {}
    for attr, field in PORTAL_ATTRS.items():
        if field is None:
            continue
        v = getattr(s, field)
        if v in (None, "", []):
            continue
        source = s.field_sources.get(field) or ("upsm" if field == "women_led" else src)
        if field == "incubators":
            v = [i["name"] for i in v]
        out[attr] = (v, source, s.sources.get(source, latest))
    for name in ("startinup", "upsm"):
        if name in s.sources:
            out[f"{name}_listed"] = (True, name, s.sources[name])
    d = company_domain(s.website)
    if d:
        source = s.field_sources.get("website") or src
        out["domain"] = (d, source, s.sources.get(source, latest))
    return out


def apply_links(db, startups: dict[str, Startup], *, log=print) -> dict:
    links = defaultdict(list)                                  # company_id -> [startup keys]
    for d in db.entity_links.find({"entity_type": "startup", "status": "linked"}, {"entity_key": 1, "company_id": 1}):
        if d["entity_key"] in startups:
            links[d["company_id"]].append(d["entity_key"])
    touched = set(links) | {c["_id"] for c in db.companies.find({"sources": {"$in": list(PORTAL_SOURCES)}}, {"_id": 1})}
    # startups a portal no longer lists (sink.retire_unlisted) and that no portal lists any more: a company
    # that loses its link to one keeps it in ids.uplc_former, so its page can say it was listed until then
    gone = {d["natural_key"] for d in db.source_state.find({"source": {"$in": ["startinup", "upsm"]}, "gone_since": {"$ne": None}},
                                                          {"natural_key": 1})} - set(startups)
    shared = shared_portal_domains(startups, links)
    now = datetime.now(timezone.utc)
    ops, reread, stats = [], [], defaultdict(int)
    stats["shared_domains_refused"] = len(shared)
    projection = {"sources": 1, "ids": 1, "attrs.website_email.ref.domain": 1, "attrs.website_email.erased_at": 1,
                  "attrs.website_about.ref.domain": 1,
                  "attrs.contact_form.value": 1, **{f"attrs.{a}.source": 1 for a in PORTAL_ATTRS}}
    for c in db.companies.find({"_id": {"$in": list(touched)}}, projection):
        keys = sorted(links.get(c["_id"], []))
        desired = {}
        for k in keys:                       # with several portal entries for one company, the first wins per field
            for attr, val in _attrs_for(startups[k]).items():
                if attr == "domain" and val[0] in shared:
                    continue
                desired.setdefault(attr, val)
        sets = {"updated_at": now, "ids.uplc": [k for k in keys if k.startswith("UPLC_")]}
        ids = c.get("ids") or {}
        former = (set(ids.get("uplc_former") or []) | (set(ids.get("uplc") or []) & gone)) - set(keys)
        if former or ids.get("uplc_former"):
            sets["ids.uplc_former"] = sorted(former)
        unset = {}
        current = c.get("attrs") or {}
        for attr in PORTAL_ATTRS:
            # an attribute another source set (the registry, a paid profile) is never touched here
            owner = (current.get(attr) or {}).get("source")
            portal_owned = owner is None or owner in PORTAL_SOURCES
            if attr in desired and portal_owned:
                v, source, seen = desired[attr]
                sets[f"attrs.{attr}"] = {"value": v, "source": source, "confidence": "medium", "seen_at": seen,
                                         "ref": {"startups": keys}}
            elif attr not in desired and owner in PORTAL_SOURCES:
                unset[f"attrs.{attr}"] = ""
        domain_owner = (current.get("domain") or {}).get("source")
        if domain_owner is None or domain_owner in PORTAL_SOURCES:
            domain = sets["ids.domain"] = desired["domain"][0] if "domain" in desired else None
            # an address or a form read from a site that is no longer this company's belongs to someone else
            mail = current.get("website_email") or {}
            stale = []
            if (mail.get("ref") or {}).get("domain") not in (None, domain) and not mail.get("erased_at"):
                stale.append("website_email")
            if "contact_form" in current and company_domain((current["contact_form"] or {}).get("value")) != domain:
                stale.append("contact_form")
            if ((current.get("website_about") or {}).get("ref") or {}).get("domain") not in (None, domain):
                stale.append("website_about")
            if stale:
                unset |= {f"attrs.{k}": "" for k in stale}
                reread.append(cache._id("web", "contacts", c["_id"]))
                stats["site_contacts_dropped"] += 1
        portal_used = sorted({v[1] for v in desired.values()})
        sets["sources"] = sorted({s for s in c.get("sources", []) if s not in PORTAL_SOURCES} | set(portal_used))
        update = {"$set": sets}
        if unset:
            update["$unset"] = unset
        ops.append(UpdateOne({"_id": c["_id"]}, update))
        stats["companies_with_portal_facts" if keys else "companies_unlinked_cleared"] += 1
        if len(keys) > 1:
            stats["companies_with_several_portal_entries"] += 1
    for i in range(0, len(ops), 1000):
        db.companies.bulk_write(ops[i:i + 1000], ordered=False)
    if reread:                               # so the right site is read once it is known
        db.enrichment_cache.delete_many({"_id": {"$in": reread}})
    log(f"apply: portal facts on {stats['companies_with_portal_facts']} companies")
    return dict(stats)
