import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { TEST_SECRET, freshDb, startMongo } from './helpers/mongod.js';
import { decideApproval, resolveUnknown } from '../src/admin/approvals.js';
import { callsList } from '../src/admin/inbox.js';
import { receiveEvents, signBody } from '../src/attribution/events.js';
import { loadConfig } from '../src/config.js';
import { DeferError } from '../src/jobs/worker.js';
import { rehearsal, buildOutreach } from '../src/outreach/index.js';
import { LlmGateway } from '../src/outreach/llm.js';
import { qualityCheck } from '../src/outreach/qc.js';
import { JOB_REMINDER, planReminders } from '../src/outreach/reminders.js';
import { JOB_DRAFT, JOB_SEND, planOutreach } from '../src/outreach/sequence.js';
import { SmtpError } from '../src/outreach/smtp.js';
import { templateApproved } from '../src/outreach/whatsapp.js';
import { asksToStop } from '../src/outreach/whatsapp_hooks.js';
import { closingBlocks, templateDraft } from '../src/outreach/templates.js';
import { buildEvidencePack } from '../src/outreach/evidence.js';
import { JOB_CALL, queueCallback } from '../src/voice/calls.js';

/**
 * What may be sent, how often, and to whom: the rules that protect a founder from us, each tried the
 * way it once failed. Everything runs against a real database and stand-ins for the outside world.
 */

const EVENTS_SECRET = 'e'.repeat(40);
const cid = (n) => `U62099UP2026PTC5000${String(n).padStart(2, '0')}`;
const CID = cid(1);
const NOW = '2026-11-20T06:00:00Z';                 // Friday 11:30 IST, day 24 of the mailboxes' warm-up
const REVIEWER = { email: 'reviewer@solutionai.in', role: 'reviewer' };
const ANY_MX = { resolveMx: async () => [{ exchange: 'mx.test', priority: 10 }] };
const PHONE = '+919876543210';
let mongo;
let client;
let db;
let now;
let outbox;
const clock = () => new Date(now);
const at = (iso) => { now = Date.parse(iso); };
const quiet = { info() {}, warn() {}, error() {} };

const attr = (value, source = 'mca_monthly') => ({ value, source, seen_at: new Date('2026-11-01T00:00:00Z') });
const company = (n, email = `info@vezras${n}.in`) => ({
  _id: cid(n), kind: 'company', state: 'UP', name: `VEZRAS${'ABCDEFGHIJ'[n]} TECHNOLOGIES PRIVATE LIMITED`, ids: { cin: cid(n), uplc: [] }, cohort: '2026-10', sources: ['mca_monthly'],
  first_seen_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-11-01T00:00:00Z'), schema_version: 2, former_names: [],
  attrs: { incorporation_date: attr('2026-10-14'), company_type: attr('Private Limited Company'), registered_email: attr(email, 'infyner') } });
