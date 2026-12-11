# PRINCE – Architektur

PRINCE ist ein Open-Source-Harness für **proaktive Agents**: Agents, die nicht nur antworten,
sondern selbst aktiv werden (zeitgesteuert, auf Ereignisse hin) und dich per WhatsApp
informieren oder um Freigabe bitten. Vorbilder: Claude Duet, OpenAI Dots, Grok Bot
([Vergleich](https://pinggy.io/amp/blog/proactive_ai_agents_compared/)) sowie das
Open-Source-Projekt [Nod von n8n](https://github.com/n8n-io/nod) (Apache-2.0).

Status: Entwurf (Schritt 1 von 4). Zielbetrieb: ein einzelner Nutzer, Test-Setup auf eigenem Server.

## Ziele

- **Proaktiv:** Agents laufen per Zeitplan, Webhook oder Watcher an, ohne dass jemand fragt.
- **Ein Kanal:** WhatsApp ist Ein- und Ausgabe (Chat, Meldungen, Freigaben).
- **Abo statt API-Key:** Modellzugriff über das Claude-Abo des Nutzers via Claude Agent SDK.
- **Sicher by default:** Alles, was nach außen wirkt, braucht eine Freigabe.
- **Einfach zu betreiben:** Ein Prozess, eine SQLite-Datei, ein Docker-Container.

Nicht-Ziele (vorerst): Mehrbenutzerbetrieb, Web-UI, horizontale Skalierung.

## Überblick

```
             ┌───────────────────────── PRINCE daemon (Node/TypeScript) ─────────────────────────┐
             │                                                                                    │
 WhatsApp ◄──┼─► Channel (Baileys) ──► Router ──► Agent Runner (Claude Agent SDK) ──► Tools/MCP   │
             │                           ▲              │        ▲                                │
             │   Triggers ───────────────┘              │        │                                │
             │   (cron, webhook, watcher)               ▼        │                                │
             │                                   Approval Gate ──┘ (Freigabe per WhatsApp)        │
             │                                          │                                         │
             │                               Store (SQLite: jobs, runs, memory, approvals)        │
             └────────────────────────────────────────────────────────────────────────────────────┘
```

## Bausteine

### 1. Channel (WhatsApp)
- Bibliothek: [`@whiskeysockets/baileys`](https://www.npmjs.com/package/@whiskeysockets/baileys),
  wie in Nod ([Quelle](https://github.com/n8n-io/nod/blob/main/src/providers/chat-sdk/whatsapp.ts)).
- Kopplung einmalig per QR-Code (im Terminal/Log ausgegeben), Session-Credentials liegen in `data/wa-auth/`.
- Nur Nachrichten von einer konfigurierten Nummer (`OWNER_JID`) werden verarbeitet, alles andere wird ignoriert.
- Risiko: inoffizielle Schnittstelle; kann nach WhatsApp-Updates brechen, Account-Einschränkungen möglich
  ([Review](https://matthiasfrank.de/en/nod-by-n8n-review/)). Empfehlung: Zweitnummer.
- Der Channel steckt hinter einem Interface (`MessagingChannel`), damit später Telegram o. Ä. andocken kann.

### 2. Triggers
- **Cron:** Zeitpläne pro Agent (z. B. „täglich 07:30 Briefing“), Bibliothek `croner`.
- **Webhook:** `POST /hooks/:agent` mit Shared Secret, z. B. für GitHub, n8n oder Home Assistant.
- **Watcher (später):** RSS/Feeds, Dateien, HTTP-Polling mit Diff.
- Jeder Trigger erzeugt einen **Job** in der Datenbank; der Runner arbeitet Jobs ab (überlebt Neustarts).

### 3. Agent Runner
- [`@anthropic-ai/claude-agent-sdk`](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) (`query()`).
- Auth über das Claude-Abo: einmalig `claude setup-token` auf dem Server, Token als
  `CLAUDE_CODE_OAUTH_TOKEN` in die Umgebung
  ([Anthropic-Hilfe](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)).
  Nutzung zählt gegen das Abo-Limit.
- Ein **Agent** ist eine Datei `agents/<name>.md`: Frontmatter (Trigger, erlaubte Tools, Modell) + Systemprompt.
- Pro Lauf bekommt der Agent: Trigger-Payload, relevante Erinnerungen, die letzten Chat-Nachrichten.
- Max. ein gleichzeitiger Lauf pro Agent, globales Limit konfigurierbar (Abo-Limits schonen).

### 4. Tools
- Eingebaute Harness-Tools (als In-Process-MCP-Server):
  - `notify(text)` – Nachricht an den Nutzer (ohne Freigabe).
  - `ask_approval(action, details)` – fragt per WhatsApp „ja/nein“, blockiert bis Antwort oder Timeout.
  - `remember(fact)` / `recall(query)` – Gedächtnis.
  - `schedule(when, agent, payload)` – Agent kann sich selbst Folge-Jobs einplanen.
- SDK-Werkzeuge (WebSearch, WebFetch, Bash, Read/Write) pro Agent per Allowlist; Bash/Write nur in `workspace/`.
- Weitere MCP-Server (GitHub, Kalender, Mail) später per Konfiguration.

### 5. Approval Gate
- Alle Tools mit Außenwirkung (Nachrichten an Dritte, Schreibzugriffe auf fremde Systeme, Shell außerhalb
  des Workspaces) laufen über `canUseTool` des SDK und erfordern eine Freigabe per WhatsApp.
- Antwortformat: „ja 12“ / „nein 12“ (ID der Anfrage), Timeout → abgelehnt.

### 6. Store
- Eine SQLite-Datei (`data/prince.db`, `better-sqlite3`), Tabellen:
  `jobs`, `runs` (Log, Kosten/Turns), `messages`, `memories`, `approvals`, `schedules`.
- Gedächtnis zunächst simpel: Fakten mit Volltextsuche (SQLite FTS5); Embeddings später falls nötig.

## Chat-Fluss
1. Nutzer schreibt per WhatsApp → Router: Antwort auf offene Freigabe? → Gate. Sonst → Job für den Chat-Agent.
2. Chat-Agent antwortet direkt, kann aber auch Jobs/Schedules für andere Agents anlegen
   („erinnere mich jeden Montag an …“).

## Betrieb
- Docker-Image + `docker-compose.yml`, Volume `data/`, Konfiguration über `.env`
  (`CLAUDE_CODE_OAUTH_TOKEN`, `OWNER_JID`, `WEBHOOK_SECRET`, `TZ`).
- Logs nach stdout; `prince status` (CLI) zeigt Kopplung, Jobs, letzte Läufe.
- Ziel-Host: Server „Stephan“.

## Projektstruktur (geplant)
```
src/
  channel/      whatsapp.ts, types.ts
  triggers/     cron.ts, webhook.ts
  runner/       runner.ts, agents.ts (lädt agents/*.md)
  tools/        harness-mcp.ts, integrations.ts, browser.ts (Shop-Browser)
  integrations/ icloud.ts, zuhause.ts, browser.ts (Playwright/Chromium)
  gate/         approval.ts
  store/        db.ts, schema.sql
  main.ts
agents/
  chat.md       Standard-Gesprächsagent
  briefing.md   Beispiel: tägliches Morgen-Briefing
```

## Roadmap
1. **Architektur** (dieses Dokument)
2. **MVP:** WhatsApp-Kanal, Cron-Trigger, Runner, Gate, Store, Agents `chat` + `briefing`, Docker
3. **Deployment** auf Stephan (QR-Kopplung, `claude setup-token`)
4. **Ausbau:** Webhooks, Watcher, weitere MCP-Server, nach Feedback

## Offene Fragen
- Eigene Nummer oder Zweitnummer für WhatsApp?
- Welche proaktiven Aufgaben zuerst (Briefing-Inhalte: Wetter, Kalender, News, GitHub)?
