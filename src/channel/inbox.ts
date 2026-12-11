import { normalizePhone } from './phone.ts';

export type InboxType = 'text' | 'voice' | 'image' | 'video' | 'document' | 'sticker' | 'other';

export type InboxEntry = {
  id: string;
  /** Chat-JID (…@s.whatsapp.net, …@lid oder …@g.us) */
  chat: string;
  chatName: string;
  /** Absender-Nummer oder -JID; "ich" für eigene Nachrichten */
  sender: string;
  senderName: string;
  at: number;
  type: InboxType;
  text: string;
  seconds?: number;
  transcript?: string;
  /** vom Agent schon abgerufen */
  read?: boolean;
  /** Rohdaten zum späteren Laden von Medien (nur im Speicher) */
  raw?: unknown;
};

export type InboxOptions = { ttlMs: number; maxPerChat: number };

/**
 * Eingangskorb für Nachrichten aus anderen Chats. Datenschutz:
 * - nur Chats aus der Allowlist (WHATSAPP_READ_CHATS) werden überhaupt aufgenommen,
 * - alles liegt nur im Arbeitsspeicher und verfällt nach ttlMs (Neustart leert den Korb),
 * - „ungelesen“ heißt: vom Agent noch nicht abgerufen. Es gehen keine Lesebestätigungen raus.
 */
export class Inbox {
  private chats = new Map<string, InboxEntry[]>();
  private phones = new Set<string>();
  private groupIds = new Set<string>();
  private names = new Set<string>();
  /** "*" in der Allowlist: alle Chats */
  private all = false;

  constructor(allow: string[], private opts: InboxOptions) {
    for (const raw of allow.map((a) => a.trim()).filter(Boolean)) {
      if (raw === '*') this.all = true;
      else if (raw.endsWith('@g.us')) this.groupIds.add(raw);
      else if (/^[+\d\s()/-]+$/.test(raw) && normalizePhone(raw)) this.phones.add(normalizePhone(raw)!);
      else this.names.add(normName(raw));
    }
  }

  get enabled() {
    return this.all || this.phones.size + this.groupIds.size + this.names.size > 0;
  }

  /** jids: Chat-JID und ggf. alternative JID (Telefonnummer statt LID); name: Gruppen- oder Kontaktname. */
  isAllowed(jids: (string | undefined)[], name?: string): boolean {
    if (this.all) return true;
    for (const j of jids) {
      if (!j) continue;
      if (this.groupIds.has(j)) return true;
      if (j.endsWith('@s.whatsapp.net') && this.phones.has(j.split('@')[0].split(':')[0])) return true;
    }
    return !!name && this.names.has(normName(name));
  }

  add(e: InboxEntry) {
    this.prune();
    const list = this.chats.get(e.chat) ?? [];
    if (list.some((x) => x.id === e.id)) return;
    // Eigene Nachrichten in Einzelchats kennen den Kontaktnamen nicht: bisherigen Namen behalten.
    if (e.sender === 'ich' && list.length && !e.chat.endsWith('@g.us')) e.chatName = list[list.length - 1].chatName;
    list.push(e);
    list.sort((a, b) => a.at - b.at);
    if (list.length > this.opts.maxPerChat) list.splice(0, list.length - this.opts.maxPerChat);
    this.chats.set(e.chat, list);
  }

  get(id: string): InboxEntry | undefined {
    for (const list of this.chats.values()) {
      const e = list.find((x) => x.id === id);
      if (e) return e;
    }
    return undefined;
  }

  /** Chats mit noch nicht abgerufenen Nachrichten anderer. */
  unread(): { chat: string; name: string; count: number; last: number; voice: number }[] {
    this.prune();
    const out = [];
    for (const [chat, list] of this.chats) {
      const fresh = list.filter((e) => !e.read && e.sender !== 'ich');
      if (!fresh.length) continue;
      out.push({
        chat,
        name: list[list.length - 1].chatName,
        count: fresh.length,
        last: fresh[fresh.length - 1].at,
        voice: fresh.filter((e) => e.type === 'voice').length,
      });
    }
    return out.sort((a, b) => b.last - a.last);
  }

  /** Findet Chats per JID, Nummer oder Name (exakt vor Teiltreffer). */
  findChats(q: string): { chat: string; name: string }[] {
    const all = [...this.chats.entries()].map(([chat, list]) => ({ chat, name: list[list.length - 1].chatName, list }));
    const t = q.trim();
    if (!t) return [];
    const byJid = all.filter((c) => c.chat === t || c.chat === `${t}@g.us`);
    if (byJid.length) return byJid;
    const phone = /^[+\d\s()/-]+$/.test(t) ? normalizePhone(t) : undefined;
    if (phone) {
      const hits = all.filter((c) => c.chat.startsWith(`${phone}@`) || c.list.some((e) => e.sender === phone));
      if (hits.length) return hits;
    }
    const n = normName(t);
    const exact = all.filter((c) => normName(c.name) === n);
    return exact.length ? exact : all.filter((c) => normName(c.name).includes(n));
  }

  /** Nachrichten eines Chats; markiert die zurückgegebenen als abgerufen. */
  messages(chat: string, o: { since?: number; limit: number; unreadOnly: boolean }): InboxEntry[] {
    this.prune();
    const list = this.chats.get(chat) ?? [];
    const out = list.filter((e) => e.at >= (o.since ?? 0) && !(o.unreadOnly && e.read)).slice(-o.limit);
    for (const e of out) e.read = true;
    return out;
  }

  private prune() {
    const min = Date.now() - this.opts.ttlMs;
    for (const [chat, list] of this.chats) {
      const keep = list.filter((e) => e.at >= min);
      if (keep.length) this.chats.set(chat, keep);
      else this.chats.delete(chat);
    }
  }
}

export const normName = (n: string) => n.normalize('NFC').replace(/\s+/g, ' ').trim().toLocaleLowerCase('de');
