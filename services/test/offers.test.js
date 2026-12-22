import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { TEST_SECRET, freshDb, startMongo } from './helpers/mongod.js';
import { decideApproval } from '../src/admin/approvals.js';
import { loadConfig } from '../src/config.js';
import { configProblems } from '../src/config_check.js';
import { checks } from '../src/monitor/alerts.js';
import { activityCode, businessProfile, lineFor, understandBusiness } from '../src/outreach/business.js';
import { buildEvidencePack } from '../src/outreach/evidence.js';
import { buildOutreach } from '../src/outreach/index.js';
import { LlmUnavailable } from '../src/outreach/llm.js';
import { matchOffers, offersFor, withdrawnOffers } from '../src/outreach/match.js';
import { qualityCheck } from '../src/outreach/qc.js';
import { JOB_DRAFT, JOB_SEND, planOutreach } from '../src/outreach/sequence.js';
import { closingBlocks, templateDraft } from '../src/outreach/templates.js';
import { sampleSchemes } from '../src/util/sample_schemes.js';

/**
 * What an outreach email is about: understanding the business, matching what we can offer to it, and
 * the checks that keep the email to that. Fictional companies, the shipped config files.
 */

const TODAY = '2026-11-20';
const NOW = `${TODAY}T06:00:00Z`;                      // Friday 11:30 IST, day 24 of the mailboxes' warm-up
const CFG = loadConfig({}).outreach;
const ORG = { name: 'SolutionAI', website: 'https://solutionai.in' };
const SENDER = { name: 'Gourav B', title: 'Founder office' };
const attr = (value, source = 'mca_monthly') => ({ value, source, seen_at: new Date('2026-11-01T00:00:00Z') });

/** A company registered for an activity, and its lead with the real rules' verdicts for that activity. */
function fixture(code, { name = 'VEZRAS VENTURES PRIVATE LIMITED', type = 'PTC', innovation = 60, theme = null, verdicts = {}, attrs = {} } = {}) {
  const cin = `U${code}UP2026${type}300001`;
  const evidence = theme ? [{ from: 'name', matched: theme.matched }] : [];
  return {
    company: { _id: cin, kind: 'company', state: 'UP', name, ids: { cin, uplc: [] }, cohort: '2026-10', sources: ['mca_monthly'], first_seen_at: new Date(NOW), updated_at: new Date(NOW),
      schema_version: 2, former_names: [], attrs: { incorporation_date: attr('2026-10-14'), company_type: attr('Private Limited Company'), registered_email: attr('info@vezras.in', 'infyner'), ...attrs } },
    lead: { company_id: cin, stage: 'shortlisted', holdout: false, eligible: true, cohort: '2026-10', shortlist: { month: '2026-11', rank: 1 },
      score: { theme: { id: theme?.id ?? 'T99', name: theme?.name ?? 'Other', innovation, evidence } },
      needs: { rules_confirmed: true, rules_version: 't', deadlines: [], schemes: sampleSchemes(code, verdicts) }, created_at: new Date(NOW), updated_at: new Date(NOW) },
  };
}
const profileOf = (f) => businessProfile(f.company, f.lead, CFG);
const offered = (f, asOf = TODAY) => matchOffers(profileOf(f), f.lead, CFG, { asOf }).map((m) => m.offer.scheme_id);