const INC20A = { id: 'inc_20a', title: 'File the declaration for commencement of business', form: 'INC-20A', due: '2027-03-12', status: 'upcoming', law: 'Companies Act 2013 s.10A' };
const lead = (n, over = {}) => ({ company_id: cid(n), stage: 'shortlisted', holdout: false, eligible: true, cohort: '2026-10', shortlist: { month: '2026-11', rank: n },
  needs: { rules_confirmed: true, rules_version: 't', deadlines: [INC20A], schemes: [] }, created_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-11-01T00:00:00Z'), ...over });

/** A stand-in for the mail server: takes everything, remembers to whom. */
function smtp() {
  const sent = [];
  return { kind: 'smtp', sent, send: async ({ to, raw }) => { sent.push({ to, raw }); return { transport: 'smtp', response: '250 ok' }; } };
}
function setup(envOver = {}, { transport = smtp(), caps = null, ...opts } = {}) {
  const cfg = loadConfig({ CONTACT_KEY_SECRET: TEST_SECRET, LEADENGINE_ENV: 'test', PUBLIC_BASE_URL: 'https://pages.example.in', PAGE_SECRET: 'p'.repeat(40), OUTBOX_DIR: outbox,
    MAILBOX_1_ADDRESS: 'gourav@outreach.example.in', MAILBOX_1_NAME: 'Gourav Kumar', MAILBOX_2_ADDRESS: 'sujas@outreach.example.in', MAILBOX_2_NAME: 'Sujas C', ...envOver });
  if (caps) cfg.caps = { ...cfg.caps, email: { ...cfg.caps.email, ...caps } };
  return { cfg, transport, o: buildOutreach(cfg, db, { clock, log: quiet, dns: ANY_MX, transport, ...opts }) };
}
/** Brings every waiting job of a type due now (the queue keeps the database's time, not the test's). */
const due = (type) => db.collection('jobs').updateMany({ type, status: 'pending' }, { $set: { due_at: new Date(Date.now() - 1000) } });
/** Runs every due job of a type once; returns each result, or the error it was told to wait with. */
async function run(o, type) {
  const out = [];
  await due(type);
  for (let job = await o.queue.claim('w', { types: [type] }); job; job = await o.queue.claim('w', { types: [type] })) {
    try {
      out.push(await o.handlers[type](job));
      await o.queue.complete(job, null);
    } catch (err) {
      out.push(err);
      if (!(err instanceof DeferError)) throw err;
      await o.queue.defer(job, new Date(Date.now() + 3_600_000));
    }
  }
  return out;
}
const plan = (o, month = '2026-11') => planOutreach(o, { month });
const approveAll = async (o) => {
  for (const m of await db.collection('messages').find({ status: 'awaiting_approval' }).toArray()) {
    assert.equal((await decideApproval(db, { id: String(m._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue, clock })).ok, true);
  }
};
/** The whole way for whatever the plan finds: plan, draft, approve, send. */
async function goThrough(o, month) {
  const stats = await plan(o, month);
  await run(o, JOB_DRAFT);
  await approveAll(o);
  return { stats, sends: await run(o, JOB_SEND) };
}
const first = (n = 1) => db.collection('messages').findOne({ idem_key: `msg:${cid(n)}:first_touch` });
const inboxRead = (mailbox, iso, over = {}) => db.collection('ingest_runs').insertOne({ _id: `inbox-${iso}-${mailbox}`, source: 'inbox', status: 'ok', stats: { [mailbox]: { read: 0, ...over } }, notes: [],
  started_at: new Date(iso), finished_at: new Date(iso) });
const bothRead = async (iso) => { await inboxRead('mailbox-1', iso); await inboxRead('mailbox-2', iso); };

before(async () => { mongo = await startMongo(); });
after(async () => { await client?.close(); await mongo.stop(); try { rmSync(outbox, { recursive: true, force: true }); } catch { /* temp */ } });
beforeEach(async () => {
  await client?.close();
  ({ client, db } = await freshDb(mongo.uri));
  outbox = mkdtempSync(path.join(os.tmpdir(), 'lead-engine-limits-'));
  at(NOW);
  await db.collection('companies').insertOne(company(1));
  await db.collection('leads').insertOne(lead(1));
});

describe('the one first email', () => {
  test('a draft that expired unsent does not use it up: a fresh one is drafted, also a month later', async () => {
    const { o, transport } = setup();
    await plan(o);
    await run(o, JOB_DRAFT);
    const old = await first();
    assert.equal(old.status, 'awaiting_approval');
    assert.equal((await plan(o)).already_drafted, 1);
    at('2026-12-07T06:00:00Z');                       // a Monday: nobody looked for 17 days, and a new month has begun
    const { stats, sends } = await goThrough(o, '2026-12');
    assert.deepEqual([stats.expired, stats.first_touch_queued], [1, 1]);
    assert.deepEqual(sends.map((s) => s.status), ['sent']);
    assert.equal(transport.sent.length, 1);
    const fresh = await first();
    assert.notEqual(String(fresh._id), String(old._id));
    const kept = await db.collection('messages').findOne({ _id: old._id });
    assert.deepEqual([kept.status, kept.idem_key], ['expired', `msg:${CID}:first_touch:old:${old._id}`], 'the old one keeps its history');
    assert.equal(await db.collection('activities').countDocuments({ type: 'drafted', company_id: CID }), 2);
  });

  test('a rejected draft, an answered company and a sent email are never drafted again', async () => {
    const { o } = setup();
    await plan(o);
    await run(o, JOB_DRAFT);
    const m = await first();
    await decideApproval(db, { id: String(m._id), decision: 'reject', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue, clock });
    at('2026-12-20T06:00:00Z');
    assert.deepEqual([(await plan(o, '2026-12')).already_drafted, await db.collection('jobs').countDocuments({ type: JOB_DRAFT, status: 'pending' })], [1, 0]);
  });

  test('nothing is drafted that could only expire: before the CA signs, or long before the warm-up ends', async () => {
    const { o } = setup();
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'needs.rules_confirmed': false } });
    assert.deepEqual([(await plan(o)).waiting_for_rules, await db.collection('jobs').countDocuments()], [1, 0]);
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'needs.rules_confirmed': true } });
    const { o: warming } = setup({}, { caps: { warmup_start: '2026-11-19' } });
    assert.deepEqual([(await plan(warming)).waiting_for_warmup, await db.collection('jobs').countDocuments()], [1, 0]);
    at('2026-11-30T06:00:00Z');                       // ten days to go: a draft made now can still be sent
    assert.equal((await plan(warming)).first_touch_queued, 1);
  });

  test('a company skipped for a passing reason is drafted once the reason has passed', async () => {
    const { o } = setup();
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'needs.deadlines': [] } });
    await plan(o);
    assert.match((await run(o, JOB_DRAFT))[0].skipped, /no firm deadline/);
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'needs.deadlines': [INC20A] } });
    at('2026-11-23T06:00:00Z');
    assert.equal((await plan(o)).first_touch_queued, 1);
    assert.deepEqual((await run(o, JOB_DRAFT)).map((r) => r.status), ['awaiting_approval']);
  });

  test('an approved email that lost its send job is queued again by the next plan, once', async () => {
    const { o, transport } = setup();
    await plan(o);
    await run(o, JOB_DRAFT);
    const m = await first();
    // the database fails between the approval and the queue
    const broken = { enqueue: async () => { throw new Error('connection reset'); } };
    await assert.rejects(decideApproval(db, { id: String(m._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: broken, clock }), /connection reset/);
    assert.equal((await plan(o)).requeued, 0, 'an approval saved this minute may still be on its way to the queue');
    at('2026-11-20T07:00:00Z');
    assert.equal((await plan(o)).requeued, 1);
    assert.equal((await plan(o)).requeued, 0, 'it has a job now');
    assert.deepEqual((await run(o, JOB_SEND)).map((r) => r.status), ['sent']);
    assert.equal(transport.sent.length, 1);
  });
});

