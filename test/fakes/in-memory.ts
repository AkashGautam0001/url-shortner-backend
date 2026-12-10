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
import {
  CACHED_NOT_FOUND,
  DuplicateShortCodeError,
  UrlService,
} from "../../src/services/url.service.js";
import {
  LinkService,
  type LinkChanges,
  type LinkListQuery,
  type LinkPage,
  type LinkStore,
} from "../../src/services/link.service.js";
import { BadRequestError, ConflictError } from "../../src/utils/errors/app.error.js";
import {
  AccountService,
  type AccountStore,
  type ApiKeyRecord,
  type UserRecord,
} from "../../src/services/account.service.js";
import type { UserRole, UserStatus } from "../../src/models/account.model.js";
import type { DailyQuota } from "../../src/services/url.service.js";
import {
  AnalyticsService,
  ClickTracker,
  type ClickAggregate,
  type ClickRecorder,
  type ClickSink,
  type ClickStatsStore,
  type StatsBucket,
} from "../../src/services/analytics.service.js";
import { encodeClick, type ClickEvent, type StoredClick } from "../../src/analytics/click-event.js";
import {
  createClickWorker,
  type ClickSource,
  type StreamEntry,
} from "../../src/jobs/click-worker.js";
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
  deletedAt?: Date;
}

const isLive = (link: StoredLink | undefined): link is StoredLink =>
  link !== undefined && link.deletedAt === undefined;

/** Same rule as the repository: undefined = any owner (admin). */
const ownedBy = (link: StoredLink, ownerId: string | undefined) =>
  ownerId === undefined || link.ownerId === ownerId;

/** In-memory UrlStore + LinkStore: behaves like MongoDB for the operations the services use. */
export class InMemoryUrlStore implements UrlStore, LinkStore {
  readonly records = new Map<string, StoredLink>();

