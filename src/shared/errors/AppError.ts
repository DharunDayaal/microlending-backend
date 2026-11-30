export class AppError extends Error {
  readonly statusCode: number;
  readonly isOperational: boolean;
  readonly type?: string;
  /** Extra fields added to the error response body, e.g. `{ errors: [...] }`. */
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    message: string,
    isOperational = true,
    type?: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.statusCode = statusCode;
    this.isOperational = isOperational;
    this.type = type;
    this.details = details;
  }
}