describe('the outbox', () => {
  test('in production it means "sending is off": approved emails wait, and nothing is recorded as sent', async () => {
    const outboxOnly = { transport: null };
    const { o, cfg } = setup({ LEADENGINE_ENV: '', LEAD_DB: 'solutionai_leads' }, outboxOnly);
    assert.equal(rehearsal(cfg), false);
    await plan(o);
    await run(o, JOB_DRAFT);
    await approveAll(o);
    const [r] = await run(o, JOB_SEND);
    assert.ok(r instanceof DeferError && /switched off/.test(r.message), String(r));
    assert.deepEqual([(await first()).status, await db.collection('activities').countDocuments({ type: 'sent' }), readdirSync(outbox).length], ['approved', 0, 0]);
    // real sending is switched on: the same approved email goes out
    const { o: real, transport } = setup();
    assert.deepEqual((await run(real, JOB_SEND)).map((x) => x.status), ['sent']);
    assert.equal(transport.sent.length, 1);
    for (const [env, name, want] of [['development', 'x', true], ['', 'leads_staging', true], ['demo', 'x', true], ['production', 'solutionai_leads', false]]) {
      assert.equal(rehearsal({ env: { LEADENGINE_ENV: env }, dbName: name }), want, `${env} ${name}`);
    }
  });

  test('an email that only reached the outbox is never followed up for real', async () => {
    const { o } = setup({}, { transport: null });
    assert.deepEqual((await goThrough(o)).sends.map((s) => s.transport), ['outbox'], 'a rehearsal walks the whole way');
    at('2026-11-30T06:00:00Z');
    await bothRead('2026-11-30T05:00:00Z');
    const { o: real, transport } = setup();
    assert.equal((await plan(real)).follow_up_queued, 0);
    // a follow-up already approved before the switch is stopped at the send
    assert.equal((await plan(o)).follow_up_queued, 1);
    await run(o, JOB_DRAFT);
    await approveAll(o);
    assert.deepEqual(await run(real, JOB_SEND), [{ status: 'blocked', code: 'first_not_sent' }]);
    assert.equal(transport.sent.length, 0);
  });
});

