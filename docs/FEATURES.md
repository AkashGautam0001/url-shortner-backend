# Features

Legend: ✅ implemented · ⚠️ implemented with known issues · 🗓 planned

- [Current features](#current-features)
- [Planned features](#planned-features)
- [Feature matrix](#feature-matrix)

---

## Current features

### 1. Create short URLs ✅

- **Endpoint:** tRPC mutation `url.create`
- **Input:** `{ originalUrl: string }`, validated as a URL with Zod.
- **How it works:** gets the next ID from the Redis counter, base62-encodes it, saves the link in MongoDB and warms the Redis cache.
- **Returns:** `id`, `shortUrl` (the code), `originalUrl`, `fullUrl` (`BASE_URL/code`), `createdAt`, `updatedAt`.

```bash
curl -X POST http://localhost:3001/trpc/url.create \
  -H "Content-Type: application/json" \
  -d '{"originalUrl":"https://example.com"}'
```

### 2. Redirect ⚠️

- **Endpoint:** `GET /:shortCode`
- Sends a `302` redirect to the original URL.
- Reads Redis first, then falls back to MongoDB and fills the cache.
- **Known issues:**
  - Clicks are counted twice.
  - An unknown code returns `500` instead of `404`.
  - The route also matches paths like `/favicon.ico`.

### 3. Resolve a short code ⚠️

- **Endpoint:** tRPC query `url.getOriginalUrl`
- **Input:** `{ shortUrl: string }`
- **Returns:** `{ originalUrl, shortUrl }`
- **Known issue:** it increments the click counter even though it is only a lookup.

### 4. Click counting ⚠️

- `clicks` field on each link, incremented with MongoDB `$inc`.
- **Known issues:**
  - Clicks are double-counted per redirect.
  - The write is synchronous, on the request's critical path.

### 5. Redis caching ✅

- Cache-aside on `url:{code}` with a 6400 s TTL.
- The cache is warmed when a link is created and filled on a cache miss.

### 6. Distributed ID generation ✅

- Atomic Redis `INCR` on `REDIS_COUNTER_KEY`, so several app instances can share it.
- Base62 encoding (`0-9a-zA-Z`): 6 characters cover ~56.8 billion links.

### 7. Request correlation IDs ✅

- A UUID per request, stored in `AsyncLocalStorage` and included in every log line.

### 8. Structured logging ✅

- JSON logs to the console, `logs/error.log`, `logs/app.log` and daily-rotated files (20 MB, kept 14 days).

### 9. Typed error model ✅

- `BadRequestError`, `UnauthorizedError`, `ForbiddenError`, `NotFoundError`, `ConflictError`, `TooManyRequestsError`, `InternalServerError`, `NotImplementedError`.
- Rendered by the Express error middleware as `{ success: false, message }`.

### 10. Ping endpoint ⚠️

- `GET /api/v1/ping` → `{ message: "pong" }`.
- **Known issue:** it validates a request body, so a plain GET returns `400`.

---

## Planned features

Grouped by the commit in the roadmap that delivers them.

### Commit 1: Correctness fixes 🗓

- Exactly one click per redirect, and none on lookups.
- `404` for unknown codes, with error classes that extend `Error`.
- Proper tRPC error codes (`NOT_FOUND`, `BAD_REQUEST`, …), and internal error messages never leak.
- Short codes are format-checked before any lookup, so `/favicon.ico` never reaches Redis or MongoDB.
- Strict URL validation: `http`/`https` only, at most 2048 characters, no embedded credentials (`https://bank.com@evil.com`), no links to the shortener itself.

### Commit 2: Test and lint baseline 🗓

- Vitest unit tests (base62, validators, `UrlService` with fake repositories).
- Supertest integration tests for create → redirect → lookup.
- ESLint, Prettier and a `typecheck` script.
- Regression tests for every commit 1 bug.

### Commit 3: Reliable startup and health checks 🗓

- Zod-validated env. The app refuses to start with bad config.
- Connect to MongoDB and Redis before listening, and exit if a connection fails.
- Graceful shutdown: drain HTTP connections, then close MongoDB and Redis.
- `GET /health` (liveness) and `GET /ready` (dependency checks).

### Commit 4: Edge security 🗓

- `helmet` security headers, CORS allow-list, `trust proxy`, body size limits.
- Rate limiting backed by Redis: strict on create, looser on redirects.
- Request bodies are not logged.

### Commit 5: Malicious and spam URL protection 🗓

Shorteners are a favourite tool for phishing and malware because they hide the real destination. Layered defence:

1. **Validation** (from commit 1): scheme allow-list, embedded credentials rejected, length cap.
2. **Static checks at create time:**
   - destination domain blocklist (configurable, plus public feeds such as URLhaus or PhishTank)
   - raw IP-address hosts and private/loopback ranges rejected
   - punycode/homograph domains (`xn--`) flagged
   - other shorteners rejected (no redirect chains that hide the destination)
   - suspicious TLDs scored
3. **Reputation check:** Google Safe Browsing (Lookup / Update API). The verdict is cached in Redis per domain.
4. **Link status:** `active` → `flagged` → `blocked`. A flagged link shows a **warning interstitial page** instead of redirecting. A blocked link returns `451` or `410`.
5. **Re-scan:** destinations are periodically re-checked, because a link that was clean at creation can turn bad later.
6. **Abuse reports:** a public `POST /report` endpoint plus admin actions to block a link or a whole domain.
7. **Spam throttles:** per-IP and per-key creation limits, plus detection of the same destination being shortened in bulk.

### Commit 6: Better short codes 🗓

- Non-guessable codes (Sqids or a salted encoding of the counter).
- The counter is seeded from MongoDB on startup. Instances reserve ID ranges, so Redis isn't called on every create.
- **Custom aliases** (`launch-2027`), checked against reserved words and duplicates.
- A duplicate-key error becomes `409 Conflict` (or a retry), never `500`.

### Commit 7: Link management 🗓

- **Expiration:** an `expiresAt` field and a MongoDB TTL index. Expired links return `410 Gone`.
- **Disable / enable**, **update** the destination (with cache invalidation) and **soft delete**.
- **List** links with cursor-based pagination and filtering.
- Unknown codes cached briefly ("negative caching").

### Commit 8: Authentication and multi-tenancy 🗓

- User accounts and API keys: only a hash and a prefix are stored, with scopes, revocation and a last-used time.
- Links are owned by users, and only owners can manage them.
- Per-key quotas (links per day, requests per minute).
- `protectedProcedure` in tRPC, resolved from the request context.

### Commit 9: Analytics 🗓

- Non-blocking click capture: the redirect pushes the event to a Redis Stream and responds immediately.
- A background worker writes events to MongoDB in batches.
- Per-click data: timestamp, referrer, user agent (device, browser, OS), country, hashed IP.
- Bot and link-preview filtering (Slackbot, WhatsApp and similar crawlers are not counted as human clicks).
- Stats API: total and unique clicks, time series, top referrers, countries and devices.

### Commit 10: Operability 🗓

- Request logging, error serialization, and correlation IDs taken from and returned in `x-correlation-id`.
- Prometheus `/metrics` and OpenTelemetry tracing.
- Multi-stage Dockerfile that runs as a non-root user, plus docker-compose with app, MongoDB and Redis.
- GitHub Actions: lint → typecheck → test → build → image.
- `.env.example`, OpenAPI spec and Swagger UI.

### Later / nice to have 🗓

- QR code for every link.
- Custom domains per user or organization.
- Bulk create (CSV upload).
- Link preview pages (an interstitial that shows the destination before redirecting).
- VirusTotal / ML-based phishing classifier on top of Safe Browsing.
- Password-protected links.
- UTM parameter builder.
- Webhooks for link events.
- Admin dashboard UI (the abuse-report API comes in commit 5).
- Team workspaces, roles, SSO (SAML/OIDC) and audit logs.
- GDPR tooling: data export, deletion and IP anonymisation settings.
- Geo/device targeting (different destinations per country or OS) and deep links to mobile apps.

---

## Feature matrix

| Capability | Now | After roadmap |
|---|---|---|
| Shorten URL | ✅ | ✅ |
| Redirect | ⚠️ | ✅ (fast path, async analytics) |
| Click count | ⚠️ | ✅ |
| Detailed analytics | — | ✅ |
| Custom alias | — | ✅ |
| Expiry | — | ✅ |
| Update / delete / list | — | ✅ |
| Auth / API keys | — | ✅ |
| Rate limiting | — | ✅ |
| Malicious / spam URL protection | — | ✅ |
| Bot-filtered click counts | — | ✅ |
| Security headers / CORS | — | ✅ |
| Non-guessable codes | — | ✅ |
| Health / readiness | — | ✅ |
| Metrics / tracing | — | ✅ |
| Tests / CI | — | ✅ |
| Docker | — | ✅ |
