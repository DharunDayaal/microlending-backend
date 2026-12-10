import z from "zod";

export const createLoanSchema = z.object({
  customer_id: z.string().min(1, "User ID is required"),
  nominal_amount: z.number().min(1, "Nominal amount is required"),
  total_months: z
    .number()
    .min(1, "Total months must be greater than 0")
    .optional(),
  issued_at: z.date().optional(),
  upfront_fee_percentage: z.number().min(0).max(100).optional(),
  interest_percentage: z.number().min(0).max(100).optional(),
});

/** The loan terms of createLoanSchema, without the customer or the date. */
export const quoteLoanSchema = createLoanSchema.pick({
  nominal_amount: true,
  total_months: true,
  upfront_fee_percentage: true,
  interest_percentage: true,
});

export const collectPaymentSchema = z.object({
  week_number: z.number().int().positive(),
  amount_paid: z.number().int(),
  /** when the money was collected, from the device (ISO 8601 with offset) */
  collected_at: z.iso.datetime({ offset: true }).optional(),
});

export const listLoansQuerySchema = z.object({
  status: z
    .enum(["ACTIVE", "OVERDUE", "PAID_OFF", "DEFAULTED", "CLOSED"])
    .optional(),
  customer_id: z.uuid().optional(),
  search: z.string().trim().min(1).optional(),
  issued_from: z.coerce.date().optional(),
  issued_to: z.coerce.date().optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

// The PAID_OFF will be handled inside collectPayment, no manual override of status to PAID_OFF is allowed
export const updateLoanStatusSchema = z.object({
  status: z.enum(["ACTIVE", "DEFAULTED", "CLOSED"]),
});

export const collectionsDueQuerySchema = z.object({
  preferred_payment_day: z
    .enum([
      "MONDAY",
      "TUESDAY",
      "WEDNESDAY",
      "THURSDAY",
      "FRIDAY",
      "SATURDAY",
      "SUNDAY",
    ])
    .optional(),
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().max(100).default(20),
});

export const listPaymentsQuerySchema = z.object({
  page: z.coerce.number().int().positive().default(1),
  limit: z.coerce.number().int().positive().default(20),
});

export type CreateLoanSchema = z.infer<typeof createLoanSchema>;
export type QuoteLoanSchema = z.infer<typeof quoteLoanSchema>;
export type CollectPaymentSchema = z.infer<typeof collectPaymentSchema>;
export type ListLoansQuerySchema = z.infer<typeof listLoansQuerySchema>;
export type CollectionsDueQuerySchema = z.infer<
  typeof collectionsDueQuerySchema
>;
export type ListPaymentsQuerySchema = z.infer<typeof listPaymentsQuerySchema>;