describe('one person, however many companies', () => {
  const shareOneAddress = async () => {
    await db.collection('companies').updateOne({ _id: CID }, { $set: { 'attrs.registered_email.value': 'ca.asha@gmail.com' } });
    await db.collection('companies').insertMany([company(2, 'ca.asha@gmail.com'), company(3, 'c.a.asha+filings@gmail.com')]);     // the last is the same inbox, written Gmail's way
    await db.collection('leads').insertMany([lead(2), lead(3)]);
  };

  test('companies that share an address take turns: one first email in 30 days', async () => {
    await shareOneAddress();
    const { o, transport } = setup();
    const { stats } = await goThrough(o);
    assert.deepEqual([stats.first_touch_queued, stats.address_shared, transport.sent.length], [1, 2, 1]);
    at('2026-11-25T06:00:00Z');
    assert.deepEqual([(await plan(o)).address_shared, transport.sent.length], [2, 1]);
    at('2026-12-21T06:00:00Z');
    assert.equal((await goThrough(o, '2026-12')).stats.first_touch_queued, 1, 'the next company, a month later');
    assert.equal(transport.sent.length, 2);
    const kept = JSON.stringify(await db.collection('activities').find({ type: 'sent' }).toArray());
    assert.doesNotMatch(kept, /asha/, 'the log holds a keyed hash, never the address');
  });

  test('the send itself is held to it too, for drafts that were approved side by side', async () => {
    await shareOneAddress();
    const { o, transport } = setup();
    for (const n of [1, 2, 3]) await o.queue.enqueue({ type: JOB_DRAFT, idemKey: `draft:${cid(n)}:first_touch`, payload: { company_id: cid(n), kind: 'first_touch' } });
    await run(o, JOB_DRAFT);
    await approveAll(o);
    await due(JOB_SEND);
    const jobs = await Promise.all([1, 2, 3].map((i) => o.queue.claim(`w${i}`, { types: [JOB_SEND] })));
    const results = await Promise.allSettled(jobs.map((j) => o.handlers[JOB_SEND](j)));
    assert.equal(transport.sent.length, 1, 'three workers at once, one email');
    assert.equal(results.filter((r) => r.status === 'rejected' && r.reason instanceof DeferError).length, 2);
    assert.equal((await db.collection('locks').find({ holder: { $ne: null } }).toArray()).length, 0, 'every hold was given back');
  });

  test('once that person has answered about one company, a person takes over for all of them', async () => {
    await shareOneAddress();
    const { o, transport } = setup();
    await goThrough(o);
    await db.collection('activities').insertOne({ at: clock(), type: 'replied', channel: 'email', company_id: CID, idem_key: 'replied:x', data: {} });
    at('2026-12-28T06:00:00Z');
    assert.deepEqual([(await plan(o, '2026-12')).first_touch_not_allowed, transport.sent.length], [2, 1]);
  });
});

describe('a company that is no longer cold', () => {
  const event = (type, over = {}) => JSON.stringify({ events: [{ id: `evt_${type}`, type, at: '2026-11-24T10:00:00+05:30', company_id: CID, ...over }] });

  test('a sign-up or a payment stops the follow-up, whatever is already queued', async () => {
    const { o, transport } = setup();
    await goThrough(o);
    at('2026-11-27T06:00:00Z');
    await bothRead('2026-11-27T05:00:00Z');
    assert.equal((await plan(o)).follow_up_queued, 1);
    await run(o, JOB_DRAFT);
    await approveAll(o);
    const raw = event('signed_up');
    assert.equal((await receiveEvents(db, { rawBody: raw, signature: signBody(EVENTS_SECRET, raw), secret: EVENTS_SECRET, queue: o.queue, clock })).status, 200);
    assert.equal((await db.collection('messages').findOne({ kind: 'follow_up' })).status, 'cancelled');
    assert.deepEqual(await run(o, JOB_SEND), []);
    assert.equal((await plan(o)).follow_up_queued, 0, 'and none is drafted again');
    assert.equal((await o.budget.check({ lead: await db.collection('leads').findOne({ company_id: CID }), kind: 'new_need', needId: 'x', mailbox: 'mailbox-1' })).code, 'customer');
    assert.equal(transport.sent.length, 1);
  });

  test('a payment whose effects a database error cut short takes full effect when the platform sends it again', async () => {
    const { o } = setup();
    const raw = event('paid', { amount_paise: 499900 });
    const send = () => receiveEvents(db, { rawBody: raw, signature: signBody(EVENTS_SECRET, raw), secret: EVENTS_SECRET, queue: o.queue, clock: () => new Date('2026-11-24T06:00:00Z') });
    await send();
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { stage: 'shortlisted' } });          // as if the second write had failed
    assert.equal((await send()).body.results[0].duplicate, true);
    assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'customer');
    for (const stage of ['engaged', 'claimed', 'customer', 'closed']) {
      await db.collection('activities').deleteMany({});
      assert.equal((await o.budget.check({ lead: lead(1, { stage }), kind: 'first_touch', mailbox: 'mailbox-1' })).code, 'not_cold', stage);
    }
  });

  test('a follow-up waits while nobody can read the mailbox: a "no" may be sitting in it', async () => {
    const { o, transport } = setup();
    await goThrough(o);
    at('2026-11-27T06:00:00Z');
    const { mailbox } = await first();
    await inboxRead(mailbox, '2026-11-25T06:00:00Z');                                       // two days ago
    await inboxRead(mailbox, '2026-11-27T05:00:00Z', { error: 'login refused' });
    await inboxRead(mailbox === 'mailbox-1' ? 'mailbox-2' : 'mailbox-1', '2026-11-27T05:00:00Z');
    await plan(o);
    await run(o, JOB_DRAFT);
    await approveAll(o);
    const [r] = await run(o, JOB_SEND);
    assert.ok(r instanceof DeferError && /has not been read/.test(r.message), String(r));
    await inboxRead(mailbox, '2026-11-27T05:30:00Z');
    assert.deepEqual((await run(o, JOB_SEND)).map((x) => x.status), ['sent']);
    assert.equal(transport.sent.length, 2);
  });
});

