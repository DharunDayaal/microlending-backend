import type { NextFunction, Request, Response } from "express";
import { AppError } from "../../shared/errors/AppError";
import { checkAppVersion } from "./appVersion";
import { getSettings } from "./settings.service";
import type { AppVersionSettings } from "./settings.types";

/**
 * The forced update. When settings.app.min_version is set, a request from an
 * app older than it (or one that sends no X-App-Version header) gets a 426
 * with code APP_UPDATE_REQUIRED, and the app shows its update screen.
 */

/** The app reads these before it knows its required version. */
const ALWAYS_ALLOWED_PREFIXES = ["/settings/public/"];

/**
 * min_version is read at most once a minute per server instance, instead of on
 * every request. After a change, an instance can take up to a minute to start
 * (or stop) blocking old apps, which is fine for a release switch.
 */
const SETTINGS_MAX_AGE_MS = 60_000;
let cached: { app: AppVersionSettings; readAt: number } | null = null;

async function appVersionSettings(): Promise<AppVersionSettings> {
  if (!cached || Date.now() - cached.readAt > SETTINGS_MAX_AGE_MS) {
    const { app } = await getSettings();
    cached = { app, readAt: Date.now() };
  }
  return cached.app;
}

export async function requireSupportedAppVersion(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  try {
    if (ALWAYS_ALLOWED_PREFIXES.some((p) => req.path.startsWith(p))) {
      return next();
    }

    const updateRequired = checkAppVersion(
      req.header("X-App-Version"),
      await appVersionSettings(),
    );
    if (!updateRequired) return next();

    next(
      new AppError(
        426,
        "Please update the app to continue.",
        true,
        "APP_UPDATE_REQUIRED",
        { data: updateRequired },
      ),
    );
  } catch (error) {
    next(error);
  }
}
