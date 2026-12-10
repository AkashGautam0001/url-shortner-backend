import logger from "../config/logger.config.js";
import { clickFallbacks } from "../observability/metrics.js";
import {
  buildClickEvent,
  type ClickEvent,
  type ClickRequest,
  type StoredClick,
} from "../analytics/click-event.js";
import { NotFoundError } from "../utils/errors/app.error.js";
import { ownerFilter, type Actor, type LinkStore } from "./link.service.js";

/** Takes click events off the redirect path (a Redis Stream in production). */
export interface ClickRecorder {
  record(event: ClickEvent): Promise<void>;
}

/** Durable click storage, written by the worker in batches (MongoDB in production). */
export interface ClickSink {
  /**
   * Stores events by id and adds the human ones to each link's click total.
   * Ids already stored (a batch redelivered after a crash) are skipped, so
   * the same event is never counted twice. Returns how many were new.
   */
  store(events: StoredClick[]): Promise<number>;
}

export interface StatsBucket {
  value: string;
  clicks: number;
}

/** Raw aggregates over [from, to). Human clicks only, except `bots`. */
export interface ClickAggregate {
  clicks: number;
  bots: number;
  visitors: number;
  /** Days with at least one click, "YYYY-MM-DD" (UTC), ascending. */
  byDay: { date: string; clicks: number }[];
  referrers: StatsBucket[];
  countries: StatsBucket[];
  devices: StatsBucket[];
  browsers: StatsBucket[];
  os: StatsBucket[];
}

export interface ClickStatsStore {
  aggregate(shortUrl: string, from: Date, to: Date): Promise<ClickAggregate>;
}

/** Fallback when the recorder is down: at least keep the total right. */
export interface ClickCounter {
  incrementClicks(shortUrl: string): Promise<void>;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Records a redirect without making the visitor wait. The event goes to the
 * stream; if that fails (Redis down), a human click still increments the
 * link's total in MongoDB directly, losing only the details.
 */
export class ClickTracker {
  constructor(
    private readonly recorder: ClickRecorder,
    private readonly fallback: ClickCounter,
    private readonly visitorSecret: string,
  ) {}

  async track(request: ClickRequest): Promise<void> {
    const event = buildClickEvent(request, this.visitorSecret);
    try {
      await this.recorder.record(event);
    } catch (error) {
      logger.warn("Click stream unavailable, counting directly", {
        shortUrl: event.shortUrl,
        message: errorMessage(error),
      });
      if (!event.bot) {
        clickFallbacks.inc();
        await this.fallback.incrementClicks(event.shortUrl);
      }
    }
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_STATS_DAYS = 30;

const dayOf = (date: Date) => date.toISOString().slice(0, 10);

/** Every UTC day touched by [from, to), with 0 for days without clicks, so charts have no gaps. */
export function fillDays(
  from: Date,
  to: Date,
  byDay: { date: string; clicks: number }[],
): { date: string; clicks: number }[] {
  const counts = new Map(byDay.map((day) => [day.date, day.clicks]));
  const days: { date: string; clicks: number }[] = [];
  const last = dayOf(new Date(to.getTime() - 1));
  for (let t = Date.parse(dayOf(from)); ; t += DAY_MS) {
    const date = dayOf(new Date(t));
    days.push({ date, clicks: counts.get(date) ?? 0 });
    if (date >= last) break;
  }
  return days;
}

export class AnalyticsService {
  constructor(
    private readonly links: Pick<LinkStore, "findDetails">,
    private readonly clicks: ClickStatsStore,
  ) {}

  /** Stats for one link the actor may see. Range defaults to the last 30 days. */
  async stats(actor: Actor, shortUrl: string, range: { from?: Date; to?: Date } = {}) {
    const link = await this.links.findDetails(shortUrl, ownerFilter(actor));
    if (!link) throw new NotFoundError("Short URL not found");

    const to = range.to ?? new Date();
    const from = range.from ?? new Date(to.getTime() - DEFAULT_STATS_DAYS * DAY_MS);
    const result = await this.clicks.aggregate(shortUrl, from, to);

    return {
      shortUrl,
      from,
      to,
      /** All-time human clicks (updated by the worker, a few seconds behind). */
      totalClicks: link.clicks,
      clicks: result.clicks,
      uniqueVisitors: result.visitors,
      botClicks: result.bots,
      timeseries: fillDays(from, to, result.byDay),
      referrers: result.referrers,
      countries: result.countries,
      devices: result.devices,
      browsers: result.browsers,
      os: result.os,
    };
  }
}
