import type { SecurityOptions } from "../../src/app.js";
import type { ReportReason, ReportStatus } from "../../src/models/moderation.model.js";
import type { ThreatChecker } from "../../src/safety/safe-browsing.js";
import { domainSuffixes } from "../../src/safety/url-analysis.js";
import {
  ModerationService,
  type AbuseReportRecord,
  type ModerationStore,
  type ScanCandidate,
} from "../../src/services/moderation.service.js";
import {
  UrlSafetyService,
  type DomainBlocklist,
  type LinkStatus,
} from "../../src/services/safety.service.js";
import { ShortCodeCodec, type ShortCodeEncoder } from "../../src/shortcode/code-permutation.js";
import { BlockIdAllocator, type IdCounter } from "../../src/shortcode/id-allocator.js";
import { DuplicateShortCodeError, UrlService } from "../../src/services/url.service.js";
import type {
  NewUrl,
  ResolvedUrl,
  UrlCache,
  UrlRecord,
  UrlStore,
} from "../../src/services/url.service.js";

export interface StoredLink extends UrlRecord {
  domain: string;
  lastScannedAt?: Date;
  seq?: number;
}

/** In-memory UrlStore: behaves like MongoDB for the operations the service uses. */
export class InMemoryUrlStore implements UrlStore {
  readonly records = new Map<string, StoredLink>();

  async create(data: NewUrl): Promise<UrlRecord> {
    if (this.records.has(data.shortUrl)) {
      throw new DuplicateShortCodeError(data.shortUrl);
    }
    const now = new Date();
    const record: StoredLink = {
      id: String(this.records.size + 1),
      ...data,
      clicks: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(data.shortUrl, record);
    return { ...record };
  }

  async findByShortUrl(shortUrl: string): Promise<ResolvedUrl | null> {
    const record = this.records.get(shortUrl);
    if (!record) return null;
    const link: ResolvedUrl = {
      originalUrl: record.originalUrl,
      shortUrl: record.shortUrl,
      status: record.status,
    };
    if (record.statusReason) link.statusReason = record.statusReason;
    return link;
  }

  async incrementClicks(shortUrl: string): Promise<void> {
    const record = this.records.get(shortUrl);
    if (record) record.clicks += 1;
  }

  async findMaxSeq(): Promise<number> {
    let max = 0;
    for (const record of this.records.values()) max = Math.max(max, record.seq ?? 0);
    return max;
  }

  clicksOf(shortUrl: string): number {
    return this.records.get(shortUrl)?.clicks ?? 0;
  }

  statusOf(shortUrl: string): LinkStatus | undefined {
    return this.records.get(shortUrl)?.status;
  }
}

/** In-memory Redis counter: INCRBY plus "raise to at least". */
export class InMemoryIdCounter implements IdCounter {
  /** Last id reserved; set it to make the next id predictable. */
  value = 0;
  reserveCalls = 0;

  async reserve(count: number): Promise<number> {
    this.reserveCalls++;
    this.value += count;
    return this.value;
  }

  async ensureAtLeast(value: number): Promise<void> {
    this.value = Math.max(this.value, value);
  }
}

/** In-memory UrlCache: a key/value map. */
export class InMemoryUrlCache implements UrlCache {
  readonly mappings = new Map<string, ResolvedUrl>();

  async getUrlMapping(shortUrl: string): Promise<ResolvedUrl | null> {
    const link = this.mappings.get(shortUrl);
    return link ? { ...link } : null;
  }

  async setUrlMapping(link: ResolvedUrl): Promise<void> {
    this.mappings.set(link.shortUrl, { ...link });
  }

  async deleteUrlMapping(shortUrl: string): Promise<void> {
    this.mappings.delete(shortUrl);
  }
}

interface StoredReport extends AbuseReportRecord {
  reporterHash: string;
}

/**
 * In-memory moderation store. Shares the link records with InMemoryUrlStore,
 * as both repositories share one collection in production.
 */
export class InMemoryModerationStore implements ModerationStore, DomainBlocklist {
  readonly blockedDomains = new Map<string, string>();
  readonly reports: StoredReport[] = [];

  constructor(private readonly links: Map<string, StoredLink>) {}

  async findBlocked(suffixes: string[]) {
    for (const domain of suffixes) {
      const reason = this.blockedDomains.get(domain);
      if (reason !== undefined) return { domain, reason };
    }
    return null;
  }

  async addBlockedDomain(domain: string, reason: string): Promise<void> {
    this.blockedDomains.set(domain, reason);
  }

  async removeBlockedDomain(domain: string): Promise<boolean> {
    return this.blockedDomains.delete(domain);
  }

  async blockLinksOnDomain(domain: string, reason: string): Promise<string[]> {
    const codes: string[] = [];
    for (const link of this.links.values()) {
      if (link.status === "blocked") continue;
      if (domainSuffixes(link.domain).includes(domain)) {
        link.status = "blocked";
        link.statusReason = reason;
        codes.push(link.shortUrl);
      }
    }
    return codes;
  }

