// The public deadline calculator: when it may open, what it answers, and the calendar file. The dates
// are checked here against the law by hand; ingest/tests/test_deadline_parity.py holds the arithmetic
// to the nightly run's.
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { configProblems } from '../src/config_check.js';
import { COMPANY_TYPES, answer, answerFile, calculatorState, readQuestion } from '../src/public/calculator.js';
import { createPublicServer } from '../src/public/server.js';
import { addDays, addMonths, daysBetween, isDay } from '../src/util/deadlines.js';
import { calendarFile } from '../src/util/ics.js';

const cfg = loadConfig({});
const RULES = cfg.deadlineRules;
const TODAY = '2026-12-22';
const NOW = new Date('2026-12-22T06:00:00Z');
const ORG = { name: 'SolutionAI', legal_name: 'SolutionAI Private Limited', website: 'https://solutionai.in' };
const BASE = 'https://pages.example.in';

/** The rules as they will be once a CA has answered every question and signed. */
const answered = (r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'open_for_ca'));
const SIGNED = { ...RULES, confirmed_by: 'CA A. Example (000000)', confirmed_on: '2027-01-04', rules: RULES.rules.map(answered), overrides: RULES.overrides.map(answered) };
const UNSIGNED = { ...RULES, confirmed_by: null, confirmed_on: null };
const ON = { ...cfg.outreach, calculator: { enabled: true, campaign: null } };
const OFF = { ...cfg.outreach, calculator: { enabled: false, campaign: null } };

const type = (id) => COMPANY_TYPES.find((t) => t.id === id);
const ask = (query, today = TODAY) => readQuestion(new URLSearchParams(query), { rules: RULES, today });
const datesOf = (id, date, today = TODAY) => {
  const a = answer({ type: type(id), date }, { rules: RULES, today });
  return Object.fromEntries([...a.ahead, ...a.past, ...a.varies, ...a.depends, ...a.advisory].map((d) => [d.id, d.due]));
};

describe('days and months', () => {
  test('months are counted as the Act counts them, to the end of a shorter month', () => {
    assert.equal(addMonths('2026-10-14', 2), '2026-12-14');
    assert.equal(addMonths('2026-12-31', 2), '2027-02-28');
    assert.equal(addMonths('2027-12-31', 2), '2028-02-29');
    assert.equal(addMonths('2027-03-31', 9), '2027-12-31');
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(daysBetween('2028-02-28', '2028-03-01'), 2);
  });
  test('only a real day is a day', () => {
    for (const good of ['2026-02-28', '2028-02-29']) assert.ok(isDay(good), good);
    for (const bad of ['2026-02-29', '2026-13-01', '2026-1-1', '26-01-01', '', null, undefined, '2026-01-01T00:00', '0000-00-00']) assert.ok(!isDay(bad), String(bad));
  });
});

describe('when it may open', () => {
  test('it needs the switch, both halves of the signature and no open question', () => {
    assert.equal(calculatorState(ON, SIGNED).live, true);
    assert.equal(calculatorState(OFF, SIGNED).live, false, 'switched off');
    assert.equal(calculatorState({}, SIGNED).live, false, 'no switch at all');
    assert.equal(calculatorState(ON, UNSIGNED).live, false, 'unsigned');
    assert.equal(calculatorState({ calculator: { enabled: 'true' } }, SIGNED).live, false, 'only true switches it on');
    for (const half of [{ confirmed_by: null }, { confirmed_by: '  ' }, { confirmed_on: null }, { confirmed_on: 'January' }]) {
      assert.equal(calculatorState(ON, { ...SIGNED, ...half }).live, false, JSON.stringify(half));
    }
    const s = calculatorState(ON, { ...SIGNED, rules: SIGNED.rules.map((r) => (r.id === 'dpt_3' ? { ...r, open_for_ca: 'Is the fine right?' } : r)) });
    assert.deepEqual([s.live, s.open], [false, ['dpt_3']]);
    assert.equal(calculatorState(ON, { ...SIGNED, overrides: [{ ...SIGNED.overrides[0], open_for_ca: 'Which order?' }] }).live, false);
  });
  test('a switch that names no campaign of ours stops the start', () => {
    const bad = { ...cfg, outreach: { ...cfg.outreach, calculator: { enabled: 'yes', campaign: 'nobody' } }, deadlineRules: { ...RULES, covers: {} } };
    assert.deepEqual(configProblems(bad), ['outreach.json: calculator.enabled must be true or false',
      'outreach.json: calculator.campaign names nobody, which is not one of campaigns', 'rules/deadlines.json: covers.incorporated_from must be a YYYY-MM-DD date']);
  });
});

