import net from 'node:net';
import tls from 'node:tls';

/**
 * A small, read-only IMAP client (RFC 3501) for the outreach mailboxes: implicit TLS on port 993,
 * LOGIN, LIST, EXAMINE, UID SEARCH and UID FETCH of BODY.PEEK[]. EXAMINE opens the folder
 * read-only and BODY.PEEK leaves the \Seen flag alone, so reading never changes the mailbox: the
 * person who answers replies still sees every new email as unread.
 *
 * Kept in the engine, like the SMTP client, because it needs exactly this much: a few dozen emails a
 * day, fetched by UID after the last one read. Each fetch is cut at `maxBytes`, which is plenty for
 * the text of a reply or a delivery report and keeps a large attachment out of memory.
 *
 * Plain, unencrypted IMAP is refused unless `insecurePlain` is set, which only the tests do.
 */

export class ImapError extends Error {
  constructor(message, { stage = null, status = null } = {}) {
    super(message);
    this.name = 'ImapError';
    this.stage = stage;
    this.status = status;
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** A Date as IMAP's search date, "18-Nov-2026" (IST calendar day). */
export function imapDate(at) {
  const d = new Date(at.getTime() + 5.5 * 3_600_000);
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

/** "02-Nov-2026 10:15:00 +0530" -> Date, or null. */
export function parseInternalDate(s) {
  const m = /^\s?(\d{1,2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2})$/.exec(s ?? '');
  if (!m) return null;
  const month = MONTHS.indexOf(m[2][0].toUpperCase() + m[2].slice(1).toLowerCase());
  if (month < 0) return null;
  const utc = Date.UTC(Number(m[3]), month, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
  const offset = (Number(m[8]) * 60 + Number(m[9])) * 60_000 * (m[7] === '+' ? 1 : -1);
  return new Date(utc - offset);
}

/** A quoted IMAP string. Refuses what cannot be quoted, rather than sending a command it changed. */
function quote(s) {
  const v = String(s ?? '');
  if (/[\r\n\0]/.test(v)) throw new ImapError('a login value contains a line break', { stage: 'login' });
  return `"${v.replace(/["\\]/g, (c) => `\\${c}`)}"`;
}

/**
 * Reads IMAP responses from a socket as units: one line, and for every literal ("{123}" at the end of
 * a line) the 123 bytes that follow and the rest of the line after them. Returns
 * { line, literals: [Buffer] }, where `line` has each literal replaced by "{n}".
 */
class ResponseReader {
  constructor(socket, timeoutMs) {
    this.buf = Buffer.alloc(0);
    this.waiting = null;
    this.error = null;
    this.timeoutMs = timeoutMs;
    socket.on('data', (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.wake();
    });
    socket.on('error', (err) => { this.error = err; this.wake(); });
    socket.on('close', () => { this.error ??= new Error('the connection closed'); this.wake(); });
  }

  wake() {
    const w = this.waiting;
    this.waiting = null;
    w?.();
  }

  async #more(stage) {
    if (this.error) throw new ImapError(`${stage}: ${this.error.message}`, { stage });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new ImapError(`${stage}: no answer from the server`, { stage })), this.timeoutMs);
      this.waiting = () => { clearTimeout(t); resolve(); };
    });
    if (this.error && !this.buf.length) throw new ImapError(`${stage}: ${this.error.message}`, { stage });
  }

  async #line(stage) {
    for (;;) {
      const i = this.buf.indexOf('\r\n');
      if (i >= 0) {
        const line = this.buf.subarray(0, i).toString('latin1');
        this.buf = this.buf.subarray(i + 2);
        return line;
      }
      await this.#more(stage);
    }
  }

  async #bytes(n, stage) {
    while (this.buf.length < n) await this.#more(stage);
    const out = Buffer.from(this.buf.subarray(0, n));
    this.buf = this.buf.subarray(n);
    return out;
  }

  async read(stage) {
    let line = '';
    const literals = [];
    for (;;) {
      const part = await this.#line(stage);
      line += part;
      const m = /\{(\d+)\}$/.exec(part);
      if (!m) return { line, literals };
      literals.push(await this.#bytes(Number(m[1]), stage));
    }
  }
}

/** Given as `folder` to readNew: the mailbox's Spam folder, whatever the provider calls it. */
export const SPAM = '\\Junk';
const SPAM_NAMES = ['spam', 'junk', 'junk e-mail', 'junk email', 'junk mail', 'bulk mail'];

