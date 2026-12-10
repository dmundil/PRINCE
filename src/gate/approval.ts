import type { Store } from '../store/db.ts';
import type { MessagingChannel } from '../channel/types.ts';

type Pending = { resolve: (ok: boolean) => void; timer: NodeJS.Timeout };

const YES = /^(ja|j|yes|y|ok|👍)$/i;
const NO = /^(nein|n|no|👎)$/i;

/** Freigaben per Chat: „ja 12“ / „nein 12“ (oder nur „ja“, wenn genau eine offen ist). */
export class ApprovalGate {
  private waiting = new Map<number, Pending>();

  constructor(private store: Store, private channel: MessagingChannel, private timeoutMs: number) {
    // Anfragen aus einem früheren Prozess können nie mehr beantwortet werden.
    for (const a of store.pendingApprovals()) store.decideApproval(a.id, 'expired');
  }

  async request(agent: string, action: string, details: string): Promise<boolean> {
    const id = this.store.createApproval(agent, action, details);
    const text =
      `Freigabe #${id} – Agent *${agent}* möchte: ${action}\n\n${details.slice(0, 1500)}\n\n` +
      `Antworte „ja ${id}“ oder „nein ${id}“.`;
    const result = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        this.store.decideApproval(id, 'expired');
        this.waiting.delete(id);
        resolve(false);
      }, this.timeoutMs);
      this.waiting.set(id, { resolve, timer });
    });
    await this.channel.send(text);
    return result;
  }

  /** Gibt true zurück, wenn die Nachricht eine Freigabe-Antwort war. */
  handleReply(text: string): boolean {
    const m = text.trim().match(/^(\S+)\s*#?(\d+)?$/);
    if (!m) return false;
    const word = m[1];
    const approve = YES.test(word) ? true : NO.test(word) ? false : undefined;
    if (approve === undefined) return false;
    let id = m[2] ? Number(m[2]) : undefined;
    if (id === undefined) {
      if (this.waiting.size !== 1) return false;
      id = [...this.waiting.keys()][0];
    }
    const p = this.waiting.get(id);
    if (!p) return false;
    clearTimeout(p.timer);
    this.waiting.delete(id);
    this.store.decideApproval(id, approve ? 'approved' : 'denied');
    p.resolve(approve);
    return true;
  }

  openCount() {
    return this.waiting.size;
  }
}
