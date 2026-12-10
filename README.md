# URL Shortener Backend

A URL shortener service built with **Express 5**, **TypeScript**, **tRPC**, **MongoDB** and **Redis**.

It turns long URLs into short, non-guessable codes (e.g. `http://localhost:3001/xHyGJZL`) or custom aliases (`/spring-sale`) and redirects visitors to the original URL. Around that core it adds what a production shortener needs: protection against malicious links, API keys with per-user limits, bot-filtered click analytics, and metrics, traces, a Docker image and CI. See [Known issues](#known-issues) for the limits.

---

## Table of contents

- [Features](#features)
- [Tech stack](#tech-stack)
- [Architecture at a glance](#architecture-at-a-glance)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [API reference](#api-reference)
- [Project structure](#project-structure)
- [Scripts](#scripts)
- [Testing](#testing)
- [Observability](#observability)
- [Deployment](#deployment)
- [Known issues](#known-issues)
- [Further documentation](#further-documentation)

---

## Features

- **Links:** short URLs with non-guessable 7-character codes or custom aliases; expiry, edit, enable/disable, soft delete; cursor-paginated listing with status and domain filters.
- **Fast redirects:** Redis read-through cache with a MongoDB fallback, negative caching of unknown codes, and click recording that never delays the response.
- **Trust and safety:** private/internal destinations, other shorteners and blocked domains refused; Google Safe Browsing at create time and on periodic re-scans; suspicious links behind a warning page; public abuse reports and an admin moderation API.
- **Accounts:** admin-created users with hashed, scoped, revocable API keys; each user manages only their own links; per-user rate limits and a daily quota; anonymous creation can be turned off.
- **Analytics:** async click pipeline (Redis Stream → worker → MongoDB, idempotent on redelivery), bot and prefetch filtering, and a stats API with unique visitors, a daily series, referrers, countries, devices, browsers and OS.
- **Edge security:** helmet headers, CORS allow-list, trusted-proxy client IPs, Redis-backed rate limits shared across instances, body size limits.
- **Reliability:** validated config that fails fast, liveness and readiness probes, graceful shutdown, and degraded operation when Redis is down.
- **Operations:** JSON request logs with correlation and trace ids, Prometheus metrics, OpenTelemetry tracing, OpenAPI 3.1 with Swagger UI, a hardened Docker image, docker compose, GitHub Actions CI.

Full list with details: [docs/FEATURES.md](docs/FEATURES.md).

---

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 24 (ESM; 20.6+ works) |
| Language | TypeScript 5 |
| HTTP framework | Express 5 |
| RPC layer | tRPC v11 (`@trpc/server` Express adapter) |
| Validation | Zod 4 |
| Primary database | MongoDB via Mongoose 9 |
| Cache / counter | Redis via `redis` v5 client |
| Logging | Winston (JSON to stdout) |
| Metrics / tracing | prom-client, OpenTelemetry (OTLP) |
| API docs | OpenAPI 3.1 generated from Zod, Swagger UI |
| Testing | Vitest, Supertest, Testcontainers (real MongoDB + Redis in Docker) |
| Code quality | ESLint (typescript-eslint, type-aware rules), Prettier |
| Delivery | Docker (multi-stage), docker compose, GitHub Actions, Dependabot |
| Dev tooling | nodemon + tsx |

---

## Architecture at a glance

```mermaid
flowchart LR
    C[Client] -->|/trpc| E[Express app]
    B[Browser] -->|GET /:shortCode| E
    E --> SVC[Services<br/>urls · safety · links · accounts · analytics]
    SVC --> R[(Redis<br/>cache · counter · rate limits · click stream)]
    SVC --> M[(MongoDB<br/>urls · clicks · users · keys)]
    SVC --> SB[Safe Browsing]
    R -->|XREADGROUP| W[Click worker] --> M
```

1. **Create:** the destination passes the safety checks. The instance takes the next id from a block it reserved in Redis (`INCRBY`), shuffles it with a secret key into a 7-character base62 code, saves the link in MongoDB and warms the Redis cache. A custom alias skips the id and is used as the code.
2. **Redirect:** the short code is looked up in Redis first. On a cache miss the service falls back to MongoDB and fills the cache. The client gets a `302` redirect, and a click event is appended to a Redis Stream; a background worker stores events in MongoDB in batches and updates the click count.

Design notes, sequence diagrams and trade-offs: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Getting started

### Option 1: Docker Compose (everything in containers)

```bash
docker compose up --build
```

This starts the app on `http://localhost:3001` with MongoDB and Redis (not published to the host). The compose file has **local-only default secrets** (admin token `local-admin-token-change-me-0123456789`); put real values in a `.env` file before using it anywhere else.

With Jaeger (traces, `http://localhost:16686`) and Prometheus (metrics, `http://localhost:9090`):

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://jaeger:4318 docker compose --profile observability up --build
```

Ports can be changed with `APP_PORT`, `JAEGER_UI_PORT` and `PROMETHEUS_PORT`.

### Option 2: Node.js locally

Prerequisites: Node.js **24** (the version CI and the image use; 20.6+ works), MongoDB **6+**, Redis **6+**.

```bash
# dependencies only, in Docker
docker run -d --name url-mongo -p 27017:27017 mongo:8.0
docker run -d --name url-redis -p 6379:6379 redis:7.4-alpine redis-server --requirepass password

npm ci
cp .env.example .env      # then edit it; every variable is explained there

npm run dev               # watch mode
# or
npm run build && npm start
```

### Try it

```bash
# create a short URL
curl -X POST http://localhost:3001/trpc/url.create \
  -H "Content-Type: application/json" \
  -d '{"originalUrl":"https://example.com/some/very/long/path"}'

# follow the redirect (use the returned shortUrl)
curl -i http://localhost:3001/xHyGJZL
```

Interactive API docs: `http://localhost:3001/docs`.

---

## Configuration

Configuration comes from environment variables (a `.env` file is loaded with `dotenv`). It is validated with Zod in [src/config/env.ts](src/config/env.ts) before anything else runs.

If a value is invalid, or a production-required value is missing, the process exits with code 1. It prints every problem at once and never echoes secret values:

```text
ConfigError: Invalid environment configuration:
  - PORT: Invalid input: expected number, received NaN
  - MONGO_URI: Must be a mongodb:// or mongodb+srv:// URI
```

| Variable | Default | Description |
|---|---|---|
| `NODE_ENV` | `development` | `development`, `test` or `production` |
| `PORT` | `3001` | HTTP port (1–65535) |
| `MONGO_URI` | `mongodb://localhost:27017/url-shortner` | `mongodb://` or `mongodb+srv://` URI. **Required in production.** |
| `REDIS_HOST` | `localhost` | Redis host |
| `REDIS_PORT` | `6379` | Redis port |
| `REDIS_USERNAME` | `default` | Redis ACL username |
| `REDIS_PASSWORD` | *(none)* | Redis password. **Required in production.** |
| `REDIS_COUNTER_KEY` | `counter` | Redis key used for the global ID counter |
| `SHORT_CODE_SECRET` | dev-only value | Key that shuffles ids into codes, at least 32 characters. **Required in production. Never change it once links exist** (see [Known issues](#known-issues)). |
| `ID_BLOCK_SIZE` | `100` | Ids each instance reserves from Redis at a time (1–10000). Larger = fewer Redis calls, more ids skipped on restart. |
| `BASE_URL` | `http://localhost:3001` | Public base URL used to build `fullUrl`. Trailing slashes are removed. **Required in production.** |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Hard deadline for graceful shutdown. After it, the process exits with code 1. |
| `SHUTDOWN_DELAY_MS` | `0` | How long to keep serving after `/ready` turns 503, so the load balancer stops routing first. Use ~`5000` on Kubernetes. |
| `TRUST_PROXY` | `0` | Number of reverse proxies in front of the app (0–10). Express then reads the client IP from `X-Forwarded-For`, skipping that many hops. **Must match your real setup**: too low and all clients share the proxy's IP, too high and clients can spoof their IP to dodge rate limits. |
| `CORS_ORIGINS` | *(empty: no CORS)* | Comma-separated browser origins allowed to call the API, e.g. `https://app.example.com,http://localhost:5173`. `*` is rejected. |
| `RATE_LIMIT_CREATE_PER_MINUTE` | `10` | `url.create` calls per client IP per minute |
| `RATE_LIMIT_API_PER_MINUTE` | `120` | All `/trpc` and `/api` calls per client IP per minute |
| `RATE_LIMIT_REDIRECT_PER_MINUTE` | `300` | Redirects per client IP per minute |
| `RATE_LIMIT_USER_CREATE_PER_MINUTE` | `60` | `url.create` calls per **user** per minute (requests with an API key; all of a user's keys share it) |
| `RATE_LIMIT_USER_API_PER_MINUTE` | `600` | All `/trpc` and `/api` calls per user per minute |
| `DAILY_LINK_QUOTA` | `1000` | Links a user may create per UTC day. An account's own `linksPerDay` overrides it. |
| `CLICK_WORKER_ENABLED` | `true` | Run the click worker in this process. Every instance can run one: they share a Redis consumer group, so each event is processed once. |
| `CLICK_BATCH_SIZE` | `500` | Click events read and written per batch (1–10000) |
| `CLICK_STREAM_MAX_LENGTH` | `1000000` | Cap on unprocessed click events in Redis. If the workers are down long enough to pass it, the oldest events are dropped. |
| `LOG_LEVEL` | `http` | `error`, `warn`, `info`, `http` (adds one line per request) or `debug` |
| `LOG_FILES` | `false` | Also write rotating files under `logs/`. Keep off in containers (log to stdout). |
| `METRICS_TOKEN` | *(none)* | Bearer token for `/metrics`, at least 16 characters. Unset: open outside production, **disabled in production**. |
| `API_DOCS_ENABLED` | `true` | Serve `/openapi.json` and Swagger UI at `/docs` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | *(none)* | OTLP/HTTP endpoint for traces (e.g. `http://jaeger:4318`). Unset: tracing off. Other standard `OTEL_*` variables (service name, sampler) are honoured. |
| `GEO_COUNTRY_HEADER` | *(none)* | Header carrying the visitor's country, set by your CDN (e.g. `cf-ipcountry`). Set it only if the proxy always overwrites it, or clients can fake their country. |
| `ANONYMOUS_LINKS` | `true` | `false` = `url.create` requires an API key. Only `true`/`false` are accepted. |
| `SAFE_BROWSING_API_KEY` | *(none)* | Google Safe Browsing v4 API key. Unset: reputation checks and the re-scan job are off (a warning is logged at startup). |
| `ADMIN_API_TOKEN` | *(none)* | Bootstrap bearer token for `admin.*` (creating the first users), at least 32 characters. Unset: only users with the `admin` role can call `admin.*`. |
| `IP_HASH_SECRET` | dev-only value | Secret for hashing reporter IPs (HMAC-SHA256), so abuse reports never store raw IPs. **Required in production.** |
| `REPORTS_TO_FLAG` | `3` | Distinct reporters needed to put a link behind the warning page |
| `RESCAN_INTERVAL_MS` | `900000` | How often the re-scan job runs (15 min). `0` disables it. |

A complete, commented template is in [.env.example](.env.example) (`cp .env.example .env`). A test checks that it lists every variable and passes validation.

> ⚠️ Never commit `.env`. It is already in `.gitignore`.

---

## API reference

The service exposes three surfaces:

| Surface | Base path | Purpose |
|---|---|---|
| tRPC | `/trpc` | The API: `url.*` (public), `links.*` and `account.*` (API key), `admin.*` |
| Redirect | `/:shortCode` | Public redirect endpoint |
| Probes | `/health`, `/ready` | Liveness and readiness |
| Metrics | `/metrics` | Prometheus |
| Docs | `/openapi.json`, `/docs` | OpenAPI 3.1 and Swagger UI |
| REST v1 | `/api/v1` | Utility endpoints (`/ping`) |

### `url.create` (tRPC mutation)

Create a short URL.

```http
POST /trpc/url.create
Content-Type: application/json

{ "originalUrl": "https://example.com/some/very/long/path" }
```

With a custom alias:

```json
{ "originalUrl": "https://example.com/launch", "alias": "launch-2027" }
```

Response `200`:

```json
{
  "result": {
    "data": {
      "id": "6650f0c2a1b2c3d4e5f60718",
      "shortUrl": "xHyGJZL",
      "originalUrl": "https://example.com/some/very/long/path",
      "fullUrl": "http://localhost:3001/xHyGJZL",
      "status": "active",
      "warnings": [],
      "createdAt": "2026-12-10T10:00:00.000Z",
      "updatedAt": "2026-12-10T10:00:00.000Z"
    }
  }
}
```

Validation rules for `originalUrl`:

- `http` or `https` only, so `javascript:`, `data:` and `file:` are rejected
- at most 2048 characters
- no embedded credentials (`https://bank.com@evil.com`)
- must not point to this service itself

Rules for `alias` (optional):

- 3–32 characters: letters, digits, `-` and `_`, starting and ending with a letter or digit
- case-sensitive, like generated codes (`Sale` and `sale` are different links)
- route names (`health`, `ready`, `api`, `trpc`, `admin`, …) are reserved in any case
- deleted links keep their code: an alias can never be registered again

`expiresAt` (optional): an ISO 8601 date-time with a timezone, e.g. `"2027-01-31T23:59:59Z"`, in the future and at most 10 years ahead. After it, the link answers `410 LINK_EXPIRED`.

Invalid input returns HTTP `400` with tRPC code `BAD_REQUEST`. A taken or reserved alias returns `409` with tRPC code `CONFLICT` ("This alias is not available").

### `url.getOriginalUrl` (tRPC query)

Look up the original URL for a short code.

```http
GET /trpc/url.getOriginalUrl?input={"shortUrl":"xHyGJZL"}
```

(URL-encode the `input` parameter in real requests.)

Response `200`:

```json
{ "result": { "data": { "originalUrl": "https://example.com/...", "shortUrl": "xHyGJZL" } } }
```

A pure lookup: it does **not** count a click. An unknown code returns HTTP `404` (`NOT_FOUND`).

### `GET /:shortCode` (redirect)

```http
GET /xHyGJZL
→ 302 Found
  Location: https://example.com/some/very/long/path
  Cache-Control: private, no-store
```

- Records one click event per redirect, without waiting for it: the event goes to a Redis Stream and a background worker writes it to MongoDB, so the link's `clicks` and stats lag by a second or two.
- Not counted as clicks: bots and link-preview fetchers (Slack, WhatsApp, Facebook, Twitter/X, Discord, curl, headless browsers…; recorded as `botClicks`), browser prefetch/prerender (`Sec-Purpose: prefetch`) and `HEAD` requests (not recorded at all), and views of the warning page (only "Continue" counts).
- If Redis is down, a human click is counted directly in MongoDB (the total stays right; the details for that click are lost).
- Paths that can't be a code or alias (e.g. `/favicon.ico`) are rejected without touching Redis or MongoDB.
- An unknown or deleted code returns `404 { success: false, code: "NOT_FOUND", message }`. Unknown codes are remembered for 60 s (negative caching).

What the visitor gets depends on the link's state, checked in this order:

| State | Response |
|---|---|
| `blocked` by moderation | `410 { code: "LINK_BLOCKED" }` |
| disabled by its owner | `410 { code: "LINK_DISABLED" }` |
| past `expiresAt` | `410 { code: "LINK_EXPIRED" }` |
| `active` | `302` redirect |
| `flagged` | `200` HTML warning page showing the destination as text, with a "Continue anyway" link to `/:shortCode?confirm=1` (which then redirects). Sent with a strict `Content-Security-Policy` (no scripts, no framing) and `X-Robots-Tag: noindex`. |

None of the `410` answers reveal the destination, even with `?confirm=1`.

### Destination safety (applies to `url.create`)

Checks run cheapest first; the first that blocks wins:

1. **Static analysis** (no I/O): private, loopback, link-local and cloud-metadata IPs (including obfuscated forms such as `http://2130706433/` and `[::ffff:127.0.0.1]`), internal names (`localhost`, `*.internal`, single-label hosts) and other link shorteners are **blocked**. Punycode domains, abuse-prone TLDs (`.zip`, `.tk`, …) and public raw IPs are **flagged**.
2. **Admin blocklist**: a blocked domain also blocks all its subdomains.
3. **Google Safe Browsing** (if `SAFE_BROWSING_API_KEY` is set): malware, phishing and unwanted software are **blocked**. If the API is down, creation is allowed (fail open) and the re-scan job checks the link later.

A blocked destination returns `400` with the reasons:

```json
{ "error": { "message": "This URL can't be shortened: Destination is a private or internal network address", "data": { "code": "BAD_REQUEST" } } }
```

A flagged destination is created, and the response says so:

```json
{ "shortUrl": "Qm3pT0a", "status": "flagged", "warnings": ["Top-level domain \".zip\" is frequently used for abuse"], "...": "..." }
```

### `url.report` (tRPC mutation)

Public "this link is abusive" endpoint, with its own rate limit (same size as `url.create`).

```http
POST /trpc/url.report
Content-Type: application/json

{ "shortUrl": "xHyGJZL", "reason": "phishing", "details": "fake bank login" }
→ 200 { "result": { "data": { "received": true } } }
```

- `reason`: `phishing`, `malware`, `spam` or `other`. `details` is optional (max 500 characters).
- One report per client per link: reporter IPs are stored only as an HMAC, and repeats are ignored. The answer is the same either way.
- When `REPORTS_TO_FLAG` distinct clients report an active link, it becomes `flagged` (warning page) pending review. Reports never block a link on their own.

### Authentication

Callers authenticate with an API key in the `Authorization` header:

```http
Authorization: Bearer ush_3f9a1c0b7d2e_Vq8m...43 chars...
```

| Caller | How | Can do |
|---|---|---|
| Anonymous | no header | `url.create` (unless `ANONYMOUS_LINKS=false`), `url.getOriginalUrl`, `url.report`, redirects |
| User | their API key | the above, plus their own links (`links.*`) and account (`account.*`), within the key's scopes |
| Admin | a user with role `admin`, or `ADMIN_API_TOKEN` | everything, all links, `admin.*` |

- **Keys:** `ush_` + 12-hex lookup id + `_` + 256-bit random secret. The full key is shown **once** (on creation); only its SHA-256 is stored. The `ush_<lookup id>` prefix is safe to show in UIs and logs.
- **Scopes:** `links:read`, `links:write`, `keys:manage`. A key can only create keys with scopes it has itself.
- **Accounts:** created by an admin (`admin.createUser`), which returns the user's first key with all scopes. There are no passwords.
- **Errors:** an unknown, malformed or revoked key → `401` on **every** procedure (it is never silently treated as anonymous). Suspended user → `403`. Missing scope → `403`.
- **Ownership:** links created with a key belong to that user. Another user's link answers `404`, the same as a link that doesn't exist, so codes can't be probed for ownership.

Getting started as an operator:

```bash
curl -X POST http://localhost:3001/trpc/admin.createUser \
  -H "Authorization: Bearer $ADMIN_API_TOKEN" -H "Content-Type: application/json" \
  -d '{"email":"ada@example.com","linksPerDay":500}'
# -> { result: { data: { user: {...}, apiKey: { apiKey: "ush_...", ... } } } }
```

### `account.*` (tRPC, requires a user's API key)

| Procedure | Type | Scope | Input | Result |
|---|---|---|---|---|
| `account.me` | query | `links:read` | none | `{ user, key: { id, scopes }, quota: { linksPerDay, usedToday } }` |
| `account.listKeys` | query | `keys:manage` | none | Keys with prefix, name, scopes, `lastUsedAt`, `revokedAt` (never the secret) |
| `account.createKey` | mutation | `keys:manage` | `{ name, scopes: [...] }` | The new key, shown once |
| `account.revokeKey` | mutation | `keys:manage` | `{ keyId }` | `{ id, revoked: true }`. Takes effect on the next request. |

`lastUsedAt` is updated at most once a minute per key.

### `links.*` (tRPC, requires an API key)

Manage existing links: users see only their own links, admins see all. `get` and `list` need `links:read`; `update` and `delete` need `links:write`.

| Procedure | Type | Input | Result |
|---|---|---|---|
| `links.get` | query | `{ shortUrl }` | Details: destination, domain, status, `disabled`, `expiresAt`, clicks, dates |
| `links.list` | query | `{ limit?: 1–100 (20), cursor?, status?, domain? }` | `{ items, nextCursor }`, newest first. Pass `nextCursor` back for the next page; `null` means the last page. `domain` includes subdomains. |
| `links.update` | mutation | `{ shortUrl, originalUrl?, expiresAt?: string \| null, disabled? }` | Updated details. `expiresAt: null` removes the expiry. |
| `links.delete` | mutation | `{ shortUrl }` | `{ shortUrl, deleted: true }`. Soft delete: the link answers `404`, the code is never reused. |
| `links.stats` | query | `{ shortUrl, from?, to? }` (ISO date-times; default the last 30 days, at most 366) | Click analytics, see below |

`links.stats` result:

```jsonc
{
  "shortUrl": "xHyGJZL",
  "from": "2026-11-10T16:45:29.896Z", "to": "2026-12-10T16:45:29.896Z",
  "totalClicks": 1520,          // all time, human clicks
  "clicks": 312,                // in the range, human clicks
  "uniqueVisitors": 240,        // distinct visitors per day, summed over the range
  "botClicks": 57,              // crawlers and link previews, not in the numbers above
  "timeseries": [{ "date": "2026-11-10", "clicks": 4 }, ...],   // every UTC day, zeros included
  "referrers": [{ "value": "news.example", "clicks": 120 }, { "value": "direct", "clicks": 98 }],
  "countries": [{ "value": "IN", "clicks": 80 }, { "value": "unknown", "clicks": 40 }],
  "devices": [...], "browsers": [...], "os": [...]               // top 10 each
}
```

- **Referrer** is the host only (`news.example`), never the path or query, which can contain personal data. No referrer = `direct`.
- **Country** comes from a header your CDN sets (`GEO_COUNTRY_HEADER`, e.g. Cloudflare's `CF-IPCountry`); without it, every click is `unknown`.
- **Unique visitors** use an HMAC of (day, IP, user agent) that changes every day: no raw IP is stored, and a visitor can't be followed across days. A person on two devices counts twice.
- Raw click events are kept 400 days (TTL index); `totalClicks` is kept forever.

Rules for `links.update`:

- A new `originalUrl` goes through the same safety checks as `url.create`. An unsafe one is refused with `400` and nothing changes, so a clean link can't be switched to a phishing page after it has been shared.
- The status can only get stricter: a link moved to a suspicious destination becomes `flagged`, but a flagged link never becomes `active` by changing its destination. Lowering a status is a moderation decision (`admin.setLinkStatus`).
- Blocked links can't be edited (`410 LINK_BLOCKED` via tRPC `FORBIDDEN`).
- If a moderator changes the link's status while the update is in flight, the update is rejected with `409` instead of overwriting the moderator's decision. Retry it.

Every change evicts the link from the Redis cache, so the next redirect sees it.

### `admin.*` (tRPC, requires `ADMIN_API_TOKEN` or a user with role `admin`)

| Procedure | Type | Input | Effect |
|---|---|---|---|
| `admin.blockDomain` | mutation | `{ domain, reason }` | Blocks new links to the domain and its subdomains, and blocks existing ones |
| `admin.unblockDomain` | mutation | `{ domain }` | Allows new links again. Existing blocked links stay blocked. |
| `admin.setLinkStatus` | mutation | `{ shortUrl, status, reason? }` | Sets `active`, `flagged` or `blocked` |
| `admin.listReports` | query | `{ status?: "open" \| "resolved", limit?: 1–200 }` | Newest reports first |
| `admin.resolveReports` | mutation | `{ shortUrl }` | Closes a link's open reports |
| `admin.rescan` | mutation | none | Runs one re-scan batch now |
| `admin.createUser` | mutation | `{ email, name?, role?: "user" \| "admin", linksPerDay? }` | Creates a user; returns their first API key (shown once). Duplicate email → `409`. |
| `admin.getUser` | query | `{ userId }` | The user |
| `admin.setUserStatus` | mutation | `{ userId, status: "active" \| "suspended" }` | Suspending blocks all the user's keys at once. Their links keep redirecting. |

No credentials → `401`; a non-admin user → `403`. Every admin call is logged with who made it (`Admin action`, with the user id or `admin-token`). Every status change evicts the link from the Redis cache, so it takes effect on the next redirect.

### `GET /health` (liveness probe)

Always `200` while the process is running. It deliberately does **not** check MongoDB or Redis: a database outage must not make the orchestrator restart every healthy instance.

```json
{ "status": "ok", "uptimeSeconds": 42 }
```

### `GET /ready` (readiness probe)

Should the load balancer send traffic here? It pings MongoDB (**critical**) and Redis (**optional**), with a 1 s timeout per check.

| Situation | Status | Body |
|---|---|---|
| All dependencies up | `200` | `{ "status": "ready", "checks": { "mongodb": "up", "redis": "up" } }` |
| Redis down or hung | `200` | `{ "status": "degraded", "checks": { "mongodb": "up", "redis": "down" } }` |
| MongoDB down or hung | `503` | `{ "status": "not_ready", "checks": { "mongodb": "down", "redis": "up" } }` |
| Shutting down | `503` | `{ "status": "shutting_down" }` |

Why Redis doesn't fail readiness: every instance shares the same Redis. If a Redis outage returned 503, *all* instances would leave the load balancer at once, and redirects would go down entirely even though they can still be served from MongoDB.

Both probes send `Cache-Control: no-store`. The codes `health`, `ready`, `metrics`, `api`, `trpc`, `admin` and `docs` are reserved, so a short link can never be shadowed by a route.

### `GET /openapi.json` and `GET /docs`

The OpenAPI 3.1 document for every endpoint, and Swagger UI on top of it (with "Try it out"). Input schemas are generated from the same Zod validators the API runs, so they can't drift; a test fails if a procedure is added to the router without being documented. Off with `API_DOCS_ENABLED=false`.

### `GET /metrics`

Prometheus metrics, see [Observability](#observability).

### `GET /api/v1/ping`

Simple ping. Returns `{ "message": "pong" }`.

### Security and rate limits

Applies to every endpoint unless noted.

| Protection | Details |
|---|---|
| Security headers | helmet: `Referrer-Policy: no-referrer` (destinations don't learn which page linked to them), HSTS, `nosniff`, `X-Frame-Options`; `X-Powered-By` removed |
| CORS | `/trpc` and `/api` only, for origins in `CORS_ORIGINS`. Others get no CORS headers. |
| Body size | 10 KB max. Too large → `413 PAYLOAD_TOO_LARGE`, malformed JSON → `400` (never 500). |
| tRPC batching | Disabled, so many `url.create` calls can't ride on one rate-limited HTTP request |
| Rate limits | Anonymous: per client IP (IPv6 grouped by /56), per minute: `url.create` 10, API 120, redirects 300. With an API key: per user, `url.create` 60, API 600. Probes are never limited. |
| Daily quota | Per user, `DAILY_LINK_QUOTA` links per UTC day (or the account's `linksPerDay`). Over it → `429 QUOTA_EXCEEDED`. |
| Unknown routes | JSON `404 { code: "NOT_FOUND", message: "Route not found" }` |

Rate-limit responses:

- **Headers on every response:** IETF `RateLimit` and `RateLimit-Policy`, e.g. `RateLimit: "create"; r=0; t=60`.
- **When blocked:** `429` with `Retry-After`. The body matches the caller:

```jsonc
// tRPC (/trpc/*)
{ "error": { "message": "Too many requests, please try again later", "code": -32029,
             "data": { "code": "TOO_MANY_REQUESTS", "httpStatus": 429 } } }
// REST and redirects
{ "success": false, "code": "TOO_MANY_REQUESTS", "message": "Too many requests, please try again later" }
```

- **Shared across instances:** counters live in Redis (`rl:<limiter>:<ip>` or `rl:<limiter>:user:<id>`), so every instance enforces one budget.
- **Fails open:** if Redis is down, requests are allowed rather than blocked.

### Behaviour when a dependency is down

| Dependency down | Redirects | Lookups | Create | `/ready` |
|---|---|---|---|---|
| Redis | ✅ served from MongoDB; clicks counted in MongoDB directly (no details) | ✅ | continues from the instance's reserved block of ids, then `503 SERVICE_UNAVAILABLE` (the counter lives in Redis) | `200 degraded` |
| Safe Browsing API | ✅ | ✅ | ✅ allowed unscanned, re-scanned later | not checked |
| MongoDB | ✅ for cached links, `500` for the rest | same | `500` | `503` |

While Redis is down, commands fail immediately rather than queueing (`disableOfflineQueue`). The client then reconnects with exponential backoff.

### Using the typed tRPC client

Frontends in TypeScript can import the router type for end-to-end type safety. Use `httpLink`: batching is disabled on the server.

```ts
import { createTRPCClient, httpLink } from "@trpc/client";
import type { AppRouter } from "url-shortener/src/routers/trpc/index";

const client = createTRPCClient<AppRouter>({
  links: [
    httpLink({
      url: "http://localhost:3001/trpc",
      headers: { Authorization: `Bearer ${process.env.SHORTENER_API_KEY}` },
    }),
  ],
});

const link = await client.url.create.mutate({ originalUrl: "https://example.com" });
```

---

## Project structure

```
src/
├── server.ts                    # Composition root: builds real deps, connects, listens, shuts down
├── tracing.ts                   # OpenTelemetry bootstrap, preloaded with node --import
├── app.ts                       # createApp(deps): Express app with no I/O (used by tests too)
├── config/
│   ├── env.ts                   # Zod env schema + parseEnv (fail-fast validation)
│   ├── index.ts                 # Loads .env, exports validated serverConfig
│   ├── db.config.ts             # MongoDB connect / disconnect / ping
│   ├── redis.ts                 # Redis client, reconnect strategy, blocking connection, lock
│   └── logger.config.ts         # Winston JSON logger (stdout; files optional)
├── routers/
│   ├── trpc/
│   │   ├── context.ts           # initTRPC, context (client IP, caller), public/authed/user/admin procedures
│   │   └── index.ts             # createTrpcRouter(deps) + AppRouter type
│   └── v1/
│       ├── index.router.ts      # /api/v1 router
│       └── ping.router.ts       # /api/v1/ping
├── controllers/
│   ├── url.controller.ts        # url.* procedures + redirect handler (warning page for flagged links)
│   ├── admin.controller.ts      # admin.* moderation and user administration
│   ├── links.controller.ts      # links.* get / list / update / delete / stats
│   ├── account.controller.ts    # account.* me and API keys
│   ├── health.controller.ts     # /health (liveness) + /ready (readiness)
│   └── ping.controller.ts
├── services/
│   ├── url.service.ts           # Create / resolve links + UrlStore / UrlCache interfaces
│   ├── safety.service.ts        # Destination checks pipeline (static → blocklist → Safe Browsing)
│   ├── link.service.ts          # Link management: details, keyset listing, update, soft delete
│   ├── moderation.service.ts    # Reports, domain blocks, link status, re-scan
│   ├── account.service.ts       # Users, API keys (hashing, scopes, revocation), authentication
│   └── analytics.service.ts     # ClickTracker (redirect side) + stats API
├── repositories/
│   ├── url.repository.ts        # MongoDB access (Url model)
│   ├── cache.repository.ts      # Redis access (url:* mappings with status)
│   ├── counter.repository.ts    # Redis id counter: INCRBY + atomic "raise to at least" (Lua)
│   ├── moderation.repository.ts # Blocked domains, abuse reports, status updates
│   ├── account.repository.ts    # users, apikeys
│   ├── quota.repository.ts      # Redis daily link quota per user
│   ├── click-stream.repository.ts # Redis Stream: XADD, consumer group read / claim / ack
│   └── click.repository.ts      # clicks: idempotent batch upserts, $facet stats
├── models/
│   ├── url.model.ts             # urls (with domain, status, lastScannedAt)
│   ├── moderation.model.ts      # blockeddomains, abusereports
│   ├── account.model.ts         # users, apikeys
│   └── click.model.ts           # clicks (400-day TTL)
├── observability/
│   ├── metrics.ts               # Prometheus registry and every metric (names, labels)
│   └── tracing-handle.ts        # Lets server.ts flush traces on shutdown
├── docs/
│   └── openapi.ts               # OpenAPI 3.1 document built from the validators
├── middlewares/
│   ├── correlation.middleware.ts # Correlation id: reuse a valid incoming one or create one; echo it
│   ├── observability.middleware.ts # Request log line + latency histogram, /metrics handler
│   ├── security.middleware.ts    # helmet headers + CORS allow-list
│   ├── auth.middleware.ts        # Resolves the caller from the Authorization header
│   ├── rate-limit.middleware.ts  # create / api / redirect limiters, per IP or per user (Redis store)
│   └── error.middleware.ts       # body-parser 4xx, AppError, generic 500
├── validators/
│   ├── index.ts                 # Express body/query/params validation middleware
│   ├── url.validator.ts         # Destination URL, short-code, link and stats rules
│   └── account.validator.ts     # Users and API keys
├── shortcode/
│   ├── code-permutation.ts      # Keyed Feistel shuffle: id <-> 7-char code
│   └── id-allocator.ts          # Hands out ids from reserved blocks
├── analytics/
│   ├── user-agent.ts            # Bot / device / browser / OS classification
│   └── click-event.ts           # Click event: build (hashed visitor), encode / decode for the stream
├── safety/
│   ├── url-analysis.ts          # Static checks: private IPs, internal hosts, shorteners, punycode, TLDs
│   └── safe-browsing.ts         # Google Safe Browsing client with verdict cache
├── jobs/
│   ├── rescan.job.ts            # Periodic re-scan, one instance at a time (Redis lock)
│   └── click-worker.ts          # Stream -> MongoDB batches, at-least-once + idempotent
├── views/
│   └── interstitial.ts          # Escaped HTML warning page + its CSP
├── dtos/                        # Data transfer object types
└── utils/
    ├── base62.ts                # toBase62 / fromBase62
    ├── graceful-shutdown.ts     # Drain HTTP, close resources, deadline
    ├── errors/app.error.ts      # Typed HTTP error classes
    └── helpers/request.helpers.ts # AsyncLocalStorage for correlation IDs
```

Outside `src/`:

```
test/                 # unit/, http/, integration/, fakes/
docs/                 # ARCHITECTURE.md, FEATURES.md
deploy/prometheus.yml # Scrape config for the compose observability profile
.github/              # CI workflow, Dependabot
Dockerfile, docker-compose.yml, .env.example
```

---

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start in watch mode with nodemon + tsx |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled server (`node --import ./dist/tracing.js dist/server.js`) |
| `npm run check` | Typecheck + lint + format check + unit tests + build (run before every commit) |
| `npm test` | All tests: unit, HTTP and integration (**integration needs Docker**) |
| `npm run test:unit` | Unit + HTTP tests only (no Docker, ~2 s) |
| `npm run test:integration` | Integration tests against real MongoDB + Redis via Testcontainers |
| `npm run test:watch` | Unit tests in watch mode |
| `npm run test:coverage` | All tests with a V8 coverage report in `coverage/` |
| `npm run typecheck` | `tsc` over `src/` and `test/` (no emit) |
| `npm run lint` / `lint:fix` | ESLint |
| `npm run format` / `format:check` | Prettier |

---

## Testing

Three layers, from fastest to most realistic:

| Layer | Folder | What it covers | Dependencies |
|---|---|---|---|
| Unit | `test/unit/` | base62, code shuffle (uniqueness, reversibility, order hiding), id blocks (concurrency, failures), validators, error classes, env, `UrlService` (aliases, collision recovery, expiry, negative caching), `LinkService` (pagination, update rules, soft delete, concurrent block), URL analysis, Safe Browsing client (fake `fetch`), safety and moderation services, re-scan job, warning page escaping | none |
| HTTP | `test/http/` | The real Express + tRPC app via Supertest: status codes, headers, error mapping, regressions | in-memory fakes (`test/fakes/`) |
| Integration | `test/integration/` | Full create → redirect → click flow, Redis TTLs, the counter and its recovery after a Redis flush, concurrent requests for one alias, `_id` cursor pagination, the guarded update, soft delete, Redis negative cache, MongoDB indexes, domain-block cascade via the `domainKey` index, report de-duplication, legacy cache entries, API keys and ownership, Redis quota keys, the click stream end to end (bots, referrers, countries, stats), redelivered batches stored once, click indexes | Docker (Testcontainers starts MongoDB 8 + Redis 7.4) |

How it works:

- `createApp(deps)` builds the app without connecting to anything, so tests inject in-memory stores, a cache and a fake threat checker.
- The integration project's `globalSetup` starts the containers once per run. A setup file points `MONGO_URI` and `REDIS_*` at them before any app module loads.
- Every bug fixed in the original code has a regression test.
- Coverage from unit and HTTP tests alone is about 74% of lines (the repositories are covered by the integration tests); `server.ts` is excluded.
- Drift tests: the OpenAPI document must list exactly the router's procedures and pass an OpenAPI validator, and `.env.example` must list every variable and pass validation.
- CI runs all of it on every push and pull request (see [Deployment](#deployment)).

---

## Observability

### Logs

One JSON object per line on stdout (what container log collectors expect):

```json
{"timestamp":"2026-12-10T17:19:15.775Z","level":"http","message":"request","correlationId":"7705d3ff-…","traceId":"a6598192d286fad16a736a3d09e6dd62","data":{"method":"POST","path":"/trpc/url.create","route":"/trpc/url.create","status":200,"durationMs":41.3,"bytes":312,"ip":"203.0.113.7","userAgent":"curl/8.5.0"}}
```

- **Request log:** one `http`-level line per request (5xx at `error`), with route, status, duration, size, IP, user agent and user id. Query strings are never logged (tRPC inputs travel there). Probes and `/metrics` aren't logged. Set `LOG_LEVEL=info` to drop request lines.
- **Correlation id:** taken from `X-Correlation-Id` or `X-Request-Id` if it looks like an id (8–64 of `A-Z a-z 0-9 . _ : -`), otherwise a new UUID. Returned in `X-Correlation-Id` and on every log line of the request.
- **Trace id** on every line when tracing is on, so a log line opens straight into the trace.
- Timestamps are ISO 8601 UTC. `LOG_FILES=true` also writes `logs/error.log` and daily-rotated `logs/YYYY-MM-DD-app.log` (14 days).

### Metrics

`GET /metrics` in Prometheus format: never rate limited. With `METRICS_TOKEN` set, Prometheus must send it as a bearer token; without it, the endpoint is open in development and **off in production**.

| Metric | Type | Labels |
|---|---|---|
| `http_request_duration_seconds` | histogram | `method`, `route` (template, e.g. `/:shortUrl`, `/trpc/url.create`, `unmatched`), `status` |
| `links_created_total` | counter | `type` (generated/alias), `owner` (anonymous/user) |
| `redirects_total` | counter | `outcome` (redirect, warning_page, not_found, gone) |
| `link_cache_lookups_total` | counter | `result` (hit, negative_hit, miss, error) |
| `clicks_stored_total` | counter | `kind` (human/bot) |
| `click_stream_backlog` | gauge | events waiting in Redis |
| `click_batch_failures_total`, `clicks_dropped_total`, `click_stream_fallbacks_total` | counter | |
| `rate_limited_requests_total` | counter | `limiter` |
| `process_*`, `nodejs_*` | | CPU, memory, heap, GC, event-loop lag |

Labels never contain user input (a short code or URL would create a time series per value).

Alerts worth having: p99 of `http_request_duration_seconds{route="/:shortUrl"}` above 50 ms; a rising `click_stream_backlog`; any `click_batch_failures_total`; cache hit ratio dropping.

### Traces

OpenTelemetry, off unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set (any OTLP/HTTP backend: Jaeger, Tempo, Honeycomb, Datadog, an OTel Collector). `npm start` and the Docker image preload `dist/tracing.js` with `node --import`, so Express, MongoDB and Redis are instrumented from the first import.

- One trace per request (`POST /trpc/url.create`, `GET /:shortUrl`) with its MongoDB and Redis calls, and one per click-worker batch. Probes, middleware layers and the worker's idle polling are not traced.
- MongoDB spans record the operation and collection, never query values.
- Sampling with the standard variables, e.g. `OTEL_TRACES_SAMPLER=parentbased_traceidratio OTEL_TRACES_SAMPLER_ARG=0.1`.

---

## Deployment

### Docker image

Multi-stage [Dockerfile](Dockerfile): dependencies and the TypeScript build happen in throwaway stages; the final `node:24-alpine` image has only `dist/` and production dependencies.

- Runs as the unprivileged `node` user; files are owned by root, so the process can't modify its own code.
- `node` is PID 1 in exec form and gets `SIGTERM` directly; the app drains and exits (stop grace period ≥ 15 s).
- `HEALTHCHECK` calls `/health`. Orchestrators should use `/health` for liveness and `/ready` for readiness.
- Works with a read-only root filesystem (the compose file enables it, drops all Linux capabilities and sets `no-new-privileges`).

### CI ([.github/workflows/ci.yml](.github/workflows/ci.yml))

On every push to `main` and every pull request:

1. **check:** `npm ci`, typecheck, lint, format check, unit and HTTP tests with coverage, build, `npm audit` (high+ in production dependencies fails).
2. **integration:** the Testcontainers suite against real MongoDB and Redis.
3. **image:** builds the Docker image (with layer cache); on `main` it's pushed to GitHub Container Registry as `ghcr.io/<owner>/<repo>:sha-<commit>` and `:latest`.

Dependabot ([.github/dependabot.yml](.github/dependabot.yml)) opens weekly update PRs for npm packages, GitHub Actions and the base image.

---

## Known issues

Known limits, and what would fix them.

**Short codes**

- `SHORT_CODE_SECRET` must never change. A new secret maps new ids to different codes; existing links keep working, but any new code that hits an existing one costs a retry. There's no rotation procedure.
- Codes are hard to guess, not secret: a code is a capability-style URL, so anything private behind a link still needs its own access control.
- Links created before non-guessable codes were introduced keep their short sequential codes (`/1`, `/2`), which remain enumerable. New codes are always 7 characters, so the two sets never collide.

**Safety**

- Static checks look at the URL, not DNS: a public domain that *resolves* to a private IP is not caught. The shortener never fetches destinations itself, so this is not an SSRF risk here.
- The Safe Browsing **Lookup API** is free for non-commercial use only. A commercial deployment should switch to Google Web Risk (same request shape: one new `ThreatChecker` class).
- No bulk-spam detection (one destination shortened thousands of times); rate limits and quotas are the defence.

**Accounts and limits**

- Anonymous rate limits are per IP: anonymous users behind one NAT share a budget. Users with a key get their own.
- The daily quota fails open: if Redis is down, links are created without being counted. A quota is a business limit, not a security boundary, and the per-minute limits still apply.
- Revoking a key or suspending a user takes effect on the next request; a request already in flight finishes.
- Users can't be deleted, only suspended, and there is no self-service sign-up: accounts are created by an admin.

**Data and analytics**

- Expired and deleted links are kept forever (no TTL index), so codes are never reused. Storage grows with every link ever created, at a few hundred bytes each.
- If Redis is unreachable at the moment a link changes, the cache eviction fails, and when Redis comes back it may serve the old state for up to 24 h. A versioned cache key or a shorter TTL would close this.
- Stats are computed from raw events on each request. Fine up to a few million clicks in the range; beyond that, daily rollups or a columnar store (ClickHouse).
- If the worker crashes between storing a batch and updating the link totals, those clicks are in the stats but missing from `totalClicks` (it can under-count, never double-count).
- Bot detection is a user-agent pattern list: bots that pretend to be a browser are counted as humans.

**Operations**

- While MongoDB is down, uncached links return `500` rather than `503`.
- Single region. Redirects could be served at the edge, but that's not built.
- docker compose runs single-node MongoDB and Redis; production needs a replica set (or Atlas) and a managed Redis.
- If the trace backend is down, spans are dropped (never the requests).
- Vitest 5.1.2 on Windows occasionally fails every suite at startup with `Cannot read properties of undefined (reading 'config')`. It's a test-runner glitch, not a test failure: run again, or delete `node_modules/.vite`.

---

## Further documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): code structure, request flows, data model, short codes, caching, safety, identity, analytics, observability, deployment, limitations and design decisions
- [docs/FEATURES.md](docs/FEATURES.md): every feature in detail, and what isn't built
