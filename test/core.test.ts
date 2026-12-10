import { describe, it, expect } from 'vitest';
import { Store } from '../src/store/db.ts';
import { parseAgent, serializeAgent } from '../src/runner/agents.ts';
import { ApprovalGate } from '../src/gate/approval.ts';
import type { MessagingChannel } from '../src/channel/types.ts';

const fakeChannel = (sent: string[]): MessagingChannel => ({
  start: async () => {},
  send: async (t) => void sent.push(t),
  status: () => 'fake',
});

describe('agents', () => {
  it('parst Frontmatter und Prompt und serialisiert zurück', () => {
    const a = parseAgent('briefing', '---\ndescription: B\nschedule: 30 7 * * *\ntools: [WebSearch]\n---\n\nHallo');
    expect(a).toMatchObject({ description: 'B', schedule: '30 7 * * *', tools: ['WebSearch'], ask: [], prompt: 'Hallo', maxTurns: 30 });
    expect(parseAgent('briefing', serializeAgent(a))).toEqual(a);
  });
});

describe('store', () => {
  it('gibt pro Agent höchstens einen fälligen Job und überspringt laufende', () => {
    const s = new Store(':memory:');
    s.enqueue('a', 'x');
    s.enqueue('a', 'x');
    s.enqueue('b', 'x');
    s.enqueue('c', 'x', '', Date.now() + 60_000);
    expect(s.dueJobs(new Set(), 10).map((j) => j.agent)).toEqual(['a', 'b']);
    expect(s.dueJobs(new Set(['a']), 10).map((j) => j.agent)).toEqual(['b']);
  });

  it('findet Erinnerungen per Volltext', () => {
    const s = new Store(':memory:');
    s.remember('Wohnt in Köln');
    s.remember('Mag keinen Kaffee');
    expect(s.recall('Köln')).toEqual(['Wohnt in Köln']);
    expect(s.recall('').length).toBe(2);
  });
});

describe('approval gate', () => {
  it('löst mit „ja 1“ aus und ignoriert normale Nachrichten', async () => {
    const sent: string[] = [];
    const gate = new ApprovalGate(new Store(':memory:'), fakeChannel(sent), 60_000);
    const p = gate.request('test', 'etwas tun', '');
    await new Promise((r) => setImmediate(r));
    expect(sent[0]).toContain('Freigabe #1');
    expect(gate.handleReply('ja, mach mal was anderes')).toBe(false);
    expect(gate.handleReply('ja 1')).toBe(true);
    await expect(p).resolves.toBe(true);
  });

  it('akzeptiert „nein“ ohne Nummer, wenn genau eine Anfrage offen ist', async () => {
    const gate = new ApprovalGate(new Store(':memory:'), fakeChannel([]), 60_000);
    const p = gate.request('test', 'x', '');
    await new Promise((r) => setImmediate(r));
    expect(gate.handleReply('Nein')).toBe(true);
    await expect(p).resolves.toBe(false);
  });

  it('lehnt nach Timeout ab', async () => {
    const gate = new ApprovalGate(new Store(':memory:'), fakeChannel([]), 20);
    await expect(gate.request('test', 'x', '')).resolves.toBe(false);
  });
});
