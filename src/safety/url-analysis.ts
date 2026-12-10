import { BlockList, isIP } from "node:net";

/**
 * Static (no network) checks on a destination URL. Runs on every create
 * before any database or API call, so the cheapest rejections happen first.
 *
 * Note: the WHATWG URL parser has already normalised tricks like
 * http://2130706433/ or http://0x7f.1/ into "127.0.0.1", so they are
 * caught by the IP checks below.
 */

export interface StaticAnalysis {
  /** Reasons the URL must be rejected outright. */
  block: string[];
  /** Reasons the URL is suspicious: allowed, but users see a warning first. */
  flag: string[];
}

/** Other link shorteners: allowing them would hide the real destination behind a chain. */
export const KNOWN_SHORTENERS: ReadonlySet<string> = new Set([
  "bit.ly",
  "bitly.com",
  "tinyurl.com",
  "t.co",
  "goo.gl",
  "ow.ly",
  "is.gd",
  "v.gd",
  "buff.ly",
  "rebrand.ly",
  "cutt.ly",
  "shorturl.at",
  "tiny.cc",
  "rb.gy",
  "s.id",
  "t.ly",
  "shorte.st",
  "adf.ly",
  "bl.ink",
  "lnkd.in",
]);

/** TLDs disproportionately used for abuse (cheap/free registration) or confusable with file names. */
export const SUSPICIOUS_TLDS: ReadonlySet<string> = new Set([
  "zip",
  "mov",
  "tk",
  "ml",
  "ga",
  "cf",
  "gq",
  "top",
  "icu",
  "cyou",
  "sbs",
  "buzz",
  "click",
  "rest",
]);

/** Suffixes that only resolve inside private networks. */
const INTERNAL_SUFFIXES = ["localhost", "local", "internal", "intranet", "lan", "home.arpa"];

/** Non-public address ranges: loopback, private, link-local, CGNAT, multicast, reserved. */
const NON_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  NON_PUBLIC.addSubnet(network, prefix, "ipv6");
}

/** Lowercase, without IPv6 brackets or a trailing dot ("evil.com." resolves like "evil.com"). */
export function normalizeHost(url: URL): string {
  return url.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

/** "a.b.example.com" -> ["a.b.example.com", "b.example.com", "example.com", "com"] */
export function domainSuffixes(host: string): string[] {
  const labels = host.split(".");
  return labels.map((_, i) => labels.slice(i).join("."));
}

const matchesAny = (host: string, domains: ReadonlySet<string>) =>
  domainSuffixes(host).some((suffix) => domains.has(suffix));

function isNonPublicIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return NON_PUBLIC.check(ip, "ipv4");
  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:7f00:1) hides an IPv4 address: check that instead.
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
    if (mapped) {
      const n = (parseInt(mapped[1], 16) << 16) | parseInt(mapped[2], 16);
      const v4 = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
      return NON_PUBLIC.check(v4, "ipv4");
    }
    return NON_PUBLIC.check(ip, "ipv6");
  }
  return false;
}

export function analyzeUrl(url: URL): StaticAnalysis {
  const host = normalizeHost(url);
  const block: string[] = [];
  const flag: string[] = [];

  if (isIP(host)) {
    if (isNonPublicIp(host)) {
      block.push("Destination is a private or internal network address");
    } else {
      flag.push("Destination is a raw IP address instead of a domain name");
    }
    return { block, flag };
  }

  const isInternalName =
    !host.includes(".") ||
    INTERNAL_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
  if (isInternalName) {
    block.push("Destination is an internal host name");
    return { block, flag };
  }

  if (matchesAny(host, KNOWN_SHORTENERS)) {
    block.push("Destination is another link shortener (redirect chains hide the real target)");
  }

  if (host.split(".").some((label) => label.startsWith("xn--"))) {
    flag.push("Internationalized (punycode) domain that may imitate another site");
  }

  const tld = host.slice(host.lastIndexOf(".") + 1);
  if (SUSPICIOUS_TLDS.has(tld)) {
    flag.push(`Top-level domain ".${tld}" is frequently used for abuse`);
  }

  return { block, flag };
}
