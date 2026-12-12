import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AlpacaLiveData, alpacaTarget } from '../src/adapters/market/alpaca-live.js';
import { FallbackMarketData } from '../src/adapters/market/fallback-market.js';
import { YahooMarketData } from '../src/adapters/market/yahoo-market.js';
import { HttpClient } from '../src/adapters/http/http-client.js';
import { fakeFetch, response, silentLogger } from './helpers.js';

/** Thu Dec 10 2026, 11:00 New York. */
const NOW = Date.UTC(2026, 11, 10, 16, 0);

const snapshot = {
  latestTrade: { p: 182.5, t: '2026-12-10T15:59:00Z' },
  dailyBar: { t: '2026-12-10T05:00:00Z', o: 180, h: 183, l: 179.5, c: 182.4 },
  prevDailyBar: { t: '2026-12-09T05:00:00Z', c: 180 },
};

function setup(yahooStatus: number, alpacaRoute?: (url: string) => Response) {
  const yahoo = fakeFetch(() => response(yahooStatus, { chart: { result: null, error: { description: 'blocked' } } }));
  const alpaca = fakeFetch(
    alpacaRoute ??
      ((url) => {
        if (url.includes('/v2/stocks/snapshots')) return response(200, { NVDA: snapshot, SPY: snapshot });
        if (url.includes('/v1beta3/crypto/us/snapshots')) return response(200, { snapshots: { 'BTC/USD': snapshot } });
        if (url.includes('/bars')) {
          const key = url.includes('crypto') ? 'BTC/USD' : 'NVDA';
          return response(200, {
            bars: {
              [key]: [
                { t: '2026-11-10T05:00:00Z', c: 100 },
                { t: '2026-11-20T05:00:00Z', c: 120 },
                { t: '2026-11-30T05:00:00Z', c: 90 },
                { t: '2026-12-09T05:00:00Z', c: 110 },
              ],
            },
          });
        }
        return response(404, {});
      }),
  );
  const market = new FallbackMarketData(
    new YahooMarketData(new HttpClient({ fetchImpl: yahoo.fetchImpl }), async () => {}),
    new AlpacaLiveData({
      keyId: 'k',
      secretKey: 's',
      http: new HttpClient({ fetchImpl: alpaca.fetchImpl }),
      now: () => NOW,
    }),
    silentLogger,
  );
  return { market, yahoo, alpaca };
}

test('alpacaTarget: US stocks, share classes, crypto and index stand-ins; nothing for others', () => {
  assert.deepEqual(alpacaTarget('NVDA'), { kind: 'stock', ticker: 'NVDA', name: 'NVDA', standIn: false });
  assert.equal(alpacaTarget('BRK-B')?.ticker, 'BRK.B');
  assert.deepEqual(alpacaTarget('ETH-USD'), { kind: 'crypto', ticker: 'ETH/USD', name: 'ETH-USD', standIn: false });
  assert.equal(alpacaTarget('^GSPC')?.ticker, 'SPY');
  assert.match(alpacaTarget('^GSPC')?.name ?? '', /ETF price, not the index level/);
  for (const other of ['TEVA.TA', 'USDILS=X', '^VIX', 'NQ=F']) assert.equal(alpacaTarget(other), null, other);
});

test('quote: Yahoo blocked (429) → the price comes from Alpaca', async () => {
  const { market, alpaca } = setup(429);
  const quote = await market.getQuote('nvda');
  assert.equal(quote.symbol, 'NVDA');
  assert.equal(quote.price, 182.5);
  assert.equal(quote.previousClose, 180);
  assert.equal(quote.changePct, 1.39);
  assert.equal(quote.dayHigh, 183);
  assert.match(quote.source, /Alpaca/);
  assert.equal(alpaca.calls.length, 1);
  assert.equal(
    alpaca.calls[0]?.init.headers && (alpaca.calls[0].init.headers as Record<string, string>)['APCA-API-KEY-ID'],
    'k',
  );
});

test('quote: crypto and index stand-ins through the backup', async () => {
  const { market } = setup(503);
  assert.equal((await market.getQuote('BTC-USD')).price, 182.5);
  const index = await market.getQuote('^GSPC');
  assert.equal(index.symbol, 'SPY');
  assert.match(index.name, /S&P 500 \(SPY\), ETF price, not the index level/);
});

test('quote: Yahoo working → Alpaca is not called', async () => {
  const yahooOk = {
    chart: {
      result: [
        {
          meta: { regularMarketPrice: 50, previousClose: 49, currency: 'USD', symbol: 'NVDA' },
          timestamp: [],
          indicators: { quote: [{ close: [] }] },
        },
      ],
    },
  };
  const { alpaca } = setup(200);
  const market = new FallbackMarketData(
    new YahooMarketData(new HttpClient({ fetchImpl: fakeFetch(() => response(200, yahooOk)).fetchImpl })),
    new AlpacaLiveData({ keyId: 'k', secretKey: 's', http: new HttpClient({ fetchImpl: alpaca.fetchImpl }) }),
  );
  assert.equal((await market.getQuote('NVDA')).price, 50);
  assert.equal(alpaca.calls.length, 0);
});

test("quote: when the backup can't help, Yahoo's own error is shown", async () => {
  const unknown = setup(404);
  await assert.rejects(unknown.market.getQuote('TEVA.TA'), /Unknown symbol TEVA\.TA/);
  assert.equal(unknown.alpaca.calls.length, 0); // Alpaca has no Tel Aviv stocks: not even asked

  const bothDown = setup(429, () => response(500, {}));
  await assert.rejects(bothDown.market.getQuote('NVDA'), (error: Error) => !/Alpaca/.test(error.message));

  const noBackup = new FallbackMarketData(
    new YahooMarketData(new HttpClient({ fetchImpl: fakeFetch(() => response(429, {})).fetchImpl }), async () => {}),
    null,
  );
  await assert.rejects(noBackup.getQuote('NVDA'));
});

test('history: Yahoo down → Alpaca daily bars with the same figures', async () => {
  const { market, alpaca } = setup(429);
  const history = await market.getHistory('NVDA', '1mo');
  assert.deepEqual(
    {
      from: history.from,
      to: history.to,
      startPrice: history.startPrice,
      endPrice: history.endPrice,
      changePct: history.changePct,
      high: history.high,
      low: history.low,
      maxDrawdownPct: history.maxDrawdownPct,
      bars: history.bars,
    },
    {
      from: '2026-11-10',
      to: '2026-12-09',
      startPrice: 100,
      endPrice: 110,
      changePct: 10,
      high: 120,
      low: 90,
      maxDrawdownPct: -25,
      bars: 4,
    },
  );
  assert.equal(history.points?.length, 4);
  assert.match(alpaca.calls[0]?.url ?? '', /\/v2\/stocks\/bars\?symbols=NVDA&timeframe=1Day&start=2026-11-09/);

  const crypto = await market.getHistory('BTC-USD', '5y');
  assert.match(alpaca.calls.at(-1)?.url ?? '', /\/v1beta3\/crypto\/us\/bars\?symbols=BTC%2FUSD&timeframe=1Week/);
  assert.equal(crypto.annualizedVolatilityPct, null);
});
