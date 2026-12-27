/** The worker's loop: ask the gateway for a job, do it, bring the result back. */
import { setTimeout as sleep } from 'node:timers/promises';
import { JOBS } from '../../config/constants.js';
import { UpstreamError, messageOf, statusOf } from '../../core/errors.js';
import type { Logger } from '../../core/types.js';
import type { WorkerUsage } from '../../services/jobs/ai-usage.js';
import { toFailure, type JobOutcome, type LeasedJob } from '../../services/jobs/job-types.js';
import {
  PATHS,
  decode,
  encode,
  type LeaseRequest,
  type LeaseResponse,
  type RenewRequest,
  type ResultRequest,
} from './job-protocol.js';

export interface JobWorkerOptions {
  /** Unique per process (the pod's name). */
  name: string;
  gatewayUrl: string;
  token: string;
  /** Jobs done at the same time. */
  concurrency: number;
  run: (job: LeasedJob) => Promise<unknown>;
  usage: WorkerUsage;
  logger: Logger;
  retryMs?: number;
  renewMs?: number;
}

export class JobWorker {
  private readonly stopping = new AbortController();
  private loops: Promise<void>[] = [];
  private lastContact = 0;

  constructor(private readonly options: JobWorkerOptions) {}

  /** True while the gateway answers. */
  get isConnected(): boolean {
    return Date.now() - this.lastContact < JOBS.workerGoneMs;
  }

  start(): void {
    this.loops = Array.from({ length: this.options.concurrency }, () => this.loop());
  }

  /** Takes no new work and waits until the current jobs are done. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await Promise.all(this.loops);
  }

  private isStopped(): boolean {
    return this.stopping.signal.aborted;
  }

  private async loop(): Promise<void> {
    const { logger, retryMs = JOBS.retryMs } = this.options;
    while (!this.isStopped()) {
      let job: LeasedJob | null;
      try {
        job = await this.lease();
      } catch (error) {
        if (this.isStopped()) return;
        logger.warn(
          { error: messageOf(error) },
          statusOf(error) === 401
            ? 'The gateway refused this worker: their settings differ. Restart both deployments.'
            : 'Could not reach the gateway, trying again',
        );
        await sleep(retryMs, undefined, { signal: this.stopping.signal }).catch(() => undefined);
        continue;
      }
      if (job) await this.work(job);
    }
  }

  private async lease(): Promise<LeasedJob | null> {
    const report = this.options.usage.take();
    try {
      const body: LeaseRequest = { worker: this.options.name, wait: this.isConnected, usage: report };
      const reply = (await this.post(PATHS.lease, body, this.stopping.signal)) as LeaseResponse;
      this.options.usage.apply(reply.usage);
      return reply.job;
    } catch (error) {
      this.options.usage.failed(report);
      throw error;
    }
  }

  private async work(job: LeasedJob): Promise<void> {
    const { logger, name, run, renewMs = JOBS.renewMs } = this.options;
    const started = Date.now();
    const renewing = setInterval(() => {
      const body: RenewRequest = { worker: name, id: job.id };
      this.post(PATHS.renew, body).catch((error: unknown) => {
        logger.warn({ job: job.id, error: messageOf(error) }, 'could not renew the job');
      });
    }, renewMs);
    try {
      const outcome = await run(job).then(
        (value): JobOutcome => ({ ok: true, value }),
        (error: unknown): JobOutcome => {
          logger.warn({ job: job.id, kind: job.kind, error: messageOf(error) }, 'job failed');
          return { ok: false, error: toFailure(error) };
        },
      );
      await this.deliver(job, outcome);
      logger.info({ job: job.id, kind: job.kind, ok: outcome.ok, ms: Date.now() - started }, 'job done');
    } finally {
      clearInterval(renewing);
    }
  }

  /** Never throws: a result that can't be delivered is dropped, and the gateway gives the job to someone else. */
  private async deliver(job: LeasedJob, outcome: JobOutcome): Promise<void> {
    const { logger, name, usage, retryMs = JOBS.retryMs } = this.options;
    for (let attempt = 1; attempt <= JOBS.deliverAttempts; attempt++) {
      const report = usage.take();
      try {
        const body: ResultRequest = { worker: name, id: job.id, outcome, usage: report };
        const reply = (await this.post(PATHS.result, body)) as { ok: boolean; usage: LeaseResponse['usage'] };
        usage.apply(reply.usage);
        if (!reply.ok) logger.warn({ job: job.id }, 'the result came too late');
        return;
      } catch (error) {
        usage.failed(report);
        logger.warn({ job: job.id, attempt, error: messageOf(error) }, 'could not deliver the result');
        // Too big for the gateway: say so instead of sending it again.
        if (statusOf(error) === 413)
          outcome = { ok: false, error: { type: 'other', message: 'The result was too big to send' } };
        if (attempt < JOBS.deliverAttempts) await sleep(retryMs);
      }
    }
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(JOBS.requestTimeoutMs);
    const response = await fetch(new URL(path, this.options.gatewayUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${this.options.token}`, 'content-type': 'application/json' },
      body: encode(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    const text = await response.text();
    if (!response.ok) throw new UpstreamError(`Gateway answered HTTP ${response.status}`, 'gateway', response.status);
    this.lastContact = Date.now();
    return decode(text);
  }
}
