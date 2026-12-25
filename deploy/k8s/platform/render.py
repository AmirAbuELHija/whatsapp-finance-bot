#!/usr/bin/env python3
"""Builds the cluster's monitoring inputs from the files the VM and Docker Compose already use, so the
alert rules, the Alertmanager config and the Grafana dashboards are written once, in
deploy/docker/monitoring/. The Platform workflow applies what this writes; CI renders and validates
the same output on every pull request.

    python3 deploy/k8s/platform/render.py <output-dir>

Writes:
  prometheusrule.yaml        alerts.yml as a PrometheusRule (kube-prometheus-stack loads it)
  alertmanager-values.yaml   alertmanager.yml as kube-prometheus-stack chart values
  dashboards-configmap.yaml  every dashboard JSON, labelled for Grafana's dashboard sidecar
"""

import json
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[3]
MONITORING = ROOT / "deploy" / "docker" / "monitoring"
NAMESPACE = "monitoring"
# kube-prometheus-stack's own rules include two alerts that fire all the time by design (Watchdog proves
# the alert pipeline works; InfoInhibitor mutes info alerts). Route them nowhere, so wiring a real
# receiver in alertmanager.yml later doesn't page you around the clock.
ALWAYS_FIRING = 'alertname=~"Watchdog|InfoInhibitor"'


def prometheus_rule() -> dict:
    alerts = yaml.safe_load((MONITORING / "alerts.yml").read_text())
    return {
        "apiVersion": "monitoring.coreos.com/v1",
        "kind": "PrometheusRule",
        "metadata": {"name": "wfb-alerts", "namespace": NAMESPACE},
        "spec": {"groups": alerts["groups"]},
    }


def alertmanager_values() -> dict:
    config = yaml.safe_load((MONITORING / "alertmanager.yml").read_text())
    receivers = config.setdefault("receivers", [])
    if not any(receiver.get("name") == "null" for receiver in receivers):
        receivers.append({"name": "null"})
    route = config.setdefault("route", {})
    route["routes"] = [{"matchers": [ALWAYS_FIRING], "receiver": "null"}] + route.get("routes", [])
    return {"alertmanager": {"config": config}}


def dashboards_configmap() -> dict:
    data = {}
    for dashboard in sorted((MONITORING / "grafana" / "dashboards").glob("*.json")):
        text = dashboard.read_text()
        json.loads(text)  # fail here, not in Grafana, if a dashboard is broken
        data[dashboard.name] = text
    if not data:
        sys.exit("no dashboards found")
    return {
        "apiVersion": "v1",
        "kind": "ConfigMap",
        "metadata": {
            "name": "wfb-dashboards",
            "namespace": NAMESPACE,
            "labels": {"grafana_dashboard": "1"},
        },
        "data": data,
    }


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(f"usage: {sys.argv[0]} <output-dir>")
    out = Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    outputs = {
        "prometheusrule.yaml": prometheus_rule(),
        "alertmanager-values.yaml": alertmanager_values(),
        "dashboards-configmap.yaml": dashboards_configmap(),
    }
    for name, document in outputs.items():
        (out / name).write_text(yaml.safe_dump(document, sort_keys=False, allow_unicode=True, width=1000))
        print(f"wrote {out / name}")


if __name__ == "__main__":
    main()
