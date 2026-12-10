import { Url, IUrl } from "../models/url.model.js";

export interface CreateUrl {
  originalUrl: string;
  shortUrl: string;
}

export interface UrlStats {
  id: string;
  originalUrl: string;
  shortUrl: string;
  clicks: number;
  createdAt: Date;
  updatedAt: Date;
}

const toStats = (url: IUrl): UrlStats => ({
  id: url._id?.toString() || "",
  originalUrl: url.originalUrl,
  shortUrl: url.shortUrl,
  clicks: url.clicks,
  createdAt: url.createdAt,
  updatedAt: url.updatedAt,
});

export class UrlRepository {
  async create(data: CreateUrl): Promise<IUrl> {
    const url = new Url(data);
    return await url.save();
  }

  /** Minimal projection for the hot redirect path. */
  async findByShortUrl(
    shortUrl: string,
  ): Promise<Pick<IUrl, "originalUrl" | "shortUrl"> | null> {
    return Url.findOne({ shortUrl })
      .select({ _id: 0, originalUrl: 1, shortUrl: 1 })
      .lean<Pick<IUrl, "originalUrl" | "shortUrl">>();
  }

  async findStatsByShortUrl(shortUrl: string): Promise<UrlStats | null> {
    const url = await Url.findOne({ shortUrl });
    return url ? toStats(url) : null;
  }

  // TODO(commit 7): replace with cursor pagination.
  async findAll(): Promise<UrlStats[]> {
    const urls = await Url.find().sort({ createdAt: -1 });
    return urls.map(toStats);
  }

  /** Atomic $inc; updateOne avoids returning the document we don't need. */
  async incrementClicks(shortUrl: string): Promise<void> {
    await Url.updateOne({ shortUrl }, { $inc: { clicks: 1 } });
  }
}
