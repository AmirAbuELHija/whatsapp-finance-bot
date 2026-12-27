/**
 * The work the gateway hands to workers. A job carries everything it needs (the chat's recent turns, pictures)
 * and its result carries everything back, so workers keep no state and any worker can take any job.
 */
import { AiProviderError, UserInputError, messageOf, statusOf } from '../../core/errors.js';
import type { ImageInput, NewsItem, OutgoingFile } from '../../core/types.js';
import type { Turn } from '../conversation/history.js';
import type { MarketSummaryResult } from '../summary/market-summary.js';

export interface JobMap {
  /** A question for the AI, with its tools. */
  ask: {
    input: {
      question: string;
      turns: readonly Turn[];
      senderName?: string | undefined;
      forceTool?: string | undefined;
      images?: ImageInput[] | undefined;
    };
    /** `turns`: what to add to the chat's memory. */
    output: { answer: string; files: OutgoingFile[]; turns: readonly Turn[] };
  };
  /** The market dashboard pictures ("@bot summary" and the automatic summary). */
  dashboard: { input: { language: string }; output: MarketSummaryResult };
  /** The text briefing on a topic. */
  briefing: { input: { topic: string; items: readonly NewsItem[]; language: string }; output: string };
}

export type JobKind = keyof JobMap;

export type JobRequest = { [K in JobKind]: { kind: K; input: JobMap[K]['input'] } }[JobKind];

export type LeasedJob = JobRequest & { id: string };

/** An error in a form that survives the trip between pods and still gives the user the right message. */
export interface JobFailure {
  type: 'user' | 'ai' | 'other';
  message: string;
  provider?: string | undefined;
  status?: number | undefined;
}

export type JobOutcome = { ok: true; value: unknown } | { ok: false; error: JobFailure };

export function toFailure(error: unknown): JobFailure {
  if (error instanceof UserInputError) return { type: 'user', message: error.message };
  if (error instanceof AiProviderError)
    return { type: 'ai', message: error.message, provider: error.provider, status: error.status };
  return { type: 'other', message: messageOf(error), status: statusOf(error) };
}

export function fromFailure(failure: JobFailure): Error {
  if (failure.type === 'user') return new UserInputError(failure.message);
  if (failure.type === 'ai') return new AiProviderError(failure.message, failure.provider ?? 'unknown', failure.status);
  return Object.assign(new Error(failure.message), failure.status === undefined ? {} : { status: failure.status });
}
