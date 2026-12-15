import { createSdkMcpServer, tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { Store } from '../store/db.ts';
import type { MessagingChannel } from '../channel/types.ts';
import type { ApprovalGate } from '../gate/approval.ts';
import type { AgentRegistry } from '../runner/agents.ts';
import { integrationTools } from './integrations.ts';
import { parseAgent } from '../runner/agents.ts';
import { looksLikeBankData } from '../integrations/bank.ts';

export type HarnessDeps = {
  store: Store;
  channel: MessagingChannel;
  gate: ApprovalGate;
  agents: AgentRegistry;
  onAgentsChanged: () => void;
};

const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });

/** Zustand eines einzelnen Agent-Laufs. */
export type RunContext = { bankUsed: boolean };

/** Eingebaute Tools, die ohne Rückfrage laufen würden und Dateien/Daten erreichen; Hinzufügen braucht eine Freigabe. */
const POWER_TOOLS = ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'WebFetch'];

/** Werkzeuge, die jeder Agent ohne Rückfrage nutzen darf. */
export function harnessServer(deps: HarnessDeps, agentName: string, run: RunContext = { bankUsed: false }) {
  const { store, channel, gate, agents } = deps;
  const isChat = agentName === 'chat';

  const tools: SdkMcpToolDefinition<any>[] = [
    tool('notify', 'Schickt dem Nutzer eine WhatsApp-Nachricht. Kurz und auf Deutsch.', { text: z.string() }, async ({ text: t }) => {
      await channel.send(t);
      store.logMessage('out', t);
      return text('gesendet');
    }),
    tool(
      'ask_approval',
      'Fragt den Nutzer per WhatsApp um Erlaubnis für eine Aktion und wartet auf ja/nein. Pflicht vor allem, was nach außen wirkt.',
      { action: z.string().describe('Kurzbeschreibung der Aktion'), details: z.string().default('') },
      async ({ action, details }) => text((await gate.request(agentName, action, details)) ? 'genehmigt' : 'abgelehnt'),
    ),
    tool('remember', 'Speichert einen dauerhaften Fakt über den Nutzer oder seine Wünsche. Keine Kontodaten (Salden, Buchungen, IBANs).', { fact: z.string() }, async ({ fact }) => {
      if (looksLikeBankData(fact)) return text('nicht gespeichert: sieht nach IBAN oder Kartennummer aus. Kontodaten gehören nicht ins Gedächtnis.');
      if (run.bankUsed && !(await gate.request(agentName, 'Etwas merken (Lauf mit Bankdaten)', fact))) return text('abgelehnt, nicht gespeichert');
      store.remember(fact);
      return text('gemerkt');
    }),
    tool('recall', 'Sucht im Gedächtnis. Leere Suche liefert die neuesten Fakten.', { query: z.string().default('') }, async ({ query }) => {
      const facts = store.recall(query);
      return text(facts.length ? facts.map((f) => `- ${f}`).join('\n') : '(nichts gefunden)');
    }),
    tool('forget', 'Löscht einen Fakt (exakter Wortlaut wie von recall geliefert).', { fact: z.string() }, async ({ fact }) =>
      text(store.forget(fact) ? 'vergessen' : 'nicht gefunden'),
    ),
    tool(
      'schedule',
      'Plant einen einmaligen Lauf eines Agents. Zeit als ISO-Datum oder in Minuten ab jetzt.',
      {
        agent: z.string(),
        at: z.string().optional().describe('ISO-8601-Zeitpunkt'),
        in_minutes: z.number().optional(),
        payload: z.string().default('').describe('Anweisung/Kontext für den Lauf'),
      },
      async ({ agent, at, in_minutes, payload }) => {
        if (!agents.get(agent)) return text(`Agent ${agent} gibt es nicht.`);
        const when = at ? Date.parse(at) : Date.now() + (in_minutes ?? 0) * 60_000;
        if (Number.isNaN(when)) return text('Ungültige Zeit.');
        const id = store.enqueue(agent, 'schedule', payload, when);
        return text(`Job #${id} für ${new Date(when).toISOString()} geplant.`);
      },
    ),
    tool('list_agents', 'Listet alle Agents mit Beschreibung und Zeitplan.', {}, async () =>
      text(agents.list().map((a) => `- ${a.name}: ${a.description}${a.schedule ? ` [cron: ${a.schedule}]` : ''}`).join('\n')),
    ),
  ];

  if (isChat) {
    tools.push(
      tool('read_agent', 'Liest die Definition (Markdown mit YAML-Frontmatter) eines Agents.', { name: z.string() }, async ({ name }) =>
        text(agents.source(name) ?? 'nicht gefunden'),
      ),
      tool(
        'write_agent',
        'Legt einen Agent an oder überschreibt ihn. Inhalt: YAML-Frontmatter (description, schedule als 5-Felder-Cron, tools, ask, grants, model, maxTurns) und darunter der Prompt. ' +
          'grants (z. B. [bank]) schaltet sensible Tools frei; jede Änderung daran fragt den Nutzer automatisch um Freigabe.',
        { name: z.string(), source: z.string() },
        async ({ name, source }) => {
          const old = agents.get(name);
          const next = parseAgent(name, source);
          const before = new Set(old?.grants ?? []);
          const after = new Set(next.grants);
          const grantsChanged = before.size !== after.size || [...after].some((g) => !before.has(g));
          const newPower = next.tools.filter((t) => POWER_TOOLS.includes(t) && !(old?.tools ?? []).includes(t));
          // Freigabe nötig: grants ändern, ein Agent mit grants ändern, oder Datei-/Shell-/Web-Tools ohne Rückfrage hinzufügen.
          if (grantsChanged || before.size || after.size || newPower.length) {
            const why = [
              grantsChanged ? `Freigaben vorher: [${[...before].join(', ')}], nachher: [${[...after].join(', ')}]` : '',
              !grantsChanged && after.size ? `Agent mit Freigaben [${[...after].join(', ')}] wird geändert` : '',
              newPower.length ? `neue Tools ohne Rückfrage: ${newPower.join(', ')}` : '',
            ].filter(Boolean).join('\n');
            const ok = await gate.request(agentName, `Agent ${name} speichern`, `${why}\n\n${source.slice(0, 1500)}`);
            if (!ok) return text('abgelehnt, Agent nicht gespeichert.');
          }
          agents.write(name, source);
          if (grantsChanged) store.set(`session:${name}`, undefined);
          deps.onAgentsChanged();
          return text(`Agent ${name} gespeichert.`);
        },
      ),
      tool('delete_agent', 'Löscht einen Agent.', { name: z.string() }, async ({ name }) => {
        agents.remove(name);
        deps.onAgentsChanged();
        return text(`Agent ${name} gelöscht.`);
      }),
      tool('run_agent', 'Startet einen Agent sofort.', { name: z.string(), payload: z.string().default('') }, async ({ name, payload }) => {
        if (!agents.get(name)) return text('nicht gefunden');
        return text(`Job #${store.enqueue(name, 'manual', payload)} gestartet.`);
      }),
    );
  }

  tools.push(...integrationTools(deps, agentName, process.env, agents.get(agentName)?.grants ?? [], run));

  return createSdkMcpServer({ name: 'prince', version: '0.1.0', tools });
}
