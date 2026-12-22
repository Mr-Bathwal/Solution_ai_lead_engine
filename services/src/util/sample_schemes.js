import { readFileSync } from 'node:fs';
import { SCHEMES_PATH } from '../config.js';

/**
 * Scheme verdicts for the fictional companies of the demo, the staging test, the evals and the tests:
 * the real rules' names, benefits and sources (config/rules/schemes.json), with only the rule on the
 * registered activity applied. Real companies' verdicts come from the need engine
 * (ingest/src/leadengine/need/schemes.py) or the platform's rules engine, never from here.
 */
let rules = null;

function holds(pred, code) {
  if (pred.not) return !holds(pred.not, code);
  return Array.isArray(pred.activity_in) && pred.activity_in.some((p) => code.startsWith(p));
}

/** `activityCode`: the NIC code, e.g. "62011"; `verdicts`: { scheme_id: verdict } to set by hand. */
export function sampleSchemes(activityCode, verdicts = {}) {
  rules ??= JSON.parse(readFileSync(SCHEMES_PATH, 'utf8')).schemes;
  return rules.map((s) => {
    const hit = s.rules.find((r) => JSON.stringify(r.if).includes('activity_in') && holds(r.if, activityCode)) ?? s.default;
    return { scheme_id: s.id, name: s.name, level: s.level, benefit: hit.benefit ?? s.benefit, verdict: verdicts[s.id] ?? hit.verdict, reason: hit.reason,
      missing: hit.missing ?? [], law: s.law, source_url: s.source_url, apply_url: s.apply_url, checked_on: s.checked_on };
  });
}
