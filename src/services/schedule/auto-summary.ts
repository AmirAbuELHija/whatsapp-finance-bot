/**
 * Automatic market summary for a chat. The owner turns it on with a time ("@bot auto on 23:15"); on every US
 * trading day at that time (in the bot's time zone) the bot posts the dashboard pictures, then a short text with
 * the headlines and the market mood. The settings live in a small JSON file, so restarts and deploys keep them.
 */
import { UserInputError, messageOf } from '../../core/errors.js';
import { clockMinutes, parseClockTime, zonedParts } from '../../core/time/clock.js';
import { isUsTradingDay } from '../../core/time/us-market-calendar.js';
import type { ChatTransport, Logger, MarketSnapshot, MarketStory, OutgoingFile } from '../../core/types.js';

export interface AutoSummaryEntry {
  /** "HH:MM", 24-hour, in the bot's time zone. */
  time: string;
  enabled: boolean;
  /** The local date ("YYYY-MM-DD") of the last automatic post, so a day is never posted twice. */
  lastSent?: string;
}

/** Chat id → its settings. */
export type AutoSummaryState = Record<string, AutoSummaryEntry>;

export interface AutoSummaryStore {
  load(): AutoSummaryState;
  save(state: AutoSummaryState): void;
}

export class MemoryAutoSummaryStore implements AutoSummaryStore {
  constructor(private state: AutoSummaryState = {}) {}
  load(): AutoSummaryState {
    return structuredClone(this.state);
  }
  save(state: AutoSummaryState): void {
    this.state = structuredClone(state);
  }
}

export interface BuiltSummary {
  files: OutgoingFile[];
  snapshot: MarketSnapshot;
  story: MarketStory;
}

export interface AutoSummaryOptions {
  store: AutoSummaryStore;
  /** Builds the dashboard pictures and the story (the same as "@bot summary"). */
  build: () => Promise<BuiltSummary>;
  timeZone: string;
  logger?: Logger | undefined;
  now?: () => number;
  /** A post may go out up to this long after its time (a restart or a busy minute must not skip a day). */
  lateWindowMinutes?: number;
  /** After a failed try, wait this long before trying again. */
  retryMinutes?: number;
  tickMs?: number;
}

/** What the "@bot auto" command needs. */
export interface AutoSummaryControl {
  enable(chatId: string, time?: string): AutoSummaryEntry;
  disable(chatId: string): boolean;
  status(chatId: string): string;
  preview(): Promise<{ text: string; files: OutgoingFile[] }>;
}

const NEW_YORK = 'America/New_York';
const MAX_HEADLINES = 4;

const signedPct = (value: number | null | undefined): string =>
  value == null ? '' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;

/** The market mood from the average index move, with the fear gauge when known. */
export function marketMood(snapshot: MarketSnapshot): string | null {
  const moves = snapshot.indexes.map((i) => i.changePct).filter((v): v is number => v != null);
  if (!moves.length) return null;
  const average = moves.reduce((sum, v) => sum + v, 0) / moves.length;
  const mood =
    average >= 0.5
      ? '🟢 Bullish'
      : average <= -0.5
        ? '🔴 Bearish'
        : average >= 0
          ? '🟡 Mixed, leaning up'
          : '🟡 Mixed, leaning down';
  const vix = snapshot.vix?.price;
  if (vix == null) return mood;
  const fear = vix >= 25 ? 'high fear' : vix >= 18 ? 'some nerves' : 'calm';
  return `${mood} · VIX ${vix.toFixed(1)} (${fear})`;
}

/** The text that goes after the pictures: what happened, a few headlines, and the mood with its reasons. */
export function autoSummaryText(snapshot: MarketSnapshot, story: MarketStory, now: number, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone }).format(
    new Date(now),
  );
  const when = snapshot.asOf ? `last close ${snapshot.asOf}` : day;
  const indexes = snapshot.indexes
    .map((i) => `${i.label} ${signedPct(i.changePct)}`.trim())
    .filter(Boolean)
    .join(' · ');
  const headlines = story.news.slice(0, MAX_HEADLINES).map((n) => `• *${n.title}*${n.detail ? ` – ${n.detail}` : ''}`);
  const mood = marketMood(snapshot);
  const drivers = story.causes.length
    ? `Drivers: ${story.causes.join(', ')}${story.effect ? ` → ${story.effect}` : ''}`
    : '';

  const sections = [
    [`📊 *Market summary · ${when}*`, `*${story.headline} ${story.accent}*`.replace(/\s+\*$/, '*'), indexes],
    headlines.length ? ['📰 *Headlines*', ...headlines] : [],
    [
      mood ? `🧭 *Market mood: ${mood}*` : '',
      story.subtitle,
      drivers,
      story.result ? `➡️ ${story.result}` : '',
      story.nextUp.length ? `👀 Next: ${story.nextUp.join(' · ')}` : '',
    ],
    ['_Not financial advice._'],
  ];
  return sections
    .map((lines) => lines.filter(Boolean).join('\n'))
    .filter(Boolean)
    .join('\n\n');
}

