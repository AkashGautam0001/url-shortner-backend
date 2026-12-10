import type { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/errors/app.error.js";
import logger from "../config/logger.config.js";

/** Shape of errors raised by body-parser (express.json) and other http-errors users. */
interface HttpError {
  status: number;
  expose: boolean;
  type?: string;
}

const isClientHttpError = (err: unknown): err is HttpError =>
  typeof err === "object" &&
  err !== null &&
  typeof (err as HttpError).status === "number" &&
  (err as HttpError).status >= 400 &&
  (err as HttpError).status < 500 &&
  (err as HttpError).expose === true;

const HTTP_ERRORS: Record<number, { code: string; message: string }> = {
  400: { code: "BAD_REQUEST", message: "Malformed request body" },
  413: { code: "PAYLOAD_TOO_LARGE", message: "Request body too large" },
  415: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Unsupported content type or encoding" },
};

/**
 * Turns client errors from Express' own parsers (malformed JSON, body over
 * the size limit, bad charset) into proper 4xx responses instead of 500s.
 * Messages are fixed strings: parser messages can echo request content.
 */
export const httpErrorHandler = (
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  if (!isClientHttpError(err) || res.headersSent) return next(err);

  const { code, message } = HTTP_ERRORS[err.status] ?? {
    code: "BAD_REQUEST",
    message: "Bad request",
  };
  logger.warn(message, { status: err.status, type: err.type });
  res.status(err.status).json({ success: false, code, message });
};

/**
 * Handles expected errors (AppError subclasses) and passes everything
 * else on to genericErrorHandler.
 */
export const appErrorHandler = (err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (!(err instanceof AppError)) return next(err);
  if (res.headersSent) return next(err);

  if (err.statusCode >= 500) {
    logger.error(err.message, { name: err.name, stack: err.stack });
  } else {
    logger.warn(err.message, { name: err.name, statusCode: err.statusCode });
  }

  res.status(err.statusCode).json({
    success: false,
    code: err.code,
    message: err.message,
  });
};

/**
 * Last-resort handler for unexpected errors. Logs the full error but never
 * leaks internal details (stack, DB messages) to the client.
 */
export const genericErrorHandler = (
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  const error = err instanceof Error ? err : new Error(String(err));
  logger.error(error.message, { name: error.name, stack: error.stack });

  // Express must close the connection if a response is already streaming.
  if (res.headersSent) return next(err);

  res.status(500).json({
    success: false,
    code: "INTERNAL_SERVER_ERROR",
    message: "Internal Server Error",
  });
};
