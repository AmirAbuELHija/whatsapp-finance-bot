#!/bin/bash
# Runs the monitoring stack (systemd: wfb-monitoring.service, only when Terraform
# enable_monitoring=true). Prometheus + Grafana + node-exporter + Alertmanager as plain
# containers on a private Docker network shared with the bot — Container-Optimized OS has
# no Compose, so this mirrors deploy/docker/docker-compose.yml's monitoring profile.
#
# systemd owns the containers' lifecycle, exactly like the bot's (see "Rules for anything that
# runs on the VM" in infra/README.md; test/vm-policy.test.ts enforces them):
# - containers are --rm with NO Docker restart policy, so nothing starts at boot before
#   cloud-init has written its files and systemd starts this unit;
# - this script stays in the foreground while the containers run and exits when one of them
#   stops, and systemd (Restart=always) starts the whole stack again.
# Config comes from /etc/wfb/monitoring (written by cloud-init from deploy/docker/monitoring/ in
# the repo — the single source of truth for local and VM) and is copied to ${DATA_DIR}/config;
# containers never mount anything cloud-init writes.
# Nothing listens publicly: Grafana/Prometheus/Alertmanager bind to 127.0.0.1 only and
# the firewall denies all inbound anyway; reach Grafana through an IAP SSH tunnel.
# shellcheck source=common.sh
source /etc/wfb/common.sh

readonly CONFIG_SRC=/etc/wfb/monitoring
readonly DATA_DIR="${STATE_DIR}/monitoring"
# This boot's copy of the config, on the boot disk; the containers mount it, never /etc/wfb.
readonly CONFIG_DIR="${DATA_DIR}/config"
readonly CONTAINERS=(wfb-prometheus wfb-alertmanager wfb-node-exporter wfb-grafana)

# Pinned to the same versions as deploy/docker/docker-compose.yml; bump both together.
readonly PROMETHEUS_IMAGE=prom/prometheus:v3.13.7
readonly ALERTMANAGER_IMAGE=prom/alertmanager:v0.35.1
readonly NODE_EXPORTER_IMAGE=prom/node-exporter:v1.13.1
readonly GRAFANA_IMAGE=grafana/grafana:13.4.0

# Containers are --rm, so stopping removes them; rm -f also clears any left after a crash.
stop_stack() {
  docker stop --time 20 "${CONTAINERS[@]}" >/dev/null 2>&1 || true
  docker rm -f "${CONTAINERS[@]}" >/dev/null 2>&1 || true
}

if [[ "${1:-}" == "stop" ]]; then
  stop_stack
  exit 0
fi

if [[ "${MONITORING_ENABLED}" != "true" ]]; then
  log "Monitoring is disabled (Terraform enable_monitoring=false); not starting."
  exit 0
fi

# Anything left from an earlier run (or from before this unit owned the containers) goes first.
docker rm -f "${CONTAINERS[@]}" >/dev/null 2>&1 || true

mkdir -p "${DATA_DIR}/prometheus" "${DATA_DIR}/alertmanager" "${DATA_DIR}/grafana" "${RUN_DIR}"
chmod 700 "${RUN_DIR}" "${STATE_DIR}"

# Fresh copy of this boot's config (written by cloud-init).
rm -rf "${CONFIG_DIR}"
cp -R "${CONFIG_SRC}" "${CONFIG_DIR}"
# Grafana logs errors when these provisioning folders are missing; this setup provisions neither.
mkdir -p "${CONFIG_DIR}/grafana/provisioning/plugins" "${CONFIG_DIR}/grafana/provisioning/alerting"
chmod -R a+rX "${CONFIG_DIR}"
# Container users: Prometheus/Alertmanager run as nobody (65534), Grafana as 472.
chown 65534:65534 "${DATA_DIR}/prometheus" "${DATA_DIR}/alertmanager"
chown 472:472 "${DATA_DIR}/grafana"

# Grafana admin password from Secret Manager -> RAM-only file, mounted read-only.
# Fails (and systemd retries) until a version exists; see infra/README.md "Monitoring".
# (An older setup could leave an empty folder here instead of the file: replace whatever is there.)
rm -rf "${RUN_DIR}/grafana-admin-password"
fetch_secret "${GRAFANA_SECRET_NAME}" "${RUN_DIR}/grafana-admin-password" 472

# Private network shared with the bot container (run-bot.sh joins it as alias "bot"
# when monitoring is enabled). No host port is published for the bot's metrics.
docker network inspect "${MONITORING_NETWORK}" >/dev/null 2>&1 ||
  docker network create "${MONITORING_NETWORK}" >/dev/null 2>&1 ||
  docker network inspect "${MONITORING_NETWORK}" >/dev/null # created at the same moment by the other script

for image in "${PROMETHEUS_IMAGE}" "${ALERTMANAGER_IMAGE}" "${NODE_EXPORTER_IMAGE}" "${GRAFANA_IMAGE}"; do
  log "Pulling ${image}"
  docker pull --quiet "${image}"
done

# Plugins Grafana downloaded into its data folder on earlier starts can't run here (the boot disk's
# /var is mounted noexec on Container-Optimized OS); the bundled ones inside the image are enough.
rm -rf "${DATA_DIR}/grafana/plugins"

# Containers are recreated from scratch (removed above), so config changes delivered by
# cloud-init take effect on reboot. Data lives in ${DATA_DIR} on the boot disk and survives.

