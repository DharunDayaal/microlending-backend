/**
 * Loan schedule rules, computed for one India calendar day.
 *
 * The app used to work these out on the phone; they now live here so every
 * screen, phone and report agrees. All dates are India dates ("YYYY-MM-DD").
 *
 * Week N of a loan is due N × 7 days after the issue date. On the due day
 * itself the loan is still in that week (day 7 is week 1, day 8 is week 2).
 */
import {
  addDays,
  daysBetween,
  type IndiaDate,
  isoWeekday,
  toIndiaDate,
} from "../../shared/utils/indiaDate";
import type {
  LoanSchedule,
  LoanStatus,
  RepaymentTrack,
  ScheduleWeek,
  Weekday,
} from "./loan.types";

/** What the rules need to know about a loan. */
export interface ScheduleInput {
  status: LoanStatus;
  issued_at: Date | string;
  total_weeks: number;
  total_payable_amount: number;
  weekly_payable_amount: number;
  total_collected: number;
  tracks: RepaymentTrack[];
  /** the customer's collection day, if they have one */
  preferred_payment_day?: Weekday | null;
}

export interface ScheduleOptions {
  today: IndiaDate;
  /** settings.schedule.overdue_grace_weeks */
  overdueGraceWeeks: number;
}

const WEEKDAY_NUMBER: Record<Weekday, number> = {
  MONDAY: 1,
  TUESDAY: 2,
  WEDNESDAY: 3,
  THURSDAY: 4,
  FRIDAY: 5,
  SATURDAY: 6,
  SUNDAY: 7,
};

// ---------------------------------------------------------------------------
// Small rules, exported so payments and quotes use exactly the same ones
// ---------------------------------------------------------------------------

export function dueDateOfWeek(
  issuedAt: Date | string,
  week: number,
): IndiaDate {
  return addDays(toIndiaDate(issuedAt), week * 7);
}

/** The week the loan is in today: the first week whose due date is today or later. */
export function currentWeekOn(
  issuedAt: Date | string,
  today: IndiaDate,
): number {
  const days = daysBetween(toIndiaDate(issuedAt), today);
  return Math.max(1, Math.ceil(days / 7));
}

/**
 * The week a new payment ("Record payment") should be booked against: the
 * current week, but after the latest week that is fully paid. A week with
 * part of its money stays the collect week until it is paid, so the rest
 * of a partial payment goes against the same week.
 * Missed weeks are not filled from here; they are collected on their own row.
 * Past the term it keeps counting (13, 14, ...).
 * It can be after the current week (this week is paid): a payment for it is
 * refused until that week starts.
 */
export function collectWeekOn(
  issuedAt: Date | string,
  tracks: Pick<RepaymentTrack, "week_number" | "total_collected" | "status">[],
  today: IndiaDate,
): number {
  const firstWeekAfterMoney = Math.max(
    1,
    ...tracks
      .filter((t) => t.total_collected > 0 || t.status !== "UNPAID")
      .map((t) => (t.status === "PAID" ? t.week_number + 1 : t.week_number)),
  );
  return Math.max(firstWeekAfterMoney, currentWeekOn(issuedAt, today));
}

/**
 * True from the last due day of the term plus the grace weeks, while money is
 * still owed.
 * A loan the nightly job already marked OVERDUE stays overdue until paid.
 */
export function isPastTermOn(
  loan: Pick<ScheduleInput, "status" | "issued_at" | "total_weeks">,
  outstanding: number,
  { today, overdueGraceWeeks }: ScheduleOptions,
): boolean {
  if (outstanding <= 0) return false;
  if (loan.status === "OVERDUE") return true;
  if (loan.status !== "ACTIVE") return false;
  const lastDayOfGrace = dueDateOfWeek(
    loan.issued_at,
    loan.total_weeks + overdueGraceWeeks,
  );
  // Same day as the nightly job (mark_unpaid_tracks) flips the status, so the
  // answer doesn't change when the job runs. "YYYY-MM-DD" strings compare as dates.
  return today >= lastDayOfGrace;
}

/** The next date (today included) that falls on the weekday. */
function nextDateOnWeekday(weekday: Weekday, today: IndiaDate): IndiaDate {
  const daysAhead = (WEEKDAY_NUMBER[weekday] - isoWeekday(today) + 7) % 7;
  return addDays(today, daysAhead);
}

/** Never 100 until the loan is fully paid. */
function completedPercent(collected: number, total: number): number {
  if (total <= 0) return 0;
  if (collected >= total) return 100;
  return Math.min(99, Math.round((collected / total) * 100));
}

/** At least 1 when anything is overdue, and never more than what is left. */
function overduePercent(overdue: number, total: number, completed: number) {
  if (overdue <= 0 || total <= 0) return 0;
  const percent = Math.max(1, Math.round((overdue / total) * 100));
  return Math.min(percent, 100 - completed);
}

// ---------------------------------------------------------------------------
// The week rows and the schedule summary
// ---------------------------------------------------------------------------