/** One LIST answer as { flags, delimiter, name }, with the name as the server spells it; null for anything else. */
export function parseList({ line, literals = [] }) {
  const m = /^\* LIST \(([^)]*)\) (?:"((?:[^"\\]|\\.)*)"|NIL) (.+)$/i.exec(line);
  if (!m) return null;
  const unescape = (s) => s.replace(/\\(.)/g, '$1');
  const name = /^\{\d+\}$/.test(m[3]) ? literals.at(-1)?.toString('latin1') : /^".*"$/.test(m[3]) ? unescape(m[3].slice(1, -1)) : m[3];
  return name ? { flags: m[1].toLowerCase().split(/\s+/).filter(Boolean), delimiter: m[2] === undefined ? null : unescape(m[2]), name } : null;
}

export class ImapClient {
  /** `opts`: { host, port = 993, user, pass, timeoutMs = 30000, insecurePlain = false }. */
  constructor(opts) {
    this.opts = { port: 993, timeoutMs: 30_000, insecurePlain: false, ...opts };
    this.tagN = 0;
    this.socket = null;
    this.reader = null;
  }

  async connect() {
    const { host, port, timeoutMs, insecurePlain } = this.opts;
    if (!host) throw new ImapError('no IMAP host configured', { stage: 'connect' });
    this.socket = await new Promise((resolve, reject) => {
      const s = insecurePlain
        ? net.connect({ host, port }, () => resolve(s))
        : tls.connect({ host, port, servername: host }, () => resolve(s));
      s.setTimeout(timeoutMs, () => s.destroy(new Error('timed out')));
      s.once('error', reject);
    });
    this.socket.on('error', () => {});
    this.reader = new ResponseReader(this.socket, timeoutMs);
    const greeting = await this.reader.read('greeting');
    if (!/^\* (OK|PREAUTH)\b/i.test(greeting.line)) throw new ImapError(`the server refused the connection: ${greeting.line}`, { stage: 'greeting' });
    await this.command(`LOGIN ${quote(this.opts.user)} ${quote(this.opts.pass)}`, 'login');
  }

  /** Sends one command and collects its untagged responses. Throws unless the server answers OK. */
  async command(text, stage) {
    this.tagN += 1;
    const tag = `L${this.tagN}`;
    this.socket.write(`${tag} ${text}\r\n`);
    const untagged = [];
    for (;;) {
      const r = await this.reader.read(stage);
      if (r.line.startsWith(`${tag} `)) {
        const status = r.line.slice(tag.length + 1).split(' ')[0].toUpperCase();
        if (status !== 'OK') throw new ImapError(`${stage}: ${r.line.slice(tag.length + 1)}`, { stage, status });
        return { untagged, text: r.line };
      }
      if (r.line.startsWith('+')) throw new ImapError(`${stage}: the server asked for more than this client sends`, { stage });
      untagged.push(r);
    }
  }

  /** Opens a folder read-only. Returns { uidvalidity, uidnext, exists }. */
  async examine(folder = 'INBOX') {
    const r = await this.command(`EXAMINE ${quote(folder)}`, 'examine');
    const all = r.untagged.map((u) => u.line).join('\n');
    const num = (rx) => { const m = rx.exec(all); return m ? Number(m[1]) : null; };
    return { uidvalidity: num(/\[UIDVALIDITY (\d+)\]/i) ?? 0, uidnext: num(/\[UIDNEXT (\d+)\]/i), exists: num(/^\* (\d+) EXISTS/im) ?? 0 };
  }

  /**
   * The Spam folder's name, or null when the server shows none. The \Junk mark (RFC 6154) decides, so a
   * folder named in another language is found too; a server without marks is matched on the usual names.
   */
  async findSpam() {
    const r = await this.command('LIST "" "*"', 'list');
    const folders = r.untagged.map(parseList).filter((f) => f && !f.flags.includes('\\noselect') && !f.flags.includes('\\nonexistent'));
    const last = (f) => (f.delimiter ? f.name.split(f.delimiter).at(-1) : f.name).toLowerCase();
    return (folders.find((f) => f.flags.includes('\\junk')) ?? SPAM_NAMES.map((n) => folders.find((f) => last(f) === n)).find(Boolean))?.name ?? null;
  }

  /** UIDs of messages with UID >= `fromUid`, or received on or after `since` (a Date). */
  async searchUids({ fromUid = null, since = null } = {}) {
    const criteria = fromUid ? `UID ${fromUid}:*` : since ? `SINCE ${imapDate(since)}` : 'ALL';
    const r = await this.command(`UID SEARCH ${criteria}`, 'search');
    const uids = [];
    for (const u of r.untagged) {
      const m = /^\* SEARCH\b(.*)$/i.exec(u.line);
      if (m) uids.push(...m[1].trim().split(/\s+/).filter(Boolean).map(Number));
    }
    // "n:*" always includes the newest message, even when its UID is below n
    return [...new Set(uids)].filter((n) => Number.isInteger(n) && n > 0 && (!fromUid || n >= fromUid)).sort((a, b) => a - b);
  }

