# Monitoring: Prometheus + Grafana

Operations dashboard and alerting for the bot, as a Docker Compose **profile** — the default
deployment (`docker compose up -d`) is unchanged, and nothing here listens on the internet:
Grafana, Prometheus and Alertmanager bind to `127.0.0.1` only, and the bot's metrics port is
reachable only inside the Compose network.

## What you get

| Piece | What it does |
|---|---|
| Bot `/healthz` `/readyz` `/metrics` | Liveness, WhatsApp-connection readiness, Prometheus metrics (port 9464) |
| Prometheus | Scrapes the bot + node-exporter every 15s, keeps 14 days / max 512 MB, evaluates alert rules |
| Grafana | Provisioned dashboard **“WhatsApp Finance Bot”** (datasource + dashboard as code in `grafana/`) |
| node-exporter | Host CPU / memory / disk |
| Alertmanager | Routes the rules in `alerts.yml`; default receiver sends nothing (see below) |

Metrics the bot exports (no phone numbers, chat ids or message content in labels):
`whatsapp_connected`, `whatsapp_reconnects_total`, `whatsapp_disconnects_total{reason}`,
`whatsapp_logouts_total`, `bot_messages_handled_total{result}`, `bot_message_errors_total`,
`bot_message_handling_seconds` (histogram), `bot_provider_requests_total{kind,provider,result}`
(AI and HTTP data providers), plus process uptime/memory/CPU.

## Run it locally

```bash
# from the project root; pick a real password, don't commit it
GRAFANA_ADMIN_PASSWORD='choose-a-strong-password' \
  docker compose -f deploy/docker/docker-compose.yml --profile monitoring up -d
```

Then open <http://127.0.0.1:3000> (user `admin`, or `GRAFANA_ADMIN_USER`), and pick the
**WhatsApp Finance Bot** dashboard. Prometheus is at <http://127.0.0.1:9090>,
Alertmanager at <http://127.0.0.1:9093>. Stop only the monitoring pieces with
`docker compose -f deploy/docker/docker-compose.yml --profile monitoring stop prometheus grafana node-exporter alertmanager`.

Without Docker, the bot still serves the endpoints itself:

```bash
curl localhost:9464/healthz   # {"status":"ok"}
curl localhost:9464/readyz    # 200 when WhatsApp is connected, 503 otherwise
curl localhost:9464/metrics
```

## Run it on the VM (GCP)

Production does not use Compose: Terraform + cloud-init run the same stack on the VM as
systemd-managed containers (`wfb-monitoring.service` → `infra/vm/run-monitoring.sh`),
scraping the bot over a private Docker network (`wfb-monitoring`, bot alias `bot:9464`,
no published host port). The config files in this directory are the single source of
truth for both local Compose and the VM — Terraform embeds them into cloud-init, so
editing them here, merging, applying Terraform and rebooting the VM is the rollout path
(the Terraform workflow triggers on changes under this directory).

It is **off by default** (`enable_monitoring` Terraform variable /
`ENABLE_MONITORING` GitHub repo variable). Enable steps, the Grafana password secret,
the IAP SSH tunnel to reach Grafana, the memory budget on e2-small, and how to disable
it are in `infra/README.md` (“Monitoring dashboard”). Grafana/Prometheus/Alertmanager
bind to `127.0.0.1` on the VM and the firewall opens nothing for them — never publish
them to the internet; use the tunnel or Tailscale.

On the VM the caps are tighter than local Compose (640 MB total, Prometheus retention
7 days / 256 MB) and `run-bot.sh` shrinks the bot's memory limit to reserve room, so the
dashboard cannot starve the bot/Chromium. The GCP email alerts
(`infra/terraform/monitoring.tf`: no heartbeat, logged out / code 440) remain the paging
path until Alertmanager has a real receiver.

## Run it on GKE (Kubernetes)

When the bot runs on GKE (`infra/README.md`, “Running on Kubernetes”), monitoring is part of
the cluster and always on: kube-prometheus-stack (Prometheus, Grafana, Alertmanager,
node-exporter, kube-state-metrics), installed by the Platform workflow. The files in this
directory stay the single source of truth: `deploy/k8s/platform/render.py` turns
`alerts.yml` into a PrometheusRule, `alertmanager.yml` into the chart's Alertmanager config,
and the dashboards into a ConfigMap that Grafana loads. Edit them here, merge, and the
Platform workflow rolls them out (it runs on changes under this directory). CI renders and
validates the same output on every pull request.

