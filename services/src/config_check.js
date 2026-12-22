/**
 * The checks the JSON config files must pass before any command starts. A mistake in config/*.json
 * (a task naming a model that does not exist, a send window the wrong way round, a sample kind the
 * engine does not write) otherwise shows up only when the first message is drafted or sent; here it
 * stops the start with every problem listed at once.
 */

import { isDay } from './util/deadlines.js';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isPos = (v) => isNum(v) && v > 0;
const isPct = (v) => isNum(v) && v >= 0 && v <= 100;

/** A subject line is the company's name and the offer's words, together within quality.subject_max_chars (90). */
const SUBJECT_ROOM = 60;

/** What is wrong with the two tables behind an email: the lines of business and the offers. */
function offerProblems({ business, offers }, schemeRules, need) {
  const both = (t) => ['en', 'hi'].every((l) => typeof t?.[l] === 'string' && t[l].trim() !== '');
  const groups = new Set(Object.keys(business?.groups ?? {}));
  need(groups.has('general'), 'business.json', 'groups must have "general", for a company whose business is not known');
  need(groups.has('nonprofit'), 'business.json', 'groups must have "nonprofit", for a Section 8 company');
  const [ids, codes] = [new Set(), new Set()];
  for (const l of business?.lines ?? []) {
    need(l.id && !ids.has(l.id), 'business.json', `line ${l.id}: the id is missing or used twice`);
    ids.add(l.id);
    need(groups.has(l.group), 'business.json', `line ${l.id}: group ${l.group} is not one of groups`);
    need(both(l), 'business.json', `line ${l.id} needs its words in en and hi`);
    for (const c of l.nic ?? []) {
      need(/^\d{2,5}$/.test(c) && !codes.has(c), 'business.json', `line ${l.id}: activity code ${c} must be 2 to 5 digits, on one line only`);
      codes.add(c);
    }
  }
  for (const g of business?.focus_groups ?? []) need(groups.has(g), 'business.json', `focus_groups names ${g}, which is not one of groups`);
  for (const [t, f] of Object.entries(business?.focus ?? {})) need(both(f), 'business.json', `focus ${t} needs its words in en and hi`);

  for (const [t, gs] of Object.entries(business?.name_agrees ?? {})) need(Array.isArray(gs) && gs.every((g) => groups.has(g)), 'business.json', `name_agrees.${t} must list groups`);

  need(DAY.test(offers?.recheck_by ?? '') && DAY.test(offers?.checked_on ?? '') && offers.recheck_by > offers.checked_on, 'offers.json', 'recheck_by must be a YYYY-MM-DD date after checked_on');
  const rules = new Set((schemeRules?.schemes ?? []).map((s) => s.id));
  const seen = new Set();
  for (const s of offers?.schemes ?? []) {
    const at = `offer ${s.scheme_id}`;
    need(rules.has(s.scheme_id), 'offers.json', `${at} has no rule in rules/schemes.json`);
    need(!seen.has(s.scheme_id), 'offers.json', `${at} is listed twice`);
    seen.add(s.scheme_id);
    need(typeof s.family === 'string' && s.family !== '', 'offers.json', `${at} needs a family`);
    for (const k of ['title', 'subject', 'what']) need(both(s[k]), 'offers.json', `${at}: ${k} is needed in en and hi`);
    need(['en', 'hi'].every((l) => (s.subject?.[l] ?? '').length <= SUBJECT_ROOM), 'offers.json', `${at}: subject may have at most ${SUBJECT_ROOM} characters, so that the company's name fits before it`);
    for (const [g, n] of Object.entries(s.fits ?? {})) need(groups.has(g) && isPct(n), 'offers.json', `${at}: fits.${g} must be a group of business.json with a number from 0 to 100`);
    for (const [g, n] of Object.entries(s.notes ?? {})) need((g === 'default' || groups.has(g)) && both(n), 'offers.json', `${at}: notes.${g} must be a group (or default), in en and hi`);
    need(s.min_innovation === undefined || isPct(s.min_innovation), 'offers.json', `${at}: min_innovation must be from 0 to 100`);
    need(Array.isArray(s.first_step) && s.first_step.every((id) => rules.has(id) && both(offers.first_steps?.[id])), 'offers.json', `${at}: every first_step must be a scheme rule with its words in first_steps`);
  }
  need(both(offers?.services?.main), 'offers.json', 'services.main is needed in en and hi');
  for (const [k, x] of Object.entries(offers?.services?.extra ?? {})) {
    need(both(x) && (x.groups ?? []).every((g) => groups.has(g)), 'offers.json', `services.extra.${k} needs its words in en and hi, and groups of business.json`);
  }
}

