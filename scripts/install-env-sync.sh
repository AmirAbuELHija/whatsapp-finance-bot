#!/usr/bin/env bash
# macOS: uploads .env automatically every time you save it (a LaunchAgent runs scripts/env-sync.sh).
#   scripts/install-env-sync.sh <gcp-project-id>    install (then uploads once if .env changed)
#   scripts/install-env-sync.sh --uninstall          remove
# Log: ~/Library/Logs/wfb-env-sync.log
set -euo pipefail

LABEL=com.wfb.env-sync
PLIST="${HOME}/Library/LaunchAgents/${LABEL}.plist"
LOG="${HOME}/Library/Logs/wfb-env-sync.log"
DOMAIN="gui/$(id -u)"

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
  rm -f "$PLIST"
  echo "✅ Removed: .env is no longer uploaded on save."
  exit 0
fi

[[ "$(uname -s)" == "Darwin" ]] || { echo "This installer is for macOS." >&2; exit 1; }
PROJECT_ID="${1:?usage: scripts/install-env-sync.sh <gcp-project-id> | --uninstall}"
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# macOS doesn't let background jobs read Documents, Desktop or Downloads without Full Disk Access.
case "$REPO" in
  "${HOME}/Documents"* | "${HOME}/Desktop"* | "${HOME}/Downloads"*)
    if [[ "${FORCE:-}" != "1" ]]; then
      cat >&2 <<EOF
⚠️  The repo is in ${REPO%/*}, which macOS blocks for background jobs (they'd fail with "Operation not permitted").
   Move it first, e.g.:   mkdir -p ~/Projects && mv "${REPO}" ~/Projects/
   then run this installer from the new folder. (Or give /bin/bash Full Disk Access and run with FORCE=1.)
EOF
      exit 1
    fi
    ;;
esac

for tool in gcloud node npx shasum; do
  command -v "$tool" >/dev/null || { echo "Missing: ${tool}" >&2; exit 1; }
done
[[ -x "${REPO}/node_modules/.bin/tsx" ]] || { echo "Run npm install in ${REPO} first." >&2; exit 1; }

xml() { sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"; }
agent_path="$(dirname "$(command -v gcloud)"):$(dirname "$(command -v node)"):/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"

mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
cat >"$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$(xml "${REPO}/scripts/env-sync.sh")</string>
  </array>
  <key>WatchPaths</key>
  <array><string>$(xml "${REPO}/.env")</string></array>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$(xml "$agent_path")</string>
    <key>PROJECT_ID</key><string>$(xml "$PROJECT_ID")</string>
  </dict>
  <key>StandardOutPath</key><string>$(xml "$LOG")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOG")</string>
</dict>
</plist>
EOF

launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "$DOMAIN" "$PLIST"
echo "✅ Installed: saving ${REPO}/.env now uploads it (log: ${LOG})."
echo "   Uploading the current .env once if it changed…"
PROJECT_ID="$PROJECT_ID" bash "${REPO}/scripts/env-sync.sh"
