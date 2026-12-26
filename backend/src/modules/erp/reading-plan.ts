const DAY = 86_400_000;
const MONTHS_BACK = 24;
/** What happened lately is still being corrected, so it is looked at again more often. */
const RECENT_MONTHS = 4;
const RECENT_AGAIN = 7 * DAY;
const OLD_AGAIN = 30 * DAY;

/** For each month such as 2026-12, when it was last read whole. */
export type MonthsRead = Record<string, string>;

function months(now: Date): string[] {
  return Array.from({ length: MONTHS_BACK + 1 }, (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7));
}

/** The first day that is kept. */
export const firstDay = (now: Date): string => `${months(now).at(-1)}-01`;

/** Months to read, the newest first. */
export function dueMonths(read: MonthsRead, now: Date): string[] {
  return months(now).filter((m, i) => !read[m] || now.getTime() - Date.parse(read[m]) > (i < RECENT_MONTHS ? RECENT_AGAIN : OLD_AGAIN));
}

/** The day from which on everything has been read, or null when nothing has. */
export function readBackTo(read: MonthsRead, now: Date): string | null {
  let from: string | null = null;
  for (const m of months(now)) {
    if (!read[m]) break;
    from = `${m}-01`;
  }
  return from;
}

/** An ERP that does one thing at a time is asked for a month in parts, so that a price check can go between them. */
export function slicesOf(month: string, parts: number): Array<{ from: string; to: string }> {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const size = Math.ceil(days / parts);
  const on = (d: number) => `${month}-${String(d).padStart(2, '0')}`;
  return Array.from({ length: Math.ceil(days / size) }, (_, i) => ({ from: on(i * size + 1), to: on(Math.min((i + 1) * size, days)) }));
}
