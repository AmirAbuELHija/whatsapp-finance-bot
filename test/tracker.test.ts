import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JsonFileTrackerStore } from '../src/adapters/storage/tracker-file.js';
import { TrackerCardRenderer, tradesCardSvg, watchlistCardSvg } from '../src/adapters/reports/tracker-card.js';
import { toInboundMessage, type RawWhatsAppMessage } from '../src/adapters/whatsapp/message-content.js';
import { CommandRouter } from '../src/services/commands/command-router.js';
import { ConversationHistory } from '../src/services/conversation/history.js';
import { MessageHandler, asTrackerCommand } from '../src/services/messaging/message-handler.js';
import { RateLimiter } from '../src/services/security/rate-limiter.js';
import {
  FallbackPriceFeed,
  YahooPriceFeed,
  type LivePrice,
  type PriceFeed,
} from '../src/services/tracker/price-feed.js';
import {
  MemoryTrackerStore,
  TradeTracker,
  alertLine,
  checkTrade,
  checkWatch,
  parseLevels,
  usSession,
  type Trade,
  type TrackerRenderer,
} from '../src/services/tracker/tracker.js';
import { AlpacaLiveData } from '../src/adapters/market/alpaca-live.js';
import { HttpClient } from '../src/adapters/http/http-client.js';
import { GROUP, ME, fakeFetch, fakeMarket, fakeSocket, makeConfig, response, silentLogger } from './helpers.js';

const ZONE = 'Asia/Jerusalem';
/** Thu Dec 3 2026, 10:00 in New York: regular session. */
const OPEN = Date.UTC(2026, 11, 3, 15, 0);
const MINUTE = 60_000;
const OTHER = '120363000000000000@g.us';

function fakeFeed(prices: Record<string, number>) {
  let calls = 0;
  const feed: PriceFeed = {
    name: 'Test feed',
    latest: async (symbols) => {
      calls++;
      const out = new Map<string, LivePrice>();
      for (const s of symbols) if (prices[s] != null) out.set(s, { price: prices[s], changePct: 0.5 });
      return out;
    },
  };
  return { feed, prices, calls: () => calls };
}

const cards: { kind: string; rows: unknown[] }[] = [];
const renderer: TrackerRenderer = {
  tradesCard: async (rows) => {
    cards.push({ kind: 'trades', rows: [...rows] });
    return { fileName: 'trades.png', mimeType: 'image/png', data: new Uint8Array([1]) };
  },
  watchlistCard: async (rows) => {
    cards.push({ kind: 'watch', rows: [...rows] });
    return { fileName: 'watchlist.png', mimeType: 'image/png', data: new Uint8Array([2]) };
  },
};

function tracker(prices: Record<string, number>, now = { t: OPEN }, store = new MemoryTrackerStore()) {
  const feed = fakeFeed(prices);
  const t = new TradeTracker({
    store,
    feed: feed.feed,
    renderer,
    timeZone: ZONE,
    logger: silentLogger,
    now: () => now.t,
  });
  return { t, ...feed, now, store };
}

// ── Rules ────────────────────────────────────────────────────────────────────

test('checkTrade: near warnings once, TP / SL close the trade', () => {
  const trade: Trade = { symbol: 'NVDA', entry: 140, tp: 155, sl: 132, openedAt: '' };
  assert.deepEqual(checkTrade(trade, 150).alerts, []);
  assert.deepEqual(
    checkTrade(trade, 153.6).alerts.map((a) => a.kind),
    ['near-tp'],
  );
  assert.deepEqual(checkTrade(trade, 154).alerts, []); // already warned
  assert.deepEqual(checkTrade(trade, 155.2), {
    alerts: [{ kind: 'tp', symbol: 'NVDA', price: 155.2, level: 155, entry: 140 }],
    done: 'tp',
  });
  const falling: Trade = { symbol: 'TSLA', entry: 410, tp: 450, sl: 392, openedAt: '' };
  assert.deepEqual(
    checkTrade(falling, 395).alerts.map((a) => a.kind),
    ['near-sl'],
  );
  assert.equal(checkTrade(falling, 380).done, 'sl'); // a gap past the stop still counts
});

