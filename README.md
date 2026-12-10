# URL Shortener Backend

A URL shortener service built with **Express 5**, **TypeScript**, **tRPC**, **MongoDB** and **Redis**.

It turns long URLs into short base62 codes (e.g. `http://localhost:3001/3D7`), redirects visitors to the original URL and counts clicks per link.

> **Status:** early stage, not yet production-ready. See [Known issues](#known-issues) and the [Roadmap](#roadmap).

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
- [Logging](#logging)
- [Known issues](#known-issues)
- [Roadmap](#roadmap)
- [Further documentation](#further-documentation)

---

## Features

| Feature | Status |
|---|---|
| Create a short URL from a long URL | ✅ |
| Redirect `/:shortCode` → original URL | ✅ |
| Click counting per link | ✅ (see known issues) |
| Redis read-through cache for lookups | ✅ |
| Redis-backed global counter for ID generation | ✅ |
| Type-safe API via tRPC | ✅ |
| Request correlation IDs in every log line | ✅ |
| Structured JSON logs with daily file rotation | ✅ |
| Health checks, rate limiting, auth, link expiry, analytics | 🗓 Planned |

Full list with details: [docs/FEATURES.md](docs/FEATURES.md).

---

## Tech stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 20+ (ESM) |
| Language | TypeScript 5 |
| HTTP framework | Express 5 |
| RPC layer | tRPC v11 (`@trpc/server` Express adapter) |
| Validation | Zod 4 |
| Primary database | MongoDB via Mongoose 9 |
| Cache / counter | Redis via `redis` v5 client |
| Logging | Winston + winston-daily-rotate-file |
| Dev tooling | nodemon + tsx |

---

## Architecture at a glance

```mermaid
flowchart LR
    C[Client] -->|POST /trpc/url.create| E[Express app]
    C -->|GET /:shortCode| E
    E --> CTRL[url.controller]
    CTRL --> SVC[UrlService]
    SVC --> CR[CacheRepository]
    SVC --> UR[UrlRepository]
    CR --> R[(Redis<br/>counter + url:* cache)]
    UR --> M[(MongoDB<br/>urls collection)]
```

1. **Create:** Redis `INCR` gives the next numeric ID. The ID is base62-encoded into the short code, the mapping is saved in MongoDB and the cache is warmed in Redis.
2. **Redirect:** the short code is looked up in Redis first. On a cache miss the service falls back to MongoDB and fills the cache. The click count is incremented and the client gets a `302` redirect.

Full design notes, sequence diagrams and the target architecture: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

---

## Getting started

### Prerequisites

- Node.js **20+** and npm
- MongoDB **6+** (local or Atlas)
- Redis **6+** (local or managed)

Quick way to run the dependencies locally with Docker:

```bash
docker run -d --name url-mongo -p 27017:27017 mongo:7
docker run -d --name url-redis -p 6379:6379 redis:7 redis-server --requirepass password
```

### Install and run

```bash
git clone <your-repo-url> url-shortner-backend
cd url-shortner-backend
npm install

# create your env file (see Configuration below)
touch .env

# development (auto-reload)
npm run dev

# production build
npm run build
npm start
```

The server listens on `http://localhost:3001` by default.

Smoke test:

```bash
# create a short URL
curl -X POST http://localhost:3001/trpc/url.create \
  -H "Content-Type: application/json" \
  -d '{"originalUrl":"https://example.com/some/very/long/path"}'

# follow the redirect (replace 1 with the returned shortUrl)
curl -i http://localhost:3001/1
```

---

## Configuration

Configuration is read from environment variables (a `.env` file is loaded with `dotenv`). It lives in [src/config/index.ts](src/config/index.ts).

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3001` | HTTP port. **Must be set**: `app.listen` currently reads `process.env.PORT` directly. |
| `MONGO_URI` | `mongodb://localhost:27017/url-shortner` | MongoDB connection string |
| `REDIS_HOST` | `localhost` | Redis host |
| `REDIS_PORT` | `6379` | Redis port |
| `REDIS_USERNAME` | `default` | Redis ACL username |
| `REDIS_PASSWORD` | `password` | Redis password. **Always set this outside local dev.** |
| `REDIS_COUNTER_KEY` | `counter` | Redis key used for the global ID counter |
| `BASE_URL` | `http://localhost:3001` | Public base URL used to build `fullUrl` in responses |

Example `.env`:

```dotenv
PORT=3001
MONGO_URI=mongodb://localhost:27017/url-shortner
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_USERNAME=default
REDIS_PASSWORD=password
REDIS_COUNTER_KEY=counter
BASE_URL=http://localhost:3001
```

> ⚠️ Never commit `.env`. It is already in `.gitignore`.

---

## API reference

The service exposes three surfaces:

| Surface | Base path | Purpose |
|---|---|---|
| tRPC | `/trpc` | Main API: create and look up links |
| Redirect | `/:shortCode` | Public redirect endpoint |
| REST v1 | `/api/v1` | Utility endpoints (`/ping`) |

### `url.create` (tRPC mutation)

Create a short URL.

```http
POST /trpc/url.create
Content-Type: application/json

{ "originalUrl": "https://example.com/some/very/long/path" }
```

Response `200`:

```json
{
  "result": {
    "data": {
      "id": "6650f0c2a1b2c3d4e5f60718",
      "shortUrl": "1",
      "originalUrl": "https://example.com/some/very/long/path",
      "fullUrl": "http://localhost:3001/1",
      "createdAt": "2026-12-10T10:00:00.000Z",
      "updatedAt": "2026-12-10T10:00:00.000Z"
    }
  }
}
```

Validation: `originalUrl` must be a valid URL (Zod `url()`).

### `url.getOriginalUrl` (tRPC query)

Look up the original URL for a short code.

```http
GET /trpc/url.getOriginalUrl?input={"shortUrl":"1"}
```

(URL-encode the `input` parameter in real requests.)

Response `200`:

```json
{ "result": { "data": { "originalUrl": "https://example.com/...", "shortUrl": "1" } } }
```

> Note: this query currently also increments the click counter (see known issues).

### `GET /:shortCode` (redirect)

```http
GET /1
→ 302 Found
  Location: https://example.com/some/very/long/path
```

### `GET /api/v1/ping`

Health-style ping. Returns `{ "message": "pong" }`. It currently validates a JSON body `{ "message": string }`, so a plain GET without that body returns `400`.

### Using the typed tRPC client

Frontends in TypeScript can import the router type for end-to-end type safety:

```ts
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import type { trpcRouter } from "url-shortner-backend/src/routers/trpc/index";

const client = createTRPCClient<typeof trpcRouter>({
  links: [httpBatchLink({ url: "http://localhost:3001/trpc" })],
});

const link = await client.url.create.mutate({ originalUrl: "https://example.com" });
```

---

## Project structure

```
src/
├── server.ts                    # App bootstrap: middleware, routes, startup, shutdown
├── config/
│   ├── index.ts                 # Env loading + typed serverConfig
│   ├── db.config.ts             # MongoDB connection
│   ├── redis.ts                 # Redis client + init/close
│   └── logger.config.ts         # Winston logger (console + rotating files)
├── routers/
│   ├── trpc/
│   │   ├── context.ts           # initTRPC, router, publicProcedure
│   │   ├── index.ts             # Root tRPC router
│   │   └── url.ts               # url.* procedures
│   └── v1/
│       ├── index.router.ts      # /api/v1 router
│       └── ping.router.ts       # /api/v1/ping
├── controllers/
│   ├── url.controller.ts        # tRPC procedures + Express redirect handler
│   └── ping.controller.ts
├── services/
│   └── url.service.ts           # Business logic: create, resolve, count clicks
├── repositories/
│   ├── url.repository.ts        # MongoDB access (Url model)
│   └── cache.repository.ts      # Redis access (counter + url:* mappings)
├── models/
│   └── url.model.ts             # Mongoose schema for urls
├── middlewares/
│   ├── correlation.middleware.ts # Attaches a correlation ID per request
│   └── error.middleware.ts       # AppError + generic error handlers
├── validators/                  # Zod request validators for REST routes
├── dtos/                        # Data transfer object types
└── utils/
    ├── base62.ts                # toBase62 / fromBase62
    ├── errors/app.error.ts      # Typed HTTP error classes
    └── helpers/request.helpers.ts # AsyncLocalStorage for correlation IDs
```

---

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start in watch mode with nodemon + tsx |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled server from `dist/server.js` |

---

## Logging

- Every log line is JSON with `level`, `message`, `timestamp`, `correlationId` and `data`.
- A new UUID correlation ID is generated per request and kept in `AsyncLocalStorage`, so logs from one request can be grouped.
- Log destinations:
  - console
  - `logs/error.log` (errors only)
  - `logs/app.log`
  - `logs/YYYY-MM-DD-app.log` (rotated daily, 20 MB max per file, kept 14 days)

---

## Known issues

These are tracked and will be fixed by the roadmap below:

- Each redirect increments `clicks` more than once, and lookups via `url.getOriginalUrl` also count as clicks.
- An unknown short code returns `500` instead of `404`.
- Error classes don't extend `Error` (no stack traces), and tRPC errors are always mapped to `500`.
- The server starts listening before MongoDB and Redis are connected, and connection failures are not fatal.
- Short codes are sequential (guessable). If Redis loses the counter, codes repeat and create requests fail.
- URL validation accepts non-HTTP schemes (`javascript:`, `data:`), which allows unsafe redirects.
- `/:shortCode` catches every single-segment path (e.g. `/favicon.ico`).
- No rate limiting, authentication, security headers or tests yet.

---

## Roadmap

| # | Commit | Theme |
|---|---|---|
| 1 | `fix: correct redirect flow, click counting, error handling and URL validation` | Correctness |
| 2 | `test: add vitest, supertest, eslint and regression tests` | Quality gate |
| 3 | `feat(config): env validation, fail-fast startup, graceful shutdown, health checks` | Reliability |
| 4 | `feat(security): helmet, cors, trust proxy, body limits, redis rate limiting` | Edge security |
| 5 | `feat(safety): malicious and spam URL protection` (blocklists, Safe Browsing, heuristics, abuse reports, quarantine) | Trust & safety |
| 6 | `feat(shortcode): non-guessable codes, counter recovery, custom aliases` | ID generation |
| 7 | `feat(links): expiry, update/delete, paginated listing, negative caching` | Link lifecycle |
| 8 | `feat(auth): users, API keys, ownership, quotas` | Multi-tenancy |
| 9 | `perf(analytics): async click pipeline, bot filtering, stats API` | Analytics |
| 10 | `chore(ops): metrics, tracing, request logs, Docker, CI, OpenAPI` | Operability |

Details per item: [docs/FEATURES.md](docs/FEATURES.md#planned-features) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#target-architecture).

---

## Further documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): layers, data model, request flows, caching, ID generation, target architecture
- [docs/FEATURES.md](docs/FEATURES.md): current and planned features in detail
