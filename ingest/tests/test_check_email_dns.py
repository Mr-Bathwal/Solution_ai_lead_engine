"""ops/check_email_dns.py says whether warm-up may start: it must pass a right set-up and name what is wrong."""
import importlib.util
import sys

import pytest

from leadengine.config import ROOT

KEY = "v=DKIM1; k=rsa; p=" + "A" * 392
PUBLISHED = {("_spf.google.com", "TXT"): ["v=spf1 ip4:192.0.2.0/24 ~all"], ("zoho.in", "TXT"): ["v=spf1 ip4:198.51.100.0/24 -all"]}
RIGHT = {
    "google": {("x.in", "MX"): ["smtp.google.com"], ("x.in", "TXT"): ["v=spf1 include:_spf.google.com ~all", "google-site-verification=1"],
               ("google._domainkey.x.in", "TXT"): [KEY], ("_dmarc.x.in", "TXT"): ["v=DMARC1; p=none; rua=mailto:dmarc@x.in"]},
    "zoho": {("x.in", "MX"): ["mx.zoho.in", "mx2.zoho.in", "mx3.zoho.in"], ("x.in", "TXT"): ["v=spf1 include:zoho.in ~all"],
             ("zmail._domainkey.x.in", "TXT"): [KEY], ("_dmarc.x.in", "TXT"): ["v=DMARC1; p=none; rua=mailto:dmarc@x.in"]},
}


@pytest.fixture
def run(monkeypatch, capsys):
    spec = importlib.util.spec_from_file_location("check_email_dns", ROOT / "ops" / "check_email_dns.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    def go(records, *args):
        monkeypatch.setattr(module, "lookup", lambda name, rtype: (PUBLISHED | records).get((name, rtype), []))
        monkeypatch.setattr(sys, "argv", ["check_email_dns.py", *(args or ("x.in",))])
        code = module.main()
        return code, [line.split("]")[1].split(":")[0].strip() for line in capsys.readouterr().out.splitlines() if "[FIX]" in line]
    return go


@pytest.mark.parametrize("provider", RIGHT)
def test_a_right_set_up_passes(run, provider):
    assert run(RIGHT[provider]) == (0, [])


@pytest.mark.parametrize(("change", "wrong"), [
    ({("x.in", "MX"): []}, "MX"),
    ({("x.in", "MX"): ["smtp.google.com", "mx.zoho.in"]}, "MX"),          # half moved: mail would be lost
    ({("x.in", "MX"): ["smtp.google.com.evil.example"]}, "MX"),
    ({("x.in", "TXT"): ["v=spf1 include:zoho.in ~all"]}, "SPF"),           # the old provider's record
    ({("x.in", "TXT"): ["v=spf1 include:_spf.google.com ~all", "v=spf1 include:zoho.in ~all"]}, "SPF"),
    ({("x.in", "TXT"): ["v=spf1 include:_spf.google.com +all"]}, "SPF"),
    ({("google._domainkey.x.in", "TXT"): ["v=DKIM1; k=rsa; p=" + "A" * 216]}, "DKIM"),     # 1024-bit
    ({("_dmarc.x.in", "TXT"): ["v=DMARC1; p=none"]}, "DMARC"),
])
def test_each_mistake_is_named(run, change, wrong):
    code, fixes = run(RIGHT["google"] | change)
    assert code == 1 and wrong in fixes


@pytest.mark.parametrize(("records", "right"), [
    ({"x.in": "v=spf1 include:spf.host.example ~all", "spf.host.example": "v=spf1 include:_spf.google.com -all"}, True),
    ({"x.in": "v=spf1 redirect=spf.host.example", "spf.host.example": "v=spf1 include:_spf.google.com ~all"}, True),
    ({"x.in": "v=spf1 include:spf.host.example ~all", "spf.host.example": "v=spf1 include:zoho.in -all"}, False),
    ({"x.in": "v=spf1 include:spf.host.example", "spf.host.example": "v=spf1 include:_spf.google.com -all"}, False),    # its own ending counts
    ({"x.in": "v=spf1 include:_spf.google.com include:gone.example ~all"}, False),
    ({"x.in": "v=spf1 include:_spf.google.com include:x.in ~all"}, False),                                              # points at itself
])
def test_spf_is_followed_as_a_receiving_server_does(run, records, right):
    code, fixes = run(RIGHT["google"] | {(name, "TXT"): [text] for name, text in records.items()})
    assert (code, fixes) == ((0, []) if right else (1, ["SPF"]))


def test_the_main_domain_is_refused(run):
    records = {(name.replace("x.in", "solutionai.in"), rtype): v for (name, rtype), v in RIGHT["google"].items()}
    assert run(records, "solutionai.in") == (1, ["separate domain"])
