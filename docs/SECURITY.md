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
