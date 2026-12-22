/** The terms of an SPF record that cost the receiving server a DNS lookup; it gives up after ten (RFC 7208, 4.6.4). */
const LOOKUP = /^[+?~-]?(?:include:|exists:|(?:a|mx|ptr)(?:[:/]|$))|^redirect=/;
const MAX_LOOKUPS = 10;

/**
 * Follows an SPF record the way a receiving server does. DNS hosts such as GoDaddy keep the providers in a
 * record of their own, so the domain's record need not name the mail provider itself.
 * `txt(name)` gives the TXT records of a name. ops/check_email_dns.py does the same in Python.
 */
export async function followSpf(record, txt) {
  const out = { includes: [], ending: '', problem: null };
  let lookups = 0;
  const walk = async (text, own) => {
    const terms = text.trim().toLowerCase().split(/\s+/).slice(1);
    if (own) out.ending = terms.at(-1) ?? '';
    const hasAll = terms.some((t) => /^[+?~-]?all$/.test(t));
    for (const term of terms) {
      const redirect = term.startsWith('redirect=');
      if (!LOOKUP.test(term) || (redirect && hasAll)) continue;
      if (++lookups > MAX_LOOKUPS) {
        out.problem ??= `needs more than ${MAX_LOOKUPS} DNS lookups, so receiving servers ignore it`;
        return;
      }
      const next = /^(?:\+?include:|redirect=)(.+)$/.exec(term)?.[1];
      if (!next) continue;
      out.includes.push(`include:${next}`);
      const found = (await txt(next)).filter((t) => /^v=spf1(\s|$)/i.test(t));
      if (found.length === 1) await walk(found[0], own && redirect);
      else out.problem ??= `${next}, which it points to, has ${found.length ? 'more than one' : 'no'} SPF record`;
    }
  };
  await walk(record, true);
  return out;
}
