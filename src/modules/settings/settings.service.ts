import type { Pool, PoolClient } from "pg";
import { withTransaction } from "../../config/database";
import { AppError } from "../../shared/errors/AppError";
import type { RequestingUser } from "../auth/auth.types";
import { AUDIT } from "../audit/audit.actions";
import { recordAudit } from "../audit/audit.service";
import { DEFAULT_SETTINGS } from "./settings.defaults";
import * as Repo from "./settings.repository";
import type {
  AppSettings,
  AppVersionSettings,
  AuthSettings,
  LimitsSettings,
  SettingsGroupName,
  SettingsGroups,
  SettingsPatch,
} from "./settings.types";
import { validateSettings } from "./settings.validation";
import { checkAppVersion } from "./appVersion";

type AuditMeta = Record<string, unknown>;

const GROUPS = Object.keys(DEFAULT_SETTINGS) as SettingsGroupName[];

/** Ascending, so the app can show presets as saved. */
function sortPresets(
  presets: SettingsGroups["presets"],
): SettingsGroups["presets"] {
  const asc = (values: number[]) => [...values].sort((a, b) => a - b);
  return {
    ...presets,
    interest_percent: asc(presets.interest_percent),
    upfront_fee_percent: asc(presets.upfront_fee_percent),
    total_months: asc(presets.total_months),
  };
}

/** Every known key, taken from what was saved or else from the defaults. */
function fillDefaults(saved: Repo.StoredSettings["value"]): SettingsGroups {
  const groups = {} as Record<SettingsGroupName, Record<string, unknown>>;
  for (const group of GROUPS) {
    const defaults = DEFAULT_SETTINGS[group] as unknown as Record<
      string,
      unknown
    >;
    const stored = saved[group] ?? {};
    groups[group] = Object.fromEntries(
      Object.keys(defaults).map((key) => [key, stored[key] ?? defaults[key]]),
    );
  }
  const filled = groups as unknown as SettingsGroups;
  return { ...filled, presets: sortPresets(filled.presets) };
}

function groupsOf(settings: AppSettings): SettingsGroups {
  const { version: _v, updated_at: _at, updated_by: _by, ...groups } = settings;
  return groups;
}

/**
 * The current settings, with a value for every key. Read from the database on
 * each call (one primary-key lookup), so a saved change applies to the next
 * request on every server instance without a restart.
 */
export async function getSettings(
  client?: Pool | PoolClient,
): Promise<AppSettings> {
  const stored = await Repo.readSettingsRepo(client);
  return {
    version: stored?.value.version ?? 1,
    updated_at: stored?.updated_at ?? null,
    updated_by: stored?.updated_by ?? null,
    ...fillDefaults(stored?.value ?? {}),
  };
}

/** What the app needs before login: sign-in rules and the required version. */
export async function getPublicSettings(): Promise<{
  version: number;
  auth: AuthSettings;
  app: AppVersionSettings;
}> {
  const { version, auth, app } = await getSettings();
  return { version, auth, app };
}

/** { "limits.max_fee_percent": 20 } style diff of the keys that changed. */
function diffSettings(before: SettingsGroups, after: SettingsGroups) {
  const old_value: Record<string, unknown> = {};
  const new_value: Record<string, unknown> = {};
  for (const group of GROUPS) {
    const a = before[group] as unknown as Record<string, unknown>;
    const b = after[group] as unknown as Record<string, unknown>;
    for (const key of Object.keys(b)) {
      if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
        old_value[`${group}.${key}`] = a[key];
        new_value[`${group}.${key}`] = b[key];
      }
    }
  }
  return Object.keys(new_value).length ? { old_value, new_value } : null;
}

export interface UpdateSettingsOptions {
  /** from If-Match: refuse the change when someone saved a newer version */
  expectedVersion?: number;
  /** the caller's X-App-Version header, if it sent one */
  appVersion?: string;
}

/**
 * Applies a partial change. The patch is merged onto the current record and the
 * whole result is validated; nothing is saved unless every check passes.
 */
