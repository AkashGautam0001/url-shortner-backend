import client from "prom-client";

/**
 * Prometheus metrics. One registry for the process; every metric is
 * defined here so names, labels and their cardinality are reviewed in one
 * place. Label values must come from small fixed sets: a label built from
 * user input (a URL, a short code) would create a time series per value.
 */
export const registry = new client.Registry();

// Process and runtime: CPU, memory, heap, GC, event-loop lag, open handles.
client.collectDefaultMetrics({ register: registry });

export const httpRequestDuration = new client.Histogram({
  name: "http_request_duration_seconds",
  help: "HTTP request latency, by method, route template and status code",
  labelNames: ["method", "route", "status"] as const,
  // Redirects should take a few ms; creates do a Safe Browsing call (~100 ms).
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

export const linksCreated = new client.Counter({
  name: "links_created_total",
  help: "Short links created, by code type and owner kind",
  labelNames: ["type", "owner"] as const,
  registers: [registry],
});

export const redirects = new client.Counter({
  name: "redirects_total",
  help: "Redirect requests by outcome (redirect, warning_page, not_found, gone)",
  labelNames: ["outcome"] as const,
  registers: [registry],
});

export const cacheLookups = new client.Counter({
  name: "link_cache_lookups_total",
  help: "Link cache lookups by result (hit, negative_hit, miss, error)",
  labelNames: ["result"] as const,
  registers: [registry],
});

export const clicksStored = new client.Counter({
  name: "clicks_stored_total",
  help: "Click events written to MongoDB by the worker, by kind (human, bot)",
  labelNames: ["kind"] as const,
  registers: [registry],
});

export const clickBatchFailures = new client.Counter({
  name: "click_batch_failures_total",
  help: "Click worker batches that failed and will be retried",
  registers: [registry],
});

export const clicksDropped = new client.Counter({
  name: "clicks_dropped_total",
  help: "Click events dropped, by reason (malformed)",
  labelNames: ["reason"] as const,
  registers: [registry],
});

export const clickFallbacks = new client.Counter({
  name: "click_stream_fallbacks_total",
  help: "Clicks counted directly in MongoDB because the click stream was unavailable",
  registers: [registry],
});

export const rateLimited = new client.Counter({
  name: "rate_limited_requests_total",
  help: "Requests rejected with 429, by limiter",
  labelNames: ["limiter"] as const,
  registers: [registry],
});

let backlogProbe: (() => Promise<number>) | undefined;

/** Lets server.ts plug in XLEN of the click stream without this module knowing Redis. */
export const setClickBacklogProbe = (probe: () => Promise<number>) => {
  backlogProbe = probe;
};

// Read on scrape. A growing backlog means the workers can't keep up (or are down).
new client.Gauge({
  name: "click_stream_backlog",
  help: "Click events waiting in the Redis Stream",
  registers: [registry],
  async collect() {
    if (!backlogProbe) return;
    try {
      this.set(await backlogProbe());
    } catch {
      // Redis is down: keep the last value rather than report a misleading 0.
    }
  },
});
