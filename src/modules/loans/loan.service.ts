import { withTransaction } from "../../config/database";
import {
  PG_FOREIGN_KEY_VIOLATION_ERROR_CODE,
  PG_UNIQUE_VIOLATION_ERROR_CODE,
} from "../../shared/constants";
import { AppError } from "../../shared/errors/AppError";
import * as LoanRepository from "./loan.repository";
import { findCustomerAccessInfoRepo } from "../users/user.repository";
import type { RequestingUser } from "../auth/auth.types";
import type {
  CollectionDueLoan,
  CollectPaymentOptions,
  CollectPaymentResult,
  CreateLoanPayload,
  ListLoansFilters,
  Loan,
  LoanQuote,
  LoanStatus,
  LoanWithSummary,
  RepaymentTrack,
  ScheduleWeek,
  Weekday,
  WithSchedule,
} from "./loan.types";
import type { PoolClient } from "pg";
import { AUDIT } from "../audit/audit.actions";
import { recordAudit } from "../audit/audit.service";
import {
  assertWithinLimits,
  findLimitProblems,
  getSettings,
} from "../settings/settings.service";
import * as AuthRepository from "../auth/auth.repository";
import { calculateLoanAmounts, calculateTotalWeeks } from "./loan.utils";
import { addDays, todayInIndia } from "../../shared/utils/indiaDate";
import {
  buildSchedule,
  currentWeekOn,
  dueDateOfWeek,
  type ScheduleInput,
  type ScheduleOptions,
} from "./loan.schedule";

type AuditMeta = Record<string, unknown>;

/** A phone clock can run a little fast, so allow this much into the future. */
const COLLECTED_AT_FUTURE_SKEW_MS = 5 * 60 * 1000;

/**
 * A phone clock can be wrong or the sync late, so collected_at has limits. The
 * maximum age is settings.offline.payment_max_age_days.
 */
function parseCollectedAt(
  raw: string | undefined,
  maxAgeDays: number,
): Date | undefined {
  if (!raw) return undefined;
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) {
    throw new AppError(400, "collected_at is not a valid date and time");
  }
  const now = Date.now();
  if (at.getTime() > now + COLLECTED_AT_FUTURE_SKEW_MS) {
    throw new AppError(400, "collected_at cannot be in the future");
  }
  if (at.getTime() < now - maxAgeDays * 86_400_000) {
    throw new AppError(
      400,
      `collected_at is older than ${maxAgeDays} days. Please contact your admin`,
      true,
      undefined,
      { max_age_days: maxAgeDays },
    );
  }
  return at;
}

function auditStatusChange(
  client: PoolClient,
  loan: Loan,
  actorId: string,
  next: { status: LoanStatus; closed_at: Date | null },
  meta: Record<string, unknown>,
) {
  return recordAudit(client, {
    action: AUDIT.LOAN_STATUS_CHANGED,
    actor_id: actorId,
    entity_type: "LOAN",
    entity_id: loan.id,
    owning_admin_id: loan.owning_admin_id,
    old_value: { status: loan.status, closed_at: loan.closed_at ?? null },
    new_value: next,
    meta,
  });
}

async function assertLoanAccess(
  loan: Loan,
  user: RequestingUser,
  client?: PoolClient,
): Promise<void> {
  if (user.role === "SUPER_ADMIN") return;
  if (loan.owning_admin_id !== user.teamId) {
    throw new AppError(403, "You don't have access to this loan");
  }
  // employees see every loan (whoever issued it) of customers they created
  if (user.role === "USER") {
    const customer = await findCustomerAccessInfoRepo(loan.customer_id, client);
    if (!customer || customer.created_by !== user.id) {
      throw new AppError(403, "You don't have access to this loan");
    }
  }
}

/** Scope applied to list-style queries. */
function getLoanScope(user: RequestingUser): {
  owningAdminId?: string;
  createdBy?: string; // customers.created_by
} {
  return {
    owningAdminId: user.role === "SUPER_ADMIN" ? undefined : user.teamId,
    createdBy: user.role === "USER" ? user.id : undefined,
  };
}

/** A loan row plus what the schedule rules read; tracks are loaded if missing. */
type LoanForSchedule = Omit<ScheduleInput, "tracks"> & {
  id: string;
  tracks?: RepaymentTrack[];
};

/** "Today" and the grace weeks the schedule rules use, read once per request. */
export async function scheduleOptions(): Promise<ScheduleOptions> {
  const { schedule } = await getSettings();
  return {
    today: todayInIndia(),
    overdueGraceWeeks: schedule.overdue_grace_weeks,
  };
}