| | VM | GKE |
|---|---|---|
| Bot scrape target | `bot:9464` (Docker network) | Service `whatsapp-finance-bot` + ServiceMonitor, still `job="whatsapp-finance-bot"` |
| Host metrics | one VM | every node (`instance` label per node) |
| Extra | — | Kubernetes alerts (crash loops, OOM kills, stuck rollouts, full volumes) and dashboards |
| Grafana | IAP tunnel → `127.0.0.1:3000` | `kubectl -n monitoring port-forward svc/kube-prometheus-stack-grafana 3000:80` |
| Login | `admin` + `wfb-grafana-admin-password` | the same, through External Secrets |
| Retention | 7 days / 256 MB | 7 days / 4 GB on a 10 GB disk |

The bot's pod is "ready" only while connected to WhatsApp; its metrics Service publishes it
anyway, so a disconnected bot is still scraped and `WhatsAppDisconnected` fires. If the pod
is missing altogether, `BotDown` fires (it also checks `absent(up{...})`). History from the
VM's Prometheus is not copied over; it stays on the VM's disk. The GCP email alerts work for
both: they read the bot's logs from the VM or from the pod.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `METRICS_ENABLED` | `true` | Serve `/healthz` `/readyz` `/metrics` |
| `METRICS_HOST` | `127.0.0.1` | Bind address (Compose sets `0.0.0.0` inside the container network only) |
| `METRICS_PORT` | `9464` | Metrics/health port |
| `GRAFANA_ADMIN_USER` | `admin` | Grafana admin user (Compose; VM always uses `admin`) |
| `GRAFANA_ADMIN_PASSWORD` | — (required) | Grafana admin password for Compose; on the VM it comes from the `wfb-grafana-admin-password` Secret Manager secret |

Grafana anonymous access and sign-up are disabled in Compose. Change the admin password after
first login, and treat the Grafana volume as sensitive (it holds the admin account).

## Alerts

Rules live in `alerts.yml`: `BotDown`, `WhatsAppDisconnected`, `WhatsAppLoggedOut`,
`NoWorkers` and `QuestionsWaiting` (only with workers on GKE), `HighMessageErrorRate` (>20% for 10m), `HighMessageLatency` (p95 > 30s for 10m),
`ProviderErrors` (>50% for 15m), `DiskFillingUp` (>85%), `HostMemoryPressure` (>90%).

`DiskFillingUp` watches `/` and `/mnt/stateful_partition`: on Container-Optimized OS (the VM
and the GKE nodes) `/` is the read-only system image, which never changes, while images,
logs, Prometheus data and the WhatsApp session live on the stateful partition.

By default Alertmanager's receiver is `null` — alerts show in Prometheus/Grafana/Alertmanager
but page nobody. To get notified, edit `alertmanager.yml` and add an email/Telegram receiver,
keeping credentials in a secret file, never in git. Until then, the GCP heartbeat/logout email
alerts are what wakes you up.

## Runbook basics

- **Dashboard says WhatsApp disconnected:** check the bot logs for `code 440` (another copy is
  using the login — stop it) or a logout (re-link: see `infra/README.md`, “Link WhatsApp”).
- **BotDown but the container is up:** the process is wedged or the metrics port changed;
  `curl localhost:9464/healthz` inside the container/network, then restart the bot.
  On GKE: `kubectl -n wfb get pods` (missing, Pending or CrashLoopBackOff?) and
  `kubectl -n wfb logs deploy/wfb-bot -c bot --tail 100`.
- **ProviderErrors / quota:** check the provider panels; Gemini free-tier quota resets daily,
  and the bot already falls back across providers — a sustained alert means keys or an outage.
- **Disk filling:** `docker system df`, prune old images, check Prometheus volume size;
  retention is capped, so growth is usually images/logs. On GKE the kubelet removes unused
  images by itself; a full node usually means large logs or an `emptyDir`.
- **After a deploy:** watch uptime reset, `whatsapp_connected` return to 1, and message rate
  resume; the deploy pipeline already auto-rolls-back if WhatsApp doesn't reconnect.
