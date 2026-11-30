import type { Pool, PoolClient } from "pg";
import { getPool } from "../../config/database";
import type { SettingsGroups } from "./settings.types";

type Client = Pool | PoolClient;

/** app_settings key of the settings record ({ version, limits, loan_defaults, ... }). */
const SETTINGS_KEY = "settings";

export interface StoredSettings {
  /** what was saved; groups or keys may be missing and are filled from defaults */
  value: Partial<Record<keyof SettingsGroups, Record<string, unknown>>> & {
    version?: number;
  };
  updated_at: Date | null;
  updated_by: string | null;
}

/**
 * The saved settings record, or null before migration 017 has created it
 * (every setting then uses its default).
 */
export async function readSettingsRepo(
  client: Client = getPool(),
): Promise<StoredSettings | null> {
  const { rows } = await client.query<StoredSettings>(
    `SELECT value, updated_at, updated_by FROM app_settings WHERE key = $1`,
    [SETTINGS_KEY],
  );
  return rows[0] ?? null;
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
