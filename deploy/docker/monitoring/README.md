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

The production VM runs the bot from a systemd unit, not Compose, and its firewall denies all
inbound traffic — keep it that way. Two safe ways to use this stack there:

1. **SSH tunnel (simplest):** run the monitoring profile on the VM with Docker, then from your
   machine: `gcloud compute ssh wfb-bot --zone <zone> --tunnel-through-iap -- -L 3000:127.0.0.1:3000`
   and open <http://127.0.0.1:3000>. Grafana is never exposed publicly.
2. **Tailscale:** put the VM and your devices on a tailnet and bind Grafana to the Tailscale
   interface instead of loopback. Still never `0.0.0.0` on a public interface.

Resource note: Prometheus + Grafana + node-exporter + Alertmanager are capped at ~1.25 GB total
in Compose, with Prometheus retention capped at 14 days / 512 MB. On the 2 GB e2-small that is
tight next to the bot and Chromium — watch the memory panel, consider the e2-medium, or run
Prometheus/Grafana on another machine and scrape the bot through the tunnel/tailnet.
The existing GCP email alerts (`infra/terraform/monitoring.tf`: no heartbeat, logged out /
code 440) keep working either way and remain the paging path until Alertmanager has a receiver.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `METRICS_ENABLED` | `true` | Serve `/healthz` `/readyz` `/metrics` |
| `METRICS_HOST` | `127.0.0.1` | Bind address (Compose sets `0.0.0.0` inside the container network only) |
| `METRICS_PORT` | `9464` | Metrics/health port |
| `GRAFANA_ADMIN_USER` | `admin` | Grafana admin user (Compose) |
| `GRAFANA_ADMIN_PASSWORD` | — (required) | Grafana admin password; Compose refuses to start monitoring without it |

Grafana anonymous access and sign-up are disabled in Compose. Change the admin password after
first login, and treat the Grafana volume as sensitive (it holds the admin account).

## Alerts

Rules live in `alerts.yml`: `BotDown`, `WhatsAppDisconnected`, `WhatsAppLoggedOut`,
`HighMessageErrorRate` (>20% for 10m), `HighMessageLatency` (p95 > 30s for 10m),
`ProviderErrors` (>50% for 15m), `DiskFillingUp` (>85%), `HostMemoryPressure` (>90%).

By default Alertmanager's receiver is `null` — alerts show in Prometheus/Grafana/Alertmanager
but page nobody. To get notified, edit `alertmanager.yml` and add an email/Telegram receiver,
keeping credentials in a secret file, never in git. Until then, the GCP heartbeat/logout email
alerts are what wakes you up.

## Runbook basics

- **Dashboard says WhatsApp disconnected:** check the bot logs for `code 440` (another copy is
  using the login — stop it) or a logout (re-link: see `infra/README.md`, “Link WhatsApp”).
- **BotDown but the container is up:** the process is wedged or the metrics port changed;
  `curl localhost:9464/healthz` inside the container/network, then restart the bot.
- **ProviderErrors / quota:** check the provider panels; Gemini free-tier quota resets daily,
  and the bot already falls back across providers — a sustained alert means keys or an outage.
- **Disk filling:** `docker system df`, prune old images, check Prometheus volume size;
  retention is capped, so growth is usually images/logs.
- **After a deploy:** watch uptime reset, `whatsapp_connected` return to 1, and message rate
  resume; the deploy pipeline already auto-rolls-back if WhatsApp doesn't reconnect.
