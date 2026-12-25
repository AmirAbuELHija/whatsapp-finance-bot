variable "project_id" {
  description = "Google Cloud project ID."
  type        = string
}

variable "region" {
  description = "Region. us-central1, us-west1 and us-east1 are the only ones where an e2-micro is free."
  type        = string
  default     = "us-central1"
}

variable "zone" {
  description = "Zone for the VM (inside var.region)."
  type        = string
  default     = "us-central1-a"
}

variable "github_repository" {
  description = "GitHub repository allowed to deploy, as owner/name (e.g. AmirAbuELHija/whatsapp-finance-bot)."
  type        = string

  validation {
    condition     = can(regex("^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$", var.github_repository))
    error_message = "Use the form owner/name."
  }
}

variable "deploy_branch" {
  description = "Only workflows running on this branch may deploy or apply Terraform."
  type        = string
  default     = "main"
}

variable "name" {
  description = "Prefix for resource names."
  type        = string
  default     = "wfb"
}

variable "machine_type" {
  description = "e2-small (2 GB) leaves room for the headless Chromium that draws the \"@bot summary\" picture. e2-micro (1 GB) is free but tight: the bot then falls back to its built-in slides when Chromium can't start."
  type        = string
  default     = "e2-small"
}

variable "boot_disk_gb" {
  description = "Up to 30 GB of standard persistent disk is free."
  type        = number
  default     = 30
}

variable "enable_iap_ssh" {
  description = "Allow SSH through Identity-Aware Proxy only (no public SSH). Needed for 'gcloud compute ssh --tunnel-through-iap'."
  type        = bool
  default     = true
}

variable "admin_members" {
  description = "Who may SSH to the VM through IAP, e.g. [\"user:you@gmail.com\"]."
  type        = list(string)
  default     = []
}

variable "enable_monitoring" {
  description = "Run Prometheus + Grafana + node-exporter + Alertmanager on the VM (127.0.0.1 only, reach Grafana via an IAP SSH tunnel). Default off: the stack is capped at ~640 MB and the bot's memory limit shrinks to make room, which is tight on e2-small next to Chromium — e2-medium is the comfortable size with monitoring on. Set the Grafana admin password secret version before enabling (see infra/README.md)."
  type        = bool
  default     = false
}

variable "alert_email" {
  description = "Where to send alerts (bot down, logged out, budget). Empty = no alerts."
  type        = string
  default     = ""
}

variable "deletion_protection" {
  description = "Protect the VM from accidental 'terraform destroy'."
  type        = bool
  default     = true
}

variable "state_bucket" {
  description = "Terraform state bucket (created by infra/bootstrap.sh). Empty = <project_id>-tfstate."
  type        = string
  default     = ""
}

variable "vm_running" {
  description = "Run the bot's VM. Set false once the bot runs on GKE (the VM stays, stopped, as a backup). Never run both: WhatsApp allows one logged-in copy."
  type        = bool
  default     = true
}

variable "enable_gke" {
  description = "Create the GKE Standard cluster (zonal, free-tier cluster fee) for running the bot on Kubernetes."
  type        = bool
  default     = false
}

variable "gke_machine_type" {
  description = "Node size for the GKE node pool."
  type        = string
  default     = "e2-medium"
}

variable "gke_min_nodes" {
  description = "Smallest number of GKE nodes."
  type        = number
  default     = 1
}

variable "gke_max_nodes" {
  description = "Largest number of GKE nodes the cluster autoscaler may add under load."
  type        = number
  default     = 2

  validation {
    condition     = var.gke_max_nodes >= 1 && var.gke_max_nodes <= 3
    error_message = "gke_max_nodes must be between 1 and 3 (cost guard)."
  }
}
