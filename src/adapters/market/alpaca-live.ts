/**
 * Alpaca market data (free plan): live prices from the IEX exchange, 200 calls a minute. The live backup for
 * "@bot summary" when Yahoo can't be reached from the server. One summary costs 3 calls:
 *   1. stock snapshots for every symbol at once (sector ETFs, SPY/QQQ/DIA, oil/gold ETFs, the watchlist)
 *   2. a crypto snapshot (Bitcoin)
 *   3. QQQ daily bars for the 6-month trend chart (cached for an hour)
 * Real indexes, VIX, futures, yields and FX aren't on Alpaca: ETFs stand in (labelled), the rest is left out.
 * Keys go in Alpaca's headers, never in a URL.
 */
import { HttpClient } from '../http/http-client.js';
import { UpstreamError } from '../../core/errors.js';
import { UserInputError } from '../../core/errors.js';
import type {
  BackupMarketData,
  BackupMarketRequest,
  BackupMarketSource,
  PriceHistory,
  PricePoint,
  Quote,
  SnapshotItem,
} from '../../core/types.js';
import { HISTORY_RANGES, isHistoryRangeName } from '../../config/reference-data.js';
import { LIMITS } from '../../config/constants.js';
import { annualizedVolatility, maxDrawdown } from './yahoo-market.js';
import type { LivePrice, PriceFeed } from '../../services/tracker/price-feed.js';

const BASE = 'https://data.alpaca.markets';
const DAY_MS = 86_400_000;

interface Bar {
  t?: string;
  o?: number;
  h?: number;
  l?: number;
  c?: number;
  v?: number;
}
interface Snapshot {
  latestTrade?: { p?: number; t?: string } | null;
  dailyBar?: Bar | null;
  prevDailyBar?: Bar | null;
}

/** Yahoo symbols → the Alpaca ETF that stands in for them. */
const STAND_INS: Record<string, { ticker: string; label: string }> = {
  '^IXIC': { ticker: 'QQQ', label: 'Nasdaq 100 (QQQ)' },
  '^GSPC': { ticker: 'SPY', label: 'S&P 500 (SPY)' },
  '^DJI': { ticker: 'DIA', label: 'Dow Jones (DIA)' },
  'CL=F': { ticker: 'USO', label: 'Oil (USO fund)' },
  'GC=F': { ticker: 'GLD', label: 'Gold (GLD fund)' },
};
const CRYPTO: Record<string, string> = { 'BTC-USD': 'BTC/USD' };

const QUOTE_SOURCE = 'Alpaca (IEX exchange prices; backup while Yahoo is down)';
const HISTORY_SOURCE = 'Alpaca closing prices (IEX; backup while Yahoo is down)';

/** What Alpaca can price for a Yahoo symbol: a US stock / ETF, a crypto pair vs USD, or an ETF stand-in. */
export function alpacaTarget(
  symbol: string,
): { kind: 'stock' | 'crypto'; ticker: string; name: string; standIn: boolean } | null {
  const standIn = STAND_INS[symbol];
  if (standIn)
    return {
      kind: 'stock',
      ticker: standIn.ticker,
      name: `${standIn.label}, ETF price, not the index level`,
      standIn: true,
    };
  const crypto = /^([A-Z0-9]{2,10})-USD$/.exec(symbol);
  if (crypto) return { kind: 'crypto', ticker: `${crypto[1] ?? ''}/USD`, name: symbol, standIn: false };
  // US tickers; Yahoo writes share classes with "-" (BRK-B), Alpaca with "." (BRK.B).
  if (/^[A-Z]{1,5}([.-][A-Z])?$/.test(symbol)) {
    return { kind: 'stock', ticker: symbol.replace('-', '.'), name: symbol, standIn: false };
  }
  return null; // indexes without a stand-in, Tel Aviv (.TA), FX (=X), futures (=F) …
}

/** Calendar days of history to ask for, and the bar size, for each history range. */
const RANGE_DAYS: Record<string, number> = {
  '5d': 9,
  '1mo': 31,
  '3mo': 92,
  '6mo': 183,
  '1y': 366,
  '2y': 731,
  '5y': 1827,
  '10y': 3653,
  max: 3653,
};
const TIMEFRAME: Record<string, string> = { '1d': '1Day', '1wk': '1Week', '1mo': '1Month' };

/** The New York calendar day of a timestamp (sessions are dated in New York time). */
const nyDay = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(iso));
const round = (n: number) => Math.round(n * 100) / 100;

export interface AlpacaOptions {
  keyId: string;
  secretKey: string;
  http?: HttpClient;
  now?: () => number;
  /** "iex" on the free plan (default); "sip" with a paid subscription. */
  feed?: string;
}

export class AlpacaLiveData implements BackupMarketSource, PriceFeed {
  readonly name = 'Alpaca';
  private readonly http: HttpClient;
  private readonly now: () => number;
  private trendCache: { at: number; points: PricePoint[] } | null = null;

  constructor(private readonly options: AlpacaOptions) {
    this.http = options.http ?? new HttpClient();
    this.now = options.now ?? Date.now;
  }