/**
 * Adds `schedule` to each loan, and the week rows too when `withWeeks` is set.
 * Loans without their tracks get them in one query for the whole page.
 * Callers read `scheduleOptions()` alongside their main query, so the
 * settings lookup doesn't add a round trip.
 */
export async function attachSchedules<T extends LoanForSchedule>(
  loans: T[],
  options: ScheduleOptions,
  { withWeeks = false } = {},
): Promise<(T & WithSchedule & { weeks?: ScheduleWeek[] })[]> {
  const needTracks = loans.filter((loan) => !loan.tracks).map((l) => l.id);
  const tracksByLoan = await LoanRepository.findTracksByLoanIdsRepo(needTracks);

  return loans.map((loan) => {
    const tracks = loan.tracks ?? tracksByLoan.get(loan.id) ?? [];
    const { schedule, weeks } = buildSchedule({ ...loan, tracks }, options);
    return withWeeks ? { ...loan, schedule, weeks } : { ...loan, schedule };
  });
}

const TERMINAL_STATUSES: LoanStatus[] = ["PAID_OFF", "CLOSED", "DEFAULTED"];

// ACTIVE / OVERDUE are system-controlled (nightly job + collectPayment)
const MANUAL_STATUSES: LoanStatus[] = ["DEFAULTED", "CLOSED"];

export async function isCustomerLoanActive(
  customerId: string,
): Promise<boolean> {
  const loan = await LoanRepository.findActiveLoanByCustomerIdRepo(customerId);
  return loan !== null;
}

/**
 * Checks the caller may issue a loan to this customer and returns the
 * customer's owning_admin_id (the loan inherits it).
 * ADMIN: customer must be in their team. USER: customer must be one they created.
 */
export async function assertCanIssueLoan(
  customerId: string,
  user: RequestingUser,
): Promise<string> {
  const customer = await findCustomerAccessInfoRepo(customerId);
  if (!customer) throw new AppError(404, "Customer not found");
  if (user.role !== "SUPER_ADMIN" && customer.owning_admin_id !== user.teamId) {
    throw new AppError(403, "You don't have access to this customer");
  }
  if (user.role === "USER" && customer.created_by !== user.id) {
    throw new AppError(
      403,
      "You can only issue loans to customers you created",
    );
  }
  return customer.owning_admin_id;
}

/** Loan terms as sent by the app; anything left out uses the defaults. */
export interface LoanTermsInput {
  nominal_amount: number;
  total_months?: number;
  upfront_fee_percentage?: number;
  interest_percentage?: number;
}

/**
 * Fills in the terms the caller left out with their defaults. An employee with
 * no defaults of their own uses the defaults of the admin they belong to.
 */
async function resolveLoanTerms(user: RequestingUser, input: LoanTermsInput) {
  const requester = await AuthRepository.findAdminByIdRepo(user.id);
  if (!requester) {
    throw new AppError(404, "Requesting user not found");
  }

  let defaultsSource = requester;
  if (
    requester.role === "USER" &&
    requester.default_upfront_fee_percentage === null
  ) {
    const managingAdmin = await AuthRepository.findAdminByIdRepo(
      requester.admin_id!,
    );
    if (!managingAdmin) {
      throw new AppError(404, "Managing admin not found");
    }
    defaultsSource = managingAdmin;
  }

  return {
    principal: input.nominal_amount,
    feePercent:
      input.upfront_fee_percentage ??
      defaultsSource.default_upfront_fee_percentage!,
    interestPercent:
      input.interest_percentage ?? defaultsSource.default_interest_percentage!,
    months: input.total_months ?? defaultsSource.default_total_months!,
  };
}

/**
 * The amounts and weeks of a new loan with these terms. Throws a 400 when the
 * terms are outside the limits. Used by issue loan.
 */
export async function prepareNewLoan(
  user: RequestingUser,
  input: LoanTermsInput,
) {
  const terms = await resolveLoanTerms(user, input);
  const { limits, schedule } = await getSettings();
  assertWithinLimits(limits, {
    principal: terms.principal,
    months: terms.months,
    fee: terms.feePercent,
    interest: terms.interestPercent,
  });

  const totalWeeks = calculateTotalWeeks(
    terms.months,
    schedule.weeks_per_month,
  );
  return {
    months: terms.months,
    totalWeeks,
    amounts: calculateLoanAmounts(
      terms.principal,
      terms.feePercent,
      terms.interestPercent,
      totalWeeks,
    ),
  };
}

