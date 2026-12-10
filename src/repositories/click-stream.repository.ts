import { redisClient } from "../config/redis.js";
import { encodeClick, type ClickEvent } from "../analytics/click-event.js";
import type { ClickRecorder } from "../services/analytics.service.js";
import type { ClickSource, StreamEntry } from "../jobs/click-worker.js";

export const CLICK_STREAM_KEY = "clicks:stream";
export const CLICK_GROUP = "click-workers";

type RedisConnection = typeof redisClient;

interface RawEntry {
  id: string;
  message: Record<string, string>;
}

const isMissingGroup = (error: unknown) => error instanceof Error && /NOGROUP/.test(error.message);

const toEntry = (raw: RawEntry): StreamEntry => ({ id: raw.id, fields: { ...raw.message } });

/**
 * The click stream in Redis. Redirects append with XADD (one O(1) command);
 * workers read through a consumer group, so each event goes to one worker.
 */
export class RedisClickStream implements ClickRecorder, ClickSource {
  /**
   * @param maxLength cap on the stream (approximate, trimmed by XADD) so a
   *   stopped worker can't fill Redis' memory: past it, the oldest events
   *   are dropped. Processed events are deleted right away, so in normal
   *   operation the stream holds only the backlog.
   * @param reader connection for blocking reads. A blocked XREADGROUP holds
   *   its connection, so it must not be the shared client.
   */
  constructor(
    private readonly options: { maxLength: number; consumer: string; reader?: RedisConnection },
  ) {}

  async record(event: ClickEvent): Promise<void> {
    await redisClient.xAdd(CLICK_STREAM_KEY, "*", encodeClick(event), {
      TRIM: { strategy: "MAXLEN", strategyModifier: "~", threshold: this.options.maxLength },
    });
  }

  /** Creates the group (and stream) if missing. "0": also take events recorded before it existed. */
  async ensureGroup(): Promise<void> {
    try {
      await redisClient.xGroupCreate(CLICK_STREAM_KEY, CLICK_GROUP, "0", { MKSTREAM: true });
    } catch (error) {
      if (!(error instanceof Error && /BUSYGROUP/.test(error.message))) throw error;
    }
  }

  async read(count: number, blockMs?: number): Promise<StreamEntry[]> {
    const connection =
      blockMs !== undefined && this.options.reader ? this.options.reader : redisClient;
    const read = () =>
      connection.xReadGroup(
        CLICK_GROUP,
        this.options.consumer,
        { key: CLICK_STREAM_KEY, id: ">" },
        blockMs !== undefined ? { COUNT: count, BLOCK: blockMs } : { COUNT: count },
      ) as Promise<{ name: string; messages: RawEntry[] }[] | null>;

    let reply;
    try {
      reply = await read();
    } catch (error) {
      // The stream (and its group) is gone, e.g. Redis restarted without persistence.
      if (!isMissingGroup(error)) throw error;
      await this.ensureGroup();
      reply = await read();
    }
    return (reply?.[0]?.messages ?? []).map(toEntry);
  }

  async claimStale(minIdleMs: number, count: number): Promise<StreamEntry[]> {
    try {
      const reply = await redisClient.xAutoClaim(
        CLICK_STREAM_KEY,
        CLICK_GROUP,
        this.options.consumer,
        minIdleMs,
        "0-0",
        { COUNT: count },
      );
      return reply.messages
        .filter((message) => message !== null)
        .map((message) => toEntry(message as unknown as RawEntry));
    } catch (error) {
      if (isMissingGroup(error)) return [];
      throw error;
    }
  }

  async ack(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    await redisClient
      .multi()
      .xAck(CLICK_STREAM_KEY, CLICK_GROUP, ids)
      .xDel(CLICK_STREAM_KEY, ids)
      .exec();
  }
}