  async fetchBackup(request: BackupMarketRequest): Promise<BackupMarketData> {
    const tickers = new Map<string, { symbol: string; label: string }>();
    const crypto = new Map<string, { symbol: string; label: string }>();
    for (const { symbol, label } of request.symbols) {
      if (CRYPTO[symbol]) {
        crypto.set(CRYPTO[symbol], { symbol, label });
        continue;
      }
      const standIn = STAND_INS[symbol];
      const ticker = standIn?.ticker ?? symbol;
      if (!/^[A-Z.]{1,6}$/.test(ticker)) continue; // other indexes, futures, yields, FX: not on Alpaca
      tickers.set(ticker, { symbol, label: standIn?.label ?? label });
    }

    const [stocks, coins, trend] = await Promise.all([
      this.stockSnapshots([...tickers.keys()]),
      crypto.size ? this.cryptoSnapshots([...crypto.keys()]).catch(() => ({})) : Promise.resolve({}),
      this.trend().catch(() => [] as PricePoint[]),
    ]);

    const items = new Map<string, SnapshotItem>();
    const add = (
      snaps: Record<string, Snapshot | null | undefined>,
      names: Map<string, { symbol: string; label: string }>,
    ) => {
      for (const [ticker, { symbol, label }] of names) {
        const item = toItem(symbol, label, snaps[ticker]);
        if (item) items.set(symbol, item);
      }
    };
    add(stocks, tickers);
    add(coins, crypto);
    if (!items.size) throw new Error('Alpaca: no prices returned');

    return {
      asOf: null,
      items,
      breadth: null,
      marketMovers: null,
      trend,
      trendLabel: 'Nasdaq 100 (QQQ)',
      source: `Alpaca (live, ${this.options.feed ?? 'iex'})`,
    };
  }

  /** A quote from Alpaca, for when Yahoo fails. Throws when Alpaca has nothing for the symbol. */
  async quote(symbol: string): Promise<Quote> {
    const target = alpacaTarget(symbol);
    if (!target) throw new UserInputError(`The backup price source has no data for ${symbol}`);
    const snaps =
      target.kind === 'crypto'
        ? await this.cryptoSnapshots([target.ticker])
        : await this.stockSnapshots([target.ticker]);
    const snap = snaps[target.ticker];
    const item = toItem(target.ticker, target.name, snap);
    if (item?.price == null) throw new UserInputError(`The backup price source has no price for ${symbol}`);
    const sameSession = item.open != null;
    const previousClose = item.change != null ? round(item.price - item.change) : null;
    return {
      symbol: target.standIn ? target.ticker : symbol,
      name: target.name,
      currency: 'USD',
      price: item.price,
      previousClose,
      change: item.change,
      changePct: item.changePct,
      open: item.open ?? null,
      dayHigh: sameSession ? (snap?.dailyBar?.h ?? null) : null,
      dayLow: sameSession ? (snap?.dailyBar?.l ?? null) : null,
      fiftyTwoWeekHigh: null,
      fiftyTwoWeekLow: null,
      exchange: target.kind === 'crypto' ? 'Alpaca crypto' : 'IEX',
      marketTime: snap?.latestTrade?.t ?? null,
      source: QUOTE_SOURCE,
    };
  }

  /** Price history from Alpaca bars, for when Yahoo fails. Same ranges as Yahoo. */
  async history(symbol: string, range: string): Promise<PriceHistory> {
    const rng = range.toLowerCase();
    if (!isHistoryRangeName(rng))
      throw new UserInputError(`range must be one of: ${Object.keys(HISTORY_RANGES).join(', ')}`);
    const target = alpacaTarget(symbol);
    if (!target) throw new UserInputError(`The backup price source has no history for ${symbol}`);
    const start =
      rng === 'ytd'
        ? `${new Date(this.now()).getUTCFullYear()}-01-01`
        : new Date(this.now() - (RANGE_DAYS[rng] ?? 31) * DAY_MS).toISOString().slice(0, 10);
    const timeframe = TIMEFRAME[HISTORY_RANGES[rng]] ?? '1Day';
    const query = `symbols=${encodeURIComponent(target.ticker)}&timeframe=${timeframe}&start=${start}&limit=10000`;
    const data = await this.get<{ bars?: Record<string, Bar[] | undefined> }>(
      target.kind === 'crypto'
        ? `/v1beta3/crypto/us/bars?${query}`
        : `/v2/stocks/bars?${query}&adjustment=all&feed=${this.options.feed ?? 'iex'}`,
    );
    const bars = (data.bars?.[target.ticker] ?? []).filter((b) => b.t && b.c != null);
    const first = bars[0];
    const last = bars.at(-1);
    if (!first || !last || bars.length < 2)
      throw new UserInputError(`Not enough price history for ${symbol} over ${rng}`);
    const closes = bars.map((b) => b.c ?? 0);
    const startPrice = first.c ?? 0;
    const endPrice = last.c ?? 0;
    const step = Math.max(1, (bars.length - 1) / (LIMITS.chartPoints - 1));
    const sampled =
      bars.length <= LIMITS.chartPoints
        ? bars
        : Array.from({ length: LIMITS.chartPoints }, (_, i) => bars[Math.round(i * step)]).filter(
            (b): b is Bar => b !== undefined,
          );
    return {
      symbol: target.standIn ? target.ticker : symbol,
      name: target.name,
      currency: 'USD',
      range: rng,
      from: nyDay(first.t ?? ''),
      to: nyDay(last.t ?? ''),
      startPrice: round(startPrice),
      endPrice: round(endPrice),
      changePct: round((endPrice / startPrice - 1) * 100),
      high: round(Math.max(...closes)),
      low: round(Math.min(...closes)),
      maxDrawdownPct: round(maxDrawdown(closes) * 100),
      annualizedVolatilityPct: timeframe === '1Day' ? annualizedVolatility(closes) : null,
      bars: bars.length,
      points: sampled.map((b) => ({ date: nyDay(b.t ?? ''), close: round(b.c ?? 0) })),
      source: HISTORY_SOURCE,
    };
  }

