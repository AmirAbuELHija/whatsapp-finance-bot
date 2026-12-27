# Cloud deployment (Google Cloud + Terraform + GitHub Actions)

The bot runs 24/7 on a Google Cloud **e2-small** VM (2 GB; about $13/month, or the free e2-micro with `machine_type = "e2-micro"`), built with Terraform and deployed by
GitHub Actions with keyless authentication. Nothing listens on the internet; secrets never touch Git.

## Architecture

```
 GitHub                                   Google Cloud project
┌──────────────────────────┐             ┌──────────────────────────────────────────────────────┐
│ push / PR                │             │  Artifact Registry  ◀── image (pushed by digest)     │
│  ├ CI: lint, types, tests│  OIDC token │                                                      │
│  ├ Security: CodeQL,     │────────────▶│  Workload Identity Federation (this repo only)       │
│  │  Trivy (deps, secrets,│  (no keys)  │   ├ planner  SA: read-only, terraform plan on PRs    │
│  │  IaC, image)          │             │   ├ applier  SA: terraform apply, main + approval    │
│  ├ Terraform: plan → PR  │             │   └ deployer SA: push image, set VM metadata         │
│  │  apply (approval)     │             │                                                      │
│  └ Deploy (approval):    │ bot-image   │  VM e2-small, Container-Optimized OS, Shielded VM    │
│     build→scan→push→     │──metadata──▶│   ├ deploy watcher: metadata change → restart bot    │
│     switch→verify→       │             │   ├ whatsapp-bot.service: read-only, non-root,       │
│     auto-rollback        │             │   │   no capabilities, memory/pid limits             │
└──────────────────────────┘             │   ├ .env from Secret Manager → RAM only (/run)       │
                                          │   ├ session backup every 6h → versioned bucket       │
                                          │   └ optional (enable_monitoring): Prometheus/Grafana │
                                          │     on a private Docker network, 127.0.0.1 only     │
                                          │  Firewall: deny all inbound (SSH only via IAP)       │
                                          │  Cloud Logging + alerts: no heartbeat 25 min,        │
                                          │   logged out / code 440 → email                      │
                                          └──────────────────────────────────────────────────────┘
```

| Part | Where |
|---|---|
| Infrastructure | `infra/terraform/` (network, VM, registry, secret, bucket, OIDC, IAM, monitoring) |
| VM boot config | `infra/vm/` (cloud-init + systemd units + scripts) |
| Pipelines | `.github/workflows/` (`ci`, `security`, `terraform`, `deploy`) |
| Monitoring (optional) | `deploy/docker/monitoring/` config, run on the VM by `infra/vm/run-monitoring.sh` |
| One-time scripts | `infra/bootstrap.sh`, `infra/upload-config.sh`, `infra/upload-session.sh` |
| Kubernetes (optional) | `infra/terraform/gke.tf`, `deploy/helm/wfb-bot/` (the bot), `deploy/k8s/platform/` + `platform.yml` (cluster add-ons) |

## Cost

| Item | Cost |
|---|---|
| e2-small VM (2 GB, room for the headless Chromium that draws `@bot summary`) | ~$13 / month (e2-micro: free tier, the summary then falls back to the built-in slides) |
| 30 GB standard disk (us-central1 / us-west1 / us-east1) | free tier |
| Public IPv4 for outbound traffic | a few dollars a month (covered by the $300 credit) |
| Artifact Registry (≤0.5 GB, old images auto-deleted), Secret Manager, Logging, bucket | free tier / cents |

A budget alert (counted **before** credits) emails you at 50/90/100% of the monthly amount.

## Setup (once, about 20 minutes)

Install on your Mac: `brew install --cask google-cloud-sdk && brew install terraform gh jq`.

1. **Google Cloud**: create a project at console.cloud.google.com and link the billing account that has the credit.
   ```bash
   gcloud auth login
   gcloud auth application-default login
   ```
