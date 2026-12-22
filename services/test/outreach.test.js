import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { TEST_SECRET, freshDb, startMongo } from './helpers/mongod.js';
import { loadConfig } from '../src/config.js';
import { sampleSchemes } from '../src/util/sample_schemes.js';
import { buildOutreach, sendingProblems } from '../src/outreach/index.js';
import { buildEvidencePack, displayName, formatDate, recipientFor } from '../src/outreach/evidence.js';
import { closingBlocks, templateDraft } from '../src/outreach/templates.js';
import { qualityCheck } from '../src/outreach/qc.js';
import { buildEmail, encodeWords, quotedPrintable } from '../src/outreach/mime.js';
import { SmtpError, sendSmtp } from '../src/outreach/smtp.js';
import { JOB_DRAFT, JOB_SEND, mailboxFor, planOutreach } from '../src/outreach/sequence.js';
import { decideApproval, recordOutcome, resolveUnknown } from '../src/admin/approvals.js';
import { nextWindowOpen } from '../src/outreach/gate.js';
import { DeferError, Worker } from '../src/jobs/worker.js';
import { runMonitor } from '../src/monitor/alerts.js';
import { LlmGateway, LlmUnavailable } from '../src/outreach/llm.js';
import { createPublicServer } from '../src/public/server.js';
import { JOB_REMINDER, JOB_WA_CONFIRM, nextWhatsAppWindow, planReminders, validateWhatsAppWindow } from '../src/outreach/reminders.js';
import { SmtpTransport } from '../src/outreach/transport.js';
import { ConsentLedger } from '../src/consent/ledger.js';
import { Auth, newUser } from '../src/admin/auth.js';
import { createAdminServer } from '../src/admin/server.js';
const ANY_MX = { resolveMx: async () => [{ exchange: 'mx.test', priority: 10 }] };   // the fixtures' domains are invented: every one "receives mail"

const CID = 'U62099UP2026PTC300001';
const NOW = '2026-11-20T06:00:00Z';                 // Friday 11:30 IST, day 24 of the mailboxes' warm-up
const REVIEWER = { email: 'reviewer@solutionai.in', role: 'reviewer' };
let mongo;
let client;
let db;
let now;
let outbox;
const clock = () => new Date(now);
const at = (iso) => { now = Date.parse(iso); };

const attr = (value, source = 'mca_monthly', extra = {}) => ({ value, source, seen_at: new Date('2026-11-01T00:00:00Z'), ...extra });
const company = (over = {}) => ({
  _id: CID, kind: 'company', state: 'UP', name: 'VEZRAS TECHNOLOGIES PRIVATE LIMITED', ids: { cin: CID, uplc: [] }, cohort: '2026-10',
  sources: ['mca_monthly'], first_seen_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-11-01T00:00:00Z'), schema_version: 2, former_names: [],
  attrs: { incorporation_date: attr('2026-10-14'), company_type: attr('Private Limited Company'), district: attr('Lucknow', 'startinup'),
    registered_email: attr('info@vezras.in', 'infyner') },
  ...over,
});
const needs = (over = {}) => ({
  rules_confirmed: true, rules_version: 'test-rules', verdicts_by: 'provisional_rules',
  deadlines: [
    { id: 'first_board_meeting', title: 'Hold the first board meeting', form: 'Minutes (no MCA form)', due: '2026-11-13', status: 'was_due',
      law: 'Companies Act 2013 s.173(1), s.122(5)', source_url: 'https://www.mca.gov.in/act' },
    { id: 'inc_20a', title: 'File the declaration for commencement of business', form: 'INC-20A', due: '2027-03-12', status: 'upcoming',
      law: 'Companies Act 2013 s.10A; Companies (Incorporation) Rules 2014 r.23A', source_url: 'https://www.mca.gov.in/inc20a' },
    { id: 'dpt_3', title: 'File the return of money received that is not a deposit', form: 'DPT-3', due: '2027-06-30', status: 'conditional', law: 'x' },
    { id: 'director_kyc', title: "Directors' KYC", form: 'DIR-3 KYC Web', due: null, status: 'advisory', law: 'y' },
  ],
  schemes: sampleSchemes('62099', { sisfs: 'not_eligible' }),
  ...over,
});
const leadDoc = (over = {}) => ({
  company_id: CID, stage: 'shortlisted', holdout: false, eligible: true, cohort: '2026-10', shortlist: { month: '2026-11', rank: 1 },
  score: { theme: { id: 'ai', name: 'AI', innovation: 60, evidence: [] } }, needs: needs(), created_at: new Date('2026-11-01T00:00:00Z'), updated_at: new Date('2026-11-01T00:00:00Z'), ...over,
});

function setup(envOver = {}, opts = {}) {
  const cfg = loadConfig({
    CONTACT_KEY_SECRET: TEST_SECRET, LEADENGINE_ENV: 'test', PUBLIC_BASE_URL: 'https://pages.example.in', PAGE_SECRET: 'p'.repeat(40), OUTBOX_DIR: outbox,
    MAILBOX_1_ADDRESS: 'gourav@outreach.example.in', MAILBOX_1_NAME: 'Gourav B', MAILBOX_1_TITLE: 'Founder office',
    MAILBOX_2_ADDRESS: 'sujas@outreach.example.in', MAILBOX_2_NAME: 'Sujas C', ...envOver,
  });
  return { cfg, o: buildOutreach(cfg, db, { clock, log: { info() {}, warn() {}, error() {} }, dns: ANY_MX, ...opts }) };
}

async function claimJob(o, type) {
  return o.queue.claim('test-worker', { types: [type] });
}

