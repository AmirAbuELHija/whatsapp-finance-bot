import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { startMetricsServer } from '../src/adapters/monitoring/metrics-server.js';
import { loadConfig } from '../src/config/env.js';
import { metrics, renderMetrics, resetMetrics } from '../src/core/metrics.js';

test('metrics: counters, gauges and histograms render in Prometheus format', () => {
  resetMetrics();
  metrics.whatsappConnected(true);
  metrics.whatsappReconnect();
  metrics.whatsappDisconnect('logged_out');
  metrics.messageHandled('success', 0.4);
  metrics.messageHandled('error', 12);
  metrics.providerRequest('ai', 'gemini', 'success');
  metrics.providerRequest('http', 'query1.finance.yahoo.com', 'error');

  const text = renderMetrics();
  assert.match(text, /# TYPE whatsapp_connected gauge\nwhatsapp_connected 1/);
  assert.match(text, /whatsapp_reconnects_total 1/);
  assert.match(text, /whatsapp_disconnects_total\{reason="logged_out"\} 1/);
  assert.match(text, /whatsapp_logouts_total 1/);
  assert.match(text, /bot_messages_handled_total\{result="success"\} 1/);
  assert.match(text, /bot_message_errors_total 1/);
  assert.match(text, /bot_message_handling_seconds_bucket\{le="0\.5",result="success"\} 1/);
  assert.match(text, /bot_message_handling_seconds_bucket\{le="\+Inf",result="error"\} 1/);
  assert.match(text, /bot_message_handling_seconds_count\{result="error"\} 1/);
  assert.match(text, /bot_provider_requests_total\{kind="ai",provider="gemini",result="success"\} 1/);
  assert.match(text, /bot_up 1/);
  assert.match(text, /process_resident_memory_bytes \d+/);
  assert.match(text, /bot_uptime_seconds [\d.]+/);
  resetMetrics();
});

test('metrics server: /healthz, /readyz and /metrics', async () => {
  resetMetrics();
  let ready = false;
  const server = startMetricsServer({ host: '127.0.0.1', port: 0, isReady: () => ready });
  try {
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: 'ok' });

    const notReady = await fetch(`${base}/readyz`);
    assert.equal(notReady.status, 503);
    ready = true;
    const readyRes = await fetch(`${base}/readyz`);
    assert.equal(readyRes.status, 200);

    metrics.whatsappConnected(true);
    const metricsRes = await fetch(`${base}/metrics`);
    assert.equal(metricsRes.status, 200);
    assert.match(metricsRes.headers.get('content-type') ?? '', /text\/plain/);
    assert.match(await metricsRes.text(), /whatsapp_connected 1/);

    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/healthz`, { method: 'POST' })).status, 405);
  } finally {
    server.close();
    resetMetrics();
  }
});

test('loadConfig: monitoring defaults and overrides', () => {
  const defaults = loadConfig({ LLM_API_KEY: 'k' });
  assert.deepEqual(defaults.monitoring, { enabled: true, host: '127.0.0.1', port: 9464 });

  const custom = loadConfig({
    LLM_API_KEY: 'k',
    METRICS_ENABLED: 'false',
    METRICS_HOST: '0.0.0.0',
    METRICS_PORT: '9999',
  });
  assert.deepEqual(custom.monitoring, { enabled: false, host: '0.0.0.0', port: 9999 });

  assert.throws(() => loadConfig({ LLM_API_KEY: 'k', METRICS_PORT: '70000' }), /METRICS_PORT/);
});
