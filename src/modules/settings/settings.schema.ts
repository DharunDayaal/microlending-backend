import { z } from "zod";
import type { SettingsIssue, SettingsPatch } from "./settings.types";

// Shape and type checks for PATCH /api/settings/update. Ranges and rules that compare
// two fields are checked on the merged result in settings.validation.ts.
// Strict objects reject unknown keys instead of silently ignoring typos.

const num = z.number(); // zod rejects NaN and Infinity
const int = z.number().int();
const numList = z.array(num);

export const settingsPatchSchema = z.strictObject({
  limits: z
    .strictObject({
      min_principal: num,
      max_principal: num,
      min_months: num,
      max_months: num,
      max_fee_percent: num,
      max_interest_percent: num,
    })
    .partial()
    .optional(),
  loan_defaults: z
    .strictObject({
      interest_percent: num,
      upfront_fee_percent: num,
      total_months: num,
    })
    .partial()
    .optional(),
  presets: z
    .strictObject({
      interest_percent: numList,
      upfront_fee_percent: numList,
      total_months: numList,
      preview_principal: num,
    })
    .partial()
    .optional(),
  schedule: z
    .strictObject({
      weeks_per_month: num,
      overdue_grace_weeks: int,
    })
    .partial()
    .optional(),
  offline: z
    .strictObject({
      payment_max_age_days: int,
      payment_warn_before_days: int,
    })
    .partial()
    .optional(),
  auth: z
    .strictObject({
      otp_resend_seconds: int,
      otp_resend_step_seconds: int,
      password_min_length: int,
      password_require_upper: z.boolean(),
      password_require_number: z.boolean(),
      password_require_symbol: z.boolean(),
      approval_review_hours_min: int,
      approval_review_hours_max: int,
    })
    .partial()
    .optional(),
  app: z
    .strictObject({
      min_version: z.string().trim(),
      latest_version: z.string().trim(),
      android_url: z.string().trim(),
      ios_url: z.string().trim(),
    })
    .partial()
    .optional(),
});

/** "presets.fee[3]" from ["presets", "fee", 3] */
function fieldName(path: PropertyKey[]): string {
  return path
    .map((part, i) =>
      typeof part === "number" ? `[${part}]` : `${i ? "." : ""}${String(part)}`,
    )
    .join("");
}

/** Parses a PATCH body; every problem is returned, not just the first. */
export function parseSettingsPatch(
  body: unknown,
):
  | { patch: SettingsPatch; issues: [] }
  | { patch: null; issues: SettingsIssue[] } {
  const result = settingsPatchSchema.safeParse(body ?? {});
  if (result.success) return { patch: result.data, issues: [] };

  const issues: SettingsIssue[] = result.error.issues.flatMap((issue) => {
    if (issue.code === "unrecognized_keys") {
      return issue.keys.map((key) => ({
        field: fieldName([...issue.path, key]),
        rule: "unknown_key",
        message: `${fieldName([...issue.path, key])} is not a setting`,
      }));
    }
    const field = fieldName(issue.path);
    const wantsInteger =
      issue.code === "invalid_type" && issue.expected === "int";
    return [
      {
        field,
        rule: wantsInteger ? "integer" : "type",
        message: wantsInteger
          ? `${field} must be a whole number`
          : `${field}: ${issue.message}`,
      },
    ];
  });
  return { patch: null, issues };
}
