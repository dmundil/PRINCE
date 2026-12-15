import fs from 'node:fs';
import path from 'node:path';
import YAML from 'yaml';

export type AgentDef = {
  name: string;
  description: string;
  /** Cron-Ausdruck (5 Felder), optional. */
  schedule?: string;
  /** Eingebaute Tools, die ohne Rückfrage laufen dürfen (z. B. WebSearch, WebFetch). */
  tools: string[];
  /** Eingebaute Tools, die verfügbar sind, aber pro Aufruf eine Freigabe brauchen (z. B. Bash, Write). */
  ask: string[];
  /** Freigaben für sensible Harness-Tools, z. B. [bank]. Nur der Nutzer vergibt sie (write_agent fragt nach). */
  grants: string[];
  model?: string;
  maxTurns: number;
  prompt: string;
};

export const AGENT_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

export function parseAgent(name: string, source: string): AgentDef {
  const m = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const meta = (m ? YAML.parse(m[1]) : {}) ?? {};
  const prompt = (m ? m[2] : source).trim();
  const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : []);
  return {
    name,
    description: String(meta.description ?? ''),
    schedule: meta.schedule ? String(meta.schedule) : undefined,
    tools: list(meta.tools),
    ask: list(meta.ask),
    grants: list(meta.grants),
    model: meta.model ? String(meta.model) : undefined,
    maxTurns: Number(meta.maxTurns ?? 30),
    prompt,
  };
}

export function serializeAgent(a: Omit<AgentDef, 'name'>): string {
  const meta: Record<string, unknown> = { description: a.description };
  if (a.schedule) meta.schedule = a.schedule;
  if (a.tools.length) meta.tools = a.tools;
  if (a.ask.length) meta.ask = a.ask;
  if (a.grants.length) meta.grants = a.grants;
  if (a.model) meta.model = a.model;
  if (a.maxTurns !== 30) meta.maxTurns = a.maxTurns;
  return `---\n${YAML.stringify(meta).trim()}\n---\n\n${a.prompt.trim()}\n`;
}

export class AgentRegistry {
  private agents = new Map<string, AgentDef>();
  constructor(private dir: string) {
    this.reload();
  }

  reload() {
    this.agents.clear();
    fs.mkdirSync(this.dir, { recursive: true });
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.md')) continue;
      const name = f.slice(0, -3);
      if (!AGENT_NAME.test(name)) continue;
      this.agents.set(name, parseAgent(name, fs.readFileSync(path.join(this.dir, f), 'utf8')));
    }
  }

  get(name: string) {
    return this.agents.get(name);
  }

  list() {
    return [...this.agents.values()];
  }

  source(name: string): string | undefined {
    const p = path.join(this.dir, `${name}.md`);
    return AGENT_NAME.test(name) && fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined;
  }

  write(name: string, source: string) {
    if (!AGENT_NAME.test(name)) throw new Error(`Ungültiger Agent-Name: ${name}`);
    parseAgent(name, source); // validiert YAML
    fs.writeFileSync(path.join(this.dir, `${name}.md`), source);
    this.reload();
  }

  remove(name: string) {
    if (name === 'chat') throw new Error('Der chat-Agent kann nicht gelöscht werden.');
    if (!AGENT_NAME.test(name)) throw new Error(`Ungültiger Agent-Name: ${name}`);
    fs.rmSync(path.join(this.dir, `${name}.md`), { force: true });
    this.reload();
  }
}
