import { AppError } from "../../shared/errors/AppError";
import { compareOtp } from "./otp.utils";
import { comparePassword } from "./password";
import { hashRefreshToken, signAccessToken, signRefreshToken } from "./jwt";
import { calculateTotalWeeks } from "../loans/loan.utils";
import { assertWithinLimits, getSettings } from "../settings/settings.service";
import { assertPasswordAllowed } from "./password.policy";
import * as AuthRepository from "./auth.repository";
import type {
  AdminUserPublic,
  RegisterAdminPayload,
  TokenPair,
} from "./auth.types";
import { hashPassword } from "./password";
import {
  OTP_MAX_ATTEMPTS,
  PG_UNIQUE_VIOLATION_ERROR_CODE,
  VERIFIED_OTP_VALID_FOR_MINUTES,
} from "../../shared/constants";
import { getPool, withTransaction } from "../../config/database";
import * as OtpRepository from "./otp.repository";
import type {
  LoginByEmailSchema,
  LoginByPhoneSchema,
  ResetPasswordSchema,
} from "./auth.schema";
import * as RefreshRepository from "./refreshToken.repository";
import { AUDIT } from "../audit/audit.actions";
import { recordAudit, recordAuditSafe } from "../audit/audit.service";

type AuditMeta = Record<string, unknown>;
type LoginMethod = "EMAIL" | "PHONE_OTP";

function auditLoginFailed(
  method: LoginMethod,
  reason: string,
  account: { id: string } | null,
  identifier: string,
  meta?: AuditMeta,
): Promise<void> {
  return recordAuditSafe(getPool(), {
    action: AUDIT.LOGIN_FAILED,
    actor_id: null,
    target_id: account?.id ?? null,
    // identifier is stored only when no account matched
    meta: { ...meta, method, reason, ...(account ? {} : { identifier }) },
  });
}

function auditLoginBlocked(
  method: LoginMethod,
  reason: "ACCOUNT_PENDING_APPROVAL" | "ACCOUNT_DEACTIVATED",
  account: { id: string },
  credentialsVerified: boolean,
  meta?: AuditMeta,
): Promise<void> {
  return recordAuditSafe(getPool(), {
    action: AUDIT.LOGIN_BLOCKED,
    actor_id: null,
    target_id: account.id,
    meta: {
      ...meta,
      method,
      reason,
      credentials_verified: credentialsVerified,
    },
  });
}

function toController(
  admin: Awaited<ReturnType<typeof AuthRepository.createAdminRepo>>,
): AdminUserPublic {
  const { password_hash, ...rest } = admin;
  return rest;
}

export async function registerAdmin(
  payload: RegisterAdminPayload,
  meta?: AuditMeta,
): Promise<AdminUserPublic> {
  const { auth, limits, loan_defaults, schedule } = await getSettings();
  assertPasswordAllowed(payload.password, auth);

  // starting loan defaults: what was sent, else settings.loan_defaults
  const fee =
    payload.default_upfront_fee_percentage ?? loan_defaults.upfront_fee_percent;
  const interest =
    payload.default_interest_percentage ?? loan_defaults.interest_percent;
  const months = payload.default_total_months ?? loan_defaults.total_months;
  assertWithinLimits(limits, { months, fee, interest });

  const passwordHash = await hashPassword(payload.password);
  const validSince = new Date(
    Date.now() - VERIFIED_OTP_VALID_FOR_MINUTES * 60 * 1000,
  );

  const adminPayload = {
    ...payload,
    password_hash: passwordHash,
    default_upfront_fee_percentage: fee,
    default_interest_percentage: interest,
    default_total_months: months,
    default_total_weeks: calculateTotalWeeks(months, schedule.weeks_per_month),
  };

  try {
    const admin = await withTransaction(async (client) => {
      const verifiedOtp =
        await OtpRepository.findVerifiedUncosumedOtpForUpdateRepo(
          client,
          payload.phone_number,
          "VERIFY_PHONE_NUMBER",
          validSince,
        );
      if (!verifiedOtp) {
        throw new AppError(
          400,
          "Phone number has not been verified or OTP has expired",
        );
      }
      const created = await AuthRepository.createAdminRepo(
        client,
        adminPayload,
      );

      await OtpRepository.markOtpConsumedRepo(client, verifiedOtp.id);

      await recordAudit(client, {
        action: AUDIT.ADMIN_REGISTERED,
        actor_id: created.id,
        target_id: created.id,
        new_value: {
          user_name: created.user_name,
          phone_number: created.phone_number,
          email: created.email,
          role: created.role,
          is_verified: created.is_verified,
          default_upfront_fee_percentage: fee,
          default_interest_percentage: interest,
          default_total_months: months,
        },
        meta,
      });

      return created;
    });

    return toController(admin);
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    const code = (error as { code?: string }).code;
    if (code === PG_UNIQUE_VIOLATION_ERROR_CODE) {
      throw new AppError(409, "Email or phone number is already registered");
    }

    throw error;
  }
}