test('checkWatch: above / below alerts fire once and are removed; near warns first', () => {
  const item = { symbol: 'AAPL', addedAt: '', above: 250, below: 230 };
  assert.deepEqual(
    checkWatch(item, 248).map((a) => a.kind),
    ['near-above'],
  );
  assert.deepEqual(checkWatch(item, 249), []);
  assert.deepEqual(
    checkWatch(item, 251).map((a) => a.kind),
    ['above'],
  );
  assert.equal(item.above, undefined);
  assert.equal(item.below, 230);
  assert.deepEqual(
    checkWatch(item, 229).map((a) => a.kind),
    ['below'],
  );
  assert.deepEqual(checkWatch(item, 100), []);
});

test('alertLine wording', () => {
  assert.equal(
    alertLine({ kind: 'tp', symbol: 'NVDA', price: 155.2, level: 155, entry: 140 }),
    '🎯 *NVDA reached take-profit 155.00* · now 155.20 · +10.9% from entry 140.00',
  );
  assert.equal(
    alertLine({ kind: 'sl', symbol: 'TSLA', price: 380, level: 392, entry: 410 }),
    '🛑 *TSLA hit stop-loss 392.00* · now 380.00 · −7.3% from entry 410.00',
  );
  assert.equal(
    alertLine({ kind: 'near-tp', symbol: 'NVDA', price: 153.6, level: 155, entry: 140 }),
    '⚠️ *NVDA is near take-profit 155.00* · now 153.60 (0.9% away)',
  );
  assert.equal(
    alertLine({ kind: 'near-below', symbol: 'AAPL', price: 231, level: 230 }),
    '👀 *AAPL is near your below alert 230.00* · now 231.00 (0.4% away)',
  );
});