2. **GitHub**: push this project to a repository (private is fine), then `gh auth login`.
3. **Create the infrastructure** (state bucket, Terraform apply, budget, GitHub variables and the `production` environment):
   ```bash
   infra/bootstrap.sh <project-id> <github-user>/<repo> <your-email>
   ```
4. **Bot settings** → Secret Manager (from your `.env`; `AUTH_DIR` is dropped automatically):
   ```bash
   infra/upload-config.sh <project-id> .env
   ```
5. **Move the WhatsApp login** (no new QR scan). Stop the bot on your Mac first (Ctrl+C), then:
   ```bash
   infra/upload-session.sh <project-id> auth
   ```
6. **Deploy**: merge a pull request into `main`. CI tests, builds and scans the image once and, if the bot's
   code changed, pushes it. *Deploy* then waits for your approval (GitHub → Actions), switches the VM to that
   exact image and checks the logs for a fresh "WhatsApp connected". If it doesn't appear within 5 minutes it
   rolls back to the previous image automatically. Docs- or infra-only merges don't redeploy the bot.

From now on: open a pull request → checks + Terraform plan as a comment → merge → approve → live.

## Day-to-day

| Task | How |
|---|---|
| Logs | Cloud Console → Logging, or `gcloud logging read 'resource.type="gce_instance"' --limit 50` |
| Shell on the VM | `gcloud compute ssh wfb-bot --zone us-central1-a --tunnel-through-iap` |
| Restart the bot | `… --tunnel-through-iap -- sudo systemctl restart whatsapp-bot` |
| Change settings | edit `.env` → `infra/upload-config.sh <project> .env` → restart |
| Roll back | Actions → Deploy → Run workflow → paste an earlier `…/bot@sha256:…` (empty = rebuild current `main`) |
| Gemini quota / models | `… --tunnel-through-iap -- sudo cat /var/lib/wfb/auth/gemini-quota.json` |

### Link WhatsApp from scratch (no session to move)

Put `PAIRING_NUMBER=9725…` in `.env`, upload it, restart, then read the code from the logs:
`gcloud logging read 'resource.type="gce_instance" AND "Pairing code"' --limit 1`.
On the phone: WhatsApp → Linked devices → Link a device → *Link with phone number instead*.

### When the bot stops on purpose

Exit code 3 means a person must act, so the service doesn't restart in a loop (you also get an email):
- **Logged out**: re-link (above), after deleting the old session: `sudo rm -rf /var/lib/wfb/auth/*`.
- **Code 440**: another copy (e.g. on your Mac) uses the same login. Stop it, then restart the bot.

### Monitoring dashboard (Grafana + Prometheus, optional)

Off by default. When enabled, Prometheus scrapes the bot over a private Docker network
(`wfb-monitoring`, bot alias `bot:9464`, no published host port) and Grafana serves the
provisioned **WhatsApp Finance Bot** dashboard. Config is the same
`deploy/docker/monitoring/` files the local Compose profile uses, delivered to the VM by
cloud-init — edit them in git, merge, let Terraform apply, then reboot the VM.

Enable it:

1. Set the Grafana admin password (Terraform creates the empty secret either way):
   ```bash
   printf '%s' 'a-long-random-password' | gcloud secrets versions add wfb-grafana-admin-password --project <project-id> --data-file=-
   ```
2. Turn it on: GitHub repo variable `ENABLE_MONITORING=true` (the Terraform workflow passes
   it as `TF_VAR_enable_monitoring`), or `enable_monitoring = true` in `terraform.tfvars`
   for local applies. Merge/apply through the normal Terraform pipeline.
3. Reboot the VM so cloud-init writes the new units/config:
   `gcloud compute instances reset wfb-bot --zone us-central1-a`
4. Open Grafana through an IAP tunnel (it binds to `127.0.0.1` only; the firewall still
   denies all inbound, and no rule opens 3000/9090/9093):
   ```bash
   gcloud compute ssh wfb-bot --zone us-central1-a --tunnel-through-iap -- -L 3000:127.0.0.1:3000 -L 9090:127.0.0.1:9090
   ```
   Then <http://127.0.0.1:3000>, user `admin`, password from step 1.

