import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { simpleParser } from 'mailparser';
import { DAVClient } from 'tsdav';
import { randomUUID } from 'node:crypto';

/**
 * iCloud Mail und Kalender über die Standard-Protokolle (IMAP, SMTP, CalDAV).
 * Anmeldung mit Apple-ID und app-spezifischem Passwort:
 * https://support.apple.com/102654 · Servereinstellungen: https://support.apple.com/121539
 */
export type ICloudConfig = { user: string; password: string; from: string; timezone: string };

export function icloudConfig(env = process.env, timezone = 'Europe/Berlin'): ICloudConfig | undefined {
  const user = env.ICLOUD_USER?.trim();
  const password = env.ICLOUD_APP_PASSWORD?.trim();
  if (!user || !password) return undefined;
  return { user, password, from: env.MAIL_FROM?.trim() || user, timezone };
}

export type MailSummary = { uid: number; date: string; from: string; subject: string; unread: boolean };

async function withImap<T>(cfg: ICloudConfig, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const client = new ImapFlow({
    host: 'imap.mail.me.com',
    port: 993,
    secure: true,
    auth: { user: cfg.user, pass: cfg.password },
    logger: false,
  });
  await client.connect();
  const lock = await client.getMailboxLock('INBOX');
  try {
    return await fn(client);
  } finally {
    lock.release();
    await client.logout().catch(() => {});
  }
}

/** Neueste Mails im Posteingang, optional nur ungelesene oder mit Suchbegriff. */
export async function listMails(cfg: ICloudConfig, opts: { unreadOnly?: boolean; query?: string; limit?: number }): Promise<MailSummary[]> {
  return withImap(cfg, async (c) => {
    const criteria: Record<string, unknown> = {};
    if (opts.unreadOnly) criteria.seen = false;
    if (opts.query) criteria.or = [{ subject: opts.query }, { from: opts.query }, { body: opts.query }];
    if (!Object.keys(criteria).length) criteria.since = new Date(Date.now() - 14 * 86_400_000);
    const uids = ((await c.search(criteria, { uid: true })) || []).slice(-(opts.limit ?? 15));
    if (!uids.length) return [];
    const out: MailSummary[] = [];
    for await (const m of c.fetch(uids, { envelope: true, flags: true, uid: true }, { uid: true })) {
      const f = m.envelope?.from?.[0];
      out.push({
        uid: m.uid,
        date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : '',
        from: f ? `${f.name ?? ''} <${f.address ?? ''}>`.trim() : '?',
        subject: m.envelope?.subject ?? '(ohne Betreff)',
        unread: !m.flags?.has('\\Seen'),
      });
    }
    return out.reverse();
  });
}

/** Eine Mail als Text (ohne sie als gelesen zu markieren). */
export async function readMail(cfg: ICloudConfig, uid: number): Promise<string> {
  return withImap(cfg, async (c) => {
    const m = await c.fetchOne(String(uid), { source: true }, { uid: true });
    if (!m || !m.source) return 'nicht gefunden';
    const p = await simpleParser(m.source);
    const from = p.from?.text ?? '?';
    const body = (p.text ?? '').trim().slice(0, 8000);
    return `Von: ${from}\nAn: ${[p.to].flat().map((t) => t?.text).join(', ')}\nDatum: ${p.date?.toISOString() ?? ''}\nBetreff: ${p.subject ?? ''}\n\n${body}`;
  });
}

export async function sendMail(cfg: ICloudConfig, mail: { to: string; subject: string; text: string }) {
  const t = nodemailer.createTransport({
    host: 'smtp.mail.me.com',
    port: 587,
    secure: false,
    requireTLS: true,
    auth: { user: cfg.user, pass: cfg.password },
  });
  const info = await t.sendMail({ from: cfg.from, to: mail.to, subject: mail.subject, text: mail.text });
  return info.messageId;
}

// ---------- Kalender (CalDAV) ----------

async function dav(cfg: ICloudConfig) {
  const client = new DAVClient({
    serverUrl: 'https://caldav.icloud.com',
    credentials: { username: cfg.user, password: cfg.password },
    authMethod: 'Basic',
    defaultAccountType: 'caldav',
  });
  await client.login();
  const calendars = (await client.fetchCalendars()).filter((c) => !c.components || c.components.includes('VEVENT'));
  return { client, calendars };
}

const nameOf = (c: { displayName?: unknown; url: string }) => (typeof c.displayName === 'string' ? c.displayName : c.url);

export type CalEvent = { calendar: string; title: string; start: string; end: string; location: string; allDay: boolean };

