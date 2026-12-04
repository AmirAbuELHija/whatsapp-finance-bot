import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { JsonFileAutoSummaryStore } from '../src/adapters/storage/auto-summary-file.js';
import { toInboundMessage, type RawWhatsAppMessage } from '../src/adapters/whatsapp/message-content.js';
import { parseClockTime, zonedParts } from '../src/core/time/clock.js';
import { isUsTradingDay, usMarketHolidays } from '../src/core/time/us-market-calendar.js';
import type { MarketSnapshot, MarketStory, OutgoingFile } from '../src/core/types.js';
import { CommandRouter } from '../src/services/commands/command-router.js';
import { ConversationHistory } from '../src/services/conversation/history.js';
import { MessageHandler, asAutoCommand } from '../src/services/messaging/message-handler.js';
import {
  AutoSummaryScheduler,
  MemoryAutoSummaryStore,
  autoSummaryText,
  marketMood,
  type BuiltSummary,
} from '../src/services/schedule/auto-summary.js';
import { isOwner } from '../src/services/security/authorization.js';
import { RateLimiter } from '../src/services/security/rate-limiter.js';
import { GROUP, ME, fakeMarket, fakeSocket, makeConfig, silentLogger } from './helpers.js';

const ZONE = 'Asia/Jerusalem';
/** Thu Dec 3 2026, 23:15 in Israel (16:15 in New York): a trading day, just after the close. */
const THU_2315 = Date.UTC(2026, 11, 3, 21, 15);
const MINUTE = 60_000;

const item = (label: string, changePct: number | null, price: number | null = 100) => ({
  symbol: label,
  label,
  price,
  changePct,
  change: null,
  currency: 'USD',
});

const snapshot = (moves: number[], vix: number | null = 16): MarketSnapshot => ({
  takenAt: new Date(THU_2315),
  indexes: moves.map((m, i) => item(['S&P 500', 'Nasdaq', 'Dow'][i] ?? `I${i}`, m)),
  vix: vix == null ? null : item('VIX', -2, vix),
  sectors: [],
  movers: [],
  assets: [],
  trend: null,
});

const story: MarketStory = {
  headline: 'Tech Lifts Stocks',
  accent: 'Thursday',
  subtitle: 'Chip makers led a broad rally after strong earnings.',
  causes: ['NVDA beat', 'Lower yields'],
  effect: 'Risk-on',
  result: 'Nasdaq at a record close',
  news: [
    { title: 'Nvidia beats forecasts', detail: 'Data-center sales jump' },
    { title: 'Yields slip', detail: '' },
    { title: 'Oil steady', detail: 'OPEC holds output' },
    { title: 'Jobs report Friday', detail: 'Payrolls seen at 150k' },
    { title: 'Fifth headline', detail: 'not shown' },
  ],
  nextUp: ['Jobs report', 'Fed speakers'],
};

