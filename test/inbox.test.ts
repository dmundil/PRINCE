import { describe, it, expect } from 'vitest';
import { Inbox, type InboxEntry } from '../src/channel/inbox.ts';
import { integrationTools } from '../src/tools/integrations.ts';
import { Store } from '../src/store/db.ts';
import { ApprovalGate } from '../src/gate/approval.ts';
import type { MessagingChannel } from '../src/channel/types.ts';

const opts = { ttlMs: 3_600_000, maxPerChat: 3 };
let n = 0;
const msg = (p: Partial<InboxEntry>): InboxEntry => ({
  id: `m${++n}`,
  chat: '491711234567@s.whatsapp.net',
  chatName: 'Leonie',
  sender: '491711234567',
  senderName: 'Leonie',
  at: Date.now() - 1000 + n,
  type: 'text',
  text: 'hallo',
  ...p,
});

describe('Inbox', () => {
  it('Allowlist: Nummern (auch über LID-Alternative), Gruppen-ID, Gruppenname', () => {
    const box = new Inbox(['+49 171 1234567', '120@g.us', 'Familie'], opts);
    expect(box.isAllowed(['491711234567@s.whatsapp.net'])).toBe(true);
    expect(box.isAllowed(['999@lid', '491711234567@s.whatsapp.net'])).toBe(true);
    expect(box.isAllowed(['491719999999@s.whatsapp.net'])).toBe(false);
    expect(box.isAllowed(['120@g.us'])).toBe(true);
    expect(box.isAllowed(['555@g.us'], 'familie ')).toBe(true);
    expect(box.isAllowed(['555@g.us'], 'Fußball')).toBe(false);
    expect(new Inbox([], opts).enabled).toBe(false);
    const all = new Inbox(['*'], opts);
    expect(all.enabled).toBe(true);
    expect(all.isAllowed(['491719999999@s.whatsapp.net'])).toBe(true);
    expect(all.isAllowed(['555@g.us'], 'Fußball')).toBe(true);
  });

  it('ungelesen, abrufen markiert gelesen, eigene Nachrichten zählen nicht', () => {
    const box = new Inbox(['+491711234567'], opts);
    box.add(msg({}));
    box.add(msg({ sender: 'ich', senderName: 'ich' }));
    box.add(msg({ type: 'voice', text: '', seconds: 4 }));
    expect(box.unread()).toMatchObject([{ name: 'Leonie', count: 2, voice: 1 }]);
    const chat = box.findChats('0171 1234567')[0].chat;
    expect(box.messages(chat, { limit: 10, unreadOnly: true }).length).toBe(3);
    expect(box.unread()).toEqual([]);
    expect(box.messages(chat, { limit: 10, unreadOnly: true })).toEqual([]);
    expect(box.messages(chat, { limit: 10, unreadOnly: false }).length).toBe(3);
  });

  it('begrenzt pro Chat und vergisst alte Nachrichten', () => {
    const box = new Inbox(['+491711234567'], opts);
    for (let i = 0; i < 5; i++) box.add(msg({}));
    box.add(msg({ chat: 'x@g.us', chatName: 'Alt', at: Date.now() - 2 * 3_600_000 }));
    expect(box.findChats('Leonie')).toHaveLength(1);
    expect(box.messages('491711234567@s.whatsapp.net', { limit: 10, unreadOnly: false })).toHaveLength(3);
    expect(box.findChats('Alt')).toEqual([]);
  });
});

describe('WhatsApp lesen (Tools)', () => {
  const setup = (allow: string[]) => {
    const inbox = new Inbox(allow, opts);
    const channel: MessagingChannel = {
      start: async () => {},
      send: async () => {},
      status: () => 'fake',
      inbox,
      transcribeInbox: async (id) => `Transkript ${id}`,
    };
    const store = new Store(':memory:');
    const gate = new ApprovalGate(store, channel, 60_000);
    const tools = integrationTools({ store, channel, gate, agents: {} as any, onAgentsChanged: () => {} }, 'chat', {});
    const call = async (name: string, args: Record<string, unknown>) => ((await tools.find((t) => t.name === name)!.handler(args, {})).content[0] as any).text as string;
    return { inbox, tools, call };
  };

  it('ohne Allowlist aus', () => {
    expect(setup([]).tools.find((t) => t.name === 'whatsapp_messages')).toBeUndefined();
  });

  it('liest erlaubte Chats und transkribiert Sprachnachrichten', async () => {
    const { inbox, call } = setup(['+491711234567']);
    inbox.add(msg({ id: 'a', text: 'Kommst du?' }));
    inbox.add(msg({ id: 'b', type: 'voice', text: '', seconds: 7 }));
    expect(await call('whatsapp_unread', {})).toContain('Leonie (chat: 491711234567@s.whatsapp.net): 2 neu, davon 1 Sprachnachricht');
    const out = await call('whatsapp_messages', { chat: 'Leonie', since: '', limit: 20, unread_only: true });
    expect(out).toContain('Kommst du?');
    expect(out).toContain('🎤 7 s: Transkript b');
    expect(await call('whatsapp_unread', {})).toContain('Keine neuen');
    expect(await call('whatsapp_messages', { chat: 'Max', since: '', limit: 20, unread_only: false })).toContain('Kein erlaubter Chat');
    expect(await call('whatsapp_transcribe', { message_id: 'b' })).toBe('Transkript b');
  });
});
