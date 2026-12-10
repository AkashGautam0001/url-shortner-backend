import { describe, expect, it } from "vitest";
import {
  AppError,
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalServerError,
  NotFoundError,
  NotImplementedError,
  TooManyRequestsError,
  UnauthorizedError,
} from "../../src/utils/errors/app.error.js";

describe("AppError hierarchy", () => {
  it.each([
    [BadRequestError, 400, "BAD_REQUEST"],
    [UnauthorizedError, 401, "UNAUTHORIZED"],
    [ForbiddenError, 403, "FORBIDDEN"],
    [NotFoundError, 404, "NOT_FOUND"],
    [ConflictError, 409, "CONFLICT"],
    [TooManyRequestsError, 429, "TOO_MANY_REQUESTS"],
    [InternalServerError, 500, "INTERNAL_SERVER_ERROR"],
    [NotImplementedError, 501, "NOT_IMPLEMENTED"],
  ] as const)("%o -> %i %s", (ErrorClass, statusCode, code) => {
    const error = new ErrorClass("boom");

    // Regression: these used to `implements` instead of `extends Error`.
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AppError);
    expect(error.statusCode).toBe(statusCode);
    expect(error.code).toBe(code);
    expect(error.message).toBe("boom");
    expect(error.name).toBe(ErrorClass.name);
    expect(error.stack).toBeDefined();
  });
});
