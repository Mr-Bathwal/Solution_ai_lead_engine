import { businessProfile } from './business.js';
import { firstStep, matchOffers, offerFacts, serviceFor } from './match.js';
import { canonicalJson, sha256 } from '../util/canonical.js';
import { normalizeEmail, emailIsPersonal } from '../util/normalize.js';

/**
 * The evidence pack (design 7.5): everything a message to one company may say, and nothing else.
 * Drafts are written only from it, the quality check holds every date, number and form name in a
 * draft against it, and the person who approves a draft sees it beside the draft.
 *
 * It holds company-level facts only (name, identifier, incorporation date, legal form, district), what
 * the company does (business.js), the schemes that suit it and are open to it, each with its verdict
 * and official source (match.js), and what we would do about them. Never a director, a portal team
 * member or a person's contact details, and never a filing date: those are on the company's page.
 *
 * The pack carries whether the rules it uses are confirmed by a CA; the compliance gate refuses to
 * send a message whose pack says they are not (design 7.4).
 */

export const PACK_VERSION = 'pack-v2';   // v2: the business and the schemes that suit it; no longer the filing dates

const MONTHS = {
  en: ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'],
  hi: ['जनवरी', 'फ़रवरी', 'मार्च', 'अप्रैल', 'मई', 'जून', 'जुलाई', 'अगस्त', 'सितंबर', 'अक्टूबर', 'नवंबर', 'दिसंबर'],
};

/** "2026-11-13" -> "13 November 2026" (or "13 नवंबर 2026"). */
export function formatDate(iso, language = 'en') {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso ?? '');
  if (!m) return null;
  return `${Number(m[3])} ${(MONTHS[language] ?? MONTHS.en)[Number(m[2]) - 1]} ${m[1]}`;
}

/** The IST calendar day of an instant, 'YYYY-MM-DD'. */
export function istDate(at = new Date()) {
  return new Date(at.getTime() + 5.5 * 3_600_000).toISOString().slice(0, 10);
}

const KEEP_UPPER = new Set(['LLP', 'OPC', 'IT', 'AI', 'IOT', 'HR', 'EV', 'UP', 'II', 'III', 'IV', 'PVT', 'LTD', 'BPO', 'KPO', 'ERP', 'CRM', 'SAAS', 'B2B', 'D2C', 'ML', 'AR', 'VR', 'NGO', 'MSME']);

/** Endings that read as a web address when they close a word: "TRIPKART.COM" is "Tripkart.com". */
const WEB_ENDINGS = new Set(['COM', 'IN', 'AI', 'IO', 'CO', 'ORG', 'NET']);

/**
 * A company's name as a person would write it. MCA keeps names in capitals; the portals' legal name,
 * when it is the same name in mixed case, is used as written. Otherwise each word is capitalised,
 * keeping common abbreviations in capitals and initials as initials ("M.K.P. Services (India)").
 */
export function displayName(company) {
  const mca = String(company?.name ?? '').trim();
  const portal = company?.attrs?.legal_name?.value;
  if (typeof portal === 'string' && portal.trim() && portal.trim().toUpperCase() === mca.toUpperCase() && portal !== portal.toUpperCase()) return portal.trim();
  if (mca !== mca.toUpperCase()) return mca;
  return mca.toLowerCase().split(/(\s+|[-().&/])/).map((w, i, all) => {
    if (all[i - 1] === '.' && (all[i - 2]?.length ?? 0) >= 3 && WEB_ENDINGS.has(w.toUpperCase()) && !all[i + 1]?.trim()) return w;
    if (KEEP_UPPER.has(w.toUpperCase())) return w.toUpperCase();
    return w ? w.charAt(0).toUpperCase() + w.slice(1) : w;
  }).join('');
}

const attr = (c, k) => c?.attrs?.[k]?.value ?? null;

/**
 * Whether a CA has confirmed the deadline rules, and whether the scheme verdicts may be shown (the
 * platform's rules engine gave them, or a CA confirmed ours). A first email needs both
 * (needs.rules_confirmed); a deadline reminder needs only the dates, so a night on which the platform
 * cannot answer does not cost a founder a reminder. Leads written before the two were kept apart have
 * only rules_confirmed.
 */
export const datesConfirmed = (needs) => (needs?.deadlines_confirmed ?? needs?.rules_confirmed) === true;
export const schemesConfirmed = (needs) => (needs?.schemes_confirmed ?? needs?.rules_confirmed) === true;

