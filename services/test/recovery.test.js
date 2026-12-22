import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { TEST_SECRET, freshDb, startMongo } from './helpers/mongod.js';
import { decideApproval } from '../src/admin/approvals.js';
import { loadConfig, loadSchema } from '../src/config.js';
import { migrate, schemaState } from '../src/db/migrate.js';
import { classifyByRules } from '../src/inbound/classify.js';
import { bounceKind, htmlToText, newText, parseMessage, withoutOurText } from '../src/inbound/parse.js';
import { processInbound, readMailboxes } from '../src/inbound/process.js';
import { JobQueue } from '../src/jobs/queue.js';
import { checks } from '../src/monitor/alerts.js';
import { backupDb, restoreDb } from '../src/ops/backup.js';
import { buildOutreach } from '../src/outreach/index.js';
import { JOB_REMINDER } from '../src/outreach/reminders.js';
import { JOB_DRAFT, JOB_SEND, planOutreach } from '../src/outreach/sequence.js';
import { erase } from '../src/privacy/erase.js';
import { sampleSchemes } from '../src/util/sample_schemes.js';

/**
 * Nothing is lost and nothing is misread: replies in the shapes real mail programs give them, delivery
 * reports, a mail server that fails on one message, a restored backup, an erasure that leaves nothing.
 */

const CID = 'U62099UP2026PTC600001';
const NOW = '2026-11-20T06:00:00Z';
const REVIEWER = { email: 'reviewer@solutionai.in', role: 'reviewer' };
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
let mongo;
let client;
let db;
let now;
let tmp;
const clock = () => new Date(now);
const at = (iso) => { now = Date.parse(iso); };
const quiet = { info() {}, warn() {}, error() {} };
const attr = (value, source = 'mca_monthly') => ({ value, source, seen_at: new Date('2026-11-01T00:00:00Z') });

function setup(envOver = {}) {
  const sent = [];
  const cfg = loadConfig({ CONTACT_KEY_SECRET: TEST_SECRET, LEADENGINE_ENV: 'test', PUBLIC_BASE_URL: 'https://pages.example.in', PAGE_SECRET: 'p'.repeat(40), OUTBOX_DIR: tmp,
    MAILBOX_1_ADDRESS: 'gourav@outreach.example.in', MAILBOX_1_NAME: 'Gourav B', MAILBOX_1_SMTP_PASSWORD: 'x', MAILBOX_2_ADDRESS: 'sujas@outreach.example.in', MAILBOX_2_NAME: 'Sujas C', ...envOver });
  const transport = { kind: 'smtp', send: async (m) => { sent.push(m); return { transport: 'smtp', response: '250 ok' }; } };
  return { cfg, sent, o: buildOutreach(cfg, db, { clock, log: quiet, dns: { resolveMx: async () => [{ exchange: 'mx', priority: 1 }] }, transport }) };
}
async function draftAndApprove(o) {
  await planOutreach(o, { month: '2026-11' });
  const job = await o.queue.claim('t', { types: [JOB_DRAFT] });
  await o.handlers[JOB_DRAFT](job);
  await o.queue.complete(job, null);
  const m = await db.collection('messages').findOne({ company_id: CID });
  assert.equal((await decideApproval(db, { id: String(m._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue, clock })).ok, true);
  return m;
}
async function sendFirst(o) {
  const m = await draftAndApprove(o);
  const job = await o.queue.claim('t', { types: [JOB_SEND] });
  assert.equal((await o.handlers[JOB_SEND](job)).status, 'sent');
  await o.queue.complete(job, null);
  return db.collection('messages').findOne({ _id: m._id });
}
let n = 0;
const mail = ({ from = 'Rahul <info@vezras.in>', subject = 'Re: your filing dates', inReplyTo = null, type = 'text/plain', body = '' }) => [`From: ${from}`, 'To: gourav@outreach.example.in', `Subject: ${subject}`,
  `Message-ID: <r${(n += 1)}@vezras.in>`, ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []), 'MIME-Version: 1.0', `Content-Type: ${type}; charset=utf-8`, '', body, ''].join('\r\n');