const png: OutgoingFile = { fileName: 'summary-1.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]) };

function scheduler(now: { t: number }, options: { fail?: { n: number }; store?: MemoryAutoSummaryStore } = {}) {
  let builds = 0;
  const sched = new AutoSummaryScheduler({
    store: options.store ?? new MemoryAutoSummaryStore(),
    build: async (): Promise<BuiltSummary> => {
      builds++;
      if (options.fail && options.fail.n-- > 0) throw new Error('No market data right now');
      return { files: [png, { ...png, fileName: 'summary-2.png' }], snapshot: snapshot([0.8, 1.2, 0.3]), story };
    },
    timeZone: ZONE,
    logger: silentLogger,
    now: () => now.t,
  });
  return { sched, builds: () => builds };
}

// ── Calendar and clock ───────────────────────────────────────────────────────

test('US market holidays: 2026 and 2027, including observed dates', () => {
  assert.deepEqual([...usMarketHolidays(2026)].sort(), [
    '2026-01-01',
    '2026-01-19',
    '2026-02-16',
    '2026-04-03',
    '2026-05-25',
    '2026-06-19',
    '2026-07-03',
    '2026-09-07',
    '2026-11-26',
    '2026-12-25',
  ]);
  const y2027 = usMarketHolidays(2027);
  for (const day of ['2027-03-26', '2027-06-18', '2027-07-05', '2027-12-24']) assert.ok(y2027.has(day), day);
  // 2028: New Year's Day is a Saturday and is not moved to Friday Dec 31 2027.
  assert.equal(usMarketHolidays(2028).has('2027-12-31'), false);
  assert.equal(isUsTradingDay('2027-12-31'), true);
});

test('isUsTradingDay: weekdays open, weekends and holidays closed', () => {
  assert.equal(isUsTradingDay('2026-12-03'), true);
  assert.equal(isUsTradingDay('2026-12-05'), false); // Saturday
  assert.equal(isUsTradingDay('2026-12-06'), false); // Sunday
  assert.equal(isUsTradingDay('2026-11-26'), false); // Thanksgiving
});

test('parseClockTime reads the usual ways of typing a time', () => {
  const cases: [string, string | null][] = [
    ['23:15', '23:15'],
    ['23.15', '23:15'],
    ['2315', '23:15'],
    ['9:05', '09:05'],
    ['915', '09:15'],
    ['23', '23:00'],
    ['11pm', '23:00'],
    ['11:15 pm', '23:15'],
    ['12am', '00:00'],
    ['12pm', '12:00'],
    ['24:00', null],
    ['23:60', null],
    ['13pm', null],
    ['soon', null],
    ['', null],
  ];
  for (const [input, expected] of cases) assert.equal(parseClockTime(input), expected, input);
});

test('zonedParts gives the local date and minutes', () => {
  assert.deepEqual(zonedParts(THU_2315, ZONE), { date: '2026-12-03', hour: 23, minute: 15, minutes: 23 * 60 + 15 });
  assert.equal(zonedParts(THU_2315, 'America/New_York').date, '2026-12-03');
});

// ── Text ─────────────────────────────────────────────────────────────────────

test('autoSummaryText: indexes, at most 4 headlines, the mood and its reasons', () => {
  const text = autoSummaryText(snapshot([0.8, 1.2, 0.3]), story, THU_2315, ZONE);
  assert.match(text, /^📊 \*Market summary · Thu, Dec 3\*/);
  assert.match(text, /S&P 500 \+0\.80% · Nasdaq \+1\.20% · Dow \+0\.30%/);
  assert.match(text, /📰 \*Headlines\*\n• \*Nvidia beats forecasts\* – Data-center sales jump\n• \*Yields slip\*\n/);
  assert.doesNotMatch(text, /Fifth headline/);
  assert.match(text, /🧭 \*Market mood: 🟢 Bullish · VIX 16\.0 \(calm\)\*/);
  assert.match(text, /Drivers: NVDA beat, Lower yields → Risk-on/);
  assert.match(text, /➡️ Nasdaq at a record close/);
  assert.match(text, /👀 Next: Jobs report · Fed speakers/);
  assert.doesNotMatch(text, /\n\n\n/);

  const lastClose = autoSummaryText({ ...snapshot([-1]), asOf: '2026-12-02' }, { ...story, news: [] }, THU_2315, ZONE);
  assert.match(lastClose, /Market summary · last close 2026-12-02/);
  assert.doesNotMatch(lastClose, /Headlines/);
});

test('marketMood follows the average index move', () => {
  assert.equal(marketMood(snapshot([-0.9, -1.1], 27)), '🔴 Bearish · VIX 27.0 (high fear)');
  assert.equal(marketMood(snapshot([0.2, -0.1], null)), '🟡 Mixed, leaning up');
  assert.equal(marketMood(snapshot([-0.3, 0.1], 19)), '🟡 Mixed, leaning down · VIX 19.0 (some nerves)');
  assert.equal(marketMood({ ...snapshot([]), indexes: [item('S&P 500', null)] }), null);
});

// ── Scheduler ────────────────────────────────────────────────────────────────

test('scheduler: posts the pictures then the text once, at the time, on a trading day', async () => {
  const now = { t: THU_2315 - MINUTE };
  const { sched, builds } = scheduler(now);
  const { sock, sent, files } = fakeSocket();
  sched.enable(GROUP, '23:15');

  await sched.tick(sock); // 23:14: not yet
  assert.equal(builds(), 0);

  now.t = THU_2315;
  await sched.tick(null); // disconnected: wait
  assert.equal(builds(), 0);

  await sched.tick(sock);
  assert.deepEqual(
    files.map((f) => [f.jid, f.file.fileName]),
    [
      [GROUP, 'summary-1.png'],
      [GROUP, 'summary-2.png'],
    ],
  );
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /Market summary/);
  assert.equal(sched.get(GROUP)?.lastSent, '2026-12-03');

  now.t += 5 * MINUTE;
  await sched.tick(sock); // already sent today
  assert.equal(builds(), 1);
});

