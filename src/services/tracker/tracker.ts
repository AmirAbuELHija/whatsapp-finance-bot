/**
 * Per-chat trades and watchlist. Each group keeps its own long trades (entry, take-profit, stop-loss) and watched
 * stocks (optional "above" / "below" price alerts). While US stocks trade (pre-market to after-hours, 04:00-20:00
 * New York time, on trading days) prices are checked once a minute in one batched call, and the chat that owns a
 * trade or alert gets a message when a level is near (1%) or reached. Each alert goes out once.
 */
import { UserInputError, messageOf } from '../../core/errors.js';
import { zonedParts } from '../../core/time/clock.js';
import { isUsTradingDay } from '../../core/time/us-market-calendar.js';
import type { ChatTransport, Logger, OutgoingFile } from '../../core/types.js';
import type { LivePrice, PriceFeed } from './price-feed.js';

export interface Trade {
  symbol: string;
  entry: number;
  tp: number;
  sl: number;
  /** ISO time it was added. */
  openedAt: string;
  nearTpSent?: boolean;
  nearSlSent?: boolean;
}

export interface ClosedTrade {
  symbol: string;
  entry: number;
  exit: number;
  /** "tp" / "sl" = the level was reached; "closed" = closed by hand. */
  reason: 'tp' | 'sl' | 'closed';
  closedAt: string;
}

export interface WatchItem {
  symbol: string;
  addedAt: string;
  above?: number;
  below?: number;
  nearAboveSent?: boolean;
  nearBelowSent?: boolean;
}

export interface ChatBook {
  trades: Trade[];
  watch: WatchItem[];
  /** The latest closed trades, newest first. */
  closed: ClosedTrade[];
}

export type TrackerState = Record<string, ChatBook>;

export interface TrackerStore {
  load(): TrackerState;
  save(state: TrackerState): void;
}

export class MemoryTrackerStore implements TrackerStore {
  constructor(private state: TrackerState = {}) {}
  load(): TrackerState {
    return structuredClone(this.state);
  }
  save(state: TrackerState): void {
    this.state = structuredClone(state);
  }
}

// ── Picture cards ────────────────────────────────────────────────────────────

export interface TradeRow extends Trade {
  price: number | null;
  /** Profit / loss from the entry, %. */
  plPct: number | null;
  /** How far the price still is from the take-profit / stop-loss, % of the price. */
  toTpPct: number | null;
  toSlPct: number | null;
}

export interface WatchRow extends WatchItem {
  price: number | null;
  changePct: number | null;
}

export interface CardHeader {
  /** e.g. "Fri, Dec 4 · 14:58 (Asia/Jerusalem)". */
  updated: string;
  /** "Pre-market", "Market open", "After-hours" or "Market closed". */
  session: string;
  source: string;
}

export interface TrackerRenderer {
  tradesCard(rows: readonly TradeRow[], closed: readonly ClosedTrade[], header: CardHeader): Promise<OutgoingFile>;
  watchlistCard(rows: readonly WatchRow[], header: CardHeader): Promise<OutgoingFile>;
}

// ── Rules ────────────────────────────────────────────────────────────────────

/** "Near" = within this % of a level. */
export const NEAR_PCT = 1;
export const LIMITS = { trades: 30, watch: 40, closed: 10 } as const;
const NEW_YORK = 'America/New_York';
/** Checked from the pre-market open (04:00) to the after-hours close (20:00), New York time. */
const EXTENDED = { from: 4 * 60, open: 9 * 60 + 30, close: 16 * 60, to: 20 * 60 } as const;

export type AlertKind = 'tp' | 'sl' | 'near-tp' | 'near-sl' | 'above' | 'below' | 'near-above' | 'near-below';

