import * as AuthController from "./auth.controller";
import { Router } from "express";
import {
  registerSchema,
  requestOtpSchema,
  verifyOtpSchema,
  loginByEmailSchema,
  loginByPhoneSchema,
  refreshTokenSchema,
  resetPasswordSchema,
} from "./auth.schema";
import { validateBody } from "../../shared/middleware/validateBody";
import { credentialRateLimiter } from "../../shared/middleware/rateLimiter";

const router = Router();

router.post(
  "/register",
  credentialRateLimiter,
  validateBody(registerSchema),
  AuthController.register,
);

router.post(
  "/otp/request",
  validateBody(requestOtpSchema),
  AuthController.requestOtp,
);

router.post(
  "/otp/verify",
  credentialRateLimiter,
  validateBody(verifyOtpSchema),
  AuthController.verifyOtp,
);

router.post(
  "/login/email",
  credentialRateLimiter,
  validateBody(loginByEmailSchema),
  AuthController.loginByEmail,
);

router.post(
  "/login/phone",
  credentialRateLimiter,
  validateBody(loginByPhoneSchema),
  AuthController.loginByPhone,
);

router.post(
  "/password/reset",
  credentialRateLimiter,
  validateBody(resetPasswordSchema),
  AuthController.resetPassword,
);

router.post(
  "/refresh",
  validateBody(refreshTokenSchema),
  AuthController.refreshTokens,
);

router.post("/logout", validateBody(refreshTokenSchema), AuthController.logout);

export default router;
