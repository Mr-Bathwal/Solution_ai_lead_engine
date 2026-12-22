import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { TEST_SECRET, freshDb, startMongo } from './helpers/mongod.js';
import { loadConfig } from '../src/config.js';
import { businessProfile } from '../src/outreach/business.js';
import { matchOffers } from '../src/outreach/match.js';
import { sampleSchemes } from '../src/util/sample_schemes.js';
import { buildOutreach } from '../src/outreach/index.js';
import { JOB_DRAFT, JOB_SEND, planOutreach } from '../src/outreach/sequence.js';
import { decideApproval } from '../src/admin/approvals.js';
import { newText, parseMessage, decodeWords } from '../src/inbound/parse.js';
import { classifyByRules, classifyReply } from '../src/inbound/classify.js';
import { ImapClient, SPAM, readNew, parseInternalDate } from '../src/inbound/imap.js';
import { decideInbound, knownNames, processInbound, readMailboxes } from '../src/inbound/process.js';
import { inboxDetail, inboxQueue } from '../src/admin/inbox.js';
import { inboxItemPage, inboxPage } from '../src/admin/views.js';
import { runMonitor } from '../src/monitor/alerts.js';
import { evalReplies } from '../src/eval/replies.js';
import { evalQc } from '../src/eval/qc.js';
const ANY_MX = { resolveMx: async () => [{ exchange: 'mx.test', priority: 10 }] };   // the fixtures' domains are invented: every one "receives mail"

/**
 * Phase 4, reading the mailboxes: the parser (MIME, encoded words, delivery and abuse reports,
 * automatic replies), the reply classifier and its test set, the read-only IMAP client against a
 * fake server, what the engine does with each kind of email, and new-need messages.
 */

const CID = 'U62099UP2026PTC300001';
const NOW = '2026-11-20T06:00:00Z';                 // Friday 11:30 IST, day 24 of the warm-up
const REVIEWER = { email: 'reviewer@solutionai.in', role: 'reviewer' };
let mongo;
let client;
let db;
let now;
let outbox;
const clock = () => new Date(now);
const at = (iso) => { now = Date.parse(iso); };
const quiet = { info() {}, warn() {}, error() {} };

const attr = (value, source = 'mca_monthly') => ({ value, source, seen_at: new Date('2026-11-01T00:00:00Z') });
const company = () => ({
  _id: CID, kind: 'company', state: 'UP', name: 'VEZRAS TECHNOLOGIES PRIVATE LIMITED', ids: { cin: CID, uplc: [] }, cohort: '2026-10',
  sources: ['mca_monthly'], first_seen_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-11-01T00:00:00Z'), schema_version: 2, former_names: [],
  attrs: { incorporation_date: attr('2026-10-14'), company_type: attr('Private Limited Company'), district: attr('Lucknow', 'startinup'),
    registered_email: attr('info@vezras.in', 'infyner') },
});
const deadlines = [
  { id: 'first_board_meeting', title: 'Hold the first board meeting', form: 'Minutes (no MCA form)', due: '2026-11-13', status: 'was_due', law: 'Companies Act 2013 s.173(1)' },
  { id: 'inc_20a', title: 'File the declaration for commencement of business', form: 'INC-20A', due: '2027-03-12', status: 'upcoming', law: 'Companies Act 2013 s.10A' },
];
const leadDoc = () => ({
  company_id: CID, stage: 'shortlisted', holdout: false, eligible: true, cohort: '2026-10', shortlist: { month: '2026-11', rank: 1 },
  needs: { rules_confirmed: true, rules_version: 't', deadlines, schemes: sampleSchemes('62099') },
  created_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-11-01T00:00:00Z'),
});

function setup(envOver = {}, opts = {}) {
  const cfg = loadConfig({
    CONTACT_KEY_SECRET: TEST_SECRET, LEADENGINE_ENV: 'test', PUBLIC_BASE_URL: 'https://pages.example.in', PAGE_SECRET: 'p'.repeat(40), OUTBOX_DIR: outbox,
    MAILBOX_1_ADDRESS: 'gourav@outreach.example.in', MAILBOX_1_NAME: 'Gourav B', MAILBOX_1_SMTP_PASSWORD: 'app-pass-1',
    MAILBOX_2_ADDRESS: 'sujas@outreach.example.in', MAILBOX_2_NAME: 'Sujas C', ...envOver,
  });
  return { cfg, o: buildOutreach(cfg, db, { clock, log: quiet, dns: ANY_MX, ...opts }) };
}

