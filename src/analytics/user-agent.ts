export type Device = "desktop" | "mobile" | "tablet" | "bot" | "other";

export interface UserAgentInfo {
  bot: boolean;
  device: Device;
  browser: string;
  os: string;
}

/**
 * Crawlers, link-preview fetchers and HTTP libraries. Chat apps fetch every
 * shared link to build a preview card: without this, posting a link in a
 * busy Slack channel would count as dozens of "clicks".
 *
 * A pattern list, not a parser library: it is cheap enough to run on every
 * redirect and easy to extend. Bots that pretend to be browsers get through,
 * which is why reports call these numbers "human clicks (best effort)".
 */
const BOT_PATTERN = new RegExp(
  [
    "bot\\b",
    "bot/",
    "crawl",
    "spider",
    "slurp",
    "preview",
    "facebookexternalhit",
    "facebookcatalog",
    "whatsapp",
    "slack-imgproxy",
    "embedly",
    "pinterest",
    "vkshare",
    "headlesschrome",
    "phantomjs",
    "lighthouse",
    "pingdom",
    "uptimerobot",
    "curl/",
    "wget/",
    "python-requests",
    "python-urllib",
    "aiohttp",
    "httpx",
    "go-http-client",
    "okhttp",
    "axios/",
    "node-fetch",
    "undici",
    "libwww-perl",
    "postmanruntime",
    "scrapy",
    "ia_archiver",
  ].join("|"),
  "i",
);

const browserOf = (ua: string): string => {
  if (/Edg(e|A|iOS)?\//.test(ua)) return "Edge";
  if (/OPR\/|Opera/.test(ua)) return "Opera";
  if (/SamsungBrowser\//.test(ua)) return "Samsung Internet";
  if (/Firefox\/|FxiOS\//.test(ua)) return "Firefox";
  if (/Chrome\/|CriOS\//.test(ua)) return "Chrome";
  if (/Version\/[\d.]+.*Safari\//.test(ua)) return "Safari";
  return "Other";
};

const osOf = (ua: string): string => {
  if (/Windows NT/.test(ua)) return "Windows";
  if (/iPhone|iPad|iPod/.test(ua)) return "iOS";
  if (/Android/.test(ua)) return "Android";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Mac OS X|Macintosh/.test(ua)) return "macOS";
  if (/Linux|X11/.test(ua)) return "Linux";
  return "Other";
};

const deviceOf = (ua: string): Device => {
  if (/iPad|Tablet|PlayBook|Silk\//.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua))) {
    return "tablet";
  }
  if (/Mobi|iPhone|iPod|Windows Phone/.test(ua)) return "mobile";
  if (/Windows NT|Macintosh|X11|CrOS|Linux/.test(ua)) return "desktop";
  return "other";
};

/** A missing user agent is treated as a bot: every real browser sends one. */
export function classifyUserAgent(userAgent: string | undefined): UserAgentInfo {
  const ua = userAgent?.trim() ?? "";
  if (ua === "" || BOT_PATTERN.test(ua)) {
    return { bot: true, device: "bot", browser: "Other", os: "Other" };
  }
  return { bot: false, device: deviceOf(ua), browser: browserOf(ua), os: osOf(ua) };
}
