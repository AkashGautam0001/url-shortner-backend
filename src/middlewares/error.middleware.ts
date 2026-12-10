import { NextFunction, Request, Response } from "express";
import { AppError } from "../utils/errors/app.error.js";
import logger from "../config/logger.config.js";

/**
 * Handles expected errors (AppError subclasses) and passes everything
 * else on to genericErrorHandler.
 */
export const appErrorHandler = (
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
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
