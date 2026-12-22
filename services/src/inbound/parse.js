/**
 * Reading an email that arrived in an outreach mailbox (RFC 5322 and MIME): headers with encoded
 * words, multipart bodies, base64 and quoted-printable, any charset the runtime can decode; delivery
 * status reports (RFC 3464) for bounces, abuse reports (RFC 5965) for complaints, and the marks of
 * an automatic reply (RFC 3834 Auto-Submitted and the headers Outlook and others use).
 *
 * parseMessage() never throws on a malformed email: it returns what it could read, so one strange
 * message cannot stop the mailbox from being read.
 */

const MAX_TEXT = 20_000;

function decoderFor(charset) {
  const cs = String(charset ?? 'utf-8').trim().toLowerCase().replace(/^"|"$/g, '') || 'utf-8';
  try {
    return new TextDecoder(cs === 'us-ascii' || cs === 'ascii' ? 'utf-8' : cs);
  } catch {
    return new TextDecoder('utf-8');
  }
}

export const decodeBytes = (buf, charset) => decoderFor(charset).decode(buf);

function qpBytes(s, { header = false } = {}) {
  const src = header ? s.replace(/_/g, ' ') : s.replace(/=\r?\n/g, '');
  const out = [];
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    if (c === '=' && /^[0-9A-Fa-f]{2}$/.test(src.slice(i + 1, i + 3))) {
      out.push(Number.parseInt(src.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      const code = c.charCodeAt(0);
      if (code < 256) out.push(code);
      else out.push(...Buffer.from(c, 'utf8'));
    }
  }
  return Buffer.from(out);
}

/** RFC 2047: "=?UTF-8?B?...?=" and "=?ISO-8859-1?Q?...?=" in a header value. */
export function decodeWords(value) {
  return String(value ?? '')
    .replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, '$1')        // whitespace between encoded words is dropped
    .replace(/=\?([^?*]+)(?:\*[^?]*)?\?([BbQq])\?([^?]*)\?=/g, (_, cs, enc, text) => {
      try {
        const bytes = enc.toUpperCase() === 'B' ? Buffer.from(text, 'base64') : qpBytes(text, { header: true });
        return decodeBytes(bytes, cs);
      } catch {
        return text;
      }
    });
}

/** Unfolded headers: name (lower case) -> [values], in order. */
export function parseHeaders(text) {
  const out = new Map();
  const lines = String(text).split(/\r?\n/);
  let cur = null;
  const flush = () => {
    if (!cur) return;
    const i = cur.indexOf(':');
    if (i > 0) {
      const name = cur.slice(0, i).trim().toLowerCase();
      if (!out.has(name)) out.set(name, []);
      out.get(name).push(cur.slice(i + 1).trim());
    }
    cur = null;
  };
  for (const line of lines) {
    if (/^[ \t]/.test(line) && cur !== null) cur += ` ${line.trim()}`;
    else {
      flush();
      cur = line;
    }
  }
  flush();
  return out;
}

/** "text/plain; charset=utf-8; format=flowed" -> { type: 'text/plain', params: { charset, format } }. */
export function parseContentType(value) {
  const v = String(value ?? 'text/plain');
  const [type, ...rest] = v.split(';');
  const params = {};
  for (const p of rest) {
    const m = /^\s*([A-Za-z0-9*_.-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]*))/.exec(p);
    if (m) params[m[1].toLowerCase().replace(/\*$/, '')] = (m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1');
  }
  return { type: type.trim().toLowerCase() || 'text/plain', params };
}

function splitHead(buf) {
  // a part with no headers starts with the blank line: all of it is the body (text/plain, RFC 2046 5.1)
  if (buf[0] === 0x0d && buf[1] === 0x0a) return { head: '', body: buf.subarray(2) };
  if (buf[0] === 0x0a) return { head: '', body: buf.subarray(1) };
  let i = buf.indexOf('\r\n\r\n');
  let sep = 4;
  if (i < 0) {
    i = buf.indexOf('\n\n');
    sep = 2;
  }
  if (i < 0) {
    // no blank line: headers only if it starts like a header, otherwise it is all body
    const all = buf.toString('latin1');
    return /^[!-9;-~]+:/.test(all) ? { head: all, body: Buffer.alloc(0) } : { head: '', body: buf };
  }
  return { head: buf.subarray(0, i).toString('latin1'), body: buf.subarray(i + sep) };
}

