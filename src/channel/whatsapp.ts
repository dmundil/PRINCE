import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  normalizeMessageContent,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  useMultiFileAuthState,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import fs from 'node:fs';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import type { InboundMessage, MessagingChannel } from './types.ts';
import type { Transcriber } from './transcribe.ts';
import type { Inbox, InboxEntry, InboxType } from './inbox.ts';
import { normalizePhone } from './phone.ts';

export { normalizePhone };
import { log, logError } from '../log.ts';

const BOT_PREFIX = '🤖 ';
const MAX_LEN = 3500;

/**
 * WhatsApp über Baileys (inoffizielle WhatsApp-Web-Schnittstelle), gekoppelt als
 * verknüpftes Gerät deiner eigenen Nummer. PRINCE liest und schreibt ausschließlich
 * im Chat „Nachricht an dich selbst“. Alle anderen Chats werden ignoriert.
 */
export class WhatsAppChannel implements MessagingChannel {
  private sock?: WASocket;
  private ownJids = new Set<string>();
  private ownPn?: string;
  private sentIds = new Set<string>();
  private state = 'getrennt';
  private onMessage?: (m: InboundMessage) => void;
  private pairingRequested = false;
  /** Aktueller QR-String (für die Kopplungsseite), undefined wenn keiner aktiv. */
  currentQr?: string;

  /** phoneNumber: optional, z. B. "49171…". Dann wird statt QR ein Kopplungscode ausgegeben. */
  /** transcriber: optional, dann werden Sprachnachrichten im Self-Chat lokal in Text umgewandelt. */
  /** inbox: optional, dann werden Nachrichten aus erlaubten anderen Chats im Speicher gesammelt. */
  constructor(
    private authDir: string,
    private phoneNumber?: string,
    private transcriber?: Transcriber,
    readonly inbox?: Inbox,
  ) {}
  private groupNames = new Map<string, string>();

  async start(onMessage: (m: InboundMessage) => void) {
    this.onMessage = onMessage;
    await this.connect();
  }

  status() {
    return `WhatsApp: ${this.state}${this.ownPn ? ` (${this.ownPn.split('@')[0]})` : ''}`;
  }

  private async connect() {
    this.discardUnpairedAuth();
    const { state, saveCreds } = await useMultiFileAuthState(this.authDir);
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
    const sock = makeWASocket({
      auth: state,
      version,
      logger: pino({ level: process.env.WA_LOG_LEVEL ?? 'warn' }) as any,
      markOnlineOnConnect: false,
      syncFullHistory: false,
      qrTimeout: 60_000,
    });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (u) => {
      if (u.qr && this.phoneNumber && !state.creds.account) {
        if (!this.pairingRequested) {
          this.pairingRequested = true;
          this.state = 'wartet auf Kopplungscode';
          sock
            .requestPairingCode(this.phoneNumber)
            .then((code) => {
              const pretty = code.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
              log(`WhatsApp-Kopplungscode: ${pretty}`);
              log('WhatsApp > Verknüpfte Geräte > Gerät hinzufügen > „Stattdessen mit Telefonnummer verknüpfen“ und Code eingeben.');
            })
            .catch((e) => {
              this.pairingRequested = false;
              logError('Kopplungscode fehlgeschlagen', e);
            });
        }
        // Weitere QR-Events auf demselben Socket bedeuten: Code noch nicht eingegeben oder abgelehnt.
      } else if (u.qr) {
        this.currentQr = u.qr;
        this.state = 'wartet auf QR-Scan';
        log('WhatsApp: QR-Code mit WhatsApp > Verknüpfte Geräte > Gerät hinzufügen scannen:');
        qrcode.generate(u.qr, { small: true });
      }
      if (u.connection === 'open') {
        this.currentQr = undefined;
        this.state = 'verbunden';
        const me = sock.user;
        this.ownJids.clear();
        if (me?.id) {
          this.ownPn = jidNormalizedUser(me.id);
          this.ownJids.add(this.ownPn);
        }
        if (me?.lid) this.ownJids.add(jidNormalizedUser(me.lid));
        log('WhatsApp verbunden als', this.ownPn);
      }
      if (u.connection === 'close') {
        const code = (u.lastDisconnect?.error as any)?.output?.statusCode;
        if (code === DisconnectReason.loggedOut && state.creds.account) {
          this.state = 'abgemeldet (data/wa-auth löschen und neu koppeln)';
          logError('WhatsApp: abgemeldet. Kopplung neu nötig.');
          return;
        }
        this.state = 'verbinde neu';
        this.currentQr = undefined;
        this.pairingRequested = false;
        log('WhatsApp getrennt (Code', code, '), verbinde neu …');
        setTimeout(() => this.connect().catch((e) => logError('WhatsApp reconnect', e)), 3000);
      }
    });

