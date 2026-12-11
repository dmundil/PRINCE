import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { HarnessDeps } from './harness-mcp.ts';
import { config } from '../config.ts';
import { icloudConfig, listMails, readMail, sendMail, listEvents, listCalendarNames, createEvent } from '../integrations/icloud.ts';
import { zuhauseConfig, zuhause } from '../integrations/zuhause.ts';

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

/** Tageszähler für WhatsApp-Nachrichten an andere (Schutz vor Sperren). */
const waSent = { day: '', count: 0 };

/**
 * Werkzeuge für Mail, Kalender, Zuhause und WhatsApp an andere.
 * Alles, was nach außen geht (Mail senden, WhatsApp an andere, Termin anlegen), fragt hier
 * im Code per WhatsApp um Freigabe – unabhängig davon, was das Modell tut.
 */
export function integrationTools(deps: HarnessDeps, agentName: string, env = process.env): SdkMcpToolDefinition<any>[] {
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
      const findGroup = async (name: string) => {
        const groups = await listGroups();
        const n = name.trim().toLowerCase();
        const exact = groups.filter((g) => g.name.toLowerCase() === n);
        return exact.length ? exact : groups.filter((g) => g.name.toLowerCase().includes(n));
      };
      tools.push(
        tool('whatsapp_groups', 'Listet die WhatsApp-Gruppen des Nutzers (Namen).', {}, safe(async () => text((await listGroups()).map((g) => `- ${g.name}`).join('\n') || '(keine Gruppen)'))),
        tool(
          'whatsapp_send_group',
          'Schreibt in deinem Namen eine Nachricht in eine WhatsApp-Gruppe (Name wie in whatsapp_groups). ' +
            'Jede einzelne Nachricht braucht die Freigabe des Nutzers; das Tool fragt automatisch.',
          { group: z.string().describe('Gruppenname'), text: z.string() },
          safe(async ({ group, text: msg }) => {
            const hits = await findGroup(group);
            if (!hits.length) return text(`Keine Gruppe „${group}“ gefunden.`);
            if (hits.length > 1) return text(`Mehrere Gruppen passen: ${hits.map((g) => g.name).join(', ')}. Bitte genauer.`);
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

  return tools;
}
