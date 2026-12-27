/**
 * The gateway's queue of work for the workers, in memory: the gateway is a single pod, and a WhatsApp message that
 * is being answered when the gateway stops was lost before the split too.
 *
 * A worker leases a job and must renew the lease while it works. When a worker dies its lease runs out and another
 * worker gets the job. Only the first result of a job counts, so nobody gets the same answer twice.
 */
import { randomUUID } from 'node:crypto';
import { JOBS } from '../../config/constants.js';
import { UserInputError } from '../../core/errors.js';
import { metrics } from '../../core/metrics.js';
import type { Logger } from '../../core/types.js';
import {
  fromFailure,
  type JobKind,
  type JobMap,
  type JobOutcome,
  type JobRequest,
  type LeasedJob,
} from './job-types.js';

interface Entry {
  job: LeasedJob;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  queuedAt: number;
  attempts: number;
  lease?: { worker: string; startedAt: number; until: number };
}

export interface JobQueueOptions {
  logger?: Logger | undefined;
  now?: () => number;
}

export class JobQueue {
  /** Every open job, oldest first. */
  private readonly entries = new Map<string, Entry>();
  private readonly waiters = new Set<() => void>();
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly options: JobQueueOptions = {}) {
    this.now = options.now ?? Date.now;
    this.report();
  }

  /** Adds a job; resolves with the worker's result. */
  submit<K extends JobKind>(kind: K, input: JobMap[K]['input']): Promise<JobMap[K]['output']> {
    if (this.entries.size >= JOBS.maxOpen)
      return Promise.reject(new UserInputError('⏳ Too many questions right now. Try again in a minute.'));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      this.entries.set(id, {
        job: { ...({ kind, input } as JobRequest), id },
        resolve: resolve as (value: unknown) => void,
        reject,
        queuedAt: this.now(),
        attempts: 0,
      });
      this.report();
      this.wakeOne();
    });
  }

  /** The oldest waiting job, or null. */
  lease(worker: string): LeasedJob | null {
    this.sweep();
    for (const entry of this.entries.values()) {
      if (entry.lease) continue;
      const now = this.now();
      entry.attempts += 1;
      entry.lease = { worker, startedAt: now, until: now + JOBS.leaseMs };
      this.report();
      return entry.job;
    }
    return null;
  }

  /** Like lease(), but waits up to `timeoutMs` for a job to arrive. */
  async waitAndLease(worker: string, timeoutMs: number, signal?: AbortSignal): Promise<LeasedJob | null> {
    const deadline = this.now() + timeoutMs;
    for (;;) {
      if (signal?.aborted) {
        this.wakeOne(); // this waiter may have used up the wake-up meant for a new job
        return null;
      }
      const job = this.lease(worker);
      if (job) return job;
      const left = deadline - this.now();
      if (left <= 0) return null;
      await this.nextWake(left, signal);
    }
  }

  /** The worker is still busy with this job. False: the job is no longer this worker's. */
  renew(id: string, worker: string): boolean {
    const lease = this.entries.get(id)?.lease;
    if (lease?.worker !== worker) return false;
    lease.until = this.now() + JOBS.leaseMs;
    return true;
  }

  /** The job never reached the worker (its connection closed): back in line, and it doesn't count as a try. */
  release(id: string, worker: string): void {
    const entry = this.entries.get(id);
    if (entry?.lease?.worker !== worker) return;
    delete entry.lease;
    entry.attempts -= 1;
    this.report();
    this.wakeOne();
  }

  /** Records a result. False when it came too late (another worker already has the job, or it's finished). */
  complete(id: string, worker: string, outcome: JobOutcome): boolean {
    const entry = this.entries.get(id);
    if (entry?.lease?.worker !== worker) return false;
    this.finish(entry, outcome.ok ? 'success' : 'error');
    if (outcome.ok) entry.resolve(outcome.value);
    else entry.reject(fromFailure(outcome.error));
    return true;
  }

  /** Jobs waiting or being worked on. */
  get open(): number {
    return this.entries.size;
  }

  get waiting(): number {
    return [...this.entries.values()].filter((e) => !e.lease).length;
  }

  start(): void {
    this.stop();
    this.timer = setInterval(() => {
      this.sweep();
    }, JOBS.sweepMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Takes jobs back from workers that went quiet, and gives up on jobs that waited or ran too long. */
  sweep(): void {
    const now = this.now();
    let freed = 0;
    for (const entry of this.entries.values()) {
      const { lease, job } = entry;
      if (!lease) {
        if (now - entry.queuedAt >= JOBS.maxWaitMs) this.giveUp(entry, 'no worker took the job in time');
      } else if (now - lease.startedAt >= JOBS.maxRunMs) {
        this.giveUp(entry, 'the job ran too long');
      } else if (now >= lease.until) {
        if (entry.attempts >= JOBS.maxAttempts) {
          this.giveUp(entry, 'the workers stopped while answering');
          continue;
        }
        this.options.logger?.warn({ job: job.id, kind: job.kind, worker: lease.worker }, 'worker went quiet, retrying');
        delete entry.lease;
        entry.queuedAt = now;
        freed += 1;
      }
    }
    if (freed) this.report();
    for (; freed > 0; freed--) this.wakeOne();
  }

  private giveUp(entry: Entry, reason: string): void {
    this.options.logger?.error({ job: entry.job.id, kind: entry.job.kind, reason }, 'job abandoned');
    this.finish(entry, 'abandoned');
    entry.reject(new UserInputError("⏳ I couldn't get to that in time. Please try again in a minute."));
  }

  private finish(entry: Entry, result: 'success' | 'error' | 'abandoned'): void {
    this.entries.delete(entry.job.id);
    metrics.jobFinished(entry.job.kind, result, (this.now() - entry.queuedAt) / 1000);
    this.report();
  }

  private report(): void {
    metrics.jobsOpen(this.open, this.waiting);
  }

  private wakeOne(): void {
    const next = this.waiters.values().next();
    if (!next.done) next.value();
  }

  private nextWake(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.waiters.delete(done);
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      signal?.addEventListener('abort', done, { once: true });
      this.waiters.add(done);
    });
  }
}
