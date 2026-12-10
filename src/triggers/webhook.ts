import http from 'node:http';
import crypto from 'node:crypto';
import type { AgentRegistry } from '../runner/agents.ts';
import type { Store } from '../store/db.ts';
import QRCode from 'qrcode';
import { log } from '../log.ts';

export type PairingInfo = { token?: string; qr: () => string | undefined; status: () => string };

const PAIR_PAGE = `<!doctype html><html lang="de"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>PRINCE koppeln</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;text-align:center}
#qr svg{width:100%;max-width:22rem;height:auto}#s{color:#555}</style>
<h1>PRINCE mit WhatsApp koppeln</h1>
<p>WhatsApp auf dem Handy → Einstellungen → <b>Verknüpfte Geräte</b> → <b>Gerät hinzufügen</b> → diesen Code scannen.</p>
<div id="qr"></div><p id="s">lädt …</p>
<script>
async function tick(){try{const base=location.pathname.endsWith('/')?location.pathname:location.pathname+'/';const r=await fetch(base+'state',{cache:'no-store'});const j=await r.json();
document.getElementById('qr').innerHTML=j.svg||'';document.getElementById('s').textContent=j.svg?'Der Code erneuert sich automatisch.':j.status;}catch(e){}}
tick();setInterval(tick,3000);
</script></html>`;

/** POST /hooks/:agent mit Header X-Prince-Secret reiht einen Job mit dem Body als Kontext ein. */
function safeEqual(a: string, b: string) {
  return a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export function startWebhooks(port: number, secret: string, agents: AgentRegistry, store: Store, pairing?: PairingInfo) {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(200).end('ok');
      return;
    }
    const pm = req.url?.match(/^\/pair\/([^/?]+)(\/state)?\/?$/);
    if (req.method === 'GET' && pm) {
      if (!pairing?.token || !safeEqual(pm[1], pairing.token)) {
        res.writeHead(404).end();
        return;
      }
      const headers = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'no-referrer' };
      if (!pm[2]) {
        res.writeHead(200, { ...headers, 'content-type': 'text/html; charset=utf-8' }).end(PAIR_PAGE);
        return;
      }
      const qr = pairing.qr();
      const send = (svg: string | undefined) =>
        res.writeHead(200, { ...headers, 'content-type': 'application/json' }).end(JSON.stringify({ svg, status: pairing.status() }));
      if (!qr) send(undefined);
      else QRCode.toString(qr, { type: 'svg', margin: 2 }).then(send, () => send(undefined));
      return;
    }
    const m = req.url?.match(/^\/hooks\/([a-z0-9-]+)$/);
    if (req.method !== 'POST' || !m) {
      res.writeHead(404).end();
      return;
    }
    const given = String(req.headers['x-prince-secret'] ?? '');
    if (!secret || !safeEqual(given, secret)) {
      res.writeHead(401).end();
      return;
    }
    // Neu angelegte Agent-Dateien (z. B. per harden-server.sh) ohne Neustart erkennen
    if (!agents.get(m[1])) agents.reload();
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
