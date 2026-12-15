import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BankAccount, BankProvider, BankTransaction } from './bank.ts';
import { logError } from '../log.ts';

/**
 * Anbindung über Enable Banking (PSD2-Kontoinformationsdienst), https://enablebanking.com/docs/api/reference/
 *
 * - Nur Kontoinformationen: PRINCE ruft ausschließlich /auth, /sessions und /accounts/{uid}/(details|balances|transactions) auf.
 *   Zahlungen (/payments) gibt es hier nicht; sie bräuchten ohnehin eine eigene Bestätigung in der Bank-App.
 * - Der Nutzer meldet sich auf der Seite seiner Bank an. PIN/TAN sieht PRINCE nie.
 * - Auf dem Server liegen nur der private Schlüssel der eigenen Enable-Banking-App und die Session-ID.
 */

const API = 'https://api.enablebanking.com';

export type EbConfig = {
  appId: string;
  keyFile: string;
  /** Datei mit Session-ID, Ablaufdatum und Konten (wird von /bank code geschrieben). */
  sessionFile: string;
  bank: string;
  country: string;
  redirectUrl: string;
  consentDays: number;
};

export type EbSession = {
  session_id: string;
  valid_until: string;
  aspsp: { name: string; country: string };
  accounts: { uid: string; iban?: string; name: string; currency: string }[];
};

export function ebConfig(env: NodeJS.ProcessEnv, dataDir: string): EbConfig {
  const appId = env.EB_APP_ID?.trim();
  if (!appId) throw new Error('EB_APP_ID fehlt (Application ID aus dem Enable-Banking-Control-Panel).');
  return {
    appId,
    keyFile: env.EB_KEY_FILE || path.join(dataDir, 'bank', `${appId}.pem`),
    sessionFile: path.join(dataDir, 'bank', 'enablebanking-session.json'),
    bank: env.EB_BANK || 'C24 Bank',
    country: env.EB_COUNTRY || 'DE',
    redirectUrl: env.EB_REDIRECT_URL || 'https://enablebanking.com/',
    consentDays: Number(env.EB_CONSENT_DAYS ?? 180),
  };
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** JWT RS256 laut Enable-Banking-Doku: kid = App-ID, iss/aud fest, höchstens 1 h gültig. */
export function ebJwt(appId: string, privateKeyPem: string, nowSec = Math.floor(Date.now() / 1000)): string {
  const head = b64url(JSON.stringify({ typ: 'JWT', alg: 'RS256', kid: appId }));
  const body = b64url(JSON.stringify({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: nowSec, exp: nowSec + 3600 }));
  const sig = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKeyPem);
  return `${head}.${body}.${b64url(sig)}`;
}

type Fetch = typeof fetch;

export class EnableBanking implements BankProvider {
  readonly name = 'Enable Banking';
  private keyChecked = false;
  constructor(private cfg: EbConfig, private fetchFn: Fetch = fetch) {}

