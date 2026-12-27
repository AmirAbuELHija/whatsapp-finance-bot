{{- define "wfb.labels" -}}
app.kubernetes.io/name: whatsapp-finance-bot
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{- define "wfb.selector" -}}
app.kubernetes.io/name: whatsapp-finance-bot
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* Only digest-pinned images: what CI built and scanned, never a moving tag. */}}
{{- define "wfb.image" -}}
{{- include "wfb.pinned" (required "image.ref is required (…/bot@sha256:…)" .Values.image.ref) -}}
{{- end }}

{{/* Workers run the bot's image unless they were updated on their own. */}}
{{- define "wfb.workerImage" -}}
{{- include "wfb.pinned" (.Values.workers.image | default .Values.image.ref) -}}
{{- end }}

{{- define "wfb.pinned" -}}
{{- if not (regexMatch "@sha256:[a-f0-9]{64}$" .) -}}
{{- fail (printf "the image must be pinned by digest (…@sha256:…), got %q" .) -}}
{{- end -}}
{{- . -}}
{{- end }}

{{/* Workers have their own name, so the bot's Service, network rules and alerts never match them. */}}
{{- define "wfb.workerSelector" -}}
app.kubernetes.io/name: whatsapp-finance-bot-worker
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "wfb.workerLabels" -}}
{{ include "wfb.workerSelector" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{- define "wfb.podSecurity" -}}
runAsNonRoot: true
runAsUser: 1000 # the image's "node" user
runAsGroup: 1000
fsGroup: 1000
fsGroupChangePolicy: OnRootMismatch
seccompProfile:
  type: RuntimeDefault
{{- end }}

{{/* The same for the bot and the workers: settings file, writable folders, metrics for Prometheus. */}}
{{- define "wfb.commonEnv" -}}
- { name: NODE_ENV, value: production }
- { name: ENV_FILE, value: /run/secrets/bot.env }
- { name: HOME, value: /tmp }
- { name: XDG_CONFIG_HOME, value: /tmp/.config }
- { name: XDG_CACHE_HOME, value: /tmp/.cache }
# Real environment variables win over the .env file: metrics always listen for Prometheus.
- { name: METRICS_ENABLED, value: "true" }
- { name: METRICS_HOST, value: 0.0.0.0 }
- { name: METRICS_PORT, value: {{ .Values.metricsPort | quote }} }
{{- end }}

{{/* Restricted Pod Security: non-root, no privilege escalation, no capabilities, read-only root. */}}
{{- define "wfb.containerSecurity" -}}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  runAsNonRoot: true
  capabilities:
    drop: ["ALL"]
{{- end }}

{{/* Short-lived Google token of this pod's Workload Identity, from the GKE metadata server. */}}
{{- define "wfb.tokenShell" -}}
token() {
  curl -fsS -H 'Metadata-Flavor: Google' \
    http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token |
    sed -n 's/.*"access_token":"\([^"]*\)".*/\1/p'
}
{{- end }}