/** Plans, drafts, approves and sends the first email (outbox); returns the sent message. */
async function sendFirst(o) {
  await planOutreach(o, { month: '2026-11' });
  const job = await o.queue.claim('t', { types: [JOB_DRAFT] });
  await o.handlers[JOB_DRAFT](job);
  await o.queue.complete(job, null);
  const msg = await db.collection('messages').findOne({ company_id: CID, kind: 'first_touch' });
  assert.equal((await decideApproval(db, { id: String(msg._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue, clock })).ok, true);
  const send = await o.queue.claim('t', { types: [JOB_SEND] });
  const r = await o.handlers[JOB_SEND](send);
  assert.equal(r.status, 'sent', JSON.stringify(r));
  await o.queue.complete(send, r);
  return db.collection('messages').findOne({ _id: msg._id });
}

const mail = ({ from = 'Rahul <info@vezras.in>', to = 'gourav@outreach.example.in', subject = 'Re: Vezras Technologies Private Limited: your next filing dates',
  inReplyTo = null, id = '<reply-1@vezras.in>', body = 'Hello', headers = [] } = {}) => [
  `From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: ${id}`, ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`] : []),
  'Date: Fri, 20 Nov 2026 12:00:00 +0530', 'MIME-Version: 1.0', ...headers, 'Content-Type: text/plain; charset=utf-8', '', body, ''].join('\r\n');

let dsnN = 0;
const dsn = ({ recipient = 'info@vezras.in', status = '5.1.1', action = 'failed', original = '<x@y>', id = `<dsn-${(dsnN += 1)}@mx.zoho.in>` } = {}) => [
  'From: Mail Delivery System <MAILER-DAEMON@mx.zoho.in>', 'To: gourav@outreach.example.in', 'Subject: Undelivered Mail Returned to Sender',
  `Message-ID: ${id}`, 'MIME-Version: 1.0', 'Content-Type: multipart/report; report-type=delivery-status; boundary="BOUND"', '',
  '--BOUND', 'Content-Type: text/plain', '', 'This is the mail system at host mx.zoho.in. Your message could not be delivered.', '',
  '--BOUND', 'Content-Type: message/delivery-status', '', 'Reporting-MTA: dns; mx.zoho.in', '', `Final-Recipient: rfc822; ${recipient}`, `Action: ${action}`,
  `Status: ${status}`, `Diagnostic-Code: smtp; 550 ${status} User unknown`, '',
  '--BOUND', 'Content-Type: text/rfc822-headers', '', 'From: Gourav B <gourav@outreach.example.in>', `To: ${recipient}`, 'Subject: x', `Message-ID: ${original}`, '',
  '--BOUND--', ''].join('\r\n');

/**
 * A fake IMAP server holding `messages` ({ uid, raw }) in its inbox; records every command it gets.
 * `spam`: the same for a Spam folder ({ name, uidvalidity, messages }). `list`: its answer to LIST.
 */
async function fakeImap(messages, { uidvalidity = 7, spam = null, list = null } = {}) {
  const folders = { INBOX: { uidvalidity, messages }, ...(spam ? { [spam.name]: spam } : {}) };
  const listed = list ?? ['* LIST (\\HasNoChildren) "/" "INBOX"', ...(spam ? [`* LIST (\\HasNoChildren \\Junk) "/" "${spam.name}"`] : [])];
  const commands = [];
  const srv = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.write('* OK IMAP4rev1 ready\r\n');
    let buf = '';
    let box = folders.INBOX;
    sock.on('data', (d) => {
      buf += d.toString('latin1');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [tag, ...rest] = line.split(' ');
        const cmd = rest.join(' ');
        commands.push(cmd);
        if (/^LOGIN /.test(cmd)) sock.write(cmd.includes('"wrong"') ? `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n` : `${tag} OK LOGIN completed\r\n`);
        else if (/^LIST /.test(cmd)) sock.write(`${listed.join('\r\n')}\r\n${tag} OK LIST completed\r\n`);
        else if (/^EXAMINE/.test(cmd)) {
          box = folders[/^EXAMINE "(.*)"$/.exec(cmd)[1]];
          sock.write(box ? `* ${box.messages.length} EXISTS\r\n* OK [UIDVALIDITY ${box.uidvalidity}] UIDs valid\r\n* OK [UIDNEXT 99] next\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`
            : `${tag} NO [NONEXISTENT] no such folder\r\n`);
        }
        else if (/^UID SEARCH/.test(cmd)) {
          const from = Number(/UID (\d+):\*/.exec(cmd)?.[1] ?? 0);
          const uids = box.messages.map((m) => m.uid).filter((u) => u >= from);
          if (!uids.length && box.messages.length) uids.push(box.messages.at(-1).uid);     // what "n:*" really does
          sock.write(`* SEARCH ${uids.join(' ')}\r\n${tag} OK SEARCH completed\r\n`);
        } else if (/^UID FETCH/.test(cmd)) {
          const uid = Number(/^UID FETCH (\d+)/.exec(cmd)[1]);
          const m = box.messages.find((x) => x.uid === uid);
          const raw = Buffer.from(m.raw, 'utf8');
          sock.write(Buffer.concat([Buffer.from(`* 1 FETCH (UID ${uid} INTERNALDATE "20-Nov-2026 12:00:00 +0530" RFC822.SIZE ${raw.length} BODY[]<0> {${raw.length}}\r\n`, 'latin1'), raw,
            Buffer.from(`)\r\n${tag} OK FETCH completed\r\n`, 'latin1')]));
        } else if (/^LOGOUT/.test(cmd)) {
          sock.end(`* BYE\r\n${tag} OK LOGOUT completed\r\n`);
        } else sock.write(`${tag} BAD unknown\r\n`);
      }
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, port: srv.address().port, commands };
}

before(async () => { mongo = await startMongo(); });
after(async () => { await client?.close(); await mongo.stop(); try { rmSync(outbox, { recursive: true, force: true }); } catch { /* temp */ } });
beforeEach(async () => {
  await client?.close();
  ({ client, db } = await freshDb(mongo.uri));
  outbox = mkdtempSync(path.join(os.tmpdir(), 'lead-engine-outbox-'));
  at(NOW);
  await db.collection('companies').insertOne(company());
  await db.collection('leads').insertOne(leadDoc());
});

describe('reading an email', () => {
  test('encoded words, quoted-printable Hindi, multipart text, and the new part of a reply', () => {
    assert.equal(decodeWords('=?UTF-8?B?4KSo4KSu4KS44KWN4KSk4KWH?= =?UTF-8?Q?_ji?='), 'नमस्ते ji');
    const raw = ['From: =?UTF-8?Q?R=C4=81hul?= <INFO@Vezras.in>', 'To: g@x.in', 'Subject: =?UTF-8?B?UmU6IHRlc3Q=?=', 'Message-ID: <A@B>', 'In-Reply-To: <Orig@X.IN>',
      'MIME-Version: 1.0', 'Content-Type: multipart/alternative; boundary=zz', '', '--zz', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '',
      '=E0=A4=B9=E0=A4=BE=E0=A4=81, call me.', '', 'On Fri, 20 Nov 2026 at 11:30, Gourav B <g@x.in> wrote:', '> Hello Vezras team,', '', '--zz',
      'Content-Type: text/html; charset=utf-8', '', '<p>ignored</p>', '--zz--', ''].join('\r\n');
    const m = parseMessage(raw);
    assert.deepEqual(m.from, { name: 'Rāhul', address: 'info@vezras.in' });
    assert.equal(m.subject, 'Re: test');
    assert.equal(m.inReplyTo, '<orig@x.in>', 'ids are compared in lower case');
    assert.equal(newText(m.text), 'हाँ, call me.', 'the quoted history is left out');
    assert.equal(newText('On Fri, 20 Nov 2026 at 11:30, Gourav B <g@x.in> wrote:\n> Hello Vezras team,\n\nPlease remove me from your list.\n'),
      'Please remove me from your list.', 'a reply written below the quote keeps its text');
    assert.equal(m.auto.yes, false);
    assert.equal(m.report, null);
    // a part with no headers of its own is plain text (RFC 2046), not empty
    const bare = parseMessage(['From: a@vezras.in', 'To: g@x.in', 'Subject: Re: x', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=yy', '',
      '--yy', '', 'Please call us on Monday.', '--yy--', ''].join('\r\n'));
    assert.equal(newText(bare.text), 'Please call us on Monday.');
  });

  test('a delivery report, an abuse report and an automatic reply are told apart', () => {
    const b = parseMessage(dsn({ original: '<abc@outreach.example.in>' }));
    assert.equal(b.report.kind, 'delivery');
    assert.deepEqual(b.report.recipients[0], { recipient: 'info@vezras.in', action: 'failed', status: '5.1.1', diagnostic: 'smtp; 550 5.1.1 User unknown' });
    assert.equal(b.report.originalMessageId, '<abc@outreach.example.in>');
    const plain = parseMessage(mail({ from: 'MAILER-DAEMON@gmail.com', subject: 'Delivery Status Notification (Failure)', body: "Your message wasn't delivered to info@vezras.in because the address couldn't be found. 550 5.1.1" }));
    assert.equal(plain.looksLikeBounce, true, 'a bounce without a report is recognised from its sender, subject and status');
    assert.equal(plain.report.recipients[0].status, '5.1.1');
    const arf = parseMessage(['From: fbl@isp.in', 'To: g@x.in', 'Subject: abuse', 'MIME-Version: 1.0', 'Content-Type: multipart/report; report-type=feedback-report; boundary=q', '',
      '--q', 'Content-Type: message/feedback-report', '', 'Feedback-Type: abuse', '', '--q--', ''].join('\r\n'));
    assert.equal(arf.report.kind, 'feedback');
    const redacted = parseMessage(['From: fbl@isp.in', 'To: g@x.in', 'Subject: abuse', 'MIME-Version: 1.0', 'Content-Type: multipart/report; report-type=feedback-report; boundary=q', '',
      '--q', 'Content-Type: message/feedback-report', '', 'Feedback-Type: abuse', 'Original-Rcpt-To: <Info@Vezras.in>', '', '--q', 'Content-Type: text/rfc822-headers', '',
      'From: g@x.in', 'To: info@vezras.in', 'Subject: x', '', '--q--', ''].join('\r\n'));
    assert.equal(redacted.report.recipients[0].recipient, 'info@vezras.in', 'a report without the Message-ID still names the recipient');
    const ooo = parseMessage(mail({ subject: 'Automatic reply: your next filing dates', headers: ['Auto-Submitted: auto-replied'], body: 'I am out of office until Monday.' }));
    assert.equal(ooo.auto.yes, true);
    assert.equal(parseMessage(Buffer.from('not an email at all')).subject, '', 'nonsense never throws');
  });

  test('the classifier: opt-outs first, the subject-only unsubscribe, and Hindi and Hinglish', () => {
    const c = (text, subject = 'Re: x') => classifyByRules({ subject, text });
    assert.equal(c('', 'unsubscribe').label, 'unsubscribe', 'what the List-Unsubscribe mailto sends');
    assert.equal(c('Not interested, please remove me').label, 'unsubscribe');
    assert.equal(c('Interested! What are your charges?').label, 'interested');
    assert.equal(c('Please don\'t stop, very useful. Can you also remind us about ADT-1?').label, 'interested', '"don\'t stop" is not an opt-out');
    assert.equal(c('मेरा नाम सूची से हटा दें').label, 'unsubscribe');
    assert.equal(c('Abhi nahi, baad mein').label, 'not_now');
    assert.equal(c('I am the CA who incorporated it for my client').label, 'wrong_person');
    assert.equal(c('Thanks').label, 'unclear');
    assert.equal(c('What are your charges? Please call me after 3 pm.').label, 'interested', 'a time of day is not a date to come back after');
    assert.equal(c('We would like to talk, but only after the 15th').label, 'not_now');
    assert.ok(c('Unsubscribe').confidence >= 0.8);
    assert.equal(c('Please don\u2019t email me again').label, 'unsubscribe', 'a typographic apostrophe, as phones and Outlook type it');
    assert.equal(c('I didn\u2019t sign up for this').label, 'unsubscribe');
    assert.equal(c('Please stop.').label, 'unsubscribe');
    assert.equal(c('mail mat karo').label, 'unsubscribe');
    assert.notEqual(c('Please stop by our office on Monday').label, 'unsubscribe', 'only a bare "please stop" is an opt-out');
  });

  test('the "yes" our emails ask for is read as interest, and as nothing more than that', () => {
    const c = (text) => classifyByRules({ subject: 'Re: Vezras Technologies: a UP startup grant worth checking', text });
    for (const yes of ['Yes', 'yes.', 'YES!', '"Yes"', 'Yes sir', 'Yes, both', 'Sure', 'Ok', 'Haan ji', 'ji haan', 'हाँ', 'जी हाँ', 'हां जी', 'हाँ, जाँच लीजिए', 'Yes\n\nRahul Verma\nDirector']) {
      assert.deepEqual([c(yes).label, c(yes).confidence >= 0.8], ['interested', true], yes);
    }
    // an opt-out stays one, at the confidence that acts by itself
    for (const no of ['ok stop now', 'Yes stop', 'Ok, please remove us', 'Yes, unsubscribe me', 'हाँ, बंद कर दीजिए']) {
      assert.deepEqual([c(no).label, c(no).confidence >= 0.8], ['unsubscribe', true], no);
    }
    assert.equal(c('Yes, I am the CA of this company').label, 'wrong_person');
    assert.equal(c('Yes, but we already have a CA').label, 'not_now');
    assert.equal(c('ok noted, thanks').label, 'unclear');
    for (const other of ['Yesterday we moved office', 'हाल ही में बंद हुआ', 'Hardware shop']) assert.notEqual(c(other).label, 'interested', other);
  });

  test('the reply test set: no wrong suppression, and the tuned rules still pass', async () => {
    const r = await evalReplies();
    assert.ok(r.summary.cases >= 161);
    assert.equal(r.summary.wrong_suppressions, 0, 'nobody who wanted to hear from us is silenced');
    assert.ok(r.summary.accuracy >= 0.97, JSON.stringify(r.mistakes));
  });

  test('the AI is asked only when the rules are unsure, and an opt-out wins a disagreement', async () => {
    const calls = [];
    const llm = { configured: true, chat: async (req) => { calls.push(req); return { content: JSON.stringify({ label: 'interested', confidence: 0.9, reason: 'asks' }), model: 'small-1' }; } };
    const sure = await classifyReply({ subject: 'Re: x', text: 'Unsubscribe me' }, { llm });
    assert.equal(sure.label, 'unsubscribe');
    assert.equal(calls.length, 0, 'the rules were sure');
    const unsure = await classifyReply({ subject: 'Re: x', text: 'Hmm. My number is 98765 43210, write to a@b.in' }, { llm });
    assert.equal(unsure.label, 'interested');
    assert.equal(unsure.by, 'ai');
    assert.doesNotMatch(calls[0].messages[1].content, /98765|a@b\.in/, 'numbers and addresses never reach the model');
    const disagree = await classifyReply({ subject: 'Re: x', text: 'Remove this address. How did you even get it?' }, { llm, aiBelow: 0.8 });
    assert.equal(disagree.label, 'unsubscribe', 'the safer label for the founder');
    assert.ok(disagree.confidence <= 0.7);
  });

  test("what reaches the model: no signature, however it is written, no number in any format, no name the engine knows", async () => {
    const calls = [];
    const llm = { configured: true, chat: async (req) => { calls.push(req); return { content: JSON.stringify({ label: 'question', confidence: 0.8, reason: 'asks' }), model: 'small-1' }; } };
    const reply = 'Hmm, Rahul here. Landline 0522 4012345 or Ph: 401 2345, mobile +91 9876 543 210.\n\nRegards,\nRahul Verma\nDirector, Vezras\n98765-43210';
    await classifyReply({ subject: 'Re: Rahul Verma, your dates', text: reply }, { llm, names: ['Rahul Verma', 'Asha Gupta'] });
    const sent = calls[0].messages[1].content;
    for (const leak of ['Rahul', 'Verma', '0522', '4012345', '401 2345', '9876', '543 210', 'Director']) assert.ok(!sent.includes(leak), `${leak} in ${sent}`);
    assert.match(sent, /\[name\] here\. Landline \[phone\] or Ph: \[phone\], mobile \[phone\]\./);
    const { scrub, withoutSignOff } = await import('../src/inbound/classify.js');
    assert.equal(scrub('Due by 15/12/2026, fee Rs 2,000, INC-20A'), 'Due by 15/12/2026, fee Rs 2,000, INC-20A', 'dates, amounts and form names stay');
    assert.equal(withoutSignOff('Thanks'), 'Thanks', 'a reply that is only a thank-you is kept');
    assert.equal(withoutSignOff('Not now.\nThanks,\nAsha'), 'Not now.');
    const long = `Thanks,\n${'We would like to know more about the annual filing and your charges for it. '.repeat(3)}`;
    assert.equal(withoutSignOff(`Hello.\n${long}`), `Hello.\n${long}`, 'a "Thanks," that starts a long paragraph is not a sign-off');
    // numbers in Devanagari digits, a short number after "number", a PAN
    assert.equal(scrub('मेरा नंबर ९८७६५४३२१० है'), 'मेरा नंबर [phone] है');
    assert.equal(scrub('my number 401-2345'), 'my number [phone]');
    assert.equal(scrub('our PAN is ABCDE1234F'), 'our PAN is [id]');
    // a "Thanks" right after the greeting opens the reply; the sign-off is the later one
    assert.equal(withoutSignOff('Hi,\nThanks\nWe want help with the annual filing.\nRegards,\nAsha\n98765 43210'), 'Hi,\nThanks\nWe want help with the annual filing.');
  });

  test('the quality-check test set: every fault caught, no clean draft refused', () => {
    const r = evalQc(setup().cfg, { companies: 10 });
    assert.equal(r.summary.false_positives, 0, JSON.stringify(r.summary.false_positive_checks));
    assert.equal(r.summary.missed, 0, JSON.stringify(r.misses.slice(0, 3)));
    assert.ok(r.summary.fault_types >= 40, String(r.summary.fault_types));
    assert.deepEqual(r.summary.checks_without_a_fault, [], 'every check is shown to catch something');
  });
});

describe('the IMAP client', () => {
  test('reads new messages read-only, by UID, literals and Hindi intact', async () => {
    const hindi = mail({ body: 'धन्यवाद, अभी नहीं।' });
    const { srv, port, commands } = await fakeImap([{ uid: 10, raw: mail() }, { uid: 11, raw: hindi }]);
    try {
      const opts = { host: '127.0.0.1', port, user: 'g@x.in', pass: 'p"q\\r', insecurePlain: true, timeoutMs: 3000 };
      const first = await readNew(opts, { since: new Date('2026-11-18T00:00:00Z') });
      assert.equal(first.uidvalidity, 7);
      assert.deepEqual(first.messages.map((m) => m.uid), [10, 11]);
      assert.match(parseMessage(first.messages[1].raw).text, /धन्यवाद/);
      assert.equal(first.messages[0].internalDate.toISOString(), '2026-11-20T06:30:00.000Z');
      const again = await readNew(opts, { uidvalidity: 7, afterUid: 11 });
      assert.deepEqual(again.messages, [], '"12:*" returns the newest message, which is filtered out');
      assert.ok(commands.some((c) => c === 'LOGIN "g@x.in" "p\\"q\\\\r"'), 'quotes and backslashes are escaped');
      assert.ok(commands.every((c) => !/^(SELECT|STORE|EXPUNGE|COPY|MOVE)\b/.test(c)), 'never a command that changes the mailbox');
      assert.ok(commands.filter((c) => c.startsWith('UID FETCH')).every((c) => c.includes('BODY.PEEK[]')), 'the \\Seen flag is never set');
      await assert.rejects(readNew({ ...opts, pass: 'wrong' }, {}), /Invalid credentials/);
    } finally {
      srv.close();
    }
    assert.equal(parseInternalDate('02-Nov-2026 10:15:00 +0530').toISOString(), '2026-11-02T04:45:00.000Z');
    await assert.rejects(new ImapClient({ host: '' }).connect(), /no IMAP host/);
  });

  test('finds the Spam folder by its mark, whatever its name, and by the usual names on a server without marks', async () => {
    const cases = [
      ['Gmail', ['* LIST (\\HasChildren \\Noselect) "/" "[Gmail]"', '* LIST (\\HasNoChildren \\Junk) "/" "[Gmail]/Spam"'], '[Gmail]/Spam'],
      ['Gmail in Hindi', ['* LIST (\\HasNoChildren \\Junk) "/" "[Gmail]/&CTgJTQkqCUgJLg-"'], '[Gmail]/&CTgJTQkqCUgJLg-'],
      ['the mark wins over a name', ['* LIST () "/" Spam', '* LIST (\\Junk) "/" "Held back"'], 'Held back'],
      ['no marks, folders under INBOX', ['* LIST () "." INBOX.Drafts', '* LIST () "." INBOX.Junk'], 'INBOX.Junk'],
      ['no marks, no hierarchy', ['* LIST () NIL "Junk E-mail"'], 'Junk E-mail'],
      ['a name sent as a literal', ['* LIST () "/" {4}\r\nSpam'], 'Spam'],
      ['quotes and backslashes in a name', ['* LIST (\\Junk) "\\\\" "Mail\\\\my \\"junk\\""'], 'Mail\\my "junk"'],
      ['a mark on a folder that cannot be opened', ['* LIST (\\Junk \\NonExistent) "/" "Old"', '* LIST () "/" "Spam reports"'], null],
    ];
    for (const [name, list, want] of cases) {
      const { srv, port } = await fakeImap([], { list: ['* LIST (\\HasNoChildren) "/" "INBOX"', ...list] });
      const c = new ImapClient({ host: '127.0.0.1', port, user: 'u', pass: 'p', insecurePlain: true, timeoutMs: 3000 });
      try {
        await c.connect();
        assert.equal(await c.findSpam(), want, name);
        await c.logout();
      } finally {
        srv.close();
      }
    }
  });
});

describe('what the engine does with each email', () => {
  const read = (o, raw, uid) => processInbound(o, { mailbox: 'mailbox-1', uid, uidvalidity: 7, internalDate: clock(), raw });

  test('a reply ends cold outreach, waits for a person, and is recorded once', async () => {
    const { o } = setup();
    const sent = await sendFirst(o);
    at('2026-11-23T06:00:00Z');
    const r = await read(o, mail({ inReplyTo: sent.send.message_id, body: 'Yes we are interested, please call me tomorrow.\r\n\r\nOn Fri, Gourav B wrote:\r\n> Hello' }), 21);
    assert.deepEqual([r.status, r.kind, r.label], ['needs_person', 'reply', 'interested']);
    const doc = await db.collection('inbound').findOne({ uid: 21 });
    assert.equal(doc.matched.how, 'in_reply_to');
    assert.equal(doc.text, 'Yes we are interested, please call me tomorrow.', 'only the new part is kept');
    assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'engaged');
    assert.equal(await db.collection('activities').countDocuments({ type: 'replied', company_id: CID }), 1);
    at('2026-11-30T06:00:00Z');
    const follow = await o.budget.check({ lead: await db.collection('leads').findOne({ company_id: CID }), kind: 'follow_up', mailbox: sent.mailbox });
    assert.equal(follow.code, 'replied', 'the follow-up never goes');
    const again = await read(o, mail({ inReplyTo: sent.send.message_id }), 21);
    assert.equal(again.duplicate, true);
    assert.equal(await db.collection('activities').countDocuments({ type: 'replied' }), 1);
  });

  test('the founders a portal lists are known names: the AI never sees them and no email prints them', async () => {
    await db.collection('companies').updateOne({ _id: CID }, { $set: { 'ids.uplc': ['UPLC_00000009'], 'ids.uplc_former': ['UPLC_00000003'] } });
    await db.collection('people').insertOne({ _id: 'din:01234567', name: 'MEERA JOSHI', din: '01234567', company_ids: [CID], contacts: [], created_at: clock(), updated_at: clock() });
    const rec = (key, team, hash) => ({ source: 'startinup', natural_key: key, content_hash: hash.repeat(64), payload: { team }, legal_basis: 'published_by_company',
      fetched_at: clock(), run_id: 'r', schema_version: 1, personal_fields: ['team'] });
    await db.collection('source_records').insertMany([
      rec('UPLC_00000009', [{ name: 'Asha Verma', role: 'Founder' }, { name: 'Meera Joshi', role: 'Director' }], 'a'),
      rec('UPLC_00000003', [{ name: 'Ravi Gupta', role: 'Co-founder' }], 'b'),     // an entry the portal no longer lists
      rec('UPLC_00000777', [{ name: 'Not Theirs', role: 'Founder' }], 'c'),
    ]);
    const names = await knownNames(db, CID, 'A. Verma');
    assert.deepEqual(names.sort(), ['A. Verma', 'Asha Verma', 'MEERA JOSHI', 'Meera Joshi', 'Ravi Gupta']);
    assert.deepEqual(await knownNames(db, null, 'Someone'), ['Someone']);
  });

  test('a hard bounce suppresses the address and marks the message; a soft one only counts', async () => {
    const { o } = setup();
    const sent = await sendFirst(o);
    const r = await read(o, dsn({ original: sent.send.message_id }), 30);
    assert.deepEqual([r.status, r.kind], ['done', 'bounce']);
    assert.equal((await db.collection('messages').findOne({ _id: sent._id })).status, 'bounced');
    assert.equal((await o.suppression.check({ email: 'info@vezras.in' }))[0].reason, 'hard_bounce');
    const act = await db.collection('activities').findOne({ type: 'bounced' });
    assert.deepEqual([act.data.bounce, act.data.mailbox, act.data.status], ['hard', sent.mailbox, '5.1.1']);
    assert.equal((await o.budget.mailboxHealth(sent.mailbox, clock())).bounced, 1, 'it counts against the mailbox at once');
    await read(o, dsn({ original: sent.send.message_id, status: '4.2.2', action: 'delayed' }), 31);
    assert.equal(await db.collection('activities').countDocuments({ type: 'bounced', 'data.bounce': 'soft' }), 1);
    // a notice that it was relayed or delivered is not a failure of any kind
    const relayed = await read(o, dsn({ original: sent.send.message_id, status: '2.0.0', action: 'relayed' }), 32);
    assert.match(relayed.actions[0], /delivery notice \(relayed\): nothing failed/);
    assert.equal(await db.collection('activities').countDocuments({ type: 'bounced' }), 2);
  });

  test("a bounce matched to the email suppresses the address it was sent to, not one guessed from the report", async () => {
    const { o } = setup();
    const sent = await sendFirst(o);
    await read(o, dsn({ original: sent.send.message_id, recipient: 'forwarded.to@elsewhere.in' }), 33);
    assert.equal((await o.suppression.check({ email: 'info@vezras.in' }))[0]?.reason, 'hard_bounce');
    assert.equal((await o.suppression.check({ email: 'forwarded.to@elsewhere.in' })).length, 0);
  });

  test('a clear opt-out suppresses at once; mail the engine did not send is ignored and not kept', async () => {
    const { o } = setup();
    const sent = await sendFirst(o);
    const r = await read(o, mail({ inReplyTo: sent.send.message_id, body: 'Please remove me from your list. Not interested.' }), 40);
    assert.deepEqual([r.status, r.label], ['done', 'unsubscribe']);
    assert.ok((await o.suppression.check({ email: 'info@vezras.in' })).some((h) => h.reason === 'unsubscribe'));
    assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'closed');
    const warm = await read(o, mail({ from: 'warmup@mailwarm.example', subject: 'Quick hello', body: 'Lorem ipsum', id: '<w@m>' }), 41);
    assert.deepEqual([warm.status, warm.kind], ['ignored', 'other']);
    assert.equal((await db.collection('inbound').findOne({ uid: 41 })).text, null, 'nothing about our outreach: its text is not kept');
    // the List-Unsubscribe mailto, sent from a forwarding inbox: the token in its subject names the email
    const eml = readdirSync(outbox).find((f) => f.endsWith('.eml'));
    const ref = /subject=unsubscribe%20([A-Za-z0-9_-]{22})>/.exec(readFileSync(path.join(outbox, eml), 'utf8'))[1];
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { stage: 'contacted' } });
    const fwd = await read(o, mail({ from: 'rahul.v@gmail.example', subject: `unsubscribe ${ref}`, body: '', id: '<fwd@gmail.example>' }), 43);
    assert.deepEqual([fwd.kind, fwd.label, fwd.status], ['reply', 'unsubscribe', 'done']);
    assert.equal((await db.collection('inbound').findOne({ uid: 43 })).matched.how, 'unsubscribe_ref');
    assert.equal(await o.suppression.isSuppressed({ email: 'rahul.v@gmail.example' }), true);
    // one the engine cannot tie to an email: the sender is suppressed, and a person checks
    const lost = await read(o, mail({ from: 'someone@icloud.example', subject: 'unsubscribe', body: '', id: '<u@icloud.example>' }), 44);
    assert.deepEqual([lost.kind, lost.status], ['other', 'needs_person']);
    assert.equal(await o.suppression.isSuppressed({ email: 'someone@icloud.example' }), true);
    const strayBounce = await read(o, dsn({ recipient: 'someone@else.in', original: '<warmup@x>' }), 42);
    assert.equal(strayBounce.status, 'done');
    assert.equal(await db.collection('activities').countDocuments({ type: 'bounced' }), 0, 'a bounce for warm-up mail never counts against the mailbox');
  });

  test('an out-of-office does not stop the follow-up', async () => {
    const { o } = setup();
    const sent = await sendFirst(o);
    const r = await read(o, mail({ inReplyTo: sent.send.message_id, subject: 'Out of Office: your next filing dates', headers: ['Auto-Submitted: auto-replied'], body: 'Away till Monday.' }), 50);
    assert.deepEqual([r.kind, r.status], ['auto_reply', 'done']);
    assert.equal(await db.collection('activities').countDocuments({ type: 'replied' }), 0);
  });

  test('a person relabels and deals with a reply; the decision is audited', async () => {
    const { o } = setup();
    const sent = await sendFirst(o);
    await read(o, mail({ inReplyTo: sent.send.message_id, body: 'Hmm' }), 60);
    const doc = await db.collection('inbound').findOne({ uid: 60 });
    assert.equal(doc.label, 'unclear');
    await decideInbound(db, { id: doc._id, label: 'wrong_person', handled: true, note: 'their CA', user: REVIEWER, suppression: o.suppression, queue: o.queue, clock });
    const after1 = await db.collection('inbound').findOne({ _id: doc._id });
    assert.deepEqual([after1.status, after1.label, after1.classification.by, after1.classification.previous.label], ['handled', 'wrong_person', 'person', 'unclear']);
    assert.ok((await o.suppression.check({ email: 'info@vezras.in' })).some((h) => h.reason === 'wrong_contact'));
    assert.equal(await db.collection('activities').countDocuments({ type: 'handed_over' }), 1);
    assert.equal(await db.collection('audit_log').countDocuments({ action: 'inbound_decision' }), 1);
    await assert.rejects(decideInbound(db, { id: doc._id, label: 'spam', user: REVIEWER, suppression: o.suppression, queue: o.queue, clock }), /label must be/);
    // the real-reply test set holds what people relabelled and what they confirmed, not only the engine's mistakes
    await read(o, mail({ inReplyTo: sent.send.message_id, body: 'What are your fees for the annual filings?', id: '<fees@vezras.in>' }), 61);
    const fees = await db.collection('inbound').findOne({ uid: 61 });
    await decideInbound(db, { id: fees._id, label: fees.label, user: REVIEWER, suppression: o.suppression, queue: o.queue, clock });
    const { exportLabelledReplies } = await import('../src/eval/replies.js');
    const file = path.join(outbox, 'replies_real.jsonl');
    assert.equal((await exportLabelledReplies(db, { file })).written, 2);
    const rows = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(rows.map((r) => [r.label, r.engine_said]), [['wrong_person', 'unclear'], [fees.label, fees.label]]);
  });

  test('a person confirming an unsure opt-out suppresses the sender and the address we wrote to', async () => {
    const { o } = setup();
    const sent = await sendFirst(o);
    await read(o, mail({ from: 'founder@gmail.example', inReplyTo: sent.send.message_id, body: 'Hmm' }), 61);
    const doc = await db.collection('inbound').findOne({ uid: 61 });
    // the classifier proposed an opt-out below the auto-act threshold: nothing was suppressed yet
    await db.collection('inbound').updateOne({ _id: doc._id }, { $set: { label: 'unsubscribe', 'classification.label': 'unsubscribe', 'classification.confidence': 0.7 } });
    assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), false);
    const r = await decideInbound(db, { id: doc._id, label: 'unsubscribe', handled: true, user: REVIEWER, suppression: o.suppression, queue: o.queue, clock });
    assert.match(r.actions.join(' '), /suppressed 2 addresses/);
    for (const email of ['founder@gmail.example', 'info@vezras.in']) assert.equal(await o.suppression.isSuppressed({ email }), true, email);
    assert.equal((await db.collection('inbound').findOne({ _id: doc._id })).classification.confirmed_by, REVIEWER.email);
    assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'closed');
  });

  test('readMailboxes reads each configured mailbox from where it stopped', async () => {
    const { o } = setup({ MAILBOX_1_IMAP_PASSWORD: 'imap-1' });
    const sent = await sendFirst(o);
    const seen = [];
    const fake = async (box, args) => {
      if (args.folder === SPAM) return { missing: true };
      seen.push({ id: box.id, ...args });
      return { uidvalidity: 7, messages: args.afterUid ? [] : [{ uid: 5, internalDate: clock(), raw: Buffer.from(mail({ inReplyTo: sent.send.message_id, body: 'What are your fees?' })) }] };
    };
    const r1 = await readMailboxes(o, { readNewFn: fake, log: quiet });
    assert.equal(r1['mailbox-1'].reply, 1);
    assert.equal(r1['mailbox-1'].needs_person, 1);
    assert.match(r1['mailbox-2'].skipped, /no address or IMAP password/, 'a mailbox without a password is skipped, not guessed');
    assert.equal(seen[0].afterUid, null);
    assert.ok(seen[0].since >= new Date('2026-11-17T18:30:00Z'), 'the first read starts at inbound.start_date');
    const r2 = await readMailboxes(o, { readNewFn: fake, log: quiet });
    assert.deepEqual([seen[1].uidvalidity, seen[1].afterUid, r2['mailbox-1'].read], [7, 5, 0], 'the second read starts after the last UID');
    const broken = await readMailboxes(o, { readNewFn: async () => { throw new Error('connection refused'); }, log: quiet });
    assert.equal(broken['mailbox-1'].error, 'connection refused', 'one mailbox failing never stops the others');
    const runs = await db.collection('ingest_runs').find({ source: 'inbox' }).toArray();
    assert.deepEqual([runs.length, runs[0].status, runs[0].params.reads], [1, 'failed', 3], 'each read is recorded for the monitor; the hour\'s last one wins');
  });

  test('an email that fails half-way is fetched again and finished; a bad one never holds up the rest; a new UIDVALIDITY is followed', async () => {
    const { o } = setup({ MAILBOX_1_IMAP_PASSWORD: 'imap-1' });
    const sent = await sendFirst(o);
    let blips = 1;                                     // the suppression write fails once (a database blip)
    const suppression = { add: async (...a) => { if (blips > 0) { blips -= 1; throw new Error('db blip'); } return o.suppression.add(...a); } };
    const deps = { ...o, suppression };
    const box = { validity: 7, messages: [] };
    const put = (uid, raw) => box.messages.push({ uid, internalDate: clock(), raw: Buffer.from(raw) });
    const seen = [];
    const fake = async (_b, args) => {
      if (args.folder === SPAM) return { missing: true };
      seen.push(args);
      const same = args.uidvalidity === box.validity;
      const fresh = box.messages.filter((m) => (same && args.afterUid ? m.uid > args.afterUid : true));
      const again = same ? box.messages.filter((m) => args.retryUids.includes(m.uid) && !fresh.includes(m)) : [];
      return { uidvalidity: box.validity, messages: [...again, ...fresh] };
    };
    put(11, mail({ inReplyTo: sent.send.message_id, id: '<u11@vezras.in>', body: 'Please unsubscribe me.' }));
    put(12, mail({ inReplyTo: sent.send.message_id, id: '<u12@vezras.in>', body: 'What are your fees?' }));
    const r1 = await readMailboxes(deps, { readNewFn: fake, log: quiet });
    assert.deepEqual([r1['mailbox-1'].failed, r1['mailbox-1'].read], [1, 1], 'the failure did not stop the next email');
    const half = await db.collection('inbound').findOne({ uid: 11 });
    assert.deepEqual([half.status, half.tries, half.last_error], ['new', 1, 'db blip']);
    assert.equal((await db.collection('ingest_runs').findOne({ source: 'inbox' })).status, 'partial');

    const r2 = await readMailboxes(deps, { readNewFn: fake, log: quiet });
    assert.deepEqual(seen[1].retryUids, [11], 'the unfinished email is asked for again');
    assert.equal(seen[1].afterUid, 12);
    assert.equal(r2['mailbox-1'].retried, 1);
    assert.equal((await db.collection('inbound').findOne({ uid: 11 })).status, 'done');
    assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), true, 'the opt-out is applied after all');

    // one that fails every time goes to a person after MAX_TRIES, and stops being retried
    blips = 100;
    put(13, mail({ inReplyTo: sent.send.message_id, id: '<u13@vezras.in>', body: 'Remove me from your list.' }));
    for (let i = 0; i < 5; i += 1) await readMailboxes(deps, { readNewFn: fake, log: quiet });
    const stuck = await db.collection('inbound').findOne({ uid: 13 });
    assert.deepEqual([stuck.status, stuck.tries], ['needs_person', 5]);
    assert.match(stuck.actions[0], /could not be processed after 5 tries/);

    // the server changes UIDVALIDITY: the folder is read again under the new one, and the reader carries on from there
    blips = 0;
    box.validity = 8;
    box.messages = box.messages.map((m) => ({ ...m, uid: m.uid + 100 }));
    await readMailboxes(deps, { readNewFn: fake, log: quiet });
    put(120, mail({ inReplyTo: sent.send.message_id, id: '<u120@vezras.in>', body: 'Call me tomorrow.' }));
    await readMailboxes(deps, { readNewFn: fake, log: quiet });
    assert.deepEqual([seen.at(-1).uidvalidity, seen.at(-1).afterUid], [8, 113]);
    assert.ok(await db.collection('inbound').findOne({ uid: 120, uidvalidity: 8, kind: 'reply' }), 'the new email is read');
  });
});

describe('replies in the Spam folder', () => {
  const setImap = (o, port) => { o.imap = { 'mailbox-1': { id: 'mailbox-1', host: '127.0.0.1', port, user: 'u', pass: 'p', configured: true, insecurePlain: true, timeoutMs: 3000 } }; };
  const inSpam = (o, raw, uid) => processInbound(o, { mailbox: 'mailbox-1', folder: 'spam', uid, uidvalidity: 3, internalDate: clock(), raw });
  const inInbox = (o, raw, uid) => processInbound(o, { mailbox: 'mailbox-1', uid, uidvalidity: 7, internalDate: clock(), raw });

  test('a founder\'s reply there is read and waits for a person; other spam leaves nothing behind; each folder keeps its own place', async () => {
    const { o } = setup();
    const sent = await sendFirst(o);
    const inbox = [{ uid: 5, raw: mail({ from: 'News <a@news.in>', subject: 'Weekly news', id: '<n1@news.in>' }) }];
    const spam = { name: '[Gmail]/Spam', uidvalidity: 3, messages: [
      { uid: 901, raw: mail({ from: 'Prize <win@lottery.example>', subject: 'You won a lottery', id: '<l1@lottery.example>', body: 'Send your bank details' }) },
      { uid: 902, raw: mail({ inReplyTo: sent.send.message_id, body: 'Yes we are interested, please call me tomorrow.' }) },
      { uid: 903, raw: dsn({ recipient: 'info@vezras.in', original: '<not-ours@evil.example>' }) },
    ] };
    const { srv, port, commands } = await fakeImap(inbox, { spam });
    setImap(o, port);
    try {
      const r = (await readMailboxes(o, { log: quiet }))['mailbox-1'];
      assert.deepEqual([r.read, r.other, r.reply], [1, 1, 0]);
      assert.deepEqual([r.spam.read, r.spam.reply, r.spam.needs_person, r.spam.other, r.spam.bounce], [3, 1, 1, 2, 0]);
      const doc = await db.collection('inbound').findOne({ uid: 902 });
      assert.deepEqual([doc.idem_key, doc.folder, doc.label, doc.status, doc.matched.how], ['in:mailbox-1/spam:3:902', 'spam', 'interested', 'needs_person', 'in_reply_to']);
      assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'engaged');
      assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), false, 'a forged delivery report suppresses nobody');
      const seen = await db.collection('inbound').findOne({ uid: 901 });
      assert.doesNotMatch(JSON.stringify(seen), /lottery|bank/, 'nothing of an unrelated email is kept');
      assert.ok(seen.expires_at < new Date(clock().getTime() + 61 * 86_400_000));

      // the inbox's next email has a lower UID than those in Spam: it is still read, and nothing is read twice
      inbox.push({ uid: 6, raw: mail({ from: 'News <a@news.in>', subject: 'More news', id: '<n2@news.in>' }) });
      const r2 = (await readMailboxes(o, { log: quiet }))['mailbox-1'];
      assert.deepEqual([r2.read, r2.spam.read], [1, 0]);
      assert.ok(commands.includes('UID SEARCH UID 6:*') && commands.includes('UID SEARCH UID 904:*'));
      assert.equal(commands.filter((c) => c.startsWith('UID FETCH')).length, 5);
      assert.ok(commands.every((c) => /^(LOGIN|LIST|EXAMINE|UID SEARCH|UID FETCH|LOGOUT)\b/.test(c)), 'read-only in both folders');
    } finally {
      srv.close();
    }
    const q = await inboxQueue(db);
    assert.deepEqual([q.waiting.length, q.waiting[0].in_spam, q.other.map((m) => m.subject).sort(), q.counts.ignored], [1, true, ['More news', 'Weekly news'], 2], 'unrelated spam is not listed or counted');
    assert.match(String(inboxPage(q, { user: REVIEWER })), /Found in the Spam folder\./);
    assert.match(String(inboxItemPage(await inboxDetail(db, q.waiting[0].id, { user: REVIEWER, clock }), { user: REVIEWER })), /had put this in the Spam folder of mailbox-1/);
  });

  test('an opt-out there is honoured, and an email moved between the folders is acted on once, whichever was read first', async () => {
    const { o } = setup();
    const sent = await sendFirst(o);
    const stop = mail({ inReplyTo: sent.send.message_id, id: '<stop@vezras.in>', body: 'Please unsubscribe me.' });
    assert.deepEqual([(await inSpam(o, stop, 11)).label, await o.suppression.isSuppressed({ email: 'info@vezras.in' })], ['unsubscribe', true]);
    assert.deepEqual((await inInbox(o, stop, 61)).actions, ['same email as in:mailbox-1/spam:3:11'], 'a person pressed "Not spam"');
    const ask = mail({ inReplyTo: sent.send.message_id, id: '<ask@vezras.in>', body: 'What are your fees?' });
    assert.equal((await inInbox(o, ask, 62)).status, 'needs_person');
    assert.deepEqual((await inSpam(o, ask, 12)).actions, ['same email as in:mailbox-1:7:62']);
    assert.equal(await db.collection('activities').countDocuments({ type: 'replied' }), 1);
    // answers that do not name our email: from the address we wrote to, or a bare opt-out from another
    assert.deepEqual([(await inSpam(o, mail({ id: '<new@vezras.in>', subject: 'GST', body: 'Can you help with GST?' }), 13)).kind], ['reply']);
    assert.equal((await inSpam(o, mail({ from: 'x@other.example', id: '<u@other.example>', subject: 'unsubscribe', body: '' }), 14)).status, 'needs_person');
    assert.equal(await o.suppression.isSuppressed({ email: 'x@other.example' }), true);
  });

  test('one left half-way in Spam and then moved by a person is finished from the inbox, with nothing left to check', async () => {
    const { o } = setup({ MAILBOX_1_IMAP_PASSWORD: 'imap-1' });
    const sent = await sendFirst(o);
    let blips = 1;
    const deps = { ...o, suppression: { add: async (...a) => { if (blips > 0) { blips -= 1; throw new Error('db blip'); } return o.suppression.add(...a); } } };
    const raw = Buffer.from(mail({ inReplyTo: sent.send.message_id, id: '<half@vezras.in>', body: 'Please unsubscribe me.' }));
    let moved = false;
    const fake = async (_b, args) => {
      const spam = args.folder === SPAM;
      const here = spam !== moved && !args.afterUid ? [{ uid: spam ? 9 : 70, internalDate: clock(), raw }] : [];
      return { uidvalidity: spam ? 3 : 7, messages: here, gone: spam && moved ? args.retryUids : [] };
    };
    assert.equal((await readMailboxes(deps, { readNewFn: fake, log: quiet }))['mailbox-1'].spam.failed, 1);
    moved = true;
    await readMailboxes(deps, { readNewFn: fake, log: quiet });
    assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), true);
    const [first, second] = await db.collection('inbound').find({ header_message_id: '<half@vezras.in>' }).sort({ uid: 1 }).toArray();
    assert.deepEqual([first.status, first.actions, second.status], ['ignored', ['same email as in:mailbox-1:7:70'], 'done']);
  });

  test('trouble with the Spam folder never holds up the inbox, and is reported; the setting names or skips it', async () => {
    const { cfg, o } = setup({ MAILBOX_1_IMAP_PASSWORD: 'imap-1' });
    const sent = await sendFirst(o);
    const asked = [];
    let spam = async () => { throw new Error('the server is busy'); };
    const fake = async (_b, args) => {
      asked.push(args.folder);
      if (args.folder !== 'INBOX') return spam();
      return { uidvalidity: 7, messages: args.afterUid ? [] : [{ uid: 5, internalDate: clock(), raw: Buffer.from(mail({ inReplyTo: sent.send.message_id, body: 'What are your fees?' })) }] };
    };
    const read = async (inbound = {}) => (await readMailboxes({ ...o, cfg: { ...o.cfg, inbound: { ...o.cfg.inbound, ...inbound } } }, { readNewFn: fake, log: quiet }))['mailbox-1'];
    const alerts = async () => (await runMonitor(db, { caps: cfg.caps, cfg: cfg.monitor, secret: TEST_SECRET, clock })).open.map((a) => a._id).filter((id) => /inbox/.test(id)).sort();
    const r = await read();
    assert.deepEqual([r.reply, r.error, r.spam.error], [1, undefined, 'the server is busy']);
    const run = await db.collection('ingest_runs').findOne({ source: 'inbox' });
    assert.deepEqual([run.status, run.notes], ['partial', ['mailbox-1, Spam folder: the server is busy']]);
    assert.deepEqual(await alerts(), ['runs.partial.inbox']);

    spam = async () => ({ missing: true });
    assert.deepEqual((await read()).spam, { missing: true });
    assert.deepEqual(await alerts(), ['inbox.no_spam_folder.mailbox-1'], 'a mailbox that hides its Spam folder is said, not passed over');

    spam = async () => ({ uidvalidity: 3, messages: [] });
    await read({ spam_folder: 'Quarantine' });
    assert.deepEqual([asked.at(-1), await alerts()], ['Quarantine', []]);
    asked.length = 0;
    assert.equal((await read({ spam_folder: 'off' })).spam, undefined);
    assert.deepEqual(asked, ['INBOX']);
  });
});

describe('new-need messages', () => {
  test('a scheme no message mentioned opens to the company: one message about it, once, 30 days after the last', async () => {
    const { o } = setup();
    const only = (...ids) => sampleSchemes('62099').filter((s) => ids.includes(s.scheme_id));
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'score.theme': { innovation: 60, evidence: [] }, 'needs.schemes': only('pm_vbry_employer', 'trademark_concession', 'udyam_registration') } });
    const sent = await sendFirst(o);
    assert.deepEqual(sent.evidence.pack.schemes.map((s) => s.id), ['pm_vbry_employer', 'trademark_concession']);
    // easier government tenders open to it after the first email (say it was recognised as a startup); Udyam, already open, ranks behind it
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { stage: 'contacted',
      'needs.schemes': only('pm_vbry_employer', 'trademark_concession', 'udyam_registration', 'gem_startup_relaxations') } });
    at('2026-12-02T06:00:00Z');
    let plan = await planOutreach(o, { month: '2026-11' });
    assert.equal(plan.new_need_queued, 0, 'not within 30 days of the last message');
    assert.equal(plan.new_need_not_allowed, 1);
    assert.equal(plan.follow_up_queued, 1);
    await o.queue.cancel(`draft:${CID}:follow_up`, 'this test is about the new need');
    at('2026-12-21T06:00:00Z');                           // Monday, 31 days after the first email
    plan = await planOutreach(o, { month: '2026-11' });
    assert.equal(plan.new_need_queued, 1);
    const job = await o.queue.claim('t', { types: [JOB_DRAFT] });
    assert.equal(job.payload.need_id, 's:gem_startup_relaxations');
    await o.handlers[JOB_DRAFT](job);
    await o.queue.complete(job, null);
    const msg = await db.collection('messages').findOne({ kind: 'new_need' });
    assert.equal(msg.status, 'awaiting_approval', JSON.stringify(msg.qc.checks.filter((c) => !c.ok)));
    assert.deepEqual(msg.evidence.pack.schemes.map((s) => s.id), ['gem_startup_relaxations'], 'the message is about the one new scheme');
    assert.equal(msg.need_id, 's:gem_startup_relaxations');
    assert.equal(msg.mailbox, sent.mailbox);
    assert.doesNotMatch(msg.draft.subject, /^Re:/);
    assert.match(msg.draft.body, /I wrote to you on 20 November 2026 about government schemes for Vezras Technologies\. One more may fit:\n- Easier government tenders/);
    await decideApproval(db, { id: String(msg._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue, clock });
    const send = await o.queue.claim('t', { types: [JOB_SEND] });
    const r = await o.handlers[JOB_SEND](send);
    assert.equal(r.status, 'sent', JSON.stringify(r));
    await o.queue.complete(send, r);
    assert.equal((await db.collection('activities').findOne({ type: 'sent', 'data.kind': 'new_need' })).data.need_id, 's:gem_startup_relaxations');
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'needs.schemes': only('pm_vbry_employer', 'trademark_concession', 'gem_startup_relaxations') } });
    at('2027-01-25T06:00:00Z');
    plan = await planOutreach(o, { month: '2026-11' });
    assert.equal(plan.new_need_queued, 0, 'a scheme is mentioned once');
  });

  test('a new-need email a reviewer rejected is not drafted again, and the need behind it still gets its turn', async () => {
    const { o } = setup();
    await sendFirst(o);
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { stage: 'contacted' } });
    at('2026-12-21T06:00:00Z');
    await o.queue.cancel(`draft:${CID}:follow_up`, 'this test is about new needs');
    assert.equal((await planOutreach(o, { month: '2026-11' })).new_need_queued, 1);
    let job = await o.queue.claim('t', { types: [JOB_DRAFT] });
    if (job.payload.kind === 'follow_up') job = await o.queue.claim('t', { types: [JOB_DRAFT] });
    const [rejected, behind] = matchOffers(businessProfile(company(), leadDoc(), o.cfg), leadDoc(), o.cfg, { asOf: '2026-12-21' }).slice(2, 4).map((m) => `s:${m.offer.scheme_id}`);
    assert.equal(job.payload.need_id, rejected);
    await o.handlers[JOB_DRAFT](job);
    await o.queue.complete(job, null);
    const first = await db.collection('messages').findOne({ kind: 'new_need' });
    assert.equal((await decideApproval(db, { id: String(first._id), decision: 'reject', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue, clock })).ok, true);
    // the next day: the rejected need is settled, and the one behind it is planned
    at('2026-12-22T06:00:00Z');
    assert.equal((await planOutreach(o, { month: '2026-11' })).new_need_queued, 1);
    job = await o.queue.claim('t', { types: [JOB_DRAFT] });
    assert.equal(job.payload.need_id, behind);
    await o.handlers[JOB_DRAFT](job);
    const second = await db.collection('messages').findOne({ kind: 'new_need', need_id: behind });
    assert.ok(second, 'a second need gets its own message');
    assert.deepEqual(second.evidence.pack.schemes.map((s) => `s:${s.id}`), [behind]);
  });
});
