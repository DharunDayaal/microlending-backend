/**
 * Weeks in a loan term, from settings.schedule.weeks_per_month. Stored on the
 * loan at issue, so a later change to weeks_per_month never alters old loans.
 */
export function calculateTotalWeeks(
  totalMonths: number,
  weeksPerMonth: number,
): number {
  return Math.round(totalMonths * weeksPerMonth);
}
