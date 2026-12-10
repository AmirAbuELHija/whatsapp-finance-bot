#!/bin/bash
# Restarts the bot when a newer .env is saved in Secret Manager (e.g. by scripts/env-sync.sh on your computer),
# so a settings change goes live within about a minute. Checks once a minute; no inbound port needed.
# shellcheck source=common.sh
source /etc/wfb/common.sh
set +e

readonly CURRENT="${RUN_DIR}/bot.env.version"
readonly INTERVAL=60

log "Watching ${SECRET_NAME} for new settings (every ${INTERVAL}s)"
while true; do
  sleep "$INTERVAL"
  # Only while the bot is running: it reads the latest settings whenever it starts anyway.
  systemctl is-active --quiet whatsapp-bot.service || continue
  [[ -s "$CURRENT" ]] || continue
  latest="$(secret_latest | secret_version)"
  [[ -n "$latest" ]] || continue
  current="$(cat "$CURRENT")"
  if [[ "$latest" != "$current" ]]; then
    log "New settings saved (version ${current} -> ${latest}). Restarting the bot."
    systemctl restart whatsapp-bot.service
  fi
done