/** Every problem found, as `file: what is wrong` lines; an empty list when the files agree. */
export function configProblems({ caps, outreach, llm, monitor, deadlineRules, schemeRules }) {
  const out = [];
  const need = (ok, file, msg) => { if (!ok) out.push(`${file}: ${msg}`); };

  // caps.json
  const e = caps?.email ?? {};
  need(Array.isArray(e.mailbox_ids) && e.mailbox_ids.length > 0 && e.mailbox_ids.every((m) => typeof m === 'string' && m),
    'caps.json', 'email.mailbox_ids must list at least one mailbox id');
  need(isPos(e.daily_cap_per_mailbox), 'caps.json', 'email.daily_cap_per_mailbox must be a positive number');
  need(Array.isArray(e.send_window_ist) && e.send_window_ist.length === 2 && e.send_window_ist.every((t) => HHMM.test(t))
    && e.send_window_ist[0] < e.send_window_ist[1], 'caps.json', 'email.send_window_ist must be ["HH:MM", "HH:MM"], start before end');
  need(DAY.test(e.warmup_start ?? ''), 'caps.json', 'email.warmup_start must be a YYYY-MM-DD date');
  for (const [id, day] of Object.entries(e.warmup_start_by_mailbox ?? {})) {
    need((e.mailbox_ids ?? []).includes(id), 'caps.json', `email.warmup_start_by_mailbox names ${id}, which is not in mailbox_ids`);
    need(DAY.test(day), 'caps.json', `email.warmup_start_by_mailbox.${id} must be a YYYY-MM-DD date`);
  }
  need(isPct(e.pause_if_bounce_pct_above) && isPct(e.pause_if_complaint_pct_above), 'caps.json', 'email pause thresholds must be percentages');
  need(isPct(caps?.holdout_pct), 'caps.json', 'holdout_pct must be a percentage');

  // outreach.json
  const o = outreach ?? {};
  need(Array.isArray(o.languages) && o.languages.includes(o.default_language), 'outreach.json', `default_language ${o.default_language} must be one of languages`);
  const kinds = Array.isArray(o.kinds) ? o.kinds : [];
  for (const k of o.approval?.sample_kinds ?? []) need(kinds.includes(k), 'outreach.json', `approval.sample_kinds names ${k}, which is not one of kinds`);
  need(o.shortlist_carry_months === undefined || (Number.isInteger(o.shortlist_carry_months) && o.shortlist_carry_months >= 0 && o.shortlist_carry_months <= 12), 'outreach.json', 'shortlist_carry_months must be a whole number from 0 to 12');
  need(['all', 'sample'].includes(o.approval?.mode), 'outreach.json', 'approval.mode must be "all" or "sample"');
  need(isPct(o.approval?.sample_pct), 'outreach.json', 'approval.sample_pct must be a percentage');
  const spam = o.inbound?.spam_folder;
  need(spam === undefined || (typeof spam === 'string' && spam.trim() !== ''), 'outreach.json', 'inbound.spam_folder must be "auto", "off" or the name of a folder');
  const codes = new Set();
  for (const c of Array.isArray(o.campaigns) ? o.campaigns : []) {
    const at = `campaign ${c?.code ?? '(no code)'}`;
    need(/^[a-z0-9][a-z0-9-]{1,40}$/.test(c?.code ?? ''), 'outreach.json', `${at}: code must be 2 to 41 lower-case letters, digits and -`);
    need(!codes.has(c?.code), 'outreach.json', `${at}: the code is used twice`);
    codes.add(c?.code);
    for (const k of ['from', 'to']) need(c?.[k] == null || DAY.test(c[k]), 'outreach.json', `${at}: ${k} must be a YYYY-MM-DD date`);
    need(!(c?.from && c?.to) || c.from <= c.to, 'outreach.json', `${at}: from must not be after to`);
    need(c?.per_connection_per_hour == null || (Number.isInteger(c.per_connection_per_hour) && c.per_connection_per_hour > 0 && c.per_connection_per_hour <= 5000),
      'outreach.json', `${at}: per_connection_per_hour must be a whole number from 1 to 5000`);
  }
  need(o.calculator?.enabled === undefined || typeof o.calculator.enabled === 'boolean', 'outreach.json', 'calculator.enabled must be true or false');
  need(o.calculator?.campaign == null || codes.has(o.calculator.campaign), 'outreach.json', `calculator.campaign names ${o.calculator?.campaign}, which is not one of campaigns`);

  const ev = o.evidence ?? {};
  need(Number.isInteger(ev.first_email_schemes) && [1, 2].includes(ev.first_email_schemes), 'outreach.json', 'evidence.first_email_schemes must be 1 or 2');
  need(Number.isInteger(ev.max_schemes) && ev.max_schemes >= ev.first_email_schemes, 'outreach.json', 'evidence.max_schemes must be a whole number, at least first_email_schemes');
  offerProblems(o, schemeRules, need);

  // rules/deadlines.json
  need(isDay(deadlineRules?.covers?.incorporated_from), 'rules/deadlines.json', 'covers.incorporated_from must be a YYYY-MM-DD date');

  // llm.json
  const models = llm?.models ?? {};
  for (const [task, t] of Object.entries(llm?.tasks ?? {})) {
    need(Object.hasOwn(models, t?.model), 'llm.json', `task ${task} uses model "${t?.model}", which is not in models`);
    need(isPos(t?.max_output_tokens), 'llm.json', `task ${task} needs a positive max_output_tokens`);
    for (const [lang, n] of Object.entries(t?.max_output_tokens_by_language ?? {})) need(isPos(n), 'llm.json', `task ${task}: max_output_tokens_by_language.${lang} must be positive`);
  }

  // monitor.json
  for (const [source, h] of Object.entries(monitor?.runs?.stale_hours ?? {})) need(isPos(h), 'monitor.json', `runs.stale_hours.${source} must be a positive number of hours`);
  return out;
}

/** Throws one error listing every problem; returns the config when there are none. */
export function checkConfig(cfg) {
  const problems = configProblems(cfg);
  if (problems.length) {
    const err = new Error(`the config files disagree with each other:\n  ${problems.join('\n  ')}`);
    err.code = 'CONFIG_INVALID';
    err.problems = problems;
    throw err;
  }
  return cfg;
}
