import type { Pool, PoolClient } from "pg";
import { getPool } from "../../config/database";
import type { SettingsGroups } from "./settings.types";

type Client = Pool | PoolClient;

/** app_settings key of the settings record ({ version, limits, loan_defaults, ... }). */
const SETTINGS_KEY = "settings";
/** Where the limits lived before the settings record. Read only until the first save. */
const LEGACY_LIMITS_KEY = "loan_limits";

export interface StoredSettings {
  /** what was saved; groups or keys may be missing and are filled from defaults */
  value: Partial<Record<keyof SettingsGroups, Record<string, unknown>>> & {
    version?: number;
  };
  updated_at: Date | null;
  updated_by: string | null;
}

/**
 * The saved settings record. Before anything has been saved it is built from the
 * legacy loan_limits row, so the limits a super admin already set carry over.
 * Returns null when neither row exists.
 */
export async function readSettingsRepo(
  client: Client = getPool(),
): Promise<StoredSettings | null> {
  const { rows } = await client.query<{
    key: string;
    value: Record<string, unknown>;
    updated_at: Date;
    updated_by: string | null;
  }>(
    `SELECT key, value, updated_at, updated_by
     FROM app_settings WHERE key IN ($1, $2)`,
    [SETTINGS_KEY, LEGACY_LIMITS_KEY],
  );

  const current = rows.find((r) => r.key === SETTINGS_KEY);
  if (current) {
    return {
      value: current.value as StoredSettings["value"],
      updated_at: current.updated_at,
      updated_by: current.updated_by,
    };
  }

  const legacy = rows.find((r) => r.key === LEGACY_LIMITS_KEY);
  if (legacy) {
    return {
      value: { limits: legacy.value },
      updated_at: legacy.updated_at,
      updated_by: legacy.updated_by,
    };
  }
  return null;
}

/** Saves the whole record. Call inside a transaction that holds lockSettingsRepo. */
export async function saveSettingsRepo(
  client: PoolClient,
  value: SettingsGroups & { version: number },
  userId: string,
): Promise<{ updated_at: Date; updated_by: string }> {
  const { rows } = await client.query(
    `INSERT INTO app_settings (key, value, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3, now())
     ON CONFLICT (key) DO UPDATE
       SET value = EXCLUDED.value,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
     RETURNING updated_at, updated_by`,
    [SETTINGS_KEY, JSON.stringify(value), userId],
  );
  return rows[0];
}

/**
 * One settings writer at a time, until the transaction ends. An advisory lock
 * works even before the row exists, which a row lock (FOR UPDATE) would not.
 */
export async function lockSettingsRepo(client: PoolClient): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('app_settings'))`);
}
