import type { Request, Response, NextFunction } from "express";
import jwt from "jsonwebtoken";
import { AppError } from "../../shared/errors/AppError";
import { logger } from "../../shared/logger";
import { verifyAccessToken } from "./jwt";
import { findAdminByIdRepo } from "./auth.repository";
import { getAllowedRoles, isPublicRoute } from "./rbac.rules";
import type { AccessTokenPayload } from "./auth.types";

function requestPath(req: Request): string {
  const combined = `${req.baseUrl}${req.path}`;
  if (combined.length > 1 && combined.endsWith("/")) {
    return combined.slice(0, -1);
  }

  return combined || "/";
}

export async function rbacAuth(
  req: Request,
  _res: Response,
  next: NextFunction,
) {
  try {
    const path = requestPath(req);
    if (isPublicRoute(req.method, path)) {
      return next();
    }

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      return next(
        new AppError(
          401,
          "Missing or invalid access token",
          true,
          "TOKEN_MISSING",
        ),
      );
    }

    const token = authHeader.split(" ")[1];
    let decodedToken: AccessTokenPayload;
    try {
      decodedToken = verifyAccessToken(token);
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) {
        return next(
          new AppError(401, "Access token expired", true, "TOKEN_EXPIRED"),
        );
      }
      return next(
        new AppError(401, "Invalid access token", true, "TOKEN_INVALID"),
      );
    }

    const admin = await findAdminByIdRepo(decodedToken.user_id);
    if (!admin?.is_active) {
      return next(
        new AppError(
          401,
          "Account is no longer active",
          true,
          "ACCOUNT_INACTIVE",
        ),
      );
    }

    const allowedRoles = getAllowedRoles(req.method, path);
    if (!allowedRoles) {
      return next(new AppError(404, "Route not found"));
    }
    if (!allowedRoles?.includes(admin.role)) {
      return next(
        new AppError(
          403,
          "You don't have permission to perform this action",
          true,
          "FORBIDDEN",
        ),
      );
    }

    req.user = {
      id: admin.id,
      role: admin.role,
      teamId: admin.admin_id ?? admin.id,
    };
    next();
  } catch (error) {
    if (error instanceof AppError) {
      return next(error);
    }
    // Token problems are all handled above, so this is the server failing
    // (usually the database timing out on the user lookup). Answer 503, not 401,
    // so the app retries instead of treating the session as invalid.
    logger.error({ err: error }, "rbacAuth: could not check the user");
    next(
      new AppError(
        503,
        "Service is busy, please try again",
        true,
        "SERVICE_UNAVAILABLE",
      ),
    );
  }
}
