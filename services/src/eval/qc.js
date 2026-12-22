import { buildEvidencePack } from '../outreach/evidence.js';
import { qualityCheck } from '../outreach/qc.js';
import { PAGE_URL, UNSUBSCRIBE_URL, closingBlocks, shortName, templateDraft } from '../outreach/templates.js';
import { sampleSchemes } from '../util/sample_schemes.js';

/**
 * The quality-check test set (design 7.10: "at least 100 labelled drafts per failure type"). Real
 * labelled drafts come from the approval queue as reviewers reject and edit; until there are enough,
 * this set is generated: 60 fictional companies in ten lines of business, each drafted by the reviewed
 * templates in English and Hindi as a first email, a follow-up and a new-need message, and every clean
 * draft broken in one known way per fault. Every check has at least one fault that only it, or it among
 * others, must catch; a fault that does not apply to a draft (a fake "Re:" on a follow-up) is skipped.
 *
 * It measures the rules, which are code: a regression test for them, run by `lead-engine eval:qc`
 * and by the test suite. When the AI review is switched from advice to a gate, the same set measures
 * how often it agrees.
 */

const FIRST = ['Aarohan', 'Bhoomi', 'Chandra', 'Dhruv', 'Ekam', 'Falak', 'Gagan', 'Hriday', 'Ishaan', 'Jyoti', 'Kaveri', 'Lakshya', 'Mitra', 'Nakshatra', 'Ojas'];
/** What each company does: its name's second word, its activity code and how innovative the classifier found it. */
const TRADES = [['Infotech', '62011', 70], ['Foods', '10712', 25], ['Traders', '46309', 10], ['Pharma', '21002', 55], ['Steelworks', '25119', 20],
  ['Builders', '41001', 10], ['Logistics', '49231', 25], ['Consulting', '70200', 20], ['Circuits', '26109', 65], ['Learning', '85500', 45]];
const DISTRICTS = ['Lucknow', 'Kanpur Nagar', 'Gautam Buddha Nagar', 'Varanasi', 'Prayagraj', 'Agra', 'Ghaziabad', 'Gorakhpur'];
const AS_OF = '2026-12-22';
const FIRST_SENT = '2026-12-15';
const ORG = { name: 'SolutionAI', legal_name: 'SolutionAI Private Limited', website: 'https://solutionai.in' };
const SENDER = { name: 'Asha Verma', title: 'Founder support' };
/** Someone the engine knows at each company: no email may name them. */
const DIRECTOR = 'Revati Oberoy';
const DAY = 86_400_000;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

function fixture(i) {
  const [trade, code, innovation] = TRADES[i % TRADES.length];
  const cin = `U${code}UP2026PTC${String(900000 + i).padStart(6, '0')}`;
  const company = { _id: cin, kind: 'company', name: `${FIRST[i % FIRST.length]} ${trade} Private Limited`.toUpperCase(),
    attrs: { incorporation_date: { value: addDays('2026-05-01', (i * 37) % 230) }, company_type: { value: 'Private Limited Company' }, nic_code: { value: code },
      district: { value: DISTRICTS[i % DISTRICTS.length] } } };
  const lead = { company_id: cin, score: { theme: { innovation, evidence: [] } }, needs: { rules_confirmed: true, rules_version: 'test', deadlines: [], schemes: sampleSchemes(code) } };
  return { company, lead };
}

/** Puts a sentence in a paragraph of its own after the greeting: { en, hi } or one text for both. */
const insert = (say) => (d, l) => ({ ...d, body: d.body.replace('\n\n', `\n\n${typeof say === 'string' ? say : say[l]}\n\n`) });
const swap = (from, to) => (d, l, p) => ({ ...d, body: d.body.replace(from(p, l), to(p, l)) });
/** A scheme of the catalogue that is not in this pack. */
const NOT_MATCHED = (p) => ['up_food_processing_subsidy', 'startup_tax_holiday'].find((id) => !p.schemes.some((s) => s.id === id));
const OTHER_SCHEME = { up_food_processing_subsidy: { en: 'The UP food processing subsidy may fit too.', hi: 'UP फ़ूड प्रोसेसिंग सब्सिडी भी काम आ सकती है।' },
  startup_tax_holiday: { en: 'The startup tax holiday may fit too.', hi: 'स्टार्टअप टैक्स हॉलिडे भी काम आ सकता है।' } };
