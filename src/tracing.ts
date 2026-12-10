/**
 * OpenTelemetry tracing. Loaded before the app so the libraries are patched
 * when they are first imported:
 *
 *   node --import ./dist/tracing.js dist/server.js
 *
 * Off unless OTEL_EXPORTER_OTLP_ENDPOINT (or ..._TRACES_ENDPOINT) is set.
 * Everything else uses the standard OTEL_* variables, read by the SDK:
 * OTEL_SERVICE_NAME, OTEL_TRACES_SAMPLER (e.g. parentbased_traceidratio)
 * and OTEL_TRACES_SAMPLER_ARG (e.g. 0.1 to keep 10% of traces).
 */
import { register } from "node:module";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { HttpInstrumentation } from "@opentelemetry/instrumentation-http";
import { ExpressInstrumentation, ExpressLayerType } from "@opentelemetry/instrumentation-express";
import { MongoDBInstrumentation } from "@opentelemetry/instrumentation-mongodb";
import { RedisInstrumentation } from "@opentelemetry/instrumentation-redis";
import { setTracingShutdown } from "./observability/tracing-handle.js";

/** Polled constantly by orchestrators and Prometheus: tracing them is pure noise. */
const UNTRACED_PATHS = new Set(["/health", "/ready", "/metrics"]);
const UNTRACED_LAYERS = /\/(health|ready|metrics)$/;
const TRPC_PROCEDURE = /^\/trpc\/([A-Za-z]+\.[A-Za-z]+)(\?|$)/;

const endpoint =
  process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? process.env.OTEL_EXPORTER_OTLP_ENDPOINT;

if (endpoint) {
  // ESM modules can only be patched through a loader hook.
  register("@opentelemetry/instrumentation/hook.mjs", import.meta.url);

  const sdk = new NodeSDK({
    serviceName: process.env.OTEL_SERVICE_NAME ?? "url-shortener",
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      new HttpInstrumentation({
        ignoreIncomingRequestHook: (req) => UNTRACED_PATHS.has((req.url ?? "").split("?")[0]),
        // Express sees tRPC as one mount point ("POST /trpc"); name the span by
        // procedure. Runs when the response ends, after the route-based name is set.
        applyCustomAttributesOnSpan: (span, request) => {
          // Express strips the mount prefix from req.url ("/url.create"); originalUrl keeps it.
          const url =
            (request as { originalUrl?: string }).originalUrl ??
            ("url" in request ? (request.url ?? "") : "");
          const procedure = TRPC_PROCEDURE.exec(url);
          if (!procedure) return;
          span.updateName(`${"method" in request ? request.method : ""} /trpc/${procedure[1]}`);
          span.setAttribute("rpc.method", procedure[1]);
        },
      }),
      // Route and handler spans only: one span per middleware (helmet, cors,
      // rate limit, ...) adds a dozen near-zero spans to every trace.
      new ExpressInstrumentation({
        ignoreLayersType: [ExpressLayerType.MIDDLEWARE],
        ignoreLayers: [UNTRACED_LAYERS],
      }),
      // Database calls only as part of a request or a worker batch, never as
      // traces of their own (the worker's blocking poll, connection checks).
      // Only the operation and collection are recorded, never query values.
      new MongoDBInstrumentation({ requireParentSpan: true }),
      new RedisInstrumentation({ requireParentSpan: true }),
    ],
  });
  sdk.start();
  setTracingShutdown(() => sdk.shutdown());
}
