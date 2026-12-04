/** Latest prices for the trade and watchlist alerts: one batched call per minute for every symbol in every chat. */
import { messageOf } from '../../core/errors.js';
import type { Logger, MarketData } from '../../core/types.js';

export interface LivePrice {
  price: number;
  /** Change since the previous close, when the source knows it. */
  changePct: number | null;
}

export interface PriceFeed {
  readonly name: string;
  /** Prices by symbol (upper case). Symbols the source doesn't know are left out. */
  latest(symbols: readonly string[]): Promise<Map<string, LivePrice>>;
}

/** Yahoo quotes, a few at a time (regular-session prices). */
export class YahooPriceFeed implements PriceFeed {
  readonly name = 'Yahoo Finance';
  constructor(private readonly market: Pick<MarketData, 'getQuote'>) {}

  async latest(symbols: readonly string[]): Promise<Map<string, LivePrice>> {
    const out = new Map<string, LivePrice>();
    const queue = [...symbols];
    const worker = async (): Promise<void> => {
      for (let symbol = queue.shift(); symbol; symbol = queue.shift()) {
        try {
          const quote = await this.market.getQuote(symbol);
          if (quote.price != null && Number.isFinite(quote.price)) {
            out.set(symbol, { price: quote.price, changePct: quote.changePct ?? null });
          }
        } catch {
          // unknown symbol or Yahoo is down: leave it out
        }
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return out;
  }
}

/** Tries each feed in order; later feeds only fill in the symbols the earlier ones missed. */
export class FallbackPriceFeed implements PriceFeed {
  constructor(
    private readonly feeds: readonly PriceFeed[],
    private readonly logger?: Logger,
  ) {}

  get name(): string {
    const [main, ...backups] = this.feeds.map((f) => f.name);
    return backups.length ? `${main ?? ''} (backup: ${backups.join(', ')})` : (main ?? 'none');
  }

  async latest(symbols: readonly string[]): Promise<Map<string, LivePrice>> {
    const out = new Map<string, LivePrice>();
    let missing = [...new Set(symbols)];
    for (const feed of this.feeds) {
      if (!missing.length) break;
      try {
        const prices = await feed.latest(missing);
        for (const [symbol, price] of prices) out.set(symbol, price);
      } catch (error) {
        this.logger?.warn({ feed: feed.name, error: messageOf(error) }, 'price feed failed, trying the next one');
      }
      missing = missing.filter((s) => !out.has(s));
    }
    return out;
  }
}