  private async call<T>(method: 'GET' | 'POST', p: string, body?: unknown): Promise<T> {
    if (!this.keyChecked) {
      this.keyChecked = true;
      if (fs.statSync(this.cfg.keyFile).mode & 0o077) logError(`Warnung: ${this.cfg.keyFile} ist für andere lesbar, bitte chmod 600.`);
    }
    const key = fs.readFileSync(this.cfg.keyFile, 'utf8');
    const res = await this.fetchFn(`${API}${p}`, {
      method,
      headers: { Authorization: `Bearer ${ebJwt(this.cfg.appId, key)}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const txt = await res.text();
    if (!res.ok) {
      let msg = txt.slice(0, 300);
      try {
        const j = JSON.parse(txt);
        msg = j.message ?? j.error ?? msg;
      } catch {}
      if (res.status === 401 || res.status === 403 || /expired|revoked|invalid session/i.test(msg))
        throw new Error(`Bankzugriff abgelaufen oder widerrufen (${res.status}). Mit /bank verbinden neu freigeben.`);
      if (res.status === 429) throw new Error('Die Bank erlaubt gerade keine weiteren Abrufe (Limit). Später erneut versuchen.');
      throw new Error(`Enable Banking ${res.status}: ${msg}`);
    }
    return JSON.parse(txt) as T;
  }

  session(): EbSession {
    if (!fs.existsSync(this.cfg.sessionFile)) throw new Error('Noch kein Bankkonto verknüpft. In WhatsApp /bank verbinden schreiben.');
    const s = JSON.parse(fs.readFileSync(this.cfg.sessionFile, 'utf8')) as EbSession;
    if (Date.parse(s.valid_until) < Date.now()) throw new Error(`Zustimmung ist am ${s.valid_until.slice(0, 10)} abgelaufen. Mit /bank verbinden erneuern.`);
    return s;
  }

  /** Schritt 1: Link zur Bank-Anmeldung. */
  async startAuth(state: string): Promise<string> {
    const validUntil = new Date(Date.now() + this.cfg.consentDays * 86_400_000).toISOString();
    const r = await this.call<{ url: string }>('POST', '/auth', {
      access: { valid_until: validUntil },
      aspsp: { name: this.cfg.bank, country: this.cfg.country },
      state,
      redirect_url: this.cfg.redirectUrl,
      psu_type: 'personal',
    });
    return r.url;
  }

  /** Schritt 2: Code aus der Rückleitungs-Adresse gegen eine Session tauschen und speichern. */
  async finishAuth(codeOrUrl: string, expectedState?: string): Promise<EbSession> {
    let code = codeOrUrl.trim();
    try {
      const u = new URL(code);
      code = u.searchParams.get('code') ?? '';
      if (expectedState !== undefined && u.searchParams.get('state') !== expectedState) throw new Error('state passt nicht, bitte /bank verbinden neu starten.');
    } catch (e) {
      if ((e as Error).message.startsWith('state')) throw e;
      // Kein URL: nur ohne laufende Anfrage (z. B. Einrichtung von Hand) erlaubt.
      if (expectedState !== undefined) throw new Error('Bitte die komplette Adresse aus der Browserzeile schicken, nicht nur den Code.');
    }
    if (!code) throw new Error('Kein code gefunden. Bitte die komplette Adresse aus der Browserzeile nach der Freigabe schicken.');
    const r = await this.call<{
      session_id: string;
      access: { valid_until: string };
      aspsp: { name: string; country: string };
      accounts: { uid: string; account_id?: { iban?: string }; name?: string; details?: string; product?: string; currency?: string }[];
    }>('POST', '/sessions', { code });
    const s: EbSession = {
      session_id: r.session_id,
      valid_until: r.access.valid_until,
      aspsp: r.aspsp,
      accounts: r.accounts.map((a) => ({ uid: a.uid, iban: a.account_id?.iban, name: a.name || a.product || a.details || 'Konto', currency: a.currency || 'EUR' })),
    };
    fs.mkdirSync(path.dirname(this.cfg.sessionFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.cfg.sessionFile, JSON.stringify(s, null, 1), { mode: 0o600 });
    fs.chmodSync(this.cfg.sessionFile, 0o600);
    return s;
  }

  async consentValidUntil() {
    return fs.existsSync(this.cfg.sessionFile) ? (JSON.parse(fs.readFileSync(this.cfg.sessionFile, 'utf8')) as EbSession).valid_until : undefined;
  }

  async accounts(): Promise<BankAccount[]> {
    const s = this.session();
    const out: BankAccount[] = [];
    for (const a of s.accounts) {
      const r = await this.call<{ balances: { balance_amount: { amount: string; currency: string }; balance_type: string; last_change_date_time?: string; reference_date?: string }[] }>(
        'GET',
        `/accounts/${encodeURIComponent(a.uid)}/balances`,
      );
      const order = ['ITAV', 'CLAV', 'ITBD', 'CLBD', 'XPCD', 'OTHR'];
      const rank = (t: string) => (order.includes(t) ? order.indexOf(t) : order.length);
      const b = [...r.balances].sort((x, y) => rank(x.balance_type) - rank(y.balance_type))[0];
      out.push({
        id: a.uid,
        name: a.name,
        iban: a.iban,
        currency: b?.balance_amount.currency ?? a.currency,
        balance: b ? Number(b.balance_amount.amount) : undefined,
        balanceAt: b?.last_change_date_time ?? b?.reference_date,
      });
    }
    return out;
  }

  async transactions(accountId: string, from: string, to: string): Promise<BankTransaction[]> {
    const s = this.session();
    if (!s.accounts.some((a) => a.uid === accountId)) throw new Error('Konto nicht freigegeben.');
    const out: BankTransaction[] = [];
    let key: string | undefined;
    for (let page = 0; page < 30; page++) {
      const q = new URLSearchParams({ date_from: from, date_to: to });
      if (key) q.set('continuation_key', key);
      const r = await this.call<{ transactions: EbTx[]; continuation_key?: string | null }>('GET', `/accounts/${encodeURIComponent(accountId)}/transactions?${q}`);
      for (const t of r.transactions) {
        const m = mapEbTx(t);
        if (m) out.push(m);
      }
      key = r.continuation_key ?? undefined;
      if (!key) return out;
    }
    throw new Error('Zu viele Buchungen für einen Abruf, bitte Zeitraum verkleinern.');
  }
}

export type EbTx = {
  transaction_amount: { amount: string; currency: string };
  credit_debit_indicator?: 'CRDT' | 'DBIT' | string;
  status?: string;
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  creditor?: { name?: string } | null;
  debtor?: { name?: string } | null;
  remittance_information?: string[] | null;
  note?: string | null;
};

/** Status laut Enable Banking: BOOK, PDNG, HOLD, SCHD, CNCL, RJCT, OTHR. Stornierte/abgelehnte fallen weg. */
export function mapEbTx(t: EbTx): BankTransaction | undefined {
  if (t.status === 'CNCL' || t.status === 'RJCT') return undefined;
  const raw = Number(t.transaction_amount.amount);
  const ind = t.credit_debit_indicator;
  const amount = ind === 'DBIT' ? -Math.abs(raw) : ind === 'CRDT' ? Math.abs(raw) : raw;
  const debit = amount < 0;
  return {
    date: (t.booking_date || t.value_date || t.transaction_date || '').slice(0, 10),
    amount,
    currency: t.transaction_amount.currency,
    counterparty: (debit ? t.creditor?.name : t.debtor?.name) ?? '',
    purpose: [...(t.remittance_information ?? []), t.note ?? ''].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim(),
    status: t.status === 'BOOK' || !t.status ? 'booked' : 'pending',
  };
}
