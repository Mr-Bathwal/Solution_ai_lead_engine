"""Checks the outreach domain's email set-up before warm-up starts, and again before the first send.

    python ops/check_email_dns.py <outreach-domain> [--selector NAME] [--main-domain solutionai.in]

Checks MX (Google Workspace or Zoho; the rest follows from it), SPF (one record, includes that provider,
ends in ~all or -all), DKIM (present, 2048-bit),
DMARC (present, has a reporting address) and that the outreach domain is not the main domain.
Uses public DNS-over-HTTPS (Google, then Cloudflare) and falls back to the system's own resolver
(nslookup) on networks that block DNS-over-HTTPS, so it needs no extra packages.
"""
import argparse
import json
import re
import subprocess
import sys
import urllib.parse
import urllib.request

# what each provider's records look like, and the DKIM selector its console offers first;
# services/src/outreach/mail_provider.js is the same knowledge for preflight
PROVIDERS = {
    "Google Workspace": {"mx": r"(^|\.)(google|googlemail)\.com$", "spf": r"include:_spf\.google\.com\b", "selector": "google"},
    "Zoho Mail": {"mx": r"(^|\.)zoho\.(in|com|eu)$", "spf": r"include:([\w-]+\.)*zoho(mail)?\.(in|com|eu)\b", "selector": "zmail"},
}
RESOLVERS = ["https://dns.google/resolve?name={n}&type={t}", "https://cloudflare-dns.com/dns-query?name={n}&type={t}"]


def _doh(name: str, rtype: str) -> list[str] | None:
    for tpl in RESOLVERS:
        url = tpl.format(n=urllib.parse.quote(name), t=rtype)
        req = urllib.request.Request(url, headers={"Accept": "application/dns-json"})
        try:
            with urllib.request.urlopen(req, timeout=8) as r:
                data = json.load(r)
        except Exception:
            continue
        out = []
        for a in data.get("Answer", []):
            if a.get("type") == 15:   # MX: "10 mx.zoho.in."
                out.append(a["data"].split()[-1].rstrip("."))
            elif a.get("type") == 16:
                out.append("".join(re.findall(r'"([^"]*)"', a["data"])) or a["data"])
        return out
    return None


def _nslookup(name: str, rtype: str) -> list[str]:
    try:
        text = subprocess.run(["nslookup", f"-type={rtype}", name], capture_output=True, text=True, timeout=20).stdout
    except (OSError, subprocess.TimeoutExpired) as e:
        raise SystemExit("no DNS resolver available (DNS-over-HTTPS blocked and nslookup missing)") from e
    if rtype == "MX":
        return [m.rstrip(".") for m in re.findall(r"mail exchanger = (?:\d+\s+)?(\S+)", text)]
    records, current = [], None
    for line in text.splitlines():
        if "text =" in line:                      # a new TXT record starts
            if current is not None:
                records.append(current)
            current = "".join(re.findall(r'"([^"]*)"', line))
        elif current is not None and line.strip().startswith('"'):
            current += "".join(re.findall(r'"([^"]*)"', line))
        elif current is not None and line.strip() and not line.strip().startswith('"'):
            records.append(current)
            current = None
    if current is not None:
        records.append(current)
    return records


_doh_blocked = False


def lookup(name: str, rtype: str) -> list[str]:
    global _doh_blocked
    found = None if _doh_blocked else _doh(name, rtype)
    if found is None:
        _doh_blocked = True   # do not wait for the timeout again on every lookup
        return _nslookup(name, rtype)
    return found


def provider_of(mx: list[str]) -> str | None:
    """The one provider every MX record points at. A mix loses mail, so it counts as none."""
    found = {next((n for n, p in PROVIDERS.items() if re.search(p["mx"], m.lower().rstrip("."))), None) for m in mx}
    return found.pop() if len(found) == 1 else None


# the terms of an SPF record that cost the receiving server a DNS lookup; it gives up after ten (RFC 7208, 4.6.4)
SPF_LOOKUP = re.compile(r"^[+?~-]?(?:include:|exists:|(?:a|mx|ptr)(?:[:/]|$))|^redirect=")
MAX_SPF_LOOKUPS = 10


