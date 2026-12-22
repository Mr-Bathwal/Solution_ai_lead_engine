import { Long } from 'mongodb';
import { normalizeEmail } from '../util/normalize.js';
import { MessageStore } from '../outreach/messages.js';
import { stopOutreach } from '../outreach/stop.js';
import { suppressionKey } from '../suppression/list.js';
import { classifyByRules, classifyReply } from './classify.js';
import { bounceKind, newText, parseMessage, withoutOurText } from './parse.js';
import { SPAM, readNew } from './imap.js';

/**
 * Reading the outreach mailboxes (design 7.5 and 7.6: "replies come back into the dashboard"):
 *
 *   readMailboxes (every 10 minutes, `lead-engine inbox:read`): for each mailbox with IMAP set up,
 *   the emails after the last one read (by UID, read-only), each passed to processInbound.
 *
 *   processInbound: parse -> match it to the message it answers (In-Reply-To or References, the
 *   original Message-ID inside a bounce, else the sender's address) -> what it is:
 *
 *     a bounce (delivery report)  "no such address" suppresses it, marks the message bounced and
 *                                 counts against the mailbox; a refusal for another reason (our
 *                                 reputation, their policy, a full mailbox) marks the message only,
 *                                 and a person looks; a temporary one is counted as a soft bounce
 *     a complaint (abuse report)  suppresses the address and closes the lead
 *     an automatic reply          kept, and nothing else: an out-of-office does not stop a follow-up
 *     a reply                     a 'replied' activity, which ends cold outreach to the company (the
 *                                 contact budget reads it); queued drafts and sends are cancelled; the
 *                                 reply is classified, and waits for a person in the Admin inbox. Only
 *                                 a clear opt-out or a clear "wrong address" acts by itself: the
 *                                 address goes on the suppression list.
 *     anything else               (warm-up mail, newsletters) ignored, and its text not kept
 *
 * The Spam folder is read as well, because mail servers put real replies there: a founder's "please call
 * me" would be lost, and an opt-out in it would not be honoured. Only what concerns an email we sent is
 * taken from it (aboutOurs); of the rest, that it was seen is recorded and nothing in it is kept.
 *
 * Every step is idempotent, keyed on the mailbox folder, its UIDVALIDITY and the message's UID: a crash
 * half-way leaves the email at 'new', and the next read fetches it again first and finishes it
 * without doing anything twice. An email that fails is stored at 'new' with its error and does not
 * hold up the rest of the mailbox; after MAX_TRIES failures it waits for a person in the inbox.
 * Each read is recorded as an ingest_runs row (source 'inbox'), which the monitor watches.
 */

const DAY = 86_400_000;
export const MAX_TRIES = 5;
const INT32_MAX = 2_147_483_647;
/** IMAP UIDs are unsigned 32-bit: one above 2^31-1 is stored as a 64-bit integer, never a double. */
const uidValue = (n) => (Number.isInteger(n) && n > INT32_MAX ? Long.fromNumber(n) : n);
const SENT = ['sent', 'send_unknown', 'bounced'];
/** How an email in the Spam folder is stored (`folder`); one from the inbox has none. */
export const IN_SPAM = 'spam';
/** Days a row that only says "seen in Spam" is kept: longer than a first read goes back, so nothing is read twice. */
const SPAM_SEEN_DAYS = 60;
const idemKey = (mailbox, folder, uidvalidity, uid) => `in:${mailbox}${folder ? `/${folder}` : ''}:${uidvalidity}:${uid}`;

/** IMAP settings per mailbox, from MAILBOX_<n>_IMAP_PASSWORD (or the SMTP password) and IMAP_HOST / IMAP_PORT. */
export function imapFromEnv(env, mailboxes) {
  const out = {};
  for (const [id, mb] of Object.entries(mailboxes)) {
    const p = id.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
    const pass = env[`${p}_IMAP_PASSWORD`] || mb.pass || '';
    out[id] = { id, host: env.IMAP_HOST || 'imap.zoho.in', port: Number(env.IMAP_PORT || 993), user: mb.user ?? mb.address, pass,
      configured: Boolean(mb.address && pass) };
  }
  return out;
}

async function insertActivity(db, doc) {
  try {
    await db.collection('activities').insertOne(doc);
    return true;
  } catch (err) {
    if (err?.code === 11000) return false;       // already recorded by an earlier run, or by a person
    throw err;
  }
}

const MAILTO_OPT_OUT = /^\s*unsubscribe(?:\s+([A-Za-z0-9_-]{22}))?\s*$/i;

