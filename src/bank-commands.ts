import crypto from 'node:crypto';
import type { Store } from './store/db.ts';
import { bankConfig, maskIban, type CachedBankProvider } from './integrations/bank.ts';
import { bankProviders } from './integrations/bank-providers.ts';
import { EnableBanking } from './integrations/enablebanking.ts';
import { log } from './log.ts';

const HELP =
  'Bank-Befehle:\n/bank – Protokoll der letzten Abrufe\n/bank verbinden – Link zur Freigabe bei deiner Bank (auch zum Erneuern)\n' +
  '/bank code <Adresse> – nach der Freigabe die komplette Adresse aus der Browserzeile schicken';

/**
 * WhatsApp-Befehle für die Bank-Anbindung. Laufen direkt im Harness, nicht über ein Modell:
 * Der Freigabe-Code aus der Rückleitung landet so nie in einem Prompt.
 */
export class BankCommands {
  constructor(
    private store: Store,
    private send: (t: string) => Promise<void>,
    private timezone: string,
    private env: NodeJS.ProcessEnv = process.env,
    private makeProvider = () => bankConfig(this.env, bankProviders)?.provider,
  ) {}

  private eb(): { cached: CachedBankProvider; eb: EnableBanking } | undefined {
    const cached = this.makeProvider();
    return cached && cached.inner instanceof EnableBanking ? { cached, eb: cached.inner } : undefined;
  }

  logText() {
    const rows = this.store.bankAccessLog(15);
    if (!rows.length) return 'Noch keine Bank-Abrufe.';
    const when = (ms: number) => new Date(ms).toLocaleString('de-DE', { timeZone: this.timezone, dateStyle: 'short', timeStyle: 'short' });
    return ['Letzte Bank-Abrufe:', ...rows.map((r) => `- ${when(r.at)} · ${r.agent} · ${r.tool}${r.detail ? ` ${r.detail}` : ''} → ${r.count}`)].join('\n');
  }

  /** true, wenn die Nachricht ein /bank-Befehl war. */
  async handle(raw: string): Promise<boolean> {
    const m = raw.trim().match(/^\/bank(?:\s+(\S+))?(?:\s+([\s\S]+))?$/i);
    if (!m) return false;
    const sub = (m[1] ?? '').toLowerCase();
    if (!sub) return void (await this.send(this.logText())), true;
    if (sub === 'hilfe') return void (await this.send(HELP)), true;
    try {
      const conn = this.eb();
      if (!conn) return void (await this.send('Keine Bank-Anbindung eingerichtet (BANK_PROVIDER=enablebanking in .env).')), true;
      if (sub === 'verbinden') {
        const state = crypto.randomBytes(12).toString('hex');
        this.store.set('bank:state', state);
        const url = await conn.eb.startAuth(state);
        log('Bank: Freigabe-Link erzeugt');
        await this.send(
          `Öffne diesen Link, melde dich bei deiner Bank an und bestätige in deren App:\n${url}\n\n` +
            'Danach landest du auf einer anderen Seite. Schick mir die komplette Adresse aus der Browserzeile so: /bank code <Adresse>',
        );
        return true;
      }
      if (sub === 'code') {
        const state = this.store.get('bank:state');
        if (!state) return void (await this.send('Keine offene Anfrage. Bitte zuerst /bank verbinden.')), true;
        this.store.set('bank:state', undefined);
        const s = await conn.eb.finishAuth(m[2] ?? '', state);
        this.store.set('bank:reminded', undefined);
        conn.cached.clear();
        log(`Bank: verknüpft, ${s.accounts.length} Konten, gültig bis ${s.valid_until}`);
        const list = s.accounts.map((a) => `- ${a.name}${a.iban ? ` (IBAN ${maskIban(a.iban)})` : ''}`).join('\n');
        await this.send(`✅ Verknüpft mit ${s.aspsp.name}, gültig bis ${this.day(s.valid_until)}:\n${list}`);
        return true;
      }
    } catch (e) {
      await this.send(`Bank: ${(e as Error).message}`);
      return true;
    }
    await this.send(HELP);
    return true;
  }

  private day(iso: string) {
    return new Date(iso).toLocaleDateString('de-DE', { timeZone: this.timezone });
  }

  /** Erinnert 7 Tage und 1 Tag vor Ablauf der Zustimmung (je einmal). */
  async checkConsent(now = Date.now()) {
    const conn = this.eb();
    const until = await conn?.eb.consentValidUntil();
    if (!until) return;
    const days = Math.ceil((Date.parse(until) - now) / 86_400_000);
    const step = days <= 0 ? 'abgelaufen' : days <= 1 ? '1' : days <= 7 ? '7' : '';
    const key = `${until}:${step}`;
    if (!step || this.store.get('bank:reminded') === key) return;
    this.store.set('bank:reminded', key);
    await this.send(
      step === 'abgelaufen'
        ? `🏦 Der Lesezugriff auf dein Konto ist am ${this.day(until)} abgelaufen. Zum Erneuern: /bank verbinden`
        : `🏦 Der Lesezugriff auf dein Konto läuft am ${this.day(until)} ab. Zum Erneuern: /bank verbinden`,
    );
  }
}
