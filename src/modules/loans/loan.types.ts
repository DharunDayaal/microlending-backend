import type { Week } from "../users/user.types";

export type Weekday = Week;

export type LoanStatus =
  | "ACTIVE"
  | "OVERDUE"
  | "PAID_OFF"
  | "DEFAULTED"
  | "CLOSED";

export type PaymentStatus = "UNPAID" | "PAID" | "PARTIAL";

export interface Loan {
  id: string;
  customer_id: string;
  issued_by_admin_id: string;
  owning_admin_id: string;
  nominal_amount: number;
  upfront_fee: number;
  disbursed_amount: number;
  total_payable_amount: number;
  weekly_payable_amount: number;
  total_months: number;
  total_weeks: number;
  status: LoanStatus;
  issued_at: Date;
  closed_at: Date | null;
}

export interface CreateLoanPayload {
  customer_id: string;
  issued_by_admin_id: string;
  owning_admin_id: string;
  nominal_amount: number;
  upfront_fee: number;
  disbursed_amount: number;
  total_payable_amount: number;
  weekly_payable_amount: number;
  total_months: number;
  total_weeks: number;
  issued_at: Date;
}

export interface RepaymentTrack {
  id: string;
  loan_id: string;
  week_number: number;
  total_collected: number;
  target_amount: number;
  status: PaymentStatus;
  is_overdued: boolean;
}

export interface RepaymentTrackResponse extends RepaymentTrack {
  remaining_balance: number;
}

export interface InsertPaymentOptions {
  idempotencyKey?: string | null;
  /** when the money was collected (device time); defaults to now() */
  collectedAt?: Date | null;
  flags?: string[];
}

export interface Payment {
  id: string;
  track_id: string;
  loan_id: string;
  amount_paid: number;
  collected_by_admin_id: string;
  /** when the money was collected (device time if the app sent it) */
  paid_at: Date;
  idempotency_key: string | null;
  /** when the server received it */
  received_at: Date;
  flags: string[];
}

export type CollectPaymentOptions = {
  /** from the Idempotency-Key header (a UUID the app makes once per payment) */
  idempotencyKey?: string;
  /** ISO time the money was collected, from the device */
  collectedAt?: string;
};

export type CollectPaymentResult = {
  track: RepaymentTrackResponse;
  loan: Loan & WithSchedule;
  /** true when this was a retry of a payment that was already saved */
  replayed: boolean;
  /** review flags, e.g. WEEK_ALREADY_PAID, OTHER_COLLECTOR_THIS_WEEK */
  flags: string[];
};

export interface LoanWithSummary extends Loan, WithSchedule {
  total_collected: number;
  outstanding_amount: number;
  paid_weeks: number;
  partial_weeks: number;
  tracks: RepaymentTrackResponse[];
  is_overdue: boolean;
  /** every week row the tracker shows, including weeks with no track yet */
  weeks: ScheduleWeek[];
}

export interface ListLoansFilters {
  status?: LoanStatus;
  customer_id?: string;
  owning_admin_id?: string;
  search?: string;
  issued_from?: Date;
  issued_to?: Date;
  customer_created_by?: string;
  page: number;
  limit: number;
}

export interface LoanListRow extends Loan {
  customer_name: string;
  phone_number: string;
  preferred_payment_day: Weekday | null;
  total_collected: number;
  total: number;
}

export interface LoanDetailRow extends Loan {
  preferred_payment_day: Weekday | null;
  total_collected: number;
  paid_weeks: number;
  partial_weeks: number;
  tracks: RepaymentTrack[];
}

export interface CollectionDueLoan extends Loan, WithSchedule {
  weeks?: ScheduleWeek[];
  customer_name: string;
  phone_number: string;
  preferred_payment_day: Weekday | null;
  total_collected: number;
  outstanding_amount: number;
  is_overdue: boolean;
  tracks: RepaymentTrack[];
}

export interface CollectionDueRow extends Loan {
  customer_name: string;
  phone_number: string;
  preferred_payment_day: Weekday | null;
  total_collected: number;
  tracks: RepaymentTrack[];
}

export interface ActiveLoanRow extends Loan {
  customer_name: string;
  phone_number: string;
  preferred_payment_day: Weekday | null;
}

export interface PaymentWithWeek extends Payment {
  week_number: number;
}

/** One week row of a loan, as the tracker shows it. Dates are India dates. */
export interface ScheduleWeek {
  week: number;
  /** null for a week that has no track yet */
  track_id: string | null;
  due_date: string;
  target: number;
  collected: number;
  remaining: number;
  /** SCHEDULED is the first unpaid week that isn't late; later ones are UPCOMING */
  state: "PAID" | "PARTIAL" | "MISSED" | "SCHEDULED" | "UPCOMING";
  /** the week is past the loan's term */
  is_extension: boolean;
}

/** Schedule values sent on every loan so the app doesn't compute them. */
export interface LoanSchedule {
  /** the India date these values were computed for */
  as_of: string;
  /** the status to show: ACTIVE becomes OVERDUE once a week is late */
  stage: LoanStatus;
  /** the term plus the grace weeks has ended with money still owed */
  is_overdue: boolean;
  current_week: number;
  maturity_date: string;
  /** the week "Record payment" uses; null when the loan takes no payments */
  collect_week: number | null;
  /** the due date of collect_week */
  collect_due_date: string | null;
  /** the oldest week with money left; null when nothing is owed */
  next_due_week: number | null;
  next_due_date: string | null;
  /** the customer's next collection day (today included), or the next due date */
  next_payment_date: string | null;
  days_late: number;
  /** money left on late weeks, capped at the outstanding amount */
  overdue_amount: number;
  overdue_weeks: number;
  paid_weeks: number;
  partial_weeks: number;
  outstanding_amount: number;
  completed_percent: number;
  overdue_percent: number;
}

export interface WithSchedule {
  schedule: LoanSchedule;
}

export interface LoanQuote {
  nominal_amount: number;
  upfront_fee_percentage: number;
  interest_percentage: number;
  total_months: number;
  upfront_fee: number;
  disbursed_amount: number;
  interest: number;
  total_payable_amount: number;
  weekly_payable_amount: number;
  total_weeks: number;
  first_due_date: string | null;
  due_dates: string[];
  /** false when issuing these terms would be refused */
  limits_ok: boolean;
  limit_errors: string[];
}