describe('founders in their own words', () => {
  test('every natural way to say stop on WhatsApp counts; a question or "don\'t stop" does not', () => {
    for (const yes of ['STOP', 'Stop.', 'STOP 🙏', 'Stop please', 'stop it', 'STOP STOP', 'Stop reminders', 'stop messages', 'Stop now', 'STOP karo', 'ok stop', 'no more reminders', 'Please stop 🙏🏽',
      'unsubscribe me', 'opt out', 'band karo', 'mat bhejo', 'nahi chahiye', 'बंद करो', 'बंद कर दीजिए', 'रोक दें', 'कृपया रोकें', 'मत भेजो', 'don’t send', 'Do not send messages']) assert.equal(asksToStop(yes), true, yes);
    for (const no of ['', 'Thanks', 'When does this stop?', "please don't stop", 'do not stop these', 'band mat karo', 'When is INC-20A due for us?', 'I stopped by your office', 'nonstop work here',
      'We want to stop filing late and need your help with this', 'Husband will call', 'धन्यवाद']) assert.equal(asksToStop(no), false, no);
  });

  const reminders = async (answer) => {
    const asked = [];
    const { o } = setup({ WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_TOKEN: 't' }, { fetch: async (url, init) => { asked.push(JSON.parse(init.body)); return answer(asked.length); } });
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { stage: 'claimed', 'needs.deadlines.0.due': '2026-11-27' } });
    await db.collection('channel_templates').insertOne({ _id: 'whatsapp:filing_deadline_reminder:en', channel: 'whatsapp', name: 'filing_deadline_reminder', language: 'en', category: 'UTILITY', status: 'APPROVED', synced_at: clock() });
    const add = async (name) => {
      const id = (await db.collection('people').insertOne({ name, company_ids: [CID], created_at: clock(), updated_at: clock(),
        contacts: [{ channel: 'whatsapp', address: PHONE, source: 'company_page_claim', legal_basis: 'consent' }] })).insertedId;
      await o.ledger.grant({ subject: { type: 'person', id: String(id) }, channel: 'whatsapp', purpose: 'deadline_reminders', address: PHONE, wording: 'w', wordingVersion: 'v', capturedVia: 'company_page_claim' });
      return id;
    };
    return { o, asked, add };
  };
  const ok = (n) => new Response(JSON.stringify({ messages: [{ id: `wamid.${n}` }] }), { status: 200 });

  test('a WhatsApp reminder that may have been delivered is never sent again; one that was refused is', async () => {
    const timeout = () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); };
    const { o, asked, add } = await reminders((n) => (n === 1 ? timeout() : ok(n)));
    await add('Asha Verma');
    await planReminders(o);
    const job = await o.queue.claim('w', { types: [JOB_REMINDER] });
    assert.match((await o.handlers[JOB_REMINDER](job)).skipped, /may or may not have been delivered/);
    assert.match((await o.handlers[JOB_REMINDER](job)).skipped, /not sent again/);
    assert.equal(asked.length, 1);
    assert.equal((await db.collection('activities').findOne({ type: 'note' })).data.kind, 'send_unknown', 'the timeline says so');
    assert.equal((await db.collection('usage').findOne({ meter: 'whatsapp_paise' })).count, 15, 'it may have been billed');
    // a definite refusal (Meta names the error), then a retry
    await db.collection('jobs').updateOne({ _id: job._id }, { $unset: { send_started_at: '' } });
    const refused = await reminders((n) => (n === 1 ? new Response(JSON.stringify({ error: { code: 131000, message: 'Something went wrong' } }), { status: 500 }) : ok(n))).catch(() => null);
    assert.equal(refused, null, 'the template row exists already: one set of fixtures per test');
  });

  test('a refusal by Meta is retried and costs nothing', async () => {
    const { o, asked, add } = await reminders((n) => (n === 1 ? new Response(JSON.stringify({ error: { code: 131000, message: 'Something went wrong' } }), { status: 500 }) : ok(n)));
    await add('Asha Verma');
    await planReminders(o);
    const job = await o.queue.claim('w', { types: [JOB_REMINDER] });
    await assert.rejects(o.handlers[JOB_REMINDER](job), /Something went wrong/);
    assert.equal((await db.collection('usage').findOne({ meter: 'whatsapp_paise' })).count, 0);
    assert.deepEqual(await o.handlers[JOB_REMINDER](job), { status: 'sent' });
    assert.equal(asked.length, 2);
  });

  test('two records with one number are one person: each reminder once, one monthly limit, and none while their reply waits', async () => {
    const { o, asked, add } = await reminders(ok);
    await add('Asha Verma');
    await add('Asha V');                                                                     // claimed again with another email
    assert.equal((await planReminders(o)).queued, 1);
    await db.collection('inbound').insertOne({ idem_key: 'in:whatsapp:q', channel: 'whatsapp', mailbox: 'whatsapp', kind: 'reply', label: 'question', status: 'needs_person', from: { address: PHONE },
      actions: [], received_at: clock(), created_at: clock(), updated_at: clock(), expires_at: new Date('2027-11-20T00:00:00Z') });
    const [held] = await run(o, JOB_REMINDER);
    assert.ok(held instanceof DeferError && /waiting for a person/.test(held.message), String(held));
    await db.collection('inbound').updateOne({}, { $set: { status: 'done' } });
    assert.deepEqual(await run(o, JOB_REMINDER), [{ status: 'sent' }]);
    assert.equal(asked.length, 1);
    // five sent, a limit of six, and two workers with a reminder each
    const key = (await db.collection('activities').findOne({ type: 'sent' })).data.contact_key;
    await db.collection('activities').insertMany([2, 3, 4, 5].map((i) => ({ at: clock(), type: 'sent', channel: 'whatsapp', company_id: CID, idem_key: `s${i}`, data: { kind: 'reminder', contact_key: key } })));
    const person = await db.collection('people').findOne({ name: 'Asha V' });
    const jobs = [];
    for (const [i, d] of [['gst', '2026-11-27'], ['dir3', '2026-11-27']].entries()) {
      await db.collection('leads').updateOne({ company_id: CID }, { $push: { 'needs.deadlines': { id: d[0], title: `File ${d[0]}`, form: null, due: d[1], status: 'upcoming' } } });
      await o.queue.enqueue({ type: JOB_REMINDER, idemKey: `reminder:t${i}`, payload: { company_id: CID, person_id: String(person._id), channel: 'whatsapp', deadline_id: d[0], due: d[1] } });
      jobs.push(await o.queue.claim(`w${i}`, { types: [JOB_REMINDER] }));
    }
    const results = await Promise.allSettled(jobs.map((j) => o.handlers[JOB_REMINDER](j)));
    for (const [i, r] of results.entries()) if (r.status === 'rejected') results[i] = { value: await o.handlers[JOB_REMINDER](jobs[i]) };
    assert.deepEqual(results.map((r) => r.value.status ?? r.value.skipped).sort(), ['already 6 reminders in 30 days', 'sent']);
  });

  test('a template Meta moved to marketing is not a utility message any more', async () => {
    await db.collection('channel_templates').insertOne({ _id: 'whatsapp:t:en', channel: 'whatsapp', name: 't', language: 'en', category: 'MARKETING', status: 'APPROVED', synced_at: clock() });
    assert.equal(await templateApproved(db, 't', 'en'), false);
    await db.collection('channel_templates').updateOne({ _id: 'whatsapp:t:en' }, { $set: { category: 'UTILITY' } });
    assert.equal(await templateApproved(db, 't', 'en'), true);
  });
});