**Memory budget:** the stack is capped at 800 MB total (Grafana 512 — Grafana 13 needs it,
at 256 it takes minutes to start — Prometheus 160, Alertmanager 64, node-exporter 64;
Prometheus keeps 7 days / 256 MB on disk). When monitoring is on, `run-bot.sh` reserves room
for it, so the bot's limit drops from ~1.6 GB to ~720 MB on e2-small — workable (the bot uses
~130 MB, plus ~300 MB while Chromium draws a summary), but with little headroom.
`machine_type = "e2-medium"` is the comfortable size with monitoring on.

**Alerts:** Alertmanager's default receiver sends nothing, so the Cloud Monitoring email
alerts above (no heartbeat, logged out / code 440) remain the paging path and there is no
double-paging. Prometheus rules (bot down, disconnected, error rate, latency, provider
errors, disk, memory) are visible in Grafana/Alertmanager until you wire a receiver in
`deploy/docker/monitoring/alertmanager.yml` (credentials in a secret, never in git).

**Disable / roll back:** set `ENABLE_MONITORING=false`, apply, reboot. The unit is disabled
and the containers stopped; data stays in `/var/lib/wfb/monitoring` on the boot disk, and
bot deploys never touch it. Bot image deploys also never prune the monitoring images.


## Running on Kubernetes (GKE, optional)

The same image can run on a small GKE cluster instead of the VM. Both paths stay in the repo; the
repository variable `DEPLOY_TARGET` (`vm` or `gke`) decides where Deploy sends a new image.

```
 GitHub Actions                     GKE Standard, zonal, 1-2 e2-medium nodes (autoscaled), private nodes + Cloud NAT
┌─────────────────────┐            ┌────────────────────────────────────────────────────────────────────┐
│ Terraform: cluster, │            │ ns wfb (Pod Security: restricted)                                  │
│   node pool, IAM    │            │  Deployment wfb-bot: 1 copy, Recreate                              │
│ Platform: add-ons   │ helm       │   ├ init: restore the session from the bucket if it is newer       │
│ Deploy: helm upgrade│──upgrade──▶│   ├ sidecar: back the session up every 6 h and when stopping      │
│   → wait until      │            │   └ bot: read-only root, non-root, no capabilities, probes         │
│   WhatsApp connected│            │  PVC (session), Secret bot.env ← External Secrets ← Secret Manager │
│   → helm rollback   │            │  NetworkPolicy: only Prometheus may connect (port 9464)            │
│     if it never is  │            │ ns external-secrets: Secret Manager → Secrets (Workload Identity)  │
└─────────────────────┘            │ ns monitoring: kube-prometheus-stack (Prometheus, Grafana,         │
                                   │   Alertmanager, node-exporter) + the bot's dashboard and alerts    │
                                   └────────────────────────────────────────────────────────────────────┘
```

- **One copy, always.** WhatsApp allows one logged-in client, so the bot is never scaled out and
  `Recreate` stops the old pod before the new one starts. The cluster autoscaler adds the second node
  when the add-ons need room, not to run a second bot. `test/k8s-policy.test.ts` keeps it that way.
- **No keys anywhere.** The bot's pod reaches the backup bucket and External Secrets reaches Secret
  Manager through Workload Identity: Terraform grants each one exactly one Kubernetes identity
  (namespace + service account).
- **Probes.** `/readyz` is "connected to WhatsApp", so `helm upgrade --wait` in Deploy returns only once
  the new pod is connected; otherwise Deploy runs `helm rollback`.
- **Monitoring.** The same alerts, Alertmanager config and dashboard as on the VM, from
  `deploy/docker/monitoring/`, plus Kubernetes' own alerts and dashboards; the Cloud Monitoring
  email alerts read the pod's logs too. Details: `deploy/docker/monitoring/README.md`.