describe('the question', () => {
  test('an empty page is not an error', () => assert.deepEqual([ask('').asked, ask('').ok, ask('').errors], [false, false, {}]));
  test('a full question is accepted, from the first day the rules hold to today', () => {
    for (const date of ['2025-04-01', '2026-10-12', TODAY]) assert.ok(ask({ type: 'private', date }).ok, date);
  });
  test('each mistake is named beside its field', () => {
    assert.deepEqual(Object.keys(ask({ type: '', date: '' }).errors), ['type', 'date']);
    assert.deepEqual(Object.keys(ask({ date: '2026-10-12' }).errors), ['type']);
    assert.match(ask({ type: 'llp', date: '2026-02-30' }).errors.date, /full date/);
    assert.match(ask({ type: 'llp', date: '2026-12-23' }).errors.date, /still to come/);
    assert.match(ask({ type: 'llp', date: '2025-03-31' }).errors.date, /on or after 1 April 2025/);
    assert.ok(ask({ type: '__proto__', date: '2026-10-12' }).errors.type);
  });
});

describe('the answer', () => {
  test('a private company incorporated on 12 October 2026', () => {
    const d = datesOf('private', '2026-10-12');
    assert.equal(d.first_auditor, '2026-11-11');            // 30 days, s.139(6)
    assert.equal(d.share_certificates, '2026-12-12');       // two months, s.56(4)
    assert.equal(d.inc_20a, '2027-04-10');                  // 180 days, s.10A
    assert.equal(d.income_tax_return_company, '2027-10-31'); // tax year ending 31 March 2027
    assert.equal(d.first_agm, '2027-12-31');                // nine months after 31 March 2027, s.96(1)
    assert.equal(d.aoc_4, '2028-01-30');                    // 30 days after it, s.137
    assert.equal(d.annual_return, '2028-02-29');            // 60 days after it, s.92(4), in a leap year
  });
  test('January to March: the company\'s first year runs to the March after, the tax year does not', () => {
    const d = datesOf('private', '2026-02-10');
    assert.equal(d.first_agm, '2027-12-31');
    assert.equal(d.income_tax_return_company, '2026-11-21'); // 31 October 2026, extended by the CBDT
  });
  test('every other type follows its own rules', () => {
    assert.equal(datesOf('opc', '2026-10-12').aoc_4_opc, '2027-09-27');        // 180 days after 31 March, no AGM
    assert.ok(!('first_agm' in datesOf('opc', '2026-10-12')));
    assert.equal(datesOf('producer', '2026-10-12').first_agm_producer, '2027-01-10');   // 90 days, s.378ZA
    const llp = datesOf('llp', '2026-06-10');
    assert.deepEqual([llp.llp_agreement, llp.llp_form_11, llp.llp_form_8, llp.income_tax_return_llp], ['2026-07-10', '2027-05-30', '2027-10-30', '2027-08-31']);
    for (const id of ['public', 'section8']) assert.ok(datesOf(id, '2026-10-12').first_agm, id);
  });
  test('a date that depends on the company is never among the firm ones', () => {
    const a = answer({ type: type('section8'), date: '2026-10-12' }, { rules: RULES, today: TODAY });
    assert.ok(a.depends.some((d) => d.id === 'inc_20a'));
    assert.ok(![...a.ahead, ...a.past].some((d) => d.id === 'inc_20a'));
  });
  test('a filing that is always required is never shown as one that may not apply', () => {
    const of = (id, date) => {
      const a = answer({ type: type(id), date }, { rules: RULES, today: TODAY });
      return { varies: a.varies.map((d) => d.id), depends: a.depends.map((d) => d.id) };
    };
    // an LLP registered from October to March may end its first year a year later: the date moves, the filing stays
    assert.deepEqual(of('llp', '2026-11-10'), { varies: ['llp_form_11', 'llp_form_8'], depends: ['gst_registration'] });
    assert.deepEqual(of('llp', '2026-06-10'), { varies: [], depends: ['gst_registration'] });
    assert.deepEqual(of('opc', '2026-10-12'), { varies: ['adt_1_opc'], depends: ['dpt_3', 'gst_registration'] });
    assert.deepEqual(of('producer', '2026-10-12').varies, ['producer_annual_filings']);
    assert.deepEqual(of('private', '2026-10-12'), { varies: [], depends: ['dpt_3', 'gst_registration'] });
  });
});

const unfold = (file) => file.replace(/\r\n /g, '').split('\r\n');

