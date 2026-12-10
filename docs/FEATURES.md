# Features

What the service does, grouped by area. For endpoint shapes see the [API reference](../README.md#api-reference); for the reasoning behind each design see [ARCHITECTURE.md](ARCHITECTURE.md).

- [Links](#links)
- [Redirects](#redirects)
- [Trust and safety](#trust-and-safety)
- [Accounts and access](#accounts-and-access)
- [Click analytics](#click-analytics)
- [Edge security](#edge-security)
- [Reliability](#reliability)
- [Observability](#observability)
- [Delivery](#delivery)
- [Not built](#not-built)

---

## Links

**Create** (`url.create`)

- Input: `originalUrl`, optional `alias`, optional `expiresAt`.
- Destination rules: `http`/`https` only (no `javascript:`, `data:`, `file:`), at most 2048 characters, no embedded credentials (`https://bank.com@evil.com`), never the shortener's own domain.
- The destination then goes through the [safety checks](#trust-and-safety).
- Returns the code, the full short URL, the status (`active` or `flagged`) and any warnings.

**Short codes**

- Generated codes are always 7 base62 characters (62^7 ≈ 3.5 trillion). A counter id is put through a keyed permutation (an 8-round Feistel network with HMAC-SHA256 rounds), so codes are unique by construction and neighbouring ids give unrelated codes: links can't be enumerated and the code says nothing about volume.
- Ids come from one Redis counter shared by all instances. Each instance reserves a block (`ID_BLOCK_SIZE`, default 100) with one `INCRBY`, so most creates don't touch Redis, and creates keep working through a short Redis outage.
- If Redis loses the counter, it is rebuilt from the highest id stored in MongoDB at startup, and again whenever a generated code turns out to be taken. Duplicate codes are never handed out.
- Custom aliases (`launch-2027`): 3–32 letters, digits, `-` and `_`, case-sensitive. Route names (`health`, `ready`, `metrics`, `api`, `trpc`, `admin`, `docs`) are reserved in any case. A taken alias returns `409`.

**Manage** (`links.*`, with an API key)

- `links.get`: details of one link.
- `links.list`: newest first, keyset pagination with an opaque cursor, filters for status and domain (subdomains included).
- `links.update`: new destination (re-checked for safety; the status can only get stricter), new or cleared expiry, enable/disable.
- `links.delete`: soft delete. The link answers `404` and its code is never reused.
- Expiry: after `expiresAt` the link answers `410 LINK_EXPIRED`. Expired and deleted links are kept as tombstones, so nobody can re-register a code and inherit its traffic.
- Updates are conditional on the status that was read, so an edit can't overwrite a moderator's decision made in the meantime (`409`, retry).
- Every change evicts the link from the Redis cache, so the next redirect sees it.

**Look up** (`url.getOriginalUrl`): returns the destination without counting a click.

## Redirects

- `GET /:code` → `302` with `Cache-Control: private, no-store`, so every visit reaches the server and can be counted.
- Read-through Redis cache (24 h) with a MongoDB fallback. The cache holds everything the redirect decides on (status, expiry, disabled), so a cached link needs no database read.
- Unknown codes are cached as misses for 60 s, so scanners and typos don't reach MongoDB. Paths that can't be a code (`/favicon.ico`) are rejected before any lookup.
- Answers by state: blocked → `410 LINK_BLOCKED`, disabled → `410 LINK_DISABLED`, expired → `410 LINK_EXPIRED`, flagged → warning page, active → redirect. A `410` never reveals the destination.

## Trust and safety

Shorteners attract phishing and malware because they hide the real destination. Checks run cheapest first:

1. **Static checks** (no network):
   - blocked: private, loopback, link-local, CGNAT and cloud-metadata IPs, including obfuscated forms (`http://2130706433/`, `http://0x7f.1/`, `[::ffff:127.0.0.1]`); internal names (`localhost`, `*.local`, `*.internal`, single-label hosts); other link shorteners (no redirect chains)
   - flagged: punycode/homograph domains, abuse-prone TLDs (`.zip`, `.mov`, `.tk`, …), public raw IPs
2. **Admin domain blocklist:** blocking `evil.com` also blocks `login.evil.com`, for new and existing links.
3. **Google Safe Browsing v4:** malware, social engineering, unwanted software. Verdicts cached in Redis (1 h for threats, 5 min for clean). If the API is down, the link is created and re-checked later.

**Link status**

- `active`: redirects.
- `flagged`: a warning page (escaped HTML, strict CSP, no framing) showing the destination as text; "Continue anyway" redirects via `?confirm=1`.
- `blocked`: `410`, destination never revealed. Creation never produces a blocked link; unsafe destinations are refused instead.

**Ongoing protection**

- **Re-scan job:** every 15 min, the least recently scanned links are re-checked in batches of 500; hits are blocked. A Redis lock makes one instance run each tick.
- **Abuse reports** (`url.report`, public, rate limited): reporter IPs stored only as an HMAC, one report per reporter per link. After `REPORTS_TO_FLAG` distinct reporters a link is flagged for review, never blocked automatically.
- **Admin API** (`admin.*`): block and unblock domains, set link status, list and resolve reports, run a re-scan. Every admin call is logged with who made it.

## Accounts and access

- **Users:** created by an admin (`admin.createUser`); email, role `user` or `admin`, status `active` or `suspended`, optional daily link quota. No passwords, no self sign-up.
- **API keys:** `ush_<12-hex lookup id>_<256-bit secret>`, shown once. Only the SHA-256 is stored, compared in constant time; the lookup id makes authentication one indexed read.
  - Scopes `links:read`, `links:write`, `keys:manage`; a key can't create a key with more scopes than it has.
  - Listing, revocation, `lastUsedAt` (written at most once a minute).
- **Callers:** anonymous, user (a valid key), admin (an admin user, or the bootstrap `ADMIN_API_TOKEN`). An invalid or revoked key is rejected with `401` everywhere, never treated as anonymous. A suspended user gets `403` on every key.
- **Ownership:** links created with a key belong to its user. Users see and manage only their own links; another user's link answers `404`. Admins see all.
- **Limits:** keyed requests are rate limited per user (shared by all their keys), anonymous ones per IP. Daily link quota per user (`DAILY_LINK_QUOTA`, default 1000), `429 QUOTA_EXCEEDED` over it. `account.me` shows today's usage.
- `ANONYMOUS_LINKS=false` makes `url.create` require a key.

## Click analytics

- **Capture off the response path:** the redirect appends a click event to a Redis Stream and responds without waiting. If Redis is down, a human click is counted in MongoDB directly (total kept, details lost).
- **Worker:** reads batches through a consumer group, stores them, then acknowledges and deletes them. Every instance can run one; each event goes to one worker.
  - At-least-once delivery: events are acknowledged only after they are stored; events left by a crashed worker are taken over after 60 s.
  - Idempotent: the stream entry id is the click's id, so a redelivered batch is stored and counted once.
  - The stream is capped (`CLICK_STREAM_MAX_LENGTH`), so a long worker outage can't exhaust Redis memory.
- **What is stored per click:** time, bot flag, device, browser, OS, referrer host, country (from a CDN header), and a daily-rotating visitor hash. No raw IP, user agent or referrer path. Kept 400 days.
- **What isn't a click:** bots and link-preview fetchers (stored, reported separately as `botClicks`), browser prefetch/prerender and `HEAD` requests (not recorded), warning-page views.
- **Stats API** (`links.stats`): up to 366 days (default 30): human clicks, unique visitors, bot clicks, a zero-filled daily series, and the top 10 referrers, countries, devices, browsers and operating systems.

## Edge security

- **Security headers** (helmet): `Referrer-Policy: no-referrer` (destinations don't learn which page linked to them), HSTS, `nosniff`, `X-Frame-Options`; `X-Powered-By` removed.
- **CORS allow-list** (`CORS_ORIGINS`) on the API only; `*` is refused at startup.
- **Client IP** read through exactly `TRUST_PROXY` proxies, so it can't be spoofed with `X-Forwarded-For`.
- **Rate limits** in Redis, shared by all instances: per IP for anonymous callers (IPv6 grouped by /56), per user with a key. Separate budgets for creates, API calls and redirects. IETF `RateLimit` headers, `Retry-After` on `429`, error bodies in tRPC or REST shape. Fail open if Redis is down.
- **Bodies:** 10 KB limit (`413`), malformed JSON `400`, never `500`. Request bodies are never logged.
- **tRPC batching off**, so one request can't carry many creates past the limiter.
- JSON `404` for unknown routes.

## Reliability

- **Validated config:** every environment variable is checked with Zod at startup; all problems are reported at once, secrets are never printed, and production refuses to start without its required values.
- **Fail-fast startup:** MongoDB and Redis must connect before the server listens; otherwise the process exits with code 1.
- **Probes:** `GET /health` (liveness, no dependency checks) and `GET /ready` (MongoDB critical, Redis optional → `degraded`).
- **Graceful shutdown:** readiness turns `503`, an optional delay lets the load balancer deregister the instance, in-flight requests finish, then background jobs, the click worker, MongoDB, Redis and the trace exporter close in order, under a hard deadline.
- **Degraded mode:** with Redis down, redirects are served from MongoDB, clicks are counted directly, and creates continue from the reserved id block, then return a retryable `503`. Redis commands fail fast instead of queueing, and the client reconnects with backoff.
- **Typed errors:** every expected error carries an HTTP status and a code, and is rendered in the caller's format (REST or tRPC). Unexpected errors become a generic `500`; details are only logged.

## Observability

- **Logs:** one JSON line per event on stdout, with `correlationId` and `traceId`. One line per request (method, path without the query string, route, status, duration, bytes, IP, user agent, user id). Rotating files are opt-in for runs outside containers.
- **Correlation ids:** a valid incoming `x-correlation-id` or `x-request-id` is reused, otherwise a UUID is generated; echoed in `X-Correlation-Id`.
- **Metrics** (`/metrics`, Prometheus): request latency by route template and status, links created, redirects by outcome, cache hit/miss, clicks stored and dropped, worker failures, stream backlog, rate-limit hits, Node runtime metrics. Bearer token; off in production without one.
- **Traces** (OpenTelemetry over OTLP): HTTP, Express, MongoDB and Redis spans per request, one span per click-worker batch. Off unless an endpoint is configured.
- **API docs:** OpenAPI 3.1 at `/openapi.json` and Swagger UI at `/docs`, generated from the same Zod schemas the API validates with.

## Delivery

- **Tests:** 487 unit and HTTP tests (in-memory fakes) and 32 integration tests against real MongoDB and Redis (Testcontainers). Drift tests keep `.env.example` and the OpenAPI document in sync with the code.
- **Quality gate:** `npm run check` runs typecheck, ESLint (type-aware rules such as `no-floating-promises`), Prettier, unit tests and the build.
- **Docker:** multi-stage image on `node:24-alpine` with production dependencies only, running as a non-root user, with a health check. `docker compose up` starts the app, MongoDB and Redis; the `observability` profile adds Jaeger and Prometheus.
- **CI** (GitHub Actions): checks, dependency audit, integration tests, then an image pushed to GitHub Container Registry from `main`. Dependabot keeps npm packages, Actions and the base image up to date.

---

## Not built

Ideas that would come next for a public product:

- Custom domains per user or team.
- QR codes, bulk create (CSV), UTM builder.
- Password-protected links; geo/device targeting and app deep links.
- Webhooks for link events.
- Bulk-spam detection per account (the same destination shortened thousands of times).
- A second reputation source (VirusTotal or a phishing classifier) next to Safe Browsing.
- A dashboard UI, team workspaces with roles, SSO and audit logs.
- Daily analytics rollups or a columnar store for links with very large click volumes.
- GDPR tooling: data export and deletion.