test('scheduler: skips weekends, holidays, disabled chats and posts more than an hour late', async () => {
  const saturday = Date.UTC(2026, 11, 5, 21, 15);
  const thanksgiving = Date.UTC(2026, 10, 26, 21, 15);
  for (const t of [saturday, thanksgiving, THU_2315 + 61 * MINUTE]) {
    const { sched, builds } = scheduler({ t });
    sched.enable(GROUP, '23:15');
    await sched.tick(fakeSocket().sock);
    assert.equal(builds(), 0, new Date(t).toISOString());
  }
  const { sched, builds } = scheduler({ t: THU_2315 });
  sched.enable(GROUP, '23:15');
  assert.equal(sched.disable(GROUP), true);
  assert.equal(sched.disable(GROUP), false);
  await sched.tick(fakeSocket().sock);
  assert.equal(builds(), 0);
});

test('scheduler: a restart a few minutes late still posts; a failure retries after 5 minutes', async () => {
  const now = { t: THU_2315 + 20 * MINUTE };
  const fail = { n: 1 };
  const { sched, builds } = scheduler(now, { fail });
  const { sock, sent } = fakeSocket();
  sched.enable(GROUP, '23:15');

  await sched.tick(sock); // fails
  assert.equal(sent.length, 0);
  now.t += 2 * MINUTE;
  await sched.tick(sock); // too soon to retry
  assert.equal(builds(), 1);
  now.t += 3 * MINUTE;
  await sched.tick(sock); // retry works
  assert.equal(builds(), 2);
  assert.equal(sent.length, 1);
});

