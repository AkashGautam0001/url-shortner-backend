const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Escapes text for HTML. The destination URL is attacker-controlled input. */
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);

/**
 * Locked-down policy for the warning page: no scripts, no external
 * resources, no framing (prevents clickjacking the "Continue" button).
 */
export const INTERSTITIAL_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/**
 * Warning page for flagged links. The destination is shown as text, never
 * as a clickable link, and "Continue" goes back through our redirect
 * (?confirm=1) so the click is counted and the status is re-checked.
 */
export function renderInterstitial(input: {
  shortUrl: string;
  originalUrl: string;
  reasons: string[];
}): string {
  const reasons = input.reasons.map((reason) => `<li>${escapeHtml(reason)}</li>`).join("");
  const continueHref = `/${encodeURIComponent(input.shortUrl)}?confirm=1`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Warning: this link may be unsafe</title>
<style>
  body { font-family: system-ui, sans-serif; max-width: 36rem; margin: 4rem auto; padding: 0 1rem; color: #1f2328; line-height: 1.5; }
  h1 { font-size: 1.4rem; color: #9a3412; }
  .dest { background: #f6f8fa; border: 1px solid #d0d7de; border-radius: 6px; padding: .75rem; word-break: break-all; font-family: ui-monospace, monospace; }
  .actions { margin-top: 1.5rem; display: flex; gap: 1rem; align-items: center; }
  .continue { color: #57606a; font-size: .9rem; }
</style>
</head>
<body>
<h1>This link may be unsafe</h1>
<p>The short link you opened points to:</p>
<p class="dest">${escapeHtml(input.originalUrl)}</p>
<p>We flagged it because:</p>
<ul>${reasons}</ul>
<p>Only continue if you trust this site. Never enter passwords or payment details on a page you reached from a link you weren't expecting.</p>
<div class="actions">
  <strong>The safe choice: close this tab.</strong>
  <a class="continue" href="${continueHref}" rel="noopener noreferrer nofollow">Continue anyway</a>
</div>
</body>
</html>`;
}
