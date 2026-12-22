import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { freshDb, startMongo } from './helpers/mongod.js';
import { Auth, newUser, parseUsers, platformHeaders } from '../src/admin/auth.js';
import { requestExport } from '../src/admin/exports.js';
import { createAdminServer } from '../src/admin/server.js';
import { validateEvent } from '../src/attribution/events.js';
import { loadConfig } from '../src/config.js';
import { handleMcp } from '../src/mcp/server.js';

/**
 * What the platform team builds against: the two contract documents and the server must say the same,
 * and people must be able to use the Admin pages from a real browser, which sends headers that a
 * test client does not send by itself.
 */

const NOW = new Date('2026-12-22T06:00:00Z');
const clock = () => NOW;
const SECRET = 's'.repeat(40);
const PSECRET = 'p'.repeat(40);
const SIGNOUT = 'https://portal.example.in/logout';
const cid = (n) => `U62099UP2026PTC4000${String(n).padStart(2, '0')}`;
const read = (p) => readFileSync(new URL(`../../docs/${p}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

/** "GET /api/x/{id}" for every operation the engine provides, from the OpenAPI file. */
function yamlOperations() {
  const ops = [];
  let path = null;
  for (const line of read('platform-openapi.yaml').split('\n')) {
    if (line.startsWith('components:')) break;
    path = /^ {2}(\/\S+):$/.exec(line)?.[1] ?? path;
    const m = /^ {4}(get|post):$/.exec(line);
    if (m && (path.startsWith('/api/') || path === '/mcp')) ops.push(`${m[1].toUpperCase()} ${path}`);
  }
  return ops;
}

/** The same, from the table in PLATFORM_CONTRACTS.md. */
function tableOperations() {
  return [...new Set([...read('PLATFORM_CONTRACTS.md').matchAll(/^\| `(GET|POST) (\/[^`?\s]+)[^`]*` \|/gm)]
    .map(([, method, path]) => `${method} ${path.replace(/\{[^}]+\}|<[^>]+>/g, '{id}')}`))];
}

let mongo;
let client;
let db;
let server;
let base;
let tokens;
const signed = (role, method, target, body = '') => platformHeaders(PSECRET, { user: `${role}@portal.example.in`, role, method, target, at: NOW, body });
const lead = (n, over = {}) => ({ company_id: cid(n), stage: 'discovered', holdout: false, eligible: true, cohort: '2026-11', score: { fit: n, components: [], version: 't' },
  needs: { deadlines: [], schemes: [] }, created_at: NOW, updated_at: NOW, ...over });

before(async () => {
  mongo = await startMongo();
  ({ client, db } = await freshDb(mongo.uri));
  const users = ['viewer', 'reviewer', 'admin'].map((role) => [role, newUser(`${role}@solutionai.in`, role)]);
  tokens = Object.fromEntries(users.map(([role, u]) => [role, u.token]));
  const cfg = loadConfig({});
  const auth = new Auth({ users: parseUsers(users.map(([, u]) => u.entry).join(';')), secret: SECRET, clock, platformSecret: PSECRET });
  server = createAdminServer({ db, auth, clock, log: { error() {} }, caps: cfg.caps, monitorCfg: cfg.monitor, eventsSecret: SECRET, signoutUrl: SIGNOUT });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  await db.collection('leads').insertMany([lead(1), lead(2, { stage: 'shortlisted', shortlist: { month: '2026-12', rank: 2 } }), lead(3), lead(4, { stage: 'shortlisted', shortlist: { month: '2026-12', rank: 1 } }), lead(5, { stage: 'closed' })]);
  await db.collection('companies').insertMany([1, 2, 3, 4, 5].map((n) => ({ _id: cid(n), kind: 'company', state: 'UP', name: `VEZRAS ${n} PRIVATE LIMITED`, ids: { cin: cid(n), uplc: [] }, cohort: '2026-11',
    sources: ['mca_monthly'], first_seen_at: NOW, updated_at: NOW, schema_version: 2, former_names: [], attrs: { incorporation_date: { value: '2026-11-10', source: 'mca_monthly', seen_at: NOW } } })));
});
after(async () => {
  await new Promise((r) => server.close(r));
  await client.close();
  await mongo.stop();
});

describe('the contract documents and the server agree', () => {
  test('the OpenAPI file and the table in PLATFORM_CONTRACTS.md list the same operations', () => {
    assert.deepEqual(yamlOperations().sort(), tableOperations().sort());
    assert.ok(yamlOperations().length >= 30, 'the files were read');
  });

  test('every documented operation exists, asks for a sign-in, and refuses in JSON', async () => {
    for (const op of yamlOperations()) {
      const [method, path] = op.split(' ');
      const target = path.replace('{id}', path.includes('/companies/') ? cid(1) : path.includes('/exports/') ? 'exp_000000000000' : 'a'.repeat(24));
      if (path !== '/api/events') {
        const anonymous = await fetch(base + target, { method });
        assert.equal(anonymous.status, 401, `${op} without a sign-in`);
        assert.equal(typeof (await anonymous.json()).error, 'string', op);
      }
      const body = method === 'POST' ? '{}' : '';
      const r = await fetch(base + target, { method, ...(body ? { body } : {}), headers: { 'content-type': 'application/json', ...signed('admin', method, target, body) } });
      const answer = await r.json();                                   // never a page or a line of text
      assert.ok(r.status < 500 || r.status === 503, `${op}: ${r.status}`);
      assert.notEqual(answer.error, 'not found', `${op} is documented but the server has no such route`);
      assert.notEqual(r.status, 405, `${op}: the server does not take this method`);
    }
  });

  test('a mistake in an API call is answered in JSON, whatever the mistake', async () => {
    const auth = { Authorization: `Bearer ${tokens.admin}`, 'content-type': 'application/json' };
    const cases = [['POST', '/api/review', '{not json', 400], ['POST', '/api/nothing-here', '{}', 404], ['PUT', '/api/review', '{}', 405], ['POST', '/api/review', 'x'.repeat(70 * 1024), 413],
      ['GET', '/api/audit?from=2026-13-45', undefined, 400]];
    for (const [method, target, body, status] of cases) {
      const r = await fetch(base + target, { method, body, headers: auth });
      assert.equal(r.status, status, `${method} ${target}`);
      assert.equal(typeof (await r.json()).error, 'string', `${method} ${target}`);
    }
  });
});

describe('the Admin pages in a real browser', () => {
  /** What Chrome, Edge and Firefox send with a form posted from one of our own pages. */
  const browser = (extra = {}) => ({ 'content-type': 'application/x-www-form-urlencoded', Origin: base, 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'navigate', ...extra });
  const post = (path, form, headers) => fetch(base + path, { method: 'POST', body: new URLSearchParams(form), headers, redirect: 'manual' });

  test('the referrer policy lets a browser name our own origin on our own forms', async () => {
    // under "no-referrer" browsers post every form with "Origin: null": no one could sign in or approve anything
    const r = await fetch(`${base}/admin/login`);
    assert.equal(r.headers.get('referrer-policy'), 'same-origin');
  });

  test('a person signs in, uses a form and signs out', async () => {
    const r = await post('/admin/login', { token: tokens.reviewer }, browser());
    assert.equal(r.status, 303);
    const cookie = r.headers.get('set-cookie').split(';')[0];
    const csrf = /name="csrf" value="([^"]+)"/.exec(await (await fetch(`${base}/admin/review`, { headers: { Cookie: cookie } })).text())[1];
    assert.equal((await post('/admin/logout', { csrf }, browser({ Cookie: cookie }))).status, 303);
    // a proxy that adds its own no-referrer: the browser's Sec-Fetch-Site still says whose form it is
    assert.equal((await post('/admin/login', { token: tokens.reviewer }, browser({ Origin: 'null' }))).status, 303);
  });

  test('a form on another site is still refused', async () => {
    for (const h of [{ Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'null', 'Sec-Fetch-Site': 'cross-site' }, { Origin: 'http://127.0.0.1:1', 'Sec-Fetch-Site': 'same-site' }]) {
      assert.equal((await post('/admin/login', { token: tokens.reviewer }, browser(h))).status, 403, JSON.stringify(h));
    }
  });

  test("signing out may end on the platform's own page, and nowhere else", async () => {
    const csp = (await fetch(`${base}/admin/login`)).headers.get('content-security-policy');
    assert.match(csp, /form-action 'self' https:\/\/portal\.example\.in;/);
  });
});

describe('answers the platform relies on', () => {
  test('results for a month with no shortlist, or no holdout, are zeros, not an error', async () => {
    for (const month of ['2026-12', '2027-05']) {
      const target = `/api/results?month=${month}`;
      const r = await fetch(base + target, { headers: signed('viewer', 'GET', target) });
      assert.equal(r.status, 200, month);
      const body = await r.json();
      assert.equal(body.lift.holdout.paid, 0);
      assert.equal(body.lift.verdict, 'too_early');
      assert.equal(body.costs.month, month, 'the costs are those of the month asked for');
    }
    assert.equal((await fetch(`${base}/admin/results?month=2027-05`, { headers: signed('viewer', 'GET', '/admin/results?month=2027-05') })).status, 200);
  });

  test('an event with a time or an address that cannot be read is refused, so it can be corrected and sent again', () => {
    const ev = (over) => validateEvent({ id: 'e1', type: 'consent_withdrawn', at: '2026-12-22T10:00:00+05:30', company_id: cid(1), channel: 'email', address: 'a@vezras.in', ...over }, { now: NOW });
    assert.equal(ev({ address: ' Founder@Vezras.in ' }).event.address, 'founder@vezras.in');
    assert.match(ev({ address: 'founder at vezras.in' }).error, /address/);
    assert.match(ev({ channel: 'whatsapp', address: 'not a number' }).error, /phone number/);
    assert.ok(ev({ channel: 'whatsapp', address: '98765 43210' }).event);
    for (const at of [1766383200, '1766383200', '2026-12-22T10:00:00', '2026-12-22', '2024-01-01T00:00:00Z', '2027-01-01T00:00:00Z']) assert.match(ev({ at }).error, /^at /, String(at));
    assert.ok(ev({ at: '2026-12-22T04:30:00.000Z' }).event);
  });

  test('a capped export keeps the shortlist first, then the best fits', async () => {
    const r = await requestExport(db, { user: { email: 'r@solutionai.in', role: 'reviewer', via: 'token' }, filters: {}, reason: 'checking the order of a list', maxRows: 3, clock });
    assert.equal(r.estimate, 3);
    const { decideExport, downloadExport } = await import('../src/admin/exports.js');
    await decideExport(db, { id: r._id ?? r.id, user: { email: 'a@solutionai.in', role: 'admin', via: 'token' }, decision: 'approve', clock });
    const { csv } = await downloadExport(db, { id: r._id ?? r.id, user: { email: 'r@solutionai.in', role: 'reviewer', via: 'token' }, clock });
    const ids = [...csv.matchAll(/U62099UP2026PTC4000\d\d/g)].map((m) => m[0]);
    assert.deepEqual([...new Set(ids)], [cid(4), cid(2), cid(5)]);
  });

  test('the MCP profile says when a company is not to be contacted; only real tools can be called', async () => {
    const call = (name, args = {}) => handleMcp(db, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    const outreach = async (n) => (await call('company_profile', { company_id: cid(n) })).result.structuredContent.outreach;
    assert.equal(await outreach(1), 'eligible');
    assert.match(await outreach(5), /^closed/);
    for (const name of ['constructor', 'toString', '__proto__', 'nope']) assert.equal((await call(name)).error.code, -32602, name);
  });
});
