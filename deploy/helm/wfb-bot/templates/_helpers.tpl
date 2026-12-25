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
{{- $ref := required "image.ref is required (…/bot@sha256:…)" .Values.image.ref -}}
{{- if not (regexMatch "@sha256:[a-f0-9]{64}$" $ref) -}}
{{- fail (printf "image.ref must be pinned by digest (…@sha256:…), got %q" $ref) -}}
{{- end -}}
{{- $ref -}}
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
