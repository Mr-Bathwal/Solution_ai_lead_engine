import { addDays } from './deadlines.js';

/**
 * A calendar file (RFC 5545) of whole-day events, for any calendar app. Each event keeps its uid, so
 * importing a newer file corrects a date instead of adding a second one.
 */

const escape = (s) => String(s).replace(/[\\;,]/g, '\\$&').replace(/\r\n|\r|\n/g, '\\n');
const compact = (day) => day.replaceAll('-', '');

/** A content line is at most 75 octets; the rest continues after a line break and a space. */
function fold(line) {
  const lines = [''];
  let size = 0;
  for (const char of line) {              // by character, so a multi-byte one is never cut
    const n = Buffer.byteLength(char);
    if (size + n > 75) {
      lines.push(' ');
      size = 1;
    }
    lines[lines.length - 1] += char;
    size += n;
  }
  return lines.join('\r\n');
}

/**
 * @param {{ uid: string, day: string, title: string, text: string, url?: string|null }[]} events
 * @param {{ producer: string, now: Date, remindDaysBefore?: number }} options the reminder rings at
 *   09:00 that many days before, in the apps that keep an imported file's reminders
 */
export function calendarFile(events, { producer, now, remindDaysBefore = 7 }) {
  const stamp = `${now.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`;
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', `PRODID:-//${escape(producer)}//EN`, 'CALSCALE:GREGORIAN'];
  for (const e of events) {
    lines.push('BEGIN:VEVENT', `UID:${e.uid}`, `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${compact(e.day)}`, `DTEND;VALUE=DATE:${compact(addDays(e.day, 1))}`,
      `SUMMARY:${escape(e.title)}`, `DESCRIPTION:${escape(e.text)}`, ...(e.url ? [`URL:${e.url}`] : []), 'TRANSP:TRANSPARENT',
      'BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${escape(e.title)}`, `TRIGGER:-P${remindDaysBefore - 1}DT15H`, 'END:VALARM', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return `${lines.map(fold).join('\r\n')}\r\n`;
}
