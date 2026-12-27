/**
 * Small HTTP server for operations only: /healthz (process alive), /readyz (WhatsApp connected)
 * and /metrics (Prometheus). Bound to 127.0.0.1 by default; in Docker Compose it listens on the
 * container network so Prometheus can scrape it, and no host port is published for the bot.
 */
import { createServer, type Server } from 'node:http';
import { renderMetrics } from '../../core/metrics.js';
import type { Logger } from '../../core/types.js';

export interface MetricsServerOptions {
  host: string;
  port: number;
  /** True while WhatsApp (a worker: the gateway) is connected; drives /readyz. */
  isReady: () => boolean;
  /** What /readyz says when not ready. */
  notReady?: string;
  logger?: Logger;
}

export function startMetricsServer(options: MetricsServerOptions): Server {
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'text/plain' }).end('method not allowed\n');
      return;
    }
    if (path === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"status":"ok"}\n');
      return;
    }
    if (path === '/readyz') {
      const ready = options.isReady();
      res
        .writeHead(ready ? 200 : 503, { 'content-type': 'application/json' })
        .end(`${JSON.stringify({ status: ready ? 'ready' : (options.notReady ?? 'whatsapp-disconnected') })}\n`);
      return;
    }
    if (path === '/metrics') {
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' }).end(renderMetrics());
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not found\n');
  });
  server.on('error', (error) => {
    options.logger?.error({ error: String(error) }, 'metrics server failed');
  });
  server.listen(options.port, options.host, () => {
    // No host/port values in the log: they come from the environment, and CodeQL
    // (correctly, by its rules) treats logging env-derived values as clear-text
    // logging of sensitive information.
    options.logger?.info('metrics server listening (/healthz /readyz /metrics)');
  });
  // Monitoring must never keep an otherwise-finished process alive on its own.
  server.unref();
  return server;
}
