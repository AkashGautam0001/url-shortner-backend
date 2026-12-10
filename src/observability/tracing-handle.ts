/**
 * Lets server.ts flush traces on shutdown without importing the SDK: the
 * SDK is started by tracing.ts (preloaded with --import), which registers
 * its shutdown function here. Both import this same module instance.
 */
let shutdown: (() => Promise<void>) | undefined;

export const setTracingShutdown = (fn: () => Promise<void>) => {
  shutdown = fn;
};

/** Exports buffered spans and stops tracing; a no-op when tracing is off. */
export const shutdownTracing = async (): Promise<void> => {
  await shutdown?.();
};
