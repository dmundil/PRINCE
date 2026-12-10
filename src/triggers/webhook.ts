import http from 'node:http';
import crypto from 'node:crypto';
import type { AgentRegistry } from '../runner/agents.ts';
import type { Store } from '../store/db.ts';
import { log } from '../log.ts';

/** POST /hooks/:agent mit Header X-Prince-Secret reiht einen Job mit dem Body als Kontext ein. */
export function startWebhooks(port: number, secret: string, agents: AgentRegistry, store: Store) {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200).end('ok');
      return;
    }
    const m = req.url?.match(/^\/hooks\/([a-z0-9-]+)$/);
    if (req.method !== 'POST' || !m) {
      res.writeHead(404).end();
      return;
    }
    const given = String(req.headers['x-prince-secret'] ?? '');
    if (!secret || given.length !== secret.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(secret))) {
      res.writeHead(401).end();
      return;
    }
    if (!agents.get(m[1]) || m[1] === 'chat') {
      res.writeHead(404).end('unknown agent');
      return;
    }
    let body = '';
    req.on('data', (c) => {
      body += c;
      if (body.length > 100_000) req.destroy();
    });
    req.on('end', () => {
      const id = store.enqueue(m[1], 'webhook', body);
      res.writeHead(202, { 'content-type': 'application/json' }).end(JSON.stringify({ job: id }));
    });
  });
  server.listen(port, () => log(`Webhooks auf Port ${port}`));
  return server;
}
