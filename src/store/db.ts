import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type Job = {
  id: number;
  agent: string;
  trigger: string;
  payload: string;
  status: 'pending' | 'running' | 'done' | 'failed';
  run_at: number;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  trigger TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  run_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id INTEGER NOT NULL,
  agent TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  ok INTEGER,
  turns INTEGER,
  cost_usd REAL,
  result TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  direction TEXT NOT NULL,
  text TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories USING fts5(fact, created_at UNINDEXED);
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE TABLE IF NOT EXISTS bank_access (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  agent TEXT NOT NULL,
  tool TEXT NOT NULL,
  detail TEXT NOT NULL,
  count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export class Store {
  readonly db: Database.Database;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(SCHEMA);
    // Jobs, die beim letzten Absturz liefen, erneut einplanen.
    this.db.prepare(`UPDATE jobs SET status='pending' WHERE status='running'`).run();
  }

  enqueue(agent: string, trigger: string, payload = '', runAt = Date.now()): number {
    const r = this.db
      .prepare(`INSERT INTO jobs (agent, trigger, payload, run_at, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(agent, trigger, payload, runAt, Date.now());
    return Number(r.lastInsertRowid);
  }

  /** Holt fällige Jobs, höchstens einen pro Agent, der gerade nicht läuft. */
  dueJobs(busyAgents: Set<string>, limit: number): Job[] {
    const rows = this.db
      .prepare(`SELECT * FROM jobs WHERE status='pending' AND run_at <= ? ORDER BY run_at, id`)
      .all(Date.now()) as Job[];
    const out: Job[] = [];
    const seen = new Set(busyAgents);
    for (const j of rows) {
      if (out.length >= limit) break;
      if (seen.has(j.agent)) continue;
      seen.add(j.agent);
      out.push(j);
    }
    return out;
  }

  pendingScheduled(): Job[] {
    return this.db
      .prepare(`SELECT * FROM jobs WHERE status='pending' AND run_at > ? ORDER BY run_at`)
      .all(Date.now()) as Job[];
  }

  setJobStatus(id: number, status: Job['status']) {
    this.db.prepare(`UPDATE jobs SET status=? WHERE id=?`).run(status, id);
  }

  startRun(jobId: number, agent: string): number {
    const r = this.db
      .prepare(`INSERT INTO runs (job_id, agent, started_at) VALUES (?, ?, ?)`)
      .run(jobId, agent, Date.now());
    return Number(r.lastInsertRowid);
  }

  finishRun(id: number, ok: boolean, turns: number, cost: number, result: string) {
    this.db
      .prepare(`UPDATE runs SET finished_at=?, ok=?, turns=?, cost_usd=?, result=? WHERE id=?`)
      .run(Date.now(), ok ? 1 : 0, turns, cost, result.slice(0, 4000), id);
  }

  lastRuns(n = 5) {
    return this.db.prepare(`SELECT agent, ok, started_at, finished_at, turns FROM runs ORDER BY id DESC LIMIT ?`).all(n) as {
      agent: string; ok: number | null; started_at: number; finished_at: number | null; turns: number | null;
    }[];
  }

  logMessage(direction: 'in' | 'out', text: string) {
    this.db.prepare(`INSERT INTO messages (direction, text, at) VALUES (?, ?, ?)`).run(direction, text, Date.now());
  }

  recentMessages(n = 20) {
    return (this.db.prepare(`SELECT direction, text, at FROM messages ORDER BY id DESC LIMIT ?`).all(n) as {
      direction: string; text: string; at: number;
    }[]).reverse();
  }

  /** Protokoll der Bank-Abrufe (ohne Kontodaten). */
  logBankAccess(agent: string, tool: string, detail: string, count: number) {
    this.db.prepare(`INSERT INTO bank_access (at, agent, tool, detail, count) VALUES (?, ?, ?, ?, ?)`).run(Date.now(), agent, tool, detail, count);
  }

  bankAccessLog(n = 20) {
    return this.db.prepare(`SELECT at, agent, tool, detail, count FROM bank_access ORDER BY id DESC LIMIT ?`).all(n) as {
      at: number; agent: string; tool: string; detail: string; count: number;
    }[];
  }

  remember(fact: string) {
    this.db.prepare(`INSERT INTO memories (fact, created_at) VALUES (?, ?)`).run(fact, Date.now());
  }

  recall(query: string, n = 10): string[] {
    const terms = query.match(/[\p{L}\p{N}]+/gu) ?? [];
    if (terms.length === 0) {
      return (this.db.prepare(`SELECT fact FROM memories ORDER BY rowid DESC LIMIT ?`).all(n) as { fact: string }[]).map((r) => r.fact);
    }
    const q = terms.map((t) => `"${t}"`).join(' OR ');
    return (this.db.prepare(`SELECT fact FROM memories WHERE memories MATCH ? ORDER BY rank LIMIT ?`).all(q, n) as { fact: string }[]).map((r) => r.fact);
  }

  forget(fact: string): number {
    return this.db.prepare(`DELETE FROM memories WHERE fact = ?`).run(fact).changes;
  }

  createApproval(agent: string, action: string, details: string): number {
    const r = this.db
      .prepare(`INSERT INTO approvals (agent, action, details, created_at) VALUES (?, ?, ?, ?)`)
      .run(agent, action, details, Date.now());
    return Number(r.lastInsertRowid);
  }

  decideApproval(id: number, status: 'approved' | 'denied' | 'expired'): boolean {
    return this.db
      .prepare(`UPDATE approvals SET status=?, decided_at=? WHERE id=? AND status='pending'`)
      .run(status, Date.now(), id).changes > 0;
  }

  pendingApprovals() {
    return this.db.prepare(`SELECT id, agent, action FROM approvals WHERE status='pending' ORDER BY id`).all() as {
      id: number; agent: string; action: string;
    }[];
  }

  get(key: string): string | undefined {
    return (this.db.prepare(`SELECT value FROM kv WHERE key=?`).get(key) as { value: string } | undefined)?.value;
  }

  set(key: string, value: string | undefined) {
    if (value === undefined) this.db.prepare(`DELETE FROM kv WHERE key=?`).run(key);
    else this.db.prepare(`INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(key, value);
  }
}