/**
 * Who a first email goes to: the registered email from the MCA master data (published under the
 * Companies Act). With recipient.use_website_email on, a role address the company publishes on its
 * own website is used instead when there is no registered email, when the registered email is a
 * person's (company-level data first, design 11), or when an address check has ruled the registered
 * one out (registeredUnusable). Returns null when there is no usable address. `personal` says the
 * address is a person's mailbox rather than a role address; the approver sees that.
 */
export function recipientFor(company, recipientCfg = {}, { registeredUnusable = false } = {}) {
  const a = company?.attrs?.registered_email;
  const address = normalizeEmail(a?.value);
  const registered = address
    ? { address, source: a.source ?? 'mca', legal_basis: 'published_under_law', personal: a.personal === true || emailIsPersonal(address) }
    : null;
  const w = company?.attrs?.website_email;
  const site = recipientCfg?.use_website_email && normalizeEmail(w?.value) && !emailIsPersonal(normalizeEmail(w.value))
    ? { address: normalizeEmail(w.value), source: 'company_website', legal_basis: 'published_by_company', personal: false,
      domain: w.ref?.domain ?? normalizeEmail(w.value).split('@')[1] }
    : null;
  if (site && (!registered || registered.personal || registeredUnusable)) return site;
  return registeredUnusable ? null : registered;
}

/**
 * Builds the pack for one company from its record and its lead. Returns { pack, hash } or
 * { pack: null, reason } when there is nothing a message could truthfully offer.
 *
 * `business` is the profile from understandBusiness (business.js); without one the records give it.
 * `mentioned` are the scheme ids earlier messages named. A first email offers the best
 * evidence.first_email_schemes. A follow-up recalls the best of those and adds the next one, and a
 * new-need message is about the next one alone; both look no further than evidence.max_schemes down
 * the list, so a scheme that barely fits is never the reason to write again.
 */
export function buildEvidencePack(company, lead, cfg, { asOf = istDate(), kind = 'first_touch', business = null, mentioned = [] } = {}) {
  if (!company) return { pack: null, reason: 'no company record' };
  if (!lead?.needs) return { pack: null, reason: 'no needs worked out for this company yet' };
  const profile = business ?? businessProfile(company, lead, cfg);
  const matches = matchOffers(profile, lead, cfg, { asOf });
  const said = new Set(mentioned);
  const next = matches.slice(0, cfg.evidence.max_schemes).find((m) => !said.has(m.offer.scheme_id));
  const recalled = matches.find((m) => said.has(m.offer.scheme_id));
  const chosen = kind === 'first_touch' ? matches.slice(0, cfg.evidence.first_email_schemes)
    : kind === 'follow_up' ? [recalled, next].filter(Boolean) : [next].filter(Boolean);
  if (!chosen.length) return { pack: null, reason: kind === 'new_need' ? 'no scheme that earlier messages did not mention' : 'no scheme that suits this business is open to it' };
  const pack = {
    version: PACK_VERSION,
    as_of: asOf,
    company: {
      id: company._id,
      name: displayName(company),
      kind: company.kind ?? 'company',
      legal_form: attr(company, 'company_type'),
      incorporated: attr(company, 'incorporation_date'),
      district: attr(company, 'registered_district') ?? attr(company, 'district'),
    },
    business: { line: profile.line, group: profile.group, text: profile.text, focus: profile.focus, basis: profile.basis, confidence: profile.confidence, why: profile.why },
    schemes: chosen.map((m, i) => offerFacts(m, `S${i + 1}`, profile.group)),
    first_step: firstStep(chosen, lead, cfg.offers),
    service: serviceFor(profile.group, cfg.offers),
    rules: { confirmed: lead.needs.rules_confirmed === true, version: lead.needs.rules_version ?? null },
  };
  return { pack, hash: packHash(pack) };
}

export const packHash = (pack) => sha256(canonicalJson(pack));

/**
 * What a draft may contain, from its pack: the dates (written as messages write them), and every number
 * and identifier that appears anywhere in the pack's text.
 */
export function packFacts(pack) {
  const dates = new Set();
  const strings = [];
  const walk = (v) => {
    if (typeof v === 'string') {
      strings.push(v);
      if (/^\d{4}-\d{2}-\d{2}$/.test(v)) for (const lang of Object.keys(MONTHS)) dates.add(formatDate(v, lang));
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(pack);
  const text = [...strings, ...dates].join('\n');
  const numbers = new Set(text.match(/\d+(?:[.,]\d+)*/g) ?? []);
  return { dates, numbers, text, companyName: pack.company?.name ?? '', companyId: pack.company?.id ?? '' };
}