  /** Latest trade for many US stocks in one call (extended hours included); for the trade and watchlist alerts. */
  async latest(symbols: readonly string[]): Promise<Map<string, LivePrice>> {
    const tickers = [...new Set(symbols)].filter((s) => /^[A-Z][A-Z.]{0,5}$/.test(s));
    const out = new Map<string, LivePrice>();
    if (!tickers.length) return out;
    const snaps = await this.stockSnapshots(tickers);
    for (const ticker of tickers) {
      const item = toItem(ticker, ticker, snaps[ticker]);
      if (item?.price != null) out.set(ticker, { price: item.price, changePct: item.changePct });
    }
    return out;
  }

  private async stockSnapshots(tickers: string[]): Promise<Record<string, Snapshot | null>> {
    if (!tickers.length) return {};
    const feed = this.options.feed ?? 'iex';
    const data = await this.get<Record<string, Snapshot | null> & { snapshots?: Record<string, Snapshot | null> }>(
      `/v2/stocks/snapshots?symbols=${tickers.map(encodeURIComponent).join(',')}&feed=${feed}`,
    );
    return data.snapshots ?? data;
  }

  private async cryptoSnapshots(pairs: string[]): Promise<Record<string, Snapshot | null>> {
    const data = await this.get<{ snapshots?: Record<string, Snapshot | null> }>(
      `/v1beta3/crypto/us/snapshots?symbols=${pairs.map(encodeURIComponent).join(',')}`,
    );
    return data.snapshots ?? {};
  }

  /** QQQ daily closes for ~6 months; refreshed at most hourly (a day's close doesn't change). */
  private async trend(): Promise<PricePoint[]> {
    if (this.trendCache && this.now() - this.trendCache.at < 60 * 60_000) return this.trendCache.points;
    const start = new Date(this.now() - 190 * DAY_MS).toISOString().slice(0, 10);
    const data = await this.get<{ bars?: Record<string, Bar[] | undefined> }>(
      `/v2/stocks/bars?symbols=QQQ&timeframe=1Day&start=${start}&limit=1000&adjustment=split&feed=${this.options.feed ?? 'iex'}`,
    );
    const points = (data.bars?.QQQ ?? [])
      .filter((b) => b.t && b.c != null)
      .map((b) => ({ date: nyDay(b.t ?? ''), close: round(b.c ?? 0) }));
    this.trendCache = { at: this.now(), points };
    return points;
  }

  private async get<T>(path: string): Promise<T> {
    try {
      return await this.http.getJson<T>(`${BASE}${path}`, {
        'APCA-API-KEY-ID': this.options.keyId,
        'APCA-API-SECRET-KEY': this.options.secretKey,
      });
    } catch (error) {
      if (error instanceof UpstreamError && (error.status === 401 || error.status === 403)) {
        throw new UpstreamError(
          'Alpaca refused the request: check ALPACA_KEY_ID / ALPACA_SECRET_KEY',
          'data.alpaca.markets',
          error.status,
        );
      }
      throw error;
    }
  }
}

/**
 * Price = the latest trade. The previous close is the day before the latest trade's session: before the open
 * (latest trade from an older day than the daily bar's) it's the daily bar itself.
 */
export function toItem(symbol: string, label: string, snap: Snapshot | null | undefined): SnapshotItem | null {
  const price = snap?.latestTrade?.p ?? snap?.dailyBar?.c;
  if (price == null) return null;
  const tradeDay = snap?.latestTrade?.t ? nyDay(snap.latestTrade.t) : null;
  const barDay = snap?.dailyBar?.t ? nyDay(snap.dailyBar.t) : null;
  const sameSession = !tradeDay || !barDay || tradeDay === barDay;
  const prev = sameSession ? snap?.prevDailyBar?.c : snap?.dailyBar?.c;
  const change = prev != null ? price - prev : null;
  return {
    symbol,
    label,
    price: round(price),
    change: change != null ? round(change) : null,
    changePct: change != null && prev ? round((change / prev) * 100) : null,
    currency: 'USD',
    open: sameSession ? (snap?.dailyBar?.o ?? null) : null,
  };
}