# Memory caps are deliberately tighter than the local Compose profile: on the 2 GB
# e2-small the bot + Chromium come first (run-bot.sh reserves room for this stack).
# Total cap here is 800 MB: Grafana 13 needs ~512 MB (at 256 MB it spends minutes starting under
# memory pressure); the rest use little (Prometheus ~40 MB for this bot's few series).
common_args=(
  --network "${MONITORING_NETWORK}"
  --rm
  --init
  --read-only
  --cap-drop ALL
  --security-opt no-new-privileges
  --pids-limit 256
  --log-opt max-size=10m --log-opt max-file=3
)

log "Starting Prometheus"
docker run -d --name wfb-prometheus --network-alias prometheus \
  "${common_args[@]}" \
  --memory 160m --memory-swap 160m \
  -p 127.0.0.1:9090:9090 \
  -v "${CONFIG_DIR}/prometheus.yml:/etc/prometheus/prometheus.yml:ro" \
  -v "${CONFIG_DIR}/alerts.yml:/etc/prometheus/alerts.yml:ro" \
  -v "${DATA_DIR}/prometheus:/prometheus" \
  "${PROMETHEUS_IMAGE}" \
  --config.file=/etc/prometheus/prometheus.yml \
  --storage.tsdb.path=/prometheus \
  --storage.tsdb.retention.time=7d \
  --storage.tsdb.retention.size=256MB \
  --web.enable-lifecycle >/dev/null

log "Starting Alertmanager"
docker run -d --name wfb-alertmanager --network-alias alertmanager \
  "${common_args[@]}" \
  --memory 64m --memory-swap 64m \
  -p 127.0.0.1:9093:9093 \
  -v "${CONFIG_DIR}/alertmanager.yml:/etc/alertmanager/alertmanager.yml:ro" \
  -v "${DATA_DIR}/alertmanager:/alertmanager" \
  "${ALERTMANAGER_IMAGE}" \
  --config.file=/etc/alertmanager/alertmanager.yml \
  --storage.path=/alertmanager >/dev/null

log "Starting node-exporter"
docker run -d --name wfb-node-exporter --network-alias node-exporter \
  "${common_args[@]}" \
  --memory 64m --memory-swap 64m \
  -v /proc:/host/proc:ro \
  -v /sys:/host/sys:ro \
  -v /:/rootfs:ro \
  "${NODE_EXPORTER_IMAGE}" \
  --path.procfs=/host/proc \
  --path.sysfs=/host/sys \
  --path.rootfs=/rootfs \
  --collector.filesystem.mount-points-exclude='^/(sys|proc|dev|host|etc)($|/)' >/dev/null

log "Starting Grafana"
docker run -d --name wfb-grafana --network-alias grafana \
  "${common_args[@]}" \
  --memory 512m --memory-swap 512m \
  --tmpfs /tmp:rw,noexec,nosuid,size=64m \
  -p 127.0.0.1:3000:3000 \
  -e GF_AUTH_ANONYMOUS_ENABLED=false \
  -e GF_USERS_ALLOW_SIGN_UP=false \
  -e GF_SECURITY_ADMIN_USER=admin \
  -e GF_SECURITY_ADMIN_PASSWORD__FILE=/run/secrets/grafana-admin-password \
  -e GF_ANALYTICS_REPORTING_ENABLED=false \
  -e GF_ANALYTICS_CHECK_FOR_UPDATES=false \
  -e GF_PLUGINS_PREINSTALL_DISABLED=true \
  -e GF_PLUGINS_PLUGIN_ADMIN_ENABLED=false \
  -e GF_PLUGINS_CHECK_FOR_PLUGIN_UPDATES=false \
  -v "${RUN_DIR}/grafana-admin-password:/run/secrets/grafana-admin-password:ro" \
  -v "${CONFIG_DIR}/grafana/provisioning:/etc/grafana/provisioning:ro" \
  -v "${CONFIG_DIR}/grafana/dashboards:/var/lib/grafana/dashboards:ro" \
  -v "${DATA_DIR}/grafana:/var/lib/grafana" \
  "${GRAFANA_IMAGE}" >/dev/null

# Log once Grafana/Prometheus answer. Only a log line: a slow start (Grafana's first start on a
# small VM can take a few minutes) is never treated as a failure, so it can't cause a restart loop.
log_when_ready() {
  for _ in $(seq 1 300); do
    if curl -fsS http://127.0.0.1:9090/-/ready >/dev/null 2>&1 &&
      curl -fsS http://127.0.0.1:3000/api/health >/dev/null 2>&1; then
      log "Monitoring is up: Grafana http://127.0.0.1:3000 (SSH tunnel only), Prometheus http://127.0.0.1:9090"
      return 0
    fi
    sleep 2
  done
  log "Monitoring is still starting after 10 minutes; check: sudo docker logs wfb-grafana / wfb-prometheus"
}
log_when_ready &
disown

# Stay in the foreground while the containers run; when any of them stops, exit so systemd
# (Restart=always) starts the whole stack again. On "systemctl stop", ExecStop removes them first.
for container in "${CONTAINERS[@]}"; do
  docker wait "$container" >/dev/null 2>&1 &
done
wait -n || true # a container that is already gone ends the wait at once
log "A monitoring container stopped; systemd will start the stack again"
exit 1
