import { describe, it, expect } from 'vitest';
import { maskIban, redact, looksLikeBankData, expectedDebits, CachedBankProvider, type BankProvider, type BankTransaction } from '../src/integrations/bank.ts';
import { bankTools } from '../src/tools/bank.ts';
import { integrationTools } from '../src/tools/integrations.ts';
import { harnessServer } from '../src/tools/harness-mcp.ts';
import { Store } from '../src/store/db.ts';
import { ApprovalGate } from '../src/gate/approval.ts';
import type { MessagingChannel } from '../src/channel/types.ts';

const IBAN = 'DE89 3704 0044 0532 0130 00';
const tx = (date: string, amount: number, counterparty: string, purpose = ''): BankTransaction => ({ date, amount, currency: 'EUR', counterparty, purpose, status: 'booked' });

const fake = (txs: BankTransaction[]): BankProvider & { calls: number } => ({
  name: 'fake',
  calls: 0,
  async accounts() {
    this.calls++;
    return [{ id: 'acc-1', name: 'Girokonto', iban: IBAN, currency: 'EUR', balance: 1234.5, balanceAt: '2026-12-15T08:00:00Z' }];
  },
  async transactions() {
    this.calls++;
    return txs;
  },
});

describe('Bank: Datensparsamkeit', () => {
  it('kürzt IBANs und Kartennummern', () => {
    expect(maskIban(IBAN)).toBe('…3000');
    const r = redact(`Überweisung von ${IBAN}, Karte 4111 1111 1111 1234, Betrag 12,50`);
    expect(r).not.toContain('3704');
    expect(r).not.toContain('4111');
    expect(r).toContain('IBAN …3000');
    expect(r).toContain('…1234');
    expect(r).toContain('12,50');
  });

  it('kürzt auch kleingeschriebene und mit Punkt/Bindestrich getrennte IBANs', () => {
    expect(redact('nl91 abna 0417 1643 00')).toBe('IBAN …4300');
    expect(redact('DE89-3704-0044-0532-0130-00')).toBe('IBAN …3000');
    expect(redact('Rechnung RE2026 Kunde Muster')).toBe('Rechnung RE2026 Kunde Muster');
  });

  it('erkennt Kontodaten für remember', () => {
    expect(looksLikeBankData(`Meine IBAN ist ${IBAN}`)).toBe(true);
    expect(looksLikeBankData('Wohnt in Köln, Telefon-Vorwahl 0221')).toBe(false);
  });
});

describe('Bank: anstehende Lastschriften', () => {
  it('schreibt monatliche Abbuchungen fort und ignoriert Einmaliges', () => {
    const txs = [
      tx('2026-09-03', -9.99, 'Klarmobil GmbH'),
      tx('2026-10-03', -9.99, 'Klarmobil GmbH'),
      tx('2026-11-03', -9.99, 'klarmobil gmbh'),
      tx('2026-11-20', -250, 'Möbelhaus'),
      tx('2026-11-28', 3000, 'Arbeitgeber'),
    ];
    const out = expectedDebits(txs, '2026-12-01', 14);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ counterparty: 'klarmobil gmbh', amount: -9.99, basedOn: 3 });
    expect(out[0].expected).toMatch(/^2026-12-0[2-5]$/);
    expect(expectedDebits(txs, '2026-12-10', 14)).toHaveLength(0);
    // Seit Monaten nichts mehr abgebucht: Abo gilt als beendet.
    expect(expectedDebits(txs, '2027-03-01', 14)).toHaveLength(0);
  });
});