- **Cost.** One zonal cluster's management fee is covered by the GKE free tier. Each e2-medium node is
  roughly $25/month on demand, plus a few dollars for Cloud NAT and the two 10 GB disks. Check the
  Google Cloud pricing calculator for your region.

### Moving the bot from the VM to GKE

Only one of the two may run the bot at a time. Each step is a repository variable change plus an
approved workflow run:

1. **Cluster.** Set `ENABLE_GKE=true` and run Terraform (plan → approve apply). Copy the new
   `GCP_GKE_CLUSTER` value from the `github_variables` output into the repository variables.
2. **Add-ons.** Run the Platform workflow (Actions → Platform → Run workflow, approve). It installs
   External Secrets and kube-prometheus-stack, and creates the namespaces, the Secret Manager store,
   the Grafana login, the dashboard and the alert rules.
3. **Stop the VM.** Set `VM_RUNNING=false` and run Terraform. The VM backs the session up as it stops
   and stays, stopped, as the fallback (its disk keeps the session too).
4. **Start on GKE.** Set `DEPLOY_TARGET=gke` and run Deploy with the current image digest. The new pod
   restores the session from that backup, connects, and Deploy confirms "WhatsApp connected".

Back to the VM: `helm uninstall wfb-bot -n wfb` (the session disk is kept), set `VM_RUNNING=true` and
`DEPLOY_TARGET=vm`, run Terraform. The pod backs the session up as it stops.

**The newer session copy wins.** WhatsApp keys change while the bot runs, so a copy left on the other
side's disk goes stale. On every start, the VM and the pod each compare their disk with the backup
(file times are kept in the archive) and take the backup only if it is newer. After an ordinary
restart both are equal and nothing changes; after switching sides, the stale copy is replaced.

### One WhatsApp pod and 1-2 workers (optional)

WhatsApp allows one connection per login, so the bot itself can't be copied. Instead it can be split:

```
WhatsApp ◀──▶ wfb-bot (gateway, always 1)                    wfb-worker (1, or 2 under load)
              connection + login, who may ask, quick     ◀── asks for a question, answers it with
              commands, timers and alerts, the queue,    ──▶ the AI, market data and Chromium,
              chat memory, trades and watchlists             brings the answer back
```

- **Sharing the work.** The gateway keeps the queue. A worker takes a question together with that chat's recent
  messages, so any worker can answer any chat. If a worker dies, the question goes to another one after 30 s.
- **Scaling.** One worker answers 3 questions at once. When more are open, KEDA starts the second worker, and
  removes it after 5 quiet minutes. It counts open questions, not CPU: a worker mostly waits for the AI.
- **The login never moves.** The gateway is the same deployment, with the same disk and backup, so turning this on
  or off needs no new QR code (one reconnect, like any deploy).
- **Limits.** The gateway is still a single pod. Chat memory and questions being answered are lost when it
  restarts, as before; trades, watchlists and settings are on its disk. Exit code 3 still restarts in a loop on GKE.

Turn it on:

1. Set the repository variable `ENABLE_WORKERS=true`.
2. Run the Platform workflow: it installs KEDA. Check: `kubectl get apiservice v1beta1.external.metrics.k8s.io`
   says `True`.
3. Run Deploy with the current image digest. The bot reconnects once; if the new pods don't become ready, Deploy
   rolls back.
4. Check: `kubectl -n wfb get pods` shows `wfb-bot` and one `wfb-worker`, and `@bot` answers a question.

Update only the AI part: Deploy → Run workflow → tick *only_workers*. WhatsApp stays connected.
Turn it off: `ENABLE_WORKERS=false`, then Deploy again with the current digest. Do this *before* rolling back to an
image from before the split: it doesn't know the worker role.