export interface TrackerAlert {
  kind: AlertKind;
  symbol: string;
  price: number;
  level: number;
  entry?: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;
export const pctChange = (from: number, to: number): number => ((to - from) / from) * 100;

/** Updates a trade's flags and returns its alerts. `done` = the trade reached its take-profit or stop-loss. */
export function checkTrade(trade: Trade, price: number): { alerts: TrackerAlert[]; done: 'tp' | 'sl' | null } {
  const base = { symbol: trade.symbol, price, entry: trade.entry };
  if (price >= trade.tp) return { alerts: [{ ...base, kind: 'tp', level: trade.tp }], done: 'tp' };
  if (price <= trade.sl) return { alerts: [{ ...base, kind: 'sl', level: trade.sl }], done: 'sl' };
  const alerts: TrackerAlert[] = [];
  if (!trade.nearTpSent && price >= trade.tp * (1 - NEAR_PCT / 100)) {
    trade.nearTpSent = true;
    alerts.push({ ...base, kind: 'near-tp', level: trade.tp });
  }
  if (!trade.nearSlSent && price <= trade.sl * (1 + NEAR_PCT / 100)) {
    trade.nearSlSent = true;
    alerts.push({ ...base, kind: 'near-sl', level: trade.sl });
  }
  return { alerts, done: null };
}

/** Updates a watched stock's levels (a reached level is removed) and returns its alerts. */
export function checkWatch(item: WatchItem, price: number): TrackerAlert[] {
  const alerts: TrackerAlert[] = [];
  const { symbol } = item;
  if (item.above != null) {
    if (price >= item.above) {
      alerts.push({ kind: 'above', symbol, price, level: item.above });
      delete item.above;
      delete item.nearAboveSent;
    } else if (!item.nearAboveSent && price >= item.above * (1 - NEAR_PCT / 100)) {
      item.nearAboveSent = true;
      alerts.push({ kind: 'near-above', symbol, price, level: item.above });
    }
  }
  if (item.below != null) {
    if (price <= item.below) {
      alerts.push({ kind: 'below', symbol, price, level: item.below });
      delete item.below;
      delete item.nearBelowSent;
    } else if (!item.nearBelowSent && price <= item.below * (1 + NEAR_PCT / 100)) {
      item.nearBelowSent = true;
      alerts.push({ kind: 'near-below', symbol, price, level: item.below });
    }
  }
  return alerts;
}

const money = (n: number): string =>
  n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: n >= 1 ? 2 : 5 });
const signed = (n: number): string => `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(1)}%`;

/** One WhatsApp line per alert. */
export function alertLine(alert: TrackerAlert): string {
  const { symbol, price, level, entry } = alert;
  const now = `now ${money(price)}`;
  const away = `${Math.abs(pctChange(price, level)).toFixed(1)}% away`;
  const fromEntry = entry != null ? ` · ${signed(pctChange(entry, price))} from entry ${money(entry)}` : '';
  switch (alert.kind) {
    case 'tp':
      return `🎯 *${symbol} reached take-profit ${money(level)}* · ${now}${fromEntry}`;
    case 'sl':
      return `🛑 *${symbol} hit stop-loss ${money(level)}* · ${now}${fromEntry}`;
    case 'near-tp':
      return `⚠️ *${symbol} is near take-profit ${money(level)}* · ${now} (${away})`;
    case 'near-sl':
      return `⚠️ *${symbol} is near stop-loss ${money(level)}* · ${now} (${away})`;
    case 'above':
      return `🔔 *${symbol} went above ${money(level)}* · ${now}`;
    case 'below':
      return `🔔 *${symbol} went below ${money(level)}* · ${now}`;
    case 'near-above':
    case 'near-below':
      return `👀 *${symbol} is near your ${alert.kind === 'near-above' ? 'above' : 'below'} alert ${money(level)}* · ${now} (${away})`;
  }
}

/** The US session at a moment: null = closed (weekend, holiday, or outside 04:00-20:00 New York time). */
export function usSession(ms: number): 'pre' | 'regular' | 'after' | null {
  const ny = zonedParts(ms, NEW_YORK);
  if (!isUsTradingDay(ny.date) || ny.minutes < EXTENDED.from || ny.minutes >= EXTENDED.to) return null;
  if (ny.minutes < EXTENDED.open) return 'pre';
  return ny.minutes < EXTENDED.close ? 'regular' : 'after';
}

