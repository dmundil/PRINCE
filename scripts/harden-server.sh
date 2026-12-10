#!/usr/bin/env bash
# Einmalige Grundhärtung für einen Debian/Ubuntu-Server mit PRINCE. Als root ausführen.
# Was passiert (jeder Schritt lässt sich rückgängig machen):
#  1. unattended-upgrades: Sicherheitsupdates des Betriebssystems täglich automatisch
#  2. Wöchentlicher PRINCE-Sicherheitscheck als systemd-Timer (Montag 8 Uhr, Meldung per WhatsApp)
#  3. Agent "security" in agents-live/ ablegen, falls noch nicht vorhanden
# SSH-Härtung und Firewall macht das Skript bewusst NICHT automatisch (Aussperr-Gefahr), siehe docs/SECURITY.md.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "Bitte mit sudo ausführen." >&2; exit 1; }
cd "$(dirname "$0")/.."
DIR="$(pwd)"

echo "1/3 Automatische Sicherheitsupdates"
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq unattended-upgrades apt-listchanges >/dev/null
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'CONF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
CONF
systemctl enable --now unattended-upgrades >/dev/null

echo "2/3 Wöchentlicher Sicherheitscheck"
for u in prince-security.service prince-security.timer; do
  sed "s#__PRINCE_DIR__#$DIR#g" "deploy/systemd/$u" > "/etc/systemd/system/$u"
done
systemctl daemon-reload
systemctl enable --now prince-security.timer >/dev/null

echo "3/3 Agent security"
mkdir -p agents-live
cp -n agents/security.md agents-live/ 2>/dev/null || true

echo "Fertig. Testlauf ohne Senden: sudo $DIR/scripts/security-check.sh --dry-run"
