import { describe, expect, it } from "vitest";
import { escapeHtml, INTERSTITIAL_CSP, renderInterstitial } from "../../src/views/interstitial.js";

describe("interstitial page", () => {
  it("escapes HTML special characters", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
  });

  it("renders an attacker-controlled destination and reasons as inert text (no XSS)", () => {
    const html = renderInterstitial({
      shortUrl: "abc",
      originalUrl: `https://evil.example/"><script>alert(1)</script>`,
      reasons: ["<img src=x onerror=alert(1)>"],
    });

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("never links to the destination directly; Continue goes back through the redirect", () => {
    const html = renderInterstitial({
      shortUrl: "abc",
      originalUrl: "https://evil.example/",
      reasons: [],
    });

    expect(html).not.toContain('href="https://evil.example/');
    expect(html).toContain('href="/abc?confirm=1"');
    expect(html).toContain('rel="noopener noreferrer nofollow"');
  });

  it("uses a CSP that forbids scripts, external resources and framing", () => {
    expect(INTERSTITIAL_CSP).toContain("default-src 'none'");
    expect(INTERSTITIAL_CSP).toContain("frame-ancestors 'none'");
    expect(INTERSTITIAL_CSP).not.toContain("script-src");
  });
});
