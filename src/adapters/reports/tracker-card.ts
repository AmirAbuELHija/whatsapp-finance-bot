/**
 * Picture cards for "@bot trades" and "@bot watchlist": one row per stock, drawn as SVG and rasterized to PNG.
 * Trades show the live price, profit/loss from the entry and a bar from the stop-loss to the take-profit.
 */
import type { OutgoingFile } from '../../core/types.js';
import type { CardHeader, ClosedTrade, TrackerRenderer, TradeRow, WatchRow } from '../../services/tracker/tracker.js';
import { svgToPng } from './png.js';
import { COLORS, escapeXml, text } from './svg.js';

const WIDTH = 1080;
const PAD = 48;
const INNER = 28;
const HEADER = 150;

const money = (n: number | null | undefined): string =>
  n == null || !Number.isFinite(n)
    ? '—'
    : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: Math.abs(n) >= 1 ? 2 : 5 });
const pct = (n: number | null | undefined, digits = 1): string =>
  n == null || !Number.isFinite(n) ? '—' : `${n >= 0 ? '+' : '−'}${Math.abs(n).toFixed(digits)}%`;
const tone = (n: number | null | undefined): string =>
  n == null ? COLORS.muted : n > 0 ? COLORS.up : n < 0 ? COLORS.down : COLORS.muted;
const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

function pill(x: number, y: number, label: string, color: string, background: string, anchor: 'start' | 'end') {
  const width = label.length * 11.5 + 28;
  const left = anchor === 'end' ? x - width : x;
  return (
    `<rect x="${left}" y="${y - 25}" width="${width}" height="36" rx="18" fill="${background}"/>` +
    text(left + width / 2, y, label, { size: 20, weight: 700, color, anchor: 'middle' })
  );
}

function sessionPill(session: string): string {
  const colors: Record<string, [string, string]> = {
    'Market open': [COLORS.up, COLORS.upBg],
    'Pre-market': ['#9A6700', '#FFF8C5'],
    'After-hours': ['#8250DF', '#FBEFFF'],
  };
  const [color, background] = colors[session] ?? [COLORS.muted, COLORS.panel];
  return pill(WIDTH - PAD, 62, session, color, background, 'end');
}

function frame(title: string, header: CardHeader, body: string, height: number, footer: string): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}">`,
    `<rect width="${WIDTH}" height="${height}" fill="#FFFFFF"/>`,
    text(PAD, 70, title, { size: 44, weight: 700 }),
    sessionPill(header.session),
    text(PAD, 112, `Updated ${header.updated}`, { size: 22, color: COLORS.muted }),
    `<line x1="${PAD}" y1="${HEADER - 14}" x2="${WIDTH - PAD}" y2="${HEADER - 14}" stroke="${COLORS.grid}" stroke-width="2"/>`,
    body,
    text(PAD, height - 32, footer, { size: 17, color: COLORS.muted, maxWidth: WIDTH - PAD * 2 }),
    '</svg>',
  ].join('');
}

const TRADE_ROW = 176;

/** The stop-loss → entry → take-profit bar with the current price on it. */
function tradeBar(row: TradeRow, top: number): string {
  const left = PAD + INNER;
  const right = WIDTH - PAD - INNER;
  const span = row.tp - row.sl;
  const at = (value: number) => left + clamp((value - row.sl) / span, 0, 1) * (right - left);
  const entryX = at(row.entry);
  const y = top + 118;
  const parts = [
    `<rect x="${left}" y="${y}" width="${entryX - left}" height="12" rx="6" fill="${COLORS.downBg}"/>`,
    `<rect x="${entryX}" y="${y}" width="${right - entryX}" height="12" rx="6" fill="${COLORS.upBg}"/>`,
    `<rect x="${entryX - 2}" y="${y - 8}" width="4" height="28" fill="${COLORS.muted}"/>`,
    text(left, y + 42, `SL ${money(row.sl)}`, { size: 18, weight: 700, color: COLORS.down }),
    text(entryX, y + 42, `Entry ${money(row.entry)}`, { size: 18, color: COLORS.muted, anchor: 'middle' }),
    text(right, y + 42, `TP ${money(row.tp)}`, { size: 18, weight: 700, color: COLORS.up, anchor: 'end' }),
  ];
  if (row.price != null) {
    const color = row.price >= row.entry ? COLORS.up : COLORS.down;
    parts.push(
      `<circle cx="${at(row.price)}" cy="${y + 6}" r="13" fill="${color}" stroke="#FFFFFF" stroke-width="4"/>`,
    );
  }
  return parts.join('');
}

