import { describe, expect, it } from "vitest";
import { analyzeUrl, domainSuffixes, normalizeHost } from "../../src/safety/url-analysis.js";

const analyze = (url: string) => analyzeUrl(new URL(url));

describe("analyzeUrl", () => {
  describe("blocks private and internal destinations (SSRF / intranet links)", () => {
    it.each([
      "http://127.0.0.1/",
      "http://10.1.2.3/",
      "http://172.16.0.1/",
      "http://192.168.1.1/admin",
      "http://169.254.169.254/latest/meta-data/", // cloud metadata endpoint
      "http://100.64.0.1/",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[fd00::1]/",
      "http://[fe80::1]/",
    ])("%s", (url) => {
      expect(analyze(url).block).toEqual(["Destination is a private or internal network address"]);
    });

    it.each([
      ["decimal", "http://2130706433/"],
      ["hex", "http://0x7f.0.0.1/"],
      ["short form", "http://127.1/"],
      ["IPv4-mapped IPv6", "http://[::ffff:127.0.0.1]/"],
      ["IPv4-mapped IPv6 to metadata", "http://[::ffff:169.254.169.254]/"],
    ])("obfuscated loopback/private address (%s)", (_name, url) => {
      expect(analyze(url).block).toEqual(["Destination is a private or internal network address"]);
    });

    it.each([
      "http://localhost:3000/",
      "http://api.localhost/",
      "http://printer.local/",
      "http://db.internal/",
      "http://router.home.arpa/",
      "http://intranet/",
    ])("internal host name %s", (url) => {
      expect(analyze(url).block).toEqual(["Destination is an internal host name"]);
    });
  });

  it("only flags a public raw IP", () => {
    expect(analyze("http://8.8.8.8/")).toEqual({
      block: [],
      flag: ["Destination is a raw IP address instead of a domain name"],
    });
  });

  it.each([
    "https://bit.ly/abc",
    "https://www.tinyurl.com/x",
    "https://T.CO/x",
    "https://bit.ly./x",
  ])("blocks other shorteners and their subdomains: %s", (url) => {
    expect(analyze(url).block).toEqual([
      "Destination is another link shortener (redirect chains hide the real target)",
    ]);
  });

  it("does not treat a look-alike domain as a shortener", () => {
    expect(analyze("https://notbit.ly/x").block).toEqual([]);
  });

  it("flags punycode (homograph) domains", () => {
    // "аpple.com" with a Cyrillic "а" becomes xn--pple-43d.com
    expect(analyze("https://аpple.com/login").flag).toEqual([
      "Internationalized (punycode) domain that may imitate another site",
    ]);
  });

  it("flags abuse-prone TLDs", () => {
    expect(analyze("https://invoice.zip/").flag).toEqual([
      'Top-level domain ".zip" is frequently used for abuse',
    ]);
  });

  it("passes an ordinary URL", () => {
    expect(analyze("https://www.example.com/path?q=1")).toEqual({ block: [], flag: [] });
  });
});

describe("normalizeHost", () => {
  it("lowercases and strips the trailing dot and IPv6 brackets", () => {
    expect(normalizeHost(new URL("https://WWW.Example.COM./"))).toBe("www.example.com");
    expect(normalizeHost(new URL("http://[2001:db8::1]/"))).toBe("2001:db8::1");
  });
});

describe("domainSuffixes", () => {
  it("lists the host and every parent domain", () => {
    expect(domainSuffixes("a.b.example.com")).toEqual([
      "a.b.example.com",
      "b.example.com",
      "example.com",
      "com",
    ]);
  });
});
