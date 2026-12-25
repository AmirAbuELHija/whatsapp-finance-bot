resource "google_monitoring_notification_channel" "email" {
  count = var.alert_email == "" ? 0 : 1

  display_name = "Bot owner"
  type         = "email"
  labels = {
    email_address = var.alert_email
  }
  depends_on = [google_project_service.this]
}

locals {
  channels = google_monitoring_notification_channel.email[*].id
  # Only the bot's own container logs. Without this, the alert's own "violation" event logs (which mention
  # wfb_heartbeat and sit on the same VM) matched too, made extra time series that went quiet, and the
  # "absent" rule fired on them over and over while the bot was fine.
  # The bot runs either on the VM (Docker logs) or on GKE (namespace wfb, container "bot").
  bot_logs = "((resource.type=\"gce_instance\" AND logName=\"projects/${var.project_id}/logs/cos_containers\") OR (resource.type=\"k8s_container\" AND resource.labels.namespace_name=\"wfb\" AND resource.labels.container_name=\"bot\"))"
}

# The bot logs "heartbeat" every 5 minutes while connected to WhatsApp.
resource "google_logging_metric" "heartbeat" {
  name        = "${var.name}_heartbeat"
  description = "WhatsApp bot heartbeats (one every 5 minutes while connected)."
  filter      = "${local.bot_logs} AND jsonPayload.heartbeat=true"

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
  }

  depends_on = [google_project_service.this]
}

# No heartbeat for 20 minutes = the bot is down or disconnected.
resource "google_monitoring_alert_policy" "bot_down" {
  count = var.alert_email == "" ? 0 : 1

  display_name          = "WhatsApp bot is down"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "No heartbeat for 25 minutes"
    condition_absent {
      filter   = "metric.type=\"logging.googleapis.com/user/${google_logging_metric.heartbeat.name}\" AND resource.type=one_of(\"gce_instance\", \"k8s_container\")"
      duration = "1500s"
      # 10-minute windows (heartbeats come every 5) and one total across all series, so neither a late
      # count nor a leftover series can look like "absent". Fires after 25 minutes without a heartbeat.
      aggregations {
        alignment_period     = "600s"
        per_series_aligner   = "ALIGN_SUM"
        cross_series_reducer = "REDUCE_SUM"
      }
    }
  }

  documentation {
    content   = "No heartbeat from the bot for 25 minutes.\n\nOn the VM: `gcloud compute ssh ${google_compute_instance.bot.name} --zone ${var.zone} --tunnel-through-iap -- sudo journalctl -u whatsapp-bot -n 100`\n\nOn GKE: `kubectl -n wfb get pods` and `kubectl -n wfb logs deploy/wfb-bot -c bot --tail 100`"
    mime_type = "text/markdown"
  }
}

# Problems that need a human: logged out of WhatsApp, or another copy is running.
resource "google_monitoring_alert_policy" "bot_needs_attention" {
  count = var.alert_email == "" ? 0 : 1

  display_name          = "WhatsApp bot needs attention"
  combiner              = "OR"
  notification_channels = local.channels

  conditions {
    display_name = "Logged out or another copy connected"
    condition_matched_log {
      filter = "${local.bot_logs} AND (\"Logged out from WhatsApp\" OR \"code 440\")"
    }
  }

  alert_strategy {
    notification_rate_limit {
      period = "3600s"
    }
    auto_close = "86400s"
  }

  documentation {
    content   = "Logged out: re-link the bot (see infra/README.md, 'Link WhatsApp'). Code 440: stop the other copy (on your Mac, or the VM and GKE both running: check VM_RUNNING and DEPLOY_TARGET)."
    mime_type = "text/markdown"
  }
}
