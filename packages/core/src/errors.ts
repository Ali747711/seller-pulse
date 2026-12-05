export type ErrorCode =
  | "AUTH_FAILED"
  | "IP_NOT_ALLOWED"
  | "RATE_LIMITED"
  | "ALREADY_ANSWERED"
  | "VALIDATION_ERROR"
  | "INVALID_STATE_TRANSITION"
  | "UPSTREAM_ERROR"
  | "TIMEOUT"
  | "CONFIG_ERROR";

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly platformCode?: string;

  constructor(
    code: ErrorCode,
    message: string,
    options: {
      retryable?: boolean;
      httpStatus?: number;
      platformCode?: string;
      cause?: unknown;
    } = {},
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = this.constructor.name;
    this.code = code;
    this.retryable = options.retryable ?? false;
    this.httpStatus = options.httpStatus;
    this.platformCode = options.platformCode;
  }
}

export class AuthError extends AppError {
  constructor(
    message: string,
    options?: { httpStatus?: number; platformCode?: string; cause?: unknown },
  ) {
    super("AUTH_FAILED", message, { ...options, retryable: false });
  }
}

export class IpNotAllowedError extends AppError {
  constructor(
    message: string,
    options?: { httpStatus?: number; platformCode?: string; cause?: unknown },
  ) {
    super("IP_NOT_ALLOWED", message, { ...options, retryable: false });
  }
}

export class RateLimitError extends AppError {
  constructor(
    message: string,
    options?: { httpStatus?: number; platformCode?: string; cause?: unknown },
  ) {
    super("RATE_LIMITED", message, { ...options, retryable: false });
  }
}

export class AlreadyAnsweredError extends AppError {
  constructor(
    message: string,
    options?: { httpStatus?: number; platformCode?: string; cause?: unknown },
  ) {
    super("ALREADY_ANSWERED", message, { ...options, retryable: false });
  }
}

export class ValidationError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("VALIDATION_ERROR", message, { ...options, retryable: false });
  }
}

export class InvalidStateTransitionError extends AppError {
  constructor(from: string, to: string) {
    super("INVALID_STATE_TRANSITION", `Invalid inquiry state transition: ${from} -> ${to}`, {
      retryable: false,
    });
  }
}

export class UpstreamError extends AppError {
  constructor(
    message: string,
    options?: { retryable?: boolean; httpStatus?: number; platformCode?: string; cause?: unknown },
  ) {
    super("UPSTREAM_ERROR", message, { retryable: options?.retryable ?? true, ...options });
  }
}

export class TimeoutError extends AppError {
  constructor(message: string, options?: { cause?: unknown }) {
    super("TIMEOUT", message, { ...options, retryable: true });
  }
}

export class ConfigError extends AppError {
  constructor(message: string) {
    super("CONFIG_ERROR", message, { retryable: false });
  }
}
