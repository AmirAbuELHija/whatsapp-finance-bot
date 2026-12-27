/** The gateway's door for workers: they ask for work here and bring the results back. */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { JOBS } from '../../config/constants.js';
import { messageOf } from '../../core/errors.js';
import { metrics } from '../../core/metrics.js';
import type { Logger } from '../../core/types.js';
import type { GatewayUsage } from '../../services/jobs/ai-usage.js';
import type { JobQueue } from '../../services/jobs/job-queue.js';
import {
  PATHS,
  decode,
  encode,
  type LeaseRequest,
  type LeaseResponse,
  type RenewRequest,
  type ResultRequest,
} from './job-protocol.js';

export interface JobServerOptions {
  host: string;
  port: number;
  token: string;
  queue: JobQueue;
  usage: GatewayUsage;
  logger: Logger;
  /** How long a worker's question for work stays open. */
  pollMs?: number;
}

class TooLargeError extends Error {}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > JOBS.maxBodyBytes) throw new TooLargeError('too large');
    chunks.push(chunk as Buffer);
  }
  return decode(Buffer.concat(chunks).toString('utf8'));
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(encode(body));
}

export function startJobServer(options: JobServerOptions): Server {
  const { queue, usage, logger, pollMs = JOBS.pollMs } = options;
  const expected = Buffer.from(`Bearer ${options.token}`);
  const lastSeen = new Map<string, number>();

  const countWorkers = () => {
    for (const [worker, at] of lastSeen) if (Date.now() - at > JOBS.workerGoneMs) lastSeen.delete(worker);
    metrics.workersConnected(lastSeen.size);
  };
  const seen = (worker: string) => {
    if (!lastSeen.has(worker)) logger.info({ worker }, 'worker connected');
    lastSeen.set(worker, Date.now());
    countWorkers();
  };
  countWorkers();
  const counting = setInterval(countWorkers, JOBS.sweepMs);
  counting.unref();

  const authorized = (req: IncomingMessage): boolean => {
    const given = Buffer.from(req.headers.authorization ?? '');
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const lease = async (body: LeaseRequest, res: ServerResponse) => {
    const gone = new AbortController();
    res.on('close', () => {
      gone.abort();
    });
    usage.exchange(body.usage);
    const job = await queue.waitAndLease(body.worker, body.wait ? pollMs : 0, gone.signal);
    if (gone.signal.aborted) {
      if (job) queue.release(job.id, body.worker);
      return;
    }
    if (job) {
      res.on('close', () => {
        if (!res.writableFinished) queue.release(job.id, body.worker);
      });
    }
    const reply: LeaseResponse = { job, usage: usage.totals() };
    send(res, 200, reply);
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (!authorized(req)) {
      send(res, 401, { error: 'unauthorized' });
      return;
    }
    if (req.method !== 'POST') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }
    const body = await readBody(req);
    // Only our own workers get past the token, so their messages have the agreed shape.
    seen((body as { worker: string }).worker);
    switch (req.url) {
      case PATHS.lease:
        await lease(body as LeaseRequest, res);
        return;
      case PATHS.renew: {
        const { id, worker } = body as RenewRequest;
        send(res, 200, { ok: queue.renew(id, worker) });
        return;
      }
      case PATHS.result: {
        const { id, worker, outcome, usage: used } = body as ResultRequest;
        const totals = usage.exchange(used);
        send(res, 200, { ok: queue.complete(id, worker, outcome), usage: totals });
        return;
      }
      default:
        send(res, 404, { error: 'not found' });
    }
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      logger.warn({ error: messageOf(error) }, 'bad request from a worker');
      if (!res.headersSent) send(res, error instanceof TooLargeError ? 413 : 400, { error: 'bad request' });
    });
  });
  server.on('close', () => {
    clearInterval(counting);
  });
  server.on('error', (error) => {
    // Without this door no question gets an answer: stop, so the pod is restarted.
    logger.error({ error: messageOf(error) }, 'job server failed');
    process.exitCode = 1;
    process.kill(process.pid, 'SIGTERM');
  });
  server.listen(options.port, options.host, () => {
    logger.info('waiting for workers');
  });
  return server;
}
