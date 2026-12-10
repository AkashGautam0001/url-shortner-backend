/**
 * Base class for expected, client-facing errors.
 *
 * Extending the native Error gives us stack traces and makes
 * `instanceof AppError` work, which the Express and tRPC error
 * layers rely on to tell "expected" errors from real bugs.
 */
export class AppError extends Error {
  /** Code used when this error crosses the tRPC boundary (defaults to `code`). */
  public readonly trpcCode: AppErrorCode;

  constructor(
    message: string,
    public readonly statusCode: number,
    /** Machine-readable code in REST responses, e.g. "NOT_FOUND" or "UNSAFE_URL". */
    public readonly code: string,
    trpcCode?: AppErrorCode,
  ) {
    super(message);
    this.name = new.target.name;
    this.trpcCode = trpcCode ?? (code as AppErrorCode);
  }
}

/** Codes tRPC understands; each maps to an HTTP status on the tRPC side. */
export type AppErrorCode =
  | "BAD_REQUEST"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "TOO_MANY_REQUESTS"
  | "INTERNAL_SERVER_ERROR"
  | "NOT_IMPLEMENTED"
  | "SERVICE_UNAVAILABLE";

export class BadRequestError extends AppError {
  constructor(message = "Bad request") {
    super(message, 400, "BAD_REQUEST");
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = "Unauthorized") {
    super(message, 401, "UNAUTHORIZED");
  }
}

export class ForbiddenError extends AppError {
  constructor(message = "Forbidden") {
    super(message, 403, "FORBIDDEN");
  }
}

export class NotFoundError extends AppError {
  constructor(message = "Not found") {
    super(message, 404, "NOT_FOUND");
  }
}

export class ConflictError extends AppError {
  constructor(message = "Conflict") {
    super(message, 409, "CONFLICT");
  }
}

export class TooManyRequestsError extends AppError {
  constructor(message = "Too many requests") {
    super(message, 429, "TOO_MANY_REQUESTS");
  }
}

export class InternalServerError extends AppError {
  constructor(message = "Internal server error") {
    super(message, 500, "INTERNAL_SERVER_ERROR");
  }
}

export class NotImplementedError extends AppError {
  constructor(message = "Not implemented") {
    super(message, 501, "NOT_IMPLEMENTED");
  }
}

/** A dependency is temporarily down; clients may retry later. */
export class ServiceUnavailableError extends AppError {
  constructor(message = "Service temporarily unavailable") {
    super(message, 503, "SERVICE_UNAVAILABLE");
  }
}

/** The destination failed a safety check (blocklist, Safe Browsing, internal host, ...). */
export class UnsafeUrlError extends AppError {
  constructor(public readonly reasons: string[]) {
    super(`This URL can't be shortened: ${reasons.join("; ")}`, 400, "UNSAFE_URL", "BAD_REQUEST");
  }
}

/** The requested custom alias is in use or reserved. */
export class AliasTakenError extends AppError {
  constructor(message = "This alias is not available") {
    super(message, 409, "ALIAS_TAKEN", "CONFLICT");
  }
}

/** The link exists but was disabled for abuse. 410: it's gone on purpose, don't retry. */
export class LinkBlockedError extends AppError {
  constructor(message = "This link has been disabled because it violates our policy") {
    super(message, 410, "LINK_BLOCKED", "FORBIDDEN");
  }
}

/** The link's expiry time has passed. */
export class LinkExpiredError extends AppError {
  constructor(message = "This link has expired") {
    super(message, 410, "LINK_EXPIRED", "NOT_FOUND");
  }
}

/** Its owner turned the link off (can be turned back on). */
export class LinkDisabledError extends AppError {
  constructor(message = "This link has been disabled by its owner") {
    super(message, 410, "LINK_DISABLED", "NOT_FOUND");
  }
}

/** A user's daily link quota is used up. */
export class QuotaExceededError extends AppError {
  constructor(public readonly limit: number) {
    super(
      `Daily link quota of ${limit} reached; it resets at 00:00 UTC`,
      429,
      "QUOTA_EXCEEDED",
      "TOO_MANY_REQUESTS",
    );
  }
}