const receive = (o, raw, uid = (n += 1), over = {}) => processInbound(o, { mailbox: 'mailbox-1', uid, uidvalidity: 7, internalDate: clock(), raw, ...over });

before(async () => { mongo = await startMongo(); });
after(async () => { await client?.close(); await mongo.stop(); try { rmSync(tmp, { recursive: true, force: true }); } catch { /* temp */ } });
beforeEach(async () => {
  await client?.close();
  ({ client, db } = await freshDb(mongo.uri));
  tmp = mkdtempSync(path.join(os.tmpdir(), 'lead-engine-recovery-'));
  at(NOW);
  await db.collection('companies').insertOne({ _id: CID, kind: 'company', state: 'UP', name: 'VEZRAS TECHNOLOGIES PRIVATE LIMITED', ids: { cin: CID, uplc: [] }, cohort: '2026-10', sources: ['mca_monthly'],
    first_seen_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-11-01T00:00:00Z'), schema_version: 2, former_names: [],
    attrs: { incorporation_date: attr('2026-10-14'), company_type: attr('Private Limited Company'), registered_email: attr('info@vezras.in', 'infyner') } });
  await db.collection('leads').insertOne({ company_id: CID, stage: 'shortlisted', holdout: false, eligible: true, cohort: '2026-10', shortlist: { month: '2026-11', rank: 1 },
    needs: { rules_confirmed: true, rules_version: 't', schemes: sampleSchemes('62099'), deadlines: [{ id: 'inc_20a', title: 'File the declaration for commencement of business', form: 'INC-20A', due: '2027-03-12', status: 'upcoming' }] },
    created_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-11-01T00:00:00Z') });
});

describe('a reply is the founder\'s words, never ours', () => {
  test('quoted history is cut in every shape mail programs give it', () => {
    const ours = 'Hello Vezras team,\nIf this is not useful, reply "unsubscribe" and we will not write again.';
    for (const head of ['---- On Fri, 20 Nov 2026 11:30:00 +0530 Gourav B <g@x.in> wrote ----', '---- On Fri, 20 Nov 2026 11:30:00 +0530 Gourav B <g@x.in> wrote ---',
      'On Fri, 20 Nov 2026 at 11:30, Gourav B <gourav@outreach.example.in>\nwrote:', 'On Fri, Nov 20, 2026 at 11:30 AM Gourav B\n<gourav@outreach.example.in>\nwrote:',
      'शुक्र, 20 नव॰ 2026 को 11:30 am बजे को Gourav B <g@x.in> ने लिखा:', '*From:* Gourav B <g@x.in>\n*Sent:* Friday, 20 November 2026 11:30', '-----Original Message-----']) {
      assert.equal(newText(`Ok noted, thank you.\n\n${head}\n${ours}`), 'Ok noted, thank you.', head);
    }
    assert.equal(newText('On Monday we file 3 forms.\nPlease call.'), 'On Monday we file 3 forms.\nPlease call.', 'a sentence that begins with On is not a quote');
  });

  test('HTML: a blockquote is quoted text, and entities are characters; an impossible one breaks nothing', () => {
    assert.equal(newText(htmlToText('<div>Please don&rsquo;t email me&#33;</div><blockquote class="q"><p>Hello team</p><blockquote>older</blockquote>reply &quot;unsubscribe&quot;</blockquote><p>Asha</p>')),
      "Please don't email me!\n\nAsha");
    assert.equal(htmlToText('a&#99999999;b&#xD800;c&#x41;&unknown;'), 'abcA&unknown;');
    assert.equal(parseMessage(mail({ type: 'text/html', body: '&#99999999;hi' })).text, 'hi');
  });

  test('our own closing line is taken out wherever it turns up; a founder\'s "unsubscribe" is not', async () => {
    const { o } = setup();
    const msg = await sendFirst(o);
    const quoted = msg.draft.body.split('\n').map((l) => `   ${l}`).join('\n');           // a mail program that marks the history in no way at all
    const r = await receive(o, mail({ inReplyTo: msg.send.message_id, body: `Ok noted. My number is 98765 43210. Rahul\n\n${quoted}` }));
    assert.notEqual(r.label, 'unsubscribe');
    assert.equal(r.status, 'needs_person', 'a person reads it');
    assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), false);
    assert.equal(withoutOurText('unsubscribe', msg.draft.body), 'unsubscribe');
    const r2 = await receive(o, mail({ inReplyTo: msg.send.message_id, body: `unsubscribe\n\n${quoted}` }));
    assert.deepEqual([r2.label, r2.status], ['unsubscribe', 'done']);
    assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), true);
  });

  test('STOP is understood the ways people write it', () => {
    const label = (text) => { const r = classifyByRules({ subject: 'Re: your filing dates', text }); return r.confidence >= 0.8 ? r.label : `unsure: ${r.label}`; };
    for (const yes of ['STOP', 'Stop!', 'STOP PLEASE', 'stop mails', 'Please stop this', 'Stop 🙏', 'Hi,\nStop\n\nSent from my iPhone', 'STOP\nRahul Verma\nDirector', 'ok stop now']) assert.equal(label(yes), 'unsubscribe', yes);
    for (const no of ['We will stop by your office on Monday', 'Bus stop', 'One stop solution chahiye']) assert.notEqual(label(no), 'unsubscribe', no);
  });
});