function transferDecode(body, encoding) {
  const enc = String(encoding ?? '').trim().toLowerCase();
  if (enc === 'base64') return Buffer.from(body.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, ''), 'base64');
  if (enc === 'quoted-printable') return qpBytes(body.toString('latin1'));
  return body;
}

/** Header values arrive as bytes; a raw 8-bit (UTF-8) header is read as UTF-8, then encoded words decoded. */
const headerText = (v) => decodeWords(Buffer.from(v ?? '', 'latin1').toString('utf8'));

/** A MIME part: { headers, type, params, body (decoded Buffer), parts (for multipart) }. */
function parsePart(buf, depth = 0) {
  const { head, body } = splitHead(buf);
  const headers = parseHeaders(head);
  const ct = parseContentType(headers.get('content-type')?.[0]);
  const part = { headers, type: ct.type, params: ct.params, body: null, parts: [] };
  if (ct.type.startsWith('multipart/') && ct.params.boundary && depth < 8) {
    const text = body.toString('latin1');
    const delim = `--${ct.params.boundary}`;
    const pieces = text.split(new RegExp(`(?:^|\\r?\\n)${delim.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?[ \\t]*(?:\\r?\\n|$)`));
    for (const p of pieces.slice(1)) {
      if (!p.trim()) continue;
      part.parts.push(parsePart(Buffer.from(p, 'latin1'), depth + 1));
    }
    return part;
  }
  part.body = transferDecode(body, headers.get('content-transfer-encoding')?.[0]);
  return part;
}

function* walk(part) {
  yield part;
  for (const p of part.parts) yield* walk(p);
}

const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", rsquo: "'", lsquo: "'", sbquo: "'", rdquo: '"', ldquo: '"', bdquo: '"', ndash: '-', mdash: '-', minus: '-',
  hellip: '...', bull: '-', middot: '-', zwnj: '', zwj: '', shy: '', copy: '(c)', reg: '(R)', trade: '(TM)', ensp: ' ', emsp: ' ', thinsp: ' ' };

/** One HTML entity as text. An impossible code point is dropped: a strange email must never stop the reader. */
function entity(whole, name) {
  if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? whole;
  const code = /^#x/i.test(name) ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : '';
}

// private-use characters that stand for <blockquote> and </blockquote> while the other tags are taken out
const QUOTE_OPEN = '\uE000';
const QUOTE_CLOSE = '\uE001';

/**
 * Readable text from HTML: no tags, no scripts or styles, entities as characters. A line inside a
 * <blockquote>, where most mail programs put what is being answered, is marked "> " as it would be in
 * a plain-text reply, so that newText() leaves it out.
 */
export function htmlToText(html) {
  const text = String(html)
    .replace(/[\uE000\uE001]/g, '')
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<blockquote\b[^>]*>/gi, `\n${QUOTE_OPEN}`).replace(/<\/blockquote>/gi, `${QUOTE_CLOSE}\n`)
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{2,8});/gi, entity);
  let depth = 0;
  const lines = text.split('\n').map((line) => {
    const quoted = depth > 0 || line.startsWith(QUOTE_OPEN);
    for (const c of line) {
      if (c === QUOTE_OPEN) depth += 1;
      else if (c === QUOTE_CLOSE) depth = Math.max(0, depth - 1);
    }
    const plain = line.replace(/[\uE000\uE001]/g, '');
    return quoted && plain.trim() ? `> ${plain.trim()}` : plain;
  });
  return lines.join('\n').replace(/[ \t]+/g, ' ').replace(/\n /g, '\n').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}

const textOf = (p) => decodeBytes(p.body ?? Buffer.alloc(0), p.params.charset);