test('scheduler: enable needs a time once, keeps it, and a new time can post again today', () => {
  const { sched } = scheduler({ t: THU_2315 });
  assert.throws(() => sched.enable(GROUP), /Tell me the time/);
  assert.throws(() => sched.enable(GROUP, 'later'), /isn't a time/);
  assert.equal(sched.enable(GROUP, '11pm').time, '23:00');
  sched.disable(GROUP);
  assert.deepEqual(sched.enable(GROUP), { time: '23:00', enabled: true });
  assert.match(sched.status(GROUP), /\*on\*: every US trading day at \*23:00\* \(Asia\/Jerusalem\)/);
  assert.match(sched.status('other@g.us'), /\*off\*/);
});

test('JsonFileAutoSummaryStore: saves, reloads and ignores broken entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-'));
  try {
    const path = join(dir, 'auto-summary.json');
    const store = new JsonFileAutoSummaryStore(path, silentLogger);
    assert.deepEqual(store.load(), {});
    store.save({ [GROUP]: { time: '23:15', enabled: true, lastSent: '2026-12-03' } });
    assert.deepEqual(new JsonFileAutoSummaryStore(path).load(), {
      [GROUP]: { time: '23:15', enabled: true, lastSent: '2026-12-03' },
    });
    store.save({ a: { time: 'bad', enabled: true }, b: { time: '07:00', enabled: false, lastSent: 'x' } });
    assert.deepEqual(store.load(), { b: { time: '07:00', enabled: false } });
    assert.match(readFileSync(path, 'utf8'), /07:00/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Command and owner check ──────────────────────────────────────────────────

test('isOwner: own account or OWNER_NUMBERS (phone or LID)', () => {
  assert.equal(isOwner([], { fromMe: true, remoteJid: GROUP }), true);
  assert.equal(
    isOwner([ME], { remoteJid: GROUP, participant: '555@lid', participantAlt: `${ME}@s.whatsapp.net` }),
    true,
  );
  assert.equal(isOwner(['555'], { remoteJid: GROUP, participant: '555@lid' }), true);
  assert.equal(isOwner([ME], { remoteJid: GROUP, participant: '972509999999@s.whatsapp.net' }), false);
  assert.equal(isOwner([], { remoteJid: GROUP, participant: `${ME}@s.whatsapp.net` }), false);
});

test('asAutoCommand maps short "@bot auto …" messages only', () => {
  assert.equal(asAutoCommand('auto on 23:15'), '/auto on 23:15');
  assert.equal(asAutoCommand('Auto OFF'), '/auto OFF');
  assert.equal(asAutoCommand('auto'), '/auto');
  assert.equal(asAutoCommand('auto 11 pm'), '/auto 11 pm');
  assert.equal(asAutoCommand('autosummary status'), '/auto status');
  assert.equal(asAutoCommand('auto stocks to buy?'), null);
  assert.equal(asAutoCommand('automatic trading is it good'), null);
});

function groupSetup(owners: string) {
  const config = makeConfig({ ALLOWED_GROUPS: GROUP, OWNER_NUMBERS: owners });
  const { sched } = scheduler({ t: THU_2315 });
  const commands = new CommandRouter({
    market: fakeMarket,
    history: new ConversationHistory(4),
    timezone: ZONE,
    autoSummary: sched,
  });
  const handler = new MessageHandler({
    config,
    logger: silentLogger,
    commands,
    agent: { ask: async () => 'AI answer' },
    rateLimiter: new RateLimiter(10),
  });
  const say = async (text: string, participant: string) => {
    const raw: RawWhatsAppMessage = {
      key: { remoteJid: GROUP, id: `IN${Math.random()}`, participant },
      message: { conversation: text },
      pushName: 'Someone',
    };
    const message = toInboundMessage(raw);
    if (message) await handler.handle(socket.sock, message);
  };
  const socket = fakeSocket();
  return { sched, say, ...socket };
}

test('"@bot auto on 23:15" in the group: only the owner can switch it; anyone can see the status', async () => {
  const { sched, say, sent, files } = groupSetup(ME);
  const stranger = '972509999999@s.whatsapp.net';

  await say('@bot auto on 23:15', stranger);
  assert.match(sent.at(-1)!.text, /Only the bot owner/);
  assert.equal(sched.get(GROUP), undefined);

  await say('@bot auto on 23:15', `${ME}@s.whatsapp.net`);
  assert.match(sent.at(-1)!.text, /Automatic market summary \*on\*: every US trading day at \*23:15\*/);
  assert.equal(sched.get(GROUP)?.enabled, true);

  await say('@bot auto', stranger);
  assert.match(sent.at(-1)!.text, /is \*on\*/);

  await say('@bot auto off', stranger);
  assert.match(sent.at(-1)!.text, /Only the bot owner/);
  assert.equal(sched.get(GROUP)?.enabled, true);

  await say('@bot /auto now', `${ME}@s.whatsapp.net`);
  assert.match(sent.at(-1)!.text, /Market summary/);
  assert.equal(files.length, 2);

  await say('@bot auto off', `${ME}@s.whatsapp.net`);
  assert.match(sent.at(-1)!.text, /\*off\* in this chat/);
  assert.equal(sched.get(GROUP)?.enabled, false);
});
