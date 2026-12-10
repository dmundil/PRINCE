#!/usr/bin/env bash
# Wöchentlicher Sicherheitscheck für den PRINCE-Server.
# Sammelt Befunde (OS-Updates, Image-Lücken, npm-Lücken, SSH, offene Ports) und schickt sie
# an den PRINCE-Agent "security", der sie verständlich per WhatsApp meldet.
# Aufruf: sudo scripts/security-check.sh [--dry-run]   (--dry-run gibt den Bericht nur aus)
set -uo pipefail
cd "$(dirname "$0")/.."

GRYPE_IMAGE="anchore/grype:v0.122.1"
DRY_RUN=0; [ "${1:-}" = "--dry-run" ] && DRY_RUN=1

envval() { grep -E "^$1=" .env 2>/dev/null | tail -1 | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//'; }
SECRET="$(envval WEBHOOK_SECRET)"
PORT="$(envval WEBHOOK_PORT)"; PORT="${PORT:-8787}"

out="$(mktemp)"; trap 'rm -f "$out"' EXIT
say() { printf '%s\n' "$*" >>"$out"; }

say "Sicherheitsbericht von $(hostname) am $(date '+%Y-%m-%d %H:%M %Z')"
say ""

# 1) Betriebssystem-Updates
say "## Betriebssystem"
if command -v apt-get >/dev/null; then
  apt-get update -qq >/dev/null 2>&1 || say "WARNUNG: apt-get update fehlgeschlagen"
  pending="$(apt-get -s -o Debug::NoLocking=1 upgrade 2>/dev/null | grep '^Inst ' || true)"
  sec="$(printf '%s\n' "$pending" | grep -ci security || true)"
  all="$(printf '%s\n' "$pending" | grep -c '^Inst ' || true)"
  say "Ausstehende Updates: $all, davon Sicherheitsupdates: $sec"
  [ "$sec" -gt 0 ] && printf '%s\n' "$pending" | grep -i security | awk '{print "  - " $2}' | head -20 >>"$out"
  if systemctl is-enabled unattended-upgrades >/dev/null 2>&1; then
    say "Automatische Sicherheitsupdates (unattended-upgrades): aktiv"
  else
    say "Automatische Sicherheitsupdates (unattended-upgrades): NICHT aktiv"
  fi
else
  say "Kein apt gefunden, OS-Updates nicht geprüft."
fi
[ -f /var/run/reboot-required ] && say "NEUSTART NÖTIG: $(cat /var/run/reboot-required.pkgs 2>/dev/null | tr '\n' ' ')"
say ""

# 2) SSH
say "## SSH"
if command -v sshd >/dev/null; then
  sshd -T 2>/dev/null | grep -Ei '^(passwordauthentication|permitrootlogin|kbdinteractiveauthentication) ' | sed 's/^/  /' >>"$out" \
    || say "  sshd -T nicht lesbar (als root ausführen)"
else
  say "  kein sshd installiert"
fi
say ""

# 3) Von außen erreichbare Ports
say "## Öffentlich lauschende Ports (nicht nur localhost)"
if command -v ss >/dev/null; then
  ss -tulnH 2>/dev/null | awk '$5 !~ /^(127\.|\[::1\]|::1)/ {print "  " $1 " " $5}' | sort -u >>"$out"
fi
say ""

# 4) Docker-Image von PRINCE
say "## PRINCE-Container"
cid="$(docker compose ps -q prince 2>/dev/null | head -1)"
if [ -n "$cid" ]; then
  img="$(docker inspect --format '{{.Image}}' "$cid")"
  say "Image: $img (gebaut $(docker inspect --format '{{.Created}}' "$img" | cut -c1-10))"
  say "Bekannte Lücken mit verfügbarem Fix, Schweregrad High/Critical (Grype):"
  docker run --rm -v /var/run/docker.sock:/var/run/docker.sock "$GRYPE_IMAGE" "$img" \
      --only-fixed -o table 2>/dev/null | awk 'NR==1 || /High|Critical/' | head -40 | sed 's/^/  /' >>"$out" \
    || say "  Grype-Scan fehlgeschlagen"
  say "npm audit im Container:"
  docker compose exec -T prince npm audit --omit=dev 2>&1 | tail -25 | sed 's/^/  /' >>"$out"
else
  say "PRINCE-Container läuft nicht!"
fi

if [ "$DRY_RUN" = 1 ] || [ -z "$SECRET" ]; then
  [ -z "$SECRET" ] && echo "WEBHOOK_SECRET fehlt in .env, Bericht nur lokal:" >&2
  cat "$out"
  exit 0
fi

curl -fsS -m 30 -X POST -H "X-Prince-Secret: $SECRET" -H 'content-type: text/plain' \
  --data-binary @"$out" "http://127.0.0.1:$PORT/hooks/security" >/dev/null \
  && echo "Bericht an PRINCE geschickt." \
  || { echo "Senden an PRINCE fehlgeschlagen, Bericht:" >&2; cat "$out"; exit 1; }