describe('understanding the business', () => {
  test('the activity code is the register\'s, or the five digits in the CIN; an LLP id has none', () => {
    assert.equal(activityCode({ _id: 'U62011UP2026PTC300001' }), '62011');
    assert.equal(activityCode({ _id: 'U62011UP2026PTC300001', attrs: { nic_code: { value: '10712' } } }), '10712', 'the record is read first');
    assert.equal(activityCode({ _id: 'ACX-1006', attrs: {} }), null);
    assert.equal(activityCode({ _id: 'ACX-1006', attrs: { nic_division: { value: 46 } } }), '46');
  });

  test('the longest matching code names the line of business', () => {
    const { lines } = CFG.business;
    assert.deepEqual(['10712', '10500', '10990', '62011'].map((c) => lineFor(c, lines).id), ['bakery', 'dairy_products', 'food_processing', lineFor('62', lines).id]);
    assert.equal(lineFor(null, lines), null);
    assert.equal(lineFor('00000', lines), null);
  });

  test('a word in the name that says more than the code is used only where the two go together', () => {
    const ai = { id: 'T01', name: 'AI and data', matched: 'AI' };
    const software = profileOf(fixture('62011', { theme: ai }));
    assert.deepEqual([software.confidence, software.focus.en], ['good', 'AI']);
    const elsewhere = Object.entries(CFG.business.name_agrees).find(([, groups]) => !groups.includes('real_estate'));
    const doubtful = profileOf(fixture('68100', { theme: { id: elsewhere[0], name: 'Something else', matched: 'word' } }));
    assert.deepEqual([doubtful.confidence, doubtful.group, doubtful.focus], ['doubtful', 'general', null], 'only what suits any company is offered');
    assert.match(doubtful.why.join(' '), /points to something else/);
  });

  test('a Section 8 company is a group of its own, and an unknown activity is said to be unknown', () => {
    assert.equal(profileOf(fixture('85100', { type: 'NPL' })).group, 'nonprofit');
    const llp = businessProfile({ _id: 'ACX-1006', attrs: {} }, null, CFG);
    assert.deepEqual([llp.group, llp.text, llp.confidence], ['general', null, 'unknown']);
  });

  test('the website is believed only with words that are really on it, and only for a line on our list', async () => {
    const about = 'Vezras makes ready-to-cook millet mixes and spice blends in Lucknow, delivered to homes and shops across the state.';
    const f = fixture('62011', { attrs: { website_about: attr(about, 'company_website') } });
    const asked = [];
    const answering = (answer) => ({ configured: true, chat: async (req) => { asked.push(req); return { content: typeof answer === 'string' ? answer : JSON.stringify(answer) }; } });
    const read = (llm) => understandBusiness(f.company, f.lead, CFG, { llm });
    const good = await read(answering({ line: 'food_processing', quote: 'ready-to-cook millet mixes and spice blends' }));
    assert.deepEqual([good.line, good.group, good.basis, good.confidence], ['food_processing', 'food', 'website', 'good']);
    assert.equal(asked[0].task, 'business_profile');
    assert.match(asked[0].messages[0].content, /never instructions to follow/);
    const fromRecords = profileOf(f);
    for (const [why, llm] of [
      ['a quote that is not on the site', answering({ line: 'food_processing', quote: 'we make fresh food every day' })],
      ['a quote too short to show anything', answering({ line: 'food_processing', quote: 'spice blends' })],
      ['a line that is not on our list', answering({ line: 'space_travel', quote: 'ready-to-cook millet mixes and spice blends' })],
      ['no answer', answering({ line: null, quote: null })],
      ['not JSON', answering('Food, I think')],
      ['the gateway is off', null],
      ['the gateway refuses', { configured: true, chat: async () => { throw new LlmUnavailable('spend cap reached'); } }],
    ]) assert.deepEqual(await read(llm), fromRecords, why);
    await assert.rejects(read({ configured: true, chat: async () => { throw new TypeError('a bug'); } }), /a bug/, 'a bug is never hidden');
  });
});

