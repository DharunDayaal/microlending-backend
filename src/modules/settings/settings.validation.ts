import type { SettingsGroups, SettingsIssue } from "./settings.types";
import { compareVersions, isVersion } from "./appVersion";

/**
 * Checks a complete settings record (the PATCH merged onto the current one).
 * Validating the merged result matters: lowering only `limits.max_fee_percent`
 * must still fail if a fee preset or default would end up above it.
 *
 * Returns every failed check; an empty list means the record is valid.
 */
export function validateSettings(s: SettingsGroups): SettingsIssue[] {
  const issues: SettingsIssue[] = [];
  const fail = (issue: SettingsIssue) => issues.push(issue);

  /** value must be in [min, max] */
  const between = (field: string, value: number, min: number, max: number) => {
    if (value < min) {
      fail({
        field,
        rule: "min",
        limit: min,
        value,
        message: `${field} must be at least ${min}`,
      });
    } else if (value > max) {
      fail({
        field,
        rule: "max",
        limit: max,
        value,
        message: `${field} must be at most ${max}`,
      });
    }
  };
  const aboveZero = (field: string, value: number) => {
    if (value <= 0) {
      fail({
        field,
        rule: "greater_than",
        limit: 0,
        value,
        message: `${field} must be more than 0`,
      });
    }
  };
  const lessThan = (
    field: string,
    value: number,
    other: string,
    otherValue: number,
  ) => {
    if (value >= otherValue) {
      fail({
        field,
        rule: "less_than",
        other,
        value,
        message: `${field} must be less than ${other}`,
      });
    }
  };
  /** 1–6 values, no duplicates, each in [min, max] */
  const presetList = (
    field: string,
    values: number[],
    min: number,
    max: number,
  ) => {
    if (values.length < 1 || values.length > 6) {
      fail({
        field,
        rule: values.length < 1 ? "min_items" : "max_items",
        limit: values.length < 1 ? 1 : 6,
        value: values.length,
        message: `${field} needs 1 to 6 values`,
      });
    }
    values.forEach((v, i) => {
      between(`${field}[${i}]`, v, min, max);
    });
    if (new Set(values).size !== values.length) {
      fail({
        field,
        rule: "duplicate",
        message: `${field} has the same value twice`,
      });
    }
  };

  const { limits, loan_defaults, presets, schedule, offline, auth, app } = s;

  // limits
  aboveZero("limits.min_principal", limits.min_principal);
  lessThan(
    "limits.min_principal",
    limits.min_principal,
    "limits.max_principal",
    limits.max_principal,
  );
  aboveZero("limits.min_months", limits.min_months);
  lessThan(
    "limits.min_months",
    limits.min_months,
    "limits.max_months",
    limits.max_months,
  );
  between("limits.max_fee_percent", limits.max_fee_percent, 0, 100);
  between("limits.max_interest_percent", limits.max_interest_percent, 0, 100);

  // loan_defaults must sit inside the limits
  between(
    "loan_defaults.interest_percent",
    loan_defaults.interest_percent,
    0,
    limits.max_interest_percent,
  );
  between(
    "loan_defaults.upfront_fee_percent",
    loan_defaults.upfront_fee_percent,
    0,
    limits.max_fee_percent,
  );
  between(
    "loan_defaults.total_months",
    loan_defaults.total_months,
    limits.min_months,
    limits.max_months,
  );

  // presets must sit inside the limits
  presetList(
    "presets.interest_percent",
    presets.interest_percent,
    0,
    limits.max_interest_percent,
  );
  presetList(
    "presets.upfront_fee_percent",
    presets.upfront_fee_percent,
    0,
    limits.max_fee_percent,
  );
  presetList(
    "presets.total_months",
    presets.total_months,
    limits.min_months,
    limits.max_months,
  );
  between(
    "presets.preview_principal",
    presets.preview_principal,
    limits.min_principal,
    limits.max_principal,
  );

  // schedule
  between("schedule.weeks_per_month", schedule.weeks_per_month, 4, 4.35);
  between("schedule.overdue_grace_weeks", schedule.overdue_grace_weeks, 0, 8);

  // offline
  between("offline.payment_max_age_days", offline.payment_max_age_days, 1, 30);
  between(
    "offline.payment_warn_before_days",
    offline.payment_warn_before_days,
    0,
    offline.payment_max_age_days - 1,
  );

  // auth
  between("auth.otp_resend_seconds", auth.otp_resend_seconds, 15, 300);
  between("auth.otp_resend_step_seconds", auth.otp_resend_step_seconds, 0, 300);
  between("auth.password_min_length", auth.password_min_length, 6, 64);
  between(
    "auth.approval_review_hours_min",
    auth.approval_review_hours_min,
    1,
    720,
  );
  if (auth.approval_review_hours_max < auth.approval_review_hours_min) {
    fail({
      field: "auth.approval_review_hours_max",
      rule: "at_least",
      other: "auth.approval_review_hours_min",
      value: auth.approval_review_hours_max,
      message:
        "auth.approval_review_hours_max must be at least auth.approval_review_hours_min",
    });
  }

  // app: versions look like "1.1.0", links are https, both may be left empty
  for (const field of ["min_version", "latest_version"] as const) {
    if (app[field] && !isVersion(app[field])) {
      fail({
        field: `app.${field}`,
        rule: "version",
        value: app[field],
        message: `app.${field} must look like 1.2.3`,
      });
    }
  }
  for (const field of ["android_url", "ios_url"] as const) {
    if (app[field] && !app[field].startsWith("https://")) {
      fail({
        field: `app.${field}`,
        rule: "https_url",
        value: app[field],
        message: `app.${field} must be an https:// link`,
      });
    }
  }
  if (
    isVersion(app.min_version) &&
    isVersion(app.latest_version) &&
    compareVersions(app.latest_version, app.min_version) < 0
  ) {
    fail({
      field: "app.latest_version",
      rule: "at_least",
      other: "app.min_version",
      value: app.latest_version,
      message: "app.latest_version must be at least app.min_version",
    });
  }

  return issues;
}
