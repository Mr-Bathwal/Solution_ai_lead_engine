/**
 * What each mailbox provider needs in the domain's DNS and in its own settings. preflight finds the
 * provider from SMTP_HOST, so changing it is a matter of settings; ops/check_email_dns.py knows the
 * same two. `caution` is what the provider's own rules say about first emails to people who have not
 * asked for them, with the day we read it: read them again before relying on it.
 */
const PROVIDERS = [
  {
    name: 'Google Workspace', host: /(^|\.)gmail\.com$/i, mx: /(^|\.)(google|googlemail)\.com\.?$/i, spf: /\binclude:_spf\.google\.com\b/i,
    spfText: 'include:_spf.google.com', selector: 'google', imapHelp: 'turn IMAP on in the Google Admin console (Apps, Gmail, End User Access)',
    caution: 'Google forbids unsolicited bulk email, and its Gmail policy unsolicited commercial mail (read 22 December 2026): keep the volume low, every email approved, and the lawyer\'s answer on file',
  },
  {
    name: 'Zoho Mail', host: /(^|\.)zoho\.(in|com|eu)$/i, mx: /(^|\.)zoho\.(in|com|eu)\.?$/i, spf: /\binclude:([\w-]+\.)*zoho(mail)?\.(in|com|eu)\b/i,
    spfText: 'include:zoho.in', selector: 'zmail', imapHelp: 'turn IMAP on in Zoho (Settings, Mail Accounts, IMAP)',
    caution: 'Zoho Mail\'s usage policy says it cannot be used for promotional, marketing or automated email, with no refund if it blocks the account (read 22 December 2026)', forbids: true,
  },
];

/** The provider behind an SMTP host; null for one we do not know, which gets only the general checks. */
export const mailProvider = (smtpHost) => PROVIDERS.find((p) => p.host.test(smtpHost ?? '')) ?? null;
