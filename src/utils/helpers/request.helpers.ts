import { AsyncLocalStorage } from "node:async_hooks";

interface RequestContext {
  correlationId: string;
}

/** Per-request context that follows the request through every await. */
export const asyncLocalStorage = new AsyncLocalStorage<RequestContext>();

/** The current request's correlation id; undefined outside a request (startup, jobs). */
export const getCorrelationId = (): string | undefined =>
  asyncLocalStorage.getStore()?.correlationId;
