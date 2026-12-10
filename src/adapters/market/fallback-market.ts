/**
 * Market data with a backup: Yahoo Finance first; when Yahoo fails (it blocks or rate-limits some cloud
 * servers), quotes and price history come from Alpaca instead. Currency conversion stays on Yahoo, which
 * already falls back to the ECB rate for regular currencies.
 * If the backup can't help either, the original Yahoo error is shown (e.g. "Unknown symbol …").
 */
import { messageOf } from '../../core/errors.js';
import type { Conversion, Logger, MarketData, PriceHistory, Quote } from '../../core/types.js';
import { normalizeSymbol } from './symbols.js';

export interface BackupQuotes {
  readonly name: string;
  quote(symbol: string): Promise<Quote>;
  history(symbol: string, range: string): Promise<PriceHistory>;
}

export class FallbackMarketData implements MarketData {
  constructor(
    private readonly primary: MarketData,
    private readonly backup: BackupQuotes | null,
    private readonly logger?: Logger,
  ) {}

  getQuote(symbol: string): Promise<Quote> {
    return this.withBackup(
      'quote',
      symbol,
      () => this.primary.getQuote(symbol),
      (sym) => this.backup?.quote(sym),
    );
  }

  getHistory(symbol: string, range?: string): Promise<PriceHistory> {
    return this.withBackup(
      'history',
      symbol,
      () => this.primary.getHistory(symbol, range),
      (sym) => this.backup?.history(sym, range ?? '1mo'),
    );
  }

  convertCurrency(amount: number, from: string, to: string): Promise<Conversion> {
    return this.primary.convertCurrency(amount, from, to);
  }

  private async withBackup<T>(
    what: string,
    symbol: string,
    primary: () => Promise<T>,
    backup: (normalized: string) => Promise<T> | undefined,
  ): Promise<T> {
    try {
      return await primary();
    } catch (error) {
      if (!this.backup) throw error;
      let normalized: string;
      try {
        normalized = normalizeSymbol(symbol);
      } catch {
        throw error; // not a ticker at all: Yahoo's message says why
      }
      try {
        const result = await backup(normalized);
        if (result === undefined) throw error;
        this.logger?.info(
          { symbol: normalized, what, yahoo: messageOf(error) },
          `Yahoo failed: ${what} from ${this.backup.name}`,
        );
        return result;
      } catch (backupError) {
        this.logger?.warn(
          { symbol: normalized, what, yahoo: messageOf(error), backup: messageOf(backupError) },
          'Yahoo and the backup both failed',
        );
        throw error;
      }
    }
  }
}