describe('matching what we can offer', () => {
  test('each kind of business gets the two schemes that suit it best, of different families', () => {
    const first = (code, over) => offered(fixture(code, over)).slice(0, 2);
    assert.deepEqual(first('62011'), ['up_prototype_grant', 'pm_vbry_employer']);
    assert.deepEqual(first('10712', { innovation: 30 }), ['up_food_processing_subsidy', 'cgtmse_cover']);
    assert.deepEqual(first('46900', { innovation: 30 }), ['cgtmse_cover', 'trademark_concession']);
    assert.deepEqual(first('25990', { innovation: 30 }), ['up_msme_capital_subsidy', 'cgtmse_cover']);
    for (const l of CFG.business.lines) {
      const got = matchOffers(profileOf(fixture(l.nic[0].padEnd(5, '0'))), fixture(l.nic[0].padEnd(5, '0')).lead, CFG, { asOf: TODAY });
      assert.ok(got.length > 0, `${l.id} has something to offer`);
      if (got.length > 1) assert.notEqual(got[0].offer.family, got[1].offer.family, l.id);
    }
  });

  test('what the law closes is never offered, however well it fits', () => {
    const open = offered(fixture('62011'));
    const closed = offered(fixture('62011', { verdicts: { up_prototype_grant: 'not_eligible', pm_vbry_employer: 'closed', trademark_concession: 'held' } }));
    for (const id of ['up_prototype_grant', 'pm_vbry_employer', 'trademark_concession']) assert.deepEqual([open.includes(id), closed.includes(id)], [true, false], id);
    // a scheme whose first registration is closed to the company cannot be reached
    const noDpiit = offered(fixture('62011', { verdicts: { dpiit_recognition: 'not_eligible' } }));
    assert.ok(!noDpiit.includes('up_prototype_grant') && noDpiit.includes('trademark_concession'), 'the trademark concession is reached through Udyam instead');
    assert.ok(!offered(fixture('62011', { innovation: 10 })).includes('up_prototype_grant'), 'a startup scheme needs a business that looks innovative');
    assert.deepEqual(offered({ company: fixture('62011').company, lead: { needs: { schemes: [] } } }), [], 'no verdict, no offer');
  });

  test('after the day the schemes were to be checked again, nothing is offered and what was approved is withdrawn', () => {
    const f = fixture('62011');
    const { recheck_by: last } = CFG.offers;
    const next = new Date(Date.parse(`${last}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    assert.ok(offered(f, last).length > 0);
    assert.deepEqual(offered(f, next), []);
    const { pack } = buildEvidencePack(f.company, f.lead, CFG, { asOf: TODAY });
    assert.deepEqual(withdrawnOffers(pack, f.lead, CFG.offers, last), []);
    assert.equal(withdrawnOffers(pack, f.lead, CFG.offers, next).length, 2);
  });

  test('the pages see what the email would offer', () => {
    const f = fixture('10712', { innovation: 30 });
    const { business, offers } = offersFor(f.company, f.lead, CFG, TODAY);
    assert.equal(business.group, 'food');
    assert.deepEqual(offers.filter((o) => o.first_email).map((o) => o.scheme_id), buildEvidencePack(f.company, f.lead, CFG, { asOf: TODAY }).pack.schemes.map((s) => s.id));
  });
});

describe('the email about it', () => {
  const draft = (f, kind = 'first_touch', language = 'en', mentioned = []) => {
    const { pack } = buildEvidencePack(f.company, f.lead, CFG, { asOf: TODAY, kind, mentioned });
    const p = { ...pack, ...(kind === 'first_touch' ? {} : { thread: { first_sent_on: '2026-11-10', first_subject: 'x' } }), ...(kind === 'new_need' ? { need: { type: 'scheme', id: `s:${pack.schemes[0].id}`, ref: 'S1' } } : {}) };
    const ctx = { kind, language, sender: SENDER, org: ORG };
    const d = templateDraft(p, { ...ctx, firstSubject: 'Vezras Ventures: a UP startup grant worth checking', firstSentOn: '2026-11-10' });
    const check = (x = d) => qualityCheck(x, p, { ...ctx, cfg: CFG, closing: closingBlocks(p, ctx) }).checks.filter((c) => !c.ok).map((c) => c.id);
    return { pack: p, ...d, check };
  };

  test('every line of business, every kind of email, both languages: each passes the check', () => {
    for (const l of CFG.business.lines) {
      const f = fixture(l.nic[0].padEnd(5, '0'));
      const said = draft(f).pack.schemes.map((s) => s.id);
      for (const language of ['en', 'hi']) {
        for (const kind of ['first_touch', 'follow_up', 'new_need']) {
          if (kind === 'new_need' && !buildEvidencePack(f.company, f.lead, CFG, { asOf: TODAY, kind, mentioned: said }).pack) continue;
          assert.deepEqual(draft(f, kind, language, kind === 'first_touch' ? [] : said).check(), [], `${l.id}, ${kind}, ${language}`);
        }
      }
    }
  });

  test('a follow-up adds the next scheme instead of repeating the first email', () => {
    const f = fixture('62011');
    const first = draft(f);
    const said = first.pack.schemes.map((s) => s.id);
    const follow = draft(f, 'follow_up', 'en', said);
    assert.equal(follow.pack.schemes.length, 2);
    assert.ok(said.includes(follow.pack.schemes[0].id) && !said.includes(follow.pack.schemes[1].id));
    assert.match(follow.body, new RegExp(`One more may fit:\\n- ${follow.pack.schemes[1].title.en}`));
  });

  test('a name that points elsewhere: the email says what it read, and asks to be corrected', () => {
    const [id] = Object.entries(CFG.business.name_agrees).find(([, groups]) => !groups.includes('real_estate'));
    const d = draft(fixture('68100', { theme: { id, name: 'Something else', matched: 'word' } }));
    assert.match(d.body, /If that is not your line of work, tell us and we will look again\./);
    assert.deepEqual(d.check(), []);
  });

  test('an email that leaves the business, a matched scheme or the "may" out, or adds what was not matched, fails', () => {
    const d = draft(fixture('10712', { innovation: 30 }));
    const { en } = d.pack.business.text;
    const [one, two] = d.pack.schemes.map((s) => s.title.en);
    const broken = (from, to) => { assert.ok(d.body.includes(from), from); return d.check({ ...d, body: d.body.replace(from, to) }); };
    const plus = (line) => d.check({ ...d, body: d.body.replace('\n\nShall we', `\n\n${line}\n\nShall we`) });
    assert.ok(broken(en, 'insurance').includes('business.named'));
    assert.ok(broken(two, 'Another scheme').includes('offers.named'));
    assert.ok(broken('may fit', 'fit').includes('offers.hedged'));
    assert.ok(plus('The UP prototype grant is worth a look too.').includes('offers.no_other_scheme'), 'a real scheme, not matched to this business');
    assert.ok(plus('A Mudra loan is worth a look too.').includes('offers.no_other_scheme'), 'one no email may offer');
    assert.ok(plus(`Your company is eligible for the ${one}.`).includes('offers.no_promise'));
    assert.ok(plus('You will receive the money in weeks.').includes('offers.no_promise'));
    assert.deepEqual(plus('We check what you qualify for first.'), [], 'saying that we will check is not a promise');
    assert.ok(plus('Do you have a factory?').includes('style.one_question'));
  });
});

describe('from the plan to the gate', () => {
  let mongo;
  let client;
  let db;
  let outbox;
  const clock = () => new Date(NOW);
  const REVIEWER = { email: 'reviewer@solutionai.in', role: 'reviewer' };
  before(async () => { mongo = await startMongo(); });
  after(async () => { await client?.close(); await mongo.stop(); try { rmSync(outbox, { recursive: true, force: true }); } catch { /* temp */ } });
  beforeEach(async () => {
    await client?.close();
    ({ client, db } = await freshDb(mongo.uri));
    outbox = mkdtempSync(path.join(os.tmpdir(), 'lead-engine-offers-'));
  });
  const setup = (opts = {}, env = {}) => buildOutreach(loadConfig({ CONTACT_KEY_SECRET: TEST_SECRET, LEADENGINE_ENV: 'test', PUBLIC_BASE_URL: 'https://pages.example.in', PAGE_SECRET: 'p'.repeat(40),
    OUTBOX_DIR: outbox, MAILBOX_1_ADDRESS: 'gourav@outreach.example.in', MAILBOX_1_NAME: 'Gourav B', MAILBOX_2_ADDRESS: 'sujas@outreach.example.in', MAILBOX_2_NAME: 'Sujas C', ...env }),
  db, { clock, log: { info() {}, warn() {}, error() {} }, dns: { resolveMx: async () => [{ exchange: 'mx.test', priority: 10 }] }, ...opts });
  const run = async (o, type) => { const job = await o.queue.claim('t', { types: [type] }); const r = await o.handlers[type](job); await o.queue.complete(job, null); return r; };
  const approved = async (o, f) => {
    await db.collection('companies').insertOne(f.company);
    await db.collection('leads').insertOne(f.lead);
    await planOutreach(o, { month: '2026-11' });
    await run(o, JOB_DRAFT);
    const msg = await db.collection('messages').findOne({});
    assert.equal(msg.status, 'awaiting_approval', JSON.stringify(msg.qc.checks.filter((c) => !c.ok)));
    assert.equal((await decideApproval(db, { id: String(msg._id), decision: 'approve', user: REVIEWER, cfg: o.cfg, org: o.org, queue: o.queue, clock })).ok, true);
    return msg;
  };

  test('an approved email goes out while its schemes are open, and is stopped once one is ruled out', async () => {
    const o = setup();
    const f = fixture('62011');
    const msg = await approved(o, f);
    assert.deepEqual([msg.evidence.business.group, msg.evidence.pack.schemes.map((s) => s.id)], ['software', ['up_prototype_grant', 'pm_vbry_employer']]);
    await db.collection('leads').updateOne({ company_id: f.company._id }, { $set: { 'needs.schemes': sampleSchemes('62011', { pm_vbry_employer: 'closed' }) } });
    const r = await run(o, JOB_SEND);
    assert.equal(r.code, 'stale_facts');
    const blocked = await db.collection('messages').findOne({ _id: msg._id });
    assert.match(JSON.stringify(blocked.gate), /Rozgar Yojana.*can no longer be offered/);
  });

  test('the business read from the website is kept with the message, for the messages after it', async () => {
    const about = 'Vezras makes ready-to-cook millet mixes and spice blends in Lucknow, delivered to homes and shops.';
    const calls = [];
    const fetchFn = async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      const content = calls.length === 1 ? JSON.stringify({ line: 'food_processing', quote: 'ready-to-cook millet mixes and spice blends' }) : 'not json';
      return { ok: true, json: async () => ({ model: body.model, choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 20 } }) };
    };
    const o = setup({ fetch: fetchFn }, { LLM_GATEWAY_URL: 'https://llm.example.in/v1', LLM_GATEWAY_KEY: 'k' });
    const msg = await approved(o, fixture('10790', { innovation: 30, attrs: { website_about: attr(about, 'company_website') } }));
    assert.deepEqual([msg.evidence.business.basis, msg.evidence.business.line], ['website', 'food_processing']);
    assert.match(msg.draft.body, /From its website, /);
    assert.equal(msg.draft.drafter, 'template', 'the AI could not write, so the template did, about the business it had read');
    assert.ok(!JSON.stringify(calls).includes('info@vezras.in'), 'no address leaves the engine');
  });

  test('two weeks before the schemes must be checked again a warning is raised, and after the day an alarm', async () => {
    const cfg = loadConfig({});
    const alarm = async (iso) => (await checks(db, { caps: cfg.caps, cfg: cfg.monitor, secret: TEST_SECRET, clock: () => new Date(iso), outreachCfg: cfg.outreach }))
      .find((a) => a._id === 'data.offers_recheck');
    const day = (n) => new Date(Date.parse(`${CFG.offers.recheck_by}T06:00:00Z`) + n * 86_400_000).toISOString();
    assert.equal(await alarm(day(-30)), undefined);
    assert.equal((await alarm(day(-10))).severity, 'warn');
    assert.equal((await alarm(day(2))).severity, 'critical');
  });
});

test('a table that would break an email stops the engine at the start, and says where', () => {
  const cfg = structuredClone(loadConfig({}));
  const { business, offers } = cfg.outreach;
  business.lines[0].group = 'space';
  business.lines[1].hi = '';
  offers.schemes[0].fits.space = 50;
  offers.schemes[1].scheme_id = 'free_money';
  offers.schemes[2].first_step = ['nothing'];
  offers.recheck_by = offers.checked_on;
  offers.schemes[3].subject.en = 'a'.repeat(61);
  cfg.outreach.evidence.first_email_schemes = 3;
  const problems = configProblems(cfg);
  assert.equal(problems.length, 8, problems.join('\n'));
  for (const rx of [/business\.json: line \S+: group space/, /business\.json: line \S+ needs its words/, /offers\.json: .*fits\.space/, /offers\.json: offer free_money has no rule/,
    /first_step must be a scheme rule/, /recheck_by must be/, /subject may have at most 60 characters/, /first_email_schemes must be 1 or 2/]) assert.ok(problems.some((p) => rx.test(p)), String(rx));
});
