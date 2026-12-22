"""Names written in Devanagari: romanized, compared by consonant skeleton, and only ever sent to review."""
from leadengine.kb.entities import Startup
from leadengine.kb.match import CompanyIndex, company_from, decide, match_all, transliterated_candidates
from leadengine.names import has_devanagari, normalize_name, romanize, skeleton, skeleton_keys


def test_romanize_common_names():
    assert romanize("श्री") == "shree"
    assert romanize("वैध्रा") == "vaidhraa"
    assert romanize("एग्रो") == "egro"
    assert romanize("राम") == "raam"
    assert romanize("कमल") == "kamal"                 # a word's last inherent "a" is dropped
    assert romanize("गंगा") == "gangaa"               # anusvara
    assert romanize("लक्ष्मी") == "lakshmee"
    assert romanize("फ़ूड्स") == "foods"              # nukta
    assert romanize("२०२६") == "2026"
    assert romanize("ABC टेक") == "ABC tek"           # mixed scripts: only the Devanagari changes


def test_skeleton_folds_spellings():
    assert skeleton("vaidhraa") == skeleton("vaidhra") == "vdr"
    assert skeleton("lakshmee") == skeleton("laxmi") == "lksm"
    assert skeleton("egro") == skeleton("agro") == "gr"
    assert skeleton("phool") == skeleton("fool")


def test_generic_hindi_words_count_as_generic():
    hindi = normalize_name("श्री वैध्रा टेक्नोलॉजीज प्राइवेट लिमिटेड")
    assert hindi.legal_form == "pvt ltd"
    english = normalize_name("SHRI VAIDHRA TECHNOLOGIES PRIVATE LIMITED")
    assert skeleton_keys(hindi.clean) & skeleton_keys(english.clean)


def test_hindi_legal_forms_and_invisible_characters():
    # the short and the variant spellings of the forms, which once left a public "ltd" with the word in the name
    for written, form in (("प्रा. लि.", "pvt ltd"), ("प्रा० लि०", "pvt ltd"), ("प्राईवेट लिमिटेड", "pvt ltd"), ("प्रायवेट लिमिटेड", "pvt ltd"),
                          ("एल.एल.पी.", "llp"), ("ओपीसी प्राइवेट लिमिटेड", "opc pvt ltd")):
        k = normalize_name(f"श्री राम {written}")
        assert (k.clean, k.legal_form) == ("श्री राम", form), written
    # a zero-width joiner, a soft hyphen or a zero-width space does not split a word
    assert normalize_name("क्\u200dषितिज टेक प्राइवेट लिमिटेड").clean == "क्षितिज टेक"
    assert normalize_name("Soft\u00adware Hub Pvt Ltd").clean == "software hub"
    assert romanize("क्\u200dषितिज") == "kshitij"
    # an accented letter is its plain letter, not dropped ("caf coffee" once equalled a "CAF COFFEE")
    assert normalize_name("Café Coffee Pvt Ltd").clean == "cafe coffee"
    assert normalize_name("Ram Tech (P) Ltd").legal_form == "pvt ltd", "Latin forms unchanged"


def test_romanize_spellings_names_use():
    assert romanize("सिंह") == "singh"                 # anusvara before ह
    assert romanize("ज्ञान") == "gyaan"                # ज्ञ is "gy", as in Gyan
    assert romanize("ॐ") == "om"
    assert skeleton(romanize("सिंह")) == skeleton("singh")


def test_short_skeletons_are_not_keys():
    assert skeleton_keys("ab") == set()          # "ab" has a one-letter skeleton: too common to mean anything


def _startup(names, entity="Private Limited", year=2026, key="UPLC_30000021"):
    return Startup(key=key, names=list(names), entity_type=entity, year=year)


def _index(*rows):
    return CompanyIndex([company_from(cid, name, "company", inc) for cid, name, inc in rows])


def test_devanagari_name_reaches_review_never_a_link():
    s = _startup(["श्री वैध्रा एग्रो प्राइवेट लिमिटेड"])
    idx = _index(("U01100UP2026PTC200021", "SHRI VAIDHRA AGRO PRIVATE LIMITED", "2026-05-16"),
                 ("U01100UP2026PTC200022", "VAISHNAVI DAIRY PRIVATE LIMITED", "2026-05-20"))
    assert has_devanagari(s.names[0])
    cands = transliterated_candidates(s, idx)
    assert [c.company_id for c in cands] == ["U01100UP2026PTC200021"]
    d = decide(s, idx, [], cands, {})
    assert d.status == "review"
    assert "Devanagari" in d.evidence["why_review"]
    decisions, own, _ = match_all({s.key: s}, idx, use_splink=False)
    assert decisions[s.key].status == own[s.key].status == "review"


def test_reviewer_decision_still_wins():
    s = _startup(["श्री वैध्रा एग्रो प्राइवेट लिमिटेड"])
    idx = _index(("U01100UP2026PTC200021", "SHRI VAIDHRA AGRO PRIVATE LIMITED", "2026-05-16"))
    cands = transliterated_candidates(s, idx)
    d = decide(s, idx, [], cands, {"U01100UP2026PTC200021": {"decision": "same", "decided_by": "reviewer@x"}})
    assert d.status == "linked" and d.method == "manual"
    d = decide(s, idx, [], cands, {"U01100UP2026PTC200021": {"decision": "different", "decided_by": "reviewer@x"}})
    assert d.status == "unlinked"


def test_other_legal_form_and_crowded_skeletons_are_skipped():
    s = _startup(["श्री वैध्रा एग्रो एलएलपी"], entity="LLP")
    idx = _index(("U01100UP2026PTC200021", "SHRI VAIDHRA AGRO PRIVATE LIMITED", "2026-05-16"))
    assert transliterated_candidates(s, idx) == []           # the founder says LLP; this is a company
    crowd = _index(*[(f"U01100UP2026PTC2001{i:02d}", "AGRA KRISHI PRIVATE LIMITED", "2026-05-16") for i in range(6)])
    s2 = _startup(["एग्रो कृषि प्राइवेट लिमिटेड"])
    assert transliterated_candidates(s2, crowd) == []        # six companies share the skeleton: says nothing


def test_english_names_are_untouched():
    s = _startup(["Shri Vaidhra Agro Private Limited"])
    idx = _index(("U01100UP2026PTC200021", "SHRI VAIDHRA AGRO PRIVATE LIMITED", "2026-05-16"))
    assert transliterated_candidates(s, idx) == []           # English names go through the exact and Splink paths