describe('the calendar file', () => {
  const file = (id, date) => answerFile(answer({ type: type(id), date }, { rules: RULES, today: TODAY }), { org: ORG, baseUrl: BASE, now: NOW });

  test('holds the firm dates ahead, as whole days, each with its law', () => {
    const lines = unfold(file('private', '2026-10-12'));
    assert.deepEqual(lines.filter((l) => l.startsWith('DTSTART')), ['20270410', '20271031', '20271231', '20280115', '20280130', '20280229'].map((d) => `DTSTART;VALUE=DATE:${d}`));
    assert.ok(lines.includes('DTEND;VALUE=DATE:20270411'));
    assert.ok(lines.includes('SUMMARY:Last day: INC-20A\\, file the declaration for commencement of business'));
    assert.ok(lines.some((l) => l.startsWith('DESCRIPTION:For: Private limited company\\, incorporated 12 October 2026.\\nLaw: Companies Act 2013 s.10A\\;')));
    assert.ok(lines.includes('UID:inc_20a-private-2026-10-12@pages.example.in'));
    assert.ok(!lines.some((l) => /DPT-3|GST|KYC/.test(l)), 'nothing that only may apply');
    assert.equal(lines.filter((l) => l === 'BEGIN:VEVENT').length, lines.filter((l) => l === 'END:VEVENT').length);
  });
  test('a second file corrects the first: the same date keeps its uid', () => {
    const uids = (f) => unfold(f).filter((l) => l.startsWith('UID:'));
    assert.deepEqual(uids(file('llp', '2026-06-10')), uids(file('llp', '2026-06-10')));
    assert.equal(new Set(uids(file('private', '2026-10-12'))).size, 6);
  });
  test('lines are at most 75 octets, end with CRLF and never cut a character', () => {
    const text = `₹${'क'.repeat(90)}; a, b\\c\nnext`;
    const f = calendarFile([{ uid: 'u', day: '2026-12-31', title: text, text }], { producer: 'X//Y', now: NOW });
    assert.ok(f.endsWith('END:VCALENDAR\r\n') && !/[^\r]\n/.test(f));
    for (const line of f.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75, line);
    assert.ok(unfold(f).includes(`SUMMARY:₹${'क'.repeat(90)}\\; a\\, b\\\\c\\nnext`));
    assert.ok(unfold(f).includes('DTEND;VALUE=DATE:20270101'));
  });
  test('no date ahead, no file', () => assert.equal(answerFile({ type: type('llp'), date: '2025-04-01', ahead: [] }, { org: ORG, baseUrl: '', now: NOW }), null));
});