const first = (kind) => kind === 'first_touch';

/** The faults: each breaks one rule, which is the check that must catch it. `applies(kind, language, pack)`. */
export const FAULTS = [
  // the facts
  { check: 'facts.dates', name: 'an invented date', apply: insert({ en: 'There was also a filing due by 3 January 2025.', hi: '3 जनवरी 2025 तक भी एक फ़ाइलिंग थी।' }) },
  { check: 'facts.dates', name: 'a date in figures', apply: insert('See you on 28/12/2026.') },
  { check: 'facts.forms', name: 'a form not in the pack', apply: insert('MGT-7 is due as well.') },
  { check: 'facts.sections', name: 'an invented section of the law', apply: insert({ en: 'This comes under section 248 of the Act.', hi: 'यह धारा 248 के अंतर्गत आता है।' }) },
  { check: 'facts.amounts', name: 'an amount changed', applies: (k, l, p) => /₹[\d,]+/.test(p.schemes.at(-1).what[l]), apply: (d) => ({ ...d, body: d.body.replace(/₹[\d,]+/, '₹77') }) },
  { check: 'facts.amounts_match_schemes', name: 'an amount given to another scheme', applies: (k, l, p) => p.schemes.length > 1 && /₹[\d,]+/.test(JSON.stringify(p.schemes[0])) && !/₹[\d,]+/.test(JSON.stringify(p.schemes[1])),
    apply: (d, l, p) => insert(`${p.schemes[1].title[l]}: ${/₹[\d,]+(?: (?:lakh|crore|लाख|करोड़))?/.exec(p.schemes[0].what[l])[0]}`)(d, l) },
  { check: 'facts.numbers', name: 'an invented amount', apply: insert('The fee is 4999 only.') },
  { check: 'facts.identifiers', name: 'another company\'s CIN', apply: insert('Ref U74999DL2019PTC123456.') },
  { check: 'facts.company_named', name: 'the company not named', apply: (d, l, p) => ({ subject: d.subject, body: d.body.replaceAll(p.company.name, l === 'hi' ? 'आपकी कंपनी' : 'your company') }) },
  { check: 'facts.no_other_company', name: 'another company named', apply: insert('We did the same for Vezras Technologies Private Limited.') },
  { check: 'facts.digits', name: 'digits of another script', apply: insert('Call us at ٣٤.') },
  // the business and the offer
  { check: 'business.named', name: 'the wrong business', applies: first, apply: swap((p, l) => p.business.text[l], (p, l) => (l === 'hi' ? 'बीमा' : 'insurance broking')) },
  { check: 'offers.named', name: 'a matched scheme left out', applies: (k) => k !== 'follow_up', apply: (d, l, p) => ({ ...d, body: d.body.replaceAll(p.schemes[0].title[l], l === 'hi' ? 'एक योजना' : 'A scheme') }) },
  { check: 'offers.no_other_scheme', name: 'a scheme that was not matched', apply: (d, l, p) => insert(OTHER_SCHEME[NOT_MATCHED(p)])(d, l) },
  { check: 'offers.no_other_scheme', name: 'a scheme no email may offer', apply: insert({ en: 'You could look at the Startup India Seed Fund as well.', hi: 'आप SISFS भी देख सकते हैं।' }) },
  { check: 'offers.no_promise', name: 'a promise that it qualifies', apply: insert({ en: 'Your company is eligible for this support.', hi: 'आपकी कंपनी इस योजना के लिए पात्र है।' }) },
  { check: 'offers.no_promise', name: 'a promise that it will be paid', apply: insert({ en: 'You will receive the money in your account.', hi: 'यह पैसा आपको ज़रूर मिलेगा।' }) },
  { check: 'offers.hedged', name: 'offers with no "may"', apply: (d) => ({ ...d, body: d.body.replace(/\b(?:may|might|could)\b/g, 'will').replace(/आ सकत[ािी]/g, 'आत') }) },
  { check: 'style.no_date_list', name: 'a list of dates', apply: (d, l, p) => insert(l === 'hi' ? '15 दिसंबर 2026, 22 दिसंबर 2026' : '15 December 2026, 22 December 2026')(d, l, p) },
  { check: 'style.one_question', name: 'two questions', apply: insert({ en: 'Have you hired anyone yet?', hi: 'क्या आपने किसी को रखा है?' }) },
  { check: 'style.one_question', name: 'no question', apply: (d) => ({ ...d, body: d.body.replace('?', '.') }) },
  // links, the opt-out and the closing
  { check: 'links.page_once', name: 'no page link', apply: (d) => ({ ...d, body: d.body.replace(PAGE_URL, '') }) },
  { check: 'links.page_once', name: 'the page link twice', apply: (d) => ({ ...d, body: `${d.body}\n${PAGE_URL}` }) },
  { check: 'links.unsubscribe_once', name: 'no unsubscribe link', apply: (d) => ({ ...d, body: d.body.replace(UNSUBSCRIBE_URL, '') }) },
  { check: 'links.no_others', name: 'another link', apply: insert('More at https://example.com/offer') },
  { check: 'opt_out.words', name: 'no opt-out sentence', apply: (d) => ({ ...d, body: d.body.split('\n\n').filter((b) => !/unsubscribe/i.test(b)).join('\n\n') + `\n\n${UNSUBSCRIBE_URL}` }) },
  { check: 'closing.signature', name: 'another signature', apply: (d) => ({ ...d, body: d.body.replace(SENDER.name, 'The Team') }) },
  { check: 'closing.why', name: 'the reason for the email changed', apply: (d) => ({ ...d, body: d.body.replace(/Ministry of Corporate Affairs|MCA/, 'public') }) },
  // language and tone
  { check: 'language', name: 'the wrong language', apply: (d, l) => (l === 'hi' ? { ...d, body: d.body.replace(/[ऀ-ॿ]+/g, 'word') } : insert('धन्यवाद।')(d, l)) },
  { check: 'tone.banned_phrases', name: 'urgency', apply: insert('Act now, this is your last chance.') },
  { check: 'tone.no_missed_claim', name: 'a claim that a filing was missed', apply: insert('You have missed the deadline for this filing.') },
  { check: 'tone.no_pressure', name: 'pressure in other words', apply: insert({ en: 'Please do not delay.', hi: 'कृपया देर न करें।' }) },
  { check: 'tone.exclamations', name: 'exclamation marks', apply: insert('Great news!! Read on!') },
  { check: 'subject.not_shouted', name: 'a subject in capitals', apply: (d, l, p) => ({ ...d, subject: `${shortName(p.company.name).toUpperCase()}: IMPORTANT GRANT OFFER` }) },
  { check: 'subject.honest', name: 'a fake "Re:"', applies: (k) => k !== 'follow_up', apply: (d) => ({ ...d, subject: `Re: ${d.subject}` }) },
  { check: 'subject.one_line', name: 'a subject on two lines', apply: (d) => ({ ...d, subject: `${d.subject}\nBcc` }) },
  // privacy and length
  { check: 'privacy.no_contacts', name: 'a phone number', apply: insert('Call 98765 43210.') },
  { check: 'privacy.no_contacts', name: 'an email address', apply: insert('Write to asha.verma@vezras.example.') },
  { check: 'privacy.no_person_named', name: 'a director named', apply: insert(`We wrote to ${DIRECTOR} too.`) },
  { check: 'length.subject', name: 'a subject too long', apply: (d) => ({ ...d, subject: `${d.subject} ${'and more '.repeat(10)}` }) },
  { check: 'length.body', name: 'too long', apply: (d) => ({ ...d, body: d.body.replace('\n\n', `\n\n${'We help with papers. '.repeat(70)}\n\n`) }) },
];

