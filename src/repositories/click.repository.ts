import type { PipelineStage } from "mongoose";
import { Click } from "../models/click.model.js";
import { Url } from "../models/url.model.js";
import type { StoredClick } from "../analytics/click-event.js";
import type {
  ClickAggregate,
  ClickSink,
  ClickStatsStore,
  StatsBucket,
} from "../services/analytics.service.js";

const TOP = 10;

const topBy = (field: string, fallback: string): PipelineStage.FacetPipelineStage[] => [
  { $match: { bot: false } },
  { $group: { _id: { $ifNull: ["$" + field, fallback] }, clicks: { $sum: 1 } } },
  { $sort: { clicks: -1, _id: 1 } },
  { $limit: TOP },
  { $project: { _id: 0, value: "$_id", clicks: 1 } },
];

interface FacetResult {
  human: { n: number }[];
  bots: { n: number }[];
  visitors: { n: number }[];
  byDay: { _id: string; clicks: number }[];
  referrers: StatsBucket[];
  countries: StatsBucket[];
  devices: StatsBucket[];
  browsers: StatsBucket[];
  os: StatsBucket[];
}

export class ClickRepository implements ClickSink, ClickStatsStore {
  /**
   * Upsert-if-absent by event id, then add the new human clicks to each
   * link's total. Only events this call actually inserted are counted, so a
   * redelivered batch adds nothing. (If the process dies between the two
   * writes, that batch's totals are lost: the counter can only under-count,
   * and the raw events stay correct.)
   */
  async store(events: StoredClick[]): Promise<number> {
    if (events.length === 0) return 0;
    const result = await Click.bulkWrite(
      events.map(({ id, at, referrer, country, ...rest }) => ({
        updateOne: {
          filter: { _id: id },
          update: {
            $setOnInsert: {
              ...rest,
              ts: at,
              ...(referrer ? { referrer } : {}),
              ...(country ? { country } : {}),
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );

    const inserted = Object.keys(result.upsertedIds).map((index) => events[Number(index)]);
    const perLink = new Map<string, number>();
    for (const event of inserted) {
      if (!event.bot) perLink.set(event.shortUrl, (perLink.get(event.shortUrl) ?? 0) + 1);
    }
    if (perLink.size > 0) {
      await Url.bulkWrite(
        [...perLink].map(([shortUrl, count]) => ({
          updateOne: { filter: { shortUrl }, update: { $inc: { clicks: count } } },
        })),
        { ordered: false },
      );
    }
    return inserted.length;
  }

  /** One round trip: $facet runs every breakdown over the same indexed range scan. */
  async aggregate(shortUrl: string, from: Date, to: Date): Promise<ClickAggregate> {
    const [result] = await Click.aggregate<FacetResult>([
      { $match: { shortUrl, ts: { $gte: from, $lt: to } } },
      {
        $facet: {
          human: [{ $match: { bot: false } }, { $count: "n" }],
          bots: [{ $match: { bot: true } }, { $count: "n" }],
          visitors: [{ $match: { bot: false } }, { $group: { _id: "$visitor" } }, { $count: "n" }],
          byDay: [
            { $match: { bot: false } },
            {
              $group: {
                _id: { $dateToString: { format: "%Y-%m-%d", date: "$ts", timezone: "UTC" } },
                clicks: { $sum: 1 },
              },
            },
            { $sort: { _id: 1 } },
          ],
          referrers: topBy("referrer", "direct"),
          countries: topBy("country", "unknown"),
          devices: topBy("device", "other"),
          browsers: topBy("browser", "Other"),
          os: topBy("os", "Other"),
        },
      },
    ]);

    return {
      clicks: result.human[0]?.n ?? 0,
      bots: result.bots[0]?.n ?? 0,
      visitors: result.visitors[0]?.n ?? 0,
      byDay: result.byDay.map((day) => ({ date: day._id, clicks: day.clicks })),
      referrers: result.referrers,
      countries: result.countries,
      devices: result.devices,
      browsers: result.browsers,
      os: result.os,
    };
  }
}
