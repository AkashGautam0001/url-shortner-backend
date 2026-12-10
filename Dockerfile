# syntax=docker/dockerfile:1.7

# Multi-stage build: compilers and dev dependencies never reach the final image.
ARG NODE_IMAGE=node:24-alpine

# --- 1. All dependencies (needed to compile) ---
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: no third-party install scripts run during the build.
RUN --mount=type=cache,target=/root/.npm npm ci --ignore-scripts

# --- 2. Compile TypeScript ---
FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# --- 3. Production dependencies only ---
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts

# --- 4. Runtime ---
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=3001
WORKDIR /app
# Files stay owned by root and the app runs as "node": a compromised process
# can't rewrite its own code or dependencies.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# The app drains connections on SIGTERM (see graceful-shutdown.ts).
STOPSIGNAL SIGTERM
# Exec form: node is PID 1 and receives SIGTERM directly (no shell in between).
# --import loads tracing before the app; it does nothing unless OTEL_EXPORTER_OTLP_ENDPOINT is set.
CMD ["node", "--enable-source-maps", "--import", "./dist/tracing.js", "dist/server.js"]
