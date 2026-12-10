import { SpanStatusCode, trace } from "@opentelemetry/api";
import logger from "../config/logger.config.js";
import { decodeClick, type StoredClick } from "../analytics/click-event.js";
import type { ClickSink } from "../services/analytics.service.js";
import { clickBatchFailures, clicksDropped, clicksStored } from "../observability/metrics.js";

export interface StreamEntry {
  id: string;
  fields: Record<string, string>;
}

/** A consumer-group view of the click stream (Redis Streams in production). */
export interface ClickSource {
  /** New entries for this consumer; waits up to blockMs for some when given. */
  read(count: number, blockMs?: number): Promise<StreamEntry[]>;
  /** Entries delivered (to any consumer) but not acknowledged for minIdleMs: their consumer died. */
  claimStale(minIdleMs: number, count: number): Promise<StreamEntry[]>;
  /** Done with these entries: removes them from the pending list and the stream. */
  ack(ids: string[]): Promise<void>;
}

export interface ClickWorkerOptions {
  source: ClickSource;
  sink: ClickSink;
  batchSize: number;
  /** How long one read waits for new events; bounds how long stop() takes. */
  blockMs?: number;
  /** Unacknowledged entries older than this are taken over from crashed consumers. */
  claimIdleMs?: number;
  /** Pause after a failed batch, so an outage isn't a hot loop. */
  errorBackoffMs?: number;
  /**
   * Pause after an empty batch. A blocking read already waited, so this is
   * small; it keeps a source that returns immediately from spinning the CPU.
   */
  idleMs?: number;
}

export interface ClickWorker {
  /** Processes one batch now; returns how many entries it handled. */
  processBatch(blockMs?: number): Promise<number>;
  start(): void;
  /** Finishes the current batch and stops, for graceful shutdown. */
  stop(): Promise<void>;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const tracer = trace.getTracer("url-shortener");

/**
 * Moves click events from the stream into MongoDB in batches.
 *
 * Delivery is at-least-once: entries are acknowledged only after they are
 * stored, so a crash mid-batch means the batch is delivered again (to this
 * or another instance, via claimStale). The sink skips ids it already has,
 * which makes the end result exactly-once. Every instance runs a worker in
 * the same consumer group, and Redis gives each entry to only one of them.
 */
export function createClickWorker({
  source,
  sink,
  batchSize,
  blockMs = 2_000,
  claimIdleMs = 60_000,
  errorBackoffMs = 1_000,
  idleMs = 100,
}: ClickWorkerOptions): ClickWorker {
  let lastClaim = 0;
  let stopping = false;
  let loop: Promise<void> | undefined;
  let wake: (() => void) | undefined;

  const processBatch = async (wait?: number): Promise<number> => {
    let entries: StreamEntry[] = [];
    if (Date.now() - lastClaim >= claimIdleMs) {
      lastClaim = Date.now();
      entries = await source.claimStale(claimIdleMs, batchSize);
    }
    if (entries.length === 0) entries = await source.read(batchSize, wait);
    if (entries.length === 0) return 0;
    // One trace per non-empty batch (empty polls aren't traced). A no-op when tracing is off.
    return tracer.startActiveSpan("click-worker batch", async (span) => {
      span.setAttribute("clicks.batch_size", entries.length);
      try {
        return await storeBatch(entries);
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR, message: errorMessage(error) });
        throw error;
      } finally {
        span.end();
      }
    });
  };

  const storeBatch = async (entries: StreamEntry[]): Promise<number> => {
    const events: StoredClick[] = [];
    let malformed = 0;
    for (const entry of entries) {
      const event = decodeClick(entry.id, entry.fields);
      if (event) events.push(event);
      else malformed += 1;
    }
    // A malformed entry is acknowledged and dropped: retrying it would fail forever.
    if (malformed > 0) {
      clicksDropped.inc({ reason: "malformed" }, malformed);
      logger.warn("Dropped malformed click events", { count: malformed });
    }

    if (events.length > 0) {
      await sink.store(events);
      const bots = events.filter((event) => event.bot).length;
      clicksStored.inc({ kind: "human" }, events.length - bots);
      clicksStored.inc({ kind: "bot" }, bots);
    }
    await source.ack(entries.map((entry) => entry.id));
    return entries.length;
  };

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  const run = async () => {
    while (!stopping) {
      try {
        if ((await processBatch(blockMs)) === 0) await pause(idleMs);
      } catch (error) {
        clickBatchFailures.inc();
        logger.error("Click batch failed; will retry", { message: errorMessage(error) });
        await pause(errorBackoffMs);
      }
    }
  };

  return {
    processBatch,
    start() {
      if (loop) return;
      stopping = false;
      loop = run();
    },
    async stop() {
      stopping = true;
      wake?.();
      await loop;
      loop = undefined;
    },
  };
}
