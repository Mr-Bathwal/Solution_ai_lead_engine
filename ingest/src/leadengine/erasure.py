"""Erasure of a founder's or a director's name (design 7.7: "an erasure request removes a person's data
everywhere").

The startup portals list each startup's team; the profile collector keeps those names in
`source_records.payload.team` (flagged in `personal_fields`) and the profile page in the raw store
(flagged `personal`). A company profile bought from the data vendor names the directors.
`leadengine privacy erase-name "<full name>" [--apply]`:

    source_records  the person is removed from every stored team list
    raw store       every profile page that named them is deleted, every stored version of it,
                    and the records stop pointing at it
    people          a director of that name (a record with a DIN) is deleted. Someone of that name who
                    claimed a company page is only reported: they gave us an address of their own, and
                    `lead-engine erase email|phone` erases them by it
    enrichment      the director is removed from the cached vendor answers, and the raw answers about
                    their companies are deleted
    suppressions    a keyed hash of the name (HMAC under CONTACT_KEY_SECRET, kind "name") is kept,
                    never the name: later crawls and vendor answers drop the person before anything is
                    stored, and delete the page that named them again
    audit_log       one 'erasure' row when it starts and one when it is done

Emails and phone numbers are erased by `lead-engine erase email|phone` (services), the data vendor's
raw answers about a company by `leadengine privacy erase-raw CIN`. Without --apply it only counts.
Two people can share a name: read the counts before adding --apply. Applying needs a database user that
may update source_records (an admin MONGODB_URI); with any other it stops before changing anything.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import unicodedata
from datetime import datetime, timezone

from pymongo.errors import OperationFailure

from .retention import erase_vendor_raw

SOURCE_LABEL = "leadengine privacy erase-name"
FIELDS = ["source_records.payload.team", "people", "enrichment_cache", "raw_store"]


def normalize_person(name: str) -> str:
    """A name as people write it in different ways: any case, spacing, dots and honorific-free
    punctuation ("Dr. A.K. Singh" and "dr a k singh" are one name). Letters of any script are kept."""
    s = unicodedata.normalize("NFKC", str(name or "")).casefold()
    # letters and the marks that belong to them (a Devanagari vowel sign is a mark, not a letter)
    s = "".join(c if unicodedata.category(c)[0] in "LM" else " " for c in s)
    return " ".join(s.split())


def contact_key_secret(env: dict | None = None) -> str:
    """CONTACT_KEY_SECRET, the key the services use for the do-not-contact list (never stored in the database)."""
    if env is None:
        from .config import _dotenv
        env = {**_dotenv(), **os.environ}
    return (env.get("CONTACT_KEY_SECRET") or "").strip()


def name_key(name: str, secret: str) -> str:
    if not secret:
        raise ValueError("CONTACT_KEY_SECRET is not set: a name cannot be erased without it")
    norm = normalize_person(name)
    if not norm:
        raise ValueError("an empty name")
    return "name:" + hmac.new(secret.encode(), norm.encode("utf-8"), hashlib.sha256).hexdigest()


def erased_name_keys(db) -> set[str]:
    return {d["_id"] for d in db.suppressions.find({"kind": "name"}, {"_id": 1})}


def _named(team: list, norm: str) -> bool:
    return any(isinstance(t, dict) and normalize_person(t.get("name")) == norm for t in team or [])


def _need_admin(db):
    """The application's own login may only add to source_records. An update that matches nothing asks the
    server whether this one may do more, before anything has been written."""
    try:
        db.source_records.update_one({"_id": None}, {"$set": {"payload.team": []}})
    except OperationFailure as exc:
        if exc.code == 13:
            raise PermissionError("erasing a name needs a database user that may update source_records "
                                  "(an admin MONGODB_URI); nothing was erased") from exc
        raise


def _directors(db, norm: str) -> dict:
    """Where the data we bought names this person: {people, claimed, cached, companies}."""
    people = [p for p in db.people.find({"name": {"$type": "string"}}, {"name": 1, "din": 1, "company_ids": 1, "contacts": 1})
              if normalize_person(p["name"]) == norm]
    claimed = [p for p in people if p.get("contacts") or not p.get("din")]
    cached = [d for d in db.enrichment_cache.find({"result.fields.directors.0": {"$exists": True}}, {"key": 1, "result.fields.directors": 1})
              if _named(d["result"]["fields"]["directors"], norm)]
    directors = [p for p in people if p not in claimed]
    # a claimant can be a director too: the vendor's answers about their companies name them as well
    companies = {c for p in people if p.get("din") for c in p.get("company_ids") or []} | {d["key"] for d in cached}
    return {"people": directors, "claimed": claimed, "cached": cached, "companies": sorted(companies)}


def erase_name(db, raw, name: str, *, secret: str, apply: bool = False, actor: str = "cli", now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    key = name_key(name, secret)
    norm = normalize_person(name)
    hits = [d for d in db.source_records.find({"payload.team.0": {"$exists": True}}, {"payload.team": 1, "raw_ref": 1})
            if _named(d["payload"].get("team"), norm)]
    pages = sorted({d["raw_ref"]["key"] for d in hits if (d.get("raw_ref") or {}).get("personal")})
    bought = _directors(db, norm)
    out = {"records": len(hits), "raw_pages": len(pages), "directors": len(bought["people"]), "vendor_answers": len(bought["cached"]),
           "companies": bought["companies"], "claimed_pages_by_this_name": len(bought["claimed"]),
           "applied": apply, "already_erased": bool(db.suppressions.find_one({"_id": key}))}
    if bought["claimed"]:
        out["note"] = "someone of this name claimed a company page: ask for the address they gave, and erase it with lead-engine erase"
    if not apply:
        return out
    _need_admin(db)
    db.audit_log.insert_one({"at": now, "actor": actor, "role": "admin", "action": "erasure", "target": {"type": "name", "id": None},
                             "fields": FIELDS, "detail": {"started": True}})
    # the key first: a crawl running meanwhile already drops the name
    db.suppressions.update_one({"_id": key}, {"$setOnInsert": {"kind": "name", "value": None, "reason": "erasure_request",
                                                               "source": {"via": SOURCE_LABEL, "by": actor}, "note": None,
                                                               "created_at": now, "erased_at": now}}, upsert=True)
    for d in hits:
        kept = [t for t in d["payload"]["team"] if not (isinstance(t, dict) and normalize_person(t.get("name")) == norm)]
        db.source_records.update_one({"_id": d["_id"]}, {"$set": {"payload.team": kept}})
    out["raw_removed"] = 0
    for k in pages:
        if raw.delete(k):
            out["raw_removed"] += 1
        db.source_records.update_many({"raw_ref.key": k}, {"$set": {"raw_ref": None}})
    db.people.delete_many({"_id": {"$in": [p["_id"] for p in bought["people"]]}})
    for d in bought["cached"]:
        kept = [x for x in d["result"]["fields"]["directors"] if not _named([x], norm)]
        db.enrichment_cache.update_one({"_id": d["_id"]}, {"$set": {"result.fields.directors": kept}})
    out["vendor_raw_removed"] = erase_vendor_raw(raw, bought["companies"], db)
    db.audit_log.insert_one({"at": datetime.now(timezone.utc), "actor": actor, "role": "admin", "action": "erasure",
                             "target": {"type": "name", "id": None}, "fields": FIELDS,
                             # counts only: the list of companies would point at the person again
                             "detail": {k: v for k, v in out.items() if k not in ("applied", "companies", "note")}
                             | {"companies": len(out["companies"]), "done": True}})
    return out


class ErasedNames:
    """What a crawl checks each team member against before storing anything: loaded once per run."""

    def __init__(self, db, secret: str | None = None):
        self.keys = erased_name_keys(db)
        self.secret = contact_key_secret() if secret is None and self.keys else (secret or "")

    def __bool__(self):
        return bool(self.keys)

    def erased(self, name: str) -> bool:
        if not self.keys:
            return False
        if not self.secret:          # names were erased, and they cannot be recognised: keep none
            return True
        try:
            return name_key(name, self.secret) in self.keys
        except ValueError:
            return False