const SESSION_LABEL = { pre: 'Pre-market', regular: 'Market open', after: 'After-hours' } as const;

// ── Parsing what people type ─────────────────────────────────────────────────

const SYMBOL = /^[A-Z0-9][A-Z0-9.\-^=]{0,11}$/;

export function parseSymbol(raw: string | undefined): string {
  const symbol = (raw ?? '').replace(/^\$/, '').toUpperCase();
  if (!SYMBOL.test(symbol)) throw new UserInputError(raw ? `"${raw}" doesn't look like a ticker.` : 'Which stock?');
  return symbol;
}

const NUMBER = /^\$?\d[\d,]*(\.\d+)?$/;
const toNumber = (raw: string): number => Number(raw.replace(/[$,]/g, ''));

/** "140 tp 155 sl 132", "entry=140 tp:155 stop 132", "tp155 sl132" → named numbers. */
export function parseLevels(args: readonly string[], names: Record<string, string>): Record<string, number> {
  const tokens = args
    .join(' ')
    .replace(/[:=]/g, ' ')
    .replace(/([a-z<>@])(\$?\d)/gi, '$1 $2')
    .split(/\s+/)
    .filter(Boolean);
  const out: Record<string, number> = {};
  for (let i = 0; i < tokens.length; i++) {
    const token = (tokens[i] ?? '').toLowerCase();
    if (NUMBER.test(token)) {
      if (!('first' in out)) out.first = toNumber(token);
      continue;
    }
    const name = names[token];
    const next = tokens[i + 1];
    if (!name) throw new UserInputError(`I don't understand "${tokens[i]}".`);
    if (!next || !NUMBER.test(next)) throw new UserInputError(`"${tokens[i]}" needs a price after it.`);
    out[name] = toNumber(next);
    i++;
  }
  for (const [name, value] of Object.entries(out)) {
    if (!(value > 0)) throw new UserInputError(`The ${name} price must be above 0.`);
  }
  return out;
}

const TRADE_WORDS: Record<string, string> = {
  entry: 'entry',
  e: 'entry',
  at: 'entry',
  '@': 'entry',
  buy: 'entry',
  tp: 'tp',
  target: 'tp',
  take: 'tp',
  takeprofit: 'tp',
  sl: 'sl',
  stop: 'sl',
  stoploss: 'sl',
};
const WATCH_WORDS: Record<string, string> = {
  above: 'above',
  over: 'above',
  '>': 'above',
  below: 'below',
  under: 'below',
  '<': 'below',
};

// ── The service ──────────────────────────────────────────────────────────────

export interface TrackerOptions {
  store: TrackerStore;
  feed: PriceFeed;
  renderer: TrackerRenderer;
  timeZone: string;
  logger?: Logger | undefined;
  now?: () => number;
  tickMs?: number;
}

export class TradeTracker {
  private state: TrackerState;
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => number;

  constructor(private readonly options: TrackerOptions) {
    this.state = options.store.load();
    this.now = options.now ?? Date.now;
  }

  book(chatId: string): ChatBook {
    return (this.state[chatId] ??= { trades: [], watch: [], closed: [] });
  }

  // Trades

