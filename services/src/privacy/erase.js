import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ConsentLedger } from '../consent/ledger.js';
import { REAL, replyLineId } from '../eval/replies.js';
import { SuppressionList } from '../suppression/list.js';
import { mailboxForm, normalizeEmail, normalizePhone } from '../util/normalize.js';

/**
 * An erasure request (design 7.7, DPDP Act): "an erasure request removes a person's data everywhere".
 * `lead-engine erase email <address>` or `erase phone <number>`, run by an admin with a credential
 * that may update the consent ledger, does all of it at once:
 *
 *   suppression list  the entry becomes an erasure request: only the keyed hash is kept, so the
 *                     engine can still refuse to contact the address, without holding it
 *   consent ledger    the address is blanked on every entry (the chain stays valid: it hashes the key)
 *   people            the contact is removed; a person left with no contact is removed
 *   messages          the recipient address is blanked
 *   inbound           the sender, subject and text of their emails and WhatsApp messages are blanked,
 *                     and the recipient on bounce reports
 *   calls             the number and the transcript are blanked
 *   notes             what a person wrote when dealing with their emails, messages or calls is blanked
 *   files             the outbox's copies of emails to the address (OUTBOX_DIR, *.eml) are deleted,
 *                     and their labelled replies are taken out of data/testsets/replies_real.jsonl
 *   companies         a registered or website email that is this address is blanked and marked
 *                     erased: enrichment and the website crawler never write it back
 *   enrichment_cache  the data vendor's cached answers holding the address lose it
 *   errors and notes  the address or number inside a mail server's answer, a job's error or a note on a
 *                     message's history is replaced by "[erased]"
 *   audit_log         one 'erasure' row: who asked for it to be done, and how much was removed
 *
 * Every spelling that reaches the same mailbox goes with it (founder+gst@..., Gmail's dots, capitals).
 * An email read again after this, from before the request, is not stored (inbound/process.js). If the
 * person left us another address or number, the result lists it: it needs a request of its own.
 *
 * Raw portal pages never held addresses or numbers (they are removed before storing). The data
 * vendor's raw answers are kept exactly as received, so when a company's registered email was the
 * person's own, its answers are deleted too: the result lists those companies, and
 * `leadengine privacy erase-raw <CIN>` (Python, which owns the raw store) deletes them.
 */
const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every spelling of the address the engine holds: "Founder+GST@x.in" and "founder@x.in" are one mailbox. */
async function spellings(db, address) {
  const form = mailboxForm(address);
  const domain = form.slice(form.lastIndexOf('@') + 1);
  const rx = new RegExp(`@(?:${(domain === 'gmail.com' ? ['gmail.com', 'googlemail.com'] : [domain]).map(escapeRx).join('|')})\\s*$`, 'i');
  const found = new Set([address]);
  for (const [col, field] of [['people', 'contacts.address'], ['messages', 'recipient.address'], ['inbound', 'from.address'], ['inbound', 'dsn.recipients.recipient'],
    ['companies', 'attrs.registered_email.value'], ['companies', 'attrs.website_email.value'], ['enrichment_cache', 'result.fields.email'], ['enrichment_cache', 'result.items.email'], ['consents', 'contact.address']]) {
    for await (const { _id: v } of db.collection(col).aggregate([{ $match: { [field]: rx } }, { $project: { v: `$${field}` } }, { $unwind: '$v' }, { $group: { _id: '$v' } }])) {
      if (typeof v === 'string' && mailboxForm(v) === form) found.add(v);
    }
  }
  return [...found];
}