/**
 * What issuing a loan with these terms today would save, for the preview.
 * Same defaults and maths as issuing. Terms outside the limits are not an
 * error here: they come back in `limit_errors` so the form can show them.
 */
export async function quoteLoan(
  user: RequestingUser,
  input: LoanTermsInput,
): Promise<LoanQuote> {
  const terms = await resolveLoanTerms(user, input);
  const { limits, schedule } = await getSettings();
  const limitErrors = findLimitProblems(limits, {
    principal: terms.principal,
    months: terms.months,
    fee: terms.feePercent,
    interest: terms.interestPercent,
  });

  const totalWeeks = calculateTotalWeeks(
    terms.months,
    schedule.weeks_per_month,
  );
  // Only terms that can be issued get due dates: a term past the limits
  // (say a million months) would otherwise build millions of dates.
  const issuedOn = todayInIndia();
  const dueDates =
    limitErrors.length > 0
      ? []
      : Array.from({ length: totalWeeks }, (_, i) =>
          addDays(issuedOn, (i + 1) * 7),
        );

  return {
    nominal_amount: terms.principal,
    upfront_fee_percentage: terms.feePercent,
    interest_percentage: terms.interestPercent,
    total_months: terms.months,
    ...calculateLoanAmounts(
      terms.principal,
      terms.feePercent,
      terms.interestPercent,
      totalWeeks,
    ),
    total_weeks: totalWeeks,
    first_due_date: dueDates[0] ?? null,
    due_dates: dueDates,
    limits_ok: limitErrors.length === 0,
    limit_errors: limitErrors,
  };
}

