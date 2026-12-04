/**
 * US stock market (NYSE/Nasdaq) trading days: closed on weekends and the regular market holidays.
 * Rule-based, so it needs no yearly update. Special one-off closures (e.g. a national day of mourning) are not known.
 */

const iso = (date: Date): string => date.toISOString().slice(0, 10);
const utc = (year: number, month: number, day: number): Date => new Date(Date.UTC(year, month - 1, day));
const addDays = (date: Date, days: number): Date => new Date(date.getTime() + days * 86_400_000);

/** The day of the month of the n-th `weekday` (0 = Sunday) in a month. */
function nthWeekday(year: number, month: number, weekday: number, n: number): Date {
  const first = utc(year, month, 1).getUTCDay();
  return utc(year, month, 1 + ((weekday - first + 7) % 7) + (n - 1) * 7);
}

function lastWeekday(year: number, month: number, weekday: number): Date {
  const last = utc(year, month + 1, 0);
  return addDays(last, -((last.getUTCDay() - weekday + 7) % 7));
}

/** Easter Sunday (Gregorian calendar, the "anonymous" algorithm). */
function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return utc(year, month, day);
}

/** A fixed-date holiday on a Saturday is observed on Friday, on a Sunday on Monday. */
function observed(date: Date): Date {
  const weekday = date.getUTCDay();
  if (weekday === 6) return addDays(date, -1);
  if (weekday === 0) return addDays(date, 1);
  return date;
}

const cache = new Map<number, Set<string>>();

/** The market holidays of a year as "YYYY-MM-DD". */
export function usMarketHolidays(year: number): Set<string> {
  const cached = cache.get(year);
  if (cached) return cached;
  const days: Date[] = [
    nthWeekday(year, 1, 1, 3), // Martin Luther King Jr. Day
    nthWeekday(year, 2, 1, 3), // Washington's Birthday
    addDays(easterSunday(year), -2), // Good Friday
    lastWeekday(year, 5, 1), // Memorial Day
    observed(utc(year, 7, 4)), // Independence Day
    nthWeekday(year, 9, 1, 1), // Labor Day
    nthWeekday(year, 11, 4, 4), // Thanksgiving
    observed(utc(year, 12, 25)), // Christmas
  ];
  // New Year's Day on a Saturday is not moved to Friday Dec 31 (that day stays a trading day).
  const newYear = utc(year, 1, 1);
  if (newYear.getUTCDay() !== 6) days.push(observed(newYear));
  if (year >= 2022) days.push(observed(utc(year, 6, 19))); // Juneteenth
  const holidays = new Set(days.map(iso));
  cache.set(year, holidays);
  return holidays;
}

/** True when the US stock market is open on this date ("YYYY-MM-DD", New York date). */
export function isUsTradingDay(date: string): boolean {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  const weekday = utc(year, month, day).getUTCDay();
  if (weekday === 0 || weekday === 6) return false;
  return !usMarketHolidays(year).has(date);
}
