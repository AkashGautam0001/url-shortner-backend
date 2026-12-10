import { createHash } from "node:crypto";

/** Reputation lookup: returns the threat types found for each URL (absent = clean). */
export interface ThreatChecker {
  check(urls: string[]): Promise<Map<string, string[]>>;
}

/** Tiny key/value cache (Redis in production). Failures must be swallowed by the caller. */
export interface VerdictCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
}

export interface SafeBrowsingOptions {
  apiKey: string;
  timeoutMs?: number;
  cache?: VerdictCache;
  /** Injected for tests. */
  fetchFn?: typeof fetch;
}

interface ThreatMatch {
  threatType: string;
  threat: { url: string };
  cacheDuration?: string;
}

const ENDPOINT = "https://safebrowsing.googleapis.com/v4/threatMatches:find";
const MAX_URLS_PER_REQUEST = 500;
const CLEAN_TTL_SECONDS = 5 * 60;
const THREAT_TTL_SECONDS = 60 * 60;

const cacheKey = (url: string) => `sb:${createHash("sha256").update(url).digest("hex")}`;

/**
 * Google Safe Browsing v4 Lookup API (malware, phishing, unwanted software).
 *
 * The Lookup API is free for non-commercial use; a commercial deployment
 * should switch to Google Web Risk, which has the same request shape, by
 * implementing ThreatChecker again. Verdicts are cached so popular
 * destinations don't spend API quota on every create.
 */
export class GoogleSafeBrowsingChecker implements ThreatChecker {
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly options: SafeBrowsingOptions) {
    this.timeoutMs = options.timeoutMs ?? 2_000;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async check(urls: string[]): Promise<Map<string, string[]>> {
    const results = new Map<string, string[]>();
    const unknown: string[] = [];

    for (const url of new Set(urls)) {
      const cached = await this.readCache(url);
      if (cached === null) unknown.push(url);
      else if (cached.length > 0) results.set(url, cached);
    }

    for (let i = 0; i < unknown.length; i += MAX_URLS_PER_REQUEST) {
      const batch = unknown.slice(i, i + MAX_URLS_PER_REQUEST);
      const matches = await this.lookup(batch);

      const threatsByUrl = new Map<string, Set<string>>();
      for (const match of matches) {
        const set = threatsByUrl.get(match.threat.url) ?? new Set<string>();
        set.add(match.threatType);
        threatsByUrl.set(match.threat.url, set);
      }

      for (const url of batch) {
        const threats = [...(threatsByUrl.get(url) ?? [])];
        if (threats.length > 0) results.set(url, threats);
        await this.writeCache(url, threats);
      }
    }

    return results;
  }

  private async lookup(urls: string[]): Promise<ThreatMatch[]> {
    const response = await this.fetchFn(
      `${ENDPOINT}?key=${encodeURIComponent(this.options.apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(this.timeoutMs),
        body: JSON.stringify({
          client: { clientId: "url-shortener", clientVersion: "1.0.0" },
          threatInfo: {
            threatTypes: [
              "MALWARE",
              "SOCIAL_ENGINEERING",
              "UNWANTED_SOFTWARE",
              "POTENTIALLY_HARMFUL_APPLICATION",
            ],
            platformTypes: ["ANY_PLATFORM"],
            threatEntryTypes: ["URL"],
            threatEntries: urls.map((url) => ({ url })),
          },
        }),
      },
    );

    // Never include the request URL in errors or logs: it contains the API key.
    if (!response.ok) {
      throw new Error(`Safe Browsing request failed with HTTP ${response.status}`);
    }
    const body = (await response.json()) as { matches?: ThreatMatch[] };
    return body.matches ?? [];
  }

  private async readCache(url: string): Promise<string[] | null> {
    if (!this.options.cache) return null;
    try {
      const value = await this.options.cache.get(cacheKey(url));
      return value === null ? null : (JSON.parse(value) as string[]);
    } catch {
      return null;
    }
  }

  private async writeCache(url: string, threats: string[]): Promise<void> {
    if (!this.options.cache) return;
    const ttl = threats.length > 0 ? THREAT_TTL_SECONDS : CLEAN_TTL_SECONDS;
    try {
      await this.options.cache.set(cacheKey(url), JSON.stringify(threats), ttl);
    } catch {
      // Cache is an optimisation only.
    }
  }
}
