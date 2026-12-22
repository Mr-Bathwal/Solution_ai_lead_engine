import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ConsentLedger } from '../consent/ledger.js';
import { REAL, replyLineId } from '../eval/replies.js';
import { SuppressionList } from '../suppression/list.js';
import { normalizeEmail, normalizePhone } from '../util/normalize.js';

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
 *   audit_log         one 'erasure' row: who asked for it to be done, and how much was removed
 *
 * Raw portal pages never held addresses or numbers (they are removed before storing). The data
 * vendor's raw answers are kept exactly as received, so when a company's registered email was the
 * person's own, its answers are deleted too: the result lists those companies, and
 * `leadengine privacy erase-raw <CIN>` (Python, which owns the raw store) deletes them.
 */
export async function erase(db, { kind, value, user, secret, note = null, clock = () => new Date(), files = {} }) {
  if (!['email', 'phone'].includes(kind)) throw new TypeError('kind must be email or phone');
  const address = kind === 'email' ? normalizeEmail(value) : normalizePhone(value);
  if (!address) throw new TypeError(`not a valid ${kind}`);
  const now = clock();
  const out = {};
  await db.collection('audit_log').insertOne({ at: now, actor: user, role: 'admin', action: 'erasure', target: { type: kind, id: null }, fields: null,
    detail: { started: true, note: note ? String(note).slice(0, 300) : null } });
  // the ledger first: it needs a credential that may update it, so a missing one fails before anything else changes
  const ledger = new ConsentLedger(db, { secret, clock });
  out.consents = 0;
  try {
    for (const channel of kind === 'email' ? ['email'] : ['whatsapp', 'voice', 'sms']) out.consents += await ledger.redactAddress({ channel, address });
  } catch (err) {
    if (err?.code === 13) throw new Error('erasure needs a database user that may update the consent ledger (an admin MONGODB_URI); nothing was erased');
    throw err;
  }
  await new SuppressionList(db, { secret, clock }).add({ [kind]: address }, { reason: 'erasure_request', source: { via: 'erase', by: user } });
  const people = await db.collection('people').find({ 'contacts.address': address }).toArray();
  out.people_removed = 0;
  out.contacts_removed = 0;
  for (const p of people) {
    const left = (p.contacts ?? []).filter((c) => c.address !== address);
    out.contacts_removed += (p.contacts ?? []).length - left.length;
    if (left.length) await db.collection('people').updateOne({ _id: p._id }, { $set: { contacts: left, updated_at: now } });
    else {
      await db.collection('people').deleteOne({ _id: p._id });
      out.people_removed += 1;
    }
  }
  // the person's replies: their ids in the labelled test set, and the notes written about them, before
  // the sender is blanked (afterwards nothing links them to the person)
  const theirs = await db.collection('inbound').find({ 'from.address': address }, { projection: { idem_key: 1 } }).toArray();
  out.notes = (await db.collection('inbound').updateMany({ 'from.address': address, 'handled.note': { $type: 'string' } },
    { $set: { 'handled.note': null } })).modifiedCount;
  if (kind === 'phone') {
    out.notes += (await db.collection('calls').updateMany({ to: address, 'handled.note': { $type: 'string' } }, { $set: { 'handled.note': null } })).modifiedCount;
  }
  out.labelled_replies = removeLabelledReplies(files.realReplies === undefined ? REAL : files.realReplies, new Set(theirs.map((d) => replyLineId(d.idem_key))));
  if (kind === 'email') {
    out.outbox_files = removeOutboxCopies(files.outboxDir ?? null, address);
    out.messages = (await db.collection('messages').updateMany({ 'recipient.address': address },
      { $set: { 'recipient.address': null, 'recipient.erased_at': now, updated_at: now } })).modifiedCount;
    out.inbound = (await db.collection('inbound').updateMany({ 'from.address': address },
      { $set: { from: null, subject: null, text: null, erased_at: now, updated_at: now } })).modifiedCount;
    out.bounce_reports = (await db.collection('inbound').updateMany({ 'dsn.recipients.recipient': address },
      { $set: { 'dsn.recipients.$[r].recipient': null, 'dsn.recipients.$[r].diagnostic': null, erased_at: now, updated_at: now } },
      { arrayFilters: [{ 'r.recipient': address }] })).modifiedCount;
    out.company_ids = (await db.collection('companies').find({ 'attrs.registered_email.value': address }, { projection: { _id: 1 } }).toArray()).map((c) => c._id);
    out.companies = (await db.collection('companies').updateMany({ 'attrs.registered_email.value': address },
      { $set: { 'attrs.registered_email.value': null, 'attrs.registered_email.erased_at': now } })).modifiedCount;
    out.website_emails = (await db.collection('companies').updateMany({ 'attrs.website_email.value': address },
      { $set: { 'attrs.website_email.value': null, 'attrs.website_email.erased_at': now } })).modifiedCount;
    // the vendor's cached answers would otherwise put the address back at the next enrichment
    out.cached_answers = (await db.collection('enrichment_cache').updateMany({ 'result.fields.email': address },
      { $set: { 'result.fields.email': null } })).modifiedCount;
    // a name search's answer lists several companies, each with what the vendor holds on it
    out.cached_answers += (await db.collection('enrichment_cache').updateMany({ 'result.items.email': address },
      { $set: { 'result.items.$[hit].email': null } }, { arrayFilters: [{ 'hit.email': address }] })).modifiedCount;
  } else {
    out.calls = (await db.collection('calls').updateMany({ to: address }, { $set: { to: null, transcript: null, agent_variables: null, erased_at: now, updated_at: now } })).modifiedCount;
    // WhatsApp messages: the number, the profile name and the text
    out.inbound = (await db.collection('inbound').updateMany({ 'from.address': address },
      { $set: { from: null, subject: null, text: null, erased_at: now, updated_at: now } })).modifiedCount;
  }
  await db.collection('audit_log').insertOne({ at: clock(), actor: user, role: 'admin', action: 'erasure', target: { type: kind, id: null }, fields: null, detail: { done: true, ...out } });
  return out;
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