/** Plans, drafts and approves the first email; returns the message. */
async function draftAndApprove(o, { approve = true } = {}) {
  await planOutreach(o, { month: '2026-11' });
  const job = await claimJob(o, JOB_DRAFT);
  assert.ok(job, 'a draft job is queued');
  await o.handlers[JOB_DRAFT](job);
  await o.queue.complete(job, null);
  const msg = await db.collection('messages').findOne({ company_id: CID, kind: 'first_touch' });
  assert.equal(msg.status, 'awaiting_approval', JSON.stringify(msg.qc.checks.filter((c) => !c.ok)));
  if (approve) assert.equal((await decideApproval(db, { id: String(msg._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue, clock })).ok, true);
  return db.collection('messages').findOne({ _id: msg._id });
}

/** Quoted-printable back to text: every non-ASCII byte is an =XX escape, so the rest is plain ASCII. */
const decodeQp = (s) => Buffer.from(s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1').toString('utf8');

before(async () => { mongo = await startMongo(); });
after(async () => { await client?.close(); await mongo.stop(); });
beforeEach(async () => {
  await client?.close();
  ({ client, db } = await freshDb(mongo.uri));
  outbox = mkdtempSync(path.join(os.tmpdir(), 'lead-engine-outbox-'));
  at(NOW);
  await db.collection('companies').insertOne(company());
  await db.collection('leads').insertOne(leadDoc());
});

describe('evidence pack', () => {
  test('what the business does and the schemes that suit it and are open to it; never a filing date', () => {
    const { cfg } = setup();
    const { pack, hash } = buildEvidencePack(company(), leadDoc(), cfg.outreach, { asOf: '2026-11-20' });
    assert.deepEqual([pack.business.text.en, pack.business.group, pack.business.confidence], ['software and IT services', 'software', 'good']);
    assert.deepEqual(pack.schemes.map((s) => [s.ref, s.id, s.verdict]), [['S1', 'up_prototype_grant', 'check_required'], ['S2', 'pm_vbry_employer', 'check_required']]);
    assert.ok(pack.schemes.every((s) => /^https:\/\//.test(s.source_url)), 'each with its official source');
    assert.equal(pack.first_step.id, 'dpiit_recognition');
    assert.doesNotMatch(JSON.stringify(pack), /INC-20A|board meeting|2027-03-12/, 'the filing dates the lead holds stay out of the email\'s evidence');
    assert.equal(pack.company.name, 'Vezras Technologies Private Limited');
    assert.match(hash, /^[0-9a-f]{64}$/);
    const none = buildEvidencePack(company(), leadDoc({ needs: needs({ schemes: [] }) }), cfg.outreach, { asOf: '2026-11-20' });
    assert.deepEqual([none.pack, none.reason], [null, 'no scheme that suits this business is open to it']);
  });

  test('names, dates and the recipient', () => {
    assert.equal(displayName({ name: 'VEZRAS IT SOLUTIONS (OPC) PRIVATE LIMITED' }), 'Vezras IT Solutions (OPC) Private Limited');
    assert.equal(displayName({ name: 'VEZRAS LLP', attrs: { legal_name: { value: 'Vezras LLP' } } }), 'Vezras LLP');
    assert.equal(displayName({ name: 'M.K.P. SERVICES (INDIA) PRIVATE LIMITED' }), 'M.K.P. Services (India) Private Limited');
    assert.equal(displayName({ name: 'VEZKART.COM PRIVATE LIMITED' }), 'Vezkart.com Private Limited');
    assert.equal(displayName({ name: 'B.R.VEZRAS&SONS FOUNDATION' }), 'B.R.Vezras&Sons Foundation');
    assert.equal(formatDate('2026-11-13', 'hi'), '13 नवंबर 2026');
    assert.deepEqual(recipientFor(company()), { address: 'info@vezras.in', source: 'infyner', legal_basis: 'published_under_law', personal: false });
    assert.equal(recipientFor(company({ attrs: { registered_email: attr('rahul.k@gmail.com', 'infyner') } })).personal, true);
    assert.equal(recipientFor(company({ attrs: {} })), null);
  });
});

describe('templates and the quality check', () => {
  const ctx = (o, kind = 'first_touch', language = 'en', extra = {}) => ({ kind, language, cfg: o.cfg, org: o.org, ...extra });

  test('every template passes, in English and Hindi, first email and follow-up', () => {
    const { o } = setup();
    const { pack } = buildEvidencePack(company(), leadDoc(), o.cfg, { asOf: '2026-11-20' });
    for (const language of ['en', 'hi']) {
      const first = templateDraft(pack, { kind: 'first_touch', language, sender: { name: 'Gourav B', title: 'Founder office' }, org: o.org });
      const r1 = qualityCheck(first, pack, ctx(o, 'first_touch', language, { closing: closingBlocks(pack, { kind: 'first_touch', language, sender: { name: 'Gourav B', title: 'Founder office' }, org: o.org }) }));
      assert.equal(r1.passed, true, `${language} first: ${JSON.stringify(r1.checks.filter((c) => !c.ok))}`);
      assert.match(first.body, language === 'en' ? /registered for software and IT services\. Two government schemes may fit/ : /पंजीकृत काम है: .+। दो सरकारी योजनाएँ/);
      assert.match(first.subject, /^Vezras Technologies: /);
      assert.doesNotMatch(first.body, /INC-20A|\b20\d\d\b/, 'no filing and no date in a first email');
      const threaded = { ...pack, thread: { first_sent_on: '2026-11-20', first_subject: first.subject } };
      const follow = templateDraft(threaded, { kind: 'follow_up', language, sender: { name: 'Gourav B' }, org: o.org, firstSubject: first.subject, firstSentOn: '2026-11-20' });
      const r2 = qualityCheck(follow, threaded, ctx(o, 'follow_up', language, { closing: closingBlocks(threaded, { kind: 'follow_up', language, sender: { name: 'Gourav B' }, org: o.org }) }));
      assert.equal(r2.passed, true, `${language} follow-up: ${JSON.stringify(r2.checks.filter((c) => !c.ok))}`);
      assert.match(follow.subject, /^Re: /);
    }
  });

  /** The shapes of name MCA registers that once failed the check for every company that had one. */
  const NAMES = ['VEZRAS TECHNOLOGIES (OPC) PRIVATE LIMITED', 'M.K.V. SERVICES (INDIA) PRIVATE LIMITED', 'K.V. (I) PRIVATE LIMITED', '360VEZ PAYMENT SOLUTIONS PRIVATE LIMITED',
    '100 VEZ REALCON PRIVATE LIMITED', 'GROUP OF VEZRAS 24*7 PRIVATE LIMITED', 'VEZKART.COM PRIVATE LIMITED', 'VEZAUS.AI PRIVATE LIMITED', 'V.R.NAVVEZ FOUNDATION',
    'VEZ& CO.RESEARCH PRIVATE LIMITED', 'VEZHYAN-GANGA BASIN FOUNDATION FOR RESEARCH AND SUSTAINABLE RURAL POLICY', 'VEZRAS ESTATES LLP',
    'SHRI VEZ NATH ASHRAM V SHRI NAU GRAH VEZ MANDIR AND ALLIED PRODUCER COMPANY LIMITED'];

  test('a company with any kind of registered name can be written to: every kind of email, both languages', () => {
    const { o } = setup();
    const sender = { name: 'Gourav B', title: 'Founder office' };
    for (const name of NAMES) {
      const { pack } = buildEvidencePack(company({ name }), leadDoc(), o.cfg, { asOf: '2026-11-20' });
      for (const language of ['en', 'hi']) {
        const first = templateDraft(pack, { kind: 'first_touch', language, sender, org: o.org });
        const threaded = { ...pack, thread: { first_sent_on: '2026-11-10', first_subject: first.subject } };
        const drafts = [['first_touch', pack, first], ['follow_up', threaded, templateDraft(threaded, { kind: 'follow_up', language, sender, org: o.org, firstSubject: first.subject, firstSentOn: '2026-11-10' })]];
        for (const [kind, p, d] of drafts) {
          const r = qualityCheck(d, p, ctx(o, kind, language, { closing: closingBlocks(p, { kind, language, sender, org: o.org }) }));
          assert.deepEqual(r.checks.filter((c) => !c.ok), [], `${name}, ${kind}, ${language}: ${d.subject}`);
        }
      }
    }
  });

  test('and the check still catches a real other company, a near namesake and a link to its site', () => {
    const { o } = setup();
    const failing = (name, extra) => {
      const { pack } = buildEvidencePack(company({ name }), leadDoc(), o.cfg, { asOf: '2026-11-20' });
      const d = templateDraft(pack, { kind: 'first_touch', language: 'en', sender: { name: 'Gourav B' }, org: o.org });
      return qualityCheck({ ...d, body: `${d.body}\n${extra}` }, pack, ctx(o)).checks.filter((c) => !c.ok).map((c) => c.id);
    };
    const OPC = 'VEZRAS TECHNOLOGIES (OPC) PRIVATE LIMITED';
    for (const other of ['Acme Foods Private Limited', 'Acme (India) Private Limited', 'Vezras Technologies LLP', 'Vezras Technologies Private Limited', 'SolutionAI Rivals Limited']) {
      assert.ok(failing(OPC, `We also helped ${other}.`).includes('facts.no_other_company'), other);
    }
    for (const link of ['vezkart.com/offers', 'https://vezkart.com', 'www.vezkart.com', 'shop.vezkart.com', 'rival.com']) {
      assert.ok(failing('VEZKART.COM PRIVATE LIMITED', `See ${link} for more.`).includes('links.no_others'), link);
    }
  });

  test('catches invented facts, missing opt-out, extra links, bad tone and personal data', () => {
    const { o } = setup();
    const { pack } = buildEvidencePack(company(), leadDoc(), o.cfg, { asOf: '2026-11-20' });
    const good = templateDraft(pack, { kind: 'first_touch', language: 'en', sender: { name: 'Gourav B' }, org: o.org });
    const failing = (draft, kind = 'first_touch', language = 'en') => qualityCheck(draft, pack, ctx(o, kind, language)).checks.filter((c) => !c.ok).map((c) => c.id);
    assert.deepEqual(failing(good), []);
    assert.ok(failing({ ...good, body: `${good.body}\nIt closes on 14 November 2026.` }).includes('facts.dates'));
    assert.ok(failing({ ...good, body: `${good.body}\nThe fee is ₹5,000.` }).includes('facts.numbers'));
    assert.ok(failing({ ...good, body: `${good.body}\nThis needs MGT-14.` }).includes('facts.forms'));
    assert.ok(failing({ ...good, body: good.body.replace('{{unsubscribe_url}}', '') }).includes('links.unsubscribe_once'));
    assert.ok(failing({ ...good, body: `${good.body}\nSee https://bit.ly/x` }).includes('links.no_others'));
    assert.ok(failing({ ...good, body: `${good.body}\nAct now: this is urgent!` }).includes('tone.banned_phrases'));
    assert.ok(failing({ ...good, body: `${good.body}\nYou have missed this filing.` }).includes('tone.no_missed_claim'));
    assert.ok(failing({ ...good, body: `${good.body}\nCall 98765 43210.` }).includes('privacy.no_contacts'));
    assert.ok(failing({ ...good, subject: `Re: ${good.subject}` }).includes('subject.honest'));
    assert.ok(failing({ ...good, subject: good.subject.toUpperCase() }).includes('subject.not_shouted'));
    assert.ok(failing({ ...good, body: `${good.body}\nनमस्ते` }).includes('language'));
    const anonymous = { subject: good.subject.replaceAll('Vezras Technologies', 'Your company'), body: good.body.replaceAll('Vezras Technologies Private Limited', 'the company') };
    assert.ok(failing(anonymous).includes('facts.company_named'));
  });

  test('the closing paragraphs are word for word, Hindi digits are facts too, and a subject is one line', () => {
    const { o } = setup();
    const { pack } = buildEvidencePack(company(), leadDoc(), o.cfg, { asOf: '2026-11-20' });
    const sender = { name: 'Gourav B' };
    const good = templateDraft(pack, { kind: 'first_touch', language: 'en', sender, org: o.org });
    const closing = closingBlocks(pack, { kind: 'first_touch', language: 'en', sender, org: o.org });
    const failing = (d, language = 'en', c = closing) => qualityCheck(d, pack, ctx(o, 'first_touch', language, { closing: c })).checks.filter((x) => !x.ok).map((x) => x.id);
    assert.deepEqual(failing(good), []);
    // no sender and no legal basis, only an unsubscribe line: every other rule passes, these two do not
    const blocks = good.body.split('\n\n');
    const bare = { ...good, body: [...blocks.slice(0, -2), 'To unsubscribe: {{unsubscribe_url}}'].join('\n\n') };
    assert.deepEqual(failing(bare), ['closing.signature', 'closing.why']);
    assert.deepEqual(failing({ ...good, body: good.body.replace("Ministry of Corporate Affairs register", 'public records') }), ['closing.why']);
    // a Hindi draft with an invented date and amount in Devanagari digits fails like one in ASCII digits
    const hiClosing = closingBlocks(pack, { kind: 'first_touch', language: 'hi', sender, org: o.org });
    const hi = templateDraft(pack, { kind: 'first_touch', language: 'hi', sender, org: o.org });
    assert.deepEqual(failing(hi, 'hi', hiClosing), []);
    const hiBlocks = hi.body.split('\n\n');
    const withFact = (line) => ({ ...hi, body: [...hiBlocks.slice(0, -2), line, ...hiBlocks.slice(-2)].join('\n\n') });
    assert.ok(failing(withFact('अंतिम तिथि ३१ मार्च २०२७ है।'), 'hi', hiClosing).includes('facts.dates'));
    assert.ok(failing(withFact('शुल्क ₹५,००० है।'), 'hi', hiClosing).includes('facts.amounts'));
    assert.ok(failing(withFact('कॉल करें ९८७६५ ४३२१०'), 'hi', hiClosing).includes('privacy.no_contacts'));
    // a real amount in Devanagari digits is the fact it is
    const amount = /₹(\d+) लाख/.exec(hi.body);
    const deva = amount[0].replace(/\d/g, (d) => String.fromCharCode(0x966 + Number(d)));
    assert.deepEqual(failing({ ...hi, body: hi.body.replace(amount[0], deva) }, 'hi', hiClosing), []);
    assert.ok(failing(withFact('अंतिम तिथि ٣١ है।'), 'hi', hiClosing).includes('facts.digits'), 'digits of another script cannot be checked');
    assert.ok(failing({ ...good, subject: `${good.subject}\nBcc: x` }).includes('subject.one_line'));
  });

  test('an amount beside a scheme must be that scheme\'s own', () => {
    const { o } = setup();
    const { pack } = buildEvidencePack(company(), leadDoc(), o.cfg, { asOf: '2026-11-20' });
    const good = templateDraft(pack, { kind: 'first_touch', language: 'en', sender: { name: 'Gourav B' }, org: o.org });
    const failing = (d) => qualityCheck(d, pack, ctx(o, 'first_touch', 'en')).checks.filter((c) => !c.ok).map((c) => c.id);
    assert.deepEqual(failing(good), [], 'the template gives each scheme its own amount');
    assert.ok(!failing({ ...good, body: `${good.body}\nThe UP prototype grant brings up to ₹10 lakh.` }).includes('facts.amounts_match_schemes'));
    assert.ok(failing({ ...good, body: `${good.body}\nThe UP prototype grant brings up to ₹3,000 a month.` }).includes('facts.amounts_match_schemes'), "the other scheme's amount");
  });

  test('catches wrong facts made of real pieces, links without http, other names, and pressure in other words', () => {
    const { o } = setup();
    const { pack } = buildEvidencePack(company(), leadDoc(), o.cfg, { asOf: '2026-11-20' });
    pack.schemes[0].missing = ['Form INC-20A filed (Companies Act 2013 s.10A)', '13 working days'];      // a form, a section and a bare figure
    const good = templateDraft(pack, { kind: 'first_touch', language: 'en', sender: { name: 'Gourav B' }, org: o.org });
    const failing = (draft, extra = {}) => qualityCheck(draft, pack, { ...ctx(o, 'first_touch', 'en'), ...extra }).checks.filter((c) => !c.ok).map((c) => c.id);
    assert.deepEqual(failing(good, { names: ['Rahul Verma'] }), [], 'the template passes, people known or not');
    const add = (line) => failing({ ...good, body: `${good.body}\n${line}` });
    assert.deepEqual([add('INC-20A comes first.').includes('facts.forms'), add('INC-20 comes first.').includes('facts.forms')], [false, true], 'INC-20 is not INC-20A');
    assert.deepEqual([add('This is s.10A.').includes('facts.sections'), add('This is s.10B.').includes('facts.sections')], [false, true], 's.10B is not s.10A');
    assert.ok(failing({ ...good, body: `${good.body}\nIt also brings a grant of ₹13 lakh.` }).includes('facts.amounts'), 'a figure that is no amount in the pack is not an amount');
    assert.ok(failing({ ...good, body: `${good.body}\nOur plans are at solutionai-offers.example/pricing` }).includes('links.no_others'));
    assert.ok(failing({ ...good, body: good.body.replace(/^Hello .* team,/m, 'Hello Gomti Foods Private Limited team,') }).includes('facts.no_other_company'));
    assert.ok(failing({ ...good, body: `${good.body}\nWe have also written to your director, Rahul Verma.` }, { names: ['Rahul Verma'] }).includes('privacy.no_person_named'));
    assert.ok(failing({ ...good, body: `${good.body}\nPlease file on time to avoid penalties.` }).includes('tone.no_pressure'));
    assert.ok(failing({ ...good, body: `${good.body}\nPlease do not delay; this needs your attention this week.` }).includes('tone.no_pressure'));
    assert.ok(failing({ ...good, body: `${good.body}\nOur records show this filing was not made on time.` }).includes('tone.no_missed_claim'));
    assert.ok(failing({ ...good, body: `${good.body}\nCall Meera on +91 9876 543 210 or 0522 4012345.` }).includes('privacy.no_contacts'));
  });
});

describe('the email itself', () => {
  test('Hindi subjects, quoted-printable bodies and the unsubscribe headers', () => {
    const subject = 'Vezras Technologies Private Limited: अगली फ़ाइलिंग की तारीखें';
    const words = encodeWords(subject);
    assert.ok(words.split('\r\n ').every((w) => w.length <= 75));
    const decoded = words.split('\r\n ').map((w) => Buffer.from(/=\?UTF-8\?B\?(.*)\?=/.exec(w)[1], 'base64').toString('utf8')).join('');
    assert.equal(decoded, subject);
    const text = `नमस्ते टीम,\n${'a'.repeat(200)}\n.dot line = equals `;
    const qp = quotedPrintable(text);
    assert.ok(qp.split('\r\n').every((l) => l.length <= 76));
    assert.equal(decodeQp(qp).replace(/\r\n/g, '\n'), text);
    const { raw, messageId } = buildEmail({ from: { name: 'Gourav B', address: 'g@outreach.example.in' }, to: { address: 'info@vezras.in' }, subject, text: 'Hello',
      unsubscribe: { url: 'https://pages.example.in/u/abc', mailto: 'g@outreach.example.in', ref: 'Abc_def-0123456789ABCD' }, at: new Date(NOW) });
    assert.match(raw, /^List-Unsubscribe: <https:\/\/pages\.example\.in\/u\/abc>, <mailto:g@outreach\.example\.in\?subject=unsubscribe%20Abc_def-0123456789ABCD>$/m,
      'the mailto names the email, for an opt-out sent from another address');
    assert.match(raw, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click$/m);
    assert.match(raw, /^Date: Fri, 20 Nov 2026 11:30:00 \+0530$/m);
    assert.match(messageId, /^<[0-9a-f-]+@outreach\.example\.in>$/);
    assert.throws(() => buildEmail({ from: { address: 'g@x.in' }, to: { address: 'a@b.in' }, subject: 'Hi\r\nBcc: x@y.in', text: '', unsubscribe: { url: 'https://x', mailto: 'g@x.in' } }), /line break/);
  });

  /** A tiny SMTP server: answers like Zoho, and refuses one address. */
  function fakeSmtp() {
    const got = [];
    const srv = net.createServer((sock) => {
      let data = false;
      let buf = '';
      sock.on('error', () => {});      // the client hangs up straight after QUIT
      sock.write('220 fake ESMTP\r\n');
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let i;
        while ((i = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (data) {
            if (line === '.') { data = false; sock.write('250 Ok: queued as ABC123\r\n'); } else got.push(line);
            continue;
          }
          if (line.startsWith('EHLO')) sock.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
          else if (line.startsWith('AUTH PLAIN')) sock.write(Buffer.from(line.slice(11), 'base64').toString() === '\u0000u@x.in\u0000pw' ? '235 ok\r\n' : '535 bad\r\n');
          else if (line.startsWith('MAIL FROM')) sock.write('250 ok\r\n');
          else if (line.startsWith('RCPT TO')) sock.write(line.includes('gone@') ? '550 5.1.1 no such user\r\n' : '250 ok\r\n');
          else if (line === 'DATA') { data = true; sock.write('354 go\r\n'); } else if (line === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        }
      });
    });
    return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, got })));
  }

  test('SMTP: authenticates, dot-stuffs, and reports a refused address as a permanent RCPT failure', async () => {
    const { srv, port, got } = await fakeSmtp();
    try {
      const opts = { host: '127.0.0.1', port, secure: false, starttls: false, insecurePlain: true, user: 'u@x.in', pass: 'pw', from: 'u@x.in', timeoutMs: 3000 };
      const r = await sendSmtp({ ...opts, to: 'info@vezras.in', raw: 'Subject: t\r\n\r\n.starts with a dot\r\nend' });
      assert.equal(r.code, 250);
      assert.match(r.response, /ABC123/);
      assert.ok(got.includes('..starts with a dot'), 'a line starting with "." is doubled');
      await assert.rejects(sendSmtp({ ...opts, to: 'gone@vezras.in', raw: 'x' }), (e) => e instanceof SmtpError && e.permanent && e.stage === 'rcpt' && e.code === 550);
      await assert.rejects(sendSmtp({ ...opts, pass: 'wrong', to: 'info@vezras.in', raw: 'x' }), (e) => e.stage === 'auth' && e.code === 535);
      await assert.rejects(sendSmtp({ ...opts, insecurePlain: false, to: 'info@vezras.in', raw: 'x' }), /unencrypted/);
    } finally {
      srv.close();
    }
  });
});

