# The bot's .env (API keys, allowed users...) lives in Secret Manager, never in Git or Terraform state.
# Terraform only creates the empty secret; add the content once with:
#   gcloud secrets versions add wfb-bot-env --data-file=.env
resource "google_secret_manager_secret" "bot_env" {
  secret_id = "${var.name}-bot-env"

  replication {
    auto {}
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret_iam_member" "vm_reads_env" {
  secret_id = google_secret_manager_secret.bot_env.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.vm.email}"
}

# Grafana admin password for the optional monitoring stack (var.enable_monitoring).
# Created even while monitoring is off so the password can be set before enabling:
#   printf '%s' 'a-long-random-password' | gcloud secrets versions add wfb-grafana-admin-password --data-file=-
resource "google_secret_manager_secret" "grafana_admin_password" {
  secret_id = "${var.name}-grafana-admin-password"

  replication {
    auto {}
  }

  depends_on = [google_project_service.this]
}

resource "google_secret_manager_secret_iam_member" "vm_reads_grafana_password" {
  secret_id = google_secret_manager_secret.grafana_admin_password.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.vm.email}"
}
