/**
 * Lesezugriff auf Bankkonten (nur Kontoinformationen, keine Zahlungen).
 *
 * Die eigentliche Anbindung (z. B. ein PSD2-Kontoinformationsdienst) steckt hinter `BankProvider`.
 * Sie bekommt nie Zugangsdaten vom Agenten: PIN/Passwort/TAN gibt der Nutzer nur direkt bei seiner Bank ein.
 * Alles, was an den Agenten geht, läuft durch `redact`/`maskIban`, damit keine vollen IBANs oder Kartennummern
 * im Modell-Kontext landen.
 */

export type BankAccount = {
  /** Interne ID der Anbindung, nie eine IBAN. */
  id: string;
  name: string;
  iban?: string;
  currency: string;
  balance?: number;
  /** Datum/Zeit des Saldos, ISO. */
  balanceAt?: string;
};

export type BankTransaction = {
  /** Buchungsdatum YYYY-MM-DD. */
  date: string;
  /** Negativ = Abbuchung. */
  amount: number;
  currency: string;
  counterparty: string;
  purpose: string;
  status: 'booked' | 'pending';
};

export interface BankProvider {
  readonly name: string;
  accounts(): Promise<BankAccount[]>;
  /** Buchungen eines Kontos im Zeitraum [from, to] (YYYY-MM-DD, inklusive). */
  transactions(accountId: string, from: string, to: string): Promise<BankTransaction[]>;
  /** Bis wann die Zustimmung des Nutzers gilt (ISO), falls bekannt. */
  consentValidUntil?(): Promise<string | undefined>;
}

/** "DE89 3704 0044 0532 0130 00" → "…3000". */
export const maskIban = (iban?: string) => {
  const s = (iban ?? '').replace(/[\s.-]+/g, '');
  return s ? `…${s.slice(-4)}` : '';
};

const IBAN_RE = /\b[A-Z]{2}\d{2}(?:[ .-]?[A-Z0-9]){11,30}\b/gi;
/** 13–19 Ziffern, optional mit Leerzeichen/Bindestrichen/Punkten gruppiert (Kartennummern, lange Kontonummern). */
const CARD_RE = /\b\d(?:[ .-]?\d){12,18}\b/g;

/** Entfernt volle IBANs und Kartennummern aus Freitext, die letzten 4 Stellen bleiben. */
export function redact(text: string): string {
  return text
    .replace(IBAN_RE, (m) => (/\d{6}/.test(m.replace(/[ .-]/g, '')) ? `IBAN ${maskIban(m)}` : m))
    .replace(CARD_RE, (m) => `…${m.replace(/\D/g, '').slice(-4)}`);
}

/** Enthält der Text etwas, das nach IBAN oder Kartennummer aussieht? */
export const looksLikeBankData = (text: string) => redact(text) !== text;

const DAY = 86_400_000;
const ymd = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (d: string) => Date.parse(`${d}T00:00:00Z`);
const norm = (s: string) => s.toLocaleLowerCase('de').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export type ExpectedDebit = { counterparty: string; expected: string; amount: number; currency: string; basedOn: number; intervalDays: number };

/**
 * Schätzt anstehende Abbuchungen aus der Historie: wiederkehrende Abbuchungen an dieselbe Gegenpartei
 * (mindestens 2x, Abstand etwa wöchentlich, monatlich, quartalsweise oder jährlich) werden fortgeschrieben.
 */
export function expectedDebits(txs: BankTransaction[], today: string, horizonDays: number): ExpectedDebit[] {
  const groups = new Map<string, BankTransaction[]>();
  for (const t of txs) {
    if (t.amount >= 0 || t.status !== 'booked') continue;
    const k = norm(t.counterparty);
    if (!k) continue;
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  const t0 = dayMs(today);
  const out: ExpectedDebit[] = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.date.localeCompare(b.date));
    // Mehrere Abbuchungen am selben Tag zählen als ein Termin.
    const days = [...new Set(list.map((t) => t.date))];
    if (days.length < 2) continue;
    const gaps = days.slice(1).map((d, i) => (dayMs(d) - dayMs(days[i])) / DAY).sort((a, b) => a - b);
    const mid = Math.floor(gaps.length / 2);
    const median = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
    const regular = [[6, 8], [26, 35], [85, 97], [355, 375]].some(([lo, hi]) => median >= lo && median <= hi);
    if (!regular) continue;
    const last = list[list.length - 1];
    // Abo vermutlich beendet, wenn die letzte Abbuchung deutlich länger her ist als ein Intervall.
    if (t0 - dayMs(last.date) > median * 1.5 * DAY) continue;
    let next = dayMs(last.date) + Math.round(median) * DAY;
    while (next < t0) next += Math.round(median) * DAY;
    if (next > t0 + horizonDays * DAY) continue;
    out.push({ counterparty: last.counterparty, expected: ymd(next), amount: last.amount, currency: last.currency, basedOn: list.length, intervalDays: Math.round(median) });
  }
  return out.sort((a, b) => a.expected.localeCompare(b.expected));
}