def follow_spf(record: str) -> tuple[list[str], str, str | None]:
    """Follows an SPF record the way a receiving server does: what it includes, how it ends, what is wrong.
    DNS hosts such as GoDaddy keep the providers in a record of their own. services/src/util/spf.js does the same."""
    includes, ending, problem, lookups = [], "", None, 0

    def walk(text: str, own: bool) -> None:
        nonlocal ending, problem, lookups
        terms = text.lower().split()[1:]
        if own:
            ending = terms[-1] if terms else ""
        has_all = any(re.fullmatch(r"[+?~-]?all", t) for t in terms)
        for term in terms:
            redirect = term.startswith("redirect=")
            if not SPF_LOOKUP.search(term) or (redirect and has_all):
                continue
            lookups += 1
            if lookups > MAX_SPF_LOOKUPS:
                problem = problem or f"needs more than {MAX_SPF_LOOKUPS} DNS lookups, so receiving servers ignore it"
                return
            target = re.match(r"(?:\+?include:|redirect=)(.+)$", term)
            if not target:
                continue
            includes.append(f"include:{target[1]}")
            found = [t for t in lookup(target[1], "TXT") if re.match(r"v=spf1(\s|$)", t, re.I)]
            if len(found) == 1:
                walk(found[0], own and redirect)
            else:
                problem = problem or f"{target[1]}, which it points to, has {'more than one' if found else 'no'} SPF record"

    walk(record, True)
    return includes, ending, problem


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("domain")
    ap.add_argument("--selector", help="the DKIM selector you chose (default: google for Google Workspace, zmail for Zoho)")
    ap.add_argument("--main-domain", default="solutionai.in")
    a = ap.parse_args()
    d = a.domain.lower().strip(".")
    results = []

    def check(name, ok, detail):
        results.append(ok)
        print(f"  [{'OK ' if ok else 'FIX'}] {name}: {detail}")

    print(f"Email DNS for {d}")
    check("separate domain", d != a.main_domain.lower(), "outreach must never be sent from the main domain")

    mx = lookup(d, "MX")
    name = provider_of(mx)
    check("MX", bool(name), f"{name}: {', '.join(mx)}" if name else f"not all at Google Workspace or all at Zoho Mail: {', '.join(mx) or 'no MX records'}")
    rules = PROVIDERS.get(name) or {"spf": "include:", "selector": "default"}
    selector = a.selector or rules["selector"]

    spf = [t for t in lookup(d, "TXT") if t.lower().startswith("v=spf1")]
    if len(spf) != 1:
        check("SPF", False, f"{len(spf)} SPF records found; there must be exactly one")
    else:
        includes, ending, problem = follow_spf(spf[0])
        right = not problem and any(re.search(rules["spf"], i) for i in includes) and ending in ("~all", "-all")
        check("SPF", right, f"{spf[0]}: {problem}" if problem else spf[0])

    dk = [t for t in lookup(f"{selector}._domainkey.{d}", "TXT") if "v=dkim1" in t.lower().replace(" ", "")]
    if not dk:
        check("DKIM", False, f"no key at {selector}._domainkey.{d} (give the selector you chose with --selector)")
    else:
        p = dk[0].replace(" ", "").split("p=")[-1].split(";")[0]
        check("DKIM", len(p) >= 300, f"public key {len(p)} base64 characters ({'2048-bit' if len(p) >= 300 else 'too short: generate a 2048-bit key'})")

    dm = [t for t in lookup(f"_dmarc.{d}", "TXT") if t.lower().startswith("v=dmarc1")]
    if not dm:
        check("DMARC", False, "no record at _dmarc")
    else:
        v = dm[0].lower()
        check("DMARC", "p=" in v and "rua=" in v, dm[0])

    print("\nAll good: warm-up can start." if all(results) else "\nFix the items marked FIX, wait for DNS to update (up to an hour), and run again.")
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
