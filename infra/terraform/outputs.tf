output "instance" {
  value = google_compute_instance.bot.name
}

output "image_repository" {
  description = "Push images here."
  value       = local.image_repo
}

output "backup_bucket" {
  value = google_storage_bucket.backups.name
}

output "secret" {
  value = google_secret_manager_secret.bot_env.secret_id
}

output "monitoring" {
  description = "Grafana/Prometheus are never public (127.0.0.1 on the VM only); reach them through an IAP SSH tunnel."
  value       = var.enable_monitoring ? "enabled: gcloud compute ssh ${google_compute_instance.bot.name} --zone ${var.zone} --tunnel-through-iap -- -L 3000:127.0.0.1:3000 -L 9090:127.0.0.1:9090, then open http://127.0.0.1:3000 (password secret: ${google_secret_manager_secret.grafana_admin_password.secret_id}). Reboot the VM after applying cloud-init changes." : "disabled: set enable_monitoring = true, add a version to the ${google_secret_manager_secret.grafana_admin_password.secret_id} secret, apply, then reboot the VM."
}

output "github_variables" {
  description = "Set these as GitHub repository variables (Settings → Secrets and variables → Actions → Variables). None of them is secret."
  value = {
    GCP_PROJECT_ID   = var.project_id
    GCP_REGION       = var.region
    GCP_ZONE         = var.zone
    GCP_INSTANCE     = google_compute_instance.bot.name
    GCP_IMAGE_REPO   = local.image_repo
    GCP_WIF_PROVIDER = google_iam_workload_identity_pool_provider.github.name
    GCP_DEPLOYER_SA  = google_service_account.deployer.email
    GCP_PLANNER_SA   = google_service_account.planner.email
    GCP_APPLIER_SA   = google_service_account.applier.email
    GCP_GKE_CLUSTER  = var.enable_gke ? google_container_cluster.this[0].name : ""
  }
}

output "gke" {
  description = "How to reach the GKE cluster (var.enable_gke)."
  value       = var.enable_gke ? "gcloud container clusters get-credentials ${google_container_cluster.this[0].name} --zone ${var.zone} --project ${var.project_id}" : "disabled: set enable_gke = true (GitHub variable ENABLE_GKE=true) and apply."
}
