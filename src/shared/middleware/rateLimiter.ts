import type { NextFunction, Request, Response } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { verifyAccessToken } from "../../modules/auth/jwt";
import { AppError } from "../errors/AppError";

// Counts are kept in memory, so on Vercel each instance counts on its own.
// That still caps a single noisy client per instance; a shared store (e.g.
// Redis) is needed for exact limits across instances.

const MINUTE = 60 * 1000;

/** Signed-in requests, per user. Generous: a dashboard load fires many calls. */
const USER_LIMIT_PER_MINUTE = 300;
/** Requests without a valid token, per IP. Offices and mobile carriers put
 * many people behind one IP, so this cannot be tight. */
const IP_LIMIT_PER_MINUTE = 120;
/** Failed credential attempts per account + IP, per 15 minutes. */
const CREDENTIAL_FAILURES_PER_WINDOW = 10;
const CREDENTIAL_WINDOW = 15 * MINUTE;

function tooManyRequests(
  _req: Request,
  _res: Response,
  next: NextFunction,
): void {
  next(new AppError(429, "Too many requests, please try again later."));
}

function clientIp(req: Request): string {
  // ipKeyGenerator groups an IPv6 client's /56 so it can't rotate addresses.
  return ipKeyGenerator(req.ip ?? "unknown");
}

const userIdCache = new WeakMap<Request, string | null>();

/** The user id from a valid Bearer token, or null. Only a cheap HMAC check
 * (cached per request); rbacAuth still does the real authorization. */
function tokenUserId(req: Request): string | null {
  const cached = userIdCache.get(req);
  if (cached !== undefined) return cached;
  let userId: string | null = null;
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) {
    try {
      userId = verifyAccessToken(header.slice(7)).user_id;
    } catch {
      userId = null;
    }
  }
  userIdCache.set(req, userId);
  return userId;
}

// The export queue calls this with its own secret, not a user token.
const isInternal = (req: Request) => req.path.startsWith("/api/internal/");

const userLimiter = rateLimit({
  windowMs: MINUTE,
  limit: USER_LIMIT_PER_MINUTE,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: (req) => isInternal(req) || tokenUserId(req) === null,
  keyGenerator: (req) => `user:${tokenUserId(req)}`,
  handler: tooManyRequests,
});

const ipLimiter = rateLimit({
  windowMs: MINUTE,
  limit: IP_LIMIT_PER_MINUTE,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skip: (req) => isInternal(req) || tokenUserId(req) !== null,
  keyGenerator: (req) => `ip:${clientIp(req)}`,
  handler: tooManyRequests,
});

/** Global API limit: per user when signed in, per IP otherwise. */
export const apiRateLimiter = [userLimiter, ipLimiter];

function accountIdentifier(req: Request): string {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (typeof body.email === "string") return body.email.trim().toLowerCase();
  if (typeof body.phone_number === "string") {
    return body.phone_number.replace(/\D/g, "");
  }
  return "-";
}

/**
 * Brute-force guard for login, password reset, register and OTP verify.
 * Keyed by account + IP, so guessing one account's password is capped without
 * locking out other people on the same IP. Successful requests don't count.
 */
export const credentialRateLimiter = rateLimit({
  windowMs: CREDENTIAL_WINDOW,
  limit: CREDENTIAL_FAILURES_PER_WINDOW,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `cred:${accountIdentifier(req)}:${clientIp(req)}`,
  handler: (_req, _res, next) => {
    next(
      new AppError(
        429,
        "Too many failed attempts. Please try again in a few minutes.",
      ),
    );
  },
});