/**
 * Puffer im Arbeitsspeicher (nie auf Platte): PSD2 erlaubt ohne anwesenden Nutzer nur wenige Abrufe pro Tag
 * und Konto, deshalb werden Antworten der Bank eine Weile wiederverwendet.
 */
export class CachedBankProvider implements BankProvider {
  private cache = new Map<string, { at: number; value: unknown }>();
  private txCache = new Map<string, { at: number; from: string; to: string; list: BankTransaction[] }>();
  constructor(readonly inner: BankProvider, private ttlMs: number, private now = () => Date.now()) {}
  get name() {
    return this.inner.name;
  }
  /** Nach neuer Verknüpfung alles vergessen. */
  clear() {
    this.cache.clear();
    this.txCache.clear();
  }
  /** Abgelaufene Zustimmung: keine Daten mehr aus dem Puffer. */
  private async checkConsent() {
    const until = await this.inner.consentValidUntil?.();
    if (until && Date.parse(until) < this.now()) {
      this.clear();
      throw new Error(`Zustimmung ist am ${until.slice(0, 10)} abgelaufen. Mit /bank verbinden erneuern.`);
    }
  }
  private async get<T>(key: string, load: () => Promise<T>): Promise<T> {
    await this.checkConsent();
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.value as T;
    const value = await load();
    this.cache.set(key, { at: this.now(), value });
    return value;
  }
  accounts() {
    return this.get('accounts', () => this.inner.accounts());
  }
  /** Ein Abruf deckt alle späteren Fragen im selben oder kleineren Zeitraum ab; gefiltert wird lokal. */
  async transactions(accountId: string, from: string, to: string) {
    await this.checkConsent();
    const hit = this.txCache.get(accountId);
    const fresh = hit && this.now() - hit.at < this.ttlMs ? hit : undefined;
    if (fresh && fresh.from <= from && fresh.to >= to) return fresh.list.filter((t) => t.date >= from && t.date <= to);
    // Nur überlappende Zeiträume zusammenlegen, sonst genau den angefragten holen.
    const overlaps = fresh && fresh.from <= to && fresh.to >= from;
    const f = overlaps && fresh.from < from ? fresh.from : from;
    const t = overlaps && fresh.to > to ? fresh.to : to;
    const list = await this.inner.transactions(accountId, f, t);
    this.txCache.set(accountId, { at: this.now(), from: f, to: t, list });
    return list.filter((x) => x.date >= from && x.date <= to);
  }
  async consentValidUntil() {
    return this.inner.consentValidUntil?.();
  }
}

export type BankConfig = { provider: CachedBankProvider; maxDays: number };

/** Eine Anbindung pro Prozess, damit der Puffer über Agent-Läufe hinweg hält. */
const shared = new Map<string, CachedBankProvider>();

/**
 * Baut die Anbindung aus der Umgebung. Ohne BANK_PROVIDER gibt es keine Bank-Tools.
 * Konkrete Anbindungen werden hier registriert.
 */
export function bankConfig(env: NodeJS.ProcessEnv, providers: Record<string, (env: NodeJS.ProcessEnv) => BankProvider> = {}): BankConfig | undefined {
  const kind = env.BANK_PROVIDER?.trim();
  if (!kind) return undefined;
  const make = providers[kind];
  if (!make) throw new Error(`Unbekannte Bank-Anbindung BANK_PROVIDER=${kind}`);
  let provider = shared.get(kind);
  if (!provider) {
    provider = new CachedBankProvider(make(env), Number(env.BANK_CACHE_MINUTES ?? 240) * 60_000);
    shared.set(kind, provider);
  }
  return { provider, maxDays: Number(env.BANK_MAX_DAYS ?? 90) };
}
