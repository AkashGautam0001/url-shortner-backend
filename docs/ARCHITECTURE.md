# Architecture

This document explains how the URL shortener is designed today and where it is heading.

- [1. Overview](#1-overview)
- [2. Layered design](#2-layered-design)
- [3. Request flows](#3-request-flows)
- [4. Data model](#4-data-model)
- [5. Short-code generation](#5-short-code-generation)
- [6. Caching strategy](#6-caching-strategy)
- [7. Cross-cutting concerns](#7-cross-cutting-concerns)
- [8. Startup and shutdown](#8-startup-and-shutdown)
- [9. Current limitations](#9-current-limitations)
- [10. Target architecture](#target-architecture)
- [11. Design decisions](#11-design-decisions)

---

## 1. Overview

```mermaid
flowchart TB
    subgraph Clients
        B[Browser / end user]
        A[API client / frontend]
    end

    subgraph App["Node.js process (Express 5)"]
        MW[Middleware<br/>json, urlencoded, correlation ID]
        T["/trpc<br/>tRPC router"]
        RD["/:shortCode<br/>redirect handler"]
        V1["/api/v1<br/>REST router"]
        EH[Error handlers]
        SVC[UrlService]
        UR[UrlRepository]
        CR[CacheRepository]
    end

    R[(Redis)]
    M[(MongoDB)]

    A --> MW --> T --> SVC
    B --> MW --> RD --> SVC
    A --> MW --> V1
    SVC --> UR --> M
    SVC --> CR --> R
    T -.errors.-> EH
    RD -.errors.-> EH
```

The service is a single stateless Node.js process. All persistent state lives in **MongoDB**, which is the source of truth for link mappings and click counts. **Redis** has two jobs: it is a lookup cache, and it holds the global ID counter.

---

## 2. Layered design

Requests flow strictly downward through these layers:

| Layer | Location | Responsibility | Must not |
|---|---|---|---|
| **Routers** | `src/routers/` | Map paths and procedures to controllers | Contain logic |
| **Controllers** | `src/controllers/` | Validate input (Zod), call services, shape transport responses and errors | Access the DB or cache directly |
| **Services** | `src/services/` | Business rules: create link, resolve link, count clicks | Know about HTTP or tRPC |
| **Repositories** | `src/repositories/` | Data access for MongoDB (`UrlRepository`) and Redis (`CacheRepository`) | Contain business rules |
| **Models** | `src/models/` | Mongoose schemas and indexes | Contain logic |
| **Config** | `src/config/` | Env, DB/Redis clients, logger | Import from upper layers |
| **Utils** | `src/utils/` | Pure helpers (base62, error types, AsyncLocalStorage) | Have side effects |

Dependencies are passed into the service through its constructor:

```ts
const urlService = new UrlService(new UrlRepository(), new CacheRepository());
```

This keeps `UrlService` testable: tests can pass fake repositories in its place.

### Two API styles

- **tRPC (`/trpc`)** is the primary API for programmatic clients. It gives end-to-end types to TypeScript frontends.
- **Plain Express routes** are used where tRPC doesn't fit:
  - `GET /:shortCode`, because browsers need a real HTTP `302` with a `Location` header
  - `/api/v1/*`, for utility REST endpoints

---

## 3. Request flows

### 3.1 Create a short URL

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant T as tRPC url.create
    participant S as UrlService
    participant R as Redis
    participant M as MongoDB

    C->>T: POST /trpc/url.create { originalUrl }
    T->>T: Zod validate (url)
    T->>S: createShortUrl(originalUrl)
    S->>R: INCR counter
    R-->>S: nextId (e.g. 125)
    S->>S: toBase62(125) → "21"
    S->>M: insert { originalUrl, shortUrl: "21" }
    S->>R: SET url:21 originalUrl EX 6400
    S-->>T: { id, shortUrl, fullUrl, ... }
    T-->>C: 200 result.data
```

### 3.2 Redirect

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant H as redirectUrl handler
    participant S as UrlService
    participant R as Redis
    participant M as MongoDB

    B->>H: GET /21
    H->>S: getOriginalUrl("21")
    S->>R: GET url:21
    alt cache hit
        R-->>S: originalUrl
    else cache miss
        R-->>S: null
        S->>M: findOne { shortUrl: "21" }
        M-->>S: doc
        S->>R: SET url:21 originalUrl EX 6400
    end
    S->>M: $inc clicks
    S-->>H: { originalUrl }
    H->>S: incrementClicks("21")
    S->>M: $inc clicks
    H-->>B: 302 Location: originalUrl
```

> ⚠️ Clicks are currently incremented twice per redirect (steps in `getOriginalUrl` *and* in the handler). See [Current limitations](#9-current-limitations).

---

## 4. Data model

### MongoDB: `urls` collection

Defined in [src/models/url.model.ts](../src/models/url.model.ts).

| Field | Type | Notes |
|---|---|---|
| `_id` | ObjectId | Primary key |
| `originalUrl` | String, required | The long URL |
| `shortUrl` | String, required, unique | Base62 short code |
| `clicks` | Number, default `0` | Total redirect count |
| `createdAt` | Date | Added by `timestamps: true` |
| `updatedAt` | Date | Added by `timestamps: true` |

Indexes:

- `{ shortUrl: 1 }` unique: the redirect lookup. It is declared three times today and should be declared once.
- `{ createdAt: -1 }`: newest-first listing

### Redis keys

| Key | Type | TTL | Purpose |
|---|---|---|---|
| `counter` (`REDIS_COUNTER_KEY`) | integer | none | Global monotonic ID for short codes |
| `url:{shortCode}` | string | 6400 s | Cached `originalUrl` for fast redirects |

---

## 5. Short-code generation

```
id   = Redis INCR counter          // 1, 2, 3, ...
code = toBase62(id)                // alphabet 0-9 a-z A-Z
```

| Code length | Max IDs |
|---|---|
| 1 | 62 |
| 4 | ~14.7 million |
| 6 | ~56.8 billion |
| 7 | ~3.5 trillion |

**Why a counter, not a hash?** A counter never collides while it survives, and Redis `INCR` is atomic, so several app instances can share it safely.

**Trade-offs today:**

- Codes are sequential, so anyone can enumerate every link.
- If Redis loses the counter (no persistence, flush, failover), it restarts at 1. That produces duplicate codes and failed inserts.

The plan to fix both is in [Target architecture](#target-architecture).

---

## 6. Caching strategy

- **Pattern:** cache-aside (read-through on miss, write on create).
- **Key:** `url:{shortCode}`, value = `originalUrl`, TTL 6400 s.
- **Consistency:** links can't be changed today, so a stale cache is not a risk yet. Once update and delete exist, the service must call `deleteUrlMapping` whenever a link changes.
- **Not cached yet:** "not found" results, so each request for an unknown code hits MongoDB.

---

## 7. Cross-cutting concerns

### Correlation IDs

[correlation.middleware.ts](../src/middlewares/correlation.middleware.ts) generates a UUID per request and runs the rest of the request inside `AsyncLocalStorage`. The logger reads that ID through `getCorreclationId()`, so every log line from one request shares the same `correlationId`.

### Logging

[logger.config.ts](../src/config/logger.config.ts) writes JSON lines with Winston to:

- console
- `logs/error.log`
- `logs/app.log`
- daily-rotated `logs/%DATE%-app.log` (20 MB per file, kept 14 days)

### Errors

- [app.error.ts](../src/utils/errors/app.error.ts) defines typed HTTP errors (400, 401, 403, 404, 409, 429, 500, 501).
- `appErrorHandler` turns them into `{ success: false, message }` responses, and `genericErrorHandler` returns a fallback `500`.
- Express 5 automatically passes rejected promises from async handlers to these handlers.
- tRPC errors are handled by tRPC itself, not by the Express error handlers.

### Validation

- tRPC procedures declare Zod `.input()` schemas.
- REST routes use `validateRequestBody(schema)` from [validators/index.ts](../src/validators/index.ts).

---

## 8. Startup and shutdown

Current startup order (in [server.ts](../src/server.ts)):

1. Load env and build `serverConfig`
2. Register middleware and routes
3. `app.listen(PORT)`
4. Inside the listen callback: `connectDB()`, then `initRedis()`

Shutdown: on `SIGINT` or `SIGTERM` the server closes Redis and calls `process.exit(0)`.

Target order: validate env → connect MongoDB and Redis (exit on failure) → `listen` → on signal, stop accepting connections → wait for in-flight requests → close MongoDB and Redis → exit.

---

## 9. Current limitations

| Area | Limitation | Impact |
|---|---|---|
| Correctness | Clicks are double-counted, and lookups also count | Wrong analytics |
| Correctness | Unknown code → `500` | Wrong status, noisy alerts |
| Reliability | Server starts before DBs connect, and failures aren't fatal | Serves errors while "healthy" |
| Reliability | Counter is lost if Redis resets | Duplicate codes, failed creates |
| Security | Any URL scheme allowed | Possible `javascript:` / `data:` redirects |
| Security | Sequential codes | Every link can be enumerated |
| Security | No rate limit, auth or security headers | Abuse, spam, scraping |
| Performance | Synchronous Mongo write on every redirect | Redirect latency tied to DB writes |
| Routing | `/:shortCode` catches `/favicon.ico` etc. | Wasted DB and cache lookups |
| Ops | No health checks, metrics, tests, Docker or CI | Hard to deploy and operate |

---

## Target architecture

```mermaid
flowchart TB
    U[Users] --> CDN[CDN / edge cache<br/>for hot redirects]
    CDN --> LB[Load balancer]
    LB --> A1[App instance 1]
    LB --> A2[App instance N]

    subgraph App instance
        direction TB
        SEC[helmet · CORS · rate limit · auth]
        API[tRPC + REST API]
        RED[Redirect handler]
    end

    A1 & A2 --> RC[(Redis<br/>cache · rate limits · click stream)]
    A1 & A2 --> MDB[(MongoDB replica set<br/>urls · users · api_keys · clicks)]

    RC -->|XREADGROUP| W[Analytics worker]
    W -->|bulkWrite| MDB

    A1 & A2 --> OBS[Prometheus metrics<br/>OpenTelemetry traces<br/>JSON logs]
```

Key changes:

1. **Fast redirect path.** A redirect only reads the cache (with a Mongo fallback), pushes a click event to a Redis Stream and responds. No synchronous DB write.
2. **Analytics worker.** It consumes the click stream in batches and writes `clicks` events (timestamp, referrer, user agent, country) and the aggregate counters.
3. **Robust IDs.**
   - Each instance reserves an ID range (e.g. `INCRBY counter 1000`), and on startup the counter is seeded from MongoDB's highest ID.
   - IDs are encoded with **Sqids** or a salted encoding, so codes can't be guessed.
   - Custom aliases are checked against a reserved-word list.
4. **Link lifecycle.** `expiresAt` with a Mongo TTL index, a `status` field, owner references, and cache invalidation whenever a link changes. Unknown codes are cached briefly.
5. **Identity.** Users and hashed API keys. The tRPC context resolves the caller, and a `protectedProcedure` guards management endpoints.
6. **Edge protections.** helmet, CORS allow-list, `trust proxy`, rate limits backed by Redis, and an `http`/`https` URL allow-list.
7. **URL safety pipeline.**
   - On create: validation, then domain blocklist and heuristics, then a Google Safe Browsing lookup (verdict cached in Redis).
   - Each link has a status of `active`, `flagged` or `blocked`. Flagged links show a warning interstitial page, and blocked links return `451`.
   - A scheduled job re-scans destinations, and an abuse-report endpoint feeds an admin review queue.
8. **Operability.**
   - `/health` (liveness) and `/ready` (Mongo and Redis ping)
   - Prometheus `/metrics` and OpenTelemetry tracing
   - Graceful shutdown
   - Docker image and CI pipeline

### Planned data model additions

```text
users      { _id, email, name, createdAt }
api_keys   { _id, userId, keyHash, prefix, scopes[], lastUsedAt, revokedAt }
urls       { ..., ownerId, customAlias?, expiresAt?, status: active|flagged|blocked, deletedAt? }
blocked_domains { _id, domain, reason, source, createdAt }
abuse_reports   { _id, shortUrl, reason, reporterIpHash, status, createdAt }
clicks     { _id, shortUrl, ts, referrer, userAgent, country, ipHash }  // time-series collection
```

---

## 11. Design decisions

| Decision | Choice | Reason |
|---|---|---|
| Source of truth | MongoDB | Flexible documents, easy TTL indexes, time-series collections for clicks |
| Cache and counter | Redis | Atomic `INCR`, sub-millisecond reads, also usable for rate limiting and streams |
| API style | tRPC plus minimal REST | End-to-end types for TS clients. REST only where HTTP semantics matter (redirects) |
| ID scheme | Counter + base62 | No collisions, short codes, no hashing cost |
| Redirect status | `302` (temporary) | Browsers don't cache it, so every click reaches the server and gets counted. Switch to `301` only if analytics are not needed |
| Validation | Zod | One schema serves as both the runtime check and the TS type |
| Logging | Winston JSON with correlation ID | Easy to parse in log tools, and logs from one request can be traced together |
