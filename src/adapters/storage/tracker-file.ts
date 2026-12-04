/** Keeps every chat's trades and watchlist in a small JSON file next to the WhatsApp login (survives restarts). */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logger } from '../../core/types.js';
import type {
  ChatBook,
  ClosedTrade,
  Trade,
  TrackerState,
  TrackerStore,
  WatchItem,
} from '../../services/tracker/tracker.js';

type Raw = Record<string, unknown>;
const isObject = (v: unknown): v is Raw => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function readTrade(v: unknown): Trade | null {
  if (!isObject(v) || !str(v.symbol) || !positive(v.entry) || !positive(v.tp) || !positive(v.sl)) return null;
  const trade: Trade = {
    symbol: v.symbol,
    entry: v.entry,
    tp: v.tp,
    sl: v.sl,
    openedAt: str(v.openedAt) ? v.openedAt : new Date(0).toISOString(),
  };
  if (v.nearTpSent === true) trade.nearTpSent = true;
  if (v.nearSlSent === true) trade.nearSlSent = true;
  return trade;
}

function readWatch(v: unknown): WatchItem | null {
  if (!isObject(v) || !str(v.symbol)) return null;
  const item: WatchItem = { symbol: v.symbol, addedAt: str(v.addedAt) ? v.addedAt : new Date(0).toISOString() };
  if (positive(v.above)) item.above = v.above;
  if (positive(v.below)) item.below = v.below;
  if (v.nearAboveSent === true) item.nearAboveSent = true;
  if (v.nearBelowSent === true) item.nearBelowSent = true;
  return item;
}

function readClosed(v: unknown): ClosedTrade | null {
  if (!isObject(v) || !str(v.symbol) || !positive(v.entry) || !positive(v.exit)) return null;
  const reason = v.reason === 'tp' || v.reason === 'sl' ? v.reason : 'closed';
  return {
    symbol: v.symbol,
    entry: v.entry,
    exit: v.exit,
    reason,
    closedAt: str(v.closedAt) ? v.closedAt : new Date(0).toISOString(),
  };
}

const keep = <T>(items: unknown[], read: (v: unknown) => T | null): T[] =>
  items.map(read).filter((x): x is T => x !== null);

export class JsonFileTrackerStore implements TrackerStore {
  constructor(
    private readonly path: string,
    private readonly logger?: Logger,
  ) {}

  load(): TrackerState {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch {
      return {}; // no file yet, or unreadable: start fresh
    }
    const state: TrackerState = {};
    if (!isObject(parsed)) return state;
    for (const [chatId, value] of Object.entries(parsed)) {
      if (!isObject(value)) continue;
      const book: ChatBook = {
        trades: keep(list(value.trades), readTrade),
        watch: keep(list(value.watch), readWatch),
        closed: keep(list(value.closed), readClosed),
      };
      state[chatId] = book;
    }
    return state;
  }

  save(state: TrackerState): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const temp = `${this.path}.tmp`;
      writeFileSync(temp, JSON.stringify(state, null, 2));
      renameSync(temp, this.path); // never leaves a half-written file
    } catch (error) {
      this.logger?.warn({ error: String(error), path: this.path }, 'Could not save the trades and watchlist');
    }
  }
}
