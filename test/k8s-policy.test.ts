/**
 * Names that must match across files for the bot to work on GKE. A mismatch here doesn't fail any
 * build: the pod just can't read its secret or its backup, or Prometheus scrapes nothing, at runtime.
 * - Terraform grants Google access to one Kubernetes identity (namespace + service account); the chart
 *   and the add-ons must run as exactly that identity (Workload Identity, no keys).
 * - The chart reads secrets by their Secret Manager names, which Terraform creates.
 * - The alerts and dashboard look for job="whatsapp-finance-bot": the Service must have that name.
 * - The bot must run as one copy only: WhatsApp allows a single logged-in client.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

const read = (path: string): string => readFileSync(path, 'utf8');
const chart = 'deploy/helm/wfb-bot';
const templates = readdirSync(join(chart, 'templates'))
  .map((file) => read(join(chart, 'templates', file)))
  .join('\n');
const gke = read('infra/terraform/gke.tf');
const secrets = read('infra/terraform/secrets.tf');
const values = read(join(chart, 'values.yaml'));
const deploy = read('.github/workflows/deploy.yml');
const platform = read('.github/workflows/platform.yml');

/** Kubernetes identities Terraform gives Google access to, as "namespace/serviceaccount". */
const grantedIdentities = [...gke.matchAll(/\/ns\/([a-z0-9-]+)\/sa\/([a-z0-9-]+)/g)].map(([, ns, sa]) => `${ns}/${sa}`);

/** Secret Manager names Terraform creates (var.name is "wfb"). */
const terraformSecrets = [...secrets.matchAll(/secret_id\s*=\s*"\$\{var\.name\}-([a-z0-9-]+)"/g)].map(
  ([, suffix]) => `wfb-${suffix}`,
);

test('the bot runs as the Kubernetes identity Terraform grants the backup bucket to', () => {
  assert.ok(grantedIdentities.includes('wfb/wfb-bot'), `granted: ${grantedIdentities.join(', ')}`);
  assert.match(templates, /kind: ServiceAccount\s+metadata:\s+name: wfb-bot\b/);
  assert.match(templates, /serviceAccountName: wfb-bot\b/);
  assert.match(deploy, /NAMESPACE: wfb\n/, 'Deploy must install the chart into namespace wfb');
});

test('External Secrets runs as the identity Terraform lets read Secret Manager', () => {
  assert.ok(grantedIdentities.includes('external-secrets/external-secrets'));
  // The chart's service account is named after the release; the release and namespace are both "external-secrets".
  assert.match(platform, /helm upgrade --install external-secrets external-secrets\/external-secrets/);
  assert.match(platform, /--namespace external-secrets\b/);
});

test('every secret the cluster reads exists in Terraform', () => {
  const remote = /remoteSecret:\s*([a-z0-9-]+)/.exec(values)?.[1];
  assert.ok(remote, 'values.yaml must name settings.remoteSecret');
  assert.ok(terraformSecrets.includes(remote), `${remote} not in ${terraformSecrets.join(', ')}`);
  const platformKeys = [...read('deploy/k8s/platform/secret-store.yaml').matchAll(/key:\s*([a-z0-9-]+)/g)].map(
    ([, key]) => key ?? '',
  );
  assert.ok(platformKeys.length > 0, 'secret-store.yaml must read at least one secret');
  for (const key of platformKeys) {
    assert.ok(terraformSecrets.includes(key), `${key} not in ${terraformSecrets.join(', ')}`);
  }
});

test('the metrics Service has the job name the alerts and dashboard use', () => {
  const alerts = read('deploy/docker/monitoring/alerts.yml');
  assert.match(alerts, /job="whatsapp-finance-bot"/);
  assert.match(templates, /kind: Service\s+metadata:\s+name: whatsapp-finance-bot\b/);
});

test('exactly one copy of the bot, never two at once', () => {
  assert.match(templates, /replicas: 1\n/);
  assert.match(templates, /type: Recreate\b/);
  assert.doesNotMatch(templates, /kind: HorizontalPodAutoscaler/);
  // The VM and GKE must not both run it: the VM deploy job is skipped when the target is GKE.
  assert.match(deploy, /vars\.DEPLOY_TARGET != 'gke'/);
  assert.match(deploy, /vars\.DEPLOY_TARGET == 'gke'/);
});

test('the bot namespace enforces the restricted Pod Security level', () => {
  const namespaces = read('deploy/k8s/platform/namespaces.yaml');
  assert.match(namespaces, /name: wfb\n\s+labels:\n\s+pod-security\.kubernetes\.io\/enforce: restricted/);
});

test('the add-on versions the Platform workflow installs are pinned', () => {
  const versions = read('deploy/k8s/platform/versions.env');
  assert.match(versions, /^ESO_CHART_VERSION=\d+\.\d+\.\d+$/m);
  assert.match(versions, /^KPS_CHART_VERSION=\d+\.\d+\.\d+$/m);
});
