/** Wall-clock helpers: the date and time of a moment in a time zone, and "23:15"-style times typed in chat. */

export interface ZonedParts {
  /** "YYYY-MM-DD" in that time zone. */
  date: string;
  hour: number;
  minute: number;
  /** Minutes since midnight in that time zone. */
  minutes: number;
}

/** The local date and time of `ms` in `timeZone` (e.g. "Asia/Jerusalem", "America/New_York"). */
export function zonedParts(ms: number, timeZone: string): ZonedParts {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(ms));
  const get = (type: Intl.DateTimeFormatPartTypes): string => parts.find((p) => p.type === type)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour, minute, minutes: hour * 60 + minute };
}

/** "HH:MM" → minutes since midnight. */
export const clockMinutes = (time: string): number => {
  const [h = '0', m = '0'] = time.split(':');
  return Number(h) * 60 + Number(m);
};

/**
 * Reads a time typed in chat: "23:15", "23.15", "2315", "9:05", "23", "11pm", "11:15 pm".
 * Returns "HH:MM" (24-hour), or null when it isn't a valid time.
 */
export function parseClockTime(input: string): string | null {
  const match = /^(\d{1,2})(?:[:.]?(\d{2}))?(am|pm)?$/i.exec(input.trim().replace(/\s+/g, '').toLowerCase());
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? '0');
  const half = match[3];
  if (minute > 59) return null;
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (half === 'pm' ? 12 : 0);
  } else if (hour > 23) return null;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}