export async function loginByEmail(
  payload: LoginByEmailSchema,
  meta?: AuditMeta,
): Promise<{ tokens: TokenPair; admin: AdminUserPublic }> {
  const admin = await AuthRepository.findAdminByEmailRepo(payload.email);
  if (!admin) {
    await auditLoginFailed(
      "EMAIL",
      "UNKNOWN_ACCOUNT",
      null,
      payload.email,
      meta,
    );
    throw new AppError(401, "Invalid email or password");
  }

  const isPasswordValid = await comparePassword(
    payload.password,
    admin.password_hash,
  );
  if (!isPasswordValid) {
    await auditLoginFailed(
      "EMAIL",
      "WRONG_PASSWORD",
      admin,
      payload.email,
      meta,
    );
    throw new AppError(401, "Invalid email or password");
  }

  if (!admin.is_verified) {
    await auditLoginBlocked(
      "EMAIL",
      "ACCOUNT_PENDING_APPROVAL",
      admin,
      true,
      meta,
    );
    throw new AppError(
      403,
      "Your account is pending approval from a super admin",
      true,
      "ACCOUNT_PENDING_APPROVAL",
    );
  }

  if (!admin.is_active) {
    await auditLoginBlocked("EMAIL", "ACCOUNT_DEACTIVATED", admin, true, meta);
    throw new AppError(
      403,
      "Your account has been deactivated",
      true,
      "ACCOUNT_DEACTIVATED",
    );
  }

  const accessToken = await signAccessToken({
    user_id: admin.id,
    role: admin.role,
    team_id: admin.admin_id ?? admin.id,
  });
  const { token: refreshToken, expiresAt } = signRefreshToken();

  await RefreshRepository.storeRefreshTokenRepo(
    getPool(),
    admin.id,
    hashRefreshToken(refreshToken),
    expiresAt,
  );

  return {
    tokens: { access_token: accessToken, refresh_token: refreshToken },
    admin: toController(admin),
  };
}

export async function loginByPhoneNumber(
  payload: LoginByPhoneSchema,
  meta?: AuditMeta,
): Promise<{ tokens: TokenPair; admin: AdminUserPublic }> {
  const admin = await AuthRepository.findAdminByPhoneNumberRepo(
    payload.phone_number,
  );
  if (!admin) {
    await auditLoginFailed(
      "PHONE_OTP",
      "UNKNOWN_ACCOUNT",
      null,
      payload.phone_number,
      meta,
    );
    throw new AppError(401, "Invalid phone number or OTP");
  }
  if (!admin.is_verified) {
    await auditLoginBlocked(
      "PHONE_OTP",
      "ACCOUNT_PENDING_APPROVAL",
      admin,
      false,
      meta,
    );
    throw new AppError(
      403,
      "Your account is pending approval from a super admin",
      true,
      "ACCOUNT_PENDING_APPROVAL",
    );
  }
  if (!admin.is_active) {
    await auditLoginBlocked(
      "PHONE_OTP",
      "ACCOUNT_DEACTIVATED",
      admin,
      false,
      meta,
    );
    throw new AppError(
      403,
      "Your account has been deactivated",
      true,
      "ACCOUNT_DEACTIVATED",
    );
  }

  type OtpOutcome =
    | { ok: true }
    | { ok: false; status: number; message: string };

  const outcome = await withTransaction<OtpOutcome>(async (client) => {
    const otpRecord = await OtpRepository.findOtpForLoginForUpdateRepo(
      client,
      payload.phone_number,
      payload.purpose,
    );

    if (!otpRecord || otpRecord.expires_at < new Date()) {
      return {
        ok: false,
        status: 400,
        message: "Invalid or expired OTP for login",
      };
    }
    if (otpRecord.verified_at) {
      return {
        ok: false,
        status: 400,
        message: "OTP has already been verified",
      };
    }
    if (otpRecord.attempts >= OTP_MAX_ATTEMPTS) {
      return {
        ok: false,
        status: 429,
        message: "Too many failed attempts. Please request a new OTP.",
      };
    }

    const isValidOtp = await compareOtp(payload.otp_code, otpRecord.otp_hash);
    if (!isValidOtp) {
      await OtpRepository.incrementOtpAttemptsRepo(client, otpRecord.id);
      return { ok: false, status: 400, message: "Invalid OTP for login" };
    }

    await OtpRepository.markOtpVerification(client, otpRecord.id);
    await OtpRepository.markOtpConsumedRepo(client, otpRecord.id);
    return { ok: true };
  });

  if (!outcome.ok) {
    await auditLoginFailed(
      "PHONE_OTP",
      outcome.message,
      admin,
      payload.phone_number,
      meta,
    );
    throw new AppError(outcome.status, outcome.message);
  }

  const accessToken = signAccessToken({
    user_id: admin.id,
    role: admin.role,
    team_id: admin.admin_id ?? admin.id,
  });
  const { token: refreshToken, expiresAt } = signRefreshToken();
  await RefreshRepository.storeRefreshTokenRepo(
    getPool(),
    admin.id,
    hashRefreshToken(refreshToken),
    expiresAt,
  );

  return {
    tokens: { access_token: accessToken, refresh_token: refreshToken },
    admin: toController(admin),
  };
}