/** The message an email answers, and how it was matched. `certain`: by an id or a link only its recipient has, not by an address, which anyone can write. */
async function findMessage(db, parsed, tokens = null) {
  const ids = [parsed.inReplyTo, ...parsed.references, parsed.report?.originalMessageId].filter(Boolean);
  if (ids.length) {
    // the parser lower-cases ids, and the engine writes its Message-IDs in lower case (mime.js newMessageId)
    const m = await db.collection('messages').findOne({ 'send.message_id': { $in: ids } }, { sort: { 'send.at': -1 } });
    if (m) {
      const mid = m.send.message_id.toLowerCase();
      const how = parsed.inReplyTo === mid ? 'in_reply_to' : parsed.report?.originalMessageId === mid ? 'bounce_original' : 'references';
      return { message: m, how, certain: true };
    }
  }
  const addresses = parsed.report
    ? (parsed.report.recipients ?? []).map((r) => normalizeEmail(r.recipient)).filter(Boolean)
    : [normalizeEmail(parsed.from.address)].filter(Boolean);
  if (addresses.length) {
    const m = await db.collection('messages').findOne({ 'recipient.address': { $in: addresses }, status: { $in: SENT } }, { sort: { 'send.at': -1 } });
    if (m) return { message: m, how: parsed.report ? 'bounce_original' : 'address', certain: false };
  }
  // the List-Unsubscribe mailto, sent from another address than the one written to: its subject names the email
  const ref = !parsed.report && MAILTO_OPT_OUT.exec(parsed.subject ?? '')?.[1];
  if (ref && tokens) {
    const t = await tokens.resolve(ref, 'unsubscribe');
    const m = t?.message_id && await db.collection('messages').findOne({ _id: t.message_id });
    if (m) return { message: m, how: 'unsubscribe_ref', certain: true };
  }
  return { message: null, how: 'none', certain: false };
}

/** An email that asks us to stop and says nothing else (the List-Unsubscribe mailto). */
const bareOptOut = (parsed) => !parsed.report && !parsed.auto?.yes && MAILTO_OPT_OUT.test(parsed.subject ?? '') && !newText(parsed.text).trim();

/**
 * Whether an email in the Spam folder concerns an email we sent. An answer that names it, a reply from
 * an address we wrote to, and any opt-out do. A delivery or abuse report must name our email: forged
 * ones are common in spam, and a report suppresses an address.
 */
const aboutOurs = (parsed, { certain, message }, kind) => certain || (message && ['reply', 'auto_reply'].includes(kind)) || bareOptOut(parsed);

/** What an email is, from its parse: 'bounce', 'complaint', 'auto_reply', 'reply' or 'other'. */
function kindOf(parsed, matched) {
  if (parsed.report?.kind === 'feedback') return 'complaint';
  if (parsed.report?.kind === 'delivery' || parsed.looksLikeBounce) return 'bounce';
  if (!matched) return 'other';
  if (parsed.auto.yes) return 'auto_reply';
  return 'reply';
}

/**
 * Handles one email. `deps`: { db, queue, suppression, llm, cfg (outreach.json), clock }.
 * Returns { status, kind, label?, actions, duplicate? }.
 */
/**
 * The names a reply may carry that must not leave the engine when the AI reads it, and that a
 * company-level email never prints: the sender's display name, the people the engine knows at the
 * company (its directors, from the vendor profile), and the founders the startup portal lists for it.
 */
export async function knownNames(db, companyId, senderName = null) {
  const names = senderName ? [senderName] : [];
  if (!companyId) return names;
  const [people, company] = await Promise.all([
    db.collection('people').find({ company_ids: companyId }, { projection: { name: 1 } }).limit(50).toArray(),
    db.collection('companies').findOne({ _id: companyId }, { projection: { 'ids.uplc': 1, 'ids.uplc_former': 1 } }),
  ]);
  const uplcs = [...(company?.ids?.uplc ?? []), ...(company?.ids?.uplc_former ?? [])];
  // every stored version: a founder who left the team list is still a person at the company
  const profiles = uplcs.length ? await db.collection('source_records').find(
    { source: 'startinup', natural_key: { $in: uplcs }, 'payload.team.0': { $exists: true } },
    { projection: { 'payload.team.name': 1 } }).limit(50).toArray() : [];
  const founders = profiles.flatMap((r) => (Array.isArray(r.payload?.team) ? r.payload.team : []).map((t) => t?.name));
  return [...new Set([...names, ...people.map((p) => p.name), ...founders].filter((n) => typeof n === 'string' && n.trim()))];
}