  /** "NVDA 140 tp 155 sl 132" (no entry = the current price). Long trades: stop-loss < entry < take-profit. */
  async addTrade(chatId: string, args: readonly string[]): Promise<string> {
    const [rawSymbol, ...rest] = args;
    const symbol = parseSymbol(rawSymbol);
    const levels = parseLevels(rest, TRADE_WORDS);
    const book = this.book(chatId);
    if (book.trades.some((t) => t.symbol === symbol)) {
      throw new UserInputError(
        `${symbol} already has an open trade here. Change it with "@bot trade edit ${symbol} tp … sl …" or close it first.`,
      );
    }
    if (book.trades.length >= LIMITS.trades)
      throw new UserInputError(`This chat already tracks ${LIMITS.trades} trades.`);
    if (levels.tp == null || levels.sl == null) {
      throw new UserInputError(`Give both levels, e.g. "@bot trade add ${symbol} 140 tp 155 sl 132".`);
    }
    const live = await this.priceOf(symbol);
    const entry = levels.entry ?? levels.first ?? live.price;
    const trade: Trade = { symbol, entry, tp: levels.tp, sl: levels.sl, openedAt: new Date(this.now()).toISOString() };
    validateTrade(trade, live.price);
    book.trades.push(trade);
    this.save();
    return [
      `✅ *${symbol}* trade added (long)`,
      `Entry ${money(entry)} · TP ${money(trade.tp)} (${signed(pctChange(entry, trade.tp))}) · SL ${money(trade.sl)} (${signed(pctChange(entry, trade.sl))})`,
      `Now ${money(live.price)} (${signed(pctChange(entry, live.price))}). I'll post here near and at TP / SL.`,
    ].join('\n');
  }

  async editTrade(chatId: string, args: readonly string[]): Promise<string> {
    const [rawSymbol, ...rest] = args;
    const symbol = parseSymbol(rawSymbol);
    const trade = this.book(chatId).trades.find((t) => t.symbol === symbol);
    if (!trade) throw new UserInputError(`No open ${symbol} trade here. Send "@bot trades" to see them.`);
    const levels = parseLevels(rest, TRADE_WORDS);
    const next: Trade = {
      ...trade,
      entry: levels.entry ?? levels.first ?? trade.entry,
      tp: levels.tp ?? trade.tp,
      sl: levels.sl ?? trade.sl,
    };
    if (next.entry === trade.entry && next.tp === trade.tp && next.sl === trade.sl) {
      throw new UserInputError(`Tell me what to change, e.g. "@bot trade edit ${symbol} tp 160 sl 135".`);
    }
    const live = await this.priceOf(symbol).catch(() => null);
    validateTrade(next, live?.price ?? null);
    Object.assign(trade, next);
    // Moved levels get fresh "near" warnings.
    if (levels.tp != null) delete trade.nearTpSent;
    if (levels.sl != null) delete trade.nearSlSent;
    this.save();
    return `✏️ *${symbol}* updated: entry ${money(trade.entry)} · TP ${money(trade.tp)} · SL ${money(trade.sl)}`;
  }

  async closeTrade(chatId: string, args: readonly string[]): Promise<string> {
    const symbol = parseSymbol(args[0]);
    const book = this.book(chatId);
    const index = book.trades.findIndex((t) => t.symbol === symbol);
    const trade = book.trades[index];
    if (!trade) throw new UserInputError(`No open ${symbol} trade here.`);
    const given = args[1] && NUMBER.test(args[1]) ? toNumber(args[1]) : null;
    const exit = given ?? (await this.priceOf(symbol).catch(() => null))?.price ?? null;
    book.trades.splice(index, 1);
    this.record(book, trade, exit ?? trade.entry, 'closed');
    this.save();
    return exit == null
      ? `📕 *${symbol}* trade closed.`
      : `📕 *${symbol}* trade closed at ${money(exit)} (${signed(pctChange(trade.entry, exit))} from entry ${money(trade.entry)}).`;
  }

  async tradesCard(chatId: string): Promise<{ text: string; files: OutgoingFile[] }> {
    const book = this.book(chatId);
    if (!book.trades.length) {
      return {
        text: 'No open trades in this chat. Add one: "@bot trade add NVDA 140 tp 155 sl 132"',
        files: [],
      };
    }
    const prices = await this.prices(book.trades.map((t) => t.symbol));
    const rows: TradeRow[] = book.trades.map((t) => {
      const price = prices.get(t.symbol)?.price ?? null;
      return {
        ...t,
        price,
        plPct: price == null ? null : round2(pctChange(t.entry, price)),
        toTpPct: price == null ? null : round2(pctChange(price, t.tp)),
        toSlPct: price == null ? null : round2(pctChange(price, t.sl)),
      };
    });
    const file = await this.options.renderer.tradesCard(rows, book.closed.slice(0, 3), this.header());
    return { text: `📈 ${rows.length} open trade${rows.length === 1 ? '' : 's'}`, files: [file] };
  }

