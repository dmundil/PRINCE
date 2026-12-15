import { describe, it, expect, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EnableBanking, ebJwt, mapEbTx, type EbConfig } from '../src/integrations/enablebanking.ts';
import { CachedBankProvider } from '../src/integrations/bank.ts';
import { BankCommands } from '../src/bank-commands.ts';
import { Store } from '../src/store/db.ts';

const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const IBAN = 'DE89370400440532013000';

/** Nachgebaute Enable-Banking-API, merkt sich alle Aufrufe. */
function fakeApi() {
  const calls: { method: string; path: string; body?: any; auth: string }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method: init.method!, path: u.pathname + u.search, body, auth: String((init.headers as any).Authorization) });
    const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200 });
    if (u.pathname === '/auth') return ok({ url: 'https://bank.example/login?x=1' });
    if (u.pathname === '/sessions')
      return ok({
        session_id: 'sess-1',
        access: { valid_until: new Date(Date.now() + 180 * 86_400_000).toISOString() },
        aspsp: { name: 'C24 Bank', country: 'DE' },
        accounts: [{ uid: 'uid-1', account_id: { iban: IBAN }, name: 'Girokonto', currency: 'EUR' }],
      });
    if (u.pathname === '/accounts/uid-1/balances')
      return ok({ balances: [
        { balance_type: 'CLBD', balance_amount: { amount: '100.00', currency: 'EUR' }, reference_date: '2026-12-14' },
        { balance_type: 'ITAV', balance_amount: { amount: '123.45', currency: 'EUR' }, last_change_date_time: '2026-12-15T08:00:00Z' },
      ] });
    if (u.pathname === '/accounts/uid-1/transactions') {
      const page2 = u.searchParams.get('continuation_key') === 'k2';
      return ok({
        transactions: [
          page2
            ? { transaction_amount: { amount: '3000.00', currency: 'EUR' }, credit_debit_indicator: 'CRDT', status: 'BOOK', booking_date: '2026-12-01', debtor: { name: 'Arbeitgeber' }, remittance_information: ['Gehalt'] }
            : { transaction_amount: { amount: '9.99', currency: 'EUR' }, credit_debit_indicator: 'DBIT', status: 'BOOK', booking_date: '2026-12-03', creditor: { name: 'Klarmobil' }, remittance_information: ['Rechnung 123'] },
        ],
        continuation_key: page2 ? null : 'k2',
      });
    }
    return new Response('{"message":"not found"}', { status: 404 });
  }) as unknown as typeof fetch;
  return { calls, fetchFn };
}

let dir: string;
let cfg: EbConfig;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eb-'));
  fs.writeFileSync(path.join(dir, 'key.pem'), pem);
  cfg = { appId: 'app-123', keyFile: path.join(dir, 'key.pem'), sessionFile: path.join(dir, 'session.json'), bank: 'C24 Bank', country: 'DE', redirectUrl: 'https://example.org/cb', consentDays: 180 };
});