  async create(data: NewUrl): Promise<UrlRecord> {
    if (this.records.has(data.shortUrl)) {
      throw new DuplicateShortCodeError(data.shortUrl);
    }
    const now = new Date();
    const record: StoredLink = {
      id: String(this.records.size + 1),
      ...data,
      disabled: false,
      clicks: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.records.set(data.shortUrl, record);
    return { ...record };
  }

  async findByShortUrl(shortUrl: string): Promise<ResolvedUrl | null> {
    const record = this.records.get(shortUrl);
    if (!isLive(record)) return null;
    const link: ResolvedUrl = {
      originalUrl: record.originalUrl,
      shortUrl: record.shortUrl,
      status: record.status,
    };
    if (record.statusReason) link.statusReason = record.statusReason;
    if (record.expiresAt) link.expiresAt = record.expiresAt;
    if (record.disabled) link.disabled = true;
    return link;
  }

  async findDetails(shortUrl: string, ownerId?: string): Promise<UrlRecord | null> {
    const record = this.records.get(shortUrl);
    return isLive(record) && ownedBy(record, ownerId) ? { ...record } : null;
  }

  /** Newest first; the cursor is the numeric id of the last item. */
  async list({ limit, cursor, status, domain, ownerId }: LinkListQuery): Promise<LinkPage> {
    let before = Infinity;
    if (cursor !== undefined) {
      before = Number(cursor);
      if (!Number.isInteger(before)) throw new BadRequestError("Invalid cursor");
    }
    const rows = [...this.records.values()]
      .filter(isLive)
      .filter((link) => ownedBy(link, ownerId))
      .filter((link) => Number(link.id) < before)
      .filter((link) => !status || link.status === status)
      .filter((link) => !domain || domainSuffixes(link.domain).includes(domain))
      .sort((a, b) => Number(b.id) - Number(a.id))
      .slice(0, limit + 1);
    const page = rows.slice(0, limit);
    return {
      items: page.map((link) => ({ ...link })),
      nextCursor: rows.length > limit ? page[page.length - 1].id : null,
    };
  }

  async update(
    shortUrl: string,
    expectedStatus: LinkStatus,
    changes: LinkChanges,
  ): Promise<UrlRecord | null> {
    const record = this.records.get(shortUrl);
    if (!isLive(record) || record.status !== expectedStatus) return null;
    for (const [field, value] of Object.entries(changes)) {
      if (value === undefined) continue;
      (record as unknown as Record<string, unknown>)[field] = value === null ? undefined : value;
    }
    record.updatedAt = new Date();
    return { ...record };
  }

  async softDelete(shortUrl: string, at: Date, ownerId?: string): Promise<boolean> {
    const record = this.records.get(shortUrl);
    if (!isLive(record) || !ownedBy(record, ownerId)) return false;
    record.deletedAt = at;
    return true;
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

/** In-memory UrlCache: a key/value map plus a set of known-missing codes. */
export class InMemoryUrlCache implements UrlCache {
  readonly mappings = new Map<string, ResolvedUrl>();
  readonly notFound = new Set<string>();

  async getUrlMapping(shortUrl: string): Promise<ResolvedUrl | typeof CACHED_NOT_FOUND | null> {
    if (this.notFound.has(shortUrl)) return CACHED_NOT_FOUND;
    const link = this.mappings.get(shortUrl);
    return link ? { ...link } : null;
  }

  async setNotFound(shortUrl: string): Promise<void> {
    this.mappings.delete(shortUrl);
    this.notFound.add(shortUrl);
  }

  async setUrlMapping(link: ResolvedUrl): Promise<void> {
    this.notFound.delete(link.shortUrl);
    this.mappings.set(link.shortUrl, { ...link });
  }

  async deleteUrlMapping(shortUrl: string): Promise<void> {
    this.notFound.delete(shortUrl);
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
    const link = this.links.get(shortUrl);
    return isLive(link) ? link.status : null;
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
      .filter((link) => link.status !== "blocked" && isLive(link))
      .filter((link) => !link.expiresAt || link.expiresAt > new Date())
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

/** In-memory AccountStore with the same uniqueness and conditional-update rules as MongoDB. */
export class InMemoryAccountStore implements AccountStore {
  readonly users = new Map<string, UserRecord>();
  readonly keys = new Map<string, ApiKeyRecord>();
  touches = 0;
  private nextId = 1;

  /** 24-hex ids, so they pass the same ObjectId validation as real ones. */
  private newId() {
    return (this.nextId++).toString(16).padStart(24, "0");
  }

  async createUser(user: {
    email: string;
    name?: string;
    role: UserRole;
    linksPerDay?: number;
  }): Promise<UserRecord> {
    if ([...this.users.values()].some((u) => u.email === user.email)) {
      throw new ConflictError("A user with this email already exists");
    }
    const record: UserRecord = {
      id: this.newId(),
      status: "active",
      createdAt: new Date(),
      ...user,
    };
    this.users.set(record.id, record);
    return { ...record };
  }

  async findUser(userId: string): Promise<UserRecord | null> {
    const user = this.users.get(userId);
    return user ? { ...user } : null;
  }

  async setUserStatus(userId: string, status: UserStatus): Promise<boolean> {
    const user = this.users.get(userId);
    if (!user) return false;
    user.status = status;
    return true;
  }

  async createKey(key: Omit<ApiKeyRecord, "id" | "createdAt">): Promise<ApiKeyRecord> {
    if ([...this.keys.values()].some((k) => k.lookupId === key.lookupId)) {
      throw new ConflictError("Duplicate lookup id");
    }
    const record: ApiKeyRecord = { ...key, id: this.newId(), createdAt: new Date() };
    this.keys.set(record.id, record);
    return { ...record };
  }

  async findKeyByLookupId(lookupId: string): Promise<ApiKeyRecord | null> {
    const key = [...this.keys.values()].find((k) => k.lookupId === lookupId);
    return key ? { ...key } : null;
  }

  async listKeys(userId: string): Promise<ApiKeyRecord[]> {
    return [...this.keys.values()]
      .filter((k) => k.userId === userId)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .map((k) => ({ ...k }));
  }

  async revokeKey(userId: string, keyId: string, at: Date): Promise<boolean> {
    const key = this.keys.get(keyId);
    if (!key || key.userId !== userId || key.revokedAt) return false;
    key.revokedAt = at;
    return true;
  }

  async touchKey(keyId: string, at: Date, olderThan: Date): Promise<void> {
    const key = this.keys.get(keyId);
    if (!key || (key.lastUsedAt && key.lastUsedAt >= olderThan)) return;
    key.lastUsedAt = at;
    this.touches += 1;
  }
}

/** Per-user counters without the day boundary; `failing` simulates Redis being down. */
export class InMemoryDailyQuota implements DailyQuota {
  readonly counts = new Map<string, number>();
  failing = false;

  async consume(userId: string): Promise<number> {
    if (this.failing) throw new Error("quota store unavailable");
    const count = (this.counts.get(userId) ?? 0) + 1;
    this.counts.set(userId, count);
    return count;
  }

  async release(userId: string): Promise<void> {
    if (this.failing) throw new Error("quota store unavailable");
    this.counts.set(userId, Math.max(0, (this.counts.get(userId) ?? 0) - 1));
  }

  async used(userId: string): Promise<number> {
    if (this.failing) throw new Error("quota store unavailable");
    return this.counts.get(userId) ?? 0;
  }
}

/**
 * Stream + consumer group in memory: entries move from `entries` to `pending`
 * when read, and disappear when acknowledged. `failing` simulates Redis down.
 */
export class InMemoryClickStream implements ClickRecorder, ClickSource {
  readonly entries: StreamEntry[] = [];
  readonly pending = new Map<string, StreamEntry>();
  failing = false;
  private seq = 0;

  async record(event: ClickEvent): Promise<void> {
    if (this.failing) throw new Error("stream unavailable");
    this.seq += 1;
    this.entries.push({ id: `${event.at.getTime()}-${this.seq}`, fields: encodeClick(event) });
  }

  async read(count: number): Promise<StreamEntry[]> {
    const batch = this.entries.splice(0, count);
    for (const entry of batch) this.pending.set(entry.id, entry);
    return batch;
  }

  /** Everything pending counts as stale here; tests call it to simulate a takeover. */
  async claimStale(_minIdleMs: number, count: number): Promise<StreamEntry[]> {
    return [...this.pending.values()].slice(0, count);
  }

  async ack(ids: string[]): Promise<void> {
    for (const id of ids) this.pending.delete(id);
  }
}

const top = (events: StoredClick[], key: (event: StoredClick) => string): StatsBucket[] => {
  const counts = new Map<string, number>();
  for (const event of events) counts.set(key(event), (counts.get(key(event)) ?? 0) + 1);
  return [...counts]
    .map(([value, clicks]) => ({ value, clicks }))
    .sort((a, b) => b.clicks - a.clicks || a.value.localeCompare(b.value))
    .slice(0, 10);
};

/** Same idempotency and aggregation rules as ClickRepository. */
export class InMemoryClickSink implements ClickSink, ClickStatsStore {
  readonly events = new Map<string, StoredClick>();

  constructor(private readonly links: InMemoryUrlStore) {}

  async store(events: StoredClick[]): Promise<number> {
    let inserted = 0;
    for (const event of events) {
      if (this.events.has(event.id)) continue;
      this.events.set(event.id, event);
      inserted += 1;
      if (!event.bot) await this.links.incrementClicks(event.shortUrl);
    }
    return inserted;
  }

  async aggregate(shortUrl: string, from: Date, to: Date): Promise<ClickAggregate> {
    const inRange = [...this.events.values()].filter(
      (event) => event.shortUrl === shortUrl && event.at >= from && event.at < to,
    );
    const human = inRange.filter((event) => !event.bot);
    return {
      clicks: human.length,
      bots: inRange.length - human.length,
      visitors: new Set(human.map((event) => event.visitor)).size,
      byDay: top(human, (event) => event.at.toISOString().slice(0, 10))
        .map(({ value, clicks }) => ({ date: value, clicks }))
        .sort((a, b) => a.date.localeCompare(b.date)),
      referrers: top(human, (event) => event.referrer ?? "direct"),
      countries: top(human, (event) => event.country ?? "unknown"),
      devices: top(human, (event) => event.device),
      browsers: top(human, (event) => event.browser),
      os: top(human, (event) => event.os),
    };
  }
}

/** A real desktop Chrome user agent: requests without one are classified as bots. */
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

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
  const quota = new InMemoryDailyQuota();
  const accountStore = new InMemoryAccountStore();
  const accounts = new AccountService(accountStore);
  const service = new UrlService({
    store,
    cache,
    safety,
    ids,
    codes: options.codes ?? testCodec,
    quota,
    baseUrl: TEST_BASE_URL,
  });
  const moderation = new ModerationService(moderationStore, cache, threatChecker, {
    reportsToFlag: options.reportsToFlag ?? 3,
    ipHashSecret: TEST_IP_HASH_SECRET,
  });
  const links = new LinkService(store, cache, safety, TEST_BASE_URL);
  const clickStream = new InMemoryClickStream();
  const clickSink = new InMemoryClickSink(store);
  const clicks = new ClickTracker(clickStream, store, TEST_IP_HASH_SECRET);
  const analytics = new AnalyticsService(store, clickSink);
  const clickWorker = createClickWorker({ source: clickStream, sink: clickSink, batchSize: 100 });
  /** Runs the click worker until the stream is empty (what the background loop does). */
  const flushClicks = async () => {
    while ((await clickWorker.processBatch()) > 0);
  };
  return {
    store,
    cache,
    counter,
    ids,
    moderationStore,
    safety,
    service,
    links,
    moderation,
    quota,
    accountStore,
    accounts,
    clickStream,
    clickSink,
    clicks,
    analytics,
    clickWorker,
    flushClicks,
  };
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
