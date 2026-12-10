import { toDomainKey, Url, type IUrl } from "../models/url.model.js";
import {
  DuplicateShortCodeError,
  type NewUrl,
  type ResolvedUrl,
  type UrlRecord,
  type UrlStore,
} from "../services/url.service.js";

const isDuplicateKeyError = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: number }).code === 11000;

/** Maps a Mongoose document to a plain record so Mongoose never leaks upward. */
const toRecord = (url: IUrl): UrlRecord => ({
  id: url._id?.toString() || "",
  originalUrl: url.originalUrl,
  shortUrl: url.shortUrl,
  clicks: url.clicks,
  status: url.status ?? "active",
  statusReason: url.statusReason,
  createdAt: url.createdAt,
  updatedAt: url.updatedAt,
});

export class UrlRepository implements UrlStore {
  async create(data: NewUrl): Promise<UrlRecord> {
    try {
      const url = await new Url({ ...data, domainKey: toDomainKey(data.domain) }).save();
      return toRecord(url);
    } catch (error) {
      // shortUrl is the only unique index on this collection.
      if (isDuplicateKeyError(error)) throw new DuplicateShortCodeError(data.shortUrl);
      throw error;
    }
  }

  async findMaxSeq(): Promise<number> {
    const top = await Url.findOne({ seq: { $exists: true } })
      .sort({ seq: -1 })
      .select({ _id: 0, seq: 1 })
      .lean();
    return top?.seq ?? 0;
  }

  /** Minimal projection for the hot redirect path. */
  async findByShortUrl(shortUrl: string): Promise<ResolvedUrl | null> {
    const link = await Url.findOne({ shortUrl })
      .select({ _id: 0, originalUrl: 1, shortUrl: 1, status: 1, statusReason: 1 })
      .lean<Partial<ResolvedUrl> & Pick<ResolvedUrl, "originalUrl" | "shortUrl">>();
    if (!link) return null;
    // Links created before statuses existed have no field: they are active.
    return { ...link, status: link.status ?? "active" };
  }

  async findStatsByShortUrl(shortUrl: string): Promise<UrlRecord | null> {
    const url = await Url.findOne({ shortUrl });
    return url ? toRecord(url) : null;
  }

  async findAll(): Promise<UrlRecord[]> {
    const urls = await Url.find().sort({ createdAt: -1 });
    return urls.map(toRecord);
  }

  /** Atomic $inc; updateOne avoids returning the document we don't need. */
  async incrementClicks(shortUrl: string): Promise<void> {
    await Url.updateOne({ shortUrl }, { $inc: { clicks: 1 } });
  }
}
