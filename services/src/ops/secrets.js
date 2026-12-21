/**
 * `lead-engine secrets:new`: fresh values for the secrets we make ourselves (not those an outside service
 * issues), for the server's .env or AWS Parameter Store. It never replaces one already set: HOLDOUT_SALT
 * redraws the holdout and CONTACT_KEY_SECRET orphans every suppression entry if they change.
 * For .env lines, "already set" means set here. For Parameter Store it means stored there, which only AWS
 * knows: the local .env (a laptop's development values) says nothing about it, so a value is offered for
 * every secret, and the lines leave out --overwrite, so AWS refuses any that is already stored.
 */
import { randomBytes } from 'node:crypto';

export const OWN_SECRETS = [
  { name: 'HOLDOUT_SALT', what: 'which 10% are never contacted; set once, never changed', make: () => randomBytes(32).toString('base64url') },
  { name: 'CONTACT_KEY_SECRET', what: 'the key behind suppression entries and consent records; set once, keep two copies', make: () => randomBytes(32).toString('hex') },
  { name: 'PAGE_SECRET', what: 'signs the links to company pages and the claim form', make: () => randomBytes(32).toString('hex') },
  { name: 'ADMIN_SESSION_SECRET', what: 'signs Admin sign-in sessions', make: () => randomBytes(32).toString('hex') },
  { name: 'PLATFORM_EVENTS_SECRET', what: 'shared with the platform: signs sign-ups, service requests and payments', make: () => randomBytes(32).toString('hex') },
  { name: 'PLATFORM_SSO_SECRET', what: "shared with the platform: its proxy signs who is signed in to the Admin pages", make: () => randomBytes(32).toString('hex') },
  { name: 'WHATSAPP_VERIFY_TOKEN', what: "typed into Meta's webhook settings", make: () => randomBytes(24).toString('hex') },
];

/**
 * The lines to print. `env`: the settings as the engine reads them (.env and the environment).
 * `ssm`: a Parameter Store prefix (e.g. /leadengine/prod), or null for .env lines.
 */
export function newSecrets(env, { ssm = null, region = 'ap-south-1' } = {}) {
  if (ssm !== null && /^[A-Za-z]:[\\/]/.test(ssm)) {
    throw new RangeError(`the shell turned the prefix into a Windows path (${ssm}): in Git Bash run it as MSYS_NO_PATHCONV=1 node src/cli.js ..., or use PowerShell`);
  }
  if (ssm !== null && !/^\/[A-Za-z0-9_.\-/]+[^/]$/.test(ssm)) throw new RangeError('the Parameter Store prefix looks like /leadengine/prod');
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new RangeError('the region looks like ap-south-1');
  const kept = [];
  const made = [];
  for (const s of OWN_SECRETS) {
    if (ssm === null && String(env[s.name] ?? '').trim()) kept.push(s);
    else made.push({ ...s, value: s.make() });
  }
  const lines = [];
  for (const s of kept) lines.push(`# ${s.name} is already set here: kept (${s.what})`);
  for (const s of made) {
    lines.push(`# ${s.name}: ${s.what}`);
    lines.push(ssm === null ? `${s.name}=${s.value}`
      : `aws ssm put-parameter --region ${region} --type SecureString --name '${ssm}/${s.name}' --value '${s.value}'`);
  }
  return { lines, made: made.map((s) => s.name), kept: kept.map((s) => s.name) };
}
