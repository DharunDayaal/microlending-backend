import type { SettingsGroups } from "./settings.types";

/**
 * The value of every setting that was never saved. These match what the app and
 * server did before settings existed, so an empty record changes nothing.
 */
export const DEFAULT_SETTINGS: SettingsGroups = {
  limits: {
    min_principal: 500,
    max_principal: 1_000_000,
    min_months: 0.5,
    max_months: 12,
    max_fee_percent: 20,
    max_interest_percent: 100,
  },
  loan_defaults: {
    interest_percent: 10,
    upfront_fee_percent: 5,
    total_months: 2.5,
  },
  presets: {
    interest_percent: [8, 10, 12.5, 15.5],
    upfront_fee_percent: [2.5, 5, 7.5, 10],
    total_months: [2, 2.5, 3, 4],
    preview_principal: 10_000,
  },
  schedule: {
    weeks_per_month: 4,
    overdue_grace_weeks: 0,
  },
  offline: {
    payment_max_age_days: 7,
    payment_warn_before_days: 2,
  },
  auth: {
    otp_resend_seconds: 30,
    otp_resend_step_seconds: 30,
    password_min_length: 8,
    password_require_upper: true,
    password_require_number: true,
    password_require_symbol: true,
    approval_review_hours_min: 24,
    approval_review_hours_max: 48,
  },
  // nothing is enforced until the super admin sets min_version
  app: {
    min_version: "",
    latest_version: "",
    android_url: "",
    ios_url: "",
  },
};
