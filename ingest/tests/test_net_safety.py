"""What the crawler must never do: connect to a host other than the one it checked, or wait without end
(review of 22 Dec 2026). A real server on this machine stands for "our own network"."""
import http.server
import random
import re
import threading
import time

import pytest
import requests

from leadengine.enrich.websites import contacts_in
from leadengine.net.fetcher import Disallowed, PoliteFetcher, Unreachable
from leadengine.net.robots import Rule
from leadengine.net.urls import TooSlow, canonical_url, within
from leadengine.web import company_domain, normalize_domain


class Server:
    def __init__(self, answer):
        seen = self.seen = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append(self.path)
                answer(self)

            def log_message(self, *a):
                pass

        self.http = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.http.daemon_threads = True
        self.port = self.http.server_port
        threading.Thread(target=self.http.serve_forever, daemon=True).start()


def page(body, status=200, **headers):
    def answer(h):
        h.send_response(status)
        for k, v in {"content-length": str(len(body)), **headers}.items():
            h.send_header(k.replace("_", "-"), v)
        h.end_headers()
        h.wfile.write(body)
    return answer


@pytest.fixture
def serve():
    servers = []

    def start(answer):
        servers.append(Server(answer))
        return servers[-1]
    yield start
    for s in servers:
        s.http.shutdown()
        s.http.server_close()


def fetcher(**kw):
    """Every name looks public, so only the host that is really asked can give an internal address away."""
    kw = {"min_gap": 0, "retries": 0, "timeout": 5, "resolver": lambda host, port, proto=0: [(2, 1, 6, "", ("93.184.216.34", port))]} | kw
    return PoliteFetcher("SolutionAI-LeadEngine/1.0", **kw)


# ---- one reading of the host --------------------------------------------------------------------------

SPELLINGS = ["http://127.0.0.1:{p}/secret", "http://127.0.0.1:{p}\\@acme.in/../secret", "http://127.0.0.1:{p}\\\\@acme.in/x",
             "http:\\\\127.0.0.1:{p}\\secret", "http://acme.in@127.0.0.1:{p}/secret", " http://127.0.0.1:{p}\\@acme.in/"]


@pytest.mark.parametrize("spelling", SPELLINGS)
def test_an_internal_address_is_refused_however_the_url_spells_it(serve, spelling):
    inside = serve(page(b"INTERNAL"))
    with pytest.raises((Disallowed, requests.RequestException)):
        fetcher().get(spelling.format(p=inside.port))
    assert inside.seen == [], "nothing was asked of our own network, not even robots.txt"


def test_the_never_crawl_list_holds_for_a_disguised_host():
    f = fetcher(blocked_hosts=frozenset({"startupindia.gov.in"}))
    with pytest.raises(Disallowed, match="never-crawl"):
        f.get("http://api.startupindia.gov.in\\@acme.in/x")


def test_a_contact_link_is_followed_only_to_the_companys_own_host():
    html = ('<a href="http://127.0.0.1:8790\\@acme.in/../contact">Contact us</a><a href="https://evil.example/contact?x=@acme.in">Contact</a>'
            '<a href="https://evil.example/@acme.in">Contact</a><a href="http://[bad/contact">Contact</a><a href="/contact#top">Contact us</a>')
    assert contacts_in(html, "https://acme.in/", "acme.in")["links"] == ["https://acme.in/contact"]


@pytest.mark.parametrize("url,domain", [
    ("https://www.Acme.in/about", "acme.in"), ("hello@acme.in", "acme.in"), ("https://user:pw@acme.in/x", "acme.in"), ("acme.in:8080", "acme.in"),
    ("https://medium.com/@acme.in", "medium.com"), ("https://evil.example/?x=@acme.in", "evil.example"),
    ("http://127.0.0.1:8790\\@acme.in/x", None), ("127.0.0.1", None), ("localhost", None)])
def test_normalize_domain_reads_only_the_host(url, domain):
    assert normalize_domain(url) == domain


def test_a_handle_on_a_shared_platform_is_not_a_company_domain():
    assert company_domain("https://medium.com/@acme.in") is None and company_domain("https://acme.in/@team") == "acme.in"


def test_canonical_url_is_stable_and_refuses_what_is_not_a_url():
    u = canonical_url("https://acme.in/a b?q=\u0915", {"n": 1})
    assert canonical_url(u) == u and " " not in u and u.endswith("n=1")
    for bad in ("acme.in/x", "http://", "http://*bad/"):
        with pytest.raises(ValueError):
            canonical_url(bad)


# ---- an end to every wait -------------------------------------------------------------------------------

def trickle(h):
    if h.path == "/robots.txt":
        return page(b"", 404)(h)
    h.send_response(200)
    h.send_header("content-length", "1000")
    h.end_headers()
    try:
        for _ in range(100):
            h.wfile.write(b"x")
            h.wfile.flush()
            time.sleep(0.1)
    except OSError:
        pass


def test_a_server_that_trickles_its_answer_is_given_up_on(serve):
    s = serve(trickle)
    began = time.monotonic()
    with pytest.raises(TooSlow):
        fetcher(allow_private=True, max_seconds=1).get(f"http://127.0.0.1:{s.port}/big")
    assert time.monotonic() - began < 5, "the wait for each byte is short; the whole answer would take ten seconds"
    assert issubclass(TooSlow, requests.RequestException), "callers that skip a page on a network error skip this one"


def test_within_hands_back_the_answer_or_the_error():
    assert within(5, "x", lambda: 7) == 7
    with pytest.raises(KeyError):
        within(5, "x", lambda: {}["a"])


# ---- robots.txt ------------------------------------------------------------------------------------------

def test_wildcards_match_as_the_rfc_says():
    def by_regex(pattern, path):             # the earlier implementation, slow on many wildcards but right
        anchored = pattern.endswith("$")
        body = re.escape(pattern[:-1] if anchored else pattern).replace(r"\*", ".*")
        return bool(re.compile(body + ("$" if anchored else ""), re.S).match(path)) if not anchored \
            else bool(re.compile(body + r"\Z", re.S).match(path))

    rnd = random.Random(7)
    for _ in range(20000):
        pattern = "/" + "".join(rnd.choice("ab*/") for _ in range(rnd.randint(0, 6))) + rnd.choice(["", "$"])
        path = "/" + "".join(rnd.choice("ab/") for _ in range(rnd.randint(0, 8)))
        assert Rule.make(False, pattern).matches(path) == by_regex(pattern, path), (pattern, path)


def test_many_wildcards_stay_fast():
    rule, path = Rule.make(False, "/" + "*a" * 40 + "*b$"), "/" + "a" * 5000
    began = time.monotonic()
    assert rule.matches(path) is False
    assert time.monotonic() - began < 1


@pytest.mark.parametrize("status,passing", [(503, True), (429, True), (403, False)])
def test_an_unreadable_robots_txt_is_told_apart_from_a_refusal(serve, status, passing):
    s = serve(page(b"", status))
    with pytest.raises(Disallowed) as e:
        fetcher(allow_private=True).get(f"http://127.0.0.1:{s.port}/x")
    assert isinstance(e.value, Unreachable) is passing
