import path from 'node:path';

const root = process.env.PRINCE_HOME ?? process.cwd();

export const config = {
  root,
  dataDir: path.join(root, 'data'),
  agentsDir: process.env.PRINCE_AGENTS_DIR ?? path.join(root, 'agents'),
  workspaceDir: path.join(root, 'workspace'),
  model: process.env.PRINCE_MODEL || undefined,
  webhookPort: Number(process.env.WEBHOOK_PORT ?? 8787),
  webhookSecret: process.env.WEBHOOK_SECRET ?? '',
  maxConcurrentRuns: Number(process.env.MAX_CONCURRENT_RUNS ?? 1),
  approvalTimeoutMs: Number(process.env.APPROVAL_TIMEOUT_MIN ?? 30) * 60_000,
  whatsappPhone: process.env.WHATSAPP_PHONE?.replace(/\D/g, '') || undefined,
  pairToken: process.env.PAIR_TOKEN || undefined,
  timezone: process.env.TZ ?? 'Europe/Berlin',
  /** Andere Chats lesen: Allowlist aus Nummern, Gruppen-IDs (…@g.us) oder Gruppennamen, kommagetrennt. */
  whatsappReadChats: (process.env.WHATSAPP_READ_CHATS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  whatsappReadHours: Number(process.env.WHATSAPP_READ_HOURS ?? 48),
  /** Sprachnachrichten: lokales whisper.cpp. Leeres WHISPER_MODEL schaltet es ab. */
  whisper: {
    bin: process.env.WHISPER_BIN ?? '/usr/local/bin/whisper-cli',
    model: process.env.WHISPER_MODEL ?? '',
    language: process.env.WHISPER_LANGUAGE ?? 'de',
    threads: Number(process.env.WHISPER_THREADS ?? 2),
    maxSeconds: Number(process.env.WHISPER_MAX_SECONDS ?? 300),
  },
};
