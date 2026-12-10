import { createHmac } from "node:crypto";
import logger from "../config/logger.config.js";
import type { ReportReason, ReportStatus } from "../models/moderation.model.js";
import type { ThreatChecker } from "../safety/safe-browsing.js";
import { BadRequestError, NotFoundError } from "../utils/errors/app.error.js";
import type { LinkStatus } from "./safety.service.js";
import type { UrlCache } from "./url.service.js";

export interface AbuseReportRecord {
  id: string;
  shortUrl: string;
  reason: ReportReason;
  details?: string;
  status: ReportStatus;
  createdAt: Date;
}

export interface ScanCandidate {
  shortUrl: string;
  originalUrl: string;
}

/** Persistence for moderation (MongoDB in production, in-memory in tests). */
export interface ModerationStore {
  addBlockedDomain(domain: string, reason: string): Promise<void>;
  removeBlockedDomain(domain: string): Promise<boolean>;
  /** Blocks every non-blocked link on the domain or its subdomains; returns their codes. */
  blockLinksOnDomain(domain: string, reason: string): Promise<string[]>;
  findLinkStatus(shortUrl: string): Promise<LinkStatus | null>;
  setLinkStatus(shortUrl: string, status: LinkStatus, reason?: string): Promise<boolean>;
  findLinksDueForScan(scannedBefore: Date, limit: number): Promise<ScanCandidate[]>;
  markScanned(shortUrls: string[], at: Date): Promise<void>;
  /** false when this reporter already reported this link. */
  addReport(report: {
    shortUrl: string;
    reason: ReportReason;
    details?: string;
    reporterHash: string;
  }): Promise<boolean>;
  countReporters(shortUrl: string): Promise<number>;
  listReports(status: ReportStatus, limit: number): Promise<AbuseReportRecord[]>;
  resolveReports(shortUrl: string): Promise<number>;
}

export interface ModerationOptions {
  /** Distinct reporters needed to auto-flag a link for review. */
  reportsToFlag: number;
  /** Secret for hashing reporter IPs (an unkeyed hash of an IPv4 address is trivially reversible). */
  ipHashSecret: string;
  /** Links not scanned for this long are re-checked. */
  rescanAfterMs?: number;
}

const DOMAIN_REGEX = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9-]{1,63}$/;

export function normalizeDomain(input: string): string {
  const domain = input.trim().toLowerCase().replace(/\.$/, "");
  if (!DOMAIN_REGEX.test(domain)) {
    throw new BadRequestError(`"${input}" is not a valid domain`);
  }
  return domain;
}

/**
 * Abuse handling after a link exists: user reports, admin actions and the
 * periodic reputation re-scan. Every status change also evicts the link from
 * the cache, otherwise redirects would keep serving the old status for up to
 * the cache TTL.
 */
export class ModerationService {
  private readonly rescanAfterMs: number;

  constructor(
    private readonly store: ModerationStore,
    private readonly cache: Pick<UrlCache, "deleteUrlMapping">,
    private readonly threatChecker: ThreatChecker | null,
    private readonly options: ModerationOptions,
  ) {
    this.rescanAfterMs = options.rescanAfterMs ?? 24 * 60 * 60 * 1000;
  }

  /**
   * Public abuse report. Idempotent per reporter. When enough distinct
   * reporters report an active link it is flagged (warning page) pending
   * admin review: never auto-blocked, so a coordinated group can't take
   * down a legitimate link.
   */
  async report(input: {
    shortUrl: string;
    reason: ReportReason;
    details?: string;
    reporterIp: string;
  }): Promise<{ received: true }> {
    const status = await this.store.findLinkStatus(input.shortUrl);
    if (status === null) throw new NotFoundError("Short URL not found");

    const reporterHash = createHmac("sha256", this.options.ipHashSecret)
      .update(input.reporterIp)
      .digest("hex");
    const isNew = await this.store.addReport({
      shortUrl: input.shortUrl,
      reason: input.reason,
      details: input.details,
      reporterHash,
    });

    if (isNew && status === "active") {
      const reporters = await this.store.countReporters(input.shortUrl);
      if (reporters >= this.options.reportsToFlag) {
        await this.changeStatus(
          input.shortUrl,
          "flagged",
          `Reported by ${reporters} users, pending review`,
        );
        logger.warn("Link auto-flagged after abuse reports", {
          shortUrl: input.shortUrl,
          reporters,
        });
      }
    }

    // Same answer for new and duplicate reports: don't reveal who reported what.
    return { received: true };
  }

  async blockDomain(rawDomain: string, reason: string) {
    const domain = normalizeDomain(rawDomain);
    await this.store.addBlockedDomain(domain, reason);
    const codes = await this.store.blockLinksOnDomain(
      domain,
      `Domain ${domain} blocked: ${reason}`,
    );
    await Promise.all(codes.map((code) => this.evict(code)));
    logger.warn("Domain blocked", { domain, reason, blockedLinks: codes.length });
    return { domain, blockedLinks: codes.length };
  }

  /** Future links on the domain are allowed again. Existing blocked links stay blocked (review them individually). */
  async unblockDomain(rawDomain: string) {
    const domain = normalizeDomain(rawDomain);
    const removed = await this.store.removeBlockedDomain(domain);
    if (!removed) throw new NotFoundError(`Domain ${domain} is not blocked`);
    return { domain };
  }

  async setLinkStatus(shortUrl: string, status: LinkStatus, reason?: string) {
    await this.changeStatus(shortUrl, status, reason);
    return { shortUrl, status };
  }

  listReports(status: ReportStatus, limit: number) {
    return this.store.listReports(status, limit);
  }

  async resolveReports(shortUrl: string) {
    return { shortUrl, resolved: await this.store.resolveReports(shortUrl) };
  }

  /**
   * Re-checks the least recently scanned links. A destination that was clean
   * at creation can be compromised later; Safe Browsing catches that.
   */
  async rescan(limit = 500): Promise<{ scanned: number; blocked: number }> {
    if (!this.threatChecker) return { scanned: 0, blocked: 0 };

    const due = await this.store.findLinksDueForScan(
      new Date(Date.now() - this.rescanAfterMs),
      limit,
    );
    if (due.length === 0) return { scanned: 0, blocked: 0 };

    const threats = await this.threatChecker.check(due.map((link) => link.originalUrl));
    let blocked = 0;
    for (const link of due) {
      const found = threats.get(link.originalUrl);
      if (found && found.length > 0) {
        await this.changeStatus(
          link.shortUrl,
          "blocked",
          `Flagged by Google Safe Browsing: ${found.join(", ")}`,
        );
        blocked++;
      }
    }
    await this.store.markScanned(
      due.map((link) => link.shortUrl),
      new Date(),
    );

    if (blocked > 0) logger.warn("Re-scan blocked links", { scanned: due.length, blocked });
    return { scanned: due.length, blocked };
  }

  private async changeStatus(shortUrl: string, status: LinkStatus, reason?: string) {
    const found = await this.store.setLinkStatus(shortUrl, status, reason);
    if (!found) throw new NotFoundError("Short URL not found");
    await this.evict(shortUrl);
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
