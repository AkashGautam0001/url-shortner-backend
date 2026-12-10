# Architecture

How the URL shortener is built, and why.

1. [Overview](#1-overview)
2. [Code structure](#2-code-structure)
3. [Request flows](#3-request-flows)
4. [Data model](#4-data-model)
5. [Short-code generation](#5-short-code-generation)
6. [Caching](#6-caching)
7. [Request pipeline](#7-request-pipeline)
8. [Trust and safety](#8-trust-and-safety)
9. [Link lifecycle](#9-link-lifecycle)
10. [Identity and multi-tenancy](#10-identity-and-multi-tenancy)
11. [Click analytics](#11-click-analytics)
12. [Observability](#12-observability)
13. [Startup, shutdown and deployment](#13-startup-shutdown-and-deployment)
14. [Limitations](#14-limitations)
15. [Scaling further](#15-scaling-further)
16. [Design decisions](#16-design-decisions)

---

## 1. Overview

```mermaid
flowchart LR
    B[Browser] -->|GET /:code| LB[Load balancer]
    C[API client] -->|/trpc, /api/v1| LB
    LB --> APP

    subgraph APP["App instances (Node.js, stateless, N of them)"]
        direction TB
        EDGE[helmet · CORS · auth · rate limits]
        API[tRPC API + redirect handler]
        WK[click worker]
        JOB[re-scan job]
    end

    APP --> R[(Redis<br/>cache · id counter · rate limits<br/>quotas · click stream · locks)]
    APP --> M[(MongoDB<br/>urls · clicks · users · apikeys<br/>blockeddomains · abusereports)]
    APP --> SB[Google Safe Browsing]
    P[Prometheus] -->|scrape /metrics| APP
    APP -->|OTLP traces| T[Jaeger / OTel collector]
```

- **Instances are stateless.** Any number run behind a load balancer; everything shared lives in MongoDB or Redis.
- **MongoDB is the source of truth:** links, click events, users, keys and moderation data.
- **Redis is fast shared state:** the lookup cache, the id counter, rate-limit and quota counters, the click stream and a job lock. Losing it degrades the service but never loses links (see §13).
- **Background work runs in the same process:** each instance runs a click worker (instances share the load through a consumer group) and the re-scan job (one instance per tick through a lock). Either can be switched off per instance to run them separately.

---

## 2. Code structure

Requests flow downward through these layers:

| Layer | Location | Responsibility | Must not |
|---|---|---|---|
| Routers | `src/routers/` | Map paths and procedures to controllers; procedure builders for auth and scopes | Contain business logic |
| Controllers | `src/controllers/` | Read the transport (input, caller, headers), call services, shape responses | Access the database or cache |
| Services | `src/services/` | Business rules: create, resolve, update, moderate, authenticate, analyse | Know about HTTP or tRPC |
| Repositories | `src/repositories/` | MongoDB and Redis access | Contain business rules |
| Models | `src/models/` | Mongoose schemas and indexes | Contain logic |
| Domain modules | `src/shortcode/`, `src/safety/`, `src/analytics/`, `src/views/` | Pure logic: code permutation, URL analysis, user-agent parsing, HTML rendering | Do I/O (except the Safe Browsing client) |
| Jobs | `src/jobs/` | Click worker, re-scan job | Be started by anything but `server.ts` |
| Config, observability | `src/config/`, `src/observability/` | Env, clients, logger, metrics | Import from upper layers |

**Dependency injection.** Services receive their collaborators through the constructor and depend on small interfaces they define (`UrlStore`, `UrlCache`, `ThreatChecker`, `ClickSource`, `DailyQuota`, …), not on Mongoose or node-redis. [server.ts](../src/server.ts) is the only **composition root**: it connects to the databases, builds the repositories and services, starts the background jobs and registers everything for shutdown.

**The app is built by a factory.** [app.ts](../src/app.ts) exports `createApp(deps)`, which performs no I/O. Tests build the same app with in-memory fakes ([test/fakes/in-memory.ts](../test/fakes/in-memory.ts)) and drive it with Supertest. Repositories return plain records, never Mongoose documents, so persistence details don't leak upward.

**Two API styles.**

- **tRPC (`/trpc`)** is the API: typed end to end for TypeScript clients (the router type is exported as `AppRouter`), and plain HTTP + JSON for everyone else, documented as OpenAPI.
- **Express routes** where tRPC doesn't fit: `GET /:code` (browsers need a real `302` with `Location`), the probes, `/metrics`, the docs, and `/api/v1/ping`.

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

    C->>T: POST /trpc/url.create { originalUrl, alias?, expiresAt? }
    T->>T: Zod validation, rate limits, auth
    T->>S: create(input, owner)
    S->>S: safety.assess(): static checks, blocklist, Safe Browsing
    alt blocked
        S-->>C: 400 "This URL can't be shortened: <reasons>"
    end
    S->>R: quota INCR (keyed callers only)
    alt alias given
        S->>M: insert { shortUrl: alias, ... }
        Note over S,M: duplicate key → 409
    else generated code
        opt local block of ids used up
            S->>R: INCRBY counter 100
            R-->>S: 200 (this instance now owns ids 101–200)
        end
        S->>S: shuffle(125, secret) → "xHyGJZL"
        S->>M: insert { shortUrl: "xHyGJZL", seq: 125, domain, status, ownerId }
        Note over S,M: duplicate key → resync counter, next id (max 5 tries)
    end
    S->>R: SET url:xHyGJZL {u, s, r, e} EX 86400
    S-->>C: 200 { shortUrl, fullUrl, status, warnings, ... }
```

### 3.2 Redirect

```mermaid
sequenceDiagram
    autonumber
    participant B as Browser
    participant H as redirect handler
    participant S as UrlService
    participant R as Redis
    participant M as MongoDB

    B->>H: GET /xHyGJZL
    H->>H: code format check (no lookup for /favicon.ico)
    H->>S: resolve("xHyGJZL")
    S->>R: GET url:xHyGJZL
    alt cache hit
        R-->>S: { originalUrl, status, expiresAt, disabled }
    else cached miss ("-")
        S-->>B: 404 (MongoDB not touched)
    else not cached
        S->>M: findOne { shortUrl, deletedAt: absent }
        alt no document
            S->>R: SET url:xHyGJZL "-" EX 60
            S-->>B: 404
        end
        S->>R: SET url:xHyGJZL {u, s, r, e, d} EX 86400
    end
    alt blocked / disabled / expired
        S-->>B: 410 LINK_BLOCKED / LINK_DISABLED / LINK_EXPIRED
    end
    alt flagged and no ?confirm=1
        H-->>B: 200 warning page (strict CSP)
    else active, or flagged with ?confirm=1
        H-)R: XADD clicks:stream (not awaited; skipped for prefetch and HEAD)
        H-->>B: 302 Location: originalUrl
    end
```

- Blocked is checked before disabled and expired, so an abusive link always says it was blocked.
- The click is appended to a Redis Stream and not awaited: the redirect never waits for a write (see §11). `url.getOriginalUrl` never records clicks.

---

## 4. Data model

### MongoDB: `urls`

[url.model.ts](../src/models/url.model.ts)

| Field | Type | Notes |
|---|---|---|
| `shortUrl` | String, unique | The code or alias |
| `originalUrl` | String | The destination |
| `clicks` | Number | All-time human clicks, updated by the click worker |
| `domain` | String | Normalised destination host, e.g. `login.evil.com` |
| `domainKey` | String | `domain` with labels reversed, e.g. `com.evil.login` (see §8) |
| `status` | `active` \| `flagged` \| `blocked` | Redirect, warning page, or `410` |
| `statusReason` | String | Why it was flagged or blocked |
| `lastScannedAt` | Date | Last Safe Browsing check; unset = never scanned (re-scanned first) |
| `seq` | Number | Counter id behind a generated code; absent for aliases. Used to rebuild the counter. |
| `expiresAt` | Date | After this the link answers `410`. No TTL index (see §9). |
| `disabled` | Boolean | Owner's on/off switch, separate from the moderation `status` |
| `deletedAt` | Date | Soft delete: the link answers `404`, the document and its code stay |
| `ownerId` | ObjectId → `users` | Creator; absent for anonymous links |
| `createdAt`, `updatedAt` | Date | Timestamps |

Indexes:

- `{ shortUrl: 1 }` unique: the redirect lookup
- `{ ownerId: 1, _id: -1 }` sparse: a user's links, newest first
- `{ status: 1, _id: -1 }`, `{ domainKey: 1, _id: -1 }`: filtered listing, newest first; domain blocks (prefix scan)
- `{ status: 1, lastScannedAt: 1 }`: the re-scan job's "least recently scanned" query
- `{ seq: -1 }` sparse: the highest id in one index read, for counter recovery

### MongoDB: `clicks`

[click.model.ts](../src/models/click.model.ts). One document per redirect.

| Field | Type | Notes |
|---|---|---|
| `_id` | String | The Redis Stream entry id, so a redelivered event is stored once |
| `shortUrl` | String | The link |
| `ts` | Date | When the redirect happened |
| `bot` | Boolean | Crawler or link preview: stored, not counted as a human click |
| `device`, `browser`, `os` | String | From the user agent (the user agent itself is not stored) |
| `referrer` | String? | Referrer host only |
| `country` | String? | ISO code from the CDN header |
| `visitor` | String | HMAC(day, IP, user agent), 16 hex: daily unique visitors without storing IPs |

Indexes: `{ shortUrl: 1, ts: 1 }` (stats for one link over a range), `{ ts: 1 }` with a 400-day TTL (retention).

### MongoDB: `users` and `apikeys`

[account.model.ts](../src/models/account.model.ts)

| Collection | Fields | Indexes |
|---|---|---|
| `users` | `email` (lowercased), `name?`, `role` (user/admin), `status` (active/suspended), `linksPerDay?`, timestamps | `{ email: 1 }` unique |
| `apikeys` | `userId`, `lookupId` (12 hex), `keyHash` (SHA-256 hex), `name`, `scopes[]`, `lastUsedAt?`, `revokedAt?`, `createdAt` | `{ lookupId: 1 }` unique (authentication), `{ userId: 1, createdAt: -1 }` (listing) |

### MongoDB: `blockeddomains` and `abusereports`

[moderation.model.ts](../src/models/moderation.model.ts)

| Collection | Fields | Indexes |
|---|---|---|
| `blockeddomains` | `domain`, `reason`, `createdAt` | `{ domain: 1 }` unique |
| `abusereports` | `shortUrl`, `reason` (phishing/malware/spam/other), `details?`, `reporterHash`, `status` (open/resolved), `createdAt` | `{ shortUrl: 1, reporterHash: 1 }` unique (one report per reporter), `{ status: 1, createdAt: -1 }` |

### Redis keys

| Key | Type | TTL | Purpose |
|---|---|---|---|
| `counter` (`REDIS_COUNTER_KEY`) | integer | none | Highest id reserved by any instance (`INCRBY` per block) |
| `url:{code}` | JSON `{ u, s, r, e, d }` | 24 h | Destination, status, reason, expiry and disabled flag: everything a redirect needs |
| `url:{code}` | `-` | 60 s | Negative cache: this code doesn't exist |
| `sb:{sha256(url)}` | JSON array of threat types | 1 h (threat) / 5 min (clean) | Safe Browsing verdict cache |
| `rl:{limiter}:{ip}` / `rl:{limiter}:user:{id}` | integer | 60 s | Rate-limit counters |
| `quota:links:{userId}:{YYYY-MM-DD}` | integer | 48 h | Links the user created that UTC day (`INCR` + `EXPIRE NX` in one `MULTI`) |
| `clicks:stream` | stream | capped at `CLICK_STREAM_MAX_LENGTH`; entries deleted once stored | Click events waiting for the worker; consumer group `click-workers` |
| `lock:rescan` | string | interval − 1 s | One instance runs each re-scan tick |

---

## 5. Short-code generation

```
id   = next id from this instance's block     // block = Redis INCRBY counter ID_BLOCK_SIZE
code = base62(shuffle(id, SHORT_CODE_SECRET)) // always 7 chars
```

Code: [src/shortcode/](../src/shortcode/).

**Why a counter, not a random code or a hash?** A counter never collides, so there is no "generate, check, retry" loop and no birthday problem as the table fills. A hash of the URL collides at scale and makes the same URL always give the same code, which breaks per-link stats and ownership. A random code needs a uniqueness check per create.

**Why shuffle it?** Plain `base62(id)` gives `1`, `2`, `3`: anyone can enumerate every link, and the count reveals business volume. `shuffle` is a keyed **permutation** of `[0, 62^7)`:

- an 8-round **Feistel network** over 42-bit values (two 21-bit halves), with `HMAC-SHA256(secret, round:half)` as the round function. A Feistel network is invertible whatever the round function is, so it is a bijection: distinct ids give distinct codes, guaranteed.
- 2^42 is larger than 62^7, so results outside the range are fed through again (**cycle walking**) until they land inside. That keeps it a permutation of exactly 62^7 values; it takes 1.25 passes on average.
- Codes are left-padded to 7 characters: 62^7 ≈ 3.5 trillion links.

Without the secret, codes for ids 1, 2, 3 look unrelated. It hides order; it doesn't protect content: codes are hard-to-guess URLs, not access control.

| Alternative | Why not |
|---|---|
| Sqids / Hashids | Obfuscation only (their docs say so); with the alphabet, codes decode to ids |
| Shuffled alphabet + base62 | Still sequential in the last characters |
| Random code + uniqueness check | Retries grow as the table fills; one round trip per attempt |
| UUID / long random | Not short |

**Block allocation.** Each instance reserves `ID_BLOCK_SIZE` ids with one `INCRBY` and hands them out from memory, so 99 of 100 creates don't touch Redis. Concurrent requests share one in-flight reservation. Ids are not in creation order across instances, and a restart skips the rest of a block; neither matters, since codes are shuffled and the space is huge.

**Counter recovery.** If Redis loses the counter (flush, failover without persistence), it would restart at 1 and re-issue ids that already have links. Two safeguards:

1. Every generated link stores `seq`. At startup the service raises the counter to `max(seq)` with a Lua script that only ever raises it (atomic, so it can't race with another instance's `INCRBY`).
2. If a generated code is taken anyway (Redis reset while running, or an alias that took that exact code), the insert fails on the unique index; the service resyncs the counter, drops its local block and tries the next id, up to 5 times, then returns a retryable `503`.

**Reserved codes.** `health`, `ready`, `metrics`, `api`, `trpc`, `admin` and `docs` are valid base62, so a route would shadow a link with that code. Aliases can't use them (in any case) and generated ids that map to them are skipped.

**Custom aliases** are inserted as the code directly and use no id. The unique index on `shortUrl` settles races: of two concurrent requests for one alias, exactly one succeeds and the other gets `409`.

---

## 6. Caching

- **Pattern:** cache-aside (read-through on miss, write on create).
- **Value:** `url:{code}` = `{ u: originalUrl, s: status, r: reason, e: expiresAt, d: disabled }`, TTL 24 h. Everything a redirect decides on is cached; otherwise every redirect would need MongoDB to know whether to warn, refuse or redirect. Expiry is checked against the cached timestamp, so a cached link still expires on time.
- **Invalidation:** every change (update, disable, delete, report threshold, admin action, domain block, re-scan) deletes the key, so the next redirect reloads from MongoDB. Deletion is best effort; if Redis is unreachable at that moment and comes back later, it can serve the old entry until its TTL. A versioned key or a shorter TTL would close that gap.
- **Negative caching:** a lookup that finds nothing stores `-` for 60 s, so bots probing random codes and mistyped or deleted links cost one Redis read instead of a MongoDB query. 60 s is short because a code that doesn't exist now may be created soon; creating a link overwrites the entry anyway.
- **Failure:** cache errors are logged and treated as misses. Redirects keep working from MongoDB.

---

## 7. Request pipeline

Order in [app.ts](../src/app.ts), each step for a reason:

```mermaid
flowchart LR
    TP[trust proxy<br/>real client IP] --> H[helmet<br/>security headers] --> P{path}
    P -->|/health /ready| PR[probes]
    P -->|/metrics| M[metrics<br/>bearer token]
    P -->|other| C[correlation id] --> O[request observer<br/>log line + histogram]
    O --> D["/openapi.json, /docs"]
    O --> T["/trpc: CORS → auth → api limit → create limit → tRPC<br/>(no batching, 10 KB body)"]
    O --> R["/api: CORS → auth → api limit → express.json 10 KB → routes"]
    O --> G["GET /:code: redirect limit → handler"]
    T & R & G --> NF[JSON 404] --> E[error handlers<br/>parser 4xx → AppError → 500]
```

- **trust proxy first,** so `req.ip` (the rate-limit key) is the real client. The hop count comes from `TRUST_PROXY`, never "trust all", which would let clients spoof `X-Forwarded-For`.
- **Probes and `/metrics` before everything else:** they are polled constantly, so they are never rate limited, logged or traced.
- **Authentication before rate limits,** so a keyed request counts against its user's budget, not its IP. It costs one indexed read per keyed request.
- **Rate limits before parsing,** so a flood is rejected before any work. Anonymous limits are per IP with IPv6 grouped by /56; keyed requests per user. The store is Redis (shared across instances) and fails open.
- **tRPC batching is off,** otherwise `POST /trpc/url.create,url.create,…?batch=1` would create many links for one rate-limit hit.
- **Body parsing per surface:** tRPC parses its own body (`maxBodySize`) and returns tRPC-shaped errors; `express.json` runs only for `/api`. Parser errors become `400`/`413` with fixed messages, because parser messages can echo request content.

### Errors

- [app.error.ts](../src/utils/errors/app.error.ts) defines typed errors (400, 401, 403, 404, 409, 410, 429, 500, 501, 503) that extend `AppError` and carry `statusCode` and `code`.
- Express: `appErrorHandler` renders them as `{ success: false, code, message }`; `genericErrorHandler` logs anything else and returns a generic `500`, so internal details never leak. Express 5 forwards rejected promises from async handlers.
- tRPC: an `errorMapper` middleware on every procedure ([context.ts](../src/routers/trpc/context.ts)) maps `AppError` to the matching tRPC code and replaces unknown errors with a generic `INTERNAL_SERVER_ERROR`.

### Validation

- tRPC procedures declare Zod `.input()` schemas; REST routes use the validators in [validators/index.ts](../src/validators/index.ts). Both return `400` with field-level issues only.
- Destination URL, short-code and alias rules live in [url.validator.ts](../src/validators/url.validator.ts).

---

## 8. Trust and safety

```mermaid
flowchart LR
    C[url.create / links.update] --> V[Zod validation<br/>http/https, no credentials]
    V --> SA[Static analysis<br/>no I/O]
    SA -->|private IP, internal host,<br/>other shortener| X[400 refused]
    SA --> BL[Admin blocklist<br/>domain + parents]
    BL -->|hit| X
    BL --> SB[Safe Browsing<br/>cached in Redis]
    SB -->|threat| X
    SB -->|API down: fail open,<br/>lastScannedAt unset| F
    SB --> F{flag reasons?}
    F -->|punycode, bad TLD, raw IP| FL[flagged]
    F -->|none| AC[active]
```

**Order: cheapest first.** Static analysis is pure CPU, the blocklist is one indexed query, and Safe Browsing is a network call (2 s timeout, cached). An early rejection skips the later steps.

**Static analysis** ([url-analysis.ts](../src/safety/url-analysis.ts)):

- The WHATWG URL parser already normalises tricks like `http://2130706433/`, `http://0x7f.1/` and `http://127.1/` to `127.0.0.1`, so the check runs on the parsed host.
- IPs are checked against a `net.BlockList` of non-public ranges. IPv4-mapped IPv6 (`::ffff:7f00:1`) is unpacked first.
- A trailing dot (`evil.com.`) is stripped before comparison: it resolves to the same host and would otherwise bypass suffix checks.
- Only the URL is inspected, not DNS. The service never fetches the destination (the visitor's browser does), so DNS rebinding is not an SSRF risk here.

**Domain blocks and `domainKey`.** Blocking `evil.com` must find links on `evil.com` and every subdomain. A suffix regex (`/\.evil\.com$/`) can't use an index. Storing the domain reversed (`com.evil.login`) turns it into a prefix query, `^com\.evil\.`, which MongoDB answers with a range scan on `{ domainKey: 1 }`. The `\.` after the prefix keeps `notevil.com` (`com.notevil`) out. At create time the lookup goes the other way: the host's suffixes (`login.evil.com`, `evil.com`, `com`) are checked with one `$in` query.

**Link status:**

| Status | Set by | Redirect |
|---|---|---|
| `active` | default | `302` |
| `flagged` | static heuristics, `REPORTS_TO_FLAG` distinct reports, or an admin | `200` warning page; `?confirm=1` → `302` |
| `blocked` | an admin (link or domain), or the re-scan finding a threat | `410`, destination hidden |

**Warning page** ([interstitial.ts](../src/views/interstitial.ts)). The destination and reasons are attacker-controlled, so every value is HTML-escaped. The page has its own CSP: `default-src 'none'` (no scripts at all) and `frame-ancestors 'none'` (no clickjacking of the Continue link). The destination is shown as text, not a link. "Continue" goes back through `/:code?confirm=1`, so the click is counted and a link blocked in the meantime is still refused.

**Abuse reports.** `url.report` is public and rate limited. The reporter's IP is stored as `HMAC-SHA256(IP_HASH_SECRET, ip)`: a plain hash of an IPv4 address can be reversed by trying all 2³² addresses, a keyed one can't without the secret. A unique index on `{ shortUrl, reporterHash }` makes repeat reports no-ops. At the threshold an active link becomes flagged, never blocked: a group of people (or one person with several IPs) must not be able to take down a legitimate link. Blocking stays a human decision.

**Re-scan job** ([rescan.job.ts](../src/jobs/rescan.job.ts)). A destination that was clean at creation can be compromised later. Every `RESCAN_INTERVAL_MS` each instance tries `SET lock:rescan <id> NX PX (interval − 1 s)`. The winner takes the 500 least recently scanned non-blocked links (never-scanned first), sends them to Safe Browsing in one request, blocks the hits and stamps `lastScannedAt`. If the winner dies, the lock expires and another instance takes the next tick: no leader election, no extra infrastructure.

**Admin API.** `admin.*` accepts an admin user's key, or the bootstrap `ADMIN_API_TOKEN` (hashed and compared with `timingSafeEqual`, so timing doesn't leak it). Every call is logged with the actor.

---

## 9. Link lifecycle

```mermaid
stateDiagram-v2
    [*] --> live: url.create
    live --> live: links.update (destination re-checked)
    live --> disabled: disabled = true
    disabled --> live: disabled = false
    live --> expired: expiresAt passes
    expired --> live: expiresAt moved or cleared
    live --> deleted: links.delete
    disabled --> deleted
    expired --> deleted
    deleted --> [*]: never (code stays reserved)
```

The moderation `status` is independent of these states and wins over them: a blocked link answers `LINK_BLOCKED` whatever else is true. Owners control `disabled`; only moderators control `status`, so an owner can never undo a block.

**Why no TTL index.** MongoDB could delete expired documents automatically. It isn't used: deleting the document frees its `shortUrl`, and someone could register the same alias and receive the traffic of every copy that was printed, emailed or posted. Expired and deleted links stay as tombstones, at a few hundred bytes each.

**Updates and bait-and-switch.** Changing the destination is the riskiest operation a shortener offers: create a clean link, wait until it's shared widely, then point it at a phishing page. So a new destination goes through the full safety pipeline, unsafe destinations are refused, and the status can only get stricter; only a moderator lowers it.

**Optimistic concurrency.** An update reads the link, computes the new status, then writes. A moderator could block the link in between, and a blind `$set` would overwrite the block. The write is conditional instead: `findOneAndUpdate({ shortUrl, status: <status read>, deletedAt: absent }, …)`. If nothing matches, the service returns `409` and the client retries against the new state. No locks, one round trip.

**Keyset pagination.** `links.list` sorts by `_id` descending (ObjectIds start with a timestamp, so that is creation order); the cursor is the last `_id` of the page, base64url-encoded so clients treat it as opaque, and the next page is `_id < cursor`.

- Offset pagination (`skip(n)`) reads and discards `n` documents, so deep pages are slow, and rows shift when links are inserted between requests.
- A keyset seek costs the same on every page and is stable under inserts.
- Each filter has a compound index ending in `_id: -1`, so MongoDB filters and sorts from the index.
- Fetching `limit + 1` rows tells whether there is a next page without a `count()`.

---

## 10. Identity and multi-tenancy

```mermaid
sequenceDiagram
    participant C as Client
    participant M as auth middleware
    participant DB as MongoDB
    participant L as rate limiters
    participant T as tRPC procedure
    C->>M: Authorization: Bearer ush_<lookupId>_<secret>
    M->>DB: apikeys.findOne({ lookupId })
    M->>M: sha256(key) == keyHash? (constant time)<br/>revoked? user active?
    M->>L: res.locals.auth = { user, scopes }
    L->>L: count under user:<id>
    L->>T: ctx.auth
    T->>T: scope check → ctx.actor = { userId, isAdmin }
    T->>DB: query with { ownerId: userId }
```

**Callers.** The middleware turns the `Authorization` header into `anonymous` (no header), `admin-token`, `user` (a valid key) or `invalid`. `invalid` is rejected on every procedure, never treated as anonymous: a client with a broken key should find out, not silently lose access to its links.

**Keys.** `ush_` + 12-hex lookup id + `_` + 256-bit base64url secret.

- The lookup id makes authentication one unique-index read.
- Only the SHA-256 is stored, so a database leak exposes no usable keys. A fast hash is fine because the secret has 256 bits of entropy; bcrypt exists to slow down guessing of low-entropy passwords and would add ~100 ms to every call.
- The comparison is constant-time. The `ush_` prefix makes keys recognisable to secret scanners.
- `lastUsedAt` is updated at most once a minute per key, fire-and-forget, so authentication doesn't add a write per request.

**Authorization.** Four procedure builders in [context.ts](../src/routers/trpc/context.ts):

| Builder | Who | Used by |
|---|---|---|
| `publicProcedure` | anyone (but not an invalid key) | `url.*` |
| `authedProcedure(scope)` | a user with the scope, or the admin token | `links.*` |
| `userProcedure(scope)` | a user's key with the scope | `account.*` |
| `adminProcedure` | the admin token or an admin user; every call is logged | `admin.*` |

**Ownership is enforced in the query.** `LinkService` turns the actor into an `ownerId` filter (none for admins) that the repository adds to every read and write. Another user's link is simply not found, so the API answers `404`, never `403`, and can't be used to discover which codes exist.

**Limits per user.**

- Per-minute rate limits key on `user:<id>` for keyed requests: all of a user's keys share one budget (more keys don't buy more throughput), and a user behind a shared NAT isn't throttled by strangers.
- A daily link quota in Redis, one counter per user per UTC day. It is consumed after the safety check and given back if the insert fails. If Redis is down it fails open; the per-minute limits still cap the damage.

**Bootstrap.** There is no sign-up. An operator uses `ADMIN_API_TOKEN` to create the first admin user, then works with that user's key and can unset the token.

---

## 11. Click analytics

```mermaid
flowchart LR
    R[redirect handler] -- "XADD (not awaited)" --> S[(Redis Stream<br/>clicks:stream)]
    R -. "Redis down: $inc clicks" .-> U
    S -- "XREADGROUP<br/>group click-workers" --> W1[worker, instance 1]
    S --> W2[worker, instance N]
    W1 & W2 -- "upsert by stream id" --> C[(clicks)]
    W1 & W2 -- "$inc new human clicks" --> U[(urls.clicks)]
    W1 & W2 -- "XACK + XDEL" --> S
    A[links.stats] -- "$facet over { shortUrl, ts }" --> C
```

**Why a stream.** Redirects are the hot path (far more frequent than creates). Writing to MongoDB on each one puts a database write in the latency path. `XADD` is one O(1) Redis command, and the worker turns thousands of clicks into one `bulkWrite`. A Redis Stream rather than a list because it has consumer groups (workers share the load, each event goes to one), a pending list (unacknowledged events survive a crash) and `XAUTOCLAIM` (take over a dead consumer's events). Kafka would do the same at much larger scale, at the cost of another system to run.

**Delivery guarantees.** At-least-once from the stream: an entry is acknowledged only after it is stored, so a crash means redelivery, not loss (except past the length cap). Exactly-once in the result: the entry id is the document `_id`, written with an upsert-if-absent, and only newly inserted events increment `urls.clicks`, so a redelivered batch changes nothing. The one gap: a crash between storing events and the `$inc` loses that batch's increment (under-count, never double count). A transaction would close it, at a cost per batch.

**Back-pressure.** If the workers stop, the stream grows. `XADD … MAXLEN ~ N` caps it; past the cap the oldest events are dropped. That trades completeness for Redis memory, which is the right call: analytics must never take down redirects. Processed entries are deleted, so the stream normally holds only the backlog (exported as the `click_stream_backlog` metric).

**Blocking reads.** The worker blocks on `XREADGROUP BLOCK 2000` on a dedicated Redis connection; on the shared client a blocked command would stall every cache lookup behind it. The 2 s block also bounds how long shutdown waits for the worker.

**What counts.** User-agent patterns mark crawlers and link-preview fetchers as bots (stored with `bot: true`, shown as `botClicks`). Prefetch/prerender (`Sec-Purpose`) and `HEAD` requests are not recorded. The visitor hash includes the UTC day, so "unique visitors" is the sum of daily uniques and nobody can be tracked across days.

**Stats.** Computed on request from raw events: one aggregation whose `$match` uses `{ shortUrl, ts }`, then `$facet` for the counts, daily series and top-10 breakdowns. The service fills missing days with zeros. This holds up to millions of events per link and range; past that, see §15.

---

## 12. Observability

### Correlation ids

[correlation.middleware.ts](../src/middlewares/correlation.middleware.ts) reuses an incoming `x-correlation-id` (or `x-request-id`, which load balancers add) when it matches `^[A-Za-z0-9._:-]{8,64}$`, and otherwise generates a UUID; the pattern stops log injection and oversized ids. It echoes the id in `X-Correlation-Id`, sets it as the `correlation.id` span attribute, and runs the rest of the request inside `AsyncLocalStorage`, so every log line of the request carries it without passing it around.

The correlation id works without tracing and can come from the caller (support tickets, client logs). The trace id links spans across services. Both are on every log line.

### Logs

[logger.config.ts](../src/config/logger.config.ts) writes one JSON line per event to stdout: `timestamp` (ISO, UTC), `level`, `message`, `correlationId`, `traceId`, `data`. The platform collects and ships stdout; rotating files under `logs/` are opt-in (`LOG_FILES=true`) for runs outside containers.

[observability.middleware.ts](../src/middlewares/observability.middleware.ts) logs one line per request when the response finishes: method, path **without the query string** (tRPC inputs travel there and can carry personal data), route template, status, duration, bytes, IP, user agent and user id. 5xx are logged at `error`, the rest at `http`. The `finish` listener is bound with `AsyncResource.bind`, because event-emitter callbacks otherwise run outside the request's async context and would lose its correlation id.

### Metrics

[metrics.ts](../src/observability/metrics.ts) holds one prom-client registry served at `/metrics`:

| Metric | Labels | Use |
|---|---|---|
| `http_request_duration_seconds` (histogram) | method, route, status | Rate, errors and latency per route |
| `links_created_total` | type (generated/alias), owner (user/anonymous) | Creation rate, abuse signal |
| `redirects_total` | outcome (redirect, warning_page, not_found, gone) | Redirect health |
| `link_cache_lookups_total` | result (hit, negative_hit, miss, error) | Cache hit ratio |
| `clicks_stored_total`, `clicks_dropped_total`, `click_batch_failures_total`, `click_stream_fallbacks_total` | kind / reason | Analytics pipeline health |
| `click_stream_backlog` (gauge) | | Worker lag (`XLEN`, read at scrape time) |
| `rate_limited_requests_total` | limiter | Abuse, or limits sized wrong |
| Node defaults | | Event-loop lag, heap, GC |

**Cardinality.** The `route` label is the route template (`/:shortUrl`, `/trpc/url.create`), never the raw path, or every short code would create a series. tRPC paths are checked against the router's procedure names; anything unknown (scanners, typos) is `unmatched`. No user ids or keys as labels.

**Access.** `/metrics` needs `Authorization: Bearer $METRICS_TOKEN` when the token is set (constant-time compare) and is disabled in production without one: it reveals traffic and internals.

### Tracing

[tracing.ts](../src/tracing.ts) starts the OpenTelemetry NodeSDK only when an OTLP endpoint is configured, so local runs and tests pay nothing. It is preloaded with `node --import ./dist/tracing.js`: ES module imports are resolved before any application code runs, so the instrumentation hook must be registered first or Express, MongoDB and Redis are never patched.

- Instrumented: HTTP (tRPC spans renamed to the procedure, e.g. `POST /trpc/url.create`), Express routes (not each middleware), MongoDB and Redis, and a `click-worker batch` span.
- Noise removed: probes and `/metrics` aren't traced, and MongoDB/Redis spans need a parent, so the worker's idle polling creates nothing.
- Sampling uses the standard `OTEL_TRACES_SAMPLER` variables. The exporter is flushed last during shutdown.

### API documentation

[openapi.ts](../src/docs/openapi.ts) builds an OpenAPI 3.1 document from the same Zod schemas the procedures validate with (`z.toJSONSchema`). It describes how tRPC is called over plain HTTP: queries as `GET ?input=<json>`, mutations as `POST` with a JSON body, results in a `{ result: { data } }` envelope, plus the redirect, probes and metrics. Tests validate it against the OpenAPI schema and fail if a router procedure is missing from it, so docs can't drift from the API.

---

## 13. Startup, shutdown and deployment

### Startup (fail fast)

```mermaid
flowchart LR
    A[Validate env<br/>config/env.ts] -->|invalid| X[exit 1]
    A --> B[Connect MongoDB<br/>5 s server selection] -->|fails| X
    B --> C[Connect Redis<br/>5 retries, backoff] -->|fails| Y[close MongoDB, exit 1]
    C --> D[Recover id counter<br/>start worker and re-scan job] --> E[createApp, listen]
```

- **Config** is parsed by a Zod schema on import. Every problem is reported at once and secret values are never printed. `MONGO_URI`, `REDIS_PASSWORD`, `BASE_URL`, `SHORT_CODE_SECRET` and `IP_HASH_SECRET` must be set explicitly in production.
- The server only listens after both databases are connected. A broken instance exits with code 1, so the orchestrator restarts it rather than sending it traffic.
- `keepAliveTimeout` is 65 s, longer than a typical load balancer's 60 s idle timeout, so the load balancer never reuses a socket the app has just closed (a classic cause of random 502s).

### Runtime resilience

| Dependency down | Behaviour |
|---|---|
| Redis | Commands fail immediately (`disableOfflineQueue`) instead of piling up in memory. Redirects fall back to MongoDB and count clicks there directly. Creates continue from the reserved id block, then return a retryable `503`. Rate limits and quotas fail open. The client reconnects forever with exponential backoff and jitter (capped at 5 s). |
| MongoDB | Mongoose buffers queries for at most 2 s instead of 10 s, so requests fail fast. Cached redirects keep working. `/ready` returns `503`. |
| Safe Browsing | Creates are allowed unscanned; the re-scan job checks them later. |

### Probes

| Probe | Checks | Fails when | Used by |
|---|---|---|---|
| `GET /health` (liveness) | only that the process responds | never (while alive) | restart decisions |
| `GET /ready` (readiness) | MongoDB (critical), Redis (optional), 1 s timeout each | MongoDB down, or shutting down | load-balancer routing |

- **Liveness never checks dependencies:** a database outage would otherwise make the orchestrator restart every healthy instance in a loop.
- **Readiness fails only on critical dependencies:** all instances share Redis, so failing on Redis would remove every instance at once and turn a degraded service into an outage. Redis down is reported as `degraded` with status 200.

### Graceful shutdown

On `SIGTERM` / `SIGINT` ([graceful-shutdown.ts](../src/utils/graceful-shutdown.ts)):

1. `/ready` starts returning `503`.
2. Wait `SHUTDOWN_DELAY_MS`, so the load balancer deregisters the instance.
3. `server.close()`: stop accepting connections, close idle keep-alive sockets, let in-flight requests finish.
4. Close, in order: the re-scan job (waits for a running tick), the click worker (finishes its batch), MongoDB, Redis, the trace exporter (flushes pending spans). One failure doesn't stop the next.
5. Exit 0, or 1 if anything failed.

A hard deadline (`SHUTDOWN_TIMEOUT_MS`) force-closes remaining sockets and exits 1. Repeated signals are ignored. `unhandledRejection` and `uncaughtException` log the error and run the same shutdown with exit code 1, because after an unexpected error the process state can't be trusted.

### Deployment

- **Image** ([Dockerfile](../Dockerfile)): multi-stage. Dependencies install with `npm ci --ignore-scripts` (a dependency's install script can't run in the build) and TypeScript compiles in throwaway stages; the final `node:24-alpine` image holds only `dist/` and production dependencies. Files are owned by root and the process runs as `node`, so it can't modify its own code. `CMD` is in exec form, so Node is PID 1 and receives `SIGTERM` directly. A `HEALTHCHECK` calls `/health`.
- **Compose** ([docker-compose.yml](../docker-compose.yml)): the app, MongoDB and Redis (password protected, not published to the host). The app container has a read-only root filesystem, a `tmpfs` `/tmp`, all Linux capabilities dropped and `no-new-privileges`. The `observability` profile adds Jaeger and Prometheus ([deploy/prometheus.yml](../deploy/prometheus.yml)).
- **CI** ([.github/workflows/ci.yml](../.github/workflows/ci.yml)): typecheck, lint, format, unit and HTTP tests with coverage, build and a production dependency audit; then the integration tests against real MongoDB and Redis; then the image, pushed to GitHub Container Registry from `main` only. The token is read-only by default and stale runs are cancelled. Dependabot opens weekly updates for npm, Actions and the base image.

---

## 14. Limitations

| Area | Limitation | Impact / fix |
|---|---|---|
| Reliability | Link creation needs Redis (the counter) | Creates return `503` during a Redis outage once the instance's block is used up |
| Reliability | Compose runs single-node MongoDB and Redis | Fine for development; production needs a replica set and managed Redis |
| Security | Static checks don't resolve DNS; one reputation provider | A brand-new phishing domain passes until it is listed, then the re-scan blocks it |
| Security | `ADMIN_API_TOKEN` is a shared secret | Calls made with it are logged as `admin-token`, not a person; use admin users day to day |
| Security | Authentication reads MongoDB on every keyed request | One indexed read; a short Redis cache of key → user would remove it, at the cost of revocation lag |
| Security | Anonymous creation is limited per IP only | Spammers can rotate IPs; set `ANONYMOUS_LINKS=false` to require keys |
| Consistency | Cache eviction is best effort | If Redis misses an eviction, it can serve a stale entry for up to 24 h |
| Performance | Stats aggregate raw events per request | Slow for links with tens of millions of clicks in the range |
| Analytics | Bot detection by user-agent patterns | Bots posing as browsers are counted |
| Ops | Single region | Redirect latency depends on distance to the region |
| Ops | Trace export is best effort | If the collector is down, spans are dropped; requests, logs and metrics are unaffected |

---

## 15. Scaling further

What would change for a public, high-traffic deployment:

```mermaid
flowchart TB
    U[Users] --> CDN[CDN / edge<br/>hot redirects cached at the edge]
    CDN --> LB[Load balancer]
    LB --> API[API instances]
    LB --> RD[Redirect instances]
    API & RD --> RC[(Redis Cluster)]
    API & RD --> MDB[(MongoDB replica set<br/>sharded on shortUrl)]
    RC -->|stream| W[Dedicated click workers]
    W --> CH[(ClickHouse<br/>or daily rollups)]
```

1. **Split redirects from the API.** Redirects are cheap, read-only and far more frequent; separate deployments scale and fail independently. The code already supports it: the worker and re-scan job are per-instance switches.
2. **Edge caching.** Short-lived edge caching of hot redirects removes most origin traffic, at the cost of slower takedowns and fewer counted clicks.
3. **Analytics storage.** Daily rollups written by the worker (one document per link per day), or a columnar store such as ClickHouse, once raw aggregation gets slow.
4. **Data tier.** MongoDB replica set (sharded on `shortUrl` when one primary can't keep up) and Redis Cluster or a managed Redis with persistence.
5. **Multi-region.** Read replicas and a regional cache per region; creates can stay in one region, since they are rare.

---

## 16. Design decisions

| Decision | Choice | Reason |
|---|---|---|
| Source of truth | MongoDB | Flexible documents, TTL indexes for click retention, aggregation for stats |
| Cache and counter | Redis | Atomic `INCRBY`, sub-millisecond reads; also rate limits, quotas, streams and locks |
| API style | tRPC plus minimal REST | End-to-end types for TS clients, OpenAPI for the rest; REST only where HTTP semantics matter (redirects) |
| ID scheme | Counter + keyed Feistel shuffle + base62 | No collisions by construction, fixed 7-character codes, not enumerable, no lookups or retries |
| ID allocation | Blocks of `ID_BLOCK_SIZE` per instance | One Redis call per 100 creates; survives short Redis outages |
| Redirect status | `302` | Browsers don't cache it, so every click reaches the server and is counted; `301` only if analytics aren't needed |
| Reputation | Google Safe Browsing behind a `ThreatChecker` interface | Free and the industry default; commercial use needs Web Risk, which is one new class |
| Reputation outage | Fail open, re-scan later | A third-party outage must not stop link creation |
| Reports | Auto-flag at N distinct reporters, never auto-block | Reports are cheap to fake; a warning page is reversible, a takedown isn't |
| Subdomain blocks | Reversed `domainKey` + prefix query | Uses a normal index; a suffix regex scans the whole collection |
| Expired / deleted links | Tombstones, no TTL index | Codes are never reused, so nobody inherits traffic from old shared links |
| Concurrent edits | Conditional write on the status read | A moderator's block can't be overwritten; no locks |
| Pagination | Keyset on `_id`, opaque cursor | Constant cost per page, stable under inserts |
| Authentication | API keys (lookup id + SHA-256), no passwords | An API product; keys are scoped and revocable per integration; a fast hash is safe for 256-bit secrets |
| Not-owned links | `404`, not `403` | Doesn't reveal that a code exists or who owns it |
| Rate-limit identity | Per user with a key, per IP otherwise | One budget per customer, however many keys or IPs they use |
| Daily quota | Redis counter per user per UTC day, fail open | A business limit, not a security boundary; never worth an outage |
| Click capture | Redis Stream + consumer-group worker | Redirects never wait for a write; batches cut database writes; crash-safe via the pending list |
| Click storage | Raw events, `_id` = stream id, upsert-if-absent | Redelivery can't double count; any breakdown can be computed later |
| Unique visitors | Daily-rotating HMAC of IP + user agent | Counts uniques without storing IPs or tracking people across days |
| Validation | Zod | One schema is the runtime check, the TS type and the OpenAPI schema |
| Logging | JSON to stdout with correlation and trace ids | Easy to parse; the platform owns shipping and rotation |
| Metrics | Prometheus pull, route-template labels, bearer token | Standard and cheap; bounded cardinality; not public in production |
| Tracing | OpenTelemetry, preloaded with `--import`, off without an endpoint | Vendor neutral; ESM needs the hook before imports; zero cost when unused |
| Container | Multi-stage, `node:24-alpine`, non-root, read-only | Small image without build tools; limits damage from a compromise |
