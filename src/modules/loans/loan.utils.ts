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

const percentOf = (amount: number, percent: number) =>
  Math.round((amount * percent) / 100);

/**
 * The money a loan with these terms stores. Issuing a loan and the quote
 * endpoint both use this, so the preview always matches what gets saved.
 * Fee and interest are rounded to whole rupees; the weekly amount rounds up.
 */
export function calculateLoanAmounts(
  principal: number,
  feePercent: number,
  interestPercent: number,
  totalWeeks: number,
) {
  const upfrontFee = percentOf(principal, feePercent);
  const interest = percentOf(principal, interestPercent);
  const totalPayable = principal + interest;
  return {
    upfront_fee: upfrontFee,
    disbursed_amount: principal - upfrontFee,
    interest,
    total_payable_amount: totalPayable,
    weekly_payable_amount:
      totalWeeks > 0 ? Math.ceil(totalPayable / totalWeeks) : 0,
  };
}
