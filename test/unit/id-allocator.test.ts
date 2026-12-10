import { describe, expect, it, vi } from "vitest";
import { BlockIdAllocator } from "../../src/shortcode/id-allocator.js";
import { InMemoryIdCounter } from "../fakes/in-memory.js";

describe("BlockIdAllocator", () => {
  it("hands out a whole block from one reservation", async () => {
    const counter = new InMemoryIdCounter();
    const ids = new BlockIdAllocator(counter, 100);

    const got = [];
    for (let i = 0; i < 150; i++) got.push(await ids.nextId());

    expect(got).toEqual(Array.from({ length: 150 }, (_, i) => i + 1));
    expect(counter.reserveCalls).toBe(2);
    expect(counter.value).toBe(200);
  });

  it("gives two instances disjoint ids", async () => {
    const counter = new InMemoryIdCounter();
    const a = new BlockIdAllocator(counter, 10);
    const b = new BlockIdAllocator(counter, 10);

    const fromA = [await a.nextId(), await a.nextId()];
    const fromB = [await b.nextId(), await b.nextId()];

    expect(fromA).toEqual([1, 2]);
    expect(fromB).toEqual([11, 12]);
  });

  it("shares one reservation between concurrent callers", async () => {
    const counter = new InMemoryIdCounter();
    const ids = new BlockIdAllocator(counter, 50);

    const got = await Promise.all(Array.from({ length: 20 }, () => ids.nextId()));

    expect(new Set(got).size).toBe(20);
    expect(counter.reserveCalls).toBe(1);
  });

  it("reserves again if concurrent callers drain the block", async () => {
    const counter = new InMemoryIdCounter();
    const ids = new BlockIdAllocator(counter, 3);

    const got = await Promise.all(Array.from({ length: 7 }, () => ids.nextId()));

    expect([...got].sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(counter.reserveCalls).toBe(3);
  });

  it("propagates a counter failure and retries on the next call", async () => {
    const counter = new InMemoryIdCounter();
    const ids = new BlockIdAllocator(counter, 5);
    vi.spyOn(counter, "reserve").mockRejectedValueOnce(new Error("redis down"));

    await expect(ids.nextId()).rejects.toThrow("redis down");
    await expect(ids.nextId()).resolves.toBe(1);
  });

  it("resync drops the local block and raises the counter", async () => {
    const counter = new InMemoryIdCounter();
    const ids = new BlockIdAllocator(counter, 10);
    await ids.nextId(); // holds 2..10 locally

    await ids.resync(500);

    expect(counter.value).toBe(500);
    await expect(ids.nextId()).resolves.toBe(501);
  });

  it.each([0, -1, 1.5])("rejects block size %s", (size) => {
    expect(() => new BlockIdAllocator(new InMemoryIdCounter(), size)).toThrow(RangeError);
  });
});
