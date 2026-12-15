# PRINCE

[![CI](https://github.com/dmundil/PRINCE/actions/workflows/ci.yml/badge.svg)](https://github.com/dmundil/PRINCE/actions/workflows/ci.yml)

Open-Source-Harness für **proaktive Agents**, die per WhatsApp mit dir sprechen.
Läuft mit dem [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk) über dein Claude-Abo.
Architektur: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Was es kann (MVP)
- **WhatsApp-Kanal** über deine eigene Nummer (Chat „Nachricht an dich selbst“), gekoppelt per QR-Code.
- **Agents als Markdown-Dateien** in `agents/` (Frontmatter + Prompt), mit Cron-Zeitplan.
- **Per Chat verwaltbar:** „Lass uns mein Morgen-Briefing besprechen“ – der chat-Agent passt `agents/briefing.md` an.
- **Sprachnachrichten** im Self-Chat werden lokal mit [whisper.cpp](https://github.com/ggml-org/whisper.cpp) in Text
  umgewandelt und wie geschriebene Nachrichten bearbeitet. Kein Cloud-Dienst, keine Zusatzkosten. Freigaben („ja 12“)
  und Befehle gehen bewusst nur per Text, damit ein Hörfehler nichts freigibt.
- **Freigaben:** Tools mit Außenwirkung fragen per WhatsApp nach („ja 12“ / „nein 12“).
- **Gedächtnis** (SQLite FTS), Erinnerungen, Webhooks (`POST /hooks/:agent`).
- Befehle: `/status`, `/neu`, `/hilfe`.

## Anbindungen (optional)
Jede Anbindung ist aus, bis ihre Werte in `.env` stehen (siehe `.env.example`).
- **iCloud Mail und Kalender:** Lesen frei, Mail senden und Termin anlegen nur nach „ja“. Anmeldung mit
  [app-spezifischem Passwort](https://support.apple.com/102654) über IMAP, SMTP und CalDAV
  ([Apple: Servereinstellungen](https://support.apple.com/121539)).
- **Zuhause** (Aufgaben, Einkaufsliste): über `/api/agent/…` der App, Schlüssel `ZUHAUSE_TOKEN`.
- **WhatsApp an andere und in Gruppen:** `WHATSAPP_SEND_TO_OTHERS=1`. Jede einzelne Nachricht wird dir vorher gezeigt und nur nach „ja“
  gesendet, höchstens `WHATSAPP_MAX_PER_DAY` pro Tag (Einzel- und Gruppennachrichten zusammen). WhatsApp verbietet nicht autorisierte automatisierte Zugriffe
  ([Nutzungsbedingungen](https://www.whatsapp.com/legal/terms-of-service)); eine Sperre der Nummer ist möglich.

- **WhatsApp-Chats lesen:** `WHATSAPP_READ_CHATS=*` für alle Chats oder eine Liste mit Nummern, Gruppen-IDs (`…@g.us`) oder Gruppennamen, kommagetrennt.
  Nur diese Chats werden gesammelt, nur im Arbeitsspeicher, höchstens `WHATSAPP_READ_HOURS` Stunden (Standard 48) und nur seit dem
  letzten Start. Sprachnachrichten darin werden bei Abruf lokal transkribiert. Jeder Abruf steht im Log (`WhatsApp-Lesezugriff`),
  ohne Inhalte. Es gehen keine Lesebestätigungen raus. Tools: `whatsapp_unread`, `whatsapp_messages`, `whatsapp_transcribe`.

- **Shop-Browser:** `BROWSER_ENABLED=1`. PRINCE bedient Online-Shops in einem echten Chromium (headless, über
  [Playwright](https://playwright.dev/docs/browsers)): suchen, Varianten wählen, in den Warenkorb legen. Alles, was nach Kaufen,
  Bestellen, Bezahlen oder Abo aussieht, geht nur nach deinem „ja“; die Freigabe zeigt Shop, Button und Summen der Seite.
  Zahlungsdaten tippt PRINCE nie. Shop-Logins stehen in `BROWSER_LOGINS` und werden direkt ins Formular gefüllt, das Modell sieht sie nicht;
  die Anmeldung bleibt im Browserprofil `data/browser/` gespeichert. Optional nur bestimmte Shops: `BROWSER_ALLOWED_DOMAINS`.
  Interne Adressen (localhost, Docker-Netz, LAN) sind immer gesperrt. Der Browser startet erst bei Bedarf und schließt sich nach
  `BROWSER_IDLE_MIN` Minuten. Tools: `browser_open`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_select`,
  `browser_login`, `browser_back`, `browser_close`. Grenzen: Manche Shops erkennen automatisierte Browser und zeigen Captchas;
  Bilder werden nicht geladen.

- **Bankdaten (nur Lesen):** über [Enable Banking](https://enablebanking.com) (PSD2), Einrichtung in [docs/BANK.md](docs/BANK.md). Die Tools `bank_konten`, `bank_umsaetze` und
  `bank_lastschriften_anstehend` bekommen nur Agents mit `grants: [bank]` im Frontmatter; ändert der chat-Agent `grants`, fragt PRINCE dich vorher.
  Zugangsdaten (PIN, TAN) gibst du nur bei deiner Bank ein, nie im Chat. IBANs und Kartennummern gehen nur gekürzt (letzte 4 Stellen)
  an den Agenten, `remember` lehnt sie ab. Jeder Abruf steht im Log und in der Datenbank (ohne Kontodaten), `/bank` zeigt die letzten.
  Verknüpfen und Erneuern per WhatsApp mit `/bank verbinden`; PRINCE erinnert 7 Tage und 1 Tag vor Ablauf der Zustimmung.
  Antworten der Bank bleiben nur im Arbeitsspeicher (`BANK_CACHE_MINUTES`).

## Start mit Docker
```sh
cp .env.example .env
npx @anthropic-ai/claude-code setup-token   # Token in .env als CLAUDE_CODE_OAUTH_TOKEN eintragen
docker compose up -d --build
docker compose logs -f prince               # QR-Code scannen: WhatsApp > Verknüpfte Geräte
                                            # oder mit WHATSAPP_PHONE: 8-stelligen Kopplungscode eingeben
```
Danach schreibst du in WhatsApp in den Chat mit dir selbst. Antworten von PRINCE beginnen mit 🤖.

## Lokal ohne WhatsApp
```sh
npm install     # Node 26 (siehe .nvmrc)
npm run dev     # Konsolen-Kanal
npm test
```

## Sicherheit
Automatische Checks (Dependabot, npm audit, CodeQL, Image-Scan) und den wöchentlichen Server-Check per WhatsApp beschreibt [docs/SECURITY.md](docs/SECURITY.md).

## Hinweise
- Die WhatsApp-Anbindung nutzt [Baileys](https://github.com/WhiskeySockets/Baileys), eine inoffizielle Schnittstelle.
  Sie kann nach WhatsApp-Updates brechen, und Account-Einschränkungen sind möglich.
- Die Nutzung zählt gegen das Limit deines Claude-Abos
  ([Anthropic-Hilfe](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)).

Lizenz: Apache-2.0