function tradeRow(row: TradeRow, top: number): string {
  const left = PAD + INNER;
  const right = WIDTH - PAD - INNER;
  const distances =
    row.price == null ? 'Price unavailable right now' : `TP ${pct(row.toTpPct)} away · SL ${pct(row.toSlPct)} away`;
  return [
    `<rect x="${PAD}" y="${top}" width="${WIDTH - PAD * 2}" height="${TRADE_ROW - 16}" rx="18" fill="${COLORS.panel}"/>`,
    text(left, top + 50, row.symbol, { size: 34, weight: 700 }),
    text(left, top + 84, distances, { size: 20, color: COLORS.muted }),
    text(right - 150, top + 50, money(row.price), { size: 32, weight: 700, anchor: 'end' }),
    pill(
      right,
      top + 47,
      pct(row.plPct),
      tone(row.plPct),
      row.plPct == null ? '#EAEEF2' : row.plPct >= 0 ? COLORS.upBg : COLORS.downBg,
      'end',
    ),
    text(right, top + 84, 'from entry', { size: 17, color: COLORS.muted, anchor: 'end' }),
    tradeBar(row, top),
  ].join('');
}

function closedLines(closed: readonly ClosedTrade[], top: number): { svg: string; height: number } {
  if (!closed.length) return { svg: '', height: 0 };
  const label = { tp: 'TP reached', sl: 'SL hit', closed: 'Closed' } as const;
  const lines = closed.map((c, i) => {
    const change = ((c.exit - c.entry) / c.entry) * 100;
    const y = top + 70 + i * 36;
    return (
      text(PAD, y, c.symbol, { size: 22, weight: 700 }) +
      text(PAD + 130, y, `${label[c.reason]} · ${money(c.entry)} to ${money(c.exit)}`, {
        size: 22,
        color: COLORS.muted,
      }) +
      text(WIDTH - PAD, y, pct(change), { size: 22, weight: 700, color: tone(change), anchor: 'end' })
    );
  });
  return {
    svg: text(PAD, top + 30, 'Recently closed', { size: 24, weight: 700 }) + lines.join(''),
    height: 70 + closed.length * 36,
  };
}

const WATCH_ROW = 126;

function watchRow(row: WatchRow, top: number): string {
  const left = PAD + INNER;
  const right = WIDTH - PAD - INNER;
  const away = (level: number) => (row.price == null ? '' : ` (${pct(((level - row.price) / row.price) * 100)} away)`);
  const alerts = [
    row.above != null ? `above ${money(row.above)}${away(row.above)}` : '',
    row.below != null ? `below ${money(row.below)}${away(row.below)}` : '',
  ].filter(Boolean);
  return [
    `<rect x="${PAD}" y="${top}" width="${WIDTH - PAD * 2}" height="${WATCH_ROW - 16}" rx="18" fill="${COLORS.panel}"/>`,
    text(left, top + 48, row.symbol, { size: 32, weight: 700 }),
    text(left, top + 86, alerts.length ? `Alert ${alerts.join(' · ')}` : 'No price alert', {
      size: 20,
      color: alerts.length ? COLORS.accent : COLORS.muted,
      maxWidth: 660,
    }),
    text(right, top + 48, money(row.price), { size: 30, weight: 700, anchor: 'end' }),
    pill(
      right,
      top + 90,
      row.changePct == null ? 'today —' : `${pct(row.changePct, 2)} today`,
      tone(row.changePct),
      row.changePct == null ? '#EAEEF2' : row.changePct >= 0 ? COLORS.upBg : COLORS.downBg,
      'end',
    ),
  ].join('');
}

const FOOTER_NOTE =
  'checked every minute, 04:00-20:00 New York time · may differ slightly from your broker · not financial advice';

export function tradesCardSvg(rows: readonly TradeRow[], closed: readonly ClosedTrade[], header: CardHeader): string {
  const body = rows.map((row, i) => tradeRow(row, HEADER + i * TRADE_ROW)).join('');
  const closedTop = HEADER + rows.length * TRADE_ROW;
  const recent = closedLines(closed, closedTop);
  const height = closedTop + recent.height + 80;
  return frame('Open trades', header, body + recent.svg, height, `Prices: ${header.source} · ${FOOTER_NOTE}`);
}

export function watchlistCardSvg(rows: readonly WatchRow[], header: CardHeader): string {
  const body = rows.map((row, i) => watchRow(row, HEADER + i * WATCH_ROW)).join('');
  const height = HEADER + rows.length * WATCH_ROW + 80;
  return frame('Watchlist', header, body, height, `Prices: ${header.source} · ${FOOTER_NOTE}`);
}

const stamp = (header: CardHeader) => escapeXml(header.updated.replace(/[^\dA-Za-z]+/g, '-')).toLowerCase();

export class TrackerCardRenderer implements TrackerRenderer {
  tradesCard(rows: readonly TradeRow[], closed: readonly ClosedTrade[], header: CardHeader): Promise<OutgoingFile> {
    return Promise.resolve({
      fileName: `trades-${stamp(header)}.png`,
      mimeType: 'image/png',
      data: svgToPng(tradesCardSvg(rows, closed, header), WIDTH),
    });
  }

  watchlistCard(rows: readonly WatchRow[], header: CardHeader): Promise<OutgoingFile> {
    return Promise.resolve({
      fileName: `watchlist-${stamp(header)}.png`,
      mimeType: 'image/png',
      data: svgToPng(watchlistCardSvg(rows, header), WIDTH),
    });
  }
}
