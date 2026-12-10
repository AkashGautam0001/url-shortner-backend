import { afterEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { createGracefulShutdown } from "../../src/utils/graceful-shutdown.js";

/**
 * Exercises the shutdown sequence against a real HTTP server on a random
 * port: in-flight requests must finish, new ones must be refused, and
 * resources must close in order.
 */

let server: Server | undefined;

const startServer = async (handlerDelayMs = 0) => {
  const app = express();
  app.get("/slow", async (_req, res) => {
    await sleep(handlerDelayMs);
    res.json({ done: true });
  });
  server = createServer(app).listen(0);
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  return { server, url: `http://127.0.0.1:${port}` };
};

afterEach(() => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
});

describe("createGracefulShutdown", () => {
  it("lets in-flight requests finish, then closes resources in order and exits 0", async () => {
    const { server, url } = await startServer(200);
    const order: string[] = [];
    const exit = vi.fn();
    const { shutdown, isShuttingDown } = createGracefulShutdown({
      server,
      timeoutMs: 5_000,
      exit,
      resources: [
        { name: "MongoDB", close: async () => void order.push("mongodb") },
        { name: "Redis", close: async () => void order.push("redis") },
      ],
    });

    const inFlight = fetch(`${url}/slow`);
    await sleep(50); // let the request reach the handler

    const done = shutdown("SIGTERM");
    expect(isShuttingDown()).toBe(true);

    const response = await inFlight;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ done: true });

    await done;
    expect(order).toEqual(["mongodb", "redis"]);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("refuses new connections once shutdown starts", async () => {
    const { server, url } = await startServer();
    const { shutdown } = createGracefulShutdown({
      server,
      timeoutMs: 5_000,
      exit: vi.fn(),
      resources: [],
    });

    await shutdown("SIGTERM");

    await expect(fetch(`${url}/slow`)).rejects.toThrow();
  });

  it("ignores repeated signals while a shutdown is running", async () => {
    const { server } = await startServer();
    const close = vi.fn(async () => {});
    const exit = vi.fn();
    const { shutdown } = createGracefulShutdown({
      server,
      timeoutMs: 5_000,
      exit,
      resources: [{ name: "MongoDB", close }],
    });

    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT"), shutdown("SIGTERM")]);

    expect(close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it("keeps closing the remaining resources if one fails, then exits 1", async () => {
    const { server } = await startServer();
    const redisClose = vi.fn(async () => {});
    const exit = vi.fn();
    const { shutdown } = createGracefulShutdown({
      server,
      timeoutMs: 5_000,
      exit,
      resources: [
        {
          name: "MongoDB",
          close: async () => {
            throw new Error("boom");
          },
        },
        { name: "Redis", close: redisClose },
      ],
    });

    await shutdown("SIGTERM");

    expect(redisClose).toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("forces exit 1 when shutdown exceeds the deadline", async () => {
    const { server } = await startServer();
    const exit = vi.fn();
    const { shutdown } = createGracefulShutdown({
      server,
      timeoutMs: 100,
      exit,
      resources: [{ name: "MongoDB", close: () => new Promise<void>(() => {}) }],
    });

    void shutdown("SIGTERM");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1), { timeout: 1_000 });
  });

  it("passes a non-zero exit code through (e.g. after an uncaught exception)", async () => {
    const { server } = await startServer();
    const exit = vi.fn();
    const { shutdown } = createGracefulShutdown({ server, timeoutMs: 5_000, exit, resources: [] });

    await shutdown("uncaughtException", 1);

    expect(exit).toHaveBeenCalledWith(1);
  });
});