describe('the sequence: draft, approval, gate, send', () => {
  test('a shortlisted company gets one draft, approval queues the send, and the email goes out once', async () => {
    const { o } = setup();
    const msg = await draftAndApprove(o);
    assert.equal(msg.status, 'approved');
    assert.equal(msg.mailbox, mailboxFor(CID, ['mailbox-1', 'mailbox-2']));
    assert.equal((await planOutreach(o, { month: '2026-11' })).already_drafted, 1, 'planning again drafts nothing new');
    const job = await claimJob(o, JOB_SEND);
    const r = await o.handlers[JOB_SEND](job);
    assert.equal(r.status, 'sent');
    const sent = await db.collection('messages').findOne({ _id: msg._id });
    assert.equal(sent.status, 'sent');
    assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'contacted');
    assert.equal(await db.collection('activities').countDocuments({ type: 'sent', company_id: CID }), 1);
    const files = readdirSync(outbox).filter((f) => f.endsWith('.eml'));
    assert.equal(files.length, 1);
    const raw = readFileSync(path.join(outbox, files[0]), 'utf8');
    assert.match(raw, /^To: <info@vezras\.in>$/m);
    const body = decodeQp(raw.split('\r\n\r\n').slice(1).join('\r\n\r\n'));
    assert.match(body, /https:\/\/pages\.example\.in\/c\/[A-Za-z0-9_-]{22}/);
    assert.doesNotMatch(body, /\{\{/, 'every placeholder was filled');
    assert.equal(await db.collection('page_tokens').countDocuments({ company_id: CID }), 2);
    assert.deepEqual(await o.handlers[JOB_SEND](job), { skipped: 'message is sent' }, 'a second run sends nothing');
    assert.equal(readdirSync(outbox).length, 1);
  });

  test('the gate also stops a CIN from another state, a website address once the switch is off, and a "consent" the ledger does not hold', async () => {
    const { o } = setup();
    const msg = await draftAndApprove(o);
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'needs.rules_confirmed': true } });
    await db.collection('messages').updateOne({ _id: msg._id }, { $set: { 'evidence.pack.rules.confirmed': true } });
    const lead = await db.collection('leads').findOne({ company_id: CID });
    const base = await db.collection('messages').findOne({ _id: msg._id });
    const check = async (change) => (await o.gate.check({ message: { ...base, ...change }, lead })).code;
    assert.equal(await check({ company_id: 'U62099DL2026PTC300102' }), 'not_up', 'the record may say UP; the CIN says Delhi');
    assert.equal(await check({ recipient: { ...base.recipient, legal_basis: 'published_by_company', source: 'company_website' } }), 'website_email_off');
    const consented = { ...base.recipient, address: 'asha@vezras.in', legal_basis: 'consent' };
    assert.equal(await check({ recipient: consented }), 'no_consent');
    await o.ledger.grant({ subject: { type: 'person', id: 'p1' }, channel: 'email', purpose: 'deadline_reminders', address: 'asha@vezras.in',
      wording: 'Email me reminders.', wordingVersion: 'claim-v2', capturedVia: 'company_page_claim', proof: {} });
    assert.notEqual(await check({ recipient: consented }), 'no_consent', 'with a current consent it goes on to the other checks');
  });

  test('the gate waits for the CA, the send window and the warm-up, and stops for suppression or a changed text', async () => {
    const { o } = setup();
    const msg = await draftAndApprove(o);
    // the CA takes the confirmation back (a rule changed) after the email was approved
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'needs.rules_confirmed': false } });
    await db.collection('messages').updateOne({ _id: msg._id }, { $set: { 'evidence.pack.rules.confirmed': false } });
    let job = await claimJob(o, JOB_SEND);
    await assert.rejects(o.handlers[JOB_SEND](job), (e) => e instanceof DeferError && /CA/.test(e.message));
    // through the worker, waiting does not use up an attempt
    const worker = new Worker(o.queue, o.handlers, { workerId: 'w', log: { info() {}, warn() {}, error() {} } });
    assert.equal(await worker.execute(job), 'deferred');
    const waiting = await db.collection('jobs').findOne({ _id: job._id });
    assert.equal(waiting.status, 'pending');
    assert.equal(waiting.attempts, 0);
    assert.equal(waiting.deferrals, 1);
    assert.ok(waiting.due_at > new Date(now));

    // the warm-up: before 18 November the mailbox sends nothing, and the gate says when to look again
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'needs.rules_confirmed': true } });
    await db.collection('messages').updateOne({ _id: msg._id }, { $set: { 'evidence.pack.rules.confirmed': true } });
    at('2026-11-10T06:00:00Z');
    const fresh = await db.collection('messages').findOne({ _id: msg._id });
    const lead = await db.collection('leads').findOne({ company_id: CID });
    const early = await o.gate.check({ message: fresh, lead });
    assert.equal(early.decision, 'wait');
    assert.equal(early.code, 'warmup');
    assert.equal(early.until.toISOString(), '2026-11-18T04:30:00.000Z', '10:00 IST on day 22');
    at('2026-11-20T13:00:00Z');                       // 18:30 IST: after the window
    const late = await o.gate.check({ message: fresh, lead });
    assert.equal(late.code, 'window');
    assert.equal(late.until.toISOString(), '2026-11-23T04:30:00.000Z', 'Monday 10:00 IST: no sending at the weekend');
    at(NOW);

    await o.suppression.add({ domain: 'vezras.in' }, { reason: 'do_not_contact_request' });
    // the queue keeps the database server's time, not the test clock: make the deferred job due now
    await db.collection('jobs').updateOne({ _id: job._id }, { $set: { due_at: new Date(Date.now() - 1000) } });
    job = await claimJob(o, JOB_SEND);
    assert.ok(job, 'the deferred job comes back when due');
    assert.deepEqual(await o.handlers[JOB_SEND](job), { status: 'blocked', code: 'suppressed' });
    assert.equal((await db.collection('messages').findOne({ _id: msg._id })).status, 'blocked');
    assert.equal(readdirSync(outbox).length, 0, 'nothing was sent');
  });

  test('a text changed after approval is never sent, and an edit that fails the check cannot be approved', async () => {
    const { o } = setup();
    const msg = await draftAndApprove(o, { approve: false });
    const bad = await decideApproval(db, { id: String(msg._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue,
      subject: msg.draft.subject, body: `${msg.draft.body}\nOffer ends 30 November 2026!`, clock });
    assert.equal(bad.ok, false);
    assert.equal((await db.collection('messages').findOne({ _id: msg._id })).status, 'awaiting_approval');
    const edited = msg.draft.body.replace('Shall we check both for', 'Would you like us to check both for');
    assert.equal((await decideApproval(db, { id: String(msg._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue,
      subject: msg.draft.subject, body: edited, clock })).ok, true);
    const audit = await db.collection('audit_log').findOne({ action: 'approval_decision' });
    assert.equal(audit.detail.edited, true);
    await db.collection('messages').updateOne({ _id: msg._id }, { $set: { 'draft.body': `${edited} ` } });
    const job = await claimJob(o, JOB_SEND);
    assert.equal((await o.handlers[JOB_SEND](job)).code, 'approval_stale');
    assert.equal(readdirSync(outbox).length, 0);
  });

  test('a refused address is a hard bounce; an interrupted send is never repeated', async () => {
    const refused = { kind: 'smtp', send: async () => { throw new SmtpError('550 no such user', { code: 550, stage: 'rcpt', permanent: true }); } };
    const { o } = setup({}, { transport: refused });
    const msg = await draftAndApprove(o);
    const job = await claimJob(o, JOB_SEND);
    assert.equal((await o.handlers[JOB_SEND](job)).status, 'bounced');
    assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), true);
    const bounce = await db.collection('activities').findOne({ type: 'bounced' });
    assert.equal(bounce.data.bounce, 'hard');
    assert.equal(bounce.data.mailbox, msg.mailbox);
    assert.equal((await db.collection('usage').findOne({ meter: `email:${msg.mailbox}` })).count, 0, 'the daily unit was given back');

    // a worker died after handing the message over: the next attempt marks it, and sends nothing
    let calls = 0;
    const counting = { kind: 'smtp', send: async () => { calls += 1; return { transport: 'smtp', response: '250' }; } };
    const { o: o2 } = setup({}, { transport: counting });
    await db.collection('messages').deleteMany({});
    await db.collection('jobs').deleteMany({});
    await db.collection('suppressions').deleteMany({});
    await db.collection('activities').deleteMany({});
    const m2 = await draftAndApprove(o2);
    await db.collection('messages').updateOne({ _id: m2._id }, { $set: { status: 'sending' } });
    const j2 = await claimJob(o2, JOB_SEND);
    assert.deepEqual(await o2.handlers[JOB_SEND](j2), { status: 'send_unknown' });
    assert.equal(calls, 0);
    // a person looks in the Sent folder: not there, so it goes back through the gate and out once
    assert.deepEqual(await resolveUnknown(db, { id: String(m2._id), wasSent: false, user: REVIEWER, queue: o2.queue, clock }), { status: 'approved' });
    await assert.rejects(resolveUnknown(db, { id: String(m2._id), wasSent: true, user: REVIEWER, queue: o2.queue, clock }), /interrupted/);
    assert.equal((await o2.handlers[JOB_SEND](await claimJob(o2, JOB_SEND))).status, 'sent');
    assert.equal(calls, 1);
    assert.equal(await db.collection('audit_log').countDocuments({ action: 'outcome_recorded' }), 1);
  });

  test('a refused login pauses the mailbox for an hour: one try, not one per message, and an alert', async () => {
    let calls = 0;
    const refused = { kind: 'smtp', send: async () => { calls += 1; throw new SmtpError('SMTP auth refused: 535 5.7.8 Authentication failed', { code: 535, stage: 'auth', permanent: true, enhanced: '5.7.8' }); } };
    const { cfg, o } = setup({}, { transport: refused });
    const msg = await draftAndApprove(o);
    const job = await claimJob(o, JOB_SEND);
    await assert.rejects(o.handlers[JOB_SEND](job), (e) => e instanceof DeferError && e.until.getTime() === Date.parse(NOW) + 3_600_000);
    assert.equal((await db.collection('messages').findOne({ _id: msg._id })).status, 'approved', 'nothing was delivered');
    assert.equal((await db.collection('usage').findOne({ meter: `email:${msg.mailbox}` })).count, 0);
    // every message from this mailbox now waits at the gate, without another login
    await assert.rejects(o.handlers[JOB_SEND](job), (e) => e instanceof DeferError && /refused its login/.test(e.message));
    assert.equal(calls, 1);
    const lead = await db.collection('leads').findOne({ company_id: CID });
    assert.equal((await o.budget.check({ lead, kind: 'first_touch', mailbox: msg.mailbox, stage: 'draft' })).allowed, true, 'drafting goes on');
    const mon = await runMonitor(db, { caps: cfg.caps, cfg: cfg.monitor, secret: TEST_SECRET, clock });
    const alert = mon.open.find((a) => a._id === `email.login.${msg.mailbox}`);
    assert.equal(alert?.severity, 'critical');
    assert.doesNotMatch(alert.message, /pass(word)?=|AUTH PLAIN/i);
    at('2026-11-20T07:01:00Z');                       // an hour on: one more try, which fails and pauses again
    await assert.rejects(o.handlers[JOB_SEND](job), DeferError);
    assert.equal(calls, 2);
  });

  test('a policy refusal keeps the address; a missing password is retried, never "may have been sent"', async () => {
    const policy = { kind: 'smtp', send: async () => { throw new SmtpError('SMTP rcpt refused: 550 5.7.1 rejected for policy reasons', { code: 550, stage: 'rcpt', permanent: true, enhanced: '5.7.1' }); } };
    const { o } = setup({}, { transport: policy });
    const msg = await draftAndApprove(o);
    assert.equal((await o.handlers[JOB_SEND](await claimJob(o, JOB_SEND))).status, 'blocked');
    assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), false, 'the address is not to blame');
    assert.equal(await db.collection('activities').countDocuments({ type: 'bounced' }), 0);
    assert.equal((await db.collection('usage').findOne({ meter: `email:${msg.mailbox}` })).count, 0);
    assert.equal(new SmtpError('x', { code: 550, stage: 'rcpt', permanent: true, enhanced: '5.1.1' }).addressRefused, true);
    assert.equal(new SmtpError('550 mailbox unavailable', { code: 550, stage: 'rcpt', permanent: true }).addressRefused, true);
    assert.equal(new SmtpError('550 blocked by spamhaus', { code: 550, stage: 'rcpt', permanent: true }).addressRefused, false);

    // the real SMTP transport with no password: nothing was attempted, so the message waits, unsent
    for (const c of ['messages', 'jobs', 'usage', 'activities']) await db.collection(c).deleteMany({});
    let connected = 0;
    const { o: o2 } = setup({}, { transport: new SmtpTransport({ send: async () => { connected += 1; } }) });
    const m2 = await draftAndApprove(o2);
    await assert.rejects(o2.handlers[JOB_SEND](await claimJob(o2, JOB_SEND)), /no address or SMTP password/);
    assert.equal(connected, 0);
    assert.equal((await db.collection('messages').findOne({ _id: m2._id })).status, 'approved', 'back in line, not send_unknown');
    assert.equal((await db.collection('usage').findOne({ meter: `email:${m2.mailbox}` })).count, 0);
  });

  test('an interrupted send a person finds in the Sent folder is followed up like any other', async () => {
    const { o } = setup();
    const m = await draftAndApprove(o);
    at('2026-11-20T05:00:00Z');
    await db.collection('messages').updateOne({ _id: m._id }, { $set: { status: 'sending' }, $push: { history: { at: new Date('2026-11-20T05:00:00Z'), status: 'sending', by: 'engine', note: null } } });
    assert.deepEqual(await o.handlers[JOB_SEND](await claimJob(o, JOB_SEND)), { status: 'send_unknown' });
    at('2026-11-20T09:00:00Z');
    assert.deepEqual(await resolveUnknown(db, { id: String(m._id), wasSent: true, user: REVIEWER, queue: o.queue, clock }), { status: 'sent' });
    const sent = await db.collection('messages').findOne({ _id: m._id });
    assert.equal(sent.send.at.toISOString(), '2026-11-20T05:00:00.000Z', 'when it was handed over, not when a person found it');
    at('2026-11-28T06:00:00Z');
    assert.equal((await planOutreach(o, { month: '2026-11' })).follow_up_queued, 1);
    await o.handlers[JOB_DRAFT](await claimJob(o, JOB_DRAFT));
    const follow = await db.collection('messages').findOne({ kind: 'follow_up' });
    assert.ok(follow, 'drafted, not crashed');
    assert.match(follow.draft.body, /20 November 2026/);
  });

  test('a suppressed address is never planned, verified or drafted', async () => {
    const { o } = setup();
    await o.suppression.add({ email: 'info@vezras.in' }, { reason: 'manual', source: { via: 'test' } });
    const stats = await planOutreach(o, { month: '2026-11' });
    assert.equal(stats.suppressed, 1);
    assert.equal(stats.first_touch_queued, 0);
    assert.equal(await db.collection('jobs').countDocuments({}), 0);
    // a draft job queued before the address was suppressed stops at once
    await o.queue.enqueue({ type: JOB_DRAFT, idemKey: 'draft:test', leadId: null, step: 'draft', payload: { company_id: CID, kind: 'first_touch' } });
    assert.deepEqual(await o.handlers[JOB_DRAFT](await claimJob(o, JOB_DRAFT)), { skipped: 'the address is on the do-not-contact list' });
    assert.equal(await db.collection('messages').countDocuments({}), 0);
    assert.equal(await db.collection('verifications').countDocuments({}).catch(() => 0), 0);
  });

  test('WhatsApp hours must be a real window inside 09:00 to 21:00 IST', () => {
    for (const bad of [undefined, ['9:00', '21:00'], ['21:00', '09:00'], ['08:00', '20:00'], ['10:00', '22:30'], ['10:00'], ['ten', 'six']]) {
      assert.throws(() => validateWhatsAppWindow({ window_ist: bad }), /whatsapp\.window_ist/, JSON.stringify(bad));
      assert.throws(() => nextWhatsAppWindow(new Date(), { whatsapp: { window_ist: bad } }), /whatsapp\.window_ist/);
    }
    assert.doesNotThrow(() => validateWhatsAppWindow({ window_ist: ['09:00', '21:00'] }));
    const cfg = loadConfig({ CONTACT_KEY_SECRET: TEST_SECRET });
    cfg.outreach = { ...cfg.outreach, whatsapp: { ...cfg.outreach.whatsapp, window_ist: ['07:00', '23:00'] } };
    assert.throws(() => buildOutreach(cfg, db, { clock }), /whatsapp\.window_ist/, 'the worker refuses to start');
  });

  test('a follow-up threads under the first email, seven days later, and a recorded reply stops it', async () => {
    const { o } = setup();
    await draftAndApprove(o);
    await o.handlers[JOB_SEND](await claimJob(o, JOB_SEND));
    assert.equal((await planOutreach(o, { month: '2026-11' })).follow_up_queued, 0, 'not yet');
    at('2026-11-27T06:00:00Z');
    assert.equal((await planOutreach(o, { month: '2026-11' })).follow_up_queued, 1);
    await o.handlers[JOB_DRAFT](await claimJob(o, JOB_DRAFT));
    const follow = await db.collection('messages').findOne({ kind: 'follow_up' });
    assert.equal(follow.status, 'awaiting_approval', JSON.stringify(follow.qc.checks.filter((c) => !c.ok)));
    assert.match(follow.draft.subject, /^Re: /);
    const first = await db.collection('messages').findOne({ kind: 'first_touch' });
    await recordOutcome(db, { id: String(first._id), outcome: 'replied', user: REVIEWER, suppression: o.suppression, clock });
    assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'engaged');
    await decideApproval(db, { id: String(follow._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue, clock });
    const r = await o.handlers[JOB_SEND](await claimJob(o, JOB_SEND));
    assert.deepEqual(r, { status: 'blocked', code: 'replied' }, 'the founder replied: a person takes over');
  });

  test('the next send window, and what must be set before real email', () => {
    const { cfg, o } = setup();
    const caps = cfg.caps;
    const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
    assert.equal(nextWindowOpen(new Date('2026-11-20T02:00:00Z'), caps, days).toISOString(), '2026-11-20T04:30:00.000Z');
    assert.equal(nextWindowOpen(new Date('2026-11-21T06:00:00Z'), caps, days).toISOString(), '2026-11-23T04:30:00.000Z');
    assert.deepEqual(sendingProblems(cfg, o), []);
    const { cfg: c2, o: o2 } = setup({ PUBLIC_BASE_URL: 'http://localhost:8791', MAILBOX_2_NAME: '' });
    assert.equal(sendingProblems(c2, o2).length, 2);
  });
});

