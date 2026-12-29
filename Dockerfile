# The QuickChess backend as a Docker image (GitHub issue #236).

# ── base: what every stage starts from ───────────────────────────────────────
# Node 24 (the version CI uses) on Debian 12 "bookworm", slim variant: glibc, like CI, so bcrypt's
# prebuilt binary and the official Stockfish build run unchanged. A tag, not a digest: building
# with --pull takes the latest Node 24 and Debian fixes, as CI's `node-version: 24` does.
FROM node:24-bookworm-slim AS base
WORKDIR /app

# ── deps: all packages, the dev ones too (TypeScript, drizzle-kit) ───────────
FROM base AS deps
# Only these two files first: while they don't change, Docker reuses the installed packages.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# ── build: compiles src/ to dist/ ────────────────────────────────────────────
FROM deps AS build
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

# ── migrate: updates the database, then exits. Its own image (`--target migrate`) ───────────────
# From deps: drizzle-kit is a dev package, so the app image doesn't have it.
FROM deps AS migrate
COPY drizzle.config.ts ./
COPY drizzle ./drizzle
# drizzle.config.ts imports the test database's address from here and names the schema folder.
COPY src/db ./src/db
USER node
CMD ["npm", "run", "db:migrate"]

# ── prod-deps: only the packages the running server needs ────────────────────
FROM base AS prod-deps
COPY package.json package-lock.json ./
# Both flags are needed: drizzle-kit, tsx, esbuild and pglite are dev packages here, but also
# optional companions of better-auth and drizzle-orm, and npm leaves such a package out only when
# both groups are omitted. A package that needs one of its optional parts would miss it here.
RUN npm ci --omit=dev --omit=optional --no-audit --no-fund

# ── stockfish: the chess engine for bot games ────────────────────────────────
FROM base AS stockfish
# What the install script needs to download over HTTPS; neither is in the slim image.
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates
COPY scripts/install-stockfish.sh ./
# The script prints the engine's path, which contains the version. The link gives it a path that
# never changes: STOCKFISH_PATH in compose.yaml.
RUN engine="$(bash install-stockfish.sh)" && ln -s "$engine" /usr/local/bin/stockfish

# ── runtime: the app image. The last stage, so it is what `docker build` makes by default ────────
FROM base AS runtime
# package.json: "type": "module" makes Node read dist/ as ES modules, and Insights shows its version.
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
# COPY follows the link: this is the engine itself (one self-contained file), not a link to it.
COPY --from=stockfish /usr/local/bin/stockfish /usr/local/bin/stockfish
# Not root. The files above belong to root, so the server can read them but not change them.
USER node
# Ready = the server answers and reaches the database (which it waits 2.5 s for). The slim image has
# no curl, so Node makes the request.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health/ready`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# node itself, not `npm start`: it must get the stop signal (SIGTERM) to shut down cleanly.
CMD ["node", "dist/server.js"]
