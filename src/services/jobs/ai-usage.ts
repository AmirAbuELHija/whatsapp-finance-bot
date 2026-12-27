/**
 * One view of the free Gemini quota and of resting models for all workers. The gateway keeps the totals (and saves
 * them on its disk, as before); each worker reports what it used since its last report and gets the totals back.
 */
import type { QuotaTracker } from '../../adapters/llm/gemini/gemini-quota.js';
import type { ModelHealth } from '../../adapters/llm/gemini/gemini-models.js';

export interface AiUsage {
  day: string;
  /** Requests per model: today's totals from the gateway, or what was used since the last report from a worker. */
  counts: Record<string, number>;
  /** Resting models and when each comes back. */
  resting: Record<string, number>;
}

export interface AiState {
  quota: QuotaTracker;
  health: ModelHealth;
}

const difference = (a: Record<string, number>, b: Record<string, number>): Record<string, number> =>
  Object.fromEntries(
    Object.entries(a)
      .map(([model, n]): [string, number] => [model, n - (b[model] ?? 0)])
      .filter(([, n]) => n > 0),
  );

/** Only model names with sensible numbers: a report ends up in the state files on the gateway's disk. */
const cleaned = (values: Record<string, unknown>): Record<string, number> =>
  Object.fromEntries(
    Object.entries(values)
      .filter(([key, n]) => /^[\w./:|-]{1,100}$/.test(key) && Number.isFinite(n))
      .map(([key, n]) => [key, Number(n)]),
  );

export class GatewayUsage {
  constructor(private readonly ai: AiState) {}

  /** Adds a worker's report; returns the totals. */
  exchange(report: AiUsage): AiUsage {
    this.ai.quota.addUsage(report.day, cleaned(report.counts));
    this.ai.health.merge(cleaned(report.resting));
    return this.totals();
  }

  totals(): AiUsage {
    return { ...this.ai.quota.snapshot(), resting: this.ai.health.snapshot() };
  }
}

export class WorkerUsage {
  private day: string;
  /** Counts the gateway already knows about. */
  private reported: Record<string, number>;

  constructor(private readonly ai: AiState) {
    ({ day: this.day, counts: this.reported } = ai.quota.snapshot());
  }

  /** What to send now. Call `failed` with it when it didn't arrive, so it is sent again. */
  take(): AiUsage {
    const { day, counts } = this.ai.quota.snapshot();
    const report = {
      day,
      counts: difference(counts, day === this.day ? this.reported : {}),
      resting: this.ai.health.snapshot(),
    };
    this.day = day;
    this.reported = counts;
    return report;
  }

  failed(report: AiUsage): void {
    if (report.day === this.day) this.reported = difference(this.reported, report.counts);
  }

  /** The gateway's totals, plus what this worker used while the report was on its way. */
  apply(totals: AiUsage): void {
    const { day, counts } = this.ai.quota.snapshot();
    this.ai.health.merge(totals.resting);
    if (totals.day !== day) return;
    const unreported = difference(counts, day === this.day ? this.reported : {});
    this.ai.quota.replace(day, totals.counts);
    this.ai.quota.addUsage(day, unreported);
    this.day = day;
    this.reported = { ...totals.counts };
  }
}