export async function listEvents(cfg: ICloudConfig, fromIso: string, toIso: string): Promise<CalEvent[]> {
  const { client, calendars } = await dav(cfg);
  const out: CalEvent[] = [];
  for (const cal of calendars) {
    const objs = await client.fetchCalendarObjects({ calendar: cal, timeRange: { start: fromIso, end: toIso }, expand: true });
    for (const o of objs) for (const ev of parseEvents(String(o.data ?? ''))) out.push({ calendar: nameOf(cal), ...ev });
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}

export async function listCalendarNames(cfg: ICloudConfig): Promise<string[]> {
  return (await dav(cfg)).calendars.map(nameOf);
}

export async function createEvent(
  cfg: ICloudConfig,
  ev: { title: string; start: string; end: string; location?: string; notes?: string; calendar?: string },
) {
  const { client, calendars } = await dav(cfg);
  const cal = (ev.calendar && calendars.find((c) => nameOf(c).toLowerCase() === ev.calendar!.toLowerCase())) || calendars[0];
  if (!cal) throw new Error('Kein Kalender gefunden');
  const uid = randomUUID();
  const ics = buildIcs({ ...ev, uid, start: toUtc(ev.start, cfg.timezone), end: toUtc(ev.end, cfg.timezone) });
  const r = await client.createCalendarObject({ calendar: cal, filename: `${uid}.ics`, iCalString: ics });
  if (!r.ok) throw new Error(`Kalender antwortet ${r.status}`);
  return nameOf(cal);
}

// ---------- iCalendar-Helfer ----------

function unfold(ics: string) {
  return ics.replace(/\r?\n[ \t]/g, '');
}

function unescapeText(v: string) {
  return v.replace(/\\n/gi, '\n').replace(/\\([,;\\])/g, '$1');
}

/** Liest VEVENTs aus iCalendar-Text. Zeiten bleiben als iCal-Werte (UTC mit Z, sonst lokal). */
export function parseEvents(ics: string): Omit<CalEvent, 'calendar'>[] {
  const events: Omit<CalEvent, 'calendar'>[] = [];
  for (const block of unfold(ics).split('BEGIN:VEVENT').slice(1)) {
    const body = block.split('END:VEVENT')[0];
    const get = (key: string) => {
      const m = body.match(new RegExp(`^${key}(;[^:\\r\\n]*)?:(.*)$`, 'm'));
      return m ? { params: m[1] ?? '', value: m[2].trim() } : undefined;
    };
    const s = get('DTSTART');
    const e = get('DTEND');
    events.push({
      title: unescapeText(get('SUMMARY')?.value ?? '(ohne Titel)'),
      start: fmtIcal(s?.value ?? ''),
      end: fmtIcal(e?.value ?? s?.value ?? ''),
      location: unescapeText(get('LOCATION')?.value ?? ''),
      allDay: (s?.params ?? '').includes('VALUE=DATE') || /^\d{8}$/.test(s?.value ?? ''),
    });
  }
  return events;
}

function fmtIcal(v: string) {
  const m = v.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
  if (!m) return v;
  return m[4] ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? ''}` : `${m[1]}-${m[2]}-${m[3]}`;
}

/** "2026-12-11T09:30" (Ortszeit) oder ISO mit Offset → UTC-Date. */
export function toUtc(local: string, timeZone: string): Date {
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(local)) return new Date(local);
  const asUtc = new Date(`${local}${local.length <= 10 ? 'T00:00' : ''}Z`);
  const offset = tzOffsetMinutes(asUtc, timeZone);
  const guess = new Date(asUtc.getTime() - offset * 60_000);
  return new Date(asUtc.getTime() - tzOffsetMinutes(guess, timeZone) * 60_000);
}

function tzOffsetMinutes(d: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  return Math.round((asUtc - d.getTime()) / 60_000);
}

const icalDate = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/([,;])/g, '\\$1');

export function buildIcs(ev: { uid: string; title: string; start: Date; end: Date; location?: string; notes?: string }) {
  return [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//PRINCE//DE',
    'BEGIN:VEVENT',
    `UID:${ev.uid}`,
    `DTSTAMP:${icalDate(new Date())}`,
    `DTSTART:${icalDate(ev.start)}`,
    `DTEND:${icalDate(ev.end)}`,
    `SUMMARY:${esc(ev.title)}`,
    ev.location ? `LOCATION:${esc(ev.location)}` : '',
    ev.notes ? `DESCRIPTION:${esc(ev.notes)}` : '',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].filter((l, i, a) => l !== '' || i === a.length - 1).join('\r\n');
}
