import path from 'node:path';
import { config } from './config.ts';
import { Store } from './store/db.ts';
import { AgentRegistry } from './runner/agents.ts';
import { Runner } from './runner/runner.ts';
import { ApprovalGate } from './gate/approval.ts';
import { CronTriggers } from './triggers/cron.ts';
import { startWebhooks } from './triggers/webhook.ts';
import { WhatsAppChannel } from './channel/whatsapp.ts';
import { Transcriber, voiceForAgent } from './channel/transcribe.ts';
import { Inbox } from './channel/inbox.ts';
import { ConsoleChannel } from './channel/console.ts';
import type { MessagingChannel } from './channel/types.ts';
import { log, logError } from './log.ts';
import { BANK_GRANT } from './tools/bank.ts';
import { BankCommands } from './bank-commands.ts';

const store = new Store(path.join(config.dataDir, 'prince.db'));
const agents = new AgentRegistry(config.agentsDir);
const transcriber = config.whisper.model ? new Transcriber(config.whisper) : undefined;
const channel: MessagingChannel =
  process.env.PRINCE_CHANNEL === 'console'
    ? new ConsoleChannel()
    : new WhatsAppChannel(
        path.join(config.dataDir, 'wa-auth'),
        config.whatsappPhone,
        transcriber,
        config.whatsappReadChats.length
          ? new Inbox(config.whatsappReadChats, { ttlMs: config.whatsappReadHours * 3_600_000, maxPerChat: 200 })
          : undefined,
      );
const gate = new ApprovalGate(store, channel, config.approvalTimeoutMs);
const crons = new CronTriggers(agents, store, config.timezone);
const bankCommands = new BankCommands(store, (t) => channel.send(t), config.timezone);
const runner = new Runner({ store, channel, gate, agents, onAgentsChanged: () => crons.reload() });

const busy = new Set<string>();

function pump() {
  const free = config.maxConcurrentRuns - busy.size;
  if (free <= 0) return;
  for (const job of store.dueJobs(busy, free)) {
    const agent = agents.get(job.agent);
    if (!agent) {
      store.setJobStatus(job.id, 'failed');
      continue;
    }
    busy.add(job.agent);
    runner
      .run(job, agent)
      .catch((e) => logError('Runner', e))
      .finally(() => {
        busy.delete(job.agent);
        pump();
      });
  }
}

function bankStatus() {
  if (!process.env.BANK_PROVIDER) return 'aus';
  const who = agents.list().filter((a) => a.grants.includes(BANK_GRANT)).map((a) => a.name);
  return who.length ? `${process.env.BANK_PROVIDER}, freigegeben für ${who.join(', ')}` : `${process.env.BANK_PROVIDER}, für keinen Agent freigegeben`;
}

function statusText() {
  const voice = transcriber ? (transcriber.problem() ?? 'an') : 'aus';
  const read = !channel.inbox?.enabled ? 'aus' : config.whatsappReadChats.includes('*') ? 'alle Chats' : `${config.whatsappReadChats.length} Chats erlaubt`;
  const lines = [channel.status(), `Sprachnachrichten: ${voice}`, `Andere Chats lesen: ${read}`, `Laufend: ${[...busy].join(', ') || '–'}`, `Offene Freigaben: ${gate.openCount()}`, `Bankdaten: ${bankStatus()}`, '', 'Agents:'];
  for (const a of agents.list()) {
    const next = crons.next(a.name);
    lines.push(`- ${a.name}${next ? ` (nächster Lauf ${next.toLocaleString('de-DE', { timeZone: config.timezone })})` : ''}`);
  }
  const runs = store.lastRuns(5);
  if (runs.length) {
    lines.push('', 'Letzte Läufe:');
    for (const r of runs) lines.push(`- ${r.agent} ${r.ok === null ? '…' : r.ok ? '✓' : '✗'} ${new Date(r.started_at).toLocaleTimeString('de-DE', { timeZone: config.timezone })}`);
  }
  return lines.join('\n');
}

async function onMessage(text: string, voice = false) {
  // Rückleitung der Bank (…?code=…&state=…), auch ohne /bank code davor: nie loggen, nie an ein Modell.
  const bankRedirect = !voice && /[?&]code=[^&\s]+/.test(text) && /[?&]state=/.test(text);
  if (bankRedirect && !/^\/bank\s+code\s/i.test(text.trim())) text = `/bank code ${text.match(/https?:\/\/\S+/)?.[0] ?? text.trim()}`;
  store.logMessage('in', voice ? `🎤 ${text}` : /^\/bank\s*code/i.test(text.trim()) ? '/bank code …' : text);
  if (voice) {
    // Freigaben und Befehle nur per Text: ein Hörfehler soll nie etwas freigeben.
    store.enqueue('chat', 'message', voiceForAgent(text));
    pump();
    return;
  }
  if (gate.handleReply(text)) return;
  const cmd = text.trim().toLowerCase();
  if (cmd === '/status') return channel.send(statusText());
  if (cmd.startsWith('/bank') && (await bankCommands.handle(text))) return;
  if (cmd === '/neu') {
    store.set('session:chat', undefined);
    return channel.send('Neues Gespräch gestartet. Das Gedächtnis bleibt erhalten.');
  }
  if (cmd === '/hilfe') {
    return channel.send('Befehle: /status, /bank (Protokoll, /bank hilfe für mehr), /neu (Gespräch zurücksetzen), /hilfe. Alles andere geht an den chat-Agent.');
  }
  store.enqueue('chat', 'message', text);
  pump();
}

async function main() {
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) {
    logError('Warnung: CLAUDE_CODE_OAUTH_TOKEN fehlt. Auf dem Server einmal `claude setup-token` ausführen.');
  }
  if (!agents.get('chat')) throw new Error(`agents/chat.md fehlt in ${config.agentsDir}`);
  crons.reload();
  const pairing = channel instanceof WhatsAppChannel && config.pairToken
    ? { token: config.pairToken, qr: () => channel.currentQr, status: () => channel.status() }
    : undefined;
  if (config.webhookSecret || pairing) startWebhooks(config.webhookPort, config.webhookSecret, agents, store, pairing);
  if (pairing) log(`Kopplungsseite: /pair/<PAIR_TOKEN> auf Port ${config.webhookPort}`);
  if (transcriber) {
    const problem = transcriber.problem();
    if (problem) logError(`Sprachnachrichten: ${problem}`);
    else log(`Sprachnachrichten: whisper.cpp mit ${path.basename(config.whisper.model)}`);
  }
  await channel.start((m) => void onMessage(m.text, m.voice).catch((e) => logError('onMessage', e)));
  setInterval(pump, 2000);
  if (process.env.BANK_PROVIDER) {
    const check = () => void bankCommands.checkConsent().catch((e) => logError('Bank-Zustimmung prüfen', e));
    setTimeout(check, 60_000);
    setInterval(check, 6 * 3_600_000);
  }
  log('PRINCE läuft.');
}

main().catch((e) => {
  logError(e);
  process.exit(1);
});
