/** What the gateway and the workers say to each other: JSON over HTTP inside the cluster. */
import { scryptSync } from 'node:crypto';
import type { AppConfig } from '../../config/env.js';
import type { AiUsage } from '../../services/jobs/ai-usage.js';
import type { JobOutcome, LeasedJob } from '../../services/jobs/job-types.js';

export interface LeaseRequest {
  worker: string;
  /** False: answer at once, even without a job (a new worker first wants to know the gateway is there). */
  wait: boolean;
  usage: AiUsage;
}
export interface LeaseResponse {
  job: LeasedJob | null;
  usage: AiUsage;
}
export interface RenewRequest {
  worker: string;
  id: string;
}
export interface ResultRequest {
  worker: string;
  id: string;
  outcome: JobOutcome;
  usage: AiUsage;
}

export const PATHS = { lease: '/jobs/lease', renew: '/jobs/renew', result: '/jobs/result' } as const;

/**
 * Both pods read the same .env, so they can agree on a password without a new secret. The network policy already
 * lets only workers in; this is the second lock.
 */
export function jobsToken(config: Pick<AppConfig, 'gemini' | 'llm'>): string {
  // scrypt, not a plain hash: the token must not make it any easier to guess the keys it comes from.
  return scryptSync(`${config.gemini.apiKey}\n${config.llm.apiKey}`, 'wfb-jobs', 32).toString('hex');
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

function pack(value: unknown): unknown {
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString('base64') };
  if (value instanceof Date) return { $date: value.toISOString() };
  if (Array.isArray(value)) return value.map(pack);
  if (isObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, pack(v)]));
  return value;
}

function unpack(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(unpack);
  if (!isObject(value)) return value;
  if (typeof value.$bytes === 'string') return new Uint8Array(Buffer.from(value.$bytes, 'base64'));
  if (typeof value.$date === 'string') return new Date(value.$date);
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unpack(v)]));
}

/** JSON that also carries files (bytes) and dates. */
export const encode = (value: unknown): string => JSON.stringify(pack(value));
export const decode = (text: string): unknown => unpack(JSON.parse(text));