export async function processInbound(deps, { mailbox, folder = null, uid, uidvalidity, internalDate = null, raw }) {
  const { db, cfg, clock = () => new Date() } = deps;
  const ic = cfg.inbound ?? {};
  const idem = idemKey(mailbox, folder, uidvalidity, uid);
  const existing = await db.collection('inbound').findOne({ idem_key: idem });
  if (existing && existing.status !== 'new') return { status: existing.status, kind: existing.kind, label: existing.label, actions: existing.actions, duplicate: true };

  const parsed = parseMessage(raw);
  const now = clock();
  const match = await findMessage(db, parsed, deps.tokens);
  const { message, how } = match;
  const kind = kindOf(parsed, message);
  const receivedAt = internalDate ?? parsed.date ?? now;
  if (folder === IN_SPAM && !aboutOurs(parsed, match, kind)) {
    const seen = { mailbox, folder, uid: uidValue(uid), uidvalidity: uidValue(uidvalidity), kind: 'other', status: 'ignored', from: null, subject: null, text: null,
      label: null, classification: null, matched: null, dsn: null, actions: ['in the Spam folder and not about an email we sent: nothing of it is kept'], handled: null,
      received_at: receivedAt, erased_at: null, expires_at: new Date(now.getTime() + SPAM_SEEN_DAYS * DAY), updated_at: now };
    await db.collection('inbound').updateOne({ idem_key: idem }, { $set: seen, $setOnInsert: { created_at: now } }, { upsert: true });
    return { status: 'ignored', kind: 'other', label: null, actions: seen.actions };
  }
  const text = kind === 'reply' || kind === 'auto_reply' ? withoutOurText(newText(parsed.text), message?.draft?.body).slice(0, 4000) : null;
  let classification = null;
  if (kind === 'reply') {
    classification = await classifyReply({ subject: parsed.subject, text }, { llm: deps.llm, aiBelow: ic.ai_below ?? 0.8,
      companyId: message?.company_id ?? null, leadId: message?.lead_id ?? null, names: await knownNames(db, message?.company_id, parsed.from?.name) });
  } else if (kind === 'auto_reply') {
    const r = classifyByRules({ subject: parsed.subject, text });
    if (r.label === 'wrong_person') classification = r;        // "this address is no longer in use": a person checks
  }
  const fresh = {
    idem_key: idem, mailbox, folder, uid: uidValue(uid), uidvalidity: uidValue(uidvalidity),
    header_message_id: parsed.messageId, in_reply_to: parsed.inReplyTo, references: parsed.references,
    from: kind === 'other' ? { address: parsed.from.address, name: null } : parsed.from,
    subject: parsed.subject.slice(0, 300), kind,
    label: classification?.label ?? null,
    classification: classification && { label: classification.label, confidence: classification.confidence, by: classification.by,
      model: classification.model ?? null, version: classification.version ?? null, reasons: classification.reasons },
    matched: { message_id: message?._id ?? null, company_id: message?.company_id ?? null, lead_id: message?.lead_id ?? null, how },
    dsn: parsed.report ? { kind: parsed.report.kind, recipients: parsed.report.recipients, feedback_type: parsed.report.feedbackType,
      heuristic: parsed.report.heuristic === true } : null,
    text, status: 'new', actions: [], handled: null, received_at: receivedAt, erased_at: null,
    expires_at: new Date(receivedAt.getTime() + (ic.retention_days ?? 400) * DAY), created_at: now, updated_at: now,
  };
  // an email from before its sender asked to be erased, read again (the mail server renumbered its
  // folder, or a backup was restored): that it was read is recorded, and nothing in it is kept
  if (await erasedSince(deps, parsed, receivedAt)) {
    const blank = { ...fresh, from: null, subject: null, text: null, classification: null, label: null, dsn: null, header_message_id: null, in_reply_to: null, references: [],
      kind: 'other', status: 'ignored', actions: ['written before its sender asked for erasure: nothing of it is kept'], erased_at: now };
    const { created_at: _at, ...set } = blank;
    await db.collection('inbound').updateOne({ idem_key: idem }, { $set: set, $setOnInsert: { created_at: now } }, { upsert: true });
    return { status: 'ignored', kind: 'other', label: null, actions: blank.actions };
  }
  let doc = fresh;
  if (existing) {
    // an earlier run stored it and stopped (a crash, a failed write): this run finishes it, from a fresh parse
    const { created_at: _created, ...rest } = fresh;
    await db.collection('inbound').updateOne({ _id: existing._id }, { $set: rest });
    doc = { ...existing, ...rest };
  } else {
    try {
      doc._id = (await db.collection('inbound').insertOne(doc)).insertedId;
    } catch (err) {
      if (err?.code !== 11000) throw err;
      return { status: 'new', kind, actions: [], duplicate: true };     // another reader got it at the same moment
    }
  }
  // a second copy of one email (the same Message-ID read from another folder): recorded, not acted on twice
  const twin = parsed.messageId && await db.collection('inbound').findOne({ header_message_id: parsed.messageId, _id: { $ne: doc._id }, status: { $ne: 'new' } });
  const { actions, status } = twin ? { actions: [`same email as ${twin.idem_key}`], status: 'ignored' } : await act(deps, { doc, parsed, message, kind, classification, now });
  await db.collection('inbound').updateOne({ _id: doc._id }, { $set: { status, actions, updated_at: clock() } });
  return { status, kind, label: doc.label, actions };
}

