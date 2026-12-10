import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";
import { trace } from "@opentelemetry/api";
import { getCorrelationId } from "../utils/helpers/request.helpers.js";
import { serverConfig } from "./index.js";

const isTest = serverConfig.NODE_ENV === "test";

/** The active trace id, so a log line can be opened in the tracing UI. */
const currentTraceId = (): string | undefined => {
  const context = trace.getActiveSpan()?.spanContext();
  return context && trace.isSpanContextValid(context) ? context.traceId : undefined;
};

/**
 * One JSON object per line on stdout: what log collectors (CloudWatch,
 * Loki, Datadog, `kubectl logs`) expect from a container. Timestamps are
 * ISO 8601 in UTC so lines from different hosts sort correctly.
 */
const lineFormat = winston.format.printf(({ level, message, timestamp, ...data }) =>
  JSON.stringify({
    timestamp,
    level,
    message,
    correlationId: getCorrelationId(),
    traceId: currentTraceId(),
    ...(Object.keys(data).length > 0 ? { data } : {}),
  }),
);

const fileTransports = () => [
  new winston.transports.File({ filename: "logs/error.log", level: "error" }),
  new DailyRotateFile({
    filename: "logs/%DATE%-app.log",
    datePattern: "YYYY-MM-DD",
    maxSize: "20m",
    maxFiles: "14d",
  }),
];

const logger = winston.createLogger({
  level: serverConfig.LOG_LEVEL,
  format: winston.format.combine(
    winston.format.errors({ stack: true }),
    winston.format.timestamp(),
    lineFormat,
  ),
  // Tests run silently and never touch the filesystem.
  silent: isTest,
  transports: [
    new winston.transports.Console(),
    ...(serverConfig.LOG_FILES && !isTest ? fileTransports() : []),
  ],
});

export default logger;
