import { businessProfile } from './business.js';

/**
 * Step 2 of an outreach email: matching what we can offer to the business (config/offers.json).
 *
 * Two questions, kept apart:
 *
 *   - may the scheme be offered at all? That is law, so it comes from the scheme's verdict for this
 *     company (config/rules/schemes.json, or the platform's rules engine): only `eligible` and
 *     `check_required` pass, and the registration it needs first must be open to the company too.
 *   - does it suit this kind of business? That is judgement, so it is a table a person can read and
 *     change: how well each scheme fits each group of businesses.
 *
 * No AI takes part: a founder, a reviewer and the CA must all be able to see why a scheme was offered.
 */

const OPEN = new Set(['eligible', 'check_required']);
const idOf = (s) => s.scheme_id ?? s.id ?? null;

/** Whether the catalogue may still be used: after recheck_by every scheme must be checked again first. */
export const catalogueCurrent = (offers, asOf) => asOf <= offers.recheck_by;

/**
 * The offers that suit the business and are open to it, best first: [{ offer, verdict, fit }]. The
 * first two are of different families, so an email that names two does not name two halves of one.
 */
export function matchOffers(profile, lead, cfg, { asOf }) {
  const { offers } = cfg;
  if (!catalogueCurrent(offers, asOf)) return [];
  const verdicts = new Map((lead?.needs?.schemes ?? []).map((s) => [idOf(s), s]));
  // a registration we hold no verdict for is not known to be closed to the company
  const reachable = (id) => !verdicts.has(id) || OPEN.has(verdicts.get(id).verdict) || verdicts.get(id).verdict === 'held';
  const ranked = offers.schemes
    .map((offer, i) => ({ offer, i, verdict: verdicts.get(offer.scheme_id), fit: offer.fits[profile.group] ?? 0 }))
    .filter(({ offer, verdict, fit }) => fit > 0 && verdict && OPEN.has(verdict.verdict)
      && (offer.min_innovation === undefined || (profile.innovation ?? 0) >= offer.min_innovation)
      && (!offer.first_step.length || offer.first_step.some(reachable)))
    .sort((a, b) => b.fit - a.fit || a.i - b.i);
  const second = ranked.findIndex((m) => m.offer.family !== ranked[0].offer.family);
  if (second > 1) ranked.splice(1, 0, ...ranked.splice(second, 1));
  return ranked.map(({ offer, verdict, fit }) => ({ offer, verdict, fit }));
}

/**
 * The registration to begin with: { id, shared, en, hi }, or null when there is none or the company
 * already has it. `shared` says that every offer in the email starts with it.
 */
export function firstStep(matches, lead, offers) {
  const [top] = matches;
  if (!top) return null;
  const common = top.offer.first_step.filter((id) => matches.every((m) => m.offer.first_step.includes(id)));
  const id = common[0] ?? top.offer.first_step[0];
  const verdict = (lead?.needs?.schemes ?? []).find((s) => idOf(s) === id)?.verdict;
  if (!id || (verdict && !OPEN.has(verdict))) return null;
  return { id, shared: common.length > 0 && matches.length > 1, en: offers.first_steps[id].en, hi: offers.first_steps[id].hi };
}

/** What an email to this company would rest on today: { business, offers }, for the pages that show it. */
export function offersFor(company, lead, cfg, asOf) {
  const business = businessProfile(company, lead, cfg);
  return { business, offers: matchOffers(business, lead, cfg, { asOf }).map(({ offer, verdict, fit }, i) => ({ scheme_id: offer.scheme_id, title: offer.title.en, what: offer.what.en,
    verdict: verdict.verdict, fit, first_email: i < cfg.evidence.first_email_schemes })) };
}

/** One offer as the evidence pack holds it: the scheme's official name, verdict and source, and our words for it. */
export function offerFacts({ offer, verdict }, ref, group) {
  return { ref, id: offer.scheme_id, name: verdict.name, verdict: verdict.verdict, missing: verdict.missing ?? [], source_url: verdict.source_url ?? null,
    title: offer.title, subject: offer.subject, what: offer.what, note: offer.notes?.[group] ?? offer.notes?.default ?? null };
}

/** What we would do about it: the sentence every email carries, and the extra one for this group. */
export function serviceFor(group, offers) {
  const { main, extra } = offers.services;
  const more = Object.values(extra).find((x) => x.groups.includes(group)) ?? null;
  return { main, extra: more && { en: more.en, hi: more.hi } };
}

/** The schemes a message offers that may no longer be offered: closed, ruled out, or not checked again in time. */
export function withdrawnOffers(pack, lead, offers, asOf) {
  const verdicts = new Map((lead?.needs?.schemes ?? []).map((s) => [idOf(s), s.verdict]));
  return (pack?.schemes ?? []).filter((s) => !catalogueCurrent(offers, asOf) || !OPEN.has(verdicts.get(s.id)));
}
