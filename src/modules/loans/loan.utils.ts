import type { Loan } from "./loan.types";

/**
 * True once the term plus the grace period has ended. A grace change applies to
 * existing loans straight away, because it is read here, not stored on the loan.
 */
export function isPastDue(
  loan: Pick<Loan, "issued_at" | "total_weeks">,
  overdueGraceWeeks: number,
): boolean {
  const dueDate = new Date(loan.issued_at);
  dueDate.setDate(
    dueDate.getDate() + (loan.total_weeks + overdueGraceWeeks) * 7,
  );
  return new Date() > dueDate;
}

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
