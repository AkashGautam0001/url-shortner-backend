/** Shared, atomic id counter (Redis in production). */
export interface IdCounter {
  /** Atomically reserves `count` ids and returns the highest one reserved. */
  reserve(count: number): Promise<number>;
  /** Raises the counter to at least `value`. Never lowers it. */
  ensureAtLeast(value: number): Promise<void>;
}

/** What the service needs to get ids. */
export interface IdAllocator {
  nextId(): Promise<number>;
  /** Drops any locally held ids and makes sure the counter is past `floor`. */
  resync(floor: number): Promise<void>;
}

/**
 * Hands out ids from blocks reserved with one INCRBY, so only one create in
 * `blockSize` talks to Redis. Instances reserve different blocks, so ids
 * stay unique across instances.
 *
 * Trade-offs: ids are not in creation order across instances, and a
 * restart skips the rest of its block. Neither matters here, because codes
 * are shuffled anyway and the id space holds trillions.
 *
 * A side benefit: an instance can keep creating links from its current block
 * while Redis is briefly down.
 */
export class BlockIdAllocator implements IdAllocator {
  private next = 1;
  private last = 0;
  private refill: Promise<void> | undefined;

  constructor(
    private readonly counter: IdCounter,
    private readonly blockSize: number,
  ) {
    if (!Number.isInteger(blockSize) || blockSize < 1) {
      throw new RangeError(`blockSize must be a positive integer, got ${blockSize}`);
    }
  }

  async nextId(): Promise<number> {
    while (this.next > this.last) {
      // Concurrent callers share one in-flight reservation instead of each
      // reserving a block.
      this.refill ??= this.reserveBlock().finally(() => {
        this.refill = undefined;
      });
      await this.refill;
    }
    return this.next++;
  }

  async resync(floor: number): Promise<void> {
    this.next = 1;
    this.last = 0;
    await this.counter.ensureAtLeast(floor);
  }

  private async reserveBlock(): Promise<void> {
    const last = await this.counter.reserve(this.blockSize);
    this.next = last - this.blockSize + 1;
    this.last = last;
  }
}