describe('call backs are not lost', () => {
  const LIVE = { enabled: true, script: { approved_by: 'S', approved_on: '2026-11-17' } };
  const ENV = { SARVAM_API_KEY: 'k', SARVAM_ORG_ID: 'o', SARVAM_WORKSPACE_ID: 'w', SARVAM_APP_ID: 'a', SARVAM_APP_VERSION: '1', SARVAM_CONNECTION_ID: 'c', VOICE_CALLER_NUMBER: '+911401234567' };
  const voice = async () => {
    const asked = [];
    const cfg = loadConfig({ CONTACT_KEY_SECRET: TEST_SECRET, LEADENGINE_ENV: 'test', PUBLIC_BASE_URL: 'https://pages.example.in', PAGE_SECRET: 'p'.repeat(40), OUTBOX_DIR: outbox, ...ENV });
    cfg.voice = { ...cfg.voice, ...LIVE, script: { ...cfg.voice.script, ...LIVE.script } };
    const o = buildOutreach(cfg, db, { clock, log: quiet, dns: ANY_MX, fetch: async (url, init) => { asked.push(JSON.parse(init.body)); return new Response(JSON.stringify({ attempt_id: `att-${asked.length}` }), { status: 200 }); } });
    const personId = (await db.collection('people').insertOne({ name: 'Asha Verma', company_ids: [CID], created_at: clock(), updated_at: clock(), contacts: [{ channel: 'voice', address: PHONE, source: 'c', legal_basis: 'consent' }] })).insertedId;
    const agree = () => o.ledger.grant({ subject: { type: 'person', id: String(personId) }, channel: 'voice', purpose: 'callback', address: PHONE, wording: 'w', wordingVersion: 'v', capturedVia: 'company_page_claim' });
    await agree();
    const ask = () => queueCallback(o.queue, { companyId: CID, personId, language: 'en', cfg: o.voiceCfg, clock });
    const report = (i, status, outcome) => o.voiceWebhook({ attempt_id: `att-${i}`, status, duration: 30, webhook_config: { metadata: asked[i - 1].webhook_config.metadata }, final_agent_variables: { outcome } });
    return { o, asked, ask, agree, report };
  };

  test('asking again another day is a new call; asking twice while one is on its way is not', async () => {
    const { o, asked, ask, report } = await voice();
    assert.equal((await ask()).created, true);
    assert.equal((await ask()).created, false);
    await run(o, JOB_CALL);
    await report(1, 'connected', 'call_later');
    at('2026-12-21T06:00:00Z');
    assert.equal((await ask()).created, true, 'a month later');
    assert.deepEqual((await run(o, JOB_CALL)).map((r) => r.status), ['placed']);
    assert.equal(asked.length, 2);
  });

  test('a founder nobody reached, and a call no report came back for, are put before a person', async () => {
    const { o, ask, report } = await voice();
    await ask();
    await run(o, JOB_CALL);
    await report(1, 'no_answer');
    assert.equal((await callsList(db, { clock })).open.length, 0, 'the engine tries once more itself');
    at('2026-11-23T06:00:00Z');
    await run(o, JOB_CALL);
    await report(2, 'busy');
    const [open] = (await callsList(db, { clock })).open;
    assert.deepEqual([open.status, open.needs_person, open.reason], ['busy', true, 'no answer after 2 attempts: a person should try']);
    at('2026-12-21T06:00:00Z');
    await ask();
    await run(o, JOB_CALL);
    assert.equal((await callsList(db, { clock })).open.length, 1);
    at('2026-12-22T07:00:00Z');
    assert.match((await callsList(db, { clock })).open.at(-1).reason, /no report came back/);
  });

  test('a spoken "stop" survives a database error: the resent report withdraws the consent', async () => {
    const { o, ask, agree, report } = await voice();
    const granted = async () => (await o.ledger.statusForAddress({ channel: 'voice', address: PHONE, purpose: 'callback' })).granted;
    await ask();
    await run(o, JOB_CALL);
    const real = o.ledger.withdraw.bind(o.ledger);
    o.ledger.withdraw = async () => { throw new Error('connection reset'); };
    await assert.rejects(report(1, 'connected', 'stop'), /connection reset/);
    assert.equal(await granted(), true);
    o.ledger.withdraw = real;
    assert.deepEqual((await report(1, 'connected', 'stop')).body, { ok: true, already: 'connected' });
    assert.equal(await granted(), false);
    assert.equal(await db.collection('activities').countDocuments({ type: 'call_completed' }), 1);
    at('2026-11-25T06:00:00Z');
    await agree();                                                                              // the founder asks for a call again
    await report(1, 'connected', 'stop');
    assert.equal(await granted(), true, 'an old report repeated does not undo the new consent');
  });
});