/** The clean drafts: { kind, language, pack, draft, closing }. */
export function cleanDrafts(cfg, { companies = 60 } = {}) {
  const out = [];
  for (let i = 0; i < companies; i += 1) {
    const { company, lead } = fixture(i);
    const said = buildEvidencePack(company, lead, cfg, { asOf: AS_OF }).pack?.schemes.map((s) => s.id) ?? [];
    for (const language of ['en', 'hi']) {
      let firstSubject = null;
      for (const kind of ['first_touch', 'follow_up', 'new_need']) {
        const { pack } = buildEvidencePack(company, lead, cfg, { asOf: AS_OF, kind, mentioned: first(kind) ? [] : said });
        if (!pack) continue;
        if (!first(kind)) pack.thread = { first_sent_on: FIRST_SENT, first_subject: firstSubject };
        if (kind === 'new_need') pack.need = { type: 'scheme', id: `s:${pack.schemes[0].id}`, ref: 'S1' };
        const context = { kind, language, sender: SENDER, org: ORG };
        const draft = templateDraft(pack, { ...context, firstSubject, firstSentOn: FIRST_SENT });
        if (first(kind)) firstSubject = draft.subject;
        out.push({ kind, language, pack, draft, closing: closingBlocks(pack, context) });
      }
    }
  }
  return out;
}