/** "Name <a@b.c>" -> { name, address }; the address lower-cased. */
export function parseAddress(value) {
  const v = headerText(value).trim();
  const angle = /<([^<>\s]+@[^<>\s]+)>/.exec(v);
  const address = (angle?.[1] ?? /[^\s<>"',;:()]+@[^\s<>"',;:()]+/.exec(v)?.[0] ?? '').toLowerCase().replace(/^mailto:/, '') || null;
  const name = angle ? v.slice(0, angle.index).trim().replace(/^"|"$/g, '').trim() || null : null;
  return { name, address };
}

const ids = (v) => (String(v ?? '').match(/<[^<>\s]+>/g) ?? []).map((s) => s.toLowerCase());

/** "Status: 5.1.1" style fields of one block of a delivery report. */
function fields(text) {
  return parseHeaders(String(text).trim());
}

function parseDsn(reportText) {
  const blocks = String(reportText).split(/\r?\n\s*\r?\n/).map(fields);
  const recipients = [];
  for (const b of blocks.slice(1).length ? blocks.slice(1) : blocks) {
    const status = /(\d\.\d{1,3}\.\d{1,3})/.exec(b.get('status')?.[0] ?? '')?.[1] ?? null;
    const recipient = (b.get('final-recipient')?.[0] ?? b.get('original-recipient')?.[0] ?? '').split(';').pop().trim().toLowerCase() || null;
    if (!status && !recipient) continue;
    recipients.push({ recipient, action: (b.get('action')?.[0] ?? '').toLowerCase() || null, status, diagnostic: b.get('diagnostic-code')?.[0]?.slice(0, 500) ?? null });
  }
  return recipients;
}

const BOUNCE_FROM = /^(mailer-daemon|postmaster|mail-daemon|mailer|bounce[s]?)@/i;
const BOUNCE_SUBJECT = /undeliver|delivery status notification|delivery (has )?failed|mail delivery (failed|subsystem)|returned mail|failure notice|delivery failure|could not be delivered|non-?delivery/i;
const AUTO_SUBJECT = /^(auto(matic)?\s*(reply|response|antwort)|out of (the )?office|ooo\b|away from (the )?office|on leave|i am (currently )?(out|away)|autoreply|auto:)|स्वचालित (उत्तर|जवाब)/i;

/**
 * Everything the engine reads from one raw email. Returns:
 *   { messageId, inReplyTo, references, from, to, subject, date, text, auto: { yes, why },
 *     report: null | { kind: 'delivery' | 'feedback', recipients, originalMessageId, feedbackType },
 *     looksLikeBounce }
 */
export function parseMessage(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
  let root;
  try {
    root = parsePart(buf);
  } catch {
    root = { headers: new Map(), type: 'text/plain', params: {}, body: buf, parts: [] };
  }
  const h = (name) => root.headers.get(name)?.[0] ?? null;
  const subject = headerText(h('subject') ?? '').replace(/\s+/g, ' ').trim();
  const from = parseAddress(h('from') ?? '');
  const date = h('date') ? new Date(h('date')) : null;

  let plain = null;
  let html = null;
  let report = null;
  for (const p of walk(root)) {
    if (p.parts.length) continue;
    const disposition = String(p.headers.get('content-disposition')?.[0] ?? '').toLowerCase();
    if (p.type === 'text/plain' && plain === null && !disposition.startsWith('attachment')) plain = textOf(p);
    else if (p.type === 'text/html' && html === null && !disposition.startsWith('attachment')) html = textOf(p);
    else if (p.type === 'message/delivery-status' || p.type === 'message/global-delivery-status') {
      report = { kind: 'delivery', recipients: parseDsn(textOf(p)), originalMessageId: null, feedbackType: null };
    } else if (p.type === 'message/feedback-report') {
      const f = fields(textOf(p));
      // the complained-about recipient, for reports whose copy of the email has no Message-ID (redacted ones)
      const rcpt = parseAddress(f.get('original-rcpt-to')?.[0] ?? '').address;
      report = { kind: 'feedback', recipients: rcpt ? [{ recipient: rcpt, action: null, status: null, diagnostic: null }] : [], originalMessageId: null,
        feedbackType: (f.get('feedback-type')?.[0] ?? 'abuse').toLowerCase() };
    }
  }
  // the original message (or its headers) inside a report tells which of our emails it is about
  if (report) {
    for (const p of walk(root)) {
      if (['message/rfc822', 'text/rfc822-headers', 'message/rfc822-headers', 'message/global', 'message/global-headers'].includes(p.type)) {
        const inner = parseHeaders(splitHead(p.body ?? Buffer.alloc(0)).head);
        const mid = ids(inner.get('message-id')?.[0])[0];
        if (mid) report.originalMessageId = mid;
        const to = parseAddress(inner.get('to')?.[0] ?? '').address;
        if (report.kind === 'feedback' && !report.recipients.length && to) report.recipients.push({ recipient: to, action: null, status: null, diagnostic: null });
      }
    }
  }
  let text = plain ?? (html ? htmlToText(html) : '');
  text = text.replace(/\r\n?/g, '\n');
  if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);

  const autoWhy = [];
  const autoSubmitted = (h('auto-submitted') ?? '').toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') autoWhy.push(`Auto-Submitted: ${autoSubmitted}`);
  if (h('x-autoreply') || h('x-autorespond') || h('x-autoresponse')) autoWhy.push('an auto-reply header');
  if (/^(auto_reply|auto-reply|bulk|junk|list)$/i.test(h('precedence') ?? '')) autoWhy.push(`Precedence: ${h('precedence')}`);
  if (/\boof\b|\bautoreply\b|\ball\b/i.test(h('x-auto-response-suppress') ?? '') && AUTO_SUBJECT.test(subject)) autoWhy.push('an Outlook automatic reply');
  if (AUTO_SUBJECT.test(subject)) autoWhy.push('the subject says it is automatic');

  // a bounce without a proper report: the sender and subject say so, and the text names a status
  let looksLikeBounce = Boolean(report?.kind === 'delivery');
  if (!report && (BOUNCE_FROM.test(from.address ?? '') || BOUNCE_SUBJECT.test(subject)) && BOUNCE_SUBJECT.test(`${subject}\n${text.slice(0, 2000)}`)) {
    looksLikeBounce = true;
    // never the start of an IP address ("host 2.16.5.4 said: user unknown")
    const status = /(?<![\d.])([245]\.\d{1,3}\.\d{1,3})(?!\d|\.\d)/.exec(text)?.[1] ?? (/(?<![\d.])(5[0-5]\d)(?!\d|\.\d)/.exec(text) ? '5.0.0' : null);
    const recipient = /(?:to|recipient|address)[^@\n]{0,40}?<?([^\s<>@]+@[^\s<>@]+\.[a-z]{2,})>?/i.exec(text)?.[1]?.toLowerCase() ?? null;
    report = { kind: 'delivery', recipients: [{ recipient, action: status?.startsWith('5') ? 'failed' : status ? 'delayed' : null, status, diagnostic: text.slice(0, 500) }],
      originalMessageId: ids(/message-id:\s*(<[^>]+>)/i.exec(text)?.[1])[0] ?? null, feedbackType: null, heuristic: true };
  }

  return {
    messageId: ids(h('message-id'))[0] ?? null,
    inReplyTo: ids(h('in-reply-to'))[0] ?? null,
    references: ids(h('references')),
    from,
    to: parseAddress(h('to') ?? ''),
    subject,
    date: date && !Number.isNaN(date.getTime()) ? date : null,
    text,
    auto: { yes: autoWhy.length > 0, why: autoWhy },
    report,
    looksLikeBounce,
  };
}

const QUOTE_HEAD = [
  /^\s*On .{3,200}(wrote|écrit)\s*:\s*$/im,                 // Gmail, Apple Mail
  /^[ \t]*On\b(?=[^\n]*\d)[^\n]{3,200}(?:\n[^\n]{0,200}){1,2}?\b(wrote|écrit)\s*:[ \t]*$/im,      // the same, wrapped over two or three lines
  /^[ \t]*-{2,}\s*On\b[^\n]{3,300}(?:\n[^\n]{0,200}){0,2}?\bwrote\s*:?\s*-{2,}/im,               // Zoho Mail: ---- On <date> <name> wrote ----
  /^\s*-{2,}\s*Original Message\s*-{2,}/im,                  // Outlook
  /^\s*_{10,}\s*$/m,                                          // Outlook web
  /^\s*\*?From:\*?\s.+\n\s*\*?(Sent|Date):\*?\s.+/im,        // Outlook headers block
  /^[^\n]{0,120}(?<![\p{L}\p{M}])को\s[^\n]{3,200}(?:\n[^\n]{1,200})?ने लिखा\s*:?\s*$/mu,           // Gmail in Hindi, with its date before को
  /^\s*-{2,}\s*Forwarded message\s*-{2,}/im,
];

/**
 * The new part of a reply: quoted history, '>' lines and the signature are left out. A reply written
 * below the quote (nothing above the "On ... wrote:" line) keeps the unquoted lines after it.
 */
export function newText(text) {
  const all = String(text ?? '').replace(/\r\n?/g, '\n');
  let cut = all.length;
  for (const rx of QUOTE_HEAD) {
    const m = rx.exec(all);
    if (m && m.index < cut) cut = m.index;
  }
  let t = all.slice(0, cut);
  if (!t.trim() && cut < all.length) t = all.slice(cut).split('\n').slice(1).join('\n');      // bottom-posted
  t = t.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n');
  const sig = t.search(/^-- ?$/m);
  if (sig > 0) t = t.slice(0, sig);
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

// links are left out: the draft holds a placeholder where the email had the founder's own link
const squash = (s) => String(s ?? '').normalize('NFC').replace(/https?:\/\/\S+|\{\{[a-z_]+\}\}/g, ' ').replace(/[\u2018\u2019]/g, "'").replace(/[\u201C\u201D]/g, '"').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * The reply without anything we wrote ourselves: whatever a mail program does to the history it quotes,
 * our own closing ("reply unsubscribe and we will not write again") must never be read as the
 * founder's words. `ours` is the body of the email being answered; a line of the reply (16 characters
 * or more) that is found in it is ours. Shorter ones stay: a founder may well write "unsubscribe".
 */
export function withoutOurText(text, ours) {
  const mine = squash(ours);
  if (!mine) return text;
  return String(text ?? '').split('\n').filter((l) => {
    const line = squash(l);
    return line.length < 16 || !mine.includes(line);
  }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const NO_SUCH_ADDRESS = /\bno such (user|recipient|mailbox|address|account|person)\b|\b(unknown|invalid|non-?existent) (user|recipient|mailbox|address|account)\b|\b(user|recipient|mailbox|address|account|e-?mail)\b[^.\n]{0,60}\b(unknown|not found|(does|do|did) ?(not|n[o']?t) exist|couldn'?t be found|could not be found|not exist|no longer (exists|available|valid|active)|has been (disabled|deactivated|deleted))\b|\buser unknown\b/i;

/**
 * What a failed delivery says about the address (the same rule as a direct refusal, smtp.js):
 *   'hard'      the address does not exist or was closed (5.1.x, 5.2.1, or the server says so in words):
 *               never write to it again
 *   'soft'      a temporary problem (4.x.x, or a notice that delivery is delayed)
 *   'refused'   refused for good for another reason (5.7.1 our reputation or their policy, 5.2.2 a full
 *               mailbox): it did not arrive, and the address may be fine
 *   'unknown'   the report gives no reason: a person reads it
 */
export function bounceKind(rcpt) {
  const status = rcpt?.status ?? '';
  if (/^delayed$/i.test(rcpt?.action ?? '') || status.startsWith('4')) return 'soft';
  if (/^5\.(1\.(?![78]$)\d+|2\.1)$/.test(status)) return 'hard';
  if (status !== '5.2.2' && NO_SUCH_ADDRESS.test(String(rcpt?.diagnostic ?? '').replace(/\s+/g, ' '))) return 'hard';
  return status.startsWith('5') ? 'refused' : 'unknown';
}