  // Watchlist

  /** "AAPL", "AAPL above 250", "AAPL below 230 above 260". Adding again updates the alerts. */
  async watch(chatId: string, args: readonly string[]): Promise<string> {
    const [rawSymbol, ...rest] = args;
    const symbol = parseSymbol(rawSymbol);
    const levels = parseLevels(rest, WATCH_WORDS);
    if (levels.first != null)
      throw new UserInputError(`Say "above" or "below", e.g. "@bot watch ${symbol} above 250".`);
    const book = this.book(chatId);
    let item = book.watch.find((w) => w.symbol === symbol);
    if (!item && book.watch.length >= LIMITS.watch) {
      throw new UserInputError(`This chat's watchlist is full (${LIMITS.watch}).`);
    }
    const live = await this.priceOf(symbol);
    if (levels.above != null && levels.above <= live.price) {
      throw new UserInputError(`${symbol} is already at ${money(live.price)}, above ${money(levels.above)}.`);
    }
    if (levels.below != null && levels.below >= live.price) {
      throw new UserInputError(`${symbol} is already at ${money(live.price)}, below ${money(levels.below)}.`);
    }
    const isNew = !item;
    item ??= { symbol, addedAt: new Date(this.now()).toISOString() };
    if (levels.above != null) {
      item.above = levels.above;
      delete item.nearAboveSent;
    }
    if (levels.below != null) {
      item.below = levels.below;
      delete item.nearBelowSent;
    }
    if (isNew) book.watch.push(item);
    this.save();
    const alerts = [
      item.above != null ? `above ${money(item.above)}` : '',
      item.below != null ? `below ${money(item.below)}` : '',
    ].filter(Boolean);
    return [
      `👀 *${symbol}* ${isNew ? 'added to the watchlist' : 'updated'} · now ${money(live.price)}`,
      alerts.length
        ? `Alert when it goes ${alerts.join(' or ')}.`
        : 'Add an alert: "@bot watch ' + symbol + ' above 250".',
    ].join('\n');
  }

  unwatch(chatId: string, args: readonly string[]): string {
    const symbol = parseSymbol(args[0]);
    const book = this.book(chatId);
    const before = book.watch.length;
    book.watch = book.watch.filter((w) => w.symbol !== symbol);
    if (book.watch.length === before) throw new UserInputError(`${symbol} isn't on this chat's watchlist.`);
    this.save();
    return `🗑️ *${symbol}* removed from the watchlist.`;
  }

  async watchlistCard(chatId: string): Promise<{ text: string; files: OutgoingFile[] }> {
    const book = this.book(chatId);
    if (!book.watch.length) {
      return { text: 'The watchlist is empty. Add a stock: "@bot watch add AAPL above 250"', files: [] };
    }
    const prices = await this.prices(book.watch.map((w) => w.symbol));
    const rows: WatchRow[] = book.watch.map((w) => ({
      ...w,
      price: prices.get(w.symbol)?.price ?? null,
      changePct: prices.get(w.symbol)?.changePct ?? null,
    }));
    const file = await this.options.renderer.watchlistCard(rows, this.header());
    return { text: `👀 Watchlist · ${rows.length} stock${rows.length === 1 ? '' : 's'}`, files: [file] };
  }

  // Monitoring