/** Whether the sender (or the person a delivery report names) asked for erasure after this email was received. */
async function erasedSince({ db, suppression }, parsed, receivedAt) {
  if (!suppression?.secret) return false;
  const keys = [parsed.from?.address, ...(parsed.report?.recipients ?? []).map((r) => r.recipient)].map((a) => a && suppressionKey(suppression.secret, 'email', a)).filter(Boolean);
  return keys.length > 0 && Boolean(await db.collection('suppressions').findOne({ _id: { $in: keys }, reason: 'erasure_request', erased_at: { $gte: receivedAt } }, { projection: { _id: 1 } }));
}

async function act(deps, { doc, parsed, message, kind, classification, now }) {
  const { db, queue, suppression, cfg, clock = () => new Date() } = deps;
  const ic = cfg.inbound ?? {};
  const actions = [];
  const lead = message ? await db.collection('leads').findOne({ company_id: message.company_id }) : null;
  const base = { at: now, company_id: message?.company_id ?? null, lead_id: message?.lead_id ?? lead?._id ?? null, holdout: false };
  const store = new MessageStore(db, { clock });
  const setStage = (stage, from) => lead && db.collection('leads').updateOne({ _id: lead._id, stage: { $in: from } }, { $set: { stage, updated_at: now } });

  if ((kind === 'bounce' || kind === 'complaint') && !message) {
    // about mail the engine did not send (warm-up, a person's own mail): it must not count against the mailbox
    return { actions: [`a ${kind === 'bounce' ? 'delivery report' : 'complaint'} about an email the engine did not send`], status: 'done' };
  }
  if (kind === 'bounce') {
    const rcpt = parsed.report?.recipients?.find((r) => r.status) ?? parsed.report?.recipients?.[0] ?? null;
    // a notice that the email was delivered or passed on (Action delivered, relayed or expanded; 2.x.x) is not a failure
    if (/^(delivered|relayed|expanded)$/i.test(rcpt?.action ?? '') || /^2\./.test(rcpt?.status ?? '')) {
      return { actions: [`a delivery notice (${rcpt.action ?? rcpt.status}): nothing failed`], status: 'done' };
    }
    const what = bounceKind(rcpt);
    // the address the engine wrote to: the report's own may be a forwarding target, or guessed from its text
    const address = message?.recipient?.address ?? normalizeEmail(rcpt?.recipient) ?? null;
    const key = message ? `bounced:${message._id}` : `bounced:${doc.idem_key}`;
    if (what === 'hard') {
      if (await insertActivity(db, { ...base, type: 'bounced', channel: 'email', idem_key: key,
        data: { mailbox: message?.mailbox ?? doc.mailbox, bounce: 'hard', message_id: message?._id ?? null, status: rcpt?.status ?? null, via: 'dsn', inbound_id: doc._id } })) {
        actions.push('recorded a hard bounce');
      }
      if (address) {
        await suppression.add({ email: address }, { reason: 'hard_bounce', source: { via: 'dsn', status: rcpt?.status ?? null, inbound: doc.idem_key } });
        actions.push('suppressed the address');
      }
      if (message && await store.move(message._id, ['sent', 'send_unknown'], 'bounced', { note: `delivery report ${rcpt?.status ?? ''}`.trim() })) actions.push('marked the message bounced');
      await setStage('closed', ['discovered', 'shortlisted', 'contacted']);
      return { actions, status: 'done' };
    }
    if (await insertActivity(db, { ...base, type: 'bounced', channel: 'email', idem_key: `bounced-soft:${doc.idem_key}`,
      data: { mailbox: message?.mailbox ?? doc.mailbox, bounce: 'soft', message_id: message?._id ?? null, status: rcpt?.status ?? null, via: 'dsn', inbound_id: doc._id } })) {
      actions.push(what === 'soft' ? `recorded a temporary failure (${rcpt?.status ?? 'delayed'})` : `recorded a failed delivery (${rcpt?.status ?? 'no code'})`);
    }
    if (what === 'soft') return { actions, status: 'done' };
    if (what === 'refused') {
      // it did not arrive, so there is nothing to follow up on; the address itself may be perfectly good
      if (message && await store.move(message._id, ['sent', 'send_unknown'], 'bounced', { note: `delivery report ${rcpt.status}: refused, but not because of the address` })) actions.push('marked the message bounced');
      actions.push(rcpt.status === '5.2.2' ? 'their mailbox is full: a person decides whether to try again' : 'their server refused it, not the address: check our domain\'s reputation (SPF, DKIM, blocklists) before sending more');
    } else actions.push('the report gives no clear reason: read it in the mailbox');
    return { actions, status: 'needs_person' };
  }

  if (kind === 'complaint') {
    if (await insertActivity(db, { ...base, type: 'complained', channel: 'email', idem_key: message ? `complained:${message._id}` : `complained:${doc.idem_key}`,
      data: { mailbox: message?.mailbox ?? doc.mailbox, message_id: message?._id ?? null, feedback_type: parsed.report?.feedbackType ?? null, inbound_id: doc._id } })) {
      actions.push('recorded a complaint');
    }
    if (message?.recipient?.address) {
      await suppression.add({ email: message.recipient.address }, { reason: 'spam_complaint', source: { via: 'feedback_report', inbound: doc.idem_key } });
      actions.push('suppressed the address');
    }
    await setStage('closed', ['discovered', 'shortlisted', 'contacted', 'engaged']);
    if (message) actions.push(`stopped ${await stopOutreach(db, queue, message.company_id, 'a complaint arrived', { by: 'engine', clock })} queued item(s)`);
    return { actions, status: 'done' };
  }

  if (kind === 'auto_reply') return { actions: ['an automatic reply: nothing to do'], status: classification ? 'needs_person' : 'done' };
  if (kind === 'other' && bareOptOut(parsed)) {
    // an unsubscribe mailto the engine cannot tie to an email it sent: the sender is never written to, and a person checks
    const from = normalizeEmail(parsed.from?.address);
    if (from) await suppression.add({ email: from }, { reason: 'unsubscribe', source: { via: 'email_unmatched', inbound: doc.idem_key } });
    return { actions: [`an unsubscribe request the engine could not tie to an email it sent: ${from ? 'the sender is suppressed; ' : ''}check whether it came from a contacted company`],
      status: 'needs_person' };
  }
  if (kind === 'other') return { actions: ['not about our outreach'], status: 'ignored' };

  // a reply from the founder (or someone at the company)
  const label = classification.label;
  if (await insertActivity(db, { ...base, type: 'replied', channel: 'email', idem_key: `replied:${message._id}`,
    data: { message_id: message._id, mailbox: message.mailbox, inbound_id: doc._id, label, confidence: classification.confidence, by: classification.by } })) {
    actions.push('recorded the reply: cold outreach to this company stops');
  }
  const stopped = await stopOutreach(db, queue, message.company_id, 'the founder replied', { by: 'engine', clock });
  if (stopped) actions.push(`stopped ${stopped} queued item(s)`);
  const sure = classification.confidence >= (ic.auto_act_confidence ?? 0.8);
  const from = normalizeEmail(parsed.from.address);
  if (sure && label === 'unsubscribe') {
    for (const a of new Set([from, message.recipient?.address].filter(Boolean))) {
      await suppression.add({ email: a }, { reason: 'unsubscribe', source: { via: 'email_reply', inbound: doc.idem_key } });
    }
    await insertActivity(db, { ...base, type: 'unsubscribed', channel: 'email', idem_key: `unsubscribed:${doc.idem_key}`, data: { message_id: message._id, via: 'reply' } });
    await setStage('closed', ['discovered', 'shortlisted', 'contacted', 'engaged']);
    actions.push('the founder asked not to be contacted: the address is suppressed');
    return { actions, status: 'done' };
  }
  if (sure && label === 'wrong_person') {
    for (const a of new Set([from, message.recipient?.address].filter(Boolean))) {
      await suppression.add({ email: a }, { reason: 'wrong_contact', source: { via: 'email_reply', inbound: doc.idem_key } });
    }
    await setStage('closed', ['discovered', 'shortlisted', 'contacted']);
    actions.push('not the company\'s own address: suppressed');
    return { actions, status: 'needs_person' };
  }
  await setStage('engaged', ['discovered', 'shortlisted', 'contacted']);
  actions.push('waiting for a person');
  return { actions, status: 'needs_person' };
}