test('parseLevels reads the usual ways of typing levels', () => {
  const words = { tp: 'tp', sl: 'sl', entry: 'entry', '@': 'entry', stop: 'sl' };
  assert.deepEqual(parseLevels(['140', 'tp', '155', 'sl', '132'], words), { first: 140, tp: 155, sl: 132 });
  assert.deepEqual(parseLevels(['entry=140', 'tp:155', 'stop', '$1,320.5'], words), {
    entry: 140,
    tp: 155,
    sl: 1320.5,
  });
  assert.deepEqual(parseLevels(['@140', 'tp155', 'sl132'], words), { entry: 140, tp: 155, sl: 132 });
  assert.throws(() => parseLevels(['tp'], words), /needs a price/);
  assert.throws(() => parseLevels(['moon', '5'], words), /don't understand "moon"/);
});

test('usSession: pre-market, regular, after-hours, closed', () => {
  assert.equal(usSession(Date.UTC(2026, 11, 3, 13, 0)), 'pre'); // 08:00 New York
  assert.equal(usSession(OPEN), 'regular');
  assert.equal(usSession(Date.UTC(2026, 11, 3, 22, 0)), 'after'); // 17:00
  assert.equal(usSession(Date.UTC(2026, 11, 4, 2, 0)), null); // 21:00
  assert.equal(usSession(Date.UTC(2026, 11, 3, 8, 0)), null); // 03:00
  assert.equal(usSession(Date.UTC(2026, 11, 5, 15, 0)), null); // Saturday
  assert.equal(usSession(Date.UTC(2026, 10, 26, 15, 0)), null); // Thanksgiving
});

// ── Service ──────────────────────────────────────────────────────────────────

test('trades: add (entry or current price), long-trade checks, edit, close', async () => {
  const { t } = tracker({ NVDA: 141.2, TSLA: 400 });
  assert.match(
    await t.addTrade(GROUP, ['nvda', '140', 'tp', '155', 'sl', '132']),
    /✅ \*NVDA\* trade added \(long\)\nEntry 140\.00 · TP 155\.00 \(\+10\.7%\) · SL 132\.00 \(−5\.7%\)\nNow 141\.20/,
  );
  await assert.rejects(t.addTrade(GROUP, ['NVDA', 'tp', '160', 'sl', '130']), /already has an open trade/);
  await assert.rejects(t.addTrade(GROUP, ['TSLA', 'tp', '390', 'sl', '380']), /stop-loss must be below the entry/);
  await assert.rejects(t.addTrade(GROUP, ['TSLA', 'tp', '450']), /Give both levels/);
  await assert.rejects(t.addTrade(GROUP, ['TSLA', '420', 'tp', '450', 'sl', '405']), /already at 400\.00, at or below/);
  await assert.rejects(t.addTrade(GROUP, ['ZZZZ', 'tp', '2', 'sl', '1']), /couldn't find a price for ZZZZ/);

  assert.match(await t.addTrade(GROUP, ['TSLA', 'tp', '450', 'sl', '380']), /Entry 400\.00/); // current price
  assert.match(
    await t.editTrade(GROUP, ['TSLA', 'sl', '390']),
    /TSLA\* updated: entry 400\.00 · TP 450\.00 · SL 390\.00/,
  );
  await assert.rejects(t.editTrade(GROUP, ['TSLA']), /Tell me what to change/);
  assert.match(await t.closeTrade(GROUP, ['TSLA', '420']), /closed at 420\.00 \(\+5\.0% from entry 400\.00\)/);
  assert.deepEqual(
    t.book(GROUP).trades.map((x) => x.symbol),
    ['NVDA'],
  );
  assert.equal(t.book(GROUP).closed[0]?.reason, 'closed');
  assert.deepEqual(t.book(OTHER).trades, []); // other groups have their own lists
});

test('watchlist: add with alerts, update, refuse levels already passed, remove', async () => {
  const { t } = tracker({ AAPL: 247, MSFT: 455 });
  assert.match(
    await t.watch(GROUP, ['AAPL', 'above', '250']),
    /AAPL\* added to the watchlist · now 247\.00\nAlert when it goes above 250\.00/,
  );
  assert.match(await t.watch(GROUP, ['AAPL', 'below', '230']), /updated[\s\S]*above 250\.00 or below 230\.00/);
  await assert.rejects(t.watch(GROUP, ['MSFT', 'above', '450']), /already at 455\.00, above 450\.00/);
  await assert.rejects(t.watch(GROUP, ['MSFT', '450']), /Say "above" or "below"/);
  assert.match(await t.watch(GROUP, ['MSFT']), /Add an alert/);
  assert.match(t.unwatch(GROUP, ['msft']), /MSFT\* removed/);
  assert.throws(() => t.unwatch(GROUP, ['MSFT']), /isn't on this chat's watchlist/);
});

test('tick: one batched price call, alerts go to the group that owns them, once', async () => {
  const { t, prices, calls, now } = tracker({ NVDA: 141, AAPL: 247 });
  await t.addTrade(GROUP, ['NVDA', '140', 'tp', '155', 'sl', '132']);
  await t.watch(OTHER, ['AAPL', 'above', '250']);
  const { sock, sent } = fakeSocket();
  const before = calls();

  await t.tick(sock);
  assert.equal(calls(), before + 1);
  assert.equal(sent.length, 0);

  prices.NVDA = 153.7;
  prices.AAPL = 251;
  now.t += MINUTE;
  await t.tick(sock);
  assert.deepEqual(
    sent.map((s) => [s.jid, s.text.split(' ·')[0]]),
    [
      [GROUP, '⚠️ *NVDA is near take-profit 155.00*'],
      [OTHER, '🔔 *AAPL went above 250.00*'],
    ],
  );

  prices.NVDA = 156;
  await t.tick(sock);
  assert.match(sent.at(-1)!.text, /🎯 \*NVDA reached take-profit/);
  assert.deepEqual(t.book(GROUP).trades, []);
  assert.equal(t.book(GROUP).closed[0]?.reason, 'tp');

  const count = sent.length;
  await t.tick(sock);
  assert.equal(sent.length, count); // nothing left to alert
});

test('tick: pre-market alerts say so; nothing is checked when the market is closed', async () => {
  const now = { t: Date.UTC(2026, 11, 3, 13, 0) };
  const { t, prices, calls } = tracker({ NVDA: 141 }, now);
  await t.addTrade(GROUP, ['NVDA', '140', 'tp', '155', 'sl', '132']);
  const { sock, sent } = fakeSocket();
  prices.NVDA = 131;
  await t.tick(sock);
  assert.match(sent[0]!.text, /🛑 \*NVDA hit stop-loss 132\.00\*.*_\(pre-market\)_$/);

  await t.addTrade(GROUP, ['NVDA', '130', 'tp', '140', 'sl', '120']);
  now.t = Date.UTC(2026, 11, 5, 15, 0); // Saturday
  const before = calls();
  await t.tick(sock);
  assert.equal(calls(), before);
});

test('cards: trades and watchlist with live prices; empty lists answer in text', async () => {
  const { t } = tracker({ NVDA: 147, AAPL: 247 });
  assert.match((await t.tradesCard(GROUP)).text, /No open trades/);
  assert.match((await t.watchlistCard(GROUP)).text, /watchlist is empty/);
  await t.addTrade(GROUP, ['NVDA', '140', 'tp', '155', 'sl', '132']);
  await t.watch(GROUP, ['AAPL', 'above', '250']);
  cards.length = 0;
  const trades = await t.tradesCard(GROUP);
  assert.equal(trades.files[0]?.fileName, 'trades.png');
  const row = cards[0]?.rows[0] as { plPct: number; toTpPct: number; toSlPct: number };
  assert.deepEqual([row.plPct, row.toTpPct, row.toSlPct], [5, 5.44, -10.2]);
  assert.equal((await t.watchlistCard(GROUP)).files.length, 1);
});

test('card SVGs draw every row; the real renderer makes PNGs', async () => {
  const header = { updated: 'Thu, Dec 3, 17:00 (Asia/Jerusalem)', session: 'Market open', source: 'Test' };
  const row = {
    symbol: 'NVDA',
    entry: 140,
    tp: 155,
    sl: 132,
    openedAt: '',
    price: 147,
    plPct: 5,
    toTpPct: 5.4,
    toSlPct: -10.2,
  };
  const svg = tradesCardSvg(
    [row, { ...row, symbol: 'AMD', price: null, plPct: null, toTpPct: null, toSlPct: null }],
    [{ symbol: 'META', entry: 700, exit: 676, reason: 'sl', closedAt: '' }],
    header,
  );
  for (const text of [
    'Open trades',
    'NVDA',
    'AMD',
    'Price unavailable',
    'SL 132.00',
    'TP 155.00',
    'Recently closed',
    'META',
  ])
    assert.ok(svg.includes(text), text);
  const watch = watchlistCardSvg([{ symbol: 'AAPL', addedAt: '', price: 247, changePct: 1.2, above: 250 }], header);
  assert.ok(watch.includes('Alert above 250.00 (+1.2% away)'));
  const png = await new TrackerCardRenderer().tradesCard([row], [], header);
  assert.deepEqual([...png.data.slice(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
});

test('JsonFileTrackerStore keeps each chat and drops broken rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tracker-'));
  try {
    const path = join(dir, 'trades.json');
    const store = new JsonFileTrackerStore(path, silentLogger);
    assert.deepEqual(store.load(), {});
    store.save({
      [GROUP]: {
        trades: [{ symbol: 'NVDA', entry: 140, tp: 155, sl: 132, openedAt: 'x', nearTpSent: true }],
        watch: [{ symbol: 'AAPL', addedAt: 'y', above: 250 }],
        closed: [],
      },
      [OTHER]: { trades: [{ symbol: 'BAD', entry: -1, tp: 2, sl: 1, openedAt: '' }], watch: [], closed: [] },
    });
    const loaded = new JsonFileTrackerStore(path).load();
    assert.deepEqual(loaded[GROUP]?.trades, [
      { symbol: 'NVDA', entry: 140, tp: 155, sl: 132, openedAt: 'x', nearTpSent: true },
    ]);
    assert.deepEqual(loaded[OTHER]?.trades, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Price feeds ──────────────────────────────────────────────────────────────

test('Alpaca latest prices: one call for all US tickers; Yahoo fills the rest', async () => {
  const urls: string[] = [];
  const alpaca = new AlpacaLiveData({
    keyId: 'k',
    secretKey: 's',
    http: new HttpClient({
      fetchImpl: fakeFetch((url) => {
        urls.push(url);
        return response(200, {
          NVDA: {
            latestTrade: { p: 147.5, t: '2026-12-03T15:00:00Z' },
            dailyBar: { t: '2026-12-03T05:00:00Z', c: 147 },
            prevDailyBar: { c: 140 },
          },
        });
      }).fetchImpl,
    }),
  });
  const feed = new FallbackPriceFeed([alpaca, new YahooPriceFeed(fakeMarket)]);
  const prices = await feed.latest(['NVDA', 'TEVA.TA', 'NVDA']);
  assert.equal(urls.length, 1);
  assert.match(urls[0]!, /snapshots\?symbols=NVDA&feed=iex/);
  assert.deepEqual(prices.get('NVDA'), { price: 147.5, changePct: 5.36 });
  assert.equal(prices.get('TEVA.TA')?.price, 123.45); // from Yahoo
  assert.equal(feed.name, 'Alpaca (backup: Yahoo Finance)');
});

// ── Chat commands ────────────────────────────────────────────────────────────

test('asTrackerCommand maps tracker messages only', () => {
  assert.equal(asTrackerCommand('trades'), '/trades');
  assert.equal(asTrackerCommand('watchlist'), '/watchlist');
  assert.equal(asTrackerCommand('trade add NVDA 140 tp 155 sl 132'), '/trade add NVDA 140 tp 155 sl 132');
  assert.equal(asTrackerCommand('watch AAPL above 250'), '/watch AAPL above 250');
  assert.equal(asTrackerCommand('watch add aapl'), '/watch add aapl');
  assert.equal(asTrackerCommand('unwatch AAPL'), '/unwatch AAPL');
  assert.equal(asTrackerCommand('trades to make today?'), null);
  assert.equal(asTrackerCommand('watch out for inflation'), null);
  assert.equal(asTrackerCommand('trade war with China'), null);
});

test('group members manage the group trades and watchlist from chat', async () => {
  const config = makeConfig({ ALLOWED_GROUPS: GROUP });
  const { t } = tracker({ NVDA: 141, AAPL: 247 });
  const commands = new CommandRouter({
    market: fakeMarket,
    history: new ConversationHistory(4),
    timezone: ZONE,
    tracker: t,
  });
  const handler = new MessageHandler({
    config,
    logger: silentLogger,
    commands,
    agent: { ask: async () => 'AI answer' },
    rateLimiter: new RateLimiter(20),
  });
  const { sock, sent, files } = fakeSocket();
  const say = async (text: string, participant = '972509999999@s.whatsapp.net') => {
    const raw: RawWhatsAppMessage = {
      key: { remoteJid: GROUP, id: `IN${Math.random()}`, participant },
      message: { conversation: text },
      pushName: 'Member',
    };
    const message = toInboundMessage(raw);
    if (message) await handler.handle(sock, message);
  };

  await say('@bot trade add NVDA 140 tp 155 sl 132');
  assert.match(sent.at(-1)!.text, /NVDA\* trade added/);
  await say('@bot trades', `${ME}@s.whatsapp.net`);
  assert.equal(files.at(-1)?.file.fileName, 'trades.png');
  await say('@bot watch AAPL above 250');
  assert.match(sent.at(-1)!.text, /AAPL\* added to the watchlist/);
  await say('@bot watchlist');
  assert.equal(files.at(-1)?.file.fileName, 'watchlist.png');
  await say('@bot trade close NVDA');
  assert.match(sent.at(-1)!.text, /NVDA\* trade closed at 141\.00/);
  await say('@bot /trade');
  assert.match(sent.at(-1)!.text, /@bot trade add NVDA 140 tp 155 sl 132/);
});
