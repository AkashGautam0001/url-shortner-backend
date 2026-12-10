import { describe, expect, it, vi } from "vitest";
import { buildClickEvent, decodeClick } from "../../src/analytics/click-event.js";
import { createClickWorker } from "../../src/jobs/click-worker.js";
import { InMemoryClickSink, InMemoryClickStream, InMemoryUrlStore } from "../fakes/in-memory.js";

const BROWSER =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function setup(options: { claimIdleMs?: number } = {}) {
  const store = new InMemoryUrlStore();
  await store.create({
    originalUrl: "https://example.com",
    shortUrl: "abc1234",
    domain: "example.com",
    status: "active",
  });
  const stream = new InMemoryClickStream();
  const sink = new InMemoryClickSink(store);
  const worker = createClickWorker({
    source: stream,
    sink,
    batchSize: 2,
    claimIdleMs: options.claimIdleMs ?? 60_000,
    errorBackoffMs: 5,
  });
  const click = (userAgent = BROWSER) =>
    stream.record(buildClickEvent({ shortUrl: "abc1234", userAgent, ip: "1.2.3.4" }, "secret"));
  return { store, stream, sink, worker, click };
}

describe("click worker", () => {
  it("stores events in batches and acknowledges them", async () => {
    const { store, stream, sink, worker, click } = await setup();
    for (let i = 0; i < 3; i++) await click();

    expect(await worker.processBatch()).toBe(2);
    expect(await worker.processBatch()).toBe(1);
    expect(await worker.processBatch()).toBe(0);

    expect(sink.events.size).toBe(3);
    expect(store.clicksOf("abc1234")).toBe(3);
    expect(stream.pending.size).toBe(0);
  });

  it("stores bots but doesn't count them as clicks", async () => {
    const { store, sink, worker, click } = await setup();
    await click("curl/8.5.0");
    await click();

    await worker.processBatch();

    expect(sink.events.size).toBe(2);
    expect(store.clicksOf("abc1234")).toBe(1);
  });

  it("leaves a batch pending when storing fails, and counts it once when retried", async () => {
    const { store, stream, sink, worker, click } = await setup({ claimIdleMs: 0 });
    await click();
    vi.spyOn(sink, "store").mockRejectedValueOnce(new Error("mongo down"));

    await expect(worker.processBatch()).rejects.toThrow("mongo down");
    expect(stream.pending.size).toBe(1);

    // The retry picks the pending entry up again (claimStale).
    expect(await worker.processBatch()).toBe(1);
    expect(stream.pending.size).toBe(0);
    expect(store.clicksOf("abc1234")).toBe(1);
  });

  it("is idempotent when a stored batch is delivered again", async () => {
    const { store, stream, sink, worker, click } = await setup({ claimIdleMs: 0 });
    await click();
    const [entry] = await stream.read(10);
    // Stored, then the process "crashed" before acknowledging.
    await sink.store([decodeClick(entry.id, entry.fields)!]);

    expect(await worker.processBatch()).toBe(1);

    expect(sink.events.size).toBe(1);
    expect(store.clicksOf("abc1234")).toBe(1);
  });

  it("acknowledges and drops malformed entries instead of retrying them forever", async () => {
    const { stream, sink, worker } = await setup();
    stream.entries.push({ id: "1-1", fields: { s: "abc1234", t: "soon" } });

    expect(await worker.processBatch()).toBe(1);

    expect(sink.events.size).toBe(0);
    expect(stream.pending.size).toBe(0);
  });

  it("keeps running after a failed batch, retries it, and stops cleanly", async () => {
    const { store, sink, worker, click } = await setup({ claimIdleMs: 0 });
    const storeSpy = vi.spyOn(sink, "store").mockRejectedValueOnce(new Error("mongo down"));
    await click();

    worker.start();
    await vi.waitFor(() => expect(store.clicksOf("abc1234")).toBe(1));
    await worker.stop();

    expect(storeSpy).toHaveBeenCalledTimes(2);
  });
});