/**
 * The last UID read in a mailbox folder, and its UIDVALIDITY, from what is already stored. The
 * UIDVALIDITY is the one of the email stored last (created_at): after the server changes it, the
 * re-read starts storing emails under the new one, and the next read carries on from those, rather
 * than re-reading the oldest emails of the folder for ever.
 */
async function cursorFor(db, mailbox, folder) {
  const last = await db.collection('inbound').find({ mailbox, folder }).sort({ created_at: -1, uid: -1 }).limit(1).next();
  if (!last) return { uidvalidity: null, afterUid: null };
  const top = await db.collection('inbound').find({ mailbox, folder, uidvalidity: last.uidvalidity }).sort({ uid: -1 }).limit(1).next();
  return { uidvalidity: Number(last.uidvalidity), afterUid: Number(top.uid) };
}

/** An email that could not be processed: kept at 'new' with the error, or handed to a person after MAX_TRIES. */
async function recordFailure(deps, { mailbox, folder, uid, uidvalidity, internalDate, err }) {
  const { db, cfg, clock = () => new Date() } = deps;
  const now = clock();
  const idem = idemKey(mailbox, folder, uidvalidity, uid);
  const error = String(err?.message ?? err).slice(0, 500);
  const doc = await db.collection('inbound').findOneAndUpdate({ idem_key: idem, status: 'new' },
    { $inc: { tries: 1 }, $set: { last_error: error, updated_at: now } }, { returnDocument: 'after' });
  if (doc) {
    if (doc.tries >= MAX_TRIES) {
      await db.collection('inbound').updateOne({ _id: doc._id }, { $set: { status: 'needs_person', updated_at: now,
        actions: [`could not be processed after ${doc.tries} tries (${error}): read it in the mailbox${folder ? '\'s Spam folder' : ''} and act on it by hand`] } });
    }
    return;
  }
  const receivedAt = internalDate ?? now;
  try {   // failed before it was stored: a placeholder, so the email is fetched again rather than skipped
    await db.collection('inbound').insertOne({ idem_key: idem, mailbox, folder, uid: uidValue(uid), uidvalidity: uidValue(uidvalidity), kind: 'other', status: 'new',
      from: null, subject: null, text: null, label: null, classification: null, matched: null, dsn: null, actions: [], handled: null,
      tries: 1, last_error: error, received_at: receivedAt, erased_at: null,
      expires_at: new Date(receivedAt.getTime() + (cfg.inbound?.retention_days ?? 400) * DAY), created_at: now, updated_at: now });
  } catch (e) {
    if (e?.code !== 11000) throw e;
  }
}

