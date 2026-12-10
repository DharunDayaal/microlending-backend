import type { AppVersionSettings } from "./settings.types";

/** App versions like "1.1.0", or "1.1.0+2" as the app sends them (build number ignored). */

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;

export function isVersion(value: string): boolean {
  return VERSION_PATTERN.test(value);
}

/** "1.1.0+2" → "1.1.0"; null when the value isn't a version. */
export function parseAppVersion(header: string | undefined): string | null {
  const version = header?.trim().split("+")[0] ?? "";
  return isVersion(version) ? version : null;
}

/** Negative when a < b, 0 when equal, positive when a > b. */
export function compareVersions(a: string, b: string): number {
  const partsA = a.split(".").map(Number);
  const partsB = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (partsA[i] !== partsB[i]) return partsA[i] - partsB[i];
  }
  return 0;
}

/** What the 426 response tells the app, so it can show its update screen. */
export interface UpdateRequired {
  current_version: string | null;
  min_version: string;
  latest_version: string;
  android_url: string;
  ios_url: string;
}

/**
 * null when the app may continue; otherwise the details for the 426. An empty
 * min_version blocks nothing. A missing or unreadable header counts as too old.
 */
export function checkAppVersion(
  header: string | undefined,
  app: AppVersionSettings,
): UpdateRequired | null {
  if (!isVersion(app.min_version)) return null;

  const appVersion = parseAppVersion(header);
  if (appVersion && compareVersions(appVersion, app.min_version) >= 0) {
    return null;
  }
  return {
    current_version: appVersion,
    min_version: app.min_version,
    latest_version: app.latest_version || app.min_version,
    android_url: app.android_url,
    ios_url: app.ios_url,
  };
}
