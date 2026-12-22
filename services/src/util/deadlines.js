/**
 * A company's first-year deadlines from config/rules/deadlines.json: the same arithmetic as
 * ingest/src/leadengine/need/deadlines.py, which explains the rule format. The nightly run (Python)
 * works out every lead's dates; the public calculator (public/calculator.js) needs an answer while a
 * visitor waits, so it is worked out here. ingest/tests/test_deadline_parity.py runs both over the
 * real rules and fails on any difference, so a new rule feature must be added to both.
 *
 * Days are 'YYYY-MM-DD' strings throughout: no time zone can move one.
 */

const DAY_MS = 86_400_000;
const LAST = '9999-12-31';
const ORDER = { due_soon: 0, upcoming: 1, was_due: 2, conditional: 3, advisory: 4 };

const iso = (year, month, day) => new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
const parts = (day) => day.split('-').map(Number);

/** Whether a string is a real calendar day ('2026-02-30' is not). */
export function isDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s ?? '')) return false;
  const [y, m, d] = parts(s);
  return y >= 1000 && iso(y, m, d) === s;
}

export const addDays = (day, n) => new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);
export const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS);

/** Calendar months, as the Act counts them: 14 Oct + 2 months = 14 Dec; 31 Dec + 2 months = 28 or 29 Feb. */
export function addMonths(day, months) {
  const [y, m, d] = parts(day);
  const lastOfMonth = new Date(Date.UTC(y, m + months, 0)).getUTCDate();
  return iso(y, m + months, Math.min(d, lastOfMonth));
}

/** The dates every rule counts from. */
function anchors(incorporated) {
  const [y, m] = parts(incorporated);
  const taxYearEnd = iso(m >= 4 ? y + 1 : y, 3, 31);
  return { incorporation: incorporated, company_first_fy_end: iso(y + 1, 3, 31), llp_first_fy_end: taxYearEnd, first_tax_year_end: taxYearEnd };
}

function applies(rule, kind, typeCode) {
  const { kinds = [], type_codes: codes = null } = rule.applies_to ?? {};
  return kinds.includes(kind) && (codes === null || codes.includes(typeCode));
}

/**
 * Every rule that applies, with its date and status: due_soon | upcoming | was_due are firm;
 * conditional and advisory are not, and may have no date. Never "missed": we cannot see what a
 * company has filed.
 *
 * @param {object} company { kind: 'company'|'llp', typeCode: 'PTC'|'OPC'|'PLC'|'NPL'|'PRODUCER'|null, incorporated }
 */
export function calendarFor({ kind, typeCode = null, incorporated }, { asOf, rules, soonDays = 30 }) {
  const base = anchors(incorporated);
  const month = parts(incorporated)[1];
  const out = [];
  for (const r of rules.rules) {
    if (!applies(r, kind, typeCode)) continue;
    const condition = r.condition || r.conditional_for?.[typeCode];
    const unsettled = kind === 'llp' && (r.conditional_if_registered_in ?? []).includes(month);
    const notes = [condition, r.advisory, r.note, r.notes_by_type?.[typeCode]];
    if (kind === 'llp' && month >= 10) notes.push(r.notes_if_late_registration);
    if (kind === 'llp' && month <= 3) notes.push(r.notes_if_jan_mar_registration);
    let { law, penalty, source_url: sourceUrl } = r;
    let due = null;
    let extendedBy = null;
    if (r.due) {
      due = base[r.due.anchor];
      if (r.due.months) due = addMonths(due, r.due.months);
      due = addDays(due, (r.due.days ?? 0) + (r.due.plus_days ?? 0));
      const era = (r.by_tax_year ?? []).find((e) => base.first_tax_year_end <= e.tax_year_end_on_or_before);
      if (era) ({ law = law, penalty = penalty, source_url: sourceUrl = sourceUrl } = era);
      for (const o of rules.overrides ?? []) {
        if (!o.rules.includes(r.id) || base[o.when.anchor] !== o.when.equals) continue;
        if (o.due) [due, extendedBy] = [o.due, o.id];
        notes.push(o.note);
      }
    }
    const daysLeft = due === null ? null : daysBetween(asOf, due);
    let status;
    if (due === null) status = r.advisory ? 'advisory' : 'conditional';
    else if (condition || unsettled) status = 'conditional';
    else if (daysLeft < 0) status = 'was_due';
    else status = daysLeft <= soonDays ? 'due_soon' : 'upcoming';
    out.push({ id: r.id, title: r.title, form: r.form_by_type?.[typeCode] ?? r.form, due, status, days_left: daysLeft, law, penalty,
      service: r.service ?? '', note: notes.filter(Boolean).join(' ') || null, source_url: sourceUrl, verified_on: r.verified_on ?? null, extended_by: extendedBy });
  }
  return out.sort((a, b) => ORDER[a.status] - ORDER[b.status] || (a.due ?? LAST).localeCompare(b.due ?? LAST));
}
