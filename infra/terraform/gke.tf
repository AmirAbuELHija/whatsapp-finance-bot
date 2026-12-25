# Kubernetes (GKE Standard, zonal) for the bot: var.enable_gke. A small cluster whose node pool scales
# between var.gke_min_nodes and var.gke_max_nodes; the cluster fee is covered by GKE's free tier
# (one zonal cluster per billing account), so the nodes are the cost.
#
# Private nodes (no public IPs) reach the internet through Cloud NAT. Pods get Google access without
# keys through Workload Identity: each Kubernetes service account below is granted exactly what it needs.

data "google_project" "this" {}

locals {
  gke_count = var.enable_gke ? 1 : 0
  # Workload Identity principal for a Kubernetes service account (no Google service account needed).
  k8s_principal = "principal://iam.googleapis.com/projects/${data.google_project.this.number}/locations/global/workloadIdentityPools/${var.project_id}.svc.id.goog/subject"
}

resource "google_service_account" "gke_nodes" {
  count        = local.gke_count
  account_id   = "${var.name}-gke-nodes"
  display_name = "GKE nodes (logs, metrics, image pulls only)"
}

resource "google_project_iam_member" "gke_nodes" {
  for_each = var.enable_gke ? toset([
    "roles/logging.logWriter",
    "roles/monitoring.metricWriter",
    "roles/monitoring.viewer",
    "roles/stackdriver.resourceMetadata.writer",
  ]) : toset([])

  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.gke_nodes[0].email}"
}

resource "google_artifact_registry_repository_iam_member" "gke_nodes_pull" {
  count      = local.gke_count
  location   = google_artifact_registry_repository.this.location
  repository = google_artifact_registry_repository.this.name
  role       = "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.gke_nodes[0].email}"
}

resource "google_compute_router" "gke" {
  count   = local.gke_count
  name    = "${var.name}-router"
  network = google_compute_network.this.id
  region  = var.region
}

# Outbound internet for private nodes (WhatsApp, AI and market APIs, image pulls from Docker Hub).
resource "google_compute_router_nat" "gke" {
  count                              = local.gke_count
  name                               = "${var.name}-nat"
  router                             = google_compute_router.gke[0].name
  region                             = var.region
  nat_ip_allocate_option             = "AUTO_ONLY"
  source_subnetwork_ip_ranges_to_nat = "ALL_SUBNETWORKS_ALL_IP_RANGES"

  log_config {
    enable = true
    filter = "ERRORS_ONLY"
  }
}

resource "google_container_cluster" "this" {
  count    = local.gke_count
  name     = "${var.name}-gke"
  location = var.zone # zonal: covered by the free tier

  network    = google_compute_network.this.id
  subnetwork = google_compute_subnetwork.this.id

  # Node pool below is managed separately (so it can change without recreating the cluster).
  remove_default_node_pool = true
  initial_node_count       = 1
  deletion_protection      = var.deletion_protection

  release_channel {
    channel = "REGULAR"
  }

  ip_allocation_policy {
    cluster_secondary_range_name  = "${var.name}-pods"
    services_secondary_range_name = "${var.name}-services"
  }

  private_cluster_config {
    enable_private_nodes    = true
    enable_private_endpoint = false # GitHub Actions reaches the API with IAM-authenticated, short-lived tokens
    master_ipv4_cidr_block  = "172.16.0.0/28"
  }

  # Dataplane V2 (eBPF): enforces Kubernetes NetworkPolicies.
  datapath_provider = "ADVANCED_DATAPATH"

  workload_identity_config {
    workload_pool = "${var.project_id}.svc.id.goog"
  }

  # Logs (incl. the bot's heartbeat, which drives the Cloud Monitoring alert) go to Cloud Logging.
  logging_config {
    enable_components = ["SYSTEM_COMPONENTS", "WORKLOADS"]
  }

  monitoring_config {
    enable_components = ["SYSTEM_COMPONENTS"]
    # Prometheus runs in the cluster (kube-prometheus-stack); Google's managed collector would only
    # duplicate it and use memory on these small nodes.
    managed_prometheus {
      enabled = false
    }
  }

  binary_authorization {
    evaluation_mode = "DISABLED"
  }

  # Configuration audit only; images are scanned in CI (Trivy) before they can be deployed.
  security_posture_config {
    mode               = "BASIC"
    vulnerability_mode = "VULNERABILITY_DISABLED"
  }

  depends_on = [google_project_service.this]
}

resource "google_container_node_pool" "default" {
  count    = local.gke_count
  name     = "default"
  cluster  = google_container_cluster.this[0].id
  location = var.zone

  autoscaling {
    min_node_count = var.gke_min_nodes
    max_node_count = var.gke_max_nodes
  }

  management {
    auto_repair  = true
    auto_upgrade = true
  }

  upgrade_settings {
    max_surge       = 1
    max_unavailable = 0
  }

  node_config {
    machine_type    = var.gke_machine_type
    disk_size_gb    = 30
    disk_type       = "pd-balanced"
    image_type      = "COS_CONTAINERD"
    service_account = google_service_account.gke_nodes[0].email
    oauth_scopes    = ["https://www.googleapis.com/auth/cloud-platform"]

    workload_metadata_config {
      mode = "GKE_METADATA" # pods see only their own Workload Identity, never the node's
    }

    shielded_instance_config {
      enable_secure_boot          = true
      enable_integrity_monitoring = true
    }

    labels = {
      app = "whatsapp-finance-bot"
    }
  }
}

# --- Workload Identity: what each pod may do -----------------------------------------------------------

# The bot pod (namespace wfb, service account wfb-bot): restore and back up the WhatsApp session.
# Grants to Kubernetes identities wait for the cluster: its Workload Identity pool (PROJECT.svc.id.goog)
# only exists once the first cluster is up, and Google rejects them before ("Identity Pool does not exist").
resource "google_storage_bucket_iam_member" "bot_pod_backups" {
  count  = local.gke_count
  bucket = google_storage_bucket.backups.name
  role   = "roles/storage.objectUser"
  member = "${local.k8s_principal}/ns/wfb/sa/wfb-bot"

  depends_on = [google_container_cluster.this]
}

# External Secrets (namespace external-secrets): read the bot's settings and the Grafana password.
resource "google_secret_manager_secret_iam_member" "eso_reads" {
  for_each = var.enable_gke ? {
    bot_env = google_secret_manager_secret.bot_env.id
    grafana = google_secret_manager_secret.grafana_admin_password.id
  } : {}

  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = "${local.k8s_principal}/ns/external-secrets/sa/external-secrets"

  depends_on = [google_container_cluster.this]
}

# GitHub Actions: Deploy (helm upgrade of the bot) and Platform (cluster add-ons) workflows.
resource "google_project_iam_member" "deployer_gke" {
  for_each = var.enable_gke ? toset(["roles/container.developer"]) : toset([])

  project = var.project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.deployer.email}"
}

resource "google_project_iam_member" "applier_gke" {
  count   = local.gke_count
  project = var.project_id
  role    = "roles/container.admin" # Platform workflow installs CRDs and cluster roles (main only)
  member  = "serviceAccount:${google_service_account.applier.email}"
}