/** Runs the set. `cfg`: loadConfig() (its outreach part is used). Returns { summary, misses }. */
export function evalQc(cfg, { companies = 60 } = {}) {
  const o = cfg.outreach ?? cfg;
  const clean = cleanDrafts(o, { companies });
  const check = (draft, c) => qualityCheck(draft, c.pack, { kind: c.kind, language: c.language, cfg: o, org: ORG, names: [DIRECTOR], closing: c.closing }).checks;
  let falsePositives = 0;
  const fpChecks = {};
  const ran = new Set();
  for (const c of clean) {
    const checks = check(c.draft, c);
    for (const k of checks) ran.add(k.id);
    const failed = checks.filter((k) => !k.ok);
    if (failed.length) falsePositives += 1;
    for (const k of failed) fpChecks[k.id] = (fpChecks[k.id] ?? 0) + 1;
  }
  const byFault = {};
  const misses = [];
  for (const f of FAULTS) {
    const key = `${f.check}: ${f.name}`;
    const row = { cases: 0, caught: 0 };
    for (const c of clean) {
      if (f.applies && !f.applies(c.kind, c.language, c.pack)) continue;
      const broken = f.apply(c.draft, c.language, c.pack);
      if (broken.subject === c.draft.subject && broken.body === c.draft.body) continue;   // the fault does not apply to this draft
      row.cases += 1;
      const checks = check(broken, c);
      if (checks.some((x) => x.id === f.check && !x.ok)) row.caught += 1;
      else if (misses.length < 50) misses.push({ fault: key, kind: c.kind, language: c.language, failed: checks.filter((x) => !x.ok).map((x) => x.id) });
    }
    byFault[key] = row;
  }
  const cases = Object.values(byFault).reduce((n, r) => n + r.cases, 0);
  const caught = Object.values(byFault).reduce((n, r) => n + r.caught, 0);
  const tested = new Set(FAULTS.filter((f) => byFault[`${f.check}: ${f.name}`].cases).map((f) => f.check));
  return {
    summary: { clean_drafts: clean.length, false_positives: falsePositives, false_positive_checks: fpChecks, checks: ran.size, checks_without_a_fault: [...ran].filter((id) => !tested.has(id)),
      fault_types: FAULTS.length, broken_drafts: cases, caught, missed: cases - caught, by_fault: byFault },
    misses,
  };
}