  /** One message: { uid, internalDate, size, raw (Buffer, at most maxBytes), truncated }. */
  async fetch(uid, { maxBytes = 262_144 } = {}) {
    const r = await this.command(`UID FETCH ${uid} (UID INTERNALDATE RFC822.SIZE BODY.PEEK[]<0.${maxBytes}>)`, 'fetch');
    for (const u of r.untagged) {
      if (!/^\* \d+ FETCH \(/i.test(u.line)) continue;
      const got = Number(/\bUID (\d+)/i.exec(u.line)?.[1]);
      if (got !== uid) continue;
      const size = Number(/RFC822\.SIZE (\d+)/i.exec(u.line)?.[1] ?? 0);
      const raw = u.literals[0] ?? Buffer.alloc(0);
      return { uid, internalDate: parseInternalDate(/INTERNALDATE "([^"]+)"/i.exec(u.line)?.[1]), size, raw, truncated: size > raw.length };
    }
    return null;
  }

  /** Drops the connection without a word: for one that already failed or hangs. */
  destroy() {
    this.socket?.destroy();
  }

  async logout() {
    try {
      await this.command('LOGOUT', 'logout');
    } catch {
      // the server may close the connection before answering; the session is over either way
    } finally {
      this.socket?.end();
      this.socket?.destroy();
    }
  }
}

/** How many times one read reconnects after a message that broke the connection. */
const MAX_RECONNECTS = 3;

/**
 * The emails after `afterUid` (or, the first time or after a UIDVALIDITY change, since `since`), at
 * most `limit`, oldest first, plus `retryUids` (stored but never finished) fetched again first. Returns
 * { uidvalidity, messages, more, refused: [{ uid, error }] the server would not give, gone: retry
 * UIDs no longer in the folder, stopped: why the read ended early, or null }. With `folder` SPAM it
 * finds the Spam folder first, and returns { missing: true } when the server shows none.
 *
 * One message never holds up the mailbox: when the server refuses it, hangs or drops the connection
 * over it, the read reconnects and carries on after it. Only when the server cannot be reached again
 * does it stop; what was fetched is still handed over, and that message is not blamed.
 */
export async function readNew(opts, { folder: wanted = 'INBOX', uidvalidity = null, afterUid = null, since, limit = 200, maxBytes, retryUids = [] } = {}) {
  let client = new ImapClient(opts);
  let alive = true;
  await client.connect();
  try {
    const folder = wanted === SPAM ? await client.findSpam() : wanted;
    if (!folder) return { missing: true, uidvalidity: null, messages: [], more: false, refused: [], gone: [], stopped: null };
    const box = await client.examine(folder);
    const sameBox = uidvalidity !== null && box.uidvalidity === uidvalidity && afterUid;
    const uids = await client.searchUids(sameBox ? { fromUid: afterUid + 1 } : { since });
    const again = box.uidvalidity === uidvalidity ? retryUids.filter((u) => !uids.includes(u)) : [];
    const messages = [];
    const refused = [];
    const gone = [];
    let stopped = null;
    let reconnects = 0;
    for (const uid of [...again, ...uids.slice(0, limit)]) {
      let m;
      try {
        m = await client.fetch(uid, { maxBytes });
      } catch (err) {
        if (!['NO', 'BAD'].includes(err?.status)) {      // not an answer: the connection closed or went silent over this message
          client.destroy();
          alive = false;
          if (reconnects >= MAX_RECONNECTS) {
            stopped = `the connection was lost ${reconnects + 1} times: ${err.message}`;
            break;
          }
          reconnects += 1;
          try {
            client = new ImapClient(opts);
            await client.connect();
            alive = true;
            if ((await client.examine(folder)).uidvalidity !== box.uidvalidity) {
              stopped = 'the folder was renumbered during the read';
              break;
            }
          } catch (again_) {
            stopped = `${err.message}; and connecting again failed: ${again_.message}`;
            break;
          }
        }
        refused.push({ uid, error: err.message });     // this one message is reported, the rest still read
        continue;
      }
      if (m) messages.push(m);
      else if (again.includes(uid)) gone.push(uid);
    }
    return { uidvalidity: box.uidvalidity, messages, more: uids.length > limit, refused, gone, stopped };
  } finally {
    if (alive) await client.logout();
    else client.destroy();
  }
}