/** Reads one folder of one mailbox from where it stopped, and adds to `stats`. Returns what readNew said. */
async function readFolder(deps, box, { id, folder, name, stats, readNewFn, log }) {
  const { db, cfg, clock = () => new Date() } = deps;
  const ic = cfg.inbound ?? {};
  const where = `${id}${folder ? `/${folder}` : ''}`;
  const cursor = await cursorFor(db, id, folder);
  const startDate = ic.start_date ? new Date(`${ic.start_date}T00:00:00+05:30`) : null;
  const since = new Date(Math.max(startDate?.getTime() ?? 0, clock().getTime() - (ic.first_read_days ?? 30) * DAY));
  // emails stored but never finished (a crash, a failed write) are fetched again, before the new ones
  const retryUids = cursor.uidvalidity === null ? [] : (await db.collection('inbound')
    .find({ mailbox: id, folder, uidvalidity: cursor.uidvalidity, status: 'new', uid: { $exists: true } }, { projection: { uid: 1 } })
    .sort({ uid: 1 }).limit(20).toArray()).map((d) => Number(d.uid));
  const r = await readNewFn(box, { folder: name, uidvalidity: cursor.uidvalidity, afterUid: cursor.afterUid, since,
    limit: ic.max_per_run ?? 200, maxBytes: ic.max_bytes ?? 262_144, retryUids });
  if (r.missing) return r;
  for (const m of r.messages) {
    try {
      const res = await processInbound(deps, { mailbox: id, folder, uid: m.uid, uidvalidity: r.uidvalidity, internalDate: m.internalDate, raw: m.raw });
      stats.read += 1;
      if (retryUids.includes(m.uid) && r.uidvalidity === cursor.uidvalidity) stats.retried += 1;
      if (res.duplicate) stats.duplicate += 1;
      else stats[res.kind] = (stats[res.kind] ?? 0) + 1;
      if (res.status === 'needs_person') stats.needs_person += 1;
    } catch (err) {        // one bad email never holds up the rest of the mailbox
      stats.failed += 1;
      log.error?.(`[inbox] ${where} UID ${m.uid}: ${err.message}`);
      await recordFailure(deps, { mailbox: id, folder, uid: m.uid, uidvalidity: r.uidvalidity, internalDate: m.internalDate, err });
    }
  }
  for (const f of r.refused ?? []) {
    stats.failed += 1;
    await recordFailure(deps, { mailbox: id, folder, uid: f.uid, uidvalidity: r.uidvalidity, internalDate: null, err: new Error(`the server would not give it: ${f.error}`) });
  }
  for (const uid of r.gone ?? []) {     // stopped half-way, and no longer in this folder
    const half = await db.collection('inbound').findOne({ idem_key: idemKey(id, folder, r.uidvalidity, uid), status: 'new' });
    if (!half) continue;
    // moved (out of Spam, say) and dealt with there, or else a person checks
    const moved = half.header_message_id && await db.collection('inbound').findOne({ header_message_id: half.header_message_id, _id: { $ne: half._id }, status: { $ne: 'new' } });
    await db.collection('inbound').updateOne({ _id: half._id, status: 'new' }, { $set: { status: moved ? 'ignored' : 'needs_person', updated_at: clock(),
      actions: [moved ? `same email as ${moved.idem_key}` : 'processing stopped half-way and the email is no longer in the mailbox: check what it needed by hand'] } });
  }
  if (r.more) stats.more = true;
  if (r.stopped) log.error?.(`[inbox] ${where}: ${r.stopped}`);      // what was read is processed; the rest waits for the next read
  return r;
}

