import type { NextFunction, Request, Response } from "express";
import { AppError } from "../../shared/errors/AppError";
import { successResponse } from "../../shared/http/response";
import { auditContext } from "../audit/audit.service";
import * as Service from "./settings.service";
import { parseSettingsPatch } from "./settings.schema";
import type { AppSettings } from "./settings.types";

type Handler = (req: Request, res: Response) => Promise<void>;

const wrap =
  (fn: Handler) => async (req: Request, res: Response, next: NextFunction) => {
    try {
      await fn(req, res);
    } catch (error) {
      next(error);
    }
  };

/** `"7"`, `W/"7"` or `7` -> 7; undefined when the header is absent. */
function versionFromHeader(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const version = Number(value.replace(/^W\//, "").replace(/"/g, "").trim());
  if (!Number.isInteger(version) || version < 1) {
    throw new AppError(400, 'If-Match must be a settings version, e.g. "7"');
  }
  return version;
}

/** Sends the settings with an ETag; answers 304 when the app already has this version. */
function sendSettings(
  req: Request,
  res: Response,
  settings: AppSettings,
  message: string,
) {
  const etag = `"${settings.version}"`;
  res.setHeader("ETag", etag);
  res.setHeader("Cache-Control", "no-cache"); // may be cached, but revalidate each time
  if (req.method === "GET" && req.header("If-None-Match") === etag) {
    res.status(304).end();
    return;
  }
  successResponse(200, res, settings, message);
}

export const getSettings = wrap(async (req, res) => {
  sendSettings(
    req,
    res,
    await Service.getSettings(),
    "Settings fetched successfully",
  );
});

export const getPublicSettings = wrap(async (_req, res) => {
  const settings = await Service.getPublicSettings();
  successResponse(200, res, settings, "Settings fetched successfully");
});

export const updateSettings = wrap(async (req, res) => {
  const { patch, issues } = parseSettingsPatch(req.body);
  if (!patch) {
    throw new AppError(
      400,
      issues.length === 1 ? issues[0].message : "Some settings are not valid",
      true,
      "SETTINGS_INVALID",
      { errors: issues },
    );
  }
  const settings = await Service.updateSettings(
    req.user!,
    patch,
    {
      expectedVersion: versionFromHeader(req.header("If-Match")),
      appVersion: req.header("X-App-Version"),
    },
    auditContext(req),
  );
  sendSettings(req, res, settings, "Settings updated successfully");
});