export async function createLoan(
  payload: CreateLoanPayload,
  meta?: AuditMeta,
): Promise<Loan> {
  try {
    return await withTransaction(async (client) => {
      const loan = await LoanRepository.createLoanRepo(payload, client);

      await recordAudit(client, {
        action: AUDIT.LOAN_CREATED,
        actor_id: payload.issued_by_admin_id,
        entity_type: "LOAN",
        entity_id: loan.id,
        owning_admin_id: payload.owning_admin_id,
        new_value: {
          customer_id: payload.customer_id,
          status: loan.status,
          nominal_amount: payload.nominal_amount,
          upfront_fee: payload.upfront_fee,
          disbursed_amount: payload.disbursed_amount,
          total_payable_amount: payload.total_payable_amount,
          weekly_payable_amount: payload.weekly_payable_amount,
          total_months: payload.total_months,
          total_weeks: payload.total_weeks,
          issued_at: payload.issued_at,
        },
        meta,
      });
      return loan;
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === PG_FOREIGN_KEY_VIOLATION_ERROR_CODE) {
      throw new AppError(404, "Customer not found");
    }
    if (code === PG_UNIQUE_VIOLATION_ERROR_CODE) {
      throw new AppError(400, "Customer already has an active loan");
    }
    throw error;
  }
}

export async function collectPayment(
  loanId: string,
  weekNumber: number,
  amountPaid: number,
  user: RequestingUser,
  opts: CollectPaymentOptions = {},
  meta?: AuditMeta,
): Promise<CollectPaymentResult> {
  if (amountPaid <= 0) {
    throw new AppError(400, "Amount paid must be a positive number");
  }
  const { offline, schedule } = await getSettings();
  const rules: PaymentRules = {
    collectedAt: parseCollectedAt(
      opts.collectedAt,
      offline.payment_max_age_days,
    ),
    overdueGraceWeeks: schedule.overdue_grace_weeks,
  };

  let result: Awaited<ReturnType<typeof collectPaymentTx>>;
  try {
    result = await withTransaction((client) =>
      collectPaymentTx(
        client,
        loanId,
        weekNumber,
        amountPaid,
        user,
        opts,
        rules,
        meta,
      ),
    );
  } catch (error) {
    // Same key sent for two different loans at the same moment: the loan locks
    // don't serialise them, so the unique index catches the second one.
    if (
      (error as { code?: string; constraint?: string }).code ===
        PG_UNIQUE_VIOLATION_ERROR_CODE &&
      (error as { constraint?: string }).constraint ===
        "payments_idempotency_key_uidx"
    ) {
      throw new AppError(
        409,
        "This request key was already used for a different payment",
      );
    }
    throw error;
  }

  // read after the commit, so the schedule includes this payment
  const saved = await LoanRepository.findLoanWithDetailsRepo(loanId);
  const [withSchedule] = await attachSchedules([saved!], {
    today: todayInIndia(),
    overdueGraceWeeks: rules.overdueGraceWeeks,
  });
  return {
    ...result,
    loan: { ...result.loan, schedule: withSchedule.schedule },
  };
}

/** Worked out from settings before the transaction starts. */
type PaymentRules = {
  /** when the money was collected (validated device time), if the app sent it */
  collectedAt?: Date;
  overdueGraceWeeks: number;
};

async function collectPaymentTx(
  client: PoolClient,
  loanId: string,
  weekNumber: number,
  amountPaid: number,
  user: RequestingUser,
  opts: CollectPaymentOptions,
  { collectedAt, overdueGraceWeeks }: PaymentRules,
  meta?: AuditMeta,
): Promise<Omit<CollectPaymentResult, "loan"> & { loan: Loan }> {
  const loan = await LoanRepository.findLoanByIdForUpdateRepo(client, loanId);
  if (!loan) {
    throw new AppError(404, "Loan not found");
  }
  // use the transaction's client: a second pool connection here can starve the pool
  await assertLoanAccess(loan, user, client);

  // The loan row is locked, so two requests with the same key run one after the
  // other and the second one finds the first one's payment here.
  if (opts.idempotencyKey) {
    const prior = await LoanRepository.findPaymentByKeyRepo(
      client,
      user.id,
      opts.idempotencyKey,
    );
    if (prior) {
      if (
        prior.loan_id !== loanId ||
        prior.week_number !== weekNumber ||
        prior.amount_paid !== amountPaid
      ) {
        throw new AppError(
          409,
          "This request key was already used for a different payment",
        );
      }
      // same request again: change nothing, return the current state
      const track = await LoanRepository.findTrackByIdRepo(
        client,
        prior.track_id,
      );
      return {
        track: {
          ...track,
          remaining_balance: Math.max(
            track.target_amount - track.total_collected,
            0,
          ),
        },
        loan,
        replayed: true,
        flags: [],
      };
    }
  }

  if (
    collectedAt &&
    collectedAt.getTime() < new Date(loan.issued_at).getTime()
  ) {
    throw new AppError(400, "collected_at is before the loan was issued");
  }

  if (loan.status !== "ACTIVE" && loan.status !== "OVERDUE") {
    throw new AppError(
      400,
      `Cannot collect payment on a ${loan.status.toLowerCase()} loan`,
    );
  }

  // A week that hasn't started can't be paid: the current week is the
  // latest one. (A retry of an accepted payment returned above.)
  const today = todayInIndia();
  const currentWeek = currentWeekOn(loan.issued_at, today);
  if (weekNumber > currentWeek) {
    const opensOn = addDays(dueDateOfWeek(loan.issued_at, weekNumber - 1), 1);
    throw new AppError(
      400,
      `Week ${weekNumber} hasn't started yet. Payments for it can be recorded from ${opensOn}.`,
      true,
      "WEEK_NOT_STARTED",
      { current_week: currentWeek, opens_on: opensOn },
    );
  }

  const collectedBefore = await LoanRepository.sumTotalCollectedForLoanRepo(
    client,
    loanId,
  );
  const outstanding = loan.total_payable_amount - collectedBefore;
  if (amountPaid > outstanding) {
    throw new AppError(
      400,
      `Amount exceeds the outstanding balance of ${outstanding}`,
    );
  }

  const weekIsPastTerm = weekNumber > loan.total_weeks;
  const track = await LoanRepository.findOrCreateTrackForUpdateRepo(
    client,
    loanId,
    weekNumber,
    loan.weekly_payable_amount,
    weekIsPastTerm,
  );

  // Clashes are accepted (the money was collected) but flagged for review.
  const flags: string[] = [];
  if (track.status === "PAID") flags.push("WEEK_ALREADY_PAID");
  if (
    (await LoanRepository.countOtherCollectorPaymentsRepo(
      client,
      track.id,
      user.id,
    )) > 0
  ) {
    flags.push("OTHER_COLLECTOR_THIS_WEEK");
  }

  const newTotalCollected = track.total_collected + amountPaid;
  const status =
    newTotalCollected >= track.target_amount
      ? "PAID"
      : newTotalCollected > 0
        ? "PARTIAL"
        : "UNPAID";

  const updateTrack = await LoanRepository.updateRepaymentTrackAfterPaymentRepo(
    client,
    track.id,
    newTotalCollected,
    status,
  );

  const payment = await LoanRepository.insertPaymentRepo(
    client,
    track.id,
    loanId,
    amountPaid,
    user.id,
    { idempotencyKey: opts.idempotencyKey, collectedAt, flags },
  );

  const remainingBalance = Math.max(
    updateTrack.target_amount - updateTrack.total_collected,
    0,
  );

  await recordAudit(client, {
    action: AUDIT.PAYMENT_RECORDED,
    actor_id: user.id,
    entity_type: "LOAN",
    entity_id: loanId,
    owning_admin_id: loan.owning_admin_id,
    old_value: {
      week_total_collected: track.total_collected,
      week_status: track.status,
    },
    new_value: {
      payment_id: payment.id,
      week_number: weekNumber,
      amount_paid: amountPaid,
      week_total_collected: updateTrack.total_collected,
      week_status: updateTrack.status,
      remaining_balance: remainingBalance,
    },
    meta: {
      ...meta,
      past_term_week: weekIsPastTerm,
      collected_at: collectedAt?.toISOString() ?? null,
      idempotency_key: opts.idempotencyKey ?? null,
      flags,
    },
  });

  const totalCollectedForLoan =
    await LoanRepository.sumTotalCollectedForLoanRepo(client, loanId);

  let updatedLoan = loan;
  if (totalCollectedForLoan >= loan.total_payable_amount) {
    await LoanRepository.updateLoanStatusRepo(client, loanId, "PAID_OFF");
    await LoanRepository.setLoanClosedAtRepo(client, loanId);
    updatedLoan = { ...loan, status: "PAID_OFF", closed_at: new Date() };
    await auditStatusChange(
      client,
      loan,
      user.id,
      { status: "PAID_OFF", closed_at: updatedLoan.closed_at ?? null },
      { ...meta, source: "PAYMENT_COLLECTED" },
    );
  } else if (
    loan.status === "ACTIVE" &&
    weekNumber > loan.total_weeks + overdueGraceWeeks
  ) {
    // paying a week past the term and the grace period: the loan is overdue
    await LoanRepository.updateLoanStatusRepo(client, loanId, "OVERDUE");
    updatedLoan = { ...loan, status: "OVERDUE" };
    await auditStatusChange(
      client,
      loan,
      user.id,
      { status: "OVERDUE", closed_at: loan.closed_at ?? null },
      { ...meta, source: "PAYMENT_COLLECTED" },
    );
  }

  return {
    track: { ...updateTrack, remaining_balance: remainingBalance },
    loan: updatedLoan,
    replayed: false,
    flags,
  };
}

export async function getLoanById(
  id: string,
  user: RequestingUser,
): Promise<LoanWithSummary> {
  const loan = await LoanRepository.findLoanWithDetailsRepo(id);
  if (!loan) {
    throw new AppError(404, "Loan not found");
  }
  await assertLoanAccess(loan, user);

  const { schedule, weeks } = buildSchedule(loan, await scheduleOptions());

  return {
    ...loan,
    outstanding_amount: loan.total_payable_amount - loan.total_collected,
    is_overdue: schedule.is_overdue,
    schedule,
    weeks,
    tracks: loan.tracks.map((track) => ({
      ...track,
      remaining_balance: Math.max(
        track.target_amount - track.total_collected,
        0,
      ),
    })),
  };
}

export async function listLoans(
  filters: ListLoansFilters,
  user: RequestingUser,
) {
  const scope = getLoanScope(user);
  const scopedFilters: ListLoansFilters = {
    ...filters,
    owning_admin_id: scope.owningAdminId,
    customer_created_by: scope.createdBy,
  };
  const [{ rows, total }, options] = await Promise.all([
    LoanRepository.listLoansRepo(scopedFilters),
    scheduleOptions(),
  ]);
  const withSchedule = await attachSchedules(rows, options);

  return {
    rows: withSchedule.map((row) => ({
      ...row,
      is_overdue: row.schedule.is_overdue,
    })),
    total,
  };
}

export async function updateLoanStatus(
  loanId: string,
  status: LoanStatus,
  user: RequestingUser,
  meta?: AuditMeta,
): Promise<Loan> {
  const loan = await LoanRepository.findLoanByIdRepo(loanId);
  if (!loan) throw new AppError(404, "Loan not found");
  await assertLoanAccess(loan, user);

  const isReopen = status === "ACTIVE";
  const isAdmin = user.role === "ADMIN" || user.role === "SUPER_ADMIN";

  if (!isAdmin) {
    throw new AppError(403, "Only admins can change a loan's status");
  }

  if (isReopen && !isAdmin) {
    throw new AppError(403, "Only admins can reopen a loan");
  }
  if (!isReopen && !MANUAL_STATUSES.includes(status)) {
    throw new AppError(
      400,
      "Status can only be set to ACTIVE, DEFAULTED or CLOSED manually",
    );
  }
  if (loan.status === status) {
    throw new AppError(400, `Loan is already ${status.toLowerCase()}`);
  }

  if (isReopen) {
    if (loan.status !== "DEFAULTED" && loan.status !== "CLOSED") {
      throw new AppError(
        400,
        "Only a defaulted or closed loan can be reopened",
      );
    }
    const totals = await LoanRepository.getLoanTotalsRepo(loanId);
    if (totals.total_collected >= loan.total_payable_amount) {
      throw new AppError(400, "A fully repaid loan cannot be reopened");
    }
  } else {
    if (loan.status === "CLOSED") {
      throw new AppError(400, "A closed loan cannot be changed");
    }
    if (loan.status === "PAID_OFF" && status !== "CLOSED") {
      throw new AppError(400, "A paid-off loan can only be moved to CLOSED");
    }
  }

  try {
    return await withTransaction(async (client) => {
      const locked = await LoanRepository.findLoanByIdForUpdateRepo(
        client,
        loanId,
      );
      if (!locked || locked.status !== loan.status) {
        throw new AppError(
          409,
          "Loan was just updated. Please refresh and try again",
        );
      }

      await LoanRepository.updateLoanStatusRepo(client, loanId, status);

      let updated: Loan;
      if (isReopen) {
        await LoanRepository.clearLoanClosedAtRepo(client, loanId);
        updated = { ...loan, status, closed_at: null };
      } else {
        if (TERMINAL_STATUSES.includes(status) && !loan.closed_at) {
          await LoanRepository.setLoanClosedAtRepo(client, loanId);
        }
        updated = {
          ...loan,
          status,
          closed_at: TERMINAL_STATUSES.includes(status)
            ? (loan.closed_at ?? new Date()) // was: new Date()
            : loan.closed_at,
        };
      }

      // outstanding at the moment of the change matters for DEFAULTED / CLOSED
      const totals = await LoanRepository.getLoanTotalsRepo(loanId, client);
      await auditStatusChange(
        client,
        loan,
        user.id,
        { status: updated.status, closed_at: updated.closed_at ?? null },
        {
          ...meta,
          source: "MANUAL",
          reopened: isReopen,
          outstanding_amount: Math.max(
            loan.total_payable_amount - totals.total_collected,
            0,
          ),
        },
      );
      return updated;
    });
  } catch (error) {
    // partial unique index: one ACTIVE/OVERDUE loan per customer
    if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION_ERROR_CODE) {
      throw new AppError(400, "Customer already has another active loan");
    }
    throw error;
  }
}