describe('smaller rules', () => {
  test('a director who shares a name with the sender, or with a scheme, does not make every draft fail', () => {
    const { o } = setup();
    const doc = lead(1);
    doc.needs.schemes = [{ scheme_id: 'pmvbry', name: 'PM Viksit Bharat Rozgar Yojana', verdict: 'check_required', benefit: 'Support for new jobs.', missing: [] }];
    const { pack } = buildEvidencePack(company(1), doc, o.cfg, { asOf: '2026-11-20' });
    const sender = { name: 'Gourav Kumar', title: 'Founder office' };
    const ctx = { kind: 'first_touch', language: 'en', sender, org: o.org };
    const draft = templateDraft(pack, ctx);
    const check = (d, names) => qualityCheck(d, pack, { ...ctx, cfg: o.cfg, names, closing: closingBlocks(pack, ctx) }).checks.filter((c) => !c.ok).map((c) => c.id);
    assert.match(draft.body, /Bharat/);
    assert.deepEqual(check(draft, ['Amit Kumar Singh', 'Bharat Singh']), []);
    assert.deepEqual(check({ ...draft, body: draft.body.replace('Hello', 'Hello Amit,') }, ['Amit Kumar Singh']), ['privacy.no_person_named'], 'a director who is named still fails it');
  });

  test('a refusal about our own address never puts the founder on the do-not-contact list', () => {
    const refused = (enhanced) => new SmtpError('no', { code: 550, stage: 'rcpt', permanent: true, enhanced }).addressRefused;
    assert.deepEqual(['5.1.1', '5.1.2', '5.1.10', '5.2.1', '5.1.7', '5.1.8', '5.7.1'].map(refused), [true, true, true, true, false, false, false]);
  });

  test('a mailbox added later waits for its own warm-up, not a minute at a time', async () => {
    const { o } = setup({}, { caps: { warmup_start_by_mailbox: { 'mailbox-1': '2026-11-10', 'mailbox-2': '2026-11-10' } } });
    const { sends } = await goThrough(o);
    assert.ok(sends[0] instanceof DeferError, String(sends[0]));
    assert.equal(sends[0].until.toISOString(), '2026-12-01T04:30:00.000Z', '10:00 IST on the day after its 21 days');
  });

  test('an AI call that timed out keeps its place under the month\'s cap; one that never connected does not', async () => {
    const { cfg } = setup();
    const gateway = (error) => new LlmGateway(db, { url: 'https://llm.example', key: 'k', cfg: cfg.llm, caps: cfg.caps, models: { small: 's', strong: 'g' }, fetch: async () => { throw error; }, clock });
    const ask = (g) => g.chat({ task: 'draft', messages: [{ role: 'user', content: 'hello' }] });
    const used = async () => (await db.collection('usage').findOne({ meter: 'llm_paise' }))?.count ?? 0;
    await assert.rejects(ask(gateway(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }))), /call failed/);
    assert.equal(await used(), 0);
    await assert.rejects(ask(gateway(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))), /call failed/);
    assert.ok(await used() > 0);
  });

  test('an interrupted send that a person confirms still counts towards the limit per address', async () => {
    const { o } = setup();
    await plan(o);
    await run(o, JOB_DRAFT);
    const m = await first();
    await db.collection('messages').updateOne({ _id: m._id }, { $set: { status: 'send_unknown', address_key: o.budget.addressKey('info@vezras1.in') } });
    await resolveUnknown(db, { id: String(m._id), wasSent: true, user: REVIEWER, queue: o.queue, clock });
    await db.collection('companies').insertOne(company(2, 'info@vezras1.in'));
    await db.collection('leads').insertOne(lead(2));
    assert.equal((await plan(o)).address_shared, 1);
  });
});
