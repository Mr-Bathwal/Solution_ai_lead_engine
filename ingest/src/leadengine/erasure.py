"""Erasure of a founder's name that a portal published (design 7.7: "an erasure request removes a
person's data everywhere").

The startup portals list each startup's team; the profile collector keeps those names in
`source_records.payload.team` (flagged in `personal_fields`) and the profile page in the raw store
(flagged `personal`). `leadengine privacy erase-name "<full name>" [--apply]`:

    source_records  the person is removed from every stored team list
    raw store       every profile page that named them is deleted, every stored version of it,
                    and the records stop pointing at it
    suppressions    a keyed hash of the name (HMAC under CONTACT_KEY_SECRET, kind "name") is kept,
                    never the name: later crawls drop the person before anything is stored, and
                    delete the page that named them again
    audit_log       one 'erasure' row when it starts and one when it is done

Emails and phone numbers are erased by `lead-engine erase email|phone` (services), the data vendor's
raw answers about a company by `leadengine privacy erase-raw CIN`. Without --apply it only counts.
"""
from __future__ import annotations

import hashlib
import hmac
import os
import unicodedata
from datetime import datetime, timezone

SOURCE_LABEL = "leadengine privacy erase-name"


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


def erase_name(db, raw, name: str, *, secret: str, apply: bool = False, actor: str = "cli", now: datetime | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    key = name_key(name, secret)
    norm = normalize_person(name)
    hits = [d for d in db.source_records.find({"payload.team.0": {"$exists": True}}, {"payload.team": 1, "raw_ref": 1})
            if _named(d["payload"].get("team"), norm)]
    pages = sorted({d["raw_ref"]["key"] for d in hits if (d.get("raw_ref") or {}).get("personal")})
    out = {"records": len(hits), "raw_pages": len(pages), "applied": apply, "already_erased": bool(db.suppressions.find_one({"_id": key}))}
    if not apply:
        return out
    db.audit_log.insert_one({"at": now, "actor": actor, "role": "admin", "action": "erasure", "target": {"type": "name", "id": None},
                             "fields": ["source_records.payload.team", "raw_store"], "detail": {"started": True}})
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
    db.audit_log.insert_one({"at": datetime.now(timezone.utc), "actor": actor, "role": "admin", "action": "erasure",
                             "target": {"type": "name", "id": None}, "fields": ["source_records.payload.team", "raw_store"],
                             "detail": {k: v for k, v in out.items() if k != "applied"} | {"done": True}})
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