/** Where an address or number can sit inside free text: a mail server's answer, a job's error, a note. */
const FREE_TEXT = { messages: ['send', 'history'], jobs: ['last_error', 'cancel_reason'], inbound: ['last_error', 'actions', 'handled'], calls: ['failure_reason', 'history'] };
const FREE_TEXT_PATHS = { messages: ['send.error', 'send.response', 'history.note'], jobs: ['last_error', 'cancel_reason'], inbound: ['last_error', 'actions', 'handled.note'], calls: ['failure_reason', 'history.note'] };
const clean = (v, rx) => {
  if (typeof v === 'string') return v.replace(rx, '[erased]');
  if (Array.isArray(v)) return v.map((x) => clean(x, rx));
  return v && Object.getPrototypeOf(v) === Object.prototype ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x, rx)])) : v;
};
async function eraseFromText(db, rx) {
  let n = 0;
  for (const [col, fields] of Object.entries(FREE_TEXT)) {
    for (const doc of await db.collection(col).find({ $or: FREE_TEXT_PATHS[col].map((p) => ({ [p]: new RegExp(rx.source, 'i') })) }).toArray()) {
      const set = Object.fromEntries(fields.filter((f) => doc[f] !== undefined).map((f) => [f, clean(doc[f], rx)]));
      await db.collection(col).updateOne({ _id: doc._id }, { $set: set });
      n += 1;
    }
  }
  return n;
}