describe('Bank: Tools', () => {
  const setup = (txs: BankTransaction[]) => {
    const provider = fake(txs);
    const audit: string[] = [];
    const tools = bankTools({ provider: new CachedBankProvider(provider, 60_000), maxDays: 400 }, 'finanzen', (agent, tool, detail, count) => audit.push(`${agent} ${tool} ${detail} ${count}`));
    const call = async (name: string, args: Record<string, unknown>) => ((await tools.find((t) => t.name === name)!.handler(args, {})).content[0] as any).text as string;
    return { provider, audit, call, tools };
  };

  it('bietet nur lesende Tools an', () => {
    expect(setup([]).tools.map((t) => t.name)).toEqual(['bank_konten', 'bank_umsaetze', 'bank_lastschriften_anstehend']);
  });

  it('zeigt Konten gekürzt und protokolliert jeden Abruf', async () => {
    const { call, audit } = setup([]);
    const out = await call('bank_konten', {});
    expect(out).toContain('IBAN …3000');
    expect(out).not.toContain('3704');
    expect(out).toContain('1.234,50 EUR');
    expect(audit).toEqual(['finanzen bank_konten  1']);
  });

  it('filtert Umsätze und kürzt IBANs im Verwendungszweck', async () => {
    const { call, audit } = setup([tx('2026-12-01', -20, 'Max Muster', `Miete von ${IBAN}`), tx('2026-12-02', -5, 'Bäcker')]);
    const out = await call('bank_umsaetze', { from: '2026-11-01', to: '2026-12-15', query: 'miete', konto: '', limit: 50 });
    expect(out).toContain('-20,00 EUR · Max Muster');
    expect(out).toContain('IBAN …3000');
    expect(out).not.toContain('Bäcker');
    expect(out).not.toContain('3704');
    expect(audit[0]).toContain('bank_umsaetze acc-1 2026-11-01..2026-12-15 (gefiltert) 1');
    expect(await call('bank_umsaetze', { from: '2020-01-01', to: '2026-12-15', query: '', konto: '', limit: 50 })).toContain('höchstens 400 Tage');
    expect(await call('bank_umsaetze', { from: '2026-13-45', to: '2026-12-15', query: '', konto: '', limit: 50 })).toContain('gültiges');
    // Konto nur über genau die letzten 4 Stellen, längere Ziffernfolgen verraten nichts.
    expect(await call('bank_umsaetze', { from: '2026-11-01', to: '2026-12-15', query: '', konto: '3000', limit: 50 })).toContain('Girokonto');
    expect(await call('bank_umsaetze', { from: '2026-11-01', to: '2026-12-15', query: '', konto: '13000', limit: 50 })).toContain('nicht gefunden');
  });

  it('Puffer spart Abrufe bei der Bank', async () => {
    let now = 0;
    const inner = fake([]);
    const p = new CachedBankProvider(inner, 60_000, () => now);
    await p.accounts();
    await p.accounts();
    expect(inner.calls).toBe(1);
    now = 61_000;
    await p.accounts();
    expect(inner.calls).toBe(2);
  });
});

describe('Bank: Freigabe pro Agent', () => {
  const channel: MessagingChannel = { start: async () => {}, send: async () => {}, status: () => 'fake' };
  const deps = () => {
    const store = new Store(':memory:');
    return { store, channel, gate: new ApprovalGate(store, channel, 60_000), agents: {} as any, onAgentsChanged: () => {} };
  };

  it('ohne grants keine Bank-Tools, auch wenn eine Anbindung konfiguriert ist', () => {
    const env = { BANK_PROVIDER: 'test' } as NodeJS.ProcessEnv;
    // Ohne Freigabe wird die Anbindung gar nicht erst gebaut (unbekannter Provider würde sonst werfen).
    expect(integrationTools(deps(), 'chat', env, []).some((t) => t.name.startsWith('bank_'))).toBe(false);
    expect(() => integrationTools(deps(), 'finanzen', env, ['bank'])).toThrow(/Unbekannte Bank-Anbindung/);
  });

  it('remember lehnt Kontodaten ab', async () => {
    const d = deps();
    d.agents = { get: () => undefined, list: () => [] };
    const server = harnessServer(d, 'chat') as any;
    const tools = server.instance._registeredTools ?? {};
    const remember = tools.remember;
    expect(remember).toBeDefined();
    const res = await remember.handler({ fact: `IBAN ${IBAN}` }, {});
    expect(res.content[0].text).toContain('nicht gespeichert');
    expect(d.store.recall('')).toEqual([]);
  });

  it('write_agent fragt nach, bevor grants geändert werden', async () => {
    const d = deps();
    const written: string[] = [];
    d.agents = { get: () => ({ grants: [] }), list: () => [], write: (n: string) => written.push(n) };
    const asked: string[] = [];
    d.gate = { request: async (_a: string, action: string) => (asked.push(action), false) } as any;
    const tools = (harnessServer(d, 'chat') as any).instance._registeredTools;
    const res = await tools.write_agent.handler({ name: 'finanzen', source: '---\ndescription: F\ngrants: [bank]\n---\nHi' }, {});
    expect(asked).toEqual(['Agent finanzen speichern']);
    expect(res.content[0].text).toContain('abgelehnt');
    expect(written).toEqual([]);
    await tools.write_agent.handler({ name: 'finanzen', source: '---\ndescription: F\n---\nHi' }, {});
    expect(written).toEqual(['finanzen']);
    expect(asked).toHaveLength(1);
    // Shell-Zugriff ohne Rückfrage hinzufügen braucht ebenfalls eine Freigabe.
    await tools.write_agent.handler({ name: 'helfer', source: '---\ndescription: H\ntools: [Bash]\n---\nHi' }, {});
    expect(asked).toHaveLength(2);
    expect(written).toEqual(['finanzen']);
  });
});
