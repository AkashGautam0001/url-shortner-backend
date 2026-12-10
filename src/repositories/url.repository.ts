import { isValidObjectId, Types, type QueryFilter, type UpdateQuery } from "mongoose";
import { toDomainKey, Url, type IUrl } from "../models/url.model.js";
import type { LinkChanges, LinkListQuery, LinkPage, LinkStore } from "../services/link.service.js";
import type { LinkStatus } from "../services/safety.service.js";
import {
  DuplicateShortCodeError,
  type NewUrl,
  type ResolvedUrl,
  type UrlRecord,
  type UrlStore,
} from "../services/url.service.js";
import { BadRequestError } from "../utils/errors/app.error.js";

const isDuplicateKeyError = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: number }).code === 11000;

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const NOT_DELETED = { deletedAt: { $exists: false } };

/**
 * Filter for "links of this owner". undefined = no owner restriction (admins).
 * An id that is not an ObjectId can own nothing, so it returns null: the
 * caller answers "not found" without querying.
 */
function ownerClause(ownerId: string | undefined): QueryFilter<IUrl> | null {
  if (ownerId === undefined) return {};
  return isValidObjectId(ownerId) ? { ownerId: new Types.ObjectId(ownerId) } : null;
}

/** A urls document as returned by .lean(). Older documents may lack the newer fields. */
interface LeanUrl {
  _id: Types.ObjectId;
  originalUrl: string;
  shortUrl: string;
  domain?: string;
  clicks?: number;
  status?: LinkStatus;
  statusReason?: string;
  expiresAt?: Date;
  disabled?: boolean;
  ownerId?: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

/** Maps a stored document to a plain record so Mongoose never leaks upward. */
const toRecord = (url: LeanUrl) =>
  ({
    id: url._id.toString(),
    originalUrl: url.originalUrl,
    shortUrl: url.shortUrl,
    domain: url.domain,
    clicks: url.clicks ?? 0,
    // Links created before statuses existed have no field: they are active.
    status: url.status ?? "active",
    statusReason: url.statusReason,
    expiresAt: url.expiresAt,
    disabled: url.disabled ?? false,
    ownerId: url.ownerId?.toString(),
    createdAt: url.createdAt,
    updatedAt: url.updatedAt,
  }) satisfies UrlRecord;

/** Cursors are the last _id of a page, base64url-encoded so clients treat them as opaque. */
const encodeCursor = (id: Types.ObjectId) => Buffer.from(id.toHexString()).toString("base64url");

function decodeCursor(cursor: string): Types.ObjectId {
  const hex = Buffer.from(cursor, "base64url").toString();
  if (!/^[0-9a-f]{24}$/.test(hex) || !isValidObjectId(hex)) {
    throw new BadRequestError("Invalid cursor");
  }
  return new Types.ObjectId(hex);
}

/** Legacy documents have no status field and count as active. */
const statusFilter = (status: LinkStatus): QueryFilter<IUrl>["status"] =>
  status === "active" ? { $in: ["active", null] } : status;

export class UrlRepository implements UrlStore, LinkStore {
  async create(data: NewUrl): Promise<UrlRecord> {
    try {
      const url = await new Url({ ...data, domainKey: toDomainKey(data.domain) }).save();
      return toRecord(url.toObject<LeanUrl>());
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

  /** Minimal projection for the hot redirect path. Deleted links don't exist here. */
  async findByShortUrl(shortUrl: string): Promise<ResolvedUrl | null> {
    const link = await Url.findOne({ shortUrl, ...NOT_DELETED })
      .select({
        _id: 0,
        originalUrl: 1,
        shortUrl: 1,
        status: 1,
        statusReason: 1,
        expiresAt: 1,
        disabled: 1,
      })
      .lean<Partial<ResolvedUrl> & Pick<ResolvedUrl, "originalUrl" | "shortUrl">>();
    if (!link) return null;
    return { ...link, status: link.status ?? "active" };
  }

  /** Atomic $inc; updateOne avoids returning the document we don't need. */
  async incrementClicks(shortUrl: string): Promise<void> {
    await Url.updateOne({ shortUrl }, { $inc: { clicks: 1 } });
  }

  async findDetails(shortUrl: string, ownerId?: string): Promise<UrlRecord | null> {
    const owner = ownerClause(ownerId);
    if (!owner) return null;
    const url = await Url.findOne({ shortUrl, ...NOT_DELETED, ...owner }).lean<LeanUrl>();
    return url ? toRecord(url) : null;
  }

  /**
   * Keyset pagination: "_id < last id of the previous page", newest first.
   * Unlike skip/offset, every page costs the same (an index seek, not a scan
   * of all earlier rows), and inserts between requests don't shift pages.
   */
  async list({ limit, cursor, status, domain, ownerId }: LinkListQuery): Promise<LinkPage> {
    const owner = ownerClause(ownerId);
    if (!owner) return { items: [], nextCursor: null };
    const filter: QueryFilter<IUrl> = { ...NOT_DELETED, ...owner };
    if (status) filter.status = statusFilter(status);
    if (domain) {
      const key = toDomainKey(domain);
      filter.$or = [{ domainKey: key }, { domainKey: { $regex: `^${escapeRegex(key)}\\.` } }];
    }
    if (cursor) filter._id = { $lt: decodeCursor(cursor) };

    // One extra row tells us whether there is a next page.
    const rows = await Url.find(filter)
      .sort({ _id: -1 })
      .limit(limit + 1)
      .lean<LeanUrl[]>();
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;

    return {
      items: page.map(toRecord),
      nextCursor: hasMore ? encodeCursor(page[page.length - 1]._id) : null,
    };
  }

  async update(
    shortUrl: string,
    expectedStatus: LinkStatus,
    changes: LinkChanges,
  ): Promise<UrlRecord | null> {
    const $set: Record<string, unknown> = {};
    const $unset: Record<string, 1> = {};
    for (const [field, value] of Object.entries(changes)) {
      if (value === undefined) continue;
      if (value === null) $unset[field] = 1;
      else $set[field] = value;
    }
    if (changes.domain) $set.domainKey = toDomainKey(changes.domain);

    const update: UpdateQuery<IUrl> = {};
    if (Object.keys($set).length > 0) update.$set = $set;
    if (Object.keys($unset).length > 0) update.$unset = $unset;

    const updated = await Url.findOneAndUpdate(
      { shortUrl, ...NOT_DELETED, status: statusFilter(expectedStatus) },
      update,
      { returnDocument: "after" },
    ).lean<LeanUrl>();
    return updated ? toRecord(updated) : null;
  }

  async softDelete(shortUrl: string, at: Date, ownerId?: string): Promise<boolean> {
    const owner = ownerClause(ownerId);
    if (!owner) return false;
    const result = await Url.updateOne(
      { shortUrl, ...NOT_DELETED, ...owner },
      { $set: { deletedAt: at } },
    );
    return result.matchedCount > 0;
  }
}
