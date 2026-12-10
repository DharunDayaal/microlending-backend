import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import {
  PG_FOREIGN_KEY_VIOLATION_ERROR_CODE,
  PG_UNIQUE_VIOLATION_ERROR_CODE,
} from "../../shared/constants";
import { AppError } from "../../shared/errors/AppError";
import { successResponse } from "../../shared/http/response";
import type {
  CollectionsDueQuerySchema,
  CollectPaymentSchema,
  CreateLoanSchema,
  ListLoansQuerySchema,
  ListPaymentsQuerySchema,
  QuoteLoanSchema,
} from "./loan.schema";
import type { CreateLoanPayload } from "./loan.types";
import * as LoanService from "./loan.service";
import { auditContext } from "../audit/audit.service";

export async function createLoan(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const {
      customer_id,
      nominal_amount,
      issued_at,
      total_months,
      upfront_fee_percentage,
      interest_percentage,
    } = req.body as CreateLoanSchema;

    const owningAdminId = await LoanService.assertCanIssueLoan(
      customer_id,
      req.user!,
    );

    const isActive = await LoanService.isCustomerLoanActive(customer_id);
    if (isActive) {
      throw new AppError(400, "Customer already has an active loan");
    }

    const { months, totalWeeks, amounts } = await LoanService.prepareNewLoan(
      req.user!,
      {
        nominal_amount,
        total_months,
        upfront_fee_percentage,
        interest_percentage,
      },
    );

    const payload: CreateLoanPayload = {
      customer_id,
      issued_by_admin_id: req.user!.id,
      owning_admin_id: owningAdminId,
      nominal_amount,
      upfront_fee: amounts.upfront_fee,
      disbursed_amount: amounts.disbursed_amount,
      total_payable_amount: amounts.total_payable_amount,
      weekly_payable_amount: amounts.weekly_payable_amount,
      total_months: months,
      total_weeks: totalWeeks,
      issued_at: issued_at ?? new Date(),
    };

    const loan = await LoanService.createLoan(payload, auditContext(req));
    successResponse(201, res, { loan }, "Loan created successfully");
  } catch (error) {
    if (
      (error as { code?: string }).code === PG_FOREIGN_KEY_VIOLATION_ERROR_CODE
    ) {
      return next(new AppError(400, "User not found"));
    }
    if ((error as { code?: string }).code === PG_UNIQUE_VIOLATION_ERROR_CODE) {
      return next(new AppError(400, "User already has an active loan"));
    }
    next(error);
  }
}

export async function quoteLoan(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const quote = await LoanService.quoteLoan(
      req.user!,
      req.body as QuoteLoanSchema,
    );
    successResponse(200, res, { quote }, "Loan quote calculated");
  } catch (error) {
    next(error);
  }
}

export async function collectPayment(
  req: Request<{ loanId: string }>,
  res: Response,
  next: NextFunction,
) {
  try {
    const { week_number, amount_paid, collected_at } =
      req.body as CollectPaymentSchema;

    const idempotencyKey = req.header("Idempotency-Key");
    if (
      idempotencyKey !== undefined &&
      !z.uuid().safeParse(idempotencyKey).success
    ) {
      throw new AppError(400, "Idempotency-Key must be a UUID");
    }

    const response = await LoanService.collectPayment(
      req.params.loanId,
      week_number,
      amount_paid,
      req.user!,
      { idempotencyKey, collectedAt: collected_at },
      auditContext(req),
    );

    // a retry of a payment that was already saved is a 200, a new payment a 201
    successResponse(
      response.replayed ? 200 : 201,
      res,
      response,
      response.replayed
        ? "Payment was already recorded"
        : "Payment collected successfully",
    );
  } catch (error) {
    next(error);
  }
}

export async function getLoanById(
  req: Request<{ loanId: string }>,
  res: Response,
  next: NextFunction,
) {
  try {
    const loan = await LoanService.getLoanById(req.params.loanId, req.user!);
    successResponse(200, res, { loan }, "Loan retrieved successfully");
  } catch (error) {
    next(error);
  }
}

export async function listLoans(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const filters = res.locals.query as ListLoansQuerySchema;
    const { rows, total } = await LoanService.listLoans(filters, req.user!);
    successResponse(
      200,
      res,
      {
        loans: rows,
        metadata: {
          current_page: filters.page,
          limit: filters.limit,
          has_next_page: filters.page * filters.limit < total,
        },
      },
      "Loans fetched successfully",
    );
  } catch (error) {
    next(error);
  }
}

export async function updateLoanStatus(
  req: Request<{ loanId: string }>,
  res: Response,
  next: NextFunction,
) {
  try {
    const { status } = req.body;
    const user = req.user!;
    const loan = await LoanService.updateLoanStatus(
      req.params.loanId,
      status,
      user,
      auditContext(req),
    );
    successResponse(200, res, { loan }, "Loan status updated successfully");
  } catch (error) {
    next(error);
  }
}

export async function collectionsDue(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const { preferred_payment_day, page, limit } = res.locals
      .query as CollectionsDueQuerySchema;
    const { rows, total, summary } = await LoanService.listCollectionsDue(
      req.user!,
      preferred_payment_day,
      page,
      limit,
    );

    successResponse(
      200,
      res,
      {
        loans: rows,
        summary,
        metadata: {
          current_page: page,
          limit,
          has_next_page: page * limit < total,
        },
      },
      "Collections due fetched successfully",
    );
  } catch (error) {
    next(error);
  }
}

export async function listPayments(
  request: Request<{ loanId: string }>,
  res: Response,
  next: NextFunction,
) {
  try {
    const { loanId } = request.params;
    const { page, limit } = res.locals.query as ListPaymentsQuerySchema;
    const { rows, total } = await LoanService.listPayments(
      loanId,
      page,
      limit,
      request.user!,
    );
    successResponse(
      200,
      res,
      {
        payments: rows,
        metadata: {
          current_page: page,
          limit,
          has_next_page: page * limit < total,
        },
      },
      "Payments fetched successfully",
    );
  } catch (error) {
    next(error);
  }
}
