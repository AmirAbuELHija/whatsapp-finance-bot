#!/bin/bash
# Shared helpers for the bot's systemd units on Container-Optimized OS.
# Settings (PROJECT_ID, SECRET_NAME, BUCKET, REGISTRY_HOST, MONITORING_ENABLED,
# GRAFANA_SECRET_NAME) come from /etc/wfb/config, written by cloud-init.
set -euo pipefail
# shellcheck disable=SC1091
source /etc/wfb/config

# Defaults keep older cloud-init configs working during a rollout.
MONITORING_ENABLED="${MONITORING_ENABLED:-false}"
GRAFANA_SECRET_NAME="${GRAFANA_SECRET_NAME:-}"

readonly STATE_DIR=/var/lib/wfb
readonly AUTH_DIR_HOST="${STATE_DIR}/auth"
readonly RUN_DIR=/run/wfb
# Private Docker network shared by the bot and the monitoring stack (no host ports
# for the bot; Grafana/Prometheus/Alertmanager bind to 127.0.0.1 only).
# Used by run-bot.sh and run-monitoring.sh, which source this file.
# shellcheck disable=SC2034
readonly MONITORING_NETWORK=wfb-monitoring
readonly METADATA=http://metadata.google.internal/computeMetadata/v1
readonly BACKUP_OBJECT=auth%2Flatest.tar.gz
readonly CONTAINER_UID=1000 # the "node" user in the image

log() { echo "[wfb] $*"; }

# Reads a metadata value (empty if missing).
md() { curl -fsS -H 'Metadata-Flavor: Google' "${METADATA}/$1" 2>/dev/null || true; }

# Short-lived OAuth token of the VM's service account (never written to disk).
token() {
  md instance/service-accounts/default/token | sed -nE 's/.*"access_token" *: *"([^"]+)".*/\1/p'
}

# A secret from Secret Manager, written to a RAM-only file readable by one container user only.
# Usage: fetch_secret <secret-name> <output-file> [owner-uid]
fetch_secret() {
  local secret="$1" out="$2" owner="${3:-${CONTAINER_UID}}" resp data
  resp="$(curl -fsS -H "Authorization: Bearer $(token)" \
    "https://secretmanager.googleapis.com/v1/projects/${PROJECT_ID}/secrets/${secret}/versions/latest:access")" || {
    log "Could not read secret ${secret}. Add a version with: gcloud secrets versions add ${secret} --data-file=<file>"
    return 1
  }
  data="$(printf '%s' "$resp" | tr -d '\n ' | sed -nE 's/.*"data":"([^"]+)".*/\1/p')"
  (umask 077 && printf '%s' "$data" | base64 -d >"$out")
  chown "${owner}:${owner}" "$out"
  chmod 400 "$out"
}

# The bot's .env from Secret Manager.
fetch_env() {
  fetch_secret "${SECRET_NAME}" "$1" "${CONTAINER_UID}"
}

# Restores the WhatsApp session from the latest backup when this disk has none (new or rebuilt VM).
restore_auth_if_missing() {
  if [[ -s "${AUTH_DIR_HOST}/creds.json" ]]; then return 0; fi
  local archive="${RUN_DIR}/restore.tar.gz" status
  status="$(curl -sS -o "$archive" -w '%{http_code}' -H "Authorization: Bearer $(token)" \
    "https://storage.googleapis.com/storage/v1/b/${BUCKET}/o/${BACKUP_OBJECT}?alt=media")"
  if [[ "$status" == "200" ]]; then
    tar -xzf "$archive" -C "${AUTH_DIR_HOST}"
    log "WhatsApp session restored from gs://${BUCKET}/auth/latest.tar.gz"
  else
    log "No WhatsApp session backup (HTTP ${status}): link the bot with a pairing code (see infra/README.md)."
  fi
  rm -f "$archive"
}