describe('the company page, the claim and unsubscribing', () => {
  let srv;
  let base;
  async function serve(o, cfg) {
    srv = createPublicServer({ db, tokens: o.tokens, ledger: o.ledger, suppression: o.suppression, queue: o.queue, platform: o.platform,
      cfg: o.cfg, org: o.org, secret: cfg.pageSecret, privacyUrl: 'https://solutionai.in/privacy', privacyContact: 'privacy@solutionai.in', clock,
      log: { warn() {}, error() {} } });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${srv.address().port}`;
  }
  after(() => srv?.close());

  test('the page shows only confirmed, company-level facts, and counts one visit a day', async () => {
    const { o, cfg } = setup();
    await serve(o, cfg);
    try {
      const token = await o.tokens.issue({ purpose: 'company_page', companyId: CID });
      const res = await fetch(`${base}/c/${token}`);
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
      assert.match(res.headers.get('x-robots-tag'), /noindex/);
      assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
      assert.match(html, /Vezras Technologies Private Limited/);
      assert.match(html, /File the declaration for commencement of business/);
      assert.match(html, /was due by 13 November 2026/);
      assert.doesNotMatch(html, /DPT-3|Directors' KYC|Seed Fund/, 'no conditional, ongoing or not-eligible items');
      // what the email was about comes first: the schemes that suit the business, best first; the dates after them
      const order = ['UP prototype grant', 'PM Viksit Bharat Rozgar Yojana', 'Half-price trademark filing', 'Udyam (MSME) registration', '<details>', 'File the declaration for commencement of business'].map((x) => html.indexOf(x));
      assert.ok(order.every((n, i) => n > (order[i - 1] ?? 0)), JSON.stringify(order));
      assert.match(html, /<summary>\d+ other schemes? to check<\/summary>/);
      await fetch(`${base}/c/${token}`);
      assert.equal(await db.collection('activities').countDocuments({ type: 'opened' }), 1);
      await db.collection('leads').updateOne({ company_id: CID }, { $set: { 'needs.rules_confirmed': false } });
      const unconfirmed = await (await fetch(`${base}/c/${token}`)).text();
      assert.match(unconfirmed, /being checked by a chartered accountant/);
      assert.doesNotMatch(unconfirmed, /commencement of business/);
      assert.equal((await fetch(`${base}/c/AAAAAAAAAAAAAAAAAAAAAA`)).status, 404);
    } finally {
      srv.close();
    }
  });

  test('claiming records each agreement with its exact words, stops cold outreach and hands over to sign-up', async () => {
    const { o, cfg } = setup({ PLATFORM_SIGNUP_URL: 'https://app.solutionai.in/signup' });
    await serve(o, cfg);
    try {
      const msg = await draftAndApprove(o, { approve: false });
      const token = await o.tokens.issue({ purpose: 'company_page', companyId: CID });
      const form = await (await fetch(`${base}/c/${token}/claim`)).text();
      assert.match(form, /<label>Your name <input/);
      assert.doesNotMatch(form, /checked/, 'nothing is ticked for the founder');
      const csrf = /name="csrf" value="([^"]+)"/.exec(form)[1];
      const post = (fields) => fetch(`${base}/c/${token}/claim`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
      assert.equal((await post({ csrf: 'forged', name: 'Asha', role: 'Director', email: 'asha@vezras.in' })).status, 403);
      const missingNumber = await post([['csrf', csrf], ['name', 'Asha Verma'], ['role', 'Director'], ['email', 'asha@vezras.in'], ['consent', 'whatsapp_reminders']]);
      assert.equal(missingNumber.status, 400);
      const ok = await post([['csrf', csrf], ['name', 'Asha Verma'], ['role', 'Director'], ['email', 'asha@vezras.in'], ['whatsapp', '98765 43210'],
        ['consent', 'email_reminders'], ['consent', 'whatsapp_reminders']]);
      const thanks = await ok.text();
      assert.equal(ok.status, 200);
      assert.match(thanks, /https:\/\/app\.solutionai\.in\/signup/);
      const consents = await db.collection('consents').find({}).sort({ seq: 1 }).toArray();
      assert.deepEqual(consents.map((c) => [c.channel, c.purpose, c.action]), [['email', 'deadline_reminders', 'grant'], ['whatsapp', 'deadline_reminders', 'grant']]);
      assert.equal(consents[0].wording, "Email me reminders of Vezras Technologies Private Limited's filing deadlines.");
      assert.equal(consents[1].contact.address, '+919876543210');
      assert.match(consents[0].proof.page_token, /^[0-9a-f]{64}$/, 'the proof holds a reference, not the link');
      const person = await db.collection('people').findOne({ company_ids: CID });
      assert.equal(person.contacts.find((c) => c.channel === 'email').legal_basis, 'consent');
      assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'claimed');
      assert.equal((await db.collection('messages').findOne({ _id: msg._id })).status, 'cancelled', 'the cold draft is withdrawn');
      assert.ok(await db.collection('jobs').findOne({ type: JOB_WA_CONFIRM }), 'the WhatsApp confirmation is queued');
      // a double tap: the same claim posted twice at once is recorded once
      const again = [['csrf', csrf], ['name', 'Asha Verma'], ['role', 'Director'], ['email', 'asha@vezras.in'], ['whatsapp', '98765 43210'],
        ['consent', 'email_reminders'], ['consent', 'whatsapp_reminders']];
      const both = await Promise.all([post(again), post(again)]);
      assert.deepEqual(both.map((r) => r.status), [200, 200]);
      assert.equal(await db.collection('people').countDocuments({ company_ids: CID }), 1);
      assert.equal(await db.collection('consents').countDocuments(), 2, 'the same agreement in the same words is not recorded again');
      assert.equal(await db.collection('jobs').countDocuments({ type: JOB_WA_CONFIRM }), 1);
      const verified = await new ConsentLedger(db, { secret: TEST_SECRET }).verify();
      assert.equal(verified.ok, true);
    } finally {
      srv.close();
    }
  });

  test('one-click unsubscribe suppresses the address at once and closes the lead', async () => {
    const { o, cfg } = setup();
    await serve(o, cfg);
    try {
      const msg = await draftAndApprove(o);
      await o.handlers[JOB_SEND](await claimJob(o, JOB_SEND));
      const token = await o.tokens.issue({ purpose: 'unsubscribe', companyId: CID, messageId: msg._id });
      // an unsubscribe link outlives the page link: an old email's link still works
      const life = async (purpose) => {
        const t = await db.collection('page_tokens').find({ purpose }).sort({ created_at: -1 }).limit(1).next();
        return Math.round((t.expires_at - t.created_at) / 86_400_000);
      };
      assert.equal(await life('unsubscribe'), 730);
      await o.tokens.issue({ purpose: 'company_page', companyId: CID });
      assert.equal(await life('company_page'), 120);
      const page = await (await fetch(`${base}/u/${token}`)).text();
      assert.match(page, /i•••@vezras\.in/, 'the address is masked on the page');
      assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), false, 'opening the link changes nothing');
      const r = await fetch(`${base}/u/${token}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
      assert.equal(r.status, 200);
      assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), true);
      assert.equal((await db.collection('leads').findOne({ company_id: CID })).stage, 'closed');
      assert.equal(await db.collection('activities').countDocuments({ type: 'unsubscribed' }), 1);
    } finally {
      srv.close();
    }
  });

  test('a one-click unsubscribe posted as multipart/form-data (RFC 8058\'s own example) is honoured too', async () => {
    const { o, cfg } = setup();
    await serve(o, cfg);
    try {
      const msg = await draftAndApprove(o);
      await o.handlers[JOB_SEND](await claimJob(o, JOB_SEND));
      const token = await o.tokens.issue({ purpose: 'unsubscribe', companyId: CID, messageId: msg._id });
      const boundary = '----le8058';
      const body = `--${boundary}\r\nContent-Disposition: form-data; name="List-Unsubscribe"\r\n\r\nOne-Click\r\n--${boundary}--\r\n`;
      const r = await fetch(`${base}/u/${token}`, { method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, body });
      assert.equal(r.status, 200);
      assert.equal(await o.suppression.isSuppressed({ email: 'info@vezras.in' }), true);
      const junk = await fetch(`${base}/u/${token}`, { method: 'POST', headers: { 'content-type': 'multipart/form-data; boundary=x' }, body: 'not multipart at all' });
      assert.equal(junk.status, 403, 'a broken multipart body is not a one-click request');
    } finally {
      srv.close();
    }
  });
});

