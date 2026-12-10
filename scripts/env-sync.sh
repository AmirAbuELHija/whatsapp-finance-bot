#!/usr/bin/env bash
# Uploads .env to Secret Manager when it changed and passes the checks; the VM then restarts the bot with it
# within about a minute (infra/vm/config-watcher.sh). Saving without changes uploads nothing.
# Run automatically on every save by the macOS LaunchAgent from scripts/install-env-sync.sh, or by hand:
#   PROJECT_ID=<gcp-project-id> scripts/env-sync.sh
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"
PROJECT_ID="${PROJECT_ID:?set PROJECT_ID to your Google Cloud project id}"
ENV_FILE="${ENV_FILE:-.env}"
STATE_DIR="${HOME}/.wfb"
LAST="${STATE_DIR}/env-sync-${PROJECT_ID}.sha256"

notify() {
  local title="$1" text="${2//[\"\\]/}"
  echo "$(date '+%F %T') ${title}: ${text}"
  osascript -e "display notification \"${text}\" with title \"WhatsApp bot\" subtitle \"${title}\"" >/dev/null 2>&1 || true
}

sleep 2 # let the editor finish writing the file
if [[ ! -f "$ENV_FILE" ]]; then
  notify "Not uploaded" "${ENV_FILE} not found"
  exit 0
fi

# What gets uploaded (AUTH_DIR is dropped, as in infra/upload-config.sh) decides whether anything changed.
hash="$(grep -v -E '^\s*AUTH_DIR=' "$ENV_FILE" | shasum -a 256 | cut -d' ' -f1)"
if [[ -f "$LAST" && "$(cat "$LAST")" == "$hash" ]]; then
  echo "$(date '+%F %T') unchanged, nothing to upload"
  exit 0
fi

if ! problems="$(npx --no-install tsx scripts/validate-env.ts "$ENV_FILE" 2>&1)"; then
  notify "Not uploaded: fix .env" "$(printf '%s\n' "$problems" | grep -m1 '^- ' || printf '%s' "$problems" | head -1)"
  printf '%s\n' "$problems"
  exit 1
fi

if ! infra/upload-config.sh "$PROJECT_ID" "$ENV_FILE" >/dev/null; then
  notify "Upload failed" "Run gcloud auth login, then save .env again"
  exit 1
fi
mkdir -p "$STATE_DIR"
printf '%s' "$hash" >"$LAST"
notify "Settings uploaded" "The bot restarts with them within about a minute"
