import { formatDate, istDate } from '../outreach/evidence.js';
import { calendarFor, isDay } from '../util/deadlines.js';
import { calendarFile } from '../util/ics.js';

/**
 * The public deadline calculator (PUBLIC_BASE_URL/deadlines): a founder picks the company type and
 * the date of incorporation and gets the first-year filing dates, with the law, and a calendar file.
 * It asks for nothing about any person and keeps nothing.
 *
 * It answers from config/rules/deadlines.json, like every email. A wrong date costs a founder money,
 * so it is served only when all three hold (calculatorState):
 *   - config/outreach.json `calculator.enabled` is true;
 *   - a CA has signed the rules (confirmed_by and confirmed_on);
 *   - no rule still carries a question for the CA (open_for_ca).
 * Until then the address answers "not found"; only the demonstration shows it, marked as a draft.
 */

export const COMPANY_TYPES = [
  { id: 'private', label: 'Private limited company', kind: 'company', typeCode: 'PTC' },
  { id: 'opc', label: 'One person company (OPC)', kind: 'company', typeCode: 'OPC' },
  { id: 'llp', label: 'Limited liability partnership (LLP)', kind: 'llp', typeCode: null },
  { id: 'public', label: 'Public limited company', kind: 'company', typeCode: 'PLC' },
  { id: 'section8', label: 'Section 8 company (not for profit)', kind: 'company', typeCode: 'NPL' },
  { id: 'producer', label: 'Producer company', kind: 'company', typeCode: 'PRODUCER' },
];

/** Whether the calculator may be served, and if not, why. */
export function calculatorState(outreachCfg, rules) {
  const enabled = outreachCfg?.calculator?.enabled === true;
  const signed = Boolean(String(rules?.confirmed_by ?? '').trim()) && isDay(rules?.confirmed_on);
  const open = [...(rules?.rules ?? []), ...(rules?.overrides ?? [])].filter((r) => r.open_for_ca).map((r) => r.id);
  return { enabled, signed, open, live: enabled && signed && open.length === 0 };
}

/** The visitor's question from the address, or what is wrong with it, field by field. */
export function readQuestion(params, { rules, today }) {
  const values = { type: String(params.get('type') ?? '').slice(0, 20), date: String(params.get('date') ?? '').slice(0, 20) };
  const asked = params.has('type') || params.has('date');
  const from = rules.covers.incorporated_from;
  const type = COMPANY_TYPES.find((t) => t.id === values.type) ?? null;
  const errors = {};
  if (asked && !type) errors.type = 'Choose the type of company.';
  if (asked) {
    if (!isDay(values.date)) errors.date = 'Give the full date from the certificate of incorporation: day, month and year.';
    else if (values.date > today) errors.date = 'That date is still to come. Give the date on the certificate of incorporation.';
    else if (values.date < from) errors.date = `This page works for companies registered on or after ${formatDate(from)}. Older companies had other first-year dates.`;
  }
  return { asked, values, type, errors, ok: asked && Object.keys(errors).length === 0 };
}

/**
 * The dates for a valid question, in the groups the page shows. "Conditional" covers two things a
 * founder must not confuse: a filing that is required but whose date depends on the company (`varies`:
 * the yearly filings of an LLP that may choose a longer first year, an OPC's auditor), and one that may
 * not be required at all (`depends`: DPT-3, GST).
 */
export function answer({ type, date }, { rules, today }) {
  const items = calendarFor({ kind: type.kind, typeCode: type.typeCode, incorporated: date }, { asOf: today, rules });
  const of = (...statuses) => items.filter((d) => statuses.includes(d.status));
  const month = Number(date.slice(5, 7));
  const required = new Set(rules.rules.filter((r) => r.always_applies || (type.kind === 'llp' && r.conditional_if_registered_in?.includes(month))).map((r) => r.id));
  const conditional = of('conditional');
  return { type, date, ahead: of('due_soon', 'upcoming'), past: of('was_due'), advisory: of('advisory'),
    varies: conditional.filter((d) => required.has(d.id)), depends: conditional.filter((d) => !required.has(d.id)) };
}

const isForm = (form) => /\d/.test(form ?? '') && !/no MCA/i.test(form);

/** The form's name if there is one to file; null for "Minutes (no MCA form)" and the like. */
export const formName = (d) => (isForm(d.form) ? d.form : null);

/** The calendar file: only firm dates still ahead. Null when there are none. */
export function answerFile({ type, date, ahead }, { org, baseUrl, now }) {
  if (!ahead.length) return null;
  const host = URL.canParse(baseUrl ?? '') ? new URL(baseUrl).hostname : 'lead-engine.invalid';
  const what = `${type.label}, ${type.kind === 'llp' ? 'registered' : 'incorporated'} ${formatDate(date)}`;
  return calendarFile(ahead.map((d) => ({
    uid: `${d.id}-${type.id}-${date}@${host}`,
    day: d.due,
    title: `Last day: ${formName(d) ? `${formName(d)}, ` : ''}${d.title.charAt(0).toLowerCase()}${d.title.slice(1)}`,
    text: [`For: ${what}.`, `Law: ${d.law}.`, d.note, `Worked out by ${org.name} on ${formatDate(istDate(now))}. A date can be extended or changed after that: check before you rely on it.`]
      .filter(Boolean).join('\n'),
    url: d.source_url,
  })), { producer: `${org.name}//Filing deadlines`, now });
}
