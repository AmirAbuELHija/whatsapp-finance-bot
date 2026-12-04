/** Keeps the automatic-summary settings in a small JSON file next to the WhatsApp login (survives restarts). */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logger } from '../../core/types.js';
import type { AutoSummaryEntry, AutoSummaryState, AutoSummaryStore } from '../../services/schedule/auto-summary.js';

const TIME = /^\d{2}:\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function readEntry(value: unknown): AutoSummaryEntry | null {
  if (!value || typeof value !== 'object') return null;
  const { time, enabled, lastSent } = value as Record<string, unknown>;
  if (typeof time !== 'string' || !TIME.test(time)) return null;
  const entry: AutoSummaryEntry = { time, enabled: enabled === true };
  if (typeof lastSent === 'string' && DATE.test(lastSent)) entry.lastSent = lastSent;
  return entry;
}

export class JsonFileAutoSummaryStore implements AutoSummaryStore {
  constructor(
    private readonly path: string,
    private readonly logger?: Logger,
  ) {}

  load(): AutoSummaryState {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch {
      return {}; // no file yet, or unreadable: start fresh
    }
    const state: AutoSummaryState = {};
    if (!parsed || typeof parsed !== 'object') return state;
    for (const [chatId, value] of Object.entries(parsed)) {
      const entry = readEntry(value);
      if (entry) state[chatId] = entry;
    }
    return state;
  }

  save(state: AutoSummaryState): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const temp = `${this.path}.tmp`;
      writeFileSync(temp, JSON.stringify(state, null, 2));
      renameSync(temp, this.path); // never leaves a half-written file
    } catch (error) {
      this.logger?.warn({ error: String(error), path: this.path }, 'Could not save the automatic summary settings');
    }
  }
}
