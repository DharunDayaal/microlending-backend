import type { Request, Response, NextFunction } from "express";
import { ZodError } from "zod";
import { AppError } from "./AppError";
import { logger } from "../logger";

export function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  if (error instanceof AppError) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message,
      code: error.type,
      ...error.details,
    });
  }

  // a controller called schema.parse() directly: invalid input, not a server fault
  if (error instanceof ZodError) {
    return res.status(400).json({
      success: false,
      message: error.issues.map((issue) => issue.message).join(", "),
    });
  }

  logger.error({ err: error }, "Unexpected error occurred");

  res.status(500).json({
    success: false,
    message: "Internal Server Error",
  });
}
