import { createHmac, timingSafeEqual } from 'node:crypto';
import { PURPOSES as CONSENT_PURPOSES } from '../consent/ledger.js';
import { stopOutreach } from '../outreach/stop.js';
import { normalizeEmail, normalizePhone } from '../util/normalize.js';

/**
 * Events from the platform (design 7.9 and 8, "Service requests and payments: Platform -> engine"):
 * a founder signed up, raised a service request, or paid through Razorpay. The platform POSTs them to
 * /api/events on the Admin server, signed with PLATFORM_EVENTS_SECRET:
 *
 *   X-Signature: sha256=<hex HMAC-SHA256 of the raw body>
 *   { "events": [ { "id": "evt_123", "type": "paid", "at": "2026-11-24T10:00:00+05:30",
 *                   "company_id": "U62099UP2026PTC300001", "amount_paise": 499900,
 *                   "service": "gst_registration", "reference": "pay_ABC" } ] }
 *
 * Each becomes one activity (idem_key platform:<id>, so a resent event is recorded once), linked to
 * the company's lead with its holdout flag and what the engine had done before it: the first and
 * last touch, and whether the company was contacted at all. That is what attribution reads. A payment
 * makes the lead a customer, holdout or not, so the holdout group's own conversions are counted too.
 *
 * Only these fields are kept. Nothing about the person who paid is sent or stored: the platform
 * identifies the company by its CIN or LLPIN, which the claim handed over at sign-up.
 *
 * One more type stops messages instead of counting them: a founder who turned reminders off in the
 * platform, or unsubscribed from an email the platform sent for the engine (PLATFORM_CONTRACTS 3.4):
 *
 *   { "id": "evt_124", "type": "consent_withdrawn", "at": "...", "company_id": "U62099UP2026PTC300001",
 *     "channel": "email", "address": "founder@example.in", "purpose": "deadline_reminders" }
 *
 * `purpose` may be left out to withdraw every purpose on that channel. The consent ledger records a
 * withdrawal (captured via platform_settings) for each purpose still granted to that address; the
 * address itself is used only to find the ledger entries and is never stored with the event.
 */

export const EVENT_TYPES = ['signed_up', 'service_request', 'paid', 'consent_withdrawn'];
const WITHDRAW_CHANNELS = ['email', 'whatsapp', 'voice'];
const ID_RX = /^[A-Za-z0-9_.:-]{1,100}$/;
/** A date and time that says its own zone: without one it would be read in the server's. */
const ISO_WITH_ZONE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
const CIN_OR_LLPIN = /^([UL][0-9]{5}[A-Z]{2}[0-9]{4}[A-Z]{3}[0-9]{6}|[A-Z]{3}-[0-9]{4})$/;
const TOUCH = ['sent', 'opened', 'replied', 'claimed', 'call_completed', 'call_requested'];
const MAX_EVENTS = 100;

/** True when `header` is the HMAC of `rawBody` under `secret`. */
export function verifySignature(secret, rawBody, header) {
  if (!secret || secret.length < 32 || typeof header !== 'string') return false;
  const m = /^sha256=([0-9a-f]{64})$/.exec(header.trim());
  if (!m) return false;
  const want = createHmac('sha256', secret).update(rawBody).digest('hex');
  return timingSafeEqual(Buffer.from(want), Buffer.from(m[1]));
}

