#!/bin/bash
# Starts the bot container (systemd: whatsapp-bot.service). Exit 75 = nothing deployed yet.
# shellcheck source=common.sh
source /etc/wfb/common.sh

mkdir -p "${AUTH_DIR_HOST}" "${STATE_DIR}/home" "${RUN_DIR}"
chmod 700 "${RUN_DIR}" "${STATE_DIR}"

image="$(md instance/attributes/bot-image)"
if [[ -z "$image" ]]; then
  log "No image deployed yet (instance metadata 'bot-image' is empty). Waiting for the first deploy from GitHub Actions."
  exit 75
fi

fetch_env "${RUN_DIR}/bot.env"
restore_auth_if_missing
chown -R "${CONTAINER_UID}:${CONTAINER_UID}" "${AUTH_DIR_HOST}"
chmod 700 "${AUTH_DIR_HOST}"

# Pull from the private registry with the VM's own identity (no stored credentials).
export HOME="${STATE_DIR}/home"
docker-credential-gcr configure-docker --registries="${REGISTRY_HOST}" >/dev/null
log "Pulling ${image}"
docker pull --quiet "$image"
docker rm -f wfb >/dev/null 2>&1 || true

# Keep only the bot image we are about to run: every deploy pulls a new one, and old ones would slowly
# fill the 30 GB disk. (Rollbacks pull again from the registry.) Scoped to the bot's own repository so
# the monitoring stack's images are never pruned from under it.
keep="$(docker image inspect --format '{{.Id}}' "$image")"
docker images --quiet --no-trunc --filter "reference=${image%@*}" | sort -u | grep -v "^${keep}$" |
  xargs -r docker rmi --force >/dev/null 2>&1 || true

# Memory: everything but ~400 MB for the OS (about 1.6 GB on an e2-small; the headless Chromium for the
# "@bot summary" picture needs ~300 MB while it draws, then exits). With monitoring enabled, reserve
# another ~700 MB for Prometheus/Grafana/node-exporter/Alertmanager (capped at 640 MB in
# run-monitoring.sh) so the dashboard can never starve the bot — on e2-small that leaves the bot
# ~900 MB, so e2-medium is the comfortable size with monitoring on (see infra/README.md).
mem_mb="$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo)"
reserve_mb=400
network_args=()
if [[ "${MONITORING_ENABLED}" == "true" ]]; then
  reserve_mb=1100
  # Join the private monitoring network as "bot" so Prometheus can scrape bot:9464.
  # No host port is published; real environment variables win over the .env file, so
  # these pin the metrics bind regardless of what the uploaded .env says.
  docker network inspect "${MONITORING_NETWORK}" >/dev/null 2>&1 ||
    docker network create "${MONITORING_NETWORK}" >/dev/null 2>&1 ||
  docker network inspect "${MONITORING_NETWORK}" >/dev/null # created at the same moment by the other script
  network_args=(
    --network "${MONITORING_NETWORK}" --network-alias bot
    -e METRICS_ENABLED=true -e METRICS_HOST=0.0.0.0 -e METRICS_PORT=9464
  )
fi
limit_mb=$(( mem_mb > 1000 ? mem_mb - reserve_mb : 600 ))
if ((limit_mb < 600)); then limit_mb=600; fi

log "Starting ${image} (memory limit ${limit_mb}m, monitoring ${MONITORING_ENABLED})"
exec docker run --rm --name wfb \
  --init \
  --read-only \
  --tmpfs /tmp:rw,noexec,nosuid,size=256m \
  --cap-drop ALL \
  --security-opt no-new-privileges \
  --memory "${limit_mb}m" --memory-swap "${limit_mb}m" \
  --pids-limit 512 \
  --log-opt max-size=10m --log-opt max-file=3 \
  "${network_args[@]}" \
  -e NODE_ENV=production \
  -e AUTH_DIR=/app/auth \
  -e HOME=/tmp -e XDG_CONFIG_HOME=/tmp/.config -e XDG_CACHE_HOME=/tmp/.cache \
  -e ENV_FILE=/run/secrets/bot.env \
  -e BOT_IMAGE="$image" \
  -v "${RUN_DIR}/bot.env:/run/secrets/bot.env:ro" \
  -v "${AUTH_DIR_HOST}:/app/auth" \
  "$image"