describe('the AI drafter', () => {
  const gateway = (answers) => {
    const calls = [];
    const fetchFn = async (url, init) => {
      calls.push(JSON.parse(init.body));
      const content = answers.shift();
      return { ok: true, json: async () => ({ model: 'strong-1', choices: [{ message: { content } }], usage: { prompt_tokens: 900, completion_tokens: 300 } }) };
    };
    return { calls, fetchFn };
  };

  test('an AI draft that passes the check is used, and its cost is logged and counted', async () => {
    const { o: probe } = setup();
    const { pack } = buildEvidencePack(company(), leadDoc(), probe.cfg, { asOf: '2026-11-20' });
    const good = templateDraft(pack, { kind: 'first_touch', language: 'en', sender: { name: 'Gourav B', title: 'Founder office' }, org: probe.org });
    const review = JSON.stringify({ facts_only: true, about_them: true, no_false_claims: true, polite: true, one_next_step: true, note: 'Reads well.' });
    const { calls, fetchFn } = gateway([JSON.stringify({ subject: good.subject, body: good.body.replace('Congratulations on', 'Many congratulations on') }), review]);
    const { o } = setup({ LLM_GATEWAY_URL: 'https://llm.example.in/v1', LLM_GATEWAY_KEY: 'k' }, { fetch: fetchFn });
    await planOutreach(o, { month: '2026-11' });
    const r = await o.handlers[JOB_DRAFT](await claimJob(o, JOB_DRAFT));
    assert.equal(r.drafter, 'ai');
    assert.equal(calls[0].model, 'strong');
    assert.match(calls[0].messages[0].content, /Use only the facts in the evidence pack/);
    assert.equal(calls[1].model, 'small', 'the AI review uses the small model');
    const msg = await db.collection('messages').findOne({});
    assert.deepEqual(msg.qc.ai_review, { facts_only: true, about_them: true, no_false_claims: true, polite: true, one_next_step: true, note: 'Reads well.', model: 'strong-1', advisory: true });
    const logged = await db.collection('llm_calls').find({}).sort({ _id: 1 }).toArray();
    assert.deepEqual(logged.map((c) => c.task), ['draft', 'quality_check']);
    assert.ok(logged.every((c) => c.input_tokens === 900 && c.cost_inr > 0));
    assert.equal((await db.collection('usage').findOne({ meter: 'llm_paise' })).count, logged.reduce((n, c) => n + Math.ceil(c.cost_inr * 100), 0));
  });

  test('a Hindi draft gets room to finish; an answer cut off at the limit is paid for, logged and not tried again', async () => {
    const cfg = loadConfig({ CONTACT_KEY_SECRET: TEST_SECRET });
    const sent = [];
    let finish = 'stop';
    const fetchFn = async (url, init) => {
      sent.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ model: 'strong-1', choices: [{ message: { content: '{"subject": "x", "bo' }, finish_reason: finish }], usage: { prompt_tokens: 500, completion_tokens: 2400 } }) };
    };
    const llm = new LlmGateway(db, { url: 'https://llm.example.in/v1', key: 'k', cfg: cfg.llm, caps: { monthly: { llm_spend_inr: 500 } }, fetch: fetchFn, clock });
    const messages = [{ role: 'user', content: 'नमस्ते' }];
    await llm.chat({ task: 'draft', messages, language: 'hi' });
    await llm.chat({ task: 'draft', messages, language: 'en' });
    assert.deepEqual(sent.map((b) => b.max_tokens), [cfg.llm.tasks.draft.max_output_tokens_by_language.hi, cfg.llm.tasks.draft.max_output_tokens]);
    finish = 'length';
    await assert.rejects(llm.chat({ task: 'draft', messages, language: 'hi' }), (err) => err instanceof LlmUnavailable && /cut off at 2400 tokens/.test(err.message));
    const last = await db.collection('llm_calls').find({}).sort({ _id: -1 }).limit(1).next();
    assert.deepEqual([last.ok, last.output_tokens, last.cost_inr > 0], [false, 2400, true], 'a cut-off answer still cost money');
  });

  test('an AI draft that keeps failing the check gives way to the template; a spent cap calls nothing', async () => {
    const invented = JSON.stringify({ subject: 'Vezras Technologies Private Limited: dates', body: 'Hello Vezras Technologies Private Limited team, pay ₹9,999 by 1 December 2026. {{page_url}} unsubscribe {{unsubscribe_url}}' });
    const { calls, fetchFn } = gateway([invented, invented, 'not json']);
    const { o } = setup({ LLM_GATEWAY_URL: 'https://llm.example.in/v1', LLM_GATEWAY_KEY: 'k' }, { fetch: fetchFn });
    await planOutreach(o, { month: '2026-11' });
    const r = await o.handlers[JOB_DRAFT](await claimJob(o, JOB_DRAFT));
    assert.equal(r.drafter, 'template');
    assert.equal(calls.length, 3, 'two drafts, then the review of the template draft');
    assert.match(calls[1].messages[1].content, /your_last_draft_failed_these_checks/);
    const msg = await db.collection('messages').findOne({});
    assert.equal(msg.status, 'awaiting_approval');
    assert.equal(msg.draft.tries.length, 3);
    assert.equal(msg.qc.ai_review, undefined, 'an unreadable review is left out, never guessed');

    await db.collection('messages').deleteMany({});
    await db.collection('jobs').deleteMany({});
    await db.collection('usage').updateOne({ _id: 'llm_paise:2026-11' }, { $set: { meter: 'llm_paise', period: '2026-11', count: 40_000, cap: 40_000, updated_at: new Date(now) } }, { upsert: true });
    const before = calls.length;
    await planOutreach(o, { month: '2026-11' });
    assert.equal((await o.handlers[JOB_DRAFT](await claimJob(o, JOB_DRAFT))).drafter, 'template');
    assert.equal(calls.length, before, 'no call once the month\'s cap would be passed');
  });
});

