/** Organization-wide settings: one record, read by everyone, edited by a super admin. */

export interface LimitsSettings {
  min_principal: number;
  max_principal: number;
  min_months: number;
  max_months: number;
  max_fee_percent: number;
  max_interest_percent: number;
}

/** Starting loan defaults for accounts created after the value changes. */
export interface LoanDefaultsSettings {
  interest_percent: number;
  upfront_fee_percent: number;
  total_months: number;
}

/** Quick-pick chips and the sample loan shown in the app. Display only. */
export interface PresetsSettings {
  interest_percent: number[];
  upfront_fee_percent: number[];
  total_months: number[];
  preview_principal: number;
}

export interface ScheduleSettings {
  /** total_weeks = round(total_months × weeks_per_month), stored on the loan at issue */
  weeks_per_month: number;
  /** extra weeks after the term before an unpaid loan counts as overdue */
  overdue_grace_weeks: number;
}

export interface OfflineSettings {
  /** a payment whose collected_at is older than this is refused */
  payment_max_age_days: number;
  /** the app warns collectors this many days before the limit (display only) */
  payment_warn_before_days: number;
}

export interface AuthSettings {
  otp_resend_seconds: number;
  otp_resend_step_seconds: number;
  password_min_length: number;
  password_require_upper: boolean;
  password_require_number: boolean;
  password_require_symbol: boolean;
  approval_review_hours_min: number;
  approval_review_hours_max: number;
}

/** The forced app update. An empty min_version means no version is blocked. */
export interface AppVersionSettings {
  /** e.g. "1.1.0": older apps get 426 APP_UPDATE_REQUIRED */
  min_version: string;
  /** the newest version in the stores, for an optional "update available" hint */
  latest_version: string;
  android_url: string;
  ios_url: string;
}

export interface SettingsGroups {
  limits: LimitsSettings;
  loan_defaults: LoanDefaultsSettings;
  presets: PresetsSettings;
  schedule: ScheduleSettings;
  offline: OfflineSettings;
  auth: AuthSettings;
  app: AppVersionSettings;
}

export type SettingsGroupName = keyof SettingsGroups;

export interface AppSettings extends SettingsGroups {
  /** +1 on every saved change; the app refreshes its copy when it changes */
  version: number;
  updated_at: Date | null;
  updated_by: string | null;
}

/** Any subset of the groups, and any subset of keys inside a group. */
export type SettingsPatch = {
  [G in SettingsGroupName]?: Partial<SettingsGroups[G]>;
};

/** One failed check, as returned in a 400 response's `errors` list. */
export interface SettingsIssue {
  /** e.g. "presets.upfront_fee_percent[3]" */
  field: string;
  /** e.g. "max", "less_than", "integer", "unknown_key" */
  rule: string;
  message: string;
  limit?: number;
  other?: string;
  value?: unknown;
}
