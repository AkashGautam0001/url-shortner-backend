import { describe, expect, it } from "vitest";
import { classifyUserAgent } from "../../src/analytics/user-agent.js";
import {
  buildClickEvent,
  decodeClick,
  encodeClick,
  referrerHost,
} from "../../src/analytics/click-event.js";

const UA = {
  chromeWindows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  edge: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
  safariIphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  chromeIos:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1",
  firefoxMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14.7; rv:133.0) Gecko/20100101 Firefox/133.0",
  androidPhone:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidTablet:
    "Mozilla/5.0 (Linux; Android 14; SM-X710) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1",
};

describe("classifyUserAgent", () => {
  it.each([
    [UA.chromeWindows, "desktop", "Chrome", "Windows"],
    [UA.edge, "desktop", "Edge", "Windows"],
    [UA.safariIphone, "mobile", "Safari", "iOS"],
    [UA.chromeIos, "mobile", "Chrome", "iOS"],
    [UA.firefoxMac, "desktop", "Firefox", "macOS"],
    [UA.androidPhone, "mobile", "Chrome", "Android"],
    [UA.androidTablet, "tablet", "Chrome", "Android"],
    [UA.ipad, "tablet", "Safari", "iOS"],
  ])("classifies %s", (ua, device, browser, os) => {
    expect(classifyUserAgent(ua)).toEqual({ bot: false, device, browser, os });
  });

  it.each([
    ["Slack", "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)"],
    ["WhatsApp", "WhatsApp/2.23.20.0 A"],
    ["Facebook", "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)"],
    ["Twitter", "Twitterbot/1.0"],
    ["Discord", "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)"],
    ["Telegram", "TelegramBot (like TwitterBot)"],
    [
      "LinkedIn",
      "LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)",
    ],
    ["Google", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"],
    ["Bing preview", "Mozilla/5.0 (Windows NT 10.0) BingPreview/1.0b"],
    ["headless Chrome", "Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/131.0.0.0 Safari/537.36"],
    ["curl", "curl/8.5.0"],
    ["python", "python-requests/2.32.3"],
    ["Go", "Go-http-client/2.0"],
    ["empty", ""],
  ])("treats %s as a bot", (_name, ua) => {
    expect(classifyUserAgent(ua)).toMatchObject({ bot: true, device: "bot" });
  });

  it("treats a missing user agent as a bot", () => {
    expect(classifyUserAgent(undefined).bot).toBe(true);
  });
});

describe("referrerHost", () => {
  it.each([
    ["https://www.News.example/post?id=1&email=a@b.c", "news.example"],
    ["http://blog.example.org/", "blog.example.org"],
    [undefined, null],
    ["", null],
    ["not a url", null],
    ["android-app://com.slack/", null],
  ])("%s -> %s", (input, expected) => {
    expect(referrerHost(input)).toBe(expected);
  });
});

describe("buildClickEvent", () => {
  const request = { shortUrl: "abc1234", userAgent: UA.chromeWindows, ip: "203.0.113.7" };
  const day1 = new Date("2026-03-01T10:00:00Z");

  it("never stores the IP or the raw user agent", () => {
    const event = buildClickEvent(request, "secret", day1);
    const serialized = JSON.stringify(event);

    expect(serialized).not.toContain("203.0.113.7");
    expect(serialized).not.toContain("Chrome/131");
    expect(event.visitor).toMatch(/^[0-9a-f]{16}$/);
  });

  it("gives the same visitor the same hash within a day and a new one the next day", () => {
    const morning = buildClickEvent(request, "secret", day1);
    const evening = buildClickEvent(request, "secret", new Date("2026-03-01T22:00:00Z"));
    const nextDay = buildClickEvent(request, "secret", new Date("2026-03-02T09:00:00Z"));
    const otherIp = buildClickEvent({ ...request, ip: "203.0.113.8" }, "secret", day1);

    expect(evening.visitor).toBe(morning.visitor);
    expect(nextDay.visitor).not.toBe(morning.visitor);
    expect(otherIp.visitor).not.toBe(morning.visitor);
  });

  it.each([
    ["de", "DE"],
    [" US ", "US"],
    ["XYZ", null],
    ["1", null],
    [undefined, null],
  ])("normalises country %s -> %s", (country, expected) => {
    expect(buildClickEvent({ ...request, country }, "secret", day1).country).toBe(expected);
  });
});

describe("encodeClick / decodeClick", () => {
  it("round-trips an event", () => {
    const event = buildClickEvent(
      {
        shortUrl: "abc1234",
        userAgent: UA.safariIphone,
        referer: "https://t.co/x",
        ip: "198.51.100.1",
        country: "fr",
      },
      "secret",
      new Date("2026-03-01T10:00:00.123Z"),
    );

    expect(decodeClick("1-0", encodeClick(event))).toEqual({ id: "1-0", ...event });
  });

  it("round-trips missing referrer and country as null", () => {
    const event = buildClickEvent({ shortUrl: "abc1234", userAgent: UA.chromeWindows }, "secret");
    expect(decodeClick("1-0", encodeClick(event))).toMatchObject({
      referrer: null,
      country: null,
    });
  });

  it.each([
    ["no short code", { t: "1", d: "desktop", v: "x" }],
    ["bad timestamp", { s: "abc", t: "soon", d: "desktop", v: "x" }],
    ["unknown device", { s: "abc", t: "1", d: "fridge", v: "x" }],
    ["no visitor", { s: "abc", t: "1", d: "desktop" }],
  ])("rejects an entry with %s", (_name, fields) => {
    expect(decodeClick("1-0", fields as Record<string, string>)).toBeNull();
  });
});