describe('reminders for founders who asked for them', () => {
  test('a reminder 7 days before a confirmed deadline, only with consent, inside WhatsApp hours, only with an approved template', async () => {
    const sentTo = [];
    const fetchFn = async (url, init) => {
      sentTo.push({ url, body: JSON.parse(init.body) });
      return { ok: true, json: async () => ({ messages: [{ id: 'wamid.1' }] }) };
    };
    const { o } = setup({ WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_TOKEN: 't' }, { fetch: fetchFn });
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { stage: 'claimed', 'needs.deadlines.1.due': '2026-11-27' } });
    const person = (await db.collection('people').insertOne({ name: 'Asha Verma', company_ids: [CID], created_at: new Date(now), updated_at: new Date(now),
      contacts: [{ channel: 'whatsapp', address: '+919876543210', source: 'company_page_claim', legal_basis: 'consent', verified: false }] })).insertedId;
    assert.equal((await planReminders(o)).queued, 0, 'no consent in the ledger yet');
    await o.ledger.grant({ subject: { type: 'person', id: String(person) }, channel: 'whatsapp', purpose: 'deadline_reminders', address: '+919876543210',
      wording: 'Send me WhatsApp reminders.', wordingVersion: 'claim-v1', capturedVia: 'company_page_claim' });
    assert.equal((await planReminders(o)).queued, 1);
    const job = await o.queue.claim('w', { types: [JOB_REMINDER] });
    await assert.rejects(o.handlers[JOB_REMINDER](job), (e) => e instanceof DeferError && /not approved/.test(e.message));
    await db.collection('channel_templates').insertOne({ _id: 'whatsapp:filing_deadline_reminder:en', channel: 'whatsapp', name: 'filing_deadline_reminder',
      language: 'en', category: 'UTILITY', status: 'APPROVED', quality: 'GREEN', meta_id: '1', synced_at: new Date(now) });
    at('2026-11-20T17:00:00Z');                      // 22:30 IST
    await assert.rejects(o.handlers[JOB_REMINDER](job), (e) => e instanceof DeferError && e.until.toISOString() === '2026-11-21T03:30:00.000Z');
    at(NOW);
    assert.deepEqual(await o.handlers[JOB_REMINDER](job), { status: 'sent' });
    assert.equal(sentTo[0].body.to, '919876543210');
    assert.equal(sentTo[0].body.template.name, 'filing_deadline_reminder');
    assert.deepEqual(sentTo[0].body.template.components[0].parameters.map((p) => p.text),
      ['Vezras Technologies Private Limited', 'File the declaration for commencement of business (INC-20A)', '27 November 2026']);
    assert.equal((await db.collection('usage').findOne({ meter: 'whatsapp_paise' })).count, 15);
    // a re-run of the same job (a worker died after sending, a lost lock) never sends again
    assert.deepEqual(await o.handlers[JOB_REMINDER](job), { status: 'sent', note: 'sent by an earlier run of this job' });
    await db.collection('activities').deleteOne({ idem_key: `sent:${job.idem_key}` });    // as if the run stopped before recording it
    assert.match((await o.handlers[JOB_REMINDER](job)).skipped, /earlier run started sending/);
    assert.equal(sentTo.length, 1, 'one WhatsApp message, however often the job runs');
    await o.ledger.withdraw({ subject: { type: 'person', id: String(person) }, channel: 'whatsapp', purpose: 'deadline_reminders', address: '+919876543210',
      wording: 'STOP', wordingVersion: 'whatsapp-stop', capturedVia: 'whatsapp_reply' });
    assert.deepEqual(await o.handlers[JOB_REMINDER](job), { skipped: 'consent is not (or no longer) granted' });
  });

  test('a founder who agreed on the Hindi page gets the Hindi template once Meta approves it, English until then', async () => {
    const sentTo = [];
    const fetchFn = async (url, init) => {
      sentTo.push(JSON.parse(init.body));
      return { ok: true, json: async () => ({ messages: [{ id: `wamid.${sentTo.length}` }] }) };
    };
    const { o } = setup({ WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_TOKEN: 't' }, { fetch: fetchFn });
    await db.collection('leads').updateOne({ company_id: CID }, { $set: { stage: 'claimed', 'needs.deadlines.1.due': '2026-11-27' } });
    const person = (await db.collection('people').insertOne({ name: 'Asha Verma', company_ids: [CID], created_at: new Date(now), updated_at: new Date(now),
      contacts: [{ channel: 'whatsapp', address: '+919876543210', source: 'company_page_claim', legal_basis: 'consent', verified: false }] })).insertedId;
    await o.ledger.grant({ subject: { type: 'person', id: String(person) }, channel: 'whatsapp', purpose: 'deadline_reminders', address: '+919876543210',
      wording: 'मुझे WhatsApp पर रिमाइंडर भेजें।', wordingVersion: 'claim-v1-hi', capturedVia: 'company_page_claim', proof: { language: 'hi' } });
    for (const language of ['en', 'hi']) {
      await db.collection('channel_templates').insertOne({ _id: `whatsapp:filing_deadline_reminder:${language}`, channel: 'whatsapp', name: 'filing_deadline_reminder',
        language, category: 'UTILITY', status: language === 'en' ? 'APPROVED' : 'PENDING', quality: 'GREEN', meta_id: language, synced_at: new Date(now) });
    }
    assert.equal((await planReminders(o)).queued, 1);
    const job = await o.queue.claim('w', { types: [JOB_REMINDER] });
    assert.deepEqual(await o.handlers[JOB_REMINDER](job), { status: 'sent' }, 'the Hindi template is not approved yet: English, not a wait');
    assert.equal(sentTo[0].template.language.code, 'en');
    // Meta approves the Hindi one: the next reminder uses it, with the date in Hindi
    await db.collection('channel_templates').updateOne({ _id: 'whatsapp:filing_deadline_reminder:hi' }, { $set: { status: 'APPROVED' } });
    await db.collection('activities').deleteMany({});
    await db.collection('jobs').updateOne({ _id: job._id }, { $unset: { send_started_at: '' } });
    assert.deepEqual(await o.handlers[JOB_REMINDER](job), { status: 'sent' });
    assert.equal(sentTo[1].template.language.code, 'hi');
    assert.equal(sentTo[1].template.components[0].parameters[2].text, '27 नवंबर 2026');
    assert.equal((await db.collection('activities').findOne({ type: 'sent' })).data.language, 'hi');
  });
});