export async function resetPassword(
  payload: ResetPasswordSchema,
  meta?: AuditMeta,
): Promise<void> {
  const admin = payload.email
    ? await AuthRepository.findAdminByEmailRepo(payload.email)
    : await AuthRepository.findAdminByPhoneNumberRepo(payload.phone_number!);

  if (!admin) {
    // Generic message — don't reveal whether this email/phone has an account
    throw new AppError(400, "Invalid request");
  }

  const { auth } = await getSettings();
  assertPasswordAllowed(payload.new_password, auth);

  const validSince = new Date(
    Date.now() - VERIFIED_OTP_VALID_FOR_MINUTES * 60 * 1000,
  );
  const passwordHash = await hashPassword(payload.new_password);

  await withTransaction(async (client) => {
    // The OTP check always runs against the account's actual phone number
    // on file — even when the caller identified themselves by email.
    const verifiedOtp =
      await OtpRepository.findVerifiedUncosumedOtpForUpdateRepo(
        client,
        admin.phone_number,
        "RESET_PASSWORD",
        validSince,
      );
    if (!verifiedOtp) {
      throw new AppError(
        400,
        "Phone number not verified. Please verify OTP before resetting your password.",
      );
    }

    await AuthRepository.updatePasswordRepo(client, admin.id, passwordHash);
    await OtpRepository.markOtpConsumedRepo(client, verifiedOtp.id);

    // Force every existing session to log back in with the new password —
    // same reasoning as the refresh-token-reuse case: a password reset
    // should kill any session started under the old password.
    await RefreshRepository.revokeAllRefreshTokensForUserRepo(client, admin.id);
    await recordAudit(client, {
      action: AUDIT.PASSWORD_RESET,
      actor_id: admin.id,
      target_id: admin.id,
      new_value: { credential_updated: true, sessions_revoked: true },
      meta: { ...meta, via: payload.email ? "EMAIL" : "PHONE" },
    });
  });
}

export async function refreshTokens(
  refreshToken: string,
  meta?: AuditMeta,
): Promise<TokenPair> {
  const tokenHash = hashRefreshToken(refreshToken);
  const outcome = await withTransaction(async (client) => {
    const record = await RefreshRepository.findRefreshTokenByHashForUpdateRepo(
      client,
      tokenHash,
    );
    if (!record) {
      return { ok: false, status: 401, message: "Invalid refresh token" };
    }

    if (record.revoked_at) {
      // Reuse of an already-revoked token signals theft — kill every
      // session for this user. This must commit even though the refresh
      // itself fails
      await RefreshRepository.revokeAllRefreshTokensForUserRepo(
        client,
        record.user_id,
      );
      await recordAudit(client, {
        action: AUDIT.SESSIONS_REVOKED,
        actor_id: record.user_id,
        target_id: record.user_id,
        new_value: { sessions_revoked: true, reason: "REFRESH_TOKEN_REUSE" },
        meta,
      });
      return {
        ok: false,
        status: 401,
        message: "Refresh token has been revoked. Please login again",
      };
    }

    if (record.expires_at < new Date()) {
      return {
        ok: false,
        status: 401,
        message: "Refresh token has expired. Please login again",
      };
    }

    await RefreshRepository.revokeRefreshTokenRepo(client, record.id);

    const { token: newRefreshToken, expiresAt } = signRefreshToken();
    await RefreshRepository.storeRefreshTokenRepo(
      client,
      record.user_id,
      hashRefreshToken(newRefreshToken),
      expiresAt,
    );

    return { ok: true, userId: record.user_id, newRefreshToken };
  });

  if (!outcome.ok) {
    throw new AppError(outcome.status!, outcome.message!);
  }

  const admin = await AuthRepository.findAdminByIdRepo(outcome.userId!);
  if (!admin?.is_active) {
    throw new AppError(401, "Account no longer active");
  }

  const accessToken = signAccessToken({
    user_id: admin.id,
    role: admin.role,
    team_id: admin.admin_id ?? admin.id,
  });

  return { access_token: accessToken, refresh_token: outcome.newRefreshToken! };
}

export async function revokeAllRefreshToken(
  refreshToken: string,
  meta?: AuditMeta,
): Promise<void> {
  const tokenHash = hashRefreshToken(refreshToken);
  const record = await RefreshRepository.findRefreshTokenByHashRepo(tokenHash);
  if (record && !record.revoked_at) {
    await withTransaction(async (client) => {
      await RefreshRepository.revokeAllRefreshTokensForUserRepo(
        client,
        record.user_id,
      );
      await recordAudit(client, {
        action: AUDIT.SESSIONS_REVOKED,
        actor_id: record.user_id,
        target_id: record.user_id,
        new_value: { sessions_revoked: true, reason: "LOGOUT_ALL" },
        meta,
      });
    });
  }
}
