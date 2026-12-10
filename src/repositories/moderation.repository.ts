import { AbuseReport, BlockedDomain } from "../models/moderation.model.js";
import { toDomainKey, Url } from "../models/url.model.js";
import type { ReportReason, ReportStatus } from "../models/moderation.model.js";
import type {
  AbuseReportRecord,
  ModerationStore,
  ScanCandidate,
} from "../services/moderation.service.js";
import type { DomainBlocklist, LinkStatus } from "../services/safety.service.js";

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isDuplicateKeyError = (error: unknown) =>
  typeof error === "object" && error !== null && (error as { code?: number }).code === 11000;

export class ModerationRepository implements ModerationStore, DomainBlocklist {
  async findBlocked(suffixes: string[]) {
    const hit = await BlockedDomain.findOne({ domain: { $in: suffixes } })
      .select({ _id: 0, domain: 1, reason: 1 })
      .lean<{ domain: string; reason: string }>();
    return hit ?? null;
  }

  async addBlockedDomain(domain: string, reason: string): Promise<void> {
    await BlockedDomain.updateOne({ domain }, { $set: { reason } }, { upsert: true });
  }

  async removeBlockedDomain(domain: string): Promise<boolean> {
    const result = await BlockedDomain.deleteOne({ domain });
    return result.deletedCount > 0;
  }

  async blockLinksOnDomain(domain: string, reason: string): Promise<string[]> {
    const key = toDomainKey(domain);
    // Anchored prefix regex on the reversed domain can use the domainKey index.
    const filter = {
      status: { $ne: "blocked" as LinkStatus },
      $or: [{ domainKey: key }, { domainKey: { $regex: `^${escapeRegex(key)}\\.` } }],
    };
    const affected = await Url.find(filter).select({ _id: 0, shortUrl: 1 }).lean();
    if (affected.length === 0) return [];

    const codes = affected.map((link) => link.shortUrl);
    await Url.updateMany(
      { shortUrl: { $in: codes } },
      { $set: { status: "blocked", statusReason: reason } },
    );
    return codes;
  }

  async findLinkStatus(shortUrl: string): Promise<LinkStatus | null> {
    const link = await Url.findOne({ shortUrl, deletedAt: { $exists: false } })
      .select({ _id: 0, status: 1 })
      .lean();
    if (!link) return null;
    return link.status ?? "active";
  }

  async setLinkStatus(shortUrl: string, status: LinkStatus, reason?: string): Promise<boolean> {
    const update = reason
      ? { $set: { status, statusReason: reason } }
      : { $set: { status }, $unset: { statusReason: 1 } };
    const result = await Url.updateOne({ shortUrl }, update);
    return result.matchedCount > 0;
  }

  async findLinksDueForScan(scannedBefore: Date, limit: number): Promise<ScanCandidate[]> {
    // Deleted and expired links can't be visited, so they aren't worth API quota.
    return Url.find({
      status: { $in: ["active", "flagged"] },
      deletedAt: { $exists: false },
      $and: [
        { $or: [{ lastScannedAt: { $exists: false } }, { lastScannedAt: { $lt: scannedBefore } }] },
        { $or: [{ expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] },
      ],
    })
      .sort({ lastScannedAt: 1 })
      .limit(limit)
      .select({ _id: 0, shortUrl: 1, originalUrl: 1 })
      .lean<ScanCandidate[]>();
  }

  async markScanned(shortUrls: string[], at: Date): Promise<void> {
    await Url.updateMany({ shortUrl: { $in: shortUrls } }, { $set: { lastScannedAt: at } });
  }

  async addReport(report: {
    shortUrl: string;
    reason: ReportReason;
    details?: string;
    reporterHash: string;
  }): Promise<boolean> {
    try {
      await AbuseReport.create(report);
      return true;
    } catch (error) {
      if (isDuplicateKeyError(error)) return false;
      throw error;
    }
  }

  async countReporters(shortUrl: string): Promise<number> {
    return AbuseReport.countDocuments({ shortUrl, status: "open" });
  }

  async listReports(status: ReportStatus, limit: number): Promise<AbuseReportRecord[]> {
    const reports = await AbuseReport.find({ status }).sort({ createdAt: -1 }).limit(limit).lean();
    return reports.map((report) => ({
      id: report._id.toString(),
      shortUrl: report.shortUrl,
      reason: report.reason,
      details: report.details,
      status: report.status,
      createdAt: report.createdAt,
    }));
  }

  async resolveReports(shortUrl: string): Promise<number> {
    const result = await AbuseReport.updateMany(
      { shortUrl, status: "open" },
      { $set: { status: "resolved" } },
    );
    return result.modifiedCount;
  }
}