describe('the approval queue over HTTP', () => {
  test('reviewers decide, viewers only read, a failing edit is refused, and every decision is logged', async () => {
    const { o } = setup();
    const msg = await draftAndApprove(o, { approve: false });
    const users = Object.fromEntries(['viewer', 'reviewer'].map((role) => [role, newUser(`${role}@solutionai.in`, role)]));
    const auth = new Auth({ users: Object.values(users).map((u) => { const [email, role, hash] = u.entry.split(','); return { email, role, hash, epoch: 0 }; }),
      secret: 's'.repeat(40) });
    const srv = createAdminServer({ db, auth, clock, log: { error() {} }, outreach: { queue: o.queue, cfg: o.cfg, org: o.org, suppression: o.suppression } });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${srv.address().port}`;
    const call = (role, pathname, body) => fetch(`${base}${pathname}`, { method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${users[role].token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    try {
      const list = await (await call('viewer', '/api/approvals')).json();
      assert.equal(list.waiting.length, 1);
      assert.equal(list.waiting[0].recipient.address, 'info@vezras.in', 'a role address is company-level and shown');
      assert.equal((await call('viewer', `/api/approvals/${msg._id}`, { decision: 'approve' })).status, 403);
      const refused = await call('reviewer', `/api/approvals/${msg._id}`, { decision: 'approve', subject: msg.draft.subject, body: `${msg.draft.body}\nPay ₹9,999 now.` });
      assert.equal(refused.status, 422);
      assert.equal((await call('reviewer', `/api/approvals/${msg._id}`, { decision: 'approve', body: `${msg.draft.body}\nPay ₹9,999 now.` })).status, 422, 'the body alone is checked too');
      assert.equal((await call('reviewer', `/api/approvals/${msg._id}`, { decision: 'approve', body: 5 })).status, 400);
      // a portal sends only what the person changed: it is used, and the rest stays as drafted
      const body = msg.draft.body.replace('Shall we check both for', 'Would you like us to check both for');
      const ok = await call('reviewer', `/api/approvals/${msg._id}`, { decision: 'approve', body });
      assert.deepEqual(await ok.json(), { saved: true, queued: true });
      const saved = await db.collection('messages').findOne({ _id: msg._id });
      assert.deepEqual([saved.draft.body, saved.draft.subject, saved.approval.edited], [body, msg.draft.subject, true]);
      assert.equal((await call('reviewer', `/api/approvals/${msg._id}`, { decision: 'approve' })).status, 400, 'decided once');
      assert.equal(await db.collection('audit_log').countDocuments({ action: 'approval_decision', actor: 'reviewer@solutionai.in' }), 1);
      const page = await (await call('reviewer', `/admin/approvals/${msg._id}`)).text();
      assert.match(page, /Approved/);
      assert.match(page, /<dt>The business<\/dt><dd>software and IT services/);
      assert.match(page, /S1: UP prototype grant \(Check required\).*official source/);
      assert.doesNotMatch(page, /Deadlines it may mention/, 'the email mentions none');
      // the company's own page says what an email would offer it, and why
      const detail = await (await call('viewer', `/api/companies/${CID}`)).json();
      assert.deepEqual(detail.fits.offers.filter((x) => x.first_email).map((x) => x.scheme_id), msg.evidence.pack.schemes.map((x) => x.id));
      assert.match(await (await call('viewer', `/admin/companies/${CID}`)).text(), /What we could offer[\s\S]*registered with activity code 62099/i);
    } finally {
      srv.close();
    }
  });
});

after(() => { try { rmSync(outbox, { recursive: true, force: true }); } catch { /* temp folder */ } });