  async findLinkStatus(shortUrl: string): Promise<LinkStatus | null> {
    return this.links.get(shortUrl)?.status ?? null;
  }

  async setLinkStatus(shortUrl: string, status: LinkStatus, reason?: string): Promise<boolean> {
    const link = this.links.get(shortUrl);
    if (!link) return false;
    link.status = status;
    link.statusReason = reason;
    return true;
  }

  async findLinksDueForScan(scannedBefore: Date, limit: number): Promise<ScanCandidate[]> {
    return [...this.links.values()]
      .filter((link) => link.status !== "blocked")
      .filter((link) => !link.lastScannedAt || link.lastScannedAt < scannedBefore)
      .sort((a, b) => (a.lastScannedAt?.getTime() ?? 0) - (b.lastScannedAt?.getTime() ?? 0))
      .slice(0, limit)
      .map(({ shortUrl, originalUrl }) => ({ shortUrl, originalUrl }));
  }

  async markScanned(shortUrls: string[], at: Date): Promise<void> {
    for (const code of shortUrls) {
      const link = this.links.get(code);
      if (link) link.lastScannedAt = at;
    }
  }

  async addReport(report: {
    shortUrl: string;
    reason: ReportReason;
    details?: string;
    reporterHash: string;
  }): Promise<boolean> {
    const duplicate = this.reports.some(
      (r) => r.shortUrl === report.shortUrl && r.reporterHash === report.reporterHash,
    );
    if (duplicate) return false;
    this.reports.push({
      id: String(this.reports.length + 1),
      ...report,
      status: "open",
      createdAt: new Date(),
    });
    return true;
  }

  async countReporters(shortUrl: string): Promise<number> {
    return this.reports.filter((r) => r.shortUrl === shortUrl && r.status === "open").length;
  }

  async listReports(status: ReportStatus, limit: number): Promise<AbuseReportRecord[]> {
    return this.reports
      .filter((r) => r.status === status)
      .slice(0, limit)
      .map(({ reporterHash: _hash, ...report }) => report);
  }

  async resolveReports(shortUrl: string): Promise<number> {
    let resolved = 0;
    for (const report of this.reports) {
      if (report.shortUrl === shortUrl && report.status === "open") {
        report.status = "resolved";
        resolved++;
      }
    }
    return resolved;
  }
}

/** ThreatChecker that reports the configured URLs as threats, or fails on demand. */
export class FakeThreatChecker implements ThreatChecker {
  readonly threats = new Map<string, string[]>();
  calls: string[][] = [];
  failWith: Error | null = null;

  async check(urls: string[]): Promise<Map<string, string[]>> {
    this.calls.push(urls);
    if (this.failWith) throw this.failWith;
    const result = new Map<string, string[]>();
    for (const url of urls) {
      const found = this.threats.get(url);
      if (found) result.set(url, found);
    }
    return result;
  }
}

export const TEST_BASE_URL = "https://sho.rt";
export const TEST_IP_HASH_SECRET = "test-ip-hash-secret-0123456789";
export const TEST_SHORT_CODE_SECRET = "test-short-code-secret-0123456789abcdef";
export const testCodec = new ShortCodeCodec(TEST_SHORT_CODE_SECRET);

export function createInMemoryService(
  options: {
    threatChecker?: ThreatChecker | null;
    reportsToFlag?: number;
    /** Ids reserved per counter call; 1 keeps tests simple and predictable. */
    idBlockSize?: number;
    codes?: ShortCodeEncoder;
  } = {},
) {
  const store = new InMemoryUrlStore();
  const cache = new InMemoryUrlCache();
  const counter = new InMemoryIdCounter();
  const ids = new BlockIdAllocator(counter, options.idBlockSize ?? 1);
  const moderationStore = new InMemoryModerationStore(store.records);
  const threatChecker = options.threatChecker ?? null;
  const safety = new UrlSafetyService(moderationStore, threatChecker);
  const service = new UrlService({
    store,
    cache,
    safety,
    ids,
    codes: options.codes ?? testCodec,
    baseUrl: TEST_BASE_URL,
  });
  const moderation = new ModerationService(moderationStore, cache, threatChecker, {
    reportsToFlag: options.reportsToFlag ?? 3,
    ipHashSecret: TEST_IP_HASH_SECRET,
  });
  return { store, cache, counter, ids, moderationStore, safety, service, moderation };
}

/** Health dependencies where every check passes and no shutdown is in progress. */
export const healthyDeps = () => ({
  checks: { mongodb: async () => {} },
  optionalChecks: { redis: async () => {} },
  isShuttingDown: () => false,
});

/** Security options for tests: no proxies, no CORS, limits too high to trip by accident. */
export const testSecurity = (overrides: Partial<SecurityOptions> = {}): SecurityOptions => ({
  trustProxy: 0,
  corsOrigins: [],
  rateLimits: { createPerMinute: 1_000, apiPerMinute: 1_000, redirectPerMinute: 1_000 },
  ...overrides,
});