  /** Checks once a minute; `transport` returns null while WhatsApp is disconnected. */
  start(transport: () => ChatTransport | null): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.tick(transport());
    }, this.options.tickMs ?? 60_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One check: fetch every watched price at once, post the alerts per chat. Never throws. */
  async tick(transport: ChatTransport | null): Promise<void> {
    if (this.running || !transport) return;
    const session = usSession(this.now());
    if (!session) return;
    const symbols = new Set<string>();
    for (const book of Object.values(this.state)) {
      for (const t of book.trades) symbols.add(t.symbol);
      for (const w of book.watch) if (w.above != null || w.below != null) symbols.add(w.symbol);
    }
    if (!symbols.size) return;

    this.running = true;
    const { logger } = this.options;
    try {
      const prices = await this.options.feed.latest([...symbols]);
      const byChat = new Map<string, TrackerAlert[]>();
      for (const [chatId, book] of Object.entries(this.state)) {
        const alerts: TrackerAlert[] = [];
        for (const trade of [...book.trades]) {
          const live = prices.get(trade.symbol);
          if (!live) continue;
          const result = checkTrade(trade, live.price);
          alerts.push(...result.alerts);
          if (result.done) {
            book.trades = book.trades.filter((t) => t !== trade);
            this.record(book, trade, live.price, result.done);
          }
        }
        for (const item of book.watch) {
          const live = prices.get(item.symbol);
          if (live) alerts.push(...checkWatch(item, live.price));
        }
        if (alerts.length) byChat.set(chatId, alerts);
      }
      if (!byChat.size) return;
      this.save();
      const note = session === 'regular' ? '' : ` _(${SESSION_LABEL[session].toLowerCase()})_`;
      for (const [chatId, alerts] of byChat) {
        try {
          await transport.send(chatId, `${alerts.map(alertLine).join('\n')}${note}`);
          logger?.info({ chatId, alerts: alerts.map((a) => `${a.kind}:${a.symbol}`) }, 'trade alerts sent');
        } catch (error) {
          logger?.error({ chatId, error: messageOf(error) }, 'could not send trade alerts');
        }
      }
    } catch (error) {
      logger?.warn({ error: messageOf(error) }, 'trade alert check failed');
    } finally {
      this.running = false;
    }
  }

  private record(book: ChatBook, trade: Trade, exit: number, reason: ClosedTrade['reason']): void {
    book.closed.unshift({
      symbol: trade.symbol,
      entry: trade.entry,
      exit,
      reason,
      closedAt: new Date(this.now()).toISOString(),
    });
    book.closed = book.closed.slice(0, LIMITS.closed);
  }

  private async prices(symbols: readonly string[]): Promise<Map<string, LivePrice>> {
    try {
      return await this.options.feed.latest(symbols);
    } catch {
      return new Map();
    }
  }

  private async priceOf(symbol: string): Promise<LivePrice> {
    let prices: Map<string, LivePrice>;
    try {
      prices = await this.options.feed.latest([symbol]);
    } catch {
      throw new UserInputError(`I couldn't get a price for ${symbol} right now. Try again in a minute.`);
    }
    const live = prices.get(symbol);
    if (!live) throw new UserInputError(`I couldn't find a price for ${symbol}. Is the ticker right?`);
    return live;
  }

  private header(): CardHeader {
    const now = this.now();
    const zone = this.options.timeZone;
    const updated = new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: zone,
    }).format(new Date(now));
    const session = usSession(now);
    return {
      updated: `${updated} (${zone})`,
      session: session ? SESSION_LABEL[session] : 'Market closed',
      source: this.options.feed.name,
    };
  }

  private save(): void {
    this.options.store.save(this.state);
  }
}

/** Long trade rules: stop-loss < entry < take-profit, and the price must still be between the levels. */
function validateTrade(trade: Trade, price: number | null): void {
  const { symbol, entry, tp, sl } = trade;
  if (!(sl < entry && entry < tp)) {
    throw new UserInputError(
      `For a long trade the stop-loss must be below the entry and the take-profit above it (SL ${money(sl)} < entry ${money(entry)} < TP ${money(tp)}).`,
    );
  }
  if (price != null && price >= tp) {
    throw new UserInputError(`${symbol} is already at ${money(price)}, at or above the take-profit ${money(tp)}.`);
  }
  if (price != null && price <= sl) {
    throw new UserInputError(`${symbol} is already at ${money(price)}, at or below the stop-loss ${money(sl)}.`);
  }
}
