import { Cron } from 'croner';
import type { AgentRegistry } from '../runner/agents.ts';
import type { Store } from '../store/db.ts';
import { log, logError } from '../log.ts';

/** Legt für jeden Agent mit `schedule` einen Cron-Job an, der einen Job einreiht. */
export class CronTriggers {
  private crons: Cron[] = [];
  constructor(private agents: AgentRegistry, private store: Store, private tz: string) {}

  reload() {
    for (const c of this.crons) c.stop();
    this.crons = [];
    for (const a of this.agents.list()) {
      if (!a.schedule) continue;
      try {
        this.crons.push(new Cron(a.schedule, { timezone: this.tz }, () => {
          this.store.enqueue(a.name, 'cron');
        }));
        log(`Zeitplan: ${a.name} → ${a.schedule}`);
      } catch (e) {
        logError(`Ungültiger Zeitplan bei ${a.name}: ${a.schedule}`, (e as Error).message);
      }
    }
  }

  next(name: string): Date | null {
    const a = this.agents.get(name);
    if (!a?.schedule) return null;
    try {
      return new Cron(a.schedule, { timezone: this.tz }).nextRun();
    } catch {
      return null;
    }
  }
}
