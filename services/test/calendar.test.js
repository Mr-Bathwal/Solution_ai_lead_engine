// The engine goes live across a year end, in IST (UTC+05:30): 00:00 IST on 1 January is 18:30 UTC on
// 31 December. Every month, day and window must be the Indian one. These tests pin the edges.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { istMonth as serverMonth } from '../src/admin/server.js';
import { imapDate } from '../src/inbound/imap.js';
import { nextWindowOpen } from '../src/outreach/gate.js';
import { istMonth } from '../src/outreach/meter.js';
import { rfc5322Date } from '../src/outreach/mime.js';
import { warmupLogged } from '../src/ops/preflight.js';

const caps = { email: { send_window_ist: ['10:00', '17:30'] } };
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

describe('calendar edges at the year end (IST)', () => {
  test('the month turns at IST midnight, not UTC midnight', () => {
    for (const f of [istMonth, serverMonth]) {
      assert.equal(f(new Date('2026-12-31T18:29:59Z')), '2026-12');
      assert.equal(f(new Date('2026-12-31T18:30:00Z')), '2027-01');
      assert.equal(f(new Date('2026-12-31T23:30:00Z')), '2027-01');   // the 05:00 IST nightly
    }
  });

  test('email Date header and IMAP search day are Indian', () => {
    assert.equal(rfc5322Date(new Date('2026-12-31T18:30:00Z')), 'Fri, 1 Jan 2027 00:00:00 +0530');
    assert.equal(rfc5322Date(new Date('2026-12-31T18:29:59Z')), 'Thu, 31 Dec 2026 23:59:59 +0530');
    assert.equal(imapDate(new Date('2026-12-31T18:30:00Z')), '1-Jan-2027');
    assert.equal(imapDate(new Date('2026-12-31T18:29:00Z')), '31-Dec-2026');
  });

  test('the send window carries over the new year and skips the weekend', () => {
    // Thu 31 Dec 2026, 18:00 IST: the window has closed, so the next is Fri 1 Jan, 10:00 IST
    assert.equal(nextWindowOpen(new Date('2026-12-31T12:30:00Z'), caps, WEEKDAYS).toISOString(), '2027-01-01T04:30:00.000Z');
    // Fri 1 Jan 2027, 18:00 IST: the next sending day is Mon 4 Jan
    assert.equal(nextWindowOpen(new Date('2027-01-01T12:30:00Z'), caps, WEEKDAYS).toISOString(), '2027-01-04T04:30:00.000Z');
    // inside the window: now
    const inside = new Date('2026-12-31T06:00:00Z');                    // 11:30 IST
    assert.equal(nextWindowOpen(inside, caps, WEEKDAYS).getTime(), inside.getTime());
    // 00:10 IST on 1 Jan (still 31 Dec in UTC): later the same Indian day, not 31 Dec
    assert.equal(nextWindowOpen(new Date('2026-12-31T18:40:00Z'), caps, WEEKDAYS).toISOString(), '2027-01-01T04:30:00.000Z');
  });

  test('no sending day at all is an error, not a silent stop', () => {
    assert.throws(() => nextWindowOpen(new Date('2026-12-31T06:00:00Z'), caps, []), /no sending day/);
  });
});

describe('the warm-up log', () => {
  const csv = 'date,weekday,day,mailbox,target_sent,sent,replies_received,notes\n'
    + '2026-10-28,Wed,1,mailbox-1,5,5,1,\n2026-10-28,Wed,1,mailbox-2,5,,,\n'
    + '2026-10-29,Thu,2,mailbox-1,5,0,,\n2026-10-29,Thu,2,mailbox-2,5,6,,\n2027-01-05,Tue,3,mailbox-1,5,,,\n';
  test('counts the mailbox-days due so far and those with a send logged', () => {
    assert.deepEqual(warmupLogged(csv, '2026-12-22'), { due: 4, logged: 2 });   // 0 sent is not a send; 2027 is not due
    assert.deepEqual(warmupLogged(csv, '2026-10-28'), { due: 2, logged: 1 });
  });
  test('a file without date or sent columns is not read as a log', () => {
    assert.equal(warmupLogged('a,b\n1,2\n', '2026-12-22'), null);
  });
});
