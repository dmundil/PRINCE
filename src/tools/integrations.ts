import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { HarnessDeps } from './harness-mcp.ts';
import { config } from '../config.ts';
import { icloudConfig, listMails, readMail, sendMail, listEvents, listCalendarNames, createEvent } from '../integrations/icloud.ts';
import { zuhauseConfig, zuhause } from '../integrations/zuhause.ts';
import { browserConfig } from '../integrations/browser.ts';
import { browserTools, sharedBrowser } from './browser.ts';
import { bankConfig } from '../integrations/bank.ts';
import { bankProviders } from '../integrations/bank-providers.ts';
import { bankTools, BANK_GRANT } from './bank.ts';
import type { InboxEntry } from '../channel/inbox.ts';
import { log } from '../log.ts';

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
const json = (v: unknown) => text(JSON.stringify(v, null, 1));

/** Wrapper: Fehler als Text an den Agent zurückgeben statt den Lauf abzubrechen. */
const safe =
  <A,>(fn: (a: A) => Promise<ReturnType<typeof text>>) =>
  async (a: A) => {
    try {
      return await fn(a);
    } catch (e) {
      return text(`Fehler: ${(e as Error).message}`);
    }
  };

/** Gruppennamen vergleichbar machen: Unicode normalisieren, Leerzeichen trimmen/zusammenfassen, klein. */
export const normName = (n: string) => n.normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('de');

/** ID schlägt Namen; exakter Name (normalisiert) schlägt Teiltreffer. */
export function findGroup<G extends { jid: string; name: string }>(groups: G[], q: { id?: string; name?: string }): G[] {
  const id = q.id?.trim();
  if (id) return groups.filter((g) => g.jid === id || g.jid === `${id}@g.us`);
  const n = normName(q.name ?? '');
  if (!n) return [];
  const exact = groups.filter((g) => normName(g.name) === n);
  return exact.length ? exact : groups.filter((g) => normName(g.name).includes(n));
}

/** Tageszähler für WhatsApp-Nachrichten an andere (Schutz vor Sperren). */
const waSent = { day: '', count: 0 };

/**
 * Werkzeuge für Mail, Kalender, Zuhause, Shop-Browser und WhatsApp an andere.
 * Alles, was nach außen geht (Mail senden, WhatsApp an andere, Termin anlegen), fragt hier
 * im Code per WhatsApp um Freigabe – unabhängig davon, was das Modell tut.
 */