export async function updateSettings(
  user: RequestingUser,
  patch: SettingsPatch,
  options: UpdateSettingsOptions = {},
  meta?: AuditMeta,
): Promise<AppSettings> {
  if (user.role !== "SUPER_ADMIN") {
    throw new AppError(403, "Only the super admin can change settings");
  }

  return withTransaction(async (client) => {
    await Repo.lockSettingsRepo(client);
    const current = await getSettings(client);

    if (
      options.expectedVersion !== undefined &&
      options.expectedVersion !== current.version
    ) {
      throw new AppError(
        409,
        "Settings were changed by someone else. Review the latest values and try again",
        true,
        "SETTINGS_VERSION_CONFLICT",
        { data: current },
      );
    }

    const before = groupsOf(current);
    const merged = {} as Record<SettingsGroupName, unknown>;
    for (const group of GROUPS) {
      merged[group] = { ...before[group], ...patch[group] };
    }
    const next = fillDefaults(merged as Repo.StoredSettings["value"]);

    const issues = validateSettings(next);
    if (issues.length) {
      throw new AppError(
        400,
        issues.length === 1 ? issues[0].message : "Some settings are not valid",
        true,
        "SETTINGS_INVALID",
        { errors: issues },
      );
    }

    // A minimum above the caller's own app would lock out the admin making
    // the change (and with it the way to undo it). Tools that send no
    // version header aren't checked.
    if (
      options.appVersion !== undefined &&
      next.app.min_version !== current.app.min_version &&
      checkAppVersion(options.appVersion, next.app)
    ) {
      throw new AppError(
        400,
        `app.min_version can't be above the version of the app you are using (${options.appVersion})`,
        true,
        "SETTINGS_INVALID",
        {
          errors: [
            {
              field: "app.min_version",
              rule: "above_own_version",
              value: next.app.min_version,
              message: "app.min_version can't be above your own app version",
            },
          ],
        },
      );
    }

    const diff = diffSettings(before, next);
    if (!diff) return current; // nothing changed: keep the version

    const version = current.version + 1;
    const saved = await Repo.saveSettingsRepo(
      client,
      { version, ...next },
      user.id,
    );
    await recordAudit(client, {
      action: AUDIT.SETTINGS_CHANGED,
      actor_id: user.id,
      target_id: null,
      entity_type: "SETTING",
      ...diff,
      meta: { ...meta, version },
    });

    return { version, ...saved, ...next };
  });
}

type LoanTerms = {
  principal?: number;
  months: number;
  fee: number;
  interest: number;
};

/**
 * Every way the loan terms break the global limits, as messages; empty when
 * they are fine. The principal is checked only when one is given.
 */
export function findLimitProblems(
  limits: LimitsSettings,
  terms: LoanTerms,
): string[] {
  const problems: string[] = [];
  if (
    terms.principal !== undefined &&
    (terms.principal < limits.min_principal ||
      terms.principal > limits.max_principal)
  ) {
    problems.push(
      `Loan amount must be between ${limits.min_principal} and ${limits.max_principal}`,
    );
  }
  if (terms.months < limits.min_months || terms.months > limits.max_months) {
    problems.push(
      `Term must be between ${limits.min_months} and ${limits.max_months} months`,
    );
  }
  if (terms.fee < 0 || terms.fee > limits.max_fee_percent) {
    problems.push(
      `Upfront fee must be between 0 and ${limits.max_fee_percent}%`,
    );
  }
  if (terms.interest < 0 || terms.interest > limits.max_interest_percent) {
    problems.push(
      `Interest must be between 0 and ${limits.max_interest_percent}%`,
    );
  }
  return problems;
}

/**
 * Throws a 400 with the first problem when loan terms are outside the global
 * limits. Used when a loan is issued and when loan defaults are set.
 */
export function assertWithinLimits(
  limits: LimitsSettings,
  terms: LoanTerms,
): void {
  const [firstProblem] = findLimitProblems(limits, terms);
  if (firstProblem) throw new AppError(400, firstProblem);
}
