import type { Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import logger from "../config/logger.config.js";

export interface Closeable {
  name: string;
  close: () => Promise<void>;
}

export interface GracefulShutdownOptions {
  server: Server;
  /** Closed in order, after the HTTP server has drained (e.g. MongoDB, then Redis). */
  resources: Closeable[];
  /** Hard deadline for the whole shutdown; after it the process exits with code 1. */
  timeoutMs: number;
  /** Keep serving this long after readiness turns 503, so load balancers deregister us first. */
  delayMs?: number;
  /** Injected for tests. */
  exit?: (code: number) => void;
}

export interface GracefulShutdown {
  shutdown: (reason: string, exitCode?: number) => Promise<void>;
  isShuttingDown: () => boolean;
}

const closeServer = (server: Server) =>
  new Promise<void>((resolve, reject) => {
    // Stop accepting connections; resolves once in-flight requests finish.
    server.close((error) => (error ? reject(error) : resolve()));
    // Keep-alive sockets with no request in flight would otherwise hold close() open.
    server.closeIdleConnections();
  });

/**
 * Shutdown sequence:
 *   1. flag shutting down     -> /ready returns 503
 *   2. optional delay         -> load balancer stops sending traffic
 *   3. close the HTTP server  -> no new connections, wait for in-flight requests
 *   4. close resources        -> MongoDB, Redis (in order)
 *   5. exit 0, or exit 1 if anything failed or the deadline passed
 * Repeated signals are ignored while a shutdown is running.
 */
export function createGracefulShutdown({
  server,
  resources,
  timeoutMs,
  delayMs = 0,
  exit = (code) => process.exit(code),
}: GracefulShutdownOptions): GracefulShutdown {
  let shuttingDown = false;

  const shutdown = async (reason: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down", { reason, timeoutMs, delayMs });

    const deadline = setTimeout(() => {
      logger.error("Graceful shutdown timed out, forcing exit", { timeoutMs });
      server.closeAllConnections();
      exit(1);
    }, timeoutMs);
    deadline.unref();

    let code = exitCode;
    try {
      if (delayMs > 0) await sleep(delayMs);
      await closeServer(server);
      logger.info("HTTP server closed");
    } catch (error) {
      code = 1;
      logger.error("Error closing HTTP server", { message: (error as Error).message });
    }

    for (const resource of resources) {
      try {
        await resource.close();
      } catch (error) {
        code = 1;
        logger.error(`Error closing ${resource.name}`, { message: (error as Error).message });
      }
    }

    clearTimeout(deadline);
    logger.info("Shutdown complete", { exitCode: code });
    exit(code);
  };

  return { shutdown, isShuttingDown: () => shuttingDown };
}
