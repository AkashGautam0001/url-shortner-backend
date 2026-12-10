import { serverConfig } from "../config/index.js";
import logger from "../config/logger.config.js";
import {
  ConflictError,
  LinkBlockedError,
  NotFoundError,
  UnsafeUrlError,
} from "../utils/errors/app.error.js";
import { normalizeDomain } from "./moderation.service.js";
import type { LinkStatus } from "./safety.service.js";
import type { DestinationChecker, UrlCache, UrlRecord } from "./url.service.js";

export interface LinkListQuery {
  limit: number;
  /** Opaque cursor from the previous page's nextCursor. */
  cursor?: string;
  status?: LinkStatus;
  /** Only links to this domain or its subdomains (normalised). */
  domain?: string;
}

export interface LinkPage {
  items: UrlRecord[];
  /** null on the last page. */
  nextCursor: string | null;
}

/** Fields an update may change; null clears an optional field. */
export interface LinkChanges {
  originalUrl?: string;
  domain?: string;
  status?: LinkStatus;
  statusReason?: string | null;
  lastScannedAt?: Date | null;
  expiresAt?: Date | null;
  disabled?: boolean;
}

/** Link management persistence (the urls collection in production). */
export interface LinkStore {
  /** Null for unknown and deleted links. */
  findDetails(shortUrl: string): Promise<UrlRecord | null>;
  /** Newest first. @throws BadRequestError for a malformed cursor. */
  list(query: LinkListQuery): Promise<LinkPage>;
  /**
   * Applies the changes only if the link still exists and still has
   * `expectedStatus` (optimistic concurrency). Null when that's no longer true.
   */
  update(
    shortUrl: string,
    expectedStatus: LinkStatus,
    changes: LinkChanges,
  ): Promise<UrlRecord | null>;
  /** Marks the link deleted; false if it was unknown or already deleted. */
  softDelete(shortUrl: string, at: Date): Promise<boolean>;
}

export interface LinkUpdate {
  originalUrl?: string;
  /** null removes the expiry. */
  expiresAt?: Date | null;
  disabled?: boolean;
}

const SEVERITY: Record<LinkStatus, number> = { active: 0, flagged: 1, blocked: 2 };
const moreSevere = (a: LinkStatus, b: LinkStatus) => (SEVERITY[a] >= SEVERITY[b] ? a : b);

/**
 * Managing existing links: details, listing, update, soft delete.
 *
 * Every change evicts the link from the cache, so redirects see it at once.
 * Codes are never freed: a deleted link keeps its document, so nobody can
 * re-register the code and inherit traffic from links already shared.
 */
export class LinkService {
  private readonly baseUrl: string;

  constructor(
    private readonly store: LinkStore,
    private readonly cache: Pick<UrlCache, "deleteUrlMapping">,
    private readonly safety: DestinationChecker,
    baseUrl: string = serverConfig.BASE_URL,
  ) {
    this.baseUrl = baseUrl;
  }

  async get(shortUrl: string) {
    const link = await this.store.findDetails(shortUrl);
    if (!link) throw new NotFoundError("Short URL not found");
    return this.present(link);
  }

  async list(query: LinkListQuery) {
    const domain = query.domain ? normalizeDomain(query.domain) : undefined;
    const page = await this.store.list({ ...query, domain });
    return { items: page.items.map((link) => this.present(link)), nextCursor: page.nextCursor };
  }

  /**
   * Changing the destination re-runs the safety checks: otherwise a link
   * could be created clean, shared widely, then pointed at a phishing page
   * ("bait and switch"). The status can only get stricter here; lowering it
   * is a moderation decision.
   */
  async update(shortUrl: string, input: LinkUpdate) {
    const link = await this.store.findDetails(shortUrl);
    if (!link) throw new NotFoundError("Short URL not found");
    if (link.status === "blocked") throw new LinkBlockedError();

    const changes: LinkChanges = {};

    if (input.originalUrl !== undefined && input.originalUrl !== link.originalUrl) {
      const verdict = await this.safety.assess(input.originalUrl);
      if (verdict.status === "blocked") throw new UnsafeUrlError(verdict.reasons);

      const status = moreSevere(link.status, verdict.status);
      const reasons = [
        ...(link.status !== "active" && link.statusReason ? [link.statusReason] : []),
        ...verdict.reasons,
      ];
      Object.assign(changes, {
        originalUrl: input.originalUrl,
        domain: verdict.domain,
        status,
        statusReason: status === "active" || reasons.length === 0 ? null : reasons.join("; "),
        // Unscanned destinations go to the front of the re-scan queue.
        lastScannedAt: verdict.scanned ? new Date() : null,
      } satisfies LinkChanges);
    }
    if (input.expiresAt !== undefined) changes.expiresAt = input.expiresAt;
    if (input.disabled !== undefined) changes.disabled = input.disabled;

    // Guarded by the status we read: if a moderator blocked the link in the
    // meantime, this update must not overwrite that.
    const updated = await this.store.update(shortUrl, link.status, changes);
    if (!updated) throw new ConflictError("The link changed while updating it; please retry");

    await this.evict(shortUrl);
    logger.info("Link updated", { shortUrl, fields: Object.keys(changes) });
    return this.present(updated);
  }

  async delete(shortUrl: string) {
    const deleted = await this.store.softDelete(shortUrl, new Date());
    if (!deleted) throw new NotFoundError("Short URL not found");
    await this.evict(shortUrl);
    logger.info("Link deleted", { shortUrl });
    return { shortUrl, deleted: true as const };
  }

  private present(link: UrlRecord) {
    return {
      shortUrl: link.shortUrl,
      fullUrl: `${this.baseUrl}/${link.shortUrl}`,
      originalUrl: link.originalUrl,
      domain: link.domain ?? null,
      status: link.status,
      statusReason: link.statusReason ?? null,
      disabled: link.disabled,
      expiresAt: link.expiresAt ?? null,
      clicks: link.clicks,
      createdAt: link.createdAt,
      updatedAt: link.updatedAt,
    };
  }

  /** Best-effort: if Redis is down the entry expires with its TTL anyway. */
  private async evict(shortUrl: string) {
    try {
      await this.cache.deleteUrlMapping(shortUrl);
    } catch (error) {
      logger.warn("Cache eviction failed", {
        shortUrl,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
