# QuickChess — Backend

[![Main build](https://github.com/Quick-Chess/QuickChess_Backend/actions/workflows/main-build.yml/badge.svg)](https://github.com/Quick-Chess/QuickChess_Backend/actions/workflows/main-build.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Node.js 22+](https://img.shields.io/badge/node-%3E%3D22-brightgreen)
![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)

**QuickChess** is a real-time online chess game. Two players open the app in their browsers, and moves, clocks and draw offers are synced instantly over WebSockets.

This repository is the **game server**. It handles accounts, validates every move, runs the clocks, decides how games end, and saves finished games. The web app lives in [QuickChess_Frontend](https://github.com/Quick-Chess/QuickChess_Frontend).

|                       | URL                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 🎮 **Play**           | https://chess.quadtekk.in                                                                                                            |
| 🔌 **API**            | https://chess-api.quadtekk.in                                                                                                        |
| ❤️ **Health check**   | https://chess-api.quadtekk.in/health                                                                                                 |
| 🗂️ **Issues & board** | [Issues](https://github.com/Quick-Chess/QuickChess_Backend/issues) · [Project board](https://github.com/orgs/Quick-Chess/projects/3) |

---

## Table of contents

- [Features](#features)
- [Tech stack](#tech-stack)
- [How it fits together](#how-it-fits-together)
- [Getting started](#getting-started)
- [Environment variables](#environment-variables)
- [Running the full app locally](#running-the-full-app-locally)
- [Testing](#testing)
- [npm scripts](#npm-scripts)
- [Project structure](#project-structure)
- [Documentation](#documentation)
- [Deployment](#deployment)
- [Continuous integration](#continuous-integration)
- [Contributing](#contributing)
- [Security](#security)
- [License](#license)

---

## Features

| Area       | What works                                                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Accounts   | Sign-up, login, sessions in httpOnly cookies that renew while in use, logout per device                                                                             |
| Games      | Create a game (White, Black or random), share an 8-character id or link, join, cancel before anyone joins                                                           |
| Real time  | WebSocket: moves, clocks, draw offers, resignation, opponent presence, reconnects                                                                                   |
| Rules      | Server-side move validation with [chess.js](https://github.com/jhlywa/chess.js): checkmate, stalemate, threefold repetition, fifty-move rule, insufficient material |
| Time       | 10 minutes per player; a 60-second limit for White's first move; 1 minute to come back after a disconnect                                                           |
| History    | Finished games saved with every move; past games (filters, pages), replays, win/loss/draw record                                                                    |
| Operations | Health and readiness checks, structured JSON logs with request ids, an admin API (live games, logs, users and bans), a live-game limit                              |

Games in progress live in server memory; accounts and finished games are stored in PostgreSQL.

## Tech stack

- **Runtime:** Node.js 22+ (CI uses Node 24), TypeScript (strict), ES modules
- **HTTP:** Express 5, with [zod](https://zod.dev) validating every request
- **Real time:** [`ws`](https://github.com/websockets/ws) WebSocket server on the same port
- **Chess rules:** [chess.js](https://github.com/jhlywa/chess.js)
- **Database:** PostgreSQL (hosted on [Neon](https://neon.tech)), with [Drizzle ORM](https://orm.drizzle.team) and the `pg` driver
- **Auth:** [better-auth](https://www.better-auth.com) sessions in an httpOnly cookie, bcrypt password hashes
- **Quality:** Jest, ESLint, Prettier, GitHub Actions

## How it fits together

```
 Browser ──HTTPS──▶ chess.quadtekk.in        QuickChess_Frontend (static React build)
    │
    └──HTTPS / WSS──▶ chess-api.quadtekk.in  nginx ──▶ this server (Node.js, port 3000)
                                                                     │
                                                                     ▼
                                                           PostgreSQL (Neon)
```

- **The server is the only judge.** The browser sends a move, the server checks it, then sends the new state to both players.
- **Clocks run on the server.** The browser only shows the countdown and is corrected on every update.
- Why each design choice was made is recorded in [DECISIONS.md](DECISIONS.md).

---

## Getting started

### Prerequisites

| Tool                          | Version                      | Notes                                                                                  |
| ----------------------------- | ---------------------------- | -------------------------------------------------------------------------------------- |
| [Node.js](https://nodejs.org) | 22 or newer (24 recommended) | npm comes with it                                                                      |
| [Git](https://git-scm.com)    | any recent                   |                                                                                        |
| PostgreSQL database           | not needed                   | The shared test database is ready to use (step 3). Your own PostgreSQL 16+ is optional |

The tests do **not** need a database; only running the server does.

### 1. Get the code

Contributors outside the team: **fork** the repository on GitHub first, then clone your fork. Members of the developers and code_reviewers teams can clone directly.

```bash
git clone https://github.com/Quick-Chess/QuickChess_Backend.git
cd QuickChess_Backend
npm ci
```

### 2. Create your `.env`

```bash
cp .env.example .env          # Windows PowerShell: Copy-Item .env.example .env
```

Open `.env` and set `BETTER_AUTH_SECRET` and the default admin's `ADMIN_PASSWORD` (see [Environment variables](#environment-variables)). The database is already chosen: `USE_TEST_DATABASE=true`. Generate the secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### 3. The database: nothing to do

With `USE_TEST_DATABASE=true` the server uses the team's **shared test database** (a separate Neon project; the connection is in [`src/db/test_db.config.ts`](src/db/test_db.config.ts)). The tables are already there.

> ⚠️ **The test database is public.** Its connection string is in this open-source repository, so anyone can read what's in it.
>
> - Sign up and play with **fake data only**: never a real email or password.
> - **Everything older than 7 days is deleted** every night at 00:00 IST.
> - **Logs are not saved in it**; they're only in your terminal. So the admin API's log pages are empty.
> - Its login (`user_dev`) can read and write rows, nothing else. You **can't run migrations** on it: after a pull request with a migration is merged, the maintainers' automation applies it.
>
> More: [docs/test-database.md](docs/test-database.md) (safety, the nightly cleanup, migrations, limits).

#### Use your own PostgreSQL instead (optional)

For working on migrations, or if the shared database is down:

1. Create a database: a free [Neon](https://neon.tech) project, or PostgreSQL 16+ on your machine.
2. In `.env`, remove `USE_TEST_DATABASE` and set `DATABASE_URL=postgresql://USER:PASSWORD@HOST/DBNAME?sslmode=verify-full` (`?sslmode=disable` for a database on your own machine).
3. Create the tables, now and whenever you pull new files in `drizzle/`:
   ```bash
   npm run db:migrate
   ```

### 4. Start the server

```bash
npm run dev                   # http://localhost:3000, restarts on file changes
```

Check that it's up:

```bash
curl http://localhost:3000/health
# {"status":"ok","uptimeSeconds":3}
```

The startup log names the database, for example `"database":"test (shared and PUBLIC: …)","logs":"console only"`. The server refuses to start if a variable is missing, if both or neither of `USE_TEST_DATABASE=true` and `DATABASE_URL` are set, or if the database can't be reached; it names the problem.

### 5. The admin account

At startup the server creates the default admin from `ADMIN_USERNAME`, `ADMIN_EMAIL` and `ADMIN_PASSWORD` if no account has that username or email yet (an existing admin is left as it is; if a **player** has them, an error is logged and no admin is created). The admin is a normal account with role `admin`: sign in like a player, and the admin API (`/admin/*`: live games, logs, users and bans) answers. The frontend's admin area uses it (QuickChess_Frontend#153). On the shared test database, use a fake email and a password you use nowhere else.

### Troubleshooting

| Problem                                                                            | Fix                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Database connections time out (often on home networks where IPv4 to AWS is broken) | Prefer IPv6 in the same terminal before `npm run dev` or `db:*`: `export NODE_OPTIONS=--dns-result-order=ipv6first` (PowerShell: `$env:NODE_OPTIONS = "--dns-result-order=ipv6first"`) |
| `Missing settings` / a variable named at startup                                   | It's missing or blank in `.env`. Every variable is required, except the optional `WS_*` limits.                                                                                        |
| `No database` or `… are both set` at startup                                       | Set exactly one: `USE_TEST_DATABASE=true` (shared test database) or `DATABASE_URL` (your own). Remove or comment out the other.                                                        |
| `permission denied for table …` on the shared test database                        | A new migration on `main` hasn't reached the test database yet. Tell the maintainers in your issue or pull request, or use your own PostgreSQL meanwhile.                              |
| Local PostgreSQL rejects the connection over SSL                                   | Use `?sslmode=disable` in `DATABASE_URL` for a database on your own machine only.                                                                                                      |
| Login works but the browser seems logged out                                       | The session cookie is `Secure`. Use `http://localhost` (allowed by browsers) or HTTPS, not a LAN IP over plain http.                                                                   |
| `403 FORBIDDEN_ORIGIN` from the frontend                                           | Add the page's origin, for example `http://localhost:5173`, to `CORS_ORIGINS`.                                                                                                         |

---

## Environment variables

All variables are documented in [`.env.example`](.env.example) and validated at startup in [`src/config/env.ts`](src/config/env.ts).

- **Every variable is required.** There are no defaults in the code, so local and production differ only in their `.env`.
- **The database is an exception: set exactly one** of `USE_TEST_DATABASE=true` (contributors) or `DATABASE_URL` (production, or your own PostgreSQL). Both, or neither, stops the server.
- **The WebSocket limits (`WS_*`) are optional.** Unset, the defaults in the table are used; a value that is set must be valid.
- **Never commit `.env`.** It's in `.gitignore`; `.env.example` holds placeholders only.

| Variable                        | Example (local)                                                       | Production                                     | What it does                                                                                                                                                  |
| ------------------------------- | --------------------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                          | `3000`                                                                | `3000`                                         | Port for HTTP and the WebSocket (`/ws/games/<id>`)                                                                                                            |
| `TRUST_PROXY_HOPS`              | `0`                                                                   | `1`                                            | Proxies in front that add to `X-Forwarded-For` (`1` = nginx). The client's IP is taken that many hops back in it; `0` ignores it                              |
| `MAX_LIVE_GAMES`                | `5`                                                                   | sized to the server                            | Most games held in memory at once. At the limit, creating a game returns `503 TOO_MANY_LIVE_GAMES`                                                            |
| `WS_MESSAGES_PER_SECOND`        | not set (default `10`)                                                | not set (default `10`)                         | Optional. WebSocket messages a connection may send per second, after its burst                                                                                |
| `WS_MESSAGE_BURST`              | not set (default `20`)                                                | not set (default `20`)                         | Optional. Messages a connection may send at once before the per-second rate applies                                                                           |
| `WS_STRIKES_BEFORE_CLOSE`       | not set (default `3`)                                                 | not set (default `3`)                          | Optional. `RATE_LIMITED` warnings within a minute that close the connection (`4429`)                                                                          |
| `WS_MAX_CONNECTIONS_PER_PLAYER` | not set (default `10`)                                                | not set (default `10`)                         | Optional. Open WebSocket connections per player (one per game tab). One more is closed with `4429`                                                            |
| `MAX_SPECTATORS_PER_GAME`       | not set (default `50`)                                                | not set (default `50`)                         | Optional. People watching one public game at once (#201), each counted once; one more is closed with `4430`                                                   |
| `RATE_LIMIT_SIGN_IN`            | not set (default `10`)                                                | not set (default `10`)                         | Optional. Sign-in attempts per IP address, on each sign-in route; the count resets after 15 minutes without one (#5). One more → `429`                        |
| `RATE_LIMIT_SIGN_UP`            | not set (default `5`)                                                 | not set (default `5`)                          | Optional. Sign-ups per IP address; the count resets after an hour without one (#5). The IP is nginx's `X-Real-IP`                                             |
| `RATE_LIMIT_VERIFY_EMAIL`       | not set (default `3`)                                                 | not set (default `3`)                          | Optional. Email verification codes entered per IP address in a minute, right or wrong (#18)                                                                   |
| `CORS_ORIGINS`                  | `http://localhost:5173`                                               | `https://chess.quadtekk.in`                    | Comma-separated web origins allowed to call the API with cookies. `*` isn't accepted                                                                          |
| `MIN_ANDROID_VERSION`           | not set                                                               | not set until needed                           | Optional. Oldest Android app version served; older apps get `426 UPGRADE_REQUIRED`. Raise it only after the new APK is released                               |
| `ANDROID_DOWNLOAD_URL`          | not set (default: latest GitHub release APK)                          | not set                                        | Optional. Where a too-old app downloads the current APK                                                                                                       |
| `GIT_COMMIT`                    | not set                                                               | the deployed commit                            | Optional. Shown on the Insights page: `GIT_COMMIT=$(git rev-parse --short HEAD)`                                                                              |
| `STOCKFISH_PATH`                | not set (or your Stockfish binary)                                    | the path `scripts/install-stockfish.sh` prints | Optional. The bot's engine (#59). Not set → bot games are unavailable, everything else works                                                                  |
| `BOT_ENGINE`                    | not set (default `stockfish`)                                         | not set                                        | Optional. `fake` = a scripted engine (first legal move) for development and end-to-end tests; only with `USE_TEST_DATABASE=true`                              |
| `BOT_ENGINE_POOL_SIZE`          | not set (default `1`)                                                 | set by the load test (#63)                     | Optional. Stockfish processes (1–16), each one CPU core while thinking                                                                                        |
| `BOT_ENGINE_HASH_MB`            | not set (default `16`)                                                | not set                                        | Optional. Hash table per process, MB (1–1024)                                                                                                                 |
| `BOT_QUEUE_TIMEOUT_MS`          | not set (default `3000`)                                              | not set                                        | Optional. A request waiting longer for a free process fails as busy                                                                                           |
| `BOT_MAX_MOVETIME_MS`           | not set (default `1500`)                                              | not set                                        | Optional. Longest think time for one move (50–10000)                                                                                                          |
| `BOT_HINT_MOVETIME_MS`          | not set (default `300`)                                               | not set                                        | Optional. A hint's think time at full strength, ms (50–5000; #142)                                                                                            |
| `BOT_GAMES_ENABLED`             | `true` to try bot games locally (with `BOT_ENGINE=fake` or Stockfish) | `true` once Stockfish is installed (#63)       | Optional, default `false`. Off → `GET /bots` says `enabled: false`, `POST /games/bot` → `503 BOT_UNAVAILABLE`                                                 |
| `MAX_BOT_GAMES`                 | not set (default `3`)                                                 | set by the load test (#63)                     | Optional. Bot games played at once (1–1000); one more → `503 BOT_BUSY`                                                                                        |
| `BOT_ABANDON_TIMEOUT_MS`        | not set (default `300000`)                                            | not set                                        | Optional. A player away from their bot game this long loses it (#61), ms (1000–3600000)                                                                       |
| `PLAY_SEARCH_TIMEOUT_MS`        | not set (default `300000`)                                            | not set                                        | Optional. How long a Play search looks for an opponent before it ends with "No opponent found" (#242), ms (1000–3600000)                                      |
| `BOT_FAKE_LINE`                 | not set                                                               | not set                                        | Optional. `BOT_ENGINE=fake` only (end-to-end tests): the bot's moves in order while legal, e.g. `e7e5,d8h4` (Fool's mate)                                     |
| `USE_TEST_DATABASE`             | `true`                                                                | **never set**                                  | `true`: use the shared, public test database (no logs saved in it, small connection pool)                                                                     |
| `DATABASE_URL`                  | not set (or your own DB)                                              | Neon production                                | PostgreSQL connection string. Contains a password. Not together with `USE_TEST_DATABASE=true`                                                                 |
| `BETTER_AUTH_SECRET`            | 64 random hex characters                                              | a different random value                       | Signs better-auth's session cookies: every sign-in, players' and admins' (#131, #133). At least 32 characters                                                 |
| `BETTER_AUTH_URL`               | `http://localhost:3000`                                               | `https://chess-api.quadtekk.in`                | This backend's public address (an origin: no path, no trailing slash); better-auth builds its links with it                                                   |
| `ADMIN_USERNAME`                | `admin`                                                               | the admin's username                           | The default admin (#133), created at startup if no account has this username or email. Reserved names are allowed                                             |
| `ADMIN_EMAIL`                   | a fake email                                                          | the admin's real email                         | The default admin's email                                                                                                                                     |
| `ADMIN_PASSWORD`                | a password used nowhere else                                          | a strong, unique password                      | The default admin's password when it is created (8+ characters). Changing it later doesn't change an existing admin's password                                |
| `AWS_REGION`                    | not set                                                               | the SES region, e.g. `ap-south-1`              | Optional (#134). With any of these four missing, emails are logged, not sent, so new players get no verification code (#18)                                   |
| `AWS_ACCESS_KEY_ID`             | not set                                                               | the sending IAM user's key                     | Optional. An IAM access key allowed only `ses:SendEmail`; SES's SMTP credentials don't work                                                                   |
| `AWS_SECRET_ACCESS_KEY`         | not set                                                               | that key's secret                              | Optional. Only in `.env`                                                                                                                                      |
| `MAIL_FROM`                     | not set                                                               | `no-reply@quadtekk.in`                         | Optional. The sender: an address of a domain verified in SES                                                                                                  |
| `TEST_VERIFICATION_CODE`        | `123456`                                                              | never                                          | Optional. Every email verification code is this one (#18), since no email is sent locally. Only with `USE_TEST_DATABASE=true`, or the server refuses to start |

**Optional:**

- `DATABASE_URL_DIRECT`: Neon's direct (non-pooled) string for the database **owner**, used only by `npm run db:migrate`.
- `NODE_OPTIONS=--dns-result-order=ipv6first`: a local network workaround (see [Troubleshooting](#troubleshooting)).

**Values are read from** real environment variables first, then from `.env`. The tests set their own values in [`tests/setup-env.ts`](tests/setup-env.ts), so your `.env` never affects them.

**To add a variable:**

1. Add it to `envSchema` in `src/config/env.ts`.
2. Document it in `.env.example`.
3. Give it a test value in `tests/setup-env.ts`.
4. Read it in code through `import { env } from './config/env.js'`.

---

## Running the full app locally

Run this server and the [frontend](https://github.com/Quick-Chess/QuickChess_Frontend) side by side:

```bash
# terminal 1 — backend, http://localhost:3000
cd QuickChess_Backend && npm run dev

# terminal 2 — frontend, http://localhost:5173
cd QuickChess_Frontend && npm ci && npm run dev
```

Open http://localhost:5173. The frontend's dev server forwards `/api` and `/ws` to `localhost:3000`, so no extra setup is needed.

- **Two players on one computer:** each browser holds one login. Use a normal window and a private window, or two different browsers.
- **Calling the API by hand:** [docs/websocket.md](docs/websocket.md) ends with a walkthrough for playing a game from the browser console.

---

## Testing

```bash
npm test                      # all tests (unit + integration), no database needed
npm run test:watch            # re-run on file changes
npm run test:coverage         # coverage + HTML reports: open reports/index.html
npm run check                 # typecheck + lint + format check + tests — run before every push
```

| Folder                         | What it covers                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------- |
| `tests/unit/`                  | Single modules: chess rules, clocks, game ids, services, errors, logger, config |
| `tests/integration/http/`      | The whole Express app through HTTP, in memory (no port opened)                  |
| `tests/integration/websocket/` | The WebSocket server with real connections on a random port                     |
| `tests/support/`               | In-memory repositories and a logged-in test player                              |

**How the tests work:**

- **No database:** the repositories are swapped for in-memory versions, so tests are fast and need no external services.
- **No real waiting:** time-based rules (clocks, timeouts, away limits) use Jest fake timers.

**Writing tests:**

- **Every change needs tests.** A bug fix starts with a test that fails without it.
- **Don't delete an existing test** without a replacement that covers the same behaviour.

## npm scripts

| Command                                        | What it does                                                                                          |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `npm run dev`                                  | Run from source with auto-restart (tsx)                                                               |
| `npm run build`                                | Compile TypeScript into `dist/`                                                                       |
| `npm start`                                    | Run the compiled server (`dist/server.js`); run `build` first                                         |
| `npm test` / `test:watch`                      | Run the tests / re-run on changes                                                                     |
| `npm run test:engine`                          | The real-Stockfish suite (`tests/engine`); needs `STOCKFISH_PATH`, skipped without it                 |
| `npm run test:coverage` / `test:coverage:unit` | Tests with coverage and HTML test/coverage reports (`reports/index.html`; unit only: `coverage/unit`) |
| `npm run typecheck`                            | Type-check without building                                                                           |
| `npm run lint` / `lint:fix`                    | ESLint / fix what it can                                                                              |
| `npm run format` / `format:check`              | Prettier: write / check only                                                                          |
| `npm run check`                                | All of the above checks in one command                                                                |
| `npm run db:generate`                          | After changing `src/db/schema/`: generate a new migration in `drizzle/`                               |
| `npm run db:migrate`                           | Apply pending migrations (needs the owner; not on the shared test DB)                                 |
| `npm run db:studio`                            | Browse the tables in a local web UI                                                                   |
| `npm run db:cleanup-test`                      | Delete test-database data older than 7 days (`-- --dry-run` to count)                                 |

## Project structure

```
src/
  server.ts, app.ts   Start the server / build the Express app
  config/env.ts       Every environment variable, validated (never read process.env elsewhere)
  routes/             URL → middleware → controller
  controllers/        HTTP layer: validate input, call a service, send the response
  validators/         zod schemas
  services/           Business rules (live games, saved games, auth, logs)
  repositories/       Database access (Drizzle); swapped for in-memory versions in tests
  db/                 Connection pool and table schemas
  game/               Chess types, rules (the only chess.js user), clocks, game ids
  websocket/          /ws/games/<id> server, message protocol, game rooms
  middlewares/        Request ids, logging, origin (CSRF) check, auth guards, errors
  lib/                Auth, errors, logger, request context
drizzle/              SQL migrations (generated, never edited by hand)
tests/                Unit and integration tests
docs/                 Reference documentation
```

A request flows **route → controller → service → repository**. See [docs/architecture.md](docs/architecture.md) for the full folder map, the database tables and a step-by-step guide to adding an endpoint.

## Documentation

| Document                                                     | Contents                                                                               |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| [AGENTS.md](AGENTS.md)                                       | Short project context for contributors and AI coding assistants (`CLAUDE.md` loads it) |
| [docs/codebase-map.md](docs/codebase-map.md)                 | Every source file and what it exports; state, timers, error codes, tests, workflows    |
| [docs/api.md](docs/api.md)                                   | HTTP endpoints, sessions and cookies, the game object                                  |
| [docs/websocket.md](docs/websocket.md)                       | Live game protocol: messages, endings, clocks, error and close codes                   |
| [docs/errors-and-logs.md](docs/errors-and-logs.md)           | Error response format, all error codes, logging                                        |
| [docs/architecture.md](docs/architecture.md)                 | Folder map, database, adding an endpoint                                               |
| [docs/production-checklist.md](docs/production-checklist.md) | What a production server needs                                                         |
| [docs/bot-capacity.md](docs/bot-capacity.md)                 | Bot games' capacity on this server: the load test and its results                      |
| [docs/performance.md](docs/performance.md)                   | Load testing with k6: the scenarios, how to run them, and the results                  |
| [docs/test-database.md](docs/test-database.md)               | The shared test database: rules, safety, nightly cleanup, migrations                   |
| [DECISIONS.md](DECISIONS.md)                                 | Why things are built the way they are                                                  |
| [CONTRIBUTING.md](CONTRIBUTING.md)                           | How to contribute: issues, branches, pull requests, checks                             |

User-facing guides (how to play, rules, FAQ) are in the [frontend's docs](https://github.com/Quick-Chess/QuickChess_Frontend/tree/main/docs).

---

## Deployment

QuickChess runs in production at:

| Part                | Where                                    | URL                                 |
| ------------------- | ---------------------------------------- | ----------------------------------- |
| Frontend            | Static build on AWS Amplify              | https://chess.quadtekk.in           |
| Backend (this repo) | Node.js on AWS EC2 behind nginx (HTTPS)  | https://chess-api.quadtekk.in       |
| Database            | Neon (managed PostgreSQL)                | —                                   |
| Test database       | Separate Neon project, shared and public | used by contributors' local servers |

- **Deploys are automatic** (GitHub issue #116): on every push to `main`, the **Deploy to EC2 (PROD)** workflow type-checks and builds the commit, then migrates and reloads the server at once, and rolls back by itself if the new version isn't healthy. The only approval is the pull request's code review: once your pull request is merged, it is live a few minutes later. Contributors don't need server access. Setup: [docs/production-checklist.md](docs/production-checklist.md#automatic-deploys).
- **Restarts end games in progress.** Live games are kept in memory, so a deploy ends them; finished games are safe in the database. This is accepted until live games survive restarts (#4): deploys don't wait for games to finish (DECISIONS.md Step 72).
- **For anyone running their own instance:** [docs/production-checklist.md](docs/production-checklist.md) lists what the server needs (HTTPS, environment, health checks, migrations).

## Continuous integration

Every pull request runs **one workflow, PR checks**. **Nothing runs until the pull request has the `READY_FOR_REVIEW` label**; then all ten checks run, and **all must pass** to merge into `main`:

| Check                        | What it verifies                                                                                                                              |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Ready for review             | The pull request has the `READY_FOR_REVIEW` label. Without it, this fails within seconds and nothing else runs                                |
| Linked issue                 | The description closes an issue, for example `Closes #12`                                                                                     |
| Issue assigned to PR author  | That issue is assigned to the pull request's author                                                                                           |
| Issue status: In Code Review | That issue's Status is **In Code Review** on the [project board](https://github.com/orgs/Quick-Chess/projects/3)                              |
| Type check (TypeScript)      | `npm run typecheck`                                                                                                                           |
| Lint (ESLint)                | `npm run lint`                                                                                                                                |
| Formatting (Prettier)        | `npm run format:check`                                                                                                                        |
| Unit tests (Jest)            | `npm run test:coverage` (summary on the check, reports as an artifact; [latest on `main`](https://quick-chess.github.io/QuickChess_Backend/)) |
| Production build             | `npm run build`                                                                                                                               |
| End-to-end                   | The [Playwright suite](https://github.com/Quick-Chess/QuickChess_E2E): two players in two browsers, a full game, Past games                   |

**Merging** needs an approval from a member of the **code_reviewers** team, every check passing and every review conversation resolved. The author then merges with **Squash and merge**. Details, including the teams and roles, are in [CONTRIBUTING.md](CONTRIBUTING.md#roles-and-access).

**Engine tests** (not a required check) installs the pinned Stockfish with `scripts/install-stockfish.sh` and runs the real-engine suite. It runs on pull requests that change the engine or the script, and every night.

`main` is also built after every merge (**Main build**), and the end-to-end suites, browser and API, run against the merged commit (**End-to-end on main**). If they fail, the run goes red and opens an issue, "End-to-end failing on main", which the next passing run closes. Two more workflows look after the [shared test database](docs/test-database.md): **Test database cleanup** (every night at 00:00 IST) and **Test database migrations** (after a merge that adds a migration).

## Contributing

Contributions are welcome: bug fixes, tests, docs and features.

1. **Find an issue** in [Issues](https://github.com/Quick-Chess/QuickChess_Backend/issues), or open one, and ask to be assigned.
2. **Branch and code.** Fork the repository, or branch if you're on the team, then make your change with tests.
3. **Run checks.** `npm run check` must pass locally.
4. **Open a pull request** with `Closes #<issue>` in the description and fill in the template.

Read **[CONTRIBUTING.md](CONTRIBUTING.md)** for the full workflow, branch naming, commit style and how the checks work.

## Security

**Please don't report security vulnerabilities in public issues.** Report them privately through GitHub: **Security → Report a vulnerability** in this repository. We'll respond as soon as we can.

## License

[MIT](LICENSE) © QuickChess contributors

Games against the computer are played by [Stockfish](https://stockfishchess.org) ([source](https://github.com/official-stockfish/Stockfish)), free software under the [GNU GPL v3](https://www.gnu.org/licenses/gpl-3.0.html). It runs unmodified as a separate program on the server and isn't distributed: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
