/**
 * Calendar dates in India time (Asia/Kolkata), written as "YYYY-MM-DD".
 *
 * Loan schedules are about days, not moments: "week 3 is due on 2026-12-17".
 * Working with plain date strings keeps every rule in one time zone, whatever
 * the server's or the phone's clock is set to.
 */

const INDIA_TIME_ZONE = "Asia/Kolkata";
const MS_PER_DAY = 86_400_000;

/** e.g. "2026-12-10" */
export type IndiaDate = string;

const formatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: INDIA_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

/** The India calendar date of a moment ("en-CA" formats as YYYY-MM-DD). */
export function toIndiaDate(moment: Date | string): IndiaDate {
  return formatter.format(new Date(moment));
}

/** Today's date in India. */
export function todayInIndia(): IndiaDate {
  return toIndiaDate(new Date());
}

/** Midnight UTC of the date, only used for day arithmetic below. */
function toUtcMidnight(day: IndiaDate): number {
  return Date.parse(`${day}T00:00:00Z`);
}

export function addDays(day: IndiaDate, days: number): IndiaDate {
  return new Date(toUtcMidnight(day) + days * MS_PER_DAY)
    .toISOString()
    .slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: IndiaDate, to: IndiaDate): number {
  return Math.round((toUtcMidnight(to) - toUtcMidnight(from)) / MS_PER_DAY);
}

/** 1 = Monday … 7 = Sunday. */
export function isoWeekday(day: IndiaDate): number {
  const sundayIsZero = new Date(toUtcMidnight(day)).getUTCDay();
  return sundayIsZero === 0 ? 7 : sundayIsZero;
}
