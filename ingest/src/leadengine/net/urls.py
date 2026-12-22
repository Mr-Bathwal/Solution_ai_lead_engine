"""One reading of a URL, and one limit on how long a request may take.

`urlsplit` and the library that opens the connection do not always see the same host: in
"http://127.0.0.1\\@acme.in/" the first reads acme.in and the second connects to 127.0.0.1. So every URL is
first written the way `requests` will send it, and the checks (address, never-crawl list, robots.txt,
pacing) and the request all use that one form.
"""
import threading
from typing import Callable, TypeVar

import requests
from requests.models import PreparedRequest

T = TypeVar("T")


class TooSlow(requests.RequestException):
    """The whole exchange took longer than allowed. A RequestException, so callers that skip one bad
    page on a network error skip this one too."""


def canonical_url(url: str, params: dict | None = None) -> str:
    """`url` (with `params` added) exactly as requests will send it. Raises ValueError if it is not a URL."""
    p = PreparedRequest()
    try:
        p.prepare_url(url, params)
    except requests.RequestException as exc:          # no scheme, no host, a host that cannot exist
        raise ValueError(str(exc)) from exc
    return p.url


def within(seconds: float, what: str, fn: Callable[[], T]) -> T:
    """fn(), or TooSlow once `seconds` have passed. A read timeout limits only the wait for the next bytes,
    so a server that sends one byte at a time could otherwise hold a nightly run for days. The call runs
    in a daemon thread; one that is given up on ends by itself when the server lets go, and its answer
    is dropped."""
    box: dict = {}

    def work():
        try:
            box["result"] = fn()
        except BaseException as exc:                  # handed to the caller below
            box["error"] = exc

    t = threading.Thread(target=work, name="fetch", daemon=True)
    t.start()
    t.join(seconds)
    if t.is_alive():
        raise TooSlow(f"{what}: not finished after {seconds:g} s")
    if "error" in box:
        raise box["error"]
    return box["result"]