export async function listCollectionsDue(
  user: RequestingUser,
  preferredPaymentDay?: Weekday,
  page = 1,
  limit = 20,
): Promise<{
  rows: CollectionDueLoan[];
  total: number;
  summary: {
    total_customers: number;
    active_loans: number;
    overdue_loans: number;
    referred_customers: number;
  };
}> {
  const [{ rows, total, summary }, options] = await Promise.all([
    LoanRepository.listCollectionsDueRepo(
      page,
      limit,
      preferredPaymentDay,
      getLoanScope(user),
    ),
    scheduleOptions(),
  ]);

  // these rows already carry their tracks, so no extra query. The week rows
  // are for the Borrowers screen, which shows them without opening the loan.
  const withSchedule = await attachSchedules(rows, options, {
    withWeeks: true,
  });
  const mappedRows = withSchedule.map((loan) => ({
    ...loan,
    outstanding_amount: loan.total_payable_amount - loan.total_collected,
    is_overdue: loan.schedule.is_overdue,
  }));

  return { rows: mappedRows, total, summary };
}

export async function listPayments(
  loanId: string,
  page: number,
  limit: number,
  user: RequestingUser,
) {
  const loan = await LoanRepository.findLoanByIdRepo(loanId);
  if (!loan) throw new AppError(404, "Loan not found");
  await assertLoanAccess(loan, user);
  return LoanRepository.listPaymentsByLoanIdRepo(loanId, page, limit);
}
