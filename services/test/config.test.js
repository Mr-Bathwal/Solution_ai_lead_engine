import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { checkConfig, configProblems } from '../src/config_check.js';

const clone = (o) => structuredClone(o);

test('the shipped config files agree with each other', () => {
  const cfg = loadConfig({});
  assert.deepEqual(configProblems(cfg), []);
});

test('every disagreement is listed at once, by file', () => {
  const cfg = clone(loadConfig({}));
  cfg.llm.tasks.draft.model = 'huge';
  cfg.caps.email.send_window_ist = ['17:30', '10:00'];
  cfg.caps.email.warmup_start_by_mailbox = { 'mailbox-9': '2027-01-05' };
  cfg.outreach.default_language = 'ta';
  cfg.outreach.inbound.spam_folder = ' ';
  cfg.outreach.approval.sample_kinds = ['first_touch', 'birthday'];
  cfg.monitor.runs.stale_hours.news = 0;
  const problems = configProblems(cfg);
  assert.deepEqual(problems, [
    'caps.json: email.send_window_ist must be ["HH:MM", "HH:MM"], start before end',
    'caps.json: email.warmup_start_by_mailbox names mailbox-9, which is not in mailbox_ids',
    'outreach.json: default_language ta must be one of languages',
    'outreach.json: approval.sample_kinds names birthday, which is not one of kinds',
    'outreach.json: inbound.spam_folder must be "auto", "off" or the name of a folder',
    'llm.json: task draft uses model "huge", which is not in models',
    'monitor.json: runs.stale_hours.news must be a positive number of hours',
  ]);
  assert.throws(() => checkConfig(cfg), (err) => err.code === 'CONFIG_INVALID' && err.problems.length === 7 && /llm\.json/.test(err.message));
});