/**
 * Reads every configured mailbox once: its inbox, then its Spam folder. `deps` as processInbound, plus
 * `imap` (from imapFromEnv) and `readNewFn` (tests). Returns per-mailbox counts; `spam` has the Spam
 * folder's own, or says why it was not read. A problem there never touches what the inbox gave.
 */
export async function readMailboxes(deps, { readNewFn = readNew, log = console } = {}) {
  const { db, cfg, clock = () => new Date() } = deps;
  const ic = cfg.inbound ?? {};
  const started = clock();
  const out = {};
  const none = () => ({ read: 0, reply: 0, bounce: 0, complaint: 0, auto_reply: 0, other: 0, needs_person: 0, duplicate: 0, retried: 0, failed: 0 });
  for (const [id, box] of Object.entries(deps.imap ?? {})) {
    if (!box.configured) {
      out[id] = { skipped: 'no address or IMAP password configured' };
      continue;
    }
    const stats = none();
    out[id] = stats;
    try {
      const r = await readFolder(deps, box, { id, folder: null, name: ic.folder ?? 'INBOX', stats, readNewFn, log });
      if (r.stopped) stats.error = r.stopped;
    } catch (err) {
      log.error?.(`[inbox] ${id}: ${err.message}`);
      stats.error = err.message;
    }
    const spamFolder = ic.spam_folder ?? 'auto';
    if (stats.error || spamFolder === 'off') continue;      // the same server: it is asked again in ten minutes
    stats.spam = none();
    try {
      const r = await readFolder(deps, box, { id, folder: IN_SPAM, name: spamFolder === 'auto' ? SPAM : spamFolder, stats: stats.spam, readNewFn, log });
      if (r.missing) stats.spam = { missing: true };
      else if (r.stopped) stats.spam.error = r.stopped;
    } catch (err) {
      log.error?.(`[inbox] ${id}/${IN_SPAM}: ${err.message}`);
      stats.spam.error = err.message;
    }
  }
  await recordRead(db, out, { started, clock });
  return out;
}

/**
 * The latest read, in an ingest_runs row per hour (source 'inbox', the hour's last read wins and
 * params.reads counts them), so the monitor sees a reader that fails or stops.
 */
async function recordRead(db, out, { started, clock }) {
  const boxes = Object.entries(out).filter(([, s]) => !s.skipped);
  if (!boxes.length) return;                            // nothing configured yet: nothing to watch
  const errors = boxes.filter(([, s]) => s.error);
  const spamErrors = boxes.filter(([, s]) => s.spam?.error);
  const failed = boxes.reduce((n, [, s]) => n + (s.failed ?? 0) + (s.spam?.failed ?? 0), 0);
  const status = errors.length === boxes.length ? 'failed' : errors.length || spamErrors.length || failed ? 'partial' : 'ok';
  const notes = [...errors.map(([id, s]) => `${id}: ${s.error}`), ...spamErrors.map(([id, s]) => `${id}, Spam folder: ${s.spam.error}`), ...(failed ? [`${failed} email(s) could not be processed; they are tried again`] : [])];
  await db.collection('ingest_runs').updateOne({ _id: `inbox-${started.toISOString().slice(0, 13)}` }, {
    $set: { source: 'inbox', status, stats: Object.fromEntries(boxes), notes: notes.map((n) => n.slice(0, 300)), started_at: started, finished_at: clock() },
    $inc: { 'params.reads': 1 } }, { upsert: true });
}

