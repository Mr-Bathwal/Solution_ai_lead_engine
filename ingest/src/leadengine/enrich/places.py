"""Uttar Pradesh districts and PIN codes, read from a registered-office address."""
import re

# The 75 districts, each with the other names that appear in addresses (old names, city names).
DISTRICTS = {
    "Agra": [], "Aligarh": [], "Ambedkar Nagar": ["akbarpur"], "Amethi": ["chhatrapati shahuji maharaj nagar"],
    "Amroha": ["jyotiba phule nagar", "j p nagar"], "Auraiya": [], "Ayodhya": ["faizabad"], "Azamgarh": [],
    "Baghpat": ["bagpat"], "Bahraich": [], "Ballia": [], "Balrampur": [], "Banda": [], "Barabanki": ["bara banki"],
    "Bareilly": [], "Basti": [], "Bhadohi": ["sant ravidas nagar", "sant ravi das nagar"], "Bijnor": [],
    "Budaun": ["badaun"], "Bulandshahr": ["bulandshahar"], "Chandauli": [], "Chitrakoot": [], "Deoria": [],
    "Etah": [], "Etawah": [], "Farrukhabad": [], "Fatehpur": [], "Firozabad": ["ferozabad"],
    "Gautam Buddha Nagar": ["gautam budh nagar", "gautam buddh nagar", "gautambudh nagar", "g b nagar", "noida",
                            "greater noida"],
    "Ghaziabad": [], "Ghazipur": [], "Gonda": [], "Gorakhpur": [], "Hamirpur": [], "Hapur": ["panchsheel nagar"],
    "Hardoi": [], "Hathras": ["mahamaya nagar"], "Jalaun": ["orai"], "Jaunpur": [], "Jhansi": [], "Kannauj": [],
    "Kanpur Dehat": ["ramabai nagar"], "Kanpur Nagar": ["kanpur"], "Kasganj": ["kanshiram nagar", "kanshi ram nagar"],
    "Kaushambi": [], "Kushinagar": ["padrauna", "kushi nagar"], "Lakhimpur Kheri": ["kheri", "lakhimpur"],
    "Lalitpur": [], "Lucknow": [], "Maharajganj": ["mahrajganj"], "Mahoba": [], "Mainpuri": [], "Mathura": [],
    "Mau": [], "Meerut": [], "Mirzapur": [], "Moradabad": [], "Muzaffarnagar": ["muzaffar nagar"], "Pilibhit": [],
    "Pratapgarh": [], "Prayagraj": ["allahabad"], "Raebareli": ["rae bareli", "raibareli", "rai bareli"],
    "Rampur": [], "Saharanpur": [], "Sambhal": ["bhim nagar"], "Sant Kabir Nagar": ["santkabir nagar", "khalilabad"],
    "Shahjahanpur": [], "Shamli": ["prabuddh nagar"], "Shravasti": [], "Siddharthnagar": ["siddharth nagar"],
    "Sitapur": [], "Sonbhadra": ["sonebhadra", "robertsganj"], "Sultanpur": [], "Unnao": [],
    "Varanasi": ["banaras", "benaras", "benares"],
}
_NAMES = sorted(((alias or d.lower(), d) for d, aliases in DISTRICTS.items() for alias in [d.lower(), *aliases]),
                key=lambda x: -len(x[0]))          # "kanpur dehat" before "kanpur", "greater noida" before "noida"
_RX = [(re.compile(r"(?<![a-z])" + re.escape(n).replace(r"\ ", r"[\s.-]*") + r"(?![a-z])"), d) for n, d in _NAMES]
UP_PIN = re.compile(r"(?<!\d)(2[0-8]\d)\s?(\d{3})(?!\d)")
# PINs 20xxxx-28xxxx are the UP and Uttarakhand postal circles. These blocks are Uttarakhand's own
# (Garhwal, Dehradun, Haridwar, Kumaon); these others are split between the two states (Moradabad and
# Kashipur, Saharanpur and Roorkee, Pilibhit and Khatima), so a PIN there needs a UP district too.
UK_PIN_BLOCKS = frozenset({"246", "248", "249", "263"})
SHARED_PIN_BLOCKS = frozenset({"244", "247", "262"})
# every other state and union territory, as addresses spell them
OTHER_STATES = re.compile(r"(?<![a-z])(" + "|".join(re.escape(s).replace(r"\ ", r"\s+") for s in (
    "andhra pradesh", "arunachal pradesh", "assam", "bihar", "chhattisgarh", "chattisgarh", "goa", "gujarat", "haryana",
    "himachal pradesh", "jharkhand", "karnataka", "kerala", "madhya pradesh", "maharashtra", "manipur", "meghalaya",
    "mizoram", "nagaland", "odisha", "orissa", "punjab", "rajasthan", "sikkim", "tamil nadu", "telangana", "tripura",
    "uttarakhand", "uttaranchal", "west bengal", "delhi", "chandigarh", "jammu", "kashmir", "ladakh", "puducherry",
    "pondicherry", "andaman", "lakshadweep", "dadra", "daman")) + r")(?![a-z])")
UTTAR_PRADESH = re.compile(r"(?<![a-z])uttar\s*pradesh(?![a-z])")


def _pins(address: str):
    """(position, PIN) for each PIN in the UP circle that is not Uttarakhand's own."""
    return [(m.start(), m.group(1) + m.group(2)) for m in UP_PIN.finditer(address or "") if m.group(1) not in UK_PIN_BLOCKS]


def pincode(address: str) -> str | None:
    """The last UP PIN code (201xxx-285xxx, not an Uttarakhand block) in an address."""
    found = _pins(address)
    return found[-1][1] if found else None


def district(address: str) -> str | None:
    """The district an address names. Addresses run from the street to the state, so the district
    named last wins ("Gomti Nagar, Lucknow" -> Lucknow, not a district called in a street name)."""
    return _district_at(address)[0]


def in_up(address: str, roc: str = "") -> bool:
    """Whether a registered-office address is in Uttar Pradesh. Addresses run from the street to the
    state, so what is named last decides: "Agra Road, Bhiwandi, Thane, Maharashtra" is not in UP and
    "Delhi Road, Meerut, Uttar Pradesh" is. A district name alone is not enough (Hamirpur, Pratapgarh,
    Basti and others are also places in other states): the address must name Uttar Pradesh, carry a UP
    PIN, or the company must be registered with the Registrar of Companies at Kanpur (UP's)."""
    s = (address or "").lower()
    roc = (roc or "").lower()
    other = max((m.start() for m in OTHER_STATES.finditer(s)), default=-1)
    up = max((m.start() for m in UTTAR_PRADESH.finditer(s)), default=-1)
    dist, dist_at = _district_at(s)
    pins = [(at, pin) for at, pin in _pins(s) if pin[:3] not in SHARED_PIN_BLOCKS or dist]
    pin_at = pins[-1][0] if pins else -1
    if other > max(up, pin_at, dist_at):
        return False                       # the address ends in another state
    return up >= 0 or pin_at >= 0 or "kanpur" in roc or "uttar pradesh" in roc


def _district_at(address: str) -> tuple[str | None, int]:
    s = (address or "").lower()
    best, pos = None, -1
    taken = []
    for rx, d in _RX:
        for m in rx.finditer(s):
            if any(a <= m.start() < b for a, b in taken):
                continue        # inside a longer name already matched ("kanpur" inside "kanpur dehat")
            taken.append((m.start(), m.end()))
            if m.start() > pos:
                best, pos = d, m.start()
    return best, pos