After a settings change restart both: `kubectl -n wfb rollout restart deploy/wfb-bot deploy/wfb-worker`.
See it without a cluster: `npm run demo:cluster` (simulated WhatsApp and AI, no keys needed).

### Day-to-day on GKE

```bash
gcloud container clusters get-credentials wfb-gke --zone us-central1-a --project <project>
kubectl -n wfb get pods                                  # 1/1 Running, READY = connected to WhatsApp
kubectl -n wfb logs deploy/wfb-bot -c bot -f             # the bot's log (QR code too, if ever needed)
kubectl -n wfb rollout restart deploy/wfb-bot            # pick up a new .env version from Secret Manager
kubectl -n monitoring port-forward svc/kube-prometheus-stack-grafana 3000:80   # Grafana, user admin
```

Settings: add a version to `wfb-bot-env` as before (`infra/upload-config.sh`); External Secrets
refreshes the Kubernetes Secret within 5 minutes, then restart the deployment.

## Security notes

- **No keys anywhere**: GitHub gets 1-hour Google tokens through OIDC, and only for this repository.
  `terraform apply` and deploys work only from `main` and wait for approval in the `production` environment.
- **Least privilege**: the VM can read its two secrets (bot `.env`, Grafana password), pull images, write logs and its own backup bucket; the deployer
  can only push images and change the VM's metadata; PR plans run read-only.
- **No inbound ports**: deploys go through instance metadata, admin SSH only through IAP with OS Login.
- **Hardened runtime**: Shielded VM, auto-updating Container-Optimized OS, read-only container, non-root,
  no Linux capabilities, `no-new-privileges`, memory/PID limits, npm removed from the image.
- **Secrets**: `.env` lives in Secret Manager and is written only to RAM on the VM. The WhatsApp session is
  equivalent to a password: it stays on the VM disk and in a private, versioned bucket.
- **Supply chain**: images deployed by digest after a Trivy scan; CodeQL, Trivy (deps, secrets, IaC) and
  Dependabot (npm, actions, Docker, Terraform) run continuously.

## Rules for anything that runs on the VM

Every new service, container or script on the VM follows these rules. `test/vm-policy.test.ts`
checks them in CI, so a change that breaks one fails its PR. Each rule is here because breaking
it once took the bot down.

1. **systemd alone starts and restarts containers.** `docker run --rm`, never a Docker
   `--restart` policy; run it from a systemd unit (`Restart=always`) whose script stays in the
   foreground, like `run-bot.sh` and `run-monitoring.sh`. A container Docker restarts on its own
   comes back at boot *before* cloud-init has written its files: Docker creates empty folders in
   their place, cloud-init stops at the first one, and nothing starts, the bot included.
2. **Containers never mount what cloud-init writes** (`/etc/wfb`). Copy it to
   `/var/lib/wfb/…` when the unit starts and mount the copy (see `run-monitoring.sh`).
3. **The bot starts first at boot; nothing may delay it.** In `runcmd`, the first unit started is
   `whatsapp-bot.service`; every other one uses `systemctl enable` + `systemctl start --no-block`
   (never `enable --now`, which waits).
4. **A slow start is not a failure.** Don't fail a unit because a service is still starting
   (that turns into a restart loop); log it instead.
5. **Every container has a fixed `--memory` cap, and `run-bot.sh` reserves room for it.** With
   monitoring on, the caps must fit in `reserve_mb`, and the bot must keep at least 600 MB on
   e2-small.
6. **Every script in `infra/vm/` is listed in `vm_files` in `compute.tf`**, and every unit
   `runcmd` starts is written by cloud-init, or it never reaches the VM.

After a change here merges and the Terraform apply runs, reboot once and check:
`systemctl is-active whatsapp-bot` and the "WhatsApp connected" log line.

## Changing the VM scripts

`infra/vm/*` reaches the VM as cloud-init, which runs at boot. After a Terraform apply that changes it,
restart the VM: `gcloud compute instances reset wfb-bot --zone us-central1-a` (the session is on disk and backed up).