export async function erase(db, { kind, value, user, secret, note = null, clock = () => new Date(), files = {} }) {
  if (!['email', 'phone'].includes(kind)) throw new TypeError('kind must be email or phone');
  const address = kind === 'email' ? normalizeEmail(value) : normalizePhone(value);
  if (!address) throw new TypeError(`not a valid ${kind}`);
  const now = clock();
  const out = {};
  const all = kind === 'email' ? await spellings(db, address) : [address];
  const theirAddress = { $in: all };
  await db.collection('audit_log').insertOne({ at: now, actor: user, role: 'admin', action: 'erasure', target: { type: kind, id: null }, fields: null,
    detail: { started: true, note: note ? String(note).slice(0, 300) : null } });
  // the ledger first: it needs a credential that may update it, so a missing one fails before anything else changes
  const ledger = new ConsentLedger(db, { secret, clock });
  out.consents = 0;
  try {
    for (const channel of kind === 'email' ? ['email'] : ['whatsapp', 'voice', 'sms']) {
      for (const a of all) out.consents += await ledger.redactAddress({ channel, address: a });
    }
  } catch (err) {
    if (err?.code === 13) throw new Error('erasure needs a database user that may update the consent ledger (an admin MONGODB_URI); nothing was erased');
    throw err;
  }
  await new SuppressionList(db, { secret, clock }).add({ [kind]: address }, { reason: 'erasure_request', source: { via: 'erase', by: user } });
  const people = await db.collection('people').find({ 'contacts.address': theirAddress }).toArray();
  out.people_removed = 0;
  out.contacts_removed = 0;
  const otherContacts = [];
  for (const p of people) {
    const left = (p.contacts ?? []).filter((c) => !all.includes(c.address));
    otherContacts.push(...left.map((c) => ({ channel: c.channel, address: c.address })));
    out.contacts_removed += (p.contacts ?? []).length - left.length;
    if (left.length) await db.collection('people').updateOne({ _id: p._id }, { $set: { contacts: left, updated_at: now } });
    else {
      await db.collection('people').deleteOne({ _id: p._id });
      out.people_removed += 1;
    }
  }
  // the person's replies: their ids in the labelled test set, and the notes written about them, before
  // the sender is blanked (afterwards nothing links them to the person)
  const theirs = await db.collection('inbound').find({ 'from.address': theirAddress }, { projection: { idem_key: 1 } }).toArray();
  out.notes = (await db.collection('inbound').updateMany({ 'from.address': theirAddress, 'handled.note': { $type: 'string' } },
    { $set: { 'handled.note': null } })).modifiedCount;
  if (kind === 'phone') {
    out.notes += (await db.collection('calls').updateMany({ to: address, 'handled.note': { $type: 'string' } }, { $set: { 'handled.note': null } })).modifiedCount;
  }
  out.labelled_replies = removeLabelledReplies(files.realReplies === undefined ? REAL : files.realReplies, new Set(theirs.map((d) => replyLineId(d.idem_key))));
  if (kind === 'email') {
    out.outbox_files = removeOutboxCopies(files.outboxDir ?? null, address);
    out.messages = (await db.collection('messages').updateMany({ 'recipient.address': theirAddress },
      { $set: { 'recipient.address': null, 'recipient.erased_at': now, updated_at: now } })).modifiedCount;
    out.inbound = (await db.collection('inbound').updateMany({ 'from.address': theirAddress },
      { $set: { from: null, subject: null, text: null, erased_at: now, updated_at: now } })).modifiedCount;
    out.bounce_reports = (await db.collection('inbound').updateMany({ 'dsn.recipients.recipient': theirAddress },
      { $set: { 'dsn.recipients.$[r].recipient': null, 'dsn.recipients.$[r].diagnostic': null, erased_at: now, updated_at: now } },
      { arrayFilters: [{ 'r.recipient': theirAddress }] })).modifiedCount;
    out.company_ids = (await db.collection('companies').find({ 'attrs.registered_email.value': theirAddress }, { projection: { _id: 1 } }).toArray()).map((c) => c._id);
    out.companies = (await db.collection('companies').updateMany({ 'attrs.registered_email.value': theirAddress },
      { $set: { 'attrs.registered_email.value': null, 'attrs.registered_email.erased_at': now } })).modifiedCount;
    out.website_emails = (await db.collection('companies').updateMany({ 'attrs.website_email.value': theirAddress },
      { $set: { 'attrs.website_email.value': null, 'attrs.website_email.erased_at': now } })).modifiedCount;
    // the vendor's cached answers would otherwise put the address back at the next enrichment
    out.cached_answers = (await db.collection('enrichment_cache').updateMany({ 'result.fields.email': theirAddress },
      { $set: { 'result.fields.email': null } })).modifiedCount;
    // a name search's answer lists several companies, each with what the vendor holds on it
    out.cached_answers += (await db.collection('enrichment_cache').updateMany({ 'result.items.email': theirAddress },
      { $set: { 'result.items.$[hit].email': null } }, { arrayFilters: [{ 'hit.email': theirAddress }] })).modifiedCount;
  } else {
    out.calls = (await db.collection('calls').updateMany({ to: address }, { $set: { to: null, transcript: null, agent_variables: null, erased_at: now, updated_at: now } })).modifiedCount;
    // WhatsApp messages: the number, the profile name and the text
    out.inbound = (await db.collection('inbound').updateMany({ 'from.address': theirAddress },
      { $set: { from: null, subject: null, text: null, erased_at: now, updated_at: now } })).modifiedCount;
  }
  // a number is written many ways in free text: +91 98765 43210, 098765-43210
  const inText = kind === 'email' ? all.map(escapeRx).join('|') : `(?:\\+?91[\\s-]?|0)?${address.replace(/\D/g, '').slice(-10).split('').join('[\\s-]?')}`;
  out.texts = await eraseFromText(db, new RegExp(inText, 'gi'));
  out.other_contacts = otherContacts.length;
  await db.collection('audit_log').insertOne({ at: clock(), actor: user, role: 'admin', action: 'erasure', target: { type: kind, id: null }, fields: null, detail: { done: true, ...out } });
  return { ...out, other_contacts: otherContacts };       // for the operator's screen only: never logged or stored
}

const ADDRESS = /[^\s<>,;:"()[\]]+@[^\s<>,;:"()[\]]+/g;

/** Deletes the outbox's .eml files addressed to `address` (their To: header); returns how many. */
export function removeOutboxCopies(dir, address) {
  if (!dir || !existsSync(dir)) return 0;
  let n = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.eml')) continue;
    const file = path.join(dir, name);
    const head = readFileSync(file, 'utf8').split(/\r?\n\r?\n/, 1)[0];
    const to = /^To:.*(?:\r?\n[ \t].*)*/im.exec(head)?.[0] ?? '';
    if ((to.match(ADDRESS) ?? []).some((a) => normalizeEmail(a) === address)) {
      rmSync(file);
      n += 1;
    }
  }
  return n;
}

/** Takes the person's replies out of the labelled test set, if it is on this server; returns how many. */
export function removeLabelledReplies(file, ids) {
  if (!file || !ids.size || !existsSync(file)) return 0;
  const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const kept = lines.filter((l) => {
    try {
      return !ids.has(JSON.parse(l).id);
    } catch {
      return true;
    }
  });
  if (kept.length !== lines.length) writeFileSync(file, kept.length ? `${kept.join('\n')}\n` : '');
  return lines.length - kept.length;
}