/**
 * One row per week the tracker shows: weeks 1..total_weeks, any later week that
 * has a track, and for a loan past its term every week that has fallen due.
 */
export function buildWeeks(
  loan: ScheduleInput,
  isPastTerm: boolean,
  today: IndiaDate,
): ScheduleWeek[] {
  const trackByWeek = new Map(loan.tracks.map((t) => [t.week_number, t]));
  const lastTrackWeek = Math.max(0, ...trackByWeek.keys());

  // weeks without a track (and extension weeks) copy the last track's amount
  const fallbackTarget =
    trackByWeek.get(lastTrackWeek)?.target_amount ?? loan.weekly_payable_amount;

  const weeksDueSoFar = Math.max(
    0,
    Math.floor(daysBetween(toIndiaDate(loan.issued_at), today) / 7),
  );
  const lastWeek = Math.max(
    loan.total_weeks,
    lastTrackWeek,
    isPastTerm ? weeksDueSoFar : 0,
  );

  const weeks: ScheduleWeek[] = [];
  let nextScheduledFound = false;

  for (let week = 1; week <= lastWeek; week++) {
    const track = trackByWeek.get(week);
    const dueDate = dueDateOfWeek(loan.issued_at, week);
    const isExtension = week > loan.total_weeks;
    const target = track?.target_amount ?? fallbackTarget;
    const collected = track?.total_collected ?? 0;

    let state: ScheduleWeek["state"];
    if (track?.status === "PAID") {
      state = "PAID";
    } else if (track?.status === "PARTIAL") {
      state = "PARTIAL";
    } else if (isExtension || dueDate < today) {
      state = "MISSED";
    } else if (!nextScheduledFound) {
      nextScheduledFound = true;
      state = "SCHEDULED"; // the first unpaid week that isn't late yet
    } else {
      state = "UPCOMING";
    }

    weeks.push({
      week,
      track_id: track?.id ?? null,
      due_date: dueDate,
      target,
      collected,
      remaining: Math.max(0, target - collected),
      state,
      is_extension: isExtension,
    });
  }
  return weeks;
}

/** The schedule summary sent on every loan, plus the week rows it came from. */
export function buildSchedule(
  loan: ScheduleInput,
  options: ScheduleOptions,
): { schedule: LoanSchedule; weeks: ScheduleWeek[] } {
  const { today } = options;
  const outstanding = Math.max(
    0,
    loan.total_payable_amount - loan.total_collected,
  );
  const isPastTerm = isPastTermOn(loan, outstanding, options);
  const weeks = buildWeeks(loan, isPastTerm, today);
  const isOpen = loan.status === "ACTIVE" || loan.status === "OVERDUE";

  // weeks that still have money left (only open loans take payments)
  const owedWeeks = isOpen
    ? weeks.filter((w) => w.state !== "PAID" && w.remaining > 0)
    : [];
  const lateWeeks = owedWeeks.filter(
    (w) => w.is_extension || w.due_date < today,
  );
  const nextOwed = owedWeeks[0] ?? null;

  const overdueAmount = Math.min(
    outstanding,
    lateWeeks.reduce((sum, w) => sum + w.remaining, 0),
  );

  // A late week means the loan is overdue even before the nightly job runs.
  const stage: LoanStatus =
    loan.status === "ACTIVE" && (isPastTerm || overdueAmount > 0)
      ? "OVERDUE"
      : loan.status;

  const daysLate =
    lateWeeks.length === 0
      ? 0
      : Math.max(1, daysBetween(lateWeeks[0].due_date, today));

  let nextPaymentDate: IndiaDate | null = null;
  if (isOpen && nextOwed) {
    nextPaymentDate = loan.preferred_payment_day
      ? nextDateOnWeekday(loan.preferred_payment_day, today)
      : nextOwed.due_date;
  }

  const completed = completedPercent(
    loan.total_collected,
    loan.total_payable_amount,
  );

  const collectWeek = isOpen
    ? collectWeekOn(loan.issued_at, loan.tracks, today)
    : null;

  const schedule: LoanSchedule = {
    as_of: today,
    stage,
    is_overdue: isPastTerm,
    current_week: currentWeekOn(loan.issued_at, today),
    maturity_date: dueDateOfWeek(loan.issued_at, loan.total_weeks),
    collect_week: collectWeek,
    collect_due_date:
      collectWeek === null ? null : dueDateOfWeek(loan.issued_at, collectWeek),
    next_due_week: nextOwed?.week ?? null,
    next_due_date: nextOwed?.due_date ?? null,
    next_payment_date: nextPaymentDate,
    days_late: daysLate,
    overdue_amount: overdueAmount,
    overdue_weeks: lateWeeks.length,
    paid_weeks: loan.tracks.filter((t) => t.status === "PAID").length,
    partial_weeks: loan.tracks.filter((t) => t.status === "PARTIAL").length,
    outstanding_amount: outstanding,
    completed_percent: completed,
    overdue_percent: overduePercent(
      overdueAmount,
      loan.total_payable_amount,
      completed,
    ),
  };

  return { schedule, weeks };
}