describe('the page', () => {
  const servers = [];
  after(() => servers.forEach((s) => s.close()));
  /** No database behind it: the calculator must not need one. */
  async function open({ rules = SIGNED, outreach = ON, preview = false, platform = null } = {}) {
    const srv = createPublicServer({ db: null, tokens: null, ledger: null, suppression: null, platform, cfg: outreach, org: ORG, secret: 'p'.repeat(40),
      clock: () => NOW, log: { error: (m) => { throw new Error(m); } }, calculator: { rules, baseUrl: BASE, preview } });
    servers.push(srv);
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return (path, init) => fetch(`http://127.0.0.1:${srv.address().port}${path}`, { redirect: 'manual', ...init });
  }
  const QUESTION = '?type=private&date=2026-10-12';

  test('closed, it does not exist, whichever condition is missing', async () => {
    for (const closed of [{ rules: UNSIGNED }, { outreach: OFF }, { rules: { ...SIGNED, confirmed_on: null } }]) {
      const get = await open(closed);
      for (const path of ['/deadlines', `/deadlines${QUESTION}`, `/deadlines.ics${QUESTION}`]) assert.equal((await get(path)).status, 404, path);
      assert.equal(await (await get('/robots.txt')).text(), 'User-agent: *\nDisallow: /\n');
    }
  });

  test('open, the empty page can be found by a search engine; an answer cannot', async () => {
    const get = await open();
    const page = await get('/deadlines');
    const text = await page.text();
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-robots-tag'), 'index');
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(text, /<link rel="canonical" href="https:\/\/pages\.example\.in\/deadlines">/);
    assert.doesNotMatch(text, /noindex|<script|class="draft"/);
    assert.match(text, /checked by a chartered accountant on 4 January 2027/);
    assert.doesNotMatch(text, /A\. Example/, 'the CA is not named in public');
    const answerPage = await get(`/deadlines${QUESTION}`);
    assert.match(answerPage.headers.get('x-robots-tag'), /noindex/);
    assert.match(await answerPage.text(), /<meta name="robots" content="noindex, nofollow">/);
    assert.equal(await (await get('/robots.txt')).text(), 'User-agent: *\nAllow: /deadlines$\nAllow: /static/\nDisallow: /\n');
    assert.equal((await get('/deadlines', { method: 'HEAD' })).status, 200);
    assert.equal((await get('/deadlines', { method: 'POST' })).status, 405);
  });

  test('the answer: dates ahead, dates passed, and what may apply, each with its law', async () => {
    const get = await open();
    const text = await (await get(`/deadlines${QUESTION}`)).text();
    assert.match(text, /Private limited company, incorporated 12 October 2026/);
    assert.match(text, /INC-20A<\/span><\/div>\s*<div class="when">by 10 April 2027<div class="small muted">in 109 days[\s\S]*?Companies Act 2013 s\.10A/);
    assert.match(text, /was due by 11 November 2026/);
    assert.doesNotMatch(text, /missed|overdue/i);
    assert.match(text, /by 30 June 2027, if it applies/);
    assert.match(text, /href="\/deadlines\.ics\?type=private&amp;date=2026-10-12"/);
    assert.match(text, /<option value="private" selected>/);
    assert.match(text, /href="https:\/\/solutionai\.in\?ref=deadline-calculator"/);
    const llp = await (await get('/deadlines?type=llp&date=2026-11-10')).text();
    assert.match(llp, /Required, on a date that depends on you[\s\S]*?Form 11[\s\S]*?by 30 May 2027, or a year later/);
    assert.match(await (await get('/deadlines?type=producer&date=2026-10-12')).text(), /Hold the first board meeting[\s\S]*?was due by 11 November 2026, if it applies/);
  });

  test('every type and every month of the year gives a page', async () => {
    const get = await open();
    for (const t of COMPANY_TYPES) {
      for (let m = 0; m < 20; m += 1) {
        const r = await get(`/deadlines?type=${t.id}&date=${addMonths('2025-04-01', m)}`);
        assert.equal(r.status, 200);
        assert.doesNotMatch(await r.text(), /undefined|\[object|null|NaN/, `${t.id} ${m}`);
      }
    }
  });

  test('the calendar file downloads; a bad question goes back to the page that explains it', async () => {
    const get = await open();
    const f = await get(`/deadlines.ics${QUESTION}`);
    assert.equal(f.headers.get('content-type'), 'text/calendar; charset=utf-8');
    assert.match(f.headers.get('content-disposition'), /attachment; filename="filing-dates\.ics"/);
    assert.match(await f.text(), /^BEGIN:VCALENDAR\r\n/);
    const bad = await get('/deadlines.ics?type=private&date=2031-01-01');
    assert.deepEqual([bad.status, bad.headers.get('location')], [303, '/deadlines?type=private&date=2031-01-01']);
    assert.match(await (await get(bad.headers.get('location'))).text(), /aria-invalid="true" aria-describedby="date-error"[\s\S]*id="date-error">That date is still to come/);
    assert.equal((await get('/deadlines.ics')).headers.get('location'), '/deadlines');
  });

  test('what a visitor types is shown as text and cannot split a header', async () => {
    const get = await open();
    const nasty = '"><script>x</script>';
    assert.doesNotMatch(await (await get(`/deadlines?type=${encodeURIComponent(nasty)}&date=${encodeURIComponent(nasty)}`)).text(), /<script/);
    const r = await get(`/deadlines.ics?type=a%0d%0aSet-Cookie:x&date=1`);
    assert.equal(r.status, 303);
    assert.equal(r.headers.get('set-cookie'), null);
  });

  test('it leads to the founder\'s own company page while its campaign runs', async () => {
    const campaign = { code: 'calculator', name: 'Deadline calculator', channel: 'web', active: true };
    const outreach = { ...ON, campaigns: [campaign], calculator: { enabled: true, campaign: 'calculator' } };
    assert.match(await (await (await open({ outreach }))(`/deadlines${QUESTION}`)).text(), /href="\/j\/calculator"/);
    const ended = { ...outreach, campaigns: [{ ...campaign, to: '2026-12-01' }] };
    const text = await (await (await open({ outreach: ended, platform: { signupUrl: 'https://app.example.in/join?a=1' } }))(`/deadlines${QUESTION}`)).text();
    assert.doesNotMatch(text, /href="\/j\//);
    assert.match(text, /href="https:\/\/app\.example\.in\/join\?a=1&amp;ref=deadline-calculator"/);
  });

  test('the demonstration shows it unsigned, marked as a draft and out of search', async () => {
    const get = await open({ rules: UNSIGNED, preview: true });
    const page = await get('/deadlines');
    assert.match(page.headers.get('x-robots-tag'), /noindex/);
    const text = await page.text();
    assert.match(text, /class="draft" role="note">Draft: a chartered accountant has not yet confirmed these dates/);
    assert.doesNotMatch(text, /checked by a chartered accountant on/);
  });
});
