/** Entry point: load settings, wire the services, connect to WhatsApp, shut down cleanly. */
import pino from 'pino';
import { createContainer } from './app/container.js';
import { runWorker } from './app/worker.js';
import { loadEnvFile } from './app/load-env.js';
import { configProblems, loadConfig } from './config/env.js';
import { TIMING } from './config/constants.js';
import { ConfigError } from './core/errors.js';
import { startWhatsApp, type WhatsAppConnection } from './adapters/whatsapp/baileys-connection.js';
import { BaileysTransport } from './adapters/whatsapp/baileys-transport.js';
import { toInboundMessage } from './adapters/whatsapp/message-content.js';
import { jobsToken } from './adapters/jobs/job-protocol.js';
import { startJobServer } from './adapters/jobs/job-server.js';
import { startMetricsServer } from './adapters/monitoring/metrics-server.js';
import { metrics } from './core/metrics.js';
import { GatewayUsage } from './services/jobs/ai-usage.js';
import { JobQueue } from './services/jobs/job-queue.js';

async function main(): Promise<void> {
  const envFile = loadEnvFile();
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`❌ ${error.message}`);
      process.exit(1);
    }
    throw error;
  }
  const logger = pino({ level: config.logLevel });

  const problems = configProblems(config);
  if (problems.length) {
    for (const p of problems) logger.error(p);
    process.exit(1);
  }
  if (config.role === 'worker') {
    runWorker(config, logger);
    return;
  }
  if (config.access.allowEveryone) {
    logger.warn('ALLOW_EVERYONE=true: anyone who can message this account can use the bot and spend your AI quota');
  } else if (!config.access.allowedUsers.length && !config.access.allowedGroups.length) {
    logger.warn(
      'ALLOWED_USERS and ALLOWED_GROUPS are empty: only messages you send from this account will trigger the bot',
    );
  }

  const queue = config.role === 'gateway' ? new JobQueue({ logger }) : undefined;
  const app = createContainer(config, logger, queue ? { queue } : {});
  if (!app.video.enabled) logger.info('YouTube summaries are off: add a free GEMINI_API_KEY to .env to turn them on');
  logger.info(
    {
      envFile,
      image: config.image || undefined,
      mainAI: app.providers[0]?.name,
      backup: app.providers[1]?.name ?? 'none',
      platform: process.platform,
      role: config.role,
    },
    'Starting WhatsApp finance bot',
  );

  const state: { connection?: WhatsAppConnection } = {};
  const metricsServer = config.monitoring.enabled
    ? startMetricsServer({
        host: config.monitoring.host,
        port: config.monitoring.port,
        isReady: () => state.connection?.isOpen ?? false,
        logger,
      })
    : undefined;
  metrics.whatsappConnected(false);
  queue?.start();
  const jobServer = queue
    ? startJobServer({
        host: config.jobs.host,
        port: config.jobs.port,
        token: jobsToken(config),
        queue,
        usage: new GatewayUsage(app.ai),
        logger,
      })
    : undefined;
  const shutdown = (signal: string, code = 0): void => {
    logger.info({ signal }, 'Shutting down');
    metricsServer?.close();
    jobServer?.close();
    queue?.stop();
    app.autoSummary.stop();
    app.tracker.stop();
    state.connection?.close();
    logger.flush();
    process.exit(code);
  };
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      shutdown(signal);
    });
  }
  process.on('unhandledRejection', (reason) => {
    logger.error({ error: String(reason) }, 'unhandled rejection');
  });

  state.connection = await startWhatsApp({
    authDir: config.whatsapp.authDir,
    pairingNumber: config.whatsapp.pairingNumber,
    trigger: config.bot.trigger,
    logger,
    onMessage: async (sock, raw) => {
      const message = toInboundMessage(raw);
      if (!message) return;
      const started = performance.now();
      try {
        await app.handler.handle(new BaileysTransport(sock), message);
        metrics.messageHandled('success', (performance.now() - started) / 1000);
      } catch (error) {
        metrics.messageHandled('error', (performance.now() - started) / 1000);
        throw error;
      }
    },
    onFatal: (reason) => {
      // Exit code 3 = a person must act (re-link, or stop the other copy): service managers should not
      // restart in a loop (see infra/vm: RestartPreventExitStatus=3).
      shutdown(reason, 3);
    },
  });

  // The automatic daily summary ("@bot auto on 23:15") posts through whichever socket is connected.
  // Trade (TP / SL) and watchlist alerts also post on their own, once a minute while US stocks trade.
  const transport = () => (state.connection?.isOpen ? new BaileysTransport(state.connection.socket) : null);
  app.autoSummary.start(transport);
  app.tracker.start(transport);

  // Heartbeat for monitoring, and a watchdog: if WhatsApp stays disconnected too long, exit so the
  // service manager (systemd / Docker / PM2) starts a fresh process.
  setInterval(() => {
    const connection = state.connection;
    if (!connection) return;
    if (connection.isOpen) {
      logger.info({ heartbeat: true, rssMb: Math.round(process.memoryUsage().rss / 1_048_576) }, 'heartbeat');
      return;
    }
    const downMs = Date.now() - connection.lastOpenAt;
    logger.warn({ downMinutes: Math.round(downMs / 60_000) }, 'WhatsApp is disconnected');
    if (downMs > TIMING.maxDisconnectedMs) shutdown('watchdog: disconnected too long', 1);
  }, TIMING.heartbeatMs).unref();
}

await main();
