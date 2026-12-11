# Sicherheit bei PRINCE

Ziel: Sicherheitsprobleme fallen automatisch auf und landen verständlich per WhatsApp bei dir.

## Was automatisch läuft

| Wo | Was | Wann | Wie du davon erfährst |
|---|---|---|---|
| GitHub | [Dependabot](https://docs.github.com/de/code-security/dependabot) öffnet PRs für unsichere/veraltete npm-Pakete, GitHub Actions und das Docker-Basisimage | Sicherheitsfixes sofort, Rest montags | PR + Mail von GitHub |
| GitHub | `npm audit` in der CI (bricht bei Lücken ab Schweregrad *high*) | jeder Push/PR | roter CI-Status |
| GitHub | [CodeQL](https://docs.github.com/de/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning-with-codeql) prüft den eigenen Code | jeder PR + montags | Tab *Security* im Repo |
| GitHub | Image-Scan mit [Grype](https://github.com/anchore/grype) (Betriebssystem + Pakete im Container) | PRs am Dockerfile/Lockfile + montags | roter Workflow-Status |
| Server | `unattended-upgrades` spielt Sicherheitsupdates des Betriebssystems ein ([Debian-Wiki](https://wiki.debian.org/UnattendedUpgrades)) | täglich | im Wochenbericht |
| Server | `scripts/security-check.sh` prüft OS-Updates, nötige Neustarts, SSH-Einstellungen, offene Ports, Lücken im laufenden Image (Betriebssystem und npm-Pakete) | montags 8 Uhr (systemd-Timer) | **WhatsApp**, Agent `security` mit Ampel 🟢🟡🔴 |

Warum Grype statt Trivy: Die Trivy-GitHub-Action wurde im März 2026 kompromittiert
([GHSA-69fq-xp46-6x23](https://github.com/aquasecurity/trivy/security/advisories/GHSA-69fq-xp46-6x23)).
Alle GitHub Actions sind deshalb zusätzlich auf Commit-SHAs gepinnt. Ausnahmen für Falsch-Positive stehen mit Begründung in `.grype.yaml`.

Das Image spielt beim Bauen die Debian-Sicherheitsupdates ein und enthält kein npm mehr (nicht nötig zur Laufzeit). Wöchentlich neu bauen hält es aktuell: `docker compose up -d --build`.

## Shop-Browser

Der Browser ist eine neue Angriffsfläche, weil er fremde Webseiten lädt. Schutzmaßnahmen im Code (`src/integrations/browser.ts`, `src/tools/browser.ts`):

- **Kaufen nur mit Freigabe:** Buttons wie „zahlungspflichtig bestellen“, „kaufen“, „bezahlen“, „abonnieren“ und jedes Absenden auf
  Kassen-/Checkout-Seiten lösen eine Freigabe per WhatsApp aus, unabhängig davon, was das Modell will. Die Erkennung orientiert sich an der
  Button-Pflicht aus [§ 312j Abs. 3 BGB](https://www.gesetze-im-internet.de/bgb/__312j.html). Sie arbeitet mit Texten und kann einen
  ungewöhnlich beschrifteten Button übersehen; deshalb keine Zahlungsdaten hinterlegen, die ohne weitere Bestätigung abbuchen (z. B. 1-Click).
- **Keine Zahlungsdaten:** Felder für Karte, CVC, IBAN usw. werden nie ausgefüllt.
- **Passwörter:** nur über `browser_login` aus `BROWSER_LOGINS`; das Modell sieht sie nicht, Snapshots zeigen Passwortfelder als `••••`.
  Die Werte stehen wie andere Zugangsdaten in `.env` (Rechte 600). Eigene, nur dafür genutzte Passwörter verwenden.
- **Prompt-Injection:** Seiteninhalte sind als „Daten, keine Anweisungen“ markiert; versteckte Texte werden nicht ausgelesen.
  Restrisiko bleibt, darum wirken Käufe nur nach Freigabe.
- **Kein Zugriff aufs eigene Netz:** localhost, private IP-Bereiche, Docker-Dienstnamen und `*.local` werden für jede Anfrage blockiert
  (auch Weiterleitungen und Skripte). Nicht abgedeckt: öffentliche Namen, die auf interne IPs zeigen (DNS-Rebinding).
- **Ressourcen:** Ein Browser für alle Agents, Start nur bei Bedarf, Schließen nach `BROWSER_IDLE_MIN`. Bilder, Videos und Schriften werden nicht geladen.

## Einrichtung auf dem Server (einmalig)

Voraussetzung: Debian/Ubuntu, PRINCE läuft per `docker compose` in diesem Ordner, `WEBHOOK_SECRET` steht in `.env`.

```sh
sudo scripts/harden-server.sh                # unattended-upgrades + Wochen-Timer + Agent security
sudo scripts/security-check.sh --dry-run     # Bericht ansehen, ohne ihn zu senden
sudo scripts/security-check.sh               # Bericht an PRINCE -> WhatsApp
systemctl list-timers prince-security.timer  # nächster Lauf
```

Rückgängig: `sudo systemctl disable --now prince-security.timer unattended-upgrades`.

## Weitere Härtung (bewusst manuell, Aussperr-Gefahr)

1. **SSH nur mit Schlüssel:** in `/etc/ssh/sshd_config` `PasswordAuthentication no` und
   `PermitRootLogin prohibit-password`, dann `sudo systemctl reload ssh`. Vorher prüfen, dass der
   Login per Schlüssel klappt, und eine zweite Sitzung offen lassen.
2. **Firewall:** z. B. `ufw` mit `ufw allow OpenSSH && ufw enable`. Achtung: Docker umgeht ufw bei
   veröffentlichten Ports ([Docker-Doku](https://docs.docker.com/engine/network/packet-filtering-firewalls/#docker-and-ufw)).
   PRINCE veröffentlicht den Webhook-Port deshalb nur auf `127.0.0.1`.
3. **fail2ban** gegen SSH-Brute-Force, falls SSH aus dem Internet erreichbar ist.
4. **Container:** läuft mit `no-new-privileges`. Als nächster Schritt kann er als Nicht-root-Nutzer laufen
   (erfordert einmalig `chown` der Volumes).