describe('what a failed delivery says', () => {
  test('only "no such address" is held against the address', () => {
    const kind = (status, diagnostic = null, action = 'failed') => bounceKind({ status, action, diagnostic });
    assert.deepEqual(['5.1.1', '5.1.10', '5.2.1', '5.1.8', '5.7.1', '5.2.2', '4.2.2', null].map((s) => kind(s)), ['hard', 'hard', 'hard', 'refused', 'refused', 'refused', 'soft', 'unknown']);
    assert.equal(kind('5.1.1', null, 'delayed'), 'soft', 'a notice that it is still being tried');
    assert.equal(kind('5.0.0', 'smtp; 550 No such user here'), 'hard');
    assert.equal(kind(null, "550 the address couldn't be found"), 'hard');
    assert.equal(kind('5.7.1', 'smtp; 550 5.7.1 blocked, see spamhaus'), 'refused');
    assert.equal(kind('5.2.2', 'the mailbox no longer has room: account not found in quota'), 'refused');
    const heuristic = (body) => parseMessage(mail({ from: 'MAILER-DAEMON@mx.in', subject: 'Undelivered Mail Returned to Sender', body })).report.recipients[0];
    assert.equal(heuristic('host 2.16.5.4 said: user unknown <info@vezras.in>').status, null, 'an IP address is not a status');
    assert.equal(bounceKind(heuristic('host 2.16.5.4 said: user unknown <info@vezras.in>')), 'hard');
  });

  test('a refusal over our reputation: no suppression, no follow-up, not counted as a dead address, and a person is told', async () => {
    const { o } = setup();
    const msg = await sendFirst(o);
    const dsn = ['From: MAILER-DAEMON@mx.in', 'To: gourav@outreach.example.in', 'Subject: Undelivered', 'Message-ID: <d1@mx.in>', 'MIME-Version: 1.0', 'Content-Type: multipart/report; report-type=delivery-status; boundary=B', '',
      '--B', 'Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; mx.in', '', 'Final-Recipient: rfc822; info@vezras.in', 'Action: failed', 'Status: 5.7.1', 'Diagnostic-Code: smtp; 550 5.7.1 sender blocked', '',
      '--B', 'Content-Type: text/rfc822-headers', '', `Message-ID: ${msg.send.message_id}`, '', '--B--', ''].join('\r\n');
    const r = await receive(o, dsn);
    assert.equal(r.status, 'needs_person');
    assert.match(r.actions.join('; '), /reputation/);
    assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), false);
    assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'contacted', 'the company is not given up');
    assert.equal((await db.collection('messages').findOne({ _id: msg._id })).status, 'bounced');
    assert.equal((await o.budget.mailboxHealth(msg.mailbox, clock())).bounced, 0);
    at('2026-11-30T06:00:00Z');
    assert.equal((await planOutreach(o, { month: '2026-11' })).follow_up_queued, 0);
  });
});

