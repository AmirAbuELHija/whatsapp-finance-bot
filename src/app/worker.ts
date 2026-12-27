/** BOT_ROLE=worker: answers questions for the gateway. Never touches WhatsApp or its login. */
import { hostname } from 'node:os';
import type { Logger as PinoLogger } from 'pino';
import { jobsToken } from '../adapters/jobs/job-protocol.js';
import { JobWorker } from '../adapters/jobs/job-worker.js';
import { startMetricsServer } from '../adapters/monitoring/metrics-server.js';
import type { AppConfig } from '../config/env.js';
import { WorkerUsage } from '../services/jobs/ai-usage.js';
import { createJobRunner } from '../services/jobs/brain.js';
import { createContainer } from './container.js';

export function runWorker(config: AppConfig, logger: PinoLogger): void {
  // Nothing is saved here: the gateway keeps the chat memory, the lists and the quota counts.
  const app = createContainer(config, logger, { memoryHealth: true });
  const worker = new JobWorker({
    name: hostname(),
    gatewayUrl: config.jobs.gatewayUrl,
    token: jobsToken(config),
    concurrency: config.jobs.concurrency,
    run: createJobRunner(app),
    usage: new WorkerUsage(app.ai),
    logger,
  });
  const metricsServer = config.monitoring.enabled
    ? startMetricsServer({
        host: config.monitoring.host,
        port: config.monitoring.port,
        isReady: () => worker.isConnected,
        notReady: 'no-gateway',
        logger,
      })
    : undefined;

  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      logger.info({ signal }, 'Finishing the current jobs, then stopping');
      void worker.stop().then(() => {
        metricsServer?.close();
        logger.flush();
        process.exit(0);
      });
    });
  }
  worker.start();
  logger.info({ concurrency: config.jobs.concurrency, image: config.image || undefined }, 'Worker started');
}
