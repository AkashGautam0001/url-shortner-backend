import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { trace } from "@opentelemetry/api";
import { asyncLocalStorage } from "../utils/helpers/request.helpers.js";

/**
 * Ids we accept from the caller: short and from a safe alphabet, so a
 * client can't inject newlines or JSON into log lines, or blow up their size.
 */
const INCOMING_ID_REGEX = /^[A-Za-z0-9._:-]{8,64}$/;

/**
 * Gives every request a correlation id, available to every log line of the
 * request (AsyncLocalStorage) and returned in X-Correlation-Id.
 *
 * An id sent by the caller (X-Correlation-Id or X-Request-Id, e.g. from a
 * gateway or a client retrying) is reused, so one id can be followed across
 * services. Anything that doesn't look like an id is replaced.
 */
export const attachCorrelationIdMiddleware: RequestHandler = (req, res, next) => {
  const incoming = req.get("x-correlation-id") ?? req.get("x-request-id");
  const correlationId = incoming && INCOMING_ID_REGEX.test(incoming) ? incoming : randomUUID();

  res.setHeader("X-Correlation-Id", correlationId);
  // Links the trace (if tracing is on) to the logs, which carry this id.
  trace.getActiveSpan()?.setAttribute("correlation.id", correlationId);
  asyncLocalStorage.run({ correlationId }, next);
};
