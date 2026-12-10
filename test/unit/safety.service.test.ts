import { beforeEach, describe, expect, it } from "vitest";
import { UrlSafetyService } from "../../src/services/safety.service.js";
import { FakeThreatChecker, InMemoryModerationStore } from "../fakes/in-memory.js";

describe("UrlSafetyService", () => {
  let blocklist: InMemoryModerationStore;
  let threats: FakeThreatChecker;
  let safety: UrlSafetyService;

  beforeEach(() => {
    blocklist = new InMemoryModerationStore(new Map());
    threats = new FakeThreatChecker();
    safety = new UrlSafetyService(blocklist, threats);
  });

  it("marks a clean URL active and scanned, with the normalised domain", async () => {
    expect(await safety.assess("https://WWW.Example.com./a")).toEqual({
      status: "active",
      reasons: [],
      domain: "www.example.com",
      scanned: true,
    });
  });

  it("blocks on static analysis without any I/O", async () => {
    const verdict = await safety.assess("http://169.254.169.254/");
    expect(verdict.status).toBe("blocked");
    expect(verdict.scanned).toBe(false);
    expect(threats.calls).toHaveLength(0);
  });

  it("blocks a subdomain of a blocklisted domain before calling the reputation API", async () => {
    blocklist.blockedDomains.set("evil.com", "phishing campaign");

    const verdict = await safety.assess("https://login.evil.com/");

    expect(verdict).toMatchObject({
      status: "blocked",
      reasons: ["Domain evil.com is blocked: phishing campaign"],
    });
    expect(threats.calls).toHaveLength(0);
  });

  it("blocks URLs Safe Browsing reports as threats", async () => {
    threats.threats.set("https://bad.example/", ["MALWARE"]);
    expect(await safety.assess("https://bad.example/")).toMatchObject({
      status: "blocked",
      reasons: ["Flagged by Google Safe Browsing: MALWARE"],
      scanned: true,
    });
  });

  it("flags suspicious-but-allowed URLs", async () => {
    expect(await safety.assess("https://invoice.zip/")).toMatchObject({
      status: "flagged",
      reasons: ['Top-level domain ".zip" is frequently used for abuse'],
    });
  });

  it("fails OPEN when the reputation API is down, leaving the link unscanned", async () => {
    threats.failWith = new Error("timeout");
    expect(await safety.assess("https://example.com/")).toEqual({
      status: "active",
      reasons: [],
      domain: "example.com",
      scanned: false,
    });
  });

  it("works without a reputation checker", async () => {
    const offline = new UrlSafetyService(blocklist, null);
    expect(await offline.assess("https://example.com/")).toMatchObject({
      status: "active",
      scanned: false,
    });
  });
});