describe('a mail server that fails on one message', () => {
  /** An IMAP server that answers `how` ('BAD', 'close' or 'silent') when asked for UID `bad`. */
  async function server(messages, { bad, how }) {
    const log = [];
    const srv = net.createServer((sock) => {
      sock.on('error', () => {});
      sock.write('* OK ready\r\n');
      sock.on('data', (d) => {
        for (const line of d.toString('latin1').split('\r\n').filter(Boolean)) {
          const [tag, ...rest] = line.split(' ');
          const cmd = rest.join(' ');
          log.push(cmd);
          if (/^EXAMINE/.test(cmd)) sock.write(`* OK [UIDVALIDITY 7]\r\n${tag} OK\r\n`);
          else if (/^UID SEARCH UID (\d+)/.test(cmd)) sock.write(`* SEARCH ${messages.map((m) => m.uid).filter((u) => u >= Number(/UID (\d+)/.exec(cmd.slice(4))[1])).join(' ')}\r\n${tag} OK\r\n`);
          else if (/^UID SEARCH/.test(cmd)) sock.write(`* SEARCH ${messages.map((m) => m.uid).join(' ')}\r\n${tag} OK\r\n`);
          else if (/^UID FETCH/.test(cmd)) {
            const uid = Number(/^UID FETCH (\d+)/.exec(cmd)[1]);
            if (uid === bad && how === 'BAD') sock.write(`${tag} BAD internal error\r\n`);
            else if (uid === bad && how === 'close') sock.destroy();
            else if (uid === bad && how === 'silent') { /* never answers */ } else {
              const raw = Buffer.from(messages.find((m) => m.uid === uid).raw);
              sock.write(`* 1 FETCH (UID ${uid} INTERNALDATE "20-Nov-2026 11:30:00 +0530" RFC822.SIZE ${raw.length} BODY[]<0> {${raw.length}}\r\n`);
              sock.write(raw);
              sock.write(`)\r\n${tag} OK\r\n`);
            }
          } else sock.write(`${tag} OK\r\n`);
        }
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return { srv, log, port: srv.address().port };
  }

  for (const how of ['BAD', 'close', 'silent']) {
    test(`${how}: the messages after it are read in the same run, and the bad one is handed to a person in the end`, async () => {
      const { o } = setup();
      const msg = await sendFirst(o);
      const s = await server([{ uid: 1, raw: mail({ from: 'a@news.in', body: 'x' }) }, { uid: 2, raw: 'never seen' }, { uid: 3, raw: mail({ inReplyTo: msg.send.message_id, body: 'STOP' }) }], { bad: 2, how });
      o.imap = { 'mailbox-1': { id: 'mailbox-1', host: '127.0.0.1', port: s.port, user: 'u', pass: 'p', configured: true, insecurePlain: true, timeoutMs: 150 } };
      try {
        const r = await readMailboxes(o, { log: quiet });
        assert.deepEqual([r['mailbox-1'].read, r['mailbox-1'].failed, r['mailbox-1'].error], [2, 1, undefined]);
        assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), true, 'the opt-out behind the bad message was applied');
        for (let i = 0; i < 4; i += 1) await readMailboxes(o, { log: quiet });
        const bad = await db.collection('inbound').findOne({ uid: 2 });
        assert.deepEqual([bad.status, bad.tries], ['needs_person', 5]);
        assert.match(bad.actions[0], /read it in the mailbox/);
        assert.equal(s.log.filter((c) => c.startsWith('UID FETCH 3')).length, 1, 'nothing is read twice');
      } finally {
        s.srv.close();
      }
    });
  }
});

describe('a lost database', () => {
  test('an email sent after the backup is not sent again: everything that would go out is held for a person', async () => {
    const { o, sent } = setup();
    const msg = await draftAndApprove(o);
    await o.queue.enqueue({ type: JOB_REMINDER, idemKey: 'reminder:x', payload: { company_id: CID }, dueAt: new Date(Date.now() - 1000) });
    await o.queue.enqueue({ type: JOB_REMINDER, idemKey: 'reminder:later', payload: { company_id: CID }, dueAt: new Date(Date.now() + 5 * 86_400_000) });
    const full = await backupDb(db, { root: path.join(tmp, 'b'), secret: TEST_SECRET, clock: () => new Date('2026-11-20T06:00:00Z') });
    await db.collection('activities').insertOne({ at: clock(), type: 'note', company_id: CID, idem_key: 'after-the-full-one', data: {} });
    const critical = await backupDb(db, { root: path.join(tmp, 'b'), critical: true, secret: TEST_SECRET, clock: () => new Date('2026-11-20T07:00:00Z') });
    assert.ok(critical.collections.jobs, 'waiting jobs are part of what cannot be rebuilt');
    // the email goes out, then the database is lost
    const job = await o.queue.claim('t', { types: [JOB_SEND] });
    assert.equal((await o.handlers[JOB_SEND](job)).status, 'sent');
    const into = `${db.databaseName}_r1`;
    const r = await restoreDb(client, { dir: full.dir, then: critical.dir, into, spec: loadSchema(), liveDbName: db.databaseName, secret: TEST_SECRET });
    const live = db;
    db = client.db(into);
    try {
      assert.equal(r.ok, true);
      assert.equal(r.taken_at, critical.taken_at);
      assert.equal(await db.collection('activities').countDocuments({ idem_key: 'after-the-full-one' }), 1, 'the hourly collections come from the newer backup');
      assert.equal(r.held.emails_back_to_approval, 1);
      assert.deepEqual(r.held.cancelled.map((j) => [j.type, j.company_id]), [[JOB_REMINDER, CID]]);
      const { o: o2, sent: sent2 } = setup();
      assert.equal(await o2.queue.claim('t', { types: [JOB_SEND, JOB_REMINDER] }), null, 'nothing goes out by itself');
      const restored = await db.collection('messages').findOne({ _id: msg._id });
      assert.equal(restored.status, 'awaiting_approval');
      assert.match(restored.history.at(-1).note, /Sent folder/);
      // one that really had not gone out is approved again, and sent
      assert.equal((await decideApproval(db, { id: String(msg._id), decision: 'approve', user: REVIEWER, cfg: o2.cfg, org: o2.org, queue: o2.queue, clock })).ok, true);
      assert.equal((await o2.handlers[JOB_SEND](await o2.queue.claim('t', { types: [JOB_SEND] }))).status, 'sent');
      assert.deepEqual([sent.length, sent2.length], [1, 1]);
      await assert.rejects(restoreDb(client, { dir: critical.dir, then: full.dir, into: `${into}x`, spec: loadSchema(), liveDbName: 'x' }), /is older than/);
    } finally {
      await db.dropDatabase();
      db = live;
    }
  });

  test('jobs that failed for good can be tried again, and an approved email without a job raises an alert', async () => {
    const { o, cfg } = setup();
    const msg = await draftAndApprove(o);
    const queue = new JobQueue(db, { maxAttempts: 1 });
    const job = await queue.claim('w', { types: [JOB_SEND] });
    await db.collection('jobs').updateOne({ _id: job._id }, { $set: { max_attempts: 1 } });
    assert.equal(await queue.fail({ ...job, max_attempts: 1 }, new Error('the mail server was down')), 'dead');
    const alerts = async () => (await checks(db, { caps: cfg.caps, cfg: cfg.monitor, secret: TEST_SECRET, clock })).map((a) => a._id);
    assert.equal((await alerts()).includes('email.no_send_job'), false, 'not within the first day');
    at('2026-11-23T06:00:00Z');
    assert.ok((await alerts()).includes('email.no_send_job'));
    assert.equal((await queue.dead())[0].last_error.includes('mail server was down'), true);
    assert.equal(await queue.retryDead({ type: 'something.else' }), 0);
    assert.equal(await queue.retryDead({ id: job._id }), 1);
    assert.equal((await alerts()).includes('email.no_send_job'), false);
    assert.equal((await o.handlers[JOB_SEND](await queue.claim('w', { types: [JOB_SEND] }))).status, 'sent');
    assert.equal((await db.collection('messages').findOne({ _id: msg._id })).status, 'sent');
    await assert.rejects(queue.retryDead({}), /name the job/);
  });

  test('a database with an index that differs from the schema never passes for current', async () => {
    await db.collection('jobs').dropIndex('idem_unique');
    await db.collection('jobs').createIndex({ idem_key: 1 }, { name: 'idem_unique' });
    const spec = loadSchema();
    const r = await migrate(db, spec);
    assert.equal(r.current, false);
    const st = await schemaState(db, spec);
    assert.deepEqual([st.current, /index\(es\) differ/.test(st.reason)], [false, true]);
    assert.equal((await migrate(db, spec, { rebuildIndexes: true, allowUniqueGap: true })).current, true);
    assert.equal((await schemaState(db, spec)).current, true);
  });
});

describe('an erasure leaves nothing', () => {
  const PHONE = '+919876543210';
  /** Every document of every collection, as text. */
  const everything = async () => {
    const out = [];
    for (const { name } of await db.listCollections().toArray()) for (const d of await db.collection(name).find().toArray()) out.push(`${name}: ${JSON.stringify(d)}`);
    return out;
  };

  test('the address and the number are gone from every collection, in every spelling', async () => {
    const { o } = setup();
    const msg = await sendFirst(o);
    await receive(o, mail({ from: 'Asha <Info+GST@Vezras.in>', inReplyTo: msg.send.message_id, body: 'Call me' }));
    await db.collection('messages').updateOne({ _id: msg._id }, { $set: { 'send.error': '550 5.1.1 <INFO@vezras.in>: rejected' }, $push: { history: { at: clock(), status: 'x', by: 'engine', note: 'refused: <info@vezras.in>' } } });
    await db.collection('jobs').updateOne({ type: JOB_SEND }, { $set: { last_error: 'could not reach info@vezras.in, or 098765-43210' } });
    await db.collection('enrichment_cache').insertOne({ _id: `infyner:lookup:${CID}`, provider: 'infyner', op: 'lookup', key: CID, status: 'found', result: { fields: { email: 'INFO@VEZRAS.IN' } }, fetched_at: clock(), expires_at: new Date('2027-11-20T00:00:00Z') });
    await db.collection('people').insertOne({ name: 'Asha Verma', company_ids: [CID], created_at: clock(), updated_at: clock(), contacts: [
      { channel: 'email', address: 'info@vezras.in', source: 'company_page_claim', legal_basis: 'consent' }, { channel: 'whatsapp', address: PHONE, source: 'company_page_claim', legal_basis: 'consent' }] });
    await o.ledger.grant({ subject: { type: 'person', id: 'p' }, channel: 'whatsapp', purpose: 'deadline_reminders', address: PHONE, wording: 'w', wordingVersion: 'v', capturedVia: 'company_page_claim' });
    const r = await erase(db, { kind: 'email', value: 'info@vezras.in', user: 'admin@solutionai.in', secret: TEST_SECRET, clock, files: { realReplies: null, outboxDir: null } });
    assert.deepEqual(r.other_contacts, [{ channel: 'whatsapp', address: PHONE }], 'the operator is told what else we hold on the person');
    assert.deepEqual((await everything()).filter((d) => /info(\+gst)?@vezras\.in/i.test(d)), []);
    await erase(db, { kind: 'phone', value: '98765 43210', user: 'admin@solutionai.in', secret: TEST_SECRET, clock, files: { realReplies: null } });
    assert.deepEqual((await everything()).filter((d) => /98765-?\s?43210|Asha/i.test(d)), []);
    assert.equal((await o.ledger.verify()).ok, true, 'the consent chain still verifies');
  });

  test('an old email read again after the erasure is not stored; a new one from the same person is', async () => {
    const { o } = setup();
    const msg = await sendFirst(o);
    const old = mail({ inReplyTo: msg.send.message_id, body: 'Please call me, Rahul Verma' });
    await receive(o, old, 11);
    at('2026-11-21T06:00:00Z');
    await erase(db, { kind: 'email', value: 'info@vezras.in', user: 'admin@solutionai.in', secret: TEST_SECRET, clock, files: { realReplies: null, outboxDir: null } });
    // the mail server renumbers the folder: everything in it is read again
    const again = await receive(o, old, 1, { uidvalidity: 8, internalDate: new Date(NOW) });
    assert.equal(again.status, 'ignored');
    assert.deepEqual((await everything()).filter((d) => /info@vezras|Rahul/i.test(d)), []);
    assert.equal(await db.collection('inbound').countDocuments({ uidvalidity: 8 }), 1, 'that it was read is known, so it is not fetched for ever');
    at('2026-11-25T06:00:00Z');
    await receive(o, mail({ inReplyTo: msg.send.message_id, body: 'I need help with GST now' }), 2, { uidvalidity: 8 });
    assert.equal((await db.collection('inbound').findOne({ uid: 2, uidvalidity: 8 })).text, 'I need help with GST now');
  });
});

describe('the command line says what happened', () => {
  const run = (args, env = {}) => new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: { ...process.env, MONGODB_URI: mongo.uri, LEAD_DB: db.databaseName, CONTACT_KEY_SECRET: TEST_SECRET, LEADENGINE_ENV: 'test', LEADENGINE_DOTENV: 'off', ...env } },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, out: `${stdout}${stderr}` }));
  });

  test('a misspelt flag, an impossible month and a restore without the secret are refused with exit 2', async () => {
    const [flag, month, secret, retry] = await Promise.all([run(['backup', '--critcal']), run(['outreach:plan', '--month', '2026-13']), run(['restore', 'x', '--into', 'y'], { CONTACT_KEY_SECRET: 'short' }), run(['jobs:retry'])]);
    assert.deepEqual([flag.code, month.code, secret.code, retry.code], [2, 2, 2, 2], JSON.stringify([flag, month, secret, retry]));
    assert.match(flag.out, /has no --critcal \(it knows --critical\)/);
    assert.match(month.out, /YYYY-MM/);
  });

  test('a mailbox that could not be read, and a schema that still differs, exit 1', async () => {
    const inbox = await run(['inbox:read'], { MAILBOX_1_ADDRESS: 'g@outreach.example.in', MAILBOX_1_IMAP_PASSWORD: 'x', IMAP_HOST: '127.0.0.1', IMAP_PORT: '9' });
    assert.equal(inbox.code, 1, inbox.out);
    await db.collection('jobs').dropIndex('idem_unique');
    await db.collection('jobs').createIndex({ idem_key: 1 }, { name: 'idem_unique' });
    const m = await run(['migrate']);
    assert.equal(m.code, 1, m.out);
    assert.equal((await run(['migrate', '--check'])).code, 3);
  });
});