export class AutoSummaryScheduler implements AutoSummaryControl {
  private state: AutoSummaryState;
  private readonly lastAttempt = new Map<string, number>();
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private readonly now: () => number;

  constructor(private readonly options: AutoSummaryOptions) {
    this.state = options.store.load();
    this.now = options.now ?? Date.now;
  }

  enable(chatId: string, time?: string): AutoSummaryEntry {
    const saved = this.state[chatId];
    const parsed = time ? parseClockTime(time) : (saved?.time ?? null);
    if (!parsed) {
      throw new UserInputError(
        time ? `"${time}" isn't a time I understand. Try: @bot auto on 23:15` : 'Tell me the time: @bot auto on 23:15',
      );
    }
    const entry: AutoSummaryEntry = { ...saved, time: parsed, enabled: true };
    // A new time today should still be able to post today.
    if (saved?.time !== parsed) delete entry.lastSent;
    this.state[chatId] = entry;
    this.save();
    return entry;
  }

  disable(chatId: string): boolean {
    const entry = this.state[chatId];
    if (!entry?.enabled) return false;
    entry.enabled = false;
    this.save();
    return true;
  }

  get(chatId: string): AutoSummaryEntry | undefined {
    return this.state[chatId];
  }

  status(chatId: string): string {
    const entry = this.state[chatId];
    const zone = this.options.timeZone;
    if (!entry?.enabled) {
      return 'ℹ️ The automatic market summary is *off* in this chat. The owner can turn it on with "@bot auto on 23:15".';
    }
    return [
      `✅ The automatic market summary is *on*: every US trading day at *${entry.time}* (${zone}).`,
      entry.lastSent ? `Last sent: ${entry.lastSent}.` : 'Not sent yet.',
    ].join('\n');
  }

  async preview(): Promise<{ text: string; files: OutgoingFile[] }> {
    const built = await this.options.build();
    return {
      text: autoSummaryText(built.snapshot, built.story, this.now(), this.options.timeZone),
      files: built.files,
    };
  }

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

  /** The chats whose post is due right now. */
  due(): string[] {
    const now = this.now();
    if (!isUsTradingDay(zonedParts(now, NEW_YORK).date)) return [];
    const local = zonedParts(now, this.options.timeZone);
    const window = this.options.lateWindowMinutes ?? 60;
    const retryMs = (this.options.retryMinutes ?? 5) * 60_000;
    return Object.entries(this.state)
      .filter(([chatId, entry]) => {
        if (!entry.enabled || entry.lastSent === local.date) return false;
        const late = local.minutes - clockMinutes(entry.time);
        if (late < 0 || late >= window) return false;
        return now - (this.lastAttempt.get(chatId) ?? 0) >= retryMs;
      })
      .map(([chatId]) => chatId);
  }

  /** Sends every post that is due. Never throws. */
  async tick(transport: ChatTransport | null): Promise<void> {
    if (this.running || !transport) return;
    const chats = this.due();
    if (!chats.length) return;
    this.running = true;
    const { logger, timeZone } = this.options;
    const now = this.now();
    for (const chatId of chats) this.lastAttempt.set(chatId, now);
    try {
      const built = await this.options.build();
      const text = autoSummaryText(built.snapshot, built.story, now, timeZone);
      for (const chatId of chats) {
        try {
          for (const file of built.files) await transport.sendFile(chatId, file);
          await transport.send(chatId, text);
          const entry = this.state[chatId];
          if (entry) entry.lastSent = zonedParts(now, timeZone).date;
          this.save();
          logger?.info({ chatId, pictures: built.files.length }, 'automatic summary sent');
        } catch (error) {
          logger?.error({ chatId, error: messageOf(error) }, 'could not send the automatic summary');
        }
      }
    } catch (error) {
      logger?.warn({ chats, error: messageOf(error) }, 'automatic summary failed, will retry');
    } finally {
      this.running = false;
    }
  }

  private save(): void {
    this.options.store.save(this.state);
  }
}