    sock.ev.on('messages.upsert', ({ messages, type }) => {
      for (const m of messages) {
        const id = m.key.id ?? '';
        if (this.sentIds.delete(id)) continue; // eigenes Echo
        const remote = jidNormalizedUser(m.key.remoteJid ?? '');
        if (!this.ownJids.has(remote)) {
          if (this.inbox?.enabled) void this.collect(m).catch((e) => logError('WhatsApp-Eingang', e));
          continue;
        }
        if (type !== 'notify' || !m.key.fromMe) continue; // nur eigene, neue Nachrichten im Self-Chat
        const msg = normalizeMessageContent(m.message);
        const at = Number(m.messageTimestamp ?? 0) * 1000 || Date.now();
        if (msg?.audioMessage) {
          void this.handleVoice(m, msg.audioMessage.seconds ?? undefined, at);
          continue;
        }
        const text =
          msg?.conversation ?? msg?.extendedTextMessage?.text ?? msg?.imageMessage?.caption ?? '';
        if (!text || text.startsWith(BOT_PREFIX)) continue;
        this.onMessage?.({ text, at });
      }
    });
  }

  /** Nachricht aus einem anderen Chat in den Eingangskorb legen, wenn der Chat erlaubt ist. */
  private async collect(m: WAMessage) {
    const inbox = this.inbox!;
    const chat = jidNormalizedUser(m.key.remoteJid ?? '');
    if (!chat || chat === 'status@broadcast' || chat.endsWith('@newsletter') || chat.endsWith('@broadcast')) return;
    const isGroup = chat.endsWith('@g.us');
    const alt = m.key.remoteJidAlt ? jidNormalizedUser(m.key.remoteJidAlt) : undefined;
    const chatName = isGroup ? await this.groupName(chat) : (m.key.fromMe ? '' : m.pushName ?? '');
    // Namen nur für Gruppen: Kontaktnamen (pushName) legt jeder Absender selbst fest.
    if (!inbox.isAllowed([chat, alt], isGroup ? chatName : undefined)) return;
    const msg = normalizeMessageContent(m.message);
    if (!msg || msg.protocolMessage || msg.reactionMessage) return;
    const { type, text, seconds } = describe(msg);
    const senderJid = isGroup ? (m.key.participantAlt ?? m.key.participant ?? '') : (alt ?? chat);
    const sender = m.key.fromMe ? 'ich' : senderJid.endsWith('@s.whatsapp.net') ? senderJid.split('@')[0].split(':')[0] : senderJid;
    const entry: InboxEntry = {
      id: m.key.id ?? `${chat}-${Date.now()}`,
      chat,
      chatName: chatName || (alt ?? chat).split('@')[0],
      sender,
      senderName: m.key.fromMe ? 'ich' : m.pushName ?? '',
      at: Number(m.messageTimestamp ?? 0) * 1000 || Date.now(),
      type,
      text,
      seconds,
      raw: type === 'voice' ? m : undefined,
    };
    inbox.add(entry);
  }

  private async groupName(jid: string): Promise<string> {
    const known = this.groupNames.get(jid);
    if (known !== undefined) return known;
    const meta = await this.sock?.groupMetadata(jid).catch(() => undefined);
    const name = meta?.subject?.trim() ?? '';
    this.groupNames.set(jid, name);
    return name;
  }

  /** Transkribiert eine Sprachnachricht aus dem Eingangskorb (Ergebnis bleibt nur im Speicher). */
  async transcribeInbox(id: string): Promise<string> {
    const e = this.inbox?.get(id);
    if (!e) throw new Error('Nachricht nicht (mehr) im Speicher');
    if (e.type !== 'voice') throw new Error('Keine Sprachnachricht');
    if (e.transcript !== undefined) return e.transcript;
    if (!this.transcriber) throw new Error('Spracherkennung nicht eingerichtet');
    if (!this.sock) throw new Error('WhatsApp nicht verbunden');
    const audio = await downloadMediaMessage(e.raw as WAMessage, 'buffer', {}, {
      logger: pino({ level: 'silent' }) as any,
      reuploadRequest: this.sock.updateMediaMessage,
    });
    e.transcript = await this.transcriber.transcribe(audio, e.seconds);
    return e.transcript;
  }

  /** Sprachnachricht laden, lokal transkribieren und wie eine Textnachricht weitergeben. */
  private async handleVoice(m: WAMessage, seconds: number | undefined, at: number) {
    if (!this.transcriber) {
      await this.send('Sprachnachrichten sind nicht eingerichtet (WHISPER_MODEL fehlt). Bitte als Text schreiben.');
      return;
    }
    try {
      const sock = this.sock;
      if (!sock) return;
      const audio = await downloadMediaMessage(m, 'buffer', {}, {
        logger: pino({ level: 'silent' }) as any,
        reuploadRequest: sock.updateMediaMessage,
      });
      const text = await this.transcriber.transcribe(audio, seconds);
      if (!text) {
        await this.send('🎤 Ich habe in der Sprachnachricht nichts verstanden.');
        return;
      }
      log(`WhatsApp: Sprachnachricht transkribiert (${seconds ?? '?'} s, ${text.length} Zeichen)`);
      this.onMessage?.({ text, at, voice: true });
    } catch (e) {
      logError('Sprachnachricht', e);
      await this.send(`🎤 Sprachnachricht konnte nicht umgewandelt werden: ${(e as Error).message}`);
    }
  }

  /**
   * Zugangsdaten aus einem nie abgeschlossenen Kopplungsversuch (kein `account`) führen beim
   * nächsten Start zu Login-Fehlern. Solche Reste werden beiseitegelegt, damit frisch gekoppelt wird.
   */
  private discardUnpairedAuth() {
    const credsFile = `${this.authDir}/creds.json`;
    if (!fs.existsSync(credsFile)) return;
    try {
      const creds = JSON.parse(fs.readFileSync(credsFile, 'utf8'));
      if (creds.account) return;
    } catch {
      // unlesbar → ebenfalls verwerfen
    }
    const target = `${this.authDir}.unpaired-${Date.now()}`;
    fs.renameSync(this.authDir, target);
    log(`WhatsApp: unvollständige Kopplung verworfen (${target}). Starte frisch.`);
  }

  async send(text: string) {
    if (!this.sock || !this.ownPn || this.state !== 'verbunden') {
      logError('WhatsApp nicht verbunden, Nachricht verworfen:', text.slice(0, 80));
      return;
    }
    for (const chunk of split(BOT_PREFIX + text, MAX_LEN)) {
      const r = await this.sock.sendMessage(this.ownPn, { text: chunk });
      if (r?.key.id) this.sentIds.add(r.key.id);
    }
  }

  /**
   * Schreibt in deinem Namen an eine andere Nummer (ohne 🤖-Präfix).
   * Nur nach Freigabe aufrufen (siehe tools/integrations.ts). Inoffizielle Clients können
   * zu Sperren führen: https://www.whatsapp.com/legal/terms-of-service
   */
  async sendToNumber(phone: string, text: string): Promise<string> {
    if (!this.sock || this.state !== 'verbunden') throw new Error('WhatsApp nicht verbunden');
    const number = normalizePhone(phone);
    if (!number) throw new Error(`Ungültige Nummer: ${phone}`);
    const [hit] = (await this.sock.onWhatsApp(number)) ?? [];
    if (!hit?.exists) throw new Error(`${number} ist nicht bei WhatsApp`);
    const jid = jidNormalizedUser(hit.jid);
    if (this.ownJids.has(jid)) throw new Error('Das ist deine eigene Nummer');
    await this.sock.sendMessage(jid, { text: text.slice(0, MAX_LEN) });
    return jid;
  }

  /** Gruppen, in denen du Mitglied bist (Name und JID). */
  async listGroups(): Promise<{ jid: string; name: string }[]> {
    if (!this.sock || this.state !== 'verbunden') throw new Error('WhatsApp nicht verbunden');
    const all = await this.sock.groupFetchAllParticipating();
    return Object.values(all)
      .map((g) => ({ jid: g.id, name: g.subject ?? '' }))
      .sort((a, b) => a.name.localeCompare(b.name, 'de'));
  }

  /** Schreibt in deinem Namen in eine Gruppe. Nur nach Freigabe aufrufen. */
  async sendToGroup(jid: string, text: string): Promise<void> {
    if (!this.sock || this.state !== 'verbunden') throw new Error('WhatsApp nicht verbunden');
    if (!jid.endsWith('@g.us')) throw new Error('Keine Gruppen-JID');
    await this.sock.sendMessage(jid, { text: text.slice(0, MAX_LEN) });
  }
}

function describe(msg: NonNullable<ReturnType<typeof normalizeMessageContent>>): { type: InboxType; text: string; seconds?: number } {
  if (msg.audioMessage) return { type: 'voice', text: '', seconds: msg.audioMessage.seconds ?? undefined };
  if (msg.conversation || msg.extendedTextMessage) return { type: 'text', text: msg.conversation ?? msg.extendedTextMessage?.text ?? '' };
  if (msg.imageMessage) return { type: 'image', text: msg.imageMessage.caption ?? '' };
  if (msg.videoMessage) return { type: 'video', text: msg.videoMessage.caption ?? '' };
  if (msg.documentMessage) return { type: 'document', text: msg.documentMessage.fileName ?? '' };
  if (msg.stickerMessage) return { type: 'sticker', text: '' };
  return { type: 'other', text: '' };
}

function split(text: string, max: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  out.push(rest);
  return out;
}