/** The labels a person can choose in the inbox. */
export const PERSON_LABELS = ['interested', 'question', 'not_now', 'unsubscribe', 'wrong_person', 'unclear'];

/**
 * A person's decision on an inbound email: a label (theirs replaces the classifier's), and whether
 * it is dealt with. An opt-out or a wrong address chosen by a person suppresses the address, as the
 * classifier would have. Audited first. `user`: { email, role }.
 */
export async function decideInbound(db, { id, label = null, handled = false, note = null, user, suppression, queue, clock = () => new Date() }) {
  const doc = await db.collection('inbound').findOne({ _id: id });
  if (!doc) throw new RangeError('no such email');
  if (label !== null && !PERSON_LABELS.includes(label)) throw new RangeError(`label must be one of ${PERSON_LABELS.join(', ')}`);
  if (label && doc.kind !== 'reply' && doc.kind !== 'auto_reply') throw new RangeError('only a reply can be labelled');
  const now = clock();
  await db.collection('audit_log').insertOne({ at: now, actor: user.email, role: user.role, action: 'inbound_decision',
    target: { type: 'inbound', id: String(doc._id) }, fields: null, detail: { company_id: doc.matched?.company_id ?? null, label, handled, was: doc.label } });
  const set = { updated_at: now };
  const actions = [];
  if (label && label !== doc.label) {
    set.label = label;
    set.classification = { ...(doc.classification ?? {}), label, confidence: 1, by: 'person', model: null, reasons: [`chosen by ${user.email}`],
      previous: doc.classification ? { label: doc.classification.label, by: doc.classification.by, confidence: doc.classification.confidence } : null };
  } else if (label && doc.classification) {
    // a person confirming the classifier's label is a decision too (kept for the reply test set)
    set['classification.confirmed_by'] = user.email;
  }
  // An opt-out or a wrong address chosen by a person suppresses, whether the person changed the label or
  // confirmed the one the classifier proposed: an unsure opt-out (below the auto-act threshold) waits for
  // exactly this click. Both the sender and the address we wrote to are suppressed: a forwarded mailbox
  // answers from another address. Adding an address already on the list changes nothing.
  if (label && ['unsubscribe', 'wrong_person'].includes(label)) {
    const kind = doc.channel === 'whatsapp' ? 'phone' : 'email';
    const sent = doc.matched?.message_id ? await db.collection('messages').findOne({ _id: doc.matched.message_id }, { projection: { 'recipient.address': 1 } }) : null;
    const addresses = [...new Set([doc.from?.address, kind === 'email' ? sent?.recipient?.address : null].filter(Boolean).map((a) => String(a).toLowerCase()))];
    for (const address of addresses) {
      await suppression.add({ [kind]: address }, { reason: label === 'unsubscribe' ? 'unsubscribe' : 'wrong_contact', source: { via: 'admin', by: user.email, inbound: doc.idem_key } });
    }
    if (addresses.length) actions.push(`suppressed ${addresses.length === 1 ? 'the address' : `${addresses.length} addresses`} (${label.replace('_', ' ')}, by ${user.email})`);
    if (doc.matched?.company_id) {
      await stopOutreach(db, queue, doc.matched.company_id, `marked ${label.replace('_', ' ')} by a person`, { by: user.email, clock });
      await db.collection('leads').updateOne({ company_id: doc.matched.company_id, stage: { $in: ['discovered', 'shortlisted', 'contacted', 'engaged'] } }, { $set: { stage: 'closed', updated_at: now } });
    }
  }
  if (handled) {
    set.status = 'handled';
    set.handled = { by: user.email, at: now, note: note ? String(note).slice(0, 1000) : null };
    if (doc.matched?.company_id) {
      await insertActivity(db, { at: now, type: 'handed_over', channel: doc.channel === 'whatsapp' ? 'whatsapp' : 'email', company_id: doc.matched.company_id, lead_id: doc.matched.lead_id ?? null,
        holdout: false, idem_key: `handed_over:${doc.idem_key}`, data: { inbound_id: doc._id, by: user.email, label: label ?? doc.label } });
    }
  }
  await db.collection('inbound').updateOne({ _id: doc._id }, { $set: set, ...(actions.length ? { $push: { actions: { $each: actions } } } : {}) });
  return { ok: true, actions };
}
