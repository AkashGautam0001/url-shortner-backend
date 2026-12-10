import { Router } from "express";

export type HealthCheck = () => Promise<void>;

export interface HealthDependencies {
  /** Dependencies this instance cannot serve without (MongoDB). Any down -> 503. */
  checks: Record<string, HealthCheck>;
  /**
   * Dependencies the app can degrade without (Redis: redirects fall back to
   * MongoDB). Reported, but they never fail readiness.
   */
  optionalChecks?: Record<string, HealthCheck>;
  /** True once shutdown has started: readiness fails so the load balancer stops routing here. */
  isShuttingDown: () => boolean;
  /** Per-check timeout, so a hung dependency can't hang the probe. */
  checkTimeoutMs?: number;
}

type CheckStatus = "up" | "down";

const withTimeout = (check: HealthCheck, ms: number): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    check()
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });

const runChecks = async (
  checks: Record<string, HealthCheck>,
  timeoutMs: number,
): Promise<Record<string, CheckStatus>> => {
  const names = Object.keys(checks);
  const results = await Promise.allSettled(
    names.map((name) => withTimeout(checks[name], timeoutMs)),
  );
  return Object.fromEntries(
    names.map((name, i) => [name, results[i].status === "fulfilled" ? "up" : "down"]),
  );
};

/**
 * GET /health (liveness): the process is up and the event loop responds.
 *   Never checks dependencies; otherwise a database outage would make the
 *   orchestrator restart every healthy pod in a loop.
 *
 * GET /ready (readiness): should the load balancer send traffic here?
 *   200 "ready"     every dependency is up
 *   200 "degraded"  an optional dependency is down; we still serve traffic
 *   503 "not_ready" a critical dependency is down
 *   503 "shutting_down"
 *
 *   Optional dependencies must not fail readiness: every instance shares the
 *   same Redis, so a Redis outage would pull ALL instances out of rotation
 *   and turn a degraded service into a full outage.
 */
export function createHealthRouter({
  checks,
  optionalChecks = {},
  isShuttingDown,
  checkTimeoutMs = 1_000,
}: HealthDependencies): Router {
  const router = Router();

  router.get("/health", (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.status(200).json({ status: "ok", uptimeSeconds: Math.round(process.uptime()) });
  });

  router.get("/ready", async (_req, res) => {
    res.set("Cache-Control", "no-store");

    if (isShuttingDown()) {
      res.status(503).json({ status: "shutting_down" });
      return;
    }

    const [critical, optional] = await Promise.all([
      runChecks(checks, checkTimeoutMs),
      runChecks(optionalChecks, checkTimeoutMs),
    ]);

    const criticalUp = Object.values(critical).every((status) => status === "up");
    const optionalUp = Object.values(optional).every((status) => status === "up");
    const status = !criticalUp ? "not_ready" : optionalUp ? "ready" : "degraded";

    res.status(criticalUp ? 200 : 503).json({ status, checks: { ...critical, ...optional } });
  });

  return router;
}
