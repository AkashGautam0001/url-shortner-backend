import { createHmac } from "node:crypto";
import { classifyUserAgent, type Device } from "./user-agent.js";

/** One redirect, as recorded for analytics. Never contains a raw IP or user agent. */
export interface ClickEvent {
  shortUrl: string;
  at: Date;
  /** Crawler, link preview or HTTP library: stored, but not counted as a click. */
  bot: boolean;
  device: Device;
  browser: string;
  os: string;
  /** Host of the page the click came from ("news.ycombinator.com"), null = direct. */
  referrer: string | null;
  /** ISO 3166-1 alpha-2 from the CDN's geo header, null when unknown. */
  country: string | null;
  /**
   * HMAC of (day, IP, user agent). Counts unique visitors per day without
   * storing the IP. The day is part of the input, so the same person gets a
   * new value every day and can't be followed across days.
   */
  visitor: string;
}

/** An event read back from the stream: its stream entry id makes writes idempotent. */
export interface StoredClick extends ClickEvent {
  id: string;
}

export interface ClickRequest {
  shortUrl: string;
  userAgent?: string;
  referer?: string;
  ip?: string;
  country?: string;
}

const COUNTRY_REGEX = /^[A-Z]{2}$/;

/** "https://www.Example.com/post?id=1" -> "example.com". Paths can hold personal data: dropped. */
export function referrerHost(referer: string | undefined): string | null {
  if (!referer) return null;
  try {
    const { protocol, hostname } = new URL(referer);
    if (protocol !== "http:" && protocol !== "https:") return null;
    return hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

export function buildClickEvent(
  request: ClickRequest,
  visitorSecret: string,
  now = new Date(),
): ClickEvent {
  const agent = classifyUserAgent(request.userAgent);
  const country = request.country?.trim().toUpperCase();
  const day = now.toISOString().slice(0, 10);
  const visitor = createHmac("sha256", visitorSecret)
    .update(`${day}|${request.ip ?? ""}|${request.userAgent ?? ""}`)
    .digest("hex")
    .slice(0, 16);

  return {
    shortUrl: request.shortUrl,
    at: now,
    ...agent,
    referrer: referrerHost(request.referer),
    country: country && COUNTRY_REGEX.test(country) ? country : null,
    visitor,
  };
}

/** Flat string fields for a Redis Stream entry; short names keep entries small. */
export function encodeClick(event: ClickEvent): Record<string, string> {
  return {
    s: event.shortUrl,
    t: String(event.at.getTime()),
    b: event.bot ? "1" : "0",
    d: event.device,
    br: event.browser,
    o: event.os,
    r: event.referrer ?? "",
    c: event.country ?? "",
    v: event.visitor,
  };
}

const DEVICES = new Set<string>(["desktop", "mobile", "tablet", "bot", "other"]);

/** Returns null for an entry that doesn't parse, so one bad entry can't stall the worker. */
export function decodeClick(id: string, fields: Record<string, string>): StoredClick | null {
  const at = Number(fields.t);
  if (!fields.s || !Number.isFinite(at) || !DEVICES.has(fields.d) || !fields.v) return null;
  return {
    id,
    shortUrl: fields.s,
    at: new Date(at),
    bot: fields.b === "1",
    device: fields.d as Device,
    browser: fields.br || "Other",
    os: fields.o || "Other",
    referrer: fields.r || null,
    country: fields.c || null,
    visitor: fields.v,
  };
}