export function integrationTools(
  deps: HarnessDeps,
  agentName: string,
  env = process.env,
  grants: string[] = [],
  run: { bankUsed: boolean } = { bankUsed: false },
): SdkMcpToolDefinition<any>[] {
  const { gate, channel } = deps;
  const approve = (action: string, details: string) => gate.request(agentName, action, details);
  const tools: SdkMcpToolDefinition<any>[] = [];

  const ic = icloudConfig(env, config.timezone);
  if (ic) {
    tools.push(
      tool(
        'mail_list',
        'Listet Mails im iCloud-Posteingang (neueste zuerst). Ohne Filter: letzte 14 Tage.',
        { unread_only: z.boolean().default(false), query: z.string().default(''), limit: z.number().int().min(1).max(50).default(15) },
        safe(async ({ unread_only, query, limit }) => json(await listMails(ic, { unreadOnly: unread_only, query: query || undefined, limit }))),
      ),
      tool('mail_read', 'Liest eine Mail (uid aus mail_list) als Text.', { uid: z.number().int() }, safe(async ({ uid }) => text(await readMail(ic, uid)))),
      tool(
        'mail_send',
        `Sendet eine Mail von ${ic.from}. Fragt den Nutzer vorher automatisch um Freigabe.`,
        { to: z.string(), subject: z.string(), body: z.string() },
        safe(async ({ to, subject, body }) => {
          if (!(await approve(`Mail an ${to} senden`, `Betreff: ${subject}\n\n${body}`))) return text('abgelehnt, nicht gesendet');
          await sendMail(ic, { to, subject, text: body });
          return text('gesendet');
        }),
      ),
      tool(
        'calendar_list',
        'Termine aus allen iCloud-Kalendern in einem Zeitraum. Zeiten als ISO, z. B. 2026-12-11T00:00:00Z.',
        { from: z.string(), to: z.string() },
        safe(async ({ from, to }) => json(await listEvents(ic, new Date(from).toISOString(), new Date(to).toISOString()))),
      ),
      tool('calendar_names', 'Namen der iCloud-Kalender.', {}, safe(async () => json(await listCalendarNames(ic)))),
      tool(
        'calendar_create',
        `Legt einen Termin an. Zeiten als Ortszeit (${config.timezone}) "YYYY-MM-DDTHH:mm". Fragt vorher automatisch um Freigabe.`,
        {
          title: z.string(),
          start: z.string(),
          end: z.string(),
          location: z.string().default(''),
          notes: z.string().default(''),
          calendar: z.string().default('').describe('Kalendername, leer = erster Kalender'),
        },
        safe(async (ev) => {
          const what = `${ev.title}\n${ev.start} bis ${ev.end}${ev.location ? `\nOrt: ${ev.location}` : ''}${ev.calendar ? `\nKalender: ${ev.calendar}` : ''}`;
          if (!(await approve('Termin anlegen', what))) return text('abgelehnt, nicht angelegt');
          return text(`angelegt in ${await createEvent(ic, ev)}`);
        }),
      ),
    );
  }

  const zh = zuhauseConfig(env);
  if (zh) {
    tools.push(
      tool('zuhause_einkauf', 'Offene Einträge der Einkaufsliste in der App Zuhause.', {}, safe(async () => json(await zuhause(zh, 'GET', 'einkauf')))),
      tool(
        'zuhause_einkauf_add',
        'Setzt etwas auf die Einkaufsliste (doppelte werden zusammengeführt).',
        { name: z.string(), urgent: z.boolean().default(false) },
        safe(async (b) => json(await zuhause(zh, 'POST', 'einkauf', b))),
      ),
      tool('zuhause_einkauf_abhaken', 'Hakt einen Eintrag der Einkaufsliste ab (id aus zuhause_einkauf).', { id: z.number().int() }, safe(async ({ id }) => json(await zuhause(zh, 'POST', `einkauf/${id}/abhaken`)))),
      tool('zuhause_aufgaben', 'Offene Aufgaben in der App Zuhause (mit Zuständigkeit und Fälligkeit).', {}, safe(async () => json(await zuhause(zh, 'GET', 'aufgaben')))),
      tool(
        'zuhause_aufgabe_add',
        'Legt eine Aufgabe an. wer: "Dominik", "Leonie" oder "beide" (leer = Dominik). Datum YYYY-MM-DD, Uhrzeit HH:mm.',
        { title: z.string(), notes: z.string().default(''), wer: z.string().default(''), due_date: z.string().optional(), due_time: z.string().optional() },
        safe(async (b) => json(await zuhause(zh, 'POST', 'aufgaben', b))),
      ),
      tool('zuhause_aufgabe_erledigt', 'Hakt eine Aufgabe ab (id aus zuhause_aufgaben).', { id: z.number().int() }, safe(async ({ id }) => json(await zuhause(zh, 'POST', `aufgaben/${id}/erledigt`)))),
    );
  }

  const bc = browserConfig(env, config.dataDir, config.timezone);
  // Agents mit Bankzugriff bekommen keinen Browser: eine aufgerufene URL könnte Kontodaten nach außen tragen.
  if (bc && !grants.includes(BANK_GRANT)) tools.push(...browserTools(sharedBrowser(bc), approve, agentName));

  // Bankdaten nur für Agents mit `grants: [bank]` im Frontmatter.
  if (grants.includes(BANK_GRANT)) {
    const bank = bankConfig(env, bankProviders);
    if (bank)
      tools.push(
        ...bankTools(bank, agentName, (...a) => {
          run.bankUsed = true;
          deps.store.logBankAccess(...a);
        }),
      );
  }

  const sendTo = channel.sendToNumber?.bind(channel);
  if (sendTo && env.WHATSAPP_SEND_TO_OTHERS === '1') {
    const maxPerDay = Number(env.WHATSAPP_MAX_PER_DAY ?? 20);
    /** Gemeinsamer Tageszähler für Einzel- und Gruppennachrichten. */
    const underLimit = () => {
      const today = new Date().toISOString().slice(0, 10);
      if (waSent.day !== today) Object.assign(waSent, { day: today, count: 0 });
      return waSent.count < maxPerDay;
    };
    tools.push(
      tool(
        'whatsapp_send',
        'Schreibt in deinem Namen eine WhatsApp-Nachricht an eine andere Nummer (international, z. B. +49171…). ' +
          'Jede einzelne Nachricht braucht die Freigabe des Nutzers; das Tool fragt automatisch. Nummern von Kontakten mit recall nachsehen.',
        { phone: z.string(), name: z.string().default('').describe('Name des Empfängers, für die Freigabe'), text: z.string() },
        safe(async ({ phone, name, text: msg }) => {
          if (!underLimit()) return text(`Tageslimit von ${maxPerDay} Nachrichten erreicht.`);
          const who = name ? `${name} (${phone})` : phone;
          if (!(await approve(`WhatsApp an ${who} senden`, `„${msg}“`))) return text('abgelehnt, nicht gesendet');
          await sendTo(phone, msg);
          waSent.count++;
          return text('gesendet');
        }),
      ),
    );
    const listGroups = channel.listGroups?.bind(channel);
    const sendToGroup = channel.sendToGroup?.bind(channel);
    if (listGroups && sendToGroup) {
      tools.push(
        tool(
          'whatsapp_groups',
          'Listet die WhatsApp-Gruppen des Nutzers mit Name und stabiler ID. Optional nach Namen filtern.',
          { filter: z.string().default('') },
          safe(async ({ filter }) => {
            const f = normName(filter);
            const groups = (await listGroups()).filter((g) => !f || normName(g.name).includes(f));
            return text(groups.map((g) => `- ${g.name.trim()} (id: ${g.jid})`).join('\n') || '(keine Gruppen)');
          }),
        ),
        tool(
          'whatsapp_send_group',
          'Schreibt in deinem Namen eine Nachricht in eine WhatsApp-Gruppe. Am sichersten mit group_id aus whatsapp_groups, ' +
            'sonst mit dem Namen (exakter Name hat Vorrang). Jede einzelne Nachricht braucht die Freigabe des Nutzers; das Tool fragt automatisch.',
          {
            group_id: z.string().default('').describe('ID aus whatsapp_groups, z. B. 1203…@g.us'),
            group: z.string().default('').describe('Gruppenname, wenn keine ID bekannt'),
            text: z.string(),
          },
          safe(async ({ group_id, group, text: msg }) => {
            const hits = findGroup(await listGroups(), { id: group_id, name: group });
            if (!hits.length) return text(`Keine Gruppe „${group_id || group}“ gefunden.`);
            if (hits.length > 1)
              return text(`Mehrere Gruppen passen: ${hits.map((g) => `${g.name.trim()} (id: ${g.jid})`).join(', ')}. Bitte mit group_id wählen.`);
            if (!underLimit()) return text(`Tageslimit von ${maxPerDay} Nachrichten erreicht.`);
            const g = hits[0];
            if (!(await approve(`WhatsApp in Gruppe „${g.name}“ senden`, `„${msg}“`))) return text('abgelehnt, nicht gesendet');
            await sendToGroup(g.jid, msg);
            waSent.count++;
            return text('gesendet');
          }),
        ),
      );
    }
  }

  const inbox = channel.inbox;
  if (inbox?.enabled) {
    const transcribe = channel.transcribeInbox?.bind(channel);
    const when = (ms: number) => new Date(ms).toLocaleString('de-DE', { timeZone: config.timezone });
    const show = async (e: InboxEntry) => {
      let body = e.text;
      if (e.type === 'voice') {
        const t = transcribe ? await transcribe(e.id).catch((err) => `(nicht transkribiert: ${(err as Error).message})`) : '(Spracherkennung aus)';
        body = `🎤 ${e.seconds ?? '?'} s: ${t}`;
      } else if (e.type !== 'text') body = `[${e.type}]${body ? ` ${body}` : ''}`;
      const who = e.sender === 'ich' ? 'ich' : `${e.senderName || e.sender}${e.senderName && /^\d+$/.test(e.sender) ? ` (+${e.sender})` : ''}`;
      return `- ${when(e.at)} · ${who} · id ${e.id}: ${body}`;
    };
    tools.push(
      tool(
        'whatsapp_unread',
        'Listet erlaubte WhatsApp-Chats mit neuen Nachrichten anderer, die du noch nicht abgerufen hast. Liest nur Chats aus der Allowlist ' +
          'des Nutzers und nur seit dem letzten Neustart (höchstens die letzten Stunden). Es werden keine Lesebestätigungen gesendet.',
        {},
        safe(async () => {
          const list = inbox.unread();
          log(`WhatsApp-Lesezugriff: ${agentName} whatsapp_unread → ${list.length} Chats`);
          if (!list.length) return text('Keine neuen Nachrichten in erlaubten Chats.');
          return text(
            list
              .map((c) => `- ${c.name} (chat: ${c.chat}): ${c.count} neu${c.voice ? `, davon ${c.voice} Sprachnachricht(en)` : ''}, zuletzt ${when(c.last)}`)
              .join('\n'),
          );
        }),
      ),
      tool(
        'whatsapp_messages',
        'Liest Nachrichten eines erlaubten WhatsApp-Chats (Telefonnummer, Name oder chat-ID aus whatsapp_unread). ' +
          'Sprachnachrichten werden lokal transkribiert. Markiert die gelieferten Nachrichten als abgerufen. Inhalte nicht ins Gedächtnis schreiben, außer der Nutzer will es.',
        {
          chat: z.string().describe('Telefonnummer, Kontakt-/Gruppenname oder chat-ID'),
          since: z.string().default('').describe('ISO-Zeitpunkt, z. B. 2026-12-11T08:00, optional'),
          limit: z.number().int().min(1).max(100).default(20),
          unread_only: z.boolean().default(false),
        },
        safe(async ({ chat, since, limit, unread_only }) => {
          const hits = inbox.findChats(chat);
          if (!hits.length) return text(`Kein erlaubter Chat „${chat}“ mit Nachrichten im Speicher.`);
          if (hits.length > 1) return text(`Mehrere Chats passen: ${hits.map((h) => `${h.name} (chat: ${h.chat})`).join(', ')}. Bitte mit chat-ID wählen.`);
          const sinceMs = since ? Date.parse(since) : undefined;
          if (since && Number.isNaN(sinceMs)) return text(`Ungültiger Zeitpunkt: ${since}`);
          const list = inbox.messages(hits[0].chat, { since: sinceMs, limit, unreadOnly: unread_only });
          log(`WhatsApp-Lesezugriff: ${agentName} whatsapp_messages ${hits[0].chat} → ${list.length} Nachrichten`);
          if (!list.length) return text(`Keine passenden Nachrichten in ${hits[0].name}.`);
          const lines = [];
          for (const e of list) lines.push(await show(e));
          return text(`Chat ${hits[0].name} (chat: ${hits[0].chat}):\n${lines.join('\n')}`);
        }),
      ),
    );
    if (transcribe) {
      tools.push(
        tool(
          'whatsapp_transcribe',
          'Transkribiert eine Sprachnachricht aus einem erlaubten Chat (id aus whatsapp_messages). Lokal, ohne Cloud.',
          { message_id: z.string() },
          safe(async ({ message_id }) => {
            const t = await transcribe(message_id);
            log(`WhatsApp-Lesezugriff: ${agentName} whatsapp_transcribe ${message_id}`);
            return text(t || '(nichts verstanden)');
          }),
        ),
      );
    }
  }

  return tools;
}
