import { AppError } from "../../shared/errors/AppError";
import type { AuthSettings } from "../settings/settings.types";

/** Names the app uses to show which rule a password failed. */
export type PasswordRule = "min_length" | "upper" | "number" | "symbol";

/** The password_* rules from settings.auth that this password breaks. */
export function failedPasswordRules(
  password: string,
  auth: AuthSettings,
): PasswordRule[] {
  const failed: PasswordRule[] = [];
  if (password.length < auth.password_min_length) failed.push("min_length");
  if (auth.password_require_upper && !/\p{Lu}/u.test(password))
    failed.push("upper");
  if (auth.password_require_number && !/\d/.test(password))
    failed.push("number");
  if (auth.password_require_symbol && !/[^\p{L}\p{N}]/u.test(password))
    failed.push("symbol");
  return failed;
}

/**
 * Throws a 400 listing every failed rule. Used on register, password reset and
 * change password. Login does not check it, so a stricter rule never locks
 * anyone out of an existing password.
 */
export function assertPasswordAllowed(
  password: string,
  auth: AuthSettings,
): void {
  const failed = failedPasswordRules(password, auth);
  if (!failed.length) return;

  const needs: Record<PasswordRule, string> = {
    min_length: `at least ${auth.password_min_length} characters`,
    upper: "an uppercase letter",
    number: "a number",
    symbol: "a symbol",
  };
  const parts = failed.map((rule) => needs[rule]);
  const list =
    parts.length > 1
      ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`
      : parts[0];

  throw new AppError(400, `Password needs ${list}`, true, "PASSWORD_RULES", {
    failed_rules: failed,
    min_length: auth.password_min_length,
  });
}
