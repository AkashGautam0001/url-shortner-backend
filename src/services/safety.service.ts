import logger from "../config/logger.config.js";
import { analyzeUrl, domainSuffixes, normalizeHost } from "../safety/url-analysis.js";
import type { ThreatChecker } from "../safety/safe-browsing.js";

export type LinkStatus = "active" | "flagged" | "blocked";

export interface SafetyVerdict {
  status: LinkStatus;
  /** Human-readable reasons (shown to API clients and on the warning page). */
  reasons: string[];
  /** Normalised host, stored on the link so domain-level blocks can find it. */
  domain: string;
  /** True when a reputation check actually ran; false means the re-scan job should retry. */
  scanned: boolean;
}

/** Admin-managed domain blocklist (MongoDB in production). */
export interface DomainBlocklist {
  /** Returns the first blocked entry among the given domain suffixes, if any. */
  findBlocked(suffixes: string[]): Promise<{ domain: string; reason: string } | null>;
}

/**
 * Decides whether a destination may be shortened, cheapest checks first:
 *   1. static analysis (no I/O): internal hosts, shorteners, punycode, TLDs
 *   2. admin blocklist (one indexed MongoDB query, matches parent domains)
 *   3. reputation (Google Safe Browsing, cached)
 *
 * "blocked" -> creation is refused. "flagged" -> created, but visitors see a
 * warning page first. Reputation lookups fail OPEN: an outage of a third-party
 * API must not stop link creation, so the link is left unscanned and the
 * re-scan job checks it later.
 */
export class UrlSafetyService {
  constructor(
    private readonly blocklist: DomainBlocklist,
    private readonly threatChecker: ThreatChecker | null,
  ) {}

  async assess(rawUrl: string): Promise<SafetyVerdict> {
    const url = new URL(rawUrl);
    const domain = normalizeHost(url);

    const { block, flag } = analyzeUrl(url);
    if (block.length > 0) {
      return { status: "blocked", reasons: block, domain, scanned: false };
    }

    const blocked = await this.blocklist.findBlocked(domainSuffixes(domain));
    if (blocked) {
      return {
        status: "blocked",
        reasons: [`Domain ${blocked.domain} is blocked: ${blocked.reason}`],
        domain,
        scanned: false,
      };
    }

    let scanned = false;
    if (this.threatChecker) {
      try {
        const threats = (await this.threatChecker.check([rawUrl])).get(rawUrl) ?? [];
        scanned = true;
        if (threats.length > 0) {
          return {
            status: "blocked",
            reasons: [`Flagged by Google Safe Browsing: ${threats.join(", ")}`],
            domain,
            scanned,
          };
        }
      } catch (error) {
        logger.warn("Reputation check failed, allowing and scheduling re-scan", {
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return flag.length > 0
      ? { status: "flagged", reasons: flag, domain, scanned }
      : { status: "active", reasons: [], domain, scanned };
  }
}
