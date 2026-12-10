import { Url, type IUrl } from "../models/url.model.js";
import type { ResolvedUrl, UrlRecord, UrlStore } from "../services/url.service.js";

/** Maps a Mongoose document to a plain record so Mongoose never leaks upward. */
const toRecord = (url: IUrl): UrlRecord => ({
  id: url._id?.toString() || "",
  originalUrl: url.originalUrl,
  shortUrl: url.shortUrl,
  clicks: url.clicks,
  createdAt: url.createdAt,
  updatedAt: url.updatedAt,
});

export class UrlRepository implements UrlStore {
  async create(data: { originalUrl: string; shortUrl: string }): Promise<UrlRecord> {
    const url = await new Url(data).save();
    return toRecord(url);
  }

  /** Minimal projection for the hot redirect path. */
  async findByShortUrl(shortUrl: string): Promise<ResolvedUrl | null> {
    return Url.findOne({ shortUrl })
      .select({ _id: 0, originalUrl: 1, shortUrl: 1 })
      .lean<ResolvedUrl>();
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