export const signBody = (secret, rawBody) => `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;

/** Checks one event; returns { event } with only the known fields, or { error }. */
export function validateEvent(e, { now = new Date() } = {}) {
  if (!e || typeof e !== 'object') return { error: 'an event must be an object' };
  if (!ID_RX.test(String(e.id ?? ''))) return { error: 'id must be 1 to 100 letters, digits or _.:-' };
  if (!EVENT_TYPES.includes(e.type)) return { error: `type must be one of ${EVENT_TYPES.join(', ')}` };
  const at = new Date(typeof e.at === 'string' && ISO_WITH_ZONE.test(e.at) ? e.at : NaN);
  if (Number.isNaN(at.getTime())) return { error: 'at must be an ISO date and time with its time zone, like 2026-11-24T10:00:00+05:30' };
  if (at.getTime() > now.getTime() + 10 * 60_000) return { error: 'at is in the future' };
  if (at.getTime() < now.getTime() - 366 * 86_400_000) return { error: 'at is more than a year ago' };
  const companyId = String(e.company_id ?? '').toUpperCase();
  if (!CIN_OR_LLPIN.test(companyId)) return { error: 'company_id must be a CIN or LLPIN' };
  if (e.type === 'consent_withdrawn') {
    if (!WITHDRAW_CHANNELS.includes(e.channel)) return { error: `channel must be one of ${WITHDRAW_CHANNELS.join(', ')}` };
    if (typeof e.address !== 'string' || !e.address.trim() || e.address.length > 320) return { error: 'address must be the email address or phone number that withdrew' };
    // refused, not recorded as "nothing withdrawn": the person would keep getting what they turned off
    const address = e.channel === 'email' ? normalizeEmail(e.address) : normalizePhone(e.address);
    if (!address) return { error: `address is not ${e.channel === 'email' ? 'an email address' : 'a phone number'} we can read` };
    if (e.purpose !== undefined && e.purpose !== null && !CONSENT_PURPOSES.includes(e.purpose)) return { error: `purpose must be one of ${CONSENT_PURPOSES.join(', ')}, or left out for all` };
    return { event: { id: String(e.id), type: e.type, at, company_id: companyId, channel: e.channel, address, purpose: e.purpose ?? null } };
  }
  let amount = null;
  if (e.type === 'paid') {
    if (!Number.isInteger(e.amount_paise) || e.amount_paise < 0 || e.amount_paise > 1_000_000_000) return { error: 'amount_paise must be a whole number of paise' };
    if (e.currency && e.currency !== 'INR') return { error: 'currency must be INR' };
    amount = e.amount_paise;
  }
  const short = (v, n) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null);
  return { event: { id: String(e.id), type: e.type, at, company_id: companyId, amount_paise: amount, service: short(e.service, 80), reference: short(e.reference, 100) } };
}

/**
 * A founder withdrew on the platform: a withdrawal in the ledger for each purpose still granted to the
 * address on that channel, and one note on the timeline (without the address). Returns { recorded,
 * duplicate, lead, withdrawn }.
 */
export async function recordWithdrawal(db, ledger, event, { clock = () => new Date() } = {}) {
  const lead = await db.collection('leads').findOne({ company_id: event.company_id }, { projection: { _id: 1, holdout: 1 } });
  const idem = `platform:${event.id}`;
  if (await db.collection('activities').findOne({ idem_key: idem }, { projection: { _id: 1 } })) return { recorded: false, duplicate: true, lead: lead?._id ?? null, withdrawn: [] };
  const withdrawn = [];
  for (const purpose of event.purpose ? [event.purpose] : CONSENT_PURPOSES) {
    const held = await ledger.statusForAddress({ channel: event.channel, address: event.address, purpose });
    if (!held.granted) continue;
    await ledger.withdraw({ subject: held.entry.subject, channel: event.channel, purpose, address: event.address,
      wording: 'Turned off in the SolutionAI platform.', wordingVersion: 'platform-settings', capturedVia: 'platform_settings',
      proof: { platform_event: event.id }, recordedBy: 'platform' });
    withdrawn.push(purpose);
  }
  try {
    await db.collection('activities').insertOne({ at: event.at, type: 'note', channel: 'platform', company_id: event.company_id, lead_id: lead?._id ?? null,
      campaign: 'platform', holdout: lead ? lead.holdout === true : null, idem_key: idem,
      data: { kind: 'consent_withdrawn', event_id: event.id, channel: event.channel, purposes: withdrawn, received_at: clock() } });
  } catch (err) {
    if (err?.code !== 11000) throw err;
  }
  return { recorded: true, duplicate: false, lead: lead?._id ?? null, withdrawn };
}

/**
 * Records one validated event. Returns { recorded, duplicate, lead }. `clock` is the receiving time.
 * A sign-up, a request or a payment ends cold outreach to the company: what is queued is cancelled, and
 * the contact budget refuses anything new. A resent event repeats those effects, which is harmless, so
 * that a database error after the event was recorded cannot leave a customer on the cold list.
 */
export async function recordEvent(db, event, { queue = null, clock = () => new Date() } = {}) {
  const effects = async (lead) => {
    if (lead && event.type === 'paid') {
      await db.collection('leads').updateOne({ _id: lead._id, stage: { $ne: 'customer' } }, { $set: { stage: 'customer', updated_at: clock() } });
    }
    await stopOutreach(db, queue, event.company_id, `the company ${{ signed_up: 'signed up', service_request: 'asked for a service', paid: 'paid' }[event.type] ?? event.type} on the platform`, { by: 'platform', clock });
  };
  const lead = await db.collection('leads').findOne({ company_id: event.company_id });
  const touches = await db.collection('activities').find({ company_id: event.company_id, type: { $in: TOUCH }, at: { $lte: event.at } })
    .sort({ at: 1 }).project({ at: 1, type: 1, channel: 1, campaign: 1, 'data.kind': 1 }).toArray();
  const firstSent = touches.find((t) => t.type === 'sent');
  const last = touches.at(-1);
  const brief = (t) => t && { at: t.at, type: t.type, channel: t.channel ?? null, campaign: t.campaign ?? null, kind: t.data?.kind ?? null };
  const doc = {
    at: event.at, type: event.type, channel: 'platform', company_id: event.company_id, lead_id: lead?._id ?? null, campaign: 'platform',
    holdout: lead ? lead.holdout === true : null, idem_key: `platform:${event.id}`,
    data: {
      event_id: event.id, amount_paise: event.amount_paise, service: event.service, reference: event.reference, received_at: clock(),
      attribution: {
        known_lead: Boolean(lead), cohort: lead?.cohort ?? null, shortlist_month: lead?.shortlist?.month ?? null,
        contacted: Boolean(firstSent), first_touch: brief(firstSent ?? touches[0]), last_touch: brief(last), touches: touches.length,
        days_since_first_touch: firstSent ? Math.floor((event.at - firstSent.at) / 86_400_000) : null,
      },
    },
  };
  try {
    await db.collection('activities').insertOne(doc);
  } catch (err) {
    if (err?.code !== 11000) throw err;
    await effects(lead);
    return { recorded: false, duplicate: true, lead: lead?._id ?? null };
  }
  await effects(lead);
  return { recorded: true, duplicate: false, lead: lead?._id ?? null };
}

/**
 * The whole request: signature, then each event. Returns { status, body } for the HTTP answer.
 * A refused signature is written to audit_log (the platform's key may have leaked or changed).
 */
export async function receiveEvents(db, { rawBody, signature, secret, address = null, ledger = null, queue = null, clock = () => new Date() }) {
  if (!secret || secret.length < 32) return { status: 503, body: { error: 'PLATFORM_EVENTS_SECRET is not configured on this server' } };
  if (!verifySignature(secret, rawBody, signature)) {
    await db.collection('audit_log').insertOne({ at: clock(), actor: 'platform', role: null, action: 'event_received', target: null, fields: null,
      detail: { refused: 'bad or missing X-Signature', address } });
    return { status: 401, body: { error: 'bad signature' } };
  }
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: 'invalid JSON' } };
  }
  const list = Array.isArray(body?.events) ? body.events : body && typeof body === 'object' && body.id ? [body] : null;
  if (!list) return { status: 400, body: { error: 'expected { "events": [...] } or one event' } };
  if (list.length > MAX_EVENTS) return { status: 413, body: { error: `at most ${MAX_EVENTS} events at a time` } };
  const results = [];
  for (const e of list) {
    const v = validateEvent(e, { now: clock() });
    if (v.error) {
      results.push({ id: e?.id ?? null, ok: false, error: v.error });
      continue;
    }
    if (v.event.id.startsWith('test_')) {
      // the platform's own integration tests: checked and answered like a real event, never recorded
      const lead = await db.collection('leads').findOne({ company_id: v.event.company_id }, { projection: { _id: 1 } });
      results.push({ id: v.event.id, ok: true, test: true, duplicate: false, known_company: Boolean(lead) });
      continue;
    }
    if (v.event.type === 'consent_withdrawn') {
      // without the ledger (no CONTACT_KEY_SECRET on this server) a withdrawal cannot be recorded: refused, so the platform retries
      if (!ledger) {
        results.push({ id: v.event.id, ok: false, error: 'this server cannot record consent (CONTACT_KEY_SECRET is not set)' });
        continue;
      }
      const w = await recordWithdrawal(db, ledger, v.event, { clock });
      results.push({ id: v.event.id, ok: true, duplicate: w.duplicate, known_company: Boolean(w.lead), withdrawn: w.withdrawn });
      continue;
    }
    const r = await recordEvent(db, v.event, { queue, clock });
    results.push({ id: v.event.id, ok: true, duplicate: r.duplicate, known_company: Boolean(r.lead) });
  }
  const failed = results.filter((r) => !r.ok).length;
  return { status: failed && failed === results.length ? 422 : 200, body: { received: results.length, failed, results } };
}
