"""Company websites and domains."""
import re

# Pages on shared platforms are not a company's own domain: suppressing, matching or emailing on
# "facebook.com" would touch every company that has a page there.
SHARED_HOSTS = (
    "facebook.com", "fb.com", "instagram.com", "linkedin.com", "twitter.com", "x.com", "youtube.com", "youtu.be",
    "wa.me", "whatsapp.com", "t.me", "telegram.me", "linktr.ee", "google.com", "goo.gl", "forms.gle", "sites.google.com",
    "blogspot.com", "wordpress.com", "wixsite.com", "medium.com", "github.com", "github.io", "notion.site",
    "startinup.up.gov.in", "startupmission.up.gov.in", "startupindia.gov.in", "indiamart.com", "justdial.com",
    "play.google.com", "apps.apple.com", "bit.ly", "tinyurl.com", "carrd.co", "godaddysites.com", "business.site",
    # free site builders and hosting: a subdomain there belongs to the builder, not the company
    "weebly.com", "wix.com", "square.site", "webnode.com", "webnode.in", "jimdosite.com", "site123.me", "strikingly.com",
    "mystrikingly.com", "yolasite.com", "webs.com", "tumblr.com", "webflow.io", "framer.website", "canva.site",
    "my.canva.site", "zohosites.in", "zohosites.com", "myshopify.com", "mydukaan.io", "myinstamojo.com", "ueniweb.com",
    "vercel.app", "netlify.app", "pages.dev", "herokuapp.com", "glitch.me", "about.me", "wa.link",
    "blogspot.in", "blogspot.co.in", "web.app", "firebaseapp.com", "000webhostapp.com", "odoo.com", "azurewebsites.net",
    "onrender.com", "replit.app", "repl.co", "fly.dev", "wixstudio.io", "hostingersite.com",
)
# Company directories and registers: a page about the company, on someone else's domain. Their role
# addresses (support@, info@) are the directory's own.
AGGREGATORS = (
    "zaubacorp.com", "tofler.in", "thecompanycheck.com", "indiafilings.com", "quickcompany.in", "falconebiz.com",
    "instafinancials.com", "companydetails.in", "cleartax.in", "crunchbase.com", "tracxn.com", "glassdoor.co.in", "glassdoor.com",
    "ambitionbox.com", "naukri.com", "mca.gov.in", "economictimes.indiatimes.com", "indiatimes.com", "wikipedia.org",
    "corporatedir.com", "companyhouse.in", "registeredcompanies.in", "comprhensive.in", "allcompanydata.com", "bizdb.co.in",
    "sulekha.com", "tradeindia.com", "exportersindia.com", "yellowpages.in", "grotal.com", "asklaila.com", "listmyindia.com",
)
# Marketplaces: a seller's shop page is not the seller's domain.
MARKETPLACES = (
    "amazon.in", "amazon.com", "flipkart.com", "meesho.com", "snapdeal.com", "myntra.com", "nykaa.com", "etsy.com",
    "ebay.com", "jiomart.com", "shopclues.com", "udaan.com", "alibaba.com", "aliexpress.com",
)
NOT_A_COMPANY_DOMAIN = (*SHARED_HOSTS, *AGGREGATORS, *MARKETPLACES)
DOMAIN_RX = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")


def normalize_domain(value) -> str | None:
    """"https://www.Acme.in/about" -> "acme.in", the same rule as services/src/util/normalize.js."""
    if not isinstance(value, str) or not value.strip():
        return None
    s = re.sub(r"^[a-z][a-z0-9+.-]*://", "", value.strip().lower())
    # only what comes before the path names the host: medium.com/@acme.in is a page on medium.com, and
    # everything that opens a URL reads a backslash as a slash
    host = re.split(r"[/\\?#]", s, maxsplit=1)[0].rsplit("@", 1)[-1].split(":")[0].rstrip(".")
    host = re.sub(r"^www\d?\.", "", host)
    return host if DOMAIN_RX.match(host) and not host.rsplit(".", 1)[-1].isdigit() else None


def shared_host(domain: str) -> bool:
    """A shared platform, a free host, a directory or a marketplace: never one company's own domain."""
    return any(domain == h or domain.endswith("." + h) for h in NOT_A_COMPANY_DOMAIN)


def company_domain(url) -> str | None:
    """The company's own domain from a website it published, or None for a page on a shared platform,
    a directory or a marketplace (a founder who gives their Tofler or Amazon page as the website)."""
    d = normalize_domain(url)
    if not d or shared_host(d):
        return None
    return d
