import { describe, it, expect } from 'vitest';
import { parseEvents, buildIcs, toUtc, icloudConfig } from '../src/integrations/icloud.ts';
import { normalizePhone } from '../src/channel/whatsapp.ts';
import { integrationTools, findGroup } from '../src/tools/integrations.ts';
import { ApprovalGate } from '../src/gate/approval.ts';
import { Store } from '../src/store/db.ts';
import type { MessagingChannel } from '../src/channel/types.ts';

describe('iCloud-Kalender', () => {
  it('rechnet Ortszeit in UTC um (Winter und Sommer)', () => {
    expect(toUtc('2026-12-11T09:30', 'Europe/Berlin').toISOString()).toBe('2026-12-11T08:30:00.000Z');
    expect(toUtc('2026-07-01T09:30', 'Europe/Berlin').toISOString()).toBe('2026-07-01T07:30:00.000Z');
    expect(toUtc('2026-07-01T09:30:00Z', 'Europe/Berlin').toISOString()).toBe('2026-07-01T09:30:00.000Z');
  });

  it('baut iCalendar und liest es wieder', () => {
    const ics = buildIcs({ uid: 'u1', title: 'Zahnarzt, Kontrolle', start: new Date('2026-12-11T08:30:00Z'), end: new Date('2026-12-11T09:00:00Z'), location: 'Köln' });
    expect(parseEvents(ics)).toEqual([
      { title: 'Zahnarzt, Kontrolle', start: '2026-12-11T08:30:00Z', end: '2026-12-11T09:00:00Z', location: 'Köln', allDay: false },
    ]);
  });

  it('erkennt ganztägige Termine', () => {
    const ics = 'BEGIN:VEVENT\r\nDTSTART;VALUE=DATE:20261224\r\nDTEND;VALUE=DATE:20261225\r\nSUMMARY:Heilig\r\n abend\r\nEND:VEVENT';
    expect(parseEvents(ics)[0]).toMatchObject({ title: 'Heiligabend', start: '2026-12-24', allDay: true });
  });

  it('ist ohne Zugangsdaten aus', () => {
    expect(icloudConfig({})).toBeUndefined();
    expect(icloudConfig({ ICLOUD_USER: 'a@icloud.com', ICLOUD_APP_PASSWORD: 'x', MAIL_FROM: 'me@example.org' })?.from).toBe('me@example.org');
  });
});

describe('WhatsApp an andere', () => {
  it('normalisiert Nummern', () => {
    expect(normalizePhone('+49 171 1234567')).toBe('491711234567');
    expect(normalizePhone('0049 171-1234567')).toBe('491711234567');
    expect(normalizePhone('0171 1234567')).toBe('491711234567');
    expect(normalizePhone('abc')).toBeUndefined();
  });

  const setup = (env: Record<string, string>) => {
    const own: string[] = [];
    const others: string[] = [];
    const channel: MessagingChannel = {
      start: async () => {},
      send: async (t) => void own.push(t),
      status: () => 'fake',
      sendToNumber: async (p, t) => (others.push(`${p}: ${t}`), p),
      listGroups: async () => [
        { jid: '1@g.us', name: 'Familie' },
        { jid: '2@g.us', name: 'Familie Mundil' },
        { jid: '3@g.us', name: 'Fußball' },
      ],
      sendToGroup: async (j, t) => void others.push(`${j}: ${t}`),
    };
    const store = new Store(':memory:');
    const gate = new ApprovalGate(store, channel, 60_000);
    const tools = integrationTools({ store, channel, gate, agents: {} as any, onAgentsChanged: () => {} }, 'chat', env);
    return { own, others, gate, tools };
  };

  it('ist standardmäßig aus', () => {
    expect(setup({}).tools.find((t) => t.name === 'whatsapp_send')).toBeUndefined();
  });

  it('sendet erst nach Freigabe', async () => {
    const { own, others, gate, tools } = setup({ WHATSAPP_SEND_TO_OTHERS: '1' });
    const send = tools.find((t) => t.name === 'whatsapp_send')!;
    const p = send.handler({ phone: '+491711234567', name: 'Leonie', text: 'Bin gleich da' }, {});
    await new Promise((r) => setTimeout(r, 0));
    expect(others).toEqual([]);
    expect(own[0]).toContain('WhatsApp an Leonie');
    expect(gate.handleReply('ja')).toBe(true);
    expect(((await p).content[0] as any).text).toBe('gesendet');
    expect(others).toEqual(['+491711234567: Bin gleich da']);
  });

  it('sendet nicht bei Ablehnung', async () => {
    const { others, gate, tools } = setup({ WHATSAPP_SEND_TO_OTHERS: '1' });
    const p = tools.find((t) => t.name === 'whatsapp_send')!.handler({ phone: '0171 1', name: '', text: 'x' }, {});
    await new Promise((r) => setTimeout(r, 0));
    gate.handleReply('nein');
    expect(((await p).content[0] as any).text).toContain('abgelehnt');
    expect(others).toEqual([]);
  });

  it('schreibt in Gruppen erst nach Freigabe, Name eindeutig', async () => {
    const { own, others, gate, tools } = setup({ WHATSAPP_SEND_TO_OTHERS: '1' });
    const send = tools.find((t) => t.name === 'whatsapp_send_group')!;
    expect(((await send.handler({ group: 'Fam', group_id: '', text: 'x' }, {})).content[0] as any).text).toContain('Mehrere Gruppen');
    expect(((await send.handler({ group: 'Schach', group_id: '', text: 'x' }, {})).content[0] as any).text).toContain('Keine Gruppe');
    const p = send.handler({ group: 'familie', group_id: '', text: 'Essen um 7' }, {});
    await new Promise((r) => setTimeout(r, 0));
    expect(others).toEqual([]);
    expect(own[0]).toContain('Gruppe „Familie“');
    gate.handleReply('ja');
    expect(((await p).content[0] as any).text).toBe('gesendet');
    expect(others).toEqual(['1@g.us: Essen um 7']);
  });

  it('listet Gruppen', async () => {
    const { tools } = setup({ WHATSAPP_SEND_TO_OTHERS: '1' });
    const r = await tools.find((t) => t.name === 'whatsapp_groups')!.handler({ filter: '' }, {});
    expect((r.content[0] as any).text).toContain('Fußball');
  });

  it('Gruppensuche: exakter Name vor Teiltreffer, getrimmt, ID eindeutig', () => {
    const groups = [
      { jid: 'a@g.us', name: 'Family ' },
      { jid: 'b@g.us', name: 'Family❤' },
      { jid: 'c@g.us', name: 'Familytime 🤗❤' },
      { jid: 'd@g.us', name: 'Geburtstag' },
      { jid: 'e@g.us', name: 'Geburtstag' },
    ];
    expect(findGroup(groups, { name: 'Family' }).map((g) => g.jid)).toEqual(['a@g.us']);
    expect(findGroup(groups, { name: 'family ' }).map((g) => g.jid)).toEqual(['a@g.us']);
    expect(findGroup(groups, { name: 'Famil' }).length).toBe(3);
    expect(findGroup(groups, { name: 'Geburtstag' }).length).toBe(2);
    expect(findGroup(groups, { id: 'e@g.us', name: 'Family' }).map((g) => g.jid)).toEqual(['e@g.us']);
    expect(findGroup(groups, { id: 'e' }).map((g) => g.jid)).toEqual(['e@g.us']);
    expect(findGroup(groups, { id: 'x@g.us' })).toEqual([]);
  });
});