describe('Enable Banking', () => {
  it('signiert das JWT wie dokumentiert', () => {
    const jwt = ebJwt('app-123', pem, 1000);
    const [h, b, sig] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ typ: 'JWT', alg: 'RS256', kid: 'app-123' });
    expect(JSON.parse(Buffer.from(b, 'base64url').toString())).toEqual({ iss: 'enablebanking.com', aud: 'api.enablebanking.com', iat: 1000, exp: 4600 });
    expect(crypto.verify('RSA-SHA256', Buffer.from(`${h}.${b}`), publicKey, Buffer.from(sig, 'base64url'))).toBe(true);
  });

  it('ordnet Buchungen zu', () => {
    expect(mapEbTx({ transaction_amount: { amount: '9.99', currency: 'EUR' }, credit_debit_indicator: 'DBIT', status: 'PDNG', value_date: '2026-12-03', creditor: { name: 'X' }, remittance_information: ['a', 'b'] }))
      .toEqual({ date: '2026-12-03', amount: -9.99, currency: 'EUR', counterparty: 'X', purpose: 'a b', status: 'pending' });
    expect(mapEbTx({ transaction_amount: { amount: '5', currency: 'EUR' }, credit_debit_indicator: 'DBIT', status: 'CNCL' })).toBeUndefined();
    expect(mapEbTx({ transaction_amount: { amount: '-5', currency: 'EUR' }, booking_date: '2026-12-01', creditor: { name: 'Y' } })!.amount).toBe(-5);
  });

  it('verknüpft per Code, liest Salden und blättert durch Buchungen, nur lesende Aufrufe', async () => {
    const { calls, fetchFn } = fakeApi();
    const eb = new EnableBanking(cfg, fetchFn);
    await expect(eb.accounts()).rejects.toThrow(/Noch kein Bankkonto/);
    expect(await eb.startAuth('st')).toBe('https://bank.example/login?x=1');
    expect(calls[0].body).toMatchObject({ aspsp: { name: 'C24 Bank', country: 'DE' }, psu_type: 'personal', state: 'st', redirect_url: 'https://example.org/cb' });
    await expect(eb.finishAuth('https://example.org/cb?code=abc&state=falsch', 'st')).rejects.toThrow(/state/);
    await expect(eb.finishAuth('https://example.org/cb?code=abc', 'st')).rejects.toThrow(/state/);
    await expect(eb.finishAuth('abc', 'st')).rejects.toThrow(/komplette Adresse/);
    const s = await eb.finishAuth('https://example.org/cb?code=abc&state=st', 'st');
    expect(calls.at(-1)!.body).toEqual({ code: 'abc' });
    expect(s.accounts[0]).toMatchObject({ uid: 'uid-1', name: 'Girokonto' });
    expect((fs.statSync(cfg.sessionFile).mode & 0o777).toString(8)).toBe('600');

    expect(await eb.accounts()).toEqual([{ id: 'uid-1', name: 'Girokonto', iban: IBAN, currency: 'EUR', balance: 123.45, balanceAt: '2026-12-15T08:00:00Z' }]);
    const txs = await eb.transactions('uid-1', '2026-11-01', '2026-12-15');
    expect(txs.map((t) => t.amount)).toEqual([-9.99, 3000]);
    await expect(eb.transactions('fremd', '2026-11-01', '2026-12-15')).rejects.toThrow(/nicht freigegeben/);
    expect(calls.every((c) => c.auth.startsWith('Bearer ey'))).toBe(true);
    expect(calls.some((c) => c.path.startsWith('/payments'))).toBe(false);
  });

  it('Puffer: ein Abruf bedient kleinere Zeiträume', async () => {
    const { calls, fetchFn } = fakeApi();
    const eb = new EnableBanking(cfg, fetchFn);
    await eb.finishAuth('abc');
    const cached = new CachedBankProvider(eb, 3_600_000);
    await cached.transactions('uid-1', '2026-11-01', '2026-12-15');
    const n = calls.length;
    expect((await cached.transactions('uid-1', '2026-12-02', '2026-12-10')).map((t) => t.counterparty)).toEqual(['Klarmobil']);
    expect(calls.length).toBe(n);
  });
});

describe('/bank-Befehle', () => {
  it('verbinden, code, Erinnerung vor Ablauf', async () => {
    const { fetchFn } = fakeApi();
    const eb = new EnableBanking(cfg, fetchFn);
    const cached = new CachedBankProvider(eb, 60_000);
    const store = new Store(':memory:');
    const sent: string[] = [];
    const cmds = new BankCommands(store, async (t) => void sent.push(t), 'Europe/Berlin', {}, () => cached);
    expect(await cmds.handle('hallo')).toBe(false);
    await cmds.handle('/bank code https://example.org/cb?code=abc&state=x');
    expect(sent.at(-1)).toContain('zuerst /bank verbinden');
    await cmds.handle('/bank verbinden');
    expect(sent.at(-1)).toContain('https://bank.example/login?x=1');
    const state = store.get('bank:state')!;
    await cmds.handle(`/bank code https://example.org/cb?code=abc&state=${state}`);
    expect(sent.at(-1)).toContain('✅ Verknüpft mit C24 Bank');
    expect(sent.at(-1)).toContain('IBAN …3000');
    expect(sent.at(-1)).not.toContain('3704');

    const until = Date.parse(JSON.parse(fs.readFileSync(cfg.sessionFile, 'utf8')).valid_until);
    await cmds.checkConsent(until - 30 * 86_400_000);
    const n = sent.length;
    await cmds.checkConsent(until - 6 * 86_400_000);
    await cmds.checkConsent(until - 5 * 86_400_000);
    expect(sent.length).toBe(n + 1);
    expect(sent.at(-1)).toContain('/bank verbinden');
    await cmds.checkConsent(until - 3_600_000);
    expect(sent.length).toBe(n + 2);
  });
});
